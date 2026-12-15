/* Bounded, non-destructive assembly of independently processed audio chunks.
 * All boundaries are integer samples. Overlap supplies processor warm-up and
 * crossfades adjacent results, without trimming away or duplicating samples.
 * This reduces join discontinuities; it cannot restore speech a denoiser has
 * itself removed, or guarantee perceptual continuity for every recording.
 */
(function(root) {
  'use strict';
  async function process(input, options) {
    const {boundaries, createBuffer, processChunk, isCancelled = () => false,
      onProgress = () => {}, overlapSeconds = 0.25} = options || {};
    const length = input?.length, rate = input?.sampleRate, channels = input?.numberOfChannels;
    if (!Number.isSafeInteger(length) || length < 1 || !Number.isFinite(rate) || rate <= 0 ||
        !Number.isSafeInteger(channels) || channels < 1 || typeof input.getChannelData !== 'function' ||
        typeof createBuffer !== 'function' || typeof processChunk !== 'function') throw new Error('Invalid cleanup input.');
    if (!Array.isArray(boundaries) || boundaries.length < 2 || boundaries[0] !== 0 || boundaries.at(-1) !== length ||
        boundaries.some((n,i) => !Number.isSafeInteger(n) || n < 0 || n > length || (i > 0 && n <= boundaries[i-1])))
      throw new Error('Invalid cleanup boundaries.');
    if (!Number.isFinite(overlapSeconds) || overlapSeconds < 0) throw new Error('Invalid cleanup overlap.');
    const count = boundaries.length - 1;
    const overlaps = new Array(count + 1).fill(0);
    for (let i = 1; i < count; i++) {
      // Each boundary gets its own safe overlap. A tiny last chunk must not
      // disable crossfades at every earlier, otherwise well-sized boundary.
      const left = boundaries[i] - boundaries[i-1], right = boundaries[i+1] - boundaries[i];
      overlaps[i] = Math.min(Math.round(overlapSeconds * rate), Math.floor(left / 4), Math.floor(right / 4));
    }
    const output = createBuffer(channels, length, rate);
    for (let i = 0; i < count; i++) {
      if (isCancelled()) throw new Error('Cancelled');
      const start = boundaries[i], end = boundaries[i+1];
      const from = start - overlaps[i];
      const to = end + overlaps[i+1];
      const slice = createBuffer(channels, to - from, rate);
      for (let c = 0; c < channels; c++) slice.getChannelData(c).set(input.getChannelData(c).subarray(from, to));
      const cleaned = await processChunk(slice, i, count, (percent, text) => onProgress(Math.min(99, Math.round((i + percent / 100) * 100 / count)), i, count, text));
      if (isCancelled()) throw new Error('Cancelled');
      if (!cleaned || cleaned.length !== to - from || cleaned.numberOfChannels !== channels || cleaned.sampleRate !== rate || typeof cleaned.getChannelData !== 'function')
        throw new Error('Cleanup returned mismatched audio. Original audio was not changed.');
      for (let c = 0; c < channels; c++) {
        const dst = output.getChannelData(c), src = cleaned.getChannelData(c);
        const fadeEnd = start + overlaps[i];
        for (let p = from; p < fadeEnd; p++) {
          const mix = (p - from) / Math.max(1, fadeEnd - from);
          dst[p] = dst[p] * (1 - mix) + src[p - from] * mix;
        }
        dst.set(src.subarray(fadeEnd - from), fadeEnd);
      }
    }
    return output;
  }
  const api = {process};
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VoiceCutCleanupChunks = api;
})(globalThis);
