// Encode a synthetic selective-hall mix through WebCodecs and VoiceCut's MP4
// muxer, then inspect the decoded file. This is a prototype harness, NOT the
// real editor exporter or Android/TalkBack testing.
const {chromium}=require('playwright');
const {spawn,execFileSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'voicecut-hall-encoded-'));
const rate=48000;
function read(file){const data=execFileSync('ffmpeg',['-v','error','-i',file,'-map','0:a:0','-ac','1','-ar',String(rate),'-f','f32le','-'],{maxBuffer:4*1024*1024});return new Float32Array(data.buffer,data.byteOffset,data.length/4);}
function tonePower(pcm,start,hz,seconds=0.1){
 const from=Math.round(start*rate),n=Math.round(seconds*rate),w=2*Math.PI*hz/rate;assert.ok(from+n<=pcm.length);
 let re=0,im=0;for(let i=0;i<n;i++){re+=pcm[from+i]*Math.cos(w*i);im+=pcm[from+i]*Math.sin(w*i);}
 return 20*Math.log10(Math.max(1e-10,2*Math.hypot(re,im)/n));
}
function measures(pcm,start,seconds=0.3){
 const from=Math.round(start*rate),n=Math.round(seconds*rate),w=2*Math.PI*880/rate;assert.ok(from+n<=pcm.length);
 let sum=0,re=0,im=0;for(let i=0;i<n;i++){const x=pcm[from+i];sum+=x*x;re+=x*Math.cos(w*i);im+=x*Math.sin(w*i);}
 const music=2*Math.hypot(re,im)/n,other=Math.sqrt(Math.max(1e-20,sum/n-music*music/2));
 return {musicDb:20*Math.log10(Math.max(1e-10,music)),residualDb:20*Math.log10(other)};
}
(async()=>{
 const server=spawn(process.execPath,['scripts/serve.js'],{env:{...process.env,PORT:'3136'},stdio:['ignore','pipe','inherit']});let browser;
 try{
  await new Promise((resolve,reject)=>{server.stdout.on('data',d=>{if(d.toString().includes('preview on port'))resolve();});server.on('error',reject);server.on('exit',c=>reject(Error('server exit '+c)));});
  browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});const page=await browser.newPage({acceptDownloads:true});
  await page.goto('http://127.0.0.1:3136');
  for(const file of ['./experimental/grand-hall.js','./experimental/offline-hall-stem.js','./experimental/offline-hall-mixer.js'])
   await page.addScriptTag({path:path.join(__dirname,file)});
  const outputs={};
  for(const mode of ['dry','original','voice']) {
   const details=await page.evaluate(async mode=>{
    const sr=48000,duration=4,len=duration*sr,mixer=VoiceCutOfflineAudio;
    const original=new Float32Array(len),voice=new Float32Array(len),music=new Float32Array(len);
    for(let i=0;i<len;i++){
      const t=i/sr;
      if(t>=.2 && t<.45)original[i]=.12*Math.sin(2*Math.PI*440*t);
      if(t>=1.2 && t<1.45)voice[i]=.12*Math.sin(2*Math.PI*660*t);
      music[i]=.12*Math.sin(2*Math.PI*880*t);
    }
    const plan=mixer.makeMixPlan({sampleRate:sr,duration,tracks:[
      {channels:[original],sampleRate:sr,start:0,gain:1},
      {channels:[voice],sampleRate:sr,start:0,gain:1},
      {channels:[music],sampleRate:sr,start:0,gain:.05}
    ]});
    const groups=[{role:'original',indexes:[0]},{role:'overlay',clipId:'vo',clipType:'voiceover',indexes:[1]},{role:'overlay',clipId:'music',clipType:'music',indexes:[2]}];
    const settings={enabled:true,dry:100,wet:80,decay:1.5,preDelay:35,width:80};
    const renderer=VoiceCutExperimentalHallMixer.createRenderer(plan,groups,mode==='dry'?[]:[{groupIndex:mode==='original'?0:1,settings}],{windowFrames:48000});
    const cfg={codec:'avc1.42001E',width:160,height:90,bitrate:350000,framerate:10,avc:{format:'avc'}};
    if(!(await VideoEncoder.isConfigSupported(cfg)).supported)throw Error('H.264 unavailable in test browser');
    let audioCfg=null;
    for(const codec of ['mp4a.40.2','opus']){const cfg={codec,sampleRate:sr,numberOfChannels:2,bitrate:128000};if((await AudioEncoder.isConfigSupported(cfg)).supported){audioCfg=cfg;break;}}
    if(!audioCfg)throw Error('AAC and Opus are unavailable in test browser');
    const mux=new VoiceCutMuxer.WCMuxer({fragmentUs:1000000}),parts=[];let pendingVideo=null,problem=null;
    const drain=()=>parts.push(...mux.takeBoxes());
    const videoEncoder=new VideoEncoder({output:(chunk,meta)=>{try{
      if(meta?.decoderConfig?.description && !mux.videoCfg)mux.setVideoConfig(160,90,new Uint8Array(meta.decoderConfig.description));
      const bytes=new Uint8Array(chunk.byteLength);chunk.copyTo(bytes);
      const current={ts:chunk.timestamp,key:chunk.type==='key',data:bytes};
      if(pendingVideo){mux.addVideoSample(pendingVideo.ts,current.ts-pendingVideo.ts,pendingVideo.key,pendingVideo.data);drain();}pendingVideo=current;
    }catch(e){problem=e;}},error:e=>{problem=e;}});
    const audioEncoder=new AudioEncoder({output:(chunk,meta)=>{try{
      if(!mux.audioCfg)mux.setAudioConfig({codec:audioCfg.codec==='mp4a.40.2'?'aac':'opus',sampleRate:sr,channels:2,bitrate:128000,asc:meta?.decoderConfig?.description?new Uint8Array(meta.decoderConfig.description):null});
      const data=new Uint8Array(chunk.byteLength);chunk.copyTo(data);mux.addAudioSample(chunk.timestamp,chunk.duration||Math.round(1024/sr*1e6),data);drain();
    }catch(e){problem=e;}},error:e=>{problem=e;}});
    videoEncoder.configure(cfg);audioEncoder.configure(audioCfg);
    const canvas=document.createElement('canvas');canvas.width=160;canvas.height=90;const context=canvas.getContext('2d');context.fillStyle='#234';context.fillRect(0,0,160,90);
    let nextVideo=0,blocks=0;
    for(let first=0;first<len;first+=1024){
      while(nextVideo<duration*10 && nextVideo*100000<=first/sr*1000000){
        const frame=new VideoFrame(canvas,{timestamp:nextVideo*100000,duration:100000});videoEncoder.encode(frame,{keyFrame:nextVideo%10===0});frame.close();nextVideo++;
      }
      if(audioEncoder.encodeQueueSize>32)await audioEncoder.flush();
      const n=Math.min(1024,len-first),mixed=await renderer.renderBlock(first,n),planes=new Float32Array(n*2);planes.set(mixed.left);planes.set(mixed.right,n);
      const data=new AudioData({format:'f32-planar',sampleRate:sr,numberOfFrames:n,numberOfChannels:2,timestamp:Math.round(first/sr*1e6),data:planes.buffer});
      audioEncoder.encode(data);data.close();blocks++;if(problem)throw problem;
    }
    while(nextVideo<duration*10){const frame=new VideoFrame(canvas,{timestamp:nextVideo*100000,duration:100000});videoEncoder.encode(frame,{keyFrame:nextVideo%10===0});frame.close();nextVideo++;}
    await videoEncoder.flush();await audioEncoder.flush();if(problem)throw problem;
    if(pendingVideo)mux.addVideoSample(pendingVideo.ts,100000,pendingVideo.key,pendingVideo.data);
    drain();parts.push(...mux.finish());
    const moov=parts.find(b=>b.length>8 && b[4]===109 && b[5]===111 && b[6]===111 && b[7]===118);if(moov)VoiceCutMuxer.patchMoovDurations(moov,mux.totalDurations());
    videoEncoder.close();audioEncoder.close();renderer.dispose();
    const blob=new Blob(parts,{type:'video/mp4'});
    const base64=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result.split(',')[1]);reader.onerror=()=>reject(reader.error);reader.readAsDataURL(blob);});
    return {blocks,bytes:blob.size,codec:audioCfg.codec,base64};
   },mode);
   const file=path.join(dir,mode+'.mp4');fs.writeFileSync(file,Buffer.from(details.base64,'base64'));delete details.base64;const pcm=read(file);
   outputs[mode]={details,duration:pcm.length/rate,originalTone:tonePower(pcm,.27,440),afterOriginal:measures(pcm,.65),afterVoice:measures(pcm,1.65),music:measures(pcm,3.3)};
  }
  for(const o of Object.values(outputs))assert.ok(Math.abs(o.duration-4)<.1 && o.details.blocks>180 && o.details.bytes>1000,JSON.stringify(outputs));
  assert.ok(outputs.original.afterOriginal.residualDb-outputs.dry.afterOriginal.residualDb>10,'original hall must create an encoded tail');
  assert.ok(outputs.voice.afterVoice.residualDb-outputs.dry.afterVoice.residualDb>10,'voice hall must create an encoded tail');
  // A lossy encoder's noise floor can differ substantially between files;
  // compare the actual original tone while it is playing, not noise after it.
  assert.ok(Math.abs(outputs.voice.originalTone-outputs.dry.originalTone)<2,`voice hall must not change original: ${JSON.stringify(outputs)}`);
  for(const mode of ['original','voice'])assert.ok(Math.abs(outputs[mode].music.musicDb-outputs.dry.music.musicDb)<1,'music gain must remain stable');
  console.log('Experimental hall MP4 measurements:',JSON.stringify(outputs));
 }finally{if(browser)await browser.close();server.kill();fs.rmSync(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
