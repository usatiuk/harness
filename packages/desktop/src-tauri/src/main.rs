#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod appearance;
mod image_input;

use harness_desktop::{MAX_FRAME, command, runtime};

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tauri::{Manager, ipc::Channel};
use tauri_plugin_updater::UpdaterExt;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::ChildStdin,
    sync::{Mutex, Notify, oneshot, watch},
};

#[derive(Clone, serde::Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum ServerEvent {
    Started { id: u64 },
    Message { id: u64, frame: String },
    StartupProgress { event: serde_json::Value },
    OwnerReady,
    Closed { message: String },
}

struct Server {
    id: u64,
    credit: Arc<Notify>,
    cancel: watch::Sender<bool>,
    input: Arc<Mutex<Option<ChildStdin>>>,
    stop: Option<oneshot::Sender<()>>,
    done: watch::Receiver<Option<Result<(), String>>>,
}

struct ConnectionCommand {
    cancel: watch::Sender<bool>,
    done: oneshot::Receiver<()>,
}

#[derive(Default)]
struct Bridge {
    servers: Mutex<HashMap<u64, Server>>,
    commands: Mutex<HashMap<u64, ConnectionCommand>>,
    next_id: AtomicU64,
    exit_owners: Mutex<HashMap<String, serde_json::Value>>,
    helper_runtime: Mutex<Option<Arc<runtime::ServerRuntime>>>,
    shutdown: Mutex<Option<Result<(), String>>>,
    stopping: AtomicBool,
    relaunch: AtomicBool,
}

impl Bridge {
    async fn shutdown(self: &Arc<Self>) -> Result<(), String> {
        // Window exit and the Windows installer must join the same owned work.
        let mut completed = self.shutdown.lock().await;
        if let Some(result) = completed.as_ref() {
            return result.clone();
        }
        let failures: Vec<_> = [self.close_all().await, release_owners(self).await]
            .into_iter()
            .filter_map(Result::err)
            .collect();
        let result = if failures.is_empty() {
            Ok(())
        } else {
            Err(failures.join("; "))
        };
        *completed = Some(result.clone());
        result
    }

