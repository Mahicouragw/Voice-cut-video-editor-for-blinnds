// Test-only injection of the experimental hall mixer into a REAL editor export.
// No control or effect is enabled in the production app. This test cannot show
// preview parity, persistence of hall settings, physical Android, or TalkBack.
const {chromium}=require('playwright');
const {spawn,execFileSync}=require('node:child_process');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'voicecut-hall-editor-'));
const video=path.join(dir,'video.mp4'),voice=path.join(dir,'voice.wav'),music=path.join(dir,'music.wav');
const ff=(...a)=>execFileSync('ffmpeg',['-v','error','-y',...a]);
ff('-f','lavfi','-i','color=s=320x180:r=24:d=5','-f','lavfi','-i','sine=frequency=440:duration=0.25','-filter_complex','[1:a]adelay=200,apad=whole_dur=5[a]','-map','0:v','-map','[a]','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-t','5',video);
ff('-f','lavfi','-i','sine=frequency=660:duration=0.25','-af','adelay=1200,apad=whole_dur=5','-t','5',voice);
ff('-f','lavfi','-i','sine=frequency=880:duration=5',music);
function read(file){const b=execFileSync('ffmpeg',['-v','error','-i',file,'-map','0:a:0','-ac','1','-ar','48000','-f','f32le','-'],{maxBuffer:4*1024*1024});return new Float32Array(b.buffer,b.byteOffset,b.length/4);}
function measure(pcm,start){const n=14400,o=Math.round(start*48000),w=2*Math.PI*880/48000;assert.ok(o+n<=pcm.length);let sum=0,re=0,im=0;
 for(let i=0;i<n;i++){const x=pcm[o+i];sum+=x*x;re+=x*Math.cos(w*i);im+=x*Math.sin(w*i);}
 const m=2*Math.hypot(re,im)/n;return {music:20*Math.log10(Math.max(1e-10,m)),residual:20*Math.log10(Math.sqrt(Math.max(1e-20,sum/n-m*m/2)))};}
