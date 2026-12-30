
/* VoiceCut Studio - Accessible Video Editor - Complete Implementation */
(() => {
  const $ = (s) => document.querySelector(s);
  const $$ = (s) => Array.from(document.querySelectorAll(s));

  const escapeHTML = value => String(value).replace(/[&<>"\']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","\'":"&#39;"}[c]));
  // File names for downloads and the share sheet come from web/core.js so the
  // same rules (no HTML escaping, no reserved characters) are unit tested.
  // Downloads keep the historic underscore form for the project name.
  const safeFileName = (name, fallback) => VoiceCutCore.safeFileName(name, fallback);
  const downloadFileName = (name, fallback) => safeFileName(name, fallback).replace(/\s+/g, '_');

  // State
  let project = {
    id: 'proj_' + Date.now(),
    name: 'Untitled Project',
    videoFile: null,
    videoUrl: null,
    duration: 0,
    trimStart: 0,
    trimEnd: 0,
    markStart: null,
    markEnd: null,
    crop: {preset:'original',x:0,y:0,w:100,h:100},
    rotation: 0,
    freezes: [],
    captions: [],
    captionSettings: {preview:true,burnIn:true},
    segments: [], // {id, start, end, label}
    speedRanges: [], // {id, start, end, rate} in original video time
    originalAudio: { volume: 100, muted: false, fadeIn: 0, fadeOut: 0, noiseReduction: 'off' },
    clips: [], // {id, name, type: 'music'|'voiceover', file, url, startTime, trimStart, trimEnd, duration, volume, muted, fadeIn, fadeOut, noiseReduction, trackIndex}
    ducking: { enabled: false, level: 30, silenceWait: 0 },
    musicAutoFade: { enabled: false, duration: 2 },
    playbackSpeed: 1,
    skipAmount: 5,
    resolution: '1080',
    fps: 30,
    format: 'mp4',
    created: Date.now(),
    modified: Date.now()
  };
  let selectedClipId = null;
  let historyStack = [];
  let historyIndex = -1;
  let audioContext = null;
  let audioNodes = new Map(); // clipId -> {source, gain, filters, element}
  let isRecording = false;
  let mediaRecorder = null;
  let recordedChunks = [];
  let recordStartTime = 0;
  let recordTimerInterval = null;
  let exportRecorder = null;
  let exportedBlob = null;
  let isExporting = false;
  let advancedMode = false;
  let currentVideoTime = 0;
  // True while preview jumps the player across a deleted range. Overlay
  // clips (music, voice-over, SFX) are left untouched during that jump so a
  // song keeps playing smoothly instead of stuttering at the cut.
  let previewCutHold = false;
  // Export-only twin of the preview cut hold: a deleted range moves the video
  // playhead, and the song, voice-over and effects must keep playing through
  // that jump instead of being paused and restarted (which recorded a hole of
  // silence at every cut).
  let exportCutHold = false;
  let exportAudioPrime = null;
  // Export deadlines measure only the time the page could actually run.
  // Leaving the app freezes a hidden page's timers and animation frames (the
  // foreground service keeps the process alive, but Chromium still throttles
  // a hidden WebView), so a wall-clock deadline that keeps counting while
  // hidden kills a healthy export: the user comes back to "Export cancelled"
  // even though nothing went wrong. Hidden time is accumulated here and
  // subtracted, so a background export pauses its deadlines and carries on
  // when the user returns instead of being cancelled by a clock it could
  // not beat.
  let exportHiddenSince = 0; // performance.now() when the page went hidden, 0 while visible
  let exportHiddenMs = 0; // hidden milliseconds accumulated during the current export
  let exportFrameKick = null; // running export's frame scheduler, kicked when the page returns
  function exportVisibleNow(now = performance.now()) {
    return now - exportHiddenMs - (exportHiddenSince ? now - exportHiddenSince : 0);
  }
  function resetExportVisibleClock() {
    exportHiddenMs = 0;
    exportHiddenSince = document.hidden ? performance.now() : 0;
  }

  const video = $('#mainVideo');
  const exportCanvas = $('#exportCanvas');
  const exportedVideoEl = $('#exportedVideo');

  let captionSelection = 0;
  let lastTranscriptWords = [];
  let captionRequestBusy = false;
  let mediaEpoch = 0;
  let currentView = 'home';
  const VIEW_IDS = {home:'homeScreen',studio:'studioScreen',library:'libraryScreen',settings:'settingsScreen',editor:'editorScreen',none:'noProjectScreen'};
  const hasProject = () => !!project.videoUrl;
  function showView(name) {
    if (name === 'editor' && !hasProject()) name = 'none';
    currentView = name;
    for (const [key,id] of Object.entries(VIEW_IDS)) $('#'+id)?.classList.toggle('hidden', key!==name);
    $('#navEditor').classList.toggle('hidden', !hasProject());
    $('#mainNav').classList.toggle('hidden', name === 'editor');
    $$('#mainNav a').forEach(a => { a.getAttribute('data-route')===name ? a.setAttribute('aria-current','page') : a.removeAttribute('aria-current'); });
    document.querySelector('.header-actions').style.display = name==='editor' ? '' : 'none';
    // Navigation is allowed during export, but the editor's media elements
    // are also the export sources. Disconnecting them here recorded silence
    // or stalled the export when a user visited Home or Library.
    if (name !== 'editor' && !isExporting) pauseAllAudio();
    if (name !== 'studio') { try { $('#studioPreviewVideo')?.pause(); $('#studioNarrationAudio')?.pause(); } catch {} }
    if (name === 'library') renderLibrary();
    if (name === 'home') renderHomeRecent();
    if (name === 'studio') { $('#studioTitle')?.focus({preventScroll:true}); }
    else { $('#main-content').focus({preventScroll:true}); }
    window.scrollTo(0,0);
  }
  function route() {
    const h = location.hash || '';
    if (h.startsWith('#') && !h.startsWith('#/')) {
      // In-page anchor, not a route: stay on the current view.
      // Some local test hashes are not selectors. Invalid selectors must not abort startup.
      let target = null;
      try { target = document.querySelector(h.split('?')[0]); } catch { target = null; return; }
      if (target && currentView === 'editor') target.scrollIntoView();
      history.replaceState(null, '', '#/' + (currentView || 'home'));
      return;
    }
    const name = h.replace(/^#\/?/,'').split('?')[0] || 'home';
    showView(VIEW_IDS[name] ? name : 'home');
  }
  function hashQuery() { const h=location.hash||''; return h.includes('?') ? '?'+h.split('?').slice(1).join('?') : ''; }
  // Simple editor: the video stays on screen while one tool panel shows at
  // a time. Home is just Play, Back, Forward, Trim and Split.
  const EDITOR_PANELS = {
    home: ['section-video'],
    edit: ['section-video', 'section-edit'],
    audio: ['section-video', 'section-audio', 'section-voiceover', 'section-sfx', 'section-effects'],
    captions: ['section-video', 'section-captions'],
    cleanup: ['section-video','section-dialogue-cleanup','section-reverb','section-aitools'],
    agent: ['section-video','section-editor-chat','section-text-overlays'],
    marked: ['section-marked-clip'],
    clips: ['section-video', 'section-project', 'section-timeline', 'section-originalaudio'],
    export: ['section-video', 'section-export'],
  };
  const EDITOR_PANEL_IDS = ['section-project','section-edit','section-audio','section-voiceover','section-sfx','section-effects','section-captions','section-aitools','section-timeline','section-export','section-originalaudio','section-video','section-editor-chat','section-text-overlays','section-dialogue-cleanup','section-reverb','section-marked-clip'];
  const EDITOR_PANEL_NAMES = {home:'Home', edit:'Edit', audio:'Audio', captions:'Captions', cleanup:'Cleanup', agent:'AI Agent', marked:'Marked clip', clips:'My files', export:'Export'};
  let editorPanel = 'home', audioSub = 'voiceover';
  let openingIndex = null, exportRangeIndex = null, markedPreviewEnd = null, activeClipSound = null;
  function showEditorPanel(name, quiet=false) {
    if (!EDITOR_PANELS[name]) name = 'home';
    editorPanel = name;
    markedPreviewEnd = null;
    $('#sectionNav').classList.toggle('hidden', name === 'marked');
    const visible = EDITOR_PANELS[name];
    for (const id of EDITOR_PANEL_IDS) document.getElementById(id)?.classList.toggle('hidden', !visible.includes(id));
    for (const key of Object.keys(EDITOR_PANELS)) document.getElementById('tab-'+key)?.setAttribute('aria-selected', key===name?'true':'false');
    document.getElementById('audioSubTabs')?.classList.toggle('hidden', name!=='audio');
    if (name==='audio') showAudioSub(audioSub, true);
    if (name==='marked') { $('#btnExport').classList.add('hidden'); $('#btnUndo').classList.add('hidden'); $('#btnRedo').classList.add('hidden'); }
    else { $('#btnExport').classList.remove('hidden'); $('#btnUndo').classList.remove('hidden'); $('#btnRedo').classList.remove('hidden'); }
    if (!quiet) {
      const head = document.querySelector('#'+visible[visible.length-1]+' h2');
      if (head) { if (!head.hasAttribute('tabindex')) head.setAttribute('tabindex','-1'); head.focus({preventScroll:true}); }
      announce(EDITOR_PANEL_NAMES[name]+' panel opened.');
    }
  }
  function showAudioSub(which, quiet=false) {
    audioSub = (which==='music') ? 'music' : (which==='sfx') ? 'sfx' : 'voiceover';
    const music = audioSub==='music', sfx = audioSub==='sfx';
    document.getElementById('section-voiceover')?.classList.toggle('hidden', music || sfx);
    document.getElementById('section-audio')?.classList.toggle('hidden', !music);
    document.getElementById('section-sfx')?.classList.toggle('hidden', !sfx);
    document.getElementById('section-effects')?.classList.toggle('hidden', !music);
    document.getElementById('subVoiceover')?.setAttribute('aria-pressed', (!music && !sfx)?'true':'false');
    document.getElementById('subMusic')?.setAttribute('aria-pressed', music?'true':'false');
    document.getElementById('subSfx')?.setAttribute('aria-pressed', sfx?'true':'false');
    document.getElementById('subVoiceover')?.classList.toggle('primary', !music && !sfx);
    document.getElementById('subMusic')?.classList.toggle('primary', music);
    document.getElementById('subSfx')?.classList.toggle('primary', sfx);
    if (!quiet) announce(music?'Music tools opened.':sfx?'Sound effects tools opened.':'Voice-over tools opened.');
  }
  function openEditor() { showView('editor'); const target='#/editor'+hashQuery(); if ((location.hash||'') !== target) history.pushState(null,'',target); }
  function retainedAndTotal(p) {
    const total = Number(p.duration) || 0;
    const kept = VoiceCutCore.retainedDuration(p);
    return {kept, total, cut: total - kept > 1};
  }
  // After segments change (delete, split), keep project.trimEnd in sync with
  // the actual end of the last kept segment. Otherwise the timeline, trim
  // end input and TalkBack announcements keep showing the source video's full
  // duration (e.g. 4:40) even after the user deleted the end part, making it
  // look like nothing was deleted.
  function syncTrimEndToSegments() {
    if (!project.segments || project.segments.length === 0) {
      project.trimEnd = 0;
      return;
    }
    const lastEnd = Math.max(...project.segments.map(s => s.end));
    if (project.trimEnd == null || project.trimEnd > lastEnd + 0.01) {
      project.trimEnd = lastEnd;
    }
  }
  function projectCardHTML(p) {
    const rt = retainedAndTotal(p);
    const extra = rt.cut ? ` Originally ${formatTimeVerbose(rt.total)}.` : '';
    const extraMeta = rt.cut ? ` • Originally ${formatTimeVerbose(rt.total)}` : '';
    return `<div class="card library-card" role="group" aria-label="Project: ${escapeHTML(p.name)}. Duration ${formatTimeVerbose(rt.kept)}.${extra} Last modified ${new Date(p.modified).toLocaleString()}.">
      <div><strong>${escapeHTML(p.name)}</strong></div>
      <div class="clip-meta">Duration ${formatTimeVerbose(rt.kept)}${extraMeta} • Modified ${new Date(p.modified).toLocaleString()}</div>
      <div class="flex gap-8 wrap mt-8">
        <button data-open-project="${p.id}">Open</button>
        <button data-rename-project="${p.id}">Rename</button>
        <button data-delete-project="${p.id}">Delete</button>
      </div>
    </div>`;
  }
  function wireProjectCards(root) {
    root.querySelectorAll('[data-open-project]').forEach(b => b.addEventListener('click', () => openProjectById(b.getAttribute('data-open-project'))));
    root.querySelectorAll('[data-delete-project]').forEach(b => b.addEventListener('click', () => {
      if (isExporting) { announce('Wait until export finishes before deleting a project.', true); return; }
      const id = b.getAttribute('data-delete-project');
      showConfirm('Delete this project and its saved media from this device?', async () => {
        if (isExporting) { announce('Wait until export finishes before deleting a project.', true); return; }
        await VoiceCutStorage.remove(id);
        if (project.id === id) resetProjectState();
        renderLibrary(); renderHomeRecent();
        announce('Project deleted.');
      });
    }));
    root.querySelectorAll('[data-rename-project]').forEach(b => b.addEventListener('click', () => {
      if (isExporting) { announce('Wait until export finishes before renaming a project.', true); return; }
      const id = b.getAttribute('data-rename-project');
      const card = b.closest('.library-card');
      const input = document.createElement('input');
      input.type = 'text'; input.setAttribute('aria-label','New project name');
      input.value = card.querySelector('strong').textContent;
      const save = document.createElement('button'); save.textContent = 'Save name';
      save.addEventListener('click', async () => {
        if (isExporting) { announce('Wait until export finishes before renaming a project.', true); return; }
        const name = input.value.trim() || 'Untitled Project';
        await VoiceCutStorage.rename(id, name);
        if (project.id === id) { project.name = name; renderAll(); }
        renderLibrary(); renderHomeRecent();
        announce(`Project renamed to ${name}.`);
      });
      card.append(input, save); input.focus(); input.select();
    }));
  }
  let librarySearch = {name:'', date:''}, libraryRenderId = 0;
  async function renderLibrary(announceResults = false) {
    const requestId = ++libraryRenderId;
    let list;
    try { list = await VoiceCutStorage.list(); }
    catch (error) {
      if (requestId !== libraryRenderId) return;
      $('#libraryEmpty').style.display = 'none';
      $('#libraryList').replaceChildren();
      $('#librarySearchResult').textContent = 'Could not load saved projects. Try again.';
      announce('Could not load saved projects. Try again.', true);
      return;
    }
    if (requestId !== libraryRenderId) return;
    const found = VoiceCutCore.searchLibraryProjects(list, librarySearch.name, librarySearch.date);
    const filtering = Boolean(librarySearch.name.trim() || librarySearch.date);
    $('#libraryEmpty').style.display = list.length ? 'none' : '';
    $('#libraryList').innerHTML = found.map(projectCardHTML).join('');
    wireProjectCards($('#libraryList'));
    const result = filtering ? (found.length ? `${found.length} matching project${found.length === 1 ? '' : 's'}.` : 'No matching projects. Try another name or date.') : `${list.length} saved project${list.length === 1 ? '' : 's'}.`;
    $('#librarySearchResult').textContent = result;
    if (announceResults) announce(result);
  }
  async function renderHomeRecent() {
    const list = (await VoiceCutStorage.list().catch(() => [])).slice(0,3);
    $('#homeRecentEmpty').style.display = list.length ? 'none' : '';
    $('#homeRecentList').innerHTML = list.map(projectCardHTML).join('');
    wireProjectCards($('#homeRecentList'));
  }
  async function openProjectById(id) {
    if (isExporting) { announce('Wait until export finishes before opening another project.', true); return; }
    try {
      await saveQueue.catch(() => {});
      const saved = id ? await VoiceCutStorage.get(id) : await VoiceCutStorage.load();
      if (isExporting) { announce('Wait until export finishes before opening another project.', true); return; }
      if (!saved) { announce('No saved project. Upload a video to begin.'); return; }
      pauseAllAudio();
      currentRequest?.abort(); mediaEpoch++; lastTranscriptWords = []; openingIndex = null; markedPreviewEnd = null; activeClipSound = null;
      project = saved; captionDefaults();
      // One-time migration: projects saved with untouched automatic
      // processing (old pristine defaults) go back to the pure original.
      let autoProcessingMigrated = false;
      if (VoiceCutCore.needsAutoProcessingMigration(project)) {
        VoiceCutCore.applyAutoProcessingMigration(project);
        autoProcessingMigrated = true;
        autoSave();
      }
      applyPrefsToProject(false);
      project.videoUrl = project.videoFile ? URL.createObjectURL(project.videoFile) : null;
      project.clips.forEach(c => { c.url = c.file ? URL.createObjectURL(c.file) : null; c.originalUrl = c.originalFile ? URL.createObjectURL(c.originalFile) : null; });
      video.src = project.videoUrl || '';
      for (const c of project.clips) createAudioNodeForClip(c);
      applyOriginalNR();
      selectedClipId = null;
      historyStack = []; historyIndex = -1;
      pushHistory(); renderAll(); ensureVoiceCurve();
      $('#videoPlaceholder').classList.toggle('hidden', !!project.videoUrl);
      openEditor(); showEditorPanel('home',true);
      $('#section-video').scrollIntoView();
      // Put the screen-reader cursor on Play so focus is never lost on open.
      $('#btnPlay')?.focus({preventScroll:true});
      announce(`Project opened: ${project.name}. Duration ${formatTimeVerbose(retainedAndTotal(project).kept)}.` + (autoProcessingMigrated ? ' Automatic sound changes are now off, so it sounds like your original. Turn on noise reduction or voice ducking anytime from Audio.' : ''));
    } catch(e) { announce('Cannot open project: ' + e.message, true); }
  }
  function resetProjectState() {
    pauseAllAudio();
    currentRequest?.abort(); mediaEpoch++; lastTranscriptWords = []; openingIndex = null; markedPreviewEnd = null; activeClipSound = null;
    clearTimeout(autoSaveTimeout); dirty = false;
    project = { id:'proj_'+Date.now(), name:'Untitled Project', videoFile:null, videoUrl:null, duration:0, trimStart:0, trimEnd:0, markStart:null, markEnd:null, crop:{preset:'original',x:0,y:0,w:100,h:100}, rotation:0, freezes:[], segments:[], captions:[], textOverlays:[], captionSettings:{preview:true,burnIn:true}, originalAudio:{volume:100, muted:false, fadeIn:0, fadeOut:0, noiseReduction:'off'}, clips:[], speedRanges:[], videoFilter:'normal', ducking:{enabled:false, level:30, silenceWait:0}, playbackSpeed:1, skipAmount:5, resolution:'1080', fps:30, format:'mp4', exportShape:'original', exportNormalize:false, created:Date.now(), modified:Date.now() };
    applyPrefsToProject(true);
    selectedClipId = null;
    video.src = '';
    $('#videoPlaceholder').classList.remove('hidden');
    historyStack = []; historyIndex = -1;
    renderAll();
  }
  function captionDefaults() {
    project.captions ||= [];
    project.captionSettings ||= {preview:true,burnIn:true};
    project.crop ||= {preset:'original',x:0,y:0,w:100,h:100};
    project.rotation ||= 0;
    project.freezes ||= [];
    project.speedRanges ||= [];
  }
  function renderCaptions() {
    captionDefaults();
    const select=$('#captionCueSelect'); select.replaceChildren();
    project.captions.forEach((cue,index)=>{
      const option=document.createElement('option');option.value=index;
      option.textContent=`${index+1}. ${cue.start.toFixed(2)} to ${cue.end.toFixed(2)} seconds: ${cue.text.slice(0,100)}`;
      select.append(option);
    });
    captionSelection=Math.min(captionSelection,Math.max(0,project.captions.length-1));select.value=String(captionSelection);
    $('#captionStyle').value = project.captionSettings.style || 'classic';
    $('#captionPreview').checked=project.captionSettings.preview;
    $('#captionBurn').checked=project.captionSettings.burnIn;
    const cue=project.captions[captionSelection];
    $('#captionStart').value=cue?cue.start:'';$('#captionEnd').value=cue?cue.end:'';$('#captionText').value=cue?cue.text:'';
    for(const id of ['btnSaveCaption','btnDeleteCaption','btnDownloadSRT','btnDownloadVTT','btnClearCaptions']) $('#'+id).disabled=!cue;
    $('#captionCounter').textContent=project.captions.length?`Caption ${captionSelection+1} of ${project.captions.length}`:'No captions';
    $('#btnPrevCaption').disabled=!cue||captionSelection<=0;
    $('#btnNextCaption').disabled=!cue||captionSelection>=project.captions.length-1;
    updateCaptionPreview();
  }
  function updateCaptionPreview() {
    const raw=VoiceCutCaptions.active(project.captions,video.currentTime);
    const text=raw?raw.split('\n').map(l=>VoiceCutCaptions.wrapCueText(l)).join('\n'):'';
    const overlay=$('#captionOverlay');
    const style=VoiceCutCaptions.styleFor(project.captionSettings?.style);
    overlay.style.color=style.color; overlay.style.backgroundColor=style.background;
    // timeupdate fires about four times a second, all through an export.
    // Replacing identical text every time churns the accessibility tree for
    // no visible change, so only a real caption change writes to the page.
    if (overlay.textContent !== text) overlay.textContent = text;
    const overlayHidden = !text || !project.captionSettings?.preview;
    if (overlay.hidden !== overlayHidden) overlay.hidden = overlayHidden;
    // Not a live region: screen-reader users choose when to hear changing captions.
    const capEl = $('#currentCaption');
    const capText = 'Current caption: ' + (raw ? raw.replace(/\n+/g, ' ') : 'none');
    if (capEl.textContent !== capText) capEl.textContent = capText;
    updateTextOverlayPreview();
  }
  async function generateCaptions({ source: requestedSource, signal, onProgress } = {}) {
    if(captionRequestBusy||isExporting||cleanupBusy){announce('Wait for the current operation to finish.',true);return;}
    const source=requestedSource || $('#captionSource').value;
    const clip=source==='original'?null:source==='voiceover'?project.clips.find(c=>c.type==='voiceover'):project.clips.find(c=>c.id===selectedClipId);
    const file=source==='original'?project.videoFile:clip?.file;
    if(!project.videoFile){announce('Load a video first.',true);return;}
    if(!file){announce(source==='voiceover'?'No voice-over track. Record or import one first.':'Select an audio clip in the timeline first.',true);return;}
    const captionDur = clip?Math.max(0,(clip.duration||0)-(clip.trimStart||0)-(clip.trimEnd||0)):(project.duration||0);
    if(captionDur>600){announce('Captions support up to 10 minutes. Trim a shorter section first.',true);return;}
    if(project.captions?.length&&!confirm('Replace the current caption list? You can undo after generation.'))return;
    const epoch=mediaEpoch, id=project.id;
    const clipSnapshot=clip?structuredClone(clip):null;
    captionRequestBusy=true;$('#btnGenerateCaptions').disabled=true;$('#btnCancelCaptions').disabled=false;
    $('#captionStatus').textContent='Preparing… Your existing captions are unchanged.';
    try{
      $('#captionStatus').textContent='Preparing… Your existing captions are unchanged.';
      let uploadFile=file, uploadTrimmed=false;
      try{
        if(clipSnapshot){uploadFile=await shrinkAudioFile(file,clipSnapshot.trimStart||0,clipSnapshot.duration-(clipSnapshot.trimEnd||0));uploadTrimmed=true;}
        else uploadFile=await shrinkAudioFile(file);
      }catch(prepErr){
        console.warn('Caption audio prep fell back to original file:',prepErr);
        if(file.size>100*1024*1024){
          const bigMsg='This file is too large to prepare. Trim a shorter section first.';
          $('#captionStatus').textContent=bigMsg;announce(bigMsg,true);return;
        }
        uploadFile=file;
      }
      signal?.throwIfAborted();
      let result=null;
      for(let captionAttempt=1;captionAttempt<=2;captionAttempt++){
        signal?.throwIfAborted();
        try{
          result=await requestServerUpload('/api/captions?language='+encodeURIComponent($('#captionLanguage').value),uploadFile,{cloud:true,signal,onProgress:(pct)=>{
            onProgress?.(pct);
            $('#captionStatus').textContent=pct>=100?'Upload complete. Generating captions… This can take a minute on a slow connection.':'Uploading: '+pct+'%. Generating captions. You can cancel.';
          }});
          break;
        }
        catch(e){
          if(captionAttempt===1&&e.message==='SERVICE_UNAVAILABLE'){$('#captionStatus').textContent='Connection stumbled. Retrying once…';await new Promise(r=>setTimeout(r,1500));}
          else throw e;
        }
      }
      signal?.throwIfAborted();
      if(epoch!==mediaEpoch||id!==project.id)throw new Error('Project changed during processing. Result was not applied.');
      let cues=VoiceCutCaptions.validate(result.cues,result.duration);
      if(clipSnapshot){
        if(uploadTrimmed){
          const clipLen=(clipSnapshot.duration-(clipSnapshot.trimEnd||0))-(clipSnapshot.trimStart||0);
          cues=cues.map(c=>({text:c.text,start:c.start+clipSnapshot.startTime,end:Math.min(c.end,clipLen)+clipSnapshot.startTime})).filter(c=>c.end>c.start);
        }else{
          const start=clipSnapshot.trimStart||0,end=clipSnapshot.duration-(clipSnapshot.trimEnd||0);
          cues=cues.map(c=>({text:c.text,start:Math.max(start,c.start)-start+clipSnapshot.startTime,end:Math.min(end,c.end)-start+clipSnapshot.startTime})).filter(c=>c.end>c.start);
        }
      }
      cues=cues.map(c=>({...c,start:Math.max(0,c.start),end:Math.min(project.duration,c.end)})).filter(c=>c.end>c.start);
      project.captions=VoiceCutCaptions.validate(cues,project.duration);
      lastTranscriptWords=Array.isArray(result.words)?result.words:[];
      project.captionLanguage=result.language;
      project.captionSource=source==='original'?'Original video audio':source==='voiceover'?'Voice-over track':'Audio clip: '+clipSnapshot.name;
      captionSelection=0;pushHistory();renderCaptions();
      const cover=cues.length?` covering ${formatTimeVerbose(cues[0].start)} to ${formatTimeVerbose(cues[cues.length-1].end)} of ${formatTimeVerbose(project.duration)} video`:'';
      let langNote='';
      const chosen=$('#captionLanguage').value,detected=String(result.language||'').toLowerCase();
      const names={en:'English',hi:'Hindi',te:'Telugu',ta:'Tamil',kn:'Kannada',ml:'Malayalam',mr:'Marathi',bn:'Bengali',ur:'Urdu',or:'Oriya',es:'Spanish',de:'German',zh:'Chinese',ja:'Japanese',ga:'Irish',mt:'Maltese'};
      if(chosen&&detected&&detected!=='unknown'&&detected!=='und'&&chosen.slice(0,2)!==detected.slice(0,2)){
        langNote=` Warning: you chose ${names[chosen]||chosen} but the transcript was detected as ${names[detected.slice(0,2)]||result.language}. Wrong-language transcripts look like nonsense. Change Spoken language and regenerate.`;
      } else if(!chosen&&(detected==='en'||detected==='english')){
        langNote=' Auto-detect returned English. If the audio is Telugu or another language, select it explicitly under Spoken language and regenerate.';
      }
      const scriptFound=VoiceCutCore.captionScriptMismatch(cues,chosen);
      if(scriptFound){
        const scriptName=scriptFound==='latin'?'English':scriptFound==='dev'?'Hindi or Marathi':names[scriptFound]||scriptFound;
        langNote+=` The transcript text itself looks like ${scriptName} instead of ${names[chosen]||chosen}. If the words are in the wrong language, check the Spoken language and regenerate.`;
      }
      let sparseNote='';
      const span=cues.length?cues[cues.length-1].end-cues[0].start:0;
      if(cues.length&&project.duration>20&&span<project.duration*0.5){
        sparseNote=` Only ${formatTimeVerbose(span)} of ${formatTimeVerbose(project.duration)} has detected speech. The rest is likely music, silence, or unclear audio.`;
      }
      const cueWarnings=VoiceCutCaptions.inspectCues(cues);
      const formatNote=cueWarnings.length?` Subtitle check: ${cueWarnings[0].message}`:'';
      const firstCue=cues.length?` First caption: "${cues[0].text.replace(/\n+/g,' ').slice(0,120)}".`:'';
      const message=`${cues.length} captions generated${cover}. Detected language: ${result.language||'unknown'}.${langNote}${sparseNote}${formatNote}${firstCue} Review text and timing before publishing.`;
      $('#captionStatus').textContent=message;announce(message);
      notifyComplete('Captions ready',`${cues.length} captions generated for your video.`);
      return cues.length;
    }catch(e){
      console.warn('Caption request failed:',e);
      const cancelled=signal?.aborted||/cancelled|timed out/i.test(e.message);
      const message=cancelled?'Caption request cancelled. Your existing captions are unchanged.':'Caption generation is temporarily unavailable. Please try again.';
      $('#captionStatus').textContent=message;announce(message,!cancelled);
      $('#btnRetryCaptions').classList.toggle('hidden',cancelled);
      if(!cancelled)notifyComplete('Captions failed','Caption generation failed. Open the app and tap Retry.');
    }
    finally{captionRequestBusy=false;$('#btnGenerateCaptions').disabled=false;$('#btnCancelCaptions').disabled=true;}
  }
  function stepCaption(dir) {
    if(!project.captions.length){announce('No captions.',true);return;}
    captionSelection=Math.min(project.captions.length-1,Math.max(0,captionSelection+dir));
    renderCaptions();
    const cue=project.captions[captionSelection];
    announce(`Caption ${captionSelection+1} of ${project.captions.length}, ${cue.start.toFixed(1)} to ${cue.end.toFixed(1)} seconds: ${cue.text}`);
  }
  function readAllCaptions() {
    if(!project.captions.length){announce('No captions to read.',true);return;}
    const parts=project.captions.map((c,i)=>`Caption ${i+1}, ${c.start.toFixed(1)} to ${c.end.toFixed(1)} seconds: ${c.text}`);
    announce(`All ${project.captions.length} captions. `+parts.join(' '),false,true);
  }
  async function downloadSubtitles(format) {
    try{
      const cues=VoiceCutCaptions.forExport(project.captions,VoiceCutCore.ranges(project),project.playbackSpeed,VoiceCutCore.speedRangesOf(project));
      if(!cues.length)throw new Error('No captions fall within the retained video segments.');
      const warnings=VoiceCutCaptions.inspectCues(cues);
      const text=VoiceCutCaptions.serialize(cues,format);
      if(window.flutter_inappwebview){await window.flutter_inappwebview.callHandler('shareSubtitles',text,format);}
      else{
        const blob=new Blob([text],{type:format==='vtt'?'text/vtt;charset=utf-8':'application/x-subrip;charset=utf-8'});
        const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='voicecut-captions.'+format;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),60000);
      }
      const warnSuffix=warnings.length?` Subtitle check: ${warnings[0].message}`:'';
      announce(format.toUpperCase()+' subtitles prepared for the current edited video settings.'+warnSuffix);
    }catch(e){announce('Subtitle download failed: '+e.message,true);}
  }
  let aiCaptionAbort=null;
  async function editCaptionsWithAI() {
    if(captionRequestBusy||isExporting||cleanupBusy){announce('Wait for the current operation to finish.',true);return;}
    if(!project.videoFile){announce('Load a video first.',true);return;}
    const instruction=String($('#aiCaptionInstruction')?.value||'').trim();
    if(!instruction){announce('Describe how you want to edit the captions first.',true);$('#aiCaptionInstruction')?.focus();return;}
    captionDefaults();
    const useCloud=Boolean($('#aiCaptionUseCloud')?.checked);
    const statusEl=$('#aiCaptionStatus');
    const applyBtn=$('#btnAiEditCaptions');
    const cancelBtn=$('#btnCancelAiCaptionEdit');
    const setStatus=(msg)=>{if(statusEl)statusEl.textContent=msg;};
    const runBuiltIn=(reasonNote='')=>{
      try{
        const res=VoiceCutCaptions.applyEditInstruction(project.captions,instruction,project.duration||86400);
        if(!res.matched){
          const msg=reasonNote
            ? `${reasonNote} The built-in editor handles timestamps, duration, word pairs, streaming, shifting, add, delete, single line, uppercase, lowercase, and filler removal.`
            : 'I could not match that instruction with the built-in editor. Try phrases like "2-word pairs", "stream word by word", "max 1.5 seconds", "shift 0.5 seconds later", or enable cloud AI for free-form rewriting.';
          setStatus(msg);announce(msg,true);return;
        }
        project.captions=res.cues;
        captionSelection=Math.min(Math.max(0,captionSelection),Math.max(0,project.captions.length-1));
        pushHistory();renderCaptions();updateCaptionPreview();
        const fullMsg=`${res.summary} (Built-in caption editor. Undo is available.)${reasonNote?' '+reasonNote:''}`;
        setStatus(fullMsg);announce(fullMsg);
      }catch(err){
        const msg='Caption edit failed: '+err.message;
        setStatus(msg);announce(msg,true);
      }
    };
    if(!useCloud||!backendConfig()){
      runBuiltIn(!useCloud?'':'Cloud AI is unavailable right now; used built-in rules.');
      return;
    }
    const epoch=mediaEpoch, id=project.id;
    captionRequestBusy=true;
    if(applyBtn)applyBtn.disabled=true;
    if(cancelBtn)cancelBtn.disabled=false;
    aiCaptionAbort=new AbortController();
    setStatus('Editing captions with AI… Your existing captions are unchanged.');
    try{
      const payload={
        cues:project.captions.map(c=>({start:c.start,end:c.end,text:c.text})),
        instruction,
        duration:project.duration||86400,
        language:$('#captionLanguage')?.value||'auto',
      };
      const result=await requestServerJson('/api/captions/edit',payload,{timeoutMs:60000,signal:aiCaptionAbort.signal});
      if(epoch!==mediaEpoch||id!==project.id)return;
      const validated=VoiceCutCaptions.validate(result?.cues,project.duration||86400);
      project.captions=validated;
      captionSelection=Math.min(Math.max(0,captionSelection),Math.max(0,project.captions.length-1));
      pushHistory();renderCaptions();updateCaptionPreview();
      const summary=String(result?.summary||`Updated ${validated.length} captions.`);
      const provider=String(result?.provider||'Cloud AI');
      const fullMsg=`${summary} (Edited by ${provider}. Undo is available.)`;
      setStatus(fullMsg);announce(fullMsg);
    }catch(e){
      if(epoch!==mediaEpoch||id!==project.id)return;
      if(e?.name==='AbortError'||aiCaptionAbort?.signal?.aborted){setStatus('AI caption edit cancelled. Your captions were not changed.');announce('AI caption edit cancelled.');return;}
      const errNote=describeCloudAIError(e);
      runBuiltIn(errNote);
    }finally{
      aiCaptionAbort=null;
      captionRequestBusy=false;
      if(applyBtn)applyBtn.disabled=false;
      if(cancelBtn)cancelBtn.disabled=true;
    }
  }
  function initCaptions() {
    $('#btnGenerateCaptions').addEventListener('click',()=>{$('#btnRetryCaptions').classList.add('hidden');generateCaptions();});
    $('#btnWordByWordCaptions')?.addEventListener('click',()=>{
      if(!project.captions.length && !lastTranscriptWords.length){
        announce('Generate or add captions first before switching to word-by-word timing.',true);
        return;
      }
      const dur=project.duration||Math.max(1,...project.captions.map(c=>Number(c.end)||0));
      let wordCues=[];
      let modeLabel='character-length proportional timing';
      if(lastTranscriptWords.length && typeof VoiceCutCaptions.wordByWordFromTranscript==='function'){
        wordCues=VoiceCutCaptions.wordByWordFromTranscript({words:lastTranscriptWords},dur);
        modeLabel='exact spoken word timestamps';
      }
      if(!wordCues.length && typeof VoiceCutCaptions.wordByWordFromCues==='function'){
        wordCues=VoiceCutCaptions.wordByWordFromCues(project.captions,dur);
        modeLabel='character-length proportional timing';
      }
      if(!wordCues.length){announce('Could not create word-by-word captions from the current text.',true);return;}
      project.captions=wordCues;
      captionSelection=0;
      pushHistory();
      renderCaptions();
      const msg=`Converted to ${wordCues.length} word-by-word captions using ${modeLabel}. Press Undo to revert.`;
      if($('#captionStatus')) $('#captionStatus').textContent=msg;
      announce(msg);
    });
    $('#btnRetryCaptions').addEventListener('click',()=>{$('#btnRetryCaptions').classList.add('hidden');generateCaptions();});
    $('#btnCancelCaptions').addEventListener('click',()=>currentRequest?.abort());
    $('#btnAiEditCaptions')?.addEventListener('click',editCaptionsWithAI);
    $('#btnCancelAiCaptionEdit')?.addEventListener('click',()=>aiCaptionAbort?.abort());
    $('#captionCueSelect').addEventListener('change',e=>{captionSelection=Number(e.target.value);renderCaptions();});
    $('#captionStyle').addEventListener('change',e=>{captionDefaults();project.captionSettings.style=e.target.value;pushHistory();updateCaptionPreview();});
    $('#captionPreview').addEventListener('change',e=>{captionDefaults();project.captionSettings.preview=e.target.checked;pushHistory();updateCaptionPreview();});
    $('#captionBurn').addEventListener('change',e=>{captionDefaults();project.captionSettings.burnIn=e.target.checked;pushHistory();});
    $('#btnReadCaption').addEventListener('click',()=>announce($('#currentCaption').textContent));
    $('#btnAddCaption').addEventListener('click',()=>{
      if(!project.videoFile){announce('Load a video first.',true);return;}
      captionDefaults();
      if(project.captions.length>=2000){announce('Caption limit reached.',true);return;}
      const start=Math.max(0,Math.min(video.currentTime,project.duration-0.1));
      const cue={start,end:Math.min(project.duration,start+3),text:'Edit this caption'};
      project.captions.push(cue);project.captions.sort((a,b)=>a.start-b.start);captionSelection=project.captions.indexOf(cue);pushHistory();renderCaptions();$('#captionText').focus();
    });
    $('#btnSaveCaption').addEventListener('click',()=>{
      try{
        const rawText=$('#captionText').value;
        const normalized=rawText.includes('\n')?rawText:VoiceCutCaptions.wrapCueText(rawText);
        const cue=VoiceCutCaptions.validate([{start:Number($('#captionStart').value),end:Number($('#captionEnd').value),text:normalized}],project.duration)[0];
        if(!project.captions[captionSelection])return;
        project.captions[captionSelection]=cue;project.captions.sort((a,b)=>a.start-b.start);captionSelection=project.captions.indexOf(cue);
        const warnings=VoiceCutCaptions.inspectCues(project.captions);
        const warnText=warnings.length?' Note: '+warnings[0].message:'';
        pushHistory();renderCaptions();announce('Caption changes saved.'+warnText);
      }catch(e){announce(e.message,true);}
    });
    $('#btnDeleteCaption').addEventListener('click',()=>{project.captions.splice(captionSelection,1);pushHistory();renderCaptions();announce('Caption deleted. Undo is available.');});
    $('#btnPrevCaption').addEventListener('click',()=>stepCaption(-1));
    $('#btnNextCaption').addEventListener('click',()=>stepCaption(1));
    $('#btnReadAllCaptions').addEventListener('click',readAllCaptions);
    $('#btnClearCaptions').addEventListener('click',()=>showConfirm('Clear every caption? You can undo.',()=>{project.captions=[];pushHistory();renderCaptions();announce('Captions cleared.');}));
    $('#btnDownloadSRT').addEventListener('click',()=>downloadSubtitles('srt'));
    $('#btnDownloadVTT').addEventListener('click',()=>downloadSubtitles('vtt'));
    video.addEventListener('timeupdate',updateCaptionPreview);video.addEventListener('seeked',updateCaptionPreview);
  }

  // Dialogue Cleanup (Clear Foreground Voice + Background Voice + Door/Clap Suppression)
  let dialogueCompareOriginal = false;
  let dialogueBusy = false;
  function readDialogueSettingsFromUI() {
    return window.VoiceCutDialogueCleanup
      ? window.VoiceCutDialogueCleanup.normalizeSettings({
          dialogueIsolation: Boolean($('#dialogueIsolationToggle')?.checked),
          closeMicMode: Boolean($('#dialogueCloseMicToggle')?.checked),
          backgroundVoiceReduction: Number($('#dialogueBgVoice')?.value || 0),
          transientReduction: Number($('#dialogueTransient')?.value || 0),
          noiseReduction: Number($('#dialogueNoise')?.value || 0),
          foregroundPreservation: Number($('#dialoguePreserve')?.value || 50),
          strength: Number($('#dialogueStrength')?.value || 0),
        })
      : null;
  }
  function syncDialogueUI(raw) {
    if (!window.VoiceCutDialogueCleanup) return;
    const s = window.VoiceCutDialogueCleanup.normalizeSettings(raw);
    const set = (id, v) => { const el = $('#' + id); if (el) el.value = String(v); };
    const txt = (id, v) => { const el = $('#' + id); if (el) el.textContent = String(v); };
    const chk = $('#dialogueIsolationToggle'); if (chk) chk.checked = s.dialogueIsolation;
    const cm = $('#dialogueCloseMicToggle'); if (cm) cm.checked = Boolean(s.closeMicMode);
    set('dialogueBgVoice', s.backgroundVoiceReduction); txt('dialogueBgVoiceVal', s.backgroundVoiceReduction);
    set('dialogueTransient', s.transientReduction); txt('dialogueTransientVal', s.transientReduction);
    set('dialogueNoise', s.noiseReduction); txt('dialogueNoiseVal', s.noiseReduction);
    set('dialoguePreserve', s.foregroundPreservation); txt('dialoguePreserveVal', s.foregroundPreservation);
    set('dialogueStrength', s.strength); txt('dialogueStrengthVal', s.strength);
  }
  function installCleanedOriginalClip(wavFile, duration, settings, statusMsg) {
    const wavUrl = URL.createObjectURL(wavFile);
    project.originalAudio = project.originalAudio || {};
    project.originalAudio.dialogueCleanup = settings;
    project.originalAudio.enhanced = true;
    project.originalAudio.enhancedUsesOriginalVolume = true;
    project.originalAudio.enhancedUsesOriginalFades = true;
    project.originalAudio.enhancedMuted = false;
    for (const oldClip of project.clips.filter(c => c.isEnhancedOriginal)) {
      disposeAudioNodeForClip(oldClip.id);
      if (oldClip.url && String(oldClip.url).startsWith('blob:')) {
        try { URL.revokeObjectURL(oldClip.url); } catch {}
      }
    }
    project.clips = project.clips.filter(c => !c.isEnhancedOriginal);
    const cleanedClip = {
      id: 'enhanced_orig_' + Date.now(),
      type: 'voiceover',
      name: 'Cleaned Dialogue (Original preserved)',
      file: wavFile,
      url: wavUrl,
      duration: Math.max(0.05, Number(duration) || project.duration || 0.05),
      startTime: 0,
      trimStart: 0,
      trimEnd: 0,
      volume: project.originalAudio.volume ?? 100,
      fadeIn: 0,
      fadeOut: 0,
      muted: false,
      noiseReduction: 'off',
      isEnhancedOriginal: true,
      reverb: project.originalAudio.reverb || null,
    };
    project.clips.push(cleanedClip);
    createAudioNodeForClip(cleanedClip);
    dialogueCompareOriginal = false;
    const btnAB = $('#btnToggleDialogueAB');
    if (btnAB) { btnAB.disabled = false; btnAB.textContent = 'Compare: Switching to Original'; }
    pushHistory();
    renderAll();
    const statusEl = $('#dialogueCleanupStatus');
    if (statusEl) statusEl.textContent = statusMsg;
    announce(statusMsg);
  }
  async function runNeuralVoiceSeparation() {
    if (dialogueBusy || isExporting || cleanupBusy) { announce('Wait for the current operation to finish.', true); return; }
    if (!project.videoFile) { announce('Load a video first.', true); return; }
    const statusEl = $('#dialogueCleanupStatus');
    const setStatus = (m) => { if (statusEl) statusEl.textContent = m; };
    const btnSep = $('#btnSeparateVoiceAI');
    dialogueBusy = true;
    if (btnSep) btnSep.disabled = true;
    const epoch = mediaEpoch, id = project.id;
    try {
      setStatus('Preparing audio for neural voice separation…');
      let uploadFile = project.videoFile;
      try { uploadFile = await shrinkAudioFile(project.videoFile, 0, Infinity, 48000); } catch {}
      const blob = await requestServerUpload('/api/isolate?mode=separate', uploadFile, {
        cloud: true,
        consent: 'Upload original audio to separate your close-mic voice from background voices and noise using neural AI (ElevenLabs or free ClearVoice MossFormer2)? Maximum 10 minutes and 100 MB. Temporary files expire within 15 minutes.',
        onProgress: (pct) => {
          setStatus(pct >= 100 ? 'Separating your voice from background voices & noise…' : 'Uploading audio: ' + pct + '%');
        },
      });
      if (epoch !== mediaEpoch || id !== project.id) return;
      if (!(blob instanceof Blob) || blob.size < 44) throw new Error('Neural voice separator returned empty audio.');
      const method = (lastResponseHeaders?.get('X-Processing-Method') || 'Neural Voice Separation').trim();
      const speaker = (lastResponseHeaders?.get('X-Selected-Speaker') || '1').trim();
      const wavFile = new File([blob], 'dialogue-separated.wav', { type: blob.type || 'audio/wav' });
      ensureAudioContext();
      const buf = await wavFile.arrayBuffer();
      const decoded = await audioContext.decodeAudioData(buf.slice(0));
      if (epoch !== mediaEpoch || id !== project.id) return;
      installCleanedOriginalClip(
        wavFile,
        decoded.duration,
        project.originalAudio?.dialogueCleanup || null,
        'Neural voice separation applied via ' + method + ' (speaker ' + speaker + ' selected). Original audio is preserved. Use Compare to switch between original and separated voice.'
      );
    } catch (e) {
      const msg = e?.message === 'SERVICE_UNAVAILABLE'
        ? 'Neural voice separation server is unavailable right now. Try "Clear Foreground Voice" offline for speech clarity. It reduces background sound but does not separate overlapping speakers.'
        : 'Neural voice separation stopped: ' + (e?.message || e);
      setStatus(msg);
      announce(msg, true);
    } finally {
      dialogueBusy = false;
      if (btnSep) btnSep.disabled = false;
    }
  }
  async function runDialogueCleanupProcess() {
    if (dialogueBusy || isExporting || cleanupBusy) { announce('Wait for the current operation to finish.', true); return; }
    if (!project.videoFile) { announce('Load a video first.', true); return; }
    if (!window.VoiceCutDialogueCleanup) { announce('Dialogue cleanup module is unavailable.', true); return; }
    const settings = readDialogueSettingsFromUI();
    if (!settings || !settings.dialogueIsolation || settings.strength <= 0) {
      announce('Turn on Dialogue Isolation or apply the Clear Foreground Voice preset first.', true);
      return;
    }
    const statusEl = $('#dialogueCleanupStatus');
    const setStatus = (m) => { if (statusEl) statusEl.textContent = m; };
    const btnRun = $('#btnRunDialogueCleanup');
    const btnAB = $('#btnToggleDialogueAB');
    dialogueBusy = true;
    if (btnRun) btnRun.disabled = true;
    const epoch = mediaEpoch, id = project.id;
    try {
      setStatus('Decoding original audio safely…');
      ensureAudioContext();
      const rawBuf = await project.videoFile.arrayBuffer();
      const decoded = await audioContext.decodeAudioData(rawBuf.slice(0));
      if (epoch !== mediaEpoch || id !== project.id) return;
      let lastDlgPct = -100;
      const result = await window.VoiceCutDialogueCleanup.processBuffer(
        decoded,
        settings,
        (pct, label) => {
          if (pct === 100 || pct === 0 || pct >= lastDlgPct + 15) {
            lastDlgPct = pct;
            setStatus((label || 'Processing…') + ' (' + pct + '%)');
          }
        },
        (ch, len, sr) => audioContext.createBuffer(ch, len, sr),
        () => epoch !== mediaEpoch || id !== project.id
      );
      if (epoch !== mediaEpoch || id !== project.id) return;
      const wavBlob = audioBufferToWavBlob(result.buffer);
      const wavFile = new File([wavBlob], 'dialogue-cleaned.wav', { type: 'audio/wav' });
      const wavUrl = URL.createObjectURL(wavFile);
      project.originalAudio = project.originalAudio || {};
      project.originalAudio.dialogueCleanup = settings;
      project.originalAudio.enhanced = true;
      project.originalAudio.enhancedUsesOriginalVolume = true;
      project.originalAudio.enhancedUsesOriginalFades = true;
      project.originalAudio.enhancedMuted = false;
      for (const oldClip of project.clips.filter(c => c.isEnhancedOriginal)) {
        disposeAudioNodeForClip(oldClip.id);
        if (oldClip.url && String(oldClip.url).startsWith('blob:')) {
          try { URL.revokeObjectURL(oldClip.url); } catch {}
        }
      }
      project.clips = project.clips.filter(c => !c.isEnhancedOriginal);
      const cleanedClip = {
        id: 'enhanced_orig_' + Date.now(),
        type: 'voiceover',
        name: 'Cleaned Dialogue (Original preserved)',
        file: wavFile,
        url: wavUrl,
        duration: result.buffer.duration,
        startTime: 0,
        trimStart: 0,
        trimEnd: 0,
        volume: project.originalAudio.volume ?? 100,
        fadeIn: 0,
        fadeOut: 0,
        muted: false,
        noiseReduction: 'off',
        isEnhancedOriginal: true,
        reverb: project.originalAudio.reverb || null,
      };
      project.clips.push(cleanedClip);
      createAudioNodeForClip(cleanedClip);
      dialogueCompareOriginal = false;
      if (btnAB) { btnAB.disabled = false; btnAB.textContent = 'Compare: Switching to Original'; }
      pushHistory();
      renderAll();
      const suffix = result.transientsFound === 1 ? '' : 's';
      const msg = 'Dialogue cleanup applied (' + result.transientsFound + ' door-slam or clap impulse' + suffix + ' reduced). Original audio is preserved and untouched. Use Compare to switch between original and cleaned.';
      setStatus(msg); announce(msg);
    } catch (e) {
      const msg = 'Dialogue cleanup failed: ' + (e?.message || e);
      setStatus(msg); announce(msg, true);
    } finally {
      dialogueBusy = false;
      if (btnRun) btnRun.disabled = false;
    }
  }
  function resetDialogueCleanup() {
    if (!project.originalAudio) project.originalAudio = {};
    for (const oldClip of project.clips.filter(c => c.isEnhancedOriginal)) {
      disposeAudioNodeForClip(oldClip.id);
      if (oldClip.url && String(oldClip.url).startsWith('blob:')) {
        try { URL.revokeObjectURL(oldClip.url); } catch {}
      }
    }
    project.clips = project.clips.filter(c => !c.isEnhancedOriginal);
    project.originalAudio.enhanced = false;
    project.originalAudio.dialogueCleanup = window.VoiceCutDialogueCleanup ? { ...window.VoiceCutDialogueCleanup.DEFAULT_SETTINGS } : null;
    dialogueCompareOriginal = false;
    syncDialogueUI(project.originalAudio.dialogueCleanup);
    const btnAB = $('#btnToggleDialogueAB');
    if (btnAB) { btnAB.disabled = true; btnAB.textContent = 'Compare: Original / Cleaned'; }
    pushHistory(); renderAll();
    const msg = 'Dialogue cleanup reset. Original untouched video audio is active.';
    if ($('#dialogueCleanupStatus')) $('#dialogueCleanupStatus').textContent = msg;
    announce(msg);
  }
  function initDialogueCleanup() {
    const pairs = [
      ['dialogueBgVoice', 'dialogueBgVoiceVal'],
      ['dialogueTransient', 'dialogueTransientVal'],
      ['dialogueNoise', 'dialogueNoiseVal'],
      ['dialoguePreserve', 'dialoguePreserveVal'],
      ['dialogueStrength', 'dialogueStrengthVal'],
    ];
    for (const [inputId, valId] of pairs) {
      $('#' + inputId)?.addEventListener('input', (e) => {
        const out = $('#' + valId); if (out) out.textContent = e.target.value;
        project.originalAudio = project.originalAudio || {};
        project.originalAudio.dialogueCleanup = readDialogueSettingsFromUI();
      });
    }
    $('#dialogueIsolationToggle')?.addEventListener('change', () => {
      project.originalAudio = project.originalAudio || {};
      project.originalAudio.dialogueCleanup = readDialogueSettingsFromUI();
    });
    $('#dialogueCloseMicToggle')?.addEventListener('change', () => {
      project.originalAudio = project.originalAudio || {};
      project.originalAudio.dialogueCleanup = readDialogueSettingsFromUI();
    });
    $('#btnPresetClearVoice')?.addEventListener('click', async () => {
      if (!window.VoiceCutDialogueCleanup) return;
      syncDialogueUI(window.VoiceCutDialogueCleanup.CLEAR_FOREGROUND_PRESET);
      project.originalAudio = project.originalAudio || {};
      project.originalAudio.dialogueCleanup = { ...window.VoiceCutDialogueCleanup.CLEAR_FOREGROUND_PRESET };
      announce('Clear Foreground Voice preset loaded.');
      if (project.videoFile) await runDialogueCleanupProcess();
    });
    $('#btnPresetCloseMic')?.addEventListener('click', async () => {
      if (!window.VoiceCutDialogueCleanup?.CLOSE_MIC_PRESET) return;
      syncDialogueUI(window.VoiceCutDialogueCleanup.CLOSE_MIC_PRESET);
      project.originalAudio = project.originalAudio || {};
      project.originalAudio.dialogueCleanup = { ...window.VoiceCutDialogueCleanup.CLOSE_MIC_PRESET };
      announce('Close-Mic Only (5 cm) isolation preset loaded.');
      if (project.videoFile) await runDialogueCleanupProcess();
    });
    $('#btnSeparateVoiceAI')?.addEventListener('click', runNeuralVoiceSeparation);
    $('#btnRunDialogueCleanup')?.addEventListener('click', runDialogueCleanupProcess);
    $('#btnToggleDialogueAB')?.addEventListener('click', () => {
      const cleaned = project.clips.find(c => c.isEnhancedOriginal);
      if (!cleaned) { announce('Process dialogue first to compare original and cleaned audio.', true); return; }
      dialogueCompareOriginal = !dialogueCompareOriginal;
      project.originalAudio.enhanced = !dialogueCompareOriginal;
      cleaned.muted = dialogueCompareOriginal;
      syncAudioPlayback(false);
      const btnAB = $('#btnToggleDialogueAB');
      if (btnAB) btnAB.textContent = dialogueCompareOriginal ? 'Compare: Original active (switch to Cleaned)' : 'Compare: Cleaned active (switch to Original)';
      const msg = dialogueCompareOriginal ? 'Listening to original untouched audio.' : 'Listening to cleaned dialogue audio.';
      if ($('#dialogueCleanupStatus')) $('#dialogueCleanupStatus').textContent = msg;
      announce(msg);
    });
    $('#btnPreviewDialogue')?.addEventListener('click', () => {
      if (!project.videoFile) { announce('Load a video first.', true); return; }
      if (video.paused) { video.play().catch(() => {}); announce('Previewing audio.'); }
      else { video.pause(); announce('Preview paused.'); }
    });
    $('#btnResetDialogueCleanup')?.addEventListener('click', resetDialogueCleanup);
  }

  // Grand Hall Vocal Reverb (original audio + voice-over tracks only; identical IR in preview & export)
  function getReverbTargetId() { return $('#reverbTrackSelect')?.value || 'original'; }
  function getReverbTargetObject(targetId) {
    if (targetId === 'original') {
      project.originalAudio = project.originalAudio || {};
      return project.originalAudio;
    }
    return project.clips.find(c => c.id === targetId && c.type === 'voiceover') || null;
  }
  function refreshReverbTrackList() {
    const sel = $('#reverbTrackSelect');
    if (!sel) return;
    const prev = sel.value || 'original';
    const voClips = project.clips.filter(c => c.type === 'voiceover' && !c.isEnhancedOriginal);
    sel.innerHTML = '<option value="original">Original Video Audio</option>' +
      voClips.map(c => '<option value="' + escapeHTML(c.id) + '">Voice-Over: ' + escapeHTML(c.name) + '</option>').join('');
    if ([...sel.options].some(o => o.value === prev)) sel.value = prev;
    syncReverbUI();
  }
  function readReverbNum(id, fallback) {
    const el = $('#' + id);
    if (!el || el.value === '') return fallback;
    const n = Number(el.value);
    return Number.isFinite(n) ? n : fallback;
  }
  function readReverbSettingsFromUI() {
    if (!window.VoiceCutReverb) return null;
    return window.VoiceCutReverb.normalizeSettings({
      enabled: Boolean($('#reverbEnabled')?.checked),
      decay: readReverbNum('reverbDecay', 4.2),
      preDelayMs: readReverbNum('reverbPreDelay', 42),
      delayMs: readReverbNum('reverbDelayMs', 42),
      delayMix: readReverbNum('reverbDelayMix', 0),
      wet: readReverbNum('reverbWet', 19),
      dry: readReverbNum('reverbDry', 81),
      ducking: readReverbNum('reverbDucking', 60),
      spaceSize: readReverbNum('reverbSpaceSize', 100),
      stereoWidth: readReverbNum('reverbStereoWidth', 100),
      lowCutHz: readReverbNum('reverbLowCut', 160),
      compressorEnabled: Boolean($('#vocalCompEnabled')?.checked),
      compThresholdDb: readReverbNum('vocalCompThreshold', -18),
      compRatio: readReverbNum('vocalCompRatio', 3.5),
      compAttackMs: readReverbNum('vocalCompAttack', 12),
      compReleaseMs: readReverbNum('vocalCompRelease', 160),
      compMakeupDb: readReverbNum('vocalCompMakeup', 2.5),
      deEsserEnabled: Boolean($('#vocalDeEsserEnabled')?.checked),
      deEsserFreqHz: readReverbNum('vocalDeEsserFreq', 6800),
      deEsserAmount: readReverbNum('vocalDeEsserAmount', 48),
    });
  }
  function syncReverbUI() {
    if (!window.VoiceCutReverb) return;
    const target = getReverbTargetObject(getReverbTargetId());
    const s = window.VoiceCutReverb.normalizeSettings(target?.reverb || null);
    const chk = $('#reverbEnabled'); if (chk) chk.checked = s.enabled;
    const set = (id, v) => { const el = $('#' + id); if (el) el.value = String(v); };
    const txt = (id, v) => { const el = $('#' + id); if (el && el.textContent !== String(v)) el.textContent = String(v); };
    set('reverbHallAmount', s.wet); set('reverbHallAmountNumber', s.wet); txt('reverbHallAmountVal', s.wet);
    set('reverbDecay', s.decay); txt('reverbDecayVal', s.decay);
    set('reverbPreDelay', s.preDelayMs); set('reverbPreDelayNumber', s.preDelayMs); txt('reverbPreDelayVal', s.preDelayMs);
    set('reverbDelayMs', s.delayMs); set('reverbDelayMsNumber', s.delayMs); txt('reverbDelayMsVal', s.delayMs);
    set('reverbDelayMix', s.delayMix); set('reverbDelayMixNumber', s.delayMix); txt('reverbDelayMixVal', s.delayMix);
    set('reverbWet', s.wet); set('reverbWetNumber', s.wet); txt('reverbWetVal', s.wet);
    set('reverbDry', s.dry); set('reverbDryNumber', s.dry); txt('reverbDryVal', s.dry);
    set('reverbDucking', s.ducking); set('reverbDuckingNumber', s.ducking); txt('reverbDuckingVal', s.ducking);
    set('reverbSpaceSize', s.spaceSize); txt('reverbSpaceSizeVal', s.spaceSize);
    set('reverbStereoWidth', s.stereoWidth); txt('reverbStereoWidthVal', s.stereoWidth);
    set('reverbLowCut', s.lowCutHz); txt('reverbLowCutVal', s.lowCutHz);
    const compChk = $('#vocalCompEnabled'); if (compChk) compChk.checked = s.compressorEnabled;
    set('vocalCompThreshold', s.compThresholdDb); set('vocalCompThresholdNumber', s.compThresholdDb); txt('vocalCompThresholdVal', s.compThresholdDb);
    set('vocalCompRatio', s.compRatio); set('vocalCompRatioNumber', s.compRatio); txt('vocalCompRatioVal', s.compRatio);
    set('vocalCompAttack', s.compAttackMs); txt('vocalCompAttackVal', s.compAttackMs);
    set('vocalCompRelease', s.compReleaseMs); txt('vocalCompReleaseVal', s.compReleaseMs);
    set('vocalCompMakeup', s.compMakeupDb); txt('vocalCompMakeupVal', s.compMakeupDb);
    const deChk = $('#vocalDeEsserEnabled'); if (deChk) deChk.checked = s.deEsserEnabled;
    set('vocalDeEsserFreq', s.deEsserFreqHz); set('vocalDeEsserFreqNumber', s.deEsserFreqHz); txt('vocalDeEsserFreqVal', s.deEsserFreqHz);
    set('vocalDeEsserAmount', s.deEsserAmount); set('vocalDeEsserAmountNumber', s.deEsserAmount); txt('vocalDeEsserAmountVal', s.deEsserAmount);
    const st = $('#reverbStatus');
    const parts = [];
    if (s.compressorEnabled) parts.push('Compressor (' + s.compThresholdDb + ' dB, ' + s.compRatio + ':1, +' + s.compMakeupDb + ' dB)');
    if (s.deEsserEnabled) parts.push('De-Esser (' + s.deEsserFreqHz + ' Hz, ' + s.deEsserAmount + '%)');
    if (s.enabled) parts.push('Large Hall (' + s.wet + '% wet / ' + s.dry + '% dry, pre-delay ' + s.preDelayMs + 'ms, delay ' + s.delayMs + 'ms/' + s.delayMix + '%, decay ' + s.decay + 's, size ' + s.spaceSize + '%, width ' + s.stereoWidth + '%, low-cut ' + s.lowCutHz + ' Hz, ducking ' + s.ducking + '%)');
    const nextText = parts.length ? 'Vocal chain active: ' + parts.join(' → ') + '.' : 'Vocal chain is off for the selected track.';
    if (st && st.textContent !== nextText) st.textContent = nextText;
  }
  function updateClipReverbNodeInPlace(clip, immediate) {
    if (!clip || !window.VoiceCutReverb) return false;
    const entry = audioNodes.get(clip.id);
    if (entry?.reverb) {
      entry.reverb.update(clip.reverb, { immediate });
      entry.reverb.setPlaying(!entry.element.paused);
      return true;
    }
    return false;
  }
  function applyReverbSettingsToTarget(targetId, nextSettings, recordHistory = true) {
    const obj = getReverbTargetObject(targetId);
    if (!obj || !window.VoiceCutReverb) return;
    obj.reverb = window.VoiceCutReverb.normalizeSettings(nextSettings);
    const immediate = recordHistory === true;
    if (targetId === 'original') {
      // Ensure the Web Audio ConvolverNode graph is wired immediately during live preview!
      if (obj.reverb.enabled || originalSource) {
        try { ensureOriginalGraph(); } catch (e) {}
      } else if (obj.reverb.compressorEnabled || obj.reverb.deEsserEnabled) {
        try { ensureOriginalGraph(); } catch (e) {}
      }
      applyOriginalNR({ immediate });
      const enhanced = project.clips.find(c => c.isEnhancedOriginal);
      if (enhanced) {
        enhanced.reverb = obj.reverb;
        if (!updateClipReverbNodeInPlace(enhanced, immediate)) {
          createAudioNodeForClip(enhanced);
        }
      }
    } else {
      if (!updateClipReverbNodeInPlace(obj, immediate)) {
        createAudioNodeForClip(obj);
      }
    }
    if (recordHistory) {
      syncReverbUI();
      pushHistory();
    }
  }
  function initVocalReverb() {
    refreshReverbTrackList();
    $('#reverbTrackSelect')?.addEventListener('change', syncReverbUI);

    // Master Hall Reverb slider & exact numeric box (0%..100%, auto-enables when > 0)
    const applyHallAmount = (rawVal, recordHistory) => {
      const pct = Math.max(0, Math.min(100, Math.round(Number(rawVal) || 0)));
      const wetEl = $('#reverbWet'); if (wetEl) wetEl.value = String(pct);
      const wetNum = $('#reverbWetNumber'); if (wetNum) wetNum.value = String(pct);
      const hallEl = $('#reverbHallAmount'); if (hallEl) hallEl.value = String(pct);
      const hallNum = $('#reverbHallAmountNumber'); if (hallNum) hallNum.value = String(pct);
      const chk = $('#reverbEnabled'); if (chk && pct > 0) chk.checked = true;
      const cur = readReverbSettingsFromUI();
      if (cur) {
        cur.wet = pct;
        if (pct > 0) cur.enabled = true;
        applyReverbSettingsToTarget(getReverbTargetId(), cur, recordHistory);
      }
    };
    $('#reverbHallAmount')?.addEventListener('input', (e) => applyHallAmount(e.target.value, false));
    $('#reverbHallAmount')?.addEventListener('change', (e) => { applyHallAmount(e.target.value, true); announce('Hall Reverb set to ' + e.target.value + ' percent.'); });
    $('#reverbHallAmountNumber')?.addEventListener('change', (e) => { applyHallAmount(e.target.value, true); announce('Hall Reverb set to ' + e.target.value + ' percent.'); });

    // Paired slider + exact number box controls
    const paired = [
      ['reverbPreDelay', 'reverbPreDelayNumber', 'reverbPreDelayVal'],
      ['reverbDelayMs', 'reverbDelayMsNumber', 'reverbDelayMsVal'],
      ['reverbDelayMix', 'reverbDelayMixNumber', 'reverbDelayMixVal'],
      ['reverbWet', 'reverbWetNumber', 'reverbWetVal'],
      ['reverbDry', 'reverbDryNumber', 'reverbDryVal'],
      ['reverbDucking', 'reverbDuckingNumber', 'reverbDuckingVal'],
      ['vocalCompThreshold', 'vocalCompThresholdNumber', 'vocalCompThresholdVal'],
      ['vocalCompRatio', 'vocalCompRatioNumber', 'vocalCompRatioVal'],
      ['vocalDeEsserFreq', 'vocalDeEsserFreqNumber', 'vocalDeEsserFreqVal'],
      ['vocalDeEsserAmount', 'vocalDeEsserAmountNumber', 'vocalDeEsserAmountVal'],
    ];
    for (const [sliderId, numId, valId] of paired) {
      $('#' + sliderId)?.addEventListener('input', (e) => {
        const nEl = $('#' + numId); if (nEl) nEl.value = e.target.value;
        const out = $('#' + valId); if (out) out.textContent = e.target.value;
        if (sliderId === 'reverbWet') {
          const hEl = $('#reverbHallAmount'); if (hEl) hEl.value = e.target.value;
          const hNum = $('#reverbHallAmountNumber'); if (hNum) hNum.value = e.target.value;
          const hVal = $('#reverbHallAmountVal'); if (hVal) hVal.textContent = e.target.value;
        }
        applyReverbSettingsToTarget(getReverbTargetId(), readReverbSettingsFromUI(), false);
      });
      $('#' + sliderId)?.addEventListener('change', () => {
        applyReverbSettingsToTarget(getReverbTargetId(), readReverbSettingsFromUI(), true);
      });
      $('#' + numId)?.addEventListener('change', (e) => {
        const sEl = $('#' + sliderId); if (sEl) sEl.value = e.target.value;
        const out = $('#' + valId); if (out) out.textContent = e.target.value;
        applyReverbSettingsToTarget(getReverbTargetId(), readReverbSettingsFromUI(), true);
      });
    }

    const singles = [
      ['reverbDecay', 'reverbDecayVal'],
      ['reverbSpaceSize', 'reverbSpaceSizeVal'],
      ['reverbStereoWidth', 'reverbStereoWidthVal'],
      ['reverbLowCut', 'reverbLowCutVal'],
      ['vocalCompAttack', 'vocalCompAttackVal'],
      ['vocalCompRelease', 'vocalCompReleaseVal'],
      ['vocalCompMakeup', 'vocalCompMakeupVal'],
    ];
    for (const [inputId, valId] of singles) {
      $('#' + inputId)?.addEventListener('input', (e) => {
        const out = $('#' + valId); if (out) out.textContent = e.target.value;
        applyReverbSettingsToTarget(getReverbTargetId(), readReverbSettingsFromUI(), false);
      });
      $('#' + inputId)?.addEventListener('change', () => {
        applyReverbSettingsToTarget(getReverbTargetId(), readReverbSettingsFromUI(), true);
      });
    }

    $('#reverbEnabled')?.addEventListener('change', () => {
      applyReverbSettingsToTarget(getReverbTargetId(), readReverbSettingsFromUI(), true);
      const enabled = Boolean($('#reverbEnabled')?.checked);
      announce('Large Hall Reverb ' + (enabled ? 'enabled' : 'disabled') + ' for ' + (getReverbTargetId() === 'original' ? 'original video audio' : 'selected voice-over') + '.');
    });
    $('#vocalCompEnabled')?.addEventListener('change', () => {
      applyReverbSettingsToTarget(getReverbTargetId(), readReverbSettingsFromUI(), true);
      announce('Vocal Compressor ' + ($('#vocalCompEnabled')?.checked ? 'enabled' : 'disabled') + '.');
    });
    $('#vocalDeEsserEnabled')?.addEventListener('change', () => {
      applyReverbSettingsToTarget(getReverbTargetId(), readReverbSettingsFromUI(), true);
      announce('Vocal De-Esser ' + ($('#vocalDeEsserEnabled')?.checked ? 'enabled' : 'disabled') + '.');
    });
    $('#btnPresetVocalFront')?.addEventListener('click', () => {
      if (!window.VoiceCutReverb) return;
      applyReverbSettingsToTarget(getReverbTargetId(), { ...window.VoiceCutReverb.VOCAL_FRONT_HALL_PRESET }, true);
      announce('Applied Voice First plus Hall Behind preset: Compressor, De-Esser, dry voice 100%, 65ms delay, 55ms pre-delay, 75% hall tail with 72% vocal ducking.');
    });
    $('#btnPresetGrandHall')?.addEventListener('click', () => {
      if (!window.VoiceCutReverb) return;
      applyReverbSettingsToTarget(getReverbTargetId(), { ...(window.VoiceCutReverb.GRAND_HALL_VOCAL_CHAIN || window.VoiceCutReverb.GRAND_HALL_PRESET) }, true);
      announce('Applied Grand Hall Vocal preset: Compressor (-18 dB, 3.5:1), De-Esser (6800 Hz, 48%), 40ms pre-delay, 4.8s Large Hall Reverb (25% wet, 75% dry, 160 Hz low-cut).');
    });
    $('#btnPresetRichHall')?.addEventListener('click', () => {
      if (!window.VoiceCutReverb) return;
      applyReverbSettingsToTarget(getReverbTargetId(), {
        ...window.VoiceCutReverb.GRAND_HALL_PRESET,
        wet: 50, dry: 75, preDelayMs: 42, delayMs: 42, delayMix: 10, decay: 4.5, spaceSize: 100, stereoWidth: 100,
      }, true);
      announce('Applied Rich Hall preset (50% hall reverb, 42ms pre-delay, 42ms delay).');
    });
    $('#btnPresetHall98')?.addEventListener('click', () => {
      if (!window.VoiceCutReverb) return;
      applyReverbSettingsToTarget(getReverbTargetId(), { ...window.VoiceCutReverb.HALL_REVERB_98_PRESET }, true);
      announce('Applied Hall Reverb 98% preset (voice 100% upfront, 98% hall behind, 42ms pre-delay and delay, 70% vocal ducking).');
    });
    $('#btnPresetHall100')?.addEventListener('click', () => {
      if (!window.VoiceCutReverb) return;
      applyReverbSettingsToTarget(getReverbTargetId(), { ...window.VoiceCutReverb.HALL_REVERB_100_PRESET }, true);
      announce('Applied Full Hall Reverb 100% preset (voice 100% upfront, 100% hall behind, 42ms pre-delay and delay, 75% vocal ducking).');
    });
    $('#btnPreviewReverb')?.addEventListener('click', async () => {
      const targetId = getReverbTargetId();
      if (targetId === 'original' && !project.videoFile) { announce('Load a video first.', true); return; }
      try {
        const ctx = ensureAudioContext();
        if (ctx.state === 'suspended') await ctx.resume();
        if (targetId === 'original') {
          ensureOriginalGraph();
          applyOriginalNR();
        } else {
          const voClip = getReverbTargetObject(targetId);
          if (voClip && !audioNodes.get(voClip.id)) createAudioNodeForClip(voClip);
        }
      } catch (e) {}
      if (video.paused) {
        try { await video.play(); syncAudioPlayback(); announce('Previewing Hall Reverb live.'); }
        catch { announce('Press Play to preview Hall Reverb.', true); }
      } else {
        video.pause();
        announce('Preview paused.');
      }
    });
    $('#btnResetReverb')?.addEventListener('click', () => {
      if (!window.VoiceCutReverb) return;
      applyReverbSettingsToTarget(getReverbTargetId(), { ...window.VoiceCutReverb.DEFAULT_SETTINGS }, true);
      announce('Vocal reverb reset to off.');
    });
  }

  // AI Video Editor Chat (natural-language / spoken commands across the whole editor)
  let editorChatAbort = null;
  // --- Timed Text Overlays (Live Preview + Export Burn-In) ---
  let lastOverlayRenderSig = '';
  function updateTextOverlayPreview() {
    const layer = $('#textOverlayLayer');
    if (!layer) return;
    if (!window.VoiceCutTextOverlays || !Array.isArray(project.textOverlays) || !project.textOverlays.length) {
      if (lastOverlayRenderSig !== '') {
        layer.innerHTML = '';
        lastOverlayRenderSig = '';
      }
      return;
    }
    const active = VoiceCutTextOverlays.activeAt(project.textOverlays, video?.currentTime || 0);
    const sig = active.map(o => o.id + ':' + o.text + ':' + o.position + ':' + o.style + ':' + o.fontScale).join('|');
    if (sig === lastOverlayRenderSig) return;
    lastOverlayRenderSig = sig;
    layer.innerHTML = '';
    for (const ov of active) {
      const div = document.createElement('div');
      div.className = 'text-overlay-item pos-' + ov.position + ' style-' + ov.style;
      div.textContent = ov.text;
      if (ov.fontScale && ov.fontScale !== 1) div.style.fontSize = 'calc(clamp(14px, 2.8vw, 28px) * ' + ov.fontScale + ')';
      if (ov.color && ov.color !== '#ffffff') div.style.color = ov.color;
      layer.appendChild(div);
    }
  }
  function renderTextOverlayList() {
    const listEl = $('#textOverlayList');
    const statusEl = $('#textOverlayStatus');
    const items = Array.isArray(project.textOverlays) ? project.textOverlays : [];
    if (listEl) {
      listEl.innerHTML = '';
      items.forEach((ov, idx) => {
        const li = document.createElement('li');
        li.className = 'text-overlay-row';
        const info = document.createElement('span');
        info.textContent = (idx + 1) + '. "' + ov.text.replace(/\n/g, ' ') + '" (' + ov.start.toFixed(1) + 's - ' + ov.end.toFixed(1) + 's, ' + ov.position + ', ' + ov.style + ')';
        const actionsWrap = document.createElement('span');
        actionsWrap.className = 'flex gap-8';
        const jumpBtn = document.createElement('button');
        jumpBtn.textContent = 'Jump';
        jumpBtn.addEventListener('click', () => {
          if (video) video.currentTime = ov.start;
          updateTextOverlayPreview();
          announce('Moved playhead to ' + ov.start.toFixed(1) + ' seconds.');
        });
        const delBtn = document.createElement('button');
        delBtn.textContent = 'Delete';
        delBtn.addEventListener('click', () => {
          project.textOverlays = project.textOverlays.filter(x => x.id !== ov.id);
          pushHistory();
          lastOverlayRenderSig = '__dirty__';
          updateTextOverlayPreview();
          renderTextOverlayList();
          announce('Deleted text overlay.');
        });
        actionsWrap.appendChild(jumpBtn);
        actionsWrap.appendChild(delBtn);
        li.appendChild(info);
        li.appendChild(actionsWrap);
        listEl.appendChild(li);
      });
    }
    if (statusEl) {
      const msg = items.length ? items.length + ' timed text overlay' + (items.length === 1 ? '' : 's') + ' active on timeline.' : 'No text overlays added yet.';
      if (statusEl.textContent !== msg) statusEl.textContent = msg;
    }
    updateTextOverlayPreview();
  }
  function addProjectTextOverlay(spec) {
    if (!window.VoiceCutTextOverlays) return null;
    project.textOverlays = Array.isArray(project.textOverlays) ? project.textOverlays : [];
    const maxDur = project.duration > 0 ? project.duration : 86400;
    const res = VoiceCutTextOverlays.addOverlay(project.textOverlays, spec, maxDur);
    if (!res.added) return null;
    project.textOverlays = res.list;
    lastOverlayRenderSig = '__dirty__';
    renderTextOverlayList();
    return res.added;
  }
  function initTextOverlays() {
    $('#btnAddTextOverlay')?.addEventListener('click', () => {
      const text = String($('#overlayTextInput')?.value || '').trim();
      if (!text) { announce('Enter text for the overlay first.', true); $('#overlayTextInput')?.focus(); return; }
      const start = Number($('#overlayStartInput')?.value || 0);
      const end = Number($('#overlayEndInput')?.value || start + 4);
      const position = $('#overlayPositionSelect')?.value || 'top';
      const style = $('#overlayStyleSelect')?.value || 'title';
      const added = addProjectTextOverlay({ text, start, end, position, style });
      if (!added) { announce('End time must be after start time.', true); return; }
      pushHistory();
      if ($('#overlayTextInput')) $('#overlayTextInput').value = '';
      announce('Added text overlay "' + added.text + '" from ' + added.start.toFixed(1) + ' to ' + added.end.toFixed(1) + ' seconds.');
    });
    $('#btnClearTextOverlays')?.addEventListener('click', () => {
      if (!project.textOverlays?.length) { announce('No text overlays to clear.'); return; }
      project.textOverlays = [];
      pushHistory();
      lastOverlayRenderSig = '__dirty__';
      renderTextOverlayList();
      announce('Cleared all text overlays.');
    });
    renderTextOverlayList();
  }

  // --- Multi-Agent AI Video Editor Orchestrator ---
  let editorAgentBusy = false;
  let agentFeedMsgCounter = 0;
  let agentAttachments = [];
  let agentAttachmentSeq = 0;

  function formatAttachBytes(bytes) {
    const b = Math.max(0, Number(bytes) || 0);
    if (b >= 1024 * 1024) return (b / (1024 * 1024)).toFixed(1) + ' MB';
    if (b >= 1024) return Math.round(b / 1024) + ' KB';
    return b + ' B';
  }

  function effectiveAttachmentRole(att) {
    if (!att) return 'music';
    if (att.role && att.role !== 'auto') return att.role;
    return window.VoiceCutEditorAgents?.inferAttachmentRole
      ? VoiceCutEditorAgents.inferAttachmentRole(att.file || { name: att.name, type: att.mime })
      : 'music';
  }

  function renderAgentAttachments() {
    const listEl = $('#agentAttachmentList');
    if (!listEl) return;
    listEl.innerHTML = '';
    for (const att of agentAttachments) {
      const li = document.createElement('li');
      li.className = 'agent-attachment-chip';
      const meta = document.createElement('span');
      meta.className = 'agent-attachment-meta';
      const detected = effectiveAttachmentRole(att);
      meta.textContent = att.name + ' (' + formatAttachBytes(att.size) + ', ' + detected.toUpperCase() + ')';
      const sel = document.createElement('select');
      sel.setAttribute('aria-label', 'File role for ' + att.name);
      const roles = [
        ['auto', 'Auto (' + detected + ')'],
        ['video', 'Video'],
        ['music', 'Music'],
        ['sfx', 'Sound Effect (SFX)'],
        ['voiceover', 'Voice-Over'],
        ['image', 'Image'],
      ];
      for (const [val, label] of roles) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = label;
        if (att.role === val) opt.selected = true;
        sel.appendChild(opt);
      }
      sel.addEventListener('change', () => {
        att.role = sel.value;
        renderAgentAttachments();
      });
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.textContent = 'Remove';
      removeBtn.setAttribute('aria-label', 'Remove attached file ' + att.name);
      removeBtn.addEventListener('click', () => {
        agentAttachments = agentAttachments.filter(x => x.id !== att.id);
        renderAgentAttachments();
        announce('Removed attachment ' + att.name + '.');
      });
      li.appendChild(meta);
      li.appendChild(sel);
      li.appendChild(removeBtn);
      listEl.appendChild(li);
    }
  }

  function addAgentAttachments(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    for (const file of files) {
      const role = 'auto';
      agentAttachments.push({
        id: 'att_' + (++agentAttachmentSeq) + '_' + Date.now(),
        file,
        name: file.name || 'attachment',
        size: file.size || 0,
        mime: file.type || '',
        role,
      });
    }
    renderAgentAttachments();
    announce('Attached ' + files.length + ' file' + (files.length === 1 ? '' : 's') + ' for the AI editing team.');
  }

  function findAgentAttachment(act) {
    if (!agentAttachments.length) return null;
    if (act.attachmentId) {
      const exact = agentAttachments.find(a => a.id === act.attachmentId);
      if (exact) return exact;
    }
    if (act.name) {
      const lowerName = String(act.name).toLowerCase();
      const byName = agentAttachments.find(a => a.name.toLowerCase() === lowerName);
      if (byName) return byName;
    }
    if (act.type === 'useAttachedVideo') return agentAttachments.find(a => effectiveAttachmentRole(a) === 'video') || null;
    if (act.type === 'useAttachedImage') return agentAttachments.find(a => effectiveAttachmentRole(a) === 'image') || null;
    if (act.type === 'useAttachedAudio') {
      const want = String(act.target || '').toLowerCase();
      return agentAttachments.find(a => effectiveAttachmentRole(a) === want) || agentAttachments.find(a => ['music', 'sfx', 'voiceover', 'audio'].includes(effectiveAttachmentRole(a))) || null;
    }
    return null;
  }

  function renderAgentTeamStrip() {
    const strip = $('#agentTeamStrip');
    if (!strip || !window.VoiceCutEditorAgents) return;
    strip.innerHTML = '';
    for (const meta of Object.values(VoiceCutEditorAgents.AGENTS)) {
      const chip = document.createElement('span');
      chip.className = 'agent-chip';
      chip.setAttribute('role', 'listitem');
      chip.title = meta.role;
      const code = document.createElement('span');
      code.className = 'agent-code';
      code.textContent = meta.badge;
      const name = document.createElement('span');
      name.textContent = meta.name;
      chip.appendChild(code);
      chip.appendChild(name);
      strip.appendChild(chip);
    }
  }

  function renderAgentPresets(queryText) {
    const grid = $('#agentPresetGrid');
    if (!grid || !window.VoiceCutEditorAgents) return;
    const filterQ = String(queryText ?? $('#agentPresetFilter')?.value ?? $('#editorChatInput')?.value ?? '').trim();
    const presets = filterQ ? VoiceCutEditorAgents.suggestPresetsForPrompt(filterQ, 8) : VoiceCutEditorAgents.PRESETS;
    grid.innerHTML = '';
    for (const preset of presets) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'agent-preset-btn';
      btn.setAttribute('aria-label', preset.title + '. ' + preset.description);
      const title = document.createElement('strong');
      title.textContent = preset.title + ' (' + preset.category + ')';
      const desc = document.createElement('span');
      desc.textContent = preset.description;
      btn.appendChild(title);
      btn.appendChild(desc);
      btn.addEventListener('click', () => {
        const box = $('#editorChatInput');
        if (box) { box.value = preset.prompt; box.focus(); }
        announce('Loaded preset: ' + preset.title + '. Press Send to AI Team to run it.');
      });
      grid.appendChild(btn);
    }
  }

  function appendAgentMessage({ role = 'orchestrator', badge = 'DIR', name = 'Director Orchestrator', state = 'done', text = '', mediaUrl = '', mediaName = '', attachments = null }) {
    const feed = $('#editorAgentFeed');
    if (!feed) return null;
    const msgEl = document.createElement('article');
    msgEl.className = 'agent-msg role-' + role + ' state-' + state;
    msgEl.id = 'agent_msg_' + (++agentFeedMsgCounter);
    const head = document.createElement('div');
    head.className = 'agent-msg-head';
    const badgeEl = document.createElement('span');
    badgeEl.className = 'agent-code';
    badgeEl.textContent = badge;
    const nameEl = document.createElement('span');
    nameEl.textContent = name;
    const stateEl = document.createElement('span');
    stateEl.className = 'agent-msg-state';
    stateEl.textContent = state === 'working' ? 'Working…' : state === 'needs-setup' ? 'Needs Setup' : state === 'error' ? 'Failed' : state === 'queued' ? 'Queued' : state === 'user' ? 'You' : 'Done';
    head.appendChild(badgeEl);
    head.appendChild(nameEl);
    head.appendChild(stateEl);
    const body = document.createElement('p');
    body.className = 'agent-msg-body';
    body.textContent = text;
    msgEl.appendChild(head);
    msgEl.appendChild(body);
    if (Array.isArray(attachments) && attachments.length) {
      const attWrap = document.createElement('div');
      attWrap.className = 'agent-msg-attachments';
      for (const a of attachments) {
        const pill = document.createElement('span');
        pill.className = 'agent-msg-att-pill';
        pill.textContent = a.role.toUpperCase() + ': ' + a.name;
        attWrap.appendChild(pill);
      }
      msgEl.appendChild(attWrap);
    }
    if (mediaUrl) {
      const media = document.createElement('div');
      media.className = 'agent-msg-media';
      if (/.(png|jpe?g|webp)$/i.test(mediaName) || mediaUrl.startsWith('blob:')) {
        const img = document.createElement('img');
        img.src = mediaUrl;
        img.alt = mediaName || 'Generated image';
        media.appendChild(img);
      }
      const dl = document.createElement('a');
      dl.href = mediaUrl;
      dl.download = mediaName || 'generated-asset';
      dl.textContent = 'Download ' + (mediaName || 'asset');
      dl.style.display = 'inline-block';
      dl.style.marginTop = '6px';
      media.appendChild(dl);
      msgEl.appendChild(media);
    }
    feed.appendChild(msgEl);
    feed.scrollTop = feed.scrollHeight;
    return {
      el: msgEl,
      update(nextState, nextText, extraMedia) {
        if (nextState) {
          msgEl.className = 'agent-msg role-' + role + ' state-' + nextState;
          stateEl.textContent = nextState === 'working' ? 'Working…' : nextState === 'needs-setup' ? 'Needs Setup' : nextState === 'error' ? 'Failed' : nextState === 'queued' ? 'Queued' : 'Done';
        }
        if (typeof nextText === 'string') body.textContent = nextText;
        if (extraMedia?.url) {
          const media = document.createElement('div');
          media.className = 'agent-msg-media';
          if (extraMedia.kind === 'image') {
            const img = document.createElement('img');
            img.src = extraMedia.url;
            img.alt = extraMedia.label || 'Generated image';
            media.appendChild(img);
          }
          const dl = document.createElement('a');
          dl.href = extraMedia.url;
          dl.download = extraMedia.filename || 'generated-asset';
          dl.textContent = 'Download ' + (extraMedia.filename || 'asset');
          dl.style.display = 'inline-block';
          dl.style.marginTop = '6px';
          media.appendChild(dl);
          if (extraMedia.studioImageFile) {
            const studioBtn = document.createElement('button');
            studioBtn.type = 'button';
            studioBtn.className = 'agent-studio-btn';
            studioBtn.textContent = 'Open in Image-to-Video Studio';
            studioBtn.addEventListener('click', () => {
              const dt = typeof DataTransfer !== 'undefined' ? new DataTransfer() : null;
              const imgInput = $('#studioImageInput');
              if (dt && imgInput) {
                dt.items.add(extraMedia.studioImageFile);
                imgInput.files = dt.files;
                imgInput.dispatchEvent(new Event('change', { bubbles: true }));
              }
              $('#navStudio')?.click();
              $('#studioModeImageBtn')?.click();
              announce('Opened attached image in Image-to-Video Studio.');
            });
            media.appendChild(studioBtn);
          }
          msgEl.appendChild(media);
        }
        feed.scrollTop = feed.scrollHeight;
      }
    };
  }

  async function executeSingleAgentAction(act, signal) {
    if (!act || !act.type) return { note: '', state: 'done' };
    if (act.type === 'useAttachedVideo') {
      const att = findAgentAttachment(act);
      if (!att && project.videoFile) return { note: 'Using the video already open in your project.', state: 'done' };
      if (!att) return { note: 'Open or reconnect a project video, or attach a new one.', state: 'needs-setup' };
      if (project.videoFile && !confirm('Replace the current video with this attachment?')) return { note: 'Current video unchanged.', state: 'needs-setup' };
      await loadVideoFile(att.file);
      return { note: 'Loaded attached video "' + att.name + '" into the editor timeline.', state: 'done' };
    }
    if (act.type === 'useAttachedAudio') {
      const att = findAgentAttachment(act);
      if (!att) return { note: 'No attached audio file was found. Click Attach Files and choose music, sound effect, or voice-over audio.', state: 'needs-setup' };
      const rawTarget = String(act.target || effectiveAttachmentRole(att) || 'music').toLowerCase();
      const target = ['music', 'sfx', 'voiceover'].includes(rawTarget) ? rawTarget : 'music';
      const startAt = Number.isFinite(Number(act.start)) ? Math.max(0, Number(act.start)) : (video?.currentTime || 0);
      await addAudioFile(att.file, target, startAt);
      return { note: 'Added attached ' + target + ' "' + att.name + '" to your timeline at ' + startAt.toFixed(1) + 's.', state: 'done' };
    }
    if (act.type === 'useAttachedImage') {
      const att = findAgentAttachment(act);
      if (!att) return { note: 'No attached image file was found.', state: 'needs-setup' };
      const url = URL.createObjectURL(att.file);
      return {
        note: 'Ready to use attached image "' + att.name + '". Download it below or open it in Image-to-Video Studio to turn it into a video clip.',
        state: 'done',
        media: { kind: 'image', url, filename: att.name, label: att.name, studioImageFile: att.file },
      };
    }
    if (act.type === 'cutRange') {
      const s = Number(act.start), e = Number(act.end);
      if (!project.videoFile) return { note: 'Load a video first to cut from ' + s.toFixed(1) + 's to ' + e.toFixed(1) + 's.', state: 'needs-setup' };
      if (!(Number.isFinite(s) && Number.isFinite(e) && e > s)) return { note: 'Cut range was invalid.', state: 'error' };
      const nextSegs = VoiceCutCore.deleteRange(project, s, e);
      project.segments = nextSegs.map((seg, idx) => ({ id: 'seg_' + Date.now() + '_' + idx, start: seg.start, end: seg.end }));
      return { note: 'Cut video from ' + s.toFixed(1) + 's to ' + e.toFixed(1) + 's.', state: 'done' };
    }
    if (act.type === 'setVolume') {
      const pct = Math.max(0, Math.min(100, Number(act.volume)));
      if (act.target === 'original') {
        setOriginalTrackVolume(pct);
        return { note: 'Set original video audio volume to ' + pct + '%.', state: 'done' };
      }
      let touched = 0;
      for (const clip of project.clips) {
        if (clip.type === act.target && !clip.isEnhancedOriginal) {
          clip.volume = pct;
          const n = audioNodes.get(clip.id);
          if (n) n.gain.gain.value = clip.muted ? 0 : pct / 100;
          touched++;
        }
      }
      return {
        note: touched ? ('Set ' + act.target + ' volume to ' + pct + '% across ' + touched + ' track' + (touched === 1 ? '' : 's') + '.') : ('No ' + act.target + ' tracks are loaded yet (remembered preference not saved until a track is added).'),
        state: touched ? 'done' : 'needs-setup',
      };
    }
    if (act.type === 'setMute') {
      const muted = Boolean(act.muted);
      if (act.target === 'original') {
        project.originalAudio = project.originalAudio || {};
        project.originalAudio.muted = muted;
        if (video) video.muted = muted;
        return { note: (muted ? 'Muted' : 'Unmuted') + ' original video audio.', state: 'done' };
      }
      let touched = 0;
      for (const clip of project.clips) {
        if (clip.type === act.target && !clip.isEnhancedOriginal) {
          clip.muted = muted;
          const n = audioNodes.get(clip.id);
          if (n) n.gain.gain.value = muted ? 0 : clip.volume / 100;
          touched++;
        }
      }
      return { note: touched ? ((muted ? 'Muted ' : 'Unmuted ') + act.target + ' (' + touched + ' track' + (touched === 1 ? '' : 's') + ').') : ('No ' + act.target + ' tracks loaded yet.'), state: touched ? 'done' : 'needs-setup' };
    }
    if (act.type === 'setSpeed') {
      const sp = Math.max(0.25, Math.min(4, Number(act.speed) || 1));
      project.playbackSpeed = sp;
      if (video) video.playbackRate = sp;
      return { note: 'Set playback speed to ' + sp + 'x.', state: 'done' };
    }
    if (act.type === 'applyDialogueCleanup') {
      if (!window.VoiceCutDialogueCleanup) return { note: 'Dialogue cleanup module unavailable.', state: 'error' };
      const preset = {
        ...window.VoiceCutDialogueCleanup.CLEAR_FOREGROUND_PRESET,
        ...(Number.isFinite(Number(act.backgroundVoiceReduction)) ? { backgroundVoiceReduction: Math.round(Number(act.backgroundVoiceReduction)) } : {}),
        ...(Number.isFinite(Number(act.transientReduction)) ? { transientReduction: Math.round(Number(act.transientReduction)) } : {}),
      };
      syncDialogueUI(preset);
      project.originalAudio = project.originalAudio || {};
      project.originalAudio.dialogueCleanup = preset;
      if (project.videoFile) {
        await runDialogueCleanupProcess();
        return { note: 'Applied non-destructive Clear Foreground Voice cleanup (original untouched).', state: 'done' };
      }
      return { note: 'Saved Clear Foreground Voice settings. Load a video and click Process Original Audio to run it.', state: 'needs-setup' };
    }
    if (act.type === 'resetDialogueCleanup') {
      resetDialogueCleanup();
      return { note: 'Restored original untouched video audio.', state: 'done' };
    }
    if (act.type === 'setReverb') {
      if (!window.VoiceCutReverb) return { note: 'Reverb module unavailable.', state: 'error' };
      const targetId = act.target === 'voiceover'
        ? (project.clips.find(c => c.type === 'voiceover' && !c.isEnhancedOriginal)?.id || 'original')
        : 'original';
      const next = act.enabled ? { ...(window.VoiceCutReverb.GRAND_HALL_VOCAL_CHAIN || window.VoiceCutReverb.GRAND_HALL_PRESET) } : { ...window.VoiceCutReverb.DEFAULT_SETTINGS };
      applyReverbSettingsToTarget(targetId, next);
      return { note: 'Turned Grand Hall Vocal reverb ' + (act.enabled ? 'ON' : 'OFF') + ' on ' + (targetId === 'original' ? 'original audio' : 'voice-over') + ' (music and SFX untouched).', state: 'done' };
    }
    if (act.type === 'generateCaptions') {
      if (!project.videoFile) return { note: 'Open or reconnect a video first.', state: 'needs-setup' };
      const progress = $('#editorAgentProgress');
      const count = await generateCaptions({ source: 'original', signal, onProgress: pct => {
        if (progress) progress.textContent = pct < 100 ? `Uploading caption audio: ${pct}%` : 'Transcribing your video…';
      } });
      signal?.throwIfAborted();
      return count === undefined ? { note: 'Captions were not generated. See Captions for details.', state: 'needs-setup' }
        : { note: count ? `Added ${count} captions from the current video.` : 'No speech captions were detected.', state: 'done' };
    }
    if (act.type === 'editCaptions') {
      if (!project.captions?.length) return { note: 'No captions exist yet. Generate captions first, then I can edit timing, word pairs, or streaming style.', state: 'needs-setup' };
      const capBox = $('#aiCaptionInstruction');
      if (capBox) capBox.value = String(act.instruction || '');
      await editCaptionsWithAI();
      return { note: 'Captions updated: "' + String(act.instruction || '').slice(0, 100) + '".', state: 'done' };
    }
    if (act.type === 'addTextOverlay') {
      const added = addProjectTextOverlay({
        text: act.text,
        start: act.start,
        end: act.end,
        position: act.position || 'top',
        style: act.style || 'title',
      });
      if (!added) return { note: 'Could not add text overlay (empty text or invalid timestamps).', state: 'error' };
      return { note: 'Added "' + added.text + '" from ' + added.start.toFixed(1) + 's to ' + added.end.toFixed(1) + 's (' + added.position + ', ' + added.style + '). Visible in preview and burned into exports.', state: 'done' };
    }
    if (act.type === 'removeTextOverlay') {
      if (!window.VoiceCutTextOverlays) return { note: 'Text overlay module unavailable.', state: 'error' };
      const res = VoiceCutTextOverlays.removeMatching(project.textOverlays, act.query);
      project.textOverlays = res.list;
      lastOverlayRenderSig = '__dirty__';
      renderTextOverlayList();
      return { note: res.removed ? ('Removed ' + res.removed + ' matching text overlay' + (res.removed === 1 ? '' : 's') + '.') : 'No matching text overlay found.', state: res.removed ? 'done' : 'needs-setup' };
    }
    if (act.type === 'clearTextOverlays') {
      project.textOverlays = [];
      lastOverlayRenderSig = '__dirty__';
      renderTextOverlayList();
      return { note: 'Cleared all text overlays.', state: 'done' };
    }
    if (act.type === 'generateMusic') {
      if (!backendConfig()) return { note: 'Music generation service is not connected yet. Connect your backend or add music via Add Music.', state: 'needs-setup' };
      const dur = Math.max(5, Math.min(60, Number(act.duration) || 15));
      const startAt = Number.isFinite(Number(act.start)) ? Number(act.start) : (video?.currentTime || 0);
      const blob = await requestServerJson('/api/generate-music', { prompt: String(act.prompt || 'subtle cinematic instrumental music'), duration: dur, model: 'auto' }, { timeoutMs: 180000, signal });
      if (!(blob instanceof Blob) || blob.size < 100) return { note: 'Music generator returned an empty file.', state: 'error' };
      const ext = (blob.type || '').includes('mpeg') ? 'mp3' : 'wav';
      const musFile = new File([blob], 'ai-music-' + Date.now() + '.' + ext, { type: blob.type || 'audio/wav' });
      await addAudioFile(musFile, 'music', startAt);
      return { note: 'Generated music (' + dur + 's) and added it to your timeline at ' + startAt.toFixed(1) + 's.', state: 'done' };
    }
    if (act.type === 'generateSfx') {
      if (!backendConfig()) return { note: 'Sound effect generation service is not connected yet. Connect your backend or add audio via Import Audio.', state: 'needs-setup' };
      const dur = Math.max(2, Math.min(30, Number(act.duration) || 5));
      const startAt = Number.isFinite(Number(act.start)) ? Number(act.start) : (video?.currentTime || 0);
      const blob = await requestServerJson('/api/generate-sfx', { prompt: String(act.prompt || 'crisp whoosh transition'), duration: dur, model: 'auto' }, { timeoutMs: 180000, signal });
      if (!(blob instanceof Blob) || blob.size < 100) return { note: 'SFX generator returned an empty file.', state: 'error' };
      const ext = (blob.type || '').includes('flac') ? 'flac' : (blob.type || '').includes('mpeg') ? 'mp3' : 'wav';
      const sfxFile = new File([blob], 'ai-sfx-' + Date.now() + '.' + ext, { type: blob.type || 'audio/wav' });
      await addAudioFile(sfxFile, 'sfx', startAt);
      return { note: 'Generated sound effect (' + dur + 's) and placed it at ' + startAt.toFixed(1) + 's.', state: 'done' };
    }
    if (act.type === 'generateVoiceover') {
      if (!backendConfig()) return { note: 'Voice-over service is not connected yet. Record or import voice-over in the Audio tab.', state: 'needs-setup' };
      const spoken = String(act.text || act.prompt || '').trim();
      if (!spoken) return { note: 'No voice-over script text provided.', state: 'needs-setup' };
      const startAt = Number.isFinite(Number(act.start)) ? Number(act.start) : (video?.currentTime || 0);
      const blob = await requestServerJson('/api/tts', { text: spoken, language: act.language || 'auto', gender: 'auto', model: 'auto' }, { timeoutMs: 90000, signal });
      if (!(blob instanceof Blob) || blob.size < 100) return { note: 'Voice-over service returned an empty audio file.', state: 'error' };
      const voFile = new File([blob], 'ai-voiceover-' + Date.now() + '.mp3', { type: blob.type || 'audio/mpeg' });
      await addAudioFile(voFile, 'voiceover', startAt);
      return { note: 'Generated voice-over narration and placed it at ' + startAt.toFixed(1) + 's.', state: 'done' };
    }
    if (act.type === 'generateImage') {
      if (!backendConfig()) return { note: 'Image generator service is not connected yet. Open AI Studio or configure your backend.', state: 'needs-setup' };
      const blob = await requestServerJson('/api/generate-image', { prompt: String(act.prompt || ''), aspectRatio: act.aspectRatio || '16:9', preset: 'cinematic', model: 'auto' }, { timeoutMs: 120000, signal });
      if (!(blob instanceof Blob) || blob.size < 100) return { note: 'Image generator returned an empty response.', state: 'error' };
      const url = URL.createObjectURL(blob);
      const filename = 'ai-image-' + Date.now() + ((blob.type || '').includes('png') ? '.png' : '.jpg');
      return { note: 'Generated AI image preview ready to download below.', state: 'done', media: { kind: 'image', url, filename, label: act.prompt || 'Generated AI image' } };
    }
    if (act.type === 'generateVideo') {
      if (!backendConfig()) return { note: 'Video generator service is not connected yet. Open AI Studio or configure your backend.', state: 'needs-setup' };
      const dur = Math.max(3, Math.min(10, Number(act.duration) || 5));
      const blob = await requestServerJson('/api/generate-video', { prompt: String(act.prompt || ''), aspectRatio: act.aspectRatio || '16:9', duration: dur, model: 'auto' }, { timeoutMs: 240000, signal });
      if (!(blob instanceof Blob) || blob.size < 100) return { note: 'Video generator returned an empty clip.', state: 'error' };
      const vFile = new File([blob], 'ai-broll-' + Date.now() + '.mp4', { type: blob.type || 'video/mp4' });
      const url = URL.createObjectURL(blob);
      if (!project.videoFile && typeof loadVideoFile === 'function') {
        await loadVideoFile(vFile);
        return { note: 'Generated AI video clip (' + dur + 's) and loaded it into the editor.', state: 'done', media: { kind: 'video', url, filename: vFile.name, label: act.prompt } };
      }
      return { note: 'Generated AI video clip (' + dur + 's). Kept your open video safe — download or open this clip from below.', state: 'done', media: { kind: 'video', url, filename: vFile.name, label: act.prompt } };
    }
    if (act.type === 'requestMusic') {
      const el = $('#studioMusicPref') || $('#aiMusicPrompt');
      if (el) el.value = String(act.prompt || '');
      return { note: 'Filled the music prompt box for you. Say generate music "..." to create it directly.', state: 'needs-setup' };
    }
    if (act.type === 'requestSfx') {
      const el = $('#aiSfxPrompt');
      if (el) el.value = String(act.prompt || '');
      return { note: 'Filled the sound effects prompt box. Say generate sound effect "..." to create it directly.', state: 'needs-setup' };
    }
    if (act.type === 'requestVoiceover') {
      return { note: 'Put your spoken words in quotes (e.g. generate voiceover "Hello everyone") or open the Audio tab.', state: 'needs-setup' };
    }
    return { note: 'Unsupported action: ' + act.type, state: 'error' };
  }

  async function executeChatActions(actions, serverPlan = null, signal = null, providerLabel = 'Built-in Planner') {
    const progressEl = $('#editorAgentProgress');
    const steps = window.VoiceCutEditorAgents
      ? VoiceCutEditorAgents.buildAgentPlan(actions, serverPlan)
      : [{ agent: 'orchestrator', agentMeta: { badge: 'DIR', name: 'Director Orchestrator' }, actions, task: 'Applying edits', say: 'Running requested edits.' }];

    const queuedBubbles = steps.map((step) => appendAgentMessage({
      role: step.agent,
      badge: step.agentMeta.badge,
      name: step.agentMeta.name,
      state: 'queued',
      text: step.say + '\nQueued: ' + step.task,
    }));

    const summaryLines = [];
    for (let i = 0; i < steps.length; i++) {
      if (signal?.aborted) break;
      const step = steps[i];
      const bubble = queuedBubbles[i];
      if (progressEl) progressEl.textContent = 'Running step ' + (i + 1) + ' of ' + steps.length + ' — ' + step.agentMeta.name + '…';
      bubble?.update('working', step.say + '\nWorking on: ' + step.task);
      const stepNotes = [];
      let worstState = 'done';
      let lastMedia = null;
      for (const act of step.actions) {
        if (signal?.aborted) break;
        try {
          const outcome = await executeSingleAgentAction(act, signal);
          if (outcome.note) stepNotes.push(outcome.note);
          if (outcome.media) lastMedia = outcome.media;
          if (outcome.state === 'error') worstState = 'error';
          else if (outcome.state === 'needs-setup' && worstState === 'done') worstState = 'needs-setup';
        } catch (err) {
          if (err?.name === 'AbortError' || signal?.aborted) {
            bubble?.update('needs-setup', 'Stopped before finishing.');
            throw err;
          }
          worstState = 'error';
          stepNotes.push('Could not finish: ' + (err?.message || String(err)));
        }
      }
      const finalMsg = stepNotes.length ? stepNotes.join('\n') : step.say;
      bubble?.update(worstState, finalMsg, lastMedia);
      summaryLines.push(step.agentMeta.name + ': ' + (stepNotes[0] || step.task));
    }
    pushHistory();
    renderAll();
    refreshReverbTrackList();
    renderTextOverlayList();
    if (progressEl) progressEl.textContent = 'Completed ' + summaryLines.length + ' of ' + steps.length + ' agent step' + (steps.length === 1 ? '' : 's') + ' (' + providerLabel + ').';
    if (agentAttachments.length && !signal?.aborted) {
      const usedIds = new Set(actions.filter(a => a && a.attachmentId).map(a => a.attachmentId));
      if (usedIds.size) {
        agentAttachments = agentAttachments.filter(a => !usedIds.has(a.id));
        renderAgentAttachments();
      }
    }
    return summaryLines;
  }

  function speakAgentReply(text) {
    if (!$('#editorChatSpeak')?.checked || !window.speechSynthesis || !window.SpeechSynthesisUtterance) return;
    const phrase = new SpeechSynthesisUtterance(String(text).slice(0, 650));
    if (/[\u0c00-\u0c7f]/u.test(phrase.text)) phrase.lang = 'te-IN';
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(phrase);
  }

  async function runEditorChat() {
    if (isExporting || cleanupBusy || dialogueBusy || editorAgentBusy) { announce('Wait for the current operation to finish.', true); return; }
    const rawMessage = String($('#editorChatInput')?.value || '').trim();
    const message = rawMessage || (agentAttachments.length ? 'Use the attached file(s) in this project.' : '');
    if (!message) { announce('Describe what you want your AI editing team to do, or attach a file first.', true); $('#editorChatInput')?.focus(); return; }
    if ($('#editorChatSpeak')?.checked) window.speechSynthesis?.cancel();
    const statusEl = $('#editorChatStatus');
    const runBtn = $('#btnRunEditorChat');
    const input = $('#editorChatInput');
    const auxiliary = ['btnClearEditorPrompt', 'btnUndoAgentEdit', 'btnClearAgentFeed', 'btnAttachAgentFiles'].map(id => document.getElementById(id));
    const setStatus = (m) => { if (statusEl) statusEl.textContent = m; };
    const report = (m) => { setStatus(m); announce(m); speakAgentReply(m); };
    const useCloud = Boolean($('#editorChatUseCloud')?.checked);

    const attMeta = agentAttachments.map(a => ({ id: a.id, name: a.name, mime: a.mime, role: effectiveAttachmentRole(a) }));
    appendAgentMessage({ role: 'user', badge: 'YOU', name: 'You', state: 'user', text: message, attachments: attMeta });
    renderAgentPresets(message);

    editorAgentBusy = true;
    editorChatAbort = new AbortController();
    if (input) input.value = '';
    if (runBtn) runBtn.textContent = 'Stop Agent';
    auxiliary.forEach(el => el?.classList.add('hidden'));
    setStatus('Director Orchestrator is planning your edit…');

    let applyingAgentPlan = false;
    const runLocalFallback = async (prefixNote = '') => {
      if (!window.VoiceCutEditorAgents) { setStatus('Multi-agent planner module is unavailable.'); return; }
      const plan = VoiceCutEditorAgents.planLocalMultiAgent(message, {
        duration: project.duration || 86400,
        currentTime: video?.currentTime || 0,
        attachments: attMeta,
      });
      if (!plan.matched) {
        const msg = 'I could not apply that edit. Try a specific change, such as lower music to 15%, add captions, or add text from 0:00 to 0:04.';
        appendAgentMessage({ role: 'orchestrator', badge: 'DIR', name: 'Director Orchestrator', state: 'needs-setup', text: msg });
        setStatus(msg);
        announce(msg, true);
        return;
      }
      appendAgentMessage({
        role: 'orchestrator',
        badge: 'DIR',
        name: 'Director Orchestrator (Built-in Planner)',
        state: 'done',
        text: (prefixNote ? prefixNote + '\n' : '') + plan.reply,
      });
      applyingAgentPlan = true;
      const summary = await executeChatActions(plan.actions, plan.agentPlan, editorChatAbort.signal, 'Built-in Planner');
      editorChatAbort.signal.throwIfAborted();
      report(summary.join(' '));
    };

    try {
      const quickPlan = window.VoiceCutEditorAgents?.planLocalMultiAgent(message);
      if (!attMeta.length && quickPlan?.actions.length === 1 && quickPlan.actions[0].type === 'generateCaptions') {
        applyingAgentPlan = true;
        const summary = await executeChatActions(quickPlan.actions, quickPlan.agentPlan, editorChatAbort.signal);
        editorChatAbort.signal.throwIfAborted();
        report(summary.join(' '));
        return;
      }
      if (!useCloud || !backendConfig()) {
        await runLocalFallback();
        return;
      }
      const result = await requestServerJson('/api/editor/chat', {
        message,
        duration: project.duration || 86400,
        currentTime: video?.currentTime || 0,
        attachments: attMeta,
        hasProjectVideo: Boolean(project.videoFile),
        captionCount: (project.captions || []).length,
        textOverlayCount: (project.textOverlays || []).length,
        clips: project.clips.slice(0, 50).map(c => ({ id: c.id, type: c.type, name: c.name, volume: c.volume, muted: !!c.muted })),
      }, { timeoutMs: 45000, signal: editorChatAbort.signal });
      const provider = String(result?.provider || 'Cloud AI');
      const reply = String(result?.reply || result?.summary || 'Working on your request.');
      const actions = Array.isArray(result?.actions) ? result.actions : [];
      appendAgentMessage({ role: 'orchestrator', badge: 'DIR', name: 'Director Orchestrator (' + provider + ')', state: 'done', text: reply });
      if (!actions.length) {
        if ($('#editorAgentProgress')) $('#editorAgentProgress').textContent = 'Replied by ' + provider + '.';
        report(reply);
        return;
      }
      applyingAgentPlan = true;
      const summary = await executeChatActions(actions, result?.agentPlan || null, editorChatAbort.signal, provider);
      editorChatAbort.signal.throwIfAborted();
      report(summary.join(' '));
    } catch (e) {
      if (e?.name === 'AbortError' || editorChatAbort?.signal?.aborted) {
        setStatus('Agent workflow stopped.');
        announce('Agent workflow stopped.');
        return;
      }
      if (applyingAgentPlan) { report('Editing stopped: ' + (e?.message || 'An edit failed.') + ' Earlier edits may already be applied. Use Undo to review them.'); return; }
      const note = 'Cloud editing is unavailable. Trying built-in editing.';
      try { await runLocalFallback(note); } catch (fallbackError) {
        if (!editorChatAbort?.signal.aborted) { report('Built-in editing stopped: ' + (fallbackError?.message || 'An edit failed.') + ' Earlier edits may already be applied.'); return; }
        setStatus('Agent workflow stopped.');
        announce('Agent workflow stopped.');
      }
    } finally {
      editorAgentBusy = false;
      editorChatAbort = null;
      if (runBtn) runBtn.textContent = 'Send';
      auxiliary.forEach(el => el?.classList.remove('hidden'));
    }
  }

  function initEditorChat() {
    const photoButton = $('#btnPhotosToVideo');
    const photoInput = $('#photoSequenceFiles');
    const photoStatus = $('#photoSequenceStatus');
    photoButton?.addEventListener('click', () => photoInput?.click());
    $('#homePhotosToVideo')?.addEventListener('click', () => photoInput?.click());
    photoInput?.addEventListener('change', async () => {
      const files = Array.from(photoInput.files || []);
      photoInput.value = '';
      if (!files.length) return;
      if (files.length > 20 || files.some(f => f.size > 20 * 1024 * 1024)) {
        photoStatus.textContent = 'Select up to 20 photos, each below 20 MB.';
        return;
      }
      if (isExporting || editorAgentBusy || cleanupBusy || dialogueBusy) {
        photoStatus.textContent = 'Wait for the current operation to finish.';
        return;
      }
      photoButton.disabled = true;
      const epoch = mediaEpoch;
      photoStatus.textContent = 'Preparing photos locally…';
      announce(photoStatus.textContent);
      try {
        const blob = await VoiceCutStudio.renderPhotoSequence(files, (done, total) => {
          photoStatus.textContent = `Preparing photo ${done} of ${total}.`;
        });
        if (epoch !== mediaEpoch || isExporting || editorAgentBusy || cleanupBusy || dialogueBusy) {
          photoStatus.textContent = 'The editor changed while preparing photos. No video was replaced.';
          return;
        }
        if ((project.videoFile || project.duration || project.clips.length) &&
            !confirm('Replace the current video with this photo sequence? Save your current project first if you want to keep its edits.')) {
          photoStatus.textContent = 'Current project unchanged.';
          return;
        }
        loadVideoFile(new File([blob], 'Photo sequence.mp4', {type: blob.type}), () => {
          project.segments = files.map((file, index) => ({ id: uid(), start: index * 4, end: (index + 1) * 4, label: file.name }));
          photoStatus.textContent = 'Photos added as four-second sections. Add music or sound effects in Audio.';
        });
      } catch (error) {
        photoStatus.textContent = error?.message || 'Could not create video from these photos.';
        announce(photoStatus.textContent,true);
      } finally { photoButton.disabled = false; }
    });
    renderAgentTeamStrip();
    renderAgentPresets('');
    $('#btnAttachAgentFiles')?.addEventListener('click', () => $('#agentFileInput')?.click());
    $('#agentFileInput')?.addEventListener('change', (e) => {
      addAgentAttachments(e.target.files);
      e.target.value = '';
    });
    renderAgentAttachments();
    $('#btnRunEditorChat')?.addEventListener('click', () => {
      if (!editorAgentBusy) return runEditorChat();
      editorChatAbort?.abort();
      if ($('#editorChatSpeak')?.checked) window.speechSynthesis?.cancel();
      $('#editorChatStatus').textContent = 'Stopping… Completed edits can be undone.';
    });
    $('#btnClearEditorPrompt')?.addEventListener('click', () => {
      const input = $('#editorChatInput');
      input.value = '';
      input.focus();
      renderAgentPresets('');
    });
    $('#btnCheckCloudAI')?.addEventListener('click', checkCloudAIStatus);
    $('#btnUndoAgentEdit')?.addEventListener('click', () => { undo(); renderTextOverlayList(); });
    $('#btnClearAgentFeed')?.addEventListener('click', () => {
      const feed = $('#editorAgentFeed');
      if (feed) feed.innerHTML = '';
      if ($('#editorAgentProgress')) $('#editorAgentProgress').textContent = '';
      announce('Cleared multi-agent chat history.');
    });
    $('#agentPresetFilter')?.addEventListener('input', (e) => renderAgentPresets(e.target.value));
    $('#editorChatInput')?.addEventListener('input', (e) => {
      if (!String($('#agentPresetFilter')?.value || '').trim()) renderAgentPresets(e.target.value);
    });
    const feed = $('#editorAgentFeed');
    if (feed && !feed.children.length) {
      appendAgentMessage({
        role: 'orchestrator',
        badge: 'DIR',
        name: 'Director Orchestrator',
        state: 'done',
        text: 'Welcome! Send me one message and I will coordinate our specialist agents for cuts, audio cleanup, Grand Hall Vocal reverb, captions, timed text overlays, music, sound effects, voice-overs, AI images, and AI video clips. Pick a Smart Preset below to see example instructions.',
      });
    }
  }

  // Utilities
  function setExportProgressText(percent) {
    const el = $('#exportProgressText');
    if (!el) return;
    const text = 'Export progress: ' + Math.max(0, Math.min(100, Math.round(Number(percent) || 0))) + ' percent.';
    // Assigning the same text still replaces the text node and invalidates
    // the accessibility tree. The export pump calls this every animation
    // frame, so an unguarded write churns the tree TalkBack is walking:
    // reading buttons then flickers and stutters, and the pump loses frames
    // to the rebuilds. Only a changed percent touches the page.
    if (el.textContent !== text) el.textContent = text;
  }
  // Track whether TalkBack is actively speaking so announcements never cut it
  // off mid-sentence. The live region is only overwritten when it is silent
  // or when the new message is urgent (assertive).
  function describeCloudAIError(e) {
    const code = String(e?.code || '');
    const status = Number(e?.status || 0);
    if (code === 'IP_QUOTA') return 'Too many AI requests from your network. Wait a bit and retry.';
    if (code === 'HOURLY_LIMIT') return 'The app’s hourly AI request limit was reached. Try again later.';
    if (code === 'PROVIDER_QUOTA' || status === 429) {
      return 'Cloud AI request limit reached. Wait a bit and retry. Local editing is still available.';
    }
    return 'Cloud AI is temporarily unavailable. Try again later or use built-in editing.';
  }

  async function checkCloudAIStatus() {
    const statusEl = $('#editorChatStatus');
    const btn = $('#btnCheckCloudAI');
    const backend = backendConfig();
    if (!backend) {
      const m = 'No backend URL configured.';
      if (statusEl) statusEl.textContent = m;
      announce(m, true);
      return;
    }
    if (btn) btn.disabled = true;
    if (statusEl) statusEl.textContent = 'Checking live backend /capabilities…';
    try {
      const headers = backend.key ? { Authorization: 'Bearer ' + backend.key } : {};
      const resp = await fetch(new URL('/capabilities', backend.url), { headers, cache: 'no-store' });
      let data = {};
      try { data = await resp.json(); } catch {}
      if (!resp.ok) {
        const err = new Error(data?.error || ('HTTP ' + resp.status));
        err.status = resp.status;
        err.code = data?.code || '';
        throw err;
      }
      cachedCapabilities = data;
      const lp = data.llmProviders || { groq: Boolean(data.captionProviders?.groq), openai: Boolean(data.captionProviders?.openai), hf: Boolean(data.imageProviders?.hfTokenConfigured) };
      const active = [lp.groq ? 'GROQ_API_KEY' : '', lp.openai ? 'OPENAI_API_KEY' : '', lp.hf ? 'HF_TOKEN' : ''].filter(Boolean);
      const msg = active.length
        ? 'Live backend connected! Cloud AI keys detected: ' + active.join(', ') + '. Natural AI replies are ready.'
        : 'Backend is reachable, but it reports NO cloud AI key (GROQ_API_KEY / OPENAI_API_KEY / HF_TOKEN) loaded yet. Save GROQ_API_KEY in Render Environment and trigger Manual Deploy.';
      if (statusEl) statusEl.textContent = msg;
      announce(msg);
    } catch (e) {
      const msg = describeCloudAIError(e);
      if (statusEl) statusEl.textContent = msg;
      announce(msg, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }
  let lastAnnounceTime = 0;
  let lastAnnounceMsg = '';
  let pendingAnnounceTimer = null;
  const ANNOUNCE_MIN_GAP = 900; // ms between polite announcements
  // TalkBack must not be interrupted mid-sentence by export progress, slider drags,
  // auto-saves, or duplicate live regions. #aria-live-polite/#assertive is the ONE
  // live channel; #statusArea stays aria-live="off" so TalkBack reads messages ONCE.
  function announce(msg, assertive=false, long=false) {
    const text = String(msg ?? '');
    const statusEl = $('#statusText');
    if (statusEl && statusEl.textContent !== text) statusEl.textContent = text;
    const now = performance.now();
    if (!assertive && text === lastAnnounceMsg && now - lastAnnounceTime < 2500) return;
    const el = assertive ? $('#aria-live-assertive') : $('#aria-live-polite');
    if (!el) return;
    if (!assertive && now - lastAnnounceTime < ANNOUNCE_MIN_GAP && el.textContent.trim().length > 0) return;
    lastAnnounceTime = now;
    lastAnnounceMsg = text;
    if (pendingAnnounceTimer) { clearTimeout(pendingAnnounceTimer); pendingAnnounceTimer = null; }
    el.textContent = '';
    pendingAnnounceTimer = setTimeout(() => { pendingAnnounceTimer = null; el.textContent = text; }, 60);
    if (long || $('#settingLongAnnouncements')?.checked) {
      // keep longer
    }
    console.log('[Announce]', text);
  }
  function formatTime(seconds, withMs=false) {
    if (isNaN(seconds) || seconds <0) seconds = 0;
    const h = Math.floor(seconds/3600);
    const m = Math.floor((seconds%3600)/60);
    const s = Math.floor(seconds%60);
    const ms = Math.floor((seconds - Math.floor(seconds))*1000);
    const pad = (n) => String(n).padStart(2,'0');
    if (withMs) return `${pad(h)}:${pad(m)}:${pad(s)}.${String(ms).padStart(3,'0')}`;
    return `${pad(h)}:${pad(m)}:${pad(s)}`;
  }
  function formatTimeVerbose(seconds) {
    if (isNaN(seconds)) seconds=0;
    const h = Math.floor(seconds/3600);
    const m = Math.floor((seconds%3600)/60);
    const s = Math.floor(seconds%60);
    let parts=[];
    if (h>0) parts.push(`${String(h).padStart(2,'0')} ${h===1?'hour':'hours'}`);
    parts.push(`${String(m).padStart(2,'0')} ${m===1?'minute':'minutes'}`);
    parts.push(`${String(s).padStart(2,'0')} ${s===1?'second':'seconds'}`);
    return parts.join(' ');
  }
  function parseTime(str) {
    if (!str) return 0;
    const parts = str.split(':').map(p=>parseFloat(p));
    if (parts.length===3) return parts[0]*3600 + parts[1]*60 + parts[2];
    if (parts.length===2) return parts[0]*60 + parts[1];
    if (parts.length===1) return parts[0];
    return 0;
  }
  function uid() { return 'id_' + Math.random().toString(36).slice(2,9) + '_' + Date.now().toString(36); }

  function ensureAudioContext() {
    if (!audioContext) {
      audioContext = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (audioContext.state==='suspended') audioContext.resume();
    return audioContext;
  }

  function pushHistory() {
    const snapshot = structuredClone(project);
    // Trim stack if needed
    historyStack = historyStack.slice(0, historyIndex+1);
    historyStack.push(snapshot);
    historyIndex++;
    if (historyStack.length>50) { historyStack.shift(); historyIndex--; }
    updateUndoRedoButtons();
    autoSave();
  }
  function updateUndoRedoButtons() {
    $('#btnUndo').disabled = historyIndex<=0;
    $('#btnRedo').disabled = historyIndex>=historyStack.length-1;
  }
  function undo() {
    if (historyIndex<=0) { announce('Nothing to undo.'); return; }
    historyIndex--;
    const snap = historyStack[historyIndex];
    restoreSnapshot(snap);
    announce('Undo successful.');
  }
  function redo() {
    if (historyIndex>=historyStack.length-1) { announce('Nothing to redo.'); return; }
    historyIndex++;
    const snap = historyStack[historyIndex];
    restoreSnapshot(snap);
    announce('Redo successful.');
  }
  function restoreSnapshot(snap) {
    pauseAllAudio();
    currentRequest?.abort(); mediaEpoch++; lastTranscriptWords = []; openingIndex = null; markedPreviewEnd = null; activeClipSound = null;
    project = structuredClone(snap);
    if (video.src !== project.videoUrl) { video.src = project.videoUrl || ''; video.load(); }
    applyOriginalNR();
    for (const clip of project.clips) if (clip.url) createAudioNodeForClip(clip);
    renderAll(); updateUndoRedoButtons(); autoSave();
  }
  function pauseAllAudio() {
    video.pause();
    for (const node of audioNodes.values()) {
      node.element.pause(); node.source.disconnect(); node.gain.disconnect();
    }
    audioNodes.clear();
  }

  // Rendering
  function renderEdit(){
    captionDefaults();
    $('#cropPreset').value=project.crop.preset;
    $('#cropX').value=project.crop.x;$('#cropY').value=project.crop.y;$('#cropW').value=project.crop.w;$('#cropH').value=project.crop.h;
    $('#rotateAngle').value=String(project.rotation);
    const custom=project.crop.preset==='custom';
    ['cropX','cropY','cropW','cropH'].forEach(id=>{$('#'+id).disabled=!custom;});
    const cropLabel=project.crop.preset==='original'?'original frame':project.crop.preset==='custom'?`left ${project.crop.x}%, top ${project.crop.y}%, ${project.crop.w}% by ${project.crop.h}%`:project.crop.preset;
    $('#cropSummary').textContent=`Crop: ${cropLabel}. Rotation: ${project.rotation?project.rotation+' degrees':'none'}. Applied at export.`;
    const list=$('#freezeList');list.innerHTML='';
    [...project.freezes].sort((a,b)=>a.at-b.at).forEach(f=>{
      const li=document.createElement('li');
      li.textContent=`Freeze at ${formatTimeVerbose(f.at)} for ${f.hold} seconds. `;
      const del=document.createElement('button');del.textContent='Delete freeze frame';
      del.setAttribute('aria-label',`Delete freeze frame at ${formatTimeVerbose(f.at)}`);
      del.addEventListener('click',()=>{project.freezes=project.freezes.filter(x=>x.id!==f.id);pushHistory();renderAll();announce('Freeze frame deleted.');});
      li.appendChild(del);list.appendChild(li);
    });
  }
  function renderAll() {
    captionDefaults();
    renderCaptions();renderEdit();renderMarkStatus();renderSpeedRanges();
    $('#projectNameInput').value = project.name;
    $('#skipAmountSelect').value = project.skipAmount;
    $('#playbackSpeedSelect').value = project.playbackSpeed;
    $('#exportResolution').value = project.resolution;
    $('#exportFps').value = project.fps;
    $('#exportFormat').value = project.format;
    project.exportShape ||= 'original';
    $('#exportShape').value = project.exportShape;
    $('#exportCutFade').value = project.exportCutFade || 0;
    $('#exportPanPoints').value = (project.originalAudio?.exportPanPoints || []).map(p=>`${p.time}, ${p.position}`).join('\n');
    $('#exportPanStart').value = project.originalAudio?.exportPanStart ?? 0;
    $('#exportPanEnd').value = project.originalAudio?.exportPanEnd ?? 0;
    $('#exportNormalize').checked = project.exportNormalize === true;
    applyExportShapePreview();
    if (typeof refreshReverbTrackList === 'function') refreshReverbTrackList();
    if (typeof renderTextOverlayList === 'function') renderTextOverlayList();
    if (typeof syncDialogueUI === 'function' && project.originalAudio?.dialogueCleanup) syncDialogueUI(project.originalAudio.dialogueCleanup);
    $('#duckingToggle').checked = project.ducking.enabled;
    $('#duckingLevel').value = project.ducking.level;
    $('#duckingSilenceWait').value = project.ducking.silenceWait || 0;
    if ($('#musicAutoFadeToggle')) $('#musicAutoFadeToggle').checked = project.musicAutoFade?.enabled === true;
    if ($('#musicAutoFadeDuration')) $('#musicAutoFadeDuration').value = String(project.musicAutoFade?.duration ?? 2);
    $('#reconnectVideoBox').classList.toggle('hidden', !(project.duration > 0 && !project.videoFile));
    applyVideoFilter();
    $('#origVolumeSlider').value = originalTrackVolume();
    $('#origVolumeNumber').value = originalTrackVolume();
    $('#origVolumeText').textContent = originalTrackVolume()+'%';
    $('#origVolumeSlider').setAttribute('aria-valuetext', `Volume ${originalTrackVolume()} percent`);
    $('#origNoiseReduction').value = project.originalAudio.noiseReduction;
    $('#globalNoiseReduction').value = project.originalAudio.noiseReduction;
    $('#btnMuteOrig').setAttribute('aria-pressed', originalTrackMuted() ? 'true':'false');
    $('#btnMuteOrig').textContent = originalTrackMuted() ? 'Unmute Original Audio' : 'Mute Original Audio';
    $('#trimStartInput').value = formatTime(project.trimStart);
    $('#trimEndInput').value = formatTime(project.trimEnd || project.duration);
    $('#recordPosition').value = formatTime(keptPositionNow().pos);
    // FIX: Prevent double audio - mute video element when original audio muted or enhanced exists
    if (video && !isExporting) {
      video.muted = !!project.originalAudio.muted;
      // If enhanced original exists, always mute video element to avoid double playback
      if (project.originalAudio.enhanced) {
        video.muted = true;
      }
      // Apply volume to video element as well
      video.volume = project.originalAudio.muted ? 0 : project.originalAudio.volume / 100;
    }
    renderTimeline();
    renderMusicTracks();
    renderVoiceoverTracks();
    renderSfxTracks();
    renderNoiseReductionTracks();
    updateExportSummary();
    renderSelectedClip();
    $('#modeBadge').textContent = advancedMode ? 'Advanced Mode' : 'Simple Mode';
  }

  function renderTimeline() {
    const container = $('#timelineContainer');
    container.innerHTML = '';
    // Video Track
    const videoTrack = document.createElement('div');
    videoTrack.className='track';
    videoTrack.setAttribute('role','listitem');
    videoTrack.setAttribute('aria-label', `Video Track. Duration ${formatTimeVerbose(retainedAndTotal(project).kept)}. Trim start ${formatTimeVerbose(project.trimStart)} end ${formatTimeVerbose(project.trimEnd || project.duration)}`);
    videoTrack.innerHTML = `
      <div class="track-header"><span class="track-title">Video Track</span><span class="badge">${project.segments.length>0?project.segments.length+' segments':'1 clip'}</span></div>
      <div class="track-clips">
        ${project.segments.length>0 ? project.segments.map(seg=>`
          <div class="clip ${selectedClipId===seg.id?'selected':''}" tabindex="0" role="button" aria-label="Video Segment ${escapeHTML(seg.label||'')}. Starts at ${formatTimeVerbose(seg.start)}. Ends at ${formatTimeVerbose(seg.end)}. Duration ${formatTimeVerbose(seg.end-seg.start)}. Press Enter to select" data-clip-id="${seg.id}">
            <div class="clip-label">Video: ${escapeHTML(seg.label||formatTime(seg.start)+' - '+formatTime(seg.end))}</div>
            <div class="clip-meta">Start ${formatTime(seg.start)} End ${formatTime(seg.end)} Duration ${formatTime(seg.end-seg.start)}</div>
          </div>
        `).join('') : `
          <div class="clip" tabindex="0" role="button" aria-label="Video Track. Starts at ${formatTimeVerbose(project.trimStart)}. Ends at ${formatTimeVerbose(project.trimEnd||project.duration)}. Duration ${formatTimeVerbose(retainedAndTotal(project).kept)}. Volume ${project.originalAudio.volume} percent. ${originalTrackMuted()?'Muted':'Unmuted'}. Noise reduction ${project.originalAudio.noiseReduction}">
            <div class="clip-label">Main Video ${escapeHTML(project.name)}</div>
            <div class="clip-meta">Start ${formatTime(project.trimStart)} End ${formatTime(project.trimEnd||project.duration)} Duration ${formatTime(retainedAndTotal(project).kept)} | Vol ${project.originalAudio.volume}% | NR ${project.originalAudio.noiseReduction}</div>
          </div>
        `}
      </div>
    `;
    container.appendChild(videoTrack);

    // Original Audio Track
    const origTrack = document.createElement('div');
    origTrack.className='track';
    origTrack.setAttribute('role','listitem');
    origTrack.setAttribute('aria-label', `Original Audio Track. Volume ${originalTrackVolume()} percent. ${originalTrackMuted()?'Muted':'Unmuted'}. Noise reduction ${project.originalAudio.noiseReduction}. Fade in ${project.originalAudio.fadeIn} seconds. Fade out ${project.originalAudio.fadeOut} seconds.`);
    origTrack.innerHTML = `
      <div class="track-header"><span class="track-title">Original Audio Track</span><span class="badge">${originalTrackMuted()?'Muted':originalTrackVolume()+'%'}</span></div>
      <div class="track-clips">
        <div class="clip ${originalTrackMuted()?'muted':''}" tabindex="0" role="button" aria-label="Original Audio Track. Starts at ${formatTimeVerbose(project.trimStart)}. Ends at ${formatTimeVerbose(project.trimEnd||project.duration)}. Volume ${originalTrackVolume()} percent. ${originalTrackMuted()?'Muted':'Unmuted'}. Noise reduction ${project.originalAudio.noiseReduction}">
          <div class="clip-label">Original Audio</div>
          <div class="clip-meta">Vol ${originalTrackVolume()}% | ${originalTrackMuted()?'Muted':'Unmuted'} | NR ${project.originalAudio.noiseReduction} | Fade In ${project.originalAudio.fadeIn}s Out ${project.originalAudio.fadeOut}s</div>
        </div>
      </div>
    `;
    container.appendChild(origTrack);

    // Group clips by type
    const musicClips = project.clips.filter(c=>c.type==='music');
    const voiceClips = project.clips.filter(c=>c.type==='voiceover');

    // Music tracks grouped by trackIndex or each clip as separate track for accessibility
    const musicByTrack = {};
    musicClips.forEach(c=>{
      const key = c.trackIndex ?? 1;
      if (!musicByTrack[key]) musicByTrack[key]=[];
      musicByTrack[key].push(c);
    });
    Object.keys(musicByTrack).sort().forEach(trackNum=>{
      const clips = musicByTrack[trackNum];
      const trackEl = document.createElement('div');
      trackEl.className='track';
      trackEl.setAttribute('role','listitem');
      trackEl.setAttribute('aria-label', `Music Track ${trackNum}. ${clips.length} clips`);
      trackEl.innerHTML = `
        <div class="track-header"><span class="track-title">Music Track ${trackNum}</span><span class="badge">${clips.length} clips</span></div>
        <div class="track-clips">
          ${clips.map(c=>`
            <div class="clip ${selectedClipId===c.id?'selected':''} ${c.muted?'muted':''}" tabindex="0" role="button" aria-label="Music Track ${trackNum}. ${escapeHTML(c.name)}. Starts at ${formatTimeVerbose(c.startTime)}. Ends at ${formatTimeVerbose(c.startTime + (c.duration - c.trimStart - c.trimEnd))}. Duration ${formatTimeVerbose(c.duration - c.trimStart - c.trimEnd)}. Volume ${c.volume} percent. ${c.muted?'Muted':'Unmuted'}. Fade in ${c.fadeIn} seconds. Fade out ${c.fadeOut} seconds. Noise reduction ${c.noiseReduction}. Press Enter to select. Press Delete to delete" data-clip-id="${c.id}">
              <div class="clip-label">${escapeHTML(c.name)}</div>
              <div class="clip-meta">Start ${formatTime(c.startTime)} End ${formatTime(c.startTime + (c.duration - c.trimStart - c.trimEnd))} Dur ${formatTime(c.duration - c.trimStart - c.trimEnd)} | Vol ${c.volume}% | ${c.muted?'Muted':''} NR ${c.noiseReduction}</div>
              <div class="clip-controls">
                <button aria-label="Play ${escapeHTML(c.name)}, button" data-action="play" data-id="${c.id}">Play</button>
                <button aria-label="Mute ${escapeHTML(c.name)}, button" data-action="mute" data-id="${c.id}">${c.muted?'Unmute':'Mute'}</button>
                <button aria-label="Delete ${escapeHTML(c.name)}, button" data-action="delete" data-id="${c.id}">Delete</button>
              </div>
            </div>
          `).join('')}
        </div>
      `;
      container.appendChild(trackEl);
    });

    const voiceByTrack = {};
    voiceClips.forEach(c=>{
      const key = c.trackIndex ?? 1;
      if (!voiceByTrack[key]) voiceByTrack[key]=[];
      voiceByTrack[key].push(c);
    });
    Object.keys(voiceByTrack).sort().forEach(trackNum=>{
      const clips = voiceByTrack[trackNum];
      const trackEl = document.createElement('div');
      trackEl.className='track';
      trackEl.setAttribute('role','listitem');
      trackEl.setAttribute('aria-label', `Voice-over Track ${trackNum}. ${clips.length} clips`);
      trackEl.innerHTML = `
        <div class="track-header"><span class="track-title">Voice-over Track ${trackNum}</span><span class="badge">${clips.length} clips</span></div>
        <div class="track-clips">
          ${clips.map(c=>`
            <div class="clip ${selectedClipId===c.id?'selected':''} ${(c.muted || (c.isEnhancedOriginal && originalTrackMuted()))?'muted':''}" tabindex="0" role="button" aria-label="Voice-over Track ${trackNum}. ${escapeHTML(c.name)}. Starts at ${formatTimeVerbose(c.startTime)}. Ends at ${formatTimeVerbose(c.startTime + (c.duration - c.trimStart - c.trimEnd))}. Duration ${formatTimeVerbose(c.duration - c.trimStart - c.trimEnd)}. Volume ${originalClipVolume(c)} percent. ${(c.muted || (c.isEnhancedOriginal && originalTrackMuted()))?'Muted':'Unmuted'}. Noise reduction ${c.noiseReduction}. Press Enter to select" data-clip-id="${c.id}">
              <div class="clip-label">${escapeHTML(c.name)}</div>
              <div class="clip-meta">Start ${formatTime(c.startTime)} End ${formatTime(c.startTime + (c.duration - c.trimStart - c.trimEnd))} Dur ${formatTime(c.duration - c.trimStart - c.trimEnd)} | Vol ${originalClipVolume(c)}% | NR ${c.noiseReduction}</div>
              <div class="clip-controls">
                <button aria-label="Play ${escapeHTML(c.name)}, button" data-action="play" data-id="${c.id}">Play</button>
                <button aria-label="${(c.muted || (c.isEnhancedOriginal && originalTrackMuted()))?'Unmute':'Mute'} ${escapeHTML(c.name)}, button" data-action="mute" data-id="${c.id}">${(c.muted || (c.isEnhancedOriginal && originalTrackMuted()))?'Unmute':'Mute'}</button>
                <button aria-label="Delete ${escapeHTML(c.name)}, button" data-action="delete" data-id="${c.id}">Delete</button>
              </div>
            </div>
          `).join('')}
        </div>
      `;
      container.appendChild(trackEl);
    });

    const sfxClips = project.clips.filter(c=>c.type==='sfx');
    const sfxByTrack = {};
    sfxClips.forEach(c=>{
      const key = c.trackIndex ?? 1;
      if (!sfxByTrack[key]) sfxByTrack[key]=[];
      sfxByTrack[key].push(c);
    });
    Object.keys(sfxByTrack).sort().forEach(trackNum=>{
      const clips = sfxByTrack[trackNum];
      const trackEl = document.createElement('div');
      trackEl.className='track';
      trackEl.setAttribute('role','listitem');
      trackEl.setAttribute('aria-label', `Sound effect Track ${trackNum}. ${clips.length} clips`);
      trackEl.innerHTML = `
        <div class="track-header"><span class="track-title">Sound effect Track ${trackNum}</span><span class="badge">${clips.length} clips</span></div>
        <div class="track-clips">
          ${clips.map(c=>`
            <div class="clip ${selectedClipId===c.id?'selected':''} ${c.muted?'muted':''}" tabindex="0" role="button" aria-label="Sound effect Track ${trackNum}. ${escapeHTML(c.name)}. Starts at ${formatTimeVerbose(c.startTime)}. Ends at ${formatTimeVerbose(c.startTime + (c.duration - c.trimStart - c.trimEnd))}. Duration ${formatTimeVerbose(c.duration - c.trimStart - c.trimEnd)}. Volume ${c.volume} percent. ${c.muted?'Muted':'Unmuted'}. Noise reduction ${c.noiseReduction}. Press Enter to select" data-clip-id="${c.id}">
              <div class="clip-label">${escapeHTML(c.name)}</div>
              <div class="clip-meta">Start ${formatTime(c.startTime)} End ${formatTime(c.startTime + (c.duration - c.trimStart - c.trimEnd))} Dur ${formatTime(c.duration - c.trimStart - c.trimEnd)} | Vol ${c.volume}% | NR ${c.noiseReduction}</div>
              <div class="clip-controls">
                <button aria-label="Play ${escapeHTML(c.name)}, button" data-action="play" data-id="${c.id}">Play</button>
                <button aria-label="Mute ${escapeHTML(c.name)}, button" data-action="mute" data-id="${c.id}">${c.muted?'Unmute':'Mute'}</button>
                <button aria-label="Delete ${escapeHTML(c.name)}, button" data-action="delete" data-id="${c.id}">Delete</button>
              </div>
            </div>
          `).join('')}
        </div>
      `;
      container.appendChild(trackEl);
    });

    // Attach listeners
    container.querySelectorAll('[data-clip-id]').forEach(el=>{
      el.addEventListener('click', (e)=>{
        if (e.target.tagName==='BUTTON') return;
        selectClip(el.getAttribute('data-clip-id'));
      });
      el.addEventListener('keydown', (e)=>{
        if (e.key==='Enter' || e.key===' ') {
          e.preventDefault();
          selectClip(el.getAttribute('data-clip-id'));
        }
        if (e.key==='Delete') {
          deleteClip(el.getAttribute('data-clip-id'));
        }
      });
    });
    container.querySelectorAll('button[data-action]').forEach(btn=>{
      btn.addEventListener('click', (e)=>{
        e.stopPropagation();
        const id = btn.getAttribute('data-id');
        const act = btn.getAttribute('data-action');
        if (act==='play') playClipPreview(id);
        if (act==='mute') toggleMuteClip(id);
        if (act==='delete') deleteClip(id);
      });
    });
  }

  function trackOptionsMarkup(clip) {
    if (!clip || clip.isEnhancedOriginal) return '';
    const plan=projectAudioDurationPlan();
    const end=Number(clip.startTime)+Number(clip.duration)-Number(clip.trimStart||0)-Number(clip.trimEnd||0);
    const eligible=plan && Number.isFinite(end) && end>plan.videoDuration && Number(clip.duration)>Number(clip.trimStart||0)+Number(clip.trimEnd||0);
    const id=escapeHTML(clip.id), label=escapeHTML(clip.name);
    let html=eligible ? `<label class="mt-8"><input type="checkbox" data-track-option="extend" data-clip="${id}" ${VoiceCutCore.clipExtendsVideo(clip,project.extendVideo===true)?'checked':''}> Extend Video to Match This Audio: ${label}</label><p>The last picture is held until this audio ends. Other tracks keep their own setting.</p>` : '';
    if (clip.type==='sfx') {
      html += `<label class="mt-8"><input type="checkbox" data-track-option="replace" data-clip="${id}" ${clip.replaceAudio===true?'checked':''}> Insert Silence Before Playing This Sound Effect: ${label}</label><p>Silence only the selected tracks while this effect plays; their timeline positions do not move.</p>`;
      if (clip.replaceAudio===true) {
        const choices=[{id:'original',label:'Original video audio'},...project.clips.filter(c=>c.id!==clip.id && !c.isEnhancedOriginal).map(c=>({id:c.id,label:clipTypeLabel(c.type)+' '+c.name}))];
        const selected=Array.isArray(clip.replaceTargets)?clip.replaceTargets:[];
        html += `<fieldset><legend>Tracks to silence during ${label}</legend><p>Select one or more tracks below. No tracks are silenced until selected.</p>${choices.map(choice=>`<label><input type="checkbox" data-track-option="target" data-clip="${id}" data-target="${escapeHTML(choice.id)}" ${selected.includes(choice.id)?'checked':''}> ${escapeHTML(choice.label)}</label>`).join('')}</fieldset>`;
      }
    }
    return html;
  }
  function wireTrackOptions(container) {
    container.onchange = event => {
      const input=event.target, kind=input?.dataset?.trackOption;
      if (!kind) return;
      const clip=project.clips.find(c=>c.id===input.dataset.clip);
      if (!clip || isExporting) { renderAll(); return; }
      if (kind==='extend') clip.extendVideo=input.checked;
      else if (kind==='replace') {
        clip.replaceAudio=input.checked;
        if (input.checked && !Array.isArray(clip.replaceTargets)) clip.replaceTargets=[];
      } else if (kind==='target') {
        const targets=new Set(Array.isArray(clip.replaceTargets)?clip.replaceTargets:[]);
        if(input.checked) targets.add(input.dataset.target); else targets.delete(input.dataset.target);
        clip.replaceTargets=[...targets];
      } else return;
      const target=input.dataset.target;
      pushHistory(); renderAll();
      const again=[...container.querySelectorAll('[data-track-option]')].find(el=>el.dataset.trackOption===kind && el.dataset.clip===clip.id && el.dataset.target===target);
      again?.focus({preventScroll:true});
      announce(kind==='extend' ? `Extend video for ${clip.name} ${clip.extendVideo?'on':'off'}.` : kind==='replace' ? `Replace selected audio during ${clip.name} ${clip.replaceAudio?'on':'off'}.` : `Track ${input.checked?'selected':'unselected'} for replacement during ${clip.name}.`);
    };
  }
  function renderMusicTracks() {
    const container = $('#musicTracksList');
    const musicClips = project.clips.filter(c=>c.type==='music');
    if (musicClips.length===0) {
      container.innerHTML = '<p style="color:var(--text2)">No music tracks yet. Add music to start.</p>';
      return;
    }
    container.innerHTML = musicClips.map(c=>`
      <div class="track" role="listitem" tabindex="-1" data-track-id="${escapeHTML(c.id)}" aria-label="Music Track ${c.trackIndex || ''} clip ${escapeHTML(c.name)}. Starts at ${formatTimeVerbose(c.startTime)}. Ends at ${formatTimeVerbose(c.startTime + (c.duration - c.trimStart - c.trimEnd))}. Volume ${c.volume} percent">
        <div class="track-header"><span class="track-title">${escapeHTML(c.name)}</span><span class="badge">${c.volume}%</span></div>
        <div>Start ${formatTime(c.startTime)} | Duration ${formatTime(c.duration - c.trimStart - c.trimEnd)} | Volume ${c.volume}% | ${c.muted?'Muted':'Unmuted'}</div>
        ${trackOptionsMarkup(c)}
      </div>
    `).join('');
    wireTrackOptions(container);
  }
  function renderVoiceoverTracks() {
    const container = $('#voiceoverTracksList');
    const clips = project.clips.filter(c=>c.type==='voiceover');
    if (clips.length===0) {
      container.innerHTML = '<p style="color:var(--text2)">No voice-over tracks yet.</p>';
      return;
    }
    container.innerHTML = clips.map(c=>`
      <div class="track" role="listitem" tabindex="-1" data-track-id="${escapeHTML(c.id)}" aria-label="Voice-over Track ${c.trackIndex || ''} clip ${escapeHTML(c.name)}. Starts at ${formatTimeVerbose(c.startTime)}. Ends at ${formatTimeVerbose(c.startTime + (c.duration - c.trimStart - c.trimEnd))}. Volume ${originalClipVolume(c)} percent. Noise reduction ${c.noiseReduction}">
        <div class="track-header"><span class="track-title">${escapeHTML(c.name)}</span><span class="badge">Vol ${originalClipVolume(c)}% | NR ${c.noiseReduction}</span></div>
        <div>Start ${formatTime(c.startTime)} | Duration ${formatTime(c.duration - c.trimStart - c.trimEnd)} | Vol ${originalClipVolume(c)}% | NR ${c.noiseReduction}</div>
        ${trackOptionsMarkup(c)}
      </div>
    `).join('');
    wireTrackOptions(container);
  }
  function renderSfxTracks() {
    const container = $('#sfxTracksList');
    const clips = project.clips.filter(c=>c.type==='sfx');
    if (clips.length===0) {
      container.innerHTML = '<p style="color:var(--text2)">No sound effects yet. Add one to play over the music.</p>';
      return;
    }
    container.innerHTML = clips.map(c=>`
      <div class="track" role="listitem" tabindex="-1" data-track-id="${escapeHTML(c.id)}" aria-label="Sound effect Track ${c.trackIndex || ''} clip ${escapeHTML(c.name)}. Starts at ${formatTimeVerbose(c.startTime)}. Ends at ${formatTimeVerbose(c.startTime + (c.duration - c.trimStart - c.trimEnd))}. Volume ${c.volume} percent.">
        <div class="track-header"><span class="track-title">${escapeHTML(c.name)}</span><span class="badge">Vol ${c.volume}%</span></div>
        <div>Start ${formatTime(c.startTime)} | Duration ${formatTime(c.duration - c.trimStart - c.trimEnd)} | Vol ${c.volume}% | ${c.muted?'Muted':'Unmuted'}</div>
        ${trackOptionsMarkup(c)}
      </div>
    `).join('');
    wireTrackOptions(container);
  }
  function renderNoiseReductionTracks() {
    const container = $('#noiseReductionTracks');
    container.innerHTML = '';
    const allTracks = [
      {label:'Original Audio', value:project.originalAudio.noiseReduction, id:'orig'},
      ...project.clips.map(c=>({label:c.name, value:c.noiseReduction, id:c.id}))
    ];
    allTracks.forEach(t=>{
      const div = document.createElement('div');
      div.innerHTML = `<label>${escapeHTML(t.label)}: <select data-nr-id="${t.id}" aria-label="Noise reduction for ${escapeHTML(t.label)}">
        <option value="off" ${t.value==='off'?'selected':''}>Off</option>
        <option value="light" ${t.value==='light'?'selected':''}>Light</option>
        <option value="medium" ${t.value==='medium'?'selected':''}>Medium</option>
        <option value="strong" ${t.value==='strong'?'selected':''}>Strong</option>
        <option value="voicefocus" ${t.value==='voicefocus'?'selected':''}>Voice Focus</option>
        <option value="ultra" ${t.value==='ultra'?'selected':''}>Ultra — strongest</option>
      </select></label>`;
      container.appendChild(div);
    });
    container.querySelectorAll('select').forEach(sel=>{
      sel.addEventListener('change', (e)=>{
        const id = e.target.getAttribute('data-nr-id');
        const val = e.target.value;
        if (id==='orig') {
          project.originalAudio.noiseReduction = val;
          applyOriginalNR();
          announce(`Noise reduction for original audio set to ${val}.`);
        } else {
          const clip = project.clips.find(c=>c.id===id);
          if (clip) { clip.noiseReduction = val; createAudioNodeForClip(clip); announce(`Noise reduction for ${clip.name} set to ${val}.`); }
        }
        pushHistory();
        renderAll();
      });
    });
  }

  function renderSelectedClip() {
    const panel = $('#selectedClipPanel');
    if (!selectedClipId) { panel.classList.add('hidden'); return; }
    const clip = project.clips.find(c=>c.id===selectedClipId) || project.segments.find(s=>s.id===selectedClipId);
    if (!clip) { panel.classList.add('hidden'); return; }
    $('#selLoopMusic').classList.toggle('hidden',clip.type!=='music' || !clip.file || clip.isEnhancedOriginal);
    $('#selRepeatVoice').classList.toggle('hidden',clip.type!=='voiceover' || !clip.file || clip.isEnhancedOriginal);
    if (clip.start!==undefined && clip.end!==undefined && !clip.type) {
      // video segment
      panel.classList.remove('hidden');
      $('#selectedTrackOptions').replaceChildren();
      $('#selReplaceAudio').classList.add('hidden');
      $('#selectedClipInfo').textContent = `Video Segment. Starts at ${formatTime(clip.start)}. Ends at ${formatTime(clip.end)}. Duration ${formatTime(clip.end-clip.start)}.`;
      return;
    }
    panel.classList.remove('hidden');
    const canReplace = (clip.type==='music' || clip.type==='sfx') && !clip.isEnhancedOriginal;
    $('#selReplaceAudio').classList.toggle('hidden', !canReplace);
    $('#selReplaceAudio').setAttribute('aria-label', `Replace selected ${clip.type==='sfx'?'sound effect':'music track'}, button`);
    $('#selectedTrackOptions').innerHTML = trackOptionsMarkup(clip);
    wireTrackOptions($('#selectedTrackOptions'));
    const displayVolume = originalClipVolume(clip);
    const selectedMuted = clip.muted || (clip.isEnhancedOriginal && originalTrackMuted());
    $('#selectedClipInfo').textContent = `${clipTypeLabel(clip.type)} Track. ${clip.name}. Starts at ${formatTimeVerbose(clip.startTime)}. Ends at ${formatTimeVerbose(clip.startTime + (clip.duration - clip.trimStart - clip.trimEnd))}. Duration ${formatTimeVerbose(clip.duration - clip.trimStart - clip.trimEnd)}. Volume ${displayVolume} percent. ${selectedMuted?'Muted':'Unmuted'}. Noise reduction ${clip.noiseReduction}.`;
    $('#selStartTime').value = formatTime(clip.startTime);
    $('#selEndTime').value = formatTime(clip.startTime + (clip.duration - clip.trimStart - clip.trimEnd));
    $('#selDuration').value = formatTime(clip.duration - clip.trimStart - clip.trimEnd);
    $('#selVolumeSlider').value = displayVolume;
    $('#selVolumeNumber').value = displayVolume;
    $('#selVolumeText').textContent = displayVolume+'%';
    $('#selVolumeSlider').setAttribute('aria-valuetext', `Volume ${displayVolume} percent`);
    $('#selNoiseReduction').value = clip.noiseReduction;
    $('#selFadeIn').value = clip.fadeIn;
    $('#selFadeOut').value = clip.fadeOut;
    if ($('#fadeInCustom')) { $('#fadeInCustom').value = String(clip.fadeIn || 0); $('#fadeInCustomVal').textContent = (clip.fadeIn || 0) + 's'; }
    if ($('#fadeOutCustom')) { $('#fadeOutCustom').value = String(clip.fadeOut || 0); $('#fadeOutCustomVal').textContent = (clip.fadeOut || 0) + 's'; }
    $('#selMute').setAttribute('aria-pressed', selectedMuted?'true':'false');
    $('#selMute').textContent = selectedMuted?'Unmute':'Mute';
  }

  function selectClip(id) {
    selectedClipId = id;
    renderAll();
    const clip = project.clips.find(c=>c.id===id);
    if (clip) {
      announce(`${clipTypeLabel(clip.type)} Track ${clip.trackIndex||''}. ${clip.name}. Starts at ${formatTimeVerbose(clip.startTime)}. Ends at ${formatTimeVerbose(clip.startTime + (clip.duration - clip.trimStart - clip.trimEnd))}. Volume ${originalClipVolume(clip)} percent. ${(clip.muted || (clip.isEnhancedOriginal && originalTrackMuted()))?'Muted':'Unmuted'}. Noise reduction ${clip.noiseReduction}.`);
      $('#selectedClipPanel').focus();
    } else {
      const seg = project.segments.find(s=>s.id===id);
      if (seg) announce(`Video segment selected. Starts at ${formatTimeVerbose(seg.start)}. Ends at ${formatTimeVerbose(seg.end)}.`);
    }
  }

  function projectAudioDurationPlan() {
    try {
      const ranges = VoiceCutCore.ranges(project);
      const kept = VoiceCutCore.keptRangesDuration(ranges, VoiceCutCore.speedRangesOf(project));
      // Enhanced original is aligned to source-video time, not the kept
      // overlay timeline, and cannot extend past the source picture.
      return VoiceCutCore.individualAudioDurationPlan(kept, project.clips.filter(c => !c.isEnhancedOriginal), project.extendVideo === true);
    } catch (e) { return null; }
  }
  function updateExportSummary() {
    const plan = projectAudioDurationPlan();
    const summary = $('#exportSummary');
    const musicCount = project.clips.filter(c=>c.type==='music').length;
    const voiceCount = project.clips.filter(c=>c.type==='voiceover').length;
    const sfxCount = project.clips.filter(c=>c.type==='sfx').length;
    const totalDuration = VoiceCutCore.retainedDuration(project);
    const freezeDuration = (project.freezes || []).reduce((sum, f) => sum + (Number.isFinite(f.hold) && f.hold > 0 ? f.hold : 0), 0);
    const outputDuration = (plan ? plan.outputDuration : totalDuration) + freezeDuration;
    summary.innerHTML = `
      Video duration: ${formatTime(totalDuration)}<br>
      Expected export duration: ${formatTime(outputDuration)}<br>
      Resolution: ${project.resolution}p<br>
      Shape: ${exportShapeLabel()}<br>
      Frame rate: ${project.fps} fps<br>
      Format: ${project.format.toUpperCase()}<br>
      Crop: ${project.crop?.preset||'original'} • Rotation: ${project.rotation||0}° • Freeze frames: ${(project.freezes||[]).length}<br>
      Audio tracks: Original Audio (${originalTrackMuted() ? 'Muted' : originalTrackVolume() + '%'}) + ${musicCount} music + ${voiceCount} voice-over + ${sfxCount} sound effects<br>
      Ducking: ${project.ducking.enabled?'On at '+project.ducking.level+'%':'Off'}<br>
      Export audio boost (1.5×): ${project.exportNormalize?'On':'Off'}<br>
      Estimated file size: ${Math.round(outputDuration* (project.resolution==='1080'?2.5:1.5))} MB (approx)
    `;
  }

  // Video handling
  // Re-attach the video file without losing edits: segments, clips, captions
  // and settings all stay; only the missing picture comes back.
  function reconnectVideoFile(file) {
    if (!file) return;
    project.videoFile = file;
    project.videoUrl = URL.createObjectURL(file);
    video.src = project.videoUrl;
    video.load();
    $('#videoPlaceholder').classList.add('hidden');
    video.addEventListener('loadedmetadata', () => {
      const stored = Number(project.duration) || 0;
      if (stored > 0 && Math.abs(video.duration - stored) > 2) {
        announce(`Video reconnected, but its length ${formatTimeVerbose(video.duration)} does not match this project ${formatTimeVerbose(stored)}. Pick the original file for correct timing.`, true);
      } else {
        announce('Video reconnected. All your edits are intact. You can play and export now.');
      }
      pushHistory(); renderAll(); ensureVoiceCurve();
    }, {once:true});
    video.addEventListener('error', videoLoadError, {once:true});
  }

  // ---- Merge videos (home screen): join clips in picked order, gapless ----
  let mergeFiles = [], mergeCancelled = false, mergeRunning = false;
  // Gap inserted between merged clips: 0 means join straight together.
  function mergeGapSeconds() {
    const sel = $('#mergeGap');
    if (!sel) return 0;
    if (sel.value === 'custom') {
      const v = parseFloat($('#mergeGapCustom') && $('#mergeGapCustom').value);
      if (!isFinite(v) || v <= 0) return 0;
      return Math.min(60, v);
    }
    const n = parseFloat(sel.value);
    return isFinite(n) && n > 0 ? Math.min(60, n) : 0;
  }
  function syncMergeGapControls() {
    const sel = $('#mergeGap'), wrap = $('#mergeGapCustomWrap');
    if (!sel || !wrap) return;
    const custom = sel.value === 'custom';
    wrap.classList.toggle('hidden', !custom);
    if (custom && $('#mergeGapCustom')) {
      $('#mergeGapCustom').removeAttribute('aria-hidden');
    }
    const g = mergeGapSeconds();
    announce(g > 0
      ? (custom ? 'Custom gap of ' + g + ' seconds between clips.' : 'Gap of ' + g + ' seconds between clips.')
      : 'No gap. Clips join straight together.');
  }
  // Silence at clip edges: kept exactly as recorded unless the user asks for
  // it to be removed. Removal only ever cuts quiet, never real sound.
  function mergeSilenceMode() {
    const sel = $('#mergeSilence');
    return sel && sel.value === 'remove' ? 'remove' : 'keep';
  }
  function syncMergeSilenceControls() {
    announce(mergeSilenceMode() === 'remove'
      ? 'Silence at the start and end of each clip will be removed, so the clips meet with no quiet stretch between them.'
      : 'Clips keep the silence at their start and end, exactly as recorded.');
  }
  function showMergePanel(fs) {
    if (mergeRunning) return;
    mergeFiles = fs; mergeCancelled = false;
    const list = $('#mergeFileList'); list.innerHTML = '';
    fs.forEach((f, i) => {
      const li = document.createElement('li');
      li.textContent = 'Clip ' + (i + 1) + ': ' + (f.name || 'clip') + ', ' + (f.size > 1048576 ? (Math.round(f.size / 104857.6) / 10) + ' MB' : Math.max(1, Math.round(f.size / 1024)) + ' KB');
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label', `Remove clip ${i+1}: ${f.name || 'clip'}`);
      remove.addEventListener('click', () => showMergePanel(mergeFiles.filter((_,index) => index !== i)));
      li.append(' ',remove);
      list.appendChild(li);
    });
    $('#mergePanel').classList.remove('hidden');
    $('#mergeProgress').style.display = 'none'; $('#mergeProgress').value = 0;
    $('#mergeStatus').textContent = '';
    $('#btnStartMerge').disabled = fs.length < 2; $('#btnCancelMerge').disabled = false;
    $('#mergeStatus').textContent = fs.length < 2 ? 'Add at least two clips from Files or Saved Projects.' : `${fs.length} clips ready. They will merge in the order listed.`;
    $('#mergeHeading').focus();
  }
  async function showMergeProjectPicker() {
    const button = $('#btnMergeShowProjects'), picker = $('#mergeProjects');
    const open = picker.classList.contains('hidden');
    picker.classList.toggle('hidden', !open);
    button.setAttribute('aria-expanded',String(open));
    if (!open) return;
    const select = $('#mergeProjectSelect'), add = $('#btnMergeAddProject');
    add.disabled = true;
    select.replaceChildren();
    try {
      const projects = await VoiceCutStorage.list();
      for (const project of projects) select.add(new Option(project.name,project.id));
      if (projects.length) { add.disabled = false; if (!picker.classList.contains('hidden')) select.focus(); }
      else $('#mergeStatus').textContent = 'No saved projects. You can add clips from Files.';
    } catch { $('#mergeStatus').textContent = 'Could not read your saved projects. You can add clips from Files.'; }
  }
  async function addMergeProjectVideo() {
    const button = $('#btnMergeAddProject');
    if (mergeRunning || button.disabled) return;
    button.disabled = true;
    try {
      const saved = await VoiceCutStorage.get($('#mergeProjectSelect').value);
      if (!(saved.videoFile instanceof Blob) || !saved.videoFile.size) throw new Error('This project has no source video.');
      if (mergeRunning || $('#mergePanel').classList.contains('hidden')) return;
      const videoFile = saved.videoFile instanceof File ? saved.videoFile : new File([saved.videoFile],`${saved.name || 'Project'}.mp4`,{type:saved.videoFile.type});
      showMergePanel([...mergeFiles,videoFile]);
    } catch (e) { $('#mergeStatus').textContent = e.message || 'Could not add the project video.'; }
    finally { button.disabled = false; }
  }
  async function startMerge() {
    if (mergeRunning || mergeFiles.length < 2) return;
    if (!window.VoiceCutMerge || !window.VoiceCutMerge.mergeMp4Files) { announce('Merging did not load. Reload the app and try again.', true); return; }
    mergeRunning = true; mergeCancelled = false;
    $('#btnStartMerge').disabled = true;
    const sourceControls = $$('#mergePanel button:not(#btnCancelMerge):not(#btnStartMerge)').filter(b => !b.disabled);
    sourceControls.forEach(b => b.disabled = true);
    $('#mergeProgress').style.display = 'block';
    let lastPct = -1;
    let mergeFailed = false;
    try {
      const gapSeconds = mergeGapSeconds();
      const res = await window.VoiceCutMerge.mergeMp4Files(mergeFiles, {
        gapSeconds: gapSeconds,
        silenceMode: mergeSilenceMode(),
        isCancelled: () => mergeCancelled,
        onProgress: (frac, label) => {
          const pct = Math.max(0, Math.min(100, Math.round(frac * 100)));
          $('#mergeProgress').value = pct;
          $('#mergeStatus').textContent = label + '. ' + pct + ' percent.';
          if (pct >= lastPct + 15 || pct === 100) { lastPct = pct; announce(label + '. ' + pct + ' percent.'); }
        },
      });
      if (res.single) { announce('One clip picked. Opening it.', true); loadVideoFile(res.file); }
      else {
        try { window.VoiceCutDebug = window.VoiceCutDebug || {}; window.VoiceCutDebug.lastMergeBlob = res.file; } catch (e) {}
        try { console.log('[VoiceCut merge] ' + JSON.stringify({ clips: res.count, durationSec: Math.round(res.durationSec * 100) / 100, mixedSizes: res.mixedSizes, bytes: res.file.size })); } catch (e) {}
        announce('Merged ' + res.count + ' clips into one video, ' + formatTimeVerbose(res.durationSec) + '.' + (res.mixedSizes ? ' Clips had different sizes, so smaller clips have black bars.' : '') + (res.gapSeconds > 0 ? ' Each clip is followed by ' + res.gapSeconds + ' seconds of silence and a black screen.' : '') + (res.silenceRemovedSec > 0 ? ' Removed ' + (Math.round(res.silenceRemovedSec * 10) / 10) + ' seconds of silence from the edges of the clips.' : ''), true);
        loadVideoFile(res.file);
      }
    } catch (e) {
      if (e && e.cancelled) announce('Merge cancelled.', true);
      else {
        mergeFailed = true;
        const msg = (e && e.message ? e.message : 'Merging failed.') + ' (Merge supports H.264 MP4/MOV clips with AAC or Opus sound.)';
        $('#mergeStatus').textContent = msg;
        announce(msg, true);
      }
    } finally {
      mergeRunning = false;
      $('#mergeProgress').style.display = 'none';
      sourceControls.forEach(b => b.disabled = false);
      $('#btnStartMerge').disabled = false;
      if (!mergeFailed) {
        mergeFiles = [];
        $('#mergePanel').classList.add('hidden');
      }
    }
  }
  function cancelMerge() {
    if (mergeRunning) { mergeCancelled = true; $('#mergeStatus').textContent = 'Cancelling.'; $('#btnCancelMerge').disabled = true; }
    else { mergeFiles = []; $('#mergePanel').classList.add('hidden'); announce('Merge cancelled.', true); }
  }

  // ---- Time steppers: every time control gets -/+ buttons ----
  function stepperControlName(el) {
    const aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria) return aria.split(',')[0].trim();
    if (el.id) { const lab = document.querySelector('label[for="' + el.id + '"]'); if (lab) return lab.textContent.trim(); }
    return 'Time';
  }
  function stepperFire(el) {
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function stepperTimeWord(sec) {
    if (sec >= 60) { const m = Math.round(sec / 60); return m + (m === 1 ? ' minute' : ' minutes'); }
    return sec + (sec === 1 ? ' second' : ' seconds');
  }
  function addTimeSteppers() {
    const timeTargets = [
      { id: 'delRangeStart', steps: [60, 1] }, { id: 'delRangeEnd', steps: [60, 1] },
      { id: 'speedRangeStart', steps: [60, 1] }, { id: 'speedRangeEnd', steps: [60, 1] },
      { id: 'trimStartInput', steps: [60, 1] }, { id: 'trimEndInput', steps: [60, 1] },
      { id: 'freezeSeconds', steps: [1] },
      { id: 'captionStart', steps: [1, 0.1] }, { id: 'captionEnd', steps: [1, 0.1] },
    ];
    const selectTargets = ['duckingSilenceWait', 'silenceSeconds', 'skipAmountSelect', 'fadeInSelect', 'fadeOutSelect'];
    const mkBtn = (text, label, fn) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'vc-stepper-btn';
      b.textContent = text; b.setAttribute('aria-label', label);
      b.addEventListener('click', fn);
      return b;
    };
    const stepLabel = (st) => st >= 60 ? (st / 60) + 'm' : st + 's';
    for (const t of timeTargets) {
      const el = document.getElementById(t.id);
      if (!el || (el.nextElementSibling && el.nextElementSibling.classList.contains('vc-stepper'))) continue;
      const name = stepperControlName(el);
      const group = document.createElement('span');
      group.className = 'vc-stepper'; group.setAttribute('role', 'group'); group.setAttribute('aria-label', name + ' adjust');
      const adjust = (delta) => () => {
        if (el.type === 'number') {
          const cur = parseFloat(el.value) || 0;
          let next = cur + delta;
          if (el.min !== '') next = Math.max(parseFloat(el.min), next);
          if (el.max !== '') next = Math.min(parseFloat(el.max), next);
          const step = el.step && el.step !== 'any' ? parseFloat(el.step) : 1;
          const prec = (String(step).split('.')[1] || '').length;
          next = Math.round(next * Math.pow(10, prec)) / Math.pow(10, prec);
          el.value = next;
          stepperFire(el);
          announce(name + ' ' + next);
        } else {
          const cur = parseTime(el.value) || 0;
          const next = Math.max(0, cur + delta);
          const long = ((el.value.match(/:/g) || []).length >= 2) || next >= 3600;
          el.value = long ? formatTime(next) : formatTime(next).slice(3);
          stepperFire(el);
          announce(name + ' ' + formatTimeVerbose(next));
        }
      };
      for (const st of t.steps) group.appendChild(mkBtn('\u2212' + stepLabel(st), name + ', decrease by ' + stepperTimeWord(st), adjust(-st)));
      for (const st of t.steps.slice().reverse()) group.appendChild(mkBtn('+' + stepLabel(st), name + ', increase by ' + stepperTimeWord(st), adjust(st)));
      el.after(group);
    }
    for (const id of selectTargets) {
      const el = document.getElementById(id);
      if (!el || (el.nextElementSibling && el.nextElementSibling.classList.contains('vc-stepper'))) continue;
      const name = stepperControlName(el);
      const group = document.createElement('span');
      group.className = 'vc-stepper'; group.setAttribute('role', 'group'); group.setAttribute('aria-label', name + ' adjust');
      const move = (dir) => () => {
        const next = Math.min(el.options.length - 1, Math.max(0, el.selectedIndex + dir));
        const changed = next !== el.selectedIndex;
        el.selectedIndex = next;
        if (!changed) { announce(name + ' ' + (el.options[next] ? el.options[next].text : '')); return; }
        stepperFire(el);
        // Fade change handlers announce the applied value or the real error.
        // Do not overwrite either with a second, potentially false message.
        if (id !== 'fadeInSelect' && id !== 'fadeOutSelect')
          announce(name + ' ' + (el.options[el.selectedIndex] ? el.options[el.selectedIndex].text : ''));
      };
      group.appendChild(mkBtn('\u2212', name + ', previous choice', move(-1)));
      group.appendChild(mkBtn('+', name + ', next choice', move(1)));
      el.after(group);
    }
  }
  function loadVideoFile(file, onLoaded) {
    if (isExporting) { announce('Wait until export finishes before changing the video.', true); return; }
    if (!file) return;
    if (file.size > 2 * 1024 * 1024 * 1024) { announce('Use a video under 2 GB. Larger files can exhaust device memory.',true); return; }
    currentRequest?.abort(); mediaEpoch++; lastTranscriptWords = []; openingIndex = null; markedPreviewEnd = null; activeClipSound = null;
    pauseAllAudio();
    project.captions = [];
    project.trimStart = 0;
    project.markStart = null;
    project.markEnd = null;
    project.openingClips = [];
    project.clipAudioRanges = [];
    openingIndex = null;
    project.freezes = [];
    project.speedRanges = [];
    project.musicAutoFade = { enabled: false, duration: 2 };
    project.autoProcessingMigrated = true;
    voiceCurve = null; voiceCurveKey = ''; duckSilenceStart = null;
    project.originalAudio.enhanced = false; project.originalAudio.muted = false;
    project.originalAudio.noiseReduction = 'off'; // Never auto-reduce noise unless user selects it!
    project.clips = project.clips.filter(c => !c.id.startsWith('enhanced_original_'));
    historyStack = []; historyIndex = -1;
    project.videoFile = file;
    project.videoUrl = URL.createObjectURL(file);
    video.src = project.videoUrl;
    video.load();
    video.addEventListener('loadedmetadata', async () => {
      // Audio-only uploads (voice recordings saved as MP4) have no picture:
      // say so for sighted helpers instead of showing a wrong empty player.
      if (!(video.videoWidth > 0) && Number.isFinite(video.duration) && video.duration > 0) {
        $('#videoPlaceholder').querySelector('p').textContent = 'Audio file loaded. No video picture.';
        $('#videoPlaceholder').classList.remove('hidden');
      } else {
        $('#videoPlaceholder').classList.add('hidden');
      }
      project.duration = video.duration;
      project.trimEnd = video.duration;
      project.segments = [{id:uid(), start:0, end:video.duration, label:'Full Video'}];
      project.id = 'proj_'+Date.now();
      captionDefaults();
      applyPrefsToProject(true);
      if (typeof onLoaded === 'function') {
        try { await onLoaded(); } catch (e) { console.warn('Post-load callback error:', e); }
      }
      pushHistory();
      renderAll();
      announce(`Video loaded successfully. Duration ${formatTimeVerbose(video.duration)}.`, true);
      ensureVoiceCurve();
      openEditor(); showEditorPanel('home',true);
      $('#section-video').scrollIntoView({behavior:'smooth'});
      autoSave();
    }, {once:true});
    video.addEventListener('error', videoLoadError, {once:true});
  }
  function videoLoadError() {
    announce('Video load failed. Try MP4 at 1080p.', true);
  }

  function clipTypeLabel(type) { return type==='music' ? 'Music' : type==='sfx' ? 'Sound effect' : 'Voice-over'; }
  // Enhanced-original clips replace the video element, whose muted flag is
  // an internal double-playback guard. Keep the user's mute separate.
  function originalTrackMuted() {
    const original = project.originalAudio || {};
    return original.enhanced ? (original.enhancedMuted === true || project.clips.some(c => c.isEnhancedOriginal && c.muted)) : original.muted === true;
  }
  function originalClipVolume(clip) {
    const original = project.originalAudio || {};
    return clip.isEnhancedOriginal && original.enhancedUsesOriginalVolume === true ? original.volume : clip.volume;
  }
  // For projects saved by older versions, the processed clip's gain was
  // authoritative. Display that actual value until the user changes it.
  function originalTrackVolume() {
    const clip = project.originalAudio?.enhanced && project.clips.find(c => c.isEnhancedOriginal);
    return clip ? originalClipVolume(clip) : project.originalAudio.volume;
  }
  function setOriginalTrackVolume(value) {
    project.originalAudio.volume = Math.max(0, Math.min(100, Number(value) || 0));
    if (project.originalAudio.enhanced) project.originalAudio.enhancedUsesOriginalVolume = true;
  }
  function toggleOriginalTrackMute() {
    if (project.originalAudio.enhanced) {
      const wasMuted = originalTrackMuted();
      project.originalAudio.enhancedMuted = !wasMuted;
      for (const clip of project.clips) if (clip.isEnhancedOriginal) clip.muted = false;
    } else project.originalAudio.muted = !project.originalAudio.muted;
  }
  // Original synthesized sounds: no external audio assets or network access.
  const soundCatalog = [
    ['Soft Sad Piano', 'music', 'sad emotional reflective piano', 8, [220,261.63,329.63,196,246.94,293.66,174.61,220,261.63,196,246.94,329.63]],
    ['Warm Ambient Bed', 'music', 'calm background meditation warm', 8, [130.81,164.81,196,146.83,174.61,220,110,130.81,164.81,98,123.47,146.83]],
    ['Soft Descending Chime', 'sfx', 'sad sigh disappointed chime notification', 1.4, [493.88,392,293.66]],
    ['Success Chime', 'sfx', 'positive notification bell success', 1.1, [392,493.88,587.33]],
    ['Transition Whoosh', 'sfx', 'transition swipe motion whoosh', 0.55, []],
    ['Hopeful Arpeggio', 'music', 'bright uplifting vlog piano', 10, [261.63,329.63,392,293.66,369.99,440,329.63,392,493.88,349.23,440,523.25]],
    ['Suspense Pulse', 'music', 'dramatic dark tension mystery low', 8, [55,82.41,110,51.91,77.78,103.83,49,73.42,98,46.25,69.30,92.50]],
    ['Gentle Lullaby', 'music', 'gentle mellow dreamy sleep bells', 12, [392,493.88,587.33,329.63,392,523.25,293.66,369.99,440,261.63,329.63,392]],
    ['Digital Click', 'sfx', 'interface button tap click', 0.18, [1400]],
    ['Countdown Beeps', 'sfx', 'timer beep countdown cue', 1.8, [660,660,990]],
    ['Error Alert', 'sfx', 'wrong error buzzer fail warning', 0.65, [220,155]],
    ['Rising Reveal', 'sfx', 'intro title transition rise magical', 1.3, [261.63,329.63,392,523.25]],
    ['Air Sweep', 'sfx', 'wind air sweep atmosphere whoosh', 1.8, []],
    ['Soft Impact', 'sfx', 'hit thump bass impact transition', 0.4, [80]],
  ];
  let libraryKind, libraryPosition, libraryProject, libraryPreview, libraryPreviewUrl;
  function stopLibraryPreview() {
    libraryPreview?.pause(); libraryPreview = null;
    if (libraryPreviewUrl) URL.revokeObjectURL(libraryPreviewUrl);
    libraryPreviewUrl = null;
  }
  function synthesizeLibrarySound(entry) {
    const [name,type,,duration,notes] = entry, sr = 44100;
    const buffer = new AudioBuffer({sampleRate:sr, length:Math.round(duration*sr), numberOfChannels:1});
    const samples = buffer.getChannelData(0);
    let noise = 0, seed = 218972;
    for (let i=0;i<samples.length;i++) {
      const t=i/sr, fade=Math.min(1,t/0.02,(duration-t)/0.085);
      let value=0;
      if (!notes.length) {
        seed = (Math.imul(seed,1664525)+1013904223) >>> 0;
        const raw = seed/2147483648-1;
        noise += (raw-noise)*(0.025+0.23*t/duration);
        value = (noise + 0.25*raw)*Math.sin(Math.PI*t/duration)*0.32;
      } else {
        const step = type === 'music' ? duration/4 : duration/notes.length;
        for (let j=0;j<notes.length;j++) {
          const dt=t-(type==='music' ? Math.floor(j/3)*step+(j%3)*0.13 : j*step);
          if (dt<0) continue;
          const x=2*Math.PI*notes[j]*dt;
          value += Math.min(1,dt/0.018)*Math.exp(-dt*(type==='music'?2:8))*(Math.sin(x)+0.18*Math.sin(x*2))*0.16;
        }
      }
      samples[i]=value*fade;
    }
    return new File([audioBufferToWavBlob(buffer)],`${name}.wav`,{type:'audio/wav'});
  }
  function renderSoundLibrary() {
    const words=$('#soundLibrarySearch').value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const results=$('#soundLibraryResults'); results.replaceChildren();
    for (const entry of soundCatalog) {
      const [name,type,tags]=entry;
      if (!words.every(word=>`${name} ${type} ${tags}`.toLowerCase().includes(word))) continue;
      const row=document.createElement('li'); row.textContent=`${name} (${type==='music'?'music':'sound effect'}) `;
      const preview=document.createElement('button'); preview.type='button'; preview.textContent=`Preview ${name}`;
      preview.addEventListener('click',async()=>{
        stopLibraryPreview(); libraryPreviewUrl=URL.createObjectURL(synthesizeLibrarySound(entry));
        libraryPreview=new Audio(libraryPreviewUrl);
        try { await libraryPreview.play(); } catch { $('#soundLibraryStatus').textContent='Preview could not play.'; }
      });
      const add=document.createElement('button'); add.type='button'; add.textContent=`Add ${name}`;
      add.addEventListener('click',async()=>{
        if (isExporting || project.id!==libraryProject) return;
        const file=synthesizeLibrarySound(entry), position=libraryPosition;
        $('#soundLibraryDialog').close();
        try { await addAudioFile(file,type,position); } catch (e) { announce(e.message,true); }
      });
      row.append(preview,' ',add); results.append(row);
    }
    $('#soundLibraryStatus').textContent=results.children.length?`${results.children.length} sounds found.`:'No matching sounds.';
  }
  function openSoundLibrary(type) {
    if (isExporting) return;
    if (video && !video.paused) pauseVideo();
    libraryKind=type; libraryPosition=video.currentTime || 0; libraryProject=project.id;
    $('#soundLibrarySearch').value=''; $('#soundLibraryCatalog').classList.add('hidden');
    $('#soundLibraryBrowse').setAttribute('aria-expanded','false'); $('#soundLibraryStatus').textContent='';
    $('#soundLibraryDialog').showModal();
  }
  function extendSelectedAudio(loop) {
    const clip=project.clips.find(c=>c.id===selectedClipId);
    if (isExporting || !clip?.file || clip.isEnhancedOriginal || (loop ? clip.type!=='music' : clip.type!=='voiceover')) {
      announce(loop?'Select an imported music track first.':'Select a recorded or imported voiceover first.',true); return;
    }
    const span=clip.duration-(clip.trimStart||0)-(clip.trimEnd||0);
    const start=clip.startTime+span;
    const nextMusic=project.clips.filter(c=>c.type==='music' && c.id!==clip.id && c.startTime>=start-0.001).reduce((end,c)=>Math.min(end,c.startTime),Infinity);
    const remaining=loop?Math.min(VoiceCutCore.retainedDuration(project),nextMusic)-start:span;
    if (!(span>0.02 && remaining>0.02)) { announce('There is no room for another copy.',true); return; }
    const copies=Math.ceil((remaining-0.000001)/span);
    if (copies>100) { announce('This would add more than 100 copies. Choose a longer music clip.',true); return; }
    if (project.clips.some(c=>c.type===clip.type && c.id!==clip.id && c.startTime<start+remaining-0.01 && c.startTime+c.duration-(c.trimStart||0)-(c.trimEnd||0)>start+0.01)) {
      announce('Another clip of this type already overlaps the repeat. Move or trim it first.',true); return;
    }
    for(let i=0;i<copies;i++) {
      const length=Math.min(span,remaining-i*span);
      const copy={...clip,id:uid(),name:`${clip.name} · repeat ${i+1}`,startTime:start+i*span,trimEnd:(clip.trimEnd||0)+span-length,trackIndex:VoiceCutCore.nextTrackIndex(project.clips.filter(c=>c.type===clip.type).map(c=>c.trackIndex)),extendVideo:!loop,replaceAudio:false,replaceTargets:[]};
      project.clips.push(copy); createAudioNodeForClip(copy);
    }
    pushHistory(); renderAll(); announce(loop?`Added ${copies} music ${copies===1?'repeat':'repeats'}.`:'The trimmed voice range now plays twice.');
  }

  async function addAudioFile(file, type='music', position=video.currentTime || 0) {
    if (!file) return;
    return new Promise((resolve, reject) => {
      ensureAudioContext();
      const url = URL.createObjectURL(file);
      const audio = new Audio();
      audio.src = url;
      let settled = false;
      const settle = () => { if (settled) return; settled = true; resolve(); };
      audio.addEventListener('error', () => { if (settled) return; settled = true; URL.revokeObjectURL(url); announce('Audio cannot be decoded by this browser.', true); reject(new Error('Audio cannot be decoded by this browser.')); }, {once:true});
      audio.addEventListener('loadedmetadata', async ()=>{
        try {
          if (!Number.isFinite(audio.duration)) {
            try {
              const decoded = await ensureAudioContext().decodeAudioData(await file.arrayBuffer());
              Object.defineProperty(audio, 'duration', {value: decoded.duration});
            } catch { announce('Could not determine recording duration. Try importing another audio format.',true); settle(); return; }
          }
          // Freed track numbers are reused (2.39): deleting Track 1 frees 1.
          const nextTrackIndex = VoiceCutCore.nextTrackIndex(project.clips.filter(c=>c.type===type).map(c=>c.trackIndex));
          // Overlay clips live on the KEPT timeline, but the playhead reports a
          // position in the original video. Map it, or a song dropped after a
          // deleted range would land seconds late or never play at all.
          const startTime = keptTimeAt(position);
          const clip = {
            id: uid(),
            name: file.name.replace(/\.[^/.]+$/,''),
            type,
            file,
            url,
            startTime,
            trimStart: 0,
            trimEnd: 0,
            duration: audio.duration || 60,
            // Uploaded audio must sound exactly like the original file: the
            // volume chosen in Settings (full by default), no effects. Users
            // lower it themselves with the slider.
            volume: defaultClipVolume(),
            muted: false,
            fadeIn: 0,
            fadeOut: 0,
            noiseReduction: 'off',
            extendVideo: false,
            replaceAudio: false,
            replaceTargets: [],
            trackIndex: nextTrackIndex
          };
          // A new song stops the previous one: earlier music ends where this
          // starts. The gap is measured on the KEPT timeline, because deleted
          // video ranges take no time, so a cut can never leave a silent hole
          // or chop the earlier song in the wrong place.
          let stopped = 0;
          if (type==='music') for (const c of project.clips.filter(c=>c.type==='music')) {
            const audibleEnd = c.startTime + (c.duration - c.trimStart - c.trimEnd);
            if (c.startTime < startTime && audibleEnd > startTime + 0.05) {
              // Both starts are KEPT-timeline seconds, so the overlap is a plain
              // subtraction. Mapping the earlier song's start through the player
              // timeline again cut it in the wrong place after deleted parts.
              const gap = Math.max(0, startTime - c.startTime);
              c.trimEnd = Math.max(0, Math.min(c.duration - c.trimStart, c.duration - c.trimStart - gap));
              stopped++;
            }
          }
          project.clips.push(clip);
          selectedClipId = clip.id;
          pushHistory();
          flushSaveNow(true, { quietStatus: true });
          renderAll();
          if (editorPanel === 'audio') showAudioSub(type === 'sfx' ? 'sfx' : type === 'music' ? 'music' : 'voiceover', true);
          else showEditorPanel('clips', true);
          announce(`${clipTypeLabel(type)} Track ${nextTrackIndex} added at ${formatTimeVerbose(startTime)}. ${clip.name}. Duration ${formatTimeVerbose(clip.duration)}. Volume ${clip.volume} percent.${stopped?` Previous song stopped here.`:''}`);
          // Auto play preview?
          createAudioNodeForClip(clip);
          if (editorPanel === 'audio') {
            const list = document.getElementById(type === 'sfx' ? 'sfxTracksList' : type === 'music' ? 'musicTracksList' : 'voiceoverTracksList');
            const track = [...(list?.querySelectorAll('[data-track-id]') || [])].find(el => el.dataset.trackId === clip.id);
            (track?.querySelector('[data-track-option]') || track)?.focus();
          } else $('#selectedClipPanel')?.focus();
          settle();
        } catch (e) { if (settled) return; settled = true; reject(e); }
      }, {once:true});
      // If metadata is already ready (cached audio), the event may have fired
      // before the listener was added: resolve immediately so callers don't hang.
      if (audio.readyState >= 1) settle();
    });
  }

  function applyVolumeToAllMusic() {
    const sel = project.clips.find(c=>c.id===selectedClipId && c.type==='music') || project.clips.find(c=>c.type==='music');
    if (!sel) { announce('Add a song first.', true); return; }
    for (const c of project.clips.filter(c=>c.type==='music')) {
      c.volume = sel.volume;
      const n = audioNodes.get(c.id);
      if (n) n.gain.gain.value = c.muted?0:c.volume/100;
    }
    pushHistory(); renderAll();
    announce(`Volume ${sel.volume} percent applied to all songs.`);
  }
  async function renderVoiceFilter(buffer, filter) {
    const rate = VoiceCutCore.VOICE_FILTERS[filter] || 1;
    const sr = buffer.sampleRate;
    const tail = filter === 'echo' ? Math.ceil(sr * 1.5) : 0; // room for the repeats to fade
    const len = Math.max(1, Math.ceil(buffer.length / rate)) + tail;
    const off = new OfflineAudioContext(buffer.numberOfChannels, len, sr);
    const src = off.createBufferSource();
    src.buffer = buffer; src.playbackRate.value = rate;
    let head = src;
    const ringMod = (freq, depth) => {
      const mod = off.createGain(); mod.gain.value = 1 - depth;
      const amt = off.createGain(); amt.gain.value = depth;
      const osc = off.createOscillator(); osc.type = 'square'; osc.frequency.value = freq;
      osc.connect(amt); amt.connect(mod.gain);
      head.connect(mod); head = mod;
      osc.start(0); osc.stop(len / sr);
    };
    if (filter==='alien') {
      const lfo = off.createOscillator(); lfo.frequency.value = 7;
      const lfoGain = off.createGain(); lfoGain.gain.value = 0.25;
      lfo.connect(lfoGain); lfoGain.connect(src.playbackRate);
      lfo.start(0); lfo.stop(len / sr);
      ringMod(90, 0.25);
    } else if (filter==='robot') {
      ringMod(45, 0.5);
    }
    if (filter === 'echo') {
      // Real echo: one 280ms delay loop with decaying feedback plus the dry voice.
      const dry = off.createGain(); dry.gain.value = 0.85;
      const delay = off.createDelay(1.0); delay.delayTime.value = 0.28;
      const fb = off.createGain(); fb.gain.value = 0.38;
      const wet = off.createGain(); wet.gain.value = 0.45;
      head.connect(dry); dry.connect(off.destination);
      head.connect(delay); delay.connect(fb); fb.connect(delay);
      delay.connect(wet); wet.connect(off.destination);
    } else {
      head.connect(off.destination);
    }
    src.start(0);
    return off.startRendering();
  }
  window.VoiceCutTestAudio = { renderVoiceFilter };
  async function previewVoiceFilter() {
    const filter = $('#voiceFilterSelect').value;
    const statusEl = $('#voiceFilterStatus');
    const clip = project.clips.find(c=>c.id===selectedClipId && c.type==='voiceover') || project.clips.find(c=>c.type==='voiceover' && !c.muted) || project.clips.find(c=>c.type==='voiceover');
    if (!clip || !(clip.file || clip.url)) { const m='Record or select a voice-over first.'; statusEl.textContent=m; announce(m,true); return; }
    if (!filter || filter==='none') { const m='Choose a voice effect first.'; statusEl.textContent=m; announce(m,true); return; }
    if (cleanupBusy || captionRequestBusy || isExporting) { announce('Wait for the current operation to finish.', true); return; }
    statusEl.textContent = 'Changing voice…'; announce('Changing voice.');
    try {
      const file = clip.file || await (await fetch(clip.url)).blob();
      const decoded = await decodeAudioFile(file);
      const changed = await renderVoiceFilter(decoded, filter);
      const blob = audioBufferToWavBlob(changed);
      const enhancedUrl = URL.createObjectURL(blob);
      const originalUrl = URL.createObjectURL(file);
      currentAIJob = {type:'clip', clipId:clip.id, enhancedBlob:blob, enhancedBuffer:changed, enhancedUrl, originalUrl, level:'voice-'+filter, provider:'Voice filter', epoch:mediaEpoch};
      $('#aiCurrentFile').textContent = clip.name;
      const prog = $('#aiProgressText'); if (prog) prog.textContent = '';
      $('#aiOriginalAudio').src = originalUrl; $('#aiEnhancedAudio').src = enhancedUrl;
      $('#aiBeforeAfter').classList.remove('hidden'); $('#btnApplyEnhanced').classList.remove('hidden');
      $('#btnCloseAI').classList.remove('hidden');
      $('#aiResultText').textContent = 'Voice filter: complete. Listen before applying.';
      const dialog = $('#aiProcessingDialog');
      if (!dialog.open) dialog.showModal();
      statusEl.textContent = 'Listen and tap Apply to keep the new voice.';
      announce('Voice preview ready. Listen before applying.');
    } catch(e) { const m='Voice change stopped: '+e.message; statusEl.textContent=m; announce(m,true); }
  }
  function applyVideoFilter() {
    const name = project.videoFilter || 'normal';
    video.style.filter = VoiceCutCore.VIDEO_FILTERS[name] || '';
    const sel = $('#videoFilter');
    if (sel && sel.value !== name) sel.value = VoiceCutCore.VIDEO_FILTERS[name] !== undefined ? name : 'normal';
  }
  function disposeAudioNodeForClip(clipId) {
    const previous = audioNodes.get(clipId);
    if (!previous) return;
    if (previous.pauseTimer) { clearTimeout(previous.pauseTimer); previous.pauseTimer = null; }
    try { previous.element.pause(); } catch {}
    try { previous.source.disconnect(); } catch {}
    try { previous.gain.disconnect(); } catch {}
    if (previous.chain) { try { previous.chain.input.disconnect(); previous.chain.output.disconnect(); } catch {} }
    if (previous.reverb) { try { previous.reverb.dispose(); } catch {} }
    audioNodes.delete(clipId);
  }
  function createAudioNodeForClip(clip) {
    const previous = audioNodes.get(clip.id);
    if (previous) {
      if (previous.pauseTimer) { clearTimeout(previous.pauseTimer); previous.pauseTimer = null; }
      previous.element.pause(); previous.source.disconnect(); previous.gain.disconnect();
      if (previous.chain) { try { previous.chain.input.disconnect(); previous.chain.output.disconnect(); } catch {} }
      if (previous.reverb) { try { previous.reverb.dispose(); } catch {} }
    }
    if (!clip.url) return;
    try {
      ensureAudioContext();
      const audioEl = new Audio();
      audioEl.src = clip.url;
      audioEl.crossOrigin = 'anonymous';
      audioEl.preload = 'auto';
      const source = audioContext.createMediaElementSource(audioEl);
      const gain = audioContext.createGain();
      gain.gain.value = (clip.muted || (clip.isEnhancedOriginal && originalTrackMuted()) ? 0 : originalClipVolume(clip)/100);
      let chain = null;
      let reverb = null;
      if (clip.type === 'voiceover' && window.VoiceCutReverb && (window.VoiceCutReverb.isActive ? window.VoiceCutReverb.isActive(clip.reverb) : clip.reverb?.enabled === true)) {
        reverb = window.VoiceCutReverb.createWebAudioNode(audioContext, clip.reverb);
      }
      const postNode = reverb ? reverb.input : gain;
      if (reverb) reverb.output.connect(gain);
      if (clip.noiseReduction && clip.noiseReduction!=='off') {
        chain = buildNRChain(clip.noiseReduction);
        source.connect(chain.input);
        chain.output.connect(postNode);
      } else {
        source.connect(postNode);
      }
      gain.connect(audioContext.destination);
      // Voice-over style gains (including the enhanced original track) feed
      // one shared speech tap so ducking can hear them. Music stays out.
      if (clip.type==='voiceover') {
        try {
          if (!voiceClipTap) voiceClipTap = makeTap(gain);
          else gain.connect(voiceClipTap.analyser);
        } catch(e) {}
      }

      audioNodes.set(clip.id, {element:audioEl, source, gain, chain, reverb, pauseTimer:null});
    } catch(e) {
      console.warn('Web Audio setup failed', e);
    }
  }

  // Voice-activity map of the original video: 10 checks per second saying
  // speech or silence. Music dips under speech and lifts in pauses. Small
  // videos get the full map; huge ones duck under voice-overs only.
  let voiceCurve = null, voiceCurveKey = '';
  async function ensureVoiceCurve() {
    const key = project.id + '|' + (project.videoFile?.size || 0) + '|' + (project.duration || 0);
    if (voiceCurveKey === key) return;
    voiceCurveKey = key; voiceCurve = null;
    try {
      const file = project.videoFile;
      if (!file || file.size > 100*1024*1024 || (project.duration||0) > 600 || (project.duration||0) <= 0) return;
      const decoded = await decodeAudioFile(file);
      if (voiceCurveKey !== key) return;
      voiceCurve = VoiceCutCore.computeVoiceCurve(decoded.getChannelData(0), decoded.sampleRate);
    } catch(e) { voiceCurve = null; }
  }
  let liveVoiceTap = null; // {analyser, data, floor, hang}
  let voiceClipTap = null; // shared speech tap fed by voice-over clip gains
  let duckSilenceStart = null; // video time when the current silence began
  let duckSmHotSince = 0, duckSmSpokeUntil = 0; // preview ducking smoother (wall clock)
  let duckExportHotSince = 0, duckExportSpokeUntil = 0; // export ducking smoother (media time)
  function makeTap(sourceNode) {
    const analyser = audioContext.createAnalyser();
    analyser.fftSize = 512; analyser.smoothingTimeConstant = 0.4;
    sourceNode.connect(analyser);
    return {analyser, data:new Float32Array(analyser.fftSize), floor:1e-4, loud:false};
  }
  // Speech reads well above the room floor. Two thresholds (hysteresis) so
  // sound hovering at the edge cannot flutter the answer; timing (attack
  // and hangover) lives in one wall-clock smoother in syncAudioPlayback so
  // preview and export behave identically. Music never feeds these taps,
  // so ducking cannot echo.
  function tapSpeaking(tap) {
    tap.analyser.getFloatTimeDomainData(tap.data);
    let e = 0;
    for (let i = 0; i < tap.data.length; i += 2) e += tap.data[i] * tap.data[i];
    e /= tap.data.length / 2;
    if (e < tap.floor) tap.floor = e; else tap.floor += (e - tap.floor) * 0.01;
    if (!tap.loud && e > Math.max(1e-5, tap.floor * 8)) tap.loud = true;
    else if (tap.loud && e < Math.max(1e-5, tap.floor * 3)) tap.loud = false;
    return tap.loud;
  }
  // Live speech check for big videos that skip the precomputed voice map:
  // watches the video's own sound as it plays.
  function liveVoiceActive() {
    try {
      if (!originalGain || !video || video.paused || video.muted) return false;
      if (!liveVoiceTap) liveVoiceTap = makeTap(originalGain);
      return tapSpeaking(liveVoiceTap);
    } catch(e) { return false; }
  }
  // Speech check on voice-over style clips (the enhanced original track):
  // watches their sound as it plays.
  function liveVoiceClipActive() {
    try {
      if (!voiceClipTap || !video || video.paused) return false;
      return tapSpeaking(voiceClipTap);
    } catch(e) { return false; }
  }
  let clipPlayBlocked = false;
  // Only set while an enabled audio tail is being exported. Normal preview
  // and all exports with the option off continue to use the video playhead.
  let exportTail = null, exportMusicEnd = null;
  // Phones can block sounds that start by themselves (timeline clips during
  // preview or export). Say so plainly once, then retry on the next tap.
  function playClipElement(audioEl) {
    if (!audioEl.paused) return;
    audioEl.play().then(()=>{ clipPlayBlocked = false; }).catch((e)=>{
      if (e && e.name === 'NotAllowedError' && !clipPlayBlocked) {
        clipPlayBlocked = true;
        announce('The phone blocked background sounds. Tap anywhere, then press Play to hear them.');
      }
    });
  }
  function syncAudioPlayback(forExport = false) {
    if (isExporting && !forExport) return;
    if (forExport && exportAudioPrime) return;
    // Per-range speed: the video (and its own sound) follows the speed
    // range under the playhead in preview and in both export pumps, while
    // overlay clips keep the global rate. The global preview speed still
    // multiplies in, and still cancels out of the WebCodecs file as before.
    if (video && Number.isFinite(video.currentTime)) {
      const wantRate = project.playbackSpeed * VoiceCutCore.speedAt(project, video.currentTime);
      if (video.playbackRate !== wantRate) video.playbackRate = wantRate;
    }
    // FIX: Ensure video element muted state matches project setting to prevent double audio
    if (video) {
      if (project.originalAudio.enhanced || project.originalAudio.muted) {
        if (!video.muted) video.muted = true;
      } else {
        if (video.muted) video.muted = false;
      }
    }
    const original = project.originalAudio;
    const clipSound = (project.clipAudioRanges?.length || (typeof activeClipSound !== 'undefined' && activeClipSound)) ? syncClipSound() : null;
    let t = video.currentTime - project.trimStart;
    let duration = (project.trimEnd || project.duration) - project.trimStart;
    try {
      const kp = keptPositionNow();
      if (Number.isFinite(kp.total) && kp.total > 0) { t = kp.pos; duration = kp.total; }
    } catch {}
    let fade = 1;
    if (original.fadeIn > 0) fade = Math.min(fade, Math.max(0, t / original.fadeIn));
    if (original.fadeOut > 0) fade = Math.min(fade, Math.max(0, (duration - t) / original.fadeOut));
    const timelinePosition = exportTail ? exportTail.position : t;
    const replacementVideoEnd = projectAudioDurationPlan()?.videoDuration ?? duration;
    const replaced = id => VoiceCutCore.replacementIntervals(project.clips,id,replacementVideoEnd,project.extendVideo === true).some(r=>timelinePosition>=r.start && timelinePosition<r.end);
    const wantedVolume = replaced('original') ? 0 : Math.max(0, Math.min(1, (clipSound?.volume ?? original.volume) / 100 * fade));
    if (video.volume !== wantedVolume) video.volume = wantedVolume;
    if (!project.clips.length) return;
    const currentTime = video.currentTime;
    const voiceoverActive = project.clips.some(c=>{
      if (c.type!=='voiceover' || c.isEnhancedOriginal || c.muted) return false;
      const d = Math.max(0, c.duration - c.trimStart - c.trimEnd);
      const off = clipWindowOffset(c, currentTime);
      return off >= 0 && off <= d;
    });
    const originalSpeaking = !exportTail && !project.originalAudio.muted && (project.originalAudio.volume > 0) && (voiceCurve ? VoiceCutCore.voiceActiveAt(voiceCurve, currentTime) : liveVoiceActive());
    // The enhanced original replaces the video sound for the whole timeline,
    // so ducking listens to its speech instead of treating it as always on.
    const enhancedAudible = !exportTail && !originalTrackMuted() && project.clips.some(c=>c.isEnhancedOriginal && originalClipVolume(c)>0 && !c.muted && currentTime>=c.startTime && currentTime<=c.startTime + (c.duration - c.trimStart - c.trimEnd));
    const enhancedSpeaking = enhancedAudible && (voiceCurve ? VoiceCutCore.voiceActiveAt(voiceCurve, currentTime) : liveVoiceClipActive());
    const rawVoice = voiceoverActive || originalSpeaking || enhancedSpeaking;
    // One wall-clock smoother for every voice signal (timeline, precomputed
    // map, live taps): sound must persist 150ms to dip the music, so single
    // transients never duck, and the dip holds 400ms past the last sound so
    // the music glides instead of fluttering. Preview and export share this
    // clock, so what you hear while editing is what the file gets.
    // Export measures in media time, not wall clock. Export frames can arrive
    // late when the phone is busy (screen reader, notifications, rendering),
    // and a wall clock then dipped and lifted the music at the wrong places,
    // which was heard as the exported sound fluctuating. Media time keeps the
    // same dips at the same moments however slowly the pump runs.
    // During the added still-picture tail, video.currentTime no longer
    // advances. Continue the ducking clock from the source endpoint using
    // elapsed tail time, or music could remain ducked after a voice ends.
    const duckTime = exportTail ? currentTime + Math.max(0, exportTail.position - exportTail.start) : currentTime;
    const nowMs = forExport ? duckTime * 1000 : performance.now();
    let hotSince = forExport ? duckExportHotSince : duckSmHotSince;
    let spokeUntil = forExport ? duckExportSpokeUntil : duckSmSpokeUntil;
    if (rawVoice) {
      if (!hotSince) hotSince = nowMs;
      if (nowMs - hotSince >= 150) spokeUntil = nowMs + 400;
    } else hotSince = 0;
    if (forExport) { duckExportHotSince = hotSince; duckExportSpokeUntil = spokeUntil; }
    else { duckSmHotSince = hotSince; duckSmSpokeUntil = spokeUntil; }
    // Silence wait: the music stays dipped until quiet lasts the chosen time.
    let duckVoice = nowMs <= spokeUntil;
    const silenceWait = Math.max(0, Number(project.ducking.silenceWait) || 0);
    if (silenceWait > 0) {
      if (duckVoice) duckSilenceStart = null;
      else {
        if (duckSilenceStart === null || duckTime < duckSilenceStart - 0.5) duckSilenceStart = duckTime;
        if (duckTime - duckSilenceStart < silenceWait) duckVoice = true;
      }
    }

    // A cut seek moves the video playhead, not the music: while it runs,
    // leave every overlay clip exactly as it is. Pausing or repositioning
    // them here is what made a song stop for a moment at a deleted part.
    // Preview and export both hold; export also lines the song up with the
    // new playhead while its capture clock is paused, so the file never
    // records the pause-and-restart.
    const holdingOverlays = previewCutHold || exportCutHold;
    project.clips.forEach(clip=>{
      const node = audioNodes.get(clip.id);
      if (!node) { createAudioNodeForClip(clip); return; }
      const clipDur = Math.max(0, clip.duration - clip.trimStart - clip.trimEnd);
      const timeInClip = clipWindowOffset(clip, currentTime);
      const tailPlaying = exportTail && exportTail.playing && !clip.isEnhancedOriginal && VoiceCutCore.clipExtendsVideo(clip,project.extendVideo===true);
      const trackMuted = clip.muted || (clip.isEnhancedOriginal && originalTrackMuted());
      const shouldPlay = timeInClip >= 0 && timeInClip <= clipDur && !trackMuted && (!video.paused || tailPlaying);
      const audioEl = node.element;

      // Smart ducking: music dips under any voice and lifts where nobody speaks.
      // Big videos without a precomputed voice map use the live speech check.
      let effectiveVolume = originalClipVolume(clip)/100;
      if (clip.type==='music' && project.ducking.enabled) {
        effectiveVolume = VoiceCutCore.duckedGain(clip.volume, project.ducking.level, duckVoice, true);
      }
      // Optional automatic fade-out for background music at the very end of
      // the video. Only music is touched, and the same envelope runs in
      // preview and export, so the saved file matches what was heard.
      if (clip.type==='music') {
        const autoFade = project.musicAutoFade || {};
        const musicPosition = exportTail ? exportTail.position : t;
        const musicEnd = forExport && exportMusicEnd != null && VoiceCutCore.clipExtendsVideo(clip,project.extendVideo===true) ? exportMusicEnd : duration;
        effectiveVolume *= VoiceCutCore.autoMusicFadeGain(musicEnd - musicPosition, autoFade.enabled === true, autoFade.duration);
      }

      // Fade
      let fadeVol = clip.isEnhancedOriginal && original.enhancedUsesOriginalFades === true ? fade : 1;
      if (clip.fadeIn>0 && timeInClip < clip.fadeIn) fadeVol = Math.min(fadeVol, Math.max(0, timeInClip / clip.fadeIn));
      if (clip.fadeOut>0 && timeInClip > clipDur - clip.fadeOut) fadeVol = Math.min(fadeVol, Math.max(0, (clipDur - timeInClip) / clip.fadeOut));
      // Apply fade as multiplier
      const replacementActive = replaced(clip.isEnhancedOriginal ? 'original' : clip.id);
      const finalVol = trackMuted || replacementActive ? 0 : effectiveVolume * Math.max(0,fadeVol);
      // Smooth gain moves so ducking, fades and mutes glide instead of
      // clicking: 50ms follows every change without dulling any of them.
      // During export this runs every animation frame plus a 40ms timer, and
      // TalkBack reading buttons competes for the same main thread. Reissuing
      // an identical ramp every call is pure churn (and a stale ramp landing
      // late is heard as the level fluctuating), so during export an unchanged
      // target keeps the ramp already running instead of replacing it.
      if (node.replacementActive !== replacementActive) {
        node.replacementActive = replacementActive;
        node.lastExportGain = finalVol;
        node.gain.gain.cancelScheduledValues(audioContext.currentTime);
        node.gain.gain.setValueAtTime(finalVol, audioContext.currentTime);
      } else if (node.lastExportGain === undefined || Math.abs(node.lastExportGain - finalVol) > 0.001) {
        node.lastExportGain = finalVol;
        node.gain.gain.cancelScheduledValues(audioContext.currentTime);
        node.gain.gain.setTargetAtTime(finalVol, audioContext.currentTime, 0.05);
      }
      if (audioEl.playbackRate !== project.playbackSpeed) audioEl.playbackRate = project.playbackSpeed;

      const inWindow = timeInClip >= 0 && timeInClip <= clipDur;
      if (holdingOverlays) {
        if (inWindow && !trackMuted) {
          if (node.pauseTimer) { if (typeof clearTimeout === 'function') clearTimeout(node.pauseTimer); node.pauseTimer = null; }
          if (forExport) {
            const holdTime = keptClipAudioTime(clip, currentTime);
            if (Math.abs(audioEl.currentTime - holdTime) > 0.35) audioEl.currentTime = holdTime;
          }
          playClipElement(audioEl);
        }
        return;
      }
      if (shouldPlay) {
        if (node.pauseTimer) { if (typeof clearTimeout === 'function') clearTimeout(node.pauseTimer); node.pauseTimer = null; }
        const desiredAudioTime = keptClipAudioTime(clip, currentTime);
        const resyncTolerance = clip.isEnhancedOriginal ? 0.55 : 0.35;
        if (Math.abs(audioEl.currentTime - desiredAudioTime) > resyncTolerance) audioEl.currentTime = desiredAudioTime;
        playClipElement(audioEl);
      } else {
        if (!audioEl.paused) {
          // 12ms micro-ramp before pause prevents mid-waveform pop/click
          node.gain.gain.cancelScheduledValues(audioContext.currentTime);
          node.gain.gain.setTargetAtTime(0, audioContext.currentTime, 0.004);
          // The pause ramp overrides the cached export target. Invalidate it
          // so playback at the same volume restores the gain on the next tick.
          node.lastExportGain = undefined;
          if (node.pauseTimer) { if (typeof clearTimeout === 'function') clearTimeout(node.pauseTimer); node.pauseTimer = null; }
          node.pauseTimer = setTimeout(() => { node.pauseTimer = null; try { if (!shouldClipPlayNow(clip)) audioEl.pause(); } catch {} }, 14);
        }
      }
    });
  }

  // A phone may need hundreds of milliseconds to start an overlay decoder.
  // Warm only clips audible at the opening while recording is still stopped,
  // then rewind each one. Otherwise the first part of the file can contain
  // the original sound but miss one or more music tracks. Keep the regular
  // sync timer out of the way while warming; it would pause the audio because
  // the video is intentionally paused. Never wait indefinitely or silently
  // continue after a blocked decoder.
  async function prepareOpeningExportAudio() {
    const active = project.clips.filter(clip => {
      if (clip.muted || (clip.isEnhancedOriginal && originalTrackMuted())) return false;
      const off = clipWindowOffset(clip, video.currentTime);
      return off >= 0 && off < Math.max(0, clip.duration - clip.trimStart - clip.trimEnd);
    });
    if (!active.length) return;
    $('#exportStatus').textContent = 'Exporting. Preparing music before recording starts.';
    announce('Preparing music before recording starts.');
    const token = { cancelled: false, nodes: [], abort: null };
    exportAudioPrime = token;
    let timer;
    const fail = () => {
      const error = new Error('Music could not start. Check the audio files and try exporting again.');
      error.voiceCutAudioStart = true;
      return error;
    };
    const cancelled = new Promise((resolve, reject) => { token.abort = () => { token.cancelled = true; reject(fail()); }; });
    const startVisible = exportVisibleNow();
    const deadline = new Promise((resolve, reject) => {
      const arm = () => { timer = setTimeout(() => {
        if (exportVisibleNow() - startVisible < 12000) { arm(); return; }
        reject(fail());
      }, 12000); };
      arm();
    });
    try {
      const warm = active.map(async clip => {
        const node = audioNodes.get(clip.id);
        if (!node) throw fail();
        const el = node.element, target = keptClipAudioTime(clip, video.currentTime);
        token.nodes.push(node);
        // Audio is connected to the export tap, not the speakers, at this
        // point. Nothing captured before the pump starts is added to the file.
        await el.play();
        if (token.cancelled) return;
        el.pause();
        node.lastExportGain = undefined;
        if (Math.abs(el.currentTime - target) > 0.005 || el.seeking) {
          await new Promise((resolve, reject) => {
            const done = () => { el.removeEventListener('seeked', done); resolve(); };
            el.addEventListener('seeked', done, {once:true});
            try { el.currentTime = target; if (!el.seeking) done(); }
            catch (e) { el.removeEventListener('seeked', done); reject(e); }
          });
        }
      });
      await Promise.race([Promise.all(warm), deadline, cancelled]);
      if (token.cancelled) throw fail();
    } catch (e) {
      token.cancelled = true;
      for (const node of token.nodes) { try { node.element.pause(); } catch (err) {} }
      if (e && e.voiceCutAudioStart) throw e;
      throw fail();
    } finally {
      clearTimeout(timer);
      if (exportAudioPrime === token) exportAudioPrime = null;
    }
  }
  function cancelOpeningExportAudio() {
    const token = exportAudioPrime;
    if (!token) return;
    exportAudioPrime = null;
    for (const node of token.nodes) { try { node.element.pause(); } catch (e) {} }
    token.abort?.();
  }

  // Overlay clips (music, voice-over, sound effects) live on the KEPT
  // timeline: deleted ranges and a trimmed head contribute no seconds, so a
  // song never skips part of itself at a cut and never starts part-way
  // through after a trim. Unedited projects map 1:1 as before.
  function clipWindowOffset(clip, currentTime) {
    if (clip.isEnhancedOriginal) return currentTime - clip.startTime;
    if (exportTail) return exportTail.position - clip.startTime;
    try {
      // The clip start and the playhead are both KEPT-timeline seconds, so
      // measure straight from the clip start. Feeding the kept start back in
      // as a player time made a song start seconds into itself (or never start)
      // after deleted parts, which sounded like the upload landed elsewhere.
      if (project.openingClips?.length) return keptPositionNow().pos - clip.startTime;
      return VoiceCutCore.keptPositionAt(VoiceCutCore.ranges(project), currentTime, VoiceCutCore.speedRangesOf(project)) - clip.startTime;
    } catch { return currentTime - clip.startTime; }
  }

  function shouldClipPlayNow(clip) {
    if (!video || (video.paused && !(exportTail && exportTail.playing && !clip.isEnhancedOriginal && VoiceCutCore.clipExtendsVideo(clip,project.extendVideo===true))) || clip.muted || (clip.isEnhancedOriginal && originalTrackMuted())) return false;
    const dur = Math.max(0, clip.duration - clip.trimStart - clip.trimEnd);
    const off = clipWindowOffset(clip, video.currentTime);
    return off >= 0 && off <= dur;
  }

  // Maps timeline position onto clip audio time: enhanced original tracks map
  // 1:1 with source video time, while music/voice-over/SFX play continuously
  // across deleted video gaps so background songs never jump or stutter on cuts!
  function keptClipAudioTime(clip, currentTime) {
    const dur = Math.max(0, clip.duration - clip.trimStart - clip.trimEnd);
    const off = Math.max(0, Math.min(dur, clipWindowOffset(clip, currentTime)));
    return clip.trimStart + off;
  }

  function playClipPreview(id) {
    const clip = project.clips.find(c=>c.id===id);
    if (!clip) return;
    const node = audioNodes.get(id);
    if (node) {
      node.element.currentTime = clip.trimStart;
      node.gain.gain.value = clip.muted || (clip.isEnhancedOriginal && originalTrackMuted()) ? 0 : originalClipVolume(clip)/100;
      node.element.play();
      announce(`Playing ${clip.name}. Volume ${clip.volume} percent.`);
      setTimeout(()=>{ node.element.pause(); }, 5000);
    }
  }
  let replaceAudioTarget = null;
  async function replaceAudioFile(id, file) {
    if (isExporting) { announce('Wait until export finishes before replacing audio.',true); return; }
    const clip=project.clips.find(c=>c.id===id && (c.type==='music' || c.type==='sfx') && !c.isEnhancedOriginal);
    if (!clip || !file) return;
    const epoch=mediaEpoch, previousFile=clip.file, previousUrl=clip.url;
    const url=URL.createObjectURL(file), probe=new Audio();
    try {
      probe.preload='metadata';
      const duration=await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>finish(new Error('Audio metadata took too long.')),15000);
        const finish=(error,value)=>{clearTimeout(timer);probe.onloadedmetadata=null;probe.onerror=null;error?reject(error):resolve(value);};
        probe.onloadedmetadata=()=>Number.isFinite(probe.duration) && probe.duration>0 ? finish(null,probe.duration) : finish(new Error('Audio duration is unavailable.'));
        probe.onerror=()=>finish(new Error('This audio file cannot be decoded.'));
        probe.src=url;
      });
      if (isExporting || epoch!==mediaEpoch || project.clips.find(c=>c.id===id)!==clip || clip.file!==previousFile || clip.url!==previousUrl) throw new Error('The project or selected audio changed. No replacement was made.');
      const oldStart=Math.max(0,Number(clip.trimStart)||0), oldEnd=Math.max(0,Number(clip.trimEnd)||0);
      const oldLength=Math.max(0,Number(clip.duration)-oldStart-oldEnd);
      const wasTrimmed=oldStart>0.001 || oldEnd>0.001;
      const start=wasTrimmed && oldStart<duration ? oldStart : 0;
      const kept=wasTrimmed ? Math.min(oldLength,duration-start) : duration;
      if (!(kept>0)) throw new Error('The replacement has no playable audio.');
      // Retain prior sources in the saved project and in undo snapshots. Do
      // not revoke old blob URLs: snapshots may still refer to them.
      clip.replacedSources=Array.isArray(clip.replacedSources)?clip.replacedSources:[];
      if (clip.file) clip.replacedSources.push({file:clip.file,originalFile:clip.originalFile||null,name:clip.name,duration:clip.duration});
      clip.file=file;clip.url=url;clip.name=file.name.replace(/\.[^/.]+$/,'') || 'Audio';clip.duration=duration;
      clip.trimStart=start;clip.trimEnd=Math.max(0,duration-start-kept);
      delete clip.originalFile;delete clip.originalUrl;delete clip.enhanced;delete clip.enhancementLevel;delete clip.waveform;
      createAudioNodeForClip(clip);selectedClipId=id;pushHistory();renderAll();
      const plan=projectAudioDurationPlan();
      const newEnd=Number(clip.startTime)+kept;
      const extNote=(plan && newEnd>plan.videoDuration)?' This audio now extends past the video end. Extend Video option is available on the track.':'';
      announce(`${clipTypeLabel(clip.type)} replaced with ${clip.name}. Position and compatible settings kept. Duration ${formatTimeVerbose(kept)}.${extNote}`);
    } catch (e) { URL.revokeObjectURL(url); announce('Audio was not replaced. '+e.message,true); }
    finally { probe.removeAttribute('src');try { probe.load(); } catch(e) {} }
  }
  function toggleMuteClip(id) {
    const clip = project.clips.find(c=>c.id===id);
    if (!clip) return;
    if (clip.isEnhancedOriginal) toggleOriginalTrackMute();
    else clip.muted = !clip.muted;
    const muted = clip.muted || (clip.isEnhancedOriginal && originalTrackMuted());
    const node = audioNodes.get(id);
    if (node) node.gain.gain.value = muted ? 0 : originalClipVolume(clip)/100;
    pushHistory();
    renderAll();
    announce(`${clip.name} ${muted?'muted':'unmuted'}.`);
  }
  function deleteClip(id) {
    const clip = project.clips.find(c=>c.id===id);
    if (!clip) {
      // maybe video segment
      const segIndex = project.segments.findIndex(s=>s.id===id);
      if (segIndex>=0) {
        // Never delete the last video segment: with nothing left, preview,
        // playback and export all fail with "No video segments remain".
        if (project.segments.length <= 1) { announce('This is the only video part left. Keep at least one part, or undo and trim instead.', true); return; }
        project.segments.splice(segIndex,1);
        syncTrimEndToSegments();
        pushHistory();
        renderAll();
        announce('Video segment deleted.');
        return;
      }
      return;
    }
    showConfirm(`Delete ${clip.name}?`, ()=>{
      const wasOriginalMuted = clip.isEnhancedOriginal && originalTrackMuted();
      project.clips = project.clips.filter(c=>c.id!==id);
      if (clip.isEnhancedOriginal) { project.originalAudio.muted = wasOriginalMuted; project.originalAudio.enhanced = false; }
      const node = audioNodes.get(id);
      if (node) { try{node.element.pause();}catch{}; audioNodes.delete(id); }
      if (selectedClipId===id) selectedClipId=null;
      pushHistory();
      renderAll();
      announce(`${clip.name} deleted.`);
    });
  }

  // Playback controls
  function playVideo() {
    if(isExporting)return;
    if(project.videoFile){
      markedPreviewEnd = null;
      try {
        const ranges=VoiceCutCore.ranges(project);
        if (VoiceCutCore.openingRanges(project).length && openingIndex === null) { openingIndex = 0; video.currentTime = ranges[0].start; }
        else if (!VoiceCutCore.openingRanges(project).length && (video.currentTime < ranges[0].start || video.currentTime >= ranges.at(-1).end - 0.015)) video.currentTime = ranges[0].start;
      }
      catch(e){announce(e.message,true);return;}
    }
    ensureAudioContext();
    if (project.originalAudio?.reverb?.enabled === true) {
      try { ensureOriginalGraph(); applyOriginalNR(); } catch (e) {}
    } else if (window.VoiceCutReverb?.isActive?.(project.originalAudio?.reverb)) {
      try { ensureOriginalGraph(); applyOriginalNR(); } catch (e) {}
    }
    video.playbackRate = project.playbackSpeed;
    video.play();
    announce('Playing video.');
  }
  function pauseVideo() { video.pause(); announce('Video paused.'); }
  function stopVideo() { video.pause(); openingIndex = null; markedPreviewEnd = null; video.currentTime = VoiceCutCore.openingRanges(project)[0]?.start ?? (project.trimStart || 0); announce('Video stopped.'); }
  // Position displays follow the kept timeline (after deletes), matching
  // the library, timeline and export summary. Unedited projects read the same.
  function keptPositionNow() {
    try {
      const rs = VoiceCutCore.ranges(project);
      if (!project.openingClips?.length) return {pos: VoiceCutCore.keptPositionAt(rs, video.currentTime, VoiceCutCore.speedRangesOf(project)), total: VoiceCutCore.retainedDuration(project)};
      const speeds = VoiceCutCore.speedRangesOf(project);
      const index = isExporting ? exportRangeIndex : openingIndex;
      const range = rs[index];
      const pos = range ? VoiceCutCore.keptRangesDuration(rs.slice(0,index),speeds) + VoiceCutCore.keptPositionAt([range],video.currentTime,speeds)
        : openingDuration() + VoiceCutCore.keptPositionAt(VoiceCutCore.mainRanges(project),video.currentTime,speeds);
      return { pos, total: VoiceCutCore.retainedDuration(project) };
    } catch (e) { return { pos: video.currentTime, total: project.duration }; }
  }
  // Kept-timeline seconds at a player position, mapped the same way overlay
  // clips are mapped by clipWindowOffset, so a clip placed at the playhead
  // starts exactly where the user hears it.
  function keptTimeAt(time) {
    if (project.openingClips?.length) {
      if (time === video.currentTime) return keptPositionNow().pos;
      return openingDuration() + VoiceCutCore.keptPositionAt(VoiceCutCore.mainRanges(project), time, VoiceCutCore.speedRangesOf(project));
    }
    try { return VoiceCutCore.keptPositionAt(VoiceCutCore.ranges(project), time, VoiceCutCore.speedRangesOf(project)); }
    catch { return Math.max(0, Number(time) || 0); }
  }
  // Ripple navigation like other editors: skip and frame buttons move on
  // the kept timeline, jumping over deleted parts. Unedited projects move
  // exactly as before.
  // Player time for a KEPT-timeline second: the reverse of keptTimeAt, so
  // typed or recorded positions land exactly where the user reads them.
  function playerTimeForKept(kept) {
    try {
      const rs = VoiceCutCore.ranges(project), speeds = VoiceCutCore.speedRangesOf(project);
      if (VoiceCutCore.openingRanges(project).length) {
        let rest = Math.max(0, kept);
        openingIndex = rs.length - 1;
        for (let i=0; i<rs.length; i++) {
          const duration = VoiceCutCore.keptRangeLen(rs[i], speeds);
          if (rest < duration || i === rs.length - 1) { openingIndex = i; break; }
          rest -= duration;
        }
        return VoiceCutCore.playerTimeAtKept([rs[openingIndex]],rest,speeds);
      }
      return VoiceCutCore.playerTimeAtKept(rs, kept, speeds);
    } catch { return Math.max(0, Number(kept) || 0); }
  }
  function keptSeekNow(delta) {
    try {
      return VoiceCutCore.openingRanges(project).length ? playerTimeForKept(keptPositionNow().pos + delta) : VoiceCutCore.keptSeekAt(VoiceCutCore.ranges(project), video.currentTime, delta, VoiceCutCore.speedRangesOf(project));
    } catch (e) {
      return Math.max(project.trimStart, Math.min(project.trimEnd || project.duration, video.currentTime + delta));
    }
  }
  function skipBack() {
    const amt = project.skipAmount;
    video.currentTime = keptSeekNow(-amt);
    const kp = keptPositionNow();
    announce(`Skipped backward ${amt} seconds. Current position ${formatTimeVerbose(kp.pos)} of ${formatTimeVerbose(kp.total)}.`);
  }
  function skipForward() {
    const amt = project.skipAmount;
    video.currentTime = keptSeekNow(amt);
    const kp = keptPositionNow();
    announce(`Skipped forward ${amt} seconds. Current position ${formatTimeVerbose(kp.pos)} of ${formatTimeVerbose(kp.total)}.`);
  }
  function prevFrame() {
    video.currentTime = keptSeekNow(-1/30);
    announce(`Previous frame. Position ${formatTimeVerbose(keptPositionNow().pos)}.`);
  }
  function nextFrame() {
    video.currentTime = keptSeekNow(1/30);
    announce(`Next frame. Position ${formatTimeVerbose(keptPositionNow().pos)}.`);
  }
  function splitVideo() {
    const pos = video.currentTime;
    if (pos<=project.trimStart || pos>= (project.trimEnd||project.duration)) { announce('Cannot split outside trimmed range.'); return; }
    // Find segment containing pos
    let segIndex = project.segments.findIndex(s=> pos>=s.start && pos<=s.end);
    if (segIndex===-1) {
      // create segments from trim
      project.segments = [{id:uid(), start:project.trimStart, end:pos, label:'Clip 1'}, {id:uid(), start:pos, end:project.trimEnd||project.duration, label:'Clip 2'}];
    } else {
      const seg = project.segments[segIndex];
      const newSeg1 = {id:uid(), start:seg.start, end:pos, label: seg.label+' A'};
      const newSeg2 = {id:uid(), start:pos, end:seg.end, label: seg.label+' B'};
      project.segments.splice(segIndex,1,newSeg1,newSeg2);
    }
    syncTrimEndToSegments();
    pushHistory();
    renderAll();
    announce(`Video split at ${formatTimeVerbose(pos)}.`);
  }
  function trimStart() {
    project.trimStart = video.currentTime;
    if (project.trimStart >= (project.trimEnd||project.duration)) project.trimStart = Math.max(0, (project.trimEnd||project.duration)-1);
    pushHistory();
    renderAll();
    announce(`Trim start set to ${formatTimeVerbose(project.trimStart)}.`);
  }
  function trimEnd() {
    project.trimEnd = video.currentTime;
    if (project.trimEnd <= project.trimStart) project.trimEnd = project.duration;
    pushHistory();
    renderAll();
    announce(`Trim end set to ${formatTimeVerbose(project.trimEnd)}.`);
  }
  // Marked range: play, stop, mark start, play, mark end, then delete/split/keep.
  function getMarks() {
    const rawMs = project.markStart, rawMe = project.markEnd;
    const ms = (typeof rawMs==='number' && Number.isFinite(rawMs)) ? rawMs : null;
    const me = (typeof rawMe==='number' && Number.isFinite(rawMe)) ? rawMe : null;
    return {ms, me};
  }
  function renderMarkStatus() {
    const el = $('#markStatus');
    if (!el) return;
    const copies = VoiceCutCore.openingRanges(project).length;
    $('#openingClipSummary').textContent = copies ? `Opening: ${copies} ${copies === 1 ? 'copy' : 'copies'}, ${formatTimeVerbose(openingDuration())} before the original edit.` : '';
    $('#btnClearOpening').classList.toggle('hidden', !copies);
    const {ms, me} = getMarks();
    $('#btnEditMarked').disabled = !project.videoFile || ms === null || me === null || me - ms < 0.05;
    if (ms===null && me===null) el.textContent = 'No marked part yet. Play the video, stop where the part starts, and press Select as Start Time.';
    else if (ms!==null && me===null) el.textContent = `Start marked at ${formatTimeVerbose(ms)}. Play to where the part ends and press Select as End Time.`;
    else if (ms===null) el.textContent = `End marked at ${formatTimeVerbose(me)}. Press Select as Start Time to mark where the part starts.`;
    else el.textContent = `Marked part: ${formatTimeVerbose(ms)} to ${formatTimeVerbose(me)}, length ${formatTimeVerbose(me-ms)}. Choose Edit This Clip to work on just this selection.`;
  }
  function renderSpeedRanges() {
    captionDefaults();
    const box = $('#speedRangesList');
    if (!box) return;
    const list = [...project.speedRanges].sort((a, b) => a.start - b.start);
    if (!list.length) { box.innerHTML = '<p style="font-size:14px;margin:4px 0;">No speed changes yet. Type a start and end time above and press Apply.</p>'; return; }
    box.innerHTML = list.map(s => `<div class="flex gap-8 wrap items-center" style="grid-column:1/-1;"><span>${formatTime(s.start)} to ${formatTime(s.end)} at ${s.rate}x</span><button data-delete-speed="${s.id}" aria-label="Delete speed ${s.rate}x from ${formatTimeVerbose(s.start)} to ${formatTimeVerbose(s.end)}, button">Delete</button></div>`).join('');
  }
  function markStartPoint() {
    if (!project.videoFile && !project.duration) { announce('Upload a video first.', true); return; }
    const pos = Math.round(video.currentTime*100)/100;
    project.markStart = pos;
    if (project.markEnd!==null && project.markEnd!==undefined && project.markEnd<=pos) project.markEnd = null;
    pushHistory(); renderMarkStatus();
    const {me} = getMarks();
    announce(me===null?`Start time selected: ${formatTimeVerbose(pos)}. Now play to the end and press Select as End Time.`:`Marked part updated: ${formatTimeVerbose(pos)} to ${formatTimeVerbose(me)}.`);
  }
  function markEndPoint() {
    if (!project.videoFile && !project.duration) { announce('Upload a video first.', true); return; }
    const pos = Math.round(video.currentTime*100)/100;
    const {ms} = getMarks();
    if (ms===null) { announce('Select a start time first.', true); return; }
    if (pos<=ms) { announce(`End must be after the start at ${formatTimeVerbose(ms)}. Play further and try again.`, true); return; }
    project.markEnd = pos;
    pushHistory(); renderMarkStatus();
    announce(`End time selected: ${formatTimeVerbose(pos)}. Marked part ${formatTimeVerbose(ms)} to ${formatTimeVerbose(pos)}. Choose Delete, Split or Keep.`);
  }
  function clearMarks() { project.markStart=null; project.markEnd=null; pushHistory(); renderMarkStatus(); announce('Marked times cleared.'); }
  function validMarks() {
    const {ms, me} = getMarks();
    if (ms===null || me===null) { announce('Mark a start and an end time first. Play the video and use Select as Start Time and Select as End Time.', true); return null; }
    if (me-ms<0.05) { announce('Marked part is too short. Mark a longer part.', true); return null; }
    return {ms, me};
  }
  function openingDuration() {
    return VoiceCutCore.keptRangesDuration(VoiceCutCore.openingRanges(project), VoiceCutCore.speedRangesOf(project));
  }
  function replaceOpeningClips(next) {
    const previous = openingDuration();
    project.openingClips = next;
    const delta = openingDuration() - previous;
    for (const clip of project.clips) if (!clip.isEnhancedOriginal) clip.startTime = Math.max(0, (Number(clip.startTime) || 0) + delta);
    video.pause(); openingIndex = null;
    video.currentTime = VoiceCutCore.ranges(project)[0].start;
    pushHistory(); renderAll();
  }
  function applyMarkedCommand(command, value) {
    if (!project.videoFile || isExporting || editorAgentBusy || cleanupBusy || dialogueBusy || captionRequestBusy) {
      throw new Error('Open a video and finish the current operation first.');
    }
    if (command === 'remove-opening') { replaceOpeningClips([]); return 'Opening copies removed.'; }
    const {ms, me} = getMarks();
    if (!VoiceCutCore.validMarkedRange(project, ms, me)) throw new Error('Mark a continuous part of the video that has not been deleted.');
    if (command === 'preview') {
      openingIndex = null;
      markedPreviewEnd = me;
      video.currentTime = ms;
      ensureAudioContext();
      video.play().catch(() => { markedPreviewEnd = null; announce('Could not play the marked clip.', true); });
      return 'Playing only the marked clip.';
    }
    if (command === 'prepend') {
      if (!Number.isInteger(value) || value < 1 || value > 10) throw new Error('Choose between 1 and 10 plays.');
      if (project.freezes?.length) throw new Error('Remove freeze frames before making opening copies.');
      if (VoiceCutCore.openingRanges(project).length + value > 20) throw new Error('Remove existing opening copies before adding more.');
      replaceOpeningClips([...Array.from({length:value}, () => ({start:ms,end:me})), ...VoiceCutCore.openingRanges(project)]);
      return `Added ${value} opening ${value === 1 ? 'copy' : 'copies'} at 0:00. The original edit follows.`;
    }
    if (command === 'keep') {
      if (!confirm('Keep only this marked part and remove any opening copies? You can undo.')) return 'No changes made.';
      const delta = -openingDuration();
      project.openingClips = [];
      for (const clip of project.clips) if (!clip.isEnhancedOriginal) clip.startTime = Math.max(0, (Number(clip.startTime) || 0) + delta);
      project.trimStart = ms; project.trimEnd = me;
      video.pause(); openingIndex = null; video.currentTime = ms;
      pushHistory(); renderAll();
      return 'Kept only this clip. Undo is available.';
    }
    if (project.originalAudio.enhanced) throw new Error('Clip-scoped effects currently require the original audio track. Restore original audio first.');
    const ranges = project.clipAudioRanges || [];
    if (ranges.length >= 50) throw new Error('This project has reached its clip audio edit limit.');
    const previous = VoiceCutCore.clipAudioAt(project, ms);
    const settings = { start: ms, end: me };
    if (command === 'volume') {
      if (!Number.isFinite(value) || value < 0 || value > 100) throw new Error('Enter a volume from 0 to 100%.');
      settings.volume = value;
    } else if (command === 'hall') settings.reverb = {...VoiceCutReverb.GRAND_HALL_VOCAL_CHAIN};
    else if (command === 'hall-settings') {
      if (!Number.isFinite(value.amount) || value.amount < 0 || value.amount > 100 || !Number.isFinite(value.decay) || value.decay < .3 || value.decay > 10) throw new Error('Enter hall amount from 0 to 100 and decay from 0.3 to 10 seconds.');
      settings.reverb = {...VoiceCutReverb.GRAND_HALL_VOCAL_CHAIN, wet:value.amount, dry:100-value.amount, decay:value.decay, delayMs:value.delayMs, delayMix:value.delayMix};
    } else if (command === 'dry') settings.reverb = null;
    else throw new Error('That clip edit is not supported.');
    const matching = previous?.start === ms && previous.end === me;
    project.clipAudioRanges = [...ranges.filter(r => !(r.start === ms && r.end === me)), {...(matching ? previous : {}), ...settings}];
    syncClipSound(); pushHistory();
    return command === 'volume' ? `Set only this clip’s volume to ${value}%.` : command === 'hall' ? 'Added Grand Hall Vocal only to this clip.' : command === 'hall-settings' ? 'Updated hall settings only for this clip.' : 'Removed reverb only from this clip.';
  }
  function initMarkedClipPanel() {
    $('#btnClearOpening').addEventListener('click', () => {
      try { announce(applyMarkedCommand('remove-opening')); } catch (e) { announce(e.message, true); }
    });
    $('#btnEditMarked').addEventListener('click', () => {
      const {ms, me} = getMarks();
      if (!project.videoFile || !VoiceCutCore.validMarkedRange(project, ms, me)) { announce('Select a continuous part of the loaded video.', true); return; }
      video.pause();
      $('#markedClipSummary').textContent = `Source ${formatTimeVerbose(ms)} to ${formatTimeVerbose(me)}. Opening copies use the same clip edits.`;
      const hall = VoiceCutCore.clipAudioAt(project, ms)?.reverb || VoiceCutReverb.GRAND_HALL_VOCAL_CHAIN;
      $('#markedHallAmount').value = hall.wet;
      $('#markedHallDecay').value = hall.decay;
      $('#markedEchoMs').value = hall.delayMs ?? 220;
      $('#markedEchoMix').value = hall.delayMix ?? 0;
      $('#markedAgentReply').textContent = '';
      showEditorPanel('marked', true); $('#markedClipHeading').focus();
    });
    $('#btnCloseMarked').addEventListener('click', () => { video.pause(); showEditorPanel('home', true); $('#btnEditMarked').focus(); });
    const report = fn => {
      try { $('#markedAgentReply').textContent = fn(); }
      catch (e) { $('#markedAgentReply').textContent = e.message; }
    };
    for (const [id, command, getValue] of [
      ['btnAdjustMarkedHall','hall-settings',()=>({amount:$('#markedHallAmount').valueAsNumber,decay:$('#markedHallDecay').valueAsNumber,delayMs:Math.max(0,Math.min(500,$('#markedEchoMs').valueAsNumber||0)),delayMix:Math.max(0,Math.min(100,$('#markedEchoMix').valueAsNumber||0))})],
      ['btnPreviewMarked','preview'], ['btnGrandHallMarked','hall'], ['btnDryMarked','dry'], ['btnKeepOnlyMarked','keep'],
      ['btnPrependMarked','prepend',()=>1], ['btnRepeatMarked','prepend',()=>$('#markedClipRepeats').valueAsNumber],
      ['btnApplyMarkedVolume','volume',()=>$('#markedClipVolume').valueAsNumber], ['btnRemoveOpening','remove-opening'],
    ]) $('#' + id).addEventListener('click', () => report(() => applyMarkedCommand(command, getValue?.())));
    $('#btnMarkedAgentSend').addEventListener('click', () => {
      const input = $('#markedAgentPrompt');
      const prompt = input.value.trim().toLowerCase();
      if (!prompt) return;
      input.value = '';
      report(() => {
        const volume = prompt.match(/^(?:set )?(?:clip )?volume (?:to )?(\d{1,3})\s*%?$/);
        const repeat = prompt.match(/^(?:repeat|loop)(?: (?:this )?(?:clip|it))? (twice|once|\d+)(?: times?)?(?: at (?:the )?start)?$/);
        if (volume) return applyMarkedCommand('volume', Number(volume[1]));
        if (repeat) return applyMarkedCommand('prepend', {twice:2,once:1}[repeat[1]] || Number(repeat[1]));
        if (/^(?:keep only this clip|keep only this part)$/.test(prompt)) return applyMarkedCommand('keep');
        if (/^(?:(?:add|apply) )?grand hall(?: vocal| reverb)?$/.test(prompt)) return applyMarkedCommand('hall');
        if (/^(?:remove|disable) (?:clip )?reverb$/.test(prompt)) return applyMarkedCommand('dry');
        if (/^(?:duplicate|copy|add)(?: (?:this )?(?:clip|it))? (?:to |at )(?:the )?(?:start|beginning|0:00)$/.test(prompt)) return applyMarkedCommand('prepend', 1);
        return 'I can edit only this marked clip here. Try “add Grand Hall reverb”, “volume to 60%”, “duplicate to start”, or “repeat twice at the start”.';
      });
    });
  }

  function deleteMarkedPart() {
    const m = validMarks(); if (!m) return;
    try {
      const pieces = VoiceCutCore.deleteRange(project, m.ms, m.me);
      project.segments = pieces.map(s=>({...s, id:uid(), label:'Segment'}));
      syncTrimEndToSegments();
      project.markStart = null; project.markEnd = null;
      selectedClipId = null; pushHistory(); renderAll();
      announce('Selected range deleted successfully. Undo is available.');
    } catch(e) { announce(e.message, true); }
  }
  function splitMarkedPart() {
    const m = validMarks(); if (!m) return;
    try {
      project.segments = VoiceCutCore.splitAt(project, m.ms).map(s=>({...s, id:uid(), label:'Segment'}));
      project.segments = VoiceCutCore.splitAt(project, m.me).map(s=>({...s, id:uid(), label:'Segment'}));
      syncTrimEndToSegments();
      const mid = project.segments.find(s=>Math.abs(s.start-m.ms)<0.02 && Math.abs(s.end-m.me)<0.02);
      selectedClipId = mid?mid.id:null;
      pushHistory(); renderAll();
      announce(`Split at ${formatTimeVerbose(m.ms)} and ${formatTimeVerbose(m.me)}. The marked part is now its own section${mid?' and is selected':''}.`);
    } catch(e) { announce(e.message, true); }
  }
  function keepMarkedPart() {
    const m = validMarks(); if (!m) return;
    project.trimStart = m.ms; project.trimEnd = m.me;
    pushHistory(); renderAll();
    announce(`Kept only ${formatTimeVerbose(m.ms)} to ${formatTimeVerbose(m.me)}. The rest will not export. Undo is available.`);
  }

  // Selected clip controls
  function updateSelectedClipVolume(vol) {
    if (!selectedClipId) return;
    const clip = project.clips.find(c=>c.id===selectedClipId);
    if (!clip) return;
    // A cleared number box sends NaN; Math.max/Math.min pass NaN through, which
    // used to store NaN as the clip volume and then throw when it was written
    // to the gain AudioParam. Keep the previous volume and re-render instead.
    const value = Number(vol);
    if (!Number.isFinite(value)) { renderSelectedClip(); announce('Type a volume from 0 to 100.', true); return; }
    clip.volume = Math.max(0,Math.min(100, Math.round(value)));
    if (clip.isEnhancedOriginal) setOriginalTrackVolume(clip.volume);
    const node = audioNodes.get(clip.id);
    if (node) node.gain.gain.value = clip.muted || (clip.isEnhancedOriginal && originalTrackMuted()) ? 0 : originalClipVolume(clip)/100;
    renderSelectedClip();
    renderTimeline(); autoSave();
    announce(`Volume for ${clip.name} changed to ${clip.volume} percent.`);
  }
  function applyVolumeToScope(scope) {
    if (!selectedClipId) return;
    const clip = project.clips.find(c=>c.id===selectedClipId);
    if (!clip) return;
    const vol = originalClipVolume(clip);
    if (scope==='clip') { pushHistory(); announce(`Volume ${vol} percent applied to this clip only.`); return; }
    if (scope==='track') {
      const sameTrack = project.clips.filter(c=>c.trackIndex===clip.trackIndex && c.type===clip.type);
      sameTrack.forEach(c=>{ c.volume=vol; if(c.isEnhancedOriginal) setOriginalTrackVolume(vol); const n=audioNodes.get(c.id); if(n) n.gain.gain.value=c.muted || (c.isEnhancedOriginal && originalTrackMuted()) ? 0 : originalClipVolume(c)/100; });
      pushHistory(); renderAll(); announce(`Apply ${vol} percent volume to all clips in this track? Applied to ${sameTrack.length} clips.`);
      return;
    }
    if (scope==='allMusic') {
      showConfirm(`Apply ${vol} percent volume to all music tracks?`, ()=>{
        project.clips.filter(c=>c.type==='music').forEach(c=>{ c.volume=vol; const n=audioNodes.get(c.id); if(n) n.gain.gain.value=c.muted?0:c.volume/100; });
        pushHistory(); renderAll(); announce(`Applied ${vol} percent volume to all music tracks.`);
      });
      return;
    }
    if (scope==='allAudio') {
      showConfirm(`Apply ${vol} percent volume to all audio?`, ()=>{
        setOriginalTrackVolume(vol);
        project.clips.forEach(c=>{ c.volume=vol; const n=audioNodes.get(c.id); if(n) n.gain.gain.value=c.muted || (c.isEnhancedOriginal && originalTrackMuted()) ? 0 : originalClipVolume(c)/100; });
        pushHistory(); renderAll(); announce(`Applied ${vol} percent volume to all audio.`);
      });
    }
  }

  // Recording
  function openRecordDialog() {
    // The box shows the same KEPT numbers the position display speaks, so a
    // voice-over is not placed at a different spot after video cuts.
    $('#recordDialog').showModal();
    $('#recordPosition').value = formatTime(keptPositionNow().pos);
    $('#recordEffectSelect').value = 'none';
    $('#recordEffectStatus').textContent = '';
  }
  let recordingStream = null;
  let pendingRecording = null;
  let recordPreviewUrl = null;
  let recordingRequest = 0;
  async function startRecording() {
    if (isRecording || recordingStream) return;
    const requestId = ++recordingRequest;
    // The dialog speaks KEPT-timeline seconds; map them back to a player time
    // so a recorded voice-over lands exactly where the user typed or read it.
    const keptAt = parseTime($('#recordPosition').value);
    if (!Number.isFinite(keptAt) || keptAt < 0) { announce('Enter a valid recording position.', true); return; }
    const position = playerTimeForKept(keptAt);
    $('#btnStartRecording').disabled = true;
    pendingRecording=null; $('#recordReview').classList.add('hidden'); $('#recordPreview').removeAttribute('src');
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) throw new Error('Recording needs HTTPS and a browser with microphone support.');
      // Silence playback first so nothing fights the microphone for audio focus.
      video.pause(); for (const node of audioNodes.values()) node.element.pause();
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        if (devices && !devices.some(d=>d.kind==='audioinput')) throw Object.assign(new Error('No microphone was found. Recording needs a working mic.'), {name:'NotFoundError'});
      } catch(e) { if (e?.name === 'NotFoundError') throw e; }
      // Some phones refuse the enhanced mic mode (the app wrapper enables it
      // fully only from the latest version): fall back to the basic mic,
      // which records the same voice without the failing enhancement.
      const micAttempts = [
        {audio:true},
        {audio:{echoCancellation:false, noiseSuppression:false, autoGainControl:false}},
      ];
      let stream = null, basicMic = false;
      for (const constraints of micAttempts) {
        try { stream = await navigator.mediaDevices.getUserMedia(constraints); break; }
        catch(e) {
          if (e?.name !== 'NotReadableError' && e?.name !== 'OverconstrainedError') throw e;
          basicMic = true;
        }
      }
      if (!stream) {
        // A truly busy mic often clears within a moment: one waited retry.
        await new Promise(r=>setTimeout(r, 900));
        stream = await navigator.mediaDevices.getUserMedia(micAttempts[1]);
        basicMic = true;
      }
      if (requestId !== recordingRequest || !$('#recordDialog').open) { stream.getTracks().forEach(t=>t.stop()); return; }
      recordingStream = stream;
      const micTrack = stream.getAudioTracks()[0];
      if (micTrack && micTrack.muted) announce('The microphone is muted. Unmute it to record your voice.', true);
      const mime = ['audio/webm;codecs=opus','audio/mp4','audio/webm'].find(t=>MediaRecorder.isTypeSupported(t));
      if (!mime) throw new Error('No supported audio recorder format.');
      for (const n of [3,2,1]) {
        if (requestId !== recordingRequest || !$('#recordDialog').open) { stream.getTracks().forEach(t=>t.stop()); return; }
        $('#recordCountdown').textContent = 'Recording starts in '+n;
        $('#recordCountdown').classList.remove('hidden');
        announce('Recording starts in '+n);
        await new Promise(r=>setTimeout(r,700));
      }
      if (requestId !== recordingRequest || !$('#recordDialog').open) { stream.getTracks().forEach(t=>t.stop()); return; }
      mediaRecorder = new MediaRecorder(stream,{mimeType:mime});
      const chunks = [];
      mediaRecorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      mediaRecorder.onstop = () => {
        clearInterval(recordTimerInterval); stream.getTracks().forEach(t=>t.stop()); recordingStream = null; isRecording=false;
        $('#btnStopVO').disabled=true; $('#btnRecordVO').disabled=false;
        $('#btnStopRecordingDialog').disabled=true; $('#btnStartRecording').disabled=false;
        video.pause();
        if (chunks.length) {
          const blob = new Blob(chunks,{type:mediaRecorder.mimeType});
          pendingRecording = {blob, position};
          if (recordPreviewUrl) URL.revokeObjectURL(recordPreviewUrl);
          recordPreviewUrl = URL.createObjectURL(blob);
          $('#recordPreview').src = recordPreviewUrl;
          $('#recordReview').classList.remove('hidden');
          $('#btnStopRecordingDialog').disabled = true;
          $('#recordCountdown').textContent = 'Recording finished. Press Play Voice to preview, then Apply or Discard.';
          announce('Recording stopped. Preview your voice, then Apply or Discard.');
        } else {
          $('#recordDialog').close();
          announce('Recording stopped. No audio was captured.');
        }
      };
      mediaRecorder.onerror = () => { stopRecording(); announce('Recording failed.',true); };
      mediaRecorder.start(250); isRecording=true; recordStartTime=Date.now();
      $('#btnStopVO').disabled=false; $('#btnStopRecordingDialog').disabled=false; $('#btnRecordVO').disabled=true;
      $('#recordCountdown').textContent='Recording your voice\u2026'; $('#recordCountdown').classList.remove('hidden');
      // No video sound through speakers during voice-over recording.
      video.pause(); for (const node of audioNodes.values()) node.element.pause();
      announce(basicMic ? 'Recording started in basic microphone mode. Speak now.' : 'Recording started. Speak now.');
      recordTimerInterval=setInterval(()=>{ $('#recordTimer').textContent=formatTime((Date.now()-recordStartTime)/1000); },1000);
    } catch(e) {
      recordingStream?.getTracks().forEach(t=>t.stop()); recordingStream=null;
      $('#btnStartRecording').disabled=false;
      const hint = VoiceCutCore.recordErrorHint(e?.name) || e.message;
      $('#recordCountdown').textContent = 'Cannot record: ' + hint;
      $('#recordCountdown').classList.remove('hidden');
      announce('Cannot record: ' + hint, true);
    }
  }
  function closeRecordDialog() { if ($('#recordDialog').open) $('#recordDialog').close(); }
  function clearRecordPreview() {
    if (pendingRecording && pendingRecording.effect && pendingRecording.effect.url) {
      try { URL.revokeObjectURL(pendingRecording.effect.url); } catch(e) {}
    }
    pendingRecording = null;
    $('#recordReview').classList.add('hidden');
    $('#recordPreview').pause(); $('#recordPreview').removeAttribute('src');
    if (recordPreviewUrl) { URL.revokeObjectURL(recordPreviewUrl); recordPreviewUrl = null; }
  }
  async function previewRecordEffect() {
    const statusEl = $('#recordEffectStatus');
    if (!pendingRecording) { const m='Record something first.'; statusEl.textContent=m; announce(m,true); return; }
    const sel = $('#recordEffectSelect');
    const filter = sel.value;
    const label = sel.selectedOptions[0].textContent;
    try {
      if (!filter || filter === 'none') {
        if (pendingRecording.effect && pendingRecording.effect.url) { URL.revokeObjectURL(pendingRecording.effect.url); pendingRecording.effect = null; }
        $('#recordPreview').src = recordPreviewUrl;
        statusEl.textContent = 'Previewing the original recording.'; announce('Previewing the original recording.');
        return;
      }
      statusEl.textContent = 'Adding ' + label + '…'; announce('Adding ' + label + '.');
      const decoded = await decodeAudioFile(pendingRecording.blob);
      const changed = await renderVoiceFilter(decoded, filter);
      const blob = audioBufferToWavBlob(changed);
      if (pendingRecording.effect && pendingRecording.effect.url) URL.revokeObjectURL(pendingRecording.effect.url);
      const url = URL.createObjectURL(blob);
      pendingRecording.effect = { filter, blob, url };
      $('#recordPreview').src = url;
      try { await $('#recordPreview').play(); } catch(e) {}
      statusEl.textContent = 'Previewing with ' + label + '. Apply to keep it.';
      announce('Previewing with ' + label + '. Apply to keep it.');
    } catch(e) { const m='Effect preview stopped: ' + e.message; statusEl.textContent=m; announce(m,true); }
  }
  async function applyPendingRecording() {
    if (!pendingRecording) { closeRecordDialog(); return; }
    const {blob, position} = pendingRecording;
    const sel = $('#recordEffectSelect');
    const filter = sel ? sel.value : 'none';
    if (filter && filter !== 'none') {
      const label = sel.selectedOptions[0].textContent;
      announce('Applying voice-over with ' + label + '.');
      try {
        const cached = pendingRecording.effect;
        const effected = (cached && cached.filter === filter) ? cached.blob
          : audioBufferToWavBlob(await renderVoiceFilter(await decodeAudioFile(blob), filter));
        await addAudioFile(new File([effected],`Voiceover_${Date.now()}_${filter}.wav`,{type:'audio/wav'}),'voiceover',position);
        clearRecordPreview(); closeRecordDialog();
        announce('Voice-over applied with ' + label + '.');
        return;
      } catch(e) { announce('The ' + label + ' effect failed. Applying the plain recording instead.', true); }
    }
    const extension = blob.type.includes('mp4') ? 'm4a' : 'webm';
    await addAudioFile(new File([blob],`Voiceover_${Date.now()}.${extension}`,{type:blob.type}),'voiceover',position);
    clearRecordPreview(); closeRecordDialog();
    announce('Voice-over applied.');
  }
  function discardPendingRecording(silent) {
    clearRecordPreview(); closeRecordDialog();
    if (!silent) announce('Recording discarded.');
  }
  function stopRecording() {
    recordingRequest++;
    if (mediaRecorder && mediaRecorder.state !== 'inactive') mediaRecorder.stop();
    else { recordingStream?.getTracks().forEach(t=>t.stop()); recordingStream=null; $('#btnStartRecording').disabled=false; }
  }

  // Video recording with the camera. The finished clip replaces the project video.
  let videoRecordStream = null, videoRecorder = null, videoRecordChunks = [];
  let pendingVideoRecording = null, videoRecordUrl = null, videoRecording = false;
  let videoRecordTimerInt = null, videoRecordStart = 0, videoRecordRequest = 0;
  function closeVideoRecordStream() {
    if (videoRecorder && videoRecorder.state !== 'inactive') { try { videoRecorder.stop(); } catch(e){} }
    videoRecorder = null;
    if (videoRecordStream) { videoRecordStream.getTracks().forEach(t=>t.stop()); videoRecordStream = null; }
    const pv = $('#cameraPreview');
    if (pv) { try { pv.pause(); } catch(e){} pv.srcObject = null; pv.removeAttribute('src'); pv.load(); }
    if (videoRecordTimerInt) { clearInterval(videoRecordTimerInt); videoRecordTimerInt = null; }
    videoRecording = false;
  }
  function clearVideoRecordPreview() {
    pendingVideoRecording = null;
    if (videoRecordUrl) { URL.revokeObjectURL(videoRecordUrl); videoRecordUrl = null; }
    $('#videoRecordReview').classList.add('hidden');
  }
  async function openVideoRecordDialog() {
    if (isExporting) { announce('Wait until export finishes before recording video.', true); return; }
    videoRecordRequest++;
    closeVideoRecordStream(); clearVideoRecordPreview();
    $('#btnStartVideoRecording').disabled = false; $('#btnStopVideoRecording').disabled = true;
    $('#videoRecordTimer').textContent = '00:00';
    $('#videoRecordCountdown').textContent = 'Starting camera\u2026';
    $('#videoRecordCountdown').classList.remove('hidden');
    $('#videoRecordDialog').showModal();
    const requestId = videoRecordRequest;
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) throw new Error('Video recording needs HTTPS and a browser with camera support.');
      pauseAllAudio(); video.pause();
      const avAttempts = [
        {video:{facingMode:'environment'},audio:true},
        {video:true,audio:true},
        {video:{facingMode:'environment'},audio:{echoCancellation:false,noiseSuppression:false,autoGainControl:false}},
        {video:true,audio:{echoCancellation:false,noiseSuppression:false,autoGainControl:false}},
      ];
      let stream = null, lastAvError = null;
      for (const constraints of avAttempts) {
        try { stream = await navigator.mediaDevices.getUserMedia(constraints); break; }
        catch(e) {
          lastAvError = e;
          if (e?.name === 'NotAllowedError' || e?.name === 'SecurityError') throw e;
          stream = null;
        }
      }
      if (!stream) throw lastAvError || new Error('Cannot start camera.');
      if (requestId !== videoRecordRequest || !$('#videoRecordDialog').open) { stream.getTracks().forEach(t=>t.stop()); return; }
      videoRecordStream = stream;
      const pv = $('#cameraPreview');
      pv.muted = true; pv.removeAttribute('controls'); pv.srcObject = stream;
      await pv.play().catch(()=>{});
      $('#videoRecordCountdown').textContent = 'Camera ready. Press Start Recording.';
      announce('Camera ready. Point the camera, then Start Recording.');
    } catch(e) {
      if (requestId !== videoRecordRequest) return;
      const hint = VoiceCutCore.recordErrorHint(e?.name) || e.message;
      $('#videoRecordCountdown').textContent = 'Cannot use camera: ' + hint;
      $('#btnStartVideoRecording').disabled = true;
      announce('Cannot use camera: ' + hint, true);
    }
  }
  async function startVideoRecording() {
    if (videoRecording || !videoRecordStream) return;
    const requestId = videoRecordRequest;
    $('#btnStartVideoRecording').disabled = true;
    videoRecordChunks = [];
    try {
      const mime = ['video/webm;codecs=vp9,opus','video/webm;codecs=vp8,opus','video/webm','video/mp4'].find(t=>{try{return MediaRecorder.isTypeSupported(t);}catch(e){return false;}});
      if (!mime) throw new Error('No supported video recorder format.');
      for (const n of [3,2,1]) {
        if (requestId !== videoRecordRequest || !$('#videoRecordDialog').open) return;
        $('#videoRecordCountdown').textContent = 'Recording starts in ' + n;
        $('#videoRecordCountdown').classList.remove('hidden');
        announce('Recording starts in ' + n);
        await new Promise(r=>setTimeout(r,700));
      }
      if (requestId !== videoRecordRequest || !$('#videoRecordDialog').open) return;
      const rec = new MediaRecorder(videoRecordStream, {mimeType:mime});
      videoRecorder = rec;
      rec.ondataavailable = e => { if (e.data && e.data.size) videoRecordChunks.push(e.data); };
      rec.onstop = () => { finishVideoRecording(mime); };
      rec.onerror = () => { stopVideoRecording(); announce('Video recording failed.', true); };
      rec.start(250);
      videoRecording = true; videoRecordStart = Date.now();
      $('#btnStopVideoRecording').disabled = false;
      $('#videoRecordCountdown').textContent = 'Recording your video\u2026';
      announce('Video recording started.');
      videoRecordTimerInt = setInterval(()=>{ $('#videoRecordTimer').textContent = formatTime((Date.now()-videoRecordStart)/1000); }, 500);
    } catch(e) {
      $('#btnStartVideoRecording').disabled = false;
      announce('Cannot record: ' + (VoiceCutCore.recordErrorHint(e?.name) || e.message), true);
    }
  }
  function stopVideoRecording() {
    videoRecordRequest++;
    if (videoRecorder && videoRecorder.state !== 'inactive') { try { videoRecorder.stop(); } catch(e){} }
    $('#btnStopVideoRecording').disabled = true;
  }
  function finishVideoRecording(mime) {
    if (videoRecordTimerInt) { clearInterval(videoRecordTimerInt); videoRecordTimerInt = null; }
    videoRecording = false; videoRecorder = null;
    $('#btnStopVideoRecording').disabled = true;
    if (!$('#videoRecordDialog').open) { videoRecordChunks = []; return; }
    if (!videoRecordChunks.length) { $('#btnStartVideoRecording').disabled = false; announce('Recording stopped. No video was captured.'); return; }
    const blob = new Blob(videoRecordChunks, {type:mime});
    videoRecordChunks = [];
    if (blob.size > 500 * 1024 * 1024) {
      $('#btnStartVideoRecording').disabled = false;
      announce('Recording exceeds 500 MB. Record a shorter video or lower the camera quality, then try again.', true);
      return;
    }
    pendingVideoRecording = {blob};
    if (videoRecordUrl) URL.revokeObjectURL(videoRecordUrl);
    videoRecordUrl = URL.createObjectURL(blob);
    const pv = $('#cameraPreview');
    pv.srcObject = null; pv.src = videoRecordUrl; pv.muted = false; pv.setAttribute('controls',''); pv.load();
    $('#videoRecordReview').classList.remove('hidden');
    $('#videoRecordCountdown').textContent = 'Recording finished. Preview it, then Use This Recording or Discard.';
    announce('Recording stopped. Preview your video, then Use This Recording or Discard.');
  }
  function applyVideoRecording() {
    if (!pendingVideoRecording) { closeVideoRecordDialog(); return; }
    const blob = pendingVideoRecording.blob;
    const ext = (blob.type || '').includes('mp4') ? 'mp4' : 'webm';
    closeVideoRecordDialog();
    loadVideoFile(new File([blob], 'recorded-video.' + ext, {type:blob.type || 'video/webm'}));
    announce('Recording loaded as the project video.');
  }
  function discardVideoRecording(silent) {
    clearVideoRecordPreview();
    if (videoRecordStream) {
      const pv = $('#cameraPreview');
      pv.removeAttribute('controls'); pv.muted = true; pv.srcObject = videoRecordStream;
      pv.play().catch(()=>{});
      $('#btnStartVideoRecording').disabled = false;
      $('#videoRecordCountdown').textContent = 'Camera ready. Press Start Recording.';
    } else { closeVideoRecordDialog(); }
    if (!silent) announce('Recording discarded.');
  }
  function closeVideoRecordDialog() {
    videoRecordRequest++;
    closeVideoRecordStream(); clearVideoRecordPreview();
    if ($('#videoRecordDialog').open) $('#videoRecordDialog').close();
  }

  let originalSource = null;
  let originalGain = null;
  let exportCleanup = null;
  let lockedExportControls = [];
  function lockExportControls(lock) {
    if(lock) { lockedExportControls = [...document.querySelectorAll('button,input,select,textarea')].filter(el=>el.id!=='btnCancelExport' && el.id!=='btnReadExportProgress' && el.id!=='btnReadAudioMethod' && !el.disabled); lockedExportControls.forEach(el=>el.disabled=true); }
    else { lockedExportControls.forEach(el=>el.disabled=false); lockedExportControls=[]; }
  }
  let exportCancelled = false;
  let exportUrl = null;
  // Preview/export noise-reduction chain. The filter stage removes rumble and
  // hiss; the compressor is only a safety limiter. It used to compress from
  // -30 to -45 dB at ratios up to 20:1 with no makeup gain, so every loud
  // voice syllable was pulled down while the noise it left behind stayed put,
  // which is exactly "noise reduction made my voice quieter". It now only
  // catches peaks near full scale (threshold -6 to -3 dB), so the voice keeps
  // its level. The highpass sits at or below 90 Hz so it trims rumble without
  // taking the body of a low voice.
  const NR_CHAINS={
    // Smooth, transparent dynamics (no 3ms chopping or +8dB presence slam).
    off:{hp:0,lp:20000,notch:0,presence:0,threshold:0,ratio:1},
    light:{hp:60,lp:16000,notch:0,presence:0,threshold:-8,ratio:2},
    medium:{hp:70,lp:14000,notch:0,presence:1.5,threshold:-7,ratio:2},
    strong:{hp:80,lp:12000,notch:0,presence:2,threshold:-6,ratio:2.2},
    voicefocus:{hp:85,lp:12000,notch:0,presence:2.5,threshold:-5,ratio:2.4},
    ultra:{hp:95,lp:11000,notch:0,presence:3,threshold:-4,ratio:2.5}
  };
  function buildNRChain(level){
    const p=NR_CHAINS[level]||NR_CHAINS.medium;
    const highpass=audioContext.createBiquadFilter();highpass.type='highpass';highpass.frequency.value=p.hp;
    const lowpass=audioContext.createBiquadFilter();lowpass.type='lowpass';lowpass.frequency.value=p.lp;
    const notch=audioContext.createBiquadFilter();notch.type='notch';notch.frequency.value=50;notch.Q.value=8;
    const presence=audioContext.createBiquadFilter();presence.type='peaking';presence.frequency.value=3000;presence.Q.value=0.9;presence.gain.value=p.presence;
    const compressor=audioContext.createDynamicsCompressor();
    compressor.threshold.value=p.threshold;compressor.knee.value=12;compressor.ratio.value=p.ratio;compressor.attack.value=0.012;compressor.release.value=0.18;
    highpass.connect(lowpass);
    let tail=lowpass;
    if(p.notch){tail.connect(notch);tail=notch;}
    tail.connect(presence);presence.connect(compressor);
    return {input:highpass,output:compressor};
  }
  // Export (and the return to preview) rewires gains without dropping the
  // speech taps ducking listens to: bare disconnect() would deafen ducking.
  function wireExportAudio(destNode) {
    const graph = ensureOriginalGraph();
    // This node carries only the original track. Export-wide processing must
    // never alter it: doing so survived cleanup and changed later previews.
    graph.gain.value = 1;
    graph.disconnect(); graph.connect(destNode);
    if (liveVoiceTap) { try { graph.connect(liveVoiceTap.analyser); } catch(e){} }
    for (const clip of project.clips) if (!audioNodes.has(clip.id)) createAudioNodeForClip(clip);
    for (const entry of audioNodes) {
      entry[1].gain.disconnect(); entry[1].gain.connect(destNode);
      const clip = project.clips.find(c=>c.id===entry[0]);
      if (clip && clip.type==='voiceover' && voiceClipTap) { try { entry[1].gain.connect(voiceClipTap.analyser); } catch(e){} }
    }
    return graph;
  }
  // The existing opt-in export boost is applied to the entire mix, on an
  // export-only node. It is not a loudness normalizer or limiter: clipping
  // is still possible when tracks sum above full scale.
  function createExportMixGain(destNode) {
    const mix = audioContext.createGain();
    mix.gain.value = project.exportNormalize === true ? 1.5 : 1;
    mix.connect(destNode);
    wireExportAudio(mix);
    return mix;
  }
  // Android (and every Chromium) throttles JavaScript in a hidden page. The
  // export used to read its sound on the main thread through a
  // MediaStreamTrackProcessor, so opening another app dropped whole seconds of
  // audio, and the old pad wrote silence into those holes. An AudioWorklet runs
  // on the audio thread, which keeps rendering for as long as sound is playing,
  // and posts whole blocks to the page: nothing can be lost while the page is
  // throttled, the blocks simply wait their turn.
  const EXPORT_TAP_SOURCE = `
class VoiceCutExportTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = 1024; this.buf = null; this.fill = 0; this.startFrame = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || !input.length) return true;
    const channels = input.length, frames = input[0].length;
    if (!this.buf || this.buf.length !== channels) {
      this.buf = [];
      for (let c = 0; c < channels; c++) this.buf.push(new Float32Array(this.size));
      this.fill = 0;
    }
    for (let i = 0; i < frames; i++) {
      if (this.fill === 0) this.startFrame = currentFrame + i;
      for (let c = 0; c < channels; c++) this.buf[c][this.fill] = input[c][i];
      this.fill++;
      if (this.fill === this.size) {
        const planes = this.buf;
        this.port.postMessage({ planes: planes, frames: this.size, startFrame: this.startFrame }, planes.map(function (p) { return p.buffer; }));
        this.buf = [];
        for (let c = 0; c < channels; c++) this.buf.push(new Float32Array(this.size));
        this.fill = 0;
      }
    }
    return true;
  }
}
registerProcessor('voicecut-export-tap', VoiceCutExportTap);
`;
  // A processor name can only be registered once per audio context, so the
  // module is added on the first export and reused by every later one. (A
  // second addModule would throw and turn the next export into a fallback.)
  let exportTapContext = null, exportTapModuleReady = false;
  async function createExportAudioTap() {
    ensureAudioContext();
    if (!audioContext.audioWorklet || typeof AudioWorkletNode === 'undefined') return null;
    if (exportTapContext !== audioContext) { exportTapContext = audioContext; exportTapModuleReady = false; }
    const url = exportTapModuleReady ? null : URL.createObjectURL(new Blob([EXPORT_TAP_SOURCE], { type: 'application/javascript' }));
    let node = null, mute = null;
    try {
      if (!exportTapModuleReady) {
        await audioContext.audioWorklet.addModule(url);
        exportTapModuleReady = true;
      }
      node = new AudioWorkletNode(audioContext, 'voicecut-export-tap', {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
        channelCount: 2, channelCountMode: 'explicit', channelInterpretation: 'speakers',
      });
      // Only a graph that reaches the output is rendered at all, so the tap
      // needs a path to the speakers. Gain zero keeps the export silent.
      mute = audioContext.createGain();
      mute.gain.value = 0;
      node.connect(mute).connect(audioContext.destination);
      node.port.start();
      return { node, mute };
    } catch (e) {
      try { node?.disconnect(); } catch (err) {}
      try { mute?.disconnect(); } catch (err) {}
      console.warn('VoiceCut export: the audio thread tap is unavailable.', e);
      return null;
    } finally {
      if (url) URL.revokeObjectURL(url);
    }
  }
  function ensureOriginalGraph() {
    ensureAudioContext();
    if (!originalSource) {
      originalSource = audioContext.createMediaElementSource(video);
      originalGain = audioContext.createGain();
      originalGain.connect(audioContext.destination);
      applyOriginalNR();
    }
    return originalGain;
  }
  let originalNRChain = null;
  let originalReverbNode = null;
  let lastAppliedOriginalNR = null;
  function syncClipSound() {
    const scoped = project.originalAudio.enhanced ? null : VoiceCutCore.clipAudioAt(project, video.currentTime);
    if (scoped !== activeClipSound) {
      activeClipSound = scoped;
      if (scoped?.reverb && !originalSource) { try { ensureOriginalGraph(); } catch {} }
      applyOriginalNR();
    }
    return scoped;
  }
  function applyOriginalNR(opts = {}) {
    if (!originalSource || !originalGain) return;
    const nrLevel = project.originalAudio?.noiseReduction || 'off';
    const reverb = activeClipSound && Object.hasOwn(activeClipSound, 'reverb') ? activeClipSound.reverb : project.originalAudio?.reverb;
    if (!originalReverbNode && window.VoiceCutReverb) {
      originalReverbNode = window.VoiceCutReverb.createWebAudioNode(audioContext, reverb || null);
      originalReverbNode.output.connect(originalGain);
      originalReverbNode.setPlaying(video && !video.paused);
      lastAppliedOriginalNR = null;
    } else if (originalReverbNode && window.VoiceCutReverb) {
      originalReverbNode.update(reverb || null, { immediate: opts.immediate !== false });
      originalReverbNode.setPlaying(video && !video.paused);
    }
    // Avoid disconnecting/reconnecting MediaElementSource when only reverb sliders move (prevents Android/TalkBack audio chopping).
    if (lastAppliedOriginalNR === nrLevel) return;
    lastAppliedOriginalNR = nrLevel;
    try { originalSource.disconnect(); } catch {}
    if (originalNRChain) {
      try { originalNRChain.input.disconnect(); originalNRChain.output.disconnect(); } catch {}
      originalNRChain = null;
    }
    const targetNode = originalReverbNode ? originalReverbNode.input : originalGain;
    if (nrLevel === 'off') {
      originalSource.connect(targetNode);
    } else {
      originalNRChain = buildNRChain(nrLevel);
      originalSource.connect(originalNRChain.input);
      originalNRChain.output.connect(targetNode);
    }
  }
  function seekTo(time) {
    if (Math.abs(video.currentTime-time) < 0.001 && video.readyState >= 2) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let timer = 0;
      const armSeekTimer = () => {
        timer = setTimeout(() => {
          // A hidden page's timers freeze, so this deadline must not fire the
          // moment the page thaws on return: a seek that spans going to
          // another app gets the same grace as the export watchdog.
          if (document.hidden) { armSeekTimer(); return; }
          video.removeEventListener('seeked', done);
          reject(new Error('Video seek timed out.'));
        }, 10000);
      };
      function done() { clearTimeout(timer); resolve(); }
      armSeekTimer();
      video.addEventListener('seeked', done, {once:true});
      video.currentTime = time;
    });
  }
  function measureBlobDuration(blob) {
    return new Promise((resolve) => {
      let settled = false;
      const url = URL.createObjectURL(blob);
      const done = (value) => { if (settled) return; settled = true; clearTimeout(timer); URL.revokeObjectURL(url); resolve(value); };
      const timer = setTimeout(() => done(NaN), 15000);
      const probe = document.createElement('video');
      probe.preload = 'metadata'; probe.muted = true;
      probe.onloadedmetadata = () => done(probe.duration);
      probe.onerror = () => done(NaN);
      probe.src = url;
    });
  }
  function measureBlobSize(blob) {
    return new Promise((resolve) => {
      let settled = false;
      const url = URL.createObjectURL(blob);
      const done = (value) => { if (settled) return; settled = true; clearTimeout(timer); URL.revokeObjectURL(url); resolve(value); };
      const timer = setTimeout(() => done(null), 15000);
      const probe = document.createElement('video');
      probe.preload = 'metadata'; probe.muted = true;
      probe.onloadedmetadata = () => done({ width: probe.videoWidth || 0, height: probe.videoHeight || 0 });
      probe.onerror = () => done(null);
      probe.src = url;
    });
  }
  function formatExportLength(seconds) {
    const total = Math.max(0, Math.round(seconds));
    const h = Math.floor(total/3600), m = Math.floor((total%3600)/60), s = total%60;
    const parts = [];
    if (h) parts.push(h + (h===1?' hour':' hours'));
    if (m) parts.push(m + (m===1?' minute':' minutes'));
    if (s || !parts.length) parts.push(s + (s===1?' second':' seconds'));
    return parts.join(' ');
  }
  // WebCodecs direct MP4 path: encodes Constrained-Baseline H.264 + AAC
  // (Opus where AAC is unavailable) and muxes a moov-first fragmented MP4
  // with our own muxer, so the file plays everywhere including Instagram.
  // An export clock pauses across seeks, so video and audio stay in sync.
  function webCodecsExportSize() {
    return VoiceCutCore.exportShapeSize(project.exportShape, project.resolution, project.rotation, video.videoWidth, video.videoHeight);
  }
  function exportShapeLabel() {
    return { original: 'Original', portrait: 'Portrait 9:16', landscape: 'Landscape 16:9', square: 'Square 1:1' }[project.exportShape] || 'Original';
  }
  function exportShapeWords() {
    return project.exportShape && project.exportShape !== 'original' ? exportShapeLabel() + ' shape. Fills the frame from the middle of your video. ' : '';
  }
  function applyExportShapePreview() {
    const wrap = document.getElementById('videoWrapper'), vid = document.getElementById('mainVideo');
    if (!wrap || !vid) return;
    const aspects = { portrait: '9/16', landscape: '16/9', square: '1/1' };
    if (aspects[project.exportShape]) { wrap.style.aspectRatio = aspects[project.exportShape]; vid.style.objectFit = 'cover'; }
    else { wrap.style.aspectRatio = ''; vid.style.objectFit = ''; }
  }
  function webCodecsAvcCodec(height) {
    // Constrained Baseline stays free of B-frames (decode order equals
    // presentation order) and decodes on every phone. Level 3.0 covers up
    // to 720p; 1080p needs level 4.0.
    return height > 720 ? 'avc1.42E028' : 'avc1.42E01E';
  }
  async function webCodecsExportAvailable() {
    try {
      if (!window.VideoEncoder || !window.AudioEncoder || !window.VideoFrame ||
          !window.AudioData || !window.VoiceCutMuxer) return false;
      const size = webCodecsExportSize();
      const v = await VideoEncoder.isConfigSupported({
        codec: webCodecsAvcCodec(size.height), width: size.width, height: size.height,
        bitrate: 6000000, framerate: Number(project.fps),
      });
      if (!v.supported) return false;
      const aac = await AudioEncoder.isConfigSupported({
        codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 128000,
      });
      if (aac.supported) return true;
      const opus = await AudioEncoder.isConfigSupported({
        codec: 'opus', sampleRate: 48000, numberOfChannels: 2, bitrate: 128000,
      });
      return !!opus.supported;
    } catch (e) { return false; }
  }
  // Export audio diagnostics: one snapshot of every setting that can touch
  // sound, spoken briefly for TalkBack users and kept in full on
  // window.VoiceCutDebug.lastExport plus the console for bug reports.
  function exportAudioSnapshot(path) {
    let keptRanges = [];
    try { keptRanges = (VoiceCutCore.ranges(project) || []).map(r => [Math.round(r.start * 100) / 100, Math.round(r.end * 100) / 100]); } catch (e) {}
      const snap = {
      path,
      audioMode: path === 'recording' ? 'live-capture' : undefined,
      audioFallbackReason: path === 'recording' ? (window.VoiceCutDebug?.lastFailover || '') : '',
      format: project.format,
      shape: project.exportShape || 'original',
      noiseReduction: project.originalAudio?.noiseReduction || 'off',
      enhancedOriginal: !!project.originalAudio?.enhanced,
      ducking: project.ducking?.enabled ? `on@${project.ducking.level}%` : 'off',
      normalize: project.exportNormalize === true ? 'on' : 'off',
      clips: (project.clips || []).map(c => ({ type: c.type, volume: c.volume, muted: !!c.muted, nr: c.noiseReduction || 'off', enhanced: !!c.isEnhancedOriginal })),
      ranges: keptRanges,
      speedRanges: (project.speedRanges || []).length,
      playbackSpeed: project.playbackSpeed,
      fps: project.fps,
    };
    try { window.VoiceCutDebug = window.VoiceCutDebug || {}; window.VoiceCutDebug.lastExport = snap; } catch (e) {}
    try { console.log('[VoiceCut export audio]', JSON.stringify(snap)); } catch (e) {}
    return snap;
  }
  function exportAudioWords(snap) {
    const nr = snap.noiseReduction === 'off' ? 'off' : snap.noiseReduction + (snap.enhancedOriginal ? ', enhanced' : '');
    const dk = snap.ducking === 'off' ? 'off' : 'on at ' + project.ducking.level + ' percent';
    const nz = snap.normalize === 'on' ? '. Fixed 1.5 times audio boost on; clipping is possible.' : '';
    const types = snap.clips.map(c => c.type === 'sfx' ? 'sound effect' : c.type === 'music' ? 'music' : 'voice-over');
    const tr = !types.length ? 'no extra tracks' : types.length + ' extra track' + (types.length === 1 ? '' : 's') + ': ' + types.join(', ');
    return `Noise reduction ${nr}. Ducking ${dk}.${nz} ${tr}.`;
  }
  let readyNativeExport = null;
  async function runNativeOfflineExport() {
    const bridge = window.flutter_inappwebview, status = $('#exportStatus');
    if (!bridge || isExporting || editorAgentBusy || cleanupBusy || dialogueBusy || captionRequestBusy) return;
    const reject = message => { status.textContent = message; announce(message,true); };
    const ranges = VoiceCutCore.ranges(project), original = project.originalAudio || {};
    if (!project.videoFile || !(project.duration > 0 && project.duration <= 120)) return reject('Native export needs a whole video up to two minutes long.');
    if (ranges.length !== 1 || ranges[0].start > 0.001 || Math.abs(ranges[0].end-project.duration)>0.005 ||
        project.freezes?.length || project.clipAudioRanges?.length || VoiceCutCore.speedRangesOf(project).length || project.playbackSpeed !== 1 ||
        project.rotation || (project.videoFilter && project.videoFilter !== 'normal') || project.exportShape !== 'original' ||
        (project.crop && (project.crop.x || project.crop.y || project.crop.w !== 100 || project.crop.h !== 100)) ||
        (project.captionSettings?.burnIn && project.captions?.length) || project.textOverlays?.length ||
        original.enhanced || original.fadeIn || original.fadeOut || (original.noiseReduction && original.noiseReduction !== 'off') ||
        window.VoiceCutReverb?.isActive?.(original.reverb) || project.exportNormalize || original.exportPanStart || original.exportPanEnd || original.exportPanPoints?.length || project.exportCutFade) {
      return reject('Native export cannot preserve these picture or audio edits. Use the editor export for this project.');
    }
    const clips = project.clips.filter(c=>!c.muted && !c.isEnhancedOriginal);
    if (clips.length > 8 || clips.some(c=>!c.file || !['voiceover','music','sfx'].includes(c.type) ||
        [c.trimStart,c.trimEnd,c.fadeIn,c.fadeOut].some(n=>n != null && (!Number.isFinite(n) || n < 0)) || c.replaceAudio || c.extendVideo ||
        (c.noiseReduction && c.noiseReduction !== 'off') || window.VoiceCutReverb?.isActive?.(c.reverb) ||
        !Number.isFinite(c.startTime) || c.startTime < 0 || c.startTime >= project.duration ||
        !(c.duration-(c.trimStart||0)-(c.trimEnd||0)>0))) {
      return reject('Native export supports up to eight audio tracks starting within the video, without effects or replacement.');
    }
    if ([project.videoFile,...clips.map(c=>c.file)].some(f=>!f.size || f.size>256*1024*1024)) return reject('A media file exceeds the native export size limit.');
    video.pause();
    for (const node of audioNodes.values()) node.element.pause();
    isExporting = true; exportCancelled = false;
    lockExportControls(true);
    $('#btnCancelExport').disabled = false;
    $('#btnSaveNativeExport').classList.add('hidden');
    readyNativeExport = null;
    const tokens = [];
    let jobId = null;
    const cancelled = () => { if (exportCancelled) throw new DOMException('Cancelled','AbortError'); };
    exportCleanup = () => { if (jobId) bridge.callHandler('nativeCancel',jobId).catch(()=>{}); };
    try {
      const stage = async (file) => {
        const token = await bridge.callHandler('shareExportStart','mp4','native',file.size);
        if (!token) throw new Error('Update the Android app to use native export.');
        tokens.push(token);
        const chunk = 512*1024;
        for (let at=0; at<file.size; at+=chunk) {
          cancelled();
          const part = await blobToBase64(file.slice(at,at+chunk));
          await bridge.callHandler('shareExportChunk',token,at/chunk,part);
        }
        return token;
      };
      status.textContent = 'Preparing local media. Keep VoiceCut open until Android export starts.';
      const source = await stage(project.videoFile), stems=[];
      const us = value => Math.round((value || 0)*1e6);
      for (const c of clips) stems.push({id:await stage(c.file),startUs:us(c.startTime),gain:Math.max(0,Math.min(2,(c.volume ?? 100)/100)),kind:c.type,
        trimStartUs:us(c.trimStart),trimEndUs:us(c.trimEnd),fadeInUs:us(c.fadeIn),fadeOutUs:us(c.fadeOut)});
      cancelled();
      const gain = original.muted ? 0 : Math.max(0,Math.min(2,(original.volume ?? 100)/100));
      const duck = project.ducking?.enabled ? Math.max(0,Math.min(1,1-(project.ducking.level ?? 30)/100)) : 1;
      jobId = await bridge.callHandler('nativeExportStart',source,stems,gain,duck);
      if (typeof jobId !== 'string' || !jobId) throw new Error('The installed Android app does not support native export.');
      tokens.length = 0;
      if (exportCancelled) await bridge.callHandler('nativeCancel',jobId);
      let previous = -1;
      while (true) {
        const update = await bridge.callHandler('nativeStatus',jobId);
        if (!update) throw new Error('Android no longer has this export job.');
        if (update.state === 'complete') break;
        if (update.state === 'failed') throw new Error(update.message || 'Android could not finish the export.');
        if (update.state === 'cancelled') throw new DOMException('Cancelled','AbortError');
        if (!exportCancelled && update.percent !== previous) { previous=update.percent; status.textContent=`Android export: ${previous}%. No playback capture.`; }
        await new Promise(resolve=>setTimeout(resolve,600));
      }
      cancelled();
      readyNativeExport = jobId;
      $('#btnSaveNativeExport').classList.remove('hidden');
      status.textContent = 'Native export complete. Choose Save Native MP4.';
      announce(status.textContent,true);
    } catch (e) {
      if (jobId) await bridge.callHandler('nativeCancel',jobId).catch(()=>{});
      reject(exportCancelled ? 'Native export cancelled. No partial file was saved.' : 'Native export failed: ' + e.message);
    } finally {
      for (const token of tokens) await bridge.callHandler('shareExportAbort',token).catch(()=>{});
      exportCleanup = null; isExporting = false; lockExportControls(false);
      $('#btnCancelExport').disabled = true;
    }
  }

  async function doExportWebCodecs(allowLiveCapture = false) {
    const failover = (why) => { const error = new Error(why || 'WebCodecs export failed.'); error.retryRecording = true; throw error; };
    // Clear any older file behind the Save button before starting.
    exportedBlob = null;
    exportedVideoEl.removeAttribute('src');
    for (const id of ['exportedVideo', 'btnPlayExported', 'btnDownloadExported', 'btnShareExported']) $('#' + id).classList.add('hidden');
    const ranges = VoiceCutCore.ranges(project);
    const speedRanges = VoiceCutCore.speedRangesOf(project);
    const globalSpeed = project.playbackSpeed || 1;
    const duration = VoiceCutCore.keptRangesDuration(ranges, speedRanges) / globalSpeed;
    const freezes = [...(project.freezes || [])].filter(f => Number.isFinite(f.at) && Number.isFinite(f.hold)).sort((a, b) => a.at - b.at);
    const tailPlan = VoiceCutCore.individualAudioDurationPlan(duration, project.clips.filter(c=>!c.isEnhancedOriginal), project.extendVideo === true);
    const tailLength = tailPlan?.extension || 0;
    const exportDuration = duration + tailLength + freezes.reduce((sum, f) => sum + f.hold, 0);
    if (!(video.videoWidth > 0 && video.videoHeight > 0) || video.readyState < 2) {
      try {
        video.load();
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => { cleanup(); reject(new Error('LOAD_TIMEOUT')); }, 15000);
          const cleanup = () => { clearTimeout(timer); video.removeEventListener('canplay', onReady); video.removeEventListener('error', onErr); };
          const onReady = () => { cleanup(); resolve(); };
          const onErr = () => { cleanup(); reject(new Error('LOAD_ERROR')); };
          video.addEventListener('canplay', onReady, { once: true });
          video.addEventListener('error', onErr, { once: true });
        });
      } catch (e) { /* the check below reports it in plain words */ }
    }
    const audioOnly = !(video.videoWidth > 0 && video.videoHeight > 0) && Number.isFinite(video.duration) && video.duration > 0 && video.readyState >= 1;
    if (!audioOnly && !(video.videoWidth > 0 && video.videoHeight > 0)) failover('The video picture is not loaded.');
    video.pause();
    for (const node of audioNodes.values()) node.element.pause();
    isExporting = true; exportCancelled = false; lockExportControls(true);
    exportTail = null; exportMusicEnd = tailLength > 0 ? duration + tailLength : null;
    resetExportVisibleClock();
    ensureExportNotifications();
    startExportBackgroundJob();
    duckExportHotSince = 0; duckExportSpokeUntil = 0; duckSilenceStart = null; exportCutHold = false;
    // Clip levels, ducking and fades are pushed on a steady clock as well as
    // on animation frames: frames stop while the decoder or a screen reader
    // holds the main thread, and a stale music level is exactly what the
    // exported file must never keep.
    let offlinePlan = null, offlineFallbackReason = '', preparingOffline = true;
    const syncDirectAudio = () => { if (allowLiveCapture && !offlinePlan && !preparingOffline) syncAudioPlayback(true); };
    const audioTick = setInterval(() => { if (isExporting && !exportCancelled) { try { syncDirectAudio(); } catch (e) {} } }, 40);
    exportRecorder = null;
    $('#btnDoExport').disabled = true;
    $('#btnCancelExport').disabled = false;
    $('#exportProgressContainer').classList.remove('hidden');
    $('#exportProgressContainer').removeAttribute('aria-hidden');
    $('#exportStatus').textContent = 'Exporting. Background continuation depends on your device; keep the app open if possible.';
    $('#exportProgressBar').style.width = '0%'; $('#exportProgressBar').setAttribute('aria-valuenow', '0');
    setExportProgressText(0);
    announce('Export started. ' + exportShapeWords() + exportAudioWords(exportAudioSnapshot('direct')) + ' Background continuation depends on your device; keep the app open if possible.');
    // Try a sample-clock mix only for the subset whose source timestamps and
    // edits can be checked. Unsupported projects retain the existing path;
    // no effect is silently removed. Preparation is cancellable and cannot
    // change project files or edits.
    const originalVideoMuted = video.muted;
    let preparationCancelled = false;
    exportCleanup = () => {
      preparationCancelled = true;
      clearInterval(audioTick); preparingOffline = false; stopExportBackgroundJob();
      video.muted = originalVideoMuted; isExporting = false; lockExportControls(false);
      $('#btnDoExport').disabled = false; $('#btnCancelExport').disabled = true; exportCleanup = null;
    };
    if (window.VoiceCutOfflineProjectAudio && window.VoiceCutOfflineMp4Decoder &&
        !freezes.length) {
      $('#exportStatus').textContent = 'Preparing audio for export.';
      try {
        const rate = 48000;
        const detectedAudio = window.VoiceCutOfflineMp4Timeline?.hasAudioTrack
          ? await window.VoiceCutOfflineMp4Timeline.hasAudioTrack(project.videoFile).catch(() => null)
          : null;
        const hasOriginalAudio = detectedAudio === null ? true : detectedAudio;
        const totalInputBytes = (project.videoFile?.size || 0) + (project.clips || []).reduce((sum, c) => sum + (c.file?.size || 0), 0);
        const exportProject = {...project, ducking: {...project.ducking, enabled: false}};
        const prepared = await window.VoiceCutOfflineProjectAudio.prepareProject(exportProject, {
          core: VoiceCutCore, mixer: window.VoiceCutOfflineAudio, sampleRate: rate,
          hasOriginalAudio, sourceTimelineAlignmentVerified: true, streamMix: totalInputBytes > 64 * 1024 * 1024,
          allowNormalize: true, softLimit: true, reverb: window.VoiceCutReverb || null,
          maxInputBytes: 192 * 1024 * 1024, maxDecodedBytes: 256 * 1024 * 1024,
          isCancelled: () => preparationCancelled || exportCancelled || !isExporting,
          decode: async (file, sampleRate, {role, maxPcmBytes, maxInputBytes}) => {
            const options = {
              isCancelled: () => preparationCancelled || exportCancelled || !isExporting,
              maxPcmBytes: maxPcmBytes || 192 * 1024 * 1024,
              maxInputBytes: maxInputBytes || 192 * 1024 * 1024,
            };
            // Checked WAVE and MP3 overlays have no MP4 edit list. Identify
            // their formats by bytes, never the extension. Original video requires the
            // strict MP4 timestamp mapping.
            if (role === 'overlay') {
              const head = new Uint8Array(await file.slice(0,12).arrayBuffer());
              if (window.VoiceCutOfflineWaveDecoder && head.length === 12 && String.fromCharCode(...head.subarray(0,4)) === 'RIFF' &&
                  String.fromCharCode(...head.subarray(8,12)) === 'WAVE')
                return window.VoiceCutOfflineWaveDecoder.decode(file, sampleRate, options);
              if (window.VoiceCutOfflineMp3Decoder && head.length >= 3 &&
                  ((head[0] === 73 && head[1] === 68 && head[2] === 51) || (head[0] === 255 && (head[1] & 0xe0) === 0xe0)))
                return window.VoiceCutOfflineMp3Decoder.decode(file, sampleRate, options);
              try {
                return await window.VoiceCutOfflineMp4Decoder.decode(file, sampleRate, options);
              } catch (mp4Err) {
                // Look both up on window: an unprefixed OfflineAudioContext is a
                // ReferenceError in Safari, where only the webkit-prefixed one
                // exists, so the plain-or-prefixed fallback used to crash here.
                const DecCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
                if (typeof DecCtx !== 'function') throw mp4Err;
                const decCtx = new DecCtx(2, 1, sampleRate);
                const rawBuf = await decCtx.decodeAudioData(await file.arrayBuffer());
                if (rawBuf.sampleRate === sampleRate && rawBuf.numberOfChannels <= 2) return rawBuf;
                const targetCh = Math.min(2, Math.max(1, rawBuf.numberOfChannels));
                const targetLen = Math.max(1, Math.ceil(rawBuf.duration * sampleRate));
                const resCtx = new DecCtx(targetCh, targetLen, sampleRate);
                const srcNode = resCtx.createBufferSource();
                srcNode.buffer = rawBuf;
                srcNode.connect(resCtx.destination);
                srcNode.start(0);
                return await resCtx.startRendering();
              }
            }
            return window.VoiceCutOfflineMp4Decoder.decode(file, sampleRate, options);
          },
        });
        if (preparationCancelled || exportCancelled || !isExporting) return;
        offlinePlan = prepared.plan;
      } catch (e) {
        if (preparationCancelled || exportCancelled || !isExporting || e.cancelled) return;
        offlineFallbackReason = (e && e.message) ? String(e.message) : 'Offline audio unavailable for this project.';
        console.warn('VoiceCut: offline audio preparation failed.', e);
      }
    } else if (freezes.length) {
      offlineFallbackReason = 'Offline export does not yet support freeze frames.';

    }
    preparingOffline = false;
    if (preparationCancelled || exportCancelled || !isExporting) return;
    if (!offlinePlan && !allowLiveCapture) {
      const reason = offlineFallbackReason || 'An audio effect or source is not supported by offline export.';
      exportCleanup?.();
      throw new Error(reason + ' No live audio was recorded.');
    }
    let tap = null, exportMixGain = null;
    if (window.VoiceCutDebug?.lastExport) {
      window.VoiceCutDebug.lastExport.audioMode = offlinePlan ? 'offline' : 'live-capture';
      window.VoiceCutDebug.lastExport.audioFallbackReason = offlinePlan ? '' : offlineFallbackReason;
    }
    if (offlinePlan) {
      video.muted = true;
      $('#exportStatus').textContent = 'Exporting with independently mixed audio. Preview ducking does not affect the file.';
    } else {
      const liveWhy = offlineFallbackReason ? ' Reason: ' + offlineFallbackReason : '';
      const liveMsg = 'This export runs on your device (does not use internet) and uses live audio recording.' + liveWhy + ' Keep the app open during export.';
      $('#exportStatus').textContent = liveMsg;
      announce(liveMsg);
      await ensureAudioContext().resume();
      if (preparationCancelled || exportCancelled || !isExporting) return;
      tap = await createExportAudioTap();
      if (preparationCancelled || exportCancelled || !isExporting) {
        try { tap?.node.disconnect(); tap?.mute.disconnect(); } catch (e) {}
        return;
      }
      if (!tap) { exportCleanup?.(); failover('This browser cannot record sound.'); }
      exportMixGain = createExportMixGain(tap.node);
    }
    const size = webCodecsExportSize();
    exportCanvas.height = size.height;
    exportCanvas.width = size.width;
    const ctx = exportCanvas.getContext('2d');
    const fps = Number(project.fps) || 30;
    const frameIntervalUs = Math.round(1000000 / fps);
    let badFrames = 0;
    const drawAudioOnlyFrame = () => {
      const grad = ctx.createLinearGradient(0, 0, 0, exportCanvas.height);
      grad.addColorStop(0, '#1a1a2e'); grad.addColorStop(1, '#0f0f1a');
      ctx.fillStyle = grad; ctx.fillRect(0, 0, exportCanvas.width, exportCanvas.height);
      ctx.fillStyle = '#ffffff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = `${Math.round(exportCanvas.height / 10)}px sans-serif`;
      ctx.fillText('\u{1F399}', exportCanvas.width / 2, exportCanvas.height / 2 - exportCanvas.height / 12);
      ctx.font = `${Math.round(exportCanvas.height / 20)}px sans-serif`;
      ctx.fillText((project.name || 'VoiceCut audio').slice(0, 60), exportCanvas.width / 2, exportCanvas.height / 2 + exportCanvas.height / 8);
    };
    const drawFrame = () => {
      if (audioOnly) { ctx.filter = 'none'; drawAudioOnlyFrame(); return; }
      ctx.fillStyle = '#000'; ctx.fillRect(0, 0, exportCanvas.width, exportCanvas.height);
      ctx.filter = VoiceCutCore.VIDEO_FILTERS[project.videoFilter] || 'none';
      let rect;
      try {
        rect = VoiceCutCore.cropRect(project.crop?.preset || 'original', video.videoWidth, video.videoHeight, project.crop);
      } catch (e) {
        if (++badFrames > 120) throw new Error('The video picture dropped out during export. Play the video once, then try again.');
        ctx.filter = 'none';
        return;
      }
      badFrames = 0;
      const cw = exportCanvas.width, ch = exportCanvas.height;
      const rotation = ((Number(project.rotation) % 360) + 360) % 360;
      const portrait = rotation === 90 || rotation === 270;
      const fitW = portrait ? ch : cw, fitH = portrait ? cw : ch;
      const cover = VoiceCutCore.exportShapeCover(project.exportShape);
      const scale = (cover ? Math.max : Math.min)(fitW / rect.w, fitH / rect.h), w = rect.w * scale, h = rect.h * scale;
      if (rotation === 0) { ctx.drawImage(video, rect.x, rect.y, rect.w, rect.h, (cw - w) / 2, (ch - h) / 2, w, h); ctx.filter = 'none'; return; }
      ctx.save(); ctx.translate(cw / 2, ch / 2); ctx.rotate(rotation * Math.PI / 180);
      ctx.drawImage(video, rect.x, rect.y, rect.w, rect.h, -w / 2, -h / 2, w, h); ctx.restore(); ctx.filter = 'none';
    };
    const drawCutFade = (index) => {
      const r=ranges[index], fade=Number(project.exportCutFade)||0;
      if(!r || fade<=0 || ranges.length<2 || audioOnly) return;
      const t=Math.max(r.start,Math.min(r.end,video.currentTime));
      const before=index>0 ? VoiceCutCore.keptRangeLen({start:r.start,end:t},speedRanges)/globalSpeed : Infinity;
      const after=index<ranges.length-1 ? VoiceCutCore.keptRangeLen({start:t,end:r.end},speedRanges)/globalSpeed : Infinity;
      const alpha=Math.max(0,1-Math.min(before,after)/fade);
      if(alpha>0) {ctx.save();ctx.globalAlpha=alpha;ctx.fillStyle='#000';ctx.fillRect(0,0,exportCanvas.width,exportCanvas.height);ctx.restore();}
    };
    // Live capture follows the audio render clock. Offline mixing uses the
    // monotonic clock instead and verifies it against the playing picture;
    // a stalled or desynchronized picture fails rather than saving a bad file.
    // Pauses and seeks stop the clock; watchdogs use visible wall time.
    let clockUs = 0, clockAudio = 0, clockRate = 1, clockRunning = false;
    const clockTick = () => {
      if (!clockRunning) return;
      const now = offlinePlan ? performance.now() / 1000 : audioContext.currentTime;
      clockUs += Math.max(0, (now - clockAudio) * 1000000 * clockRate);
      clockAudio = now;
    };
    const clockNowUs = () => { clockTick(); return Math.round(clockUs); };
    const clockStart = (rate) => { clockRate = rate; clockAudio = offlinePlan ? performance.now() / 1000 : audioContext.currentTime; clockRunning = true; };
    const clockPause = () => { clockTick(); clockRunning = false; };
    const mux = new window.VoiceCutMuxer.WCMuxer({ fragmentUs: 1000000 });
    const fileParts = [];
    const drainMuxer = () => { for (const b of mux.takeBoxes()) fileParts.push(b); };
    let venc = null, aenc = null, offlineEncoderFailure = null;
    let audioCodec = null, audioSampleRate = 0, audioChannels = 0;
    let finishAudio = () => {};
    // Everything a bug report needs about the sound, in one object. Missing
    // sound is never hidden behind an empty catch: it is counted, spoken, and
    // kept on window.VoiceCutDebug.lastExport.diag.
    const diag = {
      engine: 'direct', audioContext: '', audioTrack: '', sampleRate: 0, channels: 0,
      expectedSec: 0, capturedSec: 0, missingSec: 0, audioBlocks: 0,
      capturedFrames: 0, audioHoldSec: 0, audioHoldCount: 0,
      videoFrames: 0, driftUs: 0, lifecycle: { hidden: 0, visible: 0 }, finalDuration: NaN,
    };
    let pendingVideo = null; // duration chaining: each output's length is the gap to the next stamp
    let raf = 0, completed = 0, rangeIndex = 0, lastAnnouncement = -1, lastCt = null, lastCtWall = 0;
    let freezeIndex = 0, holdsDone = 0, freezeHoldUntil = 0, frozenTime = 0, currentHold = 0, holdStart = 0;
    let tailStartUs = null, tailPicture = null;
    let lastEmitUs = -frameIntervalUs, requestKey = true, audioDone = false, finished = false;
    let doneResolve = null, doneReject = null, pumpError = null;
    const donePromise = new Promise((resolve, reject) => { doneResolve = resolve; doneReject = reject; });
    const finishPump = () => { if (!finished) { finished = true; if (pumpError) doneReject(pumpError); else doneResolve(); } };
    // This runs on every animation frame. Writing the bar width (a CSS
    // transition restarts on every write), aria-valuenow and the progress
    // text at frame rate churns the accessibility tree TalkBack is walking
    // and steals frames from the pump, which the exported picture then
    // shows as flicker. The integer percent is the only thing anyone can
    // see or hear, so only a changed percent touches the page.
    let lastPercent = -1;
    const reportProgress = (elapsed) => {
      const percent = Math.max(lastPercent, Math.min(99, Math.round(100 * elapsed / exportDuration)));
      if (percent === lastPercent) return;
      lastPercent = percent;
      $('#exportProgressBar').style.width = percent + '%'; $('#exportProgressBar').setAttribute('aria-valuenow', String(percent));
      setExportProgressText(percent);
    };
    // An export is a job the user started: leaving the app must not cancel
    // it. Frames do not arrive while the page is hidden, so a timer drives the
    // same pump then; the system may still suspend a hidden WebView.
    let bgFrameTimer = 0;
    exportCleanup = () => {
      cancelAnimationFrame(raf); clearTimeout(bgFrameTimer); clearInterval(audioTick);
      exportCutHold = false;
      exportTail = null; exportMusicEnd = null;
      cancelOpeningExportAudio();
      clockRunning = false; audioDone = true;
      try { if (tap) tap.node.port.onmessage = null; } catch (e) {}
      try { tap?.node.disconnect(); } catch (e) {}
      try { tap?.mute.disconnect(); } catch (e) {}
      try { venc?.close(); } catch (e) {}
      try { aenc?.close(); } catch (e) {}
      venc = null; aenc = null;
      video.pause();
      for (const node of audioNodes.values()) node.element.pause();
      video.muted = originalVideoMuted;
      wireExportAudio(audioContext.destination);
      try { exportMixGain?.disconnect(); } catch (e) {}
      stopExportBackgroundJob();
      exportFrameKick = null;
      isExporting = false; lockExportControls(false); $('#btnDoExport').disabled = false; $('#btnCancelExport').disabled = true;
      exportCleanup = null;
      finishPump();
    };
    const activeSessionCleanup = exportCleanup;
    try {
      audioSampleRate = offlinePlan ? 48000 : audioContext.sampleRate;
      audioChannels = 2;
      const tryCodecs = ['mp4a.40.2', 'opus'];
      for (const c of tryCodecs) {
        try {
          const sup = await AudioEncoder.isConfigSupported({ codec: c, sampleRate: audioSampleRate, numberOfChannels: audioChannels, bitrate: 128000 });
          if (sup.supported) { audioCodec = c; break; }
        } catch (e) {}
      }
      if (!audioCodec) failover('This browser cannot record sound.');
      venc = new VideoEncoder({
        output: (chunk, meta) => {
          try {
            if (meta?.decoderConfig?.description && !mux.videoCfg) {
              mux.setVideoConfig(size.width, size.height, new Uint8Array(meta.decoderConfig.description));
            }
            const data = new Uint8Array(chunk.byteLength);
            chunk.copyTo(data);
            const cur = { ts: chunk.timestamp, key: chunk.type === 'key', data };
            if (pendingVideo) {
              mux.addVideoSample(pendingVideo.ts, Math.max(1, cur.ts - pendingVideo.ts), pendingVideo.key, pendingVideo.data);
              drainMuxer();
            }
            pendingVideo = cur;
          } catch (e) { if (offlinePlan) offlineEncoderFailure = e; else console.warn('VoiceCut export: a video sample could not be written.', e); }
        },
        error: () => { if (!exportCancelled && !finished) { exportCancelled = true; exportCleanup?.(); announce('Recording failed. Try another browser or resolution.', true); } },
      });
      venc.configure({ codec: webCodecsAvcCodec(size.height), width: size.width, height: size.height, bitrate: 6000000, framerate: fps, avc: { format: 'avc' } });
      aenc = new AudioEncoder({
        output: (chunk, meta) => {
          try {
            if (!mux.audioCfg) {
              const desc = meta?.decoderConfig?.description;
              mux.setAudioConfig({
                codec: audioCodec === 'mp4a.40.2' ? 'aac' : 'opus',
                sampleRate: audioSampleRate, channels: audioChannels, bitrate: 128000,
                asc: desc ? new Uint8Array(desc) : null,
              });
            }
            const data = new Uint8Array(chunk.byteLength);
            chunk.copyTo(data);
            const dur = chunk.duration || Math.round(1024 / audioSampleRate * 1000000);
            mux.addAudioSample(chunk.timestamp, dur, data);
            drainMuxer();
          } catch (e) { if (offlinePlan) offlineEncoderFailure = e; else console.warn('VoiceCut export: an audio sample could not be written.', e); }
        },
        error: () => { if (!exportCancelled && !finished) { exportCancelled = true; exportCleanup?.(); announce('Recording failed. Try another browser or resolution.', true); } },
      });
      aenc.configure({ codec: audioCodec, sampleRate: audioSampleRate, numberOfChannels: audioChannels, bitrate: 128000 });
      drainMuxer();
      // ---- Export audio pump -------------------------------------------------
      // Sound is copied on the audio thread by the worklet tap, in whole
      // 1024-frame blocks. Nothing is read from the main thread, so a page
      // throttled by another app cannot drop the sound it was capturing: the
      // blocks wait in the queue and are encoded the moment JavaScript runs
      // again. (Reading a MediaStreamTrackProcessor on the main thread is what
      // used to lose seconds of audio, which was then filled with silence.)
      const BLOCK = 1024;
      const exportRate = project.playbackSpeed || 1;
      let carry = [], carryFrames = 0, lastAudioTs = -1, audioBaseUs = -1, nextBlockKept = 0;
      let needPostCutFadeIn = false, heldAudioBlock = null;
      let pumpStarted = false, clockStarted = false, pumpStartWall = 0, pumpStartFrame = 0;
      let audioBlocksEncoded = 0, capturedFrames = 0;
      let holdingForAudio = false, holdStartedAt = 0, holdStartedVisible = 0, lastHoldResumeTry = 0, lastHoldAnnounce = 0, audioHoldMs = 0, audioHoldCount = 0;
      // Paused media cannot provide the missing sound: the worklet still
      // renders blocks, but those blocks must not count as catch-up or be
      // encoded. Tag blocks on the audio thread so delayed pre-pause blocks
      // can still catch up. An open interval has no end until playback resumes.
      let audioHolds = [], openAudioHold = null;
      const audioFrameNow = () => Math.floor(audioContext.currentTime * audioSampleRate);
      // True only while the picture is jumping across a deleted range. Sound
      // captured during that jump has no place on the kept timeline, so it is
      // discarded instead of stretching the file.
      let cuttingAway = false;
      let lastBlockWall = 0, lastDeliveredAudioFrame = null, lastDeliveryVisible = null;
      const audioContentSec = () => nextBlockKept / (audioSampleRate || 48000);
      diag.sampleRate = audioSampleRate; diag.channels = audioChannels;
      const flushHeldBlock = (fadeOut) => {
        if (!heldAudioBlock) return;
        const hb = heldAudioBlock; heldAudioBlock = null;
        if (fadeOut) VoiceCutCore.applyCutMicroFade(hb.out, audioChannels, BLOCK, Math.round(audioSampleRate * 0.012), 'out');
        try {
          aenc.encode(new AudioData({
            format: 'f32-planar', sampleRate: audioSampleRate, numberOfFrames: BLOCK,
            numberOfChannels: audioChannels, timestamp: hb.ts, data: hb.out.buffer,
          }));
        } catch (e) { console.warn('VoiceCut export: a sound block could not be encoded.', e); }
      };
      const encodeReadyBlocks = () => {
        while (carryFrames >= BLOCK && isExporting && !exportCancelled) {
          const out = new Float32Array(BLOCK * audioChannels);
          let need = BLOCK, qp = 0;
          while (need > 0) {
            const head = carry[qp];
            const take = Math.min(need, head.n - (head.off || 0));
            for (let c = 0; c < audioChannels; c++) {
              out.set(head.planes[Math.min(c, head.planes.length - 1)].subarray(head.off || 0, (head.off || 0) + take), c * BLOCK + (BLOCK - need));
            }
            head.off = (head.off || 0) + take;
            need -= take;
            if (head.off >= head.n) qp++;
          }
          const blockRate = (carry[0] && carry[0].rate) || exportRate;
          carry = carry.slice(qp);
          carryFrames -= BLOCK;
          if (needPostCutFadeIn) {
            VoiceCutCore.applyCutMicroFade(out, audioChannels, BLOCK, Math.round(audioSampleRate * 0.012), 'in');
            needPostCutFadeIn = false;
          }
          const ts = VoiceCutCore.audioBlockTimestamp(audioBaseUs < 0 ? 0 : audioBaseUs, nextBlockKept, audioSampleRate, lastAudioTs);
          nextBlockKept += Math.round(BLOCK * blockRate);
          lastAudioTs = ts;
          flushHeldBlock(false);
          heldAudioBlock = { out, ts };
          audioBlocksEncoded++;
        }
      };
      const receiveAudio = (planes, frames) => {
        if (!pumpStarted || audioDone || !isExporting || exportCancelled) return;
        if (!planes || !planes.length || !(frames > 0)) return;
        if (!clockRunning && cuttingAway) return;
        capturedFrames += frames;
        lastBlockWall = performance.now();
        diag.audioContext = audioContext.state || '';
        if (audioBaseUs < 0) audioBaseUs = 0;
        const inHold = freezeHoldUntil && performance.now() < freezeHoldUntil;
        carry.push({ n: frames, planes, rate: inHold ? 1 : exportRate });
        carryFrames += frames;
        encodeReadyBlocks();
        // The export clock starts with the first sound it actually has, so the
        // file never opens with silence waiting for the audio graph to wake up.
        if (!clockStarted) { clockStarted = true; clockStart(project.playbackSpeed); }
      };
      if (tap) tap.node.port.onmessage = (event) => {
        const data = event && event.data;
        if (!data || !data.planes || !pumpStarted || audioDone || !isExporting || exportCancelled) return;
        // The audio thread continues to render silence while playback is
        // paused. Exclude exactly that interval, even when messages arrive
        // after resume, and accept already-queued pre-pause samples normally.
        if (!Number.isSafeInteger(data.startFrame)) {
          if (!exportCancelled && !finished) {
            exportCancelled = true; exportCleanup?.();
            $('#exportStatus').textContent = 'Export failed: the captured audio timing was unavailable. Please try again.';
            announce($('#exportStatus').textContent, true);
          }
          return;
        }
        const blockEnd = data.startFrame + data.frames;
        // Worklet messages queued during audio warm-up are not part of the
        // recording, even if the main thread delivers them after pump start.
        if (blockEnd <= pumpStartFrame) return;
        const slices = VoiceCutCore.audioSlicesOutsideHolds(data.startFrame, data.frames, audioHolds);
        for (const slice of slices) {
          const start = Math.max(slice.offset, pumpStartFrame - data.startFrame);
          const end = slice.offset + slice.frames;
          if (end > start) receiveAudio(data.planes.map(p => p.subarray(start, end)), end - start);
        }
        lastDeliveredAudioFrame = blockEnd;
        lastDeliveryVisible = exportVisibleNow();
        audioHolds = audioHolds.filter(h => h.end == null || h.end > blockEnd);
      };
      // pumpStartWall holds visible-clock time (see exportVisibleNow): the
      // 12-second no-sound deadline below must not count time the page spent
      // frozen in another app, or leaving right after pressing Export fails
      // the export before it ever had a chance to make sound.
      const startAudioPump = () => { pumpStartFrame = audioFrameNow(); pumpStarted = true; pumpStartWall = exportVisibleNow(); diag.audioTrack = 'worklet'; };
      finishAudio = () => {
        audioDone = true;
        flushHeldBlock(false);
        // The last partial block is padded to one encoder block. That is the
        // codec's own block size, not a hole in the timeline: every real sample
        // captured is still in the file at its own timestamp.
        if (carryFrames > 0 && !exportCancelled) {
          const out = new Float32Array(BLOCK * audioChannels);
          let qp = 0;
          for (const head of carry) {
            const left = head.n - (head.off || 0);
            for (let c = 0; c < audioChannels; c++) {
              out.set(head.planes[Math.min(c, head.planes.length - 1)].subarray(head.off || 0, head.n), c * BLOCK + qp);
            }
            qp += left;
          }
          const ts = VoiceCutCore.audioBlockTimestamp(audioBaseUs < 0 ? 0 : audioBaseUs, nextBlockKept, audioSampleRate, lastAudioTs);
          nextBlockKept += BLOCK;
          lastAudioTs = ts;
          try {
            aenc.encode(new AudioData({
              format: 'f32-planar', sampleRate: audioSampleRate, numberOfFrames: BLOCK,
              numberOfChannels: audioChannels, timestamp: ts, data: out.buffer,
            }));
          } catch (e) { console.warn('VoiceCut export: the closing sound block could not be encoded.', e); }
        }
        carry = []; carryFrames = 0;
      };
      // Compare delivery against the audio thread's own render position, not
      // wall time. Separate hardware and system clocks drift over long videos;
      // the old cumulative wall-minus-samples calculation could enter a hold
      // even though all blocks were arriving normally. A true delivery backlog
      // still pauses video; an inactive audio graph must not auto-resume until
      // it has actually delivered a post-hold block.
      const audioBacklogSec = () => VoiceCutCore.audioRenderBacklogSec(audioFrameNow(), lastDeliveredAudioFrame, audioSampleRate);
      const audioCatchUp = () => {
        if (audioContext.state !== 'running') return 'hold';
        // If the render clock itself stops despite a 'running' state, a
        // backlog comparison alone cannot see it. Do not silently save the
        // video that advanced without sound while the graph was stuck.
        if (!holdingForAudio && lastDeliveryVisible !== null &&
            exportVisibleNow() - lastDeliveryVisible > 1000 &&
            audioFrameNow() <= lastDeliveredAudioFrame + BLOCK) {
          throw new Error('Sound capture stopped during export. Please try again.');
        }
        if (holdingForAudio && openAudioHold && !(lastDeliveredAudioFrame > openAudioHold.start)) return 'hold';
        return VoiceCutCore.audioCatchUpAction(audioBacklogSec(), holdingForAudio, 0.3, 0.12);
      };
      const audioDiagnostics = () => {
        diag.expectedSec = Math.round((clockNowUs() / 1000000) * 1000) / 1000;
        diag.capturedSec = Math.round(audioContentSec() * 1000) / 1000;
        diag.missingSec = offlinePlan ? Math.max(0, Math.round((offlinePlan.length - capturedFrames) / audioSampleRate * 1000) / 1000) : Math.round(audioBacklogSec() * 1000) / 1000;
        diag.audioBlocks = audioBlocksEncoded;
        diag.capturedFrames = capturedFrames;
        diag.audioHoldSec = Math.round(audioHoldMs / 100) / 10;
        diag.audioHoldCount = audioHoldCount;
        diag.audioContext = audioContext.state || '';
        return diag;
      };
      exportRangeIndex = 0;
      await seekTo(ranges[0].start);
      lastCt = null;
      if (exportCancelled) { exportCleanup?.(); return; }
      if (!offlinePlan) await prepareOpeningExportAudio();
      if (exportCancelled || !isExporting) return;
      $('#exportStatus').textContent = 'Exporting. Video and audio are being saved. Keep the app open.';
      video.playbackRate = globalSpeed * VoiceCutCore.speedAt(project, video.currentTime);
      // A deadline based on video duration is not a progress test: a slow
      // device can legitimately take longer. Never cancel the user's export
      // simply because that budget elapsed; the Cancel button remains available.
      await video.play();
      syncDirectAudio();
      // Independent audio has no playback/worklet startup to wait for.
      if (offlinePlan) { diag.audioTrack = 'offline'; clockStarted = true; clockStart(1); }
      else startAudioPump();
      let offlineFrame = 0;
      const encodeOfflineAudio = async (untilSeconds) => {
        if (!offlinePlan) return;
        const wanted = Math.min(offlinePlan.length, Math.ceil(untilSeconds * audioSampleRate));
        while (offlineFrame < wanted && isExporting && !exportCancelled) {
          if (offlineEncoderFailure) throw new Error('Audio or video encoding failed.');
          if (aenc.encodeQueueSize > 48) await aenc.flush();
          if (exportCleanup !== activeSessionCleanup || exportCancelled) return;
          const n = Math.min(BLOCK, offlinePlan.length - offlineFrame);
          const mixed = window.VoiceCutOfflineAudio.renderBlock(offlinePlan, offlineFrame, n);
          const planes = new Float32Array(n * 2); planes.set(mixed.left); planes.set(mixed.right, n);
          const ad = new AudioData({format:'f32-planar',sampleRate:audioSampleRate,numberOfFrames:n,numberOfChannels:2,
            timestamp:Math.round(offlineFrame * 1000000 / audioSampleRate),data:planes.buffer});
          try { aenc.encode(ad); } finally { ad.close(); }
          offlineFrame += n; nextBlockKept = offlineFrame; capturedFrames = offlineFrame; audioBlocksEncoded++;
        }
      };
      // Declared next to frame(): a function declared inside this block is not
      // visible from the function body above it, so the scheduler lives here.
      const scheduleFrame = () => {
        cancelAnimationFrame(raf); clearTimeout(bgFrameTimer);
        if (document.hidden) bgFrameTimer = setTimeout(frame, 33);
        else raf = requestAnimationFrame(frame);
      };
      // Returning to the app kicks the pump at once: a background timer can
      // be throttled to a minute, and the user should not stare at a stalled
      // export after coming back.
      exportFrameKick = scheduleFrame;
      let frameBusy = false;
      async function frame() {
        if (!isExporting || exportCancelled) return;
        if (frameBusy) { scheduleFrame(); return; }
        frameBusy = true;
        try {
          // Encode bounded chunks of offline PCM as the muxer needs them.
          // The samples are independent of the playback/audio output clock.
          if (offlinePlan) await encodeOfflineAudio(clockNowUs() / 1000000 + 0.05);
          // Never let the picture run ahead of sound that has not arrived yet.
          // Hiding the app slows the page down; the clock used to keep running
          // and the missing time was written as silence. Now the export waits
          // for the sound, and fails honestly if it never comes back. Both
          // deadlines below run on the visible clock: time spent in another
          // app froze this page, so it must not count against the export, or
          // every trip away from the app ended in a cancellation on return.
          if (pumpStarted) {
            if (!clockStarted && exportVisibleNow() - pumpStartWall > 12000) {
              throw new Error('This video\u2019s sound never started. Play the video once, then export again.');
            }
            if (clockStarted && !cuttingAway) {
              const action = audioCatchUp();
              if (action === 'hold') {
                if (!holdingForAudio) {
                  holdingForAudio = true; holdStartedAt = performance.now(); holdStartedVisible = exportVisibleNow(); lastHoldResumeTry = holdStartedVisible; lastHoldAnnounce = exportVisibleNow(); audioHoldCount++;
                  clockPause();
                  openAudioHold = { start: audioFrameNow(), end: null };
                  audioHolds.push(openAudioHold);
                  video.pause();
                  if (exportTail) {
                    exportTail.playing = false;
                    for (const node of audioNodes.values()) node.element.pause();
                  }
                  // Announce once when entering hold, then throttle repeats to
                  // at most every 8 seconds so TalkBack is not stuck in a
                  // "waiting for the sound" loop while audio catches up.
                  announce('Waiting for the sound so the export stays in time.');
                  if (audioContext.state !== 'running') { try { await audioContext.resume(); } catch (e) {} }
                } else if (exportVisibleNow() - lastHoldAnnounce >= 8000) {
                  lastHoldAnnounce = exportVisibleNow();
                  announce('Waiting for the sound so the export stays in time.');
                }
                if (exportVisibleNow() - holdStartedVisible > 25000) {
                  throw new Error('The sound stopped coming back, so the export was stopped instead of saving a file with missing sound. Try exporting again; the export now waits while the app is in the background instead of giving up.');
                }
                // A resume attempted while backgrounded may have been refused
                // (the graph was suspended with the page). Keep trying, at
                // most once a second, until the sound graph runs again.
                if (audioContext.state !== 'running' && exportVisibleNow() - lastHoldResumeTry >= 1000) {
                  lastHoldResumeTry = exportVisibleNow();
                  try { const pending = audioContext.resume(); if (pending && pending.catch) pending.catch(() => {}); } catch (e) {}
                }
                drawFrame(); emitVideo(false);
                reportProgress(clockNowUs() / 1000000);
                scheduleFrame();
                return;
              }
              if (holdingForAudio) {
                holdingForAudio = false;
                audioHoldMs += exportVisibleNow() - holdStartedVisible;
                lastCt = null;
                if (exportTail) exportTail.playing = true;
                else await video.play();
                syncDirectAudio();
                openAudioHold.end = Math.max(openAudioHold.start, audioFrameNow());
                openAudioHold = null;
                clockStart(offlinePlan ? 1 : project.playbackSpeed);
              }
            }
          }
          if (tailStartUs !== null) {
            const elapsed = Math.max(0, (clockNowUs() - tailStartUs) / 1000000);
            exportTail.position = Math.min(duration + tailLength, duration + elapsed);
            if (elapsed >= tailLength) { await finishExport(); return; }
            syncDirectAudio();
            ctx.drawImage(tailPicture, 0, 0);
            emitVideo(false); reportProgress(clockNowUs() / 1000000);
            scheduleFrame(); return;
          }
          const range = ranges[rangeIndex];
          if (freezeHoldUntil) {
            if (performance.now() < freezeHoldUntil) {
              drawFrame();
              if (project.captionSettings?.burnIn) VoiceCutCaptions.draw(ctx, VoiceCutCaptions.active(project.captions, frozenTime), exportCanvas.width, exportCanvas.height,project.captionSettings?.style);
          if (window.VoiceCutTextOverlays && Array.isArray(project.textOverlays) && project.textOverlays.length) VoiceCutTextOverlays.draw(ctx, VoiceCutTextOverlays.activeAt(project.textOverlays, frozenTime), exportCanvas.width, exportCanvas.height);
              emitVideo(false);
              reportProgress(clockNowUs() / 1000000);
              scheduleFrame();
              return;
            }
            holdsDone += currentHold; freezeHoldUntil = 0;
            clockStart(offlinePlan ? 1 : project.playbackSpeed);
            await video.play();
            syncDirectAudio();
          }
          // Media-clock continuity: a strained decoder can teleport the
          // playhead (or rewind it) mid-range. Anything well beyond the
          // active playback speed fails loudly instead of silently truncating.
          {
            const ctNow = video.currentTime, wallNow = performance.now();
            if (lastCt !== null) {
              const dtWall = Math.max(0, (wallNow - lastCtWall) / 1000);
              const maxRate = Math.max(4, (project.playbackSpeed || 1) * VoiceCutCore.speedAt(project, ctNow) * 1.5);
              if (ctNow - lastCt > maxRate * dtWall + 0.75 || lastCt - ctNow > 0.75) throw new Error('Video playback jumped during export. Please try again.');
            }
            if (offlinePlan && Math.abs(clockNowUs() / 1000000 - (completed + VoiceCutCore.keptRangeLen({start:range.start,end:Math.min(range.end,ctNow)},speedRanges)/globalSpeed)) > 0.35) {
              throw new Error('The picture stopped or lost sync during export. Please keep the app open and try again.');
            }
            if (offlinePlan) {
              const wantRate=globalSpeed*VoiceCutCore.speedAt(project,ctNow);
              if(video.playbackRate!==wantRate) video.playbackRate=wantRate;
            }
            lastCt = ctNow; lastCtWall = wallNow;
          }
          const freeze = freezes[freezeIndex];
          if (freeze && video.currentTime >= freeze.at && video.currentTime < range.end) {
            freezeIndex++;
            video.pause();
            for (const node of audioNodes.values()) node.element.pause();
            frozenTime = video.currentTime; currentHold = freeze.hold; holdStart = performance.now();
            freezeHoldUntil = holdStart + freeze.hold * 1000;
            clockStart(1); // holds run at wall speed, like the recording path
          }
          if (video.currentTime >= range.end - 0.015 || video.ended) {
            // A loaded browser can report the video ended while the playhead
            // is nowhere near the range end (stall/EOS glitch). Believe the
            // playhead, not the flag: fail loudly instead of handing back a
            // cut-short file with an "Export complete" smile.
            if (video.currentTime < range.end - 0.6) throw new Error('Video playback stopped too early. Please try exporting again.');
            completed += VoiceCutCore.keptRangeLen(range, speedRanges) / (offlinePlan ? globalSpeed : 1);
            rangeIndex++;
            if (rangeIndex === ranges.length) {
              if (!tailLength) { await finishExport(); return; }
              // Capture the last decoded picture at the endpoint, rather than
              // reusing the previous animation-frame sample.
              drawFrame();
              if (project.captionSettings?.burnIn) VoiceCutCaptions.draw(ctx, VoiceCutCaptions.active(project.captions, video.currentTime), exportCanvas.width, exportCanvas.height,project.captionSettings?.style);
          if (window.VoiceCutTextOverlays && Array.isArray(project.textOverlays) && project.textOverlays.length) VoiceCutTextOverlays.draw(ctx, VoiceCutTextOverlays.activeAt(project.textOverlays, video.currentTime), exportCanvas.width, exportCanvas.height);
              tailPicture = document.createElement('canvas');
              tailPicture.width = exportCanvas.width; tailPicture.height = exportCanvas.height;
              tailPicture.getContext('2d').drawImage(exportCanvas, 0, 0);
              video.pause();
              tailStartUs = clockNowUs();
              exportTail = {position: duration, start: duration, playing: true};
              $('#exportStatus').textContent = 'Finishing extended audio tail (' + Math.ceil(tailLength) + 's). Keep the app open if possible.';
              syncDirectAudio();
              scheduleFrame(); return;
            }
            clockPause();
            // Offline PCM is already assembled on the kept timeline. Anchor
            // each seek to its exact cut boundary instead of accumulating the
            // animation-frame overshoot across edits. Never move a video PTS
            // behind a frame already handed to the encoder.
            if (offlinePlan) clockUs = Math.max(Math.round(completed * 1000000), lastEmitUs + 1);
            cuttingAway = true;
            // The cut fade and the dropped audio buffer exist to hide the
            // VIDEO's own sound jumping at a cut. A song, voice-over or
            // effect running across the cut must stay smooth: keep its audio
            // and skip the fade, or the file stops for milliseconds there.
            const cutOverlayOn = project.clips.some(c => {
              if (c.muted || c.isEnhancedOriginal || !c.url) return false;
              const d = Math.max(0, c.duration - c.trimStart - c.trimEnd);
              const off = clipWindowOffset(c, video.currentTime);
              return off >= -0.05 && off <= d;
            });
            flushHeldBlock(!cutOverlayOn);
            if (!cutOverlayOn) { carry = []; carryFrames = 0; }
            needPostCutFadeIn = !cutOverlayOn;
            video.pause();
            // Keep the song, voice-over and effects running through the jump.
            // Pausing them stopped the music for the whole seek plus its
            // restart, and that hole was recorded into the exported file.
            exportCutHold = true;
            exportRangeIndex = rangeIndex;
            await seekTo(ranges[rangeIndex].start);
            lastCt = null;
            while (freezeIndex < freezes.length && freezes[freezeIndex].at < ranges[rangeIndex].start) freezeIndex++;
            if (!isExporting || exportCancelled) { exportCutHold = false; return; }
            requestKey = true;
            syncDirectAudio();
            if (offlinePlan) video.playbackRate=globalSpeed*VoiceCutCore.speedAt(project, ranges[rangeIndex].start);
            await video.play();
            exportCutHold = false;
            cuttingAway = false;
            clockStart(offlinePlan ? 1 : project.playbackSpeed);
          }
          drawFrame();
          drawCutFade(rangeIndex);
          if (project.captionSettings?.burnIn) VoiceCutCaptions.draw(ctx, VoiceCutCaptions.active(project.captions, video.currentTime), exportCanvas.width, exportCanvas.height,project.captionSettings?.style);
          if (window.VoiceCutTextOverlays && Array.isArray(project.textOverlays) && project.textOverlays.length) VoiceCutTextOverlays.draw(ctx, VoiceCutTextOverlays.activeAt(project.textOverlays, video.currentTime), exportCanvas.width, exportCanvas.height);
          syncDirectAudio();
          emitVideo(false);
          reportProgress(clockNowUs() / 1000000);
          scheduleFrame();
        } catch (e) {
          // A cancelled encoder may reject after a new export has started.
          // Its errors must not cancel or overwrite the newer export.
          if (exportCleanup !== activeSessionCleanup) return;
          if (!exportCancelled && e.retryRecording) { pumpError = e; exportCleanup?.(); }
          else if (!exportCancelled) { exportCancelled = true; exportCleanup?.(); $('#exportStatus').textContent = 'Export failed: ' + e.message; announce($('#exportStatus').textContent, true); }
        } finally { frameBusy = false; }
      }
      function emitVideo(force) {
        if (!venc || venc.state !== 'configured') return;
        const nowUs = clockNowUs();
        if (!force && nowUs - lastEmitUs < frameIntervalUs) return;
        if (venc.encodeQueueSize > 90) return; // let a slow encoder catch up; the clock keeps sync
        lastEmitUs = force ? lastEmitUs : nowUs;
        let vf = null;
        try {
          vf = new VideoFrame(exportCanvas, { timestamp: nowUs, duration: frameIntervalUs });
          venc.encode(vf, requestKey ? { keyFrame: true } : undefined);
          diag.videoFrames++;
          requestKey = false;
        } catch (e) { if (offlinePlan) offlineEncoderFailure = e; } finally { try { vf?.close(); } catch (err) {} }
      }
      async function finishExport() {
        $('#exportStatus').textContent = 'Finishing export. Encoding and checking the file; please keep the app open.';
        clockPause();
        video.pause();
        for (const node of audioNodes.values()) node.element.pause();
        if (offlinePlan) await encodeOfflineAudio(exportDuration);
        else finishAudio();
        try { if (pendingVideo) { mux.addVideoSample(pendingVideo.ts, frameIntervalUs, pendingVideo.key, pendingVideo.data); pendingVideo = null; drainMuxer(); } } catch (e) { if (offlinePlan) throw e; }
        try { await venc.flush(); } catch (e) { if (offlinePlan) throw e; }
        try { await aenc.flush(); } catch (e) { if (offlinePlan) throw e; }
        if (exportCleanup !== activeSessionCleanup) return;
        if (offlinePlan && offlineEncoderFailure) throw new Error('Audio or video encoding failed.');
        // Flush delivers any outputs still queued; drain them into the file.
        try { if (pendingVideo) { mux.addVideoSample(pendingVideo.ts, frameIntervalUs, pendingVideo.key, pendingVideo.data); pendingVideo = null; } } catch (e) { if (offlinePlan) throw e; }
        drainMuxer();
        if (exportCancelled || !isExporting) { exportCleanup?.(); return; }
        let boxes = [];
        try { boxes = mux.finish(); } catch (e) { failover('Direct recording produced no file.'); }
        for (const b of boxes) fileParts.push(b);
        // Instagram reads the total length from the file header: patch the
        // real muxed durations in before handing the file over.
        try {
          const moovPart = fileParts.find(b => b.length > 8 && b[4] === 0x6d && b[5] === 0x6f && b[6] === 0x6f && b[7] === 0x76);
          if (moovPart) window.VoiceCutMuxer.patchMoovDurations(moovPart, mux.totalDurations());
        } catch (e) { console.warn('VoiceCut export: the header length patch failed.', e); }
        const completedBlob = new Blob(fileParts, { type: 'video/mp4' });
        const thisExportCleanup = activeSessionCleanup;
        fileParts.length = 0;
        const measuredLength = await measureBlobDuration(completedBlob);
        // A cancelled export may be followed by a new one while this probe
        // finishes. Never publish or change the newer attempt's file.
        if (exportCancelled || !isExporting || exportCleanup !== thisExportCleanup) return;
        // The direct file must prove itself measurable before being offered.
        const cameOutShort = !completedBlob.size || !Number.isFinite(measuredLength) || VoiceCutCore.exportLooksShort(measuredLength, exportDuration);
        if (cameOutShort) {
          $('#exportStatus').textContent = 'Export came out short. No file was saved.';
          failover('WebCodecs file came out short.');
        }
        const lengthWords = Number.isFinite(measuredLength) ? ' ' + formatExportLength(measuredLength) + '.' : '';
        const measuredSize = await measureBlobSize(completedBlob);
        if (exportCancelled || !isExporting || exportCleanup !== thisExportCleanup) return;
        exportedBlob = completedBlob;
        if (exportUrl) URL.revokeObjectURL(exportUrl);
        exportUrl = URL.createObjectURL(exportedBlob); exportedVideoEl.src = exportUrl;
        for (const id of ['exportedVideo', 'btnPlayExported', 'btnDownloadExported', 'btnShareExported']) $('#' + id).classList.remove('hidden');
        $('#exportProgressBar').style.width = '100%'; $('#exportProgressBar').setAttribute('aria-valuenow', '100'); setExportProgressText(100);
        // WebM duration tags often read back as unmeasurable: fall back to
        // the planned length so the Shorts verdict still speaks.
        const verdictDur = Number.isFinite(measuredLength) ? measuredLength : exportDuration;
        const shapeVerdict = VoiceCutCore.exportShapeVerdict(measuredSize ? measuredSize.width : 0, measuredSize ? measuredSize.height : 0, verdictDur);
        const verdictWords = shapeVerdict.words ? ' ' + shapeVerdict.words : '';
        const measuredInfo = { width: measuredSize ? measuredSize.width : 0, height: measuredSize ? measuredSize.height : 0, orientation: shapeVerdict.orientation, shorts: shapeVerdict.shorts };
        try { console.log('[VoiceCut export measured] ' + JSON.stringify(measuredInfo)); if (window.VoiceCutDebug && window.VoiceCutDebug.lastExport) window.VoiceCutDebug.lastExport.measured = measuredInfo; } catch (e) {}
        $('#exportStatus').textContent = 'Export complete.' + lengthWords + verdictWords + ' Preview, then download.';
        announce('Export complete.' + lengthWords + verdictWords + ' Preview, then download.', true);
        notifyComplete('Export complete', 'Your video export is ready. Preview, then download.');
        try {
          diag.finalDuration = Number.isFinite(measuredLength) ? measuredLength : NaN;
          diag.driftUs = Math.round((audioContentSec() - exportDuration) * 1000000);
          const info = audioDiagnostics();
          if (window.VoiceCutDebug && window.VoiceCutDebug.lastExport) window.VoiceCutDebug.lastExport.diag = info;
          console.log('[VoiceCut export audio] ' + JSON.stringify(info));
        } catch (e) { console.warn('VoiceCut export: the audio report could not be written.', e); }
        exportCleanup?.();
      }
      scheduleFrame();
      await donePromise;
    } catch (e) {
      if (!finished) { try { exportCleanup?.(); } catch (err) {} }
      if (exportCancelled) return;
      throw e;
    }
  }
  async function doExport(exportAttempt = 0, compatibilityRetry = false) {
    exportAttempt = Number.isInteger(exportAttempt) && exportAttempt >= 0 ? exportAttempt : 0;
    if (captionRequestBusy || cleanupBusy || editorAgentBusy || dialogueBusy) { announce('Wait for audio or caption processing to finish.',true); return; }
    if (VoiceCutCore.openingRanges(project).length && project.freezes?.length) { announce('Remove freeze frames or opening copies before exporting.', true); return; }
    if (!project.videoUrl || isExporting) { announce('Load a video first, or wait for the current export.'); return; }
    if (!project.videoFile) {
      renderAll();
      $('#btnReconnectVideo')?.focus();
      announce('The video file is no longer attached to this project. Your edits are safe. Reconnect the same video file, then export again.', true);
      return;
    }
    // Do not report an earlier project's audio method while this attempt is
    // still choosing its exporter. Retries set a fresh snapshot themselves.
    if (exportAttempt === 0 && window.VoiceCutDebug) {
      window.VoiceCutDebug.lastExport = null;
      window.VoiceCutDebug.lastFailover = '';
    }
    const allowLiveCapture = compatibilityRetry || Boolean($('#exportAllowLiveCapture')?.checked);
    if (exportAttempt === 0 && $('#exportAllowLiveCapture')) $('#exportAllowLiveCapture').checked = false;
    exportedBlob = null;
    exportedVideoEl.removeAttribute('src');
    for (const id of ['exportedVideo','btnPlayExported','btnDownloadExported','btnShareExported']) $('#'+id).classList.add('hidden');
    let recorder;
    try {
      // Direct MP4 first: deterministic H.264 + AAC that plays everywhere,
      // falling back to the recording path when it cannot run or comes out
      // short. A cancelled export returns quietly instead of retrying.
      if (exportAttempt === 0 && project.format === 'mp4') {
        let directAvailable = false;
        try { directAvailable = await webCodecsExportAvailable(); } catch (e) { directAvailable = false; }
        if (!directAvailable) {
          try { window.VoiceCutDebug = window.VoiceCutDebug || {}; window.VoiceCutDebug.lastFailover = 'Direct MP4 encoder is unavailable on this browser.'; } catch (err) {}
        }
        if (directAvailable) {
          try { await doExportWebCodecs(allowLiveCapture); return; }
          catch (e) {
            const priorReason = (window.VoiceCutDebug?.lastExport?.audioFallbackReason) || '';
            const failMsg = String((e && e.message) || e);
            try { window.VoiceCutDebug = window.VoiceCutDebug || {}; window.VoiceCutDebug.lastFailover = priorReason ? `${failMsg} (${priorReason})` : failMsg; console.warn('[VoiceCut export] direct file failed:', e); } catch (err) {}
            try { exportCleanup?.(); } catch (err) {}
            isExporting = false; lockExportControls(false);
            $('#btnDoExport').disabled = false; $('#btnCancelExport').disabled = true;
            if (exportCancelled) { $('#exportStatus').textContent = 'Export cancelled. No partial file saved.'; return; }
            if (!allowLiveCapture || e?.voiceCutAudioStart) throw e;
            announce('Direct recording did not work. Trying another way.');
          }
        }
      } else if (exportAttempt === 0 && project.format !== 'mp4') {
        try { window.VoiceCutDebug = window.VoiceCutDebug || {}; window.VoiceCutDebug.lastFailover = `${String(project.format || 'webm').toUpperCase()} export uses live recording.`; } catch (err) {}
      }
      if (!allowLiveCapture) throw new Error(project.format === 'mp4' ? 'Offline MP4 encoding is unavailable in this browser. Try a current browser or a lower export resolution. No live audio was recorded.' : 'Choose MP4 for offline export. WebM requires legacy live capture. No live audio was recorded.');
      if (!window.MediaRecorder || !exportCanvas.captureStream) throw new Error('This browser cannot record video. Try current Chrome.');
      // A failed export must never leave an older file behind the Save
      // button: clear it before every attempt.
      exportedBlob = null;
      exportedVideoEl.removeAttribute('src');
      for (const id of ['exportedVideo','btnPlayExported','btnDownloadExported','btnShareExported']) $('#'+id).classList.add('hidden');
      const ranges = VoiceCutCore.ranges(project);
      // Phone recorders can silently cut MP4 files short: try every working
      // method in order, falling back to WebM when MP4 keeps failing.
      const wanted = VoiceCutCore.mimeOptions(project.format).concat(project.format === 'mp4' ? VoiceCutCore.mimeOptions('webm') : []);
      const mimeCandidates = wanted.filter(value => { try { return MediaRecorder.isTypeSupported(value); } catch(e) { return false; } });
      if (!mimeCandidates.length) throw new Error(project.format.toUpperCase() + ' recording is unavailable in this browser. Choose another format.');
      const mime = mimeCandidates[Math.min(exportAttempt, mimeCandidates.length - 1)];
      const duration = VoiceCutCore.keptRangesDuration(ranges, VoiceCutCore.speedRangesOf(project));
      const freezes = [...(project.freezes||[])].filter(f=>Number.isFinite(f.at)&&Number.isFinite(f.hold)).sort((a,b)=>a.at-b.at);
      const tailPlan = projectAudioDurationPlan();
      const tailLength = tailPlan?.extension || 0;
      const exportDuration = duration + tailLength + freezes.reduce((sum,f)=>sum+f.hold,0);
      const rotation = ((Number(project.rotation)%360)+360)%360;
      const portrait = rotation===90||rotation===270;
      // Phone decoders can report no picture until the video is really ready:
      // wait for it here instead of failing the whole export.
      if (!(video.videoWidth > 0 && video.videoHeight > 0) || video.readyState < 2) {
        try {
          video.load();
          await new Promise((resolve, reject) => {
            const timer = setTimeout(() => { cleanup(); reject(new Error('LOAD_TIMEOUT')); }, 15000);
            const cleanup = () => { clearTimeout(timer); video.removeEventListener('canplay', onReady); video.removeEventListener('error', onErr); };
            const onReady = () => { cleanup(); resolve(); };
            const onErr = () => { cleanup(); reject(new Error('LOAD_ERROR')); };
            video.addEventListener('canplay', onReady, {once:true});
            video.addEventListener('error', onErr, {once:true});
          });
        } catch(e) { /* the check below reports it in plain words */ }
      }
      // Audio-only files (voice recordings converted to MP4) never have a
      // picture: export them with a still background instead of failing.
      const audioOnly = !(video.videoWidth > 0 && video.videoHeight > 0) && Number.isFinite(video.duration) && video.duration > 0 && video.readyState >= 1;
      if (!audioOnly && !(video.videoWidth > 0 && video.videoHeight > 0)) throw new Error('The video picture is not loaded. Play the video once, then export again.');
      video.pause();
      for (const node of audioNodes.values()) node.element.pause();
      isExporting = true; exportCancelled = false; lockExportControls(true);
      exportTail = null; exportMusicEnd = tailLength > 0 ? duration + tailLength : null;
      resetExportVisibleClock();
      ensureExportNotifications();
      startExportBackgroundJob();
      duckExportHotSince = 0; duckExportSpokeUntil = 0; duckSilenceStart = null; exportCutHold = false;
      // Same steady level clock as the direct path (see there).
      const audioTick = setInterval(() => { if (isExporting && !exportCancelled) { try { syncAudioPlayback(true); } catch (e) {} } }, 40);
      $('#btnDoExport').disabled = true;
      $('#btnCancelExport').disabled = false;
      $('#exportProgressContainer').classList.remove('hidden');
      $('#exportProgressContainer').removeAttribute('aria-hidden');
      $('#exportStatus').textContent = 'Exporting. Background continuation depends on your device; keep the app open if possible.';
      $('#exportProgressBar').style.width = '0%'; $('#exportProgressBar').setAttribute('aria-valuenow', '0');
      setExportProgressText(0);
      announce(audioOnly ? 'Export started. ' + exportShapeWords() + exportAudioWords(exportAudioSnapshot('recording')) + ' This file has sound but no picture, so a still background is used. Background continuation depends on your device; keep the app open if possible.' : 'Export started. ' + exportShapeWords() + exportAudioWords(exportAudioSnapshot('recording')) + ' Background continuation depends on your device; keep the app open if possible.');
      await ensureAudioContext().resume();
      const dest = audioContext.createMediaStreamDestination();
      const exportMixGain = createExportMixGain(dest);
      const size = VoiceCutCore.exportShapeSize(project.exportShape, project.resolution, project.rotation, video.videoWidth, video.videoHeight);
      exportCanvas.height = size.height;
      exportCanvas.width = size.width;
      const ctx = exportCanvas.getContext('2d');
      let badFrames = 0;
      const drawAudioOnlyFrame = () => {
        const grad = ctx.createLinearGradient(0, 0, 0, exportCanvas.height);
        grad.addColorStop(0, '#1a1a2e'); grad.addColorStop(1, '#0f0f1a');
        ctx.fillStyle = grad; ctx.fillRect(0, 0, exportCanvas.width, exportCanvas.height);
        ctx.fillStyle = '#ffffff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.font = `${Math.round(exportCanvas.height / 10)}px sans-serif`;
        ctx.fillText('\u{1F399}', exportCanvas.width / 2, exportCanvas.height / 2 - exportCanvas.height / 12);
        ctx.font = `${Math.round(exportCanvas.height / 20)}px sans-serif`;
        ctx.fillText((project.name || 'VoiceCut audio').slice(0, 60), exportCanvas.width / 2, exportCanvas.height / 2 + exportCanvas.height / 8);
      };
      const drawFrame = () => {
        if (audioOnly) { ctx.filter = 'none'; drawAudioOnlyFrame(); return; }
        ctx.fillStyle = '#000'; ctx.fillRect(0,0,exportCanvas.width,exportCanvas.height);
        ctx.filter = VoiceCutCore.VIDEO_FILTERS[project.videoFilter] || 'none';
        let rect;
        try {
          rect = VoiceCutCore.cropRect(project.crop?.preset||'original',video.videoWidth,video.videoHeight,project.crop);
        } catch(e) {
          // Phone decoders can blink during long exports: skip the odd frame,
          // fail only if the picture stays gone.
          if (++badFrames > 120) throw new Error('The video picture dropped out during export. Play the video once, then try again.');
          ctx.filter = 'none';
          return;
        }
        badFrames = 0;
        const cw = exportCanvas.width, ch = exportCanvas.height;
        const fitW = portrait?ch:cw, fitH = portrait?cw:ch;
        const cover = VoiceCutCore.exportShapeCover(project.exportShape);
        const scale = (cover?Math.max:Math.min)(fitW/rect.w,fitH/rect.h), w = rect.w*scale, h = rect.h*scale;
        if (rotation===0) { ctx.drawImage(video,rect.x,rect.y,rect.w,rect.h,(cw-w)/2,(ch-h)/2,w,h); ctx.filter='none'; return; }
        ctx.save(); ctx.translate(cw/2,ch/2); ctx.rotate(rotation*Math.PI/180);
        ctx.drawImage(video,rect.x,rect.y,rect.w,rect.h,-w/2,-h/2,w,h); ctx.restore(); ctx.filter='none';
      };
      const canvasStream = exportCanvas.captureStream(Number(project.fps));
      const stream = new MediaStream([...canvasStream.getVideoTracks(), ...dest.stream.getAudioTracks()]);
      let raf, completed = 0, rangeIndex = 0, lastAnnouncement = -1, lastCt = null, lastCtWall = 0;
      let freezeIndex = 0, holdsDone = 0, freezeHoldUntil = 0, frozenTime = 0, currentHold = 0, holdStart = 0;
      let tailStartAudio = null, tailPicture = null;
      // Same percent-only DOM writes as the direct path: frame-rate writes
      // churn the accessibility tree TalkBack is walking and starve the
      // recorder, which the exported picture shows as flicker.
      let lastPercent = -1;
      const reportProgress = (elapsed) => {
        const percent = Math.max(lastPercent, Math.min(99, Math.round(100*elapsed/exportDuration)));
        if (percent === lastPercent) return;
        lastPercent = percent;
        $('#exportProgressBar').style.width = percent+'%'; $('#exportProgressBar').setAttribute('aria-valuenow',String(percent));
        setExportProgressText(percent);
      };
      // Same background rule as the direct path: hiding the app slows the
      // pump down, it never stops or cancels the export.
      let bgFrameTimer = 0;
      exportCleanup = () => {
        cancelAnimationFrame(raf); clearTimeout(bgFrameTimer); clearInterval(audioTick);
        exportCutHold = false;
        exportTail = null; exportMusicEnd = null;
        cancelOpeningExportAudio();
        video.pause();
        for (const node of audioNodes.values()) node.element.pause();
        wireExportAudio(audioContext.destination);
        try { exportMixGain.disconnect(); } catch (e) {}
        stream.getTracks().forEach(t => t.stop());
        stopExportBackgroundJob();
        exportFrameKick = null;
        isExporting = false; lockExportControls(false); $('#btnDoExport').disabled = false; $('#btnCancelExport').disabled = true;
        exportCleanup = null;
      };
      recorder = new MediaRecorder(stream, {mimeType: mime, videoBitsPerSecond: 6000000, audioBitsPerSecond: 128000});
      exportRecorder = recorder;
      const chunks = [];
      let lastChunkAt = 0, lastChunkVisibleAt = 0;
      recorder.ondataavailable = e => { if (e.data.size) { chunks.push(e.data); lastChunkAt = performance.now(); lastChunkVisibleAt = exportVisibleNow(); } };
      recorder.onerror = () => { exportCancelled = true; exportCleanup?.(); announce('Recording failed. Try another browser or resolution.', true); };
      recorder.onstop = async () => {
        exportCleanup?.();
        if (exportCancelled) { $('#exportStatus').textContent = 'Export cancelled. No partial file saved.'; return; }
        exportedBlob = new Blob(chunks, {type: recorder.mimeType});
        // Some phones report success yet write only the first seconds: measure
        // the file and automatically try the next method when it came out short.
        const measuredLength = await measureBlobDuration(exportedBlob);
        const cameOutShort = !exportedBlob.size || VoiceCutCore.exportLooksShort(measuredLength, exportDuration);
        if (cameOutShort && exportAttempt + 1 < mimeCandidates.length) {
          $('#exportStatus').textContent = 'That recording came out short. Trying another way.';
          announce('That recording came out short. Trying another way, attempt ' + (exportAttempt + 2) + ' of ' + mimeCandidates.length + '.');
          return doExport(exportAttempt + 1, true);
        }
        if (cameOutShort) {
          exportedBlob = null;
          $('#exportStatus').textContent = 'Export failed: the recording came out too short. Try the WebM format or another browser.';
          announce('Export failed: the recording came out too short. Try the WebM format or another browser.', true);
          notifyComplete('Export failed','Video export failed. Open the app to try again.');
          return;
        }
        if (exportUrl) URL.revokeObjectURL(exportUrl);
        exportUrl = URL.createObjectURL(exportedBlob); exportedVideoEl.src = exportUrl;
        for (const id of ['exportedVideo','btnPlayExported','btnDownloadExported','btnShareExported']) $('#'+id).classList.remove('hidden');
        $('#exportProgressBar').style.width = '100%'; $('#exportProgressBar').setAttribute('aria-valuenow','100'); setExportProgressText(100);
        const fellBackToWebm = project.format === 'mp4' && exportedBlob.type.indexOf('video/webm') === 0;
        const lengthWords = Number.isFinite(measuredLength) ? ' ' + formatExportLength(measuredLength) + '.' : '';
        const formatWords = fellBackToWebm ? ' Saved as WebM because this phone cuts MP4 files short.' : '';
        const measuredSize = await measureBlobSize(exportedBlob);
        // WebM duration tags often read back as unmeasurable: fall back to
        // the planned length so the Shorts verdict still speaks.
        const verdictDur = Number.isFinite(measuredLength) ? measuredLength : exportDuration;
        const shapeVerdict = VoiceCutCore.exportShapeVerdict(measuredSize ? measuredSize.width : 0, measuredSize ? measuredSize.height : 0, verdictDur);
        const verdictWords = shapeVerdict.words ? ' ' + shapeVerdict.words : '';
        const recorderWarning = VoiceCutCore.webmFallbackWarning(mime);
        const measuredInfo = { width: measuredSize ? measuredSize.width : 0, height: measuredSize ? measuredSize.height : 0, orientation: shapeVerdict.orientation, shorts: shapeVerdict.shorts };
        try { console.log('[VoiceCut export measured] ' + JSON.stringify(measuredInfo)); if (window.VoiceCutDebug && window.VoiceCutDebug.lastExport) window.VoiceCutDebug.lastExport.measured = measuredInfo; } catch (e) {}
        $('#exportStatus').textContent = 'Export complete.' + lengthWords + formatWords + verdictWords + recorderWarning + ' Preview, then download.';
        announce('Export complete.' + lengthWords + formatWords + verdictWords + recorderWarning + ' Preview, then download.', true);
        notifyComplete('Export complete','Your video export is ready. Preview, then download.');
      };
      exportRangeIndex = 0;
      await seekTo(ranges[0].start);
      lastCt = null;
      if (exportCancelled) { exportCleanup?.(); return; }
      await prepareOpeningExportAudio();
      if (exportCancelled || !isExporting) return;
      $('#exportStatus').textContent = 'Exporting. Video and audio are being saved. Keep the app open.';
      video.playbackRate = project.playbackSpeed;
      drawFrame();
      if (project.captionSettings?.burnIn) VoiceCutCaptions.draw(ctx,VoiceCutCaptions.active(project.captions,video.currentTime),exportCanvas.width,exportCanvas.height,project.captionSettings?.style);
          if (window.VoiceCutTextOverlays && Array.isArray(project.textOverlays) && project.textOverlays.length) VoiceCutTextOverlays.draw(ctx, VoiceCutTextOverlays.activeAt(project.textOverlays, video.currentTime), exportCanvas.width, exportCanvas.height);
      syncAudioPlayback(true);
      await video.play();
      syncAudioPlayback(true);
      recorder.start(250);
      // Recording may take longer than the video on a busy device. Do not
      // discard it solely because a duration-based deadline has elapsed.
      const scheduleFrame = () => {
        cancelAnimationFrame(raf); clearTimeout(bgFrameTimer);
        if (document.hidden) bgFrameTimer = setTimeout(frame, 33);
        else raf = requestAnimationFrame(frame);
      };
      exportFrameKick = scheduleFrame;
      async function frame() {
        if (!isExporting || exportCancelled) return;
        try {
          // Fail fast when the phone stops writing data mid-recording: stop
          // this attempt so the length check retries the next method. The
          // deadline runs on the visible clock, though: a hidden page's
          // recorder is throttled with the page, so wall-clock silence while
          // the user is in another app must not stop (and then fail) the
          // recording they come back to.
          if (lastChunkAt && exportVisibleNow() - lastChunkVisibleAt > 8000 && recorder.state !== 'inactive') { recorder.stop(); return; }
          if (tailStartAudio !== null) {
            const elapsed = Math.max(0, (audioContext.currentTime - tailStartAudio) * project.playbackSpeed);
            exportTail.position = Math.min(duration + tailLength, duration + elapsed);
            if (elapsed >= tailLength) { $('#exportStatus').textContent = 'Finishing export. Checking the file; please keep the app open.'; recorder.stop(); return; }
            syncAudioPlayback(true);
            ctx.drawImage(tailPicture, 0, 0);
            reportProgress(duration + holdsDone + elapsed);
            scheduleFrame(); return;
          }
          const range = ranges[rangeIndex];
          if (freezeHoldUntil) {
            if (performance.now() < freezeHoldUntil) {
              drawFrame();
              if (project.captionSettings?.burnIn) VoiceCutCaptions.draw(ctx,VoiceCutCaptions.active(project.captions,frozenTime),exportCanvas.width,exportCanvas.height,project.captionSettings?.style);
          if (window.VoiceCutTextOverlays && Array.isArray(project.textOverlays) && project.textOverlays.length) VoiceCutTextOverlays.draw(ctx, VoiceCutTextOverlays.activeAt(project.textOverlays, frozenTime), exportCanvas.width, exportCanvas.height);
              reportProgress(completed+holdsDone+Math.min(currentHold,(performance.now()-holdStart)/1000));
              scheduleFrame();
              return;
            }
            holdsDone += currentHold; freezeHoldUntil = 0;
            await video.play();
          }
          // Same continuity guard as the direct path: teleporting playheads
          // fail loudly instead of delivering a cut-short recording.
          {
            const ctNow = video.currentTime, wallNow = performance.now();
            if (lastCt !== null) {
              const dtWall = Math.max(0, (wallNow - lastCtWall) / 1000);
              if (ctNow - lastCt > 4 * dtWall + 0.75 || lastCt - ctNow > 0.75) throw new Error('Video playback jumped during export. Please try again.');
            }
            lastCt = ctNow; lastCtWall = wallNow;
          }
          const freeze = freezes[freezeIndex];
          if (freeze && video.currentTime >= freeze.at && video.currentTime < range.end) {
            freezeIndex++;
            video.pause();
            for (const node of audioNodes.values()) node.element.pause();
            frozenTime = video.currentTime; currentHold = freeze.hold; holdStart = performance.now();
            freezeHoldUntil = holdStart + freeze.hold*1000;
          }
          if (video.currentTime >= range.end - 0.015 || video.ended) {
            // Same guard as the direct path: a stall/EOS glitch must fail
            // loudly, never deliver a cut-short recording as "complete".
            if (video.currentTime < range.end - 0.6) throw new Error('Video playback stopped too early. Please try exporting again.');
            completed += VoiceCutCore.keptRangeLen(range, VoiceCutCore.speedRangesOf(project));
            rangeIndex++;
            if (rangeIndex === ranges.length) {
              if (!tailLength) { $('#exportStatus').textContent = 'Finishing export. Checking the file; please keep the app open.'; recorder.stop(); return; }
              // Capture the last decoded picture at the endpoint, rather than
              // reusing the previous animation-frame sample.
              drawFrame();
              if (project.captionSettings?.burnIn) VoiceCutCaptions.draw(ctx, VoiceCutCaptions.active(project.captions, video.currentTime), exportCanvas.width, exportCanvas.height,project.captionSettings?.style);
          if (window.VoiceCutTextOverlays && Array.isArray(project.textOverlays) && project.textOverlays.length) VoiceCutTextOverlays.draw(ctx, VoiceCutTextOverlays.activeAt(project.textOverlays, video.currentTime), exportCanvas.width, exportCanvas.height);
              tailPicture = document.createElement('canvas');
              tailPicture.width = exportCanvas.width; tailPicture.height = exportCanvas.height;
              tailPicture.getContext('2d').drawImage(exportCanvas, 0, 0);
              video.pause();
              tailStartAudio = audioContext.currentTime;
              exportTail = {position: duration, start: duration, playing: true};
              syncAudioPlayback(true);
              scheduleFrame(); return;
            }
            recorder.pause(); video.pause();
            // Same cut hold as the direct path: the song keeps playing across
            // the deleted part, so the recording never restarts it.
            exportCutHold = true;
            exportRangeIndex = rangeIndex;
            await seekTo(ranges[rangeIndex].start);
            lastCt = null;
            while (freezeIndex < freezes.length && freezes[freezeIndex].at < ranges[rangeIndex].start) freezeIndex++;
            if (!isExporting || exportCancelled) { exportCutHold = false; return; }
            drawFrame();
            if (project.captionSettings?.burnIn) VoiceCutCaptions.draw(ctx,VoiceCutCaptions.active(project.captions,video.currentTime),exportCanvas.width,exportCanvas.height,project.captionSettings?.style);
          if (window.VoiceCutTextOverlays && Array.isArray(project.textOverlays) && project.textOverlays.length) VoiceCutTextOverlays.draw(ctx, VoiceCutTextOverlays.activeAt(project.textOverlays, video.currentTime), exportCanvas.width, exportCanvas.height);
            syncAudioPlayback(true);
            await video.play();
            exportCutHold = false;
            recorder.resume();
          }
          drawFrame();
          if (project.captionSettings?.burnIn) VoiceCutCaptions.draw(ctx,VoiceCutCaptions.active(project.captions,video.currentTime),exportCanvas.width,exportCanvas.height,project.captionSettings?.style);
          if (window.VoiceCutTextOverlays && Array.isArray(project.textOverlays) && project.textOverlays.length) VoiceCutTextOverlays.draw(ctx, VoiceCutTextOverlays.activeAt(project.textOverlays, video.currentTime), exportCanvas.width, exportCanvas.height);
          syncAudioPlayback(true);
          reportProgress(completed+holdsDone+VoiceCutCore.keptPositionAt([ranges[rangeIndex]],video.currentTime,VoiceCutCore.speedRangesOf(project)));
          scheduleFrame();
        } catch(e) { cancelExport(); announce('Export failed: '+e.message,true); }
      }
      scheduleFrame();
    } catch(e) {
      exportCancelled = true;
      if (recorder && recorder.state !== 'inactive') recorder.stop();
      exportCleanup?.(); isExporting = false; lockExportControls(false);
      $('#btnDoExport').disabled = false;
      $('#exportStatus').textContent = 'Export failed: '+e.message;
      announce('Export failed: '+e.message,true);
      notifyComplete('Export failed','Video export failed. Open the app to try again.');
    }
  }
  function cancelExport() {
    exportCancelled = true;
    notifyComplete('Export stopped','Video export stopped before finishing.');
    if (exportRecorder && exportRecorder.state !== 'inactive') exportRecorder.stop();
    else exportCleanup?.();
    video.pause();
    $('#exportStatus').textContent = 'Export cancelled. No partial file saved.';
    announce('Export cancelled. No partial file saved.');
  }

  let aiProcessingCancelled = false;
  let currentAIJob = null;

  // User balance: residual = fraction of the original (noise left in the
  // result), boost = voice gain 0..1. Gain never reduces loud audio and the
  // peak is capped so boosting cannot distort.
  function applyNoiseVoiceBalance(origBuf, cleanBuf, residual, boost) {
    const sr = cleanBuf.sampleRate, len = cleanBuf.length, ch = cleanBuf.numberOfChannels;
    const out = new AudioBuffer({numberOfChannels: ch, length: len, sampleRate: sr});
    const canMix = !!(origBuf && origBuf.length > 0 && origBuf.numberOfChannels > 0 && origBuf.sampleRate > 0 && residual > 0);
    const oLen = canMix ? origBuf.length : 0;
    const oSr = canMix ? origBuf.sampleRate : sr;
    const oCh = canMix ? origBuf.numberOfChannels : 0;
    const ratio = oSr / sr;
    for (let c=0;c<ch;c++) {
      const dst = out.getChannelData(c), cl = cleanBuf.getChannelData(c);
      const og = canMix ? origBuf.getChannelData(Math.min(c, oCh - 1)) : null;
      for (let i=0;i<len;i++) {
        let o = 0;
        if (og) {
          if (oSr === sr) {
            o = i < oLen ? og[i] : 0;
          } else {
            const pos = i * ratio;
            const idx = Math.floor(pos);
            if (idx < oLen) {
              const frac = pos - idx;
              const s0 = og[idx];
              const s1 = idx + 1 < oLen ? og[idx + 1] : s0;
              o = s0 + (s1 - s0) * frac;
            }
          }
        }
        dst[i] = og ? cl[i]*(1-residual)+o*residual : cl[i];
      }
    }
    if (boost>0) {
      let peak = 0;
      for (let c=0;c<ch;c++) { const d = out.getChannelData(c); for (let i=0;i<len;i++) { const a=Math.abs(d[i]); if(a>peak)peak=a; } }
      const g = 1+boost;
      const gg = peak>0 ? Math.max(1, Math.min(g, 0.98/peak)) : g;
      if (gg!==1) for (let c=0;c<ch;c++) { const d = out.getChannelData(c); for (let i=0;i<len;i++) d[i]*=gg; }
    }
    return out;
  }
  function getNoiseLeft() { const v = Number($('#noiseLeftSlider')?.value); return Number.isFinite(v)?Math.max(0,Math.min(100,v)):31; }
  function getSpeechBoost() { const v = Number($('#speechBoostSlider')?.value); return Number.isFinite(v)?Math.max(0,Math.min(100,v)):70; }
  // Convert AudioBuffer to WAV Blob (real audio processing)
  // Retained-range buffer helpers: noise reduction on the original video
  // processes and previews only the kept timeline, never deleted parts.
  function bufferToChannels(buf) { const out = []; for (let c = 0; c < buf.numberOfChannels; c++) out.push(buf.getChannelData(c)); return out; }
  function channelsToBuffer(channels, sampleRate) {
    const buf = new AudioBuffer({numberOfChannels: channels.length, length: channels[0].length, sampleRate});
    for (let c = 0; c < channels.length; c++) buf.getChannelData(c).set(channels[c]);
    return buf;
  }
  function sliceBufferRetained(buf, ranges) {
    const sel = VoiceCutCore.selectRanges(bufferToChannels(buf), buf.sampleRate, ranges);
    return channelsToBuffer(sel.channels, sel.sampleRate);
  }
  function expandBufferRetained(buf, fullLength, ranges) {
    const exp = VoiceCutCore.expandRanges(bufferToChannels(buf), buf.sampleRate, fullLength, ranges);
    return channelsToBuffer(exp.channels, exp.sampleRate);
  }
  function audioBufferToWavBlob(buffer) {
    const numChannels = buffer.numberOfChannels;
    const sampleRate = buffer.sampleRate;
    const format = 1; // PCM
    const bitDepth = 16;

    const dataLength = buffer.length * numChannels * (bitDepth/8);
    const headerLength = 44;
    const arrayBuffer = new ArrayBuffer(headerLength + dataLength);
    const view = new DataView(arrayBuffer);

    function writeString(offset, str) {
      for (let i=0;i<str.length;i++) view.setUint8(offset+i, str.charCodeAt(i));
    }

    // WAV header
    writeString(0, 'RIFF');
    view.setUint32(4, 36 + dataLength, true);
    writeString(8, 'WAVE');
    writeString(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, format, true);
    view.setUint16(22, numChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * numChannels * (bitDepth/8), true);
    view.setUint16(32, numChannels * (bitDepth/8), true);
    view.setUint16(34, bitDepth, true);
    writeString(36, 'data');
    view.setUint32(40, dataLength, true);

    // Write PCM data
    let offset = 44;
    for (let i=0; i<buffer.length; i++) {
      for (let ch=0; ch<numChannels; ch++) {
        const channelData = buffer.getChannelData(ch);
        let sample = Math.max(-1, Math.min(1, channelData[i]));
        sample = sample < 0 ? sample * 0x8000 : sample * 0x7FFF;
        view.setInt16(offset, sample, true);
        offset += 2;
      }
    }
    return new Blob([arrayBuffer], {type:'audio/wav'});
  }

  async function decodeAudioFile(fileOrUrl) {
    ensureAudioContext();
    let arrayBuffer;
    if (typeof fileOrUrl === 'string') {
      const resp = await fetch(fileOrUrl);
      arrayBuffer = await resp.arrayBuffer();
    } else {
      arrayBuffer = await fileOrUrl.arrayBuffer();
    }
    return await audioContext.decodeAudioData(arrayBuffer);
  }

  let lastCleanupEngine = 'classic';
  let lastScanReport = '';
  let lastBuriedRescue = false;
  // Scan the whole audio (downsampled for speed) for engine-like BRR regions.
  function scanWholeAudio(buffer) {
    try{
      if (!window.VoiceCutNDetect?.scanNoise) return {};
      const sr = buffer.sampleRate, len = buffer.length, ch = buffer.numberOfChannels;
      const dec = Math.max(1, Math.floor(sr / 4000));
      const dn = Math.floor(len / dec);
      if (dn < 2000) return {};
      const chs = [];
      for (let c = 0; c < ch; c++) chs.push(buffer.getChannelData(c));
      const mono = new Float32Array(dn);
      for (let k = 0; k < dn; k++) {
        let acc = 0;
        for (let j = 0; j < dec; j++) { const idx = k * dec + j; for (let c = 0; c < ch; c++) acc += chs[c][idx]; }
        mono[k] = acc / (dec * ch);
      }
      const report = window.VoiceCutNDetect.scanNoise(mono, sr / dec);
      return {report, strengthAt: report.strengthAt};
    }catch(e){ console.warn('Noise scan fell back to uniform strength:', e); return {}; }
  }
  async function resampleChannel(data, fromSr, toSr, exactLen) {
    if (fromSr === toSr) return data.slice(0, exactLen || data.length);
    const targetLen = exactLen || Math.max(1, Math.ceil(data.length / fromSr * toSr));
    const off = new OfflineAudioContext(1, targetLen, toSr);
    const tmp = off.createBuffer(1, data.length, fromSr);
    tmp.copyToChannel(data, 0);
    const src = off.createBufferSource();
    src.buffer = tmp; src.connect(off.destination); src.start(0);
    const rendered = await off.startRendering();
    return rendered.getChannelData(0).slice();
  }
  // NR-2 neural cleanup: full-file scan plus a recurrent neural network that
  // removes noise as loud as the voice. Fully offline; per-channel states.
  async function neuralCleanup(buffer, level, scan, onProgress, buriedVoice=false) {
    const NR2 = window.VoiceCutNR2;
    if (!NR2?.process48k) throw new Error('Neural engine unavailable.');
    const mixCfg = NR2.MIX[level] || NR2.MIX.medium;
    const strengthAt = scan.strengthAt;
    const mixAt = strengthAt ? ((t) => strengthAt(t, mixCfg.base, mixCfg.boost)) : (() => mixCfg.base);
    const sr = buffer.sampleRate, len = buffer.length, ch = buffer.numberOfChannels;
    let peak = 0;
    for (let c = 0; c < ch; c++) { const d = buffer.getChannelData(c); for (let i = 0; i < d.length; i += 7) { const a = Math.abs(d[i]); if (a > peak) peak = a; } }
    const moduleUrl = String(new URL('web/vendor/rnnoise.js', document.baseURI));
    let out = new AudioBuffer({numberOfChannels: ch, length: len, sampleRate: sr});
    let buriedAny = false;
    for (let c = 0; c < ch; c++) {
      if (aiProcessingCancelled) throw new Error('Cancelled');
      onProgress(5 + Math.round(c / ch * 90), 'Neural cleanup: preparing channel ' + (c + 1) + ' of ' + ch + '.');
      const up = await resampleChannel(buffer.getChannelData(c), sr, 48000);
      if (aiProcessingCancelled) throw new Error('Cancelled');
      const r = await NR2.process48k(up, {moduleUrl, peak, mixAt, buriedVoice,
        onProgress: (p) => onProgress(5 + Math.round((c + p) / ch * 90), 'Neural cleanup: removing noise (channel ' + (c + 1) + ' of ' + ch + ').'),
        shouldCancel: () => aiProcessingCancelled});
      let buriedHere = false;
      if (r.buriedBlend > 0) { lastBuriedRescue = true; buriedHere = true; buriedAny = true; }
      const clarityAmt = level === 'light' ? 0.5 : level === 'medium' ? 0.75 : 1;
      const lifted = (NR2.clarityLift && !buriedHere) ? NR2.clarityLift(r.out, r.vad, clarityAmt) : r.out;
      const back = await resampleChannel(lifted, 48000, sr, len);
      out.copyToChannel(back, c);
    }
    if (!buriedAny && level === 'ultra' && window.VoiceCutNR?.spectralDenoise) {
      onProgress(93, 'Deep finish: shaving residual background.');
      out = await window.VoiceCutNR.spectralDenoise(out, 'light',
        (pct, text) => onProgress(93 + Math.round(pct * 0.07), text),
        (ch2, len2, sr2) => new AudioBuffer({numberOfChannels: ch2, length: len2, sampleRate: sr2}),
        () => aiProcessingCancelled);
      if (aiProcessingCancelled) throw new Error('Cancelled');
    }
    return out;
  }
  // Cleanup: neural first (NR-2), classic spectral (NR-1) fallback.
  async function processLongAudioWithAI(buffer, level, onProgress) {
    const devChunk = Number(new URLSearchParams((hashQuery() || '?').slice(1)).get('dev-chunk-seconds'));
    const useChunks = buffer.duration > 600 || (Number.isFinite(devChunk) && devChunk >= 2);
    if (buffer.duration > 1800) throw new Error('Cleanup supports up to 30 minutes. Trim a shorter section first.');
    if (!useChunks) return processAudioBufferWithAI(buffer, level, onProgress);
    const chunkLen = (Number.isFinite(devChunk) && devChunk >= 2) ? devChunk : 300;
    const total = buffer.duration, sr = buffer.sampleRate;
    const nominal = VoiceCutCore.splitChunks(total, chunkLen);
    const ch0 = buffer.getChannelData(0), bounds = [0];
    for (let i = 1; i < nominal.length; i++) {
      const picked = Math.round(VoiceCutCore.chooseCutPoint(ch0, sr, nominal[i][0], 2) * sr);
      // Keep all boundaries strictly ordered, including very short endings.
      bounds.push(Math.max(bounds[i-1] + 1, Math.min(buffer.length - (nominal.length-i), picked)));
    }
    bounds.push(buffer.length);
    const reports = [];
    let rescued = false, sawNeural = false;
    if (!window.VoiceCutCleanupChunks?.process) throw new Error('Cleanup assembly is unavailable. Reload the app.');
    const cleaned = await window.VoiceCutCleanupChunks.process(buffer, {
      boundaries: bounds,
      createBuffer: (channels, length, sampleRate) => new AudioBuffer({numberOfChannels:channels, length, sampleRate}),
      isCancelled: () => aiProcessingCancelled,
      onProgress: (pct, i, n, text) => onProgress(pct, `Cleaning part ${i + 1} of ${n}. ${text || ''}`),
      processChunk: async (slice, i, n, progress) => {
        const result = await processAudioBufferWithAI(slice, level, progress);
        reports.push(lastScanReport);
        if (lastBuriedRescue) rescued = true;
        if (lastCleanupEngine === 'neural') sawNeural = true;
        return result;
      }
    });
    const n = bounds.length - 1;
    lastScanReport = (reports.find(r => r) || '') + ` Checked in ${n} parts.`;
    lastCleanupEngine = sawNeural ? 'neural' : 'classic';
    lastBuriedRescue = rescued;
    onProgress(100, 'Long-audio cleanup complete. Preview before applying.');
    return cleaned;
  }
  async function processAudioBufferWithAI(buffer, level, onProgress) {
    if (buffer.duration > 600) throw new Error('Local cleanup is limited to 10 minutes to protect device memory.');
    onProgress(3, 'Reducing noise…');
    await new Promise(r => setTimeout(r, 0));
    const scan = scanWholeAudio(buffer);
    lastScanReport = scan.report ? scan.report.summary.text : '';
    lastCleanupEngine = 'classic';
    lastBuriedRescue = false;
    const sum = scan.report ? scan.report.summary : null;
    const droneFirst = !!(sum && sum.snrDb < 6 && sum.combHz > 20 && window.VoiceCutNR?.notchStationaryTones);
    if (window.VoiceCutNR2?.process48k) {
      try{
        let neuralInput = buffer;
        let neuralProgress = onProgress;
        if (droneFirst) {
          onProgress(4, 'Reducing noise…');
          const st1 = await window.VoiceCutNR.notchStationaryTones(buffer, (pct) => onProgress(4 + Math.round(pct * 0.2)), (ch2, len2, sr2) => new AudioBuffer({numberOfChannels: ch2, length: len2, sampleRate: sr2}), () => aiProcessingCancelled);
          if (aiProcessingCancelled) throw new Error('Cancelled');
          neuralInput = st1.buffer;
          neuralProgress = (pct, text) => onProgress(24 + Math.round(pct * 0.76), text);
        }
        const result = await neuralCleanup(neuralInput, level, scan, neuralProgress, droneFirst);
        if (aiProcessingCancelled) throw new Error('Cancelled');
        lastCleanupEngine = 'neural';
        onProgress(100, 'Noise reduction complete. Preview before applying.');
        return result;
      }catch(e){
        if (/cancelled/i.test(e.message)) throw e;
        lastBuriedRescue=false;
        console.warn('Neural cleanup failed; using classic cleanup:', e);
        announce('Neural engine unavailable. Used classic cleanup instead.');
      }
    } else {
      announce('Neural engine unavailable. Used classic cleanup instead.');
    }
    if (!window.VoiceCutNR?.spectralDenoise) throw new Error('Cleanup engine missing. Reload the app.');
    onProgress(5, 'Reducing noise…');
    const result = await window.VoiceCutNR.spectralDenoise(buffer, level, (pct, text) => onProgress(pct, text), (ch, len, sr) => new AudioBuffer({numberOfChannels: ch, length: len, sampleRate: sr}), () => aiProcessingCancelled);
    if (aiProcessingCancelled) throw new Error('Cancelled');
    onProgress(100, 'Noise reduction complete. Preview before applying.');
    return result;
  }

  let silenceTicker=null;
  function showSilenceProgress(pct){
    const bar=$('#silenceProgress');
    bar.style.display='block';
    if(pct===null||pct===undefined){bar.removeAttribute('value');}
    else{bar.value=Math.max(0,Math.min(100,pct));}
  }
  function hideSilenceProgress(){
    const bar=$('#silenceProgress');
    bar.style.display='none';bar.value=0;
    $('#silenceElapsed').textContent='';
  }
  function silenceTickStart(label){
    silenceTickStop();
    const el=$('#silenceElapsed'),t0=Date.now();
    el.textContent=label+'. Time elapsed: 0 seconds.';
    silenceTicker=setInterval(()=>{
      const s=Math.round((Date.now()-t0)/1000);
      el.textContent=label+'. Time elapsed: '+formatTimeVerbose(s)+'.';
    },1000);
  }
  function silenceTickStop(){if(silenceTicker){clearInterval(silenceTicker);silenceTicker=null;}}
  async function detectSilenceClips(){return detectSilenceGaps(true);}
  async function detectSilenceOriginal(){return detectSilenceGaps(false);}
  async function detectGapsOnDevice(file, seconds, statusEl) {
    cleanupBusy = true; aiProcessingCancelled = false;
    showSilenceProgress(10); silenceTickStart('Finding quiet gaps');
    statusEl.textContent = 'Finding quiet gaps…';
    announce('Finding quiet gaps…');
    try {
      const decoded = await decodeAudioFile(file);
      if (aiProcessingCancelled) throw new Error('Cancelled');
      if (decoded.duration > 1800) throw new Error('Gap detection supports up to 30 minutes. Trim a shorter section first.');
      showSilenceProgress(70);
      const channels = [];
      for (let c = 0; c < decoded.numberOfChannels; c++) channels.push(decoded.getChannelData(c));
      const found = VoiceCutCore.findGaps(channels, decoded.sampleRate, Number(seconds));
      const gaps = found.gaps;
      const removedSecs = gaps.reduce((s, g) => s + (g[1] - g[0]), 0);
      const sensNote = gaps.length && found.thresholdDb > -30 ? ' High sensitivity was used because of background noise.' : '';
      const fmtT = (t) => { const m = Math.floor(t / 60), s2 = Math.floor(t % 60); return m + ':' + String(s2).padStart(2, '0'); };
      const message = gaps.length
        ? `Found ${gaps.length} quiet ${gaps.length === 1 ? 'gap' : 'gaps'} (${removedSecs.toFixed(1)} seconds total): ` + gaps.slice(0, 8).map(g => fmtT(g[0]) + ' to ' + fmtT(g[1])).join(', ') + (gaps.length > 8 ? ', and more' : '') + '. Tap Remove Silence to cut them out.' + sensNote
        : `No quiet gaps longer than ${seconds} seconds found.`;
      silenceTickStop(); showSilenceProgress(100);
      statusEl.textContent = message; announce(message);
    } catch(e) {
      const msg = /cancelled|timed out/i.test(e.message) ? 'Detection stopped: ' + e.message : 'Detection stopped: ' + e.message;
      statusEl.textContent = msg; announce(msg, true);
      if(!/cancelled/i.test(e.message))notifyComplete('Gap detection stopped','Quiet-gap detection stopped before finishing. Open the app to try again.');
    } finally { cleanupBusy = false; hideSilenceProgress(); silenceTickStop(); }
  }
  async function detectSilenceGaps(fromClip) {
    if (cleanupBusy || captionRequestBusy || isExporting) { announce('Wait for the current operation to finish.', true); return; }
    let input,name;
    if(fromClip){
      const clip = project.clips.find(c=>c.id===selectedClipId);
      if (!clip || !(clip.file || clip.url)) { announce('Select an audio clip in the timeline first.', true); return; }
      input=clip.file||clip.url;name=clip.name;
    }else{
      if (!project.videoFile) { announce('Upload a video first.', true); return; }
      input=project.videoFile;name='Original video audio';
    }
    const seconds = $('#silenceSeconds').value;
    const statusEl = $('#silenceStatus');
    const detectDur = fromClip?audibleDurationOf(selectedClipId):(project.duration||0);
    if(detectDur>1800){const m='Gap detection supports up to 30 minutes. Trim a shorter section first.';statusEl.textContent=m;announce(m,true);return;}
    let detectFile;
    try { detectFile = input instanceof Blob ? input : await (await fetch(input)).blob(); }
    catch(e) { const m='Could not read this file. Try uploading it again.';statusEl.textContent=m;announce(m,true);return; }
    if (detectDur > 600 || $('#enhanceMode').value==='device') return detectGapsOnDevice(detectFile, seconds, statusEl);
    cleanupBusy = true; aiProcessingCancelled = false;
    showSilenceProgress(0);
    statusEl.textContent='Preparing a small audio copy for fast gap detection.';
    announce('Finding quiet gaps…');
    try {
      const file = detectFile;
      let uploadFile=file;
      try{uploadFile=await shrinkAudioFile(file,0,Infinity,16000);}catch(e){uploadFile=file;}
      const result = await requestServerUpload('/api/silence?seconds=' + encodeURIComponent(seconds) + '&detect=1', uploadFile, {cloud:false, consent:'Upload a small audio copy to preview quiet gaps? Temporary copies expire within 15 minutes.', onProgress:(pct)=>{
        showSilenceProgress(pct);
        if(pct<100)statusEl.textContent='Uploading small audio for gap detection: '+pct+'%.';
      }});
      if(aiProcessingCancelled)throw new Error('Cancelled');
      if(!(result&&typeof result==='object'))throw new Error('SERVICE_UNAVAILABLE');
      const gaps=Array.isArray(result.gaps)?result.gaps:[];
      const sensNote=Number(result.thresholdDb||-30)>-30?' High sensitivity was used because of background noise.':'';
      const fmtT=(t)=>{const m=Math.floor(t/60),s2=Math.floor(t%60);return m+':'+String(s2).padStart(2,'0');};
      const message=gaps.length
        ?`Found ${gaps.length} quiet ${gaps.length===1?'gap':'gaps'} (${result.removedSeconds} seconds total): `+gaps.slice(0,8).map(g=>fmtT(g[0])+' to '+fmtT(g[1])).join(', ')+(gaps.length>8?', and more':'')+'. Tap Remove Silence to cut them out.'+sensNote
        :`No quiet gaps longer than ${seconds} seconds found.`;
      statusEl.textContent=message;announce(message);
    } catch(e) {
      const msg = /cancelled|timed out/i.test(e.message) ? 'Detection stopped: ' + e.message
        : e.message === 'SERVICE_UNAVAILABLE' ? 'Could not connect. Check your internet and try again.'
        : 'Detection stopped: ' + e.message;
      statusEl.textContent = msg; announce(msg, true);
      if(!/cancelled/i.test(e.message))notifyComplete('Gap detection stopped','Quiet-gap detection stopped before finishing. Open the app to try again.');
    } finally { cleanupBusy = false; hideSilenceProgress(); silenceTickStop(); }
  }
  async function reverseSelectedClipAudio() {
    const clip = project.clips.find(c=>c.id===selectedClipId);
    if (!clip) { announce('Select an audio clip first.', true); return; }
    if (!(clip.file || clip.url)) { announce('Selected clip has no audio.', true); return; }
    announce('Reversing clip audio.');
    try {
      const buf = await decodeAudioFile(clip.file || clip.url);
      if (buf.duration > 600) throw new Error('Reversing is limited to 10 minutes.');
      const rev = new AudioBuffer({numberOfChannels: buf.numberOfChannels, length: buf.length, sampleRate: buf.sampleRate});
      for (let c = 0; c < buf.numberOfChannels; c++) {
        const src = buf.getChannelData(c), dst = rev.getChannelData(c);
        for (let i = 0, j = buf.length - 1; i < buf.length; i++, j--) dst[i] = src[j];
      }
      const blob = audioBufferToWavBlob(rev);
      clip.file = new File([blob], (clip.name || 'clip') + ' reversed.wav', {type:'audio/wav'});
      clip.url = URL.createObjectURL(clip.file);
      clip.duration = buf.duration;
      const ts = clip.trimStart || 0, te = clip.trimEnd || 0;
      clip.trimStart = te; clip.trimEnd = ts;
      createAudioNodeForClip(clip);
      pushHistory(); renderAll();
      announce('Clip audio reversed. The same section plays backwards. Undo is available.');
    } catch(e) { announce('Could not reverse clip audio: ' + e.message, true); }
  }
  async function mergeAudioClips() {
    const parts = project.clips.filter(c=>!c.muted && (c.file || c.url) && (c.type === 'music' || c.type === 'voiceover'));
    if (parts.length < 2) { announce(parts.length === 1 ? 'Only one unmuted audio clip. Nothing to merge.' : 'No unmuted audio clips to merge.', true); return; }
    const keptMuted = project.clips.filter(c=>c.muted).length;
    announce(`Merging ${parts.length} audio clips.`);
    try {
      const decoded = [];
      let totalEnd = 0;
      for (const clip of parts) {
        const buf = await decodeAudioFile(clip.file || clip.url);
        const audible = Math.max(0, (clip.duration || buf.duration) - (clip.trimStart || 0) - (clip.trimEnd || 0));
        const end = (clip.startTime || 0) + audible;
        if (end > totalEnd) totalEnd = end;
        decoded.push({clip, buf, audible});
      }
      if (totalEnd <= 0.01) throw new Error('Merged audio would be empty.');
      if (totalEnd > 600) throw new Error('Merged audio is limited to 10 minutes.');
      const sr = decoded[0].buf.sampleRate;
      const off = new OfflineAudioContext(2, Math.max(1, Math.ceil(totalEnd * sr)), sr);
      for (const {clip, buf, audible} of decoded) {
        if (audible <= 0) continue;
        const startAt = Math.max(0, clip.startTime || 0);
        const vol = (clip.volume ?? 100) / 100;
        const src = off.createBufferSource(); src.buffer = buf;
        const volNode = off.createGain(); volNode.gain.value = vol;
        const fadeNode = off.createGain(); fadeNode.gain.value = 1;
        const fi = Math.min(Math.max(0, clip.fadeIn || 0), audible);
        const fo = Math.min(Math.max(0, clip.fadeOut || 0), audible);
        if (fi > 0) { fadeNode.gain.setValueAtTime(0.0001, startAt); fadeNode.gain.linearRampToValueAtTime(1, startAt + fi); }
        if (fo > 0) { fadeNode.gain.setValueAtTime(1, Math.max(startAt, startAt + audible - fo)); fadeNode.gain.linearRampToValueAtTime(0.0001, startAt + audible); }
        src.connect(volNode); volNode.connect(fadeNode); fadeNode.connect(off.destination);
        src.start(startAt, Math.max(0, clip.trimStart || 0), audible);
      }
      const mixed = await off.startRendering();
      const blob = audioBufferToWavBlob(mixed);
      const ids = new Set(parts.map(c=>c.id));
      project.clips = project.clips.filter(c=>!ids.has(c.id));
      for (const id of ids) { const node = audioNodes.get(id); if (node) { try { node.element.pause(); } catch(e){} audioNodes.delete(id); } }
      const clip = {id: uid(), name: 'Merged audio', type: 'music', file: new File([blob], 'merged-audio.wav', {type:'audio/wav'}), url: URL.createObjectURL(blob), startTime: 0, trimStart: 0, trimEnd: 0, duration: mixed.duration, volume: 100, muted: false, fadeIn: 0, fadeOut: 0, noiseReduction: 'off', trackIndex: VoiceCutCore.nextTrackIndex(project.clips.filter(c=>c.type==='music').map(c=>c.trackIndex))};
      project.clips.push(clip);
      createAudioNodeForClip(clip);
      selectedClipId = clip.id;
      pushHistory(); renderAll();
      announce(`Merged ${parts.length} clips into one Merged audio clip. Original video sound is not included. Clip noise reduction was not applied in the merge.` + (keptMuted ? ` ${keptMuted} muted clips kept.` : ''));
    } catch(e) { announce('Could not merge audio clips: ' + e.message, true); }
  }
  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(',')[1]);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }
  // Send a finished file to the Android app shell. Small files use one fast
  // message (works on all app versions); large files travel in 1 MB parts
  // (needs the updated app). action is 'save' (into the device gallery) or
  // 'share' (Android share sheet). Returns 'saved' or 'shared'. Progress
  // milestones go to statusEl so screen readers are not spammed per part.
  async function sendFileToApp(blob, ext, action, statusEl) {
    const bridge = window.flutter_inappwebview;
    if (!bridge) throw new Error('App bridge missing.');
    const devKb = Number(new URLSearchParams((hashQuery() || '?').slice(1)).get('dev-bridge-chunk-kb'));
    const chunkSize = (Number.isFinite(devKb) && devKb >= 16) ? devKb * 1024 : 1024 * 1024;
    const fastPath = !(Number.isFinite(devKb) && devKb >= 16) && blob.size <= 24 * 1024 * 1024;
    const label = action === 'save' ? 'Saving to device' : 'Sharing';
    if (fastPath) {
      const base64 = await blobToBase64(blob);
      if (action === 'save') {
        try { await bridge.callHandler('saveExport', base64, ext); return 'saved'; }
        catch (e) { /* older app: fall through to the share sheet */ }
      }
      await bridge.callHandler('shareExport', base64, ext);
      return 'shared';
    }
    let id = null, lastShown = -1;
    try {
      try { id = await bridge.callHandler('shareExportStart', ext, action, blob.size); }
      catch (e) { throw new Error('OLD_APP'); }
      const total = Math.ceil(blob.size / chunkSize);
      for (let i = 0; i < total; i++) {
        const b64 = await blobToBase64(blob.slice(i * chunkSize, (i + 1) * chunkSize));
        await bridge.callHandler('shareExportChunk', id, i, b64);
        const pct = Math.round((i + 1) / total * 100);
        const milestone = Math.floor(pct / 25) * 25;
        if (statusEl && milestone > lastShown) { lastShown = milestone; statusEl.textContent = `${label}: ${pct}%. Keep the app open.`; }
      }
      await bridge.callHandler('shareExportFinish', id);
      id = null;
      return action === 'save' ? 'saved' : 'shared';
    } catch (e) {
      if (id !== null) { try { await bridge.callHandler('shareExportAbort', id); } catch (_) {} }
      if (e && e.message === 'OLD_APP') throw new Error('This file is too large for the installed VoiceCut app. Update the app to save it, or use Chrome.');
      throw e;
    }
  }
  async function reverseVideoViaServer() {
    if (cleanupBusy || captionRequestBusy || isExporting) { announce('Wait for the current operation to finish.', true); return; }
    if (!project.videoFile) { announce('Upload a video first.', true); return; }
    if (project.duration > 120) { announce('Video reverse supports up to 2 minutes. Trim a shorter section first.', true); return; }
    const statusEl = $('#reverseStatus');
    cleanupBusy = true; aiProcessingCancelled = false;
    video.pause(); for (const node of audioNodes.values()) node.element.pause();
    const epoch = mediaEpoch;
    statusEl.textContent = 'Uploading…';
    announce('Reversing video. Uploading.');
    try {
      const file = project.videoFile;
      if (file.size > 100 * 1024 * 1024) throw new Error('Video reverse supports media files up to 100 MB.');
      const blob = await requestServerUpload('/api/reverse', file, {cloud:false, consent:'Upload this video to reverse it? Maximum 2 minutes and 100 MB. Temporary copies expire within 15 minutes.', onProgress:(pct)=>{
        statusEl.textContent = pct>=100 ? 'Upload complete. Reversing video…' : 'Uploading: '+pct+'%.';
      }});
      if (!(blob instanceof Blob)) throw new Error('SERVICE_UNAVAILABLE');
      if (aiProcessingCancelled) throw new Error('Cancelled');
      if (epoch !== mediaEpoch) throw new Error('Project changed during processing. Result not applied.');
      if (window.flutter_inappwebview) {
        const how = await sendFileToApp(blob, 'mp4', 'save', statusEl);
        statusEl.textContent = how === 'saved' ? 'Video reversed. Reversed file saved to your device gallery.' : 'Video reversed. Choose where to save the reversed file in the share sheet.';
      } else {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'reversed-video.mp4';
        a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
        statusEl.textContent = 'Video reversed. Reversed file downloaded.';
      }
      announce('Video reversed. Reversed file downloaded. Upload it as a new project to edit it.');
      notifyComplete('Video reversed','Your reversed video downloaded.');
    } catch(e) {
      const msg = /cancelled|timed out/i.test(e.message) ? 'Reversing stopped: ' + e.message
        : e.message === 'SERVICE_UNAVAILABLE' ? 'Could not connect. Check your internet and try again. Your media is unchanged.'
        : 'Reversing stopped: ' + e.message;
      statusEl.textContent = msg; announce(msg, true);
      if(!/cancelled/i.test(e.message))notifyComplete('Video reverse stopped','Video reverse stopped before finishing. Open the app to try again.');
    } finally { cleanupBusy = false; }
  }
  async function silenceClipWithAI() {
    const clip = project.clips.find(c=>c.id===selectedClipId);
    if (!clip || !(clip.file || clip.url)) { announce('Select an audio clip in the timeline first.', true); return; }
    return processSilence(clip.file || clip.url, clip.name, clip.id);
  }
  async function silenceOriginalVideo() {
    if (!project.videoFile) { announce('Upload a video first.', true); return; }
    return processSilence(project.videoFile, 'Original video audio', null);
  }
  function audibleDurationOf(clipId) {
    if (!clipId) return project.duration || 0;
    const clip = project.clips.find(c=>c.id===clipId);
    if (!clip) return 0;
    return Math.max(0, (clip.duration || 0) - (clip.trimStart || 0) - (clip.trimEnd || 0));
  }
  async function processSilence(input, name, clipId) {
    if (cleanupBusy || captionRequestBusy || isExporting) { announce('Wait for the current operation to finish.', true); return; }
    const seconds = $('#silenceSeconds').value;
    const statusEl = $('#silenceStatus');
    const metaDur = audibleDurationOf(clipId);
    if (metaDur > 1800) { const m='Silence removal supports up to 30 minutes. Trim a shorter section first.'; statusEl.textContent=m; announce(m,true); return; }
    let file;
    try { file = input instanceof Blob ? input : await (await fetch(input)).blob(); }
    catch(e) { const m='Could not read this file. Try uploading it again.'; statusEl.textContent=m; announce(m,true); return; }
    if (file.size > 100 * 1024 * 1024 || $('#enhanceMode').value==='device' || metaDur > 600)
      return processSilenceOnDevice(file, name, clipId);
    cleanupBusy = true; aiProcessingCancelled = false;
    video.pause(); for (const node of audioNodes.values()) node.element.pause();
    const epoch = mediaEpoch;
    showSilenceProgress(0);
    statusEl.textContent = 'Uploading…';
    announce('Removing silence. Uploading.');
    try {
      statusEl.textContent = 'Removing silence…';
      const blob = await requestServerUpload('/api/silence?seconds=' + encodeURIComponent(seconds), file, {cloud:false, consent:'Upload this file to remove silence? Maximum 10 minutes and 100 MB. Temporary copies expire within 15 minutes.', onProgress:(pct)=>{
        showSilenceProgress(pct);
        if(pct>=100){showSilenceProgress(null);silenceTickStart('Removing silence');statusEl.textContent='Upload complete. Removing silence…';}
        else statusEl.textContent='Uploading: '+pct+'%.';
      }});
      if (!(blob instanceof Blob)) throw new Error('SERVICE_UNAVAILABLE');
      if (aiProcessingCancelled) throw new Error('Cancelled');
      if (epoch !== mediaEpoch) throw new Error('Project changed during processing. Result not applied.');
      const removed = Number(lastResponseHeaders?.get('X-Silence-Removed') || 0);
      const secs = Number(lastResponseHeaders?.get('X-Silence-Seconds') || 0);
      const sensNote2 = removed > 0 && Number(lastResponseHeaders?.get('X-Silence-Threshold') || -30) > -30 ? ' High sensitivity was used because of background noise.' : '';
      const message = removed > 0
        ? `Removed ${removed} silent ${removed === 1 ? 'gap' : 'gaps'}. Media is shorter by ${secs.toFixed(1)} seconds.` + sensNote2
        : `No quiet gaps longer than ${seconds} seconds found. Background noise may be filling the pauses; try noise reduction first.`;
      if (!clipId) {
        let appDelivery = '';
        let applied = 0, cutSecs = 0, replacedVideo = false;
        const replaceVideo = removed > 0 && /^video\//i.test(blob.type || '') && $('#silenceReplaceVideo')?.checked === true;
        if (removed > 0) {
          const ext = (blob.type || '').includes('mp4') ? 'mp4' : 'wav';
          if (window.flutter_inappwebview) {
            const how = await sendFileToApp(blob, ext, 'save', statusEl);
            appDelivery = how === 'saved' ? ' Trimmed file saved to your device gallery.' : ' Choose where to save the trimmed file in the share sheet.';
          } else {
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = 'silence-removed.' + ext;
            a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
          }
          if (replaceVideo) {
            // The cleaned file becomes the project's video, so playback and
            // every later export use the video that has no silence in it.
            const cleaned = new File([blob], 'silence-removed.' + ext, {type: blob.type || 'video/mp4'});
            replacedVideo = true;
            loadVideoFile(cleaned);
          } else {
            // Cut the same quiet gaps from the open project so the video
            // itself gets shorter, matching the trimmed file that was saved.
            try {
              const headerGaps = JSON.parse(lastResponseHeaders?.get('X-Silence-Gaps') || '[]');
              for (const [a,b] of headerGaps) {
                if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) continue;
                const before = project.segments.reduce((s,g)=>s+(g.end-g.start),0);
                let next;
                try { next = VoiceCutCore.deleteRange(project, a, b); } catch(e) { break; }
                const after = next.reduce((s,g)=>s+(g.end-g.start),0);
                if (after < before - 0.005) { project.segments = next.map(s=>({...s, id:uid(), label:'Segment'})); applied++; cutSecs += before-after; }
              }
            } catch(e) { /* gap list missing: the saved file is still correct */ }
            if (applied) { syncTrimEndToSegments(); selectedClipId = null; pushHistory(); renderAll(); }
          }
        }
        silenceTickStop();showSilenceProgress(100);
        const deliveryNote = appDelivery || ' Trimmed file downloaded.';
        const timelineNote = replacedVideo
          ? ' The cleaned video is now this project video. Existing trims, marks and captions were reset; keep the original file if you need them.'
          : applied ? ` The video is shorter by ${cutSecs.toFixed(1)} seconds. Undo is available.` : '';
        statusEl.textContent = message + (removed > 0 ? deliveryNote + timelineNote : '');
        announce(message + (removed > 0 ? deliveryNote + timelineNote : ''), removed === 0);
        notifyComplete('Silence removal complete',removed>0?`Removed ${removed} silent gaps. Trimmed file downloaded.${timelineNote}`:`No gaps longer than ${seconds} seconds found.`);
        return;
      }
      const enhancedBuffer = await decodeAudioFile(blob);
      if (aiProcessingCancelled) throw new Error('Cancelled');
      const enhancedUrl = URL.createObjectURL(blob);
      const originalUrl = URL.createObjectURL(file);
      currentAIJob = {type:'clip', clipId, enhancedBlob:blob, enhancedBuffer, enhancedUrl, originalUrl, level:'silence-' + seconds + 's', provider:'Silence removal', epoch};
      $('#aiOriginalAudio').src = originalUrl; $('#aiEnhancedAudio').src = enhancedUrl;
      $('#aiBeforeAfter').classList.remove('hidden'); $('#btnApplyEnhanced').classList.remove('hidden');
      $('#btnCloseAI').classList.remove('hidden');
      $('#aiResultText').textContent = 'Silence removal: complete. Listen before applying.';
      const dialog = $('#aiProcessingDialog');
      if (!dialog.open) dialog.showModal();
      silenceTickStop();showSilenceProgress(100);
      statusEl.textContent = message;
      announce(message + ' Preview before applying.');
      notifyComplete('Silence removal complete',message);
    } catch(e) {
      const msg = /cancelled|timed out/i.test(e.message) ? 'Processing stopped: ' + e.message
        : e.message === 'SERVICE_UNAVAILABLE' ? 'Could not connect. Check your internet and try again. Your media is unchanged.'
        : 'Processing stopped: ' + e.message;
      statusEl.textContent = msg; announce(msg, true);
      if(!/cancelled/i.test(e.message))notifyComplete('Silence removal stopped','Silence removal stopped before finishing. Open the app to try again.');
    } finally { cleanupBusy = false; hideSilenceProgress(); silenceTickStop(); }
  }
  async function processSilenceOnDevice(file, name, clipId) {
    const seconds = $('#silenceSeconds').value;
    const statusEl = $('#silenceStatus');
    cleanupBusy = true; aiProcessingCancelled = false;
    video.pause(); for (const node of audioNodes.values()) node.element.pause();
    const epoch = mediaEpoch;
    showSilenceProgress(5); silenceTickStart('Removing silence');
    statusEl.textContent = 'Removing silence…';
    announce('Removing silence…');
    try {
      const decoded = await decodeAudioFile(file);
      if (aiProcessingCancelled) throw new Error('Cancelled');
      if (decoded.duration > 1800) throw new Error('Silence removal supports up to 30 minutes. Trim a shorter section first.');
      showSilenceProgress(60);
      const channels = [];
      for (let c=0;c<decoded.numberOfChannels;c++) channels.push(decoded.getChannelData(c));
      const found = VoiceCutCore.findGaps(channels, decoded.sampleRate, Number(seconds));
      if (aiProcessingCancelled) throw new Error('Cancelled');
      if (epoch !== mediaEpoch) throw new Error('Project changed during processing. Result not applied.');
      const gaps = found.gaps;
      const removedSecs = gaps.reduce((s,g)=>s+(g[1]-g[0]),0);
      const sensNote = gaps.length && found.thresholdDb > -30 ? ' High sensitivity was used because of background noise.' : '';
      if (!gaps.length) {
        const message = `No quiet gaps longer than ${seconds} seconds found. Background noise may be filling the pauses; try noise reduction first.`;
        silenceTickStop(); showSilenceProgress(100);
        statusEl.textContent = message; announce(message, true);
        notifyComplete('Silence removal complete', message);
        return;
      }
      if (!clipId) {
        let applied = 0, cutSecs = 0;
        for (const [a,b] of gaps) {
          const before = project.segments.reduce((s,g)=>s+(g.end-g.start),0);
          let next;
          try { next = VoiceCutCore.deleteRange(project, a, b); } catch(e) { break; }
          const after = next.reduce((s,g)=>s+(g.end-g.start),0);
          if (after < before - 0.005) { project.segments = next.map(s=>({...s, id:uid(), label:'Segment'})); applied++; cutSecs += before-after; }
        }
        if (!applied) throw new Error('Quiet gaps cover almost the whole video. Nothing was removed.');
        syncTrimEndToSegments();
        selectedClipId = null; pushHistory(); renderAll();
        const deviceReplaceWanted = $('#silenceReplaceVideo')?.checked === true;
        const message = `Removed ${applied} silent ${applied===1?'gap':'gaps'}. Timeline is shorter by ${cutSecs.toFixed(1)} seconds. Export will skip them. Undo is available.` + sensNote
          + (deviceReplaceWanted ? ' Local processing cannot store a new video file, so the timeline was shortened instead of replacing the video.' : '');
        silenceTickStop(); showSilenceProgress(100);
        statusEl.textContent = message;
        announce(message);
        notifyComplete('Silence removal complete', message);
        return;
      }
      const sr = decoded.sampleRate;
      const keep = []; let prev = 0;
      for (const [a,b] of gaps) { if (a > prev) keep.push([prev, a]); prev = b; }
      if (prev < decoded.duration) keep.push([prev, decoded.duration]);
      const totalLen = keep.reduce((s,[a,b])=>s+Math.max(0, Math.min(decoded.length, Math.floor(b*sr)) - Math.floor(a*sr)), 0);
      if (totalLen < sr * 0.2) throw new Error('Quiet gaps cover almost the whole clip. Nothing was removed.');
      const trimmed = new AudioBuffer({numberOfChannels: decoded.numberOfChannels, length: totalLen, sampleRate: sr});
      for (let c=0;c<decoded.numberOfChannels;c++) {
        const srcCh = decoded.getChannelData(c), dstCh = trimmed.getChannelData(c);
        let o = 0;
        for (const [a,b] of keep) {
          const s0 = Math.floor(a*sr), s1 = Math.min(decoded.length, Math.floor(b*sr));
          dstCh.set(srcCh.subarray(s0, s1), o); o += s1 - s0;
        }
      }
      const blob = audioBufferToWavBlob(trimmed);
      const enhancedUrl = URL.createObjectURL(blob);
      const originalUrl = URL.createObjectURL(file);
      currentAIJob = {type:'clip', clipId, enhancedBlob:blob, enhancedBuffer:trimmed, enhancedUrl, originalUrl, level:'silence-' + seconds + 's', provider:'Silence removal', epoch};
      $('#aiOriginalAudio').src = originalUrl; $('#aiEnhancedAudio').src = enhancedUrl;
      $('#aiBeforeAfter').classList.remove('hidden'); $('#btnApplyEnhanced').classList.remove('hidden');
      $('#btnCloseAI').classList.remove('hidden');
      $('#aiResultText').textContent = 'Silence removal: complete. Listen before applying.';
      const dialog = $('#aiProcessingDialog');
      if (!dialog.open) dialog.showModal();
      const message = `Removed ${gaps.length} silent ${gaps.length===1?'gap':'gaps'}. Media is shorter by ${removedSecs.toFixed(1)} seconds.` + sensNote;
      silenceTickStop(); showSilenceProgress(100);
      statusEl.textContent = message;
      announce(message + ' Preview before applying.');
      notifyComplete('Silence removal complete', message);
    } catch(e) {
      const msg = /cancelled|timed out/i.test(e.message) ? 'Processing stopped: ' + e.message
        : 'Processing stopped: ' + e.message;
      statusEl.textContent = msg; announce(msg, true);
      if(!/cancelled/i.test(e.message))notifyComplete('Silence removal stopped','Silence removal stopped before finishing. Open the app to try again.');
    } finally { cleanupBusy = false; hideSilenceProgress(); silenceTickStop(); }
  }
  let cleanupBusy = false;
  let lastResponseHeaders = null;
  async function enhanceAudioClipWithAI(clipId, level='medium') {
    const clip = project.clips.find(c => c.id === clipId);
    if (!clip) { announce('Select an audio clip first.', true); return; }
    return processSelectedAudio(clip.file || clip.url, clip.name, level, clipId);
  }
  async function enhanceOriginalVideoAudioWithAI(level='medium') {
    if (!project.videoFile) { announce('Upload a video first.', true); return; }
    return processSelectedAudio(project.videoFile, 'Original video audio', level, null);
  }
  async function processSelectedAudio(input, name, level, clipId) {
    if (cleanupBusy || captionRequestBusy || isExporting) { announce('Wait for the current operation to finish.',true); return; }
    cleanupBusy = true; aiProcessingCancelled = false; currentAIJob = null; lastScanReport='';
    video.pause(); for (const node of audioNodes.values()) node.element.pause();
    const epoch = mediaEpoch;
    const dialog = $('#aiProcessingDialog');
    $('#aiCurrentFile').textContent = name;
    $('#aiBeforeAfter').classList.add('hidden');
    $('#btnApplyEnhanced').classList.add('hidden');
    $('#btnCloseAI').classList.add('hidden');
    $('#btnCancelAI').textContent = 'Cancel Processing';
    if (!dialog.open) dialog.showModal();
    const progress = (percent,text) => {
      if (aiProcessingCancelled) return;
      $('#aiProgressBar').style.width = percent+'%'; $('#aiProgressBar').setAttribute('aria-valuenow',String(percent));
      $('#aiPercentLabel').textContent = percent+'%'; $('#aiProgressText').textContent = text;
    };
    try {
      progress(0,'Preparing audio');
      const file = input instanceof Blob ? input : await (await fetch(input)).blob();
      // Deleted parts must not come back in noise reduction: when the
      // original video has deletes or trims, process and preview only the
      // kept ranges, then re-expand so the applied track stays aligned.
      let keptRanges = null;
      if (!clipId) {
        try {
          const kept = VoiceCutCore.ranges(project);
          const fullDur = Number(project.duration) || 0;
          if (kept.length > 1 || kept[0].start > 0.01 || kept[0].end < fullDur - 0.01) keptRanges = kept;
        } catch(e) { keptRanges = null; }
      }
      const metaDur = audibleDurationOf(clipId);
      if (metaDur > 1800) throw new Error('Cleanup supports up to 30 minutes. Trim a shorter section first.');
      if (file.size > 100 * 1024 * 1024) progress(8,'Large file: skipping server upload. Using strong on-device cleanup.');
      let enhancedBlob, enhancedBuffer, originalBuffer = null, retainedPreview = null;
      const serverResult = await enhanceWithRealAI(file,level,progress,metaDur);
      if (aiProcessingCancelled) throw new Error('Cancelled');
      if (serverResult) {
        enhancedBlob = serverResult.blob; enhancedBuffer = await decodeAudioFile(enhancedBlob);
      } else {
        progress(5,'Decoding audio. Some video codecs cannot be decoded by Web Audio.');
        originalBuffer = await decodeAudioFile(file);
        if (aiProcessingCancelled) throw new Error('Cancelled');
        if (keptRanges) {
          const retainedIn = sliceBufferRetained(originalBuffer, keptRanges);
          const cleanRetained = await processLongAudioWithAI(retainedIn,level,progress);
          enhancedBuffer = expandBufferRetained(cleanRetained, originalBuffer.length, keptRanges);
        } else {
          enhancedBuffer = await processLongAudioWithAI(originalBuffer,level,progress);
        }
        enhancedBlob = audioBufferToWavBlob(enhancedBuffer);
      }
      if (aiProcessingCancelled) throw new Error('Cancelled');
      const noiseLeft = getNoiseLeft(), speechBoost = getSpeechBoost();
      if (noiseLeft>0 || speechBoost>0) {
        progress(96,'Applying your noise and voice balance');
        try {
          if (!originalBuffer) originalBuffer = await decodeAudioFile(file);
          if (aiProcessingCancelled) throw new Error('Cancelled');
          enhancedBuffer = applyNoiseVoiceBalance(originalBuffer, enhancedBuffer, noiseLeft/100, speechBoost/100);
          enhancedBlob = audioBufferToWavBlob(enhancedBuffer);
        } catch(e) {
          if (/cancelled/i.test(e.message)) throw e;
          console.warn('Noise/voice balance skipped:', e);
        }
      }
      if (aiProcessingCancelled) throw new Error('Cancelled');
      if (keptRanges) {
        if (!originalBuffer) originalBuffer = await decodeAudioFile(file);
        retainedPreview = {before: audioBufferToWavBlob(sliceBufferRetained(originalBuffer, keptRanges)), after: audioBufferToWavBlob(sliceBufferRetained(enhancedBuffer, keptRanges))};
      }
      const enhancedUrl = URL.createObjectURL(enhancedBlob);
      const originalUrl = URL.createObjectURL(file);
      // The applied track stays full-timeline aligned, but the players only
      // ever play the kept timeline when parts were deleted or trimmed.
      const previewOriginalUrl = retainedPreview ? URL.createObjectURL(retainedPreview.before) : originalUrl;
      const previewEnhancedUrl = retainedPreview ? URL.createObjectURL(retainedPreview.after) : enhancedUrl;
      if (epoch !== mediaEpoch) throw new Error('Project changed during processing. Result not applied.');
      const engineName = 'Noise reduction';
      const rescueText = (!serverResult && lastBuriedRescue) ? 'Buried voice rescue kept your voice audible. ' : '';
      const reportText = (!serverResult && lastScanReport) ? lastScanReport+' '+rescueText : rescueText;
      currentAIJob = {type:clipId ? 'clip' : 'original',clipId,enhancedBlob,enhancedBuffer,enhancedUrl,originalUrl,level,provider:engineName,epoch};
      $('#aiOriginalAudio').src = previewOriginalUrl; $('#aiEnhancedAudio').src = previewEnhancedUrl;
      $('#aiBeforeAfter').classList.remove('hidden'); $('#btnApplyEnhanced').classList.remove('hidden');
      $('#aiResultText').textContent = engineName+': complete. '+reportText+'Listen before applying.';
      progress(100,'Complete'); announce('Audio processing complete. '+reportText+'Preview before applying.');
      notifyComplete('Noise reduction complete','Enhanced audio is ready. Preview before applying.');
    } catch(e) { $('#aiProgressText').textContent = 'Processing stopped: '+e.message; announce('Processing stopped: '+e.message,true);
      if(!/cancelled/i.test(e.message))notifyComplete('Noise reduction stopped','Audio cleanup stopped before finishing. Open the app to try again.'); }
    finally { cleanupBusy = false; $('#btnCloseAI').classList.remove('hidden'); }
  }

  function applyCurrentAIEnhancement() {
    if (!currentAIJob) return;
    if (currentAIJob.epoch !== mediaEpoch) { announce('Project changed. Process this media again.',true); return; }

    if (currentAIJob.type === 'original') {
      // Apply enhanced original audio
      const { enhancedBlob, enhancedUrl, level } = currentAIJob;
      // Store enhanced version
      const wasMuted = originalTrackMuted();
      const currentVolume = originalTrackVolume();
      project.originalAudio.enhanced = true;
      project.originalAudio.volume = currentVolume;
      project.originalAudio.enhancedMuted = wasMuted;
      project.originalAudio.enhancedUsesOriginalVolume = true;
      project.originalAudio.enhancedUsesOriginalFades = true;
      project.originalAudio.enhancedUrl = enhancedUrl;
      project.originalAudio.enhancedBlob = enhancedBlob;
      project.originalAudio.enhancementLevel = level;

      // Create a new audio node for enhanced original
      const enhancedClip = {
        id: 'enhanced_original_' + Date.now(),
        name: 'Processed Original Audio',
        type: 'voiceover',
        file: new File([enhancedBlob], `enhanced_original_${Date.now()}.wav`, {type:'audio/wav'}),
        url: enhancedUrl,
        startTime: 0,
        trimStart: 0,
        trimEnd: 0,
        duration: currentAIJob.enhancedBuffer.duration,
        volume: project.originalAudio.volume,
        muted: false,
        fadeIn: 0,
        fadeOut: 0,
        noiseReduction: 'off',
        trackIndex: 99,
        isEnhancedOriginal: true,
        originalIsMuted: true
      };

      // Mute original video audio and add enhanced as separate track
      project.originalAudio.muted = true;
      for (const c of project.clips.filter(c=>c.isEnhancedOriginal)) {
        const node = audioNodes.get(c.id);
        if (node) { node.element.pause(); node.source.disconnect(); node.gain.disconnect(); audioNodes.delete(c.id); }
      }
      project.clips = project.clips.filter(c=>!c.isEnhancedOriginal);
      project.clips.push(enhancedClip);
      createAudioNodeForClip(enhancedClip);

      pushHistory();
      renderAll();
      $('#aiProcessingDialog').close();
      announce(`${currentAIJob.provider} applied to original audio. The original source is muted to avoid double playback; its volume and mute controls now affect the processed audio. Preview before exporting.`, true);

    } else {
      // Apply enhanced clip
      const clip = project.clips.find(c=>c.id===currentAIJob.clipId);
      if (!clip) return;

      // Keep original for comparison
      if (!clip.originalUrl) {
        clip.originalUrl = clip.url;
        clip.originalFile = clip.file;
      }

      // Replace with enhanced
      if (clip.url && clip.url.startsWith('blob:')) {
        // Don't revoke if it's original backup
        // Keep URLs valid for undo snapshots until this tab closes.
      }

      clip.url = currentAIJob.enhancedUrl;
      clip.file = new File([currentAIJob.enhancedBlob], `${clip.name}_enhanced_${Date.now()}.wav`, {type:'audio/wav'});
      const newDur = currentAIJob.enhancedBuffer && currentAIJob.enhancedBuffer.duration;
      if (Number.isFinite(newDur) && Math.abs(newDur - (clip.duration || 0)) > 0.05) {
        clip.duration = newDur; clip.trimStart = 0; clip.trimEnd = 0;
      }
      clip.enhanced = true;
      clip.enhancementLevel = currentAIJob.level;
      clip.noiseReduction = 'off';

      // Recreate audio node
      const existingNode = audioNodes.get(clip.id);
      if (existingNode) {
        try { existingNode.element.pause(); existingNode.source.disconnect(); existingNode.gain.disconnect(); } catch {}
        audioNodes.delete(clip.id);
      }
      createAudioNodeForClip(clip);

      pushHistory();
      renderAll();
      $('#aiProcessingDialog').close();
      announce(`${currentAIJob.provider} applied to ${clip.name}. Original preserved for comparison; preview before exporting.`, true);
    }

    $('#aiOriginalAudio').pause(); $('#aiEnhancedAudio').pause();
    currentAIJob = null;
  }

  function backendConfig() {
    try {
      const dev = window.VoiceCutConfig?.devOverride?.();
      if (dev) return dev;
      const url = window.VoiceCutConfig?.BACKEND_URL || null;
      return url ? {url, key:''} : null;
    } catch { return null; }
  }
  let cachedCapabilities = null;
  async function getCapabilities() {
    if (cachedCapabilities) return cachedCapabilities;
    let lastError=null;
    for (let attempt=1; attempt<=3; attempt++) {
      try { cachedCapabilities=await requestServer('/capabilities'); return cachedCapabilities; }
      catch(e){ lastError=e; if(attempt<3) await new Promise(r=>setTimeout(r,1000)); }
    }
    throw lastError;
  }
  function userPrefs(){try{return JSON.parse(localStorage.getItem('voicecut_prefs')||'{}');}catch{return{};}}
  // Settings → Default Volume is the level a newly added song, voice-over or
  // sound effect starts at. Full volume when the user never chose one.
  function defaultClipVolume(){const v=Number(userPrefs().defaultVolume);return Number.isFinite(v)?Math.max(0,Math.min(100,Math.round(v))):100;}
  function applyTextSize(size){
    const z = size==='large'?'1.15':size==='extra'?'1.3':'1';
    document.documentElement.style.zoom = z;
    const sel=$('#settingTextSize'); if(sel) sel.value=(size==='large'||size==='extra')?size:'normal';
  }
  function savePrefs(patch){
    // Private mode, blocked cookies and a full quota all make setItem throw.
    // A preference is never worth breaking the editor over.
    try { localStorage.setItem('voicecut_prefs',JSON.stringify({...userPrefs(),...patch})); }
    catch (e) { console.warn('VoiceCut preferences were not saved:', e?.message || e); }
  }
  function loadPrefs(){
    const p=userPrefs();
    if(p.playbackSpeed)$('#settingPlaybackSpeed').value=p.playbackSpeed;
    if(p.exportResolution)$('#settingExportResolution').value=p.exportResolution;
    if(p.captionLanguage!==undefined)$('#settingCaptionLanguage').value=p.captionLanguage;
    if(p.captionPreview!==undefined)$('#settingCaptionPreview').checked=!!p.captionPreview;
    if(p.captionBurn!==undefined)$('#settingCaptionBurn').checked=!!p.captionBurn;
    $('#settingNotifications').checked=p.notifications!==false;
    if(p.captionLanguage!==undefined)$('#captionLanguage').value=p.captionLanguage;
    if(p.defaultVolume!==undefined){$('#settingDefaultVolume').value=p.defaultVolume;$('#settingDefaultVolumeVal').textContent=p.defaultVolume+'%';}
    if(p.ducking!==undefined)$('#settingEnableDucking').checked=!!p.ducking;
    if(p.skipAmount!==undefined)$('#settingDefaultSkip').value=String(p.skipAmount);
    if(p.noiseLeft!==undefined)$('#noiseLeftSlider').value=p.noiseLeft;
    if(p.speechBoost!==undefined)$('#speechBoostSlider').value=p.speechBoost;
    $('#noiseLeftValue').textContent=$('#noiseLeftSlider').value+'%';
    $('#speechBoostValue').textContent=$('#speechBoostSlider').value+'%';
    if(p.textSize)applyTextSize(p.textSize);
  }
  // Completion notifications default to on: an export that finishes while the
  // user is in another app is useless if nothing tells them. The setting stays
  // available, and permission is only requested when a long job starts.
  // Android only keeps a WebView working while the app holds a foreground
  // service. Without one the system may freeze the page as soon as another app
  // is in front, which is exactly when an export used to lose its sound and its
  // progress. The service is started from the Export button's own tap (so
  // Android's background-start rules are met), holds a partial wake lock, and
  // shows a quiet ongoing notification that never interrupts TalkBack.
  function exportServiceCall(name){
    try{
      if(window.flutter_inappwebview&&window.flutter_inappwebview.callHandler){
        // The bridge's existence is not proof that Android started the
        // service: the native handler returns false on a denied start.
        const pending=window.flutter_inappwebview.callHandler(name);
        return new Promise(resolve=>{
          const timer=setTimeout(()=>resolve(false),5000);
          Promise.resolve(pending).then(value=>{clearTimeout(timer);resolve(value===true);},()=>{clearTimeout(timer);resolve(false);});
        });
      }
    }catch(e){console.warn('Export background service call failed:',e);}
    return Promise.resolve(false);
  }
  let exportServiceTicket = 0;
  function startExportBackgroundJob(){
    const ticket=++exportServiceTicket;
    const started=exportServiceCall('exportServiceStart');
    started.then(ok=>{
      if(ticket!==exportServiceTicket || !isExporting || exportCancelled || ok) return;
      announce('Background export service is unavailable. Keep this app open until export finishes.', true);
    });
    return started;
  }
  function stopExportBackgroundJob(){exportServiceTicket++; return exportServiceCall('exportServiceStop');}
  // Lifecycle counts make a bug report say whether the export spent time away
  // from the screen, which is the first thing that matters when sound misbehaves.
  function noteExportLifecycle(){
    try{
      if(!isExporting)return;
      // Keep the export's visible clock honest: hidden time froze this page,
      // so it must not count against any export deadline, or leaving the app
      // mid-export ends in a cancellation on return. Coming back kicks the
      // pump at once instead of waiting for a throttled background timer.
      if(document.hidden){ if(!exportHiddenSince) exportHiddenSince = performance.now(); }
      else {
        if(exportHiddenSince){ exportHiddenMs += performance.now() - exportHiddenSince; exportHiddenSince = 0; }
        if(exportFrameKick) exportFrameKick();
      }
      const debug=window.VoiceCutDebug=window.VoiceCutDebug||{};
      const snap=debug.lastExport||(debug.lastExport={});
      const life=(snap.diag&&snap.diag.lifecycle)||(snap.lifecycle=snap.lifecycle||{hidden:0,visible:0});
      if(document.hidden)life.hidden++;else life.visible++;
      console.log('[VoiceCut export lifecycle] '+(document.hidden?'background':'foreground')+' hidden='+life.hidden+' visible='+life.visible);
    }catch(e){console.warn('Export lifecycle note failed:',e);}
  }
  document.addEventListener('visibilitychange', noteExportLifecycle);
  document.addEventListener('visibilitychange', () => { if (document.hidden && !isExporting) flushSaveNow(false, { quietStatus: true }); });
  window.addEventListener('pagehide', () => { if (!isExporting) flushSaveNow(false, { quietStatus: true }); });
  window.addEventListener('beforeunload', () => { if (!isExporting) flushSaveNow(false, { quietStatus: true }); });
  function notificationsEnabled(){return userPrefs().notifications!==false;}
  let exportNotifyPermissionAsked=false;
  async function ensureExportNotifications(){
    if(exportNotifyPermissionAsked)return;
    exportNotifyPermissionAsked=true;
    if(!notificationsEnabled())return;
    try{
      if(window.flutter_inappwebview&&window.flutter_inappwebview.callHandler){await window.flutter_inappwebview.callHandler('requestNotificationPermission');}
      else if('Notification' in window&&Notification.permission==='default'){await Notification.requestPermission();}
    }catch(e){}
  }
  function notifyComplete(title,body){
    try{
      if(!notificationsEnabled())return false;
      // A finished job is worth telling the user about even if the page still
      // thinks it is visible; some WebViews never report a hidden page, and
      // then the notification the user relied on silently never came.

      if(window.flutter_inappwebview&&window.flutter_inappwebview.callHandler){window.flutter_inappwebview.callHandler('showNotification',String(title),String(body));return true;}
      if('Notification' in window&&Notification.permission==='granted'){new Notification(String(title),{body:String(body)});return true;}
    }catch(e){console.warn('Completion notification failed:',e);}
    return false;
  }
  if(typeof window!=='undefined')window.VoiceCutNotify={notifyComplete,notificationsEnabled};
  // ---- App version and update check (Settings) ----
  let publishedVersion=null;
  async function loadAppVersion(){
    const el=$('#appVersion'); if(!el)return;
    try{
      if(window.flutter_inappwebview&&window.flutter_inappwebview.callHandler){
        const native=await window.flutter_inappwebview.callHandler('appVersion');
        if(typeof native==='string'&&native.trim())el.textContent=native.trim();
      }
    }catch(e){}
    try{
      const res=await fetch(new URL('version.json',document.baseURI),{cache:'no-store'});
      if(res.ok){publishedVersion=await res.json();if(el.textContent==='checking…')el.textContent=String(publishedVersion.version_name||'')+' (build '+String(publishedVersion.version_code||'')+')';}
    }catch(e){if(el.textContent==='checking…')el.textContent='not available offline';}
  }
  async function checkForUpdates(){
    const status=$('#updateStatus');
    const say=(text,urgent)=>{if(status)status.textContent=text;announce(text,!!urgent);};
    say('Checking for updates.');
    if(window.flutter_inappwebview&&window.flutter_inappwebview.callHandler){
      try{
        const result=await window.flutter_inappwebview.callHandler('checkForUpdates');
        if(typeof result==='string'&&result.trim()){say(result.trim(),true);return;}
      }catch(e){}
    }
    try{
      const res=await fetch(new URL('version.json',document.baseURI),{cache:'no-store'});
      if(!res.ok)throw new Error('no manifest');
      publishedVersion=await res.json();
      say('The newest published version is '+String(publishedVersion.version_name||'')+' (build '+String(publishedVersion.version_code||'')+').');
    }catch(e){say('Could not check for updates. Check your internet connection, then try again.',true);}
  }
  function applyPrefsToProject(isNew){
    const p=userPrefs();
    if(isNew){
      if(p.playbackSpeed)project.playbackSpeed=Number(p.playbackSpeed);
      if(p.exportResolution)project.resolution=p.exportResolution;
      captionDefaults();
      if(p.captionPreview!==undefined)project.captionSettings.preview=!!p.captionPreview;
      if(p.captionBurn!==undefined)project.captionSettings.burnIn=!!p.captionBurn;
      // 2.42: the Settings switches now really reach the new project.
      if(Number.isFinite(Number(p.skipAmount)))project.skipAmount=Number(p.skipAmount);
      if(p.ducking!==undefined)project.ducking.enabled=!!p.ducking;
    }
    if(p.captionLanguage!==undefined)$('#captionLanguage').value=p.captionLanguage;
  }
  // Shrink any source to 16 kHz mono WAV so caption uploads stay tiny on
  // slow networks. Optional [start,end] slice (seconds) for trimmed clips.
  async function shrinkAudioFile(file, start=0, end=Infinity, targetSr=16000) {
    const decoded = await decodeAudioFile(file);
    const sr = decoded.sampleRate;
    const s0 = Math.max(0, Math.floor(start*sr));
    const s1 = Math.min(decoded.length, Math.ceil(Math.min(end, decoded.duration)*sr));
    if (s1-s0 < sr*0.2) throw new Error('Caption audio too short.');
    const mono = new AudioBuffer({numberOfChannels:1, length:s1-s0, sampleRate:sr});
    const out = mono.getChannelData(0), chs = [];
    for (let c=0;c<decoded.numberOfChannels;c++) chs.push(decoded.getChannelData(c));
    for (let i=0;i<s1-s0;i++){ let v=0; for (const d of chs) v+=d[s0+i]; out[i]=v/chs.length; }
    const offline = new OfflineAudioContext(1, Math.max(1, Math.ceil((s1-s0)/sr*targetSr)), targetSr);
    const srcNode = offline.createBufferSource(); srcNode.buffer=mono; srcNode.connect(offline.destination); srcNode.start(0);
    const rendered = await offline.startRendering();
    return new File([audioBufferToWavBlob(rendered)], 'voicecut-caption-audio.wav', {type:'audio/wav'});
  }
  // Same guards as requestServer, but XMLHttpRequest so uploads report real
  // progress and stay cancellable through currentRequest.
  async function requestServerUpload(endpoint, file, options={}) {
    const backend=backendConfig();
    if(!backend)throw new Error('SERVICE_UNAVAILABLE');
    const {cloud=false,consent='Upload this file for AI processing? Maximum 10 minutes and 100 MB. Temporary copies expire within 15 minutes.',onProgress=null,signal}=options;
    signal?.throwIfAborted();
    if(currentRequest)throw new Error('Another server request is running. Wait or cancel it first.');
    if(file?.size>100*1024*1024)throw new Error('Use a file smaller than 100 MB.');
    if(file&&!confirm(consent))throw new Error('Upload cancelled.');
    return await new Promise((resolve,reject)=>{
      const xhr=new XMLHttpRequest();
      currentRequest={abort:()=>xhr.abort()};
      let settled=false;
      const abort=()=>xhr.abort();
      const finish=(fn,val)=>{ if(settled)return; settled=true; signal?.removeEventListener('abort',abort); currentRequest=null; fn(val); };
      xhr.open('POST', String(new URL(endpoint,backend.url)));
      if(backend.key)xhr.setRequestHeader('Authorization','Bearer '+backend.key);
      if(cloud)xhr.setRequestHeader('X-Upload-Consent','yes');
      xhr.timeout=14*60*1000;
      xhr.upload.onprogress=(e)=>{ if(e.lengthComputable&&typeof onProgress==='function')onProgress(Math.round(e.loaded/e.total*100)); };
      xhr.responseType='arraybuffer';
      xhr.onload=()=>{
        if(xhr.status<200||xhr.status>=300){finish(reject,new Error('SERVICE_UNAVAILABLE'));return;}
        lastResponseHeaders={get:(n)=>xhr.getResponseHeader(n)};
        const ct=xhr.getResponseHeader('content-type')||'';
        const bytes=xhr.response;
        if(ct.includes('application/json')){
          try{finish(resolve,JSON.parse(new TextDecoder().decode(bytes)));}catch(e){finish(reject,new Error('SERVICE_UNAVAILABLE'));}
        }else finish(resolve,new Blob([bytes],{type:ct||'application/octet-stream'}));
      };
      xhr.onerror=()=>{console.warn('VoiceCut service upload failed:',endpoint);finish(reject,new Error('SERVICE_UNAVAILABLE'));};
      xhr.onabort=()=>finish(reject,new Error('Request cancelled or timed out. Your original media is unchanged.'));
      xhr.ontimeout=()=>finish(reject,new Error('Request cancelled or timed out. Your original media is unchanged.'));
      const body=new FormData(); body.append('file',file);
      signal?.addEventListener('abort',abort,{once:true});
      try { xhr.send(body); } catch (error) { finish(reject,error); }
    });
  }
  async function requestServer(endpoint,file=null,options={}) {
    const backend=backendConfig();
    if(!backend)throw new Error('SERVICE_UNAVAILABLE');
    const {cloud=false,consent='Upload this file for AI processing? Maximum 10 minutes and 100 MB. Temporary copies expire within 15 minutes.'}=options;
    if(currentRequest)throw new Error('Another server request is running. Wait or cancel it first.');
    if(file?.size>100*1024*1024)throw new Error('Use a file smaller than 100 MB.');
    if(file&&!confirm(consent))throw new Error('Upload cancelled.');
    const controller=new AbortController();currentRequest=controller;
    const timer=setTimeout(()=>controller.abort(),file?14*60*1000:60000);
    if(captionRequestBusy)$('#captionStatus').textContent='Generating captions… You can cancel.';
    try{
      const body=file?new FormData():undefined;if(file)body.append('file',file);
      const headers={...(backend.key?{Authorization:'Bearer '+backend.key}:{}),...(cloud?{'X-Upload-Consent':'yes'}:{})};
      const response=await fetch(new URL(endpoint,backend.url),{method:file?'POST':'GET',body,signal:controller.signal,headers});
      lastResponseHeaders=response.headers;
      if(!response.ok)throw new Error('SERVICE_UNAVAILABLE');
      return response.headers.get('content-type')?.includes('application/json')?await response.json():await response.blob();
    }catch(e){
      if(controller.signal.aborted)throw new Error('Request cancelled or timed out. Your original media is unchanged.');
      if(e.message==='SERVICE_UNAVAILABLE'||e instanceof TypeError){console.warn('VoiceCut service request failed:',endpoint,e);throw new Error('SERVICE_UNAVAILABLE');}
      throw e;
    }finally{clearTimeout(timer);currentRequest=null;}
  }
  async function requestServerJson(endpoint, payload, {timeoutMs=180000, uploadConsent=false, signal=null}={}) {
    const backend = backendConfig();
    if (!backend) throw new Error('SERVICE_UNAVAILABLE');
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = {
        'Content-Type': 'application/json',
        ...(backend.key ? { Authorization: 'Bearer ' + backend.key } : {}),
        ...(uploadConsent ? { 'X-Upload-Consent': 'yes' } : {}),
      };
      const response = await fetch(new URL(endpoint, backend.url), {
        method: 'POST',
        headers,
        body: JSON.stringify(payload || {}),
        signal: controller.signal,
      });
      lastResponseHeaders = response.headers;
      if (!response.ok) {
        let detail = '', code = '';
        try { const j = await response.json(); detail = j?.error || ''; code = j?.code || ''; } catch {}
        const err = new Error(detail || 'SERVICE_UNAVAILABLE');
        err.status = response.status;
        err.code = code;
        throw err;
      }
      return response.headers.get('content-type')?.includes('application/json') ? await response.json() : await response.blob();
    } catch (e) {
      if (signal?.aborted) { const err = new Error('Cancelled.'); err.name = 'AbortError'; throw err; }
      if (controller.signal.aborted) throw new Error('Request timed out. Please try again.');
      if (e instanceof TypeError) throw new Error('SERVICE_UNAVAILABLE');
      throw e;
    } finally { clearTimeout(timer); if (signal) signal.removeEventListener('abort', onExternalAbort); }
  }

  function loadImageElementFromBlob(blob) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not decode image.')); };
      img.src = url;
    });
  }

  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result));
      r.onerror = () => reject(new Error('Could not read selected image.'));
      r.readAsDataURL(file);
    });
  }

  async function fetchAiImageElement(prompt, aspectRatio, preset, model='auto') {
    // 1. Try VoiceCut backend (/api/generate-image -> Cloudflare FLUX / HF ZeroGPU / Z-Image / Qwen-Image / Pollinations)
    try {
      const blob = await requestServerJson('/api/generate-image', { prompt, aspectRatio, preset, model }, { timeoutMs: 120000 });
      if (blob instanceof Blob && blob.size > 100) return await loadImageElementFromBlob(blob);
    } catch (e) {
      if (model && model !== 'auto' && model !== 'pollinations') throw e;
      console.warn('Image generation fallback:', e.message);
    }
    // 2. Direct keyless Pollinations browser fallback so static preview also works
    const dims = VoiceCutStudio.dimensionsForAspect(aspectRatio, 768);
    const full = VoiceCutStudio.buildImagePrompt(prompt, preset);
    const seed = Math.floor(Math.random() * 1000000);
    const resp = await fetch(`https://image.pollinations.ai/prompt/${encodeURIComponent(full)}?width=${dims.width}&height=${dims.height}&seed=${seed}`);
    if (!resp.ok) throw new Error('Free image service is busy right now. Please try again in a moment.');
    const blob = await resp.blob();
    return loadImageElementFromBlob(blob);
  }

  async function synthesizeNarrationBuffer(text, language, gender, model='auto') {
    const clean = String(text || '').trim();
    if (!clean || language === 'none') return null;
    const blob = await requestServerJson('/api/tts', { text: clean, language, gender, model }, { timeoutMs: 90000 });
    if (!(blob instanceof Blob) || blob.size < 100) throw new Error('Could not synthesize voice narration.');
    const decoded = await decodeAudioFile(blob);
    return { blob, buffer: decoded };
  }

  let studioModelsSynced = false;
  async function syncStudioModelLists() {
    if (studioModelsSynced) return;
    try {
      const caps = await getCapabilities();
      const models = caps?.models;
      if (!models) return;
      studioModelsSynced = true;
      const fillSelect = (sel, items) => {
        const el = $(sel);
        if (!el || !Array.isArray(items) || !items.length) return;
        const prev = el.value;
        el.innerHTML = '';
        for (const item of items) {
          const opt = document.createElement('option');
          opt.value = item.id;
          opt.textContent = item.label;
          el.appendChild(opt);
        }
        if ([...el.options].some(o => o.value === prev)) el.value = prev;
      };
      fillSelect('#genVideoModel', models.video);
      fillSelect('#studioVideoModel', models.video);
      const gemini = models.tts?.find(m => m.id === 'gemini-tts');
      if (gemini && $('#studioTtsModel')) {
        fillSelect('#studioTtsModel', [gemini, {id:'auto', label:'Automatic'}]);
        $('#studioTtsModel').value = gemini.id;
      }
      fillSelect('#extendVideoModel', models.video);
      fillSelect('#genImageModel', models.image);
      fillSelect('#genVideoTtsModel', models.tts);
      fillSelect('#aiVoModel', models.tts);
      fillSelect('#genVideoSfxModel', models.sfx);
      fillSelect('#aiSfxModel', models.sfx);
      fillSelect('#genVideoMusicModel', models.music);
      fillSelect('#aiMusicModel', models.music);
    } catch {}
  }

  async function deliverFileToUser(blob, filename, ext, statusEl, label) {
    if (window.flutter_inappwebview) {
      const how = await sendFileToApp(blob, ext, 'save', statusEl);
      const msg = how === 'saved' ? `${label} saved to your device.` : `${label} ready in share sheet.`;
      if (statusEl) statusEl.textContent = msg;
      announce(msg);
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    const msg = `${label} downloaded (${filename}).`;
    if (statusEl) statusEl.textContent = msg;
    announce(msg);
  }

  function closeHomeStudioPanels() {
    if (homeMic?.state === 'recording') homeMic.stop();
    if (!mergeRunning) $('#mergePanel')?.classList.add('hidden');
    for (const id of ['#imageEditPanel', '#audioToVideoPanel', '#videoToAudioPanel', '#generateVideoPanel', '#generateImagePanel']) {
      $(id)?.classList.add('hidden');
    }
  }

  function openHomeStudioPanel(panelSelector, headingSelector) {
    closeHomeStudioPanels();
    const panel = $(panelSelector);
    if (!panel) return;
    panel.classList.remove('hidden');
    $(headingSelector)?.focus();
    syncStudioModelLists();
  }

  let lastGeneratedPngBlob = null;

  let homeMic = null, homeMicPending = false, homeRecording = null, homeRecordingUrl = '', homeAudioBusy = false;

  function setHomeTools(kind) {
    if (homeAudioBusy) { announce('Wait for the audio render to finish.', true); return; }
    closeHomeStudioPanels();
    for (const group of ['Audio', 'Video', 'Image']) {
      const open = group === kind;
      $(`#home${group}Tools`).setAttribute('aria-expanded', String(open));
      $(`#home${group}Actions`).classList.toggle('hidden', !open);
    }
  }

  async function toggleHomeRecording() {
    if (homeMic?.state === 'recording') { homeMic.stop(); return; }
    if (homeMicPending || homeMic || homeAudioBusy) return;
    const status = $('#a2vStatus'), button = $('#a2vRecord');
    const stopTracks = stream => stream?.getTracks().forEach(track => track.stop());
    let stream;
    homeMicPending = true;
    button.disabled = true;
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) throw new Error('Microphone recording is unavailable in this browser. You can still open an audio file.');
      stream = await navigator.mediaDevices.getUserMedia({audio:true});
      if ($('#audioToVideoPanel').classList.contains('hidden') || $('#homeScreen').classList.contains('hidden')) { stopTracks(stream); return; }
      const recorder = new MediaRecorder(stream), chunks = [];
      let failed = false;
      homeMic = recorder;
      recorder.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
      recorder.onerror = () => { failed = true; stopTracks(stream); homeMic = null; button.textContent = 'Record Audio'; status.textContent = 'Recording failed. Try again or choose a file.'; };
      recorder.onstop = () => {
        stopTracks(stream);
        homeMic = null;
        button.textContent = 'Record Audio';
        if (failed || !chunks.length) return;
        homeRecording = new File(chunks, 'voice-recording', {type:recorder.mimeType || chunks[0].type});
        const preview = $('#a2vRecordingPreview');
        if (homeRecordingUrl) URL.revokeObjectURL(homeRecordingUrl);
        homeRecordingUrl = URL.createObjectURL(homeRecording);
        preview.src = homeRecordingUrl;
        preview.classList.remove('hidden');
        $('#a2vAudioInput').value = '';
        status.textContent = 'Recording ready. Play it, edit it, or convert it to video.';
      };
      recorder.start(500);
      button.textContent = 'Stop Recording';
      status.textContent = 'Recording microphone…';
    } catch (e) {
      stopTracks(stream); homeMic = null;
      status.textContent = 'Could not record: ' + e.message;
    } finally { homeMicPending = false; button.disabled = false; }
  }

  async function inspectHomeAudio(transcribe) {
    if (homeAudioBusy || homeMic || homeMicPending) return;
    const status = $('#a2vStatus');
    const file = $('#a2vAudioInput').files[0] || homeRecording;
    if (!file) { status.textContent='Record or select audio first.'; return; }
    homeAudioBusy=true;
    try {
      const buf=await decodeAudioFile(file);
      if (buf.duration>600) throw new Error('Select audio up to 10 minutes long.');
      if (transcribe) {
        status.textContent='Preparing speech transcription…';
        const source=new File([audioBufferToWavBlob(buf)],'speech.wav',{type:'audio/wav'});
        if (source.size>100*1024*1024) throw new Error('Select a shorter recording (the decoded audio exceeds 100 MB).');
        const result=await requestServerUpload('/api/captions?language=auto',source,{cloud:true,consent:'Send your audio to the online transcription service to create a timestamped transcript?'});
        const cues=VoiceCutCaptions.validate(result.cues,buf.duration);
        const field=$('#a2vTranscript');
        field.value=cues.map(c=>`${c.start.toFixed(2)}–${c.end.toFixed(2)} seconds: ${c.text}`).join('\n');
        for (const el of [field,$('#a2vTranscriptLabel')]) el.classList.toggle('hidden',!cues.length);
        status.textContent=cues.length?'Transcript ready. Use the timestamps to choose a trim range.':'No speech was recognized.';
      } else {
        let peak=0,sum=0,n=0;
        for (let c=0;c<buf.numberOfChannels;c++) for(const x of buf.getChannelData(c)) {peak=Math.max(peak,Math.abs(x));sum+=x*x;n++;}
        const rms=Math.sqrt(sum/Math.max(1,n));
        const db=x=>x>0?`${(20*Math.log10(x)).toFixed(1)} dBFS`:'silence';
        const advice=peak>=0.999?'Peaks reach full scale. Check the original for clipping; lowering volume will not repair it.':peak<0.25&&peak>0?'This recording is quiet. Try Normalize voice peak.':'If background noise masks words, try Speech clarity and listen before exporting.';
        status.textContent=`${buf.duration.toFixed(2)} seconds. Peak ${db(peak)}. Average RMS ${db(rms)}. ${advice}`;
      }
    } catch (e) { status.textContent=e.message==='SERVICE_UNAVAILABLE'?'Transcription is unavailable right now. Audio level analysis still works locally.':e.message; }
    finally { homeAudioBusy=false; }
  }

  function applyHomeImageInstructions() {
    const status=$('#imageEditStatus');
    const actions=$('#imageEditInstructions').value.toLowerCase().split(/\s*(?:,|;|\band\b)\s*/).map(x=>x.trim()).filter(Boolean);
    if (!actions.length) { status.textContent='Enter an instruction, for example: rotate 90, square, brighten.'; return; }
    const map={square:['Crop','1'],landscape:['Crop','1.7777778'],portrait:['Crop','0.5625'],brighten:['Brightness',120],darken:['Brightness',80],grayscale:['Saturation',0],monochrome:['Saturation',0],'increase contrast':['Contrast',120],'flip horizontally':['Flip',true]};
    const edits=[];
    for (const action of actions) {
      const rotate=action.match(/^rotate (0|90|180|270)(?: degrees)?$/);
      const resize=action.match(/^resize(?: to)? (\d{1,4})(?: ?px)?$/);
      const edit=rotate?['Rotation',rotate[1]]:resize&&+resize[1]>=1&&+resize[1]<=4096?['Width',resize[1]]:Object.hasOwn(map,action)?map[action]:null;
      if (!edit) { status.textContent=`“${action}” is not supported. No adjustments were changed.`; return; }
      edits.push(edit);
    }
    for (const [key,value] of edits) {
      const field=$('#imageEdit'+key);
      if (key==='Flip') field.checked=value; else field.value=value;
    }
    status.textContent=`Set ${actions.join(', ')}. Download Edited PNG to render the result.`;
  }

  async function prepareHomeAudio(file, status) {
    let buf = await decodeAudioFile(file);
    if (buf.duration > 600) throw new Error('This tool supports up to 10 minutes. Select a shorter recording.');
    const startSeconds=Number($('#a2vTrimFrom').value);
    const endSeconds=$('#a2vTrimTo').value===''?buf.duration:Number($('#a2vTrimTo').value);
    if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds) || startSeconds<0 || endSeconds<=startSeconds || endSeconds>buf.duration+0.005) throw new Error('Choose a valid keep range inside the recording.');
    const startFrame=Math.round(startSeconds*buf.sampleRate),endFrame=Math.min(buf.length,Math.round(endSeconds*buf.sampleRate));
    if (endFrame<=startFrame) throw new Error('Choose a longer keep range.');
    if (startFrame || endFrame<buf.length) {
      const cut=new AudioBuffer({numberOfChannels:buf.numberOfChannels,length:endFrame-startFrame,sampleRate:buf.sampleRate});
      for(let i=0;i<buf.numberOfChannels;i++) cut.copyToChannel(buf.getChannelData(i).subarray(startFrame,endFrame),i);
      buf=cut;
    }
    const mode = $('#a2vEffect').value;
    const musicFile = $('#a2vMusic').files[0];
    const musicGain = Math.max(0, Math.min(1, Number($('#a2vMusicVolume').value) / 100));
    if (mode === 'clarity') {
      status.textContent = 'Improving speech clarity…';
      const engine = window.VoiceCutDialogueCleanup;
      buf = (await engine.processBuffer(buf, engine.CLEAR_FOREGROUND_PRESET, null,
        (ch,len,sr) => new AudioBuffer({numberOfChannels:ch,length:len,sampleRate:sr}))).buffer;
    } else if (mode === 'isolate') {
      status.textContent = 'Preparing voice separation…';
      const wav = new File([audioBufferToWavBlob(buf)], 'voice-source.wav', {type:'audio/wav'});
      const blob = await requestServerUpload('/api/isolate?mode=separate', wav, {
        cloud:true, consent:'Send this audio to online voice separation? For on-device processing select Speech clarity instead.',
      });
      buf = await decodeAudioFile(blob);
    }
    if ($('#a2vTrimSilence').checked) {
      const source = Array.from({length:buf.numberOfChannels}, (_,i)=>buf.getChannelData(i));
      const windowSize = Math.max(1, Math.round(buf.sampleRate * 0.02));
      let first = -1, last = 0;
      for (let i=0;i<buf.length;i+=windowSize) {
        const end = Math.min(buf.length,i+windowSize);
        if (source.some(ch => {
          let sum=0;
          for (let j=i;j<end;j++) sum+=ch[j]*ch[j];
          return sum/(end-i)>0.000025;
        })) { if (first<0) first=i; last=end; }
      }
      if (first>=0) {
        const pad = Math.round(buf.sampleRate * 0.1);
        const start = Math.max(0,first-pad), end = Math.min(buf.length,last+pad);
        const trimmed = new AudioBuffer({numberOfChannels:buf.numberOfChannels,length:end-start,sampleRate:buf.sampleRate});
        source.forEach((ch,i)=>trimmed.copyToChannel(ch.subarray(start,end),i));
        buf=trimmed;
      }
    }
    const fadeFrames=id=>Math.min(buf.length,Math.round(Math.max(0,Math.min(30,Number($(id).value)||0))*buf.sampleRate));
    const fadeIn=fadeFrames('#a2vFadeIn'),fadeOut=fadeFrames('#a2vFadeOut');
    const normalize=$('#a2vNormalize').checked;
    let voicePeak=0;
    for(let c=0;c<buf.numberOfChannels;c++) {
      const samples=buf.getChannelData(c);
      if (fadeIn || fadeOut) for(let i=0;i<samples.length;i++) samples[i]*=Math.min(1,fadeIn?i/fadeIn:1,fadeOut?(samples.length-1-i)/fadeOut:1);
      if (normalize) for(const x of samples) voicePeak=Math.max(voicePeak,Math.abs(x));
    }
    if (normalize && voicePeak>0.001) {
      const gain=Math.min(8,0.89/voicePeak);
      for(let c=0;c<buf.numberOfChannels;c++) {
        const samples=buf.getChannelData(c);
        for(let i=0;i<samples.length;i++) samples[i]*=gain;
      }
    }
    if (mode !== 'echo' && !(musicFile && musicGain > 0)) return buf;
    const music = musicFile && musicGain > 0 ? await decodeAudioFile(musicFile) : null;
    const context = new OfflineAudioContext(Math.min(2, Math.max(buf.numberOfChannels,music?.numberOfChannels || 1)), buf.length, buf.sampleRate);
    const bus = context.createGain();
    bus.connect(context.destination);
    const voice = context.createBufferSource(); voice.buffer = buf; voice.connect(bus); voice.start();
    if (mode === 'echo') {
      const delay = context.createDelay(), wet = context.createGain();
      delay.delayTime.value = 0.12; wet.gain.value = 0.18;
      voice.connect(delay).connect(wet).connect(bus);
    }
    if (music) {
      const track = context.createBufferSource(), gain = context.createGain();
      gain.gain.value = musicGain; track.buffer = music; track.loop = true;
      track.connect(gain).connect(bus); track.start();
    }
    const mixed = await context.startRendering();
    const channels = Array.from({length:mixed.numberOfChannels},(_,i)=>mixed.getChannelData(i));
    let peak=0;
    for (const ch of channels) for (const x of ch) peak=Math.max(peak,Math.abs(x));
    if (peak>0.98) for (const ch of channels) for (let i=0;i<ch.length;i++) ch[i]*=0.98/peak;
    return mixed;
  }

  async function saveEditedHomeImage() {
    const status = $('#imageEditStatus');
    try {
      const file = $('#imageEditInput').files[0];
      if (!file) throw new Error('Select an image first.');
      const img = await loadImageElementFromBlob(file);
      const angle = Number($('#imageEditRotation').value), sideways = angle % 180 !== 0;
      const w = sideways ? img.naturalHeight : img.naturalWidth, h = sideways ? img.naturalWidth : img.naturalHeight;
      const ratio = Number($('#imageEditCrop').value) || w/h;
      const cropW = Math.min(w,h*ratio), cropH = Math.min(h,w/ratio);
      const maxWidth = Math.max(1,Math.min(4096,Number($('#imageEditWidth').value)||2048));
      const scale = Math.min(1,maxWidth/cropW,4096/cropH);
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1,Math.round(cropW*scale)); canvas.height = Math.max(1,Math.round(cropH*scale));
      const ctx = canvas.getContext('2d');
      const pct=(key,min)=>Math.max(min,Math.min(200,Number($('#imageEdit'+key).value)));
      ctx.filter=`brightness(${pct('Brightness',25)}%) contrast(${pct('Contrast',25)}%) saturate(${pct('Saturation',0)}%)`;
      ctx.translate(canvas.width/2,canvas.height/2); ctx.scale($('#imageEditFlip').checked?-scale:scale,scale); ctx.rotate(angle*Math.PI/180);
      ctx.drawImage(img,-img.naturalWidth/2,-img.naturalHeight/2);
      const blob = await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
      if (!blob) throw new Error('The browser could not encode this image.');
      await deliverFileToUser(blob,file.name.replace(/\.[^.]+$/,'')+'-edited.png','png',status,'Edited PNG');
    } catch (e) { status.textContent = e.message; }
  }

  async function runAudioToVideoFlow(downloadOnly = false) {
    if (homeAudioBusy || homeMic || homeMicPending) { announce('Finish recording or processing first.', true); return; }
    const statusEl = $('#a2vStatus');
    const prog = $('#a2vProgress');
    const audioFile = $('#a2vAudioInput')?.files?.[0] || homeRecording;
    if (!audioFile) { const m = 'Select an audio file first.'; statusEl.textContent = m; announce(m, true); return; }
    const imgFile = $('#a2vImageInput')?.files?.[0] || null;
    const aspectRatio = $('#a2vAspect')?.value || '16:9';
    const title = ($('#a2vTitle')?.value || '').trim();
    homeAudioBusy = true;
    const buttons = ['#btnRunAudioToVideo','#btnSaveEditedAudio','#a2vRecord','#btnCloseAudioToVideo'].map($);
    buttons.forEach(button => button.disabled = true);
    try {
      prog.style.display = 'block'; prog.value = 5;
      statusEl.textContent = 'Reading audio…'; announce('Creating video from audio.');
      const audioBuf = await prepareHomeAudio(audioFile,statusEl);
      if (downloadOnly) {
        await deliverFileToUser(audioBufferToWavBlob(audioBuf), 'edited-audio.wav', 'wav', statusEl, 'Edited WAV');
        return;
      }
      const images = [];
      if (imgFile) images.push(await loadImageElementFromBlob(imgFile));
      statusEl.textContent = 'Rendering MP4 video…';
      const videoBlob = await VoiceCutStudio.renderAudioVisualizerVideo({
        aspectRatio,
        durationSec: audioBuf.duration,
        images,
        audioBuffer: audioBuf,
        offlineOnly: true,
        title,
        motion: images.length ? 'zoomIn' : 'still',
        showWaveform: true,
        onProgress: (p) => { prog.value = 40 + Math.round(p * 0.6); },
      });
      const ext = (videoBlob.type || '').includes('mp4') ? 'mp4' : 'webm';
      const base = audioFile.name.replace(/\.[^.]+$/, '') || 'audio-video';
      const outFile = new File([videoBlob], `${base}-video.${ext}`, { type: videoBlob.type || 'video/mp4' });
      closeHomeStudioPanels();
      loadVideoFile(outFile);
      announce('Audio converted to video and opened in the editor. You can now generate captions, add music, or export.');
    } catch (e) {
      const m = 'Could not process audio: ' + e.message;
      statusEl.textContent = m; announce(m, true);
    } finally { prog.style.display = 'none'; homeAudioBusy = false; buttons.forEach(button => button.disabled = false); }
  }

  async function extractAudioFromVideoBlob(videoFile, cleanVoice, statusEl) {
    if (!videoFile) { const m = 'Select a video file first.'; if (statusEl) statusEl.textContent = m; announce(m, true); return; }
    try {
      if (statusEl) statusEl.textContent = 'Extracting audio from video…';
      announce('Extracting audio from video.');
      let audioBuf = await decodeAudioFile(videoFile);
      if (cleanVoice) {
        if (statusEl) statusEl.textContent = 'Cleaning background noise…';
        audioBuf = await processLongAudioWithAI(audioBuf, 'voicefocus', () => {});
      }
      const wavBlob = audioBufferToWavBlob(audioBuf);
      const base = (videoFile.name || 'video').replace(/\.[^.]+$/, '');
      await deliverFileToUser(wavBlob, `${base}-audio.wav`, 'wav', statusEl, 'Extracted WAV audio');
    } catch (e) {
      const m = 'Could not extract audio from this video: ' + e.message;
      if (statusEl) statusEl.textContent = m;
      announce(m, true);
    }
  }

  // =========================================================================
  // AI VIDEO CREATION STUDIO WORKSPACE (Unified Prompt, Multi-Scene, Accessible)
  // =========================================================================
  const STUDIO_STAGES = [
    { key: 'planning', label: 'Planning Video Scenes' },
    { key: 'visuals', label: 'Generating AI Visuals' },
    { key: 'narration', label: 'Generating Voice Narration', conditional: 'narrationRequested' },
    { key: 'music', label: 'Generating Background Music', conditional: 'musicRequested' },
    { key: 'sfx', label: 'Creating Sound Effects', conditional: 'sfxRequested' },
    { key: 'syncing', label: 'Synchronizing Audio and Video' },
    { key: 'assembling', label: 'Assembling Final Video' },
    { key: 'exporting', label: 'Preparing Download' },
  ];

  const studioState = {
    mode: 'text-to-video', // 'text-to-video' | 'image-to-video'
    imageFile: null,
    imageDataUrl: null,
    imagePreviewUrl: null,
    busy: false,
    activeJobId: null,
    lastFailedJobId: null,
    localSceneCache: new Map(),
    pollAbort: null,
    lastAnnouncedStage: '',
    completed: null, // { jobId, videoBlob, videoUrl, narrationBlob, narrationUrl, musicBlob, sfxBlob, analysis, scenes, durationSec, prompt, aspectRatio }
  };

  function setStudioCreationMode(mode, quiet = false) {
    studioState.mode = mode === 'image-to-video' ? 'image-to-video' : 'text-to-video';
    const isImage = studioState.mode === 'image-to-video';
    const txtBtn = $('#studioModeTextBtn');
    const imgBtn = $('#studioModeImageBtn');
    if (txtBtn) {
      txtBtn.classList.toggle('active', !isImage);
      txtBtn.setAttribute('aria-checked', !isImage ? 'true' : 'false');
      txtBtn.setAttribute('aria-label', !isImage ? 'Text to Video mode, selected' : 'Text to Video mode');
    }
    if (imgBtn) {
      imgBtn.classList.toggle('active', isImage);
      imgBtn.setAttribute('aria-checked', isImage ? 'true' : 'false');
      imgBtn.setAttribute('aria-label', isImage ? 'Image to Video mode, selected' : 'Image to Video mode');
    }
    $('#studioImageUploadArea')?.classList.toggle('hidden', !isImage);
    if (!quiet) {
      announce(isImage
        ? 'Image to Video mode selected. Upload a reference image or describe how to animate it.'
        : 'Text to Video mode selected.');
    }
  }

  async function setStudioReferenceImage(file) {
    if (!file) return;
    if (studioState.imagePreviewUrl) URL.revokeObjectURL(studioState.imagePreviewUrl);
    studioState.imageFile = file;
    studioState.imageDataUrl = await fileToDataUrl(file);
    studioState.imagePreviewUrl = URL.createObjectURL(file);
    const imgEl = $('#studioImagePreview');
    if (imgEl) imgEl.src = studioState.imagePreviewUrl;
    const meta = $('#studioImageMeta');
    if (meta) meta.textContent = `${file.name} (${Math.max(1, Math.round(file.size / 1024))} KB)`;
    $('#studioImagePreviewWrap')?.classList.remove('hidden');
    $('#btnStudioReplaceImage')?.classList.remove('hidden');
    $('#btnStudioRemoveImage')?.classList.remove('hidden');
    setStudioCreationMode('image-to-video', true);
    announce(`Reference image ${file.name} selected for Image to Video.`);
  }

  function clearStudioReferenceImage() {
    if (studioState.imagePreviewUrl) URL.revokeObjectURL(studioState.imagePreviewUrl);
    studioState.imageFile = null;
    studioState.imageDataUrl = null;
    studioState.imagePreviewUrl = null;
    const input = $('#studioImageInput');
    if (input) input.value = '';
    const imgEl = $('#studioImagePreview');
    if (imgEl) imgEl.removeAttribute('src');
    $('#studioImagePreviewWrap')?.classList.add('hidden');
    $('#btnStudioReplaceImage')?.classList.add('hidden');
    $('#btnStudioRemoveImage')?.classList.add('hidden');
    announce('Reference image removed.');
  }

  function getSelectedStudioDuration() {
    const sel = $('#studioDuration')?.value || '10';
    if (sel === 'custom') {
      const raw = Number($('#studioCustomDuration')?.value || 20);
      return Math.max(4, Math.min(180, Math.round(Number.isFinite(raw) ? raw : 20)));
    }
    return Math.max(4, Math.min(180, Number(sel) || 10));
  }

  function renderStudioStageProgress(activeStageKey, stageLabel, analysis) {
    const listEl = $('#studioStagesList');
    const badgeEl = $('#studioCurrentStageBadge');
    const textEl = $('#studioProgressText');
    if (badgeEl) badgeEl.textContent = stageLabel || 'Processing';
    if (textEl) textEl.textContent = stageLabel || 'Processing…';
    if (!listEl) return;

    const visibleStages = STUDIO_STAGES.filter(st => {
      if (!st.conditional) return true;
      if (!analysis) return false;
      return Boolean(analysis[st.conditional]);
    });

    const activeIdx = visibleStages.findIndex(s => s.key === activeStageKey);
    listEl.innerHTML = visibleStages.map((st, idx) => {
      const state = activeStageKey === 'ready' || (activeIdx > idx)
        ? 'done'
        : (st.key === activeStageKey ? 'active' : 'pending');
      const icon = state === 'done' ? '✓' : (state === 'active' ? '●' : '○');
      const label = st.key === activeStageKey && stageLabel ? stageLabel : st.label;
      return `<li class="studio-stage-item ${state === 'done' ? 'done' : state === 'active' ? 'active' : ''}" aria-current="${state === 'active' ? 'step' : 'false'}">
        <span aria-hidden="true">${icon}</span>
        <span>${escapeHTML(label)}</span>
      </li>`;
    }).join('');

    if (stageLabel && studioState.lastAnnouncedStage !== stageLabel) {
      studioState.lastAnnouncedStage = stageLabel;
      announce(stageLabel);
    }
  }

  async function fetchStudioAuthorizedBlob(endpointPath, signal) {
    const backend = backendConfig();
    if (!backend) throw new Error('SERVICE_UNAVAILABLE');
    const headers = backend.key ? { Authorization: 'Bearer ' + backend.key } : {};
    const resp = await fetch(new URL(endpointPath, backend.url), { headers, signal });
    if (!resp.ok) return null;
    return resp.blob();
  }

  async function fetchStudioAuthorizedJson(endpointPath, options = {}) {
    const backend = backendConfig();
    if (!backend) throw new Error('SERVICE_UNAVAILABLE');
    const { method = 'GET', body = null, uploadConsent = false, signal = null } = options;
    const headers = {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(backend.key ? { Authorization: 'Bearer ' + backend.key } : {}),
      ...(uploadConsent ? { 'X-Upload-Consent': 'yes' } : {}),
    };
    const resp = await fetch(new URL(endpointPath, backend.url), {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal,
    });
    if (!resp.ok) {
      let msg = '';
      try { const j = await resp.json(); msg = j?.error || ''; } catch {}
      const err = new Error(msg || 'SERVICE_UNAVAILABLE');
      err.status = resp.status;
      throw err;
    }
    return resp.json();
  }

  function formatMmSs(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function updateStudioPreviewControls() {
    const vid = $('#studioPreviewVideo');
    if (!vid) return;
    const dur = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : (studioState.completed?.durationSec || 0);
    const cur = vid.currentTime || 0;
    const slider = $('#studioSeekSlider');
    if (slider && dur > 0) slider.value = String(Math.min(100, (cur / dur) * 100));
    const timeEl = $('#studioTimeDisplay');
    if (timeEl) timeEl.textContent = `${formatMmSs(cur)} / ${formatMmSs(dur)}`;
    const playBtn = $('#btnStudioPlayPause');
    if (playBtn) {
      const playing = !vid.paused && !vid.ended;
      playBtn.textContent = playing ? '⏸ Pause' : '▶ Preview Video';
      playBtn.setAttribute('aria-label', playing ? 'Pause video preview, button' : 'Preview Video, Play generated video, button');
    }
  }

  async function startStudioVideoGeneration({ resumeJobId = null, regenerateSceneIndex = null } = {}) {
    if (studioState.busy) {
      announce('A video generation is already in progress. Wait or press Cancel Generation.', true);
      return;
    }
    const prompt = ($('#studioPromptInput')?.value || '').trim();
    if (!prompt) {
      const msg = 'Describe your video in the creative prompt box first.';
      announce(msg, true);
      $('#studioPromptInput')?.focus();
      return;
    }
    if (studioState.mode === 'image-to-video' && !studioState.imageDataUrl) {
      const msg = 'Upload a reference image first, or switch Creation Mode to Text to Video.';
      announce(msg, true);
      $('#btnStudioUploadImage')?.focus();
      return;
    }
    if (!Boolean($('#studioConsent')?.checked)) {
      const msg = 'Enable AI processing permission in Advanced Settings to generate this video.';
      announce(msg, true);
      return;
    }

    const aspectRatio = $('#studioAspectRatio')?.value || '16:9';
    const duration = getSelectedStudioDuration();
    const voiceGender = $('#studioVoiceGender')?.value || 'auto';
    const voiceStyle = $('#studioVoiceStyle')?.value || 'auto';
    const voiceLanguage = $('#studioVoiceLanguage')?.value || 'auto';
    const voicePreference = $('#studioNarrationPref')?.value || 'auto';
    const musicPreference = $('#studioMusicPref')?.value || 'auto';
    const sfxPreference = $('#studioSfxPref')?.value || 'auto';
    const imageDataUrl = studioState.mode === 'image-to-video' ? studioState.imageDataUrl : null;

    if (!resumeJobId && regenerateSceneIndex === null) {
      studioState.localSceneCache.clear();
    }

    studioState.busy = true;
    studioState.lastAnnouncedStage = '';
    const abortCtrl = new AbortController();
    studioState.pollAbort = abortCtrl;

    $('#btnStudioGenerate').disabled = true;
    $('#btnStudioCancel')?.classList.remove('hidden');
    $('#btnStudioRetry')?.classList.add('hidden');
    $('#studioProgressCard')?.classList.remove('hidden');
    if ($('#studioActionStatus')) $('#studioActionStatus').textContent = '';

    const localPreviewPlan = VoiceCutStudio.analyzeCreativePromptLocally({
      prompt,
      mode: studioState.mode,
      aspectRatio,
      durationSec: duration,
      voiceLanguage,
      voiceGender,
      voiceStyle,
      voicePreference,
      musicPreference,
      sfxPreference,
    });
    renderStudioStageProgress('planning', 'Planning Video Scenes', localPreviewPlan.analysis);

    try {
      let videoBlob = null;
      let narrationBlob = null;
      let musicBlob = null;
      let sfxBlob = null;
      let finalAnalysis = localPreviewPlan.analysis;
      let finalScenes = localPreviewPlan.scenes;
      let finalDurationSec = duration;
      let finalJobId = 'local_' + Date.now();
      let finalMusicVolume = null;
      let finalCanRemixMusic = false;
      let finalSceneWarnings = [];
      let finalAudioWarnings = [];
      const videoModel = $('#studioVideoModel')?.value || 'auto';
      const ttsModel = $('#studioTtsModel')?.value || 'auto';
      const musicModel = $('#studioMusicModel')?.value || 'stable-audio';
      let usedLegacyPipeline = false;

      let created = null;
      try {
        created = await fetchStudioAuthorizedJson('/api/studio/jobs', {
          method: 'POST',
          uploadConsent: Boolean(imageDataUrl),
          signal: abortCtrl.signal,
          body: {
            prompt,
            mode: studioState.mode,
            aspectRatio,
            duration,
            imageDataUrl,
            voiceGender,
            voiceStyle,
            voiceLanguage,
            voicePreference,
            musicPreference,
            sfxPreference,
            videoModel, ttsModel, musicModel,
            ...(resumeJobId && !String(resumeJobId).startsWith('local_') ? { resumeJobId } : {}),
            ...(Number.isInteger(regenerateSceneIndex) ? { regenerateSceneIndex } : {}),
          },
        });
      } catch (jobStartErr) {
        if (abortCtrl.signal.aborted) throw jobStartErr;
        if (jobStartErr.status === 404 || jobStartErr.status === 405 || jobStartErr.message === 'SERVICE_UNAVAILABLE') {
          usedLegacyPipeline = true;
        } else {
          throw jobStartErr;
        }
      }

      if (!usedLegacyPipeline && created?.jobId) {
        const jobId = created.jobId;
        finalJobId = jobId;
        studioState.activeJobId = jobId;

        let statusData = null;
        while (!abortCtrl.signal.aborted) {
          await new Promise((r) => setTimeout(r, 1500));
          if (abortCtrl.signal.aborted) break;
          statusData = await fetchStudioAuthorizedJson(`/api/studio/jobs/${encodeURIComponent(jobId)}`, {
            signal: abortCtrl.signal,
          });
          renderStudioStageProgress(statusData.stage, statusData.stageLabel, statusData.analysis || finalAnalysis);
          if (statusData.status === 'completed' || statusData.status === 'failed' || statusData.status === 'cancelled') {
            break;
          }
        }

        if (abortCtrl.signal.aborted || statusData?.status === 'cancelled') {
          const cancelMsg = 'Video generation cancelled. Your prompt and settings are preserved.';
          if ($('#studioProgressText')) $('#studioProgressText').textContent = cancelMsg;
          if ($('#studioCurrentStageBadge')) $('#studioCurrentStageBadge').textContent = 'Cancelled';
          announce(cancelMsg, true);
          return;
        }

        if (!statusData || statusData.status === 'failed') {
          studioState.lastFailedJobId = jobId;
          const completedCount = Array.isArray(statusData?.completedSceneNumbers) ? statusData.completedSceneNumbers.length : 0;
          const preservedNote = completedCount > 0
            ? ` (${completedCount} completed scene${completedCount > 1 ? 's' : ''} preserved for retry.)`
            : '';
          throw new Error((statusData?.error || 'AI generation failed.') + preservedNote);
        }

        finalAnalysis = statusData.analysis || finalAnalysis;
        finalScenes = statusData.scenes || finalScenes;
        finalDurationSec = statusData.durationSec || duration;
        finalMusicVolume = Number.isFinite(Number(statusData.musicVolume)) ? Math.max(0, Math.min(100, Math.round(Number(statusData.musicVolume)))) : null;
        finalCanRemixMusic = Boolean(statusData.canRemixMusic);
        finalAudioWarnings = Array.isArray(statusData.audioWarnings) ? statusData.audioWarnings : [];
        finalSceneWarnings = Array.isArray(statusData.sceneWarnings) ? statusData.sceneWarnings : [];

        renderStudioStageProgress('exporting', 'Preparing Download', finalAnalysis);
        videoBlob = await fetchStudioAuthorizedBlob(`/api/studio/jobs/${encodeURIComponent(jobId)}/video`, abortCtrl.signal);
        if (!videoBlob || videoBlob.size < 100) throw new Error('Generated video file could not be downloaded.');

        narrationBlob = statusData.hasNarrationAudio
          ? await fetchStudioAuthorizedBlob(`/api/studio/jobs/${encodeURIComponent(jobId)}/narration`, abortCtrl.signal)
          : null;
        musicBlob = statusData.hasMusicAudio
          ? await fetchStudioAuthorizedBlob(`/api/studio/jobs/${encodeURIComponent(jobId)}/music`, abortCtrl.signal)
          : null;
        sfxBlob = statusData.hasSfxAudio
          ? await fetchStudioAuthorizedBlob(`/api/studio/jobs/${encodeURIComponent(jobId)}/sfx`, abortCtrl.signal)
          : null;
      } else {
        // Resilient direct pipeline using /api/generate-video + /api/tts + /api/generate-music + VoiceCutMerge
        // Works seamlessly even when the backend container has not yet updated to /api/studio/jobs!
        const scenes = localPreviewPlan.scenes;
        const sceneFiles = [];

        for (let i = 0; i < scenes.length; i++) {
          if (abortCtrl.signal.aborted) break;
          const sc = scenes[i];
          const cachedBlob = studioState.localSceneCache.get(i);
          if (cachedBlob && (regenerateSceneIndex === null || regenerateSceneIndex !== i)) {
            sceneFiles.push(new File([cachedBlob], `scene-${i + 1}.mp4`, { type: 'video/mp4' }));
            continue;
          }
          renderStudioStageProgress(
            'visuals',
            scenes.length > 1 ? `Generating AI Visuals (Scene ${i + 1} of ${scenes.length})` : 'Generating AI Visuals',
            finalAnalysis
          );
          const isSingle = scenes.length === 1;
          const clipBlob = await requestServerJson('/api/generate-video', {
            model: videoModel, ttsModel, musicModel,
            prompt: sc.visualPrompt,
            aspectRatio: ['16:9', '9:16', '1:1'].includes(aspectRatio) ? aspectRatio : (aspectRatio === '4:5' ? '9:16' : '16:9'),
            duration: sc.providerDurationSec,
            imageDataUrl: i === 0 ? imageDataUrl : null,
            includeSceneAudio: Boolean(finalAnalysis.sfxRequested),
            sfxPrompt: sc.sfxPrompt || finalAnalysis.sfxPrompt || '',
            includeMusic: isSingle ? Boolean(finalAnalysis.musicRequested) : false,
            musicPrompt: finalAnalysis.musicPrompt || '',
            voiceLanguage: isSingle && finalAnalysis.narrationRequested ? finalAnalysis.narrationLanguage : 'none',
            voiceGender: finalAnalysis.voiceGender || 'female',
            voiceStyle: finalAnalysis.voiceStyle || 'auto',
            narrationText: isSingle && finalAnalysis.narrationRequested ? finalAnalysis.narrationScript : '',
          }, { timeoutMs: 360000, uploadConsent: Boolean(i === 0 && imageDataUrl) });

          if (!(clipBlob instanceof Blob) || clipBlob.size < 100) {
            studioState.lastFailedJobId = finalJobId;
            throw new Error(`Scene ${i + 1} returned empty video data.`);
          }
          studioState.localSceneCache.set(i, clipBlob);
          sceneFiles.push(new File([clipBlob], `scene-${i + 1}.mp4`, { type: 'video/mp4' }));
        }

        if (abortCtrl.signal.aborted) {
          const cancelMsg = 'Video generation cancelled. Your prompt and settings are preserved.';
          if ($('#studioProgressText')) $('#studioProgressText').textContent = cancelMsg;
          if ($('#studioCurrentStageBadge')) $('#studioCurrentStageBadge').textContent = 'Cancelled';
          announce(cancelMsg, true);
          return;
        }

        if (scenes.length > 1 && finalAnalysis.narrationRequested && finalAnalysis.narrationScript) {
          renderStudioStageProgress('narration', 'Generating Voice Narration', finalAnalysis);
          try {
            const ttsBlob = await requestServerJson('/api/tts', {
              text: finalAnalysis.narrationScript,
              language: finalAnalysis.narrationLanguage,
              gender: finalAnalysis.voiceGender,
              style: finalAnalysis.voiceStyle,
              model: ttsModel,
            }, { timeoutMs: 90000 });
            if (ttsBlob instanceof Blob && ttsBlob.size > 100) narrationBlob = ttsBlob;
            else announce('Narration came back empty and was skipped.', true);
          } catch (e) {
            announce('Narration could not be generated: ' + (e.message || 'service unavailable'), true);
          }
        }

        if (scenes.length > 1 && finalAnalysis.musicRequested) {
          renderStudioStageProgress('music', 'Generating Background Music', finalAnalysis);
          try {
            const mBlob = await requestServerJson('/api/generate-music', {
              prompt: finalAnalysis.musicPrompt,
              duration: Math.min(45, duration),
              model: musicModel,
            }, { timeoutMs: 120000 });
            if (mBlob instanceof Blob && mBlob.size > 100) musicBlob = mBlob;
            else announce('Background music came back empty and was skipped.', true);
          } catch (e) {
            announce('Background music could not be generated: ' + (e.message || 'service unavailable'), true);
          }
        }

        renderStudioStageProgress('syncing', 'Synchronizing Audio and Video', finalAnalysis);
        let masterAudio = null;
        if (scenes.length > 1 && (narrationBlob || musicBlob)) {
          try {
            const AC = window.AudioContext || window.webkitAudioContext;
            if (AC) {
              const decCtx = new AC({ sampleRate: 48000 });
              const decodeOpt = async (b) => {
                if (!b) return null;
                try { return await decCtx.decodeAudioData((await b.arrayBuffer()).slice(0)); } catch { return null; }
              };
              const [voBuf, musBuf] = await Promise.all([decodeOpt(narrationBlob), decodeOpt(musicBlob)]);
              try { await decCtx.close(); } catch {}
              const sr = 48000;
              const targetSamples = Math.max(
                Math.round(duration * sr),
                voBuf ? voBuf.length : 0
              );
              const left = new Float32Array(targetSamples);
              const right = new Float32Array(targetSamples);
              let env = 0;
              const voL = voBuf ? voBuf.getChannelData(0) : null;
              const voR = voBuf ? (voBuf.numberOfChannels > 1 ? voBuf.getChannelData(1) : voL) : null;
              const muL = musBuf ? musBuf.getChannelData(0) : null;
              const muR = musBuf ? (musBuf.numberOfChannels > 1 ? musBuf.getChannelData(1) : muL) : null;
              for (let s = 0; s < targetSamples; s++) {
                const vl = voL && s < voL.length ? voL[s] : 0;
                const vr = voR && s < voR.length ? voR[s] : 0;
                const vAbs = Math.max(Math.abs(vl), Math.abs(vr));
                env = vAbs > env ? env + (vAbs - env) * 0.015 : env + (vAbs - env) * 0.0008;
                // Smooth automatic voice-priority ducking on background music
                const duckGain = voL ? Math.max(0.22, 0.55 - Math.min(0.33, env * 2.2)) : 0.62;
                const ml = muL && muL.length ? muL[s % muL.length] * duckGain : 0;
                const mr = muR && muR.length ? muR[s % muR.length] * duckGain : 0;
                // Smooth fade-in (0.4s) & fade-out (0.8s)
                const fadeIn = Math.min(1, s / (0.4 * sr));
                const fadeOut = Math.min(1, (targetSamples - 1 - s) / (0.8 * sr));
                const f = Math.max(0, Math.min(fadeIn, fadeOut));
                left[s] = Math.max(-0.95, Math.min(0.95, vl * 1.0 + ml * f));
                right[s] = Math.max(-0.95, Math.min(0.95, vr * 1.0 + mr * f));
              }
              masterAudio = { sampleRate: sr, left, right };
            }
          } catch {}
        }

        renderStudioStageProgress('assembling', 'Assembling Final Video', finalAnalysis);
        if (sceneFiles.length === 1) {
          videoBlob = sceneFiles[0];
        } else {
          const mergeRes = await VoiceCutMerge.mergeMp4Files(sceneFiles, {
            isCancelled: () => abortCtrl.signal.aborted,
            onProgress: () => {},
            masterAudio,
          });
          videoBlob = mergeRes?.file || mergeRes;
          if (mergeRes?.durationSec) finalDurationSec = mergeRes.durationSec;
        }
        renderStudioStageProgress('exporting', 'Preparing Download', finalAnalysis);
      }

      if (studioState.completed?.videoUrl) URL.revokeObjectURL(studioState.completed.videoUrl);
      if (studioState.completed?.narrationUrl) URL.revokeObjectURL(studioState.completed.narrationUrl);

      const videoUrl = URL.createObjectURL(videoBlob);
      const narrationUrl = narrationBlob ? URL.createObjectURL(narrationBlob) : null;

      const initialStudioMusicVol = finalMusicVolume !== null
        ? finalMusicVolume
        : (finalAnalysis?.narrationRequested ? 15 : 30);
      const isServerJob = Boolean(finalJobId && !String(finalJobId).startsWith('local_'));
      studioState.completed = {
        jobId: finalJobId,
        videoBlob,
        videoUrl,
        narrationBlob,
        narrationUrl,
        musicBlob,
        sfxBlob,
        musicVolume: initialStudioMusicVol,
        canRemixMusic: Boolean(isServerJob && (finalCanRemixMusic || musicBlob)),
        sceneWarnings: finalSceneWarnings,
        analysis: finalAnalysis,
        scenes: finalScenes || [],
        durationSec: finalDurationSec || duration,
        prompt,
        aspectRatio,
      };
      // Show post-generation Background Music Volume controls when music was generated
      const mixBox = $('#studioMusicMixBox');
      if (mixBox) {
        const showMix = Boolean(musicBlob || finalAnalysis?.musicRequested || finalCanRemixMusic);
        mixBox.classList.toggle('hidden', !showMix);
        if ($('#studioMusicVolumeSlider')) $('#studioMusicVolumeSlider').value = String(initialStudioMusicVol);
        if ($('#studioMusicVolumeText')) $('#studioMusicVolumeText').textContent = `${initialStudioMusicVol}%`;
        if ($('#studioMusicMixStatus')) {
          $('#studioMusicMixStatus').textContent = isServerJob && finalCanRemixMusic
            ? `Current background music level: ${initialStudioMusicVol}%. Choose 5%, 6%, 10%, 15%, 20% or drag the slider, then press Apply Music Volume.`
            : 'Open in Edit Video to adjust the separate music track volume on the timeline.';
        }
      }
      if (Array.isArray(studioState.completed.sceneWarnings) && studioState.completed.sceneWarnings.length && $('#studioActionStatus')) {
        const missing = studioState.completed.sceneWarnings.map(w => `Scene ${w.sceneNumber}`).join(', ');
        $('#studioActionStatus').textContent = `Note: ${missing} could not be generated after retrying. Completed scenes were preserved; select a scene under Regenerate to retry it.`;
      }
      studioState.lastFailedJobId = null;

      const completionLabel = finalAudioWarnings.length ? 'Completed with missing audio' : 'Completed';
      if (finalAudioWarnings.length) {
        const warning = 'Requested audio is missing: ' + finalAudioWarnings.map(w => `${w.stem} — ${w.message}`).join('; ');
        const status = $('#studioActionStatus');
        if (status) status.textContent = [status.textContent, warning].filter(Boolean).join(' ');
        announce(warning, true);
      }
      renderStudioStageProgress('ready', completionLabel, finalAnalysis);
      if ($('#studioCurrentStageBadge')) {
        $('#studioCurrentStageBadge').textContent = completionLabel;
        $('#studioCurrentStageBadge').className = 'badge success';
      }

      // Populate preview player
      const vidEl = $('#studioPreviewVideo');
      if (vidEl) {
        vidEl.src = videoUrl;
        vidEl.load();
      }
      const wrapper = $('#studioVideoWrapper');
      if (wrapper) {
        wrapper.style.aspectRatio = aspectRatio === '9:16' ? '9/16'
          : aspectRatio === '1:1' ? '1/1'
          : aspectRatio === '4:5' ? '4/5'
          : aspectRatio === '21:9' ? '21/9' : '16/9';
      }

      // Narration preview (only when narration was requested & generated)
      const narBox = $('#studioNarrationPreviewBox');
      if (narrationUrl && finalAnalysis?.narrationScript) {
        narBox?.classList.remove('hidden');
        if ($('#studioNarrationTranscript')) {
          $('#studioNarrationTranscript').textContent = finalAnalysis.narrationScript;
        }
        const narAudio = $('#studioNarrationAudio');
        if (narAudio) narAudio.src = narrationUrl;
      } else {
        narBox?.classList.add('hidden');
      }

      // Scene-level regenerate options when multi-scene
      const regenSelect = $('#studioRegenSceneSelect');
      const regenWrap = $('#studioRegenSceneWrap');
      if (regenSelect && Array.isArray(finalScenes) && finalScenes.length > 1) {
        regenSelect.innerHTML = '<option value="all">Regenerate Complete Video</option>' +
          finalScenes.map((sc, i) => `<option value="${i}">Regenerate Scene ${sc.sceneNumber} (${Math.round(sc.durationSec)}s)</option>`).join('');
        regenWrap?.classList.remove('hidden');
      } else {
        regenWrap?.classList.add('hidden');
      }

      const sceneCount = finalScenes?.length || 1;
      const summaryParts = [
        `${Math.round(studioState.completed.durationSec)}s`,
        aspectRatio,
        sceneCount > 1 ? `${sceneCount} scenes` : '1 scene',
        finalAnalysis?.narrationRequested ? `Voice (${finalAnalysis.narrationLanguage.toUpperCase()})` : null,
        finalAnalysis?.musicRequested ? 'Music' : null,
        finalAnalysis?.sfxRequested ? 'SFX' : null,
      ].filter(Boolean);
      if ($('#studioPlanSummaryBadge')) $('#studioPlanSummaryBadge').textContent = summaryParts.join(' • ');

      $('#studioResultCard')?.classList.remove('hidden');
      $('#studioPreviewHeading')?.focus({ preventScroll: false });
      announce(`AI video ready. ${summaryParts.join(', ')}. Use Preview Video, Download Video, Edit Video, or Save to Library.`);
    } catch (err) {
      // Pressing Cancel aborts the in-flight request, which rejects the fetch.
      // That is a user cancellation, not a failure: never show an error badge
      // or a Retry button for it.
      if (abortCtrl.signal.aborted) {
        const cancelMsg = 'Video generation cancelled. Your prompt and settings are preserved.';
        if ($('#studioProgressText')) $('#studioProgressText').textContent = cancelMsg;
        if ($('#studioCurrentStageBadge')) {
          $('#studioCurrentStageBadge').textContent = 'Cancelled';
          $('#studioCurrentStageBadge').className = 'badge';
        }
        $('#btnStudioRetry')?.classList.add('hidden');
        announce(cancelMsg, true);
        return;
      }
      const msg = err.message === 'SERVICE_UNAVAILABLE'
        ? 'Could not reach the AI generation service right now. Check your connection and press Retry Generation.'
        : err.message;
      if ($('#studioProgressText')) $('#studioProgressText').textContent = 'Generation stopped: ' + msg;
      if ($('#studioCurrentStageBadge')) {
        $('#studioCurrentStageBadge').textContent = 'Error';
        $('#studioCurrentStageBadge').className = 'badge warning';
      }
      $('#btnStudioRetry')?.classList.remove('hidden');
      announce('Video generation failed: ' + msg, true);
    } finally {
      studioState.busy = false;
      studioState.activeJobId = null;
      studioState.pollAbort = null;
      $('#btnStudioGenerate').disabled = false;
      $('#btnStudioCancel')?.classList.add('hidden');
    }
  }

  async function cancelStudioVideoGeneration() {
    const jobId = studioState.activeJobId;
    studioState.pollAbort?.abort();
    if (jobId) {
      fetchStudioAuthorizedJson(`/api/studio/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' }).catch(() => {});
    }
  }

  async function openCompletedStudioVideoInEditor() {
    if (!studioState.completed?.videoBlob) {
      announce('Generate a video first.', true);
      return;
    }
    const comp = studioState.completed;
    const safeTitle = (comp.analysis?.title || 'ai-studio-video').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 40) || 'ai-studio-video';
    const outFile = new File([comp.videoBlob], `${safeTitle}.mp4`, { type: 'video/mp4' });
    const hasStemTracks = Boolean(comp.narrationBlob || comp.musicBlob || comp.sfxBlob);
    loadVideoFile(outFile, async () => {
      project.name = comp.analysis?.title || 'AI Studio Video';
      // Clear any previous project's audio tracks before attaching this Studio generation's stems
      for (const node of audioNodes.values()) {
        try { node.element.pause(); node.source.disconnect(); node.gain.disconnect(); } catch {}
      }
      audioNodes.clear();
      project.clips = [];
      if (hasStemTracks) {
        // Mute baked video audio so individual voice-over, music, and SFX tracks can be adjusted independently!
        project.originalAudio.muted = true;
        project.originalAudio.volume = 0;
        if ($('#origVolumeSlider')) $('#origVolumeSlider').value = '0';
        if ($('#origVolumeNumber')) $('#origVolumeNumber').value = '0';
        if ($('#origVolumeText')) $('#origVolumeText').textContent = '0%';
        if ($('#btnMuteOrig')) {
          $('#btnMuteOrig').textContent = 'Unmute Original';
          $('#btnMuteOrig').setAttribute('aria-pressed', 'true');
        }
        video.muted = true;
        if (comp.narrationBlob) {
          const voExt = (comp.narrationBlob.type || '').includes('wav') ? 'wav' : 'mp3';
          const voFile = new File([comp.narrationBlob], `ai-narration.${voExt}`, { type: comp.narrationBlob.type || 'audio/mpeg' });
          await addAudioFile(voFile, 'voiceover', 0);
        }
        if (comp.musicBlob) {
          const mExt = (comp.musicBlob.type || '').includes('wav') ? 'wav' : 'mp3';
          const mFile = new File([comp.musicBlob], `ai-background-music.${mExt}`, { type: comp.musicBlob.type || 'audio/mpeg' });
          await addAudioFile(mFile, 'music', 0);
          const musicPct = Number.isFinite(Number(comp.musicVolume)) ? Math.max(0, Math.min(100, Number(comp.musicVolume))) : 15;
          const mClip = [...project.clips].reverse().find(c => c.type === 'music');
          if (mClip) {
            mClip.volume = musicPct / 100;
            renderTimeline();
          }
        }
        if (comp.sfxBlob) {
          const sExt = (comp.sfxBlob.type || '').includes('wav') ? 'wav' : 'mp3';
          const sFile = new File([comp.sfxBlob], `ai-sound-effects.${sExt}`, { type: comp.sfxBlob.type || 'audio/mpeg' });
          await addAudioFile(sFile, 'sfx', 0);
        }
      }
      captionDefaults();
      if (comp.analysis?.narrationRequested && comp.analysis?.narrationScript) {
        const dur = project.duration || comp.durationSec || 10;
        const cues = VoiceCutStudio.cuesFromScript(comp.analysis.narrationScript, dur);
        if (cues.length) {
          project.captions = cues;
          project.captionSettings.burnIn = true;
          project.captionSettings.preview = true;
          renderCaptions();
        }
      }
      announce('AI video opened in the VoiceCut editor with editable audio tracks and aligned captions.');
    });
  }

  async function saveCompletedStudioVideoToLibrary() {
    if (!studioState.completed?.videoBlob) {
      announce('Generate a video first.', true);
      return;
    }
    const comp = studioState.completed;
    const statusEl = $('#studioActionStatus');
    try {
      const safeTitle = (comp.analysis?.title || 'AI Studio Video').trim();
      const dur = Number(comp.durationSec) || 10;
      const file = new File([comp.videoBlob], `${safeTitle.replace(/[^a-zA-Z0-9_-]+/g, '-') || 'ai-video'}.mp4`, { type: 'video/mp4' });
      const cues = (comp.analysis?.narrationRequested && comp.analysis?.narrationScript)
        ? VoiceCutStudio.cuesFromScript(comp.analysis.narrationScript, dur)
        : [];
      const libProject = {
        id: 'proj_studio_' + Date.now(),
        name: safeTitle,
        videoFile: file,
        videoUrl: null,
        duration: dur,
        trimStart: 0,
        trimEnd: dur,
        markStart: null,
        markEnd: null,
        crop: { preset: 'original', x: 0, y: 0, w: 100, h: 100 },
        rotation: 0,
        freezes: [],
        captions: cues,
        captionSettings: { preview: true, burnIn: true },
        segments: [{ id: uid(), start: 0, end: dur, label: 'Full Video' }],
        speedRanges: [],
        originalAudio: { volume: 100, muted: false, fadeIn: 0, fadeOut: 0, noiseReduction: 'off' },
        clips: [],
        ducking: { enabled: false, level: 30, silenceWait: 0 },
    musicAutoFade: { enabled: false, duration: 2 },
        playbackSpeed: 1,
        skipAmount: 5,
        resolution: '1080',
        fps: 30,
        format: 'mp4',
        exportShape: 'original',
        created: Date.now(),
        modified: Date.now(),
      };
      await VoiceCutStorage.save(libProject);
      renderHomeRecent();
      const msg = `Saved "${safeTitle}" to your Library.`;
      if (statusEl) statusEl.textContent = msg;
      announce(msg);
    } catch (e) {
      const msg = 'Could not save to library: ' + e.message;
      if (statusEl) statusEl.textContent = msg;
      announce(msg, true);
    }
  }

  async function buildGeneratedClip({
    prompt,
    aspectRatio,
    durationSec,
    startImageFile,
    startImageEl,
    consent,
    onStatus,
  }) {
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) throw new Error('Enter a description for the video scene first.');
    if (!consent) throw new Error('Allow AI processing permission to generate this clip.');
    const targetSec = Math.max(4, Math.min(180, Number(durationSec) || 10));

    let imageDataUrl = null;
    if (startImageFile) imageDataUrl = await fileToDataUrl(startImageFile);
    else if (startImageEl) {
      const c = document.createElement('canvas');
      c.width = startImageEl.naturalWidth || startImageEl.width || 1280;
      c.height = startImageEl.naturalHeight || startImageEl.height || 720;
      c.getContext('2d').drawImage(startImageEl, 0, 0, c.width, c.height);
      imageDataUrl = c.toDataURL('image/jpeg', 0.88);
    }

    onStatus?.('Generating AI continuation scene…');
    const localPlan = VoiceCutStudio.analyzeCreativePromptLocally({
      prompt: cleanPrompt,
      mode: imageDataUrl ? 'image-to-video' : 'text-to-video',
      aspectRatio,
      durationSec: targetSec,
    });
    let vidBlob = null;
    try {
      vidBlob = await requestServerJson('/api/studio/generate', {
        prompt: cleanPrompt,
        mode: imageDataUrl ? 'image-to-video' : 'text-to-video',
        aspectRatio,
        duration: targetSec,
        imageDataUrl,
      }, { timeoutMs: 420000, uploadConsent: Boolean(imageDataUrl) });
    } catch (e) {
      if (e.status === 404 || e.status === 405 || e.message === 'SERVICE_UNAVAILABLE') {
        vidBlob = await requestServerJson('/api/generate-video', {
          model: 'auto',
          prompt: localPlan.scenes[0].visualPrompt,
          aspectRatio: ['16:9', '9:16', '1:1'].includes(aspectRatio) ? aspectRatio : '16:9',
          duration: Math.min(15, targetSec),
          imageDataUrl,
          includeSceneAudio: Boolean(localPlan.analysis.sfxRequested),
          sfxPrompt: localPlan.analysis.sfxPrompt || '',
          includeMusic: Boolean(localPlan.analysis.musicRequested),
          musicPrompt: localPlan.analysis.musicPrompt || '',
          voiceLanguage: localPlan.analysis.narrationRequested ? localPlan.analysis.narrationLanguage : 'none',
          voiceGender: localPlan.analysis.voiceGender || 'female',
          voiceStyle: localPlan.analysis.voiceStyle || 'auto',
          narrationText: localPlan.analysis.narrationRequested ? localPlan.analysis.narrationScript : '',
        }, { timeoutMs: 360000, uploadConsent: Boolean(imageDataUrl) });
      } else {
        throw e;
      }
    }

    let planMeta = localPlan.analysis;
    try {
      const rawHdr = lastResponseHeaders?.get?.('x-studio-plan');
      if (rawHdr) planMeta = JSON.parse(atob(rawHdr));
    } catch {}

    let actualDur = planMeta?.durationSec || targetSec;
    try {
      const decoded = await decodeAudioFile(vidBlob);
      if (decoded?.duration > 0.5) actualDur = decoded.duration;
    } catch {}
    const cues = (planMeta?.narrationRequested && planMeta?.narrationScript)
      ? VoiceCutStudio.cuesFromScript(planMeta.narrationScript, actualDur)
      : [];
    return { videoBlob: vidBlob, narration: null, cues, embeddedNarration: Boolean(cues.length) };
  }

  function openAiVideoStudioWorkspace(options = {}) {
    closeHomeStudioPanels();
    if (options.mode) setStudioCreationMode(options.mode, true);
    if (options.imageFile) setStudioReferenceImage(options.imageFile);
    if (options.aspectRatio && $('#studioAspectRatio')) {
      if ([...$('#studioAspectRatio').options].some(o => o.value === options.aspectRatio)) {
        $('#studioAspectRatio').value = options.aspectRatio;
      }
    }
    if (options.prompt && $('#studioPromptInput') && !$('#studioPromptInput').value) {
      $('#studioPromptInput').value = options.prompt;
    }
    location.hash = '#/studio' + hashQuery();
  }

  async function captureLastVideoFrameElement() {
    if (!video || !video.videoWidth) return null;
    const prevTime = video.currentTime;
    const target = Math.max(0, (video.duration || 1) - 0.08);
    await new Promise((resolve) => {
      const done = () => { video.removeEventListener('seeked', done); resolve(); };
      video.addEventListener('seeked', done, { once: true });
      video.currentTime = target;
      setTimeout(done, 600);
    });
    const c = document.createElement('canvas');
    c.width = video.videoWidth;
    c.height = video.videoHeight;
    c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
    video.currentTime = prevTime;
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.9));
    return blob ? loadImageElementFromBlob(blob) : null;
  }

  async function runExtendVideoFlow() {
    const statusEl = $('#extendVideoStatus');
    if (!project.videoFile) { announce('Upload or generate a video first.', true); return; }
    const prompt = ($('#extendVideoPrompt')?.value || '').trim();
    if (!prompt) { const m = 'Describe what happens in the next clip first.'; statusEl.textContent = m; announce(m, true); return; }
    try {
      const w = video.videoWidth || 1280, h = video.videoHeight || 720;
      const ratio = w / Math.max(1, h);
      const aspectRatio = ratio > 2.0 ? '21:9' : ratio > 1.3 ? '16:9' : ratio < 0.65 ? '9:16' : ratio < 0.9 ? '4:5' : '1:1';
      const durationSec = Number($('#extendVideoDuration')?.value || 10);

      statusEl.textContent = 'Capturing final frame of current clip…';
      announce('Extending video. Capturing last frame and generating continuation clip.');
      const lastFrameImg = await captureLastVideoFrameElement();
      const prevDuration = project.duration || video.duration || 0;
      const existingCaptions = Array.isArray(project.captions) ? project.captions.slice() : [];

      const nextClip = await buildGeneratedClip({
        prompt, aspectRatio, durationSec, startImageEl: lastFrameImg, consent: true,
        onStatus: (t) => { statusEl.textContent = t; },
      });
      const nextFile = new File([nextClip.videoBlob], `continuation-${Date.now()}.mp4`, { type: 'video/mp4' });
      statusEl.textContent = 'Merging original clip and continuation clip seamlessly…';
      const mergeRes = await VoiceCutMerge.mergeMp4Files([project.videoFile, nextFile], {
        onProgress: (frac, txt) => {
          statusEl.textContent = `${txt} (${Math.round(frac * 100)}%)`;
        },
      });
      const mergedFile = new File([mergeRes.file || mergeRes], (project.name || 'extended-video') + '.mp4', { type: 'video/mp4' });
      $('#extendVideoBox')?.classList.add('hidden');
      loadVideoFile(mergedFile, async () => {
        captionDefaults();
        const shiftedNewCues = (nextClip.cues || []).map(c => ({
          start: Number((c.start + prevDuration).toFixed(3)),
          end: Number((c.end + prevDuration).toFixed(3)),
          text: c.text,
        }));
        if (existingCaptions.length || shiftedNewCues.length) {
          project.captions = [...existingCaptions, ...shiftedNewCues];
          project.captionSettings.burnIn = true;
          project.captionSettings.preview = true;
        }
        if (nextClip.narration && !nextClip.embeddedNarration) {
          const voFile = new File([nextClip.narration.blob], 'continuation-narration.mp3', { type: 'audio/mpeg' });
          await addAudioFile(voFile, 'voiceover', prevDuration);
        }
        for (const c of project.clips) if (c.url) createAudioNodeForClip(c);
        statusEl.textContent = 'Extended clip merged cleanly.';
        announce('Continuation clip generated and merged seamlessly with your video.');
      });
    } catch (e) {
      const m = 'Could not extend video: ' + e.message;
      statusEl.textContent = m; announce(m, true);
    }
  }

  async function appendAnotherVideoClip(extraFilesInput) {
    const extraFiles = Array.isArray(extraFilesInput) ? extraFilesInput.filter(Boolean) : (extraFilesInput ? [extraFilesInput] : []);
    if (!project.videoFile || !extraFiles.length) return;
    const statusEl = $('#editorMergeStatus') || $('#reverseStatus');
    const revEl = $('#reverseStatus');
    const setMergeMsg = (txt) => {
      if (statusEl) statusEl.textContent = txt;
      if (revEl && revEl !== statusEl) revEl.textContent = txt;
    };
    try {
      if (!window.VoiceCutMerge || !window.VoiceCutMerge.mergeMp4Files) {
        throw new Error('Video merge module did not load. Reload the app and try again.');
      }
      setMergeMsg('Merging ' + (extraFiles.length + 1) + ' clips seamlessly…');
      announce('Merging ' + extraFiles.length + ' selected clip' + (extraFiles.length === 1 ? '' : 's') + ' at the end of your current video.');
      const existingCaptions = Array.isArray(project.captions) ? project.captions.slice() : [];
      const existingTextOverlays = Array.isArray(project.textOverlays) ? project.textOverlays.slice() : [];
      const existingOriginalAudio = project.originalAudio ? structuredClone(project.originalAudio) : null;
      const existingProjectId = project.id;
      const mergeRes2 = await VoiceCutMerge.mergeMp4Files([project.videoFile, ...extraFiles], {
        onProgress: (frac, txt) => {
          setMergeMsg(`${txt} (${Math.round(frac * 100)}%)`);
        },
      });
      const mergedFile = new File([mergeRes2.file || mergeRes2], (project.name || 'merged-video') + '.mp4', { type: 'video/mp4' });
      loadVideoFile(mergedFile, async () => {
        project.id = existingProjectId || project.id;
        captionDefaults();
        if (existingCaptions.length) project.captions = existingCaptions;
        if (existingTextOverlays.length) project.textOverlays = existingTextOverlays;
        if (existingOriginalAudio) {
          project.originalAudio = { ...existingOriginalAudio, enhanced: false };
        }
        for (const c of project.clips) {
          if (c.file && !c.url) c.url = URL.createObjectURL(c.file);
          if (c.url) createAudioNodeForClip(c);
        }
        flushSaveNow(true, { quietStatus: true });
        const doneMsg = 'Merged ' + (extraFiles.length + 1) + ' video clips into your timeline.';
        setMergeMsg(doneMsg);
        announce(doneMsg, true);
      });
    } catch (e) {
      const m = 'Could not merge clips: ' + (e?.message || e) + ' (Merge supports H.264 MP4/MOV clips with AAC or Opus sound.)';
      setMergeMsg(m); announce(m, true);
    }
  }

  async function runGenerateImageFlow() {
    const statusEl = $('#genImageStatus');
    const preset = $('#genImagePreset')?.value || 'thumbnail';
    const aspectRatio = $('#genImageAspect')?.value || '16:9';
    const model = $('#genImageModel')?.value || 'auto';
    const prompt = ($('#genImagePrompt')?.value || '').trim();
    const title = ($('#genImageTitle')?.value || '').trim();
    if (!prompt) { const m = 'Describe the image, thumbnail, or logo you want first.'; statusEl.textContent = m; announce(m, true); return; }
    try {
      statusEl.textContent = 'Generating AI artwork…';
      announce('Generating image. Please wait.');
      const img = await fetchAiImageElement(VoiceCutStudio.buildImagePrompt(prompt, preset, title), aspectRatio, preset, model);
      const dims = VoiceCutStudio.dimensionsForAspect(aspectRatio);
      const canvas = $('#genImageCanvas');
      canvas.width = dims.width;
      canvas.height = dims.height;
      const ctx = canvas.getContext('2d');
      VoiceCutStudio.drawStudioFrame(ctx, dims.width, dims.height, { image: img, motion: 'still', title });
      lastGeneratedPngBlob = await new Promise(r => canvas.toBlob(r, 'image/png'));
      $('#genImagePreviewWrap')?.classList.remove('hidden');
      $('#btnDownloadGenImage')?.classList.remove('hidden');
      $('#btnAnimateGenImage')?.classList.remove('hidden');
      const label = preset === 'logo' ? 'Logo generated.' : preset === 'thumbnail' ? 'Thumbnail generated.' : 'Image generated.';
      statusEl.textContent = `${label} Ready to download as PNG or turn into a video.`;
      announce(`${label} Use Download PNG or Turn This Image into Video.`);
    } catch (e) {
      const m = 'Could not generate image: ' + e.message;
      statusEl.textContent = m; announce(m, true);
    }
  }

  async function runAiVoiceoverInEditor() {
    const statusEl = $('#aiVoStatus');
    const text = ($('#aiVoText')?.value || '').trim();
    const lang = $('#aiVoLanguage')?.value || 'en';
    const gender = $('#aiVoGender')?.value || 'female';
    const model = $('#aiVoModel')?.value || 'auto';
    const addCaps = Boolean($('#aiVoAddCaptions')?.checked);
    if (!text) { const m = 'Type the script to speak first.'; statusEl.textContent = m; announce(m, true); return; }
    try {
      statusEl.textContent = 'Generating AI voice-over…';
      announce('Generating AI voice-over.');
      // Generation takes a while: pause first so the voice-over lands at the
      // spot the user asked for, not one the still-playing video ran past.
      if (video && !video.paused) pauseVideo();
      const startAt = video?.currentTime || 0;
      const res = await synthesizeNarrationBuffer(text, lang, gender, model);
      const ext = (res.blob.type || '').includes('wav') ? 'wav' : 'mp3';
      const voFile = new File([res.blob], `ai-voiceover-${lang}.${ext}`, { type: res.blob.type || 'audio/mpeg' });
      await addAudioFile(voFile, 'voiceover', startAt);
      if (addCaps) {
        const rawCues = VoiceCutStudio.cuesFromScript(text, res.buffer.duration).map(c => ({
          start: Number((c.start + startAt).toFixed(3)),
          end: Number((c.end + startAt).toFixed(3)),
          text: c.text,
        }));
        captionDefaults();
        project.captions = [...(project.captions || []), ...rawCues].sort((a, b) => a.start - b.start);
        project.captionSettings.burnIn = true;
        project.captionSettings.preview = true;
      }
      renderAll();
      statusEl.textContent = 'AI voice-over added to timeline.';
      announce('AI voice-over added to timeline' + (addCaps ? ' with aligned captions.' : '.'));
    } catch (e) {
      const m = e.message === 'SERVICE_UNAVAILABLE'
        ? 'Could not reach the voice service. Check your connection and try again.'
        : 'Could not generate AI voice-over: ' + e.message;
      statusEl.textContent = m; announce(m, true);
    }
  }

  async function runAiMusicInEditor() {
    const statusEl = $('#aiMusicStatus');
    const prompt = ($('#aiMusicPrompt')?.value || '').trim();
    const model = $('#aiMusicModel')?.value || 'auto';
    const duration = Number($('#aiMusicDuration')?.value || 15);
    if (!prompt) { const m = 'Describe the music style or mood first.'; statusEl.textContent = m; announce(m, true); return; }
    try {
      statusEl.textContent = 'Generating AI music track… This can take 20 to 60 seconds.';
      announce('Generating AI music track.');
      // The request can take 20 to 60 seconds; pause so the music lands
      // where the user asked instead of behind the moving playhead.
      if (video && !video.paused) pauseVideo();
      const startAt = video?.currentTime || 0;
      const blob = await requestServerJson('/api/generate-music', { prompt, duration, model }, { timeoutMs: 180000 });
      if (!(blob instanceof Blob) || blob.size < 100) throw new Error('Could not generate music.');
      const ext = (blob.type || '').includes('mpeg') ? 'mp3' : 'wav';
      const musFile = new File([blob], `ai-music-${Date.now()}.${ext}`, { type: blob.type || 'audio/wav' });
      await addAudioFile(musFile, 'music', startAt);
      renderAll();
      statusEl.textContent = 'AI music track added to timeline.';
      announce('AI music track generated and added to timeline.');
    } catch (e) {
      const m = e.message === 'SERVICE_UNAVAILABLE'
        ? 'Could not reach the music service right now. Try again in a moment.'
        : 'Could not generate AI music: ' + e.message;
      statusEl.textContent = m; announce(m, true);
    }
  }

  async function runAiSfxInEditor() {
    const statusEl = $('#aiSfxStatus');
    const prompt = ($('#aiSfxPrompt')?.value || '').trim();
    const model = $('#aiSfxModel')?.value || 'auto';
    const duration = Number($('#aiSfxDuration')?.value || 8);
    if (!prompt) { const m = 'Describe the sound effect first.'; statusEl.textContent = m; announce(m, true); return; }
    try {
      statusEl.textContent = 'Generating AI sound effect…';
      announce('Generating AI sound effect.');
      // Pause during the request so the effect lands at the chosen spot.
      if (video && !video.paused) pauseVideo();
      const startAt = video?.currentTime || 0;
      const blob = await requestServerJson('/api/generate-sfx', { prompt, duration, model }, { timeoutMs: 180000 });
      if (!(blob instanceof Blob) || blob.size < 100) throw new Error('Could not generate sound effect.');
      const ext = (blob.type || '').includes('flac') ? 'flac' : (blob.type || '').includes('mpeg') ? 'mp3' : 'wav';
      const sfxFile = new File([blob], `ai-sfx-${Date.now()}.${ext}`, { type: blob.type || 'audio/wav' });
      await addAudioFile(sfxFile, 'sfx', startAt);
      renderAll();
      statusEl.textContent = 'AI sound effect added to timeline over your music.';
      announce('AI sound effect generated and added at current position.');
    } catch (e) {
      const m = e.message === 'SERVICE_UNAVAILABLE'
        ? 'Could not reach the sound effect service right now. Try again in a moment.'
        : 'Could not generate AI sound effect: ' + e.message;
      statusEl.textContent = m; announce(m, true);
    }
  }
  async function enhanceWithRealAI(file,level,onProgress,mediaSeconds=0) {
    if($('#enhanceMode').value==='device')return null;
    if(mediaSeconds>600){announce('Long video: reducing noise across the whole video…');return null;}
    onProgress(5,'Contacting the VoiceCut service.');
    let capabilities=null;
    try{capabilities=await getCapabilities();}catch(e){capabilities=null;}
    const nrLevel=['light','medium','strong','voicefocus','ultra'].includes(level)?level:'medium';
    let uploadFile=file;
    try{
      onProgress(8,'Preparing…');
      uploadFile=await shrinkAudioFile(file,0,Infinity,48000);
    }catch(prepErr){console.warn('Enhancement upload prep fell back to original file:',prepErr);uploadFile=file;}
    if(uploadFile.size>100*1024*1024){announce('Large file: server upload skipped. Using strong on-device cleanup instead.');return null;}
    const useService=async(endpoint,cloud)=>{
      const blob=await requestServerUpload(endpoint,uploadFile,{cloud,onProgress:(pct)=>{
        onProgress(Math.min(90,8+Math.round(pct*0.5)),pct>=100?'Upload complete. Reducing noise… This can take a minute.':'Uploading: '+pct+'%. You can cancel.');
      }});
      if(!(blob instanceof Blob))throw new Error('SERVICE_UNAVAILABLE');
      onProgress(100,'Processing complete. Compare with the original before applying.');
      return {blob,provider:'Noise reduction'};
    };
    try{
      if(capabilities?.deepFilterNet)return await useService('/api/denoise-local?level='+nrLevel,false);
      if(capabilities?.isolation)return await useService('/api/isolate',true);
    }catch(e){
      if(/cancelled|timed out/i.test(e.message))throw e;
      console.warn('Server enhancement failed; using on-device cleanup:',e);
      announce('Connection stumbled. Reducing noise a different way…');
    }
    announce('Connection stumbled. Reducing noise a different way…');
    return null;
  }
  let currentRequest = null;
  // Project saving - SILENT auto-save to fix TalkBack chatter
  let autoSaveTimeout = null;
  let lastAutoSaveTime = 0;

  let saveQueue = Promise.resolve();
  let dirty = false;
  function cloneProjectForSave() {
    try { return structuredClone(project); }
    catch {
      return {
        ...project,
        clips: (project.clips || []).map(c => ({ ...c })),
        segments: (project.segments || []).map(s => ({ ...s })),
        captions: (project.captions || []).map(c => ({ ...c })),
        textOverlays: (project.textOverlays || []).map(t => ({ ...t })),
      };
    }
  }
  function silentSave(opts) {
    const quietStatus = Boolean(opts && opts.quietStatus);
    if (!dirty) return saveQueue;
    dirty = false;
    if (!project.videoFile && !project.clips?.some(clip => clip.file)) return saveQueue;
    const snapshot = cloneProjectForSave();
    saveQueue = saveQueue.catch(() => {}).then(() => VoiceCutStorage.save(snapshot)).then(()=>{
      if (project.id !== snapshot.id) return;
      if (!quietStatus) {
        const st = $('#statusText'); if (st) st.textContent = 'Project saved.';
      }
      $('#projectSaveFailure')?.classList.add('hidden');
      const badge = $('#projectSavedStatus');
      if (badge) { badge.classList.remove('hidden'); clearTimeout(badge._hideT); badge._hideT = setTimeout(() => badge.classList.add('hidden'), 2000); }
    }).catch(e => {
      if (project.id !== snapshot.id) throw e;
      dirty = true;
      const quota = e?.name === 'QuotaExceededError' || /quota exceeded/i.test(e?.message || '');
      const errMsg = quota
        ? 'Project not saved: this browser is out of storage. Keep the editor open. Download an export, or free space in your Library and press Save again. Do not clear site data.'
        : 'Project not saved: ' + (e?.message || 'browser storage did not respond') + '. Edits are still open. Keep this tab open and press Save to retry.';
      const notice = $('#projectSaveFailure');
      if (notice) { notice.textContent = errMsg; notice.classList.remove('hidden'); }
      if (!quietStatus && e?.name !== 'AbortError') announce(errMsg, true);
      throw e;
    });
    return saveQueue;
  }
  function flushSaveNow(force = false, opts) {
    if (!dirty && !force) return;
    dirty = true;
    clearTimeout(autoSaveTimeout);
    autoSaveTimeout = null;
    silentSave(opts).catch(() => {});
  }
  function autoSave() {
    if (!project.videoFile && !project.clips?.some(clip => clip.file)) return;
    dirty = true;
    clearTimeout(autoSaveTimeout);
    autoSaveTimeout = setTimeout(() => { silentSave().catch(() => {}); }, 1000);
  }
  async function saveProject() {
    dirty = true;
    try { await silentSave(); announce('Project saved.'); }
    catch { /* silentSave already reported the exact failure and kept edits dirty. */ }
  }
  async function reloadApplication() {
    if (isExporting || captionRequestBusy || cleanupBusy || isRecording || videoRecording || videoRecorder?.state === 'recording' || $('#recordDialog').open || $('#videoRecordDialog').open) {
      announce('Finish or close the current recording, caption request, cleanup, or export before reloading.', true);
      return;
    }
    const button = $('#btnReloadApp');
    button.disabled = true;
    try {
      clearTimeout(autoSaveTimeout);
      await saveQueue.catch(() => {});
      if (project.videoFile) {
        dirty = true;
        await silentSave();
        await saveQueue;
        sessionStorage.setItem('voicecut_reload_project', project.id);
        sessionStorage.setItem('voicecut_reload_view', currentView);
      } else {
        sessionStorage.removeItem('voicecut_reload_project');
        sessionStorage.removeItem('voicecut_reload_view');
      }
      announce('Reloading VoiceCut Studio. Your open project has been saved.');
      location.reload();
    } catch (error) {
      button.disabled = false;
      announce('Cannot reload safely because the project could not be saved. ' + error.message, true);
    }
  }
  async function loadProjectFromStorage() { return openProjectById(null); }

  // Confirm dialog
  let confirmCallback = null;
  function showConfirm(message, cb) {
    $('#confirmMessage').textContent = message;
    confirmCallback = cb;
    $('#confirmDialog').showModal();
  }

  // Event Listeners
  function initEvents() {
    addTimeSteppers();
    $('#librarySearchForm').addEventListener('submit', event => {
      event.preventDefault();
      librarySearch = {name:$('#librarySearchName').value, date:$('#librarySearchDate').value};
      renderLibrary(true);
    });
    $('#libraryClearSearch').addEventListener('click', () => {
      $('#librarySearchName').value = ''; $('#librarySearchDate').value = '';
      librarySearch = {name:'', date:''};
      renderLibrary(true);
    });
    // Home buttons
    $('#btnReloadApp').addEventListener('click', reloadApplication);
    $('#homeUploadVideo').addEventListener('click', ()=>$('#fileVideo').click());
    $('#homeMergeVideo').addEventListener('click', () => { closeHomeStudioPanels(); showMergePanel(mergeFiles); });
    $('#btnMergeAddFiles').addEventListener('click', () => $('#fileMergeVideos').click());
    $('#btnMergeShowProjects').addEventListener('click', showMergeProjectPicker);
    $('#btnMergeAddProject').addEventListener('click', addMergeProjectVideo);
    $('#fileMergeVideos').addEventListener('change', (e)=>{ const fs=[...e.target.files]; e.target.value=''; if(fs.length && !$('#mergePanel').classList.contains('hidden')) showMergePanel([...mergeFiles,...fs]); });
    $('#btnStartMerge').addEventListener('click', startMerge);
    $('#btnCancelMerge').addEventListener('click', cancelMerge);
    $('#mergeGap').addEventListener('change', syncMergeGapControls);
    $('#mergeGapCustom').addEventListener('change', syncMergeGapControls);
    $('#mergeSilence').addEventListener('change', syncMergeSilenceControls);
    $('#homeRecordVideo').addEventListener('click', openVideoRecordDialog);
    // Creative Studio Home & Editor actions
    for (const kind of ['Audio', 'Video', 'Image']) {
      const trigger = $(`#home${kind}Tools`);
      trigger.addEventListener('click', () => setHomeTools(trigger.getAttribute('aria-expanded') === 'true' ? null : kind));
    }
    $('#homeEditAudio').addEventListener('click', () => openHomeStudioPanel('#audioToVideoPanel', '#a2vHeading'));
    $('#homeEditImage').addEventListener('click', () => openHomeStudioPanel('#imageEditPanel', '#imageEditHeading'));
    $('#btnCloseEditedImage').addEventListener('click', () => { closeHomeStudioPanels(); $('#homeEditImage').focus(); });
    $('#btnSaveEditedImage').addEventListener('click', saveEditedHomeImage);
    $('#btnApplyImageInstructions').addEventListener('click',applyHomeImageInstructions);
    $('#btnAnalyzeHomeAudio').addEventListener('click',()=>inspectHomeAudio(false));
    $('#btnTranscribeHomeAudio').addEventListener('click',()=>inspectHomeAudio(true));
    $('#a2vRecord').addEventListener('click', toggleHomeRecording);
    $('#btnSaveEditedAudio').addEventListener('click', () => runAudioToVideoFlow(true));
    window.addEventListener('hashchange', () => { if ($('#homeScreen').classList.contains('hidden') && homeMic?.state === 'recording') homeMic.stop(); });
    $('#homeAudioToVideo')?.addEventListener('click', ()=>openHomeStudioPanel('#audioToVideoPanel', '#a2vHeading'));
    $('#btnCloseAudioToVideo')?.addEventListener('click', closeHomeStudioPanels);
    $('#btnRunAudioToVideo')?.addEventListener('click', () => runAudioToVideoFlow());

    $('#homeVideoToAudio')?.addEventListener('click', ()=>openHomeStudioPanel('#videoToAudioPanel', '#v2aHeading'));
    $('#btnCloseVideoToAudio')?.addEventListener('click', closeHomeStudioPanels);
    $('#btnRunVideoToAudio')?.addEventListener('click', ()=>extractAudioFromVideoBlob($('#v2aVideoInput')?.files?.[0], false, $('#v2aStatus')));

    $('#homeGenerateVideo')?.addEventListener('click', ()=>openAiVideoStudioWorkspace());
    $('#btnStudioBackHome')?.addEventListener('click', ()=>{ location.hash='#/home'+hashQuery(); });

    // AI Video Creation Studio Workspace events
    $('#studioModeTextBtn')?.addEventListener('click', ()=>setStudioCreationMode('text-to-video'));
    $('#studioModeImageBtn')?.addEventListener('click', ()=>setStudioCreationMode('image-to-video'));
    $('#btnStudioUploadImage')?.addEventListener('click', ()=>$('#studioImageInput')?.click());
    $('#btnStudioReplaceImage')?.addEventListener('click', ()=>$('#studioImageInput')?.click());
    $('#btnStudioRemoveImage')?.addEventListener('click', clearStudioReferenceImage);
    $('#studioImageInput')?.addEventListener('change', (e)=>{
      const f = e.target.files?.[0];
      if (f) setStudioReferenceImage(f);
    });
    $('#studioDuration')?.addEventListener('change', (e)=>{
      const isCustom = e.target.value === 'custom';
      $('#studioCustomDurationWrap')?.classList.toggle('hidden', !isCustom);
      if (isCustom) $('#studioCustomDuration')?.focus();
    });
    $('#btnStudioGenerate')?.addEventListener('click', ()=>startStudioVideoGeneration());
    $('#btnStudioCancel')?.addEventListener('click', cancelStudioVideoGeneration);
    $('#btnStudioRetry')?.addEventListener('click', ()=>{
      startStudioVideoGeneration({ resumeJobId: studioState.lastFailedJobId || null });
    });

    // Studio Preview Player controls
    const studioVid = $('#studioPreviewVideo');
    if (studioVid) {
      studioVid.addEventListener('loadedmetadata', updateStudioPreviewControls);
      studioVid.addEventListener('timeupdate', updateStudioPreviewControls);
      studioVid.addEventListener('play', updateStudioPreviewControls);
      studioVid.addEventListener('pause', updateStudioPreviewControls);
      studioVid.addEventListener('ended', updateStudioPreviewControls);
    }
    $('#btnStudioPlayPause')?.addEventListener('click', ()=>{
      const vid = $('#studioPreviewVideo');
      if (!vid || !vid.src) { announce('No generated video to play yet.', true); return; }
      if (vid.paused || vid.ended) vid.play().catch(()=>{});
      else vid.pause();
    });
    $('#studioSeekSlider')?.addEventListener('input', (e)=>{
      const vid = $('#studioPreviewVideo');
      if (!vid || !Number.isFinite(vid.duration) || vid.duration <= 0) return;
      vid.currentTime = (Number(e.target.value) / 100) * vid.duration;
      updateStudioPreviewControls();
    });
    $('#studioVolumeSlider')?.addEventListener('input', (e)=>{
      const vid = $('#studioPreviewVideo');
      if (!vid) return;
      vid.volume = Math.max(0, Math.min(1, Number(e.target.value) / 100));
      vid.muted = vid.volume === 0;
    });
    $('#btnStudioFullscreen')?.addEventListener('click', ()=>{
      const wrap = $('#studioVideoWrapper') || $('#studioPreviewVideo');
      if (!wrap) return;
      if (document.fullscreenElement) document.exitFullscreen?.();
      else wrap.requestFullscreen?.().catch(()=>{});
    });

    // Post-generation Studio Background Music Volume adjustment (5%, 6%, 10%, 15%, 20%, slider)
    const setStudioMusicUi = (pct) => {
      const clamped = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
      if ($('#studioMusicVolumeSlider')) $('#studioMusicVolumeSlider').value = String(clamped);
      if ($('#studioMusicVolumeText')) $('#studioMusicVolumeText').textContent = `${clamped}%`;
    };
    document.querySelectorAll('.btn-studio-music-pct').forEach(btn => {
      btn.addEventListener('click', () => {
        const pct = Number(btn.dataset.pct);
        setStudioMusicUi(pct);
        announce(`Background music level set to ${pct} percent. Press Apply Music Volume to update the video.`);
      });
    });
    $('#studioMusicVolumeSlider')?.addEventListener('input', (e) => {
      const pct = Math.max(0, Math.min(100, Math.round(Number(e.target.value) || 0)));
      if ($('#studioMusicVolumeText')) $('#studioMusicVolumeText').textContent = `${pct}%`;
    });
    $('#btnStudioApplyMusicVol')?.addEventListener('click', async () => {
      const comp = studioState.completed;
      if (!comp) { announce('Generate a video first.', true); return; }
      const targetPct = Math.max(0, Math.min(100, Math.round(Number($('#studioMusicVolumeSlider')?.value ?? 15))));
      const statusEl = $('#studioMusicMixStatus');
      if (!comp.jobId || String(comp.jobId).startsWith('local_')) {
        comp.musicVolume = targetPct;
        const msg = `Music volume saved as ${targetPct}% for Edit Video (server re-mix unavailable for this preview).`;
        if (statusEl) statusEl.textContent = msg;
        announce(msg);
        return;
      }
      const btn = $('#btnStudioApplyMusicVol');
      if (btn) btn.disabled = true;
      if (statusEl) statusEl.textContent = `Applying ${targetPct}% background music volume…`;
      try {
        const backend = backendConfig();
        if (!backend) throw new Error('SERVICE_UNAVAILABLE');
        const headers = { 'Content-Type': 'application/json', 'X-Upload-Consent': 'yes' };
        if (backend.key) headers.Authorization = 'Bearer ' + backend.key;
        const res = await fetch(new URL(`/api/studio/jobs/${encodeURIComponent(comp.jobId)}/remix`, backend.url), {
          method: 'POST',
          headers,
          body: JSON.stringify({ musicVolume: targetPct }),
        });
        if (!res.ok) {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.error || `Re-mix failed (${res.status}).`);
        }
        const remixedBlob = await res.blob();
        if (!remixedBlob || remixedBlob.size < 100) throw new Error('Re-mixed video was empty.');
        if (comp.videoUrl) URL.revokeObjectURL(comp.videoUrl);
        comp.videoBlob = remixedBlob;
        comp.videoUrl = URL.createObjectURL(remixedBlob);
        comp.musicVolume = targetPct;
        const vidEl = $('#studioPreviewVideo');
        if (vidEl) { vidEl.src = comp.videoUrl; vidEl.load(); }
        const msg = `Background music updated to ${targetPct}% without regenerating the video.`;
        if (statusEl) statusEl.textContent = msg;
        announce(msg);
      } catch (err) {
        comp.musicVolume = targetPct;
        const msg = `Could not re-mix on server (${err.message}). Your ${targetPct}% choice is saved when you press Edit Video.`;
        if (statusEl) statusEl.textContent = msg;
        announce(msg, true);
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    // Studio Result Actions: Download, Edit, Save to Library, Regenerate (with confirmation!)
    $('#btnStudioDownload')?.addEventListener('click', ()=>{
      if (!studioState.completed?.videoBlob) { announce('Generate a video first.', true); return; }
      const safe = (studioState.completed.analysis?.title || 'voicecut-ai-video').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 40) || 'voicecut-ai-video';
      deliverFileToUser(studioState.completed.videoBlob, `${safe}.mp4`, 'mp4', $('#studioActionStatus'), 'MP4 video');
    });
    $('#btnStudioEdit')?.addEventListener('click', openCompletedStudioVideoInEditor);
    $('#btnStudioSaveLibrary')?.addEventListener('click', saveCompletedStudioVideoToLibrary);
    $('#btnStudioRegenerate')?.addEventListener('click', ()=>{
      if (!studioState.completed) {
        startStudioVideoGeneration();
        return;
      }
      const selVal = $('#studioRegenSceneSelect')?.value || 'all';
      const isSingleScene = selVal !== 'all' && Number.isInteger(Number(selVal));
      const sceneNum = isSingleScene ? Number(selVal) + 1 : null;
      const confirmText = isSingleScene
        ? `Regenerate Scene ${sceneNum} and update the video? Your other completed scenes will be preserved.`
        : 'Regenerating will replace your current generated video preview. Continue?';
      showConfirm(confirmText, ()=>{
        if (isSingleScene) {
          startStudioVideoGeneration({
            resumeJobId: studioState.completed.jobId,
            regenerateSceneIndex: Number(selVal),
          });
        } else {
          startStudioVideoGeneration();
        }
      });
    });

    $('#homeGenerateImage')?.addEventListener('click', ()=>openHomeStudioPanel('#generateImagePanel', '#genImageHeading'));
    $('#btnCloseGenerateImage')?.addEventListener('click', closeHomeStudioPanels);
    $('#genImagePreset')?.addEventListener('change', (e)=>{
      const p=e.target.value;
      if (p==='logo' && $('#genImageAspect')) $('#genImageAspect').value='1:1';
      else if (p==='thumbnail' && $('#genImageAspect')) $('#genImageAspect').value='16:9';
    });
    $('#btnRunGenerateImage')?.addEventListener('click', runGenerateImageFlow);
    $('#btnDownloadGenImage')?.addEventListener('click', ()=>{
      if (!lastGeneratedPngBlob) return;
      const preset=$('#genImagePreset')?.value||'image';
      deliverFileToUser(lastGeneratedPngBlob, `voicecut-${preset}-${Date.now()}.png`, 'png', $('#genImageStatus'), 'PNG image');
    });
    $('#btnAnimateGenImage')?.addEventListener('click', ()=>{
      if (!lastGeneratedPngBlob) return;
      const aspect=$('#genImageAspect')?.value||'16:9';
      const prompt=$('#genImagePrompt')?.value||'';
      const file=new File([lastGeneratedPngBlob], 'generated-frame.png', {type:'image/png'});
      openAiVideoStudioWorkspace({
        mode: 'image-to-video',
        imageFile: file,
        aspectRatio: aspect,
        prompt,
      });
      announce('Image loaded into AI Video Studio in Image to Video mode. Describe your video and press Generate AI Video.');
    });

    // Editor Extend Video, Merge Another Clip, Extract Audio, AI Voice-over, AI Music & AI SFX
    $('#btnExtendVideo')?.addEventListener('click', ()=>{
      const box=$('#extendVideoBox');
      if (!box) return;
      box.classList.toggle('hidden');
      if (!box.classList.contains('hidden')) { syncStudioModelLists(); $('#extendVideoHeading')?.focus(); }
    });
    $('#btnCancelExtendVideo')?.addEventListener('click', ()=>$('#extendVideoBox')?.classList.add('hidden'));
    $('#btnRunExtendVideo')?.addEventListener('click', runExtendVideoFlow);
    $('#btnAppendVideoFile')?.addEventListener('click', ()=>{
      if (!project.videoFile) { announce('Upload or generate a video first.', true); return; }
      $('#fileAppendVideo')?.click();
    });
    $('#fileAppendVideo')?.addEventListener('change', (e)=>{
      const fs=[...(e.target.files||[])]; e.target.value='';
      if (fs.length) appendAnotherVideoClip(fs);
    });
    $('#btnExtractVideoAudio')?.addEventListener('click', ()=>{
      if (!project.videoFile) { announce('Upload or generate a video first.', true); return; }
      extractAudioFromVideoBlob(project.videoFile, false, $('#reverseStatus'));
    });
    $('#btnOpenAiVoiceover')?.addEventListener('click', ()=>{
      const box=$('#aiVoiceoverBox');
      if (!box) return;
      box.classList.toggle('hidden');
      if (!box.classList.contains('hidden')) { syncStudioModelLists(); $('#aiVoHeading')?.focus(); }
    });
    $('#btnCancelAiVoiceover')?.addEventListener('click', ()=>$('#aiVoiceoverBox')?.classList.add('hidden'));
    $('#btnRunAiVoiceover')?.addEventListener('click', runAiVoiceoverInEditor);
    $('#btnOpenAiMusic')?.addEventListener('click', ()=>{
      const box=$('#aiMusicBox');
      if (!box) return;
      box.classList.toggle('hidden');
      if (!box.classList.contains('hidden')) { syncStudioModelLists(); $('#aiMusicHeading')?.focus(); }
    });
    $('#btnCancelAiMusic')?.addEventListener('click', ()=>$('#aiMusicBox')?.classList.add('hidden'));
    $('#btnRunAiMusic')?.addEventListener('click', runAiMusicInEditor);
    $('#btnOpenAiSfx')?.addEventListener('click', ()=>{
      const box=$('#aiSfxBox');
      if (!box) return;
      box.classList.toggle('hidden');
      if (!box.classList.contains('hidden')) { syncStudioModelLists(); $('#aiSfxHeading')?.focus(); }
    });
    $('#btnCancelAiSfx')?.addEventListener('click', ()=>$('#aiSfxBox')?.classList.add('hidden'));
    $('#btnRunAiSfx')?.addEventListener('click', runAiSfxInEditor);

    $('#homeOpenProject').addEventListener('click', ()=>openProjectById(null));
    $('#homeLibrary').addEventListener('click', ()=>{ location.hash='#/library'; });
    $('#homeHelp').addEventListener('click', ()=>$('#helpDialog').showModal());
    $('#noProjectUpload').addEventListener('click', ()=>$('#fileVideo').click());
    $('#noProjectOpen').addEventListener('click', ()=>openProjectById(null));
    $$('#mainNav a').forEach(a => a.addEventListener('click', e => { e.preventDefault(); location.hash = a.getAttribute('href'); }));
    for (const key of Object.keys(EDITOR_PANELS)) document.getElementById('tab-'+key)?.addEventListener('click', () => {
      if (!hasProject()) { announce('Upload a video first.', true); return; }
      if (currentView !== 'editor') openEditor();
      showEditorPanel(key);
    });
    $('#subVoiceover')?.addEventListener('click', ()=>showAudioSub('voiceover'));
    $('#subMusic')?.addEventListener('click', ()=>showAudioSub('music'));
    $('#subSfx')?.addEventListener('click', ()=>showAudioSub('sfx'));
    window.addEventListener('hashchange', route);

    $('#btnCloseHelp').addEventListener('click', ()=>$('#helpDialog').close());
    $('#btnCloseHelp2').addEventListener('click', ()=>$('#helpDialog').close());
    $('#helpDialog').addEventListener('click', (e)=>{ if(e.target===e.currentTarget) e.currentTarget.close(); });

    $('#confirmDialog').addEventListener('click', (e)=>{ if(e.target===e.currentTarget) e.currentTarget.close(); });
    $('#btnConfirmClose').addEventListener('click', ()=>$('#confirmDialog').close());
    $('#btnConfirmCancel').addEventListener('click', ()=>$('#confirmDialog').close());
    $('#btnConfirmApply').addEventListener('click', ()=>{ $('#confirmDialog').close(); if(confirmCallback) confirmCallback(); confirmCallback=null; });

    $('#recordDialog').addEventListener('click', (e)=>{ if(e.target===e.currentTarget) e.currentTarget.close(); });
    $('#btnCloseRecord').addEventListener('click', ()=>{ stopRecording(); discardPendingRecording(true); });
    $('#recordDialog').addEventListener('close', stopRecording);
    $('#recordDialog').addEventListener('cancel', stopRecording);
    $('#btnStartRecording').addEventListener('click', startRecording);
    $('#btnStopRecordingDialog').addEventListener('click', stopRecording);
    $('#btnApplyRecord').addEventListener('click', applyPendingRecording);
    $('#btnPreviewRecordEffect').addEventListener('click', previewRecordEffect);
    $('#btnDiscardRecord').addEventListener('click', ()=>discardPendingRecording(false));
    $('#btnStartVideoRecording').addEventListener('click', startVideoRecording);
    $('#btnStopVideoRecording').addEventListener('click', stopVideoRecording);
    $('#btnApplyVideoRecord').addEventListener('click', applyVideoRecording);
    $('#btnDiscardVideoRecord').addEventListener('click', ()=>discardVideoRecording(false));
    $('#btnCloseVideoRecord').addEventListener('click', ()=>closeVideoRecordDialog());
    $('#videoRecordDialog').addEventListener('cancel', ()=>closeVideoRecordDialog());
    $('#recordDialog').addEventListener('cancel', ()=>discardPendingRecording(true));
    $('#btnRecordVO').addEventListener('click', openRecordDialog);
    $('#btnStopVO').addEventListener('click', stopRecording);

    document.addEventListener('change', e => {
      if (e.target.matches('input,select')) autoSave();
    });
    // File inputs
    $('#fileVideo').addEventListener('change', (e)=>{ const f=e.target.files[0]; if(f) loadVideoFile(f); });
    $('#btnReconnectVideo').addEventListener('click', ()=>$('#fileVideoReconnect').click());
    $('#fileVideoReconnect').addEventListener('change', (e)=>{ const f=e.target.files[0]; e.target.value=''; if(f) reconnectVideoFile(f); });
    // Where a song, sound effect or voice-over lands. The spot is taken when
    // the user asks for the sound, not when the file dialog closes: a playing
    // video keeps running behind the dialog, so uploads used to land seconds
    // after the place the user stopped at, and an Add SFX choice left over
    // from a cancelled dialog could turn the next song into a sound effect.
    let pendingAudioType = 'music';
    let pendingAudioAt = null;
    function pickAudioInsertPoint(type, at) {
      pendingAudioType = type || 'music';
      if (video && !video.paused) pauseVideo();
      pendingAudioAt = Number.isFinite(at) ? at : Number.isFinite(video && video.currentTime) ? video.currentTime : 0;
    }
    function takeAudioInsertPoint(fallbackType) {
      const at = pendingAudioAt;
      const type = fallbackType || pendingAudioType;
      pendingAudioAt = null;
      pendingAudioType = 'music';
      return { at: at === null ? ((video && video.currentTime) || 0) : at, type };
    }
    $('#fileAudio').addEventListener('change', async (e)=>{ const f=e.target.files[0]; const point=takeAudioInsertPoint(); if(f) { await addAudioFile(f,point.type,point.at); } e.target.value=''; });
    $('#fileVoiceover').addEventListener('change', async (e)=>{ const f=e.target.files[0]; const point=takeAudioInsertPoint('voiceover'); if(f) { await addAudioFile(f,'voiceover',point.at); } e.target.value=''; });

    $('#btnUploadVideoEditor').addEventListener('click', ()=>$('#fileVideo').click());
    $('#btnAddMusic').addEventListener('click', ()=>openSoundLibrary('music'));
    $('#btnAddMusic2').addEventListener('click', ()=>openSoundLibrary('music'));
    $('#btnImportAudioEditor').addEventListener('click', ()=>{ pickAudioInsertPoint('music'); $('#fileAudio').click(); });
    $('#btnAddSfx').addEventListener('click', ()=>openSoundLibrary('sfx'));
    $('#soundLibraryDialog').addEventListener('close',stopLibraryPreview);
    $('#soundLibraryFiles').addEventListener('click',()=>{
      $('#soundLibraryDialog').close(); pickAudioInsertPoint(libraryKind,libraryPosition); $('#fileAudio').click();
    });
    $('#soundLibraryBrowse').addEventListener('click',()=>{
      $('#soundLibraryCatalog').classList.remove('hidden');
      $('#soundLibraryBrowse').setAttribute('aria-expanded','true');
      renderSoundLibrary(); $('#soundLibrarySearch').focus();
    });
    $('#soundLibrarySearch').addEventListener('input',renderSoundLibrary);
    $('#selLoopMusic').addEventListener('click',()=>extendSelectedAudio(true));
    $('#selRepeatVoice').addEventListener('click',()=>extendSelectedAudio(false));
    $('#btnAddVoiceover').addEventListener('click', openRecordDialog);
    $('#btnImportVoiceover').addEventListener('click', ()=>{ pickAudioInsertPoint('voiceover'); $('#fileVoiceover').click(); });
    $('#btnImportVO2').addEventListener('click', ()=>{ pickAudioInsertPoint('voiceover'); $('#fileVoiceover').click(); });

    // Video controls
    const jumpToTimelineTime = () => {
      const text = $('#timelineJump').value.trim();
      if (isExporting || !project.videoFile) return;
      if (!/^(?:\d+:){0,2}\d+(?:\.\d+)?$/.test(text)) { announce('Enter seconds or a time like 01:20.',true); return; }
      const time = parseTime(text), total = VoiceCutCore.retainedDuration(project);
      if (!Number.isFinite(time) || time>total) { announce(`Enter a timeline position up to ${formatTimeVerbose(total)}.`,true); return; }
      video.pause(); markedPreviewEnd = null;
      seekTo(playerTimeForKept(time));
      announce(`Timeline position ${formatTimeVerbose(time)}.`);
    };
    $('#btnTimelineJump').addEventListener('click',jumpToTimelineTime);
    $('#timelineJump').addEventListener('keydown',e=>{ if(e.key==='Enter') {e.preventDefault();jumpToTimelineTime();} });
    $('#btnPlay').addEventListener('click', playVideo);
    $('#btnPause').addEventListener('click', pauseVideo);
    $('#btnStop').addEventListener('click', stopVideo);
    $('#btnSkipBack').addEventListener('click', skipBack);
    $('#btnSkipForward').addEventListener('click', skipForward);
    $('#btnPrevFrame').addEventListener('click', prevFrame);
    $('#btnNextFrame').addEventListener('click', nextFrame);
    $('#btnFullscreen').addEventListener('click', ()=>{ if(video.requestFullscreen) video.requestFullscreen(); });
    $('#skipAmountSelect').addEventListener('change', (e)=>{ project.skipAmount=parseInt(e.target.value); $('#settingDefaultSkip').value=e.target.value; announce(`Skip amount set to ${e.target.value} seconds.`); });
    $('#playbackSpeedSelect').addEventListener('change', (e)=>{ project.playbackSpeed=parseFloat(e.target.value); video.playbackRate=project.playbackSpeed; announce(`Playback speed set to ${e.target.value}x.`); });

    $('#btnSplitVideo').addEventListener('click', splitVideo);
    $('#btnHomeTrim').addEventListener('click', ()=>{ showEditorPanel('edit'); });
    $('#btnHomeSplit').addEventListener('click', splitVideo);
    initMarkedClipPanel();
    $('#btnSaveExitEditor').addEventListener('click', async () => {
      if (isExporting || editorAgentBusy || cleanupBusy || dialogueBusy || captionRequestBusy || isRecording || videoRecording) { announce('Finish the current operation first.', true); return; }
      const button = $('#btnSaveExitEditor'); button.disabled = true;
      try {
        if (project.videoFile) { dirty = true; await silentSave(); }
        location.hash = '#/home';
      } catch { announce('Could not save the project. You are still in the editor.', true); }
      finally { button.disabled = false; }
    });
    $('#btnMarkStart').addEventListener('click', markStartPoint);
    $('#btnMarkEnd').addEventListener('click', markEndPoint);
    $('#btnClearMarks').addEventListener('click', clearMarks);
    $('#btnDeleteMarked').addEventListener('click', deleteMarkedPart);
    $('#btnSplitMarked').addEventListener('click', splitMarkedPart);
    $('#btnKeepMarked').addEventListener('click', keepMarkedPart);
    $('#btnReverseVideo').addEventListener('click', reverseVideoViaServer);
    $('#btnMergeAudio').addEventListener('click', mergeAudioClips);
    $('#btnApplyVolumeAll').addEventListener('click', applyVolumeToAllMusic);
    $('#btnTrimStart').addEventListener('click', trimStart);
    $('#btnTrimEnd').addEventListener('click', trimEnd);
    $('#btnSetStart').addEventListener('click', ()=>{ project.trimStart=video.currentTime; renderAll(); pushHistory(); announce(`Start set to ${formatTimeVerbose(project.trimStart)}`); });
    $('#btnSetEnd').addEventListener('click', ()=>{ project.trimEnd=video.currentTime; renderAll(); pushHistory(); announce(`End set to ${formatTimeVerbose(project.trimEnd)}`); });
    $('#btnDecStart').addEventListener('click', ()=>{ project.trimStart=Math.max(0,project.trimStart-1); renderAll(); pushHistory(); });
    $('#btnIncStart').addEventListener('click', ()=>{ project.trimStart=Math.min(project.trimEnd-0.5, project.trimStart+1); renderAll(); pushHistory(); });
    $('#btnDecEnd').addEventListener('click', ()=>{ project.trimEnd=Math.max(project.trimStart+0.5, (project.trimEnd||project.duration)-1); renderAll(); pushHistory(); });
    $('#btnIncEnd').addEventListener('click', ()=>{ project.trimEnd=Math.min(project.duration, (project.trimEnd||project.duration)+1); renderAll(); pushHistory(); });
    $('#trimStartInput').addEventListener('change', (e)=>{ const value=parseTime(e.target.value); if (!Number.isFinite(value) || value<0 || value>=(project.trimEnd||project.duration)) { announce('Start must be before end and within the video.',true); renderAll(); return; } project.trimStart=value; renderAll(); pushHistory(); });
    $('#trimEndInput').addEventListener('change', (e)=>{ const value=parseTime(e.target.value); if (!Number.isFinite(value) || value<=project.trimStart || value>project.duration) { announce('End must be after start and within the video.',true); renderAll(); return; } project.trimEnd=value; renderAll(); pushHistory(); });

    $('#btnDeleteSection').addEventListener('click', ()=>{
      if (!selectedClipId) { announce('No section selected. Select a video segment first.'); return; }
      deleteClip(selectedClipId);
    });
    $('#btnDeleteRange').addEventListener('click', ()=>{
      try{
        const ds=parseTime($('#delRangeStart').value), de=parseTime($('#delRangeEnd').value);
        const pieces=VoiceCutCore.deleteRange(project,ds,de);
        project.segments=pieces.map(s=>({...s,id:uid(),label:'Segment'}));
        syncTrimEndToSegments();
        selectedClipId=null; pushHistory(); renderAll();
        announce('Selected range deleted successfully. Undo is available.');
      }catch(e){ announce(e.message,true); }
    });
    $('#btnApplySpeedRange').addEventListener('click', ()=>{
      try{
        let ss=parseTime($('#speedRangeStart').value), se=parseTime($('#speedRangeEnd').value);
        const rate=parseFloat($('#speedRangeRate').value);
        if (!Number.isFinite(ss) || !Number.isFinite(se)) throw new Error('Type a valid start and end time.');
        let swapped=false;
        if (ss>se) { const t=ss; ss=se; se=t; swapped=true; }
        const swapNote=swapped?'Start was after end, so I swapped them. ':'';
        if (rate===1) {
          const before=project.speedRanges.length;
          project.speedRanges=project.speedRanges.filter(s=>!(ss<s.end-0.001&&se>s.start+0.001));
          const removed=before-project.speedRanges.length;
          pushHistory(); renderAll();
          announce(swapNote+(removed?`Removed ${removed} speed change${removed===1?'':'s'}. Back to normal speed.`:'That part already plays at normal speed.'));
          return;
        }
        const pieces=VoiceCutCore.addSpeedRange(project,ss,se,rate);
        project.speedRanges=pieces.map(s=>s.id?{...s}:{...s,id:uid()});
        pushHistory(); renderAll();
        announce(swapNote+`Speed ${rate}x applied from ${formatTimeVerbose(ss)} to ${formatTimeVerbose(se)}. Timeline is now ${formatTimeVerbose(VoiceCutCore.retainedDuration(project))}.`);
      }catch(e){ announce(e.message,true); }
    });
    $('#btnSpeedMarkStart').addEventListener('click', ()=>{
      if (!project.videoFile && !project.duration) { announce('Upload a video first.', true); return; }
      const pos=Math.round(video.currentTime*100)/100;
      $('#speedRangeStart').value=formatTime(pos);
      announce(`Speed start set to ${formatTimeVerbose(pos)}. Now play to where the fast part ends and press Speed End Here.`);
    });
    $('#btnSpeedMarkEnd').addEventListener('click', ()=>{
      if (!project.videoFile && !project.duration) { announce('Upload a video first.', true); return; }
      const pos=Math.round(video.currentTime*100)/100;
      $('#speedRangeEnd').value=formatTime(pos);
      const ss=parseTime($('#speedRangeStart').value);
      const warn=Number.isFinite(ss)&&pos<ss-0.001?' That is before the start. I will fix the order when you press Apply Speed.':' Pick a speed and press Apply Speed.';
      announce(`Speed end set to ${formatTimeVerbose(pos)}.${warn}`);
    });
    $('#speedRangesList').addEventListener('click', (e)=>{
      const b=e.target.closest?e.target.closest('[data-delete-speed]'):null;
      if (!b) return;
      const id=b.getAttribute('data-delete-speed');
      project.speedRanges=project.speedRanges.filter(s=>String(s.id)!==id);
      pushHistory(); renderAll();
      announce('Speed change deleted. Timeline updated.');
    });
    $('#btnKeepSection').addEventListener('click', ()=>{
      if (!selectedClipId) { announce('No section selected.'); return; }
      const seg = project.segments.find(s=>s.id===selectedClipId);
      if (seg) {
        project.trimStart=seg.start;
        project.trimEnd=seg.end;
        project.segments=[{id:uid(), start:seg.start, end:seg.end, label:'Kept Section'}];
        pushHistory(); renderAll(); announce(`Kept selected section from ${formatTimeVerbose(seg.start)} to ${formatTimeVerbose(seg.end)}.`);
      }
    });
    $('#btnDuplicateSegment').addEventListener('click', ()=>{
      if (!selectedClipId) { announce('No segment selected.'); return; }
      const seg = project.segments.find(s=>s.id===selectedClipId);
      if (seg) {
        project.markStart = Math.max(project.trimStart || 0, seg.start);
        project.markEnd = Math.min(project.trimEnd || project.duration, seg.end);
        try { announce(applyMarkedCommand('prepend', 1)); } catch(error) { announce(error.message, true); }
      } else {
        const clip = project.clips.find(c=>c.id===selectedClipId);
        if (clip) {
          const newClip = {...clip, id:uid(), name:clip.name+' Copy', startTime:clip.startTime + 5};
          project.clips.push(newClip);
          createAudioNodeForClip(newClip);
          pushHistory(); renderAll(); announce(`${clip.name} duplicated.`);
        }
      }
    });
    $('#btnCrop').addEventListener('click', ()=>{ showEditorPanel('edit',true); $('#section-edit').scrollIntoView({behavior:'smooth'}); $('#cropPreset').focus(); announce('Crop settings.'); });
    $('#btnRotate').addEventListener('click', ()=>{ showEditorPanel('edit',true); $('#section-edit').scrollIntoView({behavior:'smooth'}); $('#rotateAngle').focus(); announce('Rotation settings.'); });
    $('#btnFreezeFrame').addEventListener('click', ()=>{ if (VoiceCutCore.openingRanges(project).length) { announce('Remove opening copies before adding freeze frames.', true); return; } showEditorPanel('edit',true); $('#section-edit').scrollIntoView({behavior:'smooth'}); $('#freezeSeconds').focus(); announce('Freeze frame settings.'); });
    $('#cropPreset').addEventListener('change',(e)=>{project.crop.preset=e.target.value;pushHistory();renderAll();announce(`Crop set to ${e.target.selectedOptions[0].textContent}. Applied at export.`);});
    for(const id of ['cropX','cropY','cropW','cropH']){$('#'+id).addEventListener('change',()=>{
      const v={x:Number($('#cropX').value),y:Number($('#cropY').value),w:Number($('#cropW').value),h:Number($('#cropH').value)};
      try{
        if(video.videoWidth)VoiceCutCore.cropRect('custom',video.videoWidth,video.videoHeight,v);
        else if(!(v.x>=0&&v.y>=0&&v.w>0&&v.h>0&&v.x+v.w<=100.01&&v.y+v.h<=100.01))throw new Error('Crop values must be percentages inside the frame.');
        project.crop={...project.crop,...v};
        pushHistory();renderAll();announce('Custom crop area saved. Applied at export.');
      }catch(err){announce(err.message,true);renderAll();}
    });}
    $('#rotateAngle').addEventListener('change',(e)=>{project.rotation=Number(e.target.value);pushHistory();renderAll();announce(`Rotation set to ${e.target.selectedOptions[0].textContent}. Applied at export.`);});
    $('#btnAddFreeze').addEventListener('click',()=>{
      if(!project.videoUrl){announce('Upload a video first.',true);return;}
      const hold=Math.max(1,Math.min(10,Math.round(Number($('#freezeSeconds').value)||2)));
      if (VoiceCutCore.openingRanges(project).length) { announce('Remove opening copies before adding freeze frames.', true); return; }
      project.freezes.push({id:uid(),at:video.currentTime,hold});
      pushHistory();renderAll();announce(`Freeze frame added at ${formatTimeVerbose(video.currentTime)} for ${hold} seconds.`);
    });
    $('#settingPlaybackSpeed').addEventListener('change',(e)=>{savePrefs({playbackSpeed:e.target.value});project.playbackSpeed=Number(e.target.value);video.playbackRate=project.playbackSpeed;$('#playbackSpeedSelect').value=e.target.value;announce(`Default playback speed ${e.target.value}x.`);});
    $('#settingExportResolution').addEventListener('change',(e)=>{savePrefs({exportResolution:e.target.value});project.resolution=e.target.value;updateExportSummary();renderAll();announce(`Default export quality ${e.target.value}p.`);});
    $('#settingCaptionLanguage').addEventListener('change',(e)=>{savePrefs({captionLanguage:e.target.value});$('#captionLanguage').value=e.target.value;announce('Preferred caption language saved.');});
    $('#settingCaptionPreview').addEventListener('change',(e)=>{savePrefs({captionPreview:e.target.checked});captionDefaults();project.captionSettings.preview=e.target.checked;announce(`Caption preview ${e.target.checked?'on':'off'}.`);});
    $('#settingCaptionBurn').addEventListener('change',(e)=>{savePrefs({captionBurn:e.target.checked});captionDefaults();project.captionSettings.burnIn=e.target.checked;announce(`Burned-in captions ${e.target.checked?'on':'off'}.`);});
    $('#btnCheckUpdates').addEventListener('click',()=>checkForUpdates());
    $('#settingNotifications').addEventListener('change',async(e)=>{
      const on=e.target.checked;
      savePrefs({notifications:on});
      if(on){
        let granted=false;
        try{
          if(window.flutter_inappwebview&&window.flutter_inappwebview.callHandler){granted=(await window.flutter_inappwebview.callHandler('requestNotificationPermission'))===true;}
          else if('Notification' in window){granted=(await Notification.requestPermission())==='granted';}
        }catch(err){granted=false;}
        if(!granted){savePrefs({notifications:false});e.target.checked=false;announce('Notifications were not allowed. In-app announcements still work.',true);return;}
      }
      announce(on?'Completion notifications on. You will be notified when long jobs finish while the app is in the background.':'Completion notifications off.');
    });

    // Original audio
    $('#origVolumeSlider').addEventListener('input', (e)=>{ setOriginalTrackVolume(parseInt(e.target.value)); $('#origVolumeNumber').value=e.target.value; $('#origVolumeText').textContent=e.target.value+'%'; e.target.setAttribute('aria-valuetext', `Volume ${e.target.value} percent`); });
    $('#origVolumeSlider').addEventListener('change', (e)=>{ pushHistory(); renderAll(); announce(`Original audio volume changed to ${e.target.value} percent.`); });
    $('#origVolumeNumber').addEventListener('change', (e)=>{ setOriginalTrackVolume(parseInt(e.target.value)); $('#origVolumeSlider').value=e.target.value; pushHistory(); renderAll(); });
    $('#origVolDec').addEventListener('click', ()=>{ setOriginalTrackVolume(originalTrackVolume()-5); $('#origVolumeSlider').value=project.originalAudio.volume; $('#origVolumeNumber').value=project.originalAudio.volume; pushHistory(); renderAll(); announce(`Original audio volume ${project.originalAudio.volume} percent.`); });
    $('#origVolInc').addEventListener('click', ()=>{ setOriginalTrackVolume(originalTrackVolume()+5); $('#origVolumeSlider').value=project.originalAudio.volume; $('#origVolumeNumber').value=project.originalAudio.volume; pushHistory(); renderAll(); announce(`Original audio volume ${project.originalAudio.volume} percent.`); });
    $('#btnMuteOrig').addEventListener('click', ()=>{ toggleOriginalTrackMute(); pushHistory(); renderAll(); announce(originalTrackMuted()?'Original audio muted.':'Original audio unmuted.'); });
    $('#origNoiseReduction').addEventListener('change', (e)=>{ project.originalAudio.noiseReduction=e.target.value; applyOriginalNR(); pushHistory(); renderAll(); announce(`Noise reduction set to ${e.target.value}.`); $('#noiseReductionStatus').textContent=(e.target.value==='off'?'Noise reduction off. Original sound untouched.':`Noise reduction enabled. ${e.target.value} strength.`); });
    $('#globalNoiseReduction').addEventListener('change', (e)=>{ project.originalAudio.noiseReduction=e.target.value; $('#origNoiseReduction').value=e.target.value; applyOriginalNR(); pushHistory(); renderAll(); announce(`Noise reduction set to ${e.target.value}.`); $('#noiseReductionStatus').textContent=(e.target.value==='off'?'Noise reduction off. Original sound untouched.':`Noise reduction enabled. ${e.target.value} strength.`); });
    $('#btnOrigFadeIn').addEventListener('click', ()=>{ project.originalAudio.fadeIn = project.originalAudio.fadeIn?0:2; if (project.originalAudio.enhanced) project.originalAudio.enhancedUsesOriginalFades=true; pushHistory(); renderAll(); announce(`Original audio fade in ${project.originalAudio.fadeIn} seconds.`); });
    $('#btnOrigFadeOut').addEventListener('click', ()=>{ project.originalAudio.fadeOut = project.originalAudio.fadeOut?0:2; if (project.originalAudio.enhanced) project.originalAudio.enhancedUsesOriginalFades=true; pushHistory(); renderAll(); announce(`Original audio fade out ${project.originalAudio.fadeOut} seconds.`); });
    $('#btnOrigAIEnhance').addEventListener('click', ()=>{
      const level = $('#origNoiseReduction').value;
      if (level==='off') { announce('Set noise reduction to Light, Medium, Strong, Voice Focus or Ultra first.', true); return; }
      enhanceOriginalVideoAudioWithAI(level);
    });

    // Selected clip
    $('#selPlay').addEventListener('click', ()=>{ if(selectedClipId) playClipPreview(selectedClipId); });
    $('#selPause').addEventListener('click', ()=>{
      if(selectedClipId){ const n=audioNodes.get(selectedClipId); if(n) n.element.pause(); announce('Clip paused.'); }
    });
    $('#selTrim').addEventListener('click', ()=>announce('Use start and end time inputs to trim selected clip.'));
    $('#selReverse').addEventListener('click', reverseSelectedClipAudio);
    $('#selSplit').addEventListener('click', ()=>{
      if(!selectedClipId) return;
      const clip=project.clips.find(c=>c.id===selectedClipId);
      if(!clip) return;
      const pos=video.currentTime;
      if(pos<=clip.startTime || pos>=clip.startTime + (clip.duration - clip.trimStart - clip.trimEnd)) { announce('Split position outside clip.'); return; }
      const offset = pos - clip.startTime;
      const newClip = {...clip, id:uid(), name:clip.name+' B', startTime:pos, trimStart: clip.trimStart + offset, duration:clip.duration};
      clip.trimEnd = clip.duration - (clip.trimStart + offset);
      clip.name = clip.name+' A';
      project.clips.push(newClip);
      createAudioNodeForClip(newClip);
      pushHistory(); renderAll(); announce(`Clip split at ${formatTimeVerbose(pos)}.`);
    });
    $('#selMoveEarlier').addEventListener('click', ()=>{
      const clip=project.clips.find(c=>c.id===selectedClipId); if(!clip) return;
      clip.startTime=Math.max(0, clip.startTime-1); pushHistory(); renderAll(); announce(`Moved earlier to ${formatTimeVerbose(clip.startTime)}.`);
    });
    $('#selMoveLater').addEventListener('click', ()=>{
      const clip=project.clips.find(c=>c.id===selectedClipId); if(!clip) return;
      clip.startTime=Math.min((project.trimEnd||project.duration), clip.startTime+1); pushHistory(); renderAll(); announce(`Moved later to ${formatTimeVerbose(clip.startTime)}.`);
    });
    $('#selMoveToCurrent').addEventListener('click', ()=>{
      const clip=project.clips.find(c=>c.id===selectedClipId); if(!clip) return;
      clip.startTime=keptTimeAt(video.currentTime); pushHistory(); renderAll(); announce(`Moved to current position ${formatTimeVerbose(clip.startTime)}.`);
    });
    $('#selReplaceAudio').addEventListener('click', ()=>{
      const clip=project.clips.find(c=>c.id===selectedClipId && (c.type==='music' || c.type==='sfx') && !c.isEnhancedOriginal);
      if (!clip || isExporting) { announce('Select a music track or sound effect to replace.',true); return; }
      replaceAudioTarget=clip.id;$('#fileReplaceAudio').click();
    });
    $('#fileReplaceAudio').addEventListener('change', async e=>{
      const file=e.target.files[0], id=replaceAudioTarget;replaceAudioTarget=null;e.target.value='';
      if (file && id) await replaceAudioFile(id,file);
    });
    $('#selMute').addEventListener('click', ()=>{ if(selectedClipId) toggleMuteClip(selectedClipId); });
    $('#selDelete').addEventListener('click', ()=>{ if(selectedClipId) deleteClip(selectedClipId); });
    $('#selDuplicate').addEventListener('click', ()=>{
      const clip=project.clips.find(c=>c.id===selectedClipId); if(!clip) return;
      const newClip={...clip, id:uid(), name:clip.name+' Copy', startTime:clip.startTime+2}; project.clips.push(newClip); createAudioNodeForClip(newClip); pushHistory(); renderAll(); announce(`${clip.name} duplicated.`);
    });
    $('#selAIEnhance').addEventListener('click', ()=>{
      if (!selectedClipId) { announce('No clip selected.', true); return; }
      const level = $('#selNoiseReduction')?.value || 'medium';
      enhanceAudioClipWithAI(selectedClipId, level);
    });
    $('#selStartTime').addEventListener('change', (e)=>{
      const clip=project.clips.find(c=>c.id===selectedClipId); if(!clip) return;
      // Letters stored NaN as the clip position, which silently hid the track
      // and poisoned saved projects; a blank box parsed as 0 and jumped the
      // clip to the start. Reject both and show the stored value again.
      const blank = !String(e.target.value || '').trim();
      const value=parseTime(e.target.value);
      if (blank || !Number.isFinite(value) || value < 0) {
        announce('Enter a start time such as 1:05 or 65.', true);
        renderSelectedClip();
        return;
      }
      clip.startTime=value; pushHistory(); renderAll(); announce(`Start time set to ${formatTimeVerbose(clip.startTime)}.`);
    });
    $('#selEndTime').addEventListener('change', (e)=>{
      const clip=project.clips.find(c=>c.id===selectedClipId); if(!clip) return;
      const newEnd=parseTime(e.target.value);
      const newDur=newEnd - clip.startTime;
      const maxDur=Math.max(0.05, clip.duration - clip.trimStart);
      if(!Number.isFinite(newEnd) || newDur<=0.05) {
        announce('Enter an end time later than the start time, for example 1:20 or 80.', true);
        renderSelectedClip();
        return;
      }
      clip.trimEnd = Math.max(0, clip.duration - clip.trimStart - Math.min(maxDur, newDur)); pushHistory(); renderAll();
    });
    $('#selVolumeSlider').addEventListener('input', (e)=>{ $('#selVolumeNumber').value=e.target.value; $('#selVolumeText').textContent=e.target.value+'%'; e.target.setAttribute('aria-valuetext', `Volume ${e.target.value} percent`); if(selectedClipId){ const clip=project.clips.find(c=>c.id===selectedClipId); if(clip){ const val=parseInt(e.target.value); if(clip.isEnhancedOriginal) setOriginalTrackVolume(val); else clip.volume=val; const muted=clip.muted || (clip.isEnhancedOriginal && originalTrackMuted()); const n=audioNodes.get(clip.id); if(n){ if(audioContext) n.gain.gain.cancelScheduledValues(audioContext.currentTime); n.gain.gain.value=muted?0:originalClipVolume(clip)/100; } } } });
    $('#selVolumeSlider').addEventListener('change', (e)=>{ updateSelectedClipVolume(parseInt(e.target.value)); pushHistory(); });
    $('#selVolumeNumber').addEventListener('change', (e)=>{ updateSelectedClipVolume(parseInt(e.target.value)); pushHistory(); });
    $('#selVolDec').addEventListener('click', ()=>{ const clip=project.clips.find(c=>c.id===selectedClipId); if(!clip) return; updateSelectedClipVolume(Math.max(0,clip.volume-5)); pushHistory(); });
    $('#selVolInc').addEventListener('click', ()=>{ const clip=project.clips.find(c=>c.id===selectedClipId); if(!clip) return; updateSelectedClipVolume(Math.min(100,clip.volume+5)); pushHistory(); });
    $('#selApplyClipOnly').addEventListener('click', ()=>applyVolumeToScope('clip'));
    $('#selApplyTrack').addEventListener('click', ()=>applyVolumeToScope('track'));
    $('#selApplyAllMusic').addEventListener('click', ()=>applyVolumeToScope('allMusic'));
    $('#selApplyAllAudio').addEventListener('click', ()=>applyVolumeToScope('allAudio'));
    $('#selNoiseReduction').addEventListener('change', (e)=>{
      const clip=project.clips.find(c=>c.id===selectedClipId); if(!clip) return; clip.noiseReduction=e.target.value; createAudioNodeForClip(clip); pushHistory(); renderAll(); announce(`Noise reduction for ${clip.name} set to ${e.target.value}.`);
    });
    $('#selFadeIn').addEventListener('change', (e)=>{ const clip=project.clips.find(c=>c.id===selectedClipId); if(!clip) return; clip.fadeIn=parseFloat(e.target.value); pushHistory(); renderAll(); announce(`Fade in set to ${e.target.value} seconds.`); });
    $('#selFadeOut').addEventListener('change', (e)=>{ const clip=project.clips.find(c=>c.id===selectedClipId); if(!clip) return; clip.fadeOut=parseFloat(e.target.value); pushHistory(); renderAll(); announce(`Fade out set to ${e.target.value} seconds.`); });

    // Effects
    // Fades only ever touch the selected music or voice-over track. With
    // nothing selected the change is refused out loud instead of silently
    // landing on whichever track happened to be picked last.
    $('#fadeInSelect').addEventListener('change', (e)=>{ const clip=project.clips.find(c=>c.id===selectedClipId); if(!clip){ announce('Select a music or voice-over track first, then set its fade in.', true); renderAll(); return; } clip.fadeIn=parseFloat(e.target.value); pushHistory(); renderAll(); announce(`Fade in set to ${clip.fadeIn} seconds on ${clip.name}.`); });
    $('#fadeOutSelect').addEventListener('change', (e)=>{ const clip=project.clips.find(c=>c.id===selectedClipId); if(!clip){ announce('Select a music or voice-over track first, then set its fade out.', true); renderAll(); return; } clip.fadeOut=parseFloat(e.target.value); pushHistory(); renderAll(); announce(`Fade out set to ${clip.fadeOut} seconds on ${clip.name}.`); });
    if ($('#musicAutoFadeToggle')) $('#musicAutoFadeToggle').addEventListener('change', (e)=>{ project.musicAutoFade = { enabled: !!e.target.checked, duration: Number(project.musicAutoFade?.duration) || 2 }; pushHistory(); renderAll(); announce(`Automatic background music fade out at the end of the video ${project.musicAutoFade.enabled ? 'on' : 'off'}.`); });
    if ($('#musicAutoFadeDuration')) $('#musicAutoFadeDuration').addEventListener('change', (e)=>{ project.musicAutoFade = { enabled: project.musicAutoFade?.enabled === true, duration: parseFloat(e.target.value) || 2 }; pushHistory(); renderAll(); announce(`Automatic music fade out lasts ${project.musicAutoFade.duration} seconds.`); });
    $('#fadeInCustom').addEventListener('input', (e)=>{ const v=e.target.value; $('#fadeInCustomVal').textContent=v+'s'; $('#fadeInCustom').setAttribute('aria-valuetext',`Fade in ${v} seconds`); if(selectedClipId){ const clip=project.clips.find(c=>c.id===selectedClipId); if(clip) clip.fadeIn=parseFloat(v); } });
    $('#fadeInCustom').addEventListener('change', ()=>{ if(selectedClipId){ const clip=project.clips.find(c=>c.id===selectedClipId); if(clip){ pushHistory(); renderAll(); announce(`Fade in set to ${clip.fadeIn} seconds.`); } } });
    $('#fadeOutCustom').addEventListener('input', (e)=>{ const v=e.target.value; $('#fadeOutCustomVal').textContent=v+'s'; $('#fadeOutCustom').setAttribute('aria-valuetext',`Fade out ${v} seconds`); if(selectedClipId){ const clip=project.clips.find(c=>c.id===selectedClipId); if(clip) clip.fadeOut=parseFloat(v); } });
    $('#fadeOutCustom').addEventListener('change', ()=>{ if(selectedClipId){ const clip=project.clips.find(c=>c.id===selectedClipId); if(clip){ pushHistory(); renderAll(); announce(`Fade out set to ${clip.fadeOut} seconds.`); } } });
    $('#duckingToggle').addEventListener('change', (e)=>{ project.ducking.enabled=e.target.checked; pushHistory(); announce(`Voice ducking ${e.target.checked?'enabled':'disabled'}.`); });
    $('#duckingLevel').addEventListener('change', (e)=>{ project.ducking.level=parseInt(e.target.value); pushHistory(); announce(`Ducking level set to ${e.target.value} percent.`); });
    $('#duckingSilenceWait').addEventListener('change', (e)=>{ project.ducking.silenceWait=parseInt(e.target.value); pushHistory(); announce(project.ducking.silenceWait>0?`Music rises after ${e.target.value} second${e.target.value==='1'?'':'s'} of silence.`:'Music rises as soon as there is silence.'); });
    $('#videoFilter').addEventListener('change', (e)=>{ project.videoFilter=e.target.value; pushHistory(); applyVideoFilter(); announce(`Video look: ${e.target.selectedOptions[0].textContent}.`); });
    $('#btnPreviewVoiceFilter').addEventListener('click', previewVoiceFilter);

    $('#btnPreviewNoiseReduction').addEventListener('click', () => announce('Use Reduce Noise, then compare the Original and Processed audio players before applying.'));

    // audio cleanup ENHANCEMENT BUTTONS
    $('#btnAIEnhanceOriginal').addEventListener('click', ()=>{
      const level = $('#globalNoiseReduction').value;
      if (level==='off') { announce('Noise reduction is off. Choose Light, Medium, Strong, Voice Focus or Ultra first.', true); return; }
      enhanceOriginalVideoAudioWithAI(level);
    });
    $('#btnAIEnhanceSelected').addEventListener('click', ()=>{
      if (!selectedClipId) { announce('No clip selected. Select a clip in timeline first, then click Enhance Selected Clip.', true); return; }
      const level = $('#selNoiseReduction')?.value || $('#globalNoiseReduction').value;
      enhanceAudioClipWithAI(selectedClipId, level);
    });
    const stopCleanup = () => {
      aiProcessingCancelled = true; currentRequest?.abort();
      $('#aiOriginalAudio').pause(); $('#aiEnhancedAudio').pause();
      $('#aiProcessingDialog').close();
    };
    $('#btnCancelAI').addEventListener('click', stopCleanup);
    $('#btnCloseAI').addEventListener('click', stopCleanup);
    $('#aiProcessingDialog').addEventListener('cancel', stopCleanup);
    $('#btnApplyEnhanced').addEventListener('click', applyCurrentAIEnhancement);
    $('#silenceReplaceVideo').addEventListener('change', (e)=>{
      announce(e.target.checked
        ? 'The cleaned video will replace the project video. Existing trims, marks and captions will be reset.'
        : 'The original video stays. The cleaned file is saved separately.');
    });
    $('#btnSilenceOriginal').addEventListener('click', silenceOriginalVideo);
    $('#btnSilenceSelected').addEventListener('click', silenceClipWithAI);
    $('#btnSelSilence').addEventListener('click', silenceClipWithAI);
    $('#btnVideoSilence').addEventListener('click', silenceOriginalVideo);
    $('#btnDetectSilenceOriginal').addEventListener('click', detectSilenceOriginal);
    $('#btnDetectSilenceSelected').addEventListener('click', detectSilenceClips);
    $('#aiOriginalAudio').addEventListener('play', () => $('#aiEnhancedAudio').pause());
    $('#aiEnhancedAudio').addEventListener('play', () => $('#aiOriginalAudio').pause());

    // Timeline exit
    $('#btnExitTimeline').addEventListener('click', ()=>{ showEditorPanel('home'); });

    // Export
    $('#exportResolution').addEventListener('change', (e)=>{ project.resolution=e.target.value; updateExportSummary(); });
    $('#exportFps').addEventListener('change', (e)=>{ project.fps=parseInt(e.target.value); updateExportSummary(); });
    $('#exportFormat').addEventListener('change', (e)=>{ project.format=e.target.value; updateExportSummary(); });
    $('#exportShape').addEventListener('change', (e)=>{ project.exportShape=e.target.value; applyExportShapePreview(); updateExportSummary(); });
    $('#exportCutFade').addEventListener('change',e=>{project.exportCutFade=Math.max(0,Math.min(1,e.target.valueAsNumber||0));e.target.value=project.exportCutFade;pushHistory();});
    $('#exportPanPoints').addEventListener('change', e=>{
      const lines=e.target.value.trim().split(/\n/).filter(line=>line.trim());
      const points=lines.map(line=>line.split(',').map(x=>x.trim()));
      if(points.length>32 || points.some(p=>p.length!==2 || !p.every(x=>x && Number.isFinite(Number(x))) || +p[0]<=0 || Math.abs(+p[1])>100) || new Set(points.map(p=>+p[0])).size!==points.length) {
        announce('Enter up to 32 unique positive times, with stereo positions between minus 100 and 100. Previous keyframes kept.',true);
        e.target.value=(project.originalAudio.exportPanPoints||[]).map(p=>`${p.time}, ${p.position}`).join('\n'); return;
      }
      project.originalAudio.exportPanPoints=points.map(([time,position])=>({time:+time,position:+position}));pushHistory();
    });
    for (const id of ['exportPanStart','exportPanEnd']) $('#' + id).addEventListener('change', e => {
      const v=Math.max(-100,Math.min(100,e.target.valueAsNumber || 0));
      project.originalAudio[id]=v; e.target.value=v; pushHistory();
    });
    $('#exportNormalize').addEventListener('change', (e)=>{ project.exportNormalize = e.target.checked === true; updateExportSummary(); announce(project.exportNormalize ? 'Export audio boost on. The whole mix is increased one point five times and may clip; this is not normalization.' : 'Export audio boost off.'); });
    const showNativeExport = async () => {
      const bridge = window.flutter_inappwebview;
      if (!bridge) return;
      try {
        if (await bridge.callHandler('nativeExportAvailable') === true) $('#nativeExportOptions').classList.remove('hidden');
      } catch { /* Browser or older Android app: leave native controls hidden. */ }
    };
    showNativeExport();
    window.addEventListener('flutterInAppWebViewPlatformReady',showNativeExport,{once:true});
    $('#btnNativeExport').addEventListener('click',runNativeOfflineExport);
    $('#btnSaveNativeExport').addEventListener('click',async()=>{
      if (!readyNativeExport || isExporting) return;
      try { if (await window.flutter_inappwebview.callHandler('nativeOutput',readyNativeExport)) announce('Native MP4 saved.',true); }
      catch (e) { announce('Could not save native MP4: '+e.message,true); }
    });
    $('#btnDoExport').addEventListener('click', ()=>doExport(0));
    $('#btnExport').addEventListener('click', ()=>{ if(!hasProject()){ showView('none'); return; } openEditor(); showEditorPanel('export',true); doExport(); });
    $('#btnCancelExport').addEventListener('click', cancelExport);
    $('#btnReadExportProgress').addEventListener('click', () => {
      if (!isExporting) { announce('No export is running.'); return; }
      const pct = Number($('#exportProgressBar').getAttribute('aria-valuenow')) || 0;
      const stage = $('#exportStatus').textContent || '';
      announce('Export ' + pct + ' percent complete. ' + stage);
    });
    $('#btnReadAudioMethod').addEventListener('click', () => {
      const snapshot = window.VoiceCutDebug?.lastExport;
      if (!snapshot) { announce('No export audio method is available yet. Start an export or try again after audio preparation.'); return; }
      const label = isExporting ? 'Export audio method: ' : 'Last export attempt audio method: ';
      if (snapshot.audioMode === 'offline') {
        announce(label + 'independent mixing. The sound does not use the live playback audio graph.');
      } else if (snapshot.audioMode === 'live-capture' || snapshot.path === 'recording') {
        const why = snapshot.audioFallbackReason ? ' Reason: ' + snapshot.audioFallbackReason : '';
        announce(label + 'live recording. Device audio focus may affect the recorded sound.' + why);
      } else {
        announce('The export audio method is not available yet. Try again after audio preparation.');
      }
    });
    $('#btnPlayExported').addEventListener('click', ()=>{ exportedVideoEl.play(); });
    $('#btnDownloadExported').addEventListener('click', async ()=>{
      if(!exportedBlob) return;
      if (window.flutter_inappwebview) {
        const statusEl = $('#exportStatus');
        statusEl.textContent = 'Saving to device. Keep the app open.';
        announce('Saving video to your device. Keep the app open.');
        try {
          const how = await sendFileToApp(exportedBlob, VoiceCutCore.extension(exportedBlob.type), 'save', statusEl);
          const done = how === 'saved' ? 'Video saved to your device gallery.' : 'Video ready. Choose where to save it in the share sheet.';
          statusEl.textContent = done; announce(done);
        } catch(e) { statusEl.textContent = 'Saving failed: ' + e.message; announce('Saving failed: ' + e.message, true); }
        return;
      }
      const a=document.createElement('a');
      a.href=URL.createObjectURL(exportedBlob);
      a.download=`${downloadFileName(project.name, 'VoiceCut video')}_export.${VoiceCutCore.extension(exportedBlob.type)}`;
      a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      announce('Download started.');
    });
    $('#btnShareExported').addEventListener('click', async ()=>{
      if(!exportedBlob) return;
      if (window.flutter_inappwebview) {
        const statusEl = $('#exportStatus');
        statusEl.textContent = 'Sharing. Keep the app open.';
        try {
          await sendFileToApp(exportedBlob, VoiceCutCore.extension(exportedBlob.type), 'share', statusEl);
          statusEl.textContent = 'Video shared.'; announce('Video shared.');
        } catch(e) { statusEl.textContent = 'Sharing failed: ' + e.message; announce('Sharing failed: ' + e.message, true); }
        return;
      }
      if(navigator.share && navigator.canShare && navigator.canShare({files:[new File([exportedBlob], 'video.' + VoiceCutCore.extension(exportedBlob.type), {type:exportedBlob.type})]})) {
        try {
          await navigator.share({files:[new File([exportedBlob], `${safeFileName(project.name, 'VoiceCut video')}.${VoiceCutCore.extension(exportedBlob.type)}`, {type:exportedBlob.type})], title:project.name});
          announce('Video shared.');
        } catch(e) { announce('Share canceled.'); }
      } else {
        announce('Share not supported on this device. Use download instead.');
      }
    });

    // Project
    $('#projectNameInput').addEventListener('change', (e)=>{ project.name=e.target.value; pushHistory(); announce(`Project renamed to ${e.target.value}.`); });
    $('#btnRenameProject').addEventListener('click', ()=>{ const name=prompt('Enter new project name:', project.name); if(name){ project.name=name; renderAll(); pushHistory(); } });
    $('#btnSaveProject').addEventListener('click', saveProject);
    $('#btnSaveAs').addEventListener('click', ()=>{
      const name=prompt('Save as:', project.name+' Copy');
      if(name){ project.name=name; project.id='proj_'+Date.now(); saveProject(); renderAll(); announce(`Project saved as ${name}.`); }
    });
    $('#btnDeleteProject').addEventListener('click', ()=>{
      // showConfirm writes with textContent, so the name must NOT be HTML-escaped
      // here; doing both displayed (and spoke) "Tom &amp; Jerry".
      showConfirm(`Delete project ${project.name}? This cannot be undone.`, async ()=>{
        currentRequest?.abort(); mediaEpoch++; lastTranscriptWords = []; openingIndex = null; markedPreviewEnd = null; activeClipSound = null;
        clearTimeout(autoSaveTimeout); dirty = false; pauseAllAudio();
        await saveQueue.catch(() => {});
        await VoiceCutStorage.remove(project.id);
        voiceCurve = null; voiceCurveKey = ''; duckSilenceStart = null;
        project = { id:'proj_'+Date.now(), name:'Untitled Project', videoFile:null, videoUrl:null, duration:0, trimStart:0, trimEnd:0, markStart:null, markEnd:null, crop:{preset:'original',x:0,y:0,w:100,h:100}, rotation:0, freezes:[], segments:[], captions:[], textOverlays:[], captionSettings:{preview:true,burnIn:true}, originalAudio:{volume:100, muted:false, fadeIn:0, fadeOut:0, noiseReduction:'off'}, clips:[], speedRanges:[], videoFilter:'normal', ducking:{enabled:false, level:30, silenceWait:0}, musicAutoFade:{enabled:false, duration:2}, autoProcessingMigrated:true, playbackSpeed:1, skipAmount:5, resolution:'1080', fps:30, format:'mp4', exportShape:'original', exportNormalize:false, created:Date.now(), modified:Date.now() };
        selectedClipId=null;
        video.removeEventListener('error', videoLoadError);
        video.src='';
        $('#videoPlaceholder').classList.remove('hidden');
        historyStack=[]; historyIndex=-1;
        location.hash='#/library';
        announce('Project deleted.');
      });
    });
    $('#btnUndo').addEventListener('click', undo);
    $('#btnRedo').addEventListener('click', redo);
    $('#btnClearStatus').addEventListener('click', ()=>{ $('#statusText').textContent='Status cleared.'; });

    // Settings
    $('#settingLargeControls').addEventListener('change', (e)=>{ document.documentElement.setAttribute('data-large-controls', e.target.checked); announce(`Large controls ${e.target.checked?'enabled':'disabled'}.`); });
    $('#settingTextSize').addEventListener('change',(e)=>{savePrefs({textSize:e.target.value});applyTextSize(e.target.value);announce(`Text size ${e.target.value}.`);});
    $('#settingHighContrast').addEventListener('change', (e)=>{ document.documentElement.setAttribute('data-theme', e.target.checked?'high-contrast':''); announce(`High contrast ${e.target.checked?'enabled':'disabled'}.`); });
    $('#settingReducedMotion').addEventListener('change', (e)=>{ document.documentElement.setAttribute('data-reduced-motion', e.target.checked); announce(`Reduced motion ${e.target.checked?'enabled':'disabled'}.`); });
    $('#settingDefaultSkip').addEventListener('change', (e)=>{ const v=parseInt(e.target.value); project.skipAmount=v; savePrefs({skipAmount:v}); $('#skipAmountSelect').value=e.target.value; announce(`Default skip amount set to ${e.target.value} seconds.`); });
    $('#settingDefaultVolume').addEventListener('input', (e)=>{ $('#settingDefaultVolumeVal').textContent=e.target.value+'%'; });
    $('#settingDefaultVolume').addEventListener('change', (e)=>{ const v=Math.max(0,Math.min(100,parseInt(e.target.value)||0)); savePrefs({defaultVolume:v}); announce(`New songs, voice-overs and sound effects will start at ${v} percent volume.`); });
    $('#settingEnableDucking').addEventListener('change', (e)=>{ savePrefs({ducking:e.target.checked}); project.ducking.enabled=e.target.checked; $('#duckingToggle').checked=e.target.checked; pushHistory(); announce(`Voice ducking ${e.target.checked?'on':'off'} by default, and for this project.`); });
    $('#noiseLeftSlider').addEventListener('input', (e)=>{ $('#noiseLeftValue').textContent=e.target.value+'%'; });
    $('#noiseLeftSlider').addEventListener('change', (e)=>{ savePrefs({noiseLeft:Number(e.target.value)}); announce(`Background noise left at ${e.target.value} percent.`); });
    $('#speechBoostSlider').addEventListener('input', (e)=>{ $('#speechBoostValue').textContent=e.target.value+'%'; });
    $('#speechBoostSlider').addEventListener('change', (e)=>{ savePrefs({speechBoost:Number(e.target.value)}); announce(`Speech enhancement ${e.target.value} percent.`); });
    $('#settingSimpleMode').addEventListener('change', (e)=>{
      if(e.target.checked){ advancedMode=false; $('#modeBadge').textContent='Simple Mode'; announce('Simple editing mode enabled. Main controls: Upload Video, Add Music, Record Voice-over, Play/Pause, Trim, Split, Volume, Noise Reduction, Undo, Redo, Export.'); }
      else { advancedMode=true; $('#modeBadge').textContent='Advanced Mode'; announce('Advanced editing mode enabled. Multiple tracks, precise timeline, fades, ducking, noise reduction strength, playback speed, detailed export.'); }
    });
    $('#btnToggleAdvanced').addEventListener('click', ()=>{
      advancedMode=!advancedMode;
      $('#settingSimpleMode').checked=!advancedMode;
      $('#modeBadge').textContent=advancedMode?'Advanced Mode':'Simple Mode';
      $('#btnToggleAdvanced').textContent=advancedMode?'Enable Simple Mode':'Enable Advanced Editing Mode';
      announce(advancedMode?'Advanced editing mode enabled.':'Simple editing mode enabled.');
    });

    loadPrefs();

    // High-precision 60fps cut-skipper & de-clicker so deleted ranges never
    // leak milliseconds of audio/silence or produce a seek click during preview!
    let previewCutRaf = 0, previewSeekingCut = false, previewDeclickUntil = 0;
    function stepPreviewCutMonitor() {
      previewCutRaf = 0;
      if (!video || video.paused || isExporting) return;
      try {
        const rs = VoiceCutCore.ranges(project);
        const ct = video.currentTime;
        if (markedPreviewEnd !== null) {
          if (ct >= markedPreviewEnd - 0.012) { video.pause(); markedPreviewEnd = null; return; }
          syncAudioPlayback(); previewCutRaf = requestAnimationFrame(stepPreviewCutMonitor); return;
        }
        if (VoiceCutCore.openingRanges(project).length && openingIndex !== null) {
          const current = rs[openingIndex];
          if (!current || ct >= current.end - 0.012) {
            openingIndex++;
            if (!rs[openingIndex]) { video.pause(); openingIndex = null; return; }
            video.currentTime = rs[openingIndex].start;
          }
          syncAudioPlayback(); previewCutRaf = requestAnimationFrame(stepPreviewCutMonitor); return;
        }
        const next = rs.find(r => ct < r.end - 0.008);
        if (!next) {
          video.pause();
          return;
        }
        if (!previewSeekingCut && ct < next.start - 0.004) {
          previewSeekingCut = true;
          previewCutHold = true;
          previewDeclickUntil = performance.now() + 28;
          // Mute video element momentarily across the hardware decoder seek so
          // stale decoded audio buffers cannot click, while music tracks keep playing!
          const wasMuted = video.muted;
          video.muted = true;
          const finishJump = () => {
            video.removeEventListener('seeked', finishJump);
            previewSeekingCut = false;
            setTimeout(() => {
              previewDeclickUntil = 0;
              if (!isExporting) video.muted = !!(project.originalAudio.enhanced || project.originalAudio.muted || wasMuted);
              previewCutHold = false;
              syncAudioPlayback();
            }, 14);
          };
          video.addEventListener('seeked', finishJump, { once: true });
          video.currentTime = next.start;
          setTimeout(finishJump, 180);
        } else if (!previewSeekingCut && rs.length > 1) {
          // Pre-mute 12ms right before hitting a cut boundary so zero cut-region samples leak!
          const curSeg = rs.find(r => ct >= r.start - 0.01 && ct < r.end);
          if (curSeg && curSeg !== rs[rs.length - 1] && curSeg.end - ct <= 0.016) {
            previewDeclickUntil = performance.now() + 30;
            video.muted = true;
          }
        }
      } catch {
        video.pause();
        return;
      }
      if (performance.now() >= previewDeclickUntil) syncAudioPlayback();
      previewCutRaf = requestAnimationFrame(stepPreviewCutMonitor);
    }

    // Video time updates
    video.addEventListener('timeupdate', ()=>{
      currentVideoTime=video.currentTime;
      const kpNow = keptPositionNow();
      $('#currentPositionDisplay').textContent=`Current: ${formatTime(kpNow.pos)} / Total: ${formatTime(kpNow.total)}`;
      $('#currentPositionDisplay').setAttribute('aria-label', `Current position ${formatTimeVerbose(kpNow.pos)} of ${formatTimeVerbose(kpNow.total)}. Playback speed ${project.playbackSpeed}x`);
      if(!isExporting && !video.paused && !previewSeekingCut && markedPreviewEnd === null && openingIndex === null) {
        try {
          const ranges=VoiceCutCore.ranges(project);
          const next=ranges.find(r=>video.currentTime<r.end-0.008);
          if(!next)video.pause();
          else if(video.currentTime<next.start - 0.004)video.currentTime=next.start;
        }catch {video.pause();}
      }
      if (performance.now() >= previewDeclickUntil) syncAudioPlayback();
    });
    video.addEventListener('ended', () => {
      if (isExporting || openingIndex === null) return;
      const next = VoiceCutCore.ranges(project)[++openingIndex];
      if (next) { video.currentTime = next.start; video.play().catch(() => {}); }
      else openingIndex = null;
    });
    video.addEventListener('play', ()=>{
      $('#btnPlay').setAttribute('aria-pressed','true');
      try { originalReverbNode?.setPlaying(true); for (const n of audioNodes.values()) n.reverb?.setPlaying(true); } catch {}
      if (!isExporting && !previewCutRaf) previewCutRaf = requestAnimationFrame(stepPreviewCutMonitor);
    });
    video.addEventListener('pause', ()=>{
      $('#btnPlay').setAttribute('aria-pressed','false');
      try { originalReverbNode?.setPlaying(false); for (const n of audioNodes.values()) n.reverb?.setPlaying(false); } catch {}
      if (previewCutRaf) { cancelAnimationFrame(previewCutRaf); previewCutRaf = 0; }
      previewSeekingCut = false; previewCutHold = false; previewDeclickUntil = 0;
      syncAudioPlayback();
    });

    // A tap re-allows blocked timeline sounds on phones that need a gesture.
    for (const gesture of ['pointerdown','keydown']) document.addEventListener(gesture, ()=>{
      try { ensureAudioContext().resume(); } catch(e) {}
      if (clipPlayBlocked) { clipPlayBlocked = false; syncAudioPlayback(); }
    }, {passive:true});
    // Keyboard shortcuts
    document.addEventListener('keydown', (e)=>{
      if(isExporting){if(e.key==='Escape')cancelExport();return;}
      if(currentView!=='editor')return;
      const activeTag = document.activeElement.tagName;
      if (document.querySelector('dialog[open]') || ['INPUT','TEXTAREA','SELECT','BUTTON','A','VIDEO','AUDIO'].includes(activeTag)) {
        if (e.key==='Escape') document.activeElement.blur();
        return;
      }
      if (e.code==='Space') { e.preventDefault(); if(video.paused) playVideo(); else pauseVideo(); }
      else if (e.key==='ArrowLeft') {
        e.preventDefault();
        if (e.shiftKey) { video.currentTime=keptSeekNow(-10); announce(`Jumped backward 10 seconds to ${formatTimeVerbose(keptPositionNow().pos)}.`); }
        else { video.currentTime=keptSeekNow(-1); }
      }
      else if (e.key==='ArrowRight') {
        e.preventDefault();
        if (e.shiftKey) { video.currentTime=keptSeekNow(10); announce(`Jumped forward 10 seconds to ${formatTimeVerbose(keptPositionNow().pos)}.`); }
        else { video.currentTime=keptSeekNow(1); }
      }
      else if ((e.ctrlKey||e.metaKey) && e.key.toLowerCase()==='z') {
        e.preventDefault();
        if (e.shiftKey) redo(); else undo();
      }
      else if (e.key.toLowerCase()==='s' && !e.ctrlKey && !e.metaKey) { e.preventDefault(); splitVideo(); }
      else if (e.key==='Delete') { if(selectedClipId){ e.preventDefault(); deleteClip(selectedClipId); } }
      else if (e.key.toLowerCase()==='a') { e.preventDefault(); pickAudioInsertPoint('music'); $('#fileAudio').click(); }
      else if (e.key.toLowerCase()==='v') { e.preventDefault(); openRecordDialog(); }
      else if (e.key.toLowerCase()==='m') { e.preventDefault(); if(selectedClipId) toggleMuteClip(selectedClipId); else { toggleOriginalTrackMute(); renderAll(); } }
    });

    // Load saved project on start
    const saved = localStorage.getItem('voicecut_current_project');
    if (saved) {
      try {
        const parsed=JSON.parse(saved);
        if (parsed.name) {
          $('#projectNameInput').value=parsed.name;
          // Don't auto load video without file
        }
      } catch {}
    }
  }

  // Init
  document.addEventListener('DOMContentLoaded', ()=>{
    initEvents(); initCaptions(); initDialogueCleanup(); initVocalReverb(); initTextOverlays(); initEditorChat(); loadPrefs(); applyPrefsToProject(true); loadAppVersion();
    for (const key of ['voicecut_ai_server','voicecut_dolby_key','voicecut_hf_key','voicecut_replicate_key']) localStorage.removeItem(key);
    renderAll();
    let reloadProjectId = null, reloadView = 'editor';
    try {
      reloadProjectId = sessionStorage.getItem('voicecut_reload_project');
      reloadView = sessionStorage.getItem('voicecut_reload_view') || 'editor';
      sessionStorage.removeItem('voicecut_reload_project');
      sessionStorage.removeItem('voicecut_reload_view');
    } catch {}
    if (reloadProjectId) {
      openProjectById(reloadProjectId).then(() => {
        if (!hasProject()) { route(); return; }
        if (['home', 'library', 'settings'].includes(reloadView)) {
          history.replaceState(null, '', '#/' + reloadView);
          showView(reloadView);
        }
      });
    } else {
      route();
    }
    if (!reloadProjectId && history.length <= 1 && currentView !== 'home') {
      const here = '#/' + currentView + hashQuery();
      history.replaceState(null, '', '#/home');
      history.pushState(null, '', here);
    }
    announce('Welcome to VoiceCut Studio. Upload a video to begin editing. Screen reader optimized. Press H for help. Use Tab to navigate controls.', false, true);
    // Add hidden help shortcut
    document.addEventListener('keydown', (e)=>{ if(e.key.toLowerCase()==='h' && !e.ctrlKey && !['INPUT','TEXTAREA','SELECT','BUTTON','A'].includes(document.activeElement.tagName) && !document.querySelector('dialog[open]')){ $('#helpDialog').showModal(); } });
    // Auto save interval - SILENT, no TalkBack announcement
    setInterval(() => { silentSave().catch(() => {}); }, 15000);
  });

})();
