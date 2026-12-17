/* VoiceCut Studio — Grand Hall Vocal Chain & Large Hall Reverb (v1.3.0).
 * Complete preview/export parity vocal chain in exact studio signal order:
 *   1. Compressor: smooths loud and soft singing/speaking dynamics (soft-knee + makeup gain).
 *   2. De-Esser: dynamic split-band reduction at 6 kHz-8 kHz removes harsh "S" sibilance
 *      only when sibilance spikes — never dulls normal vowels.
 *   3. Pre-Delay + Band-Limited Delay: separates crisp dry lead vocal upfront from echoes.
 *   4. Large Hall Reverb: wide concert-hall early reflections, smooth 50 ms bloom attack,
 *      long 4.8 s decay, 160 Hz tail low-cut (zero muddy bass), 2.8 kHz presence dip,
 *      warm 4.8 kHz air rolloff, wide M/S stereo space, and sidechain vocal ducking.
 *   5. Transparent soft-knee limiter (< 0.99).
 *
 * Strictly zero ScriptProcessorNode, bounded LRU IR cache, and debounced buffer rebuilds
 * so Android WebView + TalkBack stay silky smooth with zero stopping/restarting stutter.
 * Strictly opt-in per vocal track (original video audio, recorded/imported voice-over).
 * Never automatically applied to music or SFX.
 */
