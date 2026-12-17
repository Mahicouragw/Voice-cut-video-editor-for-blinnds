'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const core = require('../web/core.js');
const nr = require('../web/nr.js');
const reverb = require('../web/reverb.js');
const dialogue = require('../web/dialogue-cleanup.js');
const offlineAudio = require('../web/offline-audio.js');
const offlineProjectAudio = require('../web/offline-project-audio.js');
const editorChat = require('../web/editor-chat.js');

const SR = 48000;

function makeBuffer(channels, sr = SR) {
  const len = channels[0].length;
  return {
    sampleRate: sr,
    numberOfChannels: channels.length,
    length: len,
    duration: len / sr,
    getChannelData: (c) => channels[c],
    copyToChannel: (src, c) => channels[c].set(src),
  };
}

function makeMockFile(name, type, size) {
  return { name, type, size, arrayBuffer: async () => new ArrayBuffer(0) };
}

function rms(arr, start = 0, end = arr.length) {
  let sum = 0;
  for (let i = start; i < end; i++) sum += arr[i] * arr[i];
  return Math.sqrt(sum / Math.max(1, end - start));
}

function toneBuffer(freq, sec, amp = 0.2, sr = SR) {
  const len = Math.round(sec * sr);
  const d = new Float32Array(len);
  for (let i = 0; i < len; i++) d[i] = Math.sin((2 * Math.PI * freq * i) / sr) * amp;
  return makeBuffer([d, new Float32Array(d)], sr);
}

test('Priority 1 & 4: repeated exports, fresh projects, reopened projects keep identical gain (5/20/50/100%) and soft limiter prevents clipping', async () => {
  const volumes = [5, 20, 50, 100];
  const results = [];
  for (let run = 0; run < 3; run++) {
    for (const vol of volumes) {
      const origFile = makeMockFile(`proj-${run}-${vol}.mp4`, 'video/mp4', 10000);
      const musFile = makeMockFile(`mus-${run}-${vol}.wav`, 'audio/wav', 10000);
      const buffers = new Map([
        [origFile, toneBuffer(440, 2, 0.2)],
        [musFile, toneBuffer(1000, 2, 0.2)],
      ]);
      const project = {
        videoFile: origFile,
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
        clips: [{ id: 'm1', type: 'music', file: musFile, volume: vol, startTime: 0, duration: 2 }],
      };
      const prepared = await offlineProjectAudio.prepareProject(project, {
        sampleRate: SR,
        hasOriginalAudio: true,
        sourceTimelineAlignmentVerified: true,
        streamMix: true,
        softLimit: true,
        allowNormalize: true,
        core,
        mixer: offlineAudio,
        decode: async (f) => buffers.get(f),
      });
      const out = offlineAudio.renderBlock(prepared.plan, 0, SR);
      // Extract music tone amplitude via single-bin DFT on 1000 Hz.
      let re = 0, im = 0;
      for (let i = 0; i < SR; i++) {
        const ph = (2 * Math.PI * 1000 * i) / SR;
        re += out.left[i] * Math.cos(ph);
        im -= out.left[i] * Math.sin(ph);
      }
      const amp = (2 * Math.hypot(re, im)) / SR;
      const expected = 0.2 * (vol / 100);
      assert.ok(Math.abs(amp - expected) < 0.0005, `Run ${run} volume ${vol}% expected ${expected}, got ${amp}`);
      results.push({ run, vol, amp: Number(amp.toFixed(5)) });
    }
  }
  // Confirm hot-mix softLimit keeps output strictly below 1.0 even when tracks sum to 1.69+.
  const hotOrig = toneBuffer(440, 1, 0.9);
  const hotMus = toneBuffer(1000, 1, 0.9);
  const hotPlan = offlineAudio.makeMixPlan({
    sampleRate: SR,
    duration: 1,
    masterGain: 1.5,
    softLimit: true,
    tracks: [
      { channels: [hotOrig.getChannelData(0)], sampleRate: SR, start: 0, gain: 1 },
      { channels: [hotMus.getChannelData(0)], sampleRate: SR, start: 0, gain: 0.8 },
    ],
  });
  const hotOut = offlineAudio.renderBlock(hotPlan, 0, SR);
  let peak = 0;
  for (let i = 0; i < hotOut.left.length; i++) peak = Math.max(peak, Math.abs(hotOut.left[i]));
  assert.ok(peak <= 0.995, `softLimit must cap peak below 0.995, got ${peak}`);

  // Confirm negative fade clamp prevents phase inversion at boundary edges.
  const fadePlan = offlineAudio.makeMixPlan({
    sampleRate: SR,
    duration: 1,
    tracks: [{
      channels: [new Float32Array(SR).fill(1)],
      sampleRate: SR,
      start: 0,
      gain: 1,
      fadeIn: 0.1,
      fadeOut: 0.2,
      fadeOffset: 0,
      fadeLength: 1.0,
    }],
  });
  const fadeOut = offlineAudio.renderBlock(fadePlan, 0, SR);
  for (let i = 0; i < fadeOut.left.length; i++) {
    assert.ok(fadeOut.left[i] >= 0 && fadeOut.left[i] <= 1, `fade must stay clamped in [0,1], got ${fadeOut.left[i]}`);
  }
});

