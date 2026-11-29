# In-app updates

Installed Windows copies check GitHub for a newer alpha shortly after the library loads. When one exists, an **Update available** dialog shows the new version and its release notes, with **Install and restart** and **Later**. Install downloads the installer (with progress), runs it in passive mode, and the installer restarts SongBookMuse. Offline machines and failed checks stay silent. Android never checks.

## How it works

- The app uses the official Tauri 2 updater (`tauri-plugin-updater`) and `tauri-plugin-process` for relaunch, desktop only (`src-tauri/src/updater.rs`, `ui/UpdatePrompt.tsx`, capability `src-tauri/capabilities/updater.json`).
- It reads `https://github.com/gayancc/SongBookMuse/releases/download/updater/latest.json`. Alpha releases are GitHub pre-releases, so `/releases/latest` never points at them; the release workflow keeps `latest.json` on a fixed pre-release tagged `updater` instead. Do not delete that pre-release.
- Every download is checked against a minisign signature with the public key built into the app. `tauri.conf.json` commits an empty key; the release workflow merges the real one from the `TAURI_UPDATER_PUBKEY` variable. Local and debug builds therefore have no key and never register the updater.

## One-time setup: signing keys

1. Generate the key pair on your own machine, outside the repository. Choose a password when asked and keep it.

   ```powershell
   npm run tauri signer generate -- -w "$env:USERPROFILE\.tauri\songbookmuse-updater.key"
   ```

   This writes `songbookmuse-updater.key` (private) and `songbookmuse-updater.key.pub` (public). Back up both and the password. If the private key is lost, installed copies can never be updated again; users would have to reinstall by hand.

2. In GitHub, open **Settings → Secrets and variables → Actions** for `gayancc/SongBookMuse` and add:

   | Kind | Name | Value |
   |------|------|-------|
   | Secret | `TAURI_SIGNING_PRIVATE_KEY` | Full contents of `songbookmuse-updater.key` |
   | Secret | `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | The password from step 1 |
   | Variable | `TAURI_UPDATER_PUBKEY` | Full contents of `songbookmuse-updater.key.pub` |

   The release workflow stops with a clear error if the private key secret or the public key variable is missing. Never commit either key file.

## Publishing an update

1. Bump the version in `Cargo.toml` (workspace), `package.json` and `src-tauri/tauri.conf.json`, commit and push.
2. Create a GitHub release whose tag contains `alpha` (for example `v0.2.0-alpha.4`), mark it as a pre-release, write the release notes and publish it. The notes are what the update dialog shows.
3. The **Alpha release** workflow builds the signed installer and attaches `SongBookMuse_<version>_x64-setup.exe`, its `.sha256` and `.sig`, and `latest.json`. It then copies `latest.json` to the `updater` pre-release (creating it the first time). Re-running an older release never replaces a newer manifest.

The first update-enabled release has to be installed by hand: copies from before it have no updater. Every later release reaches them automatically.
