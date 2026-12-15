// Compare the browser's HTML media-element playback with its decoded PCM for
// checked MP3 variants. Only relative cue timing is measured: recorder startup
// can prepend silence. This is not a substitute for Android-device testing.
const {chromium}=require('playwright');
const {spawn,execFileSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vc-mp3-timing-'));
const variants=[['cbr441',44100,['-b:a','128k']],['vbr480',48000,['-q:a','4']],['no-xing',44100,['-b:a','128k','-write_xing','0']]];
for(const [name,rate,args] of variants)execFileSync('ffmpeg',['-v','error','-f','lavfi','-i',`aevalsrc=if(between(t\\,0.4\\,0.7)+between(t\\,1.2\\,1.5)+between(t\\,2.1\\,2.4)\\,0.25*sin(2*PI*660*t)\\,0):s=${rate}:d=2.8`,'-c:a','libmp3lame',...args,'-y',path.join(dir,name+'.mp3')]);
function onsets(pcm,rate) {const block=Math.round(rate*.01),active=[];for(let p=0;p+block<=pcm.length;p+=block){let sum=0;for(let i=0;i<block;i++)sum+=pcm[p+i]*pcm[p+i];active.push(Math.sqrt(sum/block)>.025);}
 const out=[];let off=0;for(let i=0;i<active.length;i++){if(!active[i])off++;else{if(off>=10)out.push(i*.01);off=0;}}return out;}
(async()=>{const server=spawn(process.execPath,['scripts/serve.js'],{env:{...process.env,PORT:'3123'},stdio:['ignore','pipe','inherit']});let browser;
try{
 await new Promise((resolve,reject)=>{server.stdout.on('data',d=>{if(d.toString().includes('preview on port'))resolve();});server.on('error',reject);server.on('exit',c=>reject(Error('server exit '+c)));});
 browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});const page=await browser.newPage({acceptDownloads:true});await page.goto('http://127.0.0.1:3123');
 for(const [name] of variants){
  // Use an isolated input without changing an editor project.
  await page.evaluate(()=>{const input=document.createElement('input');input.type='file';input.id='mp3Fixture';document.body.append(input);});
  await page.setInputFiles('#mp3Fixture',path.join(dir,name+'.mp3'));
  const decoded=await page.evaluate(async()=>{const file=document.querySelector('#mp3Fixture').files[0],buf=await window.VoiceCutOfflineMp3Decoder.decode(file,48000,{maxPcmBytes:16*1024*1024});return Array.from(buf.getChannelData(0));});
  const download=page.waitForEvent('download');
  await page.evaluate(async()=>{const file=document.querySelector('#mp3Fixture').files[0],ctx=new AudioContext({sampleRate:48000}),dest=ctx.createMediaStreamDestination(),el=new Audio(URL.createObjectURL(file));
   const src=ctx.createMediaElementSource(el);src.connect(dest);src.connect(ctx.destination);const chunks=[],rec=new MediaRecorder(dest.stream);rec.ondataavailable=e=>chunks.push(e.data);rec.start();await ctx.resume();await el.play();await new Promise(resolve=>el.onended=resolve);await new Promise(resolve=>{rec.onstop=resolve;rec.stop();});
   const a=document.createElement('a');a.href=URL.createObjectURL(new Blob(chunks));a.download='element.webm';document.body.append(a);a.click();await ctx.close();});
  const out=path.join(dir,name+'.webm');await(await download).saveAs(out);
  const raw=execFileSync('ffmpeg',['-v','error','-i',out,'-ac','1','-ar','48000','-f','f32le','-'],{maxBuffer:3*1024*1024}),pcm=new Float32Array(raw.buffer,raw.byteOffset,raw.length/4);
  const a=onsets(decoded,48000),b=onsets(pcm,48000);assert.equal(a.length,3,`decoded cue count ${name}: ${a}`);assert.equal(b.length,3,`element cue count ${name}: ${b}`);
  for(let i=1;i<3;i++)assert.ok(Math.abs((a[i]-a[0])-(b[i]-b[0]))<.06,`cue timing ${name}: decoded ${a} playback ${b}`);
  console.log(`${name}: decoded cue onsets ${a}; element playback ${b}`);await page.locator('#mp3Fixture').evaluate(el=>el.remove());
 }
}finally{if(browser)await browser.close();server.kill();fs.rmSync(dir,{recursive:true,force:true});}})().catch(e=>{console.error(e);process.exitCode=1;});
