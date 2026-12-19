use crate::{
    BuildIdentity, ExclusiveLock, FileUse, NodePin, ReleaseManifest,
    cache::{cache_directories, is_link, metadata_file},
    canonical_home, host_target, manifest,
    preparation::selected_server_directory,
};
use anyhow::{Context, Result, bail};
use semver::Version;
use std::{
    collections::HashSet,
    fs,
    path::Path,
    time::{Duration, Instant},
};

/// Count logical bytes from installed, superseded releases on this platform.
/// Apply always recomputes the plan under exclusive ownership; previews can be stale.
pub fn old_cache_bytes(home: &Path, current_version: &str, apply: bool) -> Result<u64> {
    let home = canonical_home(home)?;
    let (mut exclusive, _preview);
    if apply {
        exclusive = ExclusiveLock::new(&home, "cache-use")?;
        let discovery = home.join(".running-server/discovery.json");
        let start = Instant::now();
        while !exclusive.try_acquire()? {
            // The server unpublishes before teardown but holds its lease through exit.
            // Discovery only shortens the wait; the lock alone authorizes deletion.
            let elapsed = start.elapsed();
            if elapsed >= Duration::from_secs(20)
                || (elapsed >= Duration::from_secs(2) && discovery.try_exists()?)
            {
                bail!(
                    "Cache in use. Close other Harness clients and stop persistent servers first."
                );
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    } else {
        _preview = FileUse::shared(&home, "cache-use")?;
    }
    manifest::version(current_version)?;
    let current = Version::parse(current_version)?;
    let target = host_target()?;
    let suffix = format!("-{target}");
    let dev = format!("dev-{target}-");
    let mut remove = Vec::new();
    let mut pins = HashSet::new();
    for component in ["server", "cli"] {
        let directories = cache_directories(&home, component)?;
        let selected = if component == "server" {
            selected_server_directory(&home)?
        } else {
            None
        };
        let mut releases = Vec::new();
        for path in directories {
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if component == "server" && name.strip_prefix(&dev).is_some_and(valid_digest) {
                let identity: BuildIdentity = serde_json::from_slice(
                    &metadata_file(&path.join("build.json"), 64 * 1024)?
                        .context("Missing development build identity")?,
                )?;
                pins.insert(identity.node_version);
                continue;
            }
            let Some(version) = name
                .strip_suffix(&suffix)
                .filter(|v| manifest::version(v).is_ok())
            else {
                continue;
            };
            let Some(hash) = artifact_hash(&path)? else {
                continue;
            };
            let manifest: ReleaseManifest = serde_json::from_slice(
                &metadata_file(&path.join("release.json"), 1024 * 1024)?
                    .context("Missing cached release metadata")?,
            )?;
            let platform = manifest
                .targets
                .get(target)
                .context("Cached release lacks host target")?;
            let artifact = if component == "server" {
                &platform.server
            } else {
                &platform.cli
            };
            if manifest.format_version != 1
                || manifest.product_version != version
                || artifact.sha256 != hash
            {
                bail!("Mismatched cached release: {}", path.display());
            }
            manifest::version(&platform.node.version)?;
            let version = Version::parse(version)?;
            if selected.as_deref() == Some(name) {
                pins.insert(platform.node.version.clone());
            } else {
                releases.push((version, path, platform.node.version.clone()));
            }
        }
        // The CLI has no selection file and can lag behind the desktop.
        if component == "cli" {
            releases.sort_by(|a, b| a.0.cmp(&b.0));
            if let Some((_, _, node)) = releases.pop() {
                pins.insert(node);
            }
        }
        for (version, path, node) in releases {
            if version < current {
                remove.push(path);
            } else {
                pins.insert(node);
            }
        }
    }

    let bundled = Version::parse(&NodePin::bundled()?.version)?;
    for path in cache_directories(&home, "runtime/node")? {
        let Some(version) = path
            .file_name()
            .and_then(|n| n.to_str())
            .and_then(|n| n.strip_suffix(&suffix))
        else {
            continue;
        };
        if manifest::version(version).is_ok()
            && Version::parse(version)? < bundled
            && !pins.contains(version)
            && artifact_hash(&path)?.is_some()
        {
            remove.push(path);
        }
    }
    let mut bytes = 0;
    for path in &remove {
        bytes += directory_bytes(path)?;
    }
    if apply {
        for path in remove {
            fs::remove_dir_all(&path)
                .with_context(|| format!("Cannot remove {}", path.display()))?;
        }
    }
    Ok(bytes)
}

fn valid_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn artifact_hash(directory: &Path) -> Result<Option<String>> {
    Ok(metadata_file(&directory.join(".artifact-sha256"), 64)?
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .filter(|value| valid_digest(value)))
}

fn directory_bytes(path: &Path) -> Result<u64> {
    let mut bytes = 0;
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let meta = entry.metadata()?;
        // Official Node archives include symlinks. Count only the payload, never link targets.
        if is_link(&meta) {
            continue;
        }
        if meta.is_dir() {
            bytes += directory_bytes(&entry.path())?;
        } else if meta.is_file() {
            bytes += meta.len();
        }
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{path::PathBuf, sync::mpsc};

    fn install(home: &Path, component: &str, version: &str, node: &str) -> PathBuf {
        let target = host_target().unwrap();
        let path = home.join(component).join(format!("{version}-{target}"));
        fs::create_dir_all(&path).unwrap();
        let hash = "a".repeat(64);
        fs::write(path.join(".artifact-sha256"), &hash).unwrap();
        if component != "runtime/node" {
            let mut release: ReleaseManifest =
                serde_json::from_str(include_str!("../tests/fixtures/release.json")).unwrap();
            let mut platform = release.targets.remove("windows-x64").unwrap();
            platform.node.version = node.into();
            platform.server.sha256 = hash.clone();
            platform.cli.sha256 = hash;
            release.targets.insert(target.into(), platform);
            release.product_version = version.into();
            fs::write(
                path.join("release.json"),
                serde_json::to_vec(&release).unwrap(),
            )
            .unwrap();
        }
        path
    }

    #[test]
    fn cleanup_waits_for_an_unpublished_server_to_release_its_cache_lease() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let lease = crate::Cache::new(&home).unwrap();
        let old = install(&home, "server", "1.0.0", "15.0.0");
        // Shutdown can already have removed discovery before the desktop joins its helpers.
        fs::create_dir(home.join(".running-server")).unwrap();
        let expected = old_cache_bytes(&home, "2.0.0", false).unwrap();
        std::thread::scope(|scope| {
            let (done, result) = mpsc::channel();
            scope.spawn(move || done.send(old_cache_bytes(&home, "2.0.0", true)).unwrap());
            // Hold the real lease beyond the old two-second process-exit allowance.
            assert_eq!(
                result
                    .recv_timeout(Duration::from_millis(2500))
                    .unwrap_err(),
                mpsc::RecvTimeoutError::Timeout
            );
            assert!(old.exists());
            drop(lease);
            assert_eq!(result.recv().unwrap().unwrap(), expected);
        });
        assert!(!old.exists());
    }

    #[test]
    fn preview_and_exclusive_cleanup_preserve_selected_server_latest_cli_and_required_nodes() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        let lease = crate::Cache::new(&home).unwrap();
        let selected = install(&home, "server", "1.1.0", "16.0.0");
        fs::write(
            home.join("server/current.json"),
            serde_json::json!({
                "formatVersion": 1, "directory": selected.file_name().unwrap().to_str().unwrap()
            })
            .to_string(),
        )
        .unwrap();
        let keep = [
            selected,
            install(&home, "cli", "1.10.0", "17.0.0"),
            install(&home, "server", "2.0.0", "18.0.0"),
            install(&home, "server", "3.0.0", "19.0.0"),
            install(
                &home,
                "runtime/node",
                &NodePin::bundled().unwrap().version,
                "",
            ),
            install(&home, "runtime/node", "999.0.0", ""),
        ];
        let dev = home.join(format!(
            "server/dev-{}-{}",
            host_target().unwrap(),
            "a".repeat(64)
        ));
        fs::create_dir(&dev).unwrap();
        fs::write(dev.join("build.json"), serde_json::json!({
            "mode":"development","target":host_target().unwrap(),"productVersion":"0.1.0","nodeVersion":"20.0.0"
        }).to_string()).unwrap();
        for major in 16..=20 {
            install(&home, "runtime/node", &format!("{major}.0.0"), "");
        }
        let old = [
            install(&home, "server", "1.0.0", "15.0.0"),
            install(&home, "cli", "1.9.0", "15.0.0"),
            install(&home, "runtime/node", "15.0.0", ""),
        ];
        fs::create_dir(old[2].join("bin")).unwrap();
        fs::write(old[2].join("bin/node"), b"node").unwrap();
        let expected = 3 * 64
            + 4
            + old[..2]
                .iter()
                .map(|path| path.join("release.json").metadata().unwrap().len())
                .sum::<u64>();
        let unknown = home.join(format!("server/0.0.1-{}", host_target().unwrap()));
        fs::create_dir(&unknown).unwrap();
        fs::write(unknown.join("data"), b"keep").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&unknown, old[2].join("link")).unwrap();
        fs::create_dir(home.join(".running-server")).unwrap();
        fs::write(home.join(".running-server/discovery.json"), "{}").unwrap();
        assert_eq!(old_cache_bytes(&home, "2.0.0", false).unwrap(), expected);
        let error = old_cache_bytes(&home, "2.0.0", true).unwrap_err();
        assert!(error.to_string().contains("Cache in use"));
        assert!(old.iter().all(|item| item.exists()));
        drop(lease);
        assert_eq!(old_cache_bytes(&home, "2.0.0", true).unwrap(), expected);
        assert!(old.iter().all(|item| !item.exists()));
        assert!(keep.iter().all(|item| item.exists()));
        assert_eq!(fs::read_dir(home.join("runtime/node")).unwrap().count(), 7);
        assert!(dev.exists());
        assert!(unknown.join("data").exists());
        assert_eq!(old_cache_bytes(&home, "2.0.0", true).unwrap(), 0);
    }

    #[test]
    fn inconsistent_release_does_not_trigger_partial_deletion() {
        let temp = tempfile::tempdir().unwrap();
        let home = canonical_home(&temp.path().join("home")).unwrap();
        let old = install(&home, "server", "1.0.0", "15.0.0");
        let current = install(&home, "cli", "2.0.0", "16.0.0");
        fs::write(current.join(".artifact-sha256"), "b".repeat(64)).unwrap();
        assert!(old_cache_bytes(&home, "2.0.0", true).is_err());
        assert!(old.exists());
        assert!(current.exists());
    }
}
