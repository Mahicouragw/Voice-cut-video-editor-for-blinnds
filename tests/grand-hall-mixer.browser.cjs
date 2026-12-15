// Exercise the unintegrated selective hall mixer with real project planning,
// independent original/voice effects, and untouched music and SFX.
const {chromium}=require('playwright');
const path=require('node:path');
const assert=require('node:assert/strict');
(async()=>{
 const browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
 try{
  const page=await browser.newPage();await page.goto('about:blank');
  for(const file of ['../web/core.js','../web/offline-audio.js','../web/offline-project-audio.js','./experimental/grand-hall.js','./experimental/offline-hall-stem.js','./experimental/offline-hall-mixer.js'])
   await page.addScriptTag({path:path.join(__dirname,file)});
  const result=await page.evaluate(async()=>{
   const rate=16000, arrays={video:new Float32Array(rate*6),voice:new Float32Array(rate*3),music:new Float32Array(rate*5),sfx:new Float32Array(rate/2)};
   for(const [name,a] of Object.entries(arrays)){const hz={video:223,voice:337,music:463,sfx:719}[name];for(let i=0;i<a.length;i++)a[i]=.12*Math.sin(2*Math.PI*hz*i/rate);}
   const copies=Object.values(arrays).map(a=>a.slice());
   const file=name=>({name,size:4,arrayBuffer:async()=>new ArrayBuffer(4)});
   const clip=(id,type,duration,startTime,volume)=>({id,type,file:file(id),duration,startTime,volume,trimStart:0,trimEnd:0,muted:false,noiseReduction:'off'});
   const voice=clip('voice','voiceover',3,.4,60),music=clip('music','music',5,0,5),sfx=clip('sfx','sfx',.5,2.25,20);
   sfx.replaceAudio=true;sfx.replaceTargets=['original'];
   const project={videoFile:file('video'),duration:6,trimStart:0,trimEnd:6,segments:[{start:0,end:2},{start:3,end:6}],speedRanges:[],freezes:[],playbackSpeed:1,
    originalAudio:{volume:20,muted:false,noiseReduction:'off'},ducking:{enabled:false},clips:[voice,music,sfx]};
   const mixer=VoiceCutOfflineAudio,stem=VoiceCutExperimentalHallStem,groupMixer=VoiceCutExperimentalHallMixer;
   const {plan,trackGroups:groups}=await VoiceCutOfflineProjectAudio.prepareProject(project,{core:VoiceCutCore,mixer,sampleRate:rate,hasOriginalAudio:true,sourceTimelineAlignmentVerified:true,
    decode:async(f,r)=>{const data=arrays[f.name];return {sampleRate:r,length:data.length,numberOfChannels:1,getChannelData:()=>data};}});
   const orig=groups.findIndex(g=>g.role==='original'),vo=groups.findIndex(g=>g.clipId==='voice'),musicIndex=groups.findIndex(g=>g.clipId==='music');
   const originalSettings={enabled:true,dry:100,wet:45,decay:1.2,preDelay:35,width:90};
   const voiceSettings={enabled:true,dry:80,wet:25,decay:.8,preDelay:12,width:30};
   const effects=[{groupIndex:orig,settings:originalSettings},{groupIndex:vo,settings:voiceSettings}];
   const [a,b]=await Promise.all([stem.renderStem(plan,groups[orig].indexes,originalSettings),stem.renderStem(plan,groups[vo].indexes,voiceSettings)]);
   const affected=new Set([...groups[orig].indexes,...groups[vo].indexes]);
   const dry=mixer.renderBlock({...plan,tracks:plan.tracks.filter((_,i)=>!affected.has(i))},0,plan.length);
   let calls=0;const counted={renderWindow:async(...args)=>{calls++;return stem.renderWindow(...args);}};
   const renderer=groupMixer.createRenderer(plan,groups,effects,{stem:counted,windowFrames:9600,maxCacheBytes:2*9600*8});
   const first=await renderer.renderBlock(0,500);const countAfterFirst=calls;
   const again=await renderer.renderBlock(0,500);const cacheWorked=calls===countAfterFirst;
   let maxError=0;const sizes=[1024,3700,17,5000,265];let cursor=0,i=0;
   while(cursor<plan.length){const n=Math.min(sizes[i++%sizes.length],plan.length-cursor),r=await renderer.renderBlock(cursor,n);
    for(let j=0;j<n;j++){
     const k=cursor+j;
     maxError=Math.max(maxError,Math.abs(r.left[j]-(dry.left[k]+a.left[k]+b.left[k])),Math.abs(r.right[j]-(dry.right[k]+a.right[k]+b.right[k])));
    }
    cursor+=n;
   }
   const compareAgain=await renderer.renderBlock(0,500);let repeatedError=0;
   for(let j=0;j<500;j++)repeatedError=Math.max(repeatedError,Math.abs(first.left[j]-again.left[j]),Math.abs(first.left[j]-compareAgain.left[j]));
   renderer.dispose();let rejectedDisposed=false;try{await renderer.renderBlock(0,1);}catch(e){rejectedDisposed=e.cancelled===true;}
   const routing=structuredClone(groups),snapshotEffects=structuredClone(effects);
   const snapshotRenderer=groupMixer.createRenderer(plan,routing,snapshotEffects,{windowFrames:9600});
   routing[orig].indexes[0]=groups[musicIndex].indexes[0];snapshotEffects[0].settings.wet=0;
   const snapshotResult=await snapshotRenderer.renderBlock(0,500);snapshotRenderer.dispose();
   let snapshotError=0;for(let j=0;j<500;j++)snapshotError=Math.max(snapshotError,Math.abs(first.left[j]-snapshotResult.left[j]));
   let release;const delayedStem={renderWindow:()=>new Promise(resolve=>{release=resolve;})};
   const delayed=groupMixer.createRenderer(plan,groups,[effects[0]],{stem:delayedStem,windowFrames:9600});
   const pending=delayed.renderBlock(0,100).then(()=>false,e=>e.cancelled===true);
   let rejectedConcurrent=false;try{await delayed.renderBlock(0,1);}catch(e){rejectedConcurrent=/Concurrent/.test(e.message);}
   delayed.dispose();release({left:new Float32Array(9600),right:new Float32Array(9600)});
   const cancelledWhileRendering=await pending;
   let rejectedHugeBlock=false;
   const blockLimited=groupMixer.createRenderer(plan,groups,[],{maxBlockFrames:500});
   try{await blockLimited.renderBlock(0,501);}catch(e){rejectedHugeBlock=/Invalid audio block/.test(e.message);}
   blockLimited.dispose();
   const bypass=groupMixer.createRenderer(plan,groups,[{groupIndex:orig,settings:{enabled:false}}]);
   const raw=mixer.renderBlock(plan,0,8000),off=await bypass.renderBlock(0,8000);bypass.dispose();
   let bypassError=0;for(let j=0;j<8000;j++)bypassError=Math.max(bypassError,Math.abs(raw.left[j]-off.left[j]));
   let rejectedMusic=false,rejectedDuplicate=false,rejectedOverlap=false,rejectedMissing=false;
   try{groupMixer.createRenderer(plan,groups,[{groupIndex:musicIndex,settings:{enabled:true}}]);}catch(e){rejectedMusic=/original or voice-over/.test(e.message);}
   try{groupMixer.createRenderer(plan,groups,[effects[0],effects[0]]);}catch(e){rejectedDuplicate=/selection/.test(e.message);}
   try{groupMixer.createRenderer(plan,[...groups,groups[0]],effects);}catch(e){rejectedOverlap=/disjoint/.test(e.message);}
   try{groupMixer.createRenderer(plan,groups.slice(1),[]);}catch(e){rejectedMissing=/cover/.test(e.message);}
   let unchanged=true;let k=0;for(const data of Object.values(arrays)){const c=copies[k++];for(let j=0;j<data.length;j++)if(data[j]!==c[j])unchanged=false;}
   return {maxError,repeatedError,snapshotError,cacheWorked,calls,countAfterFirst,bypassError,rejectedDisposed,rejectedConcurrent,cancelledWhileRendering,rejectedHugeBlock,rejectedMusic,rejectedDuplicate,rejectedOverlap,rejectedMissing,unchanged};
  });
  assert.ok(result.maxError<1e-5 && result.repeatedError<1e-7 && result.snapshotError<1e-7 && result.bypassError===0,JSON.stringify(result));
  assert.ok(result.cacheWorked && result.rejectedDisposed && result.rejectedConcurrent && result.cancelledWhileRendering && result.rejectedHugeBlock && result.rejectedMusic && result.rejectedDuplicate && result.rejectedOverlap && result.rejectedMissing && result.unchanged,JSON.stringify(result));
  console.log('Experimental independent hall mixer:',JSON.stringify(result));
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
