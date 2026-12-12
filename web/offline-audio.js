/* Sample-clock audio mixing. This module is deliberately not wired into export
 * yet: decoding, edited-video mapping and effects must also be implemented
 * before this can replace the current real-time export without losing edits.
 *
 * Inputs are already-decoded mono/stereo Float32 PCM at a shared sample rate.
 * Call renderBlock in ascending or arbitrary sample ranges; no audio device,
 * wall clock, media element, background timer or AudioContext is consulted.
 */
(function (root) {
  'use strict';

  function number(value, name, min = 0) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < min) throw new Error('Invalid ' + name + '.');
    return n;
  }
  function makeMixPlan(options) {
    if (!options || !Array.isArray(options.tracks)) throw new Error('Audio tracks are required.');
    const rate = number(options.sampleRate, 'sample rate', 1);
    if (!Number.isSafeInteger(rate)) throw new Error('Invalid sample rate.');
    const length = Math.round(number(options.duration, 'duration') * rate);
    if (!Number.isSafeInteger(length)) throw new Error('Audio duration is too long.');
    const tracks = options.tracks.map((track, index) => {
      if (!track || !Array.isArray(track.channels) || track.channels.length < 1 || track.channels.length > 2 ||
          !track.channels.every(c => c instanceof Float32Array && c.length === track.channels[0].length)) {
        throw new Error('Track ' + (index + 1) + ' must contain equally sized mono or stereo PCM.');
      }
      if (number(track.sampleRate, 'track sample rate', 1) !== rate) throw new Error('Audio sample rates must match before mixing.');
      const start = Math.round(number(track.start, 'track start') * rate);
      const trimStart = Math.round(number(track.trimStart ?? 0, 'trim start') * rate);
      const trimEnd = Math.round(number(track.trimEnd ?? 0, 'trim end') * rate);
      if (![start, trimStart, trimEnd].every(Number.isSafeInteger) || trimStart + trimEnd > track.channels[0].length) {
        throw new Error('Invalid track trim.');
      }
      const gain = number(track.gain ?? 1, 'track gain');
      const fadeIn = number(track.fadeIn ?? 0, 'fade in') * rate;
      const fadeOut = number(track.fadeOut ?? 0, 'fade out') * rate;
      const frames = track.channels[0].length - trimStart - trimEnd;
      // Refuse effects that have not been rendered into the input PCM. It is
      // unsafe to silently omit a user's filter, ducking or time stretch.
      if (track.effectsPending || (track.playbackRate != null && track.playbackRate !== 1)) {
        throw new Error('Track effects or speed must be rendered before mixing.');
      }
      return {channels: track.channels, start, trimStart, frames, gain, fadeIn, fadeOut, muted: track.muted === true};
    });
    return {sampleRate: rate, length, tracks};
  }
  function renderBlock(plan, firstFrame, count) {
    if (!plan || !Array.isArray(plan.tracks) || !Number.isSafeInteger(firstFrame) || !Number.isSafeInteger(count) ||
        firstFrame < 0 || count < 0 || firstFrame + count > plan.length) throw new Error('Invalid audio block.');
    const left = new Float32Array(count), right = new Float32Array(count);
    for (const t of plan.tracks) {
      if (t.muted || !t.frames || !t.gain) continue;
      const begin = Math.max(firstFrame, t.start), end = Math.min(firstFrame + count, t.start + t.frames);
      for (let frame = begin; frame < end; frame++) {
        const pos = frame - t.start;
        let fade = 1;
        if (t.fadeIn > 0) fade = Math.min(fade, pos / t.fadeIn);
        if (t.fadeOut > 0) fade = Math.min(fade, (t.frames - pos) / t.fadeOut);
        const gain = t.gain * fade;
        const source = t.trimStart + pos, dest = frame - firstFrame;
        left[dest] += t.channels[0][source] * gain;
        right[dest] += t.channels[t.channels.length - 1][source] * gain;
      }
    }
    // No per-track limiting or hidden gain: the encoder receives the true mix.
    return {left, right};
  }
  const api = {makeMixPlan, renderBlock};
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VoiceCutOfflineAudio = api;
})(globalThis);
