import { useEffect, useState } from "react";
import { check, type DownloadEvent, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { Modal } from "./components";
import { ownsWindowChrome } from "./WindowControls";

/** A slow or offline network must never hold the startup check open for long. */
const CHECK_TIMEOUT_MS = 15_000;

type Progress = { received: number; total: number | null };

/** Bytes received so far and, when the server sends a length, the download size. */
export function nextProgress(progress: Progress, event: DownloadEvent): Progress {
  switch (event.event) {
    case "Started": return { received: 0, total: event.data.contentLength ?? null };
    case "Progress": return { ...progress, received: progress.received + event.data.chunkLength };
    case "Finished": return { received: progress.total ?? progress.received, total: progress.total };
  }
}

function megabytes(bytes: number) {
  return (bytes / 1_048_576).toFixed(1) + " MB";
}

/**
 * Looks for a newer GitHub release once the library has loaded. Desktop only: Android and plain
 * browsers never check. Check failures (offline, no updater in this build) stay silent.
 */
export function UpdatePrompt() {
  const [update, setUpdate] = useState<Update | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [failure, setFailure] = useState("");
  const [restartNeeded, setRestartNeeded] = useState(false);

  useEffect(() => {
    if (!ownsWindowChrome) return;
    let obsolete = false;
    void check({ timeout: CHECK_TIMEOUT_MS })
      .then(found => { if (!obsolete) setUpdate(found); else void found?.close(); })
      .catch(() => { /* Startup checks are silent: offline machines and unsigned builds just skip. */ });
    return () => { obsolete = true; };
  }, []);

  if (!update) return null;
  const installing = progress !== null && !failure && !restartNeeded;

  async function install(target: Update) {
    setFailure("");
    setProgress({ received: 0, total: null });
    try {
      await target.downloadAndInstall(event => setProgress(current => nextProgress(current ?? { received: 0, total: null }, event)));
    } catch (error) {
      setFailure("The update could not be installed: " + String(error));
      setProgress(null);
      return;
    }
    // Windows installers close and restart the app themselves; other platforms restart here.
    await relaunch().catch(() => setRestartNeeded(true));
  }

  function later() {
    if (installing) return;
    void update?.close();
    setUpdate(null);
  }

  const notes = update.body?.trim();
  return <Modal title="Update available" className="update-window" close={later}>
    <p><b>SongBookMuse {update.version}</b> is ready to install. This copy is {update.currentVersion}.</p>
    {notes && <pre className="update-notes" aria-label="Release notes">{notes}</pre>}
    {failure && <p className="dialog-error" role="alert">{failure}</p>}
    {restartNeeded && <p role="status">The update is installed. Restart SongBookMuse to finish.</p>}
    {progress && !restartNeeded && <div className="update-progress">
      {/* Without a size the bar stays indeterminate rather than showing full. */}
      {progress.total
        ? <progress aria-label="Download progress" value={progress.received} max={progress.total}/>
        : <progress aria-label="Download progress"/>}
      <span>{progress.total ? `${megabytes(progress.received)} of ${megabytes(progress.total)}` : megabytes(progress.received)}</span>
    </div>}
    {restartNeeded
      ? <footer><button type="button" onClick={later}>Close</button></footer>
      : <footer>
        <button type="button" disabled={installing} onClick={later}>Later</button>
        <button type="button" className="primary" disabled={installing} onClick={() => void install(update)}>
          {installing ? "Installing…" : "Install and restart"}
        </button>
      </footer>}
  </Modal>;
}