test('Priority 2 & 3: Dialogue Cleanup reduces background voice & door-slam/clap impulses without chopping continuous speech', async () => {
  const sec = 3.0;
  const len = Math.round(sec * SR);
  const x = new Float32Array(len);
  let seed = 12345;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return (seed / 4294967296) * 2 - 1; };

  // 0.0-0.6s: quiet room noise + faint competing background speech (0.04 amp)
  // 0.6-1.8s: loud main foreground speaker (0.45 amp, 220+660 Hz harmonics)
  // 1.8-2.4s: quiet background noise + sharp door slam impulse at 2.05s (25ms burst at 0.85 amp)
  // 2.4-3.0s: clap impulse at 2.65s (15ms burst at 0.80 amp)
  for (let i = 0; i < len; i++) {
    const t = i / SR;
    const room = rand() * 0.008;
    const bgVoice = (t < 0.6) ? Math.sin(2 * Math.PI * 190 * t) * 0.035 + Math.sin(2 * Math.PI * 520 * t) * 0.015 : 0;
    const fgVoice = (t >= 0.6 && t < 1.8) ? Math.sin(2 * Math.PI * 220 * t) * 0.35 + Math.sin(2 * Math.PI * 660 * t) * 0.15 : 0;
    const doorSlam = (t >= 2.05 && t < 2.075) ? rand() * 0.85 : 0;
    const clap = (t >= 2.65 && t < 2.665) ? rand() * 0.80 : 0;
    x[i] = room + bgVoice + fgVoice + doorSlam + clap;
  }

  const input = makeBuffer([x], SR);
  const res = await dialogue.processBuffer(
    input,
    dialogue.CLEAR_FOREGROUND_PRESET,
    null,
    (ch, l, sr) => makeBuffer(Array.from({ length: ch }, () => new Float32Array(l)), sr)
  );
  const y = res.buffer.getChannelData(0);

  const bgBefore = rms(x, Math.round(0.1 * SR), Math.round(0.5 * SR));
  const bgAfter = rms(y, Math.round(0.1 * SR), Math.round(0.5 * SR));
  const fgBefore = rms(x, Math.round(0.8 * SR), Math.round(1.6 * SR));
  const fgAfter = rms(y, Math.round(0.8 * SR), Math.round(1.6 * SR));
  const slamBefore = rms(x, Math.round(2.05 * SR), Math.round(2.075 * SR));
  const slamAfter = rms(y, Math.round(2.05 * SR), Math.round(2.075 * SR));

  assert.ok(res.transientsFound >= 2, `Expected door slam + clap detected, got ${res.transientsFound}`);
  assert.ok(bgAfter < bgBefore * 0.75, `Background voice must drop (before=${bgBefore.toFixed(4)}, after=${bgAfter.toFixed(4)})`);
  assert.ok(slamAfter < slamBefore * 0.75, `Door slam impulse must drop (before=${slamBefore.toFixed(4)}, after=${slamAfter.toFixed(4)})`);
  assert.ok(fgAfter > fgBefore * 0.75, `Foreground voice must stay intact (before=${fgBefore.toFixed(4)}, after=${fgAfter.toFixed(4)})`);

  // Check zero millisecond dropouts inside continuous foreground speech (0.7s..1.7s, 10ms windows).
  const win10ms = Math.round(0.01 * SR);
  let minSpeechWin = Infinity;
  for (let p = Math.round(0.7 * SR); p + win10ms < Math.round(1.7 * SR); p += win10ms) {
    minSpeechWin = Math.min(minSpeechWin, rms(y, p, p + win10ms));
  }
  assert.ok(minSpeechWin > fgAfter * 0.35, `Continuous speech must have zero millisecond dropouts (min=${minSpeechWin.toFixed(4)}, avg=${fgAfter.toFixed(4)})`);

  // Verify nr.js Levels use hangover hold frames, fast attack, and gentle release to avoid syllable chopping.
  assert.ok(nr.LEVELS.voicefocus.hold >= 4 && nr.LEVELS.voicefocus.attack >= 0.65 && nr.LEVELS.voicefocus.release <= 0.12);
  assert.ok(nr.LEVELS.ultra.hold >= 2 && nr.LEVELS.ultra.attack >= 0.65 && nr.LEVELS.ultra.release <= 0.35);
});

test('Priority 5: Grand Hall Vocal Reverb generates deterministic stereo IR, honors every parameter, and matches in offline export', async () => {
  const preset = reverb.GRAND_HALL_PRESET;
  assert.equal(preset.decay, 4.2);
  assert.equal(preset.preDelayMs, 42);
  assert.equal(preset.wet, 19);
  assert.equal(preset.dry, 81);
  assert.equal(preset.spaceSize, 100);
  assert.equal(preset.stereoWidth, 99);
  assert.equal(preset.lowCutHz, 130);

  const ir1 = reverb.generateImpulseResponse(preset, SR);
  const ir2 = reverb.generateImpulseResponse(preset, SR);
  assert.deepEqual(ir1.left, ir2.left, 'IR must be deterministic for preview/export parity');
  assert.deepEqual(ir1.right, ir2.right);

  // Pre-delay silence check: first 40ms must be effectively silent.
  const preDelayEnd = Math.round(0.039 * SR);
  assert.ok(rms(ir1.left, 0, preDelayEnd) < 1e-4, 'Pre-delay must precede reverb onset');

  // Stereo width check: 99% width -> L and R differ meaningfully; 0% width -> mono identical.
  const irMono = reverb.generateImpulseResponse({ ...preset, stereoWidth: 0 }, SR);
  let maxMonoDiff = 0;
  for (let i = 0; i < 4000; i++) maxMonoDiff = Math.max(maxMonoDiff, Math.abs(irMono.left[i] - irMono.right[i]));
  assert.ok(maxMonoDiff < 1e-6, 'stereoWidth 0% must produce identical L/R');

  // Space size check: smaller space size shortens/changes reflection energy distribution.
  const irSmall = reverb.generateImpulseResponse({ ...preset, spaceSize: 20, decay: 1.5 }, SR);
  assert.ok(irSmall.length < ir1.length, 'Decay changes IR length independently');

  // Offline export with Grand Hall Reverb ON on original audio + voice-over (NOT music/SFX).
  const origFile = makeMockFile('vox.mp4', 'video/mp4', 10000);
  const voFile = makeMockFile('vo.wav', 'audio/wav', 10000);
  const musFile = makeMockFile('bg.wav', 'audio/wav', 10000);
  const impulse = new Float32Array(SR); impulse[1000] = 0.8;
  const buffers = new Map([
    [origFile, makeBuffer([impulse, new Float32Array(impulse)])],
    [voFile, makeBuffer([new Float32Array(impulse), new Float32Array(impulse)])],
    [musFile, toneBuffer(1000, 1, 0.2)],
  ]);
  const prepared = await offlineProjectAudio.prepareProject(
    {
      videoFile: origFile,
      duration: 1,
      trimStart: 0,
      trimEnd: 1,
      segments: [{ start: 0, end: 1 }],
      playbackSpeed: 1,
      speedRanges: [],
      freezes: [],
      extendVideo: false,
      exportNormalize: false,
      ducking: { enabled: false },
      originalAudio: { volume: 100, muted: false, noiseReduction: 'off', reverb: { ...preset } },
      clips: [
        { id: 'vo1', type: 'voiceover', file: voFile, volume: 100, startTime: 0, duration: 1, reverb: { ...preset } },
        { id: 'm1', type: 'music', file: musFile, volume: 20, startTime: 0, duration: 1 },
      ],
    },
    {
      sampleRate: SR,
      hasOriginalAudio: true,
      sourceTimelineAlignmentVerified: true,
      streamMix: true,
      reverb,
      core,
      mixer: offlineAudio,
      decode: async (f) => buffers.get(f),
    }
  );
  const out = offlineAudio.renderBlock(prepared.plan, 0, SR);
  // Expect audible reverb tail after impulse (at 200ms..600ms) from original & VO.
  const tailRms = rms(out.left, Math.round(0.2 * SR), Math.round(0.6 * SR));
  assert.ok(tailRms > 0.005, `Expected audible Grand Hall tail in offline export, got rms=${tailRms}`);
});

