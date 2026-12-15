/* Experimental sample-clock hall stem rendering, NOT used by the editor.
 * Selected already-planned tracks feed the effect after cuts, gains and fades.
 * A targeted replacement gates dry AND wet and resets the reverb history at
 * its end; other tracks are not modified. This is a proposed policy, not a
 * promise of editor behavior. Live preview still needs matching semantics.
 */
(function(root){
  'use strict';
  function cancelled(isCancelled) {
    if (isCancelled?.()) { const e = new Error('Rendering cancelled.'); e.cancelled = true; throw e; }
  }
  async function renderWindow(plan,indexes,settings,firstFrame,count,options={}) {
    const mixer=options.mixer || root.VoiceCutOfflineAudio;
    const hall=options.hall || root.VoiceCutGrandHall;
    const Context=options.Context || root.OfflineAudioContext || root.webkitOfflineAudioContext;
    if(!mixer || !hall || !Context || !plan || !Array.isArray(plan.tracks) ||
       !Number.isSafeInteger(plan.length) || plan.length<=0 ||
       !Number.isSafeInteger(plan.sampleRate) || plan.sampleRate<8000 || plan.sampleRate>96000 ||
       !Number.isSafeInteger(firstFrame) || firstFrame<0 || !Number.isSafeInteger(count) || count<=0 ||
       firstFrame+count>plan.length || !Array.isArray(indexes) || !indexes.length ||
       new Set(indexes).size!==indexes.length ||
       indexes.some(i=>!Number.isSafeInteger(i) || i<0 || i>=plan.tracks.length)) throw new Error('Invalid hall stem.');
    const chosen=hall.settings(settings), tracks=indexes.map(i=>plan.tracks[i]);
    // A single output gate is valid only for tracks with identical replacement
    // intervals. Different voices must be processed as different stems.
    const silence=tracks[0].silence;
    if(!Array.isArray(silence) || tracks.some(t=>!Array.isArray(t.silence) || JSON.stringify(t.silence)!==JSON.stringify(silence)))
      throw new Error('Hall tracks have different replacement intervals.');
    if(silence.some(s=>!s || !Number.isSafeInteger(s.start) || !Number.isSafeInteger(s.end) || s.start<0 || s.end<=s.start))
      throw new Error('Invalid hall silence interval.');
    const limit=options.maxEstimatedBytes ?? 64*1024*1024, block=options.blockFrames ?? 32768;
    const outputBytes=count*2*4;
    if(!Number.isFinite(limit) || limit<=0 || !Number.isSafeInteger(block) || block<=0 ||
       !Number.isSafeInteger(outputBytes) || outputBytes>limit) throw new Error('Hall stem exceeds the estimated memory limit.');
    cancelled(options.isCancelled);
    const left=new Float32Array(count),right=new Float32Array(count);
    const subset={sampleRate:plan.sampleRate,length:plan.length,tracks};
    // Build audible spans between replacement intervals. Starting each span
    // with an empty graph prevents older tails returning after replacement.
    const spans=[];let cursor=0;
    for(const s of [...silence].sort((a,b)=>a.start-b.start)) {
      const start=Math.min(plan.length,s.start),end=Math.min(plan.length,s.end);
      if(start>cursor)spans.push({start:cursor,end:start});
      cursor=Math.max(cursor,end);
    }
    if(cursor<plan.length)spans.push({start:cursor,end:plan.length});
    for(const span of spans) {
      const begin=Math.max(firstFrame,span.start),end=Math.min(firstFrame+count,span.end);
      if(end<=begin)continue;
      // Finite convolution history plus one second for the preceding IIR
      // high-pass to settle. Test approximation on each supported browser.
      const history=Math.min(begin-span.start,Math.ceil((chosen.decay+chosen.preDelay/1000+1)*plan.sampleRate));
      const inputStart=begin-history,length=history+end-begin;
      // Estimate only: browsers/convolution engines may allocate more and
      // may not reclaim previous contexts before the next span is rendered.
      const estimated=length*2*4*3+Math.ceil(chosen.decay*plan.sampleRate)*2*4+outputBytes;
      if(!Number.isSafeInteger(estimated) || estimated>limit) throw new Error('Hall stem exceeds the estimated memory limit.');
      cancelled(options.isCancelled);
      const ctx=new Context(2,length,plan.sampleRate),input=ctx.createBuffer(2,length,plan.sampleRate);
      for(let offset=0;offset<length;offset+=block) {
        cancelled(options.isCancelled);
        const mixed=mixer.renderBlock(subset,inputStart+offset,Math.min(block,length-offset));
        input.getChannelData(0).set(mixed.left,offset);input.getChannelData(1).set(mixed.right,offset);
        // Allow cancel events while assembling, not during startRendering().
        if(offset+block<length) await new Promise(resolve=>setTimeout(resolve,0));
      }
      cancelled(options.isCancelled);
      const source=ctx.createBufferSource(),graph=hall.createGraph(ctx,chosen);
      source.buffer=input;source.connect(graph.input);graph.output.connect(ctx.destination);
      try {
        source.start();
        // There is no portable way to stop an OfflineAudioContext already
        // rendering; check cancellation again when it completes.
        const output=await ctx.startRendering();
        cancelled(options.isCancelled);
        left.set(output.getChannelData(0).subarray(history),begin-firstFrame);
        right.set(output.getChannelData(1).subarray(history),begin-firstFrame);
      } finally {
        try{source.disconnect();}catch(e){}
        graph.dispose();
      }
    }
    return {left,right};
  }
  async function renderStem(plan,indexes,settings,options={}) {
    return renderWindow(plan,indexes,settings,0,plan.length,options);
  }
  const api={renderStem,renderWindow};
  if(typeof module!=='undefined' && module.exports)module.exports=api;
  else root.VoiceCutExperimentalHallStem=api;
})(globalThis);
