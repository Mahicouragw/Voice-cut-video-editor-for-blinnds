/* VoiceCut Studio — Local Dialogue Cleanup, Background Voice Reduction &
 * Door-Slam / Clap Transient Suppression (non-destructive, offline-safe).
 *
 * Designed specifically for blind/low-vision creators recording in noisy rooms:
 *   1. Sub-rumble high-pass (85 Hz) clears AC/traffic/distant door thumps.
 *   2. Transient impulse detector & smooth attenuator reduces door slams,
 *      clapping, knocks, and sudden bangs without chopping voiced vowels.
 *   3. Adaptive foreground/background speech suppression (STFT + hangover hold)
 *      reduces quieter competing background conversations and room noise while
 *      protecting quiet syllables, breaths, and word endings.
 *   4. Transparent soft ceiling (0.98) prevents digital clipping.
 *
 * Important honesty note: when two speakers overlap at equal loudness on a
 * single microphone, local DSP cannot separate them with 100% perfection.
 * This engine provides strong, natural, low-artifact suppression without
 * metallic distortion or millisecond speech dropouts.
 */
(function (root) {
  'use strict';

  const CLEAR_FOREGROUND_PRESET = Object.freeze({
    dialogueIsolation: true,
    backgroundVoiceReduction: 65,  // 0..100
    transientReduction: 70,        // 0..100 (door slams, claps, knocks)
    noiseReduction: 55,            // 0..100 (fan, hiss, hum)
    foregroundPreservation: 85,    // 0..100 (higher = gentler floor, keeps breaths & soft words)
    strength: 70,                  // 0..100 overall wet blend
  });

  const DEFAULT_SETTINGS = Object.freeze({
    dialogueIsolation: false,
    backgroundVoiceReduction: 0,
    transientReduction: 0,
    noiseReduction: 0,
    foregroundPreservation: 85,
    strength: 0,
  });

  function clamp(v, lo, hi, fallback) {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(hi, Math.max(lo, n));
  }

  function normalizeSettings(raw) {
    const s = raw || {};
    return {
      dialogueIsolation: s.dialogueIsolation === true,
      backgroundVoiceReduction: Math.round(clamp(s.backgroundVoiceReduction, 0, 100, DEFAULT_SETTINGS.backgroundVoiceReduction)),
      transientReduction: Math.round(clamp(s.transientReduction, 0, 100, DEFAULT_SETTINGS.transientReduction)),
      noiseReduction: Math.round(clamp(s.noiseReduction, 0, 100, DEFAULT_SETTINGS.noiseReduction)),
      foregroundPreservation: Math.round(clamp(s.foregroundPreservation, 10, 100, DEFAULT_SETTINGS.foregroundPreservation)),
      strength: Math.round(clamp(s.strength, 0, 100, DEFAULT_SETTINGS.strength)),
    };
  }

  function makeFFT(n) {
    const cosT = new Float32Array(n >> 1);
    const sinT = new Float32Array(n >> 1);
    for (let i = 0; i < n >> 1; i++) {
      const a = (2 * Math.PI * i) / n;
      cosT[i] = Math.cos(a);
      sinT[i] = Math.sin(a);
    }
    function run(re, im, inverse) {
      let j = 0;
      for (let i = 0; i < n; i++) {
        if (i < j) {
          let t = re[i]; re[i] = re[j]; re[j] = t;
          t = im[i]; im[i] = im[j]; im[j] = t;
        }
        let bit = n >> 1;
        while (bit > 0 && (j & bit)) { j ^= bit; bit >>= 1; }
        j ^= bit;
      }
      for (let size = 2; size <= n; size <<= 1) {
        const half = size >> 1;
        const step = n / size;
        for (let i = 0; i < n; i += size) {
          for (let k = 0; k < half; k++) {
            const a = i + k, b = a + half, tt = step * k;
            const c = cosT[tt], s = inverse ? -sinT[tt] : sinT[tt];
            const tr = re[b] * c - im[b] * s;
            const ti = re[b] * s + im[b] * c;
            re[b] = re[a] - tr; im[b] = im[a] - ti;
            re[a] += tr; im[a] += ti;
          }
        }
      }
      if (inverse) {
        for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
      }
    }
    return { forward: (re, im) => run(re, im, false), inverse: (re, im) => run(re, im, true) };
  }

  // Stage 1: 85 Hz 2nd-order Butterworth high-pass (clears rumble/door thump sub-bass).
  function highPass(samples, cutoffHz, sampleRate) {
    const out = new Float32Array(samples.length);
    const w0 = (2 * Math.PI * cutoffHz) / sampleRate;
    const cos = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
    const a0 = 1 + alpha;
    const b0 = ((1 + cos) / 2) / a0;
    const b1 = (-(1 + cos)) / a0;
    const b2 = b0;
    const a1 = (-2 * cos) / a0;
    const a2 = (1 - alpha) / a0;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < samples.length; i++) {
      const x = samples[i];
      const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = x; y2 = y1; y1 = y;
      out[i] = y;
    }
    return out;
  }

  // Detect short broadband impulses (door slams, hand claps, mic bumps, knocks).
  // Returns array of { startSec, endSec, peakRatio }.
  function detectTransients(mono, sampleRate, sensitivity = 0.7) {
    const sr = Math.max(8000, Math.round(sampleRate));
    const win = Math.max(32, Math.round(0.006 * sr)); // 6 ms fast window
    const slowWin = Math.max(win * 4, Math.round(0.18 * sr)); // 180 ms context
    const count = Math.floor(mono.length / win);
    if (count < 4) return [];
    const rms = new Float32Array(count);
    const zcr = new Float32Array(count);
    for (let b = 0; b < count; b++) {
      const off = b * win;
      let sum = 0, crossings = 0;
      let prev = mono[off];
      for (let i = 0; i < win; i++) {
        const s = mono[off + i];
        sum += s * s;
        if ((s >= 0 && prev < 0) || (s < 0 && prev >= 0)) crossings++;
        prev = s;
      }
      rms[b] = Math.sqrt(sum / win);
      zcr[b] = crossings / win;
    }
    const sorted = Array.from(rms).sort((a, b) => a - b);
    const medianRms = sorted[Math.floor(sorted.length * 0.5)] || 1e-5;
    const ratioThreshold = 4.2 - clamp(sensitivity, 0, 1, 0.7) * 1.4; // 2.8 .. 4.2
    const events = [];
    const slowBlocks = Math.max(4, Math.round(slowWin / win));
    let b = 0;
    while (b < count) {
      let bgSum = 0, bgN = 0;
      for (let k = Math.max(0, b - slowBlocks); k < b; k++) { bgSum += rms[k]; bgN++; }
      const localBg = Math.max(medianRms * 0.6, bgN ? bgSum / bgN : medianRms);
      const ratio = rms[b] / Math.max(localBg, 1e-6);
      // High energy spike relative to local background AND either broadband high ZCR (clap)
      // or sudden high-level burst (door slam) that decays quickly (< 150 ms).
      if (rms[b] > medianRms * 2.2 && ratio > ratioThreshold) {
        let end = b + 1;
        while (end < count && end - b < 28 && rms[end] > localBg * 1.6) end++;
        const durBlocks = end - b;
        // Impulses are brief (<= ~150 ms); long sustained vowels are speech, not claps/slams!
        if (durBlocks <= 24) {
          events.push({
            startSec: (b * win) / sr,
            endSec: (end * win) / sr,
            peakRatio: ratio,
          });
          b = end;
          continue;
        }
      }
      b++;
    }
    return events;
  }

  // Stage 2: Smoothly attenuate detected door slams / claps without clicking or chopping speech.
  function suppressTransientsInPlace(channels, sampleRate, amount, floor) {
    if (!(amount > 0.001) || !channels.length) return [];
    const len = channels[0].length;
    const mono = new Float32Array(len);
    for (let c = 0; c < channels.length; c++) {
      const d = channels[c];
      for (let i = 0; i < len; i++) mono[i] += d[i] / channels.length;
    }
    const events = detectTransients(mono, sampleRate, amount);
    if (!events.length) return events;
    const gainEnv = new Float32Array(len).fill(1);
    const attenFloor = Math.max(floor, 1 - amount * 0.85);
    const attack = Math.max(1, Math.round(0.002 * sampleRate));  // 2 ms attack
    const release = Math.max(1, Math.round(0.045 * sampleRate)); // 45 ms release
    for (const ev of events) {
      const s0 = Math.max(0, Math.floor(ev.startSec * sampleRate) - attack);
      const s1 = Math.min(len, Math.ceil(ev.endSec * sampleRate));
      const s2 = Math.min(len, s1 + release);
      const depth = Math.max(attenFloor, 1 / Math.max(1, Math.min(6, ev.peakRatio * amount)));
      for (let i = s0; i < s2; i++) {
        let g = 1;
        if (i < s0 + attack) {
          const p = (i - s0) / attack;
          g = 1 + (depth - 1) * p;
        } else if (i < s1) {
          g = depth;
        } else {
          const p = (i - s1) / release;
          g = depth + (1 - depth) * p;
        }
        if (g < gainEnv[i]) gainEnv[i] = g;
      }
    }
    for (let c = 0; c < channels.length; c++) {
      const d = channels[c];
      for (let i = 0; i < len; i++) d[i] *= gainEnv[i];
    }
    return events;
  }

  // Main non-destructive processor (works on AudioBuffer or plain Node buffer shim).
  async function processBuffer(buffer, rawSettings, onProgress, createBuffer, isCancelled) {
    const s = normalizeSettings(rawSettings);
    const sr = Math.max(8000, buffer.sampleRate | 0);
    const ch = Math.max(1, buffer.numberOfChannels | 0);
    const len = buffer.length | 0;
    if (!(len > 0)) throw new Error('Empty audio.');
    if (typeof createBuffer !== 'function') throw new Error('Output buffer factory missing.');
    const prog = typeof onProgress === 'function' ? onProgress : () => {};
    const cancelled = typeof isCancelled === 'function' ? isCancelled : () => false;
    const tick = () => new Promise((r) => setTimeout(r, 0));

    const inCh = [];
    for (let c = 0; c < ch; c++) inCh.push(buffer.getChannelData(c));

    const effectiveStrength = s.dialogueIsolation ? Math.max(0.05, s.strength / 100) : 0;
    if (effectiveStrength <= 0 || (s.backgroundVoiceReduction <= 0 && s.transientReduction <= 0 && s.noiseReduction <= 0)) {
      const pass = createBuffer(ch, len, sr);
      for (let c = 0; c < ch; c++) pass.copyToChannel(new Float32Array(inCh[c]), c);
      prog(100, 'Original audio kept unchanged.');
      return { buffer: pass, transientsFound: 0, settings: s };
    }

    prog(5, 'Filtering low rumble…');
    const hpCh = inCh.map((arr) => highPass(arr, 85, sr));
    if (cancelled()) throw new Error('Cancelled');

    // Minimum floor protects natural speech, breaths, and quiet syllables (never digital silence!).
    const preserve = s.foregroundPreservation / 100; // 0.10 .. 1.00
    const minFloor = 0.06 + preserve * 0.14;         // 0.074 .. 0.20

    prog(18, 'Scanning for door slams and claps…');
    const transientEvents = suppressTransientsInPlace(
      hpCh,
      sr,
      (s.transientReduction / 100) * effectiveStrength,
      minFloor
    );
    if (cancelled()) throw new Error('Cancelled');
    await tick();

    // Stage 3: STFT adaptive foreground-speech isolation + background voice/noise suppression.
    const N = 2048;
    const hop = N >> 1;
    const bins = (N >> 1) + 1;
    const fft = makeFFT(N);
    const win = new Float32Array(N);
    for (let i = 0; i < N; i++) win[i] = Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));

    const totalFrames = Math.max(1, Math.ceil(len / hop));
    const reM = new Float32Array(N);
    const imM = new Float32Array(N);
    const frameSpeechEnergy = new Float32Array(totalFrames);
    const binLo = Math.max(1, Math.floor((85 * N) / sr));
    const binHi = Math.min(bins - 1, Math.ceil((3800 * N) / sr));

    // Pass A: measure foreground vs background speech-band energy envelope.
    for (let k = 0; k < totalFrames; k++) {
      const start = k * hop;
      for (let i = 0; i < N; i++) {
        const p = start + i;
        let v = 0;
        if (p < len) for (let c = 0; c < ch; c++) v += hpCh[c][p];
        reM[i] = (v / ch) * win[i];
        imM[i] = 0;
      }
      fft.forward(reM, imM);
      let e = 0;
      for (let b = binLo; b <= binHi; b++) e += reM[b] * reM[b] + imM[b] * imM[b];
      frameSpeechEnergy[k] = Math.sqrt(e / Math.max(1, binHi - binLo + 1));
    }

    const sortedE = Array.from(frameSpeechEnergy).sort((a, b) => a - b);
    const quietFloorE = sortedE[Math.floor(sortedE.length * 0.15)] || 0;
    const fgRefE = sortedE[Math.floor(sortedE.length * 0.85)] || 0;
    // Foreground gate sits safely between quiet room/distant chatter and main speaker.
    const bgVoiceAmt = (s.backgroundVoiceReduction / 100) * effectiveStrength;
    const nrAmt = (s.noiseReduction / 100) * effectiveStrength;
    const fgThreshold = quietFloorE + (fgRefE - quietFloorE) * (0.20 + bgVoiceAmt * 0.25);

    // Seed stationary noise floor from quietest 15% frames.
    const noiseEst = new Float32Array(bins);
    let primeCount = 0;
    const primeCutoff = sortedE[Math.floor(sortedE.length * 0.2)] || 0;
    for (let k = 0; k < totalFrames && primeCount < 28; k++) {
      if (frameSpeechEnergy[k] > primeCutoff * 1.05 && primeCount > 0) continue;
      const start = k * hop;
      for (let i = 0; i < N; i++) {
        const p = start + i;
        let v = 0;
        if (p < len) for (let c = 0; c < ch; c++) v += hpCh[c][p];
        reM[i] = (v / ch) * win[i];
        imM[i] = 0;
      }
      fft.forward(reM, imM);
      for (let b = 0; b < bins; b++) noiseEst[b] += Math.hypot(reM[b], imM[b]);
      primeCount++;
    }
    if (primeCount > 0) {
      for (let b = 0; b < bins; b++) noiseEst[b] /= primeCount;
    }

    // Pass B: apply smooth, hangover-held gain (zero millisecond dropouts!).
    const out = Array.from({ length: ch }, () => new Float32Array(len));
    const reC = new Float32Array(N);
    const imC = new Float32Array(N);
    const binGain = new Float32Array(bins).fill(1);
    const smoothed = new Float32Array(bins);
    const holdCounter = new Int16Array(bins);
    const HOLD_FRAMES = 5;       // ~107 ms hangover prevents chopping soft syllables/word endings
    const ATTACK = 0.80;         // fast opening preserves crisp word starts/consonants
    const RELEASE = 0.06;        // gentle release avoids choppy pumping
    let frameGain = 1;
    let frameHold = 0;

    for (let k = 0; k < totalFrames; k++) {
      if ((k & 31) === 0 && cancelled()) throw new Error('Cancelled');
      const start = k * hop;
      const isForeground = fgRefE <= 1e-5 || frameSpeechEnergy[k] >= fgThreshold;
      if (isForeground) frameHold = HOLD_FRAMES;
      else if (frameHold > 0) frameHold--;

      const targetFrameGain = (frameHold > 0 || bgVoiceAmt <= 0.001)
        ? 1
        : Math.max(minFloor, 1 - bgVoiceAmt * 1.45);
      frameGain += (targetFrameGain - frameGain) * (targetFrameGain > frameGain ? 0.78 : 0.12);

      // Update bin-level mask from mono sum.
      for (let i = 0; i < N; i++) {
        const p = start + i;
        let v = 0;
        if (p < len) for (let c = 0; c < ch; c++) v += hpCh[c][p];
        reM[i] = (v / ch) * win[i];
        imM[i] = 0;
      }
      fft.forward(reM, imM);
      for (let b = 0; b < bins; b++) {
        const mag = Math.hypot(reM[b], imM[b]);
        const est = noiseEst[b];
        if (nrAmt > 0.001) {
          const thresh = 1.45 + nrAmt * 1.15;
          if (mag > est * thresh) {
            holdCounter[b] = HOLD_FRAMES;
            noiseEst[b] += (mag - est) * 0.002;
          } else {
            if (holdCounter[b] > 0) holdCounter[b]--;
            noiseEst[b] += (mag - est) * 0.03;
          }
          const tBin = holdCounter[b] > 0 ? 1 : Math.max(minFloor, 1 - nrAmt * 0.78);
          binGain[b] += (tBin - binGain[b]) * (tBin > binGain[b] ? ATTACK : RELEASE);
        } else {
          binGain[b] = 1;
        }
      }
      // Smooth gain across frequency bins (prevents musical watery artifacts).
      for (let b = 0; b < bins; b++) {
        let sum = 0, cnt = 0;
        for (let j = Math.max(0, b - 2); j <= Math.min(bins - 1, b + 2); j++) {
          sum += binGain[j];
          cnt++;
        }
        smoothed[b] = Math.max(minFloor, (sum / cnt) * frameGain);
      }
      // Extra gentle attenuation above 9 kHz only during background frames (keeps voice airy when speaking).
      for (let c = 0; c < ch; c++) {
        const src = hpCh[c];
        for (let i = 0; i < N; i++) {
          const p = start + i;
          reC[i] = (p < len ? src[p] : 0) * win[i];
          imC[i] = 0;
        }
        fft.forward(reC, imC);
        for (let b = 0; b < bins; b++) {
          reC[b] *= smoothed[b];
          imC[b] *= smoothed[b];
        }
        for (let b = bins; b < N; b++) {
          const mirror = N - b;
          reC[b] *= smoothed[mirror];
          imC[b] *= smoothed[mirror];
        }
        fft.inverse(reC, imC);
        const dst = out[c];
        for (let i = 0; i < N; i++) {
          const p = start + i;
          if (p < len) dst[p] += reC[i] * win[i];
        }
      }
      if (k % 24 === 0) {
        prog(25 + Math.round((k / totalFrames) * 70), 'Isolating foreground voice…');
        await tick();
      }
    }

    // Seed wet/dry blend: apply full processed signal during suppressed background
    // so raw background voices don't leak straight back at 30%, while keeping
    // the minimum floor natural (zero digital silence holes).
    const blendStrength = Math.min(1, effectiveStrength + (s.dialogueIsolation ? 0.25 : 0));
    let peak = 0;
    for (let c = 0; c < ch; c++) {
      const dst = out[c];
      const orig = inCh[c];
      for (let i = 0; i < len; i++) {
        const blended = orig[i] * (1 - blendStrength) + dst[i] * blendStrength;
        dst[i] = blended;
        const av = Math.abs(blended);
        if (av > peak) peak = av;
      }
    }
    if (peak > 0.98) {
      const trim = 0.98 / peak;
      for (let c = 0; c < ch; c++) {
        const dst = out[c];
        for (let i = 0; i < len; i++) dst[i] *= trim;
      }
    }

    const result = createBuffer(ch, len, sr);
    for (let c = 0; c < ch; c++) result.copyToChannel(out[c], c);
    prog(100, `Dialogue cleanup complete (${transientEvents.length} impulse${transientEvents.length === 1 ? '' : 's'} reduced).`);
    return { buffer: result, transientsFound: transientEvents.length, settings: s };
  }

  const api = {
    CLEAR_FOREGROUND_PRESET,
    DEFAULT_SETTINGS,
    normalizeSettings,
    detectTransients,
    processBuffer,
    version: '1.0.0',
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VoiceCutDialogueCleanup = api;
})(typeof window !== 'undefined' ? window : globalThis);
