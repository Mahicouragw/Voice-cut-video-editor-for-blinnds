const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const page = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');

test('silence length offers short gaps up to multi-minute pauses', () => {
  for (const v of ['2', '3', '5', '7', '8', '10', '30', '60', '65', '90', '120']) {
    assert.match(html, new RegExp(`<option value="${v}"[^>]*>[^<]+</option>`));
  }
  assert.match(html, /<option value="60">1 minute<\/option>/);
  assert.match(html, /<option value="65">1 minute 5 seconds<\/option>/);
  assert.match(html, /<option value="90">1 minute 30 seconds<\/option>/);
  assert.match(html, /<option value="120">2 minutes<\/option>/);
});

test('editor hides upload and processing mechanics from users', () => {
  assert.doesNotMatch(page, /VoiceCut server/);
  assert.doesNotMatch(page, /on the server/);
  assert.doesNotMatch(page, /No upload/);
  assert.doesNotMatch(page, /Temporary server copies/);
  assert.doesNotMatch(page, /Uploading to your/);
  assert.doesNotMatch(page, /Detecting quiet gaps/);
  assert.doesNotMatch(page, /On-device/);
  assert.doesNotMatch(page, /VoiceCut (AI|silence)/);
  // The only allowed "this device" line is the share fallback (the phone itself).
  const stripped = page.replace("announce('Share not supported on this device. Use download instead.');", '');
  assert.doesNotMatch(stripped, /on this device/);
  // Plain progress words stay.
  assert.match(page, /Uploading…/);
  assert.match(page, /Generating captions/);
  assert.match(page, /Reducing noise/);
  assert.match(page, /Removing silence/);
});

test('uploaded music keeps its original sound (full volume, no effects)', () => {
  assert.doesNotMatch(page, /type==='music' \? 60/);
  assert.match(page, /volume: 100,/);
  assert.match(page, /noiseReduction: 'off',/);
});

