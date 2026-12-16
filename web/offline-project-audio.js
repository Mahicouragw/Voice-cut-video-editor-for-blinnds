/* Build a sample-clock mix from a project's decoded source files for the
 * integrated direct MP4 exporter. Unsupported edits are rejected, not ignored.
 */
(function (root) {
  'use strict';
  class UnsupportedProject extends Error {
    constructor(message) { super(message); this.name = 'UnsupportedProject'; }
  }
  const unsupported = message => { throw new UnsupportedProject(message); };
  const finite = (v, fallback = 0) => v == null ? fallback : Number(v);
  function checkCancelled(fn) {
    if (fn && fn()) { const e = new Error('Export cancelled.'); e.cancelled = true; throw e; }
  }
  function automationForMusic(start, length, end, fade, rate) {
    if (!(fade > 0)) return [];
    const frames = Math.round(length * rate);
    const positions = [0, Math.round((end - fade - start) * rate), Math.round((end - start) * rate), frames]
      .filter(n => n >= 0 && n <= frames).sort((a,b)=>a-b);
    return [...new Set(positions)].map(frame => ({
      time: frame / rate,
      value: Math.min(1, Math.max(0, (end - start - frame / rate) / fade)),
    }));
  }
  async function prepareProject(project, options) {
    options = options || {};
    const core = options.core || root.VoiceCutCore;
    const mixer = options.mixer || root.VoiceCutOfflineAudio;
    const decode = options.decode;
    const rate = options.sampleRate || 48000;
    const maxDecoded = options.maxDecodedBytes ?? 192 * 1024 * 1024;
    const maxInput = options.maxInputBytes ?? 128 * 1024 * 1024;
    if (!core || !mixer || typeof decode !== 'function' || !project || !Array.isArray(project.clips)) throw new Error('Project or decoder unavailable.');
    if (!Number.isSafeInteger(rate) || rate <= 0 || !Number.isFinite(maxDecoded) || maxDecoded <= 0 || !Number.isFinite(maxInput) || maxInput <= 0) throw new Error('Invalid offline audio limits.');
    if (typeof options.hasOriginalAudio !== 'boolean') throw new Error('The original audio track must be inspected first.');
    // decodeAudioData strips container timeline offsets on some MP4s. A caller
    // must inspect each file's edit/timestamp metadata and map it separately.
    // Assume nothing about alignment: a wrong assumption shifts real speech.
    if (options.sourceTimelineAlignmentVerified !== true) unsupported('Source audio timeline alignment has not been verified.');
    if (project.playbackSpeed != null && project.playbackSpeed !== 1) unsupported('Playback speed needs an offline time-stretch renderer.');
    if (core.speedRangesOf(project).length) unsupported('Speed edits need an offline time-stretch renderer.');
    if ((project.freezes || []).length) unsupported('Freeze edits need offline timeline mapping.');
    if (project.ducking?.enabled) unsupported('Voice ducking needs offline speech analysis.');
    if (project.exportNormalize === true) unsupported('Normalization needs offline mastering.');
    const original = project.originalAudio || {};
    if (original.enhanced || (original.noiseReduction && original.noiseReduction !== 'off')) unsupported('Original audio processing needs offline effects.');
    for (const clip of project.clips) {
      if (!clip) unsupported('Invalid audio clip.');
      if (clip.isEnhancedOriginal || (clip.noiseReduction && clip.noiseReduction !== 'off')) unsupported('Audio clip processing needs offline effects.');
    }
    const ranges = core.ranges(project);
    // Round each retained boundary once on the sample grid, so cut positions
    // and fades do not drift across many separate mix blocks.
    const windows = ranges.map(r=>({first:Math.round(r.start*rate), last:Math.round(r.end*rate)}));
    if (windows.some(r => !Number.isSafeInteger(r.first) || !Number.isSafeInteger(r.last) || r.last <= r.first)) unsupported('A kept part is shorter than one audio sample.');
    const videoFrames = windows.reduce((n,r)=>n+r.last-r.first,0);
    if (!Number.isSafeInteger(videoFrames) || videoFrames <= 0) unsupported('Invalid retained duration.');
    const videoDuration = videoFrames / rate;
    const durationPlan = core.individualAudioDurationPlan(videoDuration, project.clips.filter(c=>!c.isEnhancedOriginal), project.extendVideo === true);
    if (durationPlan.invalidClips) unsupported('An audio clip has invalid timing.');
    let usedInput=0, usedPcm=0;
    async function read(file, label, declaredDuration, role) {
      checkCancelled(options.isCancelled);
      if (!file || typeof file.arrayBuffer !== 'function' || !Number.isFinite(file.size) || file.size <= 0) unsupported(label + ' must be reconnected.');
      usedInput += file.size;
      if (usedInput > maxInput) unsupported('Source files exceed the offline memory limit.');
      const estimate = Number(declaredDuration) * rate * 2 * 4;
      if (!Number.isFinite(estimate) || estimate <= 0 || usedPcm + estimate > maxDecoded) unsupported('Decoded audio may exceed the offline memory limit.');
      let buf;
      try { buf = await decode(file, rate, {role}); }
      catch (e) { checkCancelled(options.isCancelled); unsupported(label + ' could not be decoded offline.'); }
      checkCancelled(options.isCancelled);
      if (!buf || buf.sampleRate !== rate || !Number.isSafeInteger(buf.length) || buf.length <= 0 ||
          !Number.isInteger(buf.numberOfChannels) || buf.numberOfChannels < 1 || buf.numberOfChannels > 2 || typeof buf.getChannelData !== 'function') unsupported(label + ' has an unsupported channel layout or sample rate.');
      usedPcm += buf.length * buf.numberOfChannels * 4;
      if (usedPcm > maxDecoded) unsupported('Decoded audio exceeds the offline memory limit.');
      const channels=[];
      for(let c=0;c<buf.numberOfChannels;c++) {
        const channel=buf.getChannelData(c);
        if (!(channel instanceof Float32Array) || channel.length !== buf.length) unsupported(label + ' has invalid decoded audio.');
        channels.push(channel);
      }
      return {channels,length:buf.length};
    }
    const tracks=[], trackGroups=[];
    if (options.hasOriginalAudio && !original.muted) {
      const audio=await read(project.videoFile,'Original audio',project.duration,'original');
      let cursor=0;
      const originalIndexes=[];
      for(const w of windows) {
        // A video may legitimately outlast its own audio track. No invented
        // samples are added; natural absence remains absent in the mix.
        const from=Math.min(w.first,audio.length),to=Math.min(w.last,audio.length), count=to-from;
        if (count>0) {
          originalIndexes.push(tracks.length);
          tracks.push({channels:audio.channels,sampleRate:rate,start:cursor/rate,trimStart:from/rate,trimEnd:(audio.length-to)/rate,
            gain:Math.min(1,Math.max(0,finite(original.volume,100)/100)),fadeIn:finite(original.fadeIn),fadeOut:finite(original.fadeOut),fadeOffset:cursor/rate,fadeLength:videoDuration,
            silenceIntervals:core.replacementIntervals(project.clips,'original',videoDuration,project.extendVideo === true)});
        }
        cursor += w.last-w.first;
      }
      if (originalIndexes.length) trackGroups.push({role:'original',indexes:originalIndexes});
    }
    for (const clip of project.clips) {
      checkCancelled(options.isCancelled);
      if (clip.muted) continue;
      const audio=await read(clip.file,'Audio clip',clip.duration,'overlay');
      const start=Math.round(Number(clip.startTime)*rate), cutStart=Math.round(finite(clip.trimStart)*rate);
      const declaredEnd=Math.round((Number(clip.duration)-finite(clip.trimEnd))*rate);
      // A compressed file's metadata can round by a few milliseconds. Reject
      // material discrepancies instead of quietly inventing or losing sound.
      if (declaredEnd > audio.length + Math.round(rate*.05) || declaredEnd < cutStart || cutStart > audio.length) unsupported('Decoded audio does not match the clip timing.');
      const cutEnd=Math.min(audio.length,declaredEnd), frames=cutEnd-cutStart;
      if (!frames) continue;
      const auto=project.musicAutoFade;
      const stopAt=core.clipExtendsVideo(clip,project.extendVideo === true) ? durationPlan.outputDuration : videoDuration;
      const automation=clip.type==='music' && auto?.enabled === true
        ? automationForMusic(start/rate,frames/rate,stopAt,finite(auto.duration),rate) : [];
      const index=tracks.length;
      tracks.push({channels:audio.channels,sampleRate:rate,start:start/rate,trimStart:cutStart/rate,trimEnd:(audio.length-cutEnd)/rate,
        gain:Math.max(0,finite(clip.volume,100)/100),fadeIn:finite(clip.fadeIn),fadeOut:finite(clip.fadeOut),automation,stopAt,
        silenceIntervals:core.replacementIntervals(project.clips,clip.id,videoDuration,project.extendVideo === true)});
      trackGroups.push({role:'overlay',clipId:typeof clip.id==='string'?clip.id:null,clipType:typeof clip.type==='string'?clip.type:null,indexes:[index]});
    }
    checkCancelled(options.isCancelled);
    // Group metadata is informational only; the current mixer and export do
    // not apply any new effects. Original retained windows share one group,
    // while each overlay remains independently identifiable.
    return {plan:mixer.makeMixPlan({sampleRate:rate,duration:durationPlan.outputDuration,tracks}),trackGroups,videoDuration,durationPlan,usedInputBytes:usedInput,usedPcmBytes:usedPcm};
  }
  // This context is offline: it decodes bytes without creating a live output
  // graph or routing project sound to the Android audio device.
  function makeDecoder(rate) {
    const Context=root.OfflineAudioContext || root.webkitOfflineAudioContext;
    if (!Context) throw new UnsupportedProject('Offline audio decoding is unavailable.');
    const context=new Context(2,1,rate);
    return async file => context.decodeAudioData(await file.arrayBuffer());
  }
  const api={prepareProject,makeDecoder,UnsupportedProject};
  if (typeof module !== 'undefined' && module.exports) module.exports=api;
  else root.VoiceCutOfflineProjectAudio=api;
})(globalThis);
