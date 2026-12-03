const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');
const merge = fs.readFileSync(path.join(root, 'web/merge.js'), 'utf8');
const api = require('../web/merge.js');

test('the merge panel offers removing edge silence, and keeps it by default', () => {
  assert.match(html, /id="mergeSilence"/);
  assert.match(html, /<option value="keep" selected>Keep it, exactly as recorded<\/option>/);
  assert.match(html, /<option value="remove">Remove it, so the clips butt together<\/option>/);
  assert.match(html, /id="mergeSilenceHelp"/);
});

test('the chosen silence mode reaches the merge engine', () => {
  assert.match(app, /function mergeSilenceMode\(\)/);
  assert.match(app, /silenceMode: mergeSilenceMode\(\)/);
  assert.match(app, /#mergeSilence'\)\.addEventListener\('change', syncMergeSilenceControls\)/);
  // Removed silence is reported to the user after the merge.
  assert.match(app, /Removed ' \+ \(Math\.round\(res\.silenceRemovedSec \* 10\) \/ 10\) \+ ' seconds of silence/);
});

test('only an explicit remove request trims anything', () => {
  assert.equal(api.normaliseSilenceMode(undefined), 'keep');
  assert.equal(api.normaliseSilenceMode(''), 'keep');
  assert.equal(api.normaliseSilenceMode('keep'), 'keep');
  assert.equal(api.normaliseSilenceMode('REMOVE'), 'keep');
  assert.equal(api.normaliseSilenceMode('remove'), 'remove');
});

test('quiet edges are measured in samples, and a fully quiet track is left alone', () => {
  const left = new Float32Array(1000);
  const right = new Float32Array(1000);
  for (let i = 200; i < 800; i++) { left[i] = 0.5; right[i] = 0.5; }
  assert.deepEqual(api.silenceEdgeSamples(left, right), { lead: 200, tail: 200, allSilent: false });
  // One loud channel in an otherwise stereo pair counts as sound.
  const oneSided = new Float32Array(1000);
  for (let i = 400; i < 600; i++) oneSided[i] = -0.4;
  const edge = api.silenceEdgeSamples(left, oneSided);
  assert.equal(edge.lead, 200);
  assert.equal(edge.tail, 200);
  // Room tone below the threshold is silence, not sound.
  const roomTone = new Float32Array(500).fill(0.002);
  assert.deepEqual(api.silenceEdgeSamples(roomTone, roomTone), { lead: 0, tail: 0, allSilent: true });
});

test('the streaming scanner finds the same edges as the one-shot scan', () => {
  const left = new Float32Array(3000);
  for (let i = 500; i < 2200; i++) left[i] = (i % 2 ? 0.3 : -0.3);
  const scan = api.createSilenceScanner();
  for (let o = 0; o < left.length; o += 250) scan.feed(left.subarray(o, o + 250), null);
  assert.deepEqual(scan.result(), api.silenceEdgeSamples(left, null));
  const quiet = api.createSilenceScanner();
  quiet.feed(new Float32Array(300), new Float32Array(300));
  assert.equal(quiet.result().allSilent, true);
});

test('AAC priming and the container tail are still trimmed correctly', () => {
  const at = {
    codec: 'mp4a.40.2',
    timescale: 48000,
    samples: [{ dts: 0 }, { dts: 94944 }],
    durationSec: 2,
    elstHeadSec: 0.0213,
    elstSegSec: 2,
    tkDurationSec: 2,
  };
  const plan = api.audioTrimPlan(at, 48000);
  assert.equal(plan.skipOut, 1022);
  assert.equal(plan.validOut, 96000);
  // A tail shorter than half the track is ignored, exactly as before.
  const odd = api.audioTrimPlan({ ...at, elstSegSec: 0.2 }, 48000);
  assert.equal(odd.validOut, Infinity);
  // Opus has no priming to skip.
  assert.equal(api.audioTrimPlan({ ...at, codec: 'opus' }, 48000).skipOut, 0);
});

test('both the picture and the sound are cut by the measured silence', () => {
  // Picture frames outside the measured span are dropped, not re-timed.
  assert.match(merge, /startUs < leadUs \|\| \(endUs > 0 && startUs >= endUs\)/);
  // The sound skip adds the measured lead on top of the existing AAC trim.
  assert.match(merge, /const skipOut = plan\.skipOut \+ Math\.round\(trim\.leadSec \* outRate\)/);
  assert.match(merge, /decodedTotal - Math\.round\(trim\.tailSec \* outRate\)/);
  // A clip is never trimmed away completely.
  assert.match(merge, /found\.leadSec \+ found\.tailSec < clipSec \* 0\.9/);
  // The measurement only runs when the user asked for removal.
  assert.match(merge, /if \(silenceMode === 'remove'\)/);
  assert.match(merge, /silenceRemovedSec/);
});
