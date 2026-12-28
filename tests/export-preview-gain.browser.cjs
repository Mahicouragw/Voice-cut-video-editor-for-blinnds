const {allowLegacyExport} = require('./legacy-export.cjs');
// Regression for a reproduced bug: export normalization changed only the
// original track's persistent gain, so later previews were 3.5 dB louder.
// Capture the real editor's preview graph and inspect exported audio; this is
// synthetic Chromium, not a physical TalkBack/device test.
const {chromium}=require('playwright');
const {spawn,execFileSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vc-preview-gain-'));
const ff=(...args)=>execFileSync('ffmpeg',['-v','error',...args]);
const video=path.join(dir,'video.mp4'),music=path.join(dir,'music.m4a');
ff('-f','lavfi','-i','color=s=320x180:r=24:d=4','-f','lavfi','-i','sine=frequency=440:duration=4','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-shortest','-y',video);
ff('-f','lavfi','-i','sine=frequency=660:duration=4','-c:a','aac','-y',music);
function power(file,hz){const raw=execFileSync('ffmpeg',['-v','error','-i',file,'-ac','1','-ar','48000','-f','f32le','-'],{maxBuffer:1024*1024});const pcm=new Float32Array(raw.buffer,raw.byteOffset,raw.length/4),start=48000,n=48000,w=2*Math.PI*hz/48000;assert.ok(pcm.length>=start+n);let re=0,im=0;for(let i=0;i<n;i++){re+=pcm[start+i]*Math.cos(w*i);im+=pcm[start+i]*Math.sin(w*i);}return 20*Math.log10(Math.max(1e-12,2*Math.hypot(re,im)/n));}
(async()=>{
 const server=spawn(process.execPath,['scripts/serve.js'],{env:{...process.env,PORT:'3114'},stdio:['ignore','pipe','inherit']});let browser;
 try{
  await new Promise((resolve,reject)=>{server.stdout.on('data',d=>{if(d.toString().includes('preview on port'))resolve();});server.on('error',reject);server.on('exit',code=>reject(Error('server exit '+code)));});
  browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
  for(const format of ['mp4','webm']) {
   const page=await browser.newPage({acceptDownloads:true});
   await page.addInitScript(()=>{
    const Native=window.AudioContext;
    window.AudioContext=class extends Native {constructor(...args){super(...args);window.testCtx=this;this.testCapture=this.createMediaStreamDestination();}};
    const connect=AudioNode.prototype.connect;
    AudioNode.prototype.connect=function(destination,...args){if(destination===this.context.destination && this.context.testCapture)connect.call(this,this.context.testCapture);return connect.call(this,destination,...args);};
   });
   await page.goto('http://127.0.0.1:3114');
   await page.setInputFiles('#fileVideo',video);await page.waitForFunction(()=>document.querySelector('#mainVideo').duration>3,{},{timeout:30000});
   await page.setInputFiles('#fileAudio',music);await page.waitForFunction(()=>document.querySelector('#statusText').textContent.includes('Music Track 1 added'),{},{timeout:30000});
   await page.locator('#tab-clips').click();await page.locator('#timelineContainer .clip[aria-label*="music."]').press('Enter');
   await page.locator('#selVolumeSlider').evaluate(el=>{el.value='20';el.dispatchEvent(new Event('input',{bubbles:true}));});
   await page.locator('#tab-export').click();await page.locator('#exportFormat').selectOption(format);
   // Exercise the real-time graph in both containers, not the independent path.
   await page.evaluate(()=>{window.VoiceCutOfflineProjectAudio=null;});
   const results=[];
   for(const [i,normalize] of [false,true,false].entries()) {
    if(normalize)await page.locator('#exportNormalize').check();else await page.locator('#exportNormalize').uncheck();
    await allowLegacyExport(page); await page.locator('#btnDoExport').click();
    await page.waitForFunction(()=>/^(Export complete|Export failed)/.test(document.querySelector('#exportStatus').textContent),{},{timeout:60000});
    assert.match(await page.locator('#exportStatus').innerText(),/^Export complete/);
    const pending=page.waitForEvent('download');await page.locator('#btnDownloadExported').click();const output=path.join(dir,`${format}-export-${i}`);await(await pending).saveAs(output);
    await page.evaluate(()=>{document.querySelector('#mainVideo').currentTime=0;window.previewChunks=[];window.previewRecorder=new MediaRecorder(window.testCtx.testCapture.stream);window.previewRecorder.ondataavailable=e=>previewChunks.push(e.data);previewRecorder.start();});
    await page.locator('#btnPlay').click();await page.waitForTimeout(2700);
    const previewDownload=page.waitForEvent('download');
    await page.evaluate(async()=>{document.querySelector('#btnPause').click();await new Promise(resolve=>{previewRecorder.onstop=resolve;previewRecorder.stop();});const a=document.createElement('a');a.href=URL.createObjectURL(new Blob(previewChunks));a.download='preview.webm';document.body.append(a);a.click();});
    const preview=path.join(dir,`${format}-preview-${i}.webm`);await(await previewDownload).saveAs(preview);
    results.push({exportVoice:power(output,440),exportMusic:power(output,660),previewVoice:power(preview,440),previewMusic:power(preview,660)});
   }
   for(const r of results){assert.ok(Math.abs((r.previewMusic-r.previewVoice)-20*Math.log10(.2))<1,`preview balance ${JSON.stringify(r)}`);assert.ok(Math.abs((r.exportMusic-r.exportVoice)-20*Math.log10(.2))<1.5,`export balance ${JSON.stringify(r)}`);}
   for(const i of [1,2])for(const field of ['previewVoice','previewMusic'])assert.ok(Math.abs(results[i][field]-results[0][field])<1,`preview changed after export: ${JSON.stringify(results)}`);
   for(const field of ['exportVoice','exportMusic']){
    assert.ok(Math.abs(results[1][field]-results[0][field]-20*Math.log10(1.5))<1.5,`opt-in gain must affect the whole mix: ${JSON.stringify(results)}`);
    assert.ok(Math.abs(results[2][field]-results[0][field])<1,`turning it off must restore the export: ${JSON.stringify(results)}`);
   }
   console.log(`${format} preview/export measured dB: ${JSON.stringify(results)}`);await page.close();
  }
 }finally{if(browser)await browser.close();server.kill();fs.rmSync(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
