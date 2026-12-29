const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {safeFileName} = require('../web/core');

const root = path.join(__dirname, '..');
const page = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');

// ---- File names ----------------------------------------------------------
test('download and share names are file names, never HTML', () => {
  // A project called "Tom & Jerry" used to be shared as "Tom &amp; Jerry.mp4"
  // because the HTML escaper was used on a file name.
  assert.equal(safeFileName('Tom & Jerry'), 'Tom & Jerry');
  assert.equal(safeFileName('a<b>c"d'), 'a b c d');
  assert.equal(safeFileName('holiday/clip:1*2?'), 'holiday clip 1 2');
  assert.equal(safeFileName('back\\slash|pipe'), 'back slash pipe');
  assert.equal(safeFileName('  spaced   out  '), 'spaced out');
  assert.equal(safeFileName('lead\ncontrol\u0000chars'), 'lead control chars');
  assert.equal(safeFileName('...dots'), 'dots');
  assert.equal(safeFileName(''), 'VoiceCut video');
  assert.equal(safeFileName('   '), 'VoiceCut video');
  assert.equal(safeFileName(null), 'VoiceCut video');
  assert.equal(safeFileName('x'.repeat(500)).length, 80);
  assert.equal(safeFileName('x'.repeat(500), 'fallback', 10).length, 10);
});

test('the editor uses the shared file-name helper for downloads and shares', () => {
  assert.match(page, /const safeFileName = \(name, fallback\) => VoiceCutCore\.safeFileName\(name, fallback\);/);
  assert.match(page, /const downloadFileName = \(name, fallback\) => safeFileName\(name, fallback\)\.replace\(\/\\s\+\/g, '_'\);/);
  assert.match(page, /a\.download=`\$\{downloadFileName\(project\.name, 'VoiceCut video'\)\}_export\./);
  assert.match(page, /new File\(\[exportedBlob\], `\$\{safeFileName\(project\.name, 'VoiceCut video'\)\}/);
  // The old share line HTML-escaped the file name; that exact pattern is gone.
  assert.doesNotMatch(page, /`\$\{escapeHTML\(project\.name\)\}\.\$\{VoiceCutCore\.extension/);
});

test('the delete-project confirmation passes a plain name to textContent', () => {
  // showConfirm writes with textContent, so pre-escaping made TalkBack read
  // "Tom and amp Jerry".
  assert.match(page, /showConfirm\(`Delete project \$\{project\.name\}\? This cannot be undone\.`/);
});

// ---- OfflineAudioContext fallback ---------------------------------------
test('offline decoding falls back to the webkit-prefixed constructor safely', () => {
  // An unprefixed reference throws ReferenceError in Safari, where only
  // webkitOfflineAudioContext exists.
  assert.match(page, /const DecCtx = window\.OfflineAudioContext \|\| window\.webkitOfflineAudioContext;/);
  assert.doesNotMatch(page, /\|\| webkitOfflineAudioContext;/);
});

// ---- Numeric input guards ------------------------------------------------
test('a cleared volume box cannot store NaN on a clip', () => {
  const start = page.indexOf('function updateSelectedClipVolume');
  assert.ok(start > 0, 'updateSelectedClipVolume exists');
  const body = page.slice(start, start + 700);
  assert.match(body, /const value = Number\(vol\);/);
  assert.match(body, /if \(!Number\.isFinite\(value\)\)/);
});

test('an invalid clip start or end time is refused instead of storing NaN', () => {
  const start = page.indexOf("$('#selStartTime').addEventListener");
  assert.ok(start > 0, 'start-time handler exists');
  const body = page.slice(start, start + 1200);
  assert.match(body, /const blank = !String\(e\.target\.value \|\| ''\)\.trim\(\);/);
  assert.match(body, /if \(blank \|\| !Number\.isFinite\(value\) \|\| value < 0\)/);
  assert.match(body, /if\(!Number\.isFinite\(newEnd\) \|\| newDur<=0\.05\)/);
});

test('preference writes cannot break the editor when storage is unavailable', () => {
  const start = page.indexOf('function savePrefs(patch){');
  assert.ok(start > 0, 'savePrefs exists');
  const body = page.slice(start, start + 400);
  assert.match(body, /try \{ localStorage\.setItem/);
  assert.match(body, /catch \(e\)/);
});
