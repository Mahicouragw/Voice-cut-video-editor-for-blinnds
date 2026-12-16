// Prototype DSP validation only. These tests do not imply editor integration.
const test = require('node:test');
const assert = require('node:assert/strict');
const hall = require('./experimental/grand-hall.js');
function context(sampleRate=48000) {
  return {sampleRate,createBuffer(channels,length,rate){
    const data=Array.from({length:channels},()=>new Float32Array(length));
    return {numberOfChannels:channels,length,sampleRate:rate,getChannelData(i){return data[i];}};
  }};
}
test('Grand Hall preset is opt-in and settings reject invalid values',()=>{
  assert.equal(hall.settings().enabled,false);
  assert.equal(hall.settings({enabled:true}).enabled,true);
  for(const value of [null,[],true,{enabled:'true'},{enabled:1}]) assert.throws(()=>hall.settings(value),/Invalid Grand Hall/);
  for(const [key,value] of [['decay',0],['decay',9],['preDelay',201],['wet',NaN],['wet',null],['wet',''],['wet',true],['dry',-1],['width',101],['size',-1],['lowCut',401]])
    assert.throws(()=>hall.settings({[key]:value}),/Invalid Grand Hall/);
  assert.throws(()=>hall.impulse(context(192000),{}),/Unsupported/);
});
test('impulse is deterministic, bounded and width changes stereo decorrelation',()=>{
  const mono=hall.impulse(context(),{decay:1,width:0}), wide=hall.impulse(context(),{decay:1,width:100});
  const again=hall.impulse(context(),{decay:1,width:100});
  const ml=mono.getChannelData(0),mr=mono.getChannelData(1),l=wide.getChannelData(0),r=wide.getChannelData(1);
  assert.deepEqual(l,again.getChannelData(0));
  assert.deepEqual(ml,mr);
  let energyL=0,energyR=0,difference=0;
  for(let i=0;i<l.length;i++){assert.ok(Number.isFinite(l[i]) && Number.isFinite(r[i]));energyL+=l[i]*l[i];energyR+=r[i]*r[i];difference+=(l[i]-r[i])**2;}
  assert.ok(energyL<=.251 && energyR<=.251);
  assert.ok(difference>.1);
});
test('longer decay retains more energy later in the response',()=>{
  const rate=24000,short=hall.impulse(context(rate),{decay:1}).getChannelData(0),long=hall.impulse(context(rate),{decay:3}).getChannelData(0);
  const energy=(a,start,end)=>a.subarray(start*rate,end*rate).reduce((n,x)=>n+x*x,0);
  assert.ok(energy(long,.7,.9)>energy(short,.7,.9)*3);
});
