/* Sample-clock audio mixing for the guarded independent MP4 export path.
 * Unsupported decoding, edits and effects must be rejected by the project
 * planner; this module does not implement them or choose the export path.
 *
 * Gain mapping (exact preview/export parity):
 *   linearAmplitude = percent / 100   (5% = 0.05 / -26.0 dB, 20% = 0.20 / -14.0 dB,
 *                                      50% = 0.50 / -6.0 dB, 100% = 1.00 / 0.0 dB)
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
      const stopAt = track.stopAt == null ? length : Math.round(number(track.stopAt, 'track end') * rate);
      if (!Number.isSafeInteger(stopAt)) throw new Error('Invalid track end.');
      const silence = (track.silenceIntervals || []).map(interval => {
        if (!interval) throw new Error('Invalid silence interval.');
        const start = Math.round(number(interval.start, 'silence start') * rate), end = Math.round(number(interval.end, 'silence end') * rate);
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start) throw new Error('Invalid silence interval.');
        return {start,end};
      }).sort((a,b)=>a.start-b.start);
      const fadeIn = number(track.fadeIn ?? 0, 'fade in') * rate;
      const fadeOut = number(track.fadeOut ?? 0, 'fade out') * rate;
      const frames = track.channels[0].length - trimStart - trimEnd;
      // Original-video audio may be split at cuts. Its fade still spans the
      // whole kept timeline rather than restarting at each retained segment.
      const fadeOffset = Math.round(number(track.fadeOffset ?? 0, 'fade offset') * rate);
      const fadeLength = Math.round(number(track.fadeLength ?? frames / rate, 'fade length') * rate);
      if (![fadeOffset, fadeLength].every(Number.isSafeInteger) || fadeOffset + frames > fadeLength) {
        throw new Error('Invalid fade window.');
      }
      // Optional precomputed gain automation is relative to the audible clip
      // start; values multiply (rather than replace) its configured gain.
      // A caller must still precompute the correct project ducking envelope.
      const automation = track.automation == null ? [] : track.automation;
      if (!Array.isArray(automation)) throw new Error('Invalid gain automation.');
      let lastPoint = -1;
      const points = automation.map(point => {
        if (!point) throw new Error('Invalid gain automation.');
        const frame = Math.round(number(point.time, 'automation time') * rate);
        const value = number(point.value, 'automation gain');
        if (!Number.isSafeInteger(frame) || frame <= lastPoint) throw new Error('Gain automation points must be ordered and distinct.');
        lastPoint = frame;
        return {frame, value};
      });
      // Refuse effects that have not been rendered into the input PCM. It is
      // unsafe to silently omit a user's filter, ducking or time stretch.
      if (track.effectsPending || (track.playbackRate != null && track.playbackRate !== 1)) {
        throw new Error('Track effects or speed must be rendered before mixing.');
      }
      return {channels: track.channels, start, trimStart, frames, gain, edgeIn:Math.min(Math.floor(frames/2),Math.round((track.edgeIn||0)*rate)), edgeOut:Math.min(Math.floor(frames/2),Math.round((track.edgeOut||0)*rate)), fadeIn, fadeOut, fadeOffset, fadeLength, stopAt, silence, points, muted: track.muted === true};
    });
    const masterGain = number(options.masterGain ?? 1, 'master gain');
    const softLimit = options.softLimit === true;
    const panPoints = (options.panPoints || []).map(p=>({frame:Math.round(p.time*rate),pan:p.position/100})).filter(p=>p.frame>0 && p.frame<length-1).sort((a,b)=>a.frame-b.frame);
    return {sampleRate: rate, length, tracks, panPoints, masterGain, softLimit, panStart:Math.max(-1,Math.min(1,Number(options.panStart)||0)), panEnd:Math.max(-1,Math.min(1,Number(options.panEnd)||0))};
  }
  // Transparent soft knee above 0.95 prevents harsh digital clipping when
  // overlapping loud tracks sum > 1.0, while remaining bit-exact below 0.95.
  function softClipSample(x) {
    const a = Math.abs(x);
    if (a <= 0.95) return x;
    const knee = 0.95 + 0.04 * Math.tanh((a - 0.95) / 0.04);
    return x < 0 ? -knee : knee;
  }
  function renderBlock(plan, firstFrame, count) {
    if (!plan || !Array.isArray(plan.tracks) || !Number.isSafeInteger(firstFrame) || !Number.isSafeInteger(count) ||
        firstFrame < 0 || count < 0 || firstFrame + count > plan.length) throw new Error('Invalid audio block.');
    const left = new Float32Array(count), right = new Float32Array(count);
    for (const t of plan.tracks) {
      if (t.muted || !t.frames || !t.gain) continue;
      const begin = Math.max(firstFrame, t.start), end = Math.min(firstFrame + count, t.start + t.frames, t.stopAt);
      let pointIndex = 0;
      while (pointIndex + 1 < t.points.length && t.points[pointIndex + 1].frame <= begin - t.start) pointIndex++;
      let silenceIndex = 0;
      for (let frame = begin; frame < end; frame++) {
        while (silenceIndex < t.silence.length && t.silence[silenceIndex].end <= frame) silenceIndex++;
        if (silenceIndex < t.silence.length && frame >= t.silence[silenceIndex].start) continue;
        const pos = frame - t.start;
        let fade = 1;
        if (t.fadeIn > 0) fade = Math.min(fade, (t.fadeOffset + pos) / t.fadeIn);
        // Smooth only the source splice, not an overlay crossing the edit.
        const edge = Math.min(1, t.edgeIn > 0 ? pos/t.edgeIn : 1, t.edgeOut > 0 ? (t.frames-1-pos)/t.edgeOut : 1);
        fade *= edge*edge*(3-2*edge);
        if (t.fadeOut > 0) fade = Math.min(fade, (t.fadeLength - t.fadeOffset - pos) / t.fadeOut);
        fade = Math.max(0, Math.min(1, fade));
        let automationGain = 1;
        if (t.points.length) {
          while (pointIndex + 1 < t.points.length && t.points[pointIndex + 1].frame <= pos) pointIndex++;
          const a = t.points[pointIndex], b = t.points[pointIndex + 1];
          automationGain = b && pos > a.frame ? a.value + (b.value - a.value) * (pos - a.frame) / (b.frame - a.frame) : a.value;
        }
        const gain = t.gain * fade * automationGain;
        const source = t.trimStart + pos, dest = frame - firstFrame;
        left[dest] += t.channels[0][source] * gain;
        right[dest] += t.channels[t.channels.length - 1][source] * gain;
      }
    }
    const mg = plan.masterGain == null ? 1 : plan.masterGain;
    if (mg !== 1 || plan.softLimit || plan.panStart || plan.panEnd || plan.panPoints?.length) {
      const points=[{frame:0,pan:plan.panStart||0},...(plan.panPoints||[]),{frame:Math.max(1,plan.length-1),pan:plan.panEnd||0}];
      let segment=0;
      for (let i = 0; i < count; i++) {
        const frame=firstFrame+i;
        while(segment<points.length-2 && frame>=points[segment+1].frame) segment++;
        const a=points[segment], b=points[segment+1];
        const t=Math.min(1,Math.max(0,(frame-a.frame)/Math.max(1,b.frame-a.frame)));
        const ease=t*t*(3-2*t), pan=a.pan*(1-ease)+b.pan*ease;
        const l = left[i] * mg * Math.cos(Math.max(0,pan)*Math.PI/2);
        const r = right[i] * mg * Math.cos(Math.max(0,-pan)*Math.PI/2);
        left[i] = plan.softLimit ? softClipSample(l) : l;
        right[i] = plan.softLimit ? softClipSample(r) : r;
      }
    }
    return {left, right};
  }
  const api = {makeMixPlan, renderBlock, softClipSample};
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VoiceCutOfflineAudio = api;
})(globalThis);
