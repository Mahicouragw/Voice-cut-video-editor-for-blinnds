// Integrated exporter safety: cancellation cannot revive a stale preparation,
// and a stopped picture must not produce an apparently successful file.
const {chromium}=require('playwright');
const {spawn,execFileSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'voicecut-offline-safety-'));
const video=path.join(dir,'video.mp4');
execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=320x180:rate=24:duration=5','-f','lavfi','-i','sine=frequency=440:duration=5','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac','-shortest','-y',video]);
(async()=>{
 const server=spawn(process.execPath,['scripts/serve.js'],{env:{...process.env,PORT:'3110'},stdio:['ignore','pipe','inherit']});let browser;
 try{
  await new Promise((resolve,reject)=>{server.stdout.on('data',d=>{if(d.toString().includes('preview on port'))resolve();});server.on('error',reject);server.on('exit',c=>reject(Error('server exit '+c)));});
  browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
  for(const mode of ['plain-no-overlays','cuts-no-overlays','decode-failure','cancel-restart','stalled-picture','speed-edits','speed-with-deleted-range','speed-with-effects']) {
   const page=await browser.newPage({acceptDownloads:true});await page.goto('http://127.0.0.1:3110');
   await page.setInputFiles('#fileVideo',video);await page.waitForFunction(()=>document.querySelector('#mainVideo').duration>4,{},{timeout:30000});
   if(mode==='cuts-no-overlays') {
    for(const [start,end] of [['00:00','00:01'],['00:02','00:03'],['00:04','00:05']]) {
     await page.locator('#delRangeStart').fill(start);await page.locator('#delRangeEnd').fill(end);
     await page.locator('#btnDeleteRange').click();
    }
   }
   if(mode.endsWith('no-overlays')) await page.evaluate(()=>{
    window.MediaRecorder=new Proxy(window.MediaRecorder,{construct(){window.testLiveCapture=true;throw Error('Live recording invoked');}});
    AudioContext.prototype.createMediaStreamDestination=()=>{window.testLiveCapture=true;throw Error('Live audio graph invoked');};
   });
   if(mode.startsWith('speed-')) {
    if(mode!=='speed-edits') {
     await page.locator('#delRangeStart').fill('00:03');await page.locator('#delRangeEnd').fill('00:04');
     await page.locator('#btnDeleteRange').click();
    }
    await page.locator('#speedRangeStart').fill('00:01');await page.locator('#speedRangeEnd').fill('00:02');
    await page.locator('#speedRangeRate').selectOption('2');await page.locator('#btnApplySpeedRange').click();
    await page.evaluate(()=>{
     window.MediaRecorder=new Proxy(window.MediaRecorder,{construct(){window.testLiveCapture=true;throw Error('Live recording invoked');}});
     AudioContext.prototype.createMediaStreamDestination=()=>{window.testLiveCapture=true;throw Error('Live audio graph invoked');};
    });
   }
   if(mode==='speed-with-effects') {
    await page.locator('#tab-captions').click();
    await page.locator('#btnAddCaption').click();
    await page.locator('#captionStart').fill('0');await page.locator('#captionEnd').fill('2');
    await page.locator('#captionText').fill('Export verification');await page.locator('#btnSaveCaption').click();
    await page.locator('#captionStyle').selectOption('gold');
    await page.evaluate(()=>{
     const real=VoiceCutCaptions.draw;
     VoiceCutCaptions.draw=(ctx,text,w,h,style)=>{
      if(text==='Export verification' && style==='gold') window.testStyledCaption=true;
      return real(ctx,text,w,h,style);
     };
    });
   }
   await page.locator('#tab-export').click();await page.locator('#exportFormat').selectOption('mp4');
   if(mode==='speed-with-effects') {
    await page.locator('#exportPanPoints').fill('0.5, -100\n1.5, 100\n2.5, -100');
    await page.locator('#exportCutFade').fill('0.15');await page.locator('#exportCutFade').press('Tab');
   }
   if(mode==='cancel-restart') await page.evaluate(()=>{
    const real=window.VoiceCutOfflineMp4Decoder.decode;let first=true;
    window.VoiceCutOfflineMp4Decoder.decode=async(...args)=>{
      if(first){first=false;window.testDecoderStarted=true;await new Promise(resolve=>window.releaseOldPreparation=resolve);}
      return real(...args);
    };
   });
   if(mode==='decode-failure') await page.evaluate(()=>{
    window.VoiceCutOfflineMp4Decoder.decode=async()=>{throw Error('Test offline decode failure');};
    const original=window.MediaRecorder;
    window.MediaRecorder=new Proxy(original,{construct(){window.testLiveCapture=true;throw Error('Live capture must not start');}});
   });
   await page.locator('#btnDoExport').click();
   if(mode==='decode-failure') {
    await page.waitForFunction(()=>document.querySelector('#exportStatus').textContent.includes('No live audio was recorded'),{},{timeout:15000});
    assert.equal(await page.evaluate(()=>window.testLiveCapture),undefined);
    assert.equal(await page.locator('#btnDownloadExported').isVisible(),false);
   } else if(mode==='cancel-restart') {
    await page.waitForFunction(()=>window.testDecoderStarted,{},{timeout:10000});
    await page.locator('#btnCancelExport').click();assert.match(await page.locator('#exportStatus').innerText(),/^Export cancelled/);
    await page.locator('#btnDoExport').click();await page.evaluate(()=>window.releaseOldPreparation());
    await page.waitForFunction(()=>/^(Export complete|Export failed)/.test(document.querySelector('#exportStatus').textContent),{},{timeout:60000});
    const state=await page.evaluate(()=>({status:document.querySelector('#exportStatus').textContent,diag:window.VoiceCutDebug?.lastExport?.diag}));
    assert.match(state.status,/^Export complete/);assert.equal(state.diag.audioTrack,'offline');
    const pending=page.waitForEvent('download');await page.locator('#btnDownloadExported').click();const out=path.join(dir,'restarted.mp4');await(await pending).saveAs(out);
    const duration=Number(execFileSync('ffprobe',['-v','error','-show_entries','format=duration','-of','default=noprint_wrappers=1:nokey=1',out],{encoding:'utf8'}));
    assert.ok(Math.abs(duration-5)<.3,`restarted export duration ${duration}`);
   } else if(mode.startsWith('speed-') || mode.endsWith('no-overlays')) {
    await page.waitForFunction(()=>/^(Export complete|Export failed)/.test(document.querySelector('#exportStatus').textContent),{},{timeout:45000});
    assert.match(await page.locator('#exportStatus').innerText(),/^Export complete/);
    assert.equal(await page.evaluate(()=>window.VoiceCutDebug.lastExport.diag.audioTrack),'offline');
    assert.equal(await page.evaluate(()=>window.testLiveCapture),undefined);
    const download=page.waitForEvent('download');await page.locator('#btnDownloadExported').click();
    const out=path.join(dir,'speed.mp4');await(await download).saveAs(out);
    const tracks=JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','stream=codec_type,duration','-of','json',out],{encoding:'utf8'})).streams;
    const expected={'plain-no-overlays':5,'cuts-no-overlays':2,'speed-with-deleted-range':3.5,'speed-edits':4.5,'speed-with-effects':3.5}[mode];
    for(const type of ['audio','video']) assert.ok(Math.abs(Number(tracks.find(t=>t.codec_type===type)?.duration)-expected)<.25,JSON.stringify(tracks));
    if(mode==='speed-with-effects') {
     assert.equal(await page.evaluate(()=>window.testStyledCaption),true);
     const raw=execFileSync('ffmpeg',['-v','error','-i',out,'-map','0:a:0','-ac','2','-ar','48000','-f','f32le','-'],{maxBuffer:4*1024*1024});
     function energy(time,c) {
      let sum=0;for(let i=Math.round((time-.06)*48000);i<Math.round((time+.06)*48000);i++) sum+=raw.readFloatLE((i*2+c)*4)**2;
      return sum;
     }
     for(const [time,ch] of [[.5,0],[1.5,1],[2.5,0]]) assert.ok(energy(time,ch)>8*energy(time,1-ch),`stereo energy at ${time}s`);
    }
   }else{
    await page.waitForFunction(()=>window.VoiceCutDebug?.lastExport?.audioMode==='offline' && document.querySelector('#mainVideo').currentTime>1,{},{timeout:30000});
    await page.evaluate(()=>document.querySelector('#mainVideo').pause());
    await page.waitForFunction(()=>document.querySelector('#exportStatus').textContent.startsWith('Export failed'),{},{timeout:8000});
    assert.match(await page.locator('#exportStatus').innerText(),/picture stopped or lost sync/i);
    assert.equal(await page.locator('#btnDownloadExported').isVisible(),false,'no damaged file may be offered');
   }
   console.log(`offline editor safety ${mode}: passed`);await page.close();
  }
 }finally{if(browser)await browser.close();server.kill();fs.rmSync(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