test('AI Video Editor Chat planner + permanent app.js / server.js / index.html wiring', () => {
  const plan = editorChat.planLocalEdit(
    'Cut from 0:10 to 0:15, set music volume to 15%, remove background voices and door closing sound, apply Grand Hall Vocal reverb, and show captions in 2-word pairs',
    60
  );
  assert.equal(plan.matched, true);
  const types = new Set(plan.actions.map((a) => a.type));
  assert.ok(types.has('cutRange'));
  assert.ok(types.has('setVolume'));
  assert.ok(types.has('applyDialogueCleanup'));
  assert.ok(types.has('setReverb'));
  assert.ok(types.has('editCaptions'));

  const appSource = fs.readFileSync(path.join(__dirname, '..', 'web', 'app.js'), 'utf8');
  const htmlSource = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server', 'server.js'), 'utf8');

  assert.match(appSource, /let originalNRChain = null;/);
  assert.match(appSource, /originalNRChain\.output\.disconnect\(\)/);
  assert.match(appSource, /delete clip\.waveform;/);
  assert.match(appSource, /allowNormalize:\s*true,\s*softLimit:\s*true,\s*reverb:\s*window\.VoiceCutReverb/);
  assert.match(appSource, /VoiceCutCore\.deleteRange\(project,\s*s,\s*e\)/);
  assert.match(appSource, /compressor\.attack\.value=0\.012;compressor\.release\.value=0\.18;/);
  assert.match(htmlSource, /id="section-dialogue-cleanup"/);
  assert.match(htmlSource, /id="section-reverb"/);
  assert.match(htmlSource, /id="section-editor-chat"/);
  assert.match(htmlSource, /web\/reverb\.js/);
  assert.match(htmlSource, /web\/dialogue-cleanup\.js/);
  assert.match(htmlSource, /web\/editor-chat\.js/);
  assert.match(serverSource, /app\.post\('\/api\/editor\/chat',authorized,jsonParser,jsonJob\('editorChat'\)\)/);
});

test('Hall Reverb scales monotonically from 0% to 19% to 50% to 98% to 100%, applies 42ms delay/pre-delay, and connects live preview graph', () => {
  assert.equal(reverb.HALL_REVERB_98_PRESET.wet, 98);
  assert.equal(reverb.HALL_REVERB_98_PRESET.preDelayMs, 42);
  assert.equal(reverb.HALL_REVERB_98_PRESET.delayMs, 42);
  assert.equal(reverb.HALL_REVERB_100_PRESET.wet, 100);
  assert.equal(reverb.HALL_REVERB_100_PRESET.preDelayMs, 42);
  assert.equal(reverb.HALL_REVERB_100_PRESET.delayMs, 42);

  // Broadband voice-like signal ensures wet scaling is NOT crushed flat by a global peak trim.
  const len = Math.round(1.5 * SR);
  const dry = new Float32Array(len);
  let seed = 42;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return (seed / 4294967296) * 2 - 1; };
  let lp = 0;
  for (let i = 0; i < Math.round(0.4 * SR); i++) {
    lp = lp * 0.72 + rnd() * 0.28;
    dry[i] = 0.25 * lp;
  }
  const measureTail = (wet) => {
    const out = reverb.applyStereo([dry, dry], SR, { ...reverb.GRAND_HALL_PRESET, wet, dry: 0, delayMix: 0 });
    return rms(out.channels[0], Math.round(0.5 * SR), Math.round(1.1 * SR));
  };
  const t0 = measureTail(0);
  const t19 = measureTail(19);
  const t50 = measureTail(50);
  const t98 = measureTail(98);
  const t100 = measureTail(100);
  assert.ok(t0 < 1e-6, `0% wet must be silent, got ${t0}`);
  assert.ok(t19 > t0 && t50 > t19 * 1.8 && t98 > t50 * 1.3 && t100 >= t98,
    `Hall reverb tail must rise clearly from 0%->19%->50%->98%->100%, got ${[t0, t19, t50, t98, t100].map(v => v.toFixed(4)).join(', ')}`);

  // Discrete 42ms band-limited vocal delay tap test (2016 samples at 48kHz).
  const imp = new Float32Array(Math.round(0.3 * SR));
  for (let i = 0; i < Math.round(0.008 * SR); i++) imp[100 + i] = 0.6 * Math.sin((2 * Math.PI * 500 * i) / SR);
  const delayed = reverb.applyStereo([imp, imp], SR, { ...reverb.GRAND_HALL_PRESET, wet: 0, dry: 100, delayMs: 42, delayMix: 50, ducking: 0 });
  const echoStart = 100 + Math.round(0.042 * SR);
  const echoRms = rms(delayed.channels[0], echoStart, echoStart + Math.round(0.012 * SR));
  assert.ok(echoRms > 0.12, `Expected crisp 42ms vocal delay echo RMS > 0.12 around sample ${echoStart}, got ${echoRms}`);

  // UI & live preview wiring guards: ensureOriginalGraph() connected in playVideo, applyReverbSettingsToTarget, and btnPreviewReverb!
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'web', 'app.js'), 'utf8');
  const htmlSource = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(htmlSource, /id="reverbHallAmount"/);
  assert.match(htmlSource, /id="reverbDelayMs"/);
  assert.match(htmlSource, /id="reverbDelayMix"/);
  assert.match(htmlSource, /id="btnPresetHall98"/);
  assert.match(htmlSource, /id="btnPresetHall100"/);
  assert.match(appSource, /function readReverbNum\(/);
  assert.match(appSource, /if \(project\.originalAudio\?\.reverb\?\.enabled === true\)[\s\S]{0,100}ensureOriginalGraph\(\)/);
  assert.match(appSource, /if \(obj\.reverb\.enabled \|\| originalSource\)[\s\S]{0,100}ensureOriginalGraph\(\)/);
});

