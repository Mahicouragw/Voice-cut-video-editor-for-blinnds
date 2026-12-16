const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const core = require('../web/core');
const mixer = require('../web/offline-audio');
const { prepareProject } = require('../web/offline-project-audio');
const mp4Timeline = require('../web/offline-mp4-timeline');

function makeFile(name, size) {
  return { name, size, arrayBuffer: async () => new ArrayBuffer(size) };
}
function makeDecoded(channels, sampleRate) {
  return {
    sampleRate,
    length: channels[0].length,
    numberOfChannels: channels.length,
    getChannelData: (c) => channels[c],
  };
}
function box(name, ...parts) {
  const data = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length + 8, 0);
  head.write(name, 4, 4, 'ascii');
  return Buffer.concat([head, data]);
}
function makeBlobFile(buf) {
  return {
    size: buf.length,
    slice: (start = 0, end = buf.length) => ({
      arrayBuffer: async () => {
        const sub = buf.subarray(Math.max(0, start), Math.min(buf.length, end));
        return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength);
      },
    }),
  };
}

test('streamMix produces identical stereo mix and handles 4 music + 4 sfx within peak memory limit', async () => {
  const rate = 8;
  const orig = makeDecoded([
    Float32Array.from({ length: 32 }, (_, i) => Math.sin(i * 0.2) * 0.4),
    Float32Array.from({ length: 32 }, (_, i) => Math.cos(i * 0.2) * 0.4),
  ], rate);
  const makeTone = (freq, len) => makeDecoded([
    Float32Array.from({ length: len }, (_, i) => Math.sin(i * freq) * 0.1),
  ], rate);
  const sources = {
    orig,
    m1: makeTone(0.5, 24), m2: makeTone(0.7, 24), m3: makeTone(0.9, 24), m4: makeTone(1.1, 24),
    s1: makeTone(1.3, 8),  s2: makeTone(1.5, 8),  s3: makeTone(1.7, 8),  s4: makeTone(1.9, 8),
  };
  const project = {
    videoFile: makeFile('orig', 40),
    duration: 4, trimStart: 0, trimEnd: 4,
    segments: [{ start: 0, end: 1.5 }, { start: 2.5, end: 4 }],
    speedRanges: [], freezes: [], playbackSpeed: 1,
    originalAudio: { volume: 80, muted: false, fadeIn: 0.5, fadeOut: 0.5, noiseReduction: 'off' },
    ducking: { enabled: false },
    extendVideo: true,
    musicAutoFade: { enabled: true, duration: 1 },
    clips: [
      { id: 'm1', type: 'music', file: makeFile('m1', 40), duration: 3, startTime: 0, trimStart: 0, trimEnd: 0, volume: 20, muted: false, fadeIn: 0.25, fadeOut: 0.25, extendVideo: true, noiseReduction: 'off' },
      { id: 'm2', type: 'music', file: makeFile('m2', 40), duration: 3, startTime: 0.5, trimStart: 0.5, trimEnd: 0, volume: 25, muted: false, fadeIn: 0, fadeOut: 0, noiseReduction: 'off' },
      { id: 'm3', type: 'music', file: makeFile('m3', 40), duration: 3, startTime: 1, trimStart: 0, trimEnd: 0.5, volume: 15, muted: false, fadeIn: 0, fadeOut: 0.5, extendVideo: true, noiseReduction: 'off' },
      { id: 'm4', type: 'music', file: makeFile('m4', 40), duration: 3, startTime: 1.5, trimStart: 0, trimEnd: 0, volume: 10, muted: false, fadeIn: 0, fadeOut: 0, noiseReduction: 'off' },
      { id: 's1', type: 'sfx', file: makeFile('s1', 40), duration: 1, startTime: 0.25, trimStart: 0, trimEnd: 0, volume: 50, muted: false, fadeIn: 0, fadeOut: 0, noiseReduction: 'off', replaceAudio: true, replaceTargets: ['m1'] },
      { id: 's2', type: 'sfx', file: makeFile('s2', 40), duration: 1, startTime: 1, trimStart: 0, trimEnd: 0, volume: 40, muted: false, fadeIn: 0, fadeOut: 0, noiseReduction: 'off' },
      { id: 's3', type: 'sfx', file: makeFile('s3', 40), duration: 1, startTime: 2, trimStart: 0, trimEnd: 0, volume: 60, muted: false, fadeIn: 0, fadeOut: 0, noiseReduction: 'off' },
      { id: 's4', type: 'sfx', file: makeFile('s4', 40), duration: 1, startTime: 2.5, trimStart: 0, trimEnd: 0, volume: 30, muted: false, fadeIn: 0, fadeOut: 0, noiseReduction: 'off' },
    ],
  };
  const decode = async (f) => sources[f.name];
  // Output buffer = 3.5s * 8 * 2 * 4 = 224 bytes; single largest track = 32 * 2 * 4 = 256 bytes.
  // Total cumulative PCM across all 9 tracks is ~1280 bytes, cumulative input = 360 bytes.
  const full = await prepareProject(project, {
    core, mixer, sampleRate: rate, hasOriginalAudio: true, sourceTimelineAlignmentVerified: true,
    maxInputBytes: 10000, maxDecodedBytes: 10000, decode,
  });
  await assert.rejects(
    prepareProject(project, {
      core, mixer, sampleRate: rate, hasOriginalAudio: true, sourceTimelineAlignmentVerified: true,
      maxInputBytes: 100, maxDecodedBytes: 600, decode,
    }),
    /memory limit/
  );
  const streamed = await prepareProject(project, {
    core, mixer, sampleRate: rate, hasOriginalAudio: true, sourceTimelineAlignmentVerified: true,
    streamMix: true, maxInputBytes: 100, maxDecodedBytes: 600, decode,
  });
  assert.deepEqual(streamed.trackGroups, full.trackGroups);
  assert.equal(streamed.plan.length, full.plan.length);
  const a = mixer.renderBlock(full.plan, 0, full.plan.length);
  const b = mixer.renderBlock(streamed.plan, 0, streamed.plan.length);
  for (let i = 0; i < a.left.length; i++) {
    assert.ok(Math.abs(a.left[i] - b.left[i]) < 1e-6, `left mismatch at ${i}`);
    assert.ok(Math.abs(a.right[i] - b.right[i]) < 1e-6, `right mismatch at ${i}`);
  }
});

