const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const gradle = fs.readFileSync(path.join(root, 'flutter_app/android/app/build.gradle.kts'), 'utf8');
const wrapper = fs.readFileSync(path.join(root, 'flutter_app/lib/main.dart'), 'utf8');

test('the release build is signed, so its APK can actually be installed', () => {
  assert.doesNotMatch(gradle, /signingConfig = null/);
  assert.match(gradle, /release \{\s*signingConfig = signingConfigs\.getByName\("release"\)/);
  assert.match(gradle, /create\("release"\)/);
  // A Play key is used when it exists; otherwise the app's permanent key.
  assert.match(gradle, /rootProject\.file\("key\.properties"\)/);
  assert.match(gradle, /storeFile = file\("voicecut-debug\.keystore"\)/);
});

test('a shared file is never deleted before the receiving app has read it', () => {
  // shareXFiles returns before the cloud app finishes reading, so any delete
  // in a finally block there truncated videos to their first seconds.
  const shareCalls = [...wrapper.matchAll(/await Share\.shareXFiles\([\s\S]{0,400}?\n\s*\}/g)].map((m) => m[0]);
  assert.ok(shareCalls.length >= 2, 'expected the subtitle and export share calls');
  for (const block of shareCalls) {
    assert.doesNotMatch(block, /finally\s*\{[\s\S]*?file\.delete\(\)/);
  }
  assert.match(wrapper, /Never delete a shared file/);
  assert.match(wrapper, /_cleanupStaleExports/);
});

test('completion notifications use one high channel with the device sound', () => {
  assert.match(wrapper, /AndroidNotificationChannel\(\s*'voicecut_jobs'/);
  assert.match(wrapper, /playSound: true/);
  assert.match(wrapper, /enableVibration: true/);
  assert.match(wrapper, /createNotificationChannel\(_jobChannel\)/);
  // No synthesised tone, oscillator or online sound lookup.
  assert.doesNotMatch(wrapper, /Oscillator|AudioTrack\(|https?:\/\/[^"']*\.(mp3|wav|ogg)/);
});

test('the same finished job replaces its own notification instead of stacking', () => {
  assert.match(wrapper, /int _notificationId\(String title\)/);
  assert.match(wrapper, /notificationsPlugin\.show\(_notificationId\(title\)/);
  assert.doesNotMatch(wrapper, /notificationsPlugin\.show\(DateTime\.now\(\)/);
});

test('the network security config is valid, so release lint does not fail the build', () => {
  // Android lint fails the release build when a <domain> has no includeSubdomains.
  const xml = fs.readFileSync(path.join(root, 'flutter_app/android/app/src/main/res/xml/network_security_config.xml'), 'utf8');
  const domains = [...xml.matchAll(/<domain(?![\w-])([^>]*)>/g)];
  assert.ok(domains.length > 0, 'expected the localhost development domain');
  for (const d of domains) assert.match(d[1], /includeSubdomains="true"/);
  // The app itself still refuses cleartext everywhere except that domain.
  assert.match(xml, /<base-config cleartextTrafficPermitted="false" \/>/);
});
