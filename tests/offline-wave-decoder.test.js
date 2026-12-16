const {test}=require('node:test');
const assert=require('node:assert/strict');
const {inspect}=require('../web/offline-wave-decoder');
function wave({channels=1,rate=48000,bits=16,tag=1,frames=10}={}) {
  const align=channels*bits/8, size=frames*align, b=Buffer.alloc(44+size);
  b.write('RIFF',0);b.writeUInt32LE(b.length-8,4);b.write('WAVEfmt ',8);b.writeUInt32LE(16,16);
  b.writeUInt16LE(tag,20);b.writeUInt16LE(channels,22);b.writeUInt32LE(rate,24);b.writeUInt32LE(rate*align,28);
  b.writeUInt16LE(align,32);b.writeUInt16LE(bits,34);b.write('data',36);b.writeUInt32LE(size,40);return b;
}
test('strict PCM and float WAVE inspection preserves sample-zero timing',()=>{
 for(const channels of [1,2])for(const bits of [8,16,24,32])assert.deepEqual(inspect(wave({channels,bits})),{channels,sampleRate:48000,frames:10});
 assert.deepEqual(inspect(wave({tag:3,bits:32,rate:44100})),{channels:1,sampleRate:44100,frames:10});
});
test('malformed, multichannel, compressed and non-WAVE inputs are rejected',()=>{
 for(const b of [wave({channels:3}),wave({tag:6}),wave({tag:3,bits:16}),wave({rate:4000}),wave().subarray(0,43)])assert.throws(()=>inspect(b));
 for(const corrupt of [b=>b.write('RF64',0),b=>b.writeUInt32LE(1,4),b=>b.writeUInt32LE(9999,40),b=>b.writeUInt16LE(99,32)]) {const b=wave();corrupt(b);assert.throws(()=>inspect(b));}
});

test('cancellation and PCM limit prevent WAVE decode',async()=>{
 const {decode}=require('../web/offline-wave-decoder');const b=wave(),file={size:b.length,arrayBuffer:async()=>b.buffer.slice(b.byteOffset,b.byteOffset+b.byteLength)};
 await assert.rejects(decode(file,48000,{maxPcmBytes:1000,isCancelled:()=>true}),e=>e.cancelled===true);
 await assert.rejects(decode(file,48000,{maxPcmBytes:10}),/memory limit/);
 await assert.rejects(decode(file,48000,{}),/unsupported/);
});
