/* VoiceCut Studio — Grand Hall Vocal Reverb (preview/export parity, v1.2.0).
 * True Vocal-Front Hall Engine:
 *   1. Stage 1 — Lead Voice FIRST & IN FRONT (dry vocal center, untouched).
 *   2. Stage 2 — Discrete Slap/Hall Delay BEHIND dry voice (band-limited 180Hz-3.8kHz
 *      so repeats sit behind dry consonants without cluttering speech).
 *   3. Stage 3 — Pre-Delayed Blooming Hall Tail BEHIND voice & delay (28ms cosine
 *      onset swell, Abbey Road 2.8kHz presence dip, warm 4.8kHz rolloff, wide M/S).
 *   4. Dynamic Vocal Ducking (sidechain envelope driven by dry voice) keeps the
 *      speaking voice razor-sharp in front during active syllables, then blooms the
 *      full Grand Hall tail right back up in gaps and phrase endings.
 *   5. Zero ScriptProcessorNode, bounded IR cache, and debounced buffer rebuilds so
 *      Android WebView + TalkBack NEVER glitch, stutter, or restart audio.
 * Strictly opt-in per vocal track (original video audio, recorded voice-over,
 * imported voice-over). Never automatically applied to music or SFX.
 */
(function (root) {
  'use strict';

  const GRAND_HALL_PRESET = Object.freeze({
    enabled: true,
    decay: 4.2,       // seconds (RT60)
    preDelayMs: 42,   // milliseconds before reflections begin
    delayMs: 42,      // milliseconds discrete hall slapback/echo delay
    delayMix: 0,      // percent discrete delay level (0-100%)
    wet: 19,          // percent (18-20%)
    dry: 81,          // percent (80-82%)
    ducking: 60,      // percent dynamic vocal ducking of wet tail (0-100%)
    spaceSize: 100,   // percent (scales reflection spacing & diffusion)
    stereoWidth: 99,  // percent (M/S decorrelation, 98-100%)
    lowCutHz: 130,    // Hz high-pass on wet tail to prevent muddy vocals
  });

  // Vocal-First Grand Hall: dry voice stays 100% upfront, discrete 65ms delay sits behind,
  // and lush pre-delayed Hall blooms smoothly right behind every spoken word & pause.
  const VOCAL_FRONT_HALL_PRESET = Object.freeze({
    enabled: true,
    decay: 4.6,
    preDelayMs: 55,
    delayMs: 65,
    delayMix: 24,
    wet: 75,
    dry: 100,
    ducking: 72,
    spaceSize: 100,
    stereoWidth: 100,
    lowCutHz: 155,
  });

  const HALL_REVERB_98_PRESET = Object.freeze({
    enabled: true,
    decay: 4.8,
    preDelayMs: 42,
    delayMs: 42,
    delayMix: 22,
    wet: 98,
    dry: 100,
    ducking: 70,
    spaceSize: 100,
    stereoWidth: 100,
    lowCutHz: 145,
  });

  const HALL_REVERB_100_PRESET = Object.freeze({
    enabled: true,
    decay: 5.5,
    preDelayMs: 42,
    delayMs: 42,
    delayMix: 28,
    wet: 100,
    dry: 100,
    ducking: 75,
    spaceSize: 100,
    stereoWidth: 100,
    lowCutHz: 150,
  });

  const DEFAULT_SETTINGS = Object.freeze({
    enabled: false,
    decay: GRAND_HALL_PRESET.decay,
    preDelayMs: GRAND_HALL_PRESET.preDelayMs,
    delayMs: GRAND_HALL_PRESET.delayMs,
    delayMix: GRAND_HALL_PRESET.delayMix,
    wet: GRAND_HALL_PRESET.wet,
    dry: GRAND_HALL_PRESET.dry,
    ducking: GRAND_HALL_PRESET.ducking,
    spaceSize: GRAND_HALL_PRESET.spaceSize,
    stereoWidth: GRAND_HALL_PRESET.stereoWidth,
    lowCutHz: GRAND_HALL_PRESET.lowCutHz,
  });

  function clamp(v, lo, hi, fallback) {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(hi, Math.max(lo, n));
  }

  function softLimitSample(x) {
    const ax = Math.abs(x);
    if (ax <= 0.85) return x;
    const sign = x < 0 ? -1 : 1;
    // Smooth knee above 0.85 asymptotically capped below 0.99 without crushing quiet tails.
    return sign * (0.85 + 0.14 * Math.tanh((ax - 0.85) / 0.14));
  }

  function normalizeSettings(raw) {
    const s = raw || {};
    return {
      enabled: s.enabled === true,
      decay: Math.round(clamp(s.decay, 0.3, 10.0, DEFAULT_SETTINGS.decay) * 100) / 100,
      preDelayMs: Math.round(clamp(s.preDelayMs, 0, 200, DEFAULT_SETTINGS.preDelayMs)),
      delayMs: Math.round(clamp(s.delayMs, 0, 500, DEFAULT_SETTINGS.delayMs)),
      delayMix: Math.round(clamp(s.delayMix, 0, 100, DEFAULT_SETTINGS.delayMix)),
      wet: Math.round(clamp(s.wet, 0, 100, DEFAULT_SETTINGS.wet)),
      dry: Math.round(clamp(s.dry, 0, 100, DEFAULT_SETTINGS.dry)),
      ducking: Math.round(clamp(s.ducking, 0, 100, DEFAULT_SETTINGS.ducking)),
      spaceSize: Math.round(clamp(s.spaceSize, 10, 100, DEFAULT_SETTINGS.spaceSize)),
      stereoWidth: Math.round(clamp(s.stereoWidth, 0, 100, DEFAULT_SETTINGS.stereoWidth)),
      lowCutHz: Math.round(clamp(s.lowCutHz, 20, 600, DEFAULT_SETTINGS.lowCutHz)),
    };
  }

  function settingsKey(raw) {
    const s = normalizeSettings(raw);
    return `${s.decay}|${s.preDelayMs}|${s.spaceSize}|${s.stereoWidth}|${s.lowCutHz}`;
  }

  // Deterministic PRNG so live preview and offline export share identical IRs.
  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function makeBiquadCoeffs(type, freqHz, q, gainDb, sampleRate) {
    const fc = clamp(freqHz, 20, Math.min(sampleRate * 0.45, 18000), 1000);
    const Q = Math.max(0.1, Number(q) || Math.SQRT1_2);
    const w0 = (2 * Math.PI * fc) / sampleRate;
    const cos = Math.cos(w0);
    const sin = Math.sin(w0);
    const alpha = sin / (2 * Q);
    let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;
    if (type === 'highpass') {
      b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = (1 + cos) / 2;
      a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
    } else if (type === 'lowpass') {
      b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = (1 - cos) / 2;
      a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
    } else if (type === 'peaking') {
      const A = Math.pow(10, (Number(gainDb) || 0) / 40);
      b0 = 1 + alpha * A; b1 = -2 * cos; b2 = 1 - alpha * A;
      a0 = 1 + alpha / A; a1 = -2 * cos; a2 = 1 - alpha / A;
    }
    return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
  }

  function applyBiquadInPlace(buf, c) {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < buf.length; i++) {
      const x = buf[i];
      const y = c.b0 * x + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
      x2 = x1; x1 = x; y2 = y1; y1 = y;
      buf[i] = y;
    }
  }

  function makeBiquadSampleFilter(type, freqHz, q, gainDb, sampleRate) {
    const c = makeBiquadCoeffs(type, freqHz, q, gainDb, sampleRate);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    return function (x) {
      const y = c.b0 * x + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
      x2 = x1; x1 = x; y2 = y1; y1 = y;
      return y;
    };
  }

  // Bounded LRU cache avoids re-generating 200k-500k sample stereo IRs on repeated UI updates.
  const IR_CACHE = new Map();
  const MAX_IR_CACHE = 6;

  function generateImpulseResponse(rawParams, sampleRate = 48000) {
    const p = normalizeSettings(rawParams);
    const sr = Math.max(8000, Math.round(Number(sampleRate) || 48000));
    const cacheKey = `${sr}|${settingsKey(p)}`;
    const cached = IR_CACHE.get(cacheKey);
    if (cached) {
      // Refresh LRU position.
      IR_CACHE.delete(cacheKey);
      IR_CACHE.set(cacheKey, cached);
      return cached;
    }

    const preDelaySamples = Math.round((p.preDelayMs / 1000) * sr);
    const tailSeconds = Math.min(10.0, Math.max(0.3, p.decay));
    const length = Math.min(sr * 12, Math.max(256, preDelaySamples + Math.round(tailSeconds * sr)));
    const left = new Float32Array(length);
    const right = new Float32Array(length);

    const sizeScale = p.spaceSize / 100; // 0.10 .. 1.00 genuinely scales reflections
    const randL = mulberry32(0x5643484C); // "VCHL"
    const randR = mulberry32(0x56434852); // "VCHR"

    // Early reflections gently pushed back behind the dry voice consonant onset.
    const earlyBaseMs = [18.7, 29.3, 41.9, 53.3, 67.7, 83.9, 101.3, 127.1, 149.3, 179.7];
    const earlyGains = [0.42, 0.48, 0.50, 0.46, 0.40, 0.34, 0.28, 0.24, 0.20, 0.16];
    for (let k = 0; k < earlyBaseMs.length; k++) {
      const delayMsL = earlyBaseMs[k] * (0.35 + 0.65 * sizeScale);
      const delayMsR = (earlyBaseMs[k] + 3.7 + (k % 3) * 2.1) * (0.35 + 0.65 * sizeScale);
      const idxL = preDelaySamples + Math.round((delayMsL / 1000) * sr);
      const idxR = preDelaySamples + Math.round((delayMsR / 1000) * sr);
      const signL = k % 2 === 0 ? 1 : -1;
      const signR = k % 2 === 0 ? -1 : 1;
      if (idxL < length) left[idxL] += signL * earlyGains[k] * 0.36;
      if (idxR < length) right[idxR] += signR * earlyGains[k] * 0.36;
    }

    // Diffuse RT60 tail: smooth 28 ms raised-cosine bloom ramp so hall enters
    // BEHIND the crisp dry vocal rather than slamming in on the consonant.
    const attackSamples = Math.max(1, Math.round(0.028 * sr));
    const decayConst = 6.907755 / tailSeconds;
    const density = 0.45 + 0.55 * sizeScale;
    let lpL = 0, lpR = 0;
    const damp = 0.55 + 0.26 * sizeScale;
    for (let i = preDelaySamples; i < length; i++) {
      const n = i - preDelaySamples;
      const t = n / sr;
      const ramp = n < attackSamples ? 0.5 - 0.5 * Math.cos((Math.PI * n) / attackSamples) : 1;
      const env = Math.exp(-decayConst * t) * ramp;
      const whiteL = (randL() * 2 - 1) * density;
      const whiteR = (randR() * 2 - 1) * density;
      lpL = lpL * damp + whiteL * (1 - damp);
      lpR = lpR * damp + whiteR * (1 - damp);
      left[i] += lpL * env * 0.58;
      right[i] += lpR * env * 0.58;
    }

    // Abbey Road vocal-hall shaping:
    // 1) Low-cut removes muddy vocal rumble.
    // 2) Gentle -4.5 dB presence dip at 2.8 kHz leaves dry speech clarity IN FRONT.
    // 3) Smooth 4.8 kHz air rolloff places the hall naturally BEHIND the speaker.
    const hpC = makeBiquadCoeffs('highpass', p.lowCutHz, Math.SQRT1_2, 0, sr);
    const dipC = makeBiquadCoeffs('peaking', 2800, 1.0, -4.5, sr);
    const lpC = makeBiquadCoeffs('lowpass', 4800, Math.SQRT1_2, 0, sr);
    applyBiquadInPlace(left, hpC);
    applyBiquadInPlace(right, hpC);
    applyBiquadInPlace(left, dipC);
    applyBiquadInPlace(right, dipC);
    applyBiquadInPlace(left, lpC);
    applyBiquadInPlace(right, lpC);

    // Stereo Width via Mid/Side blending (0 = mono, 100 = full decorrelated hall).
    const width = p.stereoWidth / 100;
    for (let i = 0; i < length; i++) {
      const mid = (left[i] + right[i]) * 0.5;
      const side = (left[i] - right[i]) * 0.5 * width;
      left[i] = mid + side;
      right[i] = mid - side;
    }

    // Normalize IR by total L2 energy (independent of decay length!) so wet=100% matches
    // acoustic dry loudness (~0 dB) without ever brickwalling the limiter or burying dry speech.
    let energy = 0;
    for (let i = 0; i < length; i++) energy += left[i] * left[i] + right[i] * right[i];
    const l2PerCh = Math.sqrt(energy / 2);
    const targetL2 = 1.05;
    const norm = l2PerCh > 1e-9 ? Math.min(4.0, targetL2 / l2PerCh) : 1;
    let peak = 0;
    for (let i = 0; i < length; i++) {
      left[i] *= norm;
      right[i] *= norm;
      peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
    }
    if (peak > 0.95) {
      const trim = 0.95 / peak;
      for (let i = 0; i < length; i++) {
        left[i] *= trim;
        right[i] *= trim;
      }
    }
    const result = { left, right, sampleRate: sr, length, params: p };
    IR_CACHE.set(cacheKey, result);
    if (IR_CACHE.size > MAX_IR_CACHE) {
      const oldest = IR_CACHE.keys().next().value;
      IR_CACHE.delete(oldest);
    }
    return result;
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
    return {
      forward: (re, im) => run(re, im, false),
      inverse: (re, im) => run(re, im, true),
    };
  }

  // Partitioned overlap-add stereo FFT convolution (memory-safe on mobile).
  function convolveChannel(input, ir, blockSize = 4096, outLen = input.length) {
    const fftSize = blockSize * 2;
    const fft = makeFFT(fftSize);
    const numParts = Math.ceil(ir.length / blockSize);
    const hRe = [];
    const hIm = [];
    for (let p = 0; p < numParts; p++) {
      const re = new Float32Array(fftSize);
      const im = new Float32Array(fftSize);
      const off = p * blockSize;
      const copyLen = Math.min(blockSize, ir.length - off);
      re.set(ir.subarray(off, off + copyLen), 0);
      fft.forward(re, im);
      hRe.push(re);
      hIm.push(im);
    }
    const output = new Float32Array(outLen);
    const yRe = new Float32Array(fftSize);
    const yIm = new Float32Array(fftSize);
    const inLen = input.length;
    const totalBlocks = Math.ceil(outLen / blockSize);
    const xHistRe = [];
    const xHistIm = [];
    for (let b = 0; b < totalBlocks; b++) {
      const xReB = new Float32Array(fftSize);
      const xImB = new Float32Array(fftSize);
      const inOff = b * blockSize;
      if (inOff < inLen) {
        const take = Math.min(blockSize, inLen - inOff);
        xReB.set(input.subarray(inOff, inOff + take), 0);
        fft.forward(xReB, xImB);
      }
      xHistRe.push(xReB);
      xHistIm.push(xImB);
      if (xHistRe.length > numParts) {
        xHistRe.shift();
        xHistIm.shift();
      }
      yRe.fill(0);
      yIm.fill(0);
      const curCount = xHistRe.length;
      for (let p = 0; p < curCount; p++) {
        const xr = xHistRe[curCount - 1 - p];
        const xi = xHistIm[curCount - 1 - p];
        const hr = hRe[p];
        const hi = hIm[p];
        for (let k = 0; k < fftSize; k++) {
          yRe[k] += xr[k] * hr[k] - xi[k] * hi[k];
          yIm[k] += xr[k] * hi[k] + xi[k] * hr[k];
        }
      }
      fft.inverse(yRe, yIm);
      const destOff = b * blockSize;
      const writeLen = Math.min(fftSize, outLen - destOff);
      for (let k = 0; k < writeLen; k++) {
        output[destOff + k] += yRe[k];
      }
    }
    return output;
  }

  // Convert normalized dry RMS level + ducking amount (0..1) into wet tail multiplier.
  function duckGainForLevel(rmsLevel, duckAmt) {
    if (duckAmt <= 0.001) return 1;
    // Engage smoothly once speech sits above -34 dBFS (~0.02), reaching full duck around -12 dBFS (~0.25).
    const speechActivity = Math.min(1, Math.max(0, (rmsLevel - 0.018) / 0.14));
    const maxAtten = duckAmt * 0.78; // up to ~-13 dB while speaker talks, 1.0 in pauses
    return Math.max(0.20, 1 - speechActivity * maxAtten);
  }

  // Apply stereo Grand Hall reverb + band-limited delay + sidechain vocal ducking.
  // Returns { channels: [left, right], length }.
  function applyStereo(channels, sampleRate, rawParams, options = {}) {
    const p = normalizeSettings(rawParams);
    if (!channels || !channels.length) throw new Error('Audio channels are required.');
    const inL = channels[0];
    const inR = channels.length > 1 ? channels[1] : channels[0];
    if (!p.enabled) {
      return { channels: [new Float32Array(inL), new Float32Array(inR)], length: inL.length };
    }
    const sr = Math.max(8000, Math.round(Number(sampleRate) || 48000));
    const ir = generateImpulseResponse(p, sr);
    const mono = new Float32Array(inL.length);
    for (let i = 0; i < inL.length; i++) mono[i] = 0.5 * (inL[i] + inR[i]);
    const extraTail = options.includeTail === true ? Math.min(ir.length, Math.round(p.decay * sr)) : 0;
    const outLen = inL.length + extraTail;
    const blockSize = Math.max(1024, Math.min(4096, 1 << Math.ceil(Math.log2(Math.max(1024, Math.min(4096, ir.length))))));
    const wetL = convolveChannel(mono, ir.left, blockSize, outLen);
    const wetR = convolveChannel(mono, ir.right, blockSize, outLen);

    const dryGain = p.dry / 100;
    const wetGain = p.wet / 100;
    const duckAmt = p.ducking / 100;
    const delaySamples = Math.max(0, Math.round((p.delayMs / 1000) * sr));
    const delayGain = p.delayMix / 100;
    const delayFb = 0.26;
    const dBufL = delaySamples > 0 && delayGain > 0 ? new Float32Array(delaySamples) : null;
    const dBufR = delaySamples > 0 && delayGain > 0 ? new Float32Array(delaySamples) : null;
    const dHpL = dBufL ? makeBiquadSampleFilter('highpass', 180, Math.SQRT1_2, 0, sr) : null;
    const dHpR = dBufR ? makeBiquadSampleFilter('highpass', 180, Math.SQRT1_2, 0, sr) : null;
    const dLpL = dBufL ? makeBiquadSampleFilter('lowpass', 3800, Math.SQRT1_2, 0, sr) : null;
    const dLpR = dBufR ? makeBiquadSampleFilter('lowpass', 3800, Math.SQRT1_2, 0, sr) : null;
    let dIdx = 0;

    // Sidechain vocal ducking envelope (fast 10 ms attack, smooth 180 ms release).
    const envAttack = 1 - Math.exp(-1 / (0.010 * sr));
    const envRelease = 1 - Math.exp(-1 / (0.180 * sr));
    let vocalEnvSq = 0;
    let duckSmoothed = 1;

    const outL = new Float32Array(outLen);
    const outR = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const inLS = i < inL.length ? inL[i] : 0;
      const inRS = i < inR.length ? inR[i] : 0;
      const monoDry = 0.5 * (inLS + inRS);
      const sq = monoDry * monoDry;
      vocalEnvSq += (sq - vocalEnvSq) * (sq > vocalEnvSq ? envAttack : envRelease);
      const targetDuck = duckAmt > 0 ? duckGainForLevel(Math.sqrt(vocalEnvSq), duckAmt) : 1;
      duckSmoothed += (targetDuck - duckSmoothed) * (targetDuck < duckSmoothed ? envAttack : envRelease);

      let delayedL = 0, delayedR = 0;
      if (dBufL && dBufR) {
        delayedL = dLpL(dHpL(dBufL[dIdx]));
        delayedR = dLpR(dHpR(dBufR[dIdx]));
        dBufL[dIdx] = inLS + delayedL * delayFb;
        dBufR[dIdx] = inRS + delayedR * delayFb;
        dIdx++;
        if (dIdx >= delaySamples) dIdx = 0;
      }
      // Reverb tail ducks cleanly behind active dry voice; delay ducks gently at half depth.
      const delayDuck = 1 - (1 - duckSmoothed) * 0.45;
      outL[i] = softLimitSample(inLS * dryGain + wetL[i] * wetGain * duckSmoothed + delayedL * delayGain * delayDuck);
      outR[i] = softLimitSample(inRS * dryGain + wetR[i] * wetGain * duckSmoothed + delayedR * delayGain * delayDuck);
    }
    return { channels: [outL, outR], length: outLen };
  }

  function createWebAudioBuffer(audioContext, rawParams) {
    const ir = generateImpulseResponse(rawParams, audioContext.sampleRate);
    const buf = audioContext.createBuffer(2, ir.length, ir.sampleRate);
    buf.getChannelData(0).set(ir.left);
    buf.getChannelData(1).set(ir.right);
    return buf;
  }

  function makeSoftClipCurve(samples = 2048) {
    const curve = new Float32Array(samples);
    for (let i = 0; i < samples; i++) {
      const x = (i * 2) / (samples - 1) - 1;
      curve[i] = softLimitSample(x);
    }
    return curve;
  }

  // Build reusable wet/dry Convolver + Band-Limited Delay + Sidechain Ducking Web Audio node.
  // Zero ScriptProcessorNode, debounced IR swap, and paused-safe analyser loop so Android TalkBack never stutters.
  function createWebAudioNode(audioContext, rawParams) {
    const p = normalizeSettings(rawParams);
    const input = audioContext.createGain();
    const output = audioContext.createGain();
    const dryGain = audioContext.createGain();
    const wetGain = audioContext.createGain();
    const wetDuckGain = audioContext.createGain();
    wetDuckGain.gain.value = 1;
    const convolver = audioContext.createConvolver();
    convolver.normalize = false; // Normalization is handled identically in generateImpulseResponse.

    // Band-limited delay path keeps slap repeats cleanly behind dry voice consonants.
    const delayNode = audioContext.createDelay(0.6);
    const delayHP = audioContext.createBiquadFilter();
    delayHP.type = 'highpass'; delayHP.frequency.value = 180; delayHP.Q.value = Math.SQRT1_2;
    const delayLP = audioContext.createBiquadFilter();
    delayLP.type = 'lowpass'; delayLP.frequency.value = 3800; delayLP.Q.value = Math.SQRT1_2;
    const delayFeedback = audioContext.createGain();
    delayFeedback.gain.value = 0.26;
    const delayGain = audioContext.createGain();
    const delayDuckGain = audioContext.createGain();
    delayDuckGain.gain.value = 1;

    // Lightweight dry-voice envelope analyser (polled at 60 ms ONLY while playing!).
    const analyser = audioContext.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.5;
    const timeBuf = new Float32Array(analyser.fftSize);

    const limiter = audioContext.createWaveShaper();
    limiter.curve = makeSoftClipCurve(2048);
    limiter.oversample = 'none';

    let cachedKey = '';
    let currentParams = p;
    let irTimer = null;
    let duckTimer = null;
    let isPlaying = false;
    let disposed = false;

    function syncDuckTimer() {
      const want = !disposed && isPlaying && currentParams.enabled && currentParams.ducking > 0;
      if (want && !duckTimer) {
        duckTimer = setInterval(() => {
          if (disposed || !isPlaying || !currentParams.enabled || currentParams.ducking <= 0) return;
          try {
            analyser.getFloatTimeDomainData(timeBuf);
            let sum = 0;
            for (let i = 0; i < timeBuf.length; i += 2) sum += timeBuf[i] * timeBuf[i];
            const rmsVal = Math.sqrt(sum / (timeBuf.length / 2));
            const target = duckGainForLevel(rmsVal, currentParams.ducking / 100);
            const now = audioContext.currentTime;
            const tc = target < wetDuckGain.gain.value ? 0.020 : 0.160;
            wetDuckGain.gain.setTargetAtTime(target, now, tc);
            delayDuckGain.gain.setTargetAtTime(1 - (1 - target) * 0.45, now, tc);
          } catch (e) {}
        }, 60);
      } else if (!want && duckTimer) {
        clearInterval(duckTimer);
        duckTimer = null;
        try {
          const now = audioContext.currentTime;
          wetDuckGain.gain.setTargetAtTime(1, now, 0.04);
          delayDuckGain.gain.setTargetAtTime(1, now, 0.04);
        } catch (e) {}
      }
    }

    function commitIR(np) {
      if (disposed) return;
      const key = settingsKey(np);
      if (key === cachedKey) return;
      convolver.buffer = createWebAudioBuffer(audioContext, np);
      cachedKey = key;
    }

    function update(nextParams, opts = {}) {
      const np = normalizeSettings(nextParams);
      currentParams = np;
      const now = audioContext.currentTime;
      if (!np.enabled) {
        clearTimeout(irTimer); irTimer = null;
        dryGain.gain.setTargetAtTime(1, now, 0.015);
        wetGain.gain.setTargetAtTime(0, now, 0.015);
        delayGain.gain.setTargetAtTime(0, now, 0.015);
        syncDuckTimer();
        return np;
      }
      const key = settingsKey(np);
      if (key !== cachedKey) {
        if (opts.immediate !== false) {
          clearTimeout(irTimer); irTimer = null;
          commitIR(np);
        } else {
          // Debounce heavy IR buffer rebuilds while user drags sliders (prevents Android/TalkBack freeze).
          clearTimeout(irTimer);
          irTimer = setTimeout(() => { irTimer = null; commitIR(currentParams); }, 180);
        }
      }
      dryGain.gain.setTargetAtTime(np.dry / 100, now, 0.02);
      wetGain.gain.setTargetAtTime(np.wet / 100, now, 0.02);
      delayNode.delayTime.setTargetAtTime(Math.max(0.001, np.delayMs / 1000), now, 0.02);
      delayGain.gain.setTargetAtTime(np.delayMix / 100, now, 0.02);
      syncDuckTimer();
      return np;
    }

    function setPlaying(playing) {
      isPlaying = Boolean(playing);
      syncDuckTimer();
    }

    // Dry voice direct to limiter (center, front, untouched).
    input.connect(dryGain);
    dryGain.connect(limiter);
    // Dry voice envelope tap (read-only, zero audio alteration).
    input.connect(analyser);
    // Hall reverb tail path (convolver -> ducking -> wet gain -> limiter).
    input.connect(convolver);
    convolver.connect(wetDuckGain);
    wetDuckGain.connect(wetGain);
    wetGain.connect(limiter);
    // Band-limited delay path (delay -> hp -> lp -> feedback/ducking -> delayGain -> limiter).
    input.connect(delayNode);
    delayNode.connect(delayHP);
    delayHP.connect(delayLP);
    delayLP.connect(delayFeedback);
    delayFeedback.connect(delayNode);
    delayLP.connect(delayDuckGain);
    delayDuckGain.connect(delayGain);
    delayGain.connect(limiter);

    limiter.connect(output);
    update(p, { immediate: p.enabled });

    return {
      input,
      output,
      update,
      setPlaying,
      dispose() {
        disposed = true;
        clearTimeout(irTimer); irTimer = null;
        if (duckTimer) { clearInterval(duckTimer); duckTimer = null; }
        for (const n of [input, dryGain, analyser, convolver, wetDuckGain, wetGain, delayNode, delayHP, delayLP, delayFeedback, delayDuckGain, delayGain, limiter, output]) {
          try { n.disconnect(); } catch (e) {}
        }
      },
    };
  }

  const api = {
    GRAND_HALL_PRESET,
    VOCAL_FRONT_HALL_PRESET,
    HALL_REVERB_98_PRESET,
    HALL_REVERB_100_PRESET,
    DEFAULT_SETTINGS,
    softLimitSample,
    normalizeSettings,
    settingsKey,
    generateImpulseResponse,
    applyStereo,
    createWebAudioBuffer,
    createWebAudioNode,
    version: '1.2.0',
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VoiceCutReverb = api;
})(typeof window !== 'undefined' ? window : globalThis);
