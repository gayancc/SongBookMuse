# Android and Google Play

SongBookMuse ships to Android phones and tablets through Google Play. The same React UI runs in the
Android system WebView. Desktop-only features are compiled out on Android: MIDI cues (`midir`) and
the in-app updater (Play delivers updates).

## Version codes

Play needs a strictly higher `versionCode` for every upload, and Tauri's default ignores the
`-alpha.N` part. `scripts/android-version.mjs` derives the code from the full version:

| Version | versionCode |
|---|---|
| 0.2.0-alpha.5 | 200005 |
| 0.2.0-beta.1 | 200301 |
| 0.2.0-rc.1 | 200601 |
| 0.2.0 | 200999 |
| 1.4.2-alpha.3 | 10402003 |

`node scripts/android-version.mjs [version]` writes `android.conf.json`, which is passed to the build
with `--config`. Tests: `npm run test:scripts`.

## One-time setup (owner only)

1. **Play developer account.** Create one at <https://play.google.com/console> ($25 one-time) and
   create an app with package name `com.songbookmuse.muse`.
2. **Upload key.** Create it yourself and keep it, and its passwords, out of the repository:

   ```powershell
   keytool -genkeypair -v -keystore "$env:USERPROFILE\songbookmuse-upload.jks" -keyalg RSA -keysize 2048 -validity 10000 -alias upload
   ```

   Back the file up. With Play App Signing (the default), Google holds the app signing key and this
   is only the upload key; a lost upload key can be reset through Play support.
3. **Local signing (optional).** Create `src-tauri/gen/android/keystore.properties` (git-ignored):

   ```properties
   storeFile=C:/Users/<you>/songbookmuse-upload.jks
   storePassword=...
   keyAlias=upload
   keyPassword=...
   ```

4. **CI secrets** (GitHub → Settings → Secrets and variables → Actions → Secrets):

   | Secret | Value |
   |---|---|
   | `ANDROID_KEYSTORE_BASE64` | `[Convert]::ToBase64String([IO.File]::ReadAllBytes("$env:USERPROFILE\songbookmuse-upload.jks"))` |
   | `ANDROID_KEYSTORE_PASSWORD` | keystore password |
   | `ANDROID_KEY_ALIAS` | `upload` |
   | `ANDROID_KEY_PASSWORD` | key password |

   Until `ANDROID_KEYSTORE_BASE64` exists, the release workflow skips the Android job with a notice.
5. **First upload by hand.** Google requires the first bundle to be uploaded in Play Console. Publish
   a release, download `SongBookMuse_<version>_android.aab` from it, and upload it to the
   **Internal testing** track. Complete the store listing, privacy policy, content rating, data safety
   and target audience pages there.
6. **Automatic uploads (optional).** Create a Google Cloud service account, grant it release access
   in Play Console (Users and permissions), and store its JSON key as secret
   `PLAY_SERVICE_ACCOUNT_JSON`. Repository variables `PLAY_TRACK` (default `internal`) and
   `PLAY_RELEASE_STATUS` (default `draft`; set `completed` once the app has been published on that
   track) control where releases go.

## Each release

Publishing a GitHub alpha release (see [UPDATES.md](UPDATES.md)) now also builds the signed App
Bundle, attaches it to the release and, when `PLAY_SERVICE_ACCOUNT_JSON` is set, uploads it to Play.

## Local builds

Needs JDK 17, the Android SDK and NDK 28.2.13676358 (`ANDROID_HOME`, `NDK_HOME`, `JAVA_HOME`).

```powershell
node scripts/android-version.mjs
npm run tauri -- android build --aab --config android.conf.json
```

Emulator APK for testing: `npm run tauri -- android build --debug --apk --target x86_64`.
When the checkout and the Cargo registry are on different drives, set
`ORG_GRADLE_PROJECT_kotlin.incremental=false` (see [BUILD.md](BUILD.md)).
