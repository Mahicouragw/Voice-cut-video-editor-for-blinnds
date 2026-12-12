// Exercises edit-list mapping against timestamped AAC decoded by WebCodecs.
// This is deliberately not an editor-export or Android-device test.
const {chromium}=require('playwright');
const {spawn,execFileSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'voicecut-edit-map-'));
const ff=(...args)=>execFileSync('ffmpeg',['-v','error',...args]);
const fixtures=[];
for(const delay of [0,1]) {
  const input=path.join(dir,`source-${delay}.mp4`),reference=path.join(dir,`reference-${delay}.wav`);
  const args=['-f','lavfi','-i','color=c=blue:s=320x180:r=24:d=5'];
  if(delay) args.push('-itsoffset',String(delay));
  args.push('-f','lavfi','-i','anoisesrc=color=pink:sample_rate=44100:duration=4:seed=123','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac','-y',input);
  ff(...args);
  ff('-i',input,'-map','0:a:0','-af','aresample=async=1:first_pts=0','-ar','44100','-ac','1','-c:a','pcm_s16le','-y',reference);
  fixtures.push({input,reference,delay});
}
function pcm(file){const raw=execFileSync('ffmpeg',['-v','error','-i',file,'-ac','1','-ar','44100','-f','f32le','-'],{maxBuffer:4000000});return new Float32Array(raw.buffer,raw.byteOffset,raw.length/4);}
function rms(samples,start,end){let sum=0;for(let i=start;i<end;i++)sum+=samples[i]*samples[i];return Math.sqrt(sum/(end-start));}
(async()=>{
 const server=spawn(process.execPath,['scripts/serve.js'],{env:{...process.env,PORT:'3108'},stdio:['ignore','pipe','inherit']});let browser;
 try {
  await new Promise((resolve,reject)=>{server.stdout.on('data',d=>{if(d.toString().includes('preview on port'))resolve();});server.on('error',reject);server.on('exit',c=>reject(Error('server exit '+c)));});
  browser=await chromium.launch();
  for(const {input,reference,delay} of fixtures) for(let trial=0;trial<2;trial++) {
   const page=await browser.newPage({acceptDownloads:true});await page.goto('http://127.0.0.1:3108');
   await page.addScriptTag({path:path.resolve('web/merge.js')});await page.addScriptTag({path:path.resolve('web/offline-mp4-timeline.js')});
   await page.evaluate(()=>{let el=document.createElement('input');el.type='file';el.id='input';document.body.appendChild(el);});await page.setInputFiles('#input',input);
   const download=page.waitForEvent('download');
   const meta=await page.evaluate(async()=>{
    const bytes=new Uint8Array(await document.querySelector('#input').files[0].arrayBuffer());
    const mapping=window.VoiceCutOfflineMp4Timeline.inspect(bytes), parsed=window.VoiceCutMerge.demuxMp4(bytes), track=parsed.audio;
    if(!track || track.codec!=='mp4a.40.2' || track.sampleRate!==44100 || track.channels!==1 || !track.asc) throw Error('Unexpected AAC fixture');
    const windowFrames=window.VoiceCutOfflineMp4Timeline.sampleWindow(mapping,track.sampleRate);
    const pcm=new Float32Array(windowFrames.movieEnd), coverage=new Uint8Array(pcm.length);let last=-1,fail=null;
    const decoder=new AudioDecoder({output(ad){try{
      if(ad.sampleRate!==track.sampleRate || ad.numberOfChannels!==1)throw Error('Unexpected decoded audio format');
      const first=Math.round(ad.timestamp*ad.sampleRate/1e6),count=ad.numberOfFrames;
      if(last>=0 && first!==last)throw Error(`Non-contiguous decoded frames ${last} -> ${first}`);last=first+count;
      const raw=new Float32Array(count);ad.copyTo(raw,{planeIndex:0,format:'f32-planar'});
      const slice=window.VoiceCutOfflineMp4Timeline.mapBlock(mapping,ad.sampleRate,first,count);
      if(slice)for(let i=0;i<slice.frames;i++){const pos=slice.movieStart+i;if(coverage[pos])throw Error('overlapping decoded blocks');coverage[pos]=1;pcm[pos]=raw[slice.sourceOffset+i];}
    }catch(e){fail=e;}finally{ad.close();}},error(e){fail=e;}});
    decoder.configure({codec:track.codec,sampleRate:track.sampleRate,numberOfChannels:1,description:track.asc});
    for(let i=0;i<track.samples.length;i++){
      const s=track.samples[i],next=track.samples[i+1];
      decoder.decode(new EncodedAudioChunk({type:'key',timestamp:Math.round(s.dts*1e6/track.timescale),duration:next?Math.round((next.dts-s.dts)*1e6/track.timescale):undefined,data:bytes.subarray(s.off,s.off+s.size)}));
    }
    await decoder.flush();decoder.close();if(fail)throw fail;
    for(let i=windowFrames.movieStart;i<windowFrames.movieEnd;i++)if(!coverage[i])throw Error(`decoded edit has a gap at frame ${i}`);
    const wav=new ArrayBuffer(44+pcm.length*2),dv=new DataView(wav),ascii=(p,s)=>{for(let i=0;i<s.length;i++)dv.setUint8(p+i,s.charCodeAt(i));};
    ascii(0,'RIFF');dv.setUint32(4,36+pcm.length*2,true);ascii(8,'WAVEfmt ');dv.setUint32(16,16,true);dv.setUint16(20,1,true);dv.setUint16(22,1,true);dv.setUint32(24,44100,true);dv.setUint32(28,88200,true);dv.setUint16(32,2,true);dv.setUint16(34,16,true);ascii(36,'data');dv.setUint32(40,pcm.length*2,true);
    for(let i=0;i<pcm.length;i++)dv.setInt16(44+i*2,Math.round(Math.max(-1,Math.min(1,pcm[i]))*32767),true);
    const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([wav]));a.download='mapped.wav';document.body.appendChild(a);a.click();return {mapping,windowFrames};
   });
   const output=path.join(dir,`mapped-${delay}-${trial}.wav`);await(await download).saveAs(output);
   const actual=pcm(output),expected=pcm(reference);let diff=0,power=0,n=Math.min(actual.length,expected.length);
   for(let i=0;i<n;i++){diff+=(actual[i]-expected[i])**2;power+=expected[i]**2;}
   const relative=Math.sqrt(diff/Math.max(power,1e-12));
   assert.ok(Math.abs(actual.length-expected.length)<1100,`unexpected lengths ${actual.length} ${expected.length}`);
   assert.ok(relative<.04,`mapped decoded audio differs from ffmpeg by ${(relative*100).toFixed(2)}%`);
   if(delay) {assert.ok(rms(actual,4410,22050)<.0001);assert.ok(rms(actual,52920,66150)>.01);assert.ok(Math.abs(meta.windowFrames.movieStart/44100-1)<.03);}
   else {assert.ok(meta.mapping.mediaStart>0,'AAC priming should be represented as a media edit');assert.ok(rms(actual,4410,22050)>.01);}
   console.log(`MP4 delay=${delay} trial=${trial+1} edit=${JSON.stringify(meta.mapping)} relative reference error=${(100*relative).toFixed(3)}%`);
   await page.close();
  }
 }finally{if(browser)await browser.close();server.kill();fs.rmSync(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
