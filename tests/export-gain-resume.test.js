const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

// Execute the real syncAudioPlayback function with a controllable media
// element and AudioParam. A stall pauses the video just as the export hold
// does; the gain must be restored when playback resumes at the same volume.
function makeSyncHarness() {
  const src = fs.readFileSync(path.join(__dirname, '../web/app.js'), 'utf8');
  const start = src.indexOf('  function syncAudioPlayback(forExport = false) {');
  const end = src.indexOf('\n  // Overlay clips (music', start);
  assert.ok(start >= 0 && end > start);
  const writes = [];
  const audio = {paused:false, currentTime:1, playbackRate:1, pause() {this.paused=true;}};
  const node = {element:audio, lastExportGain:0.2, gain:{gain:{
    cancelScheduledValues() {}, setTargetAtTime(value) {writes.push(value);},
  }}};
  const clip = {id:'music',type:'music',duration:10,trimStart:0,trimEnd:0,startTime:0,volume:20,muted:false,fadeIn:0,fadeOut:0};
  const video = {currentTime:1,paused:true,muted:true,volume:1,playbackRate:1};
  const sandbox = {
    project:{playbackSpeed:1,trimStart:0,trimEnd:10,duration:10,originalAudio:{muted:true,volume:100,fadeIn:0,fadeOut:0},clips:[clip],ducking:{enabled:false,silenceWait:0},musicAutoFade:{}},
    video, audioNodes:new Map([['music',node]]), audioContext:{currentTime:1},
    VoiceCutCore:{speedAt:()=>1,autoMusicFadeGain:()=>1},
    isExporting:true,previewCutHold:false,exportCutHold:false,exportAudioPrime:null,exportTail:null,exportMusicEnd:null,
    voiceCurve:null,duckExportHotSince:0,duckExportSpokeUntil:0,duckSmHotSince:0,duckSmSpokeUntil:0,duckSilenceStart:null,
    performance:{now:()=>1000}, keptPositionNow:()=>({pos:1,total:10}), clipWindowOffset:()=>1,
    keptClipAudioTime:()=>1, shouldClipPlayNow:()=>!video.paused,
    playClipElement:el=>{el.paused=false;}, setTimeout:fn=>{fn();},
  };
  vm.createContext(sandbox);
  vm.runInContext(src.slice(start,end)+'\nthis.sync = syncAudioPlayback;', sandbox);
  return {sandbox,node,audio,video,writes};
}

test('an export pause fades music out and restores its configured gain on resume', () => {
  const {sandbox,audio,video,writes} = makeSyncHarness();
  sandbox.sync(true);
  assert.equal(audio.paused,true);
  assert.equal(writes.at(-1),0,'pause starts the fade-out');
  video.paused=false;
  sandbox.sync(true);
  assert.equal(audio.paused,false,'music resumes');
  assert.equal(writes.at(-1),0.2,'the 20 percent music gain is restored');
});
