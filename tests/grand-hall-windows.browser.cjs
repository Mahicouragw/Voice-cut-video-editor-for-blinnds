// Check experimental bounded-window rendering against a whole-stem reference.
// Synthetic OfflineAudioContext only: not editor or physical-device validation.
const {chromium}=require('playwright');
const path=require('node:path');
const assert=require('node:assert/strict');
(async()=>{
 const browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
 try{
  const page=await browser.newPage();await page.goto('about:blank');
  for(const file of ['../web/offline-audio.js','./experimental/grand-hall.js','./experimental/offline-hall-stem.js']) await page.addScriptTag({path:path.join(__dirname,file)});
  const result=await page.evaluate(async()=>{
   const mixer=VoiceCutOfflineAudio,stem=VoiceCutExperimentalHallStem,rate=16000;
   const samples=new Float32Array(rate*8);let seed=987654;
   for(let i=0;i<samples.length;i++){seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;samples[i]=((seed>>>0)/2147483648-1)*.08;}
   // Realistic discontinuity exactly at a window edge, without changing input.
   const windowLength=8033;samples[windowLength]=.8;
   const plan=mixer.makeMixPlan({sampleRate:rate,duration:8,tracks:[{channels:[samples],sampleRate:rate,start:0,gain:.5}]});
   const cfg={enabled:true,dry:100,wet:60,decay:1.3,preDelay:37,width:90,lowCut:20};
   const whole=await stem.renderStem(plan,[0],cfg),left=new Float32Array(plan.length),right=new Float32Array(plan.length);
   let windows=0;
   for(let first=0;first<plan.length;first+=windowLength){
    const count=Math.min(windowLength,plan.length-first),out=await stem.renderWindow(plan,[0],cfg,first,count);
    left.set(out.left,first);right.set(out.right,first);windows++;
   }
   let max=0,sum=0,boundaryMax=0;
   for(let i=0;i<plan.length;i++){
    const a=Math.abs(left[i]-whole.left[i]),b=Math.abs(right[i]-whole.right[i]);
    max=Math.max(max,a,b);sum+=a*a+b*b;
    if(i%windowLength<5 || i%windowLength>windowLength-5)boundaryMax=Math.max(boundaryMax,a,b);
   }
   const gatedPlan=mixer.makeMixPlan({sampleRate:rate,duration:8,tracks:[{channels:[samples],sampleRate:rate,start:0,gain:.5,
    silenceIntervals:[{start:1.1,end:1.5},{start:2.1,end:3.2},{start:3,end:3.4},{start:5.25,end:5.75}]}]});
   const gatedWhole=await stem.renderStem(gatedPlan,[0],cfg);let gatedError=0,gatedOutput=0;
   for(let first=0;first<gatedPlan.length;first+=windowLength){
    const count=Math.min(windowLength,gatedPlan.length-first),out=await stem.renderWindow(gatedPlan,[0],cfg,first,count);
    for(let i=0;i<count;i++)gatedError=Math.max(gatedError,Math.abs(out.left[i]-gatedWhole.left[first+i]),Math.abs(out.right[i]-gatedWhole.right[first+i]));
   }
   for(let i=1.1*rate;i<1.5*rate;i++)gatedOutput+=Math.abs(gatedWhole.left[i])+Math.abs(gatedWhole.right[i]);
   const longRate=48000,longFrames=127*longRate,longSource=new Float32Array(longFrames);longSource[120*longRate]=.4;
   const longPlan=mixer.makeMixPlan({sampleRate:longRate,duration:127,tracks:[{channels:[longSource],sampleRate:longRate,start:0}]});
   let rejectedWhole=false;
   try{await stem.renderStem(longPlan,[0],cfg);}catch(e){rejectedWhole=/memory limit/.test(e.message);}
   const late=await stem.renderWindow(longPlan,[0],cfg,119*longRate,2*longRate);
   let invalid=false;try{await stem.renderWindow(plan,[0],cfg,plan.length,1);}catch(e){invalid=/Invalid hall stem/.test(e.message);}
   return {max,rms:Math.sqrt(sum/(2*plan.length)),boundaryMax,windows,gatedError,gatedOutput,rejectedWhole,invalid,longImpulse:late.left[longRate]};
  });
  assert.ok(result.max<1e-5 && result.boundaryMax<1e-5,JSON.stringify(result));
  assert.ok(result.windows>10 && result.rejectedWhole && result.invalid,JSON.stringify(result));
  assert.ok(result.gatedError<1e-5 && result.gatedOutput===0,JSON.stringify(result));
  assert.ok(Math.abs(result.longImpulse-.4)<1e-5,JSON.stringify(result));
  console.log('Experimental hall windows versus whole stem:',JSON.stringify(result));
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
