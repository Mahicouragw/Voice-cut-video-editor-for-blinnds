// Experimental project settings model only; editor controls are not wired.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const hall=require('./experimental/grand-hall');
const model=require('./experimental/grand-hall-project');
const original={kind:'original'},voice={kind:'voiceover',id:'vo1'};
function project(){return {videoFile:new File(['video bytes'],'video.mp4'),segments:[{start:0,end:2}],originalAudio:{volume:20,muted:false},clips:[
 {id:'vo1',type:'voiceover',file:new File(['recording'],'vo.wav'),volume:70},
 {id:'vo2',type:'voiceover',file:new File(['another'],'vo2.wav'),volume:50},
 {id:'music',type:'music',file:new File(['music'],'music.wav'),volume:5},
 {id:'enhanced',type:'voiceover',isEnhancedOriginal:true,volume:20}]};}
test('legacy projects default to off without mutating originals',()=>{
 const p=project();assert.equal(model.read(p,original,hall).enabled,false);assert.equal(model.read(p,voice,hall).enabled,false);
 assert.ok(!('grandHall' in p.originalAudio));assert.ok(!('grandHall' in p.clips[0]));
});
test('original and voice settings are independent and do not mutate recorded files',async()=>{
 const p=project(),p1=model.write(p,original,{enabled:true,wet:17,decay:2},hall),p2=model.write(p1,voice,{enabled:true,wet:61,decay:4},hall);
 assert.equal(model.read(p2,original,hall).wet,17);assert.equal(model.read(p2,voice,hall).wet,61);
 assert.equal(model.read(p2,{kind:'voiceover',id:'vo2'},hall).enabled,false);
 assert.ok(!('grandHall' in p.originalAudio));assert.ok(!('grandHall' in p1.clips[0]));
 assert.equal(p2.videoFile,p.videoFile);assert.equal(p2.clips[0].file,p.clips[0].file);
 assert.equal(await p2.clips[0].file.text(),'recording');assert.equal(p2.clips[2].volume,5);
 const copy=model.read(p2,voice,hall);copy.wet=0;assert.equal(model.read(p2,voice,hall).wet,61);
 const snapshot=structuredClone(p2),changed=model.write(p2,voice,{enabled:false},hall);
 assert.equal(model.read(changed,voice,hall).enabled,false);assert.equal(model.read(snapshot,voice,hall).wet,61);
});
test('rejects missing, duplicate, wrong-track and corrupt settings without mutation',()=>{
 const p=project(),before=JSON.stringify(p),files=[p.videoFile,...p.clips.map(c=>c.file)];
 assert.throws(()=>model.write(p,{kind:'voiceover',id:'missing'},{enabled:true},hall),/missing or ambiguous/);
 assert.throws(()=>model.write(p,{kind:'voiceover',id:'music'},{enabled:true},hall),/Select a voice-over/);
 assert.throws(()=>model.write(p,{kind:'voiceover',id:'enhanced'},{enabled:true},hall),/Select a voice-over/);
 assert.throws(()=>model.write(p,voice,{enabled:true,wet:101},hall),/Invalid/);
 assert.throws(()=>model.write(p,voice,undefined,hall),/required/);
 const duplicate={...p,clips:[...p.clips,{...p.clips[0]}]};
 assert.throws(()=>model.read(duplicate,voice,hall),/missing or ambiguous/);
 p.clips[0].grandHall={enabled:'true'};assert.throws(()=>model.read(p,voice,hall),/Invalid/);delete p.clips[0].grandHall;
 assert.equal(JSON.stringify(p),before);
 assert.deepEqual([p.videoFile,...p.clips.map(c=>c.file)],files);
});
