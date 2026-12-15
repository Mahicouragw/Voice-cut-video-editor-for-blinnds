// Real editor: cut a source, add quiet music, save/reopen, export repeatedly.
// Synthetic Chromium coverage; this does not simulate physical TalkBack.
const {chromium}=require('playwright');
const {spawn,execFileSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'voicecut-offline-cuts-'));
const ff=(...args)=>execFileSync('ffmpeg',['-v','error',...args]);
const video=path.join(dir,'video.mp4'),music=path.join(dir,'music.m4a');
ff('-f','lavfi','-i','testsrc2=size=320x180:rate=24:duration=7',
 '-f','lavfi','-i','sine=frequency=440:duration=2','-f','lavfi','-i','sine=frequency=990:duration=2','-f','lavfi','-i','sine=frequency=550:duration=3',
 '-filter_complex','[1:a][2:a][3:a]concat=n=3:v=0:a=1[a]','-map','0:v','-map','[a]',
 '-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac','-y',video);
ff('-f','lavfi','-i','sine=frequency=660:duration=7','-c:a','aac','-y',music);
function power(pcm,t,hz,n=9600){const start=Math.round(t*48000),w=2*Math.PI*hz/48000;assert.ok(start+n<=pcm.length);let re=0,im=0;for(let i=0;i<n;i++){re+=pcm[start+i]*Math.cos(w*i);im+=pcm[start+i]*Math.sin(w*i);}return 20*Math.log10(Math.max(1e-12,2*Math.hypot(re,im)/n));}
(async()=>{const server=spawn(process.execPath,['scripts/serve.js'],{env:{...process.env,PORT:'3117'},stdio:['ignore','pipe','inherit']});let browser;
try{
 await new Promise((resolve,reject)=>{server.stdout.on('data',d=>{if(d.toString().includes('preview on port'))resolve();});server.on('error',reject);server.on('exit',c=>reject(Error('server exit '+c)));});
 browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
 for(let session=1;session<=3;session++){
  const secondCut = session===3, outputDuration=secondCut ? 4 : 5;
  const page=await browser.newPage({acceptDownloads:true});
  await page.addInitScript(()=>{const Native=window.AudioContext;window.AudioContext=class extends Native {constructor(...args){super(...args);window.testAudioContext=this;}};});
  await page.goto('http://127.0.0.1:3117');await page.setInputFiles('#fileVideo',video);
  await page.waitForFunction(()=>document.querySelector('#mainVideo').duration>6,{},{timeout:30000});
  await page.locator('#tab-edit').click();
  await page.locator('#mainVideo').evaluate(v=>v.currentTime=2);await page.waitForFunction(()=>Math.abs(document.querySelector('#mainVideo').currentTime-2)<.02);await page.locator('#btnMarkStart').click();
  await page.locator('#mainVideo').evaluate(v=>v.currentTime=4);await page.waitForFunction(()=>Math.abs(document.querySelector('#mainVideo').currentTime-4)<.02);await page.locator('#btnMarkEnd').click();await page.locator('#btnDeleteMarked').click();
  if(secondCut){
   await page.locator('#mainVideo').evaluate(v=>v.currentTime=5);await page.waitForFunction(()=>Math.abs(document.querySelector('#mainVideo').currentTime-5)<.02);await page.locator('#btnMarkStart').click();
   await page.locator('#mainVideo').evaluate(v=>v.currentTime=6);await page.waitForFunction(()=>Math.abs(document.querySelector('#mainVideo').currentTime-6)<.02);await page.locator('#btnMarkEnd').click();await page.locator('#btnDeleteMarked').click();
  }
  await page.locator('#mainVideo').evaluate(v=>v.currentTime=0);await page.setInputFiles('#fileAudio',music);
  await page.waitForFunction(()=>document.querySelector('#statusText').textContent.includes('Music Track 1 added'),{},{timeout:30000});
  await page.locator('#tab-clips').click();await page.locator('#timelineContainer .clip[aria-label*="music."]').press('Enter');
  await page.locator('#selVolumeSlider').evaluate(el=>{el.value='5';el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));});
  await page.locator('#btnSaveProject').click();await page.waitForFunction(()=>document.querySelector('#statusText').textContent==='Project saved.',{},{timeout:30000});
  await page.goto('http://127.0.0.1:3117/#/library');await page.locator('#libraryList [data-open-project]').first().click({timeout:30000});
  await page.locator('#editorScreen:not(.hidden)').waitFor();await page.waitForFunction(()=>document.querySelector('#mainVideo').duration>6,{},{timeout:30000});
  await page.locator('#tab-export').click();await page.locator('#exportFormat').selectOption('mp4');
  for(let attempt=1;attempt<=2;attempt++){
   await page.locator('#btnDoExport').click();
   await page.waitForFunction(()=>window.VoiceCutDebug?.lastExport?.audioMode==='offline' && document.querySelector('#mainVideo').currentTime>.6,{},{timeout:30000});
   await page.evaluate(async()=>window.testAudioContext.suspend());
   await page.waitForFunction(()=>/^(Export complete|Export failed)/.test(document.querySelector('#exportStatus').textContent),{},{timeout:60000});
   const state=await page.evaluate(()=>({status:document.querySelector('#exportStatus').textContent,diag:window.VoiceCutDebug?.lastExport?.diag}));
   assert.match(state.status,/^Export complete/);assert.equal(state.diag.audioTrack,'offline');assert.equal(state.diag.audioContext,'suspended');
   const pending=page.waitForEvent('download');await page.locator('#btnDownloadExported').click();const file=path.join(dir,`${session}-${attempt}.mp4`);await(await pending).saveAs(file);
   const raw=execFileSync('ffmpeg',['-v','error','-i',file,'-ac','1','-ar','48000','-f','f32le','-'],{maxBuffer:4*1024*1024}),pcm=new Float32Array(raw.buffer,raw.byteOffset,raw.length/4);
   assert.ok(Math.abs(pcm.length/48000-outputDuration)<.2,'audio duration after cut');
   const frame=(src,t)=>execFileSync('ffmpeg',['-v','error','-ss',String(t),'-i',src,'-frames:v','1','-vf','scale=80:46','-pix_fmt','rgb24','-f','rawvideo','-']);
   const difference=(a,b)=>{assert.equal(a.length,b.length);let total=0;for(let j=0;j<a.length;j++)total+=Math.abs(a[j]-b[j]);return total/a.length;};
   const actual=frame(file,2.7),kept=frame(video,4.7),deleted=frame(video,2.7);
   assert.ok(difference(actual,kept)<difference(actual,deleted),'picture must follow the retained video after the cut');
   if(secondCut)assert.ok(difference(frame(file,3.4),frame(video,6.4)) < difference(frame(file,3.4),frame(video,5.4)),'picture must follow the retained video after a second cut');
   assert.ok(power(pcm,.5,440)>-25 && power(pcm,2.5,550)>-25,'source changes from 440 Hz to 550 Hz across the cut');
   assert.ok(power(pcm,2.5,990)<-48,'deleted 990 Hz region must not reappear');
   const levels=[];for(let t=.3;t<outputDuration-.3;t+=.2)levels.push(power(pcm,t,660,4800));
   const min=Math.min(...levels),max=Math.max(...levels),median=[...levels].sort((a,b)=>a-b)[Math.floor(levels.length/2)];assert.ok(min>-48&&min>median-6&&max<median+6,`music must stay continuous around cut: ${min}/${max}`);
   console.log(`session ${session} export ${attempt}: audio ${(pcm.length/48000).toFixed(3)}s, music range ${min.toFixed(2)}..${max.toFixed(2)}dB; offline with output suspended`);
  }
  await page.close();
 }
}finally{if(browser)await browser.close();server.kill();fs.rmSync(dir,{recursive:true,force:true});}})().catch(e=>{console.error(e);process.exitCode=1;});
