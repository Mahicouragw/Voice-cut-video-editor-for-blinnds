// Synthetic real-time HTML audio element through the *unintegrated* preview
// route. Verifies the source advances through targeted replacement; this is
// not the editor, Android WebView, or TalkBack.
const {chromium}=require('playwright');
const {execFileSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'voicecut-hall-preview-'));
const input=path.join(dir,'tones.wav');
execFileSync('ffmpeg',['-v','error','-y','-f','lavfi','-i','sine=frequency=440:duration=1','-f','lavfi','-i','sine=frequency=660:duration=1','-f','lavfi','-i','sine=frequency=880:duration=1','-f','lavfi','-i','sine=frequency=990:duration=1','-filter_complex','[0:a][1:a][2:a][3:a]concat=n=4:v=0:a=1','-ar','48000',input]);
function power(pcm,t,hz,n=7200){const o=Math.round(t*48000),w=2*Math.PI*hz/48000;assert.ok(o>=0 && o+n<=pcm.length);let re=0,im=0;for(let i=0;i<n;i++){re+=pcm[o+i]*Math.cos(w*i);im+=pcm[o+i]*Math.sin(w*i);}return 20*Math.log10(Math.max(1e-10,2*Math.hypot(re,im)/n));}
function rms(pcm,t,n=7200){const o=Math.round(t*48000);assert.ok(o>=0 && o+n<=pcm.length);let sum=0;for(let i=0;i<n;i++)sum+=pcm[o+i]*pcm[o+i];return 10*Math.log10(Math.max(1e-20,sum/n));}
(async()=>{
 const browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
 try{
  const page=await browser.newPage();await page.goto('about:blank');
  for(const f of ['./experimental/grand-hall.js','./experimental/grand-hall-preview.js'])await page.addScriptTag({path:path.join(__dirname,f)});
  const base64=fs.readFileSync(input).toString('base64');
  for(const enabled of [false,true]){
   const data=await page.evaluate(async({base64,enabled})=>{
    const raw=Uint8Array.from(atob(base64),c=>c.charCodeAt(0));const url=URL.createObjectURL(new Blob([raw],{type:'audio/wav'}));
    const audio=new Audio(url),ctx=new AudioContext(),src=ctx.createMediaElementSource(audio),preview=VoiceCutExperimentalHallPreview.create(ctx,{enabled,dry:100,wet:40,decay:1,preDelay:35});
    const dest=ctx.createMediaStreamDestination();src.connect(preview.input);preview.output.connect(dest);
    const chunks=[],recorder=new MediaRecorder(dest.stream);recorder.ondataavailable=e=>chunks.push(e.data);
    await ctx.resume();const recordStart=ctx.currentTime;recorder.start();await audio.play();const playStart=ctx.currentTime;
    let gateStart=null,gateEnd=null,mediaAtEnd=null;
    const timer=setInterval(()=>{
      if(gateStart===null && audio.currentTime>=.7){gateStart=ctx.currentTime;preview.setReplacement(true);}
      if(gateStart!==null && gateEnd===null && audio.currentTime>=1.7){gateEnd=ctx.currentTime;mediaAtEnd=audio.currentTime;preview.setReplacement(false);}
    },10);
    await new Promise((resolve,reject)=>{audio.onended=resolve;audio.onerror=()=>reject(Error('media error'));setTimeout(()=>reject(Error('media timeout')),10000);});
    clearInterval(timer);await new Promise(resolve=>setTimeout(resolve,150));await new Promise(resolve=>{recorder.onstop=resolve;recorder.stop();});
    const blob=new Blob(chunks,{type:recorder.mimeType}),encoded=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result.split(',')[1]);r.onerror=()=>reject(r.error);r.readAsDataURL(blob);});
    preview.dispose();src.disconnect();await ctx.close();URL.revokeObjectURL(url);
    return {encoded,playOffset:playStart-recordStart,gateStart:gateStart-recordStart,gateEnd:gateEnd-recordStart,mediaAtEnd};
   },{base64,enabled});
   const file=path.join(dir,`capture-${enabled}.webm`);fs.writeFileSync(file,Buffer.from(data.encoded,'base64'));
   const raw=execFileSync('ffmpeg',['-v','error','-i',file,'-ac','1','-ar','48000','-f','f32le','-'],{maxBuffer:4*1024*1024});const pcm=new Float32Array(raw.buffer,raw.byteOffset,raw.length/4);
   const gate=rms(pcm,data.gateStart+.15),post660=power(pcm,data.gateEnd+.07,660),post440=power(pcm,data.gateEnd+.07,440),late880=power(pcm,data.playOffset+2.2,880),late440=power(pcm,data.playOffset+2.2,440);
   assert.ok(data.mediaAtEnd>=1.7 && data.mediaAtEnd<1.9,JSON.stringify(data));
   assert.ok(gate< -55 && post660-post440>18 && late880-late440>18,JSON.stringify({enabled,gate,post660,post440,late880,late440,...data,encoded:undefined}));
   console.log(`Experimental live preview ${enabled?'hall':'bypass'}: gate ${gate.toFixed(1)} dB, resumed 660 ${post660.toFixed(1)} dB, later 880 ${late880.toFixed(1)} dB`);
  }
 }finally{await browser.close();fs.rmSync(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
