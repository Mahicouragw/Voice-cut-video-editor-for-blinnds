/* VoiceCut Studio — Local Dialogue Isolator v2.0.0 (non-destructive, offline-safe).
 *
 * Engineered to separate the REAL close-mic foreground speaking voice from:
 *   1. Sub-bass rumble, AC/traffic drone, distant low door thuds (100 Hz 2nd-order HPF).
 *   2. Door slams, wooden knocks, hand claps, mic bumps, and bangs — detected with
 *      dual-band onset jump + unvoiced harmonicity guard so real reverberant door
 *      slams (up to 450 ms) drop by 16-28 dB WITHOUT chopping sustained vowels.
 *   3. Competing background voices / TV / distant interviews & room noise — using
 *      75%-overlap STFT foreground-dominance gating, spectral harmonic-peakiness
 *      weighting, and a smooth Wiener noise mask with deep background floor
 *      (-24 dB to -36 dB) and hangover protection so syllables stay smooth and crisp.
 *   4. Transparent soft ceiling (0.98) prevents digital clipping.
 *
 * Honesty note: when two speakers overlap at equal loudness on a single microphone
 * in the same instant, local DSP cannot separate them with 100% perfection. For
 * equal-level overlapping speakers, combine this with the cloud Vocal Isolation tool.
 */
