'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const core = require('../web/core.js');
const offlineAudio = require('../web/offline-audio.js');
const offlineProjectAudio = require('../web/offline-project-audio.js');
const captions = require('../web/captions.js');

const SR = 48000;
const BASE_AMP = 0.1;

// Exact integer cycles per 100 ms window (4800 samples at 48 kHz -> bin spacing = 10 Hz)
// so every stem lands cleanly on an orthogonal DFT bin with zero spectral leakage.
function makeSineAudioBuffer(freqHz, durationSec, amp = BASE_AMP, sampleRate = SR) {
  const length = Math.round(durationSec * sampleRate);
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  const omega = (2 * Math.PI * freqHz) / sampleRate;
  for (let i = 0; i < length; i++) {
    const s = Math.sin(omega * i) * amp;
    left[i] = s;
    right[i] = s;
  }
  return {
    sampleRate,
    length,
    numberOfChannels: 2,
    getChannelData: (ch) => (ch === 0 ? left : right),
  };
}

// Compute single-bin DFT peak amplitude on a window [startSample, startSample + len).
function windowToneAmp(samples, startSample, len, freqHz, sampleRate = SR) {
  let re = 0;
  let im = 0;
  const omega = (2 * Math.PI * freqHz) / sampleRate;
  for (let n = 0; n < len; n++) {
    const x = samples[startSample + n];
    const phase = omega * n;
    re += x * Math.cos(phase);
    im -= x * Math.sin(phase);
  }
  return (2 * Math.hypot(re, im)) / len;
}

function toDb(ratio) {
  return 20 * Math.log10(Math.max(ratio, 1e-12));
}

function makeMockFile(name, type, size) {
  return { name, type, size, arrayBuffer: async () => new ArrayBuffer(0) };
}

