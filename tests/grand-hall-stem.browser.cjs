// Experimental offline renderer test: no editor integration or Android claims.
const {chromium}=require('playwright');
const path=require('node:path');
const assert=require('node:assert/strict');
(async()=>{
 const browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
 try {
  const page=await browser.newPage();await page.goto('about:blank');
  for(const file of ['../web/offline-audio.js','./experimental/grand-hall.js','./experimental/offline-hall-stem.js'])
   await page.addScriptTag({path:path.join(__dirname,file)});
  const out=await page.evaluate(async()=>{
   const rate=16000, src=new Float32Array(rate*3), voice=new Float32Array(rate), music=new Float32Array(rate*2);
   src[.2*rate]=.4;src[1.2*rate]=.9;src[2.2*rate]=.6; // middle impulse is deleted
   voice[.3*rate]=.3;music[.7*rate]=.2;
   const inputCopy=src.slice();
   const options={sampleRate:rate,duration:2,tracks:[
    {channels:[src],sampleRate:rate,start:0,trimStart:0,trimEnd:2,gain:.5,fadeLength:2},
    {channels:[src],sampleRate:rate,start:1,trimStart:2,trimEnd:0,gain:.5,fadeOffset:1,fadeLength:2},
    {channels:[voice],sampleRate:rate,start:.5,gain:.8},
    {channels:[music],sampleRate:rate,start:0,gain:1}
   ]};
   const mixer=VoiceCutOfflineAudio, hall=VoiceCutGrandHall,stem=VoiceCutExperimentalHallStem;
   const plan=mixer.makeMixPlan(options), cfg={enabled:true,wet:60,dry:100,preDelay:35,decay:1,width:75};
   const first=await stem.renderStem(plan,[0,1],cfg,{blockFrames:1024});
   const differentBlocks=await stem.renderStem(plan,[0,1],cfg,{blockFrames:333});
   const vo=await stem.renderStem(plan,[2],{...cfg,wet:0});
   const dry=mixer.renderBlock({...plan,tracks:plan.tracks.slice(0,2)},0,plan.length);
   // An independently built one-shot reference graph is the same DSP graph
   // fed with the mixer output; it must match the block-fed stem.
   const ctx=new OfflineAudioContext(2,plan.length,rate),buffer=ctx.createBuffer(2,plan.length,rate);
   buffer.getChannelData(0).set(dry.left);buffer.getChannelData(1).set(dry.right);
   const source=ctx.createBufferSource(),graph=hall.createGraph(ctx,cfg);source.buffer=buffer;source.connect(graph.input);graph.output.connect(ctx.destination);source.start();
   const ref=await ctx.startRendering();graph.dispose();
   let referenceError=0,blockError=0,unchanged=true;
   for(let c=0;c<2;c++)for(let i=0;i<plan.length;i++){
    referenceError=Math.max(referenceError,Math.abs((c===0?first.left:first.right)[i]-ref.getChannelData(c)[i]));
    blockError=Math.max(blockError,Math.abs((c===0?first.left:first.right)[i]-(c===0?differentBlocks.left:differentBlocks.right)[i]));
   }
   for(let i=0;i<src.length;i++)if(src[i]!==inputCopy[i])unchanged=false;
   // Replace the deleted impulse with silence; the result must be identical.
   const withoutDeleted=src.slice();withoutDeleted[1.2*rate]=0;
   const clean=mixer.makeMixPlan({...options,tracks:options.tracks.map((t,i)=>i<2?{...t,channels:[withoutDeleted]}:t)});
   const cleanResult=await stem.renderStem(clean,[0,1],cfg);let deletedError=0;
   for(let c=0;c<2;c++)for(let i=0;i<plan.length;i++)deletedError=Math.max(deletedError,Math.abs((c===0?first.left:first.right)[i]-(c===0?cleanResult.left:cleanResult.right)[i]));
   const unaffected=mixer.renderBlock({...plan,tracks:[plan.tracks[3]]},0,plan.length);
   let rejectedMemory=false,rejectedDuplicate=false,cancelled=false;
   try{await stem.renderStem(plan,[0],cfg,{maxEstimatedBytes:8});}catch(e){rejectedMemory=/memory limit/.test(e.message);}
   try{await stem.renderStem(plan,[0,0],cfg);}catch(e){rejectedDuplicate=/Invalid hall stem/.test(e.message);}
   try{await stem.renderStem(plan,[0],cfg,{isCancelled:()=>true});}catch(e){cancelled=e.cancelled===true;}
   let stop=false,asyncCancelled=false;
   const pending=stem.renderStem(plan,[0],cfg,{blockFrames:512,isCancelled:()=>stop});
   setTimeout(()=>{stop=true;},0);
   try{await pending;}catch(e){asyncCancelled=e.cancelled===true;}
   return {referenceError,blockError,deletedError,unchanged,rejectedMemory,rejectedDuplicate,cancelled,asyncCancelled,
     originalDry:dry.left[.2*rate],voiceDry:vo.left[.8*rate],music:unaffected.left[.7*rate],
     tail:first.left.slice(.24*rate,.7*rate).reduce((n,x)=>n+x*x,0)};
  });
  assert.ok(out.referenceError<1e-7 && out.blockError<1e-7,JSON.stringify(out));
  assert.equal(out.deletedError,0,'deleted audio must not enter the effect');
  assert.ok(out.unchanged && out.rejectedMemory && out.rejectedDuplicate && out.cancelled && out.asyncCancelled,JSON.stringify(out));
  assert.ok(Math.abs(out.originalDry-.2)<1e-6 && Math.abs(out.voiceDry-.24)<1e-6 && Math.abs(out.music-.2)<1e-6,JSON.stringify(out));
  assert.ok(out.tail>0,'reverb tail must be real');
  console.log('Experimental offline hall stem:',JSON.stringify(out));
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
