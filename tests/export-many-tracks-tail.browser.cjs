const {allowLegacyExport} = require('./legacy-export.cjs');
// Synthetic 1080p test for an extended export with four music and four SFX
// tracks. Duration can be set to 146 for a roughly 2:29 output. This is not an
// Android or TalkBack test, and does not contain the user's media.
const {chromium}=require('playwright');
const {spawn,execFileSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const n=Number(process.env.MANY_DURATION||8), dir=fs.mkdtempSync(path.join(os.tmpdir(),'vc-many-tail-'));
const video=path.join(dir,'original.mp4'),music=path.join(dir,'music.mp3'),effect=path.join(dir,'effect.wav');
const ff=(...a)=>execFileSync('ffmpeg',['-v','error','-y',...a]);
ff('-f','lavfi','-i',`testsrc2=size=320x180:rate=30:duration=${n}`,'-f','lavfi','-i',`sine=frequency=440:duration=${n}`,'-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac','-shortest',video);
ff('-f','lavfi','-i',`sine=frequency=660:duration=${n+3}`,'-c:a','libmp3lame',music);
ff('-f','lavfi','-i','sine=frequency=1100:duration=4','-c:a','pcm_s16le',effect);
const time=t=>`${String(Math.floor(t/60)).padStart(2,'0')}:${String(Math.floor(t%60)).padStart(2,'0')}`;
(async()=>{
 const server=spawn(process.execPath,['scripts/serve.js'],{env:{...process.env,PORT:'3139'},stdio:['ignore','pipe','inherit']});let browser;
 try{
  await new Promise((resolve,reject)=>{server.stdout.on('data',d=>{if(d.toString().includes('preview on port'))resolve();});server.on('error',reject);server.on('exit',c=>reject(Error('server exit '+c)));});
  browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});const page=await browser.newPage({acceptDownloads:true});
  await page.goto('http://127.0.0.1:3139');
  if(process.env.MANY_LIVE==='1') await page.evaluate(()=>{window.VoiceCutOfflineProjectAudio=null;});
  await page.setInputFiles('#fileVideo',video);
  await page.waitForFunction(d=>document.querySelector('#mainVideo').duration>d-1,n,{timeout:30000});
  for(let i=1;i<=4;i++){
   await page.setInputFiles('#fileAudio',music);await page.waitForFunction(i=>document.querySelector('#statusText').textContent.includes(`Music Track ${i} added`),i,{timeout:30000});
  }
  await page.locator('#tab-audio').click();await page.locator('#subSfx').click();
  for(let i=1;i<=4;i++){
   const [chooser]=await Promise.all([page.waitForEvent('filechooser'),(async()=>{await page.locator('#btnAddSfx').click();await page.locator('#soundLibraryFiles').click();})()]);await chooser.setFiles(effect);
   await page.waitForFunction(i=>document.querySelector('#statusText').textContent.includes(`Sound effect Track ${i} added`),i,{timeout:30000});
  }
  await page.locator('#tab-clips').click();
  await page.locator('#timelineContainer .clip[aria-label^="Music Track 1."]').press('Enter');
  await page.locator('#selectedTrackOptions [data-track-option="extend"]').check();
  await page.locator('#tab-export').click();await page.locator('#exportResolution').selectOption('1080');await page.locator('#exportFps').selectOption('30');await page.locator('#exportFormat').selectOption('mp4');
  assert.match(await page.locator('#exportSummary').innerText(),/4 music \+ 0 voice-over \+ 4 sound effects/);
  if (process.env.MANY_LIVE === '1') await allowLegacyExport(page); await page.locator('#btnDoExport').click();
  await page.waitForFunction(()=>/^(Export complete|Export failed|Export cancelled)/.test(document.querySelector('#exportStatus').textContent),{},{timeout:(n+120)*1000});
  const result=await page.evaluate(()=>({status:document.querySelector('#exportStatus').textContent,diag:window.VoiceCutDebug?.lastExport?.diag,audioMode:window.VoiceCutDebug?.lastExport?.audioMode}));
  assert.match(result.status,/^Export complete/,JSON.stringify(result));
  if(process.env.MANY_LIVE==='1') assert.equal(result.audioMode,'live-capture');
  const d=page.waitForEvent('download');await page.locator('#btnDownloadExported').click();const out=path.join(dir,'result.mp4');await(await d).saveAs(out);
  const info=JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','stream=codec_type,width,height,duration','-of','json',out],{encoding:'utf8'}));
  const v=info.streams.find(x=>x.codec_type==='video'),a=info.streams.find(x=>x.codec_type==='audio');
  assert.ok(v.width===1920 && v.height===1080,JSON.stringify(info));
  assert.ok(Math.abs(Number(v.duration)-(n+3))<.6 && Math.abs(Number(a.duration)-(n+3))<.6,JSON.stringify(info));
  console.log('1080p many-track extended export:',JSON.stringify({result,video:v,audio:a}));
 }finally{if(browser)await browser.close();server.kill();fs.rmSync(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