test('E2E editor mix: cut + 4 music + 4 SFX + SFX replace + extended tail shows zero amplitude fluctuation', async () => {
  const originalFile = makeMockFile('camera-30s.mp4', 'video/mp4', 120_000_000);
  const musicSpecs = [
    { id: 'm1', freq: 1000, volume: 20, startTime: 0, duration: 28, extendVideo: true },
    { id: 'm2', freq: 1750, volume: 5,  startTime: 2, duration: 18 },
    { id: 'm3', freq: 2600, volume: 50, startTime: 5, duration: 10 },
    { id: 'm4', freq: 3400, volume: 15, startTime: 12, duration: 13 },
  ];
  const sfxSpecs = [
    { id: 's1', freq: 4200, volume: 80, startTime: 1, duration: 2 },
    { id: 's2', freq: 5100, volume: 35, startTime: 7, duration: 2, replaceAudio: true, replaceTargets: ['m1'] },
    { id: 's3', freq: 6000, volume: 60, startTime: 14, duration: 2 },
    { id: 's4', freq: 7000, volume: 25, startTime: 21, duration: 2 },
  ];

  const fileBuffers = new Map();
  fileBuffers.set(originalFile, makeSineAudioBuffer(440, 30, BASE_AMP));
  const clips = [];
  for (const m of musicSpecs) {
    const file = makeMockFile(`${m.id}.mp3`, 'audio/mpeg', 1_000_000);
    fileBuffers.set(file, makeSineAudioBuffer(m.freq, m.duration, BASE_AMP));
    clips.push({
      id: m.id,
      type: 'music',
      file,
      volume: m.volume,
      muted: false,
      startTime: m.startTime,
      duration: m.duration,
      trimStart: 0,
      trimEnd: 0,
      fadeIn: 0,
      fadeOut: 0,
      noiseReduction: 'off',
      extendVideo: Boolean(m.extendVideo),
    });
  }
  for (const s of sfxSpecs) {
    const file = makeMockFile(`${s.id}.wav`, 'audio/wav', 500_000);
    fileBuffers.set(file, makeSineAudioBuffer(s.freq, s.duration, BASE_AMP));
    clips.push({
      id: s.id,
      type: 'sfx',
      file,
      volume: s.volume,
      muted: false,
      startTime: s.startTime,
      duration: s.duration,
      trimStart: 0,
      trimEnd: 0,
      fadeIn: 0,
      fadeOut: 0,
      noiseReduction: 'off',
      replaceAudio: Boolean(s.replaceAudio),
      replaceTargets: s.replaceTargets || [],
    });
  }

  // Video editor project: 30 s video with cut [10, 15] -> kept video 25 s, extended tail to 28 s.
  const project = {
    videoFile: originalFile,
    duration: 30,
    trimStart: 0,
    trimEnd: 30,
    segments: [{ start: 0, end: 10 }, { start: 15, end: 30 }],
    playbackSpeed: 1,
    speedRanges: [],
    freezes: [],
    extendVideo: true,
    exportNormalize: false,
    ducking: { enabled: false, level: 30, attack: 0.2, release: 0.5 },
    originalAudio: { volume: 100, muted: false, fadeIn: 0, fadeOut: 0, noiseReduction: 'off', enhanced: false },
    clips,
  };

  const prepared = await offlineProjectAudio.prepareProject(project, {
    sampleRate: SR,
    hasOriginalAudio: true,
    sourceTimelineAlignmentVerified: true,
    streamMix: true,
    maxDecodedBytes: 256 * 1024 * 1024,
    maxInputBytes: 192 * 1024 * 1024,
    core,
    mixer: offlineAudio,
    decode: async (file) => fileBuffers.get(file),
  });

  assert.equal(prepared.plan.sampleRate, SR);
  assert.equal(prepared.durationPlan.outputDuration, 28, 'Output length must be 25s kept video + 3s extended music tail');
  assert.equal(prepared.durationPlan.extension, 3);
  assert.equal(prepared.trackGroups.length, 9, '1 original group + 4 music + 4 SFX');

  // Render full 28 s mix in realistic 20 ms blocks (960 frames) just like WebCodecs export.
  const totalFrames = prepared.plan.length;
  const blockFrames = 960;
  const leftOut = new Float32Array(totalFrames);
  const rightOut = new Float32Array(totalFrames);
  for (let offset = 0; offset < totalFrames; offset += blockFrames) {
    const count = Math.min(blockFrames, totalFrames - offset);
    const block = offlineAudio.renderBlock(prepared.plan, offset, count);
    leftOut.set(block.left, offset);
    rightOut.set(block.right, offset);
  }

  // Verify L/R parity and overall peak.
  let maxPeak = 0;
  let maxLrDiff = 0;
  for (let i = 0; i < totalFrames; i++) {
    const p = Math.max(Math.abs(leftOut[i]), Math.abs(rightOut[i]));
    if (p > maxPeak) maxPeak = p;
    const d = Math.abs(leftOut[i] - rightOut[i]);
    if (d > maxLrDiff) maxLrDiff = d;
  }
  assert.equal(maxLrDiff, 0);
  assert.ok(maxPeak < 1.0, `Normalized multi-track mix should stay below 0 dBFS (peak=${maxPeak.toFixed(4)})`);

  // Measure every 100 ms window (280 windows total) for every stem.
  const winLen = SR / 10; // 4800 samples = 100 ms
  const checks = [
    { name: 'Original (100%)', freq: 440, expected: BASE_AMP * 1.0, active: (t) => t >= 0 && t < 25 },
    { name: 'Music 1 (20%)',   freq: 1000, expected: BASE_AMP * 0.2, active: (t) => (t >= 0 && t < 7) || (t >= 9 && t < 28) },
    { name: 'Music 2 (5%)',    freq: 1750, expected: BASE_AMP * 0.05, active: (t) => t >= 2 && t < 20 },
    { name: 'Music 3 (50%)',   freq: 2600, expected: BASE_AMP * 0.5, active: (t) => t >= 5 && t < 15 },
    { name: 'Music 4 (15%)',   freq: 3400, expected: BASE_AMP * 0.15, active: (t) => t >= 12 && t < 25 },
    { name: 'SFX 1 (80%)',     freq: 4200, expected: BASE_AMP * 0.8, active: (t) => t >= 1 && t < 3 },
    { name: 'SFX 2 (35%)',     freq: 5100, expected: BASE_AMP * 0.35, active: (t) => t >= 7 && t < 9 },
    { name: 'SFX 3 (60%)',     freq: 6000, expected: BASE_AMP * 0.6, active: (t) => t >= 14 && t < 16 },
    { name: 'SFX 4 (25%)',     freq: 7000, expected: BASE_AMP * 0.25, active: (t) => t >= 21 && t < 23 },
  ];

  const report = [];
  for (const ch of checks) {
    let minAmp = Infinity;
    let maxAmp = -Infinity;
    let count = 0;
    for (let w = 0; w < 280; w++) {
      const tStart = w * 0.1;
      const tEnd = tStart + 0.1;
      // Skip exact transition boundary windows where a stem turns on/off or cut happens.
      if (ch.active(tStart) && ch.active(tEnd - 0.001) && !(ch.freq === 440 && [10,25].some(cut => tStart < cut + .005 && tEnd > cut - .005))) {
        const amp = windowToneAmp(leftOut, w * winLen, winLen, ch.freq);
        if (amp < minAmp) minAmp = amp;
        if (amp > maxAmp) maxAmp = amp;
        count++;
      }
    }
    const rippleDb = toDb(maxAmp / minAmp);
    const errorDb = Math.abs(toDb(minAmp / ch.expected));
    assert.ok(count > 0, `${ch.name} had active windows`);
    assert.ok(rippleDb < 0.05, `${ch.name} fluctuated ${rippleDb.toFixed(4)} dB peak-to-peak`);
    assert.ok(errorDb < 0.05, `${ch.name} gain deviated ${errorDb.toFixed(4)} dB from target`);
    report.push({ track: ch.name, windows: count, target: ch.expected.toFixed(4), min: minAmp.toFixed(4), max: maxAmp.toFixed(4), rippleDb: rippleDb.toFixed(6) });
  }

  // Confirm Music 1 is strictly silent during SFX 2 replacement [7.0, 9.0) and original is silent during extended tail [25.0, 28.0).
  for (let w = 70; w < 90; w++) {
    const m1InReplace = windowToneAmp(leftOut, w * winLen, winLen, 1000);
    assert.ok(m1InReplace < 1e-6, `Music 1 leaked during SFX replace at ${(w * 0.1).toFixed(1)}s: ${m1InReplace}`);
  }
  for (let w = 250; w < 280; w++) {
    const origInTail = windowToneAmp(leftOut, w * winLen, winLen, 440);
    assert.ok(origInTail < 1e-6, `Original leaked into extended tail at ${(w * 0.1).toFixed(1)}s: ${origInTail}`);
  }

  // Confirm seamless level across the cut seam (9.8s..9.9s vs 10.1s..10.2s).
  const preCutOrig = windowToneAmp(leftOut, 98 * winLen, winLen, 440);
  const postCutOrig = windowToneAmp(leftOut, 101 * winLen, winLen, 440);
  assert.ok(Math.abs(toDb(postCutOrig / preCutOrig)) < 0.01, 'Original volume jumped across cut seam');

  // Hot-mix probe: full-scale 0.9 source files at 100% + 20% + 80% linearly sum > 1.0 (no master limiter).
  const hotOrig = makeSineAudioBuffer(440, 2, 0.9);
  const hotMusic = makeSineAudioBuffer(1000, 2, 0.9);
  const hotSfx = makeSineAudioBuffer(4200, 2, 0.9);
  const hotPlan = await offlineProjectAudio.prepareProject(
    {
      videoFile: makeMockFile('hot.mp4', 'video/mp4', 1000),
      duration: 2,
      trimStart: 0,
      trimEnd: 2,
      segments: [{ start: 0, end: 2 }],
      playbackSpeed: 1,
      speedRanges: [],
      freezes: [],
      extendVideo: false,
      exportNormalize: false,
      ducking: { enabled: false },
      originalAudio: { volume: 100, muted: false, noiseReduction: 'off' },
      clips: [
        { id: 'hm', type: 'music', file: makeMockFile('hm.wav', 'audio/wav', 1000), volume: 20, startTime: 0, duration: 2 },
        { id: 'hs', type: 'sfx', file: makeMockFile('hs.wav', 'audio/wav', 1000), volume: 80, startTime: 0, duration: 2 },
      ],
    },
    {
      sampleRate: SR,
      hasOriginalAudio: true,
      sourceTimelineAlignmentVerified: true,
      streamMix: true,
      core,
      mixer: offlineAudio,
      decode: async (f) => (f.name === 'hot.mp4' ? hotOrig : f.name === 'hm.wav' ? hotMusic : hotSfx),
    }
  );
  const hotBlock = offlineAudio.renderBlock(hotPlan.plan, 0, SR);
  let hotPeak = 0;
  for (let i = 0; i < hotBlock.left.length; i++) hotPeak = Math.max(hotPeak, Math.abs(hotBlock.left[i]));
  assert.ok(hotPeak > 1.0, `Expected linear sum > 1.0 for un-limited full-scale tracks, got ${hotPeak.toFixed(3)}`);

  console.log('[E2E Fluctuation Report]', JSON.stringify({ maxPeak: Number(maxPeak.toFixed(4)), hotMixPeak: Number(hotPeak.toFixed(4)), tracks: report }));
});

