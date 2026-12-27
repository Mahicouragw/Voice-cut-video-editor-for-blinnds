const {allowLegacyExport} = require('./legacy-export.cjs');
// Original track volume/mute must still control processed original audio.
const {chromium}=require('playwright');const {spawn,execFileSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vc-enhanced-gain-'));const video=path.join(dir,'video.mp4');
execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=320x180:rate=24:duration=4','-f','lavfi','-i','sine=frequency=440:duration=4','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-shortest','-y',video]);
function power(pcm){let re=0,im=0;for(let i=0;i<48000;i++){const x=pcm[48000+i],ph=2*Math.PI*440*i/48000;re+=x*Math.cos(ph);im+=x*Math.sin(ph);}return 20*Math.log10(Math.max(1e-10,2*Math.hypot(re,im)/48000));}
(async()=>{const server=spawn(process.execPath,['scripts/serve.js'],{env:{...process.env,PORT:'3119'},stdio:['ignore','pipe','inherit']});let browser;
try{await new Promise((resolve,reject)=>{server.stdout.on('data',d=>{if(d.toString().includes('preview on port'))resolve();});server.on('error',reject);server.on('exit',c=>reject(Error('server exit '+c)));});browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
const page=await browser.newPage({acceptDownloads:true});await page.goto('http://127.0.0.1:3119');await page.setInputFiles('#fileVideo',video);await page.waitForFunction(()=>document.querySelector('#mainVideo').duration>3,{},{timeout:30000});
async function setVolume(v){await page.locator('#tab-clips').click();await page.locator('#origVolumeSlider').evaluate((el,n)=>{el.value=String(n);el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));},v);}
async function exportLevel(name){await page.locator('#tab-export').click();await page.locator('#exportFormat').selectOption('mp4');await allowLegacyExport(page); await page.locator('#btnDoExport').click();await page.waitForFunction(()=>/^(Export complete|Export failed)/.test(document.querySelector('#exportStatus').textContent),{},{timeout:60000});assert.match(await page.locator('#exportStatus').innerText(),/^Export complete/);const pending=page.waitForEvent('download');await page.locator('#btnDownloadExported').click();const file=path.join(dir,name+'.mp4');await(await pending).saveAs(file);const raw=execFileSync('ffmpeg',['-v','error','-i',file,'-ac','1','-ar','48000','-f','f32le','-'],{maxBuffer:4*1024*1024});return power(new Float32Array(raw.buffer,raw.byteOffset,raw.length/4));}
await setVolume(20);const before=await exportLevel('before');
await page.locator('#tab-cleanup').click();await page.locator('#enhanceMode').selectOption('device');await page.locator('#globalNoiseReduction').selectOption('medium');
for(const [id,value] of [['noiseLeftSlider',100],['speechBoostSlider',0]])await page.locator('#'+id).evaluate((el,v)=>{el.value=String(v);el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));},value);
await page.locator('#btnAIEnhanceOriginal').click();await page.locator('#btnApplyEnhanced:not(.hidden)').waitFor({timeout:60000});await page.locator('#btnApplyEnhanced').click();
const after=await exportLevel('after');console.log(`20% original before cleanup ${before.toFixed(2)} dB, after cleanup ${after.toFixed(2)} dB`);
assert.ok(Math.abs(before-after)<2,`cleanup must not ignore 20% original gain: ${before} vs ${after}`);
await setVolume(50);const fifty=await exportLevel('fifty');assert.ok(Math.abs((fifty-after)-20*Math.log10(2.5))<2,`processed original 50% gain ${fifty} vs 20% ${after}`);
await page.locator('#tab-clips').click();await page.locator('#btnMuteOrig').click();const mute=await exportLevel('mute');assert.ok(mute < -65,`processed original should mute: ${mute}`);
await page.locator('#btnSaveProject').click();await page.waitForFunction(()=>document.querySelector('#statusText').textContent==='Project saved.',{},{timeout:30000});
await page.goto('http://127.0.0.1:3119/#/library');await page.locator('#libraryList [data-open-project]').first().click({timeout:30000});await page.locator('#editorScreen:not(.hidden)').waitFor();await page.waitForFunction(()=>document.querySelector('#mainVideo').duration>3,{},{timeout:30000});
const reopened=await exportLevel('reopened');assert.ok(reopened<-65,`mute must persist after reopening: ${reopened}`);
await page.locator('#tab-clips').click();assert.equal(await page.locator('#btnMuteOrig').getAttribute('aria-pressed'),'true');await page.locator('#btnMuteOrig').click();
const unmuted=await exportLevel('unmuted');assert.ok(Math.abs(unmuted-fifty)<2,'unmute must restore the chosen level');
// Reapplying cleanup should replace the processed source rather than layering it.
await page.locator('#tab-cleanup').click();await page.locator('#btnAIEnhanceOriginal').click();await page.locator('#btnApplyEnhanced:not(.hidden)').waitFor({timeout:60000});await page.locator('#btnApplyEnhanced').click();
await page.locator('#tab-clips').click();assert.equal(await page.locator('#timelineContainer .clip[aria-label*="Processed Original Audio"]').count(),1);
const repeated=await exportLevel('repeated');assert.ok(Math.abs(repeated-fifty)<2,'reapplying cleanup must not stack processed originals or change volume');
// Emulate a legacy enhanced project: the processed clip gain, not the old
// original slider, was authoritative. Opening must preserve its audible gain.
await page.locator('#btnSaveProject').click();await page.waitForFunction(()=>document.querySelector('#statusText').textContent==='Project saved.',{},{timeout:30000});
await page.evaluate(async()=>{const p=await VoiceCutStorage.load();delete p.originalAudio.enhancedUsesOriginalVolume;delete p.originalAudio.enhancedUsesOriginalFades;delete p.originalAudio.enhancedMuted;p.originalAudio.volume=50;const c=p.clips.find(c=>c.isEnhancedOriginal);c.volume=35;await VoiceCutStorage.save(p);});
await page.goto('http://127.0.0.1:3119/#/library');await page.locator('#libraryList [data-open-project]').first().click({timeout:30000});await page.locator('#editorScreen:not(.hidden)').waitFor();await page.waitForFunction(()=>document.querySelector('#mainVideo').duration>3,{},{timeout:30000});
await page.locator('#tab-clips').click();assert.equal(await page.locator('#origVolumeSlider').inputValue(),'35','old project shows its actual saved clip gain');
const legacy=await exportLevel('legacy');assert.ok(Math.abs((legacy-fifty)-20*Math.log10(.35/.5))<2,`legacy processed gain preserved ${legacy}`);
await page.locator('#tab-cleanup').click();await page.locator('#btnAIEnhanceOriginal').click();await page.locator('#btnApplyEnhanced:not(.hidden)').waitFor({timeout:60000});await page.locator('#btnApplyEnhanced').click();
const legacyReapplied=await exportLevel('legacy-reapplied');assert.ok(Math.abs(legacyReapplied-legacy)<2,'legacy audible gain must survive reapplying cleanup');
await setVolume(20);const corrected=await exportLevel('legacy-adjusted');assert.ok(Math.abs(corrected-after)<2,'original volume controls take over when changed');
console.log(`unmuted ${unmuted.toFixed(2)} dB; repeated cleanup ${repeated.toFixed(2)} dB; legacy 35% ${legacy.toFixed(2)} dB; adjusted 20% ${corrected.toFixed(2)} dB`);
console.log(`processed original 50% ${fifty.toFixed(2)} dB, muted ${mute.toFixed(2)} dB, reopened ${reopened.toFixed(2)} dB`);await page.close();
}finally{if(browser)await browser.close();server.kill();fs.rmSync(dir,{recursive:true,force:true});}})().catch(e=>{console.error(e);process.exitCode=1;});
