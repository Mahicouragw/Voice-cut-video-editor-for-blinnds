// Test the unintegrated preview routing against the experimental offline stem.
// OfflineAudioContext suspension schedules switches at exact render quanta; it
// does not prove mobile media-element timing, editor preview or TalkBack parity.
const {chromium}=require('playwright');
const path=require('node:path');
const assert=require('node:assert/strict');
(async()=>{
 const browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
 try{
  const page=await browser.newPage();await page.goto('about:blank');
  for(const file of ['../web/offline-audio.js','./experimental/grand-hall.js','./experimental/offline-hall-stem.js','./experimental/grand-hall-preview.js'])
   await page.addScriptTag({path:path.join(__dirname,file)});
  const result=await page.evaluate(async()=>{
   const rate=16000,length=rate*3,sourceSamples=new Float32Array(length),config={enabled:true,dry:100,wet:60,decay:1,preDelay:35,width:80};
   let seed=123456;for(let i=0;i<length;i++){seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;sourceSamples[i]=((seed>>>0)/2147483648-1)*.08;}
   const plan=VoiceCutOfflineAudio.makeMixPlan({sampleRate:rate,duration:3,tracks:[{channels:[sourceSamples],sampleRate:rate,start:0,gain:.5,silenceIntervals:[{start:1.024,end:1.536}]}]});
   const reference=await VoiceCutExperimentalHallStem.renderStem(plan,[0],config);
   const ctx=new OfflineAudioContext(2,length,rate),input=ctx.createBuffer(1,length,rate);input.getChannelData(0).set(sourceSamples);
   const src=ctx.createBufferSource(),gain=ctx.createGain(),preview=VoiceCutExperimentalHallPreview.create(ctx,config);src.buffer=input;gain.gain.value=.5;
   src.connect(gain).connect(preview.input);preview.output.connect(ctx.destination);
   let beginRan=false,endRan=false;
   const first=ctx.suspend(1.024).then(async()=>{preview.setReplacement(true);beginRan=true;await ctx.resume();});
   const second=ctx.suspend(1.536).then(async()=>{preview.setReplacement(false);endRan=true;await ctx.resume();});
   src.start();const rendered=await ctx.startRendering();await Promise.all([first,second]);preview.dispose();preview.dispose();
   let max=0,sum=0,silence=0, segmentErrors=[0,0,0],firstValues=[];for(let c=0;c<2;c++){const a=rendered.getChannelData(c),b=c?reference.right:reference.left;
    if(!c)firstValues=[...a.slice(1.536*rate,1.536*rate+4),...b.slice(1.536*rate,1.536*rate+4),...sourceSamples.slice(1.024*rate,1.024*rate+4).map(x=>x*.5),...sourceSamples.slice(1.536*rate,1.536*rate+4).map(x=>x*.5)];
    for(let i=0;i<length;i++){const d=a[i]-b[i];max=Math.max(max,Math.abs(d));sum+=d*d;const seg=i<1.024*rate?0:i<1.536*rate?1:2;segmentErrors[seg]=Math.max(segmentErrors[seg],Math.abs(d));if(seg===1)silence+=Math.abs(a[i]);}}
   const bypassCtx=new OfflineAudioContext(2,1024,rate),buf=bypassCtx.createBuffer(1,1024,rate);buf.getChannelData(0)[128]=.6;
   const bsrc=bypassCtx.createBufferSource(),bp=VoiceCutExperimentalHallPreview.create(bypassCtx,{enabled:false,wet:100,dry:0});bsrc.buffer=buf;bsrc.connect(bp.input);bp.output.connect(bypassCtx.destination);
   bp.reset();bp.reset();bsrc.start();const bypass=await bypassCtx.startRendering();let closed=false;bp.dispose();try{bp.reset();}catch(e){closed=/closed/.test(e.message);}
   // A construction failure while changing settings must keep the old path;
   // it must not silently switch to dry audio or duplicate a voice.
   const failCtx=new OfflineAudioContext(2,1024,rate),failBuf=failCtx.createBuffer(1,1024,rate);failBuf.getChannelData(0)[128]=.4;
   const real=VoiceCutGrandHall;let fail=false;
   const throwing={settings:real.settings,createGraph(...args){if(fail)throw Error('test graph failure');return real.createGraph(...args);}};
   const route=VoiceCutExperimentalHallPreview.create(failCtx,{enabled:false},throwing),fsrc=failCtx.createBufferSource();fsrc.buffer=failBuf;fsrc.connect(route.input);route.output.connect(failCtx.destination);
   fail=true;let updateFailed=false;try{route.update({enabled:true});}catch(e){updateFailed=/test graph failure/.test(e.message);}
   fsrc.start();const failOut=await failCtx.startRendering();route.dispose();
   const blockedCtx=new OfflineAudioContext(2,1024,rate),blockedBuf=blockedCtx.createBuffer(1,1024,rate);blockedBuf.getChannelData(0)[128]=.3;
   let cannotBuild=false;const selective={settings:real.settings,createGraph(...args){if(cannotBuild)throw Error('test resume failure');return real.createGraph(...args);}};
   const blocked=VoiceCutExperimentalHallPreview.create(blockedCtx,{enabled:true,dry:100,wet:0},selective),blockedSrc=blockedCtx.createBufferSource();
   blockedSrc.buffer=blockedBuf;blockedSrc.connect(blocked.input);blocked.output.connect(blockedCtx.destination);blocked.setReplacement(true);cannotBuild=true;
   let resumeFailed=false;try{blocked.setReplacement(false);}catch(e){resumeFailed=/test resume failure/.test(e.message);}
   blockedSrc.start();const blockedOut=await blockedCtx.startRendering();blocked.dispose();
   const changeCtx=new OfflineAudioContext(2,2048,rate),changeBuf=changeCtx.createBuffer(1,2048,rate);changeBuf.getChannelData(0)[256]=.8;changeBuf.getChannelData(0)[1280]=.8;
   const change=VoiceCutExperimentalHallPreview.create(changeCtx,{enabled:true,dry:100,wet:0}),changeSrc=changeCtx.createBufferSource();
   changeSrc.buffer=changeBuf;changeSrc.connect(change.input);change.output.connect(changeCtx.destination);
   const changed=changeCtx.suspend(1024/rate).then(async()=>{change.update({enabled:true,dry:50,wet:0});await changeCtx.resume();});
   changeSrc.start();const changedOut=await changeCtx.startRendering();await changed;change.dispose();
   return {max,rms:Math.sqrt(sum/(2*length)),silence,segmentErrors,firstValues,beginRan,endRan,bypass:bypass.getChannelData(0)[128],closed,updateFailed,failOutput:failOut.getChannelData(0)[128],resumeFailed,blockedOutput:blockedOut.getChannelData(0)[128],beforeChange:changedOut.getChannelData(0)[256],afterChange:changedOut.getChannelData(0)[1280]};
  });
  assert.ok(result.beginRan && result.endRan && result.silence===0,JSON.stringify(result));
  assert.ok(result.max<1e-5,JSON.stringify(result));
  assert.ok(Math.abs(result.bypass-.6)<1e-6 && result.closed && result.updateFailed && Math.abs(result.failOutput-.4)<1e-6,JSON.stringify(result));
  assert.ok(result.resumeFailed && result.blockedOutput===0,'failed resume must stay silent');
  assert.ok(Math.abs(result.beforeChange-.8)<1e-6 && Math.abs(result.afterChange-.4)<1e-6,'adjustment must not duplicate the track');
  console.log('Experimental hall preview graph vs offline stem:',JSON.stringify(result));
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