    async fn remember_owner(
        &self,
        target: &serde_json::Value,
        identity: &serde_json::Value,
    ) -> Result<(), String> {
        let server_id = identity["serverId"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or("Owner diagnostic has no server identity")?;
        self.exit_owners.lock().await.insert(
            server_id.into(),
            serde_json::json!({"type":"desktop.exit", "target":target, "identity":identity}),
        );
        Ok(())
    }

    async fn begin_operation(
        &self,
    ) -> Result<(u64, watch::Receiver<bool>, oneshot::Sender<()>), String> {
        let mut commands = self.commands.lock().await;
        if self.stopping.load(Ordering::Acquire) {
            return Err("Desktop is shutting down".into());
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let (cancel, canceled) = watch::channel(false);
        let (complete, done) = oneshot::channel();
        commands.insert(id, ConnectionCommand { cancel, done });
        Ok((id, canceled, complete))
    }

    async fn finish_operation(&self, id: u64, complete: oneshot::Sender<()>) {
        let _ = complete.send(());
        self.commands.lock().await.remove(&id);
    }

    async fn close(&self, id: u64) -> Result<(), String> {
        let (already_exited, mut done) = {
            let mut servers = self.servers.lock().await;
            let Some(server) = servers.get_mut(&id) else {
                return Ok(());
            };
            let already_exited = server.done.borrow().is_some();
            let _ = server.cancel.send(true);
            if let Some(stop) = server.stop.take() {
                let _ = stop.send(());
            }
            (already_exited, server.done.clone())
        };
        // Keep closing bridges visible to app shutdown. Every caller waits for
        // the same completion before conditional release of remembered execution owners.
        let result = done
            .wait_for(|result| result.is_some())
            .await
            .map(|result| result.as_ref().expect("completed bridge result").clone())
            .map_err(|_| "Bridge owner task failed".to_string());
        self.servers.lock().await.remove(&id);
        let result = result?;
        if already_exited { Ok(()) } else { result }
    }
    async fn close_all(self: &Arc<Self>) -> Result<(), String> {
        self.stopping.store(true, Ordering::Release);
        let commands = std::mem::take(&mut *self.commands.lock().await);
        let ids: Vec<u64> = self.servers.lock().await.keys().copied().collect();
        let mut failures = Vec::new();
        let mut tasks = tokio::task::JoinSet::new();
        for (_, command) in commands {
            let _ = command.cancel.send(true);
            tasks.spawn(async move {
                command
                    .done
                    .await
                    .map_err(|_| "Connection command owner failed".to_string())
            });
        }
        for id in ids {
            let bridge = self.clone();
            tasks.spawn(async move { bridge.close(id).await });
        }
        while let Some(result) = tasks.join_next().await {
            match result {
                Ok(Ok(())) => {}
                Ok(Err(error)) => failures.push(error),
                Err(error) => failures.push(error.to_string()),
            }
        }
        if failures.is_empty() {
            Ok(())
        } else {
            Err(failures.join("; "))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn remembered_owners_share_identity_not_alias_and_survive_disconnect() {
        let bridge = Arc::new(Bridge::default());
        let local = serde_json::json!({"host":{"kind":"local","id":"local"},"runtime":null});
        let remote =
            serde_json::json!({"host":{"kind":"ssh","id":"alias"},"runtime":{"home":"/host"}});
        bridge
            .remember_owner(
                &local,
                &serde_json::json!({"serverId":"one","instanceId":"old"}),
            )
            .await
            .unwrap();
        bridge
            .remember_owner(
                &remote,
                &serde_json::json!({"serverId":"one","instanceId":"new"}),
            )
            .await
            .unwrap();
        bridge
            .remember_owner(
                &local,
                &serde_json::json!({"serverId":"two","instanceId":"other"}),
            )
            .await
            .unwrap();
        bridge.close_all().await.unwrap();
        let owners = bridge.exit_owners.lock().await;
        assert_eq!(owners.len(), 2);
        assert_eq!(owners["one"]["identity"]["instanceId"], "new");
        assert_eq!(owners["one"]["target"], remote);
        assert_eq!(owners["two"]["target"], local);
    }

    #[tokio::test]
    async fn shutdown_cancels_and_awaits_preparation_and_rejects_new_admission() {
        let bridge = Arc::new(Bridge::default());
        let (id, mut canceled, complete) = bridge.begin_operation().await.unwrap();
        let owner = bridge.clone();
        let mut shutdown = tokio::spawn(async move { owner.shutdown().await });
        tokio::select! {
            result = &mut shutdown => panic!("shutdown missed preparation: {result:?}"),
            result = canceled.changed() => result.expect("preparation cancellation"),
        }
        assert!(*canceled.borrow());
        assert!(
            bridge
                .begin_operation()
                .await
                .unwrap_err()
                .contains("shutting down")
        );
        assert!(
            !shutdown.is_finished(),
            "preparation must physically retire before shutdown completes"
        );
        let second = bridge.shutdown();
        tokio::pin!(second);
        tokio::select! {
            biased;
            result = &mut second => panic!("concurrent shutdown missed preparation: {result:?}"),
            _ = std::future::ready(()) => {}
        }
        bridge.finish_operation(id, complete).await;
        shutdown.await.unwrap().unwrap();
        second.await.unwrap();
        assert!(bridge.commands.lock().await.is_empty());
    }

    #[tokio::test]
    async fn app_shutdown_waits_for_an_already_closing_bridge() {
        let bridge = Arc::new(Bridge::default());
        let (cancel, mut canceled) = watch::channel(false);
        let (stop, stopped) = oneshot::channel();
        let (complete, done) = watch::channel(None);
        bridge.servers.lock().await.insert(
            1,
            Server {
                id: 1,
                credit: Arc::new(Notify::new()),
                cancel,
                input: Arc::new(Mutex::new(None)),
                stop: Some(stop),
                done,
            },
        );
        let observer = bridge.clone();
        let detach = tokio::spawn(async move { observer.close(1).await });
        stopped.await.expect("disconnect began");
        canceled.borrow_and_update();
        let owner = bridge.clone();
        let mut shutdown = tokio::spawn(async move { owner.close_all().await });
        // A second cancellation signal establishes that shutdown has found the
        // draining observer. Completion must still belong to the bridge owner.
        tokio::select! {
            result = &mut shutdown => panic!("shutdown missed the draining bridge: {result:?}"),
            result = canceled.changed() => result.expect("shutdown found bridge"),
        }
        complete.send(Some(Ok(()))).expect("bridge completion");
        detach.await.expect("detach task").expect("detach result");
        shutdown
            .await
            .expect("shutdown task")
            .expect("shutdown result");
        assert!(bridge.servers.lock().await.is_empty());
    }
}

async fn read_frames(
    output: tokio::process::ChildStdout,
    channel: &Channel<ServerEvent>,
    id: u64,
    credit: Arc<Notify>,
    mut cancel: watch::Receiver<bool>,
) -> Result<(), String> {
    let mut reader = BufReader::new(output);
    loop {
        let mut bytes = Vec::new();
        let count = (&mut reader)
            .take((MAX_FRAME + 2) as u64)
            .read_until(b'\n', &mut bytes)
            .await
            .map_err(|_| "Could not read the Harness server".to_string())?;
        if count == 0 {
            return Ok(());
        }
        if count > MAX_FRAME + 1 || bytes.last() != Some(&b'\n') {
            return Err("Harness server sent an oversized or incomplete frame".into());
        }
        bytes.pop();
        let frame = String::from_utf8(bytes)
            .map_err(|_| "Harness server sent invalid UTF-8".to_string())?;
        channel
            .send(ServerEvent::Message { id, frame })
            .map_err(|_| "Desktop protocol receiver disconnected".to_string())?;
        // One frame in flight bounds Tauri's otherwise unbounded channel queue.
        // Closing also releases this wait when the WebView is no longer alive.
        tokio::select! {
            _ = credit.notified() => {},
            _ = cancel.changed() => return Ok(()),
        }
    }
}

async fn read_diagnostics(
    error: tokio::process::ChildStderr,
    bridge: Arc<Bridge>,
    target: serde_json::Value,
    channel: Channel<ServerEvent>,
) -> Result<String, String> {
    let mut reader = BufReader::new(error);
    let mut tail = Vec::new();
    loop {
        let mut line = Vec::new();
        let count = (&mut reader)
            .take((MAX_FRAME + 1) as u64)
            .read_until(b'\n', &mut line)
            .await
            .map_err(|_| "Could not read server diagnostics".to_string())?;
        if count == 0 {
            return Ok(String::from_utf8_lossy(&tail).into_owned());
        }
        if count > MAX_FRAME {
            return Err("Server diagnostic line exceeds limit".into());
        }
        if let Ok(event) = serde_json::from_slice::<serde_json::Value>(&line) {
            if event["type"] == "progress" {
                channel
                    .send(ServerEvent::StartupProgress { event })
                    .map_err(|e| e.to_string())?;
                continue;
            }
            if event["type"] == "serverOwner" {
                bridge.remember_owner(&target, &event["identity"]).await?;
                channel
                    .send(ServerEvent::OwnerReady)
                    .map_err(|e| e.to_string())?;
                continue;
            }
        }
        tail.extend_from_slice(&line);
        if tail.len() > 8192 {
            tail.drain(..tail.len() - 8192);
        }
    }
}

fn resources(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let resources = if cfg!(debug_assertions) {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../resources")
    } else {
        app.path()
            .resource_dir()
            .map_err(|error| error.to_string())?
            .join("server")
    };
    // Tauri's Windows resource directory can be a verbatim path. Node's script
    // entry-point resolution requires the ordinary form when it is equivalent.
    #[cfg(windows)]
    let resources = dunce::simplified(&resources).to_path_buf();
    Ok(resources)
}

async fn prepare_runtime(
    app: &tauri::AppHandle,
    local: bool,
    canceled: watch::Receiver<bool>,
    progress: impl Fn(serde_json::Value) -> Result<(), String>,
) -> Result<Arc<runtime::ServerRuntime>, String> {
    let payload = if cfg!(not(dev)) && env!("HARNESS_BUILD_MODE") == "development" {
        Some(resources(app)?)
    } else {
        None
    };
    let executable = std::env::current_exe().map_err(|error| error.to_string())?;
    runtime::prepare(
        tokio::process::Command::new(executable),
        payload,
        local,
        canceled,
        progress,
    )
    .await
    .map(Arc::new)
}

async fn prepare_helper(
    app: &tauri::AppHandle,
    bridge: &Bridge,
    mut canceled: watch::Receiver<bool>,
    progress: impl Fn(serde_json::Value) -> Result<(), String>,
) -> Result<Arc<runtime::ServerRuntime>, String> {
    let mut slot = tokio::select! {
        slot = bridge.helper_runtime.lock() => slot,
        _ = canceled.changed() => return Err("Connection attempt cancelled".into()),
    };
    if *canceled.borrow() {
        return Err("Connection attempt cancelled".into());
    }
    if let Some(prepared) = slot.as_ref() {
        return Ok(prepared.clone());
    }
    let prepared = prepare_runtime(app, false, canceled, progress).await?;
    *slot = Some(prepared.clone());
    Ok(prepared)
}

#[tauri::command]
async fn connection_command(
    app: tauri::AppHandle,
    bridge: tauri::State<'_, Arc<Bridge>>,
    command: serde_json::Value,
    channel: Channel<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    let (id, canceled, complete) = bridge.begin_operation().await?;
    let result = async {
        channel
            .send(serde_json::json!({"type":"started","id":id}))
            .map_err(|error| error.to_string())?;
        execute_connection_command(app, &bridge, command, channel, canceled).await
    }
    .await;
    bridge.finish_operation(id, complete).await;
    result
}

#[tauri::command]
async fn reveal_host_settings(bridge: tauri::State<'_, Arc<Bridge>>) -> Result<(), String> {
    let helper = bridge.helper_runtime.lock().await;
    let home = helper
        .as_ref()
        .ok_or("Host settings location is unavailable")?
        .home();
    let settings = home.join("settings.json");
    tauri_plugin_opener::reveal_item_in_dir(if settings.exists() {
        settings.as_path()
    } else {
        home
    })
    .map_err(|error| error.to_string())
}

#[tauri::command]
async fn cancel_connection_command(
    bridge: tauri::State<'_, Arc<Bridge>>,
    id: u64,
) -> Result<(), String> {
    if let Some(command) = bridge.commands.lock().await.get(&id) {
        let _ = command.cancel.send(true);
    }
    Ok(())
}

async fn execute_connection_command(
    app: tauri::AppHandle,
    bridge: &Bridge,
    command: serde_json::Value,
    channel: Channel<serde_json::Value>,
    canceled: watch::Receiver<bool>,
) -> Result<serde_json::Value, String> {
    if *canceled.borrow() {
        return Err("Connection attempt cancelled".into());
    }
    channel
        .send(serde_json::json!({"type":"progress","message":"Preparing server helper"}))
        .map_err(|error| error.to_string())?;
    let progress = |event| channel.send(event).map_err(|error| error.to_string());
    let prepared = prepare_helper(&app, bridge, canceled.clone(), progress).await?;
    let mut process = prepared.command();
    process.arg("--connection-command").arg(command.to_string());
    command::execute(process, canceled, progress, None).await
}
#[tauri::command]
async fn server_connect(
    app: tauri::AppHandle,
    bridge: tauri::State<'_, Arc<Bridge>>,
    channel: Channel<ServerEvent>,
    host: serde_json::Value,
    runtime: Option<serde_json::Value>,
) -> Result<u64, String> {
    let (id, canceled, complete) = bridge.begin_operation().await?;
    let result = connect_server(&app, &bridge, channel, host, runtime, id, canceled).await;
    bridge.finish_operation(id, complete).await;
    result
}

async fn connect_server(
    app: &tauri::AppHandle,
    bridge: &Arc<Bridge>,
    channel: Channel<ServerEvent>,
    host: serde_json::Value,
    runtime: Option<serde_json::Value>,
    id: u64,
    canceled: watch::Receiver<bool>,
) -> Result<u64, String> {
    channel
        .send(ServerEvent::Started { id })
        .map_err(|error| error.to_string())?;
    let local = host["kind"] == "local";
    let progress = |event| {
        channel
            .send(ServerEvent::StartupProgress { event })
            .map_err(|error| error.to_string())
    };
    let helper = prepare_helper(app, bridge, canceled.clone(), progress).await?;
    let prepared = if local {
        prepare_runtime(app, true, canceled.clone(), progress).await?
    } else {
        helper
    };
    // Publish every spawned bridge before shutdown takes its snapshot.
    let mut servers = bridge.servers.lock().await;
    if bridge.stopping.load(Ordering::Acquire) || *canceled.borrow() {
        return Err("Desktop is shutting down".into());
    }
    let target = serde_json::json!({"host": host, "runtime": runtime});
    let mut command = prepared.command();
    command
        .arg("--host-bridge")
        .arg(target.to_string())
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    let mut child = command
        .spawn()
        .map_err(|error| format!("Could not start the prepared Harness bridge: {error}"))?;
    let input = Arc::new(Mutex::new(Some(
        child.stdin.take().expect("spawned piped stdin"),
    )));
    let output = child.stdout.take().expect("spawned piped stdout");
    let error = child.stderr.take().expect("spawned piped stderr");
    let (stop, stopped) = oneshot::channel();
    let (complete, done) = watch::channel(None);
    let owner_input = input.clone();
    let credit = Arc::new(Notify::new());
    let (cancel, canceled) = watch::channel(false);
    let owner_cancel = cancel.clone();
    let reader_credit = credit.clone();
    let diagnostic_owner = bridge.clone();
    tauri::async_runtime::spawn(async move {
        let diagnostics = tauri::async_runtime::spawn(read_diagnostics(
            error,
            diagnostic_owner,
            target,
            channel.clone(),
        ));
        let stream_channel = channel.clone();
        let mut stream = tauri::async_runtime::spawn(async move {
            read_frames(output, &stream_channel, id, reader_credit, canceled).await
        });
        let mut stream_result = None;
        let immediate = tokio::select! {
            status = child.wait() => Some(status.map_err(|error| error.to_string())),
            result = &mut stream => {
                stream_result = Some(result);
                None
            },
            _ = stopped => None,
        };
        // Release writes and frame credit before waiting for either pipe owner.
        let _ = owner_cancel.send(true);
        owner_input.lock().await.take();
        let status = match immediate {
            Some(status) => status,
            None => match tokio::time::timeout(Duration::from_secs(20), child.wait()).await {
                Ok(status) => status.map_err(|error| error.to_string()),
                Err(_) => {
                    let killed = child.kill().await;
                    Err(format!(
                        "Harness bridge did not finish disconnecting within 20 seconds (termination: {killed:?})"
                    ))
                }
            },
        };
        let stream_result = match stream_result {
            Some(result) => result,
            None => stream.await,
        };
        let diagnostics = diagnostics.await;
        let result = match (status, stream_result, diagnostics) {
            (Ok(status), Ok(Ok(())), Ok(Ok(_))) if status.success() => Ok(()),
            (Ok(status), _, Ok(Ok(diagnostics))) if !status.success() => Err(format!(
                "Harness server exited with {status}. {diagnostics}"
            )),
            (Err(error), _, _) => Err(error),
            (_, Ok(Err(error)), _) => Err(error),
            (_, Err(error), _) => Err(format!("Protocol reader failed: {error}")),
            (_, _, _) => Err("Server diagnostic reader failed".into()),
        };
        let message = match &result {
            Ok(()) => "Harness server disconnected".into(),
            Err(error) => error.clone(),
        };
        drop(prepared);
        let _ = complete.send(Some(result));
        let _ = channel.send(ServerEvent::Closed { message });
    });
    servers.insert(
        id,
        Server {
            id,
            credit,
            cancel,
            input,
            stop: Some(stop),
            done,
        },
    );
    Ok(id)
}

#[tauri::command]
async fn server_write(
    bridge: tauri::State<'_, Arc<Bridge>>,
    id: u64,
    frame: String,
) -> Result<(), String> {
    if frame.len() > MAX_FRAME || frame.contains('\n') {
        return Err("Invalid desktop protocol frame".into());
    }
    let (input, mut cancel) = {
        let slot = bridge.servers.lock().await;
        let server = slot.get(&id).ok_or("Harness server is disconnected")?;
        if server.id != id {
            return Err("Desktop connection is obsolete".into());
        }
        (server.input.clone(), server.cancel.subscribe())
    };
    if *cancel.borrow() {
        return Err("Harness server is disconnected".into());
    }
    let mut input = input.lock().await;
    let writer = input.as_mut().ok_or("Harness server is disconnected")?;
    tokio::select! {
        _ = cancel.changed() => Err("Harness server is disconnected".into()),
        result = async {
            writer.write_all(frame.as_bytes()).await.map_err(|_| "Server write failed".to_string())?;
            writer.write_all(b"\n").await.map_err(|_| "Server write failed".to_string())
        } => result,
    }
}

#[tauri::command]
async fn server_ack(bridge: tauri::State<'_, Arc<Bridge>>, id: u64) -> Result<(), String> {
    let slot = bridge.servers.lock().await;
    let server = slot.get(&id).ok_or("Harness server is disconnected")?;
    if server.id != id {
        return Err("Desktop connection is obsolete".into());
    }
    server.credit.notify_one();
    Ok(())
}

#[tauri::command]
async fn server_disconnect(bridge: tauri::State<'_, Arc<Bridge>>, id: u64) -> Result<(), String> {
    bridge.close(id).await
}
async fn release_owners(bridge: &Bridge) -> Result<(), String> {
    // Successful connections retain their exit obligation after manual disconnect.
    // Every physical bridge has drained before independent controls can release owners.
    let owners: Vec<_> = bridge.exit_owners.lock().await.values().cloned().collect();
    if owners.is_empty() {
        return Ok(());
    }
    let prepared = bridge
        .helper_runtime
        .lock()
        .await
        .clone()
        .ok_or("Execution owners have no prepared control helper")?;
    let mut failures = Vec::new();
    for owner in owners {
        let mut process = prepared.command();
        process.arg("--connection-command").arg(owner.to_string());
        let (_cancel, canceled) = watch::channel(false);
        if let Err(error) =
            command::execute(process, canceled, |_| Ok(()), Some(Duration::from_secs(25))).await
        {
            failures.push(error);
        }
    }
    if failures.is_empty() {
        Ok(())
    } else {
        Err(failures.join("; "))
    }
}
#[tauri::command]
async fn desktop_update(
    app: tauri::AppHandle,
    version: Option<String>,
) -> Result<Option<String>, String> {
    if env!("HARNESS_BUILD_MODE") != "release" {
        return Err("Development builds update by rebuilding the app.".into());
    }
    let before_exit = app.clone();
    let update = app
        .updater_builder()
        .on_before_exit(move || {
            // Windows invokes this before launching the installer, then exits directly.
            if !finish_desktop(&before_exit) {
                before_exit.cleanup_before_exit();
                std::process::exit(1);
            }
        })
        .build()
        .map_err(|error| error.to_string())?
        .check()
        .await
        .map_err(|error| error.to_string())?;
    let Some(update) = update else {
        return if version.is_some() {
            Err("This update is no longer available; check for updates again.".into())
        } else {
            Ok(None)
        };
    };
    let offered = update.version.clone();
    if let Some(expected) = version {
        if expected != offered {
            return Err("The offered version changed; check for updates again.".into());
        }
        let bytes = update
            .download(|_, _| {}, || {})
            .await
            .map_err(|error| error.to_string())?;
        if app.state::<Arc<Bridge>>().stopping.load(Ordering::Acquire) {
            return Err("Desktop is shutting down; reopen Harness to update.".into());
        }
        // Installation's synchronous Windows hook drains async bridge work.
        let installed = tauri::async_runtime::spawn_blocking(move || update.install(bytes))
            .await
            .map_err(|error| error.to_string())?;
        if let Err(error) = installed {
            let stopped = app.state::<Arc<Bridge>>().stopping.load(Ordering::Acquire);
            return Err(if stopped {
                format!("{error}. Close and reopen Harness to reconnect.")
            } else {
                error.to_string()
            });
        }
        restart_desktop(&app);
    }
    Ok(Some(offered))
}

#[tauri::command]
async fn desktop_cache(app: tauri::AppHandle, apply: bool) -> Result<u64, String> {
    use tauri_plugin_dialog::DialogExt;
    if env!("HARNESS_BUILD_MODE") != "release" {
        return Err("Cache cleanup is available in installed releases.".into());
    }
    let bridge = app.state::<Arc<Bridge>>();
    let home = bridge
        .helper_runtime
        .lock()
        .await
        .as_ref()
        .ok_or("Local runtime is unavailable")?
        .home()
        .to_owned();
    let cleanup = async {
        if apply {
            // Release our cache lease only after the control helper has finished.
            bridge.shutdown().await?;
            bridge.helper_runtime.lock().await.take();
        }
        tauri::async_runtime::spawn_blocking(move || {
            harness_bootstrap::old_cache_bytes(&home, env!("HARNESS_PRODUCT_VERSION"), apply)
                .map_err(|error| format!("{error:#}"))
        })
        .await
        .map_err(|error| error.to_string())?
    }
    .await;
    if apply {
        // After shutdown the webview cannot reconnect, even if another process owns the cache.
        if let Err(error) = &cleanup {
            app.dialog()
                .message(error.clone())
                .title("Cache cleanup failed")
                .blocking_show();
        }
        restart_desktop(&app);
    }
    cleanup
}

fn restart_desktop(app: &tauri::AppHandle) {
    app.state::<Arc<Bridge>>()
        .relaunch
        .store(true, Ordering::Release);
    #[cfg(target_os = "linux")]
    app.exit(0);
    #[cfg(not(target_os = "linux"))]
    app.request_restart();
}

fn finish_desktop(app: &tauri::AppHandle) -> bool {
    let bridge = app.state::<Arc<Bridge>>();
    match tauri::async_runtime::block_on(bridge.shutdown()) {
        Ok(()) => true,
        Err(error) => {
            eprintln!("Desktop shutdown failed: {error}");
            false
        }
    }
}

/// Starts the installed update like a fresh manual launch. The relaunched
/// AppImage must not inherit the running launcher's bundled library
/// environment: `LD_LIBRARY_PATH` pointing into the mount makes host binaries
/// in the new instance's launcher chain (`/usr/bin/env`, `dirname`, ...) load
/// the bundled libsystemd and die on newer hosts before the app starts.
#[cfg(target_os = "linux")]
fn relaunch_desktop(app: &tauri::AppHandle) -> Result<(), String> {
    let env = app.env();
    let path = tauri::process::current_binary(&env).map_err(|error| error.to_string())?;
    relaunch_command(&path, env.args_os.iter().skip(1).cloned())
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[cfg(target_os = "linux")]
fn relaunch_command(
    path: &std::path::Path,
    args: impl IntoIterator<Item = impl AsRef<std::ffi::OsStr>>,
) -> std::process::Command {
    let mut command = std::process::Command::new(path);
    command.args(args);
    for key in [
        "LD_LIBRARY_PATH",
        "PYTHONHOME",
        "PYTHONPATH",
        "APPIMAGE",
        "APPDIR",
    ] {
        command.env_remove(key);
    }
    command
}

fn main() {
    #[cfg(not(dev))]
    {
        let mut arguments = std::env::args();
        let _executable = arguments.next();
        let command = arguments.next();
        if command.as_deref() == Some("--prepare-runtime") {
            let result = (|| {
                let request = arguments
                    .next()
                    .ok_or_else(|| anyhow::anyhow!("Missing preparation request"))?;
                if arguments.next().is_some() {
                    anyhow::bail!("Unexpected preparation arguments");
                }
                runtime::preparation_process(&request)
            })();
            if let Err(error) = result {
                eprintln!("Runtime preparation failed: {error:#}");
                std::process::exit(1);
            }
            return;
        }
    }
    let mut context = tauri::generate_context!();
    let window = context
        .config_mut()
        .app
        .windows
        .iter_mut()
        .find(|window| window.label == "main")
        .expect("Desktop main window configuration is missing");
    window.transparent = cfg!(any(windows, target_os = "macos"));
    if cfg!(dev) {
        window.title = "Harness (Dev)".into();
    }
    window.no_redirection_bitmap = cfg!(windows);
    #[cfg(target_os = "macos")]
    {
        window.title_bar_style = tauri::TitleBarStyle::Overlay;
        window.hidden_title = true;
    }

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_decoration::init());
    let builder = if env!("HARNESS_BUILD_MODE") == "release" {
        builder.plugin(tauri_plugin_updater::Builder::new().build())
    } else {
        builder
    };
    let application = builder
        .manage(Arc::new(Bridge::default()))
        .setup(appearance::install)
        .invoke_handler(tauri::generate_handler![
            appearance::window_material,
            appearance::window_decorate,
            appearance::window_modal,
            image_input::read_image_paths,
            server_connect,
            server_write,
            server_ack,
            server_disconnect,
            desktop_update,
            desktop_cache,
            reveal_host_settings,
            connection_command,
            cancel_connection_command
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                window.app_handle().exit(0);
            }
        })
        .build(context)
        .expect("Could not build the Harness desktop application");
    let code = application.run_return(move |app, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            let relaunch = app.state::<Arc<Bridge>>().relaunch.load(Ordering::Acquire);
            let shutdown = finish_desktop(app);
            // Tauri restarts after this callback returns. Linux relaunches the AppImage here.
            #[cfg(target_os = "linux")]
            {
                if relaunch {
                    if let Err(error) = relaunch_desktop(app) {
                        eprintln!("Desktop relaunch failed: {error}");
                    }
                }
            }
            if !shutdown && !relaunch {
                app.cleanup_before_exit();
                std::process::exit(1);
            }
        }
    });
    std::process::exit(code);
}

#[cfg(all(test, target_os = "linux"))]
mod relaunch_tests {
    use super::relaunch_command;
    use std::process::Command;

