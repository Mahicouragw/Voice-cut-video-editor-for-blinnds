/* Narrow MPEG Layer III overlay decoder. MP3 has no MP4 edit list, but may
 * carry encoder delay/padding; browser decoding handles that metadata. Reject
 * malformed, changing or ambiguous frame sequences rather than guessing. */
(function(root) {
  'use strict';
  function inspect(b) {
    if (!(b instanceof Uint8Array) || b.length<4) throw Error('Invalid MP3 file.');
    let p=0;
    if (b[0]===73 && b[1]===68 && b[2]===51) {
      if (b.length<10 || b[3]<2 || b[3]>4 || b[4]===255 || (b[6]|b[7]|b[8]|b[9])&128) throw Error('Invalid ID3 header.');
      const size=(b[6]<<21)|(b[7]<<14)|(b[8]<<7)|b[9];
      if (b[3]===4 && (b[5]&0x10)) p=20+size; else p=10+size;
      if(p>b.length)throw Error('Truncated ID3 tag.');
    }
    let end=b.length;
    if(end-p>=128 && b[end-128]===84 && b[end-127]===65 && b[end-126]===71)end-=128;
    let sampleRate=0, channels=0, frames=0, samples=0;
    const rates=[44100,48000,32000], high=[0,32,40,48,56,64,80,96,112,128,160,192,224,256,320], low=[0,8,16,24,32,40,48,56,64,80,96,112,128,144,160];
    while(p<end) {
      if(p+4>end || b[p]!==255 || (b[p+1]&0xe0)!==0xe0)throw Error('MP3 frames are not contiguous.');
      const version=(b[p+1]>>3)&3, layer=(b[p+1]>>1)&3, rateIndex=(b[p+2]>>2)&3, bitIndex=(b[p+2]>>4)&15;
      if(version===1 || layer!==1 || rateIndex===3 || bitIndex===0 || bitIndex===15)throw Error('Unsupported MP3 frame header.');
      const rate=rates[rateIndex]/(version===3?1:version===2?2:4), ch=(b[p+3]>>6)===3?1:2;
      if(rate<8000 || (sampleRate && (sampleRate!==rate || channels!==ch)))throw Error('MP3 format changes are unsupported.');
      const kbps=(version===3?high:low)[bitIndex], frameBytes=Math.floor((version===3?144000:72000)*kbps/rate)+((b[p+2]>>1)&1);
      if(frameBytes<4 || p+frameBytes>end)throw Error('Truncated MP3 frame.');
      sampleRate=rate;channels=ch;frames++;samples+=version===3?1152:576;p+=frameBytes;
    }
    if(frames<3)throw Error('MP3 file is too short to verify.');
    return {channels,sampleRate,frames,samples};
  }
  async function decode(file,outputRate,options={}) {
    const cancelled=()=>{if(options.isCancelled?.()){const e=Error('Export cancelled.');e.cancelled=true;throw e;}};
    cancelled();
    if(!file || typeof file.arrayBuffer!=='function' || file.size<=0 || file.size>192*1024*1024 ||
       !Number.isSafeInteger(outputRate) || outputRate<8000 || outputRate>96000 || !Number.isFinite(options.maxPcmBytes) || options.maxPcmBytes<=0)throw Error('MP3 file or output rate is unsupported.');
    const bytes=await file.arrayBuffer();cancelled();const info=inspect(new Uint8Array(bytes));
    const maxFrames=Math.ceil(info.samples*outputRate/info.sampleRate);
    if(maxFrames*info.channels*4>options.maxPcmBytes)throw Error('Decoded MP3 exceeds the offline memory limit.');
    const Context=root.OfflineAudioContext || root.webkitOfflineAudioContext;
    if(!Context)throw Error('Offline MP3 decoding is unavailable.');
    const context=new Context(info.channels,1,outputRate),result=await context.decodeAudioData(bytes);cancelled();
    const difference=maxFrames-result.length,margin=Math.ceil(3*1152*outputRate/info.sampleRate)+2;
    if(result.sampleRate!==outputRate || result.numberOfChannels!==info.channels || difference< -2 || difference>margin || !result.length)
      throw Error('Decoded MP3 length or channels do not match its frame stream.');
    return result;
  }
  const api={inspect,decode};
  if(typeof module!=='undefined' && module.exports)module.exports=api;
  else root.VoiceCutOfflineMp3Decoder=api;
})(globalThis);
