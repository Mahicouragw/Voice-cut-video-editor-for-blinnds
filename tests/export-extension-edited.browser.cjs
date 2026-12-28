const {allowLegacyExport} = require('./legacy-export.cjs');
// Verify an extended real-media export after a cut, per-range speed edit and
// existing freeze frame. This is not an Android or TalkBack device test.
const {chromium}=require('playwright');
const {spawn,execFileSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const format=process.env.EXTENSION_FORMAT||'mp4',trials=Number(process.env.EXTENSION_TRIALS||2);
assert.ok(['mp4','webm'].includes(format));
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'voicecut-extension-edited-'));
const ff=(...a)=>execFileSync('ffmpeg',['-v','error',...a]);
const vid=path.join(dir,'video.mp4'),music=path.join(dir,'music.m4a');
ff('-f','lavfi','-i','testsrc2=s=320x180:r=24:d=5','-f','lavfi','-i','sine=frequency=440:duration=5','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac','-shortest','-y',vid);
ff('-f','lavfi','-i','sine=frequency=660:duration=3','-c:a','aac','-y',music);
function power(pcm,time,hz){const start=Math.round(time*48000),n=12000,w=2*Math.PI*hz/48000;let re=0,im=0;assert.ok(start+n<=pcm.length);for(let i=0;i<n;i++){const x=pcm[start+i];re+=x*Math.cos(w*i);im+=x*Math.sin(w*i);}return 20*Math.log10(Math.max(1e-12,2*Math.hypot(re,im)/n));}
(async()=>{
  const server=spawn(process.execPath,['scripts/serve.js'],{env:{...process.env,PORT:'3106'},stdio:['ignore','pipe','inherit']});
  let browser;
  try {
    await new Promise((resolve,reject)=>{server.stdout.on('data',d=>{if(d.toString().includes('preview on port'))resolve();});server.on('error',reject);server.on('exit',c=>reject(Error('server exit '+c)));});
    browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
    for(let run=1;run<=trials;run++) {
      const page=await browser.newPage({acceptDownloads:true});
      await page.goto('http://127.0.0.1:3106');await page.setInputFiles('#fileVideo',vid);
      await page.waitForFunction(()=>document.querySelector('#mainVideo').duration>4,{},{timeout:30000});
      await page.locator('#tab-edit').click();
      await page.locator('#mainVideo').evaluate(v=>v.currentTime=1);await page.waitForFunction(()=>document.querySelector('#mainVideo').currentTime>=.99);await page.locator('#btnMarkStart').click();
      await page.locator('#mainVideo').evaluate(v=>v.currentTime=2);await page.waitForFunction(()=>document.querySelector('#mainVideo').currentTime>=1.99);await page.locator('#btnMarkEnd').click();await page.locator('#btnDeleteMarked').click();
      await page.locator('#speedRangeStart').fill('00:00:02');await page.locator('#speedRangeEnd').fill('00:00:04');await page.locator('#speedRangeRate').selectOption('2');await page.locator('#btnApplySpeedRange').click();
      await page.locator('#mainVideo').evaluate(v=>v.currentTime=3.5);await page.waitForFunction(()=>document.querySelector('#mainVideo').currentTime>3.49);await page.locator('#freezeSeconds').fill('1');await page.locator('#btnAddFreeze').click();
      await page.locator('#mainVideo').evaluate(v=>v.currentTime=0);await page.setInputFiles('#fileAudio',music);
      await page.waitForFunction(()=>document.querySelector('#statusText').textContent.includes('Music Track 1 added'),{},{timeout:30000});
      await page.locator('#tab-clips').click();await page.locator('#timelineContainer .clip[aria-label*="music."]').press('Enter');
      await page.locator('#selStartTime').fill('00:00:02');await page.locator('#selStartTime').press('Tab');
      assert.equal(await page.locator('#selectedTrackOptions [data-track-option="extend"]').isVisible(),true);
      await page.locator('#tab-export').click();
      assert.match(await page.locator('#exportSummary').innerText(),/Expected export duration: 00:00:04/);
      await page.locator('#tab-clips').click();await page.locator('#selectedTrackOptions [data-track-option="extend"]').check();
      await page.locator('#tab-export').click();await page.locator('#exportFormat').selectOption(format);
      assert.match(await page.locator('#exportSummary').innerText(),/Expected export duration: 00:00:06/);
      await allowLegacyExport(page); await page.locator('#btnDoExport').click();
      await page.waitForFunction(()=>/^(Export complete|Export failed)/.test(document.querySelector('#exportStatus').textContent),{},{timeout:90000});
      assert.match(await page.locator('#exportStatus').innerText(),/^Export complete/);
      if(format==='mp4') assert.equal(await page.evaluate(()=>window.VoiceCutDebug?.lastExport?.diag?.engine),'direct');
      const pending=page.waitForEvent('download');await page.locator('#btnDownloadExported').click();const file=path.join(dir,`result${run}.${format}`);await(await pending).saveAs(file);
      const last=track=>{const info=JSON.parse(execFileSync('ffprobe',['-v','error','-select_streams',track,'-show_entries','packet=pts_time','-of','json',file],{encoding:'utf8'}));return Number(info.packets.at(-1)?.pts_time);};
      const a=last('a:0'),v=last('v:0');assert.ok(Math.abs(a-6)<.35&&Math.abs(v-6)<.35&&Math.abs(a-v)<.3,`track endpoints ${a}, ${v}`);
      const raw=execFileSync('ffmpeg',['-v','error','-i',file,'-map','0:a:0','-ac','1','-ar','48000','-f','f32le','-'],{maxBuffer:8*1024*1024});const pcm=new Float32Array(raw.buffer,raw.byteOffset,raw.length/4);
      for(const time of [3.5,4.5,5.2,5.5])assert.ok(power(pcm,time,660)>-35,`music missing at ${time} s`);
      console.log(`${format} edited trial ${run}: video=${v.toFixed(3)} audio=${a.toFixed(3)}, music continues through tail`);
      await page.close();
    }
  } finally {if(browser)await browser.close();server.kill();fs.rmSync(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
