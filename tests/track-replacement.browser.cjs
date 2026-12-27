const {allowLegacyExport} = require('./legacy-export.cjs');
// Non-destructive SFX replacement, tested in actual MP4 and WebM exports.
const {chromium}=require('playwright');const {spawn,execFileSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vc-sfx-replacement-'));const ff=(...a)=>execFileSync('ffmpeg',['-v','error',...a]);
const vid=path.join(dir,'video.mp4');ff('-f','lavfi','-i','color=s=320x180:r=24:d=6','-f','lavfi','-i','sine=frequency=440:duration=6','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-shortest','-y',vid);
const files={};for(const [name,hz,len] of [['music',660,6],['effectA',1100,3],['effectB',880,3]]){files[name]=path.join(dir,name+'.m4a');ff('-f','lavfi','-i',`sine=frequency=${hz}:duration=${len}`,'-c:a','aac','-y',files[name]);}
function power(pcm,t,hz){const start=Math.round(t*48000),n=9600,w=2*Math.PI*hz/48000;assert.ok(start+n<=pcm.length);let re=0,im=0;for(let i=0;i<n;i++){re+=pcm[start+i]*Math.cos(w*i);im+=pcm[start+i]*Math.sin(w*i);}return 20*Math.log10(Math.max(1e-12,2*Math.hypot(re,im)/n));}
(async()=>{const server=spawn(process.execPath,['scripts/serve.js'],{env:{...process.env,PORT:'3115'},stdio:['ignore','pipe','inherit']});let browser;
try{
 await new Promise((resolve,reject)=>{server.stdout.on('data',d=>{if(d.toString().includes('preview on port'))resolve();});server.on('error',reject);server.on('exit',c=>reject(Error('server exit '+c)));});browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
 const repeats=Number(process.env.TRACK_TRIALS||1);
 for(const format of ['mp4','webm'])for(let trial=1;trial<=repeats;trial++)for(const mode of ['off','separate','overlap']){
  const page=await browser.newPage({acceptDownloads:true});await page.goto('http://127.0.0.1:3115');await page.setInputFiles('#fileVideo',vid);
  await page.waitForFunction(()=>document.querySelector('#mainVideo').duration>5,{},{timeout:30000});
  await page.setInputFiles('#fileAudio',files.music);await page.waitForFunction(()=>document.querySelector('#statusText').textContent.includes('Music Track 1 added'),{},{timeout:30000});
  for(const [i,name] of [[1,'effectA'],[2,'effectB']]){
   await page.locator('#tab-audio').click();await page.locator('#subSfx').click();
   const [chooser]=await Promise.all([page.waitForEvent('filechooser'),(async()=>{await page.locator('#btnAddSfx').click();await page.locator('#soundLibraryFiles').click();})()]);await chooser.setFiles(files[name]);
   await page.waitForFunction(n=>document.querySelector('#statusText').textContent.includes(`Sound effect Track ${n} added`),i,{timeout:30000});
   assert.equal(await page.locator('#sfxTracksList [data-track-option="replace"]').nth(i-1).isChecked(),false,'new effect replacement defaults off');
   assert.equal(await page.locator('#sfxTracksList [data-track-option="replace"]').nth(i-1).evaluate(el=>document.activeElement===el),true,'new effect option receives focus');
   await page.locator('#tab-clips').click();await page.locator(`#timelineContainer .clip[aria-label*="${name}."]`).press('Enter');
   await page.locator('#selStartTime').fill(i===1?'00:00:02':'00:00:03');await page.locator('#selStartTime').press('Tab');
   if(mode!=='off'){
    await page.locator('#selectedTrackOptions [data-track-option="replace"]').check();
    assert.equal(await page.locator('#selectedTrackOptions [data-track-option="replace"]').evaluate(el=>document.activeElement===el),true,'focus survives re-render');
    assert.equal(await page.locator('#selectedTrackOptions [data-track-option="target"]:checked').count(),0,'no tracks are implicitly selected');
    const label=i===1 || mode==='overlap'?'Original video audio':'Music music';
    await page.locator('#selectedTrackOptions label').filter({hasText:label}).locator('input').check();
   }
  }
  await page.locator('#tab-export').click();
  assert.equal(await page.locator('#section-export [data-track-option]').count(),0,'track options are not in export');
  await page.locator('#exportFormat').selectOption(format);await allowLegacyExport(page); await page.locator('#btnDoExport').click();
  await page.waitForFunction(()=>/^(Export complete|Export failed)/.test(document.querySelector('#exportStatus').textContent),{},{timeout:90000});
  assert.match(await page.locator('#exportStatus').innerText(),/^Export complete/);
  if(format==='mp4')assert.equal(await page.evaluate(()=>window.VoiceCutDebug?.lastExport?.diag?.audioTrack),'offline');
  const pending=page.waitForEvent('download');await page.locator('#btnDownloadExported').click();const out=path.join(dir,`${format}-${trial}-${mode}`);await(await pending).saveAs(out);
  const raw=execFileSync('ffmpeg',['-v','error','-i',out,'-ac','1','-ar','48000','-f','f32le','-'],{maxBuffer:4*1024*1024}),pcm=new Float32Array(raw.buffer,raw.byteOffset,raw.length/4);
  const level=(t,hz)=>power(pcm,t,hz);for(const hz of [440,660])assert.ok(level(1,hz)>-35,'both original and music start');
  assert.ok(level(2.3,1100)>-35&&level(3.3,880)>-35,'both sound effects play at their positions');
  if(mode==='off'){for(const t of [2.3,3.3,5.3])for(const hz of [440,660])assert.ok(level(t,hz)>-35,`normal mix ${t}/${hz}`);}
  else if(mode==='separate'){
   assert.ok(level(2.3,440)<-45 && level(3.3,440)<-45 && level(5.3,440)>-35,'original is silenced only during effect A');
   assert.ok(level(2.3,660)>-35 && level(3.3,660)<-45 && level(5.3,660)<-45,'music is silenced only during effect B');
  }else{
   for(const t of [2.3,3.3,5.3])assert.ok(level(t,440)<-45 && level(t,660)>-35,'overlapping replacement union silences only original');
  }
  console.log(`${format} ${mode} trial ${trial}: original ${[1,2.3,3.3,5.3].map(t=>level(t,440).toFixed(1))} music ${[1,2.3,3.3,5.3].map(t=>level(t,660).toFixed(1))}`);
  await page.close();
 }
}finally{if(browser)await browser.close();server.kill();fs.rmSync(dir,{recursive:true,force:true});}})().catch(e=>{console.error(e);process.exitCode=1;});