(function (root) {
  'use strict';

  // Legacy preset constants preserved verbatim for backward compatibility.
  const GRAND_HALL_PRESET = Object.freeze({
    enabled: true,
    decay: 4.2,       // seconds (RT60)
    preDelayMs: 42,   // milliseconds before reflections begin
    delayMs: 42,      // milliseconds discrete hall slapback/echo delay
    delayMix: 0,      // percent discrete delay level (0-100%)
    wet: 19,          // percent (18-20%)
    dry: 81,          // percent (80-82%)
    ducking: 60,      // percent dynamic vocal ducking of wet tail (0-100%)
    spaceSize: 100,   // percent (large hall geometry)
    stereoWidth: 99,  // percent (M/S decorrelation)
    lowCutHz: 130,    // Hz high-pass on wet tail to prevent muddy vocals
    compressorEnabled: false,
    compThresholdDb: -18,
    compRatio: 3.5,
    compAttackMs: 12,
    compReleaseMs: 160,
    compMakeupDb: 2.5,
    deEsserEnabled: false,
    deEsserFreqHz: 6800,
    deEsserAmount: 48,
  });

  // Full "Grand Hall Vocal" preset combining all 4 studio stages:
  // Compressor + De-Esser (6.8 kHz) + 40 ms Pre-Delay + Large Hall Reverb (4.8 s, 100% size,
  // 25% wet / 75% dry, 160 Hz tail low-cut, 100% stereo width, gentle 55% vocal-front ducking).
  const GRAND_HALL_VOCAL_CHAIN = Object.freeze({
    enabled: true,
    decay: 4.8,
    preDelayMs: 40,
    delayMs: 42,
    delayMix: 0,
    wet: 25,
    dry: 75,
    ducking: 55,
    spaceSize: 100,
    stereoWidth: 100,
    lowCutHz: 160,
    compressorEnabled: true,
    compThresholdDb: -18,
    compRatio: 3.5,
    compAttackMs: 12,
    compReleaseMs: 160,
    compMakeupDb: 2.5,
    deEsserEnabled: true,
    deEsserFreqHz: 6800,
    deEsserAmount: 48,
  });

  // Vocal-First Grand Hall: dry voice stays 100% upfront, discrete 65ms delay sits behind,
  // and lush pre-delayed Hall blooms smoothly right behind every spoken word & pause.
  const VOCAL_FRONT_HALL_PRESET = Object.freeze({
    enabled: true,
    decay: 4.8,
    preDelayMs: 55,
    delayMs: 65,
    delayMix: 24,
    wet: 75,
    dry: 100,
    ducking: 72,
    spaceSize: 100,
    stereoWidth: 100,
    lowCutHz: 160,
    compressorEnabled: true,
    compThresholdDb: -18,
    compRatio: 3.2,
    compAttackMs: 12,
    compReleaseMs: 160,
    compMakeupDb: 2.0,
    deEsserEnabled: true,
    deEsserFreqHz: 6800,
    deEsserAmount: 45,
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
    lowCutHz: 150,
    compressorEnabled: true,
    compThresholdDb: -18,
    compRatio: 3.2,
    compAttackMs: 12,
    compReleaseMs: 160,
    compMakeupDb: 1.5,
    deEsserEnabled: true,
    deEsserFreqHz: 6800,
    deEsserAmount: 45,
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
    lowCutHz: 155,
    compressorEnabled: true,
    compThresholdDb: -18,
    compRatio: 3.2,
    compAttackMs: 12,
    compReleaseMs: 160,
    compMakeupDb: 1.5,
    deEsserEnabled: true,
    deEsserFreqHz: 6800,
    deEsserAmount: 45,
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
    compressorEnabled: false,
    compThresholdDb: GRAND_HALL_VOCAL_CHAIN.compThresholdDb,
    compRatio: GRAND_HALL_VOCAL_CHAIN.compRatio,
    compAttackMs: GRAND_HALL_VOCAL_CHAIN.compAttackMs,
    compReleaseMs: GRAND_HALL_VOCAL_CHAIN.compReleaseMs,
    compMakeupDb: GRAND_HALL_VOCAL_CHAIN.compMakeupDb,
    deEsserEnabled: false,
    deEsserFreqHz: GRAND_HALL_VOCAL_CHAIN.deEsserFreqHz,
    deEsserAmount: GRAND_HALL_VOCAL_CHAIN.deEsserAmount,
  });

  function clamp(v, lo, hi, fallback) {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(hi, Math.max(lo, n));
  }

  function dbToLin(db) {
    return Math.pow(10, db / 20);
  }

  function softLimitSample(x) {
    const ax = Math.abs(x);
    if (ax <= 0.85) return x;
    const sign = x < 0 ? -1 : 1;
    return sign * (0.85 + 0.14 * Math.tanh((ax - 0.85) / 0.14));
  }

  function isActive(raw) {
    if (!raw) return false;
    return raw.enabled === true || raw.compressorEnabled === true || raw.deEsserEnabled === true;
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
      compressorEnabled: s.compressorEnabled === true,
      compThresholdDb: Math.round(clamp(s.compThresholdDb, -40, 0, DEFAULT_SETTINGS.compThresholdDb) * 10) / 10,
      compRatio: Math.round(clamp(s.compRatio, 1, 12, DEFAULT_SETTINGS.compRatio) * 10) / 10,
      compAttackMs: Math.round(clamp(s.compAttackMs, 1, 80, DEFAULT_SETTINGS.compAttackMs)),
      compReleaseMs: Math.round(clamp(s.compReleaseMs, 40, 600, DEFAULT_SETTINGS.compReleaseMs)),
      compMakeupDb: Math.round(clamp(s.compMakeupDb, 0, 12, DEFAULT_SETTINGS.compMakeupDb) * 10) / 10,
      deEsserEnabled: s.deEsserEnabled === true,
      deEsserFreqHz: Math.round(clamp(s.deEsserFreqHz, 4500, 10000, DEFAULT_SETTINGS.deEsserFreqHz)),
      deEsserAmount: Math.round(clamp(s.deEsserAmount, 0, 100, DEFAULT_SETTINGS.deEsserAmount)),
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
      IR_CACHE.delete(cacheKey);
      IR_CACHE.set(cacheKey, cached);
      return cached;
    }

    const preDelaySamples = Math.round((p.preDelayMs / 1000) * sr);
    const tailSeconds = Math.min(10.0, Math.max(0.3, p.decay));
    const length = Math.min(sr * 12, Math.max(256, preDelaySamples + Math.round(tailSeconds * sr)));
    const left = new Float32Array(length);
    const right = new Float32Array(length);

    const sizeScale = p.spaceSize / 100; // 0.10 (small room) .. 1.00 (large concert hall)
    const randL = mulberry32(0x5643484C); // "VCHL"
    const randR = mulberry32(0x56434852); // "VCHR"

    // Large Concert Hall early reflections: wider spaced wall/balcony bounces (26ms..332ms at 100% size)
    // so the space genuinely feels HUGE — never a tight boxy small room!
    const earlyBaseMs = [26.3, 43.1, 64.7, 89.3, 118.1, 151.7, 189.3, 231.1, 278.9, 331.7];
    const earlyGains = [0.34, 0.42, 0.48, 0.46, 0.42, 0.36, 0.31, 0.26, 0.21, 0.17];
    for (let k = 0; k < earlyBaseMs.length; k++) {
      const delayMsL = earlyBaseMs[k] * (0.28 + 0.72 * sizeScale);
      const delayMsR = (earlyBaseMs[k] + 4.3 + (k % 3) * 2.7) * (0.28 + 0.72 * sizeScale);
      const idxL = preDelaySamples + Math.round((delayMsL / 1000) * sr);
      const idxR = preDelaySamples + Math.round((delayMsR / 1000) * sr);
      const signL = k % 2 === 0 ? 1 : -1;
      const signR = k % 2 === 0 ? -1 : 1;
      if (idxL < length) left[idxL] += signL * earlyGains[k] * 0.34;
      if (idxR < length) right[idxR] += signR * earlyGains[k] * 0.34;
    }

    // Diffuse RT60 concert-hall tail: smooth 50 ms raised-cosine bloom ramp (scaled by spaceSize)
    // builds spaciously behind the dry vocal instead of slapping like a small room.
    const attackSec = 0.018 + 0.032 * sizeScale;
    const attackSamples = Math.max(1, Math.round(attackSec * sr));
    const decayConst = 6.907755 / tailSeconds;
    const density = 0.45 + 0.55 * sizeScale;
    let lpL = 0, lpR = 0;
    const damp = 0.56 + 0.26 * sizeScale;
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
    // 1) Low-cut (default 160 Hz in Grand Hall Vocal) prevents boomy bass buildup.
    // 2) Gentle -4.5 dB presence dip at 2.8 kHz leaves dry lead vocal clarity IN FRONT.
    // 3) Smooth 4.8 kHz air rolloff places the huge hall warmly BEHIND the singer/speaker.
    const hpC = makeBiquadCoeffs('highpass', p.lowCutHz, Math.SQRT1_2, 0, sr);
    const dipC = makeBiquadCoeffs('peaking', 2800, 1.0, -4.5, sr);
    const lpC = makeBiquadCoeffs('lowpass', 4800, Math.SQRT1_2, 0, sr);
    applyBiquadInPlace(left, hpC);
    applyBiquadInPlace(right, hpC);
    applyBiquadInPlace(left, dipC);
    applyBiquadInPlace(right, dipC);
    applyBiquadInPlace(left, lpC);
    applyBiquadInPlace(right, lpC);

    // Stereo Width via Mid/Side blending (0 = mono, 100 = full decorrelated concert hall).
    const width = p.stereoWidth / 100;
    for (let i = 0; i < length; i++) {
      const mid = (left[i] + right[i]) * 0.5;
      const side = (left[i] - right[i]) * 0.5 * width;
      left[i] = mid + side;
      right[i] = mid - side;
    }

    // Normalize IR by total L2 energy (independent of decay length!) so wet=25%/dry=75%
    // stays upfront and lush without brickwalling the limiter or sounding muddy.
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

  // Stage 1 (offline): Smooth soft-knee vocal compressor matching Web Audio DynamicsCompressorNode.
  function applyCompressorStereo(inL, inR, sr, p) {
    const len = inL.length;
    const outL = new Float32Array(len);
    const outR = new Float32Array(len);
    const threshDb = p.compThresholdDb;
    const ratio = Math.max(1, p.compRatio);
    const kneeDb = 10;
    const halfKnee = kneeDb * 0.5;
    const attack = 1 - Math.exp(-1 / ((p.compAttackMs / 1000) * sr));
    const release = 1 - Math.exp(-1 / ((p.compReleaseMs / 1000) * sr));
    const makeup = dbToLin(p.compMakeupDb);
    let env = 0;
    for (let i = 0; i < len; i++) {
      const det = Math.max(Math.abs(inL[i]), Math.abs(inR[i]));
      env += (det - env) * (det > env ? attack : release);
      const inDb = env > 1e-6 ? 20 * Math.log10(env) : -120;
      let over = 0;
      if (inDb >= threshDb + halfKnee) {
        over = inDb - threshDb;
      } else if (inDb > threshDb - halfKnee) {
        const d = inDb - (threshDb - halfKnee);
        over = (d * d) / (2 * kneeDb);
      }
      const gainDb = over > 0 ? -over * (1 - 1 / ratio) : 0;
      const g = dbToLin(gainDb) * makeup;
      outL[i] = inL[i] * g;
      outR[i] = inR[i] * g;
    }
    return [outL, outR];
  }

  // Stage 2 (offline): Dynamic split-band De-Esser (reduces ONLY 6-8 kHz sibilance spikes;
  // normal vowels stay bright and open, never dull!).
  function applyDeEsserStereo(inL, inR, sr, p) {
    const len = inL.length;
    const amt = p.deEsserAmount / 100;
    if (amt <= 0.001) return [new Float32Array(inL), new Float32Array(inR)];
    const freq = p.deEsserFreqHz;
    const sibHpL = makeBiquadSampleFilter('highpass', Math.max(4000, freq * 0.78), Math.SQRT1_2, 0, sr);
    const sibHpR = makeBiquadSampleFilter('highpass', Math.max(4000, freq * 0.78), Math.SQRT1_2, 0, sr);
    const sibLpL = makeBiquadSampleFilter('lowpass', Math.min(sr * 0.44, freq * 1.45), Math.SQRT1_2, 0, sr);
    const sibLpR = makeBiquadSampleFilter('lowpass', Math.min(sr * 0.44, freq * 1.45), Math.SQRT1_2, 0, sr);
    // Split band subtraction: out = full - sibilanceBand * reduction (zero phase distortion on vowels!).
    const atk = 1 - Math.exp(-1 / (0.002 * sr));
    const rel = 1 - Math.exp(-1 / (0.045 * sr));
    let sibEnvSq = 0, fullEnvSq = 0, redEnv = 0;
    const maxRed = Math.min(0.82, amt * 0.78); // up to ~-15 dB at 100% ONLY during harsh "S"
    const outL = new Float32Array(len);
    const outR = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const l = inL[i], r = inR[i];
      const sL = sibLpL(sibHpL(l));
      const sR = sibLpR(sibHpR(r));
      const sibSq = 0.5 * (sL * sL + sR * sR);
      const fullSq = 0.5 * (l * l + r * r);
      sibEnvSq += (sibSq - sibEnvSq) * (sibSq > sibEnvSq ? atk : rel);
      fullEnvSq += (fullSq - fullEnvSq) * (fullSq > fullEnvSq ? atk : rel);
      const sibRms = Math.sqrt(sibEnvSq);
      const fullRms = Math.sqrt(fullEnvSq);
      // Trigger only when high sibilance band exceeds 28% of overall vocal level AND is audible (> -45 dBFS).
      const ratio = fullRms > 0.005 ? sibRms / fullRms : 0;
      const targetRed = ratio > 0.28 ? Math.min(maxRed, ((ratio - 0.28) / 0.45) * maxRed) : 0;
      redEnv += (targetRed - redEnv) * (targetRed > redEnv ? atk : rel);
      outL[i] = l - sL * redEnv;
      outR[i] = r - sR * redEnv;
    }
    return [outL, outR];
  }

  function duckGainForLevel(rmsLevel, duckAmt) {
    if (duckAmt <= 0.001) return 1;
    const speechActivity = Math.min(1, Math.max(0, (rmsLevel - 0.018) / 0.14));
    const maxAtten = duckAmt * 0.78;
    return Math.max(0.20, 1 - speechActivity * maxAtten);
  }

  // Apply complete vocal chain: Compressor -> De-Esser -> Delay + Pre-Delayed Large Hall Reverb -> Soft Limiter.
  function applyStereo(channels, sampleRate, rawParams, options = {}) {
    const p = normalizeSettings(rawParams);
    if (!channels || !channels.length) throw new Error('Audio channels are required.');
    let procL = new Float32Array(channels[0]);
    let procR = new Float32Array(channels.length > 1 ? channels[1] : channels[0]);
    if (!isActive(p)) {
      return { channels: [procL, procR], length: procL.length };
    }
    const sr = Math.max(8000, Math.round(Number(sampleRate) || 48000));

    // Stage 1: Vocal Compressor (even singing/speaking dynamics)
    if (p.compressorEnabled) {
      [procL, procR] = applyCompressorStereo(procL, procR, sr, p);
    }
    // Stage 2: Dynamic De-Esser (gentle 6-8 kHz sibilance taming)
    if (p.deEsserEnabled && p.deEsserAmount > 0) {
      [procL, procR] = applyDeEsserStereo(procL, procR, sr, p);
    }

    // If only Compressor/De-Esser are enabled (reverb off), soft-limit and return cleanly.
    if (!p.enabled) {
      for (let i = 0; i < procL.length; i++) {
        procL[i] = softLimitSample(procL[i]);
        procR[i] = softLimitSample(procR[i]);
      }
      return { channels: [procL, procR], length: procL.length };
    }

    // Stage 3 & 4: Pre-Delayed Large Hall Reverb + Band-Limited Delay + Sidechain Ducking
    const ir = generateImpulseResponse(p, sr);
    const mono = new Float32Array(procL.length);
    for (let i = 0; i < procL.length; i++) mono[i] = 0.5 * (procL[i] + procR[i]);
    const extraTail = options.includeTail === true ? Math.min(ir.length, Math.round(p.decay * sr)) : 0;
    const outLen = procL.length + extraTail;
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

    const envAttack = 1 - Math.exp(-1 / (0.010 * sr));
    const envRelease = 1 - Math.exp(-1 / (0.180 * sr));
    let vocalEnvSq = 0;
    let duckSmoothed = 1;

    const outL = new Float32Array(outLen);
    const outR = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const inLS = i < procL.length ? procL[i] : 0;
      const inRS = i < procR.length ? procR[i] : 0;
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

  // Real-time Web Audio graph:
  //   input -> Compressor -> MakeupGain -> Dynamic De-Esser (peaking 6-8 kHz)
  //         -> [Dry | Delay (180-3.8k) | Pre-Delayed Large Hall Convolver + Ducking] -> Soft Limiter -> output
  // Zero ScriptProcessorNode, debounced IR swap, paused-safe 60 ms analyser loop.
  function createWebAudioNode(audioContext, rawParams) {
    const p = normalizeSettings(rawParams);
    const input = audioContext.createGain();
    const output = audioContext.createGain();

    // Stage 1: Native zero-overhead Compressor + Makeup Gain (smoothly bypassed via threshold=0, ratio=1, makeup=1).
    const compressor = audioContext.createDynamicsCompressor();
    compressor.knee.value = 10;
    const compMakeup = audioContext.createGain();

    // Stage 2: Native dynamic peaking De-Esser (6-8 kHz, Q=2.6, gain stays 0 dB on normal vowels!).
    const deEsserFilter = audioContext.createBiquadFilter();
    deEsserFilter.type = 'peaking';
    deEsserFilter.frequency.value = p.deEsserFreqHz;
    deEsserFilter.Q.value = 2.6;
    deEsserFilter.gain.value = 0;

    // Lightweight read-only analyser drives BOTH dynamic De-Esser AND Reverb Vocal Ducking (only while playing!).
    const analyser = audioContext.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.45;
    const timeBuf = new Float32Array(analyser.fftSize);
    const freqBuf = new Float32Array(analyser.frequencyBinCount);

    // Stage 3 & 4: Dry + Band-Limited Delay + Large Hall Convolver + Sidechain Ducking
    const dryGain = audioContext.createGain();
    const wetGain = audioContext.createGain();
    const wetDuckGain = audioContext.createGain();
    wetDuckGain.gain.value = 1;
    const convolver = audioContext.createConvolver();
    convolver.normalize = false;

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

    const limiter = audioContext.createWaveShaper();
    limiter.curve = makeSoftClipCurve(2048);
    limiter.oversample = 'none';

    let cachedKey = '';
    let currentParams = p;
    let irTimer = null;
    let modTimer = null;
    let isPlaying = false;
    let disposed = false;

    function syncModTimer() {
      const wantDuck = currentParams.enabled && currentParams.ducking > 0;
      const wantDeEss = currentParams.deEsserEnabled && currentParams.deEsserAmount > 0;
      const want = !disposed && isPlaying && (wantDuck || wantDeEss);
      if (want && !modTimer) {
        modTimer = setInterval(() => {
          if (disposed || !isPlaying) return;
          try {
            const now = audioContext.currentTime;
            if (currentParams.enabled && currentParams.ducking > 0) {
              analyser.getFloatTimeDomainData(timeBuf);
              let sum = 0;
              for (let i = 0; i < timeBuf.length; i += 2) sum += timeBuf[i] * timeBuf[i];
              const rmsVal = Math.sqrt(sum / (timeBuf.length / 2));
              const target = duckGainForLevel(rmsVal, currentParams.ducking / 100);
              const tc = target < wetDuckGain.gain.value ? 0.020 : 0.160;
              wetDuckGain.gain.setTargetAtTime(target, now, tc);
              delayDuckGain.gain.setTargetAtTime(1 - (1 - target) * 0.45, now, tc);
            }
            if (currentParams.deEsserEnabled && currentParams.deEsserAmount > 0) {
              analyser.getFloatFrequencyData(freqBuf);
              const binHz = audioContext.sampleRate / analyser.fftSize;
              const loMid = Math.max(1, Math.floor(300 / binHz));
              const hiMid = Math.min(freqBuf.length - 1, Math.ceil(3500 / binHz));
              const loSib = Math.max(1, Math.floor((currentParams.deEsserFreqHz - 1400) / binHz));
              const hiSib = Math.min(freqBuf.length - 1, Math.ceil((currentParams.deEsserFreqHz + 1800) / binHz));
              let midLin = 0, sibLin = 0;
              for (let b = loMid; b <= hiMid; b++) midLin += Math.pow(10, freqBuf[b] / 20);
              for (let b = loSib; b <= hiSib; b++) sibLin += Math.pow(10, freqBuf[b] / 20);
              const midAvg = midLin / Math.max(1, hiMid - loMid + 1);
              const sibAvg = sibLin / Math.max(1, hiSib - loSib + 1);
              const sibRatio = midAvg > 1e-4 ? sibAvg / midAvg : 0;
              const maxCutDb = (currentParams.deEsserAmount / 100) * 10.0;
              const cutDb = sibRatio > 0.38 ? -Math.min(maxCutDb, ((sibRatio - 0.38) / 0.55) * maxCutDb) : 0;
              deEsserFilter.gain.setTargetAtTime(cutDb, now, cutDb < deEsserFilter.gain.value ? 0.015 : 0.06);
            }
          } catch (e) {}
        }, 60);
      } else if (!want && modTimer) {
        clearInterval(modTimer);
        modTimer = null;
        try {
          const now = audioContext.currentTime;
          wetDuckGain.gain.setTargetAtTime(1, now, 0.04);
          delayDuckGain.gain.setTargetAtTime(1, now, 0.04);
          deEsserFilter.gain.setTargetAtTime(0, now, 0.04);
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

      // Update Stage 1 Compressor (transparently bypassed when off — zero reconnect glitches).
      if (np.compressorEnabled) {
        compressor.threshold.setTargetAtTime(np.compThresholdDb, now, 0.02);
        compressor.ratio.setTargetAtTime(np.compRatio, now, 0.02);
        compressor.attack.setTargetAtTime(np.compAttackMs / 1000, now, 0.02);
        compressor.release.setTargetAtTime(np.compReleaseMs / 1000, now, 0.02);
        compMakeup.gain.setTargetAtTime(dbToLin(np.compMakeupDb), now, 0.02);
      } else {
        compressor.threshold.setTargetAtTime(0, now, 0.02);
        compressor.ratio.setTargetAtTime(1, now, 0.02);
        compMakeup.gain.setTargetAtTime(1, now, 0.02);
      }

      // Update Stage 2 De-Esser center frequency (resets dip to 0 dB when off).
      deEsserFilter.frequency.setTargetAtTime(np.deEsserFreqHz, now, 0.02);
      if (!np.deEsserEnabled || np.deEsserAmount <= 0) {
        deEsserFilter.gain.setTargetAtTime(0, now, 0.02);
      }

      // Update Stage 3 & 4 Pre-Delay + Delay + Large Hall Reverb
      if (!np.enabled) {
        clearTimeout(irTimer); irTimer = null;
        dryGain.gain.setTargetAtTime(1, now, 0.015);
        wetGain.gain.setTargetAtTime(0, now, 0.015);
        delayGain.gain.setTargetAtTime(0, now, 0.015);
        syncModTimer();
        return np;
      }
      const key = settingsKey(np);
      if (key !== cachedKey) {
        if (opts.immediate !== false) {
          clearTimeout(irTimer); irTimer = null;
          commitIR(np);
        } else {
          clearTimeout(irTimer);
          irTimer = setTimeout(() => { irTimer = null; commitIR(currentParams); }, 180);
        }
      }
      dryGain.gain.setTargetAtTime(np.dry / 100, now, 0.02);
      wetGain.gain.setTargetAtTime(np.wet / 100, now, 0.02);
      delayNode.delayTime.setTargetAtTime(Math.max(0.001, np.delayMs / 1000), now, 0.02);
      delayGain.gain.setTargetAtTime(np.delayMix / 100, now, 0.02);
      syncModTimer();
      return np;
    }

    function setPlaying(playing) {
      isPlaying = Boolean(playing);
      syncModTimer();
    }

    // Wire exact studio chain order: input -> Compressor -> Makeup -> De-Esser -> [Dry | Delay | Hall] -> Limiter -> output
    input.connect(compressor);
    compressor.connect(compMakeup);
    compMakeup.connect(deEsserFilter);
    deEsserFilter.connect(analyser);

    deEsserFilter.connect(dryGain);
    dryGain.connect(limiter);

    deEsserFilter.connect(convolver);
    convolver.connect(wetDuckGain);
    wetDuckGain.connect(wetGain);
    wetGain.connect(limiter);

    deEsserFilter.connect(delayNode);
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
        if (modTimer) { clearInterval(modTimer); modTimer = null; }
        for (const n of [input, compressor, compMakeup, deEsserFilter, analyser, dryGain, convolver, wetDuckGain, wetGain, delayNode, delayHP, delayLP, delayFeedback, delayDuckGain, delayGain, limiter, output]) {
          try { n.disconnect(); } catch (e) {}
        }
      },
    };
  }

  const api = {
    GRAND_HALL_PRESET,
    GRAND_HALL_VOCAL_CHAIN,
    VOCAL_FRONT_HALL_PRESET,
    HALL_REVERB_98_PRESET,
    HALL_REVERB_100_PRESET,
    DEFAULT_SETTINGS,
    isActive,
    softLimitSample,
    normalizeSettings,
    settingsKey,
    generateImpulseResponse,
    applyStereo,
    createWebAudioBuffer,
    createWebAudioNode,
    version: '1.3.0',
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VoiceCutReverb = api;
})(typeof window !== 'undefined' ? window : globalThis);
