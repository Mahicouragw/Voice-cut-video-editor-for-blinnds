const {allowLegacyExport} = require('./legacy-export.cjs');
// Continuous three-tone fixture: original audio plus two separate music
// tracks. Analyze each frequency separately, in many 0.5 second windows.
// SOAK_TRIALS / SOAK_DURATION allow CI to repeat the 127 second case.
const {chromium} = require('playwright');
const {execFileSync, spawn} = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const duration = Number(process.env.SOAK_DURATION || 127);
const cut = process.env.SOAK_CUT === '1';
const reopen = process.env.SOAK_REOPEN === '1';
const mixedAudio = process.env.SOAK_MIXED_AUDIO === '1';
const secondIsSfx = process.env.SOAK_SECOND_SFX === '1';
const sourceDuration = duration + (cut ? 5 : 0);
const trials = Number(process.env.SOAK_TRIALS || 3);
const format = process.env.SOAK_FORMAT || 'mp4';
const moving = process.env.SOAK_MOVING === '1';
const startup = process.env.SOAK_STARTUP === '1';
const navigate = process.env.SOAK_NAVIGATE === '1';
const continuous = process.env.SOAK_PROGRESS_CONTINUOUS === '1';
const levels = process.env.SOAK_LEVELS === '1';
const configured = (process.env.SOAK_CONFIGURED_LEVELS || '80,30,65').split(',').map(Number);
if(configured.length!==3 || configured.some(x=>!Number.isFinite(x)||x<0||x>100)) throw new Error('Invalid configured levels');
const offline = process.env.SOAK_OFFLINE === '1';
const suspend = process.env.SOAK_SUSPEND === '1';
const delayedMusicMs = Number(process.env.SOAK_DELAYED_MUSIC || 0);
if (!['mp4','webm'].includes(format)) throw new Error('Unsupported soak format');
const skews = (process.env.SOAK_SKEW || '0').split(',').map(Number);
const dir = path.resolve('artifacts/multitrack-soak');
fs.mkdirSync(dir,{recursive:true});
const ff = args => execFileSync('ffmpeg',['-v','error',...args]);
const video = path.join(dir,'original.mp4'), music1=path.join(dir,mixedAudio?'music1.mp3':'music1.m4a'), music2=path.join(dir,mixedAudio?'effect.wav':'music2.m4a');
ff(['-f','lavfi','-i',moving ? `testsrc2=size=320x180:rate=24:duration=${sourceDuration}` : `color=c=blue:s=320x180:r=24:d=${sourceDuration}`,'-f','lavfi','-i',`sine=frequency=440:duration=${sourceDuration}`,'-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac','-shortest','-y',video]);
for (const [file,freq,codec] of [[music1,660,mixedAudio?'libmp3lame':'aac'],[music2,880,mixedAudio?'pcm_s16le':'aac']]) ff(['-f','lavfi','-i',`sine=frequency=${freq}:duration=${sourceDuration}`,'-c:a',codec,'-y',file]);
function frequencyPower(pcm, start, length, hz) {
  const w=2*Math.PI*hz/48000; let re=0,im=0;
  for(let i=0;i<length;i++){const x=pcm[start+i];re+=x*Math.cos(w*i);im+=x*Math.sin(w*i);}
  return 20*Math.log10(Math.max(1e-12,2*Math.hypot(re,im)/length));
}
(async()=>{
  const server=spawn(process.execPath,['scripts/serve.js'],{env:{...process.env,PORT:'3103'},stdio:['ignore','pipe','inherit']});
  let browser;
  try {
    await new Promise((resolve,reject)=>{server.stdout.on('data',d=>{if(d.toString().includes('preview on port'))resolve();});server.on('error',reject);server.on('exit',c=>reject(Error('server exit '+c)));});
    browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
    for(let run=1;run<=trials;run++){
      const skew=skews[(run-1)%skews.length];
      const page=await browser.newPage({acceptDownloads:true});
      if(suspend) await page.addInitScript(()=>{const Native=window.AudioContext;window.AudioContext=class extends Native {constructor(...args){super(...args);window.testAudioContext=this;}};});
      await page.goto('http://127.0.0.1:3103');
      // Existing skew, hold and startup tests target the live recording path.
      if(!offline) await page.evaluate(()=>{window.VoiceCutOfflineProjectAudio=null;});
      await page.setInputFiles('#fileVideo',video);
      await page.waitForFunction(d=>document.querySelector('#mainVideo').duration > d-2,sourceDuration,{timeout:30000});
      if(cut) {
        await page.locator('#tab-edit').click();
        await page.locator('#mainVideo').evaluate(v=>v.currentTime=2);await page.waitForFunction(()=>Math.abs(document.querySelector('#mainVideo').currentTime-2)<.02);await page.locator('#btnMarkStart').click();
        await page.locator('#mainVideo').evaluate(v=>v.currentTime=7);await page.waitForFunction(()=>Math.abs(document.querySelector('#mainVideo').currentTime-7)<.02);await page.locator('#btnMarkEnd').click();await page.locator('#btnDeleteMarked').click();
        await page.locator('#mainVideo').evaluate(v=>v.currentTime=0);
      }
      for (const [idx,file] of [[1,music1],[2,music2]]) {
        if (idx===2 && secondIsSfx) {
          await page.locator('#tab-audio').click();await page.locator('#subSfx').click();
          const [chooser]=await Promise.all([page.waitForEvent('filechooser'),(async()=>{await page.locator('#btnAddSfx').click();await page.locator('#soundLibraryFiles').click();})()]);await chooser.setFiles(file);
          await page.waitForFunction(()=>document.querySelector('#statusText').textContent.includes('Sound effect Track 1 added'),{},{timeout:30000});
        } else {
          await page.setInputFiles('#fileAudio',file);
          await page.waitForFunction(n=>document.querySelector('#statusText').textContent.includes(`Music Track ${n} added`),idx,{timeout:30000});
        }
      }
      if(levels) {
        await page.locator('#tab-clips').click();
        await page.locator('#origVolumeSlider').evaluate((el,value)=>{el.value=String(value);el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));},configured[0]);
        for(const [track,value] of [[1,configured[1]],[2,configured[2]]]) {
          await page.locator(`#timelineContainer .clip[data-clip-id][aria-label^="${track===2 && secondIsSfx ? 'Sound effect Track 1' : 'Music Track '+track}."]`).click();
          await page.locator('#selVolumeSlider').evaluate((el,value)=>{el.value=String(value);el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));},value);
        }
      }
      if(reopen) {
        await page.locator('#btnSaveProject').click();await page.waitForFunction(()=>document.querySelector('#statusText').textContent==='Project saved.',{},{timeout:30000});
        await page.goto('http://127.0.0.1:3103/#/library');await page.locator('#libraryList [data-open-project]').first().click({timeout:30000});
        await page.locator('#editorScreen:not(.hidden)').waitFor();await page.waitForFunction(d=>document.querySelector('#mainVideo').duration>d-2,sourceDuration,{timeout:30000});
        if(!offline) await page.evaluate(()=>{window.VoiceCutOfflineProjectAudio=null;});
      }
      await page.locator('#tab-export').click();
      await page.locator('#exportResolution').selectOption('1080');
      await page.locator('#exportFormat').selectOption(format);
      await page.evaluate(({rate,startup,delayedMusicMs,continuous})=>{
        window.waitingMessages=0;
        if (delayedMusicMs) {
          // Model an overlay audio decoder that needs extra time to start on
          // a busy device. Return the same pending play promise to all calls.
          const realPlay=HTMLMediaElement.prototype.play;
          const delayed=new WeakSet(), pending=new WeakMap();
          let decoderNumber=0;
          HTMLMediaElement.prototype.play=function(...args) {
            if(this.tagName!=='AUDIO' || delayed.has(this)) return realPlay.apply(this,args);
            if(!pending.has(this)) {
              // Let the tracks start at different speeds: waiting only for the
              // first one is insufficient when the second decoder is slower.
              const delay=(decoderNumber++ % 2===0) ? Math.round(delayedMusicMs/4) : delayedMusicMs;
              pending.set(this,new Promise((resolve,reject)=>{
                setTimeout(()=>{delayed.add(this);realPlay.apply(this,args).then(resolve,reject);},delay);
              }));
            }
            return pending.get(this);
          };
        }
        const observer=new MutationObserver(()=>{if(document.querySelector('#statusText').textContent.includes('Waiting for the sound'))window.waitingMessages++;});
        observer.observe(document.querySelector('#statusText'),{childList:true,characterData:true,subtree:true});
        if(rate) { const real=performance.now.bind(performance), start=real(); Object.defineProperty(performance,'now',{value:()=>start+(real()-start)*(1+rate)}); }
        if(continuous) {
          window.continuousReads=0;
          let started=false;
          const timer=setInterval(()=>{
            if(document.querySelector('#btnCancelExport').disabled) {if(started) clearInterval(timer);return;}
            started=true;
            const button=document.querySelector('#btnReadExportProgress');
            button.focus(); button.click(); window.continuousReads++;
          },400);
        }
        if(startup) {
          window.progressReads=[]; window.stressTicks=0;
          const targets=[1,2,3,5];
          const timer=setInterval(()=>{
            if(document.querySelector('#btnCancelExport').disabled) return;
            const pct=Number(document.querySelector('#exportProgressBar').getAttribute('aria-valuenow'))||0;
            while(targets.length && pct>=targets[0]) {
              const target=targets.shift();
              const button=document.querySelector('#btnReadExportProgress');
              button.focus(); button.click();
              window.progressReads.push({target,pct,status:document.querySelector('#statusText').textContent});
            }
            if(!targets.length) clearInterval(timer);
          },20);
          // Approximate main-thread contention while requesting progress; this
          // exercises the UI but is not a replacement for physical TalkBack.
          let exportStarted=false;
          const stress=setInterval(()=>{
            if(document.querySelector('#btnCancelExport').disabled) {
              if(exportStarted) clearInterval(stress);
              return;
            }
            exportStarted=true; window.stressTicks++;
            const until=performance.now()+15;while(performance.now()<until){}
          },120);
        }
      },{rate:skew,startup,delayedMusicMs,continuous});
      if (!offline) await allowLegacyExport(page); await page.locator('#btnDoExport').click();
      if(suspend) {
        await page.waitForFunction(()=>window.VoiceCutDebug?.lastExport?.audioMode==='offline' && document.querySelector('#mainVideo').currentTime>1,{},{timeout:30000});
        await page.evaluate(async()=>{await window.testAudioContext.suspend();window.testSuspended=window.testAudioContext.state==='suspended';});
      }
      if(navigate) {
        await page.waitForFunction(()=>Number(document.querySelector('#exportProgressBar').getAttribute('aria-valuenow'))>=20,{}, {timeout:30000});
        const before=await page.evaluate(()=>document.querySelector('#mainVideo').currentTime);
        // Real in-app navigation, not a synthetic visibility event. Returning
        // must leave the actual capture graph and all three tracks intact.
        await page.evaluate(()=>{location.hash='#/home';});
        await page.waitForFunction(()=>!document.querySelector('#homeScreen').classList.contains('hidden'),{}, {timeout:5000});
        await page.waitForFunction(t=>!document.querySelector('#mainVideo').paused&&document.querySelector('#mainVideo').currentTime>t+0.5,before,{timeout:8000});
        await page.evaluate(()=>{location.hash='#/editor';});
        await page.waitForFunction(()=>!document.querySelector('#editorScreen').classList.contains('hidden'),{}, {timeout:5000});
      }
      await page.waitForFunction(()=>/^(Export complete|Export failed)/.test(document.querySelector('#exportStatus').textContent),{}, {timeout:(duration+90)*1000});
      const result=await page.evaluate(()=>({status:document.querySelector('#exportStatus').textContent, waits:window.waitingMessages, diag:window.VoiceCutDebug?.lastExport?.diag, reads:window.progressReads, stressTicks:window.stressTicks, continuousReads:window.continuousReads}));
      console.log(`trial ${run} skew=${skew} status=${result.status} waits=${result.waits} diagnostics=${JSON.stringify(result.diag)}`);
      assert.match(result.status,/^Export complete/,`trial ${run} must complete`);
      if(format==='mp4') assert.equal(result.diag?.engine,'direct','must exercise direct MP4 export');
      if(offline) assert.equal(result.diag?.audioTrack,'offline','must exercise integrated independent audio');
      if(suspend) assert.equal(await page.evaluate(()=>window.testSuspended),true,'output audio context must be suspended');
      assert.equal(result.waits,0,'a healthy audio clock must not falsely wait');
      if(continuous) assert.ok(result.continuousReads>=10,`must request progress repeatedly through export: ${result.continuousReads}`);
      if(startup) {
        console.log('progress reads',JSON.stringify(result.reads));
        assert.deepEqual(result.reads.map(r=>r.target),[1,2,3,5],'must request early progress repeatedly');
        assert.ok(result.reads.every(r=>r.pct<=r.target+1),'progress requests must happen close to their requested percentages');
        assert.ok(result.reads.every(r=>/^Export \d+ percent complete/.test(r.status)),'progress requests must be announced');
        assert.ok(result.stressTicks>0,'must apply simulated main-thread load');
      }
      const pending=page.waitForEvent('download');await page.locator('#btnDownloadExported').click();
      const file=path.join(dir,`run${run}.${format}`);await(await pending).saveAs(file);
      if(format==='mp4') {
        const info=JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','stream=codec_type,duration','-of','json',file],{encoding:'utf8'}));
        const v=Number(info.streams.find(s=>s.codec_type==='video')?.duration), a=Number(info.streams.find(s=>s.codec_type==='audio')?.duration);
        console.log(`trial ${run}: video duration ${v}, audio duration ${a}`);
        assert.ok(Number.isFinite(v) && Number.isFinite(a) && Math.abs(v-a)<0.3,`trial ${run}: video and audio must finish together (video ${v}, audio ${a})`);
      } else {
        const info=JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','stream=codec_type,codec_name','-of','json',file],{encoding:'utf8'}));
        assert.equal(info.streams.find(s=>s.codec_type==='video')?.codec_name,'vp9','must test the preferred VP9 path');
        const lastPts=track=>{const out=JSON.parse(execFileSync('ffprobe',['-v','error','-select_streams',track,'-show_entries','packet=pts_time','-of','json',file],{encoding:'utf8'}));return Number(out.packets.at(-1)?.pts_time);};
        const v=lastPts('v:0'),a=lastPts('a:0');
        console.log(`trial ${run}: last video PTS ${v}, last audio PTS ${a}`);
        assert.ok(Number.isFinite(v)&&Number.isFinite(a)&&v>duration-1&&a>duration-1&&Math.abs(v-a)<0.5,`trial ${run}: video and audio must reach the end (video ${v}, audio ${a})`);
        if(moving) {
          const frame=t=>execFileSync('ffmpeg',['-v','error','-ss',String(t),'-i',file,'-frames:v','1','-vf','scale=160:90','-f','rawvideo','-pix_fmt','rgb24','-'],{maxBuffer:1024*1024});
          const early=frame(0.5), late=frame(duration-1);
          assert.ok(early.length && early.length===late.length && !early.equals(late),'video must keep moving through the end');
        }
      }
      const raw=execFileSync('ffmpeg',['-v','error','-i',file,'-map','0:a:0','-ac','1','-ar','48000','-f','f32le','-'],{maxBuffer:80*1024*1024});
      const pcm=new Float32Array(raw.buffer,raw.byteOffset,Math.floor(raw.length/4));
      assert.ok(pcm.length/48000 > duration-3,`trial ${run}: output audio is too short`);
      const trackMedians={};
      for(const hz of [440,660,880]){
        const levels=[];for(let pos=48000;pos+24000<Math.min(pcm.length-48000,(duration-1)*48000);pos+=24000)levels.push(frequencyPower(pcm,pos,24000,hz));
        const sorted=[...levels].sort((a,b)=>a-b), median=sorted[Math.floor(sorted.length/2)], min=sorted[0];
        trackMedians[hz]=median;
        console.log(`trial ${run} ${hz}Hz: min ${min.toFixed(2)}dB median ${median.toFixed(2)}dB`);
        assert.ok(median>-55 && min>median-12,`trial ${run}: ${hz}Hz track fluctuates or drops out (min ${min}, median ${median})`);
        if(startup) {
          const early=[];
          for(let pos=4800;pos+4800<=Math.min(pcm.length,5*48000);pos+=4800) early.push(frequencyPower(pcm,pos,4800,hz));
          const earlyMin=Math.min(...early), minIndex=early.indexOf(earlyMin);
          console.log(`trial ${run} ${hz}Hz: first five seconds 100ms min ${earlyMin.toFixed(2)}dB at ${(0.1+minIndex*0.1).toFixed(1)}s, median ${median.toFixed(2)}dB`);
          assert.ok(earlyMin>-55 && earlyMin>median-12,`trial ${run}: ${hz}Hz track drops out at ${(0.1+minIndex*0.1).toFixed(1)}s (min ${earlyMin}, median ${median})`);
        }
      }
      if(levels) {
        for(const [hz,gain] of [[660,configured[1]],[880,configured[2]]]) {
          const actual=trackMedians[hz]-trackMedians[440], expected=20*Math.log10(gain/configured[0]);
          console.log(`trial ${run}: ${hz}Hz relative level ${actual.toFixed(2)}dB, expected ${expected.toFixed(2)}dB`);
          assert.ok(Math.abs(actual-expected)<2.5,`${hz}Hz gain must match its configured level: got ${actual}, expected ${expected}`);
        }
      }
      await page.close();
    }
  } finally {if(browser)await browser.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
