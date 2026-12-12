const {test}=require('node:test');
const assert=require('node:assert/strict');
const {audioDurationPlan}=require('../web/core');
const clip=(start,duration,extra={})=>({startTime:start,duration,trimStart:0,trimEnd:0,...extra});

test('audio ending before or exactly at video end needs no extension',()=>{
  for(const c of [clip(142,3),clip(147,3)]) {
    const p=audioDurationPlan(150,[c],true);
    assert.equal(p.hasOverflow,false); assert.equal(p.outputDuration,150); assert.equal(p.extension,0);
  }
});
test('the 2:29 three-second effect plans the original or extended end',()=>{
  const off=audioDurationPlan(150,[clip(149,3)],false);
  assert.equal(off.hasOverflow,true); assert.equal(off.outputDuration,150); assert.equal(off.extension,0);
  const on=audioDurationPlan(150,[clip(149,3)],true);
  assert.equal(on.lastAudioEnd,152); assert.equal(on.outputDuration,152); assert.equal(on.extension,2);
});
test('latest track and actual trims determine the plan regardless of type or mute state',()=>{
  const clips=[clip(149,7,{trimStart:1,trimEnd:2,type:'music'}),clip(148,8,{type:'sfx',muted:true}),clip(149,5,{trimEnd:1,type:'voiceover'})];
  const plan=audioDurationPlan(150,clips,true);
  assert.equal(plan.hasOverflow,true); assert.equal(plan.outputDuration,156); assert.equal(plan.extension,6);
});
test('fully trimmed clips do not extend and invalid clips are reported',()=>{
  const plan=audioDurationPlan(150,[clip(151,3,{trimStart:1,trimEnd:2}),clip(149,5,{trimEnd:8}),clip(NaN,3)],true);
  assert.equal(plan.hasOverflow,false); assert.equal(plan.outputDuration,150); assert.equal(plan.invalidClips,2);
  assert.throws(()=>audioDurationPlan(NaN,[],true),/duration/);
});
