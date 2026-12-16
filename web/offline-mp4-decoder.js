/* Decode a narrow, checked AAC-in-MP4 subset onto the movie timeline without
 * a live audio device. Used only after the export path checks project edits. */
(function(root){
  'use strict';
  async function decode(file, outputRate, options={}) {
    const timeline=root.VoiceCutOfflineMp4Timeline, demux=root.VoiceCutMerge;
    if(!timeline || !demux || !root.AudioDecoder || !root.EncodedAudioChunk || !root.AudioBuffer || !root.OfflineAudioContext) throw Error('Offline MP4 decoding is unavailable.');
    const cancelled=()=>{if(options.isCancelled?.()){const e=Error('Export cancelled.');e.cancelled=true;throw e;}};
    cancelled();
    const maxInput=Number.isFinite(options.maxInputBytes)&&options.maxInputBytes>0?options.maxInputBytes:192*1024*1024;
    if(!file || typeof file.arrayBuffer!=='function' || file.size<=0 || file.size>maxInput) throw Error('Unsupported offline audio file size.');
    const bytes=new Uint8Array(await file.arrayBuffer());cancelled();
    const edit=timeline.inspect(bytes,{requireSampleTable:true}), parsed=demux.demuxMp4(bytes), track=parsed.audio;
    if(!track || track.codec!=='mp4a.40.2' || !track.asc || track.samples.length!==edit.sampleCount || ![1,2].includes(track.channels) ||
       !Number.isSafeInteger(track.sampleRate) || track.sampleRate<8000 || track.sampleRate>96000 || track.timescale!==edit.mediaScale) throw Error('This MP4 audio codec or timing is not supported offline.');
    const supported=await root.AudioDecoder.isConfigSupported({codec:track.codec,sampleRate:track.sampleRate,numberOfChannels:track.channels,description:track.asc});
    if(!supported.supported) throw Error('This browser cannot decode the MP4 audio offline.');
    const windowFrames=timeline.sampleWindow(edit,track.sampleRate);
    if(windowFrames.movieEnd*track.channels*4>options.maxPcmBytes || windowFrames.movieEnd<1) throw Error('This audio is too large to decode offline.');
    const out=new root.AudioBuffer({length:windowFrames.movieEnd,numberOfChannels:track.channels,sampleRate:track.sampleRate});
    const channels=Array.from({length:track.channels},(_,i)=>out.getChannelData(i));
    let lastEnd=null,covered=windowFrames.movieStart,failure=null;
    const decoder=new root.AudioDecoder({
      output(data){
        try {
          if(data.sampleRate!==track.sampleRate || data.numberOfChannels!==track.channels) throw Error('Decoded audio format changed.');
          const start=Math.round(data.timestamp*track.sampleRate/1e6),frames=data.numberOfFrames;
          if(lastEnd!==null && start!==lastEnd) throw Error('Decoded audio timestamps are not contiguous.');
          lastEnd=start+frames;
          const slice=timeline.mapBlock(edit,track.sampleRate,start,frames);
          if(slice){
            if(slice.movieStart!==covered) throw Error('Decoded audio has a missing or overlapping block.');
            for(let c=0;c<channels.length;c++){
              const raw=new Float32Array(frames);data.copyTo(raw,{planeIndex:c,format:'f32-planar'});
              channels[c].set(raw.subarray(slice.sourceOffset,slice.sourceOffset+slice.frames),slice.movieStart);
            }
            covered+=slice.frames;
          }
        } catch(e){failure=e;} finally {data.close();}
      },error(e){failure=e;}
    });
    try {
      decoder.configure({codec:track.codec,sampleRate:track.sampleRate,numberOfChannels:track.channels,description:track.asc});
      let previous=-1;
      for(let i=0;i<track.samples.length;i++){
        cancelled();if(failure)throw failure;
        const s=track.samples[i],next=track.samples[i+1];
        if(!Number.isSafeInteger(s.dts)||s.dts<=previous||s.cts!==s.dts || (i===0 && s.dts!==0)) throw Error('MP4 audio sample timestamps are unsupported.');
        previous=s.dts;
        decoder.decode(new root.EncodedAudioChunk({type:'key',timestamp:Math.round(s.dts*1e6/track.timescale),duration:next?Math.round((next.dts-s.dts)*1e6/track.timescale):undefined,data:bytes.subarray(s.off,s.off+s.size)}));
        if(decoder.decodeQueueSize>48) await decoder.flush();
      }
      await decoder.flush();cancelled();if(failure)throw failure;
      if(covered!==windowFrames.movieEnd) throw Error('The decoded audio ended before its edit timeline.');
    } finally {decoder.close();}
    if(track.sampleRate===outputRate) return out;
    const length=Math.round(out.length*outputRate/track.sampleRate);
    if(length*track.channels*4>options.maxPcmBytes) throw Error('Resampled audio exceeds the offline memory limit.');
    const context=new root.OfflineAudioContext(track.channels,length,outputRate),source=context.createBufferSource();
    source.buffer=out;source.connect(context.destination);source.start();
    const resampled=await context.startRendering();cancelled();return resampled;
  }
  root.VoiceCutOfflineMp4Decoder={decode};
})(globalThis);
