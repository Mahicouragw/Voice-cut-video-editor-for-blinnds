// Experimental model through actual local project storage and page reload.
// This does not test editor controls or the app's undo/redo implementation.
const {chromium}=require('playwright');
const {spawn}=require('node:child_process');
const path=require('node:path');
const assert=require('node:assert/strict');
(async()=>{
 const server=spawn(process.execPath,['scripts/serve.js'],{env:{...process.env,PORT:'3138'},stdio:['ignore','pipe','inherit']});let browser;
 try{
  await new Promise((resolve,reject)=>{server.stdout.on('data',d=>{if(d.toString().includes('preview on port'))resolve();});server.on('error',reject);server.on('exit',c=>reject(Error('server exit '+c)));});
  browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});const page=await browser.newPage();
  const load=async()=>{await page.addScriptTag({path:path.join(__dirname,'experimental/grand-hall.js')});await page.addScriptTag({path:path.join(__dirname,'experimental/grand-hall-project.js')});};
  await page.goto('http://127.0.0.1:3138');await load();
  const before=await page.evaluate(async()=>{
   const api=VoiceCutExperimentalHallProject,p={id:'hall-storage-test',name:'Hall test',duration:2,segments:[{start:0,end:2}],videoFile:new File(['video bytes'],'original.mp4',{type:'video/mp4'}),videoUrl:'blob:temporary',
    originalAudio:{volume:20,muted:false},clips:[{id:'voice',type:'voiceover',file:new File(['original narration'],'voice.wav',{type:'audio/wav'}),url:'blob:temporary2',volume:70},
    {id:'music',type:'music',file:new File(['music bytes'],'music.wav',{type:'audio/wav'}),volume:5}]};
   const first=api.write(p,{kind:'original'},{enabled:true,wet:17,decay:2.4});
   const second=api.write(first,{kind:'voiceover',id:'voice'},{enabled:true,wet:61,preDelay:45});
   const historic=structuredClone(second),changed=api.write(second,{kind:'voiceover',id:'voice'},{enabled:false,wet:10});
   await VoiceCutStorage.save(second);
   return {initialUntouched:p.originalAudio.grandHall===undefined && p.clips[0].grandHall===undefined,
    historicalWet:api.read(historic,{kind:'voiceover',id:'voice'}).wet,changedWet:api.read(changed,{kind:'voiceover',id:'voice'}).wet};
  });
  assert.deepEqual(before,{initialUntouched:true,historicalWet:61,changedWet:10});
  await page.reload();await load();
  const after=await page.evaluate(async()=>{
   const p=await VoiceCutStorage.get('hall-storage-test'),api=VoiceCutExperimentalHallProject;
   const result={original:api.read(p,{kind:'original'}),voice:api.read(p,{kind:'voiceover',id:'voice'}),originalVolume:p.originalAudio.volume,voiceVolume:p.clips[0].volume,musicVolume:p.clips[1].volume,
    videoData:await p.videoFile.text(),voiceData:await p.clips[0].file.text(),musicData:await p.clips[1].file.text(),videoUrl:p.videoUrl,voiceUrl:p.clips[0].url};
   await VoiceCutStorage.remove('hall-storage-test');return result;
  });
  assert.equal(after.original.enabled,true);assert.equal(after.original.wet,17);assert.equal(after.original.decay,2.4);
  assert.equal(after.voice.enabled,true);assert.equal(after.voice.wet,61);assert.equal(after.voice.preDelay,45);
  assert.deepEqual([after.originalVolume,after.voiceVolume,after.musicVolume],[20,70,5]);
  assert.deepEqual([after.videoData,after.voiceData,after.musicData],['video bytes','original narration','music bytes']);
  assert.equal(after.videoUrl,null);assert.equal(after.voiceUrl,null);
  console.log('Experimental independent hall settings survive actual local storage and reload without changing media.');
 }finally{if(browser)await browser.close();server.kill();}
})().catch(e=>{console.error(e);process.exitCode=1;});
