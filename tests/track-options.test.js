const {test}=require('node:test');const assert=require('node:assert/strict');
const core=require('../web/core');const {makeMixPlan,renderBlock}=require('../web/offline-audio');
const c=(id,type,start,duration,extra={})=>({id,type,startTime:start,duration,trimStart:0,trimEnd:0,...extra});
test('each extension setting independently controls the final duration; legacy projects remain compatible',()=>{
 const clips=[c('music','music',149,3,{extendVideo:true}),c('fx','sfx',149,8,{extendVideo:false}),c('voice','voiceover',148,6)];
 let p=core.individualAudioDurationPlan(150,clips,false);assert.equal(p.hasOverflow,true);assert.equal(p.outputDuration,152);
 clips[1].extendVideo=true;p=core.individualAudioDurationPlan(150,clips,false);assert.equal(p.outputDuration,157);
 clips[1].trimEnd=5;p=core.individualAudioDurationPlan(150,clips,false);assert.equal(p.outputDuration,152);
 clips[0].extendVideo=false;clips[1].extendVideo=false;p=core.individualAudioDurationPlan(150,clips,false);assert.equal(p.outputDuration,150);
 assert.equal(core.individualAudioDurationPlan(150,clips,true).outputDuration,154,'legacy global setting affects only clips without an explicit setting');
});
test('replacement intervals union overlaps, respect targets, mutes, trims and disabled extension',()=>{
 const clips=[c('a','sfx',2,3,{replaceAudio:true,replaceTargets:['original']}),c('b','sfx',4,4,{replaceAudio:true,replaceTargets:['original','music'],extendVideo:false}),c('muted','sfx',1,8,{replaceAudio:true,replaceTargets:['original'],muted:true})];
 assert.deepEqual(core.replacementIntervals(clips,'original',6),[{start:2,end:6}]);
 assert.deepEqual(core.replacementIntervals(clips,'music',6),[{start:4,end:6}]);
 assert.deepEqual(core.replacementIntervals(clips,'a',6),[]);
 clips[1].extendVideo=true;assert.deepEqual(core.replacementIntervals(clips,'original',6),[{start:2,end:8}]);
});
test('sample mixer stops only the chosen track and silences only the selected interval',()=>{
 const p=makeMixPlan({sampleRate:4,duration:3,tracks:[
  {channels:[new Float32Array(12).fill(1)],sampleRate:4,start:0,stopAt:2,silenceIntervals:[{start:1,end:1.5}]},
  {channels:[new Float32Array(12).fill(2)],sampleRate:4,start:0}
 ]});
 assert.deepEqual([...renderBlock(p,0,12).left],[3,3,3,3,2,2,3,3,2,2,2,2]);
 assert.deepEqual([...renderBlock(p,3,5).left],[3,2,2,3,3]);
});