(async()=>{
 const server=spawn(process.execPath,['scripts/serve.js'],{env:{...process.env,PORT:'3137'},stdio:['ignore','pipe','inherit']});let browser;
 try{
  await new Promise((resolve,reject)=>{server.stdout.on('data',d=>{if(d.toString().includes('preview on port'))resolve();});server.on('error',reject);server.on('exit',c=>reject(Error('server exit '+c)));});
  browser=await chromium.launch({args:['--autoplay-policy=no-user-gesture-required']});const page=await browser.newPage({acceptDownloads:true});
  await page.addInitScript(()=>{const Native=window.AudioContext;window.AudioContext=class extends Native{constructor(...args){super(...args);window.testAudioContext=this;}};});
  await page.goto('http://127.0.0.1:3137');await page.setInputFiles('#fileVideo',video);
  await page.waitForFunction(()=>document.querySelector('#mainVideo').duration>4.9,{},{timeout:30000});
  await page.locator('#tab-edit').click();
  for(const [t,id] of [[2,'#btnMarkStart'],[3,'#btnMarkEnd']]){await page.locator('#mainVideo').evaluate((el,x)=>{el.currentTime=x;},t);await page.waitForFunction(x=>Math.abs(document.querySelector('#mainVideo').currentTime-x)<.02,t);await page.locator(id).click();}
  await page.locator('#btnDeleteMarked').click();await page.locator('#mainVideo').evaluate(el=>{el.currentTime=0;});
  await page.setInputFiles('#fileVoiceover',voice);await page.waitForFunction(()=>document.querySelector('#statusText').textContent.includes('Voice-over Track'),{},{timeout:30000});
  await page.setInputFiles('#fileAudio',music);await page.waitForFunction(()=>document.querySelector('#statusText').textContent.includes('Music Track'),{},{timeout:30000});
  await page.locator('#tab-clips').click();await page.locator('#timelineContainer .clip[aria-label*="music."]').press('Enter');
  await page.locator('#selVolumeSlider').evaluate(el=>{el.value='5';el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));});
  await page.locator('#btnSaveProject').click();await page.waitForFunction(()=>document.querySelector('#statusText').textContent==='Project saved.',{},{timeout:30000});
  await page.goto('http://127.0.0.1:3137/#/library');await page.locator('#libraryList [data-open-project]').first().click({timeout:30000});
  await page.locator('#editorScreen:not(.hidden)').waitFor();await page.waitForFunction(()=>document.querySelector('#mainVideo').duration>4.9,{},{timeout:30000});
  for(const file of ['./experimental/grand-hall.js','./experimental/offline-hall-stem.js','./experimental/offline-hall-mixer.js'])await page.addScriptTag({path:path.join(__dirname,file)});
  await page.evaluate(()=>{
    const prepare=VoiceCutOfflineProjectAudio.prepareProject.bind(VoiceCutOfflineProjectAudio);
    VoiceCutOfflineProjectAudio.prepareProject=async(project,options)=>{
      const result=await prepare(project,options),mode=window.testHallMode;
      if(mode==='dry')return result;
      const groupIndex=result.trackGroups.findIndex(g=>mode==='original'?g.role==='original':g.role==='overlay' && g.clipType==='voiceover');
      if(groupIndex<0)throw Error('Hall test track is missing.');
      const plan=result.plan,settings={enabled:true,dry:100,wet:80,decay:1.5,preDelay:35,width:80};
      const renderer=VoiceCutExperimentalHallMixer.createRenderer(plan,result.trackGroups,[{groupIndex,settings}],{isCancelled:options.isCancelled});
      const left=new Float32Array(plan.length),right=new Float32Array(plan.length);
      try{for(let first=0;first<plan.length;first+=1024){const n=Math.min(1024,plan.length-first),block=await renderer.renderBlock(first,n);left.set(block.left,first);right.set(block.right,first);}}
      finally{renderer.dispose();}
      result.plan=VoiceCutOfflineAudio.makeMixPlan({sampleRate:plan.sampleRate,duration:plan.length/plan.sampleRate,tracks:[{channels:[left,right],sampleRate:plan.sampleRate,start:0,gain:1}]});
      window.testHallPrepared=mode;return result;
    };
  });
  await page.locator('#tab-export').click();await page.locator('#exportFormat').selectOption('mp4');const results={};
  await page.evaluate(()=>{window.hallProgressRequests=0;window.hallProgressTimer=setInterval(()=>{if(!document.querySelector('#btnCancelExport').disabled){document.querySelector('#btnReadExportProgress').click();window.hallProgressRequests++;}},300);});
  for(const [name,mode] of [['dry','dry'],['original','original'],['originalRepeat','original'],['voice','voice']]){
    await page.evaluate(m=>{window.testHallMode=m;window.testHallPrepared=null;},mode);await page.locator('#btnDoExport').click();
    await page.waitForFunction(()=>window.VoiceCutDebug?.lastExport?.audioMode==='offline' && document.querySelector('#mainVideo').currentTime>.3 && document.querySelector('#mainVideo').currentTime<3.9,{},{timeout:60000});
    await page.evaluate(async()=>window.testAudioContext.suspend());
    await page.waitForFunction(()=>/^(Export complete|Export failed)/.test(document.querySelector('#exportStatus').textContent),{},{timeout:120000});
    const state=await page.evaluate(()=>({status:document.querySelector('#exportStatus').textContent,mode:VoiceCutDebug?.lastExport?.audioMode,prepared:window.testHallPrepared}));
    assert.match(state.status,/^Export complete/);assert.equal(state.mode,'offline');if(mode!=='dry')assert.equal(state.prepared,mode);
    const pending=page.waitForEvent('download');await page.locator('#btnDownloadExported').click();const out=path.join(dir,name+'.mp4');await(await pending).saveAs(out);
    const pcm=read(out);results[name]={length:pcm.length/48000,afterOriginal:measure(pcm,.65),afterVoice:measure(pcm,1.65),music:measure(pcm,3.3)};
  }
  const progressRequests=await page.evaluate(()=>{clearInterval(window.hallProgressTimer);return window.hallProgressRequests;});
  assert.ok(progressRequests>10,'progress was requested repeatedly during exports');
  for(const r of Object.values(results))assert.ok(Math.abs(r.length-4)<.2,JSON.stringify(results));
  assert.ok(results.original.afterOriginal.residual-results.dry.afterOriginal.residual>8,JSON.stringify(results));
  assert.ok(results.voice.afterVoice.residual-results.dry.afterVoice.residual>8,JSON.stringify(results));
  assert.ok(results.voice.afterOriginal.residual-results.dry.afterOriginal.residual<4,JSON.stringify(results));
  assert.ok(Math.abs(results.original.afterOriginal.residual-results.originalRepeat.afterOriginal.residual)<1,'repeated exports must match');
  for(const m of ['original','originalRepeat','voice'])assert.ok(Math.abs(results[m].music.music-results.dry.music.music)<1,JSON.stringify(results));
  console.log('Test-only hall injection into actual reopened cut editor export:',JSON.stringify({results,progressRequests}));
 }finally{if(browser)await browser.close();server.kill();fs.rmSync(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