test('prepareProject preserves underlying decode error message for diagnostics', async () => {
  const project = {
    videoFile: makeFile('orig', 4),
    duration: 1, trimStart: 0, trimEnd: 1, segments: [{ start: 0, end: 1 }],
    speedRanges: [], freezes: [], playbackSpeed: 1,
    originalAudio: { volume: 100, muted: false, noiseReduction: 'off' },
    ducking: { enabled: false }, clips: [],
  };
  await assert.rejects(
    prepareProject(project, {
      core, mixer, sampleRate: 8, hasOriginalAudio: true, sourceTimelineAlignmentVerified: true,
      decode: async () => { throw new Error('Fragmented MP4 is unsupported.'); },
    }),
    /Fragmented MP4 is unsupported\./
  );
});

test('hasAudioTrack detects MP4 audio, silent video-only MP4, and non-MP4 files', async () => {
  const hdlr = (kind) => { const b = Buffer.alloc(12); b.write(kind, 8, 4, 'ascii'); return box('hdlr', b); };
  const trak = (kind) => box('trak', box('mdia', hdlr(kind)));
  const withAudio = Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('mdat', Buffer.alloc(64)), box('moov', trak('vide'), trak('soun'))]);
  const silent = Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('moov', trak('vide')), box('mdat', Buffer.alloc(64))]);
  assert.equal(await mp4Timeline.hasAudioTrack(makeBlobFile(withAudio)), true);
  assert.equal(await mp4Timeline.hasAudioTrack(makeBlobFile(silent)), false);
  assert.equal(await mp4Timeline.hasAudioTrack(makeBlobFile(Buffer.from('not an mp4 at all'))), null);
});

