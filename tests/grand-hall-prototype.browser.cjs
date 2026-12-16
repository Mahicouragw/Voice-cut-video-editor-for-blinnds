// Actual Web Audio graph smoke test of the *unintegrated* Grand Hall prototype.
// It does not test the editor, mobile WebView, preview/export parity, or tails
// across cuts. Those are required before exposing any control to users.
const {chromium}=require('playwright');
const assert=require('node:assert/strict');
const path=require('node:path');
(async()=>{
  const browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});
  try {
    const page=await browser.newPage();
    await page.goto('about:blank');
    await page.addScriptTag({path:path.join(__dirname,'./experimental/grand-hall.js')});
    const result=await page.evaluate(async()=>{
      const rate=48000,at=.1;
      async function render(settings){
        const ctx=new OfflineAudioContext(2,rate*2,rate);
        const input=ctx.createBuffer(1,rate/2,rate);input.getChannelData(0)[at*rate]=1;
        const source=ctx.createBufferSource();source.buffer=input;
        const graph=VoiceCutGrandHall.createGraph(ctx,settings);
        source.connect(graph.input);graph.output.connect(ctx.destination);source.start();
        const output=await ctx.startRendering();graph.dispose();
        const channels=[output.getChannelData(0),output.getChannelData(1)];
        const energy=(channel,start,end)=>{let sum=0;for(let i=Math.round(start*rate);i<Math.round(end*rate);i++)sum+=channel[i]*channel[i];return sum;};
        return {direct:channels[0][at*rate],before:energy(channels[0],.11,.14),
          after:energy(channels[0],.17,.7),late:energy(channels[0],.8,1.1),
          diff:channels[0].reduce((sum,x,i)=>sum+(x-channels[1][i])**2,0),
          total:energy(channels[0],0,2)};
      }
      return {bypass:await render({enabled:false,dry:0,wet:100}),
        dry:await render({enabled:true,dry:50,wet:0}),
        wet:await render({enabled:true,dry:0,wet:100,preDelay:50,decay:1.5,width:100}),
        half:await render({enabled:true,dry:0,wet:50,preDelay:50,decay:1.5,width:100})};
    });
    assert.ok(Math.abs(result.bypass.direct-1)<1e-6,'disabled graph passes the dry signal');
    assert.ok(Math.abs(result.dry.direct-.5)<1e-6 && result.dry.after<1e-12,'dry gain has no wet tail');
    assert.ok(result.wet.before<1e-12 && result.wet.after>.001 && result.wet.late>0,'pre-delay and real tail');
    assert.ok(result.wet.diff>.001,'stereo tail');
    assert.ok(Math.abs(result.half.total/result.wet.total-.25)<.001,'wet gain is linear amplitude');
    console.log('Grand Hall prototype, OfflineAudioContext:',JSON.stringify(result));
  } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