    #[test]
    fn relaunch_command_strips_the_launcher_environment() {
        let command = relaunch_command(std::path::Path::new("/bin/true"), ["argument"]);
        let envs: std::collections::HashMap<std::ffi::OsString, Option<std::ffi::OsString>> =
            command
                .get_envs()
                .map(|(key, value)| (key.to_os_string(), value.map(|v| v.to_os_string())))
                .collect();
        for key in [
            "LD_LIBRARY_PATH",
            "PYTHONHOME",
            "PYTHONPATH",
            "APPIMAGE",
            "APPDIR",
        ] {
            assert_eq!(
                envs.get(std::ffi::OsStr::new(key)),
                Some(&None),
                "{key} must not reach the relaunched app"
            );
        }
        let args: Vec<_> = command.get_args().map(|arg| arg.to_os_string()).collect();
        assert_eq!(args, [std::ffi::OsString::from("argument")]);
    }

    /// Runs the relaunch spawn from a poisoned environment in a child test
    /// process and observes the grandchild, mirroring the bridge fixture in
    /// `runtime.rs`.
    #[test]
    fn relaunched_process_sees_a_clean_environment() {
        let output = Command::new(std::env::current_exe().expect("test binary"))
            .args([
                "--exact",
                "relaunch_tests::environment_fixture",
                "--nocapture",
            ])
            .env("HARNESS_RELAUNCH_ENV_FIXTURE", "host")
            .env("LD_LIBRARY_PATH", "poison-libraries")
            .env("PYTHONHOME", "poison-python")
            .env("PYTHONPATH", "poison-path")
            .env("APPIMAGE", "/tmp/poison.AppImage")
            .env("APPDIR", "/tmp/poison.AppDir")
            .output()
            .expect("fixture process");
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn environment_fixture() {
        if std::env::var("HARNESS_RELAUNCH_ENV_FIXTURE").as_deref() != Ok("host") {
            return;
        }
        let output = relaunch_command(
            std::path::Path::new("/bin/sh"),
            [
                "-c",
                r#"printf '%s|%s|%s|%s|%s' "$LD_LIBRARY_PATH" "$PYTHONHOME" "$PYTHONPATH" "$APPIMAGE" "$APPDIR""#,
            ],
        )
        .output()
        .expect("probe process");
        assert!(output.status.success());
        assert_eq!(String::from_utf8_lossy(&output.stdout), "||||");
    }
}
