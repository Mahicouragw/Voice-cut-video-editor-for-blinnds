/* Strict uncompressed WAVE overlays have a sample-zero timeline: unlike MP4,
 * there is no edit list to lose when decodeAudioData decodes the file. Keep
 * unsupported containers and encodings on the existing export path. */
(function(root) {
  'use strict';
  function inspect(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length < 44) throw Error('Invalid WAVE file.');
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const four = p => String.fromCharCode(...bytes.subarray(p,p+4));
    if (four(0)!=='RIFF' || four(8)!=='WAVE' || v.getUint32(4,true)+8!==bytes.length) throw Error('Only complete RIFF WAVE files are supported.');
    let format=null, data=null, p=12;
    while (p < bytes.length) {
      if (p+8>bytes.length) throw Error('Truncated WAVE chunk.');
      const id=four(p), size=v.getUint32(p+4,true), from=p+8, end=from+size;
      if (end>bytes.length || end+(size%2)>bytes.length) throw Error('Invalid WAVE chunk length.');
      if (id==='fmt ') {
        if (format || size<16) throw Error('Invalid WAVE format.');
        format={tag:v.getUint16(from,true),channels:v.getUint16(from+2,true),rate:v.getUint32(from+4,true),
          byteRate:v.getUint32(from+8,true),align:v.getUint16(from+12,true),bits:v.getUint16(from+14,true)};
      } else if (id==='data') {
        if (data) throw Error('Multiple WAVE data chunks are unsupported.');
        data={size};
      } else if (id==='LIST' && size>=4 && four(from)==='wavl') {
        throw Error('WAVE playlist timelines are unsupported.');
      }
      p=end+(size%2);
    }
    if (!format || !data || ![1,2].includes(format.channels) || format.rate<8000 || format.rate>96000 ||
        !((format.tag===1 && [8,16,24,32].includes(format.bits)) || (format.tag===3 && format.bits===32)) ||
        format.align!==format.channels*format.bits/8 || format.byteRate!==format.rate*format.align ||
        data.size===0 || data.size%format.align!==0) throw Error('This WAVE encoding is unsupported.');
    return {channels:format.channels, sampleRate:format.rate, frames:data.size/format.align};
  }
  async function decode(file, outputRate, options={}) {
    const cancelled=()=>{if(options.isCancelled?.()){const e=Error('Export cancelled.');e.cancelled=true;throw e;}};
    cancelled();
    if(!file || typeof file.arrayBuffer!=='function' || file.size<=0 || file.size>192*1024*1024 ||
        !Number.isSafeInteger(outputRate) || outputRate<8000 || outputRate>96000 || !Number.isFinite(options.maxPcmBytes) || options.maxPcmBytes<=0) throw Error('WAVE file or output rate is unsupported.');
    const bytes=await file.arrayBuffer();cancelled();
    const info=inspect(new Uint8Array(bytes));
    const expected=Math.round(info.frames*outputRate/info.sampleRate);
    if (expected<1 || expected*info.channels*4>options.maxPcmBytes) throw Error('Decoded WAVE exceeds the offline memory limit.');
    const Context=root.OfflineAudioContext || root.webkitOfflineAudioContext;
    if(!Context) throw Error('Offline WAVE decoding is unavailable.');
    const context=new Context(info.channels,1,outputRate);
    const result=await context.decodeAudioData(bytes);cancelled();
    if(result.sampleRate!==outputRate || result.numberOfChannels!==info.channels || Math.abs(result.length-expected)>2)
      throw Error('WAVE decoded length or channel layout did not match its header.');
    return result;
  }
  const api={inspect,decode};
  if(typeof module!=='undefined' && module.exports) module.exports=api;
  else root.VoiceCutOfflineWaveDecoder=api;
})(globalThis);
