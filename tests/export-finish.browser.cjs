const {allowLegacyExport} = require('./legacy-export.cjs');
// Regression for end-of-export status, cancellation and actual short-file retry.
const {chromium}=require('playwright');
const {spawn,execFileSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'voicecut-finish-'));
const video=path.join(dir,'video.mp4');
execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=320x180:rate=24:duration=5','-f','lavfi','-i','sine=frequency=440:duration=5','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac','-shortest','-y',video]);
(async()=>{
 const server=spawn(process.execPath,['scripts/serve.js'],{env:{...process.env,PORT:'3138'},stdio:['ignore','pipe','inherit']});let browser;
 try{
  await new Promise((resolve,reject)=>{server.stdout.on('data',d=>{if(d.toString().includes('preview on port'))resolve();});server.on('error',reject);server.on('exit',c=>reject(Error('server exit '+c)));});
  browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
  for(const mode of ['cancel-finishing','short-retry']) {
   const page=await browser.newPage({acceptDownloads:true});await page.goto('http://127.0.0.1:3138');
   await page.setInputFiles('#fileVideo',video);await page.waitForFunction(()=>document.querySelector('#mainVideo').duration>4,{},{timeout:30000});
   await page.locator('#tab-export').click();await page.locator('#exportFormat').selectOption('mp4');
   await page.evaluate(mode=>{
    const bar=document.querySelector('#exportProgressBar');bar.style.width='99%';bar.setAttribute('aria-valuenow','99');
    if(mode==='cancel-finishing'){
      const real=VideoEncoder.prototype.flush;let first=true;
      VideoEncoder.prototype.flush=async function(){
        if(first && document.querySelector('#exportStatus').textContent.startsWith('Finishing export')){
          first=false;window.waitingForFlush=true;await new Promise(resolve=>window.releaseFlush=resolve);
        }
        return real.call(this);
      };
    }else{
      const real=VoiceCutCore.exportLooksShort;let first=true;
      VoiceCutCore.exportLooksShort=(...args)=>{if(first){first=false;window.shortDetected=true;return true;}return real(...args);};
    }
   },mode);
   if (mode === 'short-retry') await allowLegacyExport(page); await page.locator('#btnDoExport').click();
   await page.waitForFunction(()=>document.querySelector('#btnCancelExport').disabled===false,{},{timeout:30000});
   const initial=await page.locator('#exportProgressBar').getAttribute('aria-valuenow');assert.ok(Number(initial)<99,'new attempt must not retain 99 percent');
   if(mode==='cancel-finishing'){
    await page.waitForFunction(()=>window.waitingForFlush,{},{timeout:30000});
    assert.match(await page.locator('#exportStatus').innerText(),/^Finishing export/);
    await page.locator('#btnReadExportProgress').click();
    assert.match(await page.locator('#statusText').innerText(),/Finishing export/);
    await page.locator('#btnCancelExport').click();
    assert.match(await page.locator('#exportStatus').innerText(),/^Export cancelled/);
    assert.equal(await page.locator('#btnDownloadExported').isVisible(),false);
    if (mode === 'short-retry') await allowLegacyExport(page); await page.locator('#btnDoExport').click();
    await page.waitForFunction(()=>!document.querySelector('#btnCancelExport').disabled,{},{timeout:30000});
    // The old encoder rejects after the second export has already started.
    await page.evaluate(()=>window.releaseFlush());
   }
   await page.waitForFunction(()=>/^(Export complete|Export failed)/.test(document.querySelector('#exportStatus').textContent),{},{timeout:60000});
   assert.match(await page.locator('#exportStatus').innerText(),/^Export complete/);
   if(mode==='short-retry'){
    assert.equal(await page.evaluate(()=>window.shortDetected),true);
    assert.equal(await page.evaluate(()=>window.VoiceCutDebug?.lastExport?.path),'recording','short direct file must actually reach recording fallback');
   }
   const pending=page.waitForEvent('download');await page.locator('#btnDownloadExported').click();const out=path.join(dir,mode+'.video');await(await pending).saveAs(out);
   const duration=Number(execFileSync('ffprobe',['-v','error','-show_entries','format=duration','-of','default=noprint_wrappers=1:nokey=1',out],{encoding:'utf8'}));
   assert.ok(Math.abs(duration-5)<.4,`export duration ${duration}`);
   console.log(`finish ${mode}: passed, duration ${duration}`);await page.close();
  }
 }finally{if(browser)await browser.close();server.kill();fs.rmSync(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
