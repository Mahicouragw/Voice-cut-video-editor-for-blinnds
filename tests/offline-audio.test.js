const {test} = require('node:test');
const assert = require('node:assert/strict');
const {makeMixPlan, renderBlock} = require('../web/offline-audio');
const track = (values, extra = {}) => ({channels:[Float32Array.from(values)], sampleRate:4, start:0, ...extra});
const plan = (tracks, duration = 3) => makeMixPlan({sampleRate:4,duration,tracks});
const near = (actual, expected) => { assert.equal(actual.length,expected.length); actual.forEach((v,i)=>assert.ok(Math.abs(v-expected[i])<1e-6,`sample ${i}: ${v} != ${expected[i]}`)); };

test('mixes independent tracks at configured levels and positions without attenuation',()=>{
  const p=plan([track([1,1,1,1,1,1,1,1],{gain:0.5}),track([1,1,1,1],{start:1,gain:0.25})]);
  const {left,right}=renderBlock(p,0,12);
  near(left,[.5,.5,.5,.5,.75,.75,.75,.75,0,0,0,0]);
  near(right,left);
});
test('trimmed stereo, fade envelopes, mute and held-video audio tail',()=>{
  const p=plan([
    {channels:[Float32Array.from([9,1,1,1,1,9]),Float32Array.from([9,2,2,2,2,9])],sampleRate:4,start:2,trimStart:.25,trimEnd:.25,fadeIn:.5,fadeOut:.5},
    track([1,1,1,1],{start:2,muted:true})
  ]);
  const {left,right}=renderBlock(p,8,4);
  near(left,[0,.5,1,.5]); near(right,[0,1,2,1]);
});
test('blocks are sample-exact, independent of partition or order of requests',()=>{
  const p=plan([track([.2,.4,.6,.8,1,1,1,1],{start:.25,fadeOut:.5}),track([.1,.2,.3,.4],{start:1})]);
  const all=renderBlock(p,0,p.length);
  const blocks=[renderBlock(p,7,5),renderBlock(p,0,3),renderBlock(p,3,4)];
  const joined=Float32Array.from([...blocks[1].left,...blocks[2].left,...blocks[0].left]);
  near(joined,all.left);
});
test('does not silently drop unsupported processing, channels or sample rates',()=>{
  assert.throws(()=>plan([track([1],{effectsPending:true})]),/effects/);
  assert.throws(()=>plan([track([1],{playbackRate:2})]),/speed/);
  assert.throws(()=>plan([track([1],{sampleRate:8})]),/sample rates/);
  assert.throws(()=>plan([track([1],{channels:[new Float32Array(1),new Float32Array(2)]})]),/equally sized/);
  assert.throws(()=>plan([track([1],{trimStart:1})]),/trim/);
  assert.throws(()=>renderBlock(plan([]),11,2),/block/);
});

test('overlapping fades follow the quieter envelope, matching preview',()=>{
  const p=plan([track([1,1,1,1],{fadeIn:1,fadeOut:1})]);
  near(renderBlock(p,0,4).left,[0,.25,.5,.25]);
});

test('precomputed automation is sample-accurate and independent of block boundaries',()=>{
  const p=plan([track([1,1,1,1,1,1,1,1],{gain:.5,automation:[{time:.25,value:1},{time:1.25,value:0}]})]);
  near(renderBlock(p,0,8).left,[.5,.5,.375,.25,.125,0,0,0]);
  near(renderBlock(p,3,4).left,[.25,.125,0,0]);
  assert.throws(()=>plan([track([1],{automation:[{time:1,value:1},{time:1,value:0}]})]),/ordered/);
});

test('a fade continues across two kept original-audio segments',()=>{
  const original=Float32Array.from([1,1,1,1,9,9,9,9,1,1,1,1]);
  const p=plan([
    {channels:[original],sampleRate:4,start:0,trimStart:0,trimEnd:2,fadeIn:2,fadeOffset:0,fadeLength:2},
    {channels:[original],sampleRate:4,start:1,trimStart:2,trimEnd:0,fadeIn:2,fadeOffset:1,fadeLength:2}
  ],2);
  near(renderBlock(p,0,8).left,[0,.125,.25,.375,.5,.625,.75,.875]);
});
