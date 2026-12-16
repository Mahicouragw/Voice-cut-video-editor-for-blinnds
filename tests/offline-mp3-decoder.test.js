const {test}=require('node:test');
const assert=require('node:assert/strict');
const {inspect}=require('../web/offline-mp3-decoder');
function mp3() {
  // MPEG-1 layer III, 128kbps, 44100Hz, stereo; four 417-byte frames.
  const b=Buffer.alloc(417*4);for(let p=0;p<b.length;p+=417){b[p]=0xff;b[p+1]=0xfb;b[p+2]=0x90;b[p+3]=0;}return b;
}
test('verifies contiguous MP3 frames and optional ID3 tags',()=>{
  assert.deepEqual(inspect(mp3()),{channels:2,sampleRate:44100,frames:4,samples:4608});
  const header=Buffer.from([73,68,51,4,0,0,0,0,0,4,1,2,3,4]);
  const trailer=Buffer.alloc(128);trailer.write('TAG');
  assert.deepEqual(inspect(Buffer.concat([header,mp3(),trailer])),{channels:2,sampleRate:44100,frames:4,samples:4608});
});
test('rejects malformed or changing MP3 streams',()=>{
  for(const change of [b=>b[0]=0,b=>b[2]=0,b=>b[417+2]=0x94,b=>b[417+3]=0xc0,b=>b[417+1]=0xf9]) {
    const b=mp3();change(b);assert.throws(()=>inspect(b));
  }
  assert.throws(()=>inspect(mp3().subarray(0,mp3().length-1)));
  assert.throws(()=>inspect(Buffer.from([73,68,51,4,0,0,0,0,0,127])));
});

test('cancellation and PCM limit prevent MP3 decode',async()=>{
 const {decode}=require('../web/offline-mp3-decoder');const b=mp3(),file={size:b.length,arrayBuffer:async()=>b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength)};
 await assert.rejects(decode(file,48000,{maxPcmBytes:1e6,isCancelled:()=>true}),e=>e.cancelled===true);
 await assert.rejects(decode(file,48000,{maxPcmBytes:10}),/memory limit/);
 await assert.rejects(decode(file,48000,{}),/unsupported/);
});
