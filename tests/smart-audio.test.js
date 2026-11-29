const {test} = require('node:test');
const assert = require('node:assert/strict');
const {computeVoiceCurve, voiceActiveAt, selectRanges, expandRanges, recordErrorHint, duckedGain, VIDEO_FILTERS, VOICE_FILTERS, needsAutoProcessingMigration, applyAutoProcessingMigration} = require('../web/core');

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

test('voice curve ignores quiet room hiss, low rumble, high-frequency whine, and isolated claps', () => {
  const sr = 16000, len = sr * 4;
  // 1. Quiet steady room hiss (~ -60 dBFS) -> must NOT trigger speech anywhere
  const hiss = new Float32Array(len);
  let seed = 42;
  for (let i = 0; i < len; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    hiss[i] = ((seed / 0xffffffff) * 2 - 1) * 0.0008;
  }
  const hissCurve = computeVoiceCurve(hiss, sr);
  assert.equal(hissCurve.frames.some(v => v === 1), false, 'quiet room hiss must never trigger speech ducking');

  // 2. 30 Hz sub-bass rumble -> rejected by 100 Hz high-pass + ZCR floor
  const rumble = new Float32Array(len);
  for (let i = 0; i < len; i++) rumble[i] = 0.08 * Math.sin(2 * Math.PI * 25 * i / sr);
  const rumbleCurve = computeVoiceCurve(rumble, sr);
  assert.equal(rumbleCurve.frames.some(v => v === 1), false, 'sub-bass rumble must not trigger speech');

  // 3. 5500 Hz ultrasonic/electronic whine -> rejected by upper speech ZCR gate
  const whine = new Float32Array(len);
  for (let i = 0; i < len; i++) whine[i] = 0.25 * Math.sin(2 * Math.PI * 5500 * i / sr);
  const whineCurve = computeVoiceCurve(whine, sr);
  assert.equal(whineCurve.frames.some(v => v === 1), false, 'high-frequency whine must not trigger speech');

  // 4. Single <80ms isolated transient clap in silence -> rejected by 2-frame debounce
  const clap = new Float32Array(len);
  for (let i = Math.floor(sr * 1.02); i < Math.floor(sr * 1.07); i++) {
    clap[i] = 0.6 * Math.sin(2 * Math.PI * 300 * i / sr);
  }
  const clapCurve = computeVoiceCurve(clap, sr);
  assert.equal(clapCurve.frames.some(v => v === 1), false, 'isolated 50ms transient clap must not trigger speech');
});

test('music gain dips under voice and restores cleanly to user volume (never over-boosts) in silence or when off', () => {
  assert.equal(duckedGain(100, 30, true, true), 0.7);
  assert.equal(duckedGain(100, 30, false, true), 1.0);
  assert.equal(duckedGain(20, 50, true, true), 0.1);
  assert.equal(duckedGain(20, 50, false, true), 0.2);
  assert.equal(duckedGain(100, 50, true, true), 0.5);
  assert.equal(duckedGain(60, 80, false, true), 0.6);
  assert.ok(Math.abs(duckedGain(60, 80, true, true) - 0.12) < 1e-9);
  assert.equal(duckedGain(100, 30, true, false), 1);
  assert.equal(duckedGain(100, 30, false, false), 1);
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
