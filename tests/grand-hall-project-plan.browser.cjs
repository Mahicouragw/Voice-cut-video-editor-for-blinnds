// Experiment with the real offline-project planner, not the editor UI/export.
// Replacement intervals must gate dry and wet and reset earlier hall tails.
const {chromium}=require('playwright');
const path=require('node:path');
const assert=require('node:assert/strict');
(async()=>{
 const browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
 try {
  const page=await browser.newPage();await page.goto('about:blank');
  for(const file of ['../web/core.js','../web/offline-audio.js','../web/offline-project-audio.js','./experimental/grand-hall.js','./experimental/offline-hall-stem.js'])
   await page.addScriptTag({path:path.join(__dirname,file)});
  const result=await page.evaluate(async()=>{
   const rate=16000, arrays={video:new Float32Array(rate*3),voice:new Float32Array(rate),music:new Float32Array(rate*2),sfx:new Float32Array(rate/2)};
   arrays.video[.48*rate]=.4;arrays.video[.7*rate]=.7;arrays.video[1.2*rate]=.9;arrays.video[2.2*rate]=.6;
   arrays.voice[.3*rate]=.3;arrays.music[.8*rate]=.2;arrays.sfx[.3*rate]=.1;
   const file=name=>({name,size:4,arrayBuffer:async()=>new ArrayBuffer(4)});
   const clip=(id,type,duration,startTime,volume)=>({id,type,file:file(id),duration,startTime,volume,trimStart:0,trimEnd:0,muted:false,noiseReduction:'off'});
   const vo=clip('voice','voiceover',1,.5,80),sfx=clip('sfx','sfx',.5,.5,100),music=clip('music','music',2,0,100);
   sfx.replaceAudio=true;sfx.replaceTargets=['original'];
   const project={videoFile:file('video'),duration:3,trimStart:0,trimEnd:3,segments:[{start:0,end:1},{start:2,end:3}],speedRanges:[],freezes:[],playbackSpeed:1,
    originalAudio:{volume:50,muted:false,noiseReduction:'off'},ducking:{enabled:false},clips:[vo,sfx,music]};
   const roles=[];
   const {plan,trackGroups}=await VoiceCutOfflineProjectAudio.prepareProject(project,{core:VoiceCutCore,mixer:VoiceCutOfflineAudio,sampleRate:rate,hasOriginalAudio:true,sourceTimelineAlignmentVerified:true,
    decode:async(f,r,{role})=>{roles.push([f.name,role]);const data=arrays[f.name];return {sampleRate:r,length:data.length,numberOfChannels:1,getChannelData:()=>data};}});
   const original=trackGroups.find(g=>g.role==='original');
   const voiceGroup=trackGroups.find(g=>g.clipId==='voice'),musicGroup=trackGroups.find(g=>g.clipId==='music');
   const originalPlan={...plan,tracks:original.indexes.map(i=>plan.tracks[i])};
   const dry=VoiceCutOfflineAudio.renderBlock(originalPlan,0,plan.length);
   const hall=await VoiceCutExperimentalHallStem.renderStem(plan,original.indexes,{enabled:true,dry:0,wet:100,decay:1,preDelay:0});
   let tailDuringReplacement=0,tailAfterReplacement=0;
   for(let i=.5*rate;i<rate;i++)tailDuringReplacement+=hall.left[i]*hall.left[i];
   for(let i=rate;i<1.19*rate;i++)tailAfterReplacement+=hall.left[i]*hall.left[i];
   let rejectedMixedIntervals=false;
   try{await VoiceCutExperimentalHallStem.renderStem(plan,[...original.indexes,...voiceGroup.indexes],{enabled:true});}catch(e){rejectedMixedIntervals=/different replacement intervals/.test(e.message);}
   const windowed=await VoiceCutExperimentalHallStem.renderWindow(plan,original.indexes,{enabled:true,dry:0,wet:100,decay:1,preDelay:0},.75*rate,.5*rate);
   let windowError=0;for(let i=0;i<windowed.left.length;i++)windowError=Math.max(windowError,Math.abs(windowed.left[i]-hall.left[.75*rate+i]));
   const voiceOnly=VoiceCutOfflineAudio.renderBlock({...plan,tracks:voiceGroup.indexes.map(i=>plan.tracks[i])},0,plan.length);
   const musicOnly=VoiceCutOfflineAudio.renderBlock({...plan,tracks:musicGroup.indexes.map(i=>plan.tracks[i])},0,plan.length);
   return {roles,trackGroups,trackCount:plan.tracks.length,suppressed:dry.left[.7*rate],kept:dry.left[1.2*rate],
    voice:voiceOnly.left[.8*rate],music:musicOnly.left[.8*rate],tailDuringReplacement,tailAfterReplacement,rejectedMixedIntervals,windowError};
  });
  assert.deepEqual(result.roles,[['video','original'],['voice','overlay'],['sfx','overlay'],['music','overlay']]);
  assert.equal(result.trackCount,5);assert.deepEqual(result.trackGroups.map(g=>g.indexes),[[0,1],[2],[3],[4]]);assert.equal(result.suppressed,0);
  assert.ok(Math.abs(result.kept-.3)<1e-6 && Math.abs(result.voice-.24)<1e-6 && Math.abs(result.music-.2)<1e-6);
  assert.equal(result.tailDuringReplacement,0,'replacement gates wet sound');
  assert.equal(result.tailAfterReplacement,0,'old tail must not reappear after replacement');
  assert.ok(result.rejectedMixedIntervals,'separate tracks with different replacement gates');
  assert.ok(result.windowError<1e-6,'windowed and whole-stem replacement semantics must match');
  console.log('Experimental hall + actual planner; replacement gate:',JSON.stringify(result));
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
