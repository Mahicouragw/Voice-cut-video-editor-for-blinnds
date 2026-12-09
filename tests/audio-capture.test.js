const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const page = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');

// The export tap decides whether backgrounding loses sound, so it is worth
// testing on its own. It is a plain AudioWorklet class: with a small stub for
// AudioWorkletProcessor it runs in Node, and the test can prove that every
// sample handed to the audio thread comes back out, in order, unchanged.
function loadTap() {
  const found = page.match(/const EXPORT_TAP_SOURCE = `([\s\S]*?)`;/);
  assert.ok(found, 'the app must ship the export tap source');
  const processors = {};
  const posted = [];
  const sandbox = {
    Float32Array,
    currentFrame: 0,
    AudioWorkletProcessor: class {
      constructor() {
        this.port = { postMessage: (data, transfer) => posted.push({ data, transfer }) };
      }
    },
    registerProcessor: (name, cls) => { processors[name] = cls; },
  };
  vm.createContext(sandbox);
  vm.runInContext(found[1], sandbox);
  return { Tap: processors['voicecut-export-tap'], posted, sandbox };
}

test('the export tap registers itself with the audio thread', () => {
  const { Tap } = loadTap();
  assert.equal(typeof Tap, 'function');
});

test('the export tap hands back every sample it is given, in order', () => {
  const { Tap, posted, sandbox } = loadTap();
  const tap = new Tap();
  const channels = 2;
  const total = 4096 + 128 * 3; // four whole blocks, then a partial one
  const left = new Float32Array(total), right = new Float32Array(total);
  for (let i = 0; i < total; i++) { left[i] = i / total; right[i] = -(i / total); }
  const renderSize = 128; // the audio thread's real quantum
  for (let at = 0; at < total; at += renderSize) {
    const frames = Math.min(renderSize, total - at);
    sandbox.currentFrame = at;
    tap.process([[left.subarray(at, at + frames), right.subarray(at, at + frames)]]);
  }
  assert.equal(posted.length, 4, 'whole 1024-frame blocks are posted; the tail waits for the main thread');
  posted.forEach((entry, index) => {
    assert.equal(entry.data.frames, 1024);
    assert.equal(entry.data.startFrame, index * 1024);
    assert.equal(entry.data.planes.length, channels);
    assert.equal(entry.transfer.length, channels, 'buffers move without a copy');
    for (let c = 0; c < channels; c++) {
      const plane = entry.data.planes[c];
      assert.equal(plane.length, 1024);
      for (let i = 0; i < 1024; i++) {
        const at = index * 1024 + i;
        assert.equal(plane[i], c === 0 ? left[at] : right[at], 'sample ' + at + ' of channel ' + c);
      }
    }
  });
});

test('silence is still posted, so a quiet stretch cannot stall the export', () => {
  const { Tap, posted } = loadTap();
  const tap = new Tap();
  tap.process([[new Float32Array(1024), new Float32Array(1024)]]);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].data.planes[0].every(v => v === 0), true);
  assert.equal(posted[0].data.planes[1].every(v => v === 0), true);
});

test('a render with no input does not throw and invents no block', () => {
  const { Tap, posted } = loadTap();
  const tap = new Tap();
  assert.equal(tap.process([[]]), true);
  assert.equal(tap.process([]), true);
  assert.equal(posted.length, 0);
});

test('a channel count change starts a fresh block instead of mixing layouts', () => {
  const { Tap, posted } = loadTap();
  const tap = new Tap();
  tap.process([[new Float32Array(512), new Float32Array(512)]]);
  assert.equal(posted.length, 0, 'a half block is held back');
  tap.process([[new Float32Array(1024)]]);
  assert.equal(posted.length, 1, 'the mono render posts its own complete block');
  assert.equal(posted[0].data.planes.length, 1);
  assert.equal(posted[0].data.planes[0].length, 1024);
});

const core = require('../web/core.js');
test('hold intervals retain only actual samples outside pauses, including split blocks', () => {
  const slices = (holds) => core.audioSlicesOutsideHolds(100, 100, holds);
  assert.deepEqual(slices([]), [{offset:0,frames:100}]);
  assert.deepEqual(slices([{start:125,end:175}]), [{offset:0,frames:25},{offset:75,frames:25}]);
  assert.deepEqual(slices([{start:125,end:null}]), [{offset:0,frames:25}]);
  assert.deepEqual(slices([{start:0,end:110},{start:130,end:150},{start:190,end:220}]), [{offset:10,frames:20},{offset:50,frames:40}]);
  assert.deepEqual(slices([{start:0,end:null}]), []);
  assert.throws(()=>core.audioSlicesOutsideHolds(NaN, 100, []));
});

test('audio blocks carry the actual start frame across rendering quanta', () => {
  const { Tap, posted, sandbox } = loadTap();
  const tap = new Tap();
  for (let at=4096; at<5120; at+=128) {
    sandbox.currentFrame = at;
    tap.process([[new Float32Array(128),new Float32Array(128)]]);
  }
  assert.equal(posted[0].data.startFrame, 4096);
});

test('audio delivery backlog uses the audio clock and detects delayed blocks', () => {
  const lag = core.audioRenderBacklogSec;
  assert.equal(lag(4800000, 4800000, 48000), 0);
  assert.equal(lag(4800000, 4776000, 48000), 0.5);
  assert.equal(lag(4800000, 4801024, 48000), 0);
  assert.equal(lag(4800000, null, 48000), Infinity);
  assert.equal(lag(4800000, 4800000, 0), Infinity);
  // A 0.5 second wall-vs-audio clock discrepancy after 100 seconds must
  // not report a backlog when the worklet's last block has been delivered.
  assert.equal(core.audioCatchUpAction(lag(4800000, 4800000, 48000), false), 'ok');
  assert.equal(core.audioCatchUpAction(lag(4800000, 4776000, 48000), false), 'hold');
});
