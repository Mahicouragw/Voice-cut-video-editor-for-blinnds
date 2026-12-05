const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const dart = fs.readFileSync(path.join(root, 'flutter_app/lib/main.dart'), 'utf8');
const page = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

test('app wrapper keeps TalkBack inside the page with a reload button', () => {
  assert.match(dart, /useHybridComposition: true/);
  assert.match(dart, /tooltip: 'Reload page'/);
  assert.match(dart, /SemanticsService\.announce\('VoiceCut editor loaded\.'/);
  assert.match(dart, /then tap Retry\./);
  assert.match(dart, /ElevatedButton\(onPressed: retry/);
});

test('opening a project puts the screen-reader cursor on Play', () => {
  assert.match(html, /<main id="main-content" tabindex="-1">/);
  assert.match(page, /\$\('#btnPlay'\)\?\.focus\(\{preventScroll:true\}\)/);
});

test('closing the toolbar moves TalkBack from Reload/Check for updates into the page', () => {
  const activity = fs.readFileSync(
    path.join(root, 'flutter_app/android/app/src/main/kotlin/com/mahicouragw/voicecut_studio/MainActivity.kt'),
    'utf8'
  );
  // The way out of the toolbar is the first control TalkBack meets.
  assert.match(dart, /leading: IconButton\(/);
  assert.match(dart, /tooltip: 'Close toolbar and go to the editor'/);
  assert.match(dart, /Icons\.close/);
  // Closing hides the native bar instead of leaving its two buttons in reach.
  assert.match(dart, /bool _toolbarHidden = false;/);
  assert.match(dart, /appBar: _toolbarHidden\s*\?\s*null/);
  assert.match(dart, /if \(_toolbarHidden\) _showToolbarBar\(\)/);
  assert.match(dart, /label: const Text\('Show toolbar'\)/);
  // Android gives the WebView accessibility focus; a DOM focus() cannot do it.
  assert.match(dart, /const MethodChannel a11yChannel = MethodChannel\('voicecut\/a11y'\)/);
  assert.match(dart, /invokeMethod<bool>\('focusContent'\)/);
  assert.match(dart, /'Toolbar closed\. You are in the editor content\.'/);
  assert.match(activity, /"focusContent" -> result\.success\(focusWebContent\(\)\)/);
  assert.match(activity, /AccessibilityNodeInfo\.ACTION_ACCESSIBILITY_FOCUS/);
  assert.match(activity, /webView\.requestFocus\(\)/);
});

test('an available update is a reachable banner, never a dialog at launch', () => {
  assert.match(dart, /Widget _updateBanner\(UpdateInfo info\)/);
  assert.match(dart, /if \(auto && !info\.forceUpdate\)/);
  assert.match(dart, /handlerName: 'checkForUpdates'/);
  assert.match(dart, /handlerName: 'appVersion'/);
  assert.match(dart, /TextButton\(onPressed: \(\) => _checkForUpdates\(\), child: const Text\('Check for updates'\)\)/);
});