test('Vocal-First Hall ducking, Dialogue Isolator v2 (250ms door slam + interview), TalkBack anti-stutter & honest Groq diagnostics', async () => {
  // 1. Vocal-First Hall presets keep dry voice 100% upfront and duck wet tail behind active speech.
  assert.equal(reverb.VOCAL_FRONT_HALL_PRESET.dry, 100);
  assert.equal(reverb.HALL_REVERB_98_PRESET.dry, 100);
  assert.equal(reverb.HALL_REVERB_100_PRESET.dry, 100);
  assert.ok(reverb.VOCAL_FRONT_HALL_PRESET.ducking >= 60);
  assert.ok(reverb.VOCAL_FRONT_HALL_PRESET.delayMs >= 42);

  // Compare wet tail level DURING loud dry speech vs unducked (ducking=0) — ducking must push hall behind voice!
  const dur = Math.round(1.6 * SR);
  const voice = new Float32Array(dur);
  for (let i = 0; i < Math.round(0.9 * SR); i++) {
    const t = i / SR;
    voice[i] = 0.28 * (Math.sin(2 * Math.PI * 210 * t) + 0.5 * Math.sin(2 * Math.PI * 630 * t));
  }
  const wetUnducked = reverb.applyStereo([voice, voice], SR, { ...reverb.VOCAL_FRONT_HALL_PRESET, dry: 0, delayMix: 0, ducking: 0 });
  const wetDucked = reverb.applyStereo([voice, voice], SR, { ...reverb.VOCAL_FRONT_HALL_PRESET, dry: 0, delayMix: 0, ducking: 90 });
  const duringUnducked = rms(wetUnducked.channels[0], Math.round(0.35 * SR), Math.round(0.85 * SR));
  const duringDucked = rms(wetDucked.channels[0], Math.round(0.35 * SR), Math.round(0.85 * SR));
  const afterUnducked = rms(wetUnducked.channels[0], Math.round(1.25 * SR), Math.round(1.55 * SR));
  const afterDucked = rms(wetDucked.channels[0], Math.round(1.25 * SR), Math.round(1.55 * SR));
  assert.ok(duringDucked < duringUnducked * 0.55, `Ducking must pull hall behind active speech (unducked=${duringUnducked.toFixed(4)}, ducked=${duringDucked.toFixed(4)})`);
  assert.ok(afterDucked > afterUnducked * 0.45, `Hall tail must bloom back up after speech stops (unducked=${afterUnducked.toFixed(4)}, ducked=${afterDucked.toFixed(4)})`);

  // 2. Dialogue Isolator v2.0 suppresses a 250ms reverberant door slam + competing background interview.
  const dLen = Math.round(3.6 * SR);
  const mix = new Float32Array(dLen);
  let s2 = 777;
  const r2 = () => { s2 = (s2 * 1664525 + 1013904223) >>> 0; return (s2 / 4294967296) * 2 - 1; };
  for (let i = 0; i < dLen; i++) {
    const t = i / SR;
    const room = r2() * 0.012;
    // Competing background interview (0.0s..0.9s) at ~22% of foreground loudness
    const bgInterview = t < 0.9 ? 0.08 * Math.sin(2 * Math.PI * 185 * t) + 0.04 * Math.sin(2 * Math.PI * 555 * t) : 0;
    // Dominant close-mic speaker (0.9s..2.2s)
    const fgVoice = (t >= 0.9 && t < 2.2) ? 0.40 * Math.sin(2 * Math.PI * 225 * t) + 0.18 * Math.sin(2 * Math.PI * 675 * t) : 0;
    // Reverberant 250ms door slam (2.4s..2.65s): low thud + broadband wood crack decaying exponentially
    const dt = t - 2.4;
    const doorSlam = (dt >= 0 && dt < 0.25) ? Math.exp(-dt * 12) * (0.75 * r2() + 0.4 * Math.sin(2 * Math.PI * 135 * dt)) : 0;
    // Sharp clap at 3.1s
    const clap = (t >= 3.1 && t < 3.118) ? r2() * 0.85 : 0;
    mix[i] = room + bgInterview + fgVoice + doorSlam + clap;
  }
  const iso = await dialogue.processBuffer(
    makeBuffer([mix], SR),
    dialogue.CLEAR_FOREGROUND_PRESET,
    null,
    (ch, l, sr) => makeBuffer(Array.from({ length: ch }, () => new Float32Array(l)), sr)
  );
  const outIso = iso.buffer.getChannelData(0);
  const bgIn = rms(mix, Math.round(0.15 * SR), Math.round(0.75 * SR));
  const bgOut = rms(outIso, Math.round(0.15 * SR), Math.round(0.75 * SR));
  const fgIn = rms(mix, Math.round(1.1 * SR), Math.round(2.0 * SR));
  const fgOut = rms(outIso, Math.round(1.1 * SR), Math.round(2.0 * SR));
  const slamIn = rms(mix, Math.round(2.4 * SR), Math.round(2.65 * SR));
  const slamOut = rms(outIso, Math.round(2.4 * SR), Math.round(2.65 * SR));
  assert.ok(iso.transientsFound >= 2, `Expected 250ms door slam + clap detected, got ${iso.transientsFound}`);
  assert.ok(bgOut < bgIn * 0.35, `Background interview must drop strongly (in=${bgIn.toFixed(4)}, out=${bgOut.toFixed(4)})`);
  assert.ok(slamOut < slamIn * 0.35, `250ms door slam must drop strongly (in=${slamIn.toFixed(4)}, out=${slamOut.toFixed(4)})`);
  assert.ok(fgOut > fgIn * 0.72, `Foreground speaker must stay strong (in=${fgIn.toFixed(4)}, out=${fgOut.toFixed(4)})`);

  // 3. TalkBack stability guards & honest Groq diagnostics wiring.
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'web', 'app.js'), 'utf8');
  const htmlSource = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server', 'server.js'), 'utf8');

  assert.match(htmlSource, /id="statusArea" aria-live="off"/);
  assert.match(htmlSource, /id="reverbStatus" aria-live="off"/);
  assert.match(htmlSource, /id="dialogueCleanupStatus" aria-live="off"/);
  assert.match(htmlSource, /id="editorAgentFeed" class="agent-feed" role="log" aria-live="off"/);
  assert.match(htmlSource, /id="btnPresetVocalFront"/);
  assert.match(htmlSource, /id="reverbDucking"/);
  assert.match(htmlSource, /id="btnCheckCloudAI"/);

  assert.match(appSource, /if \(lastAppliedOriginalNR === nrLevel\) return;/);
  assert.match(appSource, /function updateClipReverbNodeInPlace\(/);
  assert.match(appSource, /function describeCloudAIError\(/);
  assert.match(appSource, /async function checkCloudAIStatus\(/);
  assert.doesNotMatch(appSource, /VoiceCutStorage\.save\(snapshot\)\)\.then\(\(\)=>\{announce\('Project saved\.'\);\}\)/);

  assert.match(serverSource, /cleanEnvKey\(/);
  assert.match(serverSource, /llmConfigured:Boolean\(providers\.configured\.captionEdit\),llmProviders/);
});

test('Grand Hall Vocal full chain (Compressor -> De-Esser -> Pre-Delay -> Large Hall Reverb) & Dialogue Enhancer anti-stutter fix', async () => {
  const c = reverb.GRAND_HALL_VOCAL_CHAIN;
  assert.equal(c.enabled, true);
  assert.equal(c.compressorEnabled, true);
  assert.equal(c.deEsserEnabled, true);
  assert.ok(c.preDelayMs >= 35 && c.preDelayMs <= 45, `Pre-delay should be 35-45ms, got ${c.preDelayMs}`);
  assert.ok(c.wet >= 20 && c.wet <= 30, `Wet mix should be 20-30%, got ${c.wet}`);
  assert.ok(c.dry >= 70 && c.dry <= 80, `Dry mix should be 70-80%, got ${c.dry}`);
  assert.ok(c.decay >= 4.5 && c.spaceSize === 100 && c.lowCutHz >= 150);
  assert.ok(c.deEsserFreqHz >= 6000 && c.deEsserFreqHz <= 8000);

  // 1. Compressor reduces dynamic gap between loud and soft vocal phrases.
  const dyn = new Float32Array(Math.round(1.0 * SR));
  for (let i = 0; i < Math.round(0.4 * SR); i++) dyn[i] = 0.08 * Math.sin((2 * Math.PI * 300 * i) / SR);
  for (let i = Math.round(0.45 * SR); i < Math.round(0.95 * SR); i++) dyn[i] = 0.80 * Math.sin((2 * Math.PI * 300 * i) / SR);
  const compOut = reverb.applyStereo([dyn, dyn], SR, { ...c, enabled: false, deEsserEnabled: false });
  const softIn = rms(dyn, Math.round(0.1 * SR), Math.round(0.35 * SR));
  const loudIn = rms(dyn, Math.round(0.55 * SR), Math.round(0.9 * SR));
  const softOut = rms(compOut.channels[0], Math.round(0.1 * SR), Math.round(0.35 * SR));
  const loudOut = rms(compOut.channels[0], Math.round(0.55 * SR), Math.round(0.9 * SR));
  assert.ok(loudOut / softOut < (loudIn / softIn) * 0.6,
    `Compressor must narrow dynamic ratio (in=${(loudIn / softIn).toFixed(2)}, out=${(loudOut / softOut).toFixed(2)})`);

  // 2. De-Esser reduces harsh 7 kHz "S" sibilance while leaving 500 Hz vowel warmth bright & intact!
  const sib = new Float32Array(Math.round(0.4 * SR));
  const vowel = new Float32Array(Math.round(0.4 * SR));
  for (let i = 0; i < sib.length; i++) {
    sib[i] = 0.4 * Math.sin((2 * Math.PI * 7000 * i) / SR);
    vowel[i] = 0.4 * Math.sin((2 * Math.PI * 500 * i) / SR);
  }
  const sibOut = reverb.applyStereo([sib, sib], SR, { ...c, enabled: false, compressorEnabled: false, deEsserAmount: 75 });
  const vowOut = reverb.applyStereo([vowel, vowel], SR, { ...c, enabled: false, compressorEnabled: false, deEsserAmount: 75 });
  const sibRatio = rms(sibOut.channels[0], Math.round(0.1 * SR), Math.round(0.35 * SR)) / rms(sib, Math.round(0.1 * SR), Math.round(0.35 * SR));
  const vowRatio = rms(vowOut.channels[0], Math.round(0.1 * SR), Math.round(0.35 * SR)) / rms(vowel, Math.round(0.1 * SR), Math.round(0.35 * SR));
  assert.ok(sibRatio < 0.72, `De-Esser must attenuate 7 kHz sibilance, got ratio ${sibRatio.toFixed(3)}`);
  assert.ok(vowRatio > 0.95, `De-Esser must NOT dull 500 Hz vowel, got ratio ${vowRatio.toFixed(3)}`);

  // 3. Large Hall IR genuinely exceeds small-room IR in late tail energy & duration.
  const largeIr = reverb.generateImpulseResponse(c, SR);
  const smallIr = reverb.generateImpulseResponse({ ...c, spaceSize: 20, decay: 1.0 }, SR);
  assert.ok(largeIr.length > smallIr.length * 4, 'Large Hall IR must have far longer concert-hall tail than small room');
  const lateHall = rms(largeIr.left, Math.round(0.6 * SR), Math.round(1.6 * SR));
  assert.ok(lateHall > 0.0004, `Expected lush late concert-hall tail energy (0.6-1.6s), got ${lateHall}`);

  // 4. Offline export runs Compressor-only/De-Esser-only via prepareProject when reverb is off.
  const voFile = makeMockFile('vox-comp.wav', 'audio/wav', 5000);
  const prepared = await offlineProjectAudio.prepareProject(
    {
      videoFile: null,
      duration: 1,
      trimStart: 0,
      trimEnd: 1,
      segments: [{ start: 0, end: 1 }],
      playbackSpeed: 1,
      speedRanges: [],
      freezes: [],
      extendVideo: false,
      exportNormalize: false,
      ducking: { enabled: false },
      originalAudio: { volume: 100, muted: true, noiseReduction: 'off' },
      clips: [{
        id: 'vo_comp', type: 'voiceover', file: voFile, volume: 100, startTime: 0, duration: 1,
        reverb: { ...c, enabled: false },
      }],
    },
    {
      sampleRate: SR,
      hasOriginalAudio: false,
      sourceTimelineAlignmentVerified: true,
      streamMix: true,
      reverb,
      core,
      mixer: offlineAudio,
      decode: async () => makeBuffer([dyn, new Float32Array(dyn)]),
    }
  );
  const exported = offlineAudio.renderBlock(prepared.plan, 0, SR);
  const expSoft = rms(exported.left, Math.round(0.1 * SR), Math.round(0.35 * SR));
  const expLoud = rms(exported.left, Math.round(0.55 * SR), Math.round(0.9 * SR));
  assert.ok(expLoud / expSoft < (loudIn / softIn) * 0.65, 'Offline export must apply Compressor even when reverb tail is off');

  // 5. Dialogue enhancer anti-stutter & full chain UI guards.
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'web', 'app.js'), 'utf8');
  const htmlSource = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const dlgSource = fs.readFileSync(path.join(__dirname, '..', 'web', 'dialogue-cleanup.js'), 'utf8');
  assert.match(htmlSource, /id="vocalCompEnabled"/);
  assert.match(htmlSource, /id="vocalCompThreshold"/);
  assert.match(htmlSource, /id="vocalCompRatio"/);
  assert.match(htmlSource, /id="vocalDeEsserEnabled"/);
  assert.match(htmlSource, /id="vocalDeEsserFreq"/);
  assert.match(htmlSource, /id="vocalDeEsserAmount"/);
  assert.match(appSource, /function disposeAudioNodeForClip\(/);
  assert.match(appSource, /GRAND_HALL_VOCAL_CHAIN/);
  assert.doesNotMatch(appSource, /else if \(!forExport \|\| node\.lastExportGain === undefined/);
  assert.match(dlgSource, /const HOLD_FRAMES = 12;/);
});

test('offline export supports enhanced original WAV clip, merge panel keeps errors visible, and SFX flush on backgrounding', async () => {
  // 1. Offline export supports original.enhanced === true with a valid cleaned WAV clip (zero live-recording fallback!)
  const cleanedPcm = new Float32Array(SR);
  for (let i = 0; i < SR; i++) cleanedPcm[i] = 0.25 * Math.sin((2 * Math.PI * 440 * i) / SR);
  const cleanedFile = makeMockFile('dialogue-cleaned.wav', 'audio/wav', 96000);
  const sfxPcm = new Float32Array(Math.round(0.2 * SR));
  for (let i = 0; i < sfxPcm.length; i++) sfxPcm[i] = 0.2 * Math.sin((2 * Math.PI * 880 * i) / SR);
  const sfxFile = makeMockFile('whoosh.ogg', 'audio/ogg', 8000);

  const decodedRoles = [];
  const prepared = await offlineProjectAudio.prepareProject(
    {
      videoFile: makeMockFile('raw.mp4', 'video/mp4', 12000),
      duration: 1,
      trimStart: 0,
      trimEnd: 1,
      segments: [{ start: 0, end: 1 }],
      playbackSpeed: 1,
      speedRanges: [],
      freezes: [],
      extendVideo: false,
      exportNormalize: false,
      ducking: { enabled: false },
      originalAudio: {
        volume: 80, muted: false, fadeIn: 0, fadeOut: 0, noiseReduction: 'off',
        enhanced: true, enhancedUsesOriginalVolume: true, enhancedUsesOriginalFades: true, enhancedMuted: false,
      },
      clips: [
        { id: 'enhanced_orig_1', type: 'voiceover', isEnhancedOriginal: true, file: cleanedFile, volume: 100, startTime: 0, duration: 1, noiseReduction: 'off' },
        { id: 'sfx_1', type: 'sfx', file: sfxFile, volume: 100, startTime: 0.3, duration: 0.2, noiseReduction: 'off' },
      ],
    },
    {
      sampleRate: SR,
      hasOriginalAudio: true,
      sourceTimelineAlignmentVerified: true,
      streamMix: true,
      reverb,
      core,
      mixer: offlineAudio,
      decode: async (f, _sr, ctx) => {
        decodedRoles.push([f.name, ctx.role]);
        return f.name === 'dialogue-cleaned.wav'
          ? makeBuffer([cleanedPcm, new Float32Array(cleanedPcm)])
          : makeBuffer([sfxPcm, new Float32Array(sfxPcm)]);
      },
    }
  );
  assert.deepEqual(decodedRoles, [['dialogue-cleaned.wav', 'overlay'], ['whoosh.ogg', 'overlay']]);
  const out = offlineAudio.renderBlock(prepared.plan, 0, SR);
  assert.ok(rms(out.left, 0, Math.round(0.2 * SR)) > 0.12, 'Cleaned original WAV must render offline at expected gain');
  assert.ok(rms(out.left, Math.round(0.32 * SR), Math.round(0.48 * SR)) > 0.12, 'SFX overlay must render alongside enhanced original');

  // Legacy enhanced project without enhancedUsesOriginalVolume preserves clip.volume
  const legacyPrep = await offlineProjectAudio.prepareProject(
    {
      videoFile: makeMockFile('raw.mp4', 'video/mp4', 12000),
      duration: 1,
      trimStart: 0,
      trimEnd: 1,
      segments: [{ start: 0, end: 1 }],
      playbackSpeed: 1,
      speedRanges: [],
      freezes: [],
      extendVideo: false,
      exportNormalize: false,
      ducking: { enabled: false },
      originalAudio: { volume: 100, muted: false, noiseReduction: 'off', enhanced: true },
      clips: [
        { id: 'enhanced_orig_legacy', type: 'voiceover', isEnhancedOriginal: true, file: cleanedFile, volume: 25, startTime: 0, duration: 1, noiseReduction: 'off' },
      ],
    },
    {
      sampleRate: SR,
      hasOriginalAudio: true,
      sourceTimelineAlignmentVerified: true,
      reverb,
      core,
      mixer: offlineAudio,
      decode: async () => makeBuffer([cleanedPcm, new Float32Array(cleanedPcm)]),
    }
  );
  const legOut = offlineAudio.renderBlock(legacyPrep.plan, 0, SR);
  const legRms = rms(legOut.left, Math.round(0.1 * SR), Math.round(0.5 * SR));
  const fullRms = rms(out.left, Math.round(0.05 * SR), Math.round(0.25 * SR));
  assert.ok(legRms < fullRms * 0.45, `Legacy 25% clip gain must be quieter than 80% (${legRms.toFixed(4)} vs ${fullRms.toFixed(4)})`);

  // Enhanced original without backing WAV clip still refuses offline mix honestly
  await assert.rejects(
    offlineProjectAudio.prepareProject(
      {
        videoFile: makeMockFile('raw.mp4', 'video/mp4', 12000),
        duration: 1, trimStart: 0, trimEnd: 1, segments: [{ start: 0, end: 1 }],
        originalAudio: { volume: 100, muted: false, noiseReduction: 'off', enhanced: true },
        clips: [],
      },
      { sampleRate: SR, hasOriginalAudio: true, sourceTimelineAlignmentVerified: true, core, mixer: offlineAudio, decode: async () => makeBuffer([cleanedPcm]) }
    ),
    { name: 'UnsupportedProject' }
  );

  // 2. Editor merge, error visibility, SFX immediate save & background flush, and overlay OfflineAudioContext fallback guards
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'web', 'app.js'), 'utf8');
  const htmlSource = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(htmlSource, /id="fileAppendVideo"[^>]*multiple/);
  assert.match(htmlSource, /id="editorMergeStatus"/);
  assert.match(appSource, /if \(!mergeFailed\) \{/);
  assert.match(appSource, /function flushSaveNow\(force = false, opts\)/);
  assert.match(appSource, /addEventListener\('visibilitychange', \(\) => \{ if \(document\.hidden && !isExporting\) flushSaveNow\(false, \{ quietStatus: true \}\); \}\)/);
  assert.match(appSource, /addEventListener\('pagehide',[\s\S]{0,80}flushSaveNow\(false, \{ quietStatus: true \}\)/);
  assert.match(appSource, /flushSaveNow\(true, \{ quietStatus: true \}\);/);
  assert.match(appSource, /decCtx\.decodeAudioData/);
  assert.match(appSource, /does not use internet/);
});

test('export TalkBack stops fluctuating/double-reading and server AI 60/day limit is raised cleanly', () => {
  const htmlSource = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const cssSource = fs.readFileSync(path.join(__dirname, '..', 'web', 'styles.css'), 'utf8');
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'web', 'app.js'), 'utf8');
  const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server', 'server.js'), 'utf8');
  const renderYaml = fs.readFileSync(path.join(__dirname, '..', 'render.yaml'), 'utf8');

  // 1. Export status & progress bar must stay quiet for TalkBack (no assertive interrupts / progress fluctuation)
  assert.match(htmlSource, /id="exportStatus" role="status" aria-live="off"/);
  assert.match(htmlSource, /id="exportProgressBar" role="progressbar" aria-live="off"/);
  assert.match(cssSource, /\.export-progress-bar \{[^}]*transition:\s*none;/);
  assert.equal((appSource.match(/const percent = Math\.max\(lastPercent, Math\.min\(99,/g) || []).length, 2, 'Both export pumps must keep progress strictly monotonic');

  // 2. Cloud AI error mapping must not disguise IP_QUOTA / HOURLY_LIMIT as Groq/OpenAI quota
  assert.match(appSource, /if \(code === 'IP_QUOTA'\)/);
  assert.match(appSource, /if \(code === 'HOURLY_LIMIT'\)/);

  // 3. Server raised defaults away from tight 12/hr & 60/day CGNAT quotas and reports reset minutes clearly
  assert.match(serverSource, /MAX_AI_PER_IP_PER_HOUR\|\|60/);
  assert.match(serverSource, /MAX_AI_PER_IP_PER_DAY\|\|300/);
  assert.match(serverSource, /MAX_AI_REQUESTS_PER_HOUR\|\|200/);
  assert.match(serverSource, /Daily AI limit reached/);
  assert.match(serverSource, /Hourly AI limit reached/);
  assert.match(renderYaml, /MAX_AI_REQUESTS_PER_HOUR[\s\S]{0,30}'200'/);
  assert.match(renderYaml, /MAX_AI_PER_IP_PER_DAY[\s\S]{0,30}'300'/);
});

test('CLOSE_MIC_PRESET isolates a centered 5 cm close-mic voice over diffuse stereo background chatter and room noise', async () => {
  const len = Math.round(SR * 2.4);
  const left = new Float32Array(len);
  const right = new Float32Array(len);
  let seed = 424242;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return (seed / 0xffffffff) * 2 - 1; };
  // 0..1.0s: diffuse stereo background voice (anti-correlated L/R + higher room pitch) + fan noise
  // 1.0..2.2s: centered 5 cm close-mic voice (strong L===R coherence + 190 Hz proximity warmth)
  for (let i = 0; i < len; i++) {
    const t = i / SR;
    const nL = rnd() * 0.015;
    const nR = rnd() * 0.015;
    const bgChatter = (t < 1.0) ? (0.09 * Math.sin(2 * Math.PI * 520 * t) + 0.06 * Math.sin(2 * Math.PI * 830 * t)) : 0;
    const fgClose = (t >= 1.0 && t < 2.2) ? (0.48 * Math.sin(2 * Math.PI * 190 * t) + 0.22 * Math.sin(2 * Math.PI * 570 * t)) : 0;
    left[i] = fgClose + bgChatter + nL;
    right[i] = fgClose - bgChatter + nR;
  }
  const res = await dialogue.processBuffer(
    makeBuffer([left, right], SR),
    dialogue.CLOSE_MIC_PRESET,
    null,
    (ch, l, sr) => makeBuffer(Array.from({ length: ch }, () => new Float32Array(l)), sr)
  );
  const yL = res.buffer.getChannelData(0);
  const yR = res.buffer.getChannelData(1);
  const bgBefore = (rms(left, Math.round(0.1 * SR), Math.round(0.9 * SR)) + rms(right, Math.round(0.1 * SR), Math.round(0.9 * SR))) / 2;
  const bgAfter = (rms(yL, Math.round(0.1 * SR), Math.round(0.9 * SR)) + rms(yR, Math.round(0.1 * SR), Math.round(0.9 * SR))) / 2;
  const fgBefore = rms(left, Math.round(1.2 * SR), Math.round(2.0 * SR));
  const fgAfter = rms(yL, Math.round(1.2 * SR), Math.round(2.0 * SR));
  assert.ok(bgAfter < bgBefore * 0.12, `Close-mic mode must strongly reject diffuse background voices (before=${bgBefore.toFixed(4)}, after=${bgAfter.toFixed(4)})`);
  assert.ok(fgAfter > fgBefore * 0.72, `Close-mic centered foreground voice must stay strong (before=${fgBefore.toFixed(4)}, after=${fgAfter.toFixed(4)})`);
  const htmlSource = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(htmlSource, /id="btnPresetCloseMic"/);
  assert.match(htmlSource, /id="btnSeparateVoiceAI"/);
  assert.match(htmlSource, /id="dialogueCloseMicToggle"/);
});

