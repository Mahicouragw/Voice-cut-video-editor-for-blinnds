const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'version.json'), 'utf8'));
const pubspec = fs.readFileSync(path.join(root, 'flutter_app/pubspec.yaml'), 'utf8');
const updater = fs.readFileSync(path.join(root, 'flutter_app/lib/app_updater.dart'), 'utf8');
const main = fs.readFileSync(path.join(root, 'flutter_app/lib/main.dart'), 'utf8');
const activity = fs.readFileSync(
  path.join(root, 'flutter_app/android/app/src/main/kotlin/com/mahicouragw/voicecut_studio/MainActivity.kt'), 'utf8');
const androidManifest = fs.readFileSync(path.join(root, 'flutter_app/android/app/src/main/AndroidManifest.xml'), 'utf8');
const filePaths = fs.readFileSync(path.join(root, 'flutter_app/android/app/src/main/res/xml/file_paths.xml'), 'utf8');

test('version.json advertises a valid current or newer APK', () => {
  const found = pubspec.match(/^version: (\d+\.\d+\.\d+)\+(\d+)$/m);
  assert.ok(found, 'pubspec must declare versionName+versionCode');
  assert.match(manifest.version_name, /^\d+\.\d+\.\d+$/);
  assert.ok(Number.isInteger(manifest.version_code) && manifest.version_code >= Number(found[2]),
    'the published update must not be older than this wrapper');
  // The manifest is intentionally allowed to describe a newer APK than this
  // checkout: that is how an older installed wrapper discovers an update.
  assert.match(manifest.apk_url, new RegExp('/releases/download/v' + manifest.version_name.replace(/\./g, '\\.') + '/'));
  assert.ok(manifest.apk_url.endsWith('.apk'), 'the manifest must point at an APK');
  assert.equal(manifest.force_update, false);
  assert.ok(manifest.title.length > 0);
  assert.ok(manifest.changelog.length > 10);
});

test('the published site ships version.json where the app looks for it', () => {
  const build = fs.readFileSync(path.join(root, 'scripts/build.js'), 'utf8');
  assert.match(build, /version\.json/);
  assert.match(updater, /mahicouragw\.github\.io\/Voice-cut-video-editor-for-blinnds\/version\.json/);
});

test('the app checks the manifest on launch and on demand', () => {
  assert.match(updater, /version\.json/);
  assert.match(updater, /data\['version_code'\]/);
  assert.match(updater, /code <= installedVersionCode/);
  assert.match(updater, /force_update/);
  assert.match(main, /_checkForUpdates\(auto: true\)/);
  assert.match(main, /Check for updates/);
  // A forced update cannot be dismissed with the back button.
  assert.match(main, /canPop: !info\.forceUpdate/);
});

test('the installer is downloaded into the private cache and overwritten', () => {
  assert.match(updater, /\$\{cache\.path\}\/updates/);
  assert.match(updater, /update\.apk/);
  assert.match(updater, /FileMode\.write/);
  assert.match(updater, /clearCachedApk/);
  assert.match(main, /UpdateService\.clearCachedApk\(\)/);
});

test('a download that fails is retried, verified and never a dead end', () => {
  // Every manifest link is tried twice before the panel gives up.
  assert.match(updater, /for \(final url in info\.apkUrls\)/);
  assert.match(updater, /attempt < 2/);
  assert.match(updater, /apk_fallbacks/);
  // A truncated transfer or an error page is caught before the installer opens.
  assert.match(updater, /length != total/);
  assert.match(updater, /0x50/);
  assert.match(updater, /_idleTimeout/);
  // The panel explains the failure and offers a retry and a browser download.
  assert.match(main, /_showUpdateTrouble/);
  assert.match(main, /Download in browser/);
  assert.match(main, /UpdateService\.openInBrowser/);
  assert.match(activity, /ACTION_VIEW/);
  assert.match(updater, /openInBrowser/);
});

test('the installer is opened through FileProvider from cache-path updates', () => {
  assert.match(androidManifest, /REQUEST_INSTALL_PACKAGES/);
  assert.match(androidManifest, /androidx\.core\.content\.FileProvider/);
  assert.match(androidManifest, /applicationId\}\.updates/);
  assert.match(filePaths, /<cache-path name="updates" path="updates\/" \/>/);
  assert.match(activity, /canRequestPackageInstalls/);
  assert.match(activity, /ACTION_MANAGE_UNKNOWN_APP_SOURCES/);
  assert.match(activity, /application\/vnd\.android\.package-archive/);
  assert.match(activity, /FLAG_GRANT_READ_URI_PERMISSION/);
  // A blank or empty file is never handed to the installer.
  assert.match(activity, /file\.length\(\) <= 0L/);
});

test('update banner remains visible with the toolbar hidden and failed checks are not reported as up to date', () => {
  assert.match(main, /if \(_availableUpdate != null\) _updateBanner\(_availableUpdate!\)/);
  assert.doesNotMatch(main, /if \(!_toolbarHidden && _availableUpdate != null\)/);
  assert.match(updater, /The update information is invalid/);
  assert.match(updater, /Could not check for updates\. Check your connection/);
});