test('TalkBack progress text churn guard & honest Read Audio Method reporting', async () => {
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'web', 'app.js'), 'utf8');

  // Verify setExportProgressText only mutates DOM text when percent changes.
  let writes = 0;
  const el = {
    _text: '',
    get textContent() { return this._text; },
    set textContent(v) { writes++; this._text = v; },
  };
  const fnMatch = appSource.match(/function setExportProgressText\(percent\) \{[\s\S]*?\n  \}/);
  assert.ok(fnMatch, 'setExportProgressText found');
  const setExportProgressText = vm.runInNewContext(`(${fnMatch[0]})`, { $: () => el });
  for (let p = 0; p <= 100; p++) {
    for (let f = 0; f < 5; f++) setExportProgressText(p + f * 0.1);
  }
  assert.equal(writes, 101, '505 animation frames must mutate TalkBack progress node exactly 101 times');
  assert.equal(el.textContent, 'Export progress: 100 percent.');

  // Verify Read Audio Method never lies for offline vs live-capture fallback.
  const handlerMatch = appSource.match(/\$\('#btnReadAudioMethod'\)\.addEventListener\('click', \(\) => \{[\s\S]*?\n    \}\);/);
  assert.ok(handlerMatch, 'btnReadAudioMethod handler found');
  let spoken = '';
  let listener;
  const ctx = {
    isExporting: true,
    window: { VoiceCutDebug: { lastExport: { path: 'webcodecs', audioMode: 'offline', audioFallbackReason: '' } } },
    announce: (m) => { spoken = m; },
    $: () => ({ addEventListener: (_, fn) => { listener = fn; } }),
  };
  vm.runInNewContext(handlerMatch[0], ctx);
  listener();
  assert.match(spoken, /independent mixing/i);
  assert.doesNotMatch(spoken, /live recording/i);

  // Ducking forces honest rejection in prepareProject -> live-capture with exact reason.
  await assert.rejects(
    () => offlineProjectAudio.prepareProject(
      {
        videoFile: { name: 'a.mp4', type: 'video/mp4', size: 100 },
        duration: 2,
        trimStart: 0,
        trimEnd: 2,
        segments: [{ start: 0, end: 2 }],
        ducking: { enabled: true, level: 30 },
        originalAudio: { volume: 100, muted: false, noiseReduction: 'off' },
        clips: [],
      },
      { sampleRate: SR, hasOriginalAudio: true, sourceTimelineAlignmentVerified: true, streamMix: true, core, mixer: offlineAudio, decode: async () => makeSineAudioBuffer(440, 2) }
    ),
    (err) => {
      ctx.window.VoiceCutDebug.lastExport = { path: 'webcodecs', audioMode: 'live-capture', audioFallbackReason: err.message };
      listener();
      assert.match(spoken, /live recording/i);
      assert.ok(spoken.includes(err.message), 'Read Audio Method must state the real fallback reason');
      return true;
    }
  );

  // Verify MediaRecorder failover preserves lastFailover onto exportAudioSnapshot('recording').
  assert.match(appSource, /audioMode:\s*path === 'recording' \? 'live-capture' : undefined/);
  assert.match(appSource, /audioFallbackReason:\s*path === 'recording' \? \(window\.VoiceCutDebug\?\.lastFailover \|\| ''\) : ''/);
  assert.match(appSource, /Direct MP4 encoder is unavailable on this browser\./);
});

