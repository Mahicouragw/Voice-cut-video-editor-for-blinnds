const {test} = require('node:test');
const assert = require('node:assert/strict');
const {computeVoiceCurve, voiceActiveAt, selectRanges, expandRanges, recordErrorHint, duckedGain, keptWindowOffset, VIDEO_FILTERS, VOICE_FILTERS, needsAutoProcessingMigration, applyAutoProcessingMigration} = require('../web/core');

test('voice curve marks speech active and silence quiet', () => {
  const sr = 8000, len = sr * 4, samples = new Float32Array(len);
  for (let i = 0; i < sr * 2; i++) samples[i] = 0.5 * Math.sin(2 * Math.PI * 220 * i / sr);
  const curve = computeVoiceCurve(samples, sr);
  assert.equal(curve.fps, 10);
  assert.equal(curve.frames.length, 40);
  assert.equal(voiceActiveAt(curve, 0.5), true);
  assert.equal(voiceActiveAt(curve, 1.9), true);
  assert.equal(voiceActiveAt(curve, 2.6), false);
  assert.equal(voiceActiveAt(curve, 3.9), false);
  assert.equal(voiceActiveAt(null, 1), false);
});

test('music gain dips under voice and never rises above the volume the user set', () => {
  assert.equal(duckedGain(100, 30, true, true), 0.7);
  assert.equal(duckedGain(100, 30, false, true), 1);
  assert.equal(duckedGain(20, 50, true, true), 0.1);
  // 2.42: music set to 20 percent must stay at 20 percent in silence.
  assert.ok(Math.abs(duckedGain(20, 50, false, true) - 0.2) < 1e-9);
  assert.equal(duckedGain(100, 50, true, true), 0.5);
  assert.ok(Math.abs(duckedGain(60, 80, false, true) - 0.6) < 1e-9);
  assert.equal(duckedGain(100, 30, true, false), 1);
  assert.equal(duckedGain(100, 30, false, false), 1);
  assert.ok(Math.abs(duckedGain(20, 30, false, false) - 0.2) < 1e-9);
});

test('overlay clips stay on the kept timeline after cuts and a trimmed head', () => {
  const rs = [{start: 20, end: 50}, {start: 60, end: 90}];
  // Music started at 0 keeps playing continuously across the deleted 50-60.
  assert.equal(keptWindowOffset(rs, 0, 0, []), 0);
  assert.equal(keptWindowOffset(rs, 0, 49, []), 29);
  assert.equal(keptWindowOffset(rs, 0, 60, []), 30);
  assert.equal(keptWindowOffset(rs, 0, 75, []), 45);
  // A trimmed head (single kept range) never pushes a song part-way through.
  const trimmed = [{start: 43, end: 60}];
  assert.equal(keptWindowOffset(trimmed, 0, 43, []), 0);
  assert.equal(keptWindowOffset(trimmed, 0, 50, []), 7);
  // Unedited projects map 1:1, and bad input falls back to the plain gap.
  assert.equal(keptWindowOffset([{start: 0, end: 600}], 10, 25, []), 15);
  assert.equal(keptWindowOffset([], 10, 25, []), 15);
});

test('video and voice filter tables cover the promised looks', () => {
  for (const name of ['normal', 'bright', 'warm', 'cool', 'bw', 'vintage', 'vivid', 'overflow']) {
    assert.ok(name in VIDEO_FILTERS, name);
  }
  assert.equal(VIDEO_FILTERS.normal, '');
  assert.deepEqual(Object.keys(VOICE_FILTERS).sort(), ['alien', 'chipmunk', 'echo', 'high', 'low', 'none', 'robot']);
  assert.ok(VOICE_FILTERS.chipmunk > VOICE_FILTERS.high && VOICE_FILTERS.high > 1 && VOICE_FILTERS.low < 1);
});

test('retained slicing drops deleted parts and expands back aligned', () => {
  const ch0 = new Float32Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const sel = selectRanges([ch0], 10, [{start: 0.2, end: 0.5}, {start: 0.7, end: 0.9}]);
  assert.deepEqual([...sel.channels[0]], [2, 3, 4, 7, 8]);
  assert.equal(sel.sampleRate, 10);
  const exp = expandRanges(sel.channels, 10, 10, [{start: 0.2, end: 0.5}, {start: 0.7, end: 0.9}]);
  assert.deepEqual([...exp.channels[0]], [0, 0, 2, 3, 4, 0, 0, 7, 8, 0]);
  assert.throws(() => selectRanges([ch0], 10, []), /No video segments remain/);
  assert.throws(() => selectRanges([], 10, [{start: 0, end: 1}]), /Audio is unavailable/);
});

test('recording failures speak plain words', () => {
  assert.match(recordErrorHint('NotReadableError'), /microphone would not start/);
  assert.match(recordErrorHint('NotReadableError'), /update VoiceCut Studio/);
  assert.match(recordErrorHint('NotAllowedError'), /permission was denied/);
  assert.match(recordErrorHint('SecurityError'), /permission was denied/);
  assert.match(recordErrorHint('NotFoundError'), /No microphone was found/);
  assert.match(recordErrorHint('AbortError'), /interrupted/);
  assert.equal(recordErrorHint('TypeError'), '');
  assert.equal(recordErrorHint(''), '');
});

test('pristine old processing defaults migrate to off exactly once', () => {
  const pristine = () => ({ originalAudio: { noiseReduction: 'medium' }, ducking: { enabled: true, level: 30, silenceWait: 0 } });
  assert.equal(needsAutoProcessingMigration(pristine()), true);
  assert.equal(needsAutoProcessingMigration(null), false);
  assert.equal(needsAutoProcessingMigration({}), false);
  assert.equal(needsAutoProcessingMigration({ originalAudio: {}, ducking: null }), false);
  // Anything the user actually touched stays untouched.
  assert.equal(needsAutoProcessingMigration({ originalAudio: { noiseReduction: 'light' }, ducking: { enabled: true, level: 30, silenceWait: 0 } }), false);
  assert.equal(needsAutoProcessingMigration({ originalAudio: { noiseReduction: 'medium' }, ducking: { enabled: false, level: 30, silenceWait: 0 } }), false);
  assert.equal(needsAutoProcessingMigration({ originalAudio: { noiseReduction: 'medium' }, ducking: { enabled: true, level: 50, silenceWait: 0 } }), false);
  assert.equal(needsAutoProcessingMigration({ originalAudio: { noiseReduction: 'medium' }, ducking: { enabled: true, level: 30, silenceWait: 5 } }), false);
  const p = pristine();
  applyAutoProcessingMigration(p);
  assert.equal(p.originalAudio.noiseReduction, 'off');
  assert.equal(p.ducking.enabled, false);
  assert.equal(p.autoProcessingMigrated, true);
  assert.equal(needsAutoProcessingMigration(p), false, 'migration must not run twice');
});
