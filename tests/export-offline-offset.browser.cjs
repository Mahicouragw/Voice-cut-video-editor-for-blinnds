// Real editor export: an MP4 whose original sound starts later than its video.
// The offline path must preserve the delay and the independently placed music.
const {chromium}=require('playwright');
const {spawn,execFileSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'voicecut-export-offset-'));
const ff=(...args)=>execFileSync('ffmpeg',['-v','error',...args]);
const video=path.join(dir,'video.mp4'),music=path.join(dir,'music.m4a');
ff('-f','lavfi','-i','testsrc2=size=320x180:rate=24:duration=5','-itsoffset','1','-f','lavfi','-i','sine=frequency=440:duration=4','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac','-y',video);
ff('-f','lavfi','-i','sine=frequency=660:duration=5','-c:a','aac','-y',music);
function power(pcm,t,hz){const start=Math.round(t*48000),n=9600,w=2*Math.PI*hz/48000;let re=0,im=0;for(let i=0;i<n;i++){re+=pcm[start+i]*Math.cos(w*i);im+=pcm[start+i]*Math.sin(w*i);}return 20*Math.log10(Math.max(1e-12,2*Math.hypot(re,im)/n));}
(async()=>{
 const server=spawn(process.execPath,['scripts/serve.js'],{env:{...process.env,PORT:'3109'},stdio:['ignore','pipe','inherit']});let browser;
 try {
  await new Promise((resolve,reject)=>{server.stdout.on('data',d=>{if(d.toString().includes('preview on port'))resolve();});server.on('error',reject);server.on('exit',c=>reject(Error('server exit '+c)));});
  browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
  for(let run=1;run<=2;run++) {
   const page=await browser.newPage({acceptDownloads:true});await page.goto('http://127.0.0.1:3109');
   await page.setInputFiles('#fileVideo',video);await page.waitForFunction(()=>document.querySelector('#mainVideo').duration>4,{},{timeout:30000});
   await page.setInputFiles('#fileAudio',music);await page.waitForFunction(()=>document.querySelector('#statusText').textContent.includes('Music Track 1 added'),{},{timeout:30000});
   await page.locator('#tab-export').click();await page.locator('#exportFormat').selectOption('mp4');await page.locator('#btnDoExport').click();
   await page.waitForFunction(()=>/^(Export complete|Export failed)/.test(document.querySelector('#exportStatus').textContent),{},{timeout:60000});
   const result=await page.evaluate(()=>({status:document.querySelector('#exportStatus').textContent,diag:window.VoiceCutDebug?.lastExport?.diag}));
   assert.match(result.status,/^Export complete/);assert.equal(result.diag.audioTrack,'offline');
   const pending=page.waitForEvent('download');await page.locator('#btnDownloadExported').click();const file=path.join(dir,`export-${run}.mp4`);await(await pending).saveAs(file);
   const raw=execFileSync('ffmpeg',['-v','error','-i',file,'-map','0:a:0','-ac','1','-ar','48000','-f','f32le','-'],{maxBuffer:4*1024*1024});const pcm=new Float32Array(raw.buffer,raw.byteOffset,raw.length/4);
   const early=power(pcm,.25,440),after=power(pcm,1.3,440),musicEarly=power(pcm,.25,660),musicLate=power(pcm,4,660);
   assert.ok(early<after-25,`delayed original must not start early: ${early} vs ${after}`);
   assert.ok(after>-35 && musicEarly>-35 && musicLate>-35,`original and music must remain audible: ${after} ${musicEarly} ${musicLate}`);
   console.log(`offset export trial ${run}: original early ${early.toFixed(1)} dB, later ${after.toFixed(1)} dB; music ${musicEarly.toFixed(1)}/${musicLate.toFixed(1)} dB`);
   await page.close();
  }
 }finally{if(browser)await browser.close();server.kill();fs.rmSync(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
