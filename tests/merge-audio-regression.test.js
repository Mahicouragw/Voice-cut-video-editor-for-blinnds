const {test} = require('node:test');
const assert = require('node:assert/strict');
const {parseAsc, createStreamResampler, demuxMp4} = require('../web/merge');

// ---- AAC explicit sampling frequency -------------------------------------
// AudioSpecificConfig can carry the sample rate literally instead of by index
// (frequency index 15). The 24 rate bits start AFTER that 4-bit index, so the
// top bit of the second byte belongs to the index and must not be added to the
// rate. Before the fix this misread 44.1 kHz as 44100 + 2^24 = 16821316 Hz.
function explicitRateAsc(rate, channels = 2) {
  let bits = '00010' + '1111';                                    // AAC-LC, explicit rate
  bits += rate.toString(2).padStart(24, '0');                     // 24-bit sample rate
  bits += channels.toString(2).padStart(4, '0');                  // channel configuration
  const bytes = [];
  for (let i = 0; i < bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8).padEnd(8, '0'), 2));
  return Uint8Array.from(bytes);
}
test('an AAC config with an explicit sample rate reads the rate exactly', () => {
  for (const rate of [44100, 48000, 22050, 96000]) {
    assert.deepEqual(parseAsc(explicitRateAsc(rate, 1)), {objectType: 2, sampleRate: rate, channels: 1}, 'rate ' + rate);
  }
  // Indexed rates keep working.
  assert.deepEqual(parseAsc(new Uint8Array([0x11, 0x90])), {objectType: 2, sampleRate: 48000, channels: 2});
});

// ---- Streaming resampler -------------------------------------------------
test('resampling across decoded blocks keeps the true length (no per-block drift)', () => {
  for (const [inRate, outRate] of [[44100, 48000], [48000, 44100], [32000, 48000], [44100, 44100]]) {
    const resampler = createStreamResampler(inRate, outRate);
    const seconds = 10, block = 1024;
    let remaining = Math.round(seconds * inRate), produced = 0;
    while (remaining > 0) {
      const frames = Math.min(block, remaining);
      remaining -= frames;
      produced += resampler.push(new Float32Array(frames)).length;
    }
    const expected = Math.round(seconds * outRate);
    // The old implementation floored every block, which lost or added a
    // fraction of a sample per 1024-frame block (hundreds of samples over 10 s).
    assert.ok(Math.abs(produced - expected) <= 2, `${inRate}->${outRate}: ${produced} vs ${expected}`);
  }
});

test('the resampler keeps its phase across block joins', () => {
  const resampler = createStreamResampler(44100, 48000);
  let worst = 0;
  for (let block = 0; block < 60; block++) {
    const plane = new Float32Array(1024).fill(0.5);
    for (const value of resampler.push(plane)) worst = Math.max(worst, Math.abs(value - 0.5));
  }
  // A constant signal must stay constant: any block-boundary phase restart
  // shows up as a step right at the seam.
  assert.equal(worst, 0);

  const ramp = createStreamResampler(44100, 48000);
  let previous = -Infinity, monotonic = true;
  for (let block = 0; block < 20; block++) {
    const plane = new Float32Array(1024);
    for (let i = 0; i < plane.length; i++) plane[i] = (block * 1024 + i) / 100000;
    for (const value of resampler.push(plane)) { /* keep the other instance idle */ }
    for (const value of ramp.push(plane)) { if (value < previous - 1e-6) monotonic = false; previous = value; }
  }
  assert.ok(monotonic, 'a ramp stays monotonic across block boundaries');
});

test('the resampler carries the interpolating sample into an empty block', () => {
  const resampler = createStreamResampler(22050, 44100);
  assert.equal(resampler.push(new Float32Array(0)).length, 0);
  const first = resampler.push(Float32Array.from([1, 1, 1, 1]));
  assert.equal(first.length, 8);
  assert.ok(first.every(value => Math.abs(value - 1) < 1e-6));
  assert.throws(() => createStreamResampler(0, 48000), /bad-resample-rate/);
});

// ---- Hostile sample tables ----------------------------------------------
function box(type, payload) {
  const out = Buffer.alloc(8 + payload.length);
  out.writeUInt32BE(out.length, 0);
  out.write(type, 4, 'ascii');
  payload.copy(out, 8);
  return out;
}
test('a sample table that claims billions of samples is rejected instead of expanded', () => {
  const ftyp = box('ftyp', Buffer.from('isom\0\0\0\0', 'latin1'));
  const mvhd = box('mvhd', Buffer.concat([Buffer.from([0, 0, 0, 0]), Buffer.alloc(16), Buffer.from([0, 0, 0x03, 0xe8])]));
  // stts claiming one run of 4 billion samples.
  const runLength = Buffer.alloc(8); runLength.writeUInt32BE(0xfffffff0, 0); runLength.writeUInt32BE(1024, 4);
  const stts = box('stts', Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), runLength]));
  const trak = box('trak', Buffer.concat([
    box('tkhd', Buffer.concat([Buffer.from([0, 0, 0, 7]), Buffer.alloc(4), Buffer.from([0, 0, 0, 1]), Buffer.alloc(60)])),
    box('mdia', Buffer.concat([
      box('mdhd', Buffer.concat([Buffer.from([0, 0, 0, 0]), Buffer.alloc(8), Buffer.from([0, 0, 0x3e, 0x80]), Buffer.alloc(4)])),
      box('hdlr', Buffer.concat([Buffer.from([0, 0, 0, 0]), Buffer.alloc(4), Buffer.from('soun', 'ascii'), Buffer.alloc(13)])),
      box('minf', box('stbl', Buffer.concat([
        box('stsd', Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 0, 0, 0])])),
        stts,
      ]))),
    ])),
  ]));
  const file = Buffer.concat([ftyp, box('moov', Buffer.concat([mvhd, trak]))]);
  const started = Date.now();
  // Either the hostile table is rejected, or the track is skipped as unreadable;
  // what must never happen is an unbounded expansion.
  assert.throws(() => demuxMp4(new Uint8Array(file)), /unreadable|damaged|damage/i);
  assert.ok(Date.now() - started < 2000, 'the damaged file is refused quickly');
});
