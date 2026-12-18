import { SettingsGroup } from "./settings-layout.tsx";
import { useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Button, Confirmation } from "../ui.tsx";

export function DesktopUpdates() {
  const [version, setVersion] = useState<string | null>(null);
  const [busy, setBusy] = useState<"update" | "cache" | null>(null);
  const [notice, setNotice] = useState("");
  const [cache, setCache] = useState<number | string>("");
  const [confirming, setConfirming] = useState(false);
  if (!isTauri()) return null;
  async function update(install: boolean) {
    setBusy("update");
    setNotice("");
    try {
      const available = await invoke<string | null>("desktop_update", {
        version: install ? version : null,
      });
      setVersion(available);
      setNotice(
        install
          ? "Restarting after update…"
          : available
            ? `Version ${available} is available.`
            : "Harness is up to date.",
      );
    } catch (cause) {
      setVersion(null);
      setNotice(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  }
  async function checkCache(apply: boolean) {
    setBusy("cache");
    try {
      const bytes = await invoke<number>("desktop_cache", { apply });
      setCache(apply ? "Restarting Harness…" : bytes);
    } catch (cause) {
      setCache(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  }
  const size =
    typeof cache === "number" && cache > 0
      ? (cache / 1_000_000).toLocaleString(undefined, { maximumSignificantDigits: 3 }) + " MB"
      : null;
  return (
    <>
      <SettingsGroup title="Desktop updates">
        <p className="muted">Installing an update restarts Harness.</p>
        <div className="button-row">
          <Button
            loading={busy === "update"}
            disabled={busy !== null}
            onClick={() => void update(false)}
          >
            Check for updates
          </Button>
          {version && (
            <Button disabled={busy !== null} onClick={() => void update(true)}>
              Install {version} and restart
            </Button>
          )}
        </div>
        {notice && <p role="status">{notice}</p>}
      </SettingsGroup>
      <SettingsGroup title="Release cache">
        <p className="muted">Free up space by deleting older versions of Harness on this device.</p>
        <div className="button-row">
          <Button
            loading={busy === "cache"}
            disabled={busy !== null}
            onClick={() => void checkCache(false)}
          >
            Check cache size
          </Button>
          {size && (
            <Button disabled={busy !== null} onClick={() => setConfirming(true)}>
              Delete all and restart…
            </Button>
          )}
        </div>
        {cache !== "" && (
          <p role="status">
            {size ? `${size} can be freed.` : cache === 0 ? "No old releases to delete." : cache}
          </p>
        )}
        <Confirmation
          open={confirming}
          onOpenChange={setConfirming}
          title="Delete all old releases and restart?"
          description="Harness will restart. Servers that normally stop on exit will shut down, interrupting running work. Your conversations and settings are kept."
          confirmLabel="Delete all and restart"
          onConfirm={() => void checkCache(true)}
        />
      </SettingsGroup>
    </>
  );
}
