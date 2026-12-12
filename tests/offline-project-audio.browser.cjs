// Decode actual MP4/M4A project media using OfflineAudioContext, mix it on a
// sample clock, encode AAC and inspect the output. This does not run the app's
// live exporter or exercise physical Android/TalkBack behavior.
const {chromium}=require('playwright');
const {spawn,execFileSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'voicecut-offline-project-'));
const ff=(...a)=>execFileSync('ffmpeg',['-v','error',...a]);
const video=path.join(dir,'video.mp4'),music=path.join(dir,'music.m4a'),voice=path.join(dir,'voice.m4a'),delayed=path.join(dir,'delayed.mp4');
ff('-f','lavfi','-i','color=c=blue:s=320x180:r=24:d=6','-f','lavfi','-i','sine=frequency=440:duration=6','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac','-shortest','-y',video);
ff('-f','lavfi','-i','color=c=blue:s=320x180:r=24:d=5','-itsoffset','1','-f','lavfi','-i','sine=frequency=440:duration=4','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-y',delayed);
for(const [file,hz,len] of [[music,660,5],[voice,880,3]])ff('-f','lavfi','-i',`sine=frequency=${hz}:duration=${len}`,'-c:a','aac','-b:a','128k','-y',file);
function power(pcm,time,hz){const start=Math.round(time*48000),n=12000,w=2*Math.PI*hz/48000;let re=0,im=0;assert.ok(start+n<=pcm.length);for(let i=0;i<n;i++){const x=pcm[start+i];re+=x*Math.cos(w*i);im+=x*Math.sin(w*i);}return 20*Math.log10(Math.max(1e-12,2*Math.hypot(re,im)/n));}
(async()=>{
  const server=spawn(process.execPath,['scripts/serve.js'],{env:{...process.env,PORT:'3107'},stdio:['ignore','pipe','inherit']});let browser;
  try {
    await new Promise((resolve,reject)=>{server.stdout.on('data',d=>{if(d.toString().includes('preview on port'))resolve();});server.on('error',reject);server.on('exit',c=>reject(Error('server exit '+c)));});
    browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
    // decodeAudioData may discard a container's empty edit, even though the
    // media element timeline starts audio roughly one second into the movie.
    // Keep the integration gated until offsets can be inspected and mapped.
    const offset=Number(execFileSync('ffprobe',['-v','error','-select_streams','a:0','-show_entries','stream=start_time','-of','default=noprint_wrappers=1:nokey=1',delayed],{encoding:'utf8'}));
    assert.ok(offset>.9&&offset<1.1,`unexpected fixture audio start ${offset}`);
    {
      const page=await browser.newPage(); await page.goto('http://127.0.0.1:3107');
      await page.addScriptTag({path:path.resolve('web/offline-audio.js')});
      await page.addScriptTag({path:path.resolve('web/offline-project-audio.js')});
      await page.evaluate(()=>{const el=document.createElement('input');el.type='file';el.id='offsetSource';document.body.appendChild(el);});
      await page.setInputFiles('#offsetSource',delayed);
      const result=await page.evaluate(async()=>{
        const file=document.querySelector('#offsetSource').files[0];
        const audio=await window.VoiceCutOfflineProjectAudio.makeDecoder(48000)(file,48000), data=audio.getChannelData(0);
        let energy=0;for(let i=4800;i<9600;i++)energy+=data[i]*data[i];
        let rejected=false;
        try {await window.VoiceCutOfflineProjectAudio.prepareProject({clips:[]},{decode:()=>{},hasOriginalAudio:true});} catch(e){rejected=e.name==='UnsupportedProject'&&/timeline alignment/.test(e.message);}
        return {rms:Math.sqrt(energy/4800),rejected};
      });
      assert.ok(result.rms>.02,'fixture should expose decoded audio at the start despite its container offset');
      assert.equal(result.rejected,true,'unverified alignment must be refused');
      console.log(`offset MP4 start=${offset}s, decoded first-second RMS=${result.rms.toFixed(3)}; unverified source refused`);
      await page.close();
    }
    for(const extend of [false,true]) {
      let previousHash;
      for(let trial=1;trial<=2;trial++) {
        const page=await browser.newPage({acceptDownloads:true});await page.goto('http://127.0.0.1:3107');
        await page.addScriptTag({path:path.resolve('web/offline-audio.js')});
        await page.addScriptTag({path:path.resolve('web/offline-project-audio.js')});
        await page.evaluate(()=>{for(const id of ['inputVideo','inputMusic','inputVoice']){const el=document.createElement('input');el.id=id;el.type='file';document.body.appendChild(el);}});
        await page.setInputFiles('#inputVideo',video);await page.setInputFiles('#inputMusic',music);await page.setInputFiles('#inputVoice',voice);
        const pending=page.waitForEvent('download');
        const diagnostics=await page.evaluate(async ({extend,trial})=>{
          const get=id=>document.querySelector('#'+id).files[0];
          const mediaDuration=file=>new Promise((resolve,reject)=>{const el=document.createElement('audio'),url=URL.createObjectURL(file);el.onloadedmetadata=()=>{URL.revokeObjectURL(url);resolve(el.duration);};el.onerror=()=>{URL.revokeObjectURL(url);reject(Error('metadata failed'));};el.src=url;});
          const [videoFile,musicFile,voiceFile]=[get('inputVideo'),get('inputMusic'),get('inputVoice')];
          const durations=await Promise.all([mediaDuration(videoFile),mediaDuration(musicFile),mediaDuration(voiceFile)]);
          // Any attempted live device graph or media playback fails this test.
          window.AudioContext=window.webkitAudioContext=function(){throw Error('live audio device was used');};
          HTMLMediaElement.prototype.play=function(){throw Error('live media playback was used');};
          const project={videoFile,duration:durations[0],trimStart:0,trimEnd:6,segments:[{start:0,end:2},{start:3,end:6}],speedRanges:[],freezes:[],playbackSpeed:1,originalAudio:{volume:100,muted:false,fadeIn:2,fadeOut:0,noiseReduction:'off'},ducking:{enabled:false},extendVideo:extend,clips:[
            {type:'music',file:musicFile,duration:durations[1],startTime:4,trimStart:1,trimEnd:1,volume:50,muted:false,fadeIn:0,fadeOut:0,noiseReduction:'off'},
            {type:'voiceover',file:voiceFile,duration:durations[2],startTime:5,trimStart:0,trimEnd:0,volume:100,muted:false,fadeIn:0,fadeOut:0,noiseReduction:'off'}]};
          const offline=window.VoiceCutOfflineProjectAudio;
          const {plan,videoDuration,durationPlan}=await offline.prepareProject(project,{decode:offline.makeDecoder(48000),sampleRate:48000,hasOriginalAudio:true,sourceTimelineAlignmentVerified:true});
          const wave=new ArrayBuffer(44+plan.length*4),dv=new DataView(wave),ascii=(p,text)=>{for(let i=0;i<text.length;i++)dv.setUint8(p+i,text.charCodeAt(i));};
          ascii(0,'RIFF');dv.setUint32(4,36+plan.length*4,true);ascii(8,'WAVEfmt ');dv.setUint32(16,16,true);dv.setUint16(20,1,true);dv.setUint16(22,2,true);dv.setUint32(24,48000,true);dv.setUint32(28,192000,true);dv.setUint16(32,4,true);dv.setUint16(34,16,true);ascii(36,'data');dv.setUint32(40,plan.length*4,true);
          const block=trial===1?1024:13777;
          for(let start=0;start<plan.length;start+=block){const n=Math.min(block,plan.length-start),part=window.VoiceCutOfflineAudio.renderBlock(plan,start,n);for(let i=0;i<n;i++)for(let c=0;c<2;c++){const x=(c?part.right:part.left)[i];dv.setInt16(44+(start+i)*4+c*2,Math.round(Math.max(-1,Math.min(1,x))*32767),true);}}
          const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([wave],{type:'audio/wav'}));a.download='offline.wav';document.body.appendChild(a);a.click();
          return {duration:plan.length/48000,videoDuration,output:durationPlan.outputDuration};
        },{extend,trial});
        const wav=path.join(dir,`mix-${extend}-${trial}.wav`);await(await pending).saveAs(wav);
        assert.ok(Math.abs(diagnostics.videoDuration-5)<.001);
        assert.ok(Math.abs(diagnostics.duration-(extend?8:5))<.06,JSON.stringify(diagnostics));
        const hash=crypto.createHash('sha256').update(fs.readFileSync(wav)).digest('hex');
        if(previousHash) assert.equal(hash,previousHash,'offline blocks must be independent of chunking and repeated decoding');
        previousHash=hash;
        const m4a=wav+'.m4a';ff('-y','-i',wav,'-c:a','aac','-b:a','192k',m4a);
        const duration=Number(execFileSync('ffprobe',['-v','error','-show_entries','format=duration','-of','default=noprint_wrappers=1:nokey=1',m4a],{encoding:'utf8'}));
        assert.ok(Math.abs(duration-(extend?8:5))<.06,`AAC duration ${duration}`);
        const raw=execFileSync('ffmpeg',['-v','error','-i',m4a,'-ac','1','-ar','48000','-f','f32le','-'],{maxBuffer:4*1024*1024});const pcm=new Float32Array(raw.buffer,raw.byteOffset,raw.length/4);
        const original=power(pcm,3,440), track=power(pcm,4.3,660);
        assert.ok(original>-30&&track>-40,'original and music must both be audible');
        assert.ok(Math.abs((track-original)-20*Math.log10(.5))<1.5,`configured track level differs: ${track-original}dB`);
        assert.ok(power(pcm,.3,440)<power(pcm,2.3,440)-8,'original fade must survive the cut');
        if(extend){assert.ok(power(pcm,5.3,660)>-35&&power(pcm,5.3,880)>-30,'both overlays continue after the picture');assert.ok(power(pcm,7.3,880)>-30,'later voice remains through the tail');assert.ok(power(pcm,5.3,440)<-55,'original audio is not stretched');}
        console.log(`offline project extension=${extend} trial=${trial} AAC=${duration}s relative music=${(track-original).toFixed(2)}dB`);
        await page.close();
      }
    }
  } finally {if(browser)await browser.close();server.kill();fs.rmSync(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
