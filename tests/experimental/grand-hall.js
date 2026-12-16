/* Grand Hall reverb building blocks. This module is not yet wired into the
 * editor; callers must use the same graph in preview and export and verify
 * resource use, routing and persistence before exposing it to users. */
(function(root) {
  'use strict';
  const PRESET=Object.freeze({enabled:false,decay:2.8,preDelay:35,dry:100,wet:25,size:75,width:80,lowCut:120});
  function settings(value={}) {
    if(!value || typeof value!=='object' || Array.isArray(value) ||
       (value.enabled !== undefined && typeof value.enabled !== 'boolean')) throw Error('Invalid Grand Hall settings.');
    const number=(key,min,max)=>{
      const raw=value[key];
      if(raw===null || typeof raw==='boolean' || typeof raw==='object' || (typeof raw==='string' && !raw.trim())) throw Error('Invalid Grand Hall '+key+'.');
      const n=raw===undefined ? PRESET[key] : Number(raw);
      if(!Number.isFinite(n) || n<min || n>max)throw Error('Invalid Grand Hall '+key+'.');
      return n;
    };
    return {enabled:value.enabled===true,decay:number('decay',0.3,8),preDelay:number('preDelay',0,200),
      dry:number('dry',0,100),wet:number('wet',0,100),size:number('size',0,100),
      width:number('width',0,100),lowCut:number('lowCut',20,400)};
  }
  // Repeatable stereo diffuse response, with a decay time representing an
  // approximately 60 dB fall in its envelope. Width controls decorrelation;
  // size changes reflection density and initial buildup, not just wet level.
  function impulse(context,value) {
    const s=settings(value),rate=context.sampleRate,length=Math.ceil(rate*s.decay);
    if(!Number.isFinite(rate) || rate<8000 || rate>96000 || !Number.isSafeInteger(length))throw Error('Unsupported reverb sample rate.');
    const result=context.createBuffer(2,length,rate),l=result.getChannelData(0),r=result.getChannelData(1);
    let seed=0x713449bd,energyL=0,energyR=0;
    const noise=()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return (seed>>>0)/2147483648-1;};
    const width=s.width/100, normalizer=1/Math.sqrt(1+width*width);
    const buildUp=0.008+0.042*s.size/100, density=0.15+0.85*s.size/100;
    for(let i=0;i<length;i++){
      const t=i/rate,envelope=(1-Math.exp(-t/buildUp))*Math.exp(-Math.log(1000)*t/s.decay);
      const mid=noise(),side=noise(),mask=(noise()+1)*.5<density?1:0;
      l[i]=envelope*(mid+side*width)*normalizer*mask;
      r[i]=envelope*(mid-side*width)*normalizer*mask;
      energyL+=l[i]*l[i];energyR+=r[i]*r[i];
    }
    // Equal energy across settings avoids a hidden gain change when changing
    // decay or size. A combined dry+wet signal can still exceed full scale.
    const scale=0.5/Math.sqrt(Math.max(energyL,energyR,1e-20));
    for(let i=0;i<length;i++){l[i]*=scale;r[i]*=scale;}
    return result;
  }
  function createGraph(context,value) {
    const s=settings(value),input=context.createGain(),output=context.createGain(),dry=context.createGain(),wet=context.createGain();
    const delay=context.createDelay(.25),highpass=context.createBiquadFilter(),conv=context.createConvolver();
    dry.gain.value=s.enabled?s.dry/100:1;wet.gain.value=s.enabled?s.wet/100:0;
    delay.delayTime.value=s.preDelay/1000;highpass.type='highpass';highpass.frequency.value=s.lowCut;
    conv.normalize=false;conv.buffer=impulse(context,s);
    input.connect(dry).connect(output);input.connect(delay).connect(highpass).connect(conv).connect(wet).connect(output);
    return {input,output,dispose(){for(const n of [input,output,dry,wet,delay,highpass,conv])try{n.disconnect();}catch(e){}}};
  }
  const api={PRESET,settings,impulse,createGraph};
  if(typeof module!=='undefined' && module.exports)module.exports=api;
  else root.VoiceCutGrandHall=api;
})(globalThis);