test('Captions editor: pairs, progressive streaming, duration cap, shift, replace, add, delete, cut export mapping', () => {
  const initial = [
    { start: 0.0, end: 4.0, text: 'Um welcome everyone to VoiceCut editor today' },
    { start: 5.0, end: 9.0, text: 'We adjust music volume and sound effects' },
    { start: 10.5, end: 14.0, text: 'This part gets cut out' },
    { start: 16.0, end: 22.0, text: 'Captions stay synced after the video cut' },
  ];

  // 1. Remove filler words
  const noFiller = captions.applyEditInstruction(initial, 'remove filler words', 30);
  assert.equal(noFiller.matched, true);
  assert.doesNotMatch(noFiller.cues[0].text, /\bum\b/i);

  // 2. 2-word pairs on a timestamp range
  const pairs = captions.applyEditInstruction(noFiller.cues, 'from 0:00 to 0:05 show captions in 2-word pairs', 30);
  assert.equal(pairs.matched, true);
  assert.equal(pairs.cues[0].text, 'welcome everyone');
  assert.equal(pairs.cues[1].text, 'to VoiceCut');
  assert.equal(pairs.cues[2].text, 'editor today');
  // Cue outside range untouched:
  assert.ok(pairs.cues.some((c) => c.text.includes('We adjust music volume')));

  // 3. Progressive streaming word by word
  const streamed = captions.applyEditInstruction(
    [{ start: 0, end: 4, text: 'Hello bright world today' }],
    'stream word by word with progressive reveal',
    30
  );
  assert.equal(streamed.matched, true);
  assert.deepEqual(
    streamed.cues.map((c) => c.text),
    ['Hello', 'Hello bright', 'Hello bright world', 'Hello bright world today']
  );

  // 4. Timestamp-scoped max duration cap
  const capped = captions.applyEditInstruction(initial, 'from 0:00 to 0:09 max 1.5 seconds', 30);
  assert.equal(capped.matched, true);
  assert.ok(capped.cues[0].end - capped.cues[0].start <= 1.5001);
  assert.ok(capped.cues[1].end - capped.cues[1].start <= 1.5001);
  assert.ok(capped.cues[3].end - capped.cues[3].start > 5.0, 'Later cue must remain untouched');

  // 5. Shift later in range
  const shifted = captions.applyEditInstruction(initial, 'shift captions from 0:15 to 0:25 0.5 seconds later', 30);
  assert.equal(shifted.matched, true);
  assert.equal(shifted.cues[3].start, 16.5);
  assert.equal(shifted.cues[0].start, 0.0);

  // 6. Replace at timestamp, add, delete, uppercase, single-line
  const replaced = captions.applyEditInstruction(initial, 'at 0:06 change caption to "Adjusted music volume"', 30);
  assert.equal(replaced.matched, true);
  assert.equal(replaced.cues[1].text, 'Adjusted music volume');

  const added = captions.applyEditInstruction(replaced.cues, 'add caption at 0:26 for 2 seconds: Thanks for watching', 30);
  assert.equal(added.matched, true);
  assert.ok(added.cues.some((c) => c.start === 26 && c.end === 28 && c.text.includes('Thanks for watching')));

  const deleted = captions.applyEditInstruction(added.cues, 'delete captions from 0:10 to 0:14', 30);
  assert.equal(deleted.matched, true);
  assert.ok(!deleted.cues.some((c) => c.text.includes('gets cut out')));

  const upper = captions.applyEditInstruction(deleted.cues, 'single line uppercase', 30);
  assert.equal(upper.matched, true);
  assert.ok(upper.cues.every((c) => !c.text.includes('\n') && c.text === c.text.toUpperCase()));

  // 7. Map through video cut [10, 15] and export SRT/VTT cleanly
  const ranges = core.ranges({ duration: 30, trimStart: 0, trimEnd: 30, segments: [{ start: 0, end: 10 }, { start: 15, end: 30 }] });
  const exportCues = captions.forExport(pairs.cues, ranges, 1, []);
  const srt = captions.serialize(exportCues, 'srt');
  const vtt = captions.serialize(exportCues, 'vtt');
  assert.match(srt, /welcome everyone/);
  assert.doesNotMatch(srt, /gets cut out/);
  assert.match(vtt, /^WEBVTT/);
  assert.match(srt, /00:00:11,000 --> 00:00:17,000/, '16s..22s cue must shift to 11s..17s after deleting 10s..15s');

  // 8. Unmatched natural-language rewrite returns matched: false so cloud AI is requested honestly
  const unmatched = captions.applyEditInstruction(initial, 'translate this sentence into poetic Hindi', 30);
  assert.equal(unmatched.matched, false);
});