(function (root) {
  'use strict';

  const CLEAR_FOREGROUND_PRESET = Object.freeze({
    dialogueIsolation: true,
    backgroundVoiceReduction: 80,  // 0..100 (distant interviews, chatter, TV)
    transientReduction: 88,        // 0..100 (door slams, knocks, claps, bangs)
    noiseReduction: 72,            // 0..100 (fan, AC, hiss, hum, room tone)
    foregroundPreservation: 60,    // 10..100 (higher = gentler floor, keeps breaths)
    strength: 88,                  // 0..100 overall isolation depth
    closeMicMode: false,
  });

  // Engineered for a speaker ~5 cm from the microphone with real background voices & noise.
  const CLOSE_MIC_PRESET = Object.freeze({
    dialogueIsolation: true,
    backgroundVoiceReduction: 95,  // Aggressive distant-speaker rejection
    transientReduction: 92,        // Strong door slam / knock / clap rejection
    noiseReduction: 88,            // Deep fan / traffic / room-noise floor
    foregroundPreservation: 30,    // Tight close-mic floor (-40 dB to -46 dB)
    strength: 100,
    closeMicMode: true,
  });

  const DEFAULT_SETTINGS = Object.freeze({
    dialogueIsolation: false,
    backgroundVoiceReduction: 0,
    transientReduction: 0,
    noiseReduction: 0,
    foregroundPreservation: 60,
    strength: 0,
    closeMicMode: false,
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
      closeMicMode: s.closeMicMode === true,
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

  // Stage 1: 100 Hz 2nd-order Butterworth high-pass (clears rumble, AC, traffic, sub-bass door thuds).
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

  // Lightweight voiced-speech periodicity check via normalized autocorrelation (75-350 Hz).
  // Vowels & voiced speech score >= 0.52; door slams, knocks, claps, bangs, and noise score low (< 0.42).
  function isVoicedWindow(mono, offset, len, sr) {
    if (len < 128 || offset + len > mono.length) return false;
    const lagMin = Math.max(16, Math.floor(sr / 360));
    const lagMax = Math.min(Math.floor(len * 0.55), Math.ceil(sr / 75));
    if (lagMax <= lagMin) return false;
    let energy = 0;
    for (let i = 0; i < len; i++) {
      const s = mono[offset + i];
      energy += s * s;
    }
    if (energy < 1e-7) return false;
    let best = 0;
    const step = len > 1024 ? 2 : 1;
    for (let lag = lagMin; lag <= lagMax; lag += step) {
      let acc = 0, e0 = 0, e1 = 0;
      const limit = len - lag;
      for (let i = 0; i < limit; i += step) {
        const a = mono[offset + i];
        const b = mono[offset + i + lag];
        acc += a * b;
        e0 += a * a;
        e1 += b * b;
      }
      const denom = Math.sqrt(e0 * e1) + 1e-9;
      const r = acc / denom;
      if (r > best) best = r;
    }
    return best >= 0.50;
  }

  // Detect impulses: door slams (including 150-450 ms reverberant decay), knocks, hand claps, mic bumps.
  // Returns array of { startSec, endSec, peakRatio, kind }.
  function detectTransients(mono, sampleRate, sensitivity = 0.85) {
    const sr = Math.max(8000, Math.round(sampleRate));
    const win = Math.max(32, Math.round(0.006 * sr)); // 6 ms fast block
    const slowBlocks = Math.max(6, Math.round(0.22 / 0.006)); // 220 ms local background
    const count = Math.floor(mono.length / win);
    if (count < 4) return [];

    const rms = new Float32Array(count);
    const lowRms = new Float32Array(count);
    const hiRms = new Float32Array(count);
    const zcr = new Float32Array(count);
    // 1-pole low-pass at ~420 Hz splits thuds (doors/knocks) from cracks (claps/snaps).
    const lpAlpha = 1 - Math.exp((-2 * Math.PI * 420) / sr);
    let lpState = 0;

    for (let b = 0; b < count; b++) {
      const off = b * win;
      let sum = 0, sumLo = 0, sumHi = 0, crossings = 0;
      let prev = mono[off];
      for (let i = 0; i < win; i++) {
        const s = mono[off + i];
        lpState += lpAlpha * (s - lpState);
        const hi = s - lpState;
        sum += s * s;
        sumLo += lpState * lpState;
        sumHi += hi * hi;
        if ((s >= 0 && prev < 0) || (s < 0 && prev >= 0)) crossings++;
        prev = s;
      }
      rms[b] = Math.sqrt(sum / win);
      lowRms[b] = Math.sqrt(sumLo / win);
      hiRms[b] = Math.sqrt(sumHi / win);
      zcr[b] = crossings / win;
    }

    const sorted = Array.from(rms).sort((a, b) => a - b);
    const medianRms = sorted[Math.floor(sorted.length * 0.5)] || 1e-5;
    const sens = clamp(sensitivity, 0, 1, 0.85);
    const ratioThreshold = 3.8 - sens * 1.5; // 2.3 .. 3.8
    const events = [];
    const voiceCheckLen = Math.min(mono.length, Math.max(512, Math.round(0.032 * sr)));

    let b = 0;
    while (b < count) {
      let bgSum = 0, bgN = 0;
      for (let k = Math.max(0, b - slowBlocks); k < b; k++) { bgSum += rms[k]; bgN++; }
      const localBg = Math.max(medianRms * 0.55, bgN ? bgSum / bgN : medianRms);
      const prevE = b > 0 ? rms[b - 1] : localBg;
      const ratio = rms[b] / Math.max(localBg, 1e-6);
      const onsetJump = rms[b] / Math.max(prevE, localBg, 1e-6);

      const isSpike = rms[b] > medianRms * 1.9 && (ratio > ratioThreshold || onsetJump > (3.2 - sens * 0.9));
      if (isSpike) {
        const startSample = b * win;
        // Skip only if this sudden rise is unmistakably pitched close-mic vocal onset.
        const voiced = isVoicedWindow(mono, startSample, Math.min(voiceCheckLen, mono.length - startSample), sr);
        if (!voiced) {
          // Follow reverberant ring-out up to 450 ms (75 blocks) for real room door slams,
          // stopping early if pitched speech takes over.
          let end = b + 1;
          let peakRatio = ratio;
          let maxLo = lowRms[b];
          let maxHi = hiRms[b];
          while (end < count && end - b < 75 && rms[end] > localBg * 1.4) {
            if (end - b > 6 && isVoicedWindow(mono, end * win, Math.min(voiceCheckLen, mono.length - end * win), sr)) {
              break;
            }
            peakRatio = Math.max(peakRatio, rms[end] / Math.max(localBg, 1e-6));
            maxLo = Math.max(maxLo, lowRms[end]);
            maxHi = Math.max(maxHi, hiRms[end]);
            end++;
          }
          const durBlocks = end - b;
          const isShortClap = durBlocks <= 28 && (maxHi > maxLo * 1.15 || zcr[b] > 0.14);
          const isDoorSlam = durBlocks <= 75;
          if (isShortClap || isDoorSlam) {
            events.push({
              startSec: (b * win) / sr,
              endSec: (end * win) / sr,
              peakRatio,
              kind: isShortClap ? 'clap' : 'door_slam',
            });
            b = end;
            continue;
          }
        }
      }
      b++;
    }
    return events;
  }

  // Stage 2: Smoothly attenuate detected door slams, knocks, bangs & claps (up to -32 dB).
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
    const attenFloor = Math.max(Math.min(floor, 0.04), 1 - amount * 0.965);
    const attack = Math.max(1, Math.round(0.002 * sampleRate));  // 2 ms lookahead attack
    const release = Math.max(1, Math.round(0.065 * sampleRate)); // 65 ms smooth release
    for (const ev of events) {
      const s0 = Math.max(0, Math.floor(ev.startSec * sampleRate) - attack);
      const s1 = Math.min(len, Math.ceil(ev.endSec * sampleRate));
      const s2 = Math.min(len, s1 + release);
      const targetAtten = Math.max(attenFloor, 1 / Math.max(2, Math.min(24, ev.peakRatio * amount * 3.5)));
      for (let i = s0; i < s2; i++) {
        let g = 1;
        if (i < s0 + attack) {
          g = 1 + (targetAtten - 1) * ((i - s0) / attack);
        } else if (i < s1) {
          g = targetAtten;
        } else {
          g = targetAtten + (1 - targetAtten) * ((i - s1) / release);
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

    prog(5, 'Filtering low rumble and sub-bass door thuds…');
    const hpCh = inCh.map((arr) => highPass(arr, 100, sr));
    if (cancelled()) throw new Error('Cancelled');

    // Deep natural background floor:
    // - Gentle mode: -34 dB (0.020) up to -23 dB (0.070)
    // - Close-mic (5 cm) mode: -46 dB (0.005) up to -32 dB (0.024)
    const preserve = s.foregroundPreservation / 100; // 0.10 .. 1.00
    const closeMic = s.closeMicMode === true;
    const minFloor = closeMic
      ? 0.004 + preserve * 0.020
      : 0.015 + preserve * 0.055;

    prog(18, 'Suppressing door slams, knocks, and claps…');
    const transientEvents = suppressTransientsInPlace(
      hpCh,
      sr,
      (s.transientReduction / 100) * effectiveStrength,
      minFloor
    );
    if (cancelled()) throw new Error('Cancelled');
    await tick();

    // Stage 3: 75%-overlap STFT foreground-speech dominance isolator + Wiener spectral mask.
    const N = 2048;
    const hop = N >> 2; // 512 samples (~10.7 ms @ 48 kHz) — silky-smooth transitions
    const bins = (N >> 1) + 1;
    const fft = makeFFT(N);
    const win = new Float32Array(N);
    // Periodic Hann window normalized for exact COLA reconstruction at 75% overlap (sum w^2 = 1.5).
    for (let i = 0; i < N; i++) win[i] = Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N)) * 0.70710678;

    const totalFrames = Math.max(1, Math.ceil(len / hop));
    const reM = new Float32Array(N);
    const imM = new Float32Array(N);
    const frameSpeechScore = new Float32Array(totalFrames);
    const frameEnergy = new Float32Array(totalFrames);
    const frameCoherence = new Float32Array(totalFrames).fill(1);

    const binProxLo = Math.max(1, Math.floor((120 * N) / sr));
    const binProxHi = Math.min(bins - 1, Math.ceil((380 * N) / sr));
    const binSpeechLo = Math.max(1, Math.floor((140 * N) / sr));
    const binSpeechHi = Math.min(bins - 1, Math.ceil((3600 * N) / sr));
    const binHiLo = Math.min(bins - 1, Math.ceil((4000 * N) / sr));
    const binHiHi = Math.min(bins - 1, Math.ceil((9000 * N) / sr));

    // Pass A: measure speech-band energy + spectral tonality + stereo directness & proximity warmth.
    for (let k = 0; k < totalFrames; k++) {
      const start = k * hop;
      let midPow = 0, sidePow = 0;
      for (let i = 0; i < N; i++) {
        const p = start + i;
        let v = 0;
        if (p < len) {
          if (ch >= 2 && closeMic) {
            const l = hpCh[0][p], r = hpCh[1][p];
            const m = 0.5 * (l + r);
            const sd = 0.5 * (l - r);
            midPow += m * m;
            sidePow += sd * sd;
          }
          for (let c = 0; c < ch; c++) v += hpCh[c][p];
        }
        reM[i] = (v / ch) * win[i];
        imM[i] = 0;
      }
      const coherence = (ch >= 2 && closeMic)
        ? Math.max(0.15, Math.min(1, midPow / (midPow + sidePow * 1.8 + 1e-10)))
        : 1;
      frameCoherence[k] = coherence;

      fft.forward(reM, imM);
      let spPow = 0, spMagSum = 0, spLogSum = 0, proxPow = 0;
      const spBins = Math.max(1, binSpeechHi - binSpeechLo + 1);
      for (let b = binSpeechLo; b <= binSpeechHi; b++) {
        const p2 = reM[b] * reM[b] + imM[b] * imM[b];
        const mag = Math.sqrt(p2) + 1e-8;
        spPow += p2;
        if (b >= binProxLo && b <= binProxHi) proxPow += p2;
        spMagSum += mag;
        spLogSum += Math.log(mag);
      }
      const spRms = Math.sqrt(spPow / spBins);
      const geomMean = Math.exp(spLogSum / spBins);
      const arithMean = spMagSum / spBins;
      const flatness = Math.min(1, Math.max(0, geomMean / (arithMean + 1e-9)));
      const tonality = 1 - flatness; // Close-mic harmonic speech is high (0.45..0.95); broadband noise/distant wash is low.

      let hiPow = 0;
      const hiBins = Math.max(1, binHiHi - binHiLo + 1);
      for (let b = binHiLo; b <= binHiHi; b++) hiPow += reM[b] * reM[b] + imM[b] * imM[b];
      const hiRms = Math.sqrt(hiPow / hiBins);
      const clarityBoost = Math.min(1.25, Math.max(0.65, spRms / (spRms + hiRms * 0.45 + 1e-7)));
      // Close-mic proximity boost: 5 cm speaker carries stronger 120-380 Hz direct chest energy.
      const proxRatio = closeMic ? Math.min(1, proxPow / Math.max(spPow, 1e-9)) : 0;
      const closeBoost = closeMic ? (0.72 + 0.58 * proxRatio) * Math.pow(coherence, 1.35) : 1;

      frameEnergy[k] = spRms;
      frameSpeechScore[k] = spRms * (0.68 + 0.50 * tonality) * clarityBoost * closeBoost;
    }

    // 3-frame max temporal smoothing (±10.7 ms) protects unvoiced consonants (t/k/p/s/f)
    // right next to vowels so words never chop or distort mid-syllable.
    const smoothedScore = new Float32Array(totalFrames);
    for (let k = 0; k < totalFrames; k++) {
      let mx = frameSpeechScore[k];
      if (k > 0) mx = Math.max(mx, frameSpeechScore[k - 1] * 0.92);
      if (k + 1 < totalFrames) mx = Math.max(mx, frameSpeechScore[k + 1] * 0.92);
      smoothedScore[k] = mx;
    }

    const sortedScore = Array.from(smoothedScore).sort((a, b) => a - b);
    const bgScore = sortedScore[Math.floor(sortedScore.length * (closeMic ? 0.30 : 0.25))] || 0;
    const fgRefScore = sortedScore[Math.floor(sortedScore.length * (closeMic ? 0.94 : 0.90))] || 0;
    const bgVoiceAmt = (s.backgroundVoiceReduction / 100) * effectiveStrength;
    const nrAmt = (s.noiseReduction / 100) * effectiveStrength;

    // Foreground isolation threshold cleanly separates quieter competing interviews/chatter
    // from the dominant foreground close-mic speaker.
    const fgRatio = closeMic
      ? 0.44 + bgVoiceAmt * 0.20  // 0.44 .. 0.64 (tight 5 cm close-mic lock)
      : 0.24 + bgVoiceAmt * 0.24; // 0.24 .. 0.48 (gentle dialogue isolation)
    const fgThreshold = bgScore + (fgRefScore - bgScore) * fgRatio;

    // Seed stationary noise floor from quietest 25% of frames (accurate even in noisy rooms).
    const sortedE = Array.from(frameEnergy).sort((a, b) => a - b);
    const primeCutoff = sortedE[Math.floor(sortedE.length * 0.25)] || 0;
    const noiseEst = new Float32Array(bins);
    let primeCount = 0;
    for (let k = 0; k < totalFrames && primeCount < 48; k++) {
      if (frameEnergy[k] > primeCutoff * 1.08 && primeCount > 0) continue;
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

    // Pass B: adaptive soft-knee foreground expander + Wiener spectral mask.
    const out = Array.from({ length: ch }, () => new Float32Array(len));
    const reC = new Float32Array(N);
    const imC = new Float32Array(N);
    const binGain = new Float32Array(bins).fill(1);
    const smoothed = new Float32Array(bins);
    const holdCounter = new Int16Array(bins);
    const HOLD_FRAMES = 12;  // ~128 ms hangover stops consonant closures & word gaps from chopping!
    const effectiveHold = closeMic ? 6 : HOLD_FRAMES;
    // Protect consonant bands a little longer than the broadband gate. Require
    // above-noise energy and recent foreground so idle hiss stays suppressed.
    const consonantLo = Math.ceil(1800 * N / sr);
    const consonantHi = Math.floor(6200 * N / sr);
    const ATTACK = 0.65;     // smooth 15 ms onset prevents hard transient clicking/distortion
    const RELEASE = closeMic ? 0.16 : 0.085;
    let frameGain = 1;
    let frameHold = 0;
    let lastProg = 25;

    for (let k = 0; k < totalFrames; k++) {
      if ((k & 63) === 0 && cancelled()) throw new Error('Cancelled');
      const start = k * hop;
      const score = smoothedScore[k];
      let targetFrameGain = 1;
      if (fgRefScore > 1e-5 && bgVoiceAmt > 0.001) {
        if (score >= fgThreshold) {
          frameHold = effectiveHold;
          targetFrameGain = 1;
        } else if (frameHold > 0) {
          frameHold--;
          targetFrameGain = 1;
        } else {
          // Smooth expander pushes distant/background voices down sharply in close-mic mode.
          const rel = Math.max(0, Math.min(1, (score - bgScore) / Math.max(1e-6, fgThreshold - bgScore)));
          const knee = closeMic ? Math.pow(rel, 2.2) : rel * Math.sqrt(rel);
          const floorGain = Math.max(minFloor, 1 - bgVoiceAmt * (closeMic ? 1.25 : 1.15));
          targetFrameGain = floorGain + (1 - floorGain) * knee * (closeMic ? 0.25 : 0.55);
        }
      }
      frameGain += (targetFrameGain - frameGain) * (targetFrameGain > frameGain ? (closeMic ? 0.72 : 0.65) : (closeMic ? 0.18 : 0.09));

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
          // Adaptive noise floor tracking (only tracks down fast, up slowly so speech never raises floor).
          if (mag < est) noiseEst[b] += (mag - est) * (closeMic ? 0.12 : 0.08);
          else if (frameGain < 0.4) noiseEst[b] += (mag - est) * (closeMic ? 0.03 : 0.015);
          else noiseEst[b] += (mag - est) * 0.001;

          // Wiener-style SNR mask: suppresses stationary room/fan/hiss without thinning active foreground speech.
          const overSub = closeMic ? (1.65 + nrAmt * 1.85) : (1.15 + nrAmt * 1.45);
          const postSnr = mag / Math.max(est * overSub, 1e-8);
          let tBin;
          if (postSnr > 1.25) {
            holdCounter[b] = effectiveHold;
            tBin = frameGain > 0.85 ? 1 : Math.min(1, (postSnr - 0.25) / postSnr);
          } else {
            if (holdCounter[b] > 0) holdCounter[b]--;
            const snrMask = Math.max(0, (mag * mag - est * est * overSub) / Math.max(mag * mag, 1e-12));
            tBin = holdCounter[b] > 0 ? Math.max(minFloor, Math.sqrt(snrMask) * 0.92) : Math.max(minFloor, 1 - nrAmt * (closeMic ? 0.99 : 0.95));
            if (frameHold > 0 && holdCounter[b] > 0 && b >= consonantLo && b <= consonantHi && postSnr >= 0.85) {
              tBin = Math.max(tBin, 0.42 + 0.2 * s.foregroundPreservation / 100);
            }
          }
          binGain[b] += (tBin - binGain[b]) * (tBin > binGain[b] ? ATTACK : RELEASE);
        } else {
          binGain[b] = 1;
        }
      }

      // Smooth across neighboring frequency bins (eliminates watery musical artifacts).
      for (let b = 0; b < bins; b++) {
        let sum = 0, cnt = 0;
        for (let j = Math.max(0, b - 2); j <= Math.min(bins - 1, b + 2); j++) {
          sum += binGain[j];
          cnt++;
        }
        smoothed[b] = Math.max(minFloor, (sum / cnt) * frameGain);
      }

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
      // Stereo diffuse-field side rejection in close-mic mode: collapses off-axis room noise/voices.
      if (ch >= 2 && closeMic) {
        const coh = frameCoherence[k];
        const sideKeep = Math.min(1, coh * coh * 0.25);
        const outL = out[0], outR = out[1];
        const end = Math.min(len, start + hop);
        for (let p = start; p < end; p++) {
          const mid = 0.5 * (outL[p] + outR[p]);
          const side = 0.5 * (outL[p] - outR[p]) * sideKeep;
          outL[p] = mid + side;
          outR[p] = mid - side;
        }
      }

      const nextProg = 25 + Math.round((k / totalFrames) * 70);
      if (nextProg >= lastProg + 15) {
        lastProg = nextProg;
        prog(nextProg, 'Isolating foreground voice…');
        await tick();
      } else if ((k & 31) === 0) {
        await tick();
      }
    }

    // Apply full isolated output when dialogue isolation is strong so raw doors/interviews do not leak back.
    const blendStrength = s.dialogueIsolation
      ? Math.min(1, effectiveStrength + 0.25)
      : effectiveStrength;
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
    prog(100, `Dialogue isolated (${transientEvents.length} door-slam/clap impulse${transientEvents.length === 1 ? '' : 's'} reduced).`);
    return { buffer: result, transientsFound: transientEvents.length, settings: s };
  }

  const api = {
    CLEAR_FOREGROUND_PRESET,
    CLOSE_MIC_PRESET,
    DEFAULT_SETTINGS,
    normalizeSettings,
    detectTransients,
    processBuffer,
    version: '2.2.0',
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VoiceCutDialogueCleanup = api;
})(typeof window !== 'undefined' ? window : globalThis);