test('simple editor has one home screen with panel tabs', () => {
  for (const id of ['tab-home', 'tab-edit', 'tab-audio', 'tab-captions', 'tab-cleanup', 'tab-clips', 'tab-export']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(html, /id="btnHomeTrim"/);
  assert.match(html, /id="btnHomeSplit"/);
  assert.match(html, /id="audioSubTabs"/);
  assert.match(html, /id="subVoiceover"/);
  assert.match(html, /id="subMusic"/);
  assert.match(page, /function showEditorPanel/);
  assert.match(page, /function showAudioSub/);
});

test('voice changer, video looks and per-file tools exist', () => {
  for (const v of ['high', 'low', 'chipmunk', 'alien', 'robot']) {
    assert.match(html, new RegExp(`<option value="${v}">`));
  }
  assert.match(html, /id="btnPreviewVoiceFilter"/);
  for (const v of ['bright', 'warm', 'cool', 'bw', 'vintage', 'vivid', 'overflow']) {
    assert.match(html, new RegExp(`<option value="${v}">`));
  }
  assert.match(html, /id="btnApplyVolumeAll"/);
  assert.match(html, /id="btnSelSilence"/);
  assert.match(html, /id="btnVideoSilence"/);
  assert.match(html, /Get captions from/);
  assert.match(page, /function renderVoiceFilter/);
  assert.match(page, /function previewVoiceFilter/);
  assert.match(page, /function applyVideoFilter/);
  assert.match(page, /function applyVolumeToAllMusic/);
  assert.match(page, /ctx\.filter/);
});

test('smart ducking reads a voice map of the video', () => {
  assert.match(page, /function ensureVoiceCurve/);
  assert.match(page, /duckedGain\(clip\.volume/);
  assert.match(page, /computeVoiceCurve\(decoded\.getChannelData/);
});

test('server silence results cut the open project timeline', () => {
  assert.match(page, /X-Silence-Gaps/);
  assert.match(page, /The video is shorter by/);
});

test('sound effects tab adds clips that never stop the music', () => {
  assert.match(html, /id="subSfx"/);
  assert.match(html, /id="section-sfx"/);
  assert.match(html, /id="btnAddSfx"/);
  assert.match(html, /id="sfxTracksList"/);
  assert.match(html, /They never stop it/);
  assert.match(html, /Opens your device audio files/);
  assert.match(page, /function renderSfxTracks/);
  assert.match(page, /function clipTypeLabel/);
  assert.match(page, /pickAudioInsertPoint\('sfx'\)/);
  assert.match(page, /showAudioSub\('sfx'\)/);
  // Only a new song stops the old song; sound effects never truncate music.
  assert.match(page, /if \(type==='music'\) for \(const c of project\.clips\.filter\(c=>c\.type==='music'\)\)/);
  // Merge keeps sound effects out so spot effects survive.
  assert.match(page, /c\.type === 'music' \|\| c\.type === 'voiceover'/);
});

test('ducking waits out short pauses and hears the enhanced track', () => {
  assert.match(html, /id="duckingSilenceWait"/);
  assert.match(html, /Music rises after silence of/);
  for (const v of ['0', '1', '2', '3', '5']) {
    assert.match(html, new RegExp(`<option value="${v}">[^<]+<\\/option>`));
  }
  assert.match(page, /ducking\.silenceWait/);
  assert.match(page, /duckSilenceStart/);
  assert.match(page, /!c\.isEnhancedOriginal/);
  assert.match(page, /function liveVoiceClipActive/);
  assert.match(page, /function tapSpeaking/);
});

test('export survives deletes: readiness wait, frame tolerance, reconnect', () => {
  assert.match(html, /id="reconnectVideoBox"/);
  assert.match(html, /id="btnReconnectVideo"/);
  assert.match(html, /id="fileVideoReconnect"/);
  assert.match(html, /Your edits are safe/);
  assert.match(page, /function reconnectVideoFile/);
  assert.match(page, /The video picture is not loaded\. Play the video once, then export again\./);
  assert.match(page, /The video picture dropped out during export/);
  assert.match(page, /badFrames/);
  assert.match(page, /The video file is no longer attached to this project/);
});

test('noise reduction previews only the kept timeline after deletes', () => {
  assert.match(page, /function sliceBufferRetained/);
  assert.match(page, /function expandBufferRetained/);
  assert.match(page, /keptRanges/);
  assert.match(page, /retainedPreview/);
  assert.match(page, /previewOriginalUrl/);
  assert.match(page, /previewEnhancedUrl/);
});

test('voice recording rescues a busy mic with retry and plain words', () => {
  assert.match(page, /recordErrorHint\(e\?\.name\)/);
  assert.match(page, /enumerateDevices/);
  assert.match(page, /one waited retry/);
  assert.match(page, /microphone is muted\. Unmute it/);
});

test('ducking offers strong levels, plain dip-and-rise words, live speech check', () => {
  for (const v of ['60', '70', '80']) {
    assert.match(html, new RegExp(`<option value="${v}">${v}%<\\/option>`));
  }
  assert.match(html, /music goes down/);
  assert.match(html, /comes back up/);
  assert.match(page, /function liveVoiceActive/);
  assert.match(page, /liveVoiceActive\(\)/);
});

test('mic recording falls back to the basic mic and wrapper declares audio settings', () => {
  assert.match(page, /echoCancellation:false/);
  assert.match(page, /basic microphone mode/);
  assert.match(page, /micAttempts/);
  assert.match(page, /avAttempts/);
  const manifest = fs.readFileSync(path.join(root, 'flutter_app/android/app/src/main/AndroidManifest.xml'), 'utf8');
  assert.match(manifest, /MODIFY_AUDIO_SETTINGS/);
});

test('audio-only uploads export with a still background', () => {
  assert.match(page, /audioOnly/);
  assert.match(page, /drawAudioOnlyFrame/);
  assert.match(page, /Audio file loaded\. No video picture/);
  assert.match(page, /still background is used/);
});

test('export verifies length, retries short phone recordings, clears stale files', () => {
  assert.match(page, /mimeCandidates/);
  assert.match(page, /measureBlobDuration/);
  assert.match(page, /exportLooksShort/);
  assert.match(page, /That recording came out short/);
  assert.match(page, /Saved as WebM because/);
  assert.match(page, /exportedBlob = null;/);
  assert.match(page, /lastChunkAt/);
  assert.match(page, /formatExportLength/);
  assert.match(page, /btnDoExport'\)\.addEventListener\('click', \(\)=>doExport\(0\)\)/);
  assert.doesNotMatch(page, /addEventListener\('click', doExport\)/);
});

test('timeline clips survive phone playback blocks and keep ducking taps on export', () => {
  assert.match(page, /function playClipElement/);
  assert.match(page, /clipPlayBlocked/);
  assert.match(page, /The phone blocked background sounds/);
  assert.match(page, /function wireExportAudio/);
  assert.match(page, /wireExportAudio\(dest\)/);
  assert.match(page, /wireExportAudio\(audioContext\.destination\)/);
  assert.match(page, /VoiceCutTestAudio/);
});

test('caption languages cover the required list and transcript script is verified', () => {
  for (const v of ['or', 'es', 'de', 'zh', 'ja', 'ga', 'mt']) {
    assert.match(html, new RegExp(`<option value="${v}">[^<]+<\\/option>`));
  }
  assert.match(page, /captionScriptMismatch/);
  assert.match(page, /The transcript text itself looks like/);
});

test('direct MP4 export runs before the recording path for mp4 projects', () => {
  assert.match(page, /async function doExportWebCodecs\(\)/);
  assert.match(page, /if \(exportAttempt === 0 && project\.format === 'mp4'\)/);
  assert.match(page, /await webCodecsExportAvailable\(\)/);
  assert.match(page, /avc1\.42E028/);
  assert.match(page, /mp4a\.40\.2/);
  assert.match(page, /MediaStreamTrackProcessor/);
  assert.match(html, /<script src="web\/wc-muxer\.js" defer><\/script>/);
});

test('position displays follow the kept timeline after deletes', () => {
  assert.match(page, /function keptPositionNow\(\)/);
  assert.match(page, /keptPositionAt\(rs, video\.currentTime, VoiceCutCore\.speedRangesOf\(project\)\)/);
  assert.match(page, /Current position \$\{formatTimeVerbose\(kp\.pos\)\} of \$\{formatTimeVerbose\(kp\.total\)\}/);
  assert.match(page, /Total: \$\{formatTime\(kpNow\.total\)\}/);
});

test('direct MP4 falls back when its file cannot be measured', () => {
  const hits = page.match(/!Number\.isFinite\(measuredLength\)/g) || [];
  assert.equal(hits.length, 1, 'only the direct path must demand a measurable file');
});

test('skip and frame buttons move on the kept timeline', () => {
  assert.match(page, /function keptSeekNow\(delta\)/);
  assert.match(page, /video\.currentTime = keptSeekNow\(-amt\)/);
  assert.match(page, /video\.currentTime = keptSeekNow\(amt\)/);
  assert.match(page, /video\.currentTime = keptSeekNow\(-1\/30\)/);
  assert.match(page, /video\.currentTime = keptSeekNow\(1\/30\)/);
  assert.match(page, /Previous frame\. Position \$\{formatTimeVerbose\(keptPositionNow\(\)\.pos\)\}/);
  assert.match(page, /Next frame\. Position \$\{formatTimeVerbose\(keptPositionNow\(\)\.pos\)\}/);
});

test('speed range has position buttons and forgives swapped times', () => {
  assert.match(html, /id="btnSpeedMarkStart" aria-label="Set speed range start to the current video position, button"/);
  assert.match(html, /id="btnSpeedMarkEnd" aria-label="Set speed range end to the current video position, button"/);
  assert.match(page, /\$\('#btnSpeedMarkStart'\)\.addEventListener\('click'/);
  assert.match(page, /\$\('#btnSpeedMarkEnd'\)\.addEventListener\('click'/);
  assert.match(page, /if \(ss>se\) \{ const t=ss; ss=se; se=t; swapped=true; \}/);
  assert.match(page, /Start was after end, so I swapped them\./);
});

test('export only completes a range the playhead truly reached', () => {
  const hits = page.match(/if \(video\.currentTime < range\.end - 0\.6\) throw new Error\('Video playback stopped too early\. Please try exporting again\.'\);/g) || [];
  assert.equal(hits.length, 2, 'both export pumps must guard the ended flag, got ' + hits.length);
});

test('ducking moves only music clips, never original/voiceover/sfx', () => {
  assert.match(page, /if \(clip\.type==='music' && project\.ducking\.enabled\)/);
  const callers = page.match(/duckedGain\(/g) || [];
  assert.equal(callers.length, 1, 'duckedGain must be applied at exactly one site, got ' + callers.length);
  const origWrites = page.match(/originalGain\.gain/g) || [];
  assert.equal(origWrites.length, 0, 'original stem gain must never be written, got ' + origWrites.length);
  const volWrites = page.match(/video\.volume = [^\n]*/g) || [];
  assert.ok(volWrites.length > 0, 'expected original volume writes to exist');
  const bad = volWrites.filter(l => /\b(duck|duckVoice|voiceActive|originalSpeaking|enhancedSpeaking|duckedGain)\b/.test(l));
  assert.equal(bad.length, 0, 'original element volume must never follow voice/ducking: ' + bad.join(' | '));
});

test('ducking detector is hysteresis plus a smoother that never uses wall clock for export', () => {
  assert.match(page, /function tapSpeaking\(tap\)/);
  assert.match(page, /tap\.floor \* 8/);
  assert.match(page, /tap\.floor \* 3/);
  assert.match(page, /if \(nowMs - hotSince >= 150\) spokeUntil = nowMs \+ 400;/);
  // Export ducks on media time, so a busy phone or a reading screen reader
  // cannot shift the dips and make the exported sound fluctuate.
  assert.match(page, /const nowMs = forExport \? currentTime \* 1000 : performance\.now\(\);/);
  assert.match(page, /if \(rawVoice\) \{\n      if \(!hotSince\) hotSince = nowMs;/);
});

test('new clips start with noise reduction off; exports report audio settings', () => {
  assert.match(page, /noiseReduction: 'off',/);
  assert.ok(!/type==='music'\|\|type==='sfx'\) \? 'off' : 'medium'/.test(page), 'voice-over clips must not force noise reduction on');
  assert.match(page, /function exportAudioSnapshot\(path\)/);
  assert.match(page, /window\.VoiceCutDebug\.lastExport = snap/);
  assert.match(page, /Noise reduction \$\{nr\}\. Ducking \$\{dk\}\./);
});

test('export pumps fail loudly on teleporting playheads', () => {
  const hits = page.match(/Video playback jumped during export\. Please try again\./g) || [];
  assert.equal(hits.length, 2, 'both export pumps must guard playhead continuity, got ' + hits.length);
  const resets = page.match(/lastCt = null;/g) || [];
  assert.equal(resets.length, 5, 'continuity tracking must reset after every export seek and hold, got ' + resets.length);
});

test('export sound is captured on the audio thread and stamped by content time',()=>{
  const src = fs.readFileSync(path.join(__dirname,'../web/app.js'),'utf8');
  assert.match(src,/const EXPORT_TAP_SOURCE = `/,'the worklet source is inline, so no extra fetch is needed');
  assert.match(src,/registerProcessor\('voicecut-export-tap'/,'the tap registers itself on the audio thread');
  assert.match(src,/await audioContext\.audioWorklet\.addModule\(url\)/,'the tap is loaded into the audio context');
  assert.match(src,/tap\.node\.port\.onmessage/,'whole blocks are handed to the page');
  assert.match(src,/node\.port\.start\(\)/,'the port is started up front, so no early block is missed');
  assert.match(src,/if \(!exportTapModuleReady\) \{/,'the worklet is registered once per context; a second addModule would throw');
  assert.match(src,/node\.connect\(mute\)\.connect\(audioContext\.destination\)/,'a silent path keeps the graph rendering');
  assert.doesNotMatch(src,/new MediaStreamTrackProcessor/,'reading sound on the main thread is what dropped it');
  assert.doesNotMatch(src,/exportAudioPadSeconds/,'no silence is invented for missing time');
  assert.equal((src.match(/audioBlockTimestamp\(audioBaseUs/g)||[]).length,2,'both encode sites stamp from content time');
  assert.match(src,/VoiceCutCore\.audioCatchUpAction/,'the picture waits for lost sound');
  assert.match(src,/missingSec/,'missing sound is measured instead of silently padded');
});

test('export cuts never stop the song that runs across them',()=>{
  const src = fs.readFileSync(path.join(__dirname,'../web/app.js'),'utf8');
  assert.match(src,/let exportCutHold = false;/,'export holds overlays across a cut like preview does');
  assert.match(src,/const holdingOverlays = previewCutHold \|\| exportCutHold;/,'one hold covers both modes');
  assert.equal((src.match(/exportCutHold = true;/g)||[]).length,2,'direct and recording pumps both hold at a cut');
  assert.equal((src.match(/exportCutHold = true;/g)||[]).length,2,'no cut starts a hold twice in one place');
  assert.match(src,/exportCutHold = false;\s+cuttingAway = false;\s+clockStart/,'the hold is released once the video plays again');
  assert.equal((src.match(/clearInterval\(audioTick\);\n\s+exportCutHold = false;/g)||[]).length,2,'cleanup drops the hold in both paths');
  // The song, voice-over and effects keep playing through the seek; only the
  // video element pauses. Pausing the overlays recorded a silence hole.
  const cutPause = src.match(/video\.pause\(\);\n\s+for \(const node of audioNodes\.values\(\)\) node\.element\.pause\(\);\n\s+(\/\/ Keep the song|\/\/ Same cut hold)/g)||[];
  assert.equal(cutPause.length,0,'an export cut must not pause the overlay clips');
  assert.match(src,/if \(forExport\) \{\n\s+const holdTime = keptClipAudioTime\(clip, currentTime\);/,'export lines the song up while its capture clock is paused');
});

test('export levels are pushed on a steady clock, not only on frames',()=>{
  const src = fs.readFileSync(path.join(__dirname,'../web/app.js'),'utf8');
  assert.equal((src.match(/const audioTick = setInterval\(\(\) => \{ if \(isExporting && !exportCancelled\)/g)||[]).length,2,'both export paths keep ducking and fades fresh');
  assert.equal((src.match(/clearInterval\(audioTick\)/g)||[]).length,2,'the level clock stops with the export');
});

test('2.38 home screen offers merge videos with ordered multi-pick',()=>{
  const html = fs.readFileSync(path.join(__dirname,'../index.html'),'utf8');
  assert.match(html,/id="homeMergeVideo"/,'merge button lives on the home screen');
  assert.match(html,/id="fileMergeVideos"[^>]*multiple/,'merge picker accepts several clips');
  assert.match(html,/id="mergeFileList"/,'picked clips are listed in order');
  assert.match(html,/id="btnStartMerge"/,'merge starts on user confirmation');
  assert.match(html,/web\/merge\.js/,'merge engine is loaded');
});
test('2.38 every time control gets stepper buttons',()=>{
  const src = fs.readFileSync(path.join(__dirname,'../web/app.js'),'utf8');
  assert.match(src,/function addTimeSteppers/,'stepper installer exists');
  for (const id of ['delRangeStart','delRangeEnd','speedRangeStart','speedRangeEnd','trimStartInput','trimEndInput','freezeSeconds','captionStart','captionEnd','duckingSilenceWait','silenceSeconds','skipAmountSelect','fadeInSelect','fadeOutSelect']) {
    assert.ok(src.includes("'" + id + "'"),'steppers cover '+id);
  }
  assert.match(src,/mergeMp4Files/,'merge engine is used');
});

test('2.39 uploads and merges allocate track numbers from freed gaps',()=>{
  const app = fs.readFileSync(path.join(__dirname,'../web/app.js'),'utf8');
  const core = fs.readFileSync(path.join(__dirname,'../web/core.js'),'utf8');
  assert.equal((app.match(/VoiceCutCore\.nextTrackIndex\(/g)||[]).length,2,'uploads and merges both allocate gap-free numbers');
  assert.match(core,/function nextTrackIndex/,'allocator lives in core');
});

test('2.40 export shape select drives both export paths',()=>{
  const html = fs.readFileSync(path.join(__dirname,'../index.html'),'utf8');
  assert.match(html,/id="exportShape"/,'shape select lives in export');
  for (const v of ['original','portrait','landscape','square']) assert.ok(html.includes('value="'+v+'"'),'shape offers '+v);
  const app = fs.readFileSync(path.join(__dirname,'../web/app.js'),'utf8');
  assert.equal((app.match(/exportShapeSize\(project\.exportShape/g)||[]).length,2,'direct and recording paths size from shape');
  assert.equal((app.match(/exportShapeCover\(project\.exportShape\)/g)||[]).length,2,'both draw paths cover-fill shaped exports');
  assert.match(app,/applyExportShapePreview/,'preview mirrors the shape');
});
test('2.41 Original sizing reads the source picture, verdict is measured',()=>{
  const app = fs.readFileSync(path.join(__dirname,'../web/app.js'),'utf8');
  assert.equal((app.match(/exportShapeSize\(project\.exportShape, project\.resolution, project\.rotation, video\.videoWidth, video\.videoHeight\)/g)||[]).length,2,'both paths pass display dims');
  assert.equal((app.match(/measureBlobSize\(exportedBlob\)/g)||[]).length,2,'both finish paths measure the file');
  assert.equal((app.match(/exportShapeVerdict\(/g)||[]).length,2,'both finish paths speak the measured verdict');
  assert.equal((app.match(/Number\.isFinite\(measuredLength\) \? measuredLength : exportDuration/g)||[]).length,2,'unmeasurable WebM durations fall back to planned length');
  const merge = fs.readFileSync(path.join(__dirname,'../web/merge.js'),'utf8');
  assert.match(merge,/t\.rotation = snap/,'tkhd matrix parsed to degrees');
  assert.match(merge,/displaySize\(firstVideo\)/,'output planned from display size');
  assert.match(merge,/scaleCtx\.rotate\(vRotRad\)/,'joining rotates tagged frames');
});

test('caption overlay CSS and renderer protect word boundaries and Indic scripts',()=>{
  const css = fs.readFileSync(path.join(__dirname,'../web/styles.css'),'utf8');
  const cap = fs.readFileSync(path.join(__dirname,'../web/captions.js'),'utf8');
  assert.doesNotMatch(css,/\.caption-overlay[^}]*overflow-wrap:\s*anywhere/,'caption overlay must never break words mid-character');
  assert.match(css,/\.caption-overlay[^}]*word-break:\s*keep-all/,'caption overlay keeps words whole');
  assert.match(css,/Noto Sans Telugu/,'overlay includes Indic font stack');
  assert.match(cap,/function wrapCueText/,'word-boundary wrapper exported');
  assert.match(cap,/function inspectCues/,'pre-export subtitle inspector exported');
});

test('home screen, AI Video Studio workspace, and editor offer unified prompt video creation, multi-scene durations up to 2 minutes, 5 aspect ratios, and all Creative Studio tools',()=>{
  const html = fs.readFileSync(path.join(__dirname,'../index.html'),'utf8');
  const studio = fs.readFileSync(path.join(__dirname,'../web/studio.js'),'utf8');
  const app = fs.readFileSync(path.join(__dirname,'../web/app.js'),'utf8');
  for (const id of [
    'homeAudioToVideo','homeVideoToAudio','homeGenerateVideo','homeGenerateImage',
    'audioToVideoPanel','videoToAudioPanel','generateImagePanel',
    'studioScreen','studioModeTextBtn','studioModeImageBtn','btnStudioUploadImage','studioPromptInput',
    'studioAspectRatio','studioDuration','studioCustomDuration','studioVoiceGender','studioVoiceStyle',
    'btnStudioGenerate','btnStudioCancel','btnStudioRetry','studioProgressCard','studioResultCard',
    'studioPreviewVideo','btnStudioPlayPause','studioSeekSlider','studioVolumeSlider','btnStudioFullscreen',
    'btnStudioDownload','btnStudioEdit','btnStudioSaveLibrary','btnStudioRegenerate',
    'genImageModel','aiVoModel','btnOpenAiMusic','aiMusicModel','btnOpenAiSfx','aiSfxModel',
    'btnExtendVideo','btnAppendVideoFile','btnExtractVideoAudio','btnOpenAiVoiceover',
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), 'missing UI element '+id);
  }
  // Exact unified prompt box label & placeholder, with NO separate narration/sound/music prompt inputs in Video Generate AI
  assert.match(html, /<label[^>]*for="studioPromptInput"[^>]*>Describe Your Video<\/label>/, 'unified prompt label');
  assert.match(
    html,
    /Describe the video you want to create\. Include the story, scenes, camera movements, narration, language, background music, sound effects, atmosphere, and any other creative instructions\./,
    'exact unified prompt placeholder'
  );
  assert.doesNotMatch(html, /id="genVideoNarration"/, 'separate narration script box removed from Video Generate AI');
  assert.doesNotMatch(html, /id="genVideoSfxPrompt"/, 'separate sound prompt box removed from Video Generate AI');
  assert.doesNotMatch(html, /id="genVideoMusicPrompt"/, 'separate music prompt box removed from Video Generate AI');
  assert.doesNotMatch(html, /id="genVideoPrompt"/, 'old duplicate video prompt box removed');
  assert.match(html, /AI Model:\s*Auto/, 'AI Model: Auto displayed clearly');

  for (const d of ['6','10','15','30','60','90']) {
    assert.match(html, new RegExp(`<option value="${d}"[^>]*>${d} seconds</option>`), 'duration '+d+'s offered');
  }
  assert.match(html, /<option value="120"[^>]*>2 minutes<\/option>/, '2-minute duration offered');
  assert.match(html, /<option value="custom"[^>]*>Custom duration<\/option>/, 'custom duration offered');
  for (const ar of ['16:9','9:16','1:1','4:5','21:9']) {
    assert.ok(html.includes(`value="${ar}"`), 'aspect ratio '+ar+' offered');
  }
  // Voice Style defaults to Auto (From Prompt), removes Natural, and offers rich expressive narration tones
  const voiceStyleSelect = html.match(/<select[^>]*id="studioVoiceStyle"[^>]*>([\s\S]*?)<\/select>/)?.[1] || '';
  assert.match(voiceStyleSelect, /<option value="auto" selected>Auto \(From Prompt\)<\/option>/, 'Voice Style defaults to Auto');
  assert.doesNotMatch(voiceStyleSelect, /value="natural"/i, 'Natural removed from Voice Style');
  for (const st of ['cinematic','epic','intense','serious','sad','emotional','professional','documentary','storytelling','calm','excited']) {
    assert.match(voiceStyleSelect, new RegExp(`value="${st}"`), 'voice style '+st+' offered');
  }
  assert.match(studio, /function analyzeCreativePromptLocally/, 'local prompt analyzer & fallback planner exported');
  // Instant Storyboard must be completely removed
  assert.doesNotMatch(html, /Instant AI Storyboard/i, 'Instant Storyboard removed from HTML');
  assert.doesNotMatch(app, /Storyboard/i, 'Storyboard removed from app.js');
  assert.match(html, /web\/studio\.js/, 'studio module loaded');
  assert.match(studio, /function renderAudioVisualizerVideo/, 'audio visualizer renderer exported');
  assert.match(studio, /function cuesFromScript/, 'script-to-caption aligner exported');
  // Noise reduction must NEVER run automatically on Audio-to-Video, Video-to-Audio, or loadVideoFile
  assert.doesNotMatch(html, /id="a2vCleanNoise"/, 'no automatic noise-reduction checkbox in Audio-to-Video');
  assert.doesNotMatch(html, /id="v2aNoiseLevel"/, 'no automatic noise-reduction selector in Video-to-Audio');
});

test('cut boundaries use 60fps preview jump monitor, de-click micro-fades, and continuous music timeline mapping',()=>{
  const app = fs.readFileSync(path.join(__dirname,'../web/app.js'),'utf8');
  assert.match(app, /function stepPreviewCutMonitor/, '60fps cut monitor prevents cut-region audio leakage');
  assert.match(app, /function keptClipAudioTime/, 'overlay clips map continuously across deleted video gaps');
  assert.match(app, /applyCutMicroFade/, 'WebCodecs export applies 12ms micro-fades across cuts');
  assert.match(app, /if \(!clockStarted\) \{ clockStarted = true; clockStart\(project\.playbackSpeed\); \}/, 'the clock starts with real sound, so no leading silence is written');
});
test('2.42 inserted music starts where the user stopped, not seconds in',()=>{
  const app = fs.readFileSync(path.join(__dirname,'../web/app.js'),'utf8');
  // The clip start and the playhead share the KEPT timeline.
  assert.match(app, /return VoiceCutCore\.keptPositionAt\(VoiceCutCore\.ranges\(project\), currentTime, VoiceCutCore\.speedRangesOf\(project\)\) - clip\.startTime/, 'overlay offset measures straight from the kept clip start');
  assert.equal((app.match(/keptWindowOffset\([^)]*clip\.startTime/)||[]).length, 0, 'a kept start is never fed back in as a player time');
  // Placement uses the same kept clock the position display speaks.
  assert.match(app, /function keptTimeAt\(time\) \{\n    try \{ return VoiceCutCore\.keptPositionAt\(VoiceCutCore\.ranges\(project\), time, VoiceCutCore\.speedRangesOf\(project\)\); \}/, 'placement follows cuts and speeds');
  // The earlier song stops where the new one starts, in kept seconds.
  assert.match(app, /const gap = Math\.max\(0, startTime - c\.startTime\);/, 'previous song trimmed in kept seconds');
  // The insert spot is picked when the user asks, not after the file dialog.
  assert.match(app, /function pickAudioInsertPoint\(type\)/, 'insert point picked on the button press');
  assert.match(app, /if \(video && !video\.paused\) pauseVideo\(\);/, 'a running video pauses at the insert point');
  for (const btn of ['btnAddMusic','btnAddMusic2','btnImportAudioEditor','btnAddSfx','btnImportVoiceover','btnImportVO2']) {
    assert.match(app, new RegExp("'#" + btn + "'\\).addEventListener\\('click', \\(\\)=>\\{ pickAudioInsertPoint"), 'button '+btn+' keeps its own sound type and spot');
  }
  assert.match(app, /const point=takeAudioInsertPoint\(\); if\(f\) { await addAudioFile\(f,point\.type,point\.at\); }/, 'file dialog keeps the picked spot and type');
});

test('settings shows the app version and can check for updates there too', () => {
  assert.match(html, /id="appVersion"/);
  assert.match(html, /id="btnCheckUpdates"/);
  assert.match(html, /id="updatesHeading"/);
  assert.match(page, /function loadAppVersion\(\)/);
  assert.match(page, /callHandler\('appVersion'\)/);
  assert.match(page, /callHandler\('checkForUpdates'\)/);
  assert.match(page, /loadAppVersion\(\);/);
});

test('noise reduction lowers the noise, never the voice', () => {
  const chain = page.match(/const NR_CHAINS=\{[\s\S]*?\n  \};/);
  assert.ok(chain, 'expected the noise-reduction chain table');
  // A low threshold with no makeup gain is what made the voice quieter while
  // the noise it left behind stayed audible.
  for (const m of chain[0].matchAll(/threshold:(-?\d+)/g)) {
    assert.ok(Number(m[1]) >= -10, `NR limiter threshold ${m[1]} dB would pull the voice down`);
  }
  assert.match(page, /safety limiter/);
});

test('completion notifications are on by default and asked for when an export starts', () => {
  assert.match(page, /userPrefs\(\)\.notifications!==false/);
  assert.match(page, /function ensureExportNotifications/);
  assert.match(page, /ensureExportNotifications\(\);/);
  assert.match(page, /a notification tells you when it is finished/);
});

test('an export keeps running when the app goes to the background', () => {
  // Hiding the page used to cancel the export outright, so leaving the app
  // killed the job and no completion notification could ever arrive.
  assert.doesNotMatch(page, /document\.addEventListener\('visibilitychange', visibility\)/);
  assert.doesNotMatch(page, /if \(document\.hidden\) cancelExport\(\);/);
  assert.match(page, /const scheduleFrame = \(\) =>/);
  assert.match(page, /bgFrameTimer = setTimeout\(frame, 33\)/);
  assert.match(page, /never cancels a hidden export/);
});

test('export deadlines measure visible time only, so leaving the app cannot cancel them', () => {
  // The 12s "sound never started" deadline, the 25s audio-hold deadline and
  // the recorder stall deadline all used wall-clock time. A hidden page's
  // timers freeze but wall clock keeps counting, so a healthy background
  // export used to fail before the user ever came back. All three now run on
  // the visible clock (exportVisibleNow), which only advances while the page
  // can run.
  assert.match(page, /let exportHiddenSince = 0/);
  assert.match(page, /let exportHiddenMs = 0/);
  assert.match(page, /function exportVisibleNow/);
  assert.match(page, /function resetExportVisibleClock/);
  assert.match(page, /resetExportVisibleClock\(\)/);
  assert.match(page, /pumpStartWall = exportVisibleNow\(\)/);
  assert.match(page, /exportVisibleNow\(\) - pumpStartWall > 12000/);
  assert.match(page, /holdStartedVisible = exportVisibleNow\(\)/);
  assert.match(page, /exportVisibleNow\(\) - holdStartedVisible > 25000/);
  assert.match(page, /lastChunkVisibleAt = exportVisibleNow\(\)/);
  assert.match(page, /exportVisibleNow\(\) - lastChunkVisibleAt > 8000/);
});

test('export watchdog budget counts visible time, never wall-clock hidden time', () => {
  // The overall watchdog deadline must also pause while hidden: otherwise
  // leaving the app for a long export makes the watchdog fire on return.
  assert.match(page, /const armedVisible = exportVisibleNow\(\)/);
  assert.match(page, /exportVisibleNow\(\) - armedVisible < budgetMs/);
});

test('export progress only touches the page when the percent actually changes', () => {
  // reportProgress ran every frame and rewrote width, aria-valuenow and the
  // text node each time. That churns the accessibility tree TalkBack is
  // walking (reading buttons flickers) and steals frames from the pump
  // (exported picture shows flicker). The integer percent is the only thing
  // anyone sees or hears, so a changed percent is the only write.
  assert.match(page, /let lastPercent = -1/);
  assert.match(page, /if \(percent === lastPercent\) return;/);
  assert.match(page, /lastPercent = percent;/);
});

test('export returns kick the pump at once instead of waiting on a throttled timer', () => {
  // Background timers can be throttled to a minute, so the user coming back
  // to a stalled-looking export needs an immediate nudge.
  assert.match(page, /let exportFrameKick = null;/);
  assert.match(page, /exportFrameKick = scheduleFrame;/);
  assert.match(page, /if\(exportFrameKick\) exportFrameKick\(\)/);
});

test('ducking off leaves music at its configured level and voice at 100%', () => {
  const core = require('../web/core');
  // Original voice: 100% with ducking off is untouched.
  assert.equal(core.duckedGain(100, 40, true, false), 1, 'original voice stays at 100% with ducking off');
  // Background music: 20% with ducking off stays at 20% even when voice is active.
  assert.equal(core.duckedGain(20, 40, true, false), 0.2, 'music stays at 20% with ducking off, even while someone speaks');
  // Music at 20% with no voice active is still 20%.
  assert.equal(core.duckedGain(20, 40, false, false), 0.2, 'music stays at 20% with ducking off and no voice');
  // Ducking on only dips when voice is actually active.
  assert.equal(core.duckedGain(20, 40, true, true).toFixed(2), '0.12', 'ducking only dips when ducking is on and voice is active');
  assert.equal(core.duckedGain(20, 40, false, true), 0.2, 'ducking on but no voice leaves music at 20%');
});

test('export gain ramps are not reissued unchanged, so the level cannot fluctuate', () => {
  // syncAudioPlayback reissues cancelScheduledValues+setTargetAtTime on every
  // call. During export an unchanged target keeps the ramp already running,
  // so a stale ramp landing late cannot be heard as the level fluctuating.
  assert.match(page, /node\.lastExportGain === undefined || Math\.abs\(node\.lastExportGain - finalVol\) > 0\.001/);
  assert.match(page, /if \(audioEl\.playbackRate !== project\.playbackSpeed\) audioEl\.playbackRate = project\.playbackSpeed;/);
  assert.match(page, /if \(video\.volume !== wantedVolume\) video\.volume = wantedVolume;/);
});

test('audio stamps derive from kept content, not encode wall-clock', () => {
  const core = require('../web/core');
  const sr = 48000, base = 1000000;
  // Blocks stamped at encode time would all get near-identical stamps when the
  // main thread is delayed; content-based stamps keep each block in its own
  // slot so the muxer never writes zero-duration samples.
  const steady = [0, 1, 2, 3, 4].map(i =>
    core.audioBlockTimestamp(base, i * 1024, sr, i ? core.audioBlockTimestamp(base, (i - 1) * 1024, sr, i > 1 ? core.audioBlockTimestamp(base, (i - 2) * 1024, sr, -1) : -1) : -1));
  for (let i = 1; i < steady.length; i++) {
    const gap = steady[i] - steady[i - 1];
    assert.ok(gap > 20000 && gap < 23000, 'block gap ' + gap + 'us stays one block wide');
  }
  const burst = core.audioBlockTimestamp(base, 5 * 1024, sr, steady[4]);
  assert.ok(burst - steady[4] >= 21333 && burst - steady[4] <= 21334,
    'a burst-encoded block keeps its content slot, never the encode instant');
});

test('audio capture deficit is measured and held sound is not padded with silence', () => {
  const core = require('../web/core');
  // Sound in step is no deficit; a shortfall is measured; sound ahead is not.
  assert.equal(core.audioCaptureDeficitSec(10, 10), 0);
  assert.equal(+core.audioCaptureDeficitSec(10, 9.9).toFixed(3), 0.1);
  assert.equal(core.audioCaptureDeficitSec(5, 9), 0);
  assert.equal(core.audioCaptureDeficitSec(NaN, 1), 0);
  // Below the hold line the export keeps going; past it the picture waits
  // instead of inventing silence for the missing time.
  assert.equal(core.audioCatchUpAction(0, false), 'ok');
  assert.equal(core.audioCatchUpAction(0.2, false), 'ok');
  assert.equal(core.audioCatchUpAction(0.31, false), 'hold');
  assert.equal(core.audioCatchUpAction(40, false), 'hold', 'a whole background gap holds instead of dumping silence');
  assert.equal(core.audioCatchUpAction(0.9, true), 'hold');
  assert.equal(core.audioCatchUpAction(0.12, true), 'resume');
  assert.equal(core.audioCatchUpAction(0, true), 'resume');
});

test('export audio deficit uses frozen clock when paused, not zero', () => {
  // When holding for audio (clock paused), audioDeficitSec must use the
  // frozen clockUs value instead of 0. Using 0 made the deficit appear as
  // 0 (clamped from negative), which is <= the 0.12s resume threshold,
  // causing immediate resume — then hold — then resume — rapid cycling
  // every frame. That stuttered the exported sound (talk-stop-talk in
  // milliseconds) and inserted silence after coming back from the home
  // screen. With the frozen clock value, the real deficit is preserved and
  // the export only resumes once audio has actually caught up.
  assert.match(page, /clockRunning \? clockNowUs\(\) \/ 1000000 : clockUs \/ 1000000/);
});

test('export clock uses visible time so it does not advance while hidden', () => {
  // The export clock must use exportVisibleNow() instead of performance.now()
  // directly. Otherwise the clock keeps running while the page is hidden in
  // another app, the audio deficit grows, and the export enters a rapid
  // hold/resume cycle that stutters the exported sound and repeats
  // "Waiting for the sound" on TalkBack.
  assert.match(page, /const now = exportVisibleNow\(\);/);
  assert.match(page, /clockWall = exportVisibleNow\(\);/);
  assert.match(page, /The clock uses\n    \/\/ visible time \(exportVisibleNow\)/);
});

test('export hold announcement is throttled so TalkBack is not stuck in a loop', () => {
  // The "Waiting for the sound" announcement must not repeat every frame.
  // It announces once when entering hold, then throttles repeats to at most
  // every 8 seconds so TalkBack is not stuck in an announcement loop while
  // audio catches up after the user returns from another app.
  assert.match(page, /lastHoldAnnounce = exportVisibleNow\(\);/);
  assert.match(page, /exportVisibleNow\(\) - lastHoldAnnounce >= 8000/);
});

test('deleted video ranges keep continuous music without jumping', () => {
  const core = require('../web/core');
  // A song plays continuously across a deleted range: kept-timeline seconds
  // map straight onto clip audio time, so the clip never restarts part-way.
  const project = {
    duration: 100,
    trimStart: 0,
    trimEnd: 0,
    clips: [{ id: 'm1', type: 'music', startTime: 10, duration: 60, trimStart: 0, trimEnd: 0, muted: false, url: 'song.mp3' }],
    segments: [{ start: 0, end: 40 }, { start: 60, end: 100 }],
    speedRanges: [],
  };
  const ranges = core.ranges(project);
  const speeds = core.speedRangesOf(project);
  // Before the deleted chunk, kept time maps 1:1 to player time.
  assert.equal(core.keptPositionAt(ranges, 20, speeds), 20);
  // Inside the deleted chunk (40-60), kept position stays at 40: no kept
  // content elapses while the picture holds across the cut.
  assert.equal(core.keptPositionAt(ranges, 45, speeds), 40);
  // After the chunk, kept time resumes: player time 65 = kept time 45.
  assert.equal(core.keptPositionAt(ranges, 65, speeds), 45);
  // The clip audio time maps through keptClipAudioTime so the song keeps
  // playing across the gap instead of restarting part-way through.
  const offsetBefore = core.keptPositionAt(ranges, 20, speeds) - 10;
  const offsetAfter = core.keptPositionAt(ranges, 65, speeds) - 10;
  assert.equal(offsetBefore, 10);
  assert.equal(offsetAfter, 35);
});

test('export cancellation is honoured by both engines and leaves no partial file', () => {
  // Cancel button and watchdog both set exportCancelled; cleanup stops the
  // recorder/encoder and reports cancellation instead of a partial file.
  assert.match(page, /exportCancelled = true/);
  assert.match(page, /Export cancelled\. No partial file saved/);
  assert.match(page, /cancelExport\(\)/);
  assert.equal((page.match(/exportCleanup\?\.\(\)/g) || []).length >= 2, true, 'cleanup runs on both cancel and completion');
});

test('completion notification is posted when the export finishes', () => {
  assert.match(page, /notifyComplete\('Export complete'/);
  assert.match(page, /Your video export is ready/);
  assert.match(page, /ensureExportNotifications\(\)/);
  assert.match(page, /startExportBackgroundJob\(\);/);
});

test('lifecycle transitions are counted for background/foreground diagnosis', () => {
  assert.match(page, /document\.addEventListener\('visibilitychange', noteExportLifecycle\)/);
  assert.match(page, /life\.visible\+\+/);
  assert.match(page, /diag\.lifecycle/);
});

test('export failure is reported honestly instead of a misleading complete file', () => {
  // A file that came out short is not handed over: the export falls back or
  // fails loudly, never claiming completion with an incomplete file.
  assert.match(page, /cameOutShort/);
  assert.match(page, /That recording came out short/);
  assert.match(page, /Export failed: the recording came out too short/);
  assert.match(page, /direct file must prove itself measurable/);
  assert.match(page, /fall back to the recording path instead of handing it over/);
});

test('export duration is verified against the measured file length', () => {
  const core = require('../web/core');
  // A file half the expected length is short; exact length is fine.
  assert.equal(core.exportLooksShort(49, 100), true, 'half the expected duration is short');
  assert.equal(core.exportLooksShort(100, 100), false, 'exact length is not short');
  assert.equal(core.exportLooksShort(95, 100), false, 'within tolerance is not short');
  assert.equal(core.exportLooksShort(NaN, 100), false, 'unmeasurable is not treated as short here');
  assert.equal(core.exportLooksShort(1, 5), true, 'a tiny expected length needs near-exact match');
});

test('a native foreground service keeps the export alive while another app is open', () => {
  // A JavaScript timer is not a guarantee: Android may freeze a hidden
  // WebView. The export therefore holds a mediaProcessing foreground service
  // and a partial wake lock for as long as it runs.
  const manifest = fs.readFileSync(path.join(root, 'flutter_app/android/app/src/main/AndroidManifest.xml'), 'utf8');
  const service = fs.readFileSync(path.join(root, 'flutter_app/android/app/src/main/kotlin/com/mahicouragw/voicecut_studio/ExportService.kt'), 'utf8');
  const activity = fs.readFileSync(path.join(root, 'flutter_app/android/app/src/main/kotlin/com/mahicouragw/voicecut_studio/MainActivity.kt'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'flutter_app/lib/main.dart'), 'utf8');
  assert.match(manifest, /android\.permission\.FOREGROUND_SERVICE/);
  assert.match(manifest, /android\.permission\.FOREGROUND_SERVICE_MEDIA_PROCESSING/);
  assert.match(manifest, /android\.permission\.WAKE_LOCK/);
  assert.match(manifest, /android:name="\.ExportService"/);
  assert.match(manifest, /android:foregroundServiceType="mediaProcessing"/);
  assert.match(manifest, /android:exported="false"/);
  assert.match(service, /PARTIAL_WAKE_LOCK/, 'a wake lock keeps the CPU working with the screen off');
  assert.match(service, /startForeground\(/, 'the service must show its ongoing notification');
  assert.match(service, /setSilent\(true\)/, 'the export notification never talks over TalkBack');
  assert.match(service, /IMPORTANCE_LOW/, 'the service notification is quiet');
  assert.match(activity, /startForegroundService/, 'the service is started from the Export button');
  assert.match(activity, /stopService/, 'and stopped when the job ends');
  assert.match(main, /exportServiceStart/);
  assert.match(main, /exportServiceStop/);
  assert.match(main, /voicecut\/export/);
  assert.match(page, /startExportBackgroundJob\(\);/, 'every export path starts the service');
  assert.equal((page.match(/stopExportBackgroundJob\(\);/g) || []).length, 2, 'both export paths release it');
});

test('an export proves its own sound instead of saving a file with holes in it', () => {
  // Missing sound used to be invisible: it was padded with silence and the
  // export still said it was complete. Now it is counted, reported, and a
  // capture that never recovers fails the export honestly.
  assert.match(page, /The sound stopped coming back, so the export was stopped instead of saving a file with missing sound/);
  assert.match(page, /This video\\u2019s sound never started/);
  assert.match(page, /const audioDiagnostics = \(\) => \{/);
  for (const field of ['expectedSec', 'capturedSec', 'missingSec', 'audioBlocks', 'capturedFrames', 'audioHoldSec', 'audioHoldCount', 'videoFrames', 'driftUs', 'finalDuration', 'audioContext', 'audioTrack']) {
    assert.match(page, new RegExp('\\b' + field + ':'), 'diagnostics record ' + field);
  }
  assert.match(page, /window\.VoiceCutDebug\.lastExport\.diag = info/, 'the report survives for a bug report');
  assert.match(page, /\[VoiceCut export audio\] ' \+ JSON\.stringify\(info\)/);
  assert.match(page, /document\.addEventListener\('visibilitychange', noteExportLifecycle\)/, 'lifecycle transitions are counted');
  assert.match(page, /diag\.lifecycle\.hidden|lifecycle: \{ hidden: 0, visible: 0 \}/, 'background time is part of the report');
  assert.match(page, /Waiting for the sound so the export stays in time\./, 'TalkBack hears that the export is waiting rather than failing');
  assert.match(page, /a sound block could not be encoded/, 'an encode failure is reported, not swallowed');
  assert.match(page, /the audio thread tap is unavailable/, 'a tap that cannot start is reported');
});

test('ducking off never touches the configured original and music levels', () => {
  const core = require('../web/core');
  assert.equal(core.duckedGain(20, 40, true, false), 0.2, 'music stays at 20% with ducking off, even while someone speaks');
  assert.equal(core.duckedGain(100, 40, true, false), 1, 'the original track stays at 100%');
  assert.equal(core.duckedGain(20, 40, true, true).toFixed(2), '0.12', 'ducking only happens when it is on');
  assert.equal(core.duckedGain(20, 0, true, true), 0.2, 'a zero duck level changes nothing');
});

test('trim end syncs to last segment end after deletion, so timeline duration is correct', () => {
  // After deleting a range from the middle or end, project.trimEnd must be
  // updated to the end of the last kept segment. Otherwise the timeline,
  // trim end input and TalkBack keep showing the source video's full duration
  // (e.g. 4:40) even though the deleted part is gone, making it look like
  // nothing was deleted.
  assert.match(page, /function syncTrimEndToSegments/);
  assert.match(page, /Math\.max\(\.\.\.project\.segments\.map\(s => s\.end\)\)/);
  assert.match(page, /syncTrimEndToSegments\(\);/);
});

test('fade custom sliders have aria-valuetext so TalkBack reads seconds not raw numbers', () => {
  // Without aria-valuetext, TalkBack reads the raw slider value (e.g. "0" or
  // "2.5") which is confusing. With aria-valuetext, TalkBack reads
  // "Fade in 2 seconds" which is clear and matches the announce message.
  assert.match(page, /setAttribute\('aria-valuetext',\`Fade in/);
  assert.match(page, /setAttribute\('aria-valuetext',\`Fade out/);
});

test('export volume applies configured levels exactly, no ducking when off', () => {
  // syncAudioPlayback during export uses ducking only when project.ducking
  // is enabled. With ducking off, music stays at its configured volume (e.g.
  // 20%) and original audio stays at 100%. No gain changes from TalkBack,
  // notifications or main-thread delays affect the exported file.
  assert.match(page, /let effectiveVolume = clip\.volume\/100;/);
  assert.match(page, /if \(clip\.type==='music' && project\.ducking\.enabled\)/);
  assert.match(page, /VoiceCutCore\.duckedGain\(clip\.volume, project\.ducking\.level, duckVoice, true\)/);
  assert.match(page, /if \(video\.volume !== wantedVolume\) video\.volume = wantedVolume;/);
  assert.match(page, /if \(audioEl\.playbackRate !== project\.playbackSpeed\) audioEl\.playbackRate = project\.playbackSpeed;/);
});

test('export normalize applies consistent gain to exported audio', () => {
  // Auto Audio Normalize: when on, applies a 1.5x gain boost during export so
  // your reels/videos never sound too quiet next to other content. Audiences
  // scroll away when audio quality is inconsistent; this keeps every export
  // at a healthy, audience-friendly loudness. Applied in both WebCodecs and
  // MediaRecorder export paths.
  assert.match(page, /exportNormalize:false/);
  assert.match(page, /\$\('#exportNormalize'\).checked = project\.exportNormalize === true;/);
  assert.match(page, /project\.exportNormalize = e\.target\.checked === true;/);
  assert.match(page, /if \(project\.exportNormalize === true\) gain\.gain\.value = 1\.5;/);
  assert.match(page, /normalize: project\.exportNormalize === true \? 'on' : 'off',/);
  assert.match(page, /const nz = snap\.normalize === 'on' \? '. Audio normalization on.' : '';/);
  assert.match(page, /Normalize audio:/);
});

test('normalize is announced to TalkBack when export starts', () => {
  // When normalize is on, exportAudioWords includes it in the TalkBack
  // announcement so blind users know their export will have consistent
  // loudness without having to check settings.
  assert.match(page, /Audio normalization on/);
});
