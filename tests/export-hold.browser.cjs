const {allowLegacyExport} = require('./legacy-export.cjs');
// Real-media regression: separately added continuous music, including a
// deliberately forced direct-export hold. Inspect the decoded file in short
// windows, not just its average loudness. Run with ffmpeg and Playwright Chrome.
const { chromium } = require('playwright');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

(async () => {
  const dir = path.resolve('artifacts/export-hold'); fs.mkdirSync(dir, { recursive: true });
  const video = path.join(dir, 'source.mp4'), music = path.join(dir, 'music.wav');
  execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','color=c=blue:s=320x180:r=24:d=6', '-f','lavfi','-i','sine=frequency=440:duration=6', '-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-shortest','-y',video]);
  execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','sine=frequency=660:duration=6','-ac','2','-ar','48000','-y',music]);
  const server = spawn(process.execPath, ['scripts/serve.js'], { env:{...process.env, PORT:'3102'}, stdio:['ignore','pipe','inherit'] });
  let browser;
  try {
    await new Promise((resolve,reject) => { server.stdout.on('data',d=>{if(d.toString().includes('preview on port')) resolve();}); server.on('error',reject); server.on('exit',code=>reject(new Error('server exited '+code))); });
    browser = await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
    for (const {format, mode} of [{format:'mp4',mode:'forced'},{format:'mp4',mode:'delayed'},{format:'webm',mode:'normal'}]) {
      const page = await browser.newPage({acceptDownloads:true});
      if (mode === 'delayed') await page.addInitScript(() => {
        // Delay actual worklet messages while the audio thread keeps running.
        // Deliver them FIFO so the exporter sees a real, recoverable queue.
        const Native = window.AudioWorkletNode;
        const descriptor = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage');
        window.testDelayedBlocks = {started:false, delivered:0};
        window.AudioWorkletNode = class extends Native {
          constructor(context, name, options) {
            super(context, name, options);
            if (name !== 'voicecut-export-tap') return;
            const port=this.port; let handler, buffering=false, completed=false, pending=[];
            Object.defineProperty(port,'onmessage',{configurable:true,get:()=>handler,set:fn=>{
              handler=fn;
              descriptor.set.call(port, event=>{
                if (!completed && !buffering && document.querySelector('#mainVideo').currentTime > 1.5) {
                  buffering=true; window.testDelayedBlocks.started=true;
                  setTimeout(()=>{completed=true;buffering=false;const q=pending;pending=[];for(const e of q){window.testDelayedBlocks.delivered++;handler.call(port,e);}},700);
                }
                if(buffering) pending.push(event); else handler.call(port,event);
              });
            }});
          }
        };
      });
      await page.goto('http://127.0.0.1:3102');
      // This regression deliberately exercises live capture and its holds.
      // WAV is also independently mixable now, so select the intended path.
      await page.evaluate(()=>{window.VoiceCutOfflineProjectAudio=null;});
      await page.setInputFiles('#fileVideo',video);
      await page.waitForFunction(()=>document.querySelector('#mainVideo').duration > 5,{}, {timeout:30000});
      await page.setInputFiles('#fileAudio',music);
      await page.waitForFunction(()=>document.querySelector('#statusText').textContent.includes('Music Track'),{}, {timeout:30000});
      await page.locator('#tab-clips').click();
      await page.locator('#btnMuteOrig').click();
      if (mode === 'forced') await page.evaluate(() => {
        const original = window.VoiceCutCore.audioCatchUpAction;
        let started = 0, complete = false;
        window.testHold = {entered:false, resumed:false};
        window.VoiceCutCore.audioCatchUpAction = (deficit, holding, high, low) => {
          if (!complete && document.querySelector('#mainVideo').currentTime > 1.5) {
            if (!started) { started = performance.now(); window.testHold.entered = true; }
            if (performance.now() - started < 600) return 'hold';
            complete = true; window.testHold.resumed = true; return 'resume';
          }
          return original(deficit, holding, high, low);
        };
      });
      await page.locator('#tab-export').click();
      await page.locator('#exportFormat').selectOption(format);
      await allowLegacyExport(page); await page.locator('#btnDoExport').click();
      await page.waitForFunction(()=>{const s=window.VoiceCutDebug?.lastExport;return s && (s.audioMode==='live-capture' || s.path==='recording');},{},{timeout:30000});
      await page.locator('#btnReadAudioMethod').click();
      assert.match(await page.locator('#statusText').innerText(), /Export audio method: live recording/);
      await page.waitForFunction(()=>document.querySelector('#exportStatus').textContent.startsWith('Export complete'),{}, {timeout:120000});
      await page.locator('#btnReadAudioMethod').click();
      assert.match(await page.locator('#statusText').innerText(), /Last export attempt audio method: live recording/);
      if (format === 'mp4') {
        const state = await page.evaluate(()=>({test:window.testHold, delayed:window.testDelayedBlocks, diag:window.VoiceCutDebug?.lastExport?.diag}));
        if (mode === 'forced') assert.ok(state.test.entered && state.test.resumed, 'forced audio wait must actually be entered and resumed');
        if (mode === 'delayed') assert.ok(state.delayed.started && state.delayed.delivered > 1, 'actual worklet blocks must be delayed and delivered');
        assert.equal(state.diag?.engine, 'direct', 'the test must exercise the direct MP4 path');
        assert.equal(state.diag?.audioTrack, 'worklet', 'the forced live-capture path must use the worklet');
        assert.ok(state.diag.audioHoldCount >= 1, 'direct exporter must register a hold');
      }
      const pending = page.waitForEvent('download');
      await page.locator('#btnDownloadExported').click();
      const file = path.join(dir,`music-${format}-${mode}.${format}`); await (await pending).saveAs(file);
      const raw = execFileSync('ffmpeg', ['-v','error','-i',file,'-map','0:a:0','-ac','1','-ar','48000','-f','f32le','-'], {maxBuffer:32*1024*1024});
      const pcm = new Float32Array(raw.buffer,raw.byteOffset,Math.floor(raw.length/4));
      assert.ok(pcm.length/48000 > 5, `${format} exported sound must span the video`);
      const windows = [], win = 4800;
      for (let o=24000; o+win<=pcm.length-24000; o+=win) {
        let sum=0; for(let i=o;i<o+win;i++) sum+=pcm[i]*pcm[i];
        windows.push(10*Math.log10(Math.max(1e-12,sum/win)));
      }
      const sorted=[...windows].sort((a,b)=>a-b), median=sorted[Math.floor(sorted.length/2)], min=sorted[0];
      console.log(`${format}/${mode}: decoded audio ${pcm.length/48000}s, minimum 100ms RMS ${min.toFixed(1)} dB, median ${median.toFixed(1)} dB`);
      assert.ok(median > -55, `${format} music must be audible`);
      assert.ok(min > median - 15, `${format} music must not drop out: minimum ${min}, median ${median}`);
      await page.close();
    }
    // If no pre-pause audio ever arrives, paused rendering must not count as
    // catch-up and produce a successful file full of silence.
    const failed = await browser.newPage();
    await failed.goto('http://127.0.0.1:3102');
    await failed.evaluate(()=>{window.VoiceCutOfflineProjectAudio=null;});
    await failed.setInputFiles('#fileVideo', video);
    await failed.waitForFunction(()=>document.querySelector('#mainVideo').duration > 5,{}, {timeout:30000});
    await failed.setInputFiles('#fileAudio', music);
    await failed.waitForFunction(()=>document.querySelector('#statusText').textContent.includes('Music Track'),{}, {timeout:30000});
    await failed.evaluate(()=>{
      const original = window.VoiceCutCore.audioCatchUpAction;
      window.VoiceCutCore.audioCatchUpAction = (deficit, holding, high, low) =>
        document.querySelector('#mainVideo').currentTime > 1.5 ? 'hold' : original(deficit, holding, high, low);
    });
    await failed.locator('#tab-export').click();
    await failed.locator('#exportFormat').selectOption('mp4');
    await allowLegacyExport(failed); await failed.locator('#btnDoExport').click();
    await failed.waitForFunction(()=>document.querySelector('#exportStatus').textContent.startsWith('Export failed:'),{}, {timeout:60000});
    assert.match(await failed.locator('#exportStatus').textContent(), /sound stopped coming back/);
    assert.equal(await failed.locator('#btnDownloadExported').isVisible(), false, 'failed export must not offer a damaged file');
    await failed.close();
    console.log('Direct export fails rather than saving when held sound cannot catch up.');
  } finally { if(browser) await browser.close(); server.kill(); }
})().catch(e=>{ console.error(e); process.exitCode=1; });
