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
  // Pitch-preserving waveform overlap-add. Search around the expected source
  // position and align the incoming grain to the previous stereo grain.
  function stretch(channels, first, last, frames, rate, speed, cancelled) {
    const out=channels.map(()=>new Float32Array(frames));
    const hop=Math.max(1,Math.round(rate*.02)), search=Math.round(rate*.008);
    if(last-first<2*hop || frames<hop) {
      for(let i=0;i<frames;i++) for(let c=0;c<out.length;c++) {
        const pos=Math.min(last-1,first+i*speed), a=Math.floor(pos);
        out[c][i]=channels[c][a]+(channels[c][Math.min(a+1,last-1)]-channels[c][a])*(pos-a);
      }
      return out;
    }
    let pos=first;
    for(let off=0;off<frames;off+=hop) {
      checkCancelled(cancelled);
      const count=Math.min(hop,frames-off);
      const expected=Math.min(last-hop,first+Math.round(off*speed));
      let next=expected;
      if(off && search) {
        let best=-Infinity;
        for(let candidate=Math.max(first,expected-search);candidate<=Math.min(last-count,expected+search);candidate+=8) {
          let dot=0,aa=0,bb=0;
          for(let c=0;c<out.length;c++) for(let i=0;i<count;i+=8) {
            const a=channels[c][Math.min(last-1,pos+hop+i)], b=channels[c][candidate+i];
            dot+=a*b; aa+=a*a; bb+=b*b;
          }
          const score=dot/Math.sqrt(aa*bb+1e-12)-.025*Math.abs(candidate-expected)/search;
          if(score>best){best=score;next=candidate;}
        }
      }
      for(let c=0;c<out.length;c++) for(let i=0;i<count;i++) {
        const mix=off ? i/hop : 1;
        out[c][off+i]=channels[c][next+i]*mix+channels[c][Math.min(last-1,pos+hop+i)]*(1-mix);
      }
      pos=next;
    }
    return out;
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
    const globalSpeed = project.playbackSpeed ?? 1;
    const speeds = core.speedRangesOf(project);
    if (![globalSpeed, ...speeds.map(s=>s.rate*globalSpeed)].every(x=>Number.isFinite(x) && x>=.0625 && x<=16)) unsupported('Playback speed is outside the supported range.');
    if ((project.freezes || []).length) unsupported('Freeze edits need offline timeline mapping.');
    if (project.ducking?.enabled) unsupported('Voice ducking needs offline speech analysis.');
    const allowNormalize = options.allowNormalize === true;
    if (project.exportNormalize === true && !allowNormalize) unsupported('Normalization needs offline mastering.');
    const reverbEngine = options.reverb || root.VoiceCutReverb || null;
    const isChainActive = (r) => Boolean(r && (r.enabled === true || r.compressorEnabled === true || r.deEsserEnabled === true));
    const original = project.originalAudio || {};
    const scoped = (project.clipAudioRanges || []).slice(-50);
    if (scoped.some(r=>isChainActive(r?.reverb)) && !reverbEngine) unsupported('Clip reverb engine is unavailable.');
    if (original.noiseReduction && original.noiseReduction !== 'off') unsupported('Original audio noise reduction needs offline effects.');
    const enhancedClips = project.clips.filter(c => c && c.isEnhancedOriginal);
    const enhancedOriginalClip = original.enhanced === true ? enhancedClips.find(c => c.file && (!c.noiseReduction || c.noiseReduction === 'off')) : null;
    if (original.enhanced === true && (!enhancedOriginalClip || enhancedClips.length > 1)) unsupported('Original audio processing needs offline effects.');
    if (isChainActive(original.reverb) && !reverbEngine) unsupported('Grand Hall Vocal chain engine is unavailable for offline export.');
    for (const clip of project.clips) {
      if (!clip) unsupported('Invalid audio clip.');
      if (clip.isEnhancedOriginal) {
        if (!enhancedOriginalClip || clip !== enhancedOriginalClip) unsupported('Audio clip processing needs offline effects.');
        continue;
      }
      if (clip.noiseReduction && clip.noiseReduction !== 'off') unsupported('Audio clip processing needs offline effects.');
      if (clip.type === 'voiceover' && isChainActive(clip.reverb) && !reverbEngine) unsupported('Grand Hall Vocal chain engine is unavailable for offline export.');
    }
    const ranges = core.ranges(project);
    // Round each retained boundary once on the sample grid, so cut positions
    // and fades do not drift across many separate mix blocks.
    let elapsed=0;
    const windows=ranges.flatMap(r=>{
      const points=[r.start,...new Set([...speeds,...scoped.filter(Boolean)].flatMap(s=>[s.start,s.end]).filter(t=>t>r.start && t<r.end)),r.end].sort((a,b)=>a-b);
      return points.slice(1).map((end,i)=>{
        const start=points[i], speed=globalSpeed*core.speedAt(project,(start+end)/2);
        const cursor=Math.round(elapsed*rate);
        elapsed+=(end-start)/speed;
        return {first:Math.round(start*rate),last:Math.round(end*rate),speed,cursor,effect:core.clipAudioAt(project,(start+end)/2),frames:Math.round(elapsed*rate)-cursor};
      });
    });
    const videoFrames=Math.round(elapsed*rate);
    if (!Number.isSafeInteger(videoFrames) || videoFrames <= 0) unsupported('Invalid retained duration.');
    const videoDuration = videoFrames / rate;
    const durationPlan = core.individualAudioDurationPlan(videoDuration, project.clips.filter(c=>!c.isEnhancedOriginal), project.extendVideo === true);
    if (durationPlan.invalidClips) unsupported('An audio clip has invalid timing.');
    const streamMix=options.streamMix === true;
    const outputFrames=Math.round(durationPlan.outputDuration*rate);
    if(!Number.isSafeInteger(outputFrames) || outputFrames<=0) unsupported('Invalid output audio duration.');
    const outputBytes=streamMix ? outputFrames*2*4 : 0;
    if(streamMix && outputBytes > maxDecoded) unsupported('Output audio exceeds the offline memory limit.');
    let outLeft=null, outRight=null;
    if(streamMix) { outLeft=new Float32Array(outputFrames); outRight=new Float32Array(outputFrames); }
    let usedInput=0, usedPcm=outputBytes, trackCount=0;
    function accumulateTrack(singlePlan) {
      const sTrack=singlePlan.tracks[0];
      if(!sTrack || sTrack.muted || !sTrack.frames || !sTrack.gain) return;
      const total=singlePlan.length;
      const begin=Math.max(0,Math.min(total,sTrack.start));
      const end=Math.max(begin,Math.min(total,sTrack.start+sTrack.frames,sTrack.stopAt));
      const CHUNK=65536;
      for(let off=begin; off<end; off+=CHUNK) {
        const count=Math.min(CHUNK,end-off);
        const block=mixer.renderBlock(singlePlan,off,count);
        const bl=block.left, br=block.right;
        for(let i=0;i<count;i++) { outLeft[off+i]+=bl[i]; outRight[off+i]+=br[i]; }
      }
    }
    async function read(file, label, declaredDuration, role) {
      checkCancelled(options.isCancelled);
      if (!file || typeof file.arrayBuffer !== 'function' || !Number.isFinite(file.size) || file.size <= 0) unsupported(label + ' must be reconnected.');
      if (streamMix) {
        if (file.size > maxInput) unsupported(label + ' exceeds the offline input file size limit.');
        if (file.size > usedInput) usedInput = file.size;
      } else {
        usedInput += file.size;
        if (usedInput > maxInput) unsupported('Source files exceed the offline memory limit.');
      }
      const estimate = Number(declaredDuration) * rate * 2 * 4;
      const basePcm = streamMix ? outputBytes : usedPcm;
      if (!Number.isFinite(estimate) || estimate <= 0 || basePcm + estimate > maxDecoded) unsupported('Decoded audio may exceed the offline memory limit.');
      const maxPcmBytes = Math.max(1, maxDecoded - basePcm);
      let buf;
      try { buf = await decode(file, rate, {role, maxPcmBytes, maxInputBytes: maxInput}); }
      catch (e) {
        checkCancelled(options.isCancelled);
        const detail = e && e.message ? ' (' + e.message + ')' : '';
        unsupported(label + ' could not be decoded offline.' + detail);
      }
      checkCancelled(options.isCancelled);
      if (!buf || buf.sampleRate !== rate || !Number.isSafeInteger(buf.length) || buf.length <= 0 ||
          !Number.isInteger(buf.numberOfChannels) || buf.numberOfChannels < 1 || buf.numberOfChannels > 2 || typeof buf.getChannelData !== 'function') unsupported(label + ' has an unsupported channel layout or sample rate.');
      const pcmBytes = buf.length * buf.numberOfChannels * 4;
      if (streamMix) {
        if (outputBytes + pcmBytes > maxDecoded) unsupported('Decoded audio exceeds the offline memory limit.');
        if (outputBytes + pcmBytes > usedPcm) usedPcm = outputBytes + pcmBytes;
      } else {
        usedPcm += pcmBytes;
        if (usedPcm > maxDecoded) unsupported('Decoded audio exceeds the offline memory limit.');
      }
      const channels=[];
      for(let c=0;c<buf.numberOfChannels;c++) {
        const channel=buf.getChannelData(c);
        if (!(channel instanceof Float32Array) || channel.length !== buf.length) unsupported(label + ' has invalid decoded audio.');
        channels.push(channel);
      }
      return {channels,length:buf.length};
    }
    const tracks=[], trackGroups=[];
    const effectiveOriginalMuted = enhancedOriginalClip
      ? (original.enhancedMuted === true || enhancedOriginalClip.muted === true)
      : (original.muted === true);
    if ((options.hasOriginalAudio || enhancedOriginalClip) && !effectiveOriginalMuted) {
      const sourceFile = enhancedOriginalClip ? enhancedOriginalClip.file : project.videoFile;
      const sourceRole = enhancedOriginalClip ? 'overlay' : 'original';
      const sourceLabel = enhancedOriginalClip ? 'Processed original audio' : 'Original audio';
      const audio=await read(sourceFile, sourceLabel, enhancedOriginalClip ? (enhancedOriginalClip.duration || project.duration) : project.duration, sourceRole);
      const origReverb = isChainActive(original.reverb) ? original.reverb : (enhancedOriginalClip && isChainActive(enhancedOriginalClip.reverb) ? enhancedOriginalClip.reverb : null);
      const origChannels = origReverb && !scoped.length
        ? reverbEngine.applyStereo(audio.channels, rate, origReverb).channels
        : audio.channels;
      const origGainVal = enhancedOriginalClip && original.enhancedUsesOriginalVolume !== true
        ? Math.min(1, Math.max(0, finite(enhancedOriginalClip.volume, 100) / 100))
        : Math.min(1, Math.max(0, finite(original.volume, 100) / 100));
      const origFadeIn = enhancedOriginalClip && original.enhancedUsesOriginalFades !== true
        ? finite(enhancedOriginalClip.fadeIn)
        : finite(original.fadeIn);
      const origFadeOut = enhancedOriginalClip && original.enhancedUsesOriginalFades !== true
        ? finite(enhancedOriginalClip.fadeOut)
        : finite(original.fadeOut);
      const originalIndexes=[];
      for(const [index,w] of windows.entries()) {
        // A video may legitimately outlast its own audio track. No invented
        // samples are added; natural absence remains absent in the mix.
        const from=Math.min(w.first,audio.length),to=Math.min(w.last,audio.length), count=to-from;
        if (count>0 && w.frames>0) {
          const cursor=w.cursor;
          let channels=origChannels, trimStart=from, trimEnd=audio.length-to;
          const effect=enhancedOriginalClip ? null : w.effect;
          const reverb=effect && Object.hasOwn(effect,'reverb') ? effect.reverb : origReverb;
          if(scoped.length && isChainActive(reverb)) {
            const bytes=count*8;
            if(usedPcm+bytes*5>maxDecoded) unsupported('Clip reverb exceeds the offline memory limit.');
            channels=reverbEngine.applyStereo(audio.channels.map(c=>c.subarray(from,to)),rate,reverb).channels;
            trimStart=trimEnd=0;
            if(!streamMix) usedPcm+=bytes;
          }
          if(w.speed!==1) {
            const frames=Math.min(w.frames,Math.round(count/w.speed));
            if(!frames) continue;
            const bytes=frames*channels.length*4;
            if(usedPcm+bytes>maxDecoded) unsupported('Time-stretched audio exceeds the offline memory limit.');
            channels=stretch(channels,trimStart,channels[0].length-trimEnd,frames,rate,w.speed,options.isCancelled);
            if(!streamMix) usedPcm+=bytes;
            trimStart=trimEnd=0;
          }
          originalIndexes.push(trackCount++);
          const joins=(a,b)=>a && b && a.last===b.first && a.speed===1 && b.speed===1 && a.effect===b.effect;
          const edgeIn=from>0 && !joins(windows[index-1],w) ? .005 : 0;
          const edgeOut=(to<audio.length || !!windows[index+1]) && !joins(w,windows[index+1]) ? .005 : 0;
          const track={channels,sampleRate:rate,start:cursor/rate,edgeIn,edgeOut,trimStart:trimStart/rate,trimEnd:trimEnd/rate,
            gain:effect?.volume == null ? origGainVal : Math.min(1,Math.max(0,effect.volume/100)),fadeIn:origFadeIn,fadeOut:origFadeOut,fadeOffset:cursor/rate,fadeLength:videoDuration,
            silenceIntervals:core.replacementIntervals(project.clips,'original',videoDuration,project.extendVideo === true)};
          if (streamMix) accumulateTrack(mixer.makeMixPlan({sampleRate:rate,duration:durationPlan.outputDuration,tracks:[track]}));
          else tracks.push(track);
        }

      }
      if (originalIndexes.length) trackGroups.push({role:'original',indexes:originalIndexes});
    }
    for (const clip of project.clips) {
      checkCancelled(options.isCancelled);
      if (clip.isEnhancedOriginal) continue;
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
      const index=trackCount++;
      const clipChannels = (clip.type === 'voiceover' && isChainActive(clip.reverb))
        ? reverbEngine.applyStereo(audio.channels, rate, clip.reverb).channels
        : audio.channels;
      const track={channels:clipChannels,sampleRate:rate,start:start/rate,trimStart:cutStart/rate,trimEnd:(audio.length-cutEnd)/rate,
        gain:Math.max(0,finite(clip.volume,100)/100),fadeIn:finite(clip.fadeIn),fadeOut:finite(clip.fadeOut),automation,stopAt,
        silenceIntervals:core.replacementIntervals(project.clips,clip.id,videoDuration,project.extendVideo === true)};
      if (streamMix) accumulateTrack(mixer.makeMixPlan({sampleRate:rate,duration:durationPlan.outputDuration,tracks:[track]}));
      else tracks.push(track);
      trackGroups.push({role:'overlay',clipId:typeof clip.id==='string'?clip.id:null,clipType:typeof clip.type==='string'?clip.type:null,indexes:[index]});
    }
    checkCancelled(options.isCancelled);
    // Group metadata is informational only; original retained windows share
    // one group while each overlay remains independently identifiable.
    const planTracks=streamMix ? [{channels:[outLeft,outRight],sampleRate:rate,start:0,trimStart:0,trimEnd:0,gain:1,fadeIn:0,fadeOut:0}] : tracks;
    const masterGain = allowNormalize && project.exportNormalize === true ? 1.5 : 1;
    const softLimit = options.softLimit === true;
    return {plan:mixer.makeMixPlan({sampleRate:rate,duration:durationPlan.outputDuration,tracks:planTracks,masterGain,softLimit,panPoints:original.exportPanPoints,panStart:original.exportPanStart/100,panEnd:original.exportPanEnd/100}),trackGroups,videoDuration,durationPlan,usedInputBytes:usedInput,usedPcmBytes:usedPcm};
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
