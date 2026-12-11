const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function harness(clips, nodes) {
  const src = fs.readFileSync(path.join(__dirname, '../web/app.js'), 'utf8');
  const start = src.indexOf('  async function prepareOpeningExportAudio() {');
  const end = src.indexOf('\n  // Overlay clips (music', start);
  assert.ok(start >= 0 && end > start);
  const sandbox = {
    project:{clips}, video:{currentTime:0}, audioNodes:new Map(nodes), exportAudioPrime:null,
    clipWindowOffset:clip=>-clip.startTime,
    keptClipAudioTime:clip=>clip.trimStart,
    exportVisibleNow:()=>Date.now(), setTimeout, clearTimeout, $:()=>({textContent:''}), announce:()=>{},
  };
  vm.createContext(sandbox);
  vm.runInContext(src.slice(start,end)+'\nthis.prepare=prepareOpeningExportAudio; this.cancel=cancelOpeningExportAudio;',sandbox);
  return sandbox;
}
function clip(id, extra={}) {return {id,startTime:0,trimStart:0,trimEnd:0,duration:10,muted:false,...extra};}
function element(play) {
  return {currentTime:0,seeking:false,play,pauseCount:0,pause(){this.pauseCount++;},addEventListener(){},removeEventListener(){}};
}

test('opening audio is primed before capture, while muted and later clips are skipped', async()=>{
  let release; const pending=new Promise(resolve=>{release=resolve;});
  const first=element(()=>pending), muted=element(()=>{throw Error('muted must not play');}), later=element(()=>{throw Error('later clip must not play');});
  const firstNode={element:first,lastExportGain:0.3};
  const h=harness([clip('first'),clip('muted',{muted:true}),clip('later',{startTime:2})], [['first',firstNode],['muted',{element:muted}],['later',{element:later}]]);
  let completed=false; const ready=h.prepare().then(()=>{completed=true;});
  await Promise.resolve(); assert.equal(completed,false); assert.ok(h.exportAudioPrime);
  release(); await ready;
  assert.equal(first.pauseCount,1); assert.equal(firstNode.lastExportGain,undefined);
  assert.equal(h.exportAudioPrime,null); assert.equal(muted.pauseCount,0); assert.equal(later.pauseCount,0);
});

test('a blocked opening clip fails rather than silently omitting its sound', async()=>{
  const el=element(()=>Promise.reject(new Error('blocked')));
  const h=harness([clip('music')],[['music',{element:el}]]);
  await assert.rejects(h.prepare(),err=>err.voiceCutAudioStart===true && /Music could not start/.test(err.message));
  assert.ok(el.pauseCount>0); assert.equal(h.exportAudioPrime,null);
});

test('cancelling while audio starts stops the priming operation', async()=>{
  const el=element(()=>new Promise(()=>{}));
  const h=harness([clip('music')],[['music',{element:el}]]);
  const pending=h.prepare(); h.cancel();
  await assert.rejects(pending,err=>err.voiceCutAudioStart===true);
  assert.ok(el.pauseCount>0); assert.equal(h.exportAudioPrime,null);
});