test('syncAudioPlayback cancels pending pause timer when resuming and cancels scheduled ramps on pause', () => {
  const src = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');
  const start = src.indexOf('  function syncAudioPlayback(forExport = false) {');
  const end = src.indexOf('\n  // Overlay clips (music', start);
  const calls = [];
  let timerSeq = 1;
  const timers = new Map();
  const audio = { paused: false, currentTime: 1, playbackRate: 1, pause() { this.paused = true; } };
  const node = {
    element: audio, lastExportGain: 0.5, replacementActive: false, pauseTimer: null,
    gain: { gain: {
      cancelScheduledValues() { calls.push('cancel'); },
      setTargetAtTime(v) { calls.push(['target', v]); },
      setValueAtTime(v) { calls.push(['value', v]); },
    } },
  };
  const video = { currentTime: 1, paused: true, muted: true, volume: 1, playbackRate: 1 };
  const clip = { id: 'm1', type: 'music', duration: 10, trimStart: 0, trimEnd: 0, startTime: 0, volume: 50, muted: false, fadeIn: 0, fadeOut: 0 };
  const sandbox = {
    project: { playbackSpeed: 1, trimStart: 0, trimEnd: 10, duration: 10, originalAudio: { muted: true, volume: 100, fadeIn: 0, fadeOut: 0 }, clips: [clip], ducking: { enabled: false, silenceWait: 0 }, musicAutoFade: {} },
    video, audioNodes: new Map([['m1', node]]), audioContext: { currentTime: 1 },
    VoiceCutCore: { speedAt: () => 1, autoMusicFadeGain: () => 1, clipExtendsVideo: () => false, replacementIntervals: () => [] },
    projectAudioDurationPlan: () => ({ videoDuration: 10 }),
    originalTrackMuted: () => false, originalClipVolume: (c) => c.volume,
    isExporting: true, previewCutHold: false, exportCutHold: false, exportAudioPrime: null, exportTail: null, exportMusicEnd: null,
    voiceCurve: null, liveVoiceClipActive: () => false,
    duckExportHotSince: 0, duckExportSpokeUntil: 0, duckSmHotSince: 0, duckSmSpokeUntil: 0, duckSilenceStart: null,
    performance: { now: () => 1000 }, keptPositionNow: () => ({ pos: 1, total: 10 }), clipWindowOffset: () => 1,
    keptClipAudioTime: () => 1, shouldClipPlayNow: () => !video.paused,
    playClipElement: (el) => { el.paused = false; },
    setTimeout: (fn) => { const id = timerSeq++; timers.set(id, fn); return id; },
    clearTimeout: (id) => { timers.delete(id); },
  };
  vm.createContext(sandbox);
  vm.runInContext(src.slice(start, end) + '\nthis.sync = syncAudioPlayback;', sandbox);

  // Pausing cancels scheduled ramps before fading to 0 and schedules pauseTimer.
  sandbox.sync(true);
  assert.equal(calls.at(-2), 'cancel');
  assert.deepEqual(calls.at(-1), ['target', 0]);
  assert.equal(timers.size, 1);

  // Resuming before 14ms cancels the queued pause timer so playback isn't cut off.
  video.paused = false;
  sandbox.sync(true);
  assert.equal(timers.size, 0);
  assert.equal(node.pauseTimer, null);
  assert.equal(audio.paused, false);
});

test('export progress text sits outside the clipped 8px progress bar and placeholder text is fixed', () => {
  const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');
  assert.match(html, /<div id="exportProgressContainer"[^>]*>\s*<div class="export-progress">\s*<div class="export-progress-bar" id="exportProgressBar"/);
  assert.doesNotMatch(html, /class="export-progress[^"]*" id="exportProgressContainer"[\s\S]*?<span id="exportProgressText"/);
  assert.doesNotMatch(html, /\[STRING_PLACEHOLDER_1\]/);
  assert.doesNotMatch(html, /\\u2014/);
  assert.doesNotMatch(app, /\\u2014/);
  assert.match(html, /id="noiseReductionStatus"[^>]*>Noise reduction off\. Original sound untouched\.</);
});

test('server exposes X-Silence-Gaps header and tracks activeJobId on cancel', () => {
  const srv = fs.readFileSync(path.join(root, 'server/server.js'), 'utf8');
  assert.match(srv, /Access-Control-Expose-Headers','[^']*X-Silence-Gaps/);
  assert.match(srv, /activeJobId===st\.id/);
});

test('flutter chunked transfer streams to File/IOSink instead of boxing bytes in RAM', () => {
  const dart = fs.readFileSync(path.join(root, 'flutter_app/lib/main.dart'), 'utf8');
  assert.doesNotMatch(dart, /final List<int> bytes = \[\];/);
  assert.match(dart, /class _ChunkedTransfer[\s\S]*?final File file;[\s\S]*?final IOSink sink;/);
  assert.match(dart, /transfer\.sink\.add\(part\);/);
});
