// Real editor cleanup with forced short chunks, retained ranges and comparison.
const {chromium}=require('playwright');const {spawn,execFileSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'voicecut-cleanup-'));const video=path.join(dir,'video.mp4');
execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=s=320x180:r=24:d=6','-f','lavfi','-i','sine=frequency=440:duration=6','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-shortest','-y',video]);
(async()=>{const server=spawn(process.execPath,['scripts/serve.js'],{env:{...process.env,PORT:'3118'},stdio:['ignore','pipe','inherit']});let browser;
try{await new Promise((resolve,reject)=>{server.stdout.on('data',d=>{if(d.toString().includes('preview on port'))resolve();});server.on('error',reject);server.on('exit',c=>reject(Error('server exit '+c)));});
 browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});const page=await browser.newPage();
 await page.goto('http://127.0.0.1:3118/#/editor?dev-chunk-seconds=2');await page.setInputFiles('#fileVideo',video);await page.waitForFunction(()=>document.querySelector('#mainVideo').duration>5,{},{timeout:30000});
 await page.locator('#tab-edit').click();await page.locator('#mainVideo').evaluate(v=>v.currentTime=2);await page.waitForFunction(()=>Math.abs(document.querySelector('#mainVideo').currentTime-2)<.02);await page.locator('#btnMarkStart').click();
 await page.locator('#mainVideo').evaluate(v=>v.currentTime=3);await page.waitForFunction(()=>Math.abs(document.querySelector('#mainVideo').currentTime-3)<.02);await page.locator('#btnMarkEnd').click();await page.locator('#btnDeleteMarked').click();
 for(const residual of [100,0,100]){
  await page.locator('#tab-cleanup').click();await page.locator('#enhanceMode').selectOption('device');await page.locator('#globalNoiseReduction').selectOption('medium');
  await page.locator('#noiseLeftSlider').evaluate((el,v)=>{el.value=String(v);el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));},residual);
  await page.locator('#speechBoostSlider').evaluate(el=>{el.value='0';el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));});
  await page.locator('#btnAIEnhanceOriginal').click();await page.waitForFunction(()=>!document.querySelector('#btnApplyEnhanced').classList.contains('hidden') || document.querySelector('#aiProgressText').textContent.startsWith('Processing stopped'),{},{timeout:60000});
  assert.equal(await page.locator('#btnApplyEnhanced').isVisible(),true,await page.locator('#aiProgressText').textContent());
  const result=await page.evaluate(async()=>{const ctx=new AudioContext();try{const dec=async id=>ctx.decodeAudioData(await(await fetch(document.querySelector(id).src)).arrayBuffer());const a=await dec('#aiOriginalAudio'),b=await dec('#aiEnhancedAudio');let difference=0,power=0,max=0;for(let i=0;i<Math.min(a.length,b.length);i++){const x=a.getChannelData(0)[i],y=b.getChannelData(0)[i];difference+=(x-y)**2;power+=x*x;max=Math.max(max,Math.abs(x-y));}return {lengthA:a.length,lengthB:b.length,error:Math.sqrt(difference/Math.max(power,1e-20)),max,text:document.querySelector('#aiResultText').textContent};}finally{await ctx.close();}});
  assert.match(result.text,/Checked in \d+ parts/,'must exercise chunked cleanup');assert.equal(result.lengthA,result.lengthB,'kept preview durations match');
  if(residual===100)assert.ok(result.error<.001,`100% original balance must match original comparison: ${JSON.stringify(result)}`);
  console.log(`cleanup residual ${residual}%: comparison relative RMS error ${result.error.toFixed(6)}, max ${result.max.toFixed(6)}; ${result.text}`);
  await page.locator('#btnCloseAI').click();await page.waitForFunction(()=>!document.querySelector('#aiProcessingDialog').open);
 }
 await page.close();
}finally{if(browser)await browser.close();server.kill();fs.rmSync(dir,{recursive:true,force:true});}})().catch(e=>{console.error(e);process.exitCode=1;});
