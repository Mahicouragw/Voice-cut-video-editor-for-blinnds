const {test}=require('node:test');
const assert=require('node:assert/strict');
const {process:assemble}=require('../web/cleanup-chunks');
class BufferLike {
  constructor(channels,length,sampleRate){this.numberOfChannels=channels;this.length=length;this.sampleRate=sampleRate;this.data=Array.from({length:channels},()=>new Float32Array(length));}
  getChannelData(c){return this.data[c];}
}
const createBuffer=(ch,len,sr)=>new BufferLike(ch,len,sr);
function makeInput(ch,len,sr){const b=createBuffer(ch,len,sr);for(let c=0;c<ch;c++)for(let i=0;i<len;i++)b.data[c][i]=.2*Math.sin(2*Math.PI*(211+c*70)*i/sr)+.03;return b;}
test('chunked assembly preserves every input sample and the original buffer',async()=>{
  for(const rate of [16000,44100,48000])for(const ch of [1,2]){
    const input=makeInput(ch,rate*3+19,rate),before=input.data.map(d=>d.slice());
    const result=await assemble(input,{boundaries:[0,rate,rate*2+3,input.length],createBuffer,processChunk:async b=>b});
    assert.notEqual(result,input);
    for(let c=0;c<ch;c++){assert.deepEqual(input.data[c],before[c]);
      for(let i=0;i<input.length;i++)assert.ok(Math.abs(result.data[c][i]-before[c][i])<1e-7,`sample ${i}, rate ${rate}, channel ${c}`);}
  }
});
test('overlap smoothly blends independently processed chunks without adding a hole',async()=>{
  const input=createBuffer(1,3000,1000);input.data[0].fill(1);
  const result=await assemble(input,{boundaries:[0,1000,2000,3000],createBuffer,overlapSeconds:.1,
    processChunk:async (b,i)=>{b.data[0].fill(i===1?.5:1);return b;}});
  const d=result.data[0];assert.equal(d.length,input.length);
  for(let i=0;i<d.length;i++)assert.ok(d[i]>=.5 && d[i]<=1,`missing or duplicated sample ${i}`);
  for(let i=901;i<1100;i++)assert.ok(Math.abs(d[i]-d[i-1])<.003,'no jump at first boundary');
  for(let i=1901;i<2100;i++)assert.ok(Math.abs(d[i]-d[i-1])<.003,'no jump at second boundary');
  assert.ok(input.data[0].every(x=>x===1),'source must not be overwritten');
});
test('short endings, cancellation, and malformed processing never corrupt original audio',async()=>{
  const input=makeInput(2,101,100),before=input.data.map(d=>d.slice());
  const opts={boundaries:[0,49,100,101],createBuffer,processChunk:async b=>b};
  const out=await assemble(input,opts);assert.deepEqual(out.data,before);
  await assert.rejects(()=>assemble(input,{...opts,isCancelled:()=>true}),/Cancelled/);
  await assert.rejects(()=>assemble(input,{...opts,processChunk:async b=>createBuffer(2,b.length-1,b.sampleRate)}),/mismatched/);
  await assert.rejects(()=>assemble(input,{...opts,boundaries:[0,49,49,101]}),/boundaries/);
  assert.deepEqual(input.data,before);
});

test('a tiny final part does not disable the earlier crossfade',async()=>{
  const input=createBuffer(1,2001,1000);input.data[0].fill(1);
  const out=await assemble(input,{boundaries:[0,1000,2000,2001],createBuffer,overlapSeconds:.1,
    processChunk:async (b,i)=>{b.data[0].fill(i===0?1:.5);return b;}});
  assert.ok(out.data[0][999]>.5 && out.data[0][1000]>.5,'first boundary still blends');
  assert.ok(Math.abs(out.data[0][1000]-out.data[0][999])<.003,'no abrupt join');
});
