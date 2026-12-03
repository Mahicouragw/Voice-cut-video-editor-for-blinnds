# In-app APK updates

The app checks `version.json` on launch (and from the “Check for updates” button
in the top bar), downloads a newer APK into its own cache, and hands it to
Android's package installer. Nothing is ever written to public Downloads, and
cached installers are deleted on the next start.

## What is already wired up

| Piece | Where |
| --- | --- |
| Version check, download, cleanup, installer bridge | `lib/app_updater.dart` |
| Update dialog, progress, permission retry, accessibility announcements | `lib/main.dart` |
| Native bridge (`versionCode`, `canInstall`, `openInstallSettings`, `installApk`, `openUrl`) | `android/app/src/main/kotlin/com/mahicouragw/voicecut_studio/MainActivity.kt` |
| `REQUEST_INSTALL_PACKAGES` permission and `FileProvider` | `android/app/src/main/AndroidManifest.xml` |
| FileProvider path (`cache-path updates/`) | `android/app/src/main/res/xml/file_paths.xml` |
| Published manifest | `version.json` in the repository root (served by GitHub Pages) |

The manifest URL is `.../Voice-cut-video-editor-for-blinnds/version.json`, the
same site the editor loads.

## version.json

```json
{
  "version_name": "2.43.1",
  "version_code": 24,
  "title": "Update to the latest version",
  "changelog": "What changed in this build.",
  "apk_url": "https://github.com/Mahicouragw/Voice-cut-video-editor-for-blinnds/releases/download/v2.43.1/voicecut-studio-2.43.1-release.apk",
  "apk_fallbacks": [],
  "force_update": false
}
```

`version_code` must be greater than the installed build for the panel to appear;
`force_update: true` makes the panel impossible to dismiss. `apk_fallbacks` is
optional: extra http(s) links that are tried, in order, if `apk_url` fails.

## Why a download cannot quietly fail

- Every link is tried twice, each with a fresh connection and a User-Agent.
- The transfer fails fast when the server sends nothing for 30 seconds, when the
  file is shorter than `Content-Length` (a truncated APK is what makes Android
  report a package parsing error), when it is under 512 KB, or when it does not
  start with the `PK\x03\x04` ZIP header. Nothing invalid reaches the installer.
- If every attempt fails, the panel says why and offers **Try again** and
  **Download in browser**, so the same APK can always be fetched another way.

## Every release

1. Bump `version:` in `flutter_app/pubspec.yaml` (`2.43.0+23` means versionName
   2.43.0, versionCode 23) and `package.json`. `version_code` must increase with
   every release.
2. Build and sign the APK, then attach it to a `v<version_name>` release.
3. Update `version.json` (name, code, changelog, `apk_url`) and merge it so the
   Pages deploy publishes it. `node --test tests/version-manifest.test.js`
   fails if the manifest and pubspec disagree.
4. Sign every APK with the **same keystore** as the installed app. Android
   refuses an in-place upgrade signed by a different key, so the installer opens
   and then fails with “package appears to be invalid”. The repository's
   permanent debug keystore (`flutter_app/android/app/voicecut-debug.keystore`)
   is what the published APKs use; a Play Store release needs the same key that
   shipped the installed build.
