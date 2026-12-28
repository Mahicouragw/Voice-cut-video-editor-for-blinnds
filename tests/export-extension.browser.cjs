const {allowLegacyExport} = require('./legacy-export.cjs');
// End-to-end encoded media checks. These exercise the real export paths with
// synthetic files; they do not emulate Android audio focus or TalkBack.
const {chromium} = require('playwright');
const {execFileSync,spawn} = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const format=process.env.EXTENSION_FORMAT || 'mp4';
const trials=Number(process.env.EXTENSION_TRIALS || 2);
const forceHold=process.env.EXTENSION_HOLD === '1';
const ducking=process.env.EXTENSION_DUCK === '1';
const expectOffline=process.env.EXTENSION_EXPECT_OFFLINE === '1';
const suspendContext=process.env.EXTENSION_SUSPEND_AUDIO === '1';
const independent=process.env.EXTENSION_INDEPENDENT === '1';
const videoSeconds=Number(process.env.EXTENSION_VIDEO_SECONDS || 5);
assert.ok(Number.isInteger(videoSeconds) && videoSeconds >= 5 && videoSeconds <= 180);
const formatTime=seconds=>[Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60].map(n=>String(n).padStart(2,'0')).join(':');
assert.ok(['mp4','webm'].includes(format));
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'voicecut-extension-'));
const ff=(...args)=>execFileSync('ffmpeg',['-v','error',...args]);
const vid=path.join(dir,'picture.mp4');
ff('-f','lavfi','-i',`testsrc2=size=320x180:rate=24:duration=${videoSeconds}`,'-f','lavfi','-i',`sine=frequency=440:duration=${videoSeconds}`,'-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac','-shortest','-y',vid);
const paths={};
for(const [name,hz,seconds] of [['music',660,3],['voice',880,3],['effect',1100,2]]) {
  paths[name]=path.join(dir,name+'.m4a');
  ff('-f','lavfi','-i',`sine=frequency=${hz}:duration=${seconds}`,'-c:a','aac','-b:a','128k','-y',paths[name]);
}
function power(pcm,seconds,hz) {
  const start=Math.round(seconds*48000), n=12000, w=2*Math.PI*hz/48000; let re=0,im=0;
  assert.ok(start+n<=pcm.length,`no audio at ${seconds}s`);
  for(let i=0;i<n;i++) {const x=pcm[start+i];re+=x*Math.cos(w*i);im+=x*Math.sin(w*i);}
  return 20*Math.log10(Math.max(1e-12,2*Math.hypot(re,im)/n));
}
function frame(file,time) {return execFileSync('ffmpeg',['-v','error','-ss',String(time),'-i',file,'-frames:v','1','-vf','scale=160:90','-f','rawvideo','-pix_fmt','rgb24','-'],{maxBuffer:1024*1024});}
function difference(a,b) {assert.ok(a.length && a.length===b.length);let sum=0;for(let i=0;i<a.length;i++)sum+=Math.abs(a[i]-b[i]);return sum/a.length;}
(async()=>{
  const server=spawn(process.execPath,['scripts/serve.js'],{env:{...process.env,PORT:'3105'},stdio:['ignore','pipe','inherit']});
  let browser;
  try {
    await new Promise((resolve,reject)=>{server.stdout.on('data',d=>{if(d.toString().includes('preview on port'))resolve();});server.on('error',reject);server.on('exit',c=>reject(Error('server exit '+c)));});
    browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
    for(let run=1;run<=trials;run++) for(const extend of [false,true]) {
      const page=await browser.newPage({acceptDownloads:true});
      if(suspendContext) await page.addInitScript(()=>{
        const Original=window.AudioContext;
        window.AudioContext=class extends Original {constructor(...args){super(...args);window.testAudioContext=this;}};
      });
      await page.goto('http://127.0.0.1:3105');
      await page.setInputFiles('#fileVideo',vid);
      await page.waitForFunction(seconds=>document.querySelector('#mainVideo').duration>seconds-1,videoSeconds,{timeout:30000});
      await page.setInputFiles('#fileAudio',paths.music);
      await page.waitForFunction(()=>document.querySelector('#statusText').textContent.includes('Music Track 1 added'),{},{timeout:30000});
      await page.locator('#tab-clips').click();
      assert.equal(await page.locator('#selectedTrackOptions [data-track-option="extend"]').count(),0,'no option while audio ends before video');
      // A raw three-second file ending after the picture no longer overflows
      // when its actual trimmed end is exactly the video endpoint.
      await page.locator('#tab-clips').click();
      await page.locator('#timelineContainer .clip[aria-label*="music."]').press('Enter');
      await page.locator('#selStartTime').fill(formatTime(videoSeconds-1)); await page.locator('#selStartTime').press('Tab');
      await page.locator('#selEndTime').fill(formatTime(videoSeconds)); await page.locator('#selEndTime').press('Tab');
      assert.equal(await page.locator('#selectedTrackOptions [data-track-option="extend"]').count(),0,'trimmed end at endpoint must not show option');
      await page.locator('#timelineContainer .clip[aria-label*="music."]').press('Enter');
      await page.locator('#selEndTime').fill(formatTime(videoSeconds+2)); await page.locator('#selEndTime').press('Tab');
      await page.setInputFiles('#fileVoiceover',paths.voice);
      await page.waitForFunction(()=>document.querySelector('#statusText').textContent.includes('Voice-over Track 1 added'),{},{timeout:30000});
      await page.locator('#tab-audio').click(); await page.locator('#subSfx').click();
      const [chooser]=await Promise.all([page.waitForEvent('filechooser'),(async()=>{await page.locator('#btnAddSfx').click();await page.locator('#soundLibraryFiles').click();})()]);
      await chooser.setFiles(paths.effect);
      await page.waitForFunction(()=>document.querySelector('#statusText').textContent.includes('Sound effect Track 1 added'),{},{timeout:30000});
      await page.locator('#tab-clips').click();
      for(const [name,start] of [['music',formatTime(videoSeconds-1)],['voice',formatTime(videoSeconds-2)],['effect',formatTime(videoSeconds-1)]]) {
        await page.locator(`#timelineContainer .clip[aria-label*="${name}."]`).press('Enter');
        assert.match(await page.locator('#selectedClipInfo').innerText(),new RegExp('Track\\. '+name+'\\.'));
        await page.locator('#selStartTime').fill(start); await page.locator('#selStartTime').press('Tab');
        if(name==='music') await page.locator('#selFadeOut').selectOption('1');
        if(name==='effect') await page.locator('#selVolumeSlider').evaluate(el=>{el.value='50';el.dispatchEvent(new Event('input',{bubbles:true}));});
        const option=page.locator('#selectedTrackOptions [data-track-option="extend"]');
        assert.equal(await option.isChecked(),false,'extension defaults off for each track');
        if(extend && (!independent || name!=='voice')) await option.check();
      }
      if(ducking) {
        await page.locator('#tab-audio').click();
        await page.locator('#subMusic').click();
        await page.locator('#duckingToggle').check();
        await page.locator('#duckingLevel').selectOption('70');
      }
      await page.locator('#tab-export').click();
      assert.equal(await page.locator('#section-export [data-track-option="extend"]').count(),0,'track option must not be in export panel');
      await page.locator('#exportFormat').selectOption(format);
      assert.ok((await page.locator('#exportSummary').innerText()).includes('Expected export duration: '+formatTime(videoSeconds+(extend?2:0))));
      if(run===1) {
        // Exercise a reopened saved project; for the OFF case also emulate an
        // older snapshot which predates this new property.
        await page.locator('#btnSaveProject').click();
        await page.waitForFunction(()=>document.querySelector('#statusText').textContent==='Project saved.',{},{timeout:30000});
        if(!extend || !independent) await page.evaluate(async enabled=>{const saved=await VoiceCutStorage.load();if(enabled) saved.extendVideo=true; else delete saved.extendVideo;for(const clip of saved.clips) delete clip.extendVideo;await VoiceCutStorage.save(saved);},extend);
        await page.goto('http://127.0.0.1:3105/#/library');
        await page.locator('#libraryList [data-open-project]').first().click({timeout:30000});
        await page.locator('#editorScreen:not(.hidden)').waitFor();
        await page.waitForFunction(seconds=>document.querySelector('#mainVideo').duration>seconds-1,videoSeconds,{timeout:30000});
        await page.locator('#tab-clips').click();
        await page.locator('#timelineContainer .clip[aria-label*="music."]').press('Enter');
        assert.equal(await page.locator('#selectedTrackOptions [data-track-option="extend"]').isChecked(),extend,'saved or legacy project option must restore correctly');
        await page.locator('#tab-export').click();
      }
      if(forceHold && extend && format==='mp4') await page.evaluate(seconds=>{
        // This regression specifically exercises the existing worklet hold path.
        window.VoiceCutOfflineProjectAudio=null;
        const original=window.VoiceCutCore.audioCatchUpAction;
        let tailSeen=0,holdStarted=0,done=false;
        window.extensionHold={entered:false,resumed:false};
        window.VoiceCutCore.audioCatchUpAction=(deficit,holding,high,low)=>{
          const video=document.querySelector('#mainVideo');
          if(!done && video.paused && video.currentTime>seconds-.1) {
            if(!tailSeen)tailSeen=performance.now();
            if(performance.now()-tailSeen>300) {
              if(!holdStarted){holdStarted=performance.now();window.extensionHold.entered=true;}
              if(performance.now()-holdStarted<600)return 'hold';
              done=true;window.extensionHold.resumed=true;return 'resume';
            }
          }
          return original(deficit,holding,high,low);
        };
      },videoSeconds);
      await page.evaluate(()=>{window.extensionReads=0; const timer=setInterval(()=>{const cancel=document.querySelector('#btnCancelExport');if(!cancel.disabled){document.querySelector('#btnReadExportProgress').click();window.extensionReads++;}else if(window.extensionReads)clearInterval(timer);},400);});
      if (forceHold || ducking) await page.evaluate(()=>{window.VoiceCutOfflineProjectAudio=null;});
      if (format === 'webm' || forceHold || ducking) await allowLegacyExport(page); await page.locator('#btnDoExport').click();
      if(suspendContext) {
        await page.waitForFunction(()=>window.VoiceCutDebug?.lastExport?.audioMode==='offline' && document.querySelector('#exportProgressBar').getAttribute('aria-valuenow')!=='0',{},{timeout:30000});
        await page.evaluate(async()=>{await window.testAudioContext.suspend();window.testSuspended=window.testAudioContext.state==='suspended';});
      }
      await page.waitForFunction(()=>/^(Export complete|Export failed)/.test(document.querySelector('#exportStatus').textContent),{},{timeout:(videoSeconds+90)*1000});
      const status=await page.locator('#exportStatus').innerText(); assert.match(status,/^Export complete/);
      assert.ok(await page.evaluate(()=>window.extensionReads)>=5,'progress requests must be possible while exporting');
      if(format==='mp4') assert.equal(await page.evaluate(()=>window.VoiceCutDebug?.lastExport?.diag?.engine),'direct');
      if(expectOffline) assert.equal(await page.evaluate(()=>window.VoiceCutDebug?.lastExport?.diag?.audioTrack),'offline','must use the integrated independent audio mixer');
      if(suspendContext) assert.equal(await page.evaluate(()=>window.testSuspended),true,'simulate a suspended output audio context');
      if(forceHold && extend && format==='mp4') {
        const hold=await page.evaluate(()=>({state:window.extensionHold,diag:window.VoiceCutDebug?.lastExport?.diag}));
        assert.ok(hold.state.entered && hold.state.resumed && hold.diag.audioHoldCount>=1,'must enter and resume a real export hold in the extended tail');
      }
      const download=page.waitForEvent('download');await page.locator('#btnDownloadExported').click();
      const file=path.join(dir,`${format}-${extend}-${run}.${format}`);await(await download).saveAs(file);
      const lastPts=track=>{const out=JSON.parse(execFileSync('ffprobe',['-v','error','-select_streams',track,'-show_entries','packet=pts_time','-of','json',file],{encoding:'utf8'}));return Number(out.packets.at(-1)?.pts_time);};
      const v=lastPts('v:0'),a=lastPts('a:0'),expected=videoSeconds+(extend?2:0);
      assert.ok(Math.abs(v-expected)<.35 && Math.abs(a-expected)<.35 && Math.abs(v-a)<.3,`track endpoints v=${v}, a=${a}, expected ${expected}`);
      const raw=execFileSync('ffmpeg',['-v','error','-i',file,'-map','0:a:0','-ac','1','-ar','48000','-f','f32le','-'],{maxBuffer:(videoSeconds+5)*48000*4});
      const pcm=new Float32Array(raw.buffer,raw.byteOffset,raw.length/4);
      const base=power(pcm,videoSeconds-.7,440), music=power(pcm,videoSeconds-.7,660),voice=power(pcm,videoSeconds-.7,880),effect=power(pcm,videoSeconds-.7,1100);
      for(const [name,value] of [['original',base],['music',music],['voice',voice],['effect',effect]]) assert.ok(value>-40,`${name} missing: ${value}dB`);
      if(suspendContext) {
        const levels=[]; for(let t=.4;t<videoSeconds-.5;t+=.5) levels.push(power(pcm,t,440));
        assert.ok(Math.max(...levels)-Math.min(...levels)<2,`original audio fluctuated while the output context was suspended: ${levels}`);
      }
      assert.ok(Math.abs((effect-base)-20*Math.log10(.5))<2.5,`effect gain was not preserved: ${effect-base}dB`);
      if(extend) {
        assert.ok(power(pcm,videoSeconds+.3,660)>-35,'music must continue into tail');
        if(independent) assert.ok(power(pcm,videoSeconds+.3,880)<-45,'voice with extension off must stop at the video endpoint');
        else assert.ok(power(pcm,videoSeconds+.3,880)>-35,'voice must continue into tail');
        assert.ok(power(pcm,videoSeconds+.3,1100)>-40,'effect must continue into tail');
        if(ducking) {
          const before=power(pcm,videoSeconds+.3,660),after=power(pcm,videoSeconds+1.5,660);
          assert.ok(after>before+2,`music must recover after the voice ends, despite its fade: ${before} to ${after} dB`);
        } else assert.ok(power(pcm,videoSeconds+1.4,660)<power(pcm,videoSeconds+.4,660)-3,'music fade must remain active in the tail');
        if(forceHold && format==='mp4') {
          const levels=[];for(let time=videoSeconds+.15;time<=videoSeconds+.7;time+=.1)levels.push(power(pcm,time,660));
          assert.ok(Math.min(...levels)>Math.max(...levels)-12,`tail audio fluctuates during resumed hold: ${levels}`);
        }
        const before=frame(file,videoSeconds-.7),early=frame(file,videoSeconds+.25),late=frame(file,videoSeconds+1.4);
        assert.ok(difference(early,late)<3,'extension picture must remain still');
        assert.ok(difference(before,early)>4,'source picture must not be stretched throughout video');
      }
      console.log(`${format} trial ${run} extension=${extend}: video=${v.toFixed(3)} audio=${a.toFixed(3)} effect relative=${(effect-base).toFixed(2)}dB`);
      await page.close();
    }
  } finally {if(browser) await browser.close();server.kill();fs.rmSync(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
