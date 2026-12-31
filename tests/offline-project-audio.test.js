const {test}=require('node:test');
const assert=require('node:assert/strict');
const core=require('../web/core');
const mixer=require('../web/offline-audio');
const {prepareProject}=require('../web/offline-project-audio');
const rate=4;
function file(name){return {name,size:4,arrayBuffer:async()=>new ArrayBuffer(4)};}
function decoded(values){const pcm=Float32Array.from(values);return {length:pcm.length,sampleRate:rate,numberOfChannels:1,getChannelData:()=>pcm};}
const inputs={video:decoded([1,1,1,1,9,9,9,9,1,1,1,1]),music:decoded([2,2,2,2,2,2,2,2]),voice:decoded([3,3,3,3])};
const decode=async f=>inputs[f.name];
function project(extra={}){return {videoFile:file('video'),duration:3,trimStart:0,trimEnd:3,segments:[{start:0,end:1},{start:2,end:3}],speedRanges:[],freezes:[],playbackSpeed:1,originalAudio:{volume:100,muted:false,fadeIn:2,fadeOut:0,noiseReduction:'off'},ducking:{enabled:false},clips:[{type:'music',file:file('music'),duration:2,trimStart:.5,trimEnd:.5,startTime:1.5,volume:50,muted:false,fadeIn:0,fadeOut:0,noiseReduction:'off'},{type:'voiceover',file:file('voice'),duration:1,trimStart:0,trimEnd:0,startTime:2.5,volume:100,muted:false,fadeIn:0,fadeOut:0,noiseReduction:'off'}],...extra};}
const opts={core,mixer,decode,sampleRate:rate,hasOriginalAudio:true,sourceTimelineAlignmentVerified:true};
const near=(actual,expected)=>{assert.equal(actual.length,expected.length);actual.forEach((x,i)=>assert.ok(Math.abs(x-expected[i])<1e-6,`${i}: ${x} != ${expected[i]}`));};
test('maps original cuts, global fades and trimmed overlays to kept samples',async()=>{
  const {plan,videoDuration,durationPlan}=await prepareProject(project(),opts);
  assert.equal(videoDuration,2);assert.equal(durationPlan.hasOverflow,true);assert.equal(plan.length,8);
  near(mixer.renderBlock(plan,0,8).left,[0,.125,.25,.375,.5,.625,1.75,1.875]);
});
test('extension retains later overlay audio and leaves the original clipped at its endpoint',async()=>{
  const {plan,durationPlan}=await prepareProject(project({extendVideo:true}),opts);
  assert.equal(durationPlan.outputDuration,3.5);assert.equal(plan.length,14);
  near(mixer.renderBlock(plan,8,6).left,[1,1,3,3,3,3]);
});
test('music auto-fade uses the extended output endpoint, not the old picture end',async()=>{
  const p=project({extendVideo:true,musicAutoFade:{enabled:true,duration:2}});
  const {plan}=await prepareProject(p,opts);
  near(mixer.renderBlock(plan,6,4).left,[1.75,1.75,.75,.625]);
});
test('unsupported processing is refused before files are decoded',async()=>{
  for(const settings of [{ducking:{enabled:true}},{freezes:[{at:1,hold:2}]},{exportNormalize:true},{originalAudio:{noiseReduction:'medium'}},{clips:[{type:'music',noiseReduction:'medium'}]}]) {
    await assert.rejects(prepareProject(project(settings),{...opts,decode:()=>{throw Error('must not decode');}}),{name:'UnsupportedProject'});
  }
});
test('cancellation, reconnect, channel and memory failures never produce a mix',async()=>{
  await assert.rejects(prepareProject(project(),{...opts,isCancelled:()=>true}),e=>e.cancelled===true);
  await assert.rejects(prepareProject(project({videoFile:null}),opts),/reconnected/);
  await assert.rejects(prepareProject(project(),{...opts,maxDecodedBytes:8}),/memory limit/);
  await assert.rejects(prepareProject(project(),{...opts,decode:async()=>({length:12,sampleRate:4,numberOfChannels:3,getChannelData(){}})}),/channel layout/);
});

test('refuses sources whose decoded timestamps were not independently verified',async()=>{
  await assert.rejects(prepareProject(project(),{...opts,sourceTimelineAlignmentVerified:false}),/timeline alignment/);
});

test('decoder distinguishes original movie timing from overlay timing',async()=>{
  const seen=[];
  await prepareProject(project(),{...opts,decode:async (f,s,context)=>{seen.push([f.name,context.role]);return decode(f);}});
  assert.deepEqual(seen,[['video','original'],['music','overlay'],['voice','overlay']]);
});