test('AI Caption Editor backend route & UI contracts', () => {
  const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server', 'server.js'), 'utf8');
  const providersSource = fs.readFileSync(path.join(__dirname, '..', 'server', 'providers.js'), 'utf8');
  const htmlSource = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'web', 'app.js'), 'utf8');

  assert.match(providersSource, /captionEdit:\s*Boolean\(groqKey\|\|openaiKey\|\|hfToken\)/);
  assert.match(providersSource, /slice\(0,32000\)/);
  assert.match(serverSource, /app\.post\('\/api\/captions\/edit',authorized,jsonParser,jsonJob\('captionEdit'\)\)/);
  assert.match(serverSource, /captionEdit:\s*Boolean\(providers\.configured\.captionEdit\)/);
  assert.match(serverSource, /GROQ_API_KEY, OPENAI_API_KEY, or HF_TOKEN/);
  assert.match(htmlSource, /id="aiCaptionInstruction"/);
  assert.match(htmlSource, /id="btnAiEditCaptions"/);
  assert.match(htmlSource, /id="aiCaptionUseCloud"/);
  assert.match(htmlSource, /id="aiCaptionStatus"/);
  assert.match(appSource, /\/api\/captions\/edit/);
  assert.match(appSource, /signal:\s*aiCaptionAbort\.signal/);
});
