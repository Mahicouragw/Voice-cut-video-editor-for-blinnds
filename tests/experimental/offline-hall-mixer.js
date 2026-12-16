/* Experimental per-track, bounded-window hall mixer. Not used by the editor.
 * The caller supplies already validated mixer track groups and explicitly
 * selects only original or voice-over groups. Unsupported state is rejected,
 * not silently ignored. Windows are cached but may be expensive to render.
 */
(function(root){
  'use strict';
  function aborted(options,disposed){
    if(disposed() || options.isCancelled?.()) {const e=new Error('Rendering cancelled.');e.cancelled=true;throw e;}
  }
  function createRenderer(plan,groups,effects,options={}) {
    const mixer=options.mixer || root.VoiceCutOfflineAudio;
    const hall=options.hall || root.VoiceCutGrandHall;
    const stem=options.stem || root.VoiceCutExperimentalHallStem;
    if(!mixer || !hall || !stem || !plan || !Array.isArray(plan.tracks) ||
       !Number.isSafeInteger(plan.length) || plan.length<=0 ||
       !Number.isSafeInteger(plan.sampleRate) || plan.sampleRate<8000 || plan.sampleRate>96000 ||
       !Array.isArray(groups) || !Array.isArray(effects)) throw new Error('Invalid hall mix plan.');
    const seen=new Set();
    for(const group of groups){
      if(!group || !Array.isArray(group.indexes) || !group.indexes.length ||
         (group.role!=='original' && group.role!=='overlay')) throw new Error('Invalid hall track group.');
      for(const index of group.indexes){
        if(!Number.isSafeInteger(index) || index<0 || index>=plan.tracks.length || seen.has(index)) throw new Error('Hall track groups must be disjoint.');
        seen.add(index);
      }
    }
    if(seen.size!==plan.tracks.length) throw new Error('Hall track groups must cover the mix.');
    // Capture the routing for the duration of this renderer. Later edits to a
    // caller's group arrays must not silently send another track to an effect.
    groups=groups.map(group=>({...group,indexes:[...group.indexes]}));
    if(effects.length>8) throw new Error('Too many hall tracks for the experimental renderer.');
    const selected=new Map(),selectedIndexes=new Set();
    for(const effect of effects){
      if(!effect || !Number.isSafeInteger(effect.groupIndex) || effect.groupIndex<0 || effect.groupIndex>=groups.length || selected.has(effect.groupIndex)) throw new Error('Invalid hall effect selection.');
      const group=groups[effect.groupIndex];
      if(group.role!=='original' && !(group.role==='overlay' && group.clipType==='voiceover')) throw new Error('Hall may only be applied to original or voice-over.');
      const settings=hall.settings(effect.settings);
      if(settings.enabled){selected.set(effect.groupIndex,{group,settings});for(const i of group.indexes) selectedIndexes.add(i);}
      else selected.set(effect.groupIndex,null); // still catches duplicates
    }
    const active=[...selected].filter(([,value])=>value);
    const dryPlan={...plan,tracks:plan.tracks.filter((_,index)=>!selectedIndexes.has(index))};
    const windowFrames=options.windowFrames ?? Math.round(plan.sampleRate*4);
    const maxCacheBytes=options.maxCacheBytes ?? 16*1024*1024;
    const maxBlockFrames=options.maxBlockFrames ?? Math.round(plan.sampleRate*4);
    if(!Number.isSafeInteger(windowFrames) || windowFrames<=0 || !Number.isSafeInteger(maxBlockFrames) || maxBlockFrames<=0 ||
       !Number.isFinite(maxCacheBytes) || maxCacheBytes<0) throw new Error('Invalid hall window limit.');
    // One window per selected stem, with least-recently-used eviction. Cache
    // memory is bounded separately from browser convolution allocations.
    const cache=new Map();let cachedBytes=0,disposed=false,busy=false;
    function store(key,value){
      const bytes=value.left.byteLength+value.right.byteLength;
      if(bytes>maxCacheBytes)return;
      while(cachedBytes+bytes>maxCacheBytes && cache.size){const first=cache.keys().next().value;cachedBytes-=cache.get(first).bytes;cache.delete(first);}
      cache.set(key,{...value,bytes});cachedBytes+=bytes;
    }
    async function getWindow(groupIndex,entry,first) {
      const key=groupIndex+':'+first;
      if(cache.has(key)){const hit=cache.get(key);cache.delete(key);cache.set(key,hit);return hit;}
      const count=Math.min(windowFrames,plan.length-first);
      const result=await stem.renderWindow(plan,entry.group.indexes,entry.settings,first,count,{
        mixer,hall,Context:options.Context,maxEstimatedBytes:options.maxEstimatedBytes,
        blockFrames:options.blockFrames,isCancelled:()=>disposed || !!options.isCancelled?.(),
      });
      aborted(options,()=>disposed);
      if(!result || !(result.left instanceof Float32Array) || !(result.right instanceof Float32Array) || result.left.length!==count || result.right.length!==count) throw new Error('Invalid hall window result.');
      store(key,result);return result;
    }
    async function renderBlock(first,count){
      if(busy)throw new Error('Concurrent hall renders are not supported.');
      if(!Number.isSafeInteger(first) || !Number.isSafeInteger(count) || first<0 || count<0 || count>maxBlockFrames || first+count>plan.length) throw new Error('Invalid audio block.');
      aborted(options,()=>disposed);busy=true;
      try{
        const out=mixer.renderBlock(dryPlan,first,count);
        for(const [groupIndex,entry] of active){
          let position=first;
          while(position<first+count){
            aborted(options,()=>disposed);
            const windowStart=Math.floor(position/windowFrames)*windowFrames;
            const window=await getWindow(groupIndex,entry,windowStart);
            const inWindow=position-windowStart,n=Math.min(first+count-position,window.left.length-inWindow);
            if(n<=0)throw new Error('Invalid hall window.');
            const offset=position-first;
            for(let i=0;i<n;i++){out.left[offset+i]+=window.left[inWindow+i];out.right[offset+i]+=window.right[inWindow+i];}
            position+=n;
          }
        }
        aborted(options,()=>disposed);return out;
      }finally{busy=false;}
    }
    return {renderBlock,dispose(){disposed=true;cache.clear();cachedBytes=0;}};
  }
  const api={createRenderer};
  if(typeof module!=='undefined' && module.exports)module.exports=api;
  else root.VoiceCutExperimentalHallMixer=api;
})(globalThis);
