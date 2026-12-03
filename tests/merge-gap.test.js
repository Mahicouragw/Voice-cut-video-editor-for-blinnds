const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');
const merge = fs.readFileSync(path.join(root, 'web/merge.js'), 'utf8');
const mergeApi = require('../web/merge.js');

test('the merge panel offers 1, 2, 3, 4 seconds, a custom gap, and no gap', () => {
  assert.match(html, /id="mergeGap"/);
  for (const s of ['1', '2', '3', '4']) {
    assert.match(html, new RegExp('<option value="' + s + '"[^>]*>' + s + ' seconds?</option>'));
  }
  assert.match(html, /<option value="custom">Custom length<\/option>/);
  assert.match(html, /id="mergeGapCustom"/);
  assert.match(html, /id="mergeGapCustomWrap"/);
  // Merging stays gapless unless the user asks for a gap.
  assert.match(html, /<option value="0" selected>No gap/);
});

test('the chosen gap reaches the merge engine', () => {
  assert.match(app, /gapSeconds: gapSeconds/);
  assert.match(app, /function mergeGapSeconds\(\)/);
  // A custom value is read from its own field, not from the preset list.
  assert.match(app, /sel\.value === 'custom'/);
});

test('gap seconds are normalised so a bad value can never break a merge', () => {
  assert.equal(mergeApi.normaliseGapSeconds(0), 0);
  assert.equal(mergeApi.normaliseGapSeconds(undefined), 0);
  assert.equal(mergeApi.normaliseGapSeconds(''), 0);
  assert.equal(mergeApi.normaliseGapSeconds(-3), 0);
  assert.equal(mergeApi.normaliseGapSeconds('abc'), 0);
  assert.equal(mergeApi.normaliseGapSeconds(1), 1);
  assert.equal(mergeApi.normaliseGapSeconds('2.46'), 2.5);
  assert.equal(mergeApi.normaliseGapSeconds(999), 60);
});

test('a gap writes real black frames and real silence between clips only', () => {
  // Black picture, never a leftover frame from the clip before it.
  assert.match(merge, /scaleCtx\.fillStyle = '#000000';/);
  // Silence is pushed through the same stereo path as clip audio.
  assert.match(merge, /pushStereo\(new Float32Array\(n\), new Float32Array\(n\)\)/);
  // No gap after the last clip: it would just pad the end of the video.
  assert.match(merge, /if \(gapSec > 0 && ci \+ 1 < clips\.length\)/);
  assert.match(merge, /gapSeconds: gapSec/);
});
