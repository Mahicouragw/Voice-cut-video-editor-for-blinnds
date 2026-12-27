const {allowLegacyExport} = require('./legacy-export.cjs');
// Repeat a real 2x-range WebM export, inspecting video and audio packet PTS.
// Captures decoder and recorder timing to distinguish an early playhead from
// truncated recorder output. Injects modest main-thread work on odd trials.
const {chromium}=require('playwright');
const {execFileSync,spawn}=require('node:child_process');
const fs=require('node:fs'),path=require('node:path');
const assert=require('node:assert/strict');
const mode=process.env.SPEED_REPEAT_MODE||'default';
const dir=path.resolve('artifacts/speed-repeat',mode);fs.mkdirSync(dir,{recursive:true});
const source=path.join(dir,'source.mp4');
execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=size=320x180:rate=24:duration=3','-f','lavfi','-i','sine=frequency=440:duration=3','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-ar','48000','-shortest','-y',source]);
// A moving source is essential: a static blue frame cannot tell a frozen
// picture from a correct export. Compare decoded frames near both ends too.
function frameAt(file,time){
 return execFileSync('ffmpeg',['-v','error','-ss',String(time),'-i',file,'-frames:v','1','-vf','scale=160:90','-f','rawvideo','-pix_fmt','rgb24','-'],{maxBuffer:1024*1024});
}
function packets(file,track){const out=execFileSync('ffprobe',['-v','error','-select_streams',track,'-show_entries','packet=pts_time,duration_time','-of','json',file],{encoding:'utf8'});return JSON.parse(out).packets;}
(async()=>{
 const server=spawn(process.execPath,['scripts/serve.js'],{env:{...process.env,PORT:'3104'},stdio:['ignore','pipe','inherit']});let browser;
 try{
  await new Promise((resolve,reject)=>{server.stdout.on('data',d=>{if(d.toString().includes('preview on port'))resolve();});server.on('error',reject);server.on('exit',c=>reject(Error('server exited '+c)));});
  browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
  const failures=[];
  for(let n=1;n<=16;n++){
   const page=await browser.newPage({acceptDownloads:true});
   try{
    await page.goto('http://127.0.0.1:3104');await page.setInputFiles('#fileVideo',source);
    await page.waitForFunction(()=>document.querySelector('#mainVideo').duration>2,{}, {timeout:30000});
    await page.locator('#speedRangeStart').fill('00:01');await page.locator('#speedRangeEnd').fill('00:02');await page.locator('#speedRangeRate').selectOption('2');await page.locator('#btnApplySpeedRange').click();
    await page.waitForFunction(()=>document.querySelector('#statusText').textContent.includes('Speed 2x applied'),{}, {timeout:30000});
    await page.locator('#tab-export').click();await page.locator('#exportFormat').selectOption('webm');
    await page.evaluate(({load,mode})=>{
      const v=document.querySelector('#mainVideo');window.__trace=[];window.__chunks=[];
      const add=()=>window.__trace.push([+performance.now().toFixed(1),+v.currentTime.toFixed(3),v.playbackRate,v.paused,v.ended]);
      for(const ev of ['play','playing','pause','ended','ratechange','waiting','seeked'])v.addEventListener(ev,()=>{add();window.__trace.at(-1).push(ev);});
      const tick=()=>{if(!document.querySelector('#btnCancelExport').disabled)add();requestAnimationFrame(tick);};requestAnimationFrame(tick);
      const Native=window.MediaRecorder;window.MediaRecorder=class extends Native{
        constructor(stream,opts){
          if(mode.includes('vp8')) opts={...opts,mimeType:'video/webm;codecs=vp8,opus'};
          if(mode.includes('vp9')) opts={...opts,mimeType:'video/webm;codecs=vp9,opus'};
          super(stream,opts);
          this.addEventListener('dataavailable',e=>window.__chunks.push([+performance.now().toFixed(1),e.data.size,e.timecode]));
        }
        start(timeslice){ return mode.includes('no-slice') ? super.start() : super.start(timeslice); }
      };
      if(load)setInterval(()=>{const t=performance.now();while(performance.now()-t<25){}},130);
    },{load:n%2===1,mode});
    await allowLegacyExport(page); await page.locator('#btnDoExport').click();
    await page.waitForFunction(()=>/^(Export complete|Export failed)/.test(document.querySelector('#exportStatus').textContent)||document.querySelector('#statusText').textContent.includes('Export failed'),{}, {timeout:60000});
    const data=await page.evaluate(()=>({status:document.querySelector('#exportStatus').textContent,trace:window.__trace,chunks:window.__chunks,previewDuration:document.querySelector('#exportedVideo').duration}));
    if(!data.status.startsWith('Export complete'))throw Error(`export failed: ${data.status}`);
    const pending=page.waitForEvent('download');await page.locator('#btnDownloadExported').click();
    const file=path.join(dir,`speed-${n}.webm`);await(await pending).saveAs(file);
    const v=packets(file,'v:0'),a=packets(file,'a:0');
    const lastV=Number(v.at(-1)?.pts_time),lastA=Number(a.at(-1)?.pts_time);
    const firstV=Number(v[0]?.pts_time), firstA=Number(a[0]?.pts_time);
    const earlyFrame=frameAt(file,0.3), lateFrame=frameAt(file,2.2);
    const hasMotion=earlyFrame.length>0&&earlyFrame.length===lateFrame.length&&!earlyFrame.equals(lateFrame);
    // The expected output is 2.5 seconds (one second of the source runs
    // at double speed). The last packet is normally a frame or audio packet
    // before the end. Do not let a nearly half-second-short picture pass.
    const expected=2.5, tolerance=0.3;
    const good=Number.isFinite(lastV)&&Number.isFinite(lastA)&&
      lastV>=expected-tolerance&&lastV<=expected+tolerance&&
      lastA>=expected-tolerance&&lastA<=expected+tolerance&&
      Math.abs(lastV-lastA)<=tolerance&&v.length>15&&hasMotion;
    console.log(`mode=${mode} trial ${n} load=${n%2===1} bytes=${fs.statSync(file).size} v=${firstV}..${lastV}/${v.length} a=${firstA}..${lastA}/${a.length} motion=${hasMotion} preview=${data.previewDuration} status=${data.status}`);
    if(!good){failures.push(`trial ${n} v=${lastV} a=${lastA}`);console.log('TRACE',JSON.stringify(data.trace.filter((x,i)=>x.length>5||i%15===0||i===data.trace.length-1)));console.log('CHUNKS',JSON.stringify(data.chunks));}
   }catch(e){failures.push(`trial ${n}: ${e.message}`);console.log('FAIL',e.stack);}
   finally{await page.close();}
  }
  assert.deepEqual(failures,[],`${failures.length} speed exports failed: ${failures.join('; ')}`);
  // When VP9 is unavailable the compatibility recorder may still lose video.
  // Check that the completion message and screen-reader announcement warn
  // users rather than silently implying that this fallback is verified.
  if(mode==='default') {
   const page=await browser.newPage();
   try {
    await page.goto('http://127.0.0.1:3104');await page.setInputFiles('#fileVideo',source);
    await page.waitForFunction(()=>document.querySelector('#mainVideo').duration>2,{}, {timeout:30000});
    await page.locator('#tab-export').click();await page.locator('#exportFormat').selectOption('webm');
    await page.evaluate(()=>{const native=MediaRecorder.isTypeSupported.bind(MediaRecorder);MediaRecorder.isTypeSupported=mime=>!mime.includes('vp9')&&native(mime);});
    await allowLegacyExport(page); await page.locator('#btnDoExport').click();
    await page.waitForFunction(()=>/^(Export complete|Export failed)/.test(document.querySelector('#exportStatus').textContent),{}, {timeout:60000});
    await page.waitForFunction(()=>document.querySelector('#aria-live-assertive').textContent.includes('picture may stop early'),{}, {timeout:5000});
    const messages=await page.evaluate(()=>({status:document.querySelector('#exportStatus').textContent,announced:document.querySelector('#aria-live-assertive').textContent}));
    assert.match(messages.status,/picture may stop early.*preview the whole video/i);
    assert.match(messages.announced,/picture may stop early.*preview the whole video/i);
   } finally { await page.close(); }
  }
 }finally{if(browser)await browser.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
