/* VoiceCut Studio — Grand Hall Vocal Reverb (preview/export parity).
 * Generates one deterministic stereo impulse response used identically by:
 *   1. Real-time Web Audio ConvolverNode (timeline playback & range preview)
 *   2. Offline PCM export (overlap-add FFT convolution in web/offline-project-audio.js)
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
    spaceSize: 100,   // percent (scales reflection spacing & diffusion)
    stereoWidth: 99,  // percent (M/S decorrelation, 98-100%)
    lowCutHz: 130,    // Hz high-pass on wet tail to prevent muddy vocals
  });

  const HALL_REVERB_98_PRESET = Object.freeze({
    enabled: true,
    decay: 4.8,
    preDelayMs: 42,
    delayMs: 42,
    delayMix: 18,
    wet: 98,
    dry: 70,
    spaceSize: 100,
    stereoWidth: 100,
    lowCutHz: 120,
  });

  const HALL_REVERB_100_PRESET = Object.freeze({
    enabled: true,
    decay: 5.5,
    preDelayMs: 42,
    delayMs: 42,
    delayMix: 22,
    wet: 100,
    dry: 65,
    spaceSize: 100,
    stereoWidth: 100,
    lowCutHz: 120,
  });

  const DEFAULT_SETTINGS = Object.freeze({
    enabled: false,
    decay: GRAND_HALL_PRESET.decay,
    preDelayMs: GRAND_HALL_PRESET.preDelayMs,
    delayMs: GRAND_HALL_PRESET.delayMs,
    delayMix: GRAND_HALL_PRESET.delayMix,
    wet: GRAND_HALL_PRESET.wet,
    dry: GRAND_HALL_PRESET.dry,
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

  function applyHighPassInPlace(buf, cutoffHz, sampleRate) {
    const fc = clamp(cutoffHz, 20, Math.min(2000, sampleRate * 0.25), 130);
    const w0 = (2 * Math.PI * fc) / sampleRate;
    const cos = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
    const a0 = 1 + alpha;
    const b0 = ((1 + cos) / 2) / a0;
    const b1 = (-(1 + cos)) / a0;
    const b2 = b0;
    const a1 = (-2 * cos) / a0;
    const a2 = (1 - alpha) / a0;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < buf.length; i++) {
      const x = buf[i];
      const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = x; y2 = y1; y1 = y;
      buf[i] = y;
    }
  }

  function generateImpulseResponse(rawParams, sampleRate = 48000) {
    const p = normalizeSettings(rawParams);
    const sr = Math.max(8000, Math.round(Number(sampleRate) || 48000));
    const preDelaySamples = Math.round((p.preDelayMs / 1000) * sr);
    const tailSeconds = Math.min(10.0, Math.max(0.3, p.decay));
    const length = Math.min(sr * 12, Math.max(256, preDelaySamples + Math.round(tailSeconds * sr)));
    const left = new Float32Array(length);
    const right = new Float32Array(length);

    const sizeScale = p.spaceSize / 100; // 0.10 .. 1.00 genuinely scales reflections
    const randL = mulberry32(0x5643484C); // "VCHL"
    const randR = mulberry32(0x56434852); // "VCHR"

    // Early reflections scaled by spaceSize (longer spacing in a larger hall).
    const earlyBaseMs = [11.3, 19.7, 29.1, 41.9, 53.3, 67.7, 83.9, 101.3, 127.1, 149.3];
    const earlyGains = [0.62, 0.54, 0.48, 0.42, 0.36, 0.32, 0.27, 0.23, 0.19, 0.16];
    for (let k = 0; k < earlyBaseMs.length; k++) {
      const delayMsL = earlyBaseMs[k] * (0.28 + 0.72 * sizeScale);
      const delayMsR = (earlyBaseMs[k] + 3.1 + (k % 3) * 1.9) * (0.28 + 0.72 * sizeScale);
      const idxL = preDelaySamples + Math.round((delayMsL / 1000) * sr);
      const idxR = preDelaySamples + Math.round((delayMsR / 1000) * sr);
      const signL = k % 2 === 0 ? 1 : -1;
      const signR = k % 2 === 0 ? -1 : 1;
      if (idxL < length) left[idxL] += signL * earlyGains[k] * 0.45;
      if (idxR < length) right[idxR] += signR * earlyGains[k] * 0.45;
    }

    // Diffuse RT60 tail: -60 dB at t = decay -> exp(-6.907755 * t / decay).
    // Smooth 12 ms onset ramp prevents an abrupt step at pre-delay end.
    const attackSamples = Math.max(1, Math.round(0.012 * sr));
    const decayConst = 6.907755 / tailSeconds;
    const density = 0.45 + 0.55 * sizeScale;
    let lpL = 0, lpR = 0;
    // Gentle high-frequency air absorption proportional to space size.
    const damp = 0.52 + 0.28 * sizeScale;
    for (let i = preDelaySamples; i < length; i++) {
      const n = i - preDelaySamples;
      const t = n / sr;
      const env = Math.exp(-decayConst * t) * Math.min(1, n / attackSamples);
      const whiteL = (randL() * 2 - 1) * density;
      const whiteR = (randR() * 2 - 1) * density;
      lpL = lpL * damp + whiteL * (1 - damp);
      lpR = lpR * damp + whiteR * (1 - damp);
      left[i] += lpL * env * 0.55;
      right[i] += lpR * env * 0.55;
    }

    // Apply Tail Low-Cut (2nd-order high-pass) so low vocal rumble never muddies the hall.
    applyHighPassInPlace(left, p.lowCutHz, sr);
    applyHighPassInPlace(right, p.lowCutHz, sr);

    // Stereo Width via Mid/Side blending (0 = mono, 100 = full decorrelated hall).
    const width = p.stereoWidth / 100;
    for (let i = 0; i < length; i++) {
      const mid = (left[i] + right[i]) * 0.5;
      const side = (left[i] - right[i]) * 0.5 * width;
      left[i] = mid + side;
      right[i] = mid - side;
    }

    // Normalize IR RMS energy so 0%..100% scales smoothly without clipping or squashing tails.
    let energy = 0;
    for (let i = 0; i < length; i++) energy += left[i] * left[i] + right[i] * right[i];
    const rms = Math.sqrt(energy / (2 * length));
    const targetRms = 0.0085;
    const norm = rms > 1e-9 ? Math.min(4.0, targetRms / rms) : 1;
    // Also guard against peak > 0.95.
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
    return { left, right, sampleRate: sr, length, params: p };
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
    const xRe = new Float32Array(fftSize);
    const xIm = new Float32Array(fftSize);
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

  // Apply stereo Grand Hall reverb to mono or stereo Float32Array channels.
  // Returns { channels: [left, right], length }.
  function applyStereo(channels, sampleRate, rawParams, options = {}) {
    const p = normalizeSettings(rawParams);
    if (!channels || !channels.length) throw new Error('Audio channels are required.');
    const inL = channels[0];
    const inR = channels.length > 1 ? channels[1] : channels[0];
    if (!p.enabled) {
      return { channels: [new Float32Array(inL), new Float32Array(inR)], length: inL.length };
    }
    const ir = generateImpulseResponse(p, sampleRate);
    // Mono-sum input feeds the hall cleanly so vocal panning stays centered and natural.
    const mono = new Float32Array(inL.length);
    for (let i = 0; i < inL.length; i++) mono[i] = 0.5 * (inL[i] + inR[i]);
    const extraTail = options.includeTail === true ? Math.min(ir.length, Math.round(p.decay * sampleRate)) : 0;
    const outLen = inL.length + extraTail;
    const blockSize = Math.max(1024, Math.min(4096, 1 << Math.ceil(Math.log2(Math.max(1024, Math.min(4096, ir.length))))));
    const wetL = convolveChannel(mono, ir.left, blockSize, outLen);
    const wetR = convolveChannel(mono, ir.right, blockSize, outLen);
    const dryGain = p.dry / 100;
    const wetGain = p.wet / 100;
    const delaySamples = Math.max(0, Math.round((p.delayMs / 1000) * sampleRate));
    const delayGain = p.delayMix / 100;
    const delayFb = 0.28;
    const dBufL = delaySamples > 0 && delayGain > 0 ? new Float32Array(delaySamples) : null;
    const dBufR = delaySamples > 0 && delayGain > 0 ? new Float32Array(delaySamples) : null;
    let dIdx = 0;
    const outL = new Float32Array(outLen);
    const outR = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const inLS = i < inL.length ? inL[i] : 0;
      const inRS = i < inR.length ? inR[i] : 0;
      let delayedL = 0, delayedR = 0;
      if (dBufL && dBufR) {
        delayedL = dBufL[dIdx];
        delayedR = dBufR[dIdx];
        dBufL[dIdx] = inLS + delayedL * delayFb;
        dBufR[dIdx] = inRS + delayedR * delayFb;
        dIdx++;
        if (dIdx >= delaySamples) dIdx = 0;
      }
      outL[i] = softLimitSample(inLS * dryGain + wetL[i] * wetGain + delayedL * delayGain);
      outR[i] = softLimitSample(inRS * dryGain + wetR[i] * wetGain + delayedR * delayGain);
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
      curve[i] = softLimitSample(x * 1.0);
    }
    return curve;
  }

  // Build reusable wet/dry Convolver + Delay graph node pair in Web Audio (matches applyStereo()).
  function createWebAudioNode(audioContext, rawParams) {
    const p = normalizeSettings(rawParams);
    const input = audioContext.createGain();
    const output = audioContext.createGain();
    const dryGain = audioContext.createGain();
    const wetGain = audioContext.createGain();
    const convolver = audioContext.createConvolver();
    convolver.normalize = false; // Normalization is handled identically in generateImpulseResponse.
    const delayNode = audioContext.createDelay(0.6);
    const delayFeedback = audioContext.createGain();
    delayFeedback.gain.value = 0.28;
    const delayGain = audioContext.createGain();
    const limiter = audioContext.createWaveShaper();
    limiter.curve = makeSoftClipCurve(2048);
    limiter.oversample = 'none';
    let cachedKey = '';
    function update(nextParams) {
      const np = normalizeSettings(nextParams);
      const now = audioContext.currentTime;
      if (!np.enabled) {
        dryGain.gain.setTargetAtTime(1, now, 0.015);
        wetGain.gain.setTargetAtTime(0, now, 0.015);
        delayGain.gain.setTargetAtTime(0, now, 0.015);
        return np;
      }
      const key = settingsKey(np);
      if (key !== cachedKey) {
        convolver.buffer = createWebAudioBuffer(audioContext, np);
        cachedKey = key;
      }
      dryGain.gain.setTargetAtTime(np.dry / 100, now, 0.015);
      wetGain.gain.setTargetAtTime(np.wet / 100, now, 0.015);
      delayNode.delayTime.setTargetAtTime(Math.max(0.001, np.delayMs / 1000), now, 0.015);
      delayGain.gain.setTargetAtTime(np.delayMix / 100, now, 0.015);
      return np;
    }
    input.connect(dryGain);
    dryGain.connect(limiter);
    input.connect(convolver);
    convolver.connect(wetGain);
    wetGain.connect(limiter);
    input.connect(delayNode);
    delayNode.connect(delayFeedback);
    delayFeedback.connect(delayNode);
    delayNode.connect(delayGain);
    delayGain.connect(limiter);
    limiter.connect(output);
    update(p);
    return {
      input,
      output,
      update,
      dispose() {
        try { input.disconnect(); } catch (e) {}
        try { dryGain.disconnect(); } catch (e) {}
        try { convolver.disconnect(); } catch (e) {}
        try { wetGain.disconnect(); } catch (e) {}
        try { delayNode.disconnect(); } catch (e) {}
        try { delayFeedback.disconnect(); } catch (e) {}
        try { delayGain.disconnect(); } catch (e) {}
        try { limiter.disconnect(); } catch (e) {}
        try { output.disconnect(); } catch (e) {}
      },
    };
  }

  const api = {
    GRAND_HALL_PRESET,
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
    version: '1.1.0',
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VoiceCutReverb = api;
})(typeof window !== 'undefined' ? window : globalThis);
