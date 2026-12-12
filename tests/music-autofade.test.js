const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { autoMusicFadeGain } = require('../web/core');

const root = path.join(__dirname, '..');
const page = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');

test('automatic music fade leaves the track untouched while it is off', () => {
  assert.equal(autoMusicFadeGain(0, false, 2), 1);
  assert.equal(autoMusicFadeGain(0.5, false, 5), 1);
});

test('automatic music fade holds full level until the last seconds', () => {
  assert.equal(autoMusicFadeGain(30, true, 3), 1);
  assert.equal(autoMusicFadeGain(3, true, 3), 1);
});

test('automatic music fade ramps to silence over the chosen duration', () => {
  assert.equal(autoMusicFadeGain(1.5, true, 3), 0.5);
  assert.equal(autoMusicFadeGain(0.75, true, 3), 0.25);
  assert.equal(autoMusicFadeGain(0, true, 3), 0);
  assert.equal(autoMusicFadeGain(-1, true, 3), 0);
});

test('automatic music fade ignores a missing or nonsense duration', () => {
  assert.equal(autoMusicFadeGain(0.2, true, 0), 1);
  assert.equal(autoMusicFadeGain(0.2, true, -4), 1);
  assert.equal(autoMusicFadeGain(0.2, true, NaN), 1);
  assert.equal(autoMusicFadeGain(NaN, true, 3), 1);
});

test('automatic music fade is applied to music only, in preview and export', () => {
  // The scheduler that both preview and export run multiplies the music gain
  // by the shared envelope; nothing else is touched by it.
  assert.match(page, /if \(clip\.type==='music'\) \{\s*const autoFade = project\.musicAutoFade \|\| \{\};[\s\S]*?effectiveVolume \*= VoiceCutCore\.autoMusicFadeGain\(musicEnd - musicPosition, autoFade\.enabled === true, autoFade\.duration\);/);
  assert.match(page, /musicAutoFade: \{ enabled: false, duration: 2 \}/);
});

test('the fade controls have an on/off switch and a duration choice', () => {
  assert.match(html, /id="musicAutoFadeToggle"[^>]*type="checkbox"/);
  assert.match(html, /id="musicAutoFadeDuration"/);
  for (const v of ['1', '2', '3', '5', '8', '10']) {
    assert.match(html, new RegExp(`<option value="${v}">[^<]+</option>`));
  }
});

test('a fade never lands on a track the user has not selected', () => {
  assert.match(page, /\$\('#fadeInSelect'\)\.addEventListener\('change', \(e\)=>\{ const clip=project\.clips\.find\(c=>c\.id===selectedClipId\); if\(!clip\)\{ announce\('Select a music or voice-over track first/);
  assert.match(page, /\$\('#fadeOutSelect'\)\.addEventListener\('change', \(e\)=>\{ const clip=project\.clips\.find\(c=>c\.id===selectedClipId\); if\(!clip\)\{ announce\('Select a music or voice-over track first/);
});
