const {allowLegacyExport} = require('./legacy-export.cjs');
// Actual editor: remove a section, add 5% music and a WAV sound effect,
// save/reopen, request progress repeatedly and measure the exported tones.
// This is synthetic Chromium coverage, not physical Android or TalkBack.
const {chromium}=require('playwright');
const {spawn,execFileSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'voicecut-wave-cuts-'));
const ff=(...a)=>execFileSync('ffmpeg',['-v','error',...a]);
const video=path.join(dir,'video.mp4'),wave=path.join(dir,'music.wav'),mp3=path.join(dir,'music.mp3'),sfx=path.join(dir,'effect.wav');
ff('-f','lavfi','-i','testsrc2=size=320x180:rate=24:duration=7','-f','lavfi','-i','sine=frequency=440:duration=7','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac','-shortest','-y',video);
ff('-f','lavfi','-i','sine=frequency=660:duration=7','-c:a','pcm_s16le','-y',wave);
ff('-f','lavfi','-i','sine=frequency=660:duration=7','-c:a','libmp3lame','-y',mp3);
ff('-f','lavfi','-i','sine=frequency=880:duration=1','-c:a','pcm_s16le','-y',sfx);
function power(pcm,t,hz,n=9600){const start=Math.round(t*48000),w=2*Math.PI*hz/48000;assert.ok(start+n<=pcm.length);let re=0,im=0;for(let i=0;i<n;i++){re+=pcm[start+i]*Math.cos(w*i);im+=pcm[start+i]*Math.sin(w*i);}return 20*Math.log10(Math.max(1e-12,2*Math.hypot(re,im)/n));}
(async()=>{const server=spawn(process.execPath,['scripts/serve.js'],{env:{...process.env,PORT:'3122'},stdio:['ignore','pipe','inherit']});let browser;
try {
 await new Promise((resolve,reject)=>{server.stdout.on('data',d=>{if(d.toString().includes('preview on port'))resolve();});server.on('error',reject);server.on('exit',c=>reject(Error('server exit '+c)));});
 browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
 for(const mode of ['wave','mp3']) {
  const page=await browser.newPage({acceptDownloads:true});
  await page.addInitScript(()=>{
   const Native=window.AudioContext;window.AudioContext=class extends Native {constructor(...args){super(...args);window.testAudioContext=this;this.testCapture=this.createMediaStreamDestination();this.links=0;}};
   const connect=AudioNode.prototype.connect;AudioNode.prototype.connect=function(destination,...args){if(destination===this.context.destination && this.context.testCapture)connect.call(this,this.context.testCapture);if(destination===this.context.destination && this.context.testCapture)this.context.links++;return connect.call(this,destination,...args);};
  });
  await page.goto('http://127.0.0.1:3122');await page.setInputFiles('#fileVideo',video);
  await page.waitForFunction(()=>document.querySelector('#mainVideo').duration>6,{},{timeout:30000});
  await page.locator('#tab-edit').click();
  for(const [t,id] of [[2,'#btnMarkStart'],[4,'#btnMarkEnd']]){await page.locator('#mainVideo').evaluate((v,time)=>v.currentTime=time,t);await page.waitForFunction(time=>Math.abs(document.querySelector('#mainVideo').currentTime-time)<.02,t);await page.locator(id).click();}
  await page.locator('#btnDeleteMarked').click();await page.locator('#mainVideo').evaluate(v=>v.currentTime=0);
  await page.setInputFiles('#fileAudio',mode==='wave'?wave:mp3);
  await page.waitForFunction(()=>document.querySelector('#statusText').textContent.includes('Music Track 1 added'),{},{timeout:30000});
  await page.locator('#tab-clips').click();await page.locator('#timelineContainer .clip[aria-label*="music."]').press('Enter');
  await page.locator('#selVolumeSlider').evaluate(el=>{el.value='5';el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));});
  await page.locator('#tab-audio').click();await page.locator('#subSfx').click();
  const [chooser]=await Promise.all([page.waitForEvent('filechooser'),(async()=>{await page.locator('#btnAddSfx').click();await page.locator('#soundLibraryFiles').click();})()]);await chooser.setFiles(sfx);
  await page.waitForFunction(()=>document.querySelector('#statusText').textContent.includes('Sound effect Track 1 added'),{},{timeout:30000});
  await page.locator('#tab-clips').click();await page.locator('#timelineContainer .clip[aria-label*="effect."]').press('Enter');
  await page.locator('#selStartTime').fill('00:00:01');await page.locator('#selStartTime').press('Tab');
  await page.locator('#btnSaveProject').click();await page.waitForFunction(()=>document.querySelector('#statusText').textContent==='Project saved.',{},{timeout:30000});
  await page.goto('http://127.0.0.1:3122/#/library');await page.locator('#libraryList [data-open-project]').first().click({timeout:30000});
  await page.locator('#editorScreen:not(.hidden)').waitFor();await page.waitForFunction(()=>document.querySelector('#mainVideo').duration>6,{},{timeout:30000});
  await page.evaluate(()=>{document.querySelector('#mainVideo').currentTime=0;window.previewChunks=[];window.previewRecorder=new MediaRecorder(window.testAudioContext.testCapture.stream);previewRecorder.ondataavailable=e=>previewChunks.push(e.data);previewRecorder.start();});
  await page.locator('#btnPlay').click();await page.waitForTimeout(2700);
  const previewDownload=page.waitForEvent('download');
  await page.evaluate(async()=>{document.querySelector('#btnPause').click();await new Promise(resolve=>{previewRecorder.onstop=resolve;previewRecorder.stop();});const a=document.createElement('a');a.href=URL.createObjectURL(new Blob(previewChunks));a.download='preview.webm';document.body.append(a);a.click();});
  const preview=path.join(dir,mode+'-preview.webm');await(await previewDownload).saveAs(preview);
  const previewRaw=execFileSync('ffmpeg',['-v','error','-i',preview,'-ac','1','-ar','48000','-f','f32le','-'],{maxBuffer:4*1024*1024}),previewPcm=new Float32Array(previewRaw.buffer,previewRaw.byteOffset,previewRaw.length/4);
  // Before the first export the video element can reach speakers directly,
  // so compare the captured music track itself, not the uncaptured video.
  const previewLevels=[];for(let t=.2;t+.2<previewPcm.length/48000;t+=.2){const x=power(previewPcm,t,660);if(x>-60)previewLevels.push(x);}
  assert.ok(previewLevels.length>3,'preview music must be audible');
  const previewMusic=previewLevels.sort((a,b)=>a-b)[Math.floor(previewLevels.length/2)];
  await page.locator('#tab-export').click();await page.locator('#exportFormat').selectOption('mp4');
  await page.evaluate(()=>{window.progressClicks=0;window.progressTimer=setInterval(()=>{if(!document.querySelector('#btnCancelExport').disabled){document.querySelector('#btnReadExportProgress').click();window.progressClicks++;}},300);});
  for(let attempt=1;attempt<=2;attempt++) {
   await allowLegacyExport(page); await page.locator('#btnDoExport').click();
   await page.waitForFunction(()=>window.VoiceCutDebug?.lastExport?.audioMode && document.querySelector('#mainVideo').currentTime>.5,{},{timeout:30000});
   const engine=await page.evaluate(()=>window.VoiceCutDebug.lastExport.audioMode);
   assert.equal(engine,'offline',`expected independent audio for ${mode}`);
   assert.equal(await page.locator('#btnReadAudioMethod').isEnabled(),true,'audio method is accessible during export');
   assert.match(await page.locator('#btnReadAudioMethod').evaluate(el=>{el.click();return document.querySelector('#statusText').textContent;}),/Export audio method: independent mixing/);
   await page.evaluate(async()=>window.testAudioContext.suspend());
   await page.waitForFunction(()=>/^(Export complete|Export failed)/.test(document.querySelector('#exportStatus').textContent),{},{timeout:60000});
   const state=await page.evaluate(()=>({status:document.querySelector('#exportStatus').textContent,diag:window.VoiceCutDebug.lastExport.diag,clicks:window.progressClicks}));
   assert.match(state.status,/^Export complete/);assert.ok(state.clicks>5,'progress was requested throughout');
   assert.match(await page.locator('#btnReadAudioMethod').evaluate(el=>{el.click();return document.querySelector('#statusText').textContent;}),/Last export attempt audio method: independent mixing/);
   const pending=page.waitForEvent('download');await page.locator('#btnDownloadExported').click();const out=path.join(dir,`${mode}-${attempt}.mp4`);await(await pending).saveAs(out);
   const raw=execFileSync('ffmpeg',['-v','error','-i',out,'-ac','1','-ar','48000','-f','f32le','-'],{maxBuffer:4*1024*1024}),pcm=new Float32Array(raw.buffer,raw.byteOffset,raw.length/4);
   assert.ok(Math.abs(pcm.length/48000-5)<.2,'edited output duration');
   const relative=power(pcm,.5,660)-power(pcm,.5,440),music=[.5,1.5,2.5,3.5,4.3].map(t=>power(pcm,t,660));
   assert.ok(Math.abs(relative-20*Math.log10(.05))<3,`5% music relative level ${relative} dB`);
   assert.ok(Math.abs(power(pcm,.5,660)-previewMusic)<2,`export music must match preview ${previewMusic} dB`);
   assert.ok(Math.max(...music)-Math.min(...music)<7,`music remains stable: ${music}`);
   assert.ok(power(pcm,1.2,880)>-27 && power(pcm,3,880)<-45,'effect occurs only in its chosen interval');
   console.log(`${mode} attempt ${attempt}: ${engine}, preview music ${previewMusic.toFixed(2)} dB, export relative ${relative.toFixed(2)} dB, music ${music.map(x=>x.toFixed(2))}, ${state.clicks} progress requests`);
  }
  await page.evaluate(()=>clearInterval(window.progressTimer));await page.close();
 }
}finally{if(browser)await browser.close();server.kill();fs.rmSync(dir,{recursive:true,force:true});}})().catch(e=>{console.error(e);process.exitCode=1;});