test('global and marked speeds retime source without shifting overlays',async()=>{
  const p=project({playbackSpeed:.5,speedRanges:[{start:0,end:1,rate:4}],originalAudio:{volume:100}});
  const {plan,videoDuration}=await prepareProject(p,opts);
  assert.equal(videoDuration,2.5);
  near(mixer.renderBlock(plan,0,10).left,[1,1,1,1,1,1,2,2,2,2]);
});
test('offline stretch preserves pitch at half and double speed',async()=>{
  const sr=48000, pcm=Float32Array.from({length:sr},(_,i)=>Math.sin(2*Math.PI*440*i/sr));
  for(const speed of [.5,2]) {
    const p=project({duration:1,segments:[{start:0,end:1}],trimEnd:1,clips:[],playbackSpeed:speed,originalAudio:{volume:100}});
    const {plan}=await prepareProject(p,{...opts,sampleRate:sr,decode:async()=>({length:sr,sampleRate:sr,numberOfChannels:1,getChannelData:()=>pcm})});
    assert.equal(plan.length,sr/speed);
    const out=mixer.renderBlock(plan,4800,12000).left;
    let crossings=0;
    for(let i=1;i<out.length;i++) if(out[i-1]<0 && out[i]>=0) crossings++;
    assert.ok(Math.abs(crossings-110)<=4,`speed ${speed}: ${crossings} crossings`);
  }
});

test('exports opening duplicate, retained cuts, speed and scoped adjustable hall without overlays',async()=>{
  const p=project({clips:[],originalAudio:{volume:100},openingClips:[{start:0,end:1}],speedRanges:[{start:0,end:1,rate:2}],clipAudioRanges:[{start:0,end:1,volume:50,reverb:{enabled:true,amount:42}}]});
  const calls=[];
  const {plan,videoDuration}=await prepareProject(p,{...opts,reverb:{applyStereo(channels,rate,params){calls.push(params.amount);return {channels:channels.map(c=>c.map(x=>x*2))};}}});
  assert.deepEqual(calls,[42,42]);
  assert.equal(videoDuration,2);
  near(mixer.renderBlock(plan,0,8).left,[1,1,1,1,1,1,1,1]);
});

test('whole soundtrack pans smoothly across independently rendered blocks',async()=>{
  const {plan}=await prepareProject(project({clips:[],originalAudio:{volume:100,exportPanStart:-100,exportPanEnd:100}}),opts);
  const all=mixer.renderBlock(plan,0,8), part=mixer.renderBlock(plan,3,3);
  near(part.left,all.left.slice(3,6));near(part.right,all.right.slice(3,6));
  assert.ok(all.right[0]<1e-6 && all.left[0]===1);
  assert.ok(all.left[7]<1e-6 && all.right[7]===1);
  assert.ok(all.left[3]>.9 && all.right[3]>.7);
});

test('multiple stereo keyframes reverse direction at their exact edited times',async()=>{
  const p=project({clips:[],originalAudio:{volume:100,exportPanPoints:[{time:.5,position:-100},{time:1,position:100},{time:1.5,position:-100}]}});
  const {plan}=await prepareProject(p,opts);
  const {left,right}=mixer.renderBlock(plan,0,8);
  assert.ok(right[2]<1e-6 && left[2]===1);
  assert.ok(left[4]<1e-6 && right[4]===1);
  assert.ok(right[6]<1e-6 && left[6]===1);
});

test('offline start, middle and end trims de-click original audio without changing duration or overlays',async()=>{
  const sr=48000;
  const p=project({segments:[{start:.25,end:1},{start:2,end:2.75}],trimStart:.25,trimEnd:2.75,originalAudio:{volume:100},clips:[{type:'music',file:file('music'),duration:1.5,startTime:0,volume:100}]});
  const decode=async f=>{
    const pcm=new Float32Array(sr*(f.name==='video'?3:1.5)).fill(f.name==='video'?.4:.1);
    if(f.name==='video') pcm.fill(-.4,2*sr);
    return {length:pcm.length,sampleRate:sr,numberOfChannels:1,getChannelData:()=>pcm};
  };
  for(const streamMix of [false,true]) {
    const {plan}=await prepareProject(p,{...opts,decode,sampleRate:sr,streamMix});
    assert.equal(plan.length,72000);
    const {left}=mixer.renderBlock(plan,0,plan.length);
    near([left[0],left[36000-1],left[36000],left[71999]],[.1,.1,.1,.1]);
    near([left[240],left[36240]],[.5,-.3]);
  }
});
