// The planner's effect-group metadata must never change the actual mix.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const core=require('../web/core');
const mixer=require('../web/offline-audio');
const {prepareProject}=require('../web/offline-project-audio');
const rate=4;
const file=name=>({name,size:4,arrayBuffer:async()=>new ArrayBuffer(4)});
const decoded=values=>({sampleRate:rate,length:values.length,numberOfChannels:1,getChannelData:()=>Float32Array.from(values)});
const sources={video:decoded([1,1,1,1,9,9,9,9,1,1,1,1]),voice:decoded([2,2,2,2]),music:decoded([3,3,3,3])};
const clip=(id,type)=>({id,type,file:file(id),duration:1,startTime:0,trimStart:0,trimEnd:0,volume:100,muted:false,noiseReduction:'off'});
const makeProject=()=>({videoFile:file('video'),duration:3,trimStart:0,trimEnd:3,segments:[{start:0,end:1},{start:2,end:3}],speedRanges:[],freezes:[],playbackSpeed:1,originalAudio:{volume:100,muted:false,noiseReduction:'off'},ducking:{enabled:false},clips:[clip('voice','voiceover'),clip('music','music')]});
const opts={core,mixer,sampleRate:rate,hasOriginalAudio:true,sourceTimelineAlignmentVerified:true,decode:async f=>sources[f.name]};
test('groups all retained original windows and each overlay without changing mix',async()=>{
 const {plan,trackGroups}=await prepareProject(makeProject(),opts);
 assert.deepEqual(trackGroups,[{role:'original',indexes:[0,1]},{role:'overlay',clipId:'voice',clipType:'voiceover',indexes:[2]},{role:'overlay',clipId:'music',clipType:'music',indexes:[3]}]);
 assert.deepEqual(Array.from(mixer.renderBlock(plan,0,8).left),[6,6,6,6,1,1,1,1]);
});
test('muted sources and absent or short original audio do not shift group indexes',async()=>{
 const p=makeProject();p.originalAudio.muted=true;p.clips[0].muted=true;
 let result=await prepareProject(p,opts);
 assert.deepEqual(result.trackGroups,[{role:'overlay',clipId:'music',clipType:'music',indexes:[0]}]);
 p.originalAudio.muted=false;p.clips[0].muted=false;
 result=await prepareProject(p,{...opts,hasOriginalAudio:false});
 assert.deepEqual(result.trackGroups.map(g=>g.indexes),[[0],[1]]);
 result=await prepareProject(p,{...opts,decode:async f=>f.name==='video'?decoded([1,1,1,1]):sources[f.name]});
 assert.deepEqual(result.trackGroups.map(g=>g.indexes),[[0],[1],[2]]);
});
test('overlapping or missing clip identifiers remain separate groups',async()=>{
 const p=makeProject();p.clips[1].id=p.clips[0].id;
 let result=await prepareProject(p,opts);
 assert.deepEqual(result.trackGroups.slice(1).map(g=>[g.clipId,g.indexes]),[['voice',[2]],['voice',[3]]]);
 delete p.clips[0].id;
 result=await prepareProject(p,opts);
 assert.equal(result.trackGroups[1].clipId,null);
 assert.deepEqual(result.trackGroups[1].indexes,[2]);
});
