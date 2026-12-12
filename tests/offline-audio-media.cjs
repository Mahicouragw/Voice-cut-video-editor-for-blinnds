// Encode and inspect real AAC output from the offline mixer foundation. This
// does not exercise the editor export or replace Android/TalkBack testing.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {makeMixPlan,renderBlock} = require('../web/offline-audio');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'voicecut-offline-'));
const rate=48000;
function tone(hz, seconds, amplitude) {
  const samples=new Float32Array(seconds*rate);
  for(let i=0;i<samples.length;i++) samples[i]=amplitude*Math.sin(2*Math.PI*hz*i/rate);
  return samples;
}
function wav(plan, blockSize) {
  const data=Buffer.alloc(plan.length*4);
  for(let start=0;start<plan.length;start+=blockSize) {
    const n=Math.min(blockSize,plan.length-start), block=renderBlock(plan,start,n);
    for(let i=0;i<n;i++) for(let ch=0;ch<2;ch++) {
      const value=(ch?block.right:block.left)[i];
      data.writeInt16LE(Math.round(Math.max(-1,Math.min(1,value))*32767),4*(start+i)+2*ch);
    }
  }
  const header=Buffer.alloc(44);
  header.write('RIFF',0);header.writeUInt32LE(36+data.length,4);header.write('WAVEfmt ',8);
  header.writeUInt32LE(16,16);header.writeUInt16LE(1,20);header.writeUInt16LE(2,22);
  header.writeUInt32LE(rate,24);header.writeUInt32LE(rate*4,28);header.writeUInt16LE(4,32);header.writeUInt16LE(16,34);
  header.write('data',36);header.writeUInt32LE(data.length,40);
  return Buffer.concat([header,data]);
}
function power(pcm,start,hz) {
  const offset=Math.round(start*rate), length=rate/2, w=2*Math.PI*hz/rate;
  let re=0,im=0;
  for(let i=0;i<length;i++) {const x=pcm[offset+i];re+=x*Math.cos(w*i);im+=x*Math.sin(w*i);}
  return 20*Math.log10(Math.max(1e-10,2*Math.hypot(re,im)/length));
}
try {
  const original=tone(440,4,.12), music=tone(660,3,.12), sfx=tone(880,2,.12);
  const tracks=[
    {channels:[original],sampleRate:rate,start:0,gain:.8},
    {channels:[music],sampleRate:rate,start:3,gain:.5,automation:[{time:0,value:1},{time:1,value:1},{time:2,value:.5},{time:3,value:.5}]},
    {channels:[sfx],sampleRate:rate,start:4,gain:.3}
  ];
  for(const seconds of [4,6]) for(let trial=1;trial<=2;trial++) {
    const p=makeMixPlan({sampleRate:rate,duration:seconds,tracks});
    const data=wav(p,trial===1?1024:11777);
    const first=path.join(dir,`${seconds}-${trial}.wav`), out=path.join(dir,`${seconds}-${trial}.m4a`);
    fs.writeFileSync(first,data);
    execFileSync('ffmpeg',['-v','error','-y','-i',first,'-c:a','aac','-b:a','192k',out]);
    const duration=Number(execFileSync('ffprobe',['-v','error','-show_entries','format=duration','-of','default=noprint_wrappers=1:nokey=1',out],{encoding:'utf8'}));
    assert.ok(Math.abs(duration-seconds)<.04,`duration ${duration} should be ${seconds}`);
    const raw=execFileSync('ffmpeg',['-v','error','-i',out,'-ac','1','-ar',String(rate),'-f','f32le','-'],{maxBuffer:4*1024*1024});
    const pcm=new Float32Array(raw.buffer,raw.byteOffset,raw.length/4);
    const reference=power(pcm,1,440), overlapping=power(pcm,3.25,660);
    const relative=overlapping-reference, expected=20*Math.log10(.5/.8);
    assert.ok(Math.abs(relative-expected)<1,`configured gain mismatch: ${relative} vs ${expected} dB`);
    if(seconds===6) {
      assert.ok(power(pcm,4.5,660)>-30,'music tail must remain in AAC file');
      assert.ok(power(pcm,4.5,880)>-35,'sound-effect tail must remain in AAC file');
      assert.ok(power(pcm,4.5,440)<-60,'original audio must not be stretched into the extension');
      const automationDelta=power(pcm,5.25,660)-power(pcm,4.25,660);
      assert.ok(Math.abs(automationDelta-20*Math.log10(.5/.75))<1,`automation envelope mismatch: ${automationDelta} dB`);
    }
    console.log(`duration=${seconds}s trial=${trial}: actual=${duration}s relative gain=${relative.toFixed(2)}dB`);
  }
  console.log('Offline PCM to AAC checks passed; this is not an editor export test.');
} finally { fs.rmSync(dir,{recursive:true,force:true}); }