test('captions word-by-word timing honors exact word timestamps and proportional grapheme weights', () => {
  const captions = require(path.join(__dirname, '..', 'web', 'captions.js'));
  const exact = captions.wordByWordFromTranscript({
    words: [
      { word: 'Hello', start: 0.2, end: 0.7 },
      { word: 'world', start: 0.8, end: 1.5 },
    ],
  }, 3);
  assert.equal(exact.length, 2);
  assert.equal(exact[0].text, 'Hello');
  assert.ok(Math.abs((exact[0].end - exact[0].start) - 0.5) < 0.01);
  assert.equal(exact[1].text, 'world');
  assert.ok(Math.abs((exact[1].end - exact[1].start) - 0.7) < 0.01);

  const prop = captions.wordByWordFromCues([{ start: 0, end: 2.0, text: 'I wonderful' }], 5);
  assert.equal(prop.length, 2);
  assert.equal(prop[0].text, 'I');
  assert.equal(prop[1].text, 'wonderful');
  assert.ok((prop[1].end - prop[1].start) > (prop[0].end - prop[0].start) * 5,
    'Longer word must remain on screen proportionally longer than a 1-letter word');

  const htmlSource = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(htmlSource, /id="btnWordByWordCaptions"/);
});

test('Studio lowers default music volume, exposes 5/6/10/15/20% post-gen remix UI, and retries multi-scene generation', () => {
  const htmlSource = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server', 'server.js'), 'utf8');
  const pipelineSource = fs.readFileSync(path.join(__dirname, '..', 'server', 'studio-pipeline.js'), 'utf8');
  const appSource = fs.readFileSync(path.join(__dirname, '..', 'web', 'app.js'), 'utf8');

  assert.match(htmlSource, /id="studioMusicMixBox"/);
  for (const pct of ['0', '5', '6', '10', '15', '20']) {
    assert.match(htmlSource, new RegExp(`data-pct="${pct}"`));
  }
  assert.match(htmlSource, /id="btnStudioApplyMusicVol"/);
  assert.match(serverSource, /app\.post\('\/api\/studio\/jobs\/:id\/remix'/);
  assert.match(pipelineSource, /defaultMusicPct = hasVoice \? 15 : 30/);
  assert.match(pipelineSource, /explicitMultiScene/);
  assert.match(pipelineSource, /for \(let attempt = 1; attempt <= 2; attempt\+\+\)/);
  assert.match(appSource, /\/api\/studio\/jobs\/\$\{encodeURIComponent\(comp\.jobId\)\}\/remix/);
  assert.doesNotMatch(appSource, /fetch\(`\$\{BACKEND_URL\}/);
});

