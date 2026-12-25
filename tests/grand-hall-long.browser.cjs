// Full-length synthetic test of the experimental bounded-window hall mixer.
// No production routing or actual device/TalkBack behavior is exercised.
const {chromium}=require('playwright');
const path=require('node:path'),assert=require('node:assert/strict');
const duration=149;
(async()=>{
 const browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
 try{
  const page=await browser.newPage();await page.goto('about:blank');
  for(const file of ['../web/offline-audio.js','./experimental/grand-hall.js','./experimental/offline-hall-stem.js','./experimental/offline-hall-mixer.js'])await page.addScriptTag({path:path.join(__dirname,file)});
  const result=await page.evaluate(async duration=>{
   const rate=48000,n=duration*rate,original=new Float32Array(n),voice=new Float32Array(n),music=new Float32Array(n);
   for(let i=0;i<n;i++){
    const t=i/rate,phase=t%4;
    if(phase>=.2&&phase<.45)original[i]=.15*Math.sin(2*Math.PI*440*t);
    if(phase>=1.2&&phase<1.45)voice[i]=.15*Math.sin(2*Math.PI*770*t);
    music[i]=.3*Math.sin(2*Math.PI*1379*t);
   }
   const plan=VoiceCutOfflineAudio.makeMixPlan({sampleRate:rate,duration,tracks:[
    {channels:[original],sampleRate:rate,start:0,gain:1,silenceIntervals:[{start:51.1,end:51.8}]},
    {channels:[voice],sampleRate:rate,start:0,gain:1},
    {channels:[music],sampleRate:rate,start:0,gain:.05},
   ]});
   const groups=[{role:'original',indexes:[0]},{role:'overlay',clipType:'voiceover',clipId:'voice',indexes:[1]},{role:'overlay',clipType:'music',clipId:'music',indexes:[2]}];
   const effects=[{groupIndex:0,settings:{enabled:true,dry:100,wet:55,decay:2.8}},{groupIndex:1,settings:{enabled:true,dry:100,wet:35,decay:1.7}}];
   let windows=0;const real=VoiceCutExperimentalHallStem;
   const counted={renderWindow:async(...a)=>{windows++;return real.renderWindow(...a);}};
   const renderer=VoiceCutExperimentalHallMixer.createRenderer(plan,groups,effects,{stem:counted});
   const gateStart=Math.round(51.1*rate),gateEnd=Math.round(51.8*rate),postGateEnd=Math.round(52.1*rate);
   const voiceReference=await real.renderWindow(plan,[1],effects[1].settings,gateStart,postGateEnd-gateStart);
   const started=performance.now();let peak=0,maxGateError=0,maxAfterGateError=0,tailEnergy=0,musicRe=0,musicIm=0,musicN=0,blockCount=0;
   try{
    for(let first=0;first<n;first+=1024){
     const count=Math.min(1024,n-first),out=await renderer.renderBlock(first,count);blockCount++;
     for(let j=0;j<count;j++){
      const i=first+j,t=i/rate,left=out.left[j],right=out.right[j];
      if(!Number.isFinite(left)||!Number.isFinite(right))throw Error('Non-finite sample.');
      peak=Math.max(peak,Math.abs(left),Math.abs(right));
      if(i>=gateStart&&i<postGateEnd){const k=i-gateStart,d=Math.max(Math.abs(left-music[i]*.05-voiceReference.left[k]),Math.abs(right-music[i]*.05-voiceReference.right[k]));if(i<gateEnd)maxGateError=Math.max(maxGateError,d);else maxAfterGateError=Math.max(maxAfterGateError,d);}
      if(t>=.65&&t<.9){const d=left-music[i]*.05;tailEnergy+=d*d;}
      // Last seconds are away from the targeted replacement interval.
      if(t>=duration-1){musicRe+=left*Math.cos(2*Math.PI*1379*i/rate);musicIm+=left*Math.sin(2*Math.PI*1379*i/rate);musicN++;}
     }
    }
   }finally{renderer.dispose();}
   return {duration,elapsedSeconds:(performance.now()-started)/1000,windows,blockCount,peak,maxGateError,maxAfterGateError,tailRms:Math.sqrt(tailEnergy/(.25*rate)),musicAmplitude:2*Math.hypot(musicRe,musicIm)/musicN};
  },duration);
  assert.ok(result.maxGateError<1e-5 && result.maxAfterGateError<1e-5 && result.tailRms>1e-4 && result.peak<1,JSON.stringify(result));
  assert.ok(Math.abs(result.musicAmplitude-.015)<.003,JSON.stringify(result));
  assert.ok(result.windows>=2*Math.ceil(duration/4) && result.blockCount>duration*40,JSON.stringify(result));
  console.log('Experimental full-length Grand Hall mix:',JSON.stringify(result));
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
