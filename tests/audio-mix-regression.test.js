const {test} = require('node:test');
const assert = require('node:assert/strict');
const {mixMasterAudio} = require('../web/merge');
const {deleteRange} = require('../web/core');

// Two orthogonal tones allow us to measure the relative levels after mixing.
// These exercise the PCM block mixer, not the browser preview or AAC encoder.
function amplitude(a, frequency) {
  let x = 0;
  for (let i = 0; i < a.length; i++) x += a[i] * Math.sin(2 * Math.PI * frequency * i / a.length);
  return 2 * x / a.length;
}
for (const level of [0.20, 0.05]) {
  test(`master PCM mix preserves original 100% and overlay ${level * 100}%`, () => {
    const n = 1024, out = new Float32Array(n * 2), overlay = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      out[i] = out[n + i] = 0.4 * Math.sin(2 * Math.PI * 13 * i / n);
      overlay[i] = 0.4 * level * Math.sin(2 * Math.PI * 29 * i / n);
    }
    mixMasterAudio(out, n, n, 0, overlay, overlay);
    for (const channel of [out.subarray(0,n), out.subarray(n)]) {
      assert.ok(Math.abs(amplitude(channel, 13) - 0.4) < 1e-6);
      assert.ok(Math.abs(amplitude(channel, 29) - 0.4 * level) < 1e-6);
    }
  });
}
test('partial blocks use the timeline offset, touch only real frames, and bound the sum', () => {
  const out = new Float32Array([0.7, -0.7, 0.3, 0, 0.7, -0.7, 0.3, 0]);
  const overlay = new Float32Array([0, 0, 0.6, -0.6, 0.1]);
  mixMasterAudio(out, 4, 2, 2, overlay, overlay);
  assert.equal(out[0], 1); assert.equal(out[1], -1);
  assert.equal(out[4], 1); assert.equal(out[5], -1);
  assert.ok(Math.abs(out[2] - 0.3) < 1e-6); assert.equal(out[3], 0);
  assert.ok(Math.abs(out[6] - 0.3) < 1e-6); assert.equal(out[7], 0);
});
test('deleting a kept range changes the segments; deleting it twice fails honestly', () => {
  const p = {duration: 60, trimStart: 0, trimEnd: 60, segments: [{start:0,end:60}]};
  p.segments = deleteRange(p, 0, 45);
  assert.deepEqual(p.segments, [{start:45,end:60}]);
  assert.throws(() => deleteRange(p, 0, 45), /no remaining video/);
});

test('action result is not replaced by a live mark-status update or a fade stepper message', () => {
  const fs = require('node:fs');
  const html = fs.readFileSync(require('node:path').join(__dirname, '../index.html'), 'utf8');
  const app = fs.readFileSync(require('node:path').join(__dirname, '../web/app.js'), 'utf8');
  assert.match(html, /id="markStatus" aria-live="off"/);
  assert.match(app, /Selected range deleted successfully/);
  assert.match(app, /id !== 'fadeInSelect' && id !== 'fadeOutSelect'/);
});

test('single-scene legacy editor does not replace the baked mix with a narration-only track', () => {
  const fs = require('node:fs');
  const app = fs.readFileSync(require('node:path').join(__dirname, '../web/app.js'), 'utf8');
  assert.match(app, /scenes\.length > 1 && finalAnalysis\.narrationRequested && finalAnalysis\.narrationScript/);
});
