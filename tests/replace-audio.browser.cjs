const {allowLegacyExport} = require('./legacy-export.cjs');
// Replace selected music and sound effects without duplicating timeline clips.
const {chromium}=require('playwright');const {spawn,execFileSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vc-replace-audio-'));const ff=(...a)=>execFileSync('ffmpeg',['-v','error',...a]);
const video=path.join(dir,'video.mp4');ff('-f','lavfi','-i','color=s=320x180:r=24:d=6','-f','lavfi','-i','sine=frequency=440:duration=6','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-shortest','-y',video);
const files={};for(const [name,hz,len] of [['musicOld',660,8],['musicShort',700,2],['musicLong',720,9],['effectOld',880,3],['effectShort',990,1],['effectLong',1100,5]]){files[name]=path.join(dir,name+'.m4a');ff('-f','lavfi','-i',`sine=frequency=${hz}:duration=${len}`,'-c:a','aac','-y',files[name]);}
function power(pcm,t,hz){const start=Math.round(t*48000),n=9600,w=2*Math.PI*hz/48000;let re=0,im=0;for(let i=0;i<n;i++){re+=pcm[start+i]*Math.cos(w*i);im+=pcm[start+i]*Math.sin(w*i);}return 20*Math.log10(Math.max(1e-12,2*Math.hypot(re,im)/n));}
(async()=>{const server=spawn(process.execPath,['scripts/serve.js'],{env:{...process.env,PORT:'3116'},stdio:['ignore','pipe','inherit']});let browser;
try{
 await new Promise((resolve,reject)=>{server.stdout.on('data',d=>{if(d.toString().includes('preview on port'))resolve();});server.on('error',reject);server.on('exit',c=>reject(Error('server exit '+c)));});browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
 for(let trial=1;trial<=2;trial++){
  const page=await browser.newPage({acceptDownloads:true});await page.goto('http://127.0.0.1:3116');await page.setInputFiles('#fileVideo',video);
  await page.waitForFunction(()=>document.querySelector('#mainVideo').duration>5,{},{timeout:30000});
  await page.setInputFiles('#fileAudio',files.musicOld);await page.waitForFunction(()=>document.querySelector('#statusText').textContent.includes('Music Track 1 added'),{},{timeout:30000});
  await page.locator('#tab-clips').click();let music=page.locator('#timelineContainer .clip[aria-label*="musicOld."]');const musicId=await music.getAttribute('data-clip-id');await music.press('Enter');
  await page.locator('#selStartTime').fill('00:00:02');await page.locator('#selStartTime').press('Tab');
  await page.locator('#selVolumeSlider').evaluate(el=>{el.value='20';el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));});
  assert.equal(await page.locator('#selectedTrackOptions [data-track-option="extend"]').isVisible(),true);assert.equal(await page.locator('#selectedTrackOptions [data-track-option="extend"]').isChecked(),false);
  async function replace(file,name){const [chooser]=await Promise.all([page.waitForEvent('filechooser'),page.locator('#selReplaceAudio').click()]);await chooser.setFiles(file);await page.waitForFunction(n=>document.querySelector('#selectedClipInfo').textContent.includes(n),name,{timeout:30000});}
  await replace(files.musicShort,'musicShort');assert.equal(await page.locator('#selectedTrackOptions [data-track-option="extend"]').count(),0,'shorter replacement no longer overflows');
  await replace(files.musicLong,'musicLong');
  await page.locator('#btnUndo').click();assert.match(await page.locator('#selectedClipInfo').innerText(),/musicShort/);
  await page.locator('#btnRedo').click();assert.match(await page.locator('#selectedClipInfo').innerText(),/musicLong/);
  assert.equal(await page.locator('#selectedTrackOptions [data-track-option="extend"]').isVisible(),true);assert.equal(await page.locator('#selectedTrackOptions [data-track-option="extend"]').isChecked(),false);
  assert.equal(await page.locator('#selStartTime').inputValue(),'00:00:02');assert.equal(await page.locator('#selVolumeSlider').inputValue(),'20');
  assert.equal(await page.locator('#timelineContainer .clip[aria-label^="Music Track"]').count(),1);assert.equal(await page.locator('#timelineContainer .clip[aria-label*="musicLong."]').getAttribute('data-clip-id'),musicId);
  await page.locator('#tab-audio').click();await page.locator('#subSfx').click();let [chooser]=await Promise.all([page.waitForEvent('filechooser'),(async()=>{await page.locator('#btnAddSfx').click();await page.locator('#soundLibraryFiles').click();})()]);await chooser.setFiles(files.effectOld);
  await page.waitForFunction(()=>document.querySelector('#statusText').textContent.includes('Sound effect Track 1 added'),{},{timeout:30000});
  await page.locator('#tab-clips').click();const effect=page.locator('#timelineContainer .clip[aria-label*="effectOld."]'),effectId=await effect.getAttribute('data-clip-id');await effect.press('Enter');
  await page.locator('#selStartTime').fill('00:00:04');await page.locator('#selStartTime').press('Tab');
  await page.locator('#selectedTrackOptions [data-track-option="extend"]').check();await page.locator('#selectedTrackOptions [data-track-option="replace"]').check();
  await page.locator('#selectedTrackOptions label').filter({hasText:'Original video audio'}).locator('input').check();
  await replace(files.effectShort,'effectShort');assert.equal(await page.locator('#selectedTrackOptions [data-track-option="extend"]').count(),0);
  await replace(files.effectLong,'effectLong');assert.equal(await page.locator('#selectedTrackOptions [data-track-option="extend"]').isChecked(),true);
  assert.equal(await page.locator('#selectedTrackOptions [data-track-option="replace"]').isChecked(),true);
  assert.equal(await page.locator('#selectedTrackOptions label').filter({hasText:'Original video audio'}).locator('input').isChecked(),true);
  assert.equal(await page.locator('#selStartTime').inputValue(),'00:00:04');assert.equal(await page.locator('#timelineContainer .clip[aria-label^="Sound effect Track"]').count(),1);
  assert.equal(await page.locator('#timelineContainer .clip[aria-label*="effectLong."]').getAttribute('data-clip-id'),effectId);
  await page.locator('#btnSaveProject').click();await page.waitForFunction(()=>document.querySelector('#statusText').textContent==='Project saved.',{},{timeout:30000});
  const saved=await page.evaluate(async()=>{const p=await VoiceCutStorage.load();return p.clips.map(c=>({id:c.id,name:c.name,count:c.replacedSources?.length||0,files:(c.replacedSources||[]).map(x=>x.file.name)}));});
  assert.deepEqual(saved.find(c=>c.id===musicId).files,['musicOld.m4a','musicShort.m4a']);assert.deepEqual(saved.find(c=>c.id===effectId).files,['effectOld.m4a','effectShort.m4a']);
  await page.goto('http://127.0.0.1:3116/#/library');await page.locator('#libraryList [data-open-project]').first().click({timeout:30000});
  await page.locator('#editorScreen:not(.hidden)').waitFor();await page.waitForFunction(()=>document.querySelector('#mainVideo').duration>5,{},{timeout:30000});
  await page.locator('#tab-clips').click();await page.locator('#timelineContainer .clip[aria-label*="effectLong."]').press('Enter');
  assert.equal(await page.locator('#selectedTrackOptions [data-track-option="extend"]').isChecked(),true);
  assert.equal(await page.locator('#selectedTrackOptions label').filter({hasText:'Original video audio'}).locator('input').isChecked(),true);
  assert.equal(await page.locator('#timelineContainer .clip[aria-label*="musicLong."]').getAttribute('data-clip-id'),musicId);
  await page.locator('#tab-export').click();assert.match(await page.locator('#exportSummary').innerText(),/Expected export duration: 00:00:09/);
  await page.locator('#exportFormat').selectOption('mp4');await allowLegacyExport(page); await page.locator('#btnDoExport').click();
  await page.waitForFunction(()=>/^(Export complete|Export failed)/.test(document.querySelector('#exportStatus').textContent),{},{timeout:90000});assert.match(await page.locator('#exportStatus').innerText(),/^Export complete/);
  const pending=page.waitForEvent('download');await page.locator('#btnDownloadExported').click();const out=path.join(dir,`out-${trial}.mp4`);await(await pending).saveAs(out);
  const raw=execFileSync('ffmpeg',['-v','error','-i',out,'-ac','1','-ar','48000','-f','f32le','-'],{maxBuffer:4*1024*1024}),pcm=new Float32Array(raw.buffer,raw.byteOffset,raw.length/4);
  assert.ok(power(pcm,4.3,1100)>-35 && power(pcm,4.3,880)<-45,'new effect replaces old audio, not a duplicate');
  assert.ok(power(pcm,4.3,440)<-45,'replacement setting silences selected original audio');
  console.log(`replacement trial ${trial}: identities preserved; new effect ${power(pcm,4.3,1100).toFixed(1)} dB, old ${power(pcm,4.3,880).toFixed(1)} dB`);
  await page.close();
 }
}finally{if(browser)await browser.close();server.kill();fs.rmSync(dir,{recursive:true,force:true});}})().catch(e=>{console.error(e);process.exitCode=1;});
