/* VoiceCut Studio — Multi-Agent AI Video Editor Orchestrator.
 * Coordinates a lead Orchestrator and 7 specialist agents across real editor state
 * and real backend endpoints (/api/editor/chat, /api/captions/edit, /api/generate-music,
 * /api/generate-sfx, /api/generate-video, /api/generate-image, /api/tts).
 * Never fakes AI outputs: clearly reports when cloud AI (Groq/OpenAI/HF) runs
 * versus built-in deterministic orchestration, and reports setup needs honestly.
 */
(function (root) {
  'use strict';

  const AGENTS = Object.freeze({
    orchestrator: { id: 'orchestrator', name: 'Director Orchestrator', badge: 'DIR', role: 'Plans workflow & delegates tasks to specialist agents' },
    timeline: { id: 'timeline', name: 'Timeline & Cuts Agent', badge: 'CUT', role: 'Cuts timestamp ranges, speed changes, and trims' },
    audio: { id: 'audio', name: 'Audio & Vocal Agent', badge: 'AUD', role: 'Volume, mute, dialogue cleanup, and Grand Hall Vocal reverb' },
    captions: { id: 'captions', name: 'Captions Agent', badge: 'CAP', role: 'Edits timed captions, word pairs, streaming reveal, and casing' },
    text: { id: 'text', name: 'Text Overlay Agent', badge: 'TXT', role: 'Places and removes styled on-screen text at exact timestamps' },
    music: { id: 'music', name: 'Music Agent', badge: 'MUS', role: 'Edits music levels/fades and generates new AI music tracks' },
    sfx: { id: 'sfx', name: 'Sound Effects Agent', badge: 'SFX', role: 'Edits SFX levels and generates new AI sound effects' },
    media: { id: 'media', name: 'Visuals & Voice-Over Agent', badge: 'VIS', role: 'Generates AI video clips, AI images, and voice-over narration' },
  });

  const ACTION_TO_AGENT = Object.freeze({
    cutRange: 'timeline',
    setSpeed: 'timeline',
    useAttachedVideo: 'timeline',
    setVolume: 'audio',
    setMute: 'audio',
    applyDialogueCleanup: 'audio',
    resetDialogueCleanup: 'audio',
    setReverb: 'audio',
    editCaptions: 'captions',
    generateCaptions: 'captions',
    addTextOverlay: 'text',
    removeTextOverlay: 'text',
    clearTextOverlays: 'text',
    useAttachedAudio: 'music',
    generateMusic: 'music',
    requestMusic: 'music',
    generateSfx: 'sfx',
    requestSfx: 'sfx',
    useAttachedImage: 'media',
    generateVoiceover: 'media',
    requestVoiceover: 'media',
    generateImage: 'media',
    generateVideo: 'media',
  });

  function inferAttachmentRole(fileOrMeta) {
    const mime = String(fileOrMeta?.type || fileOrMeta?.mime || '').toLowerCase();
    const name = String(fileOrMeta?.name || '').toLowerCase();
    if (mime.startsWith('video/') || /\.(mp4|mov|webm|mkv|avi|m4v)$/.test(name)) return 'video';
    if (mime.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp)$/.test(name)) return 'image';
    if (mime.startsWith('audio/') || /\.(mp3|wav|ogg|m4a|flac|aac|opus)$/.test(name)) {
      if (/\b(?:sfx|sound[\s_-]?effect|whoosh|boom|bang|clap|slam|door|knock|hit|impact|riser|pop|beep|chime|glitch|fx)\b/.test(name)) return 'sfx';
      if (/\b(?:vo|voice[\s_-]?over|narrat|speech|dialog|talk|mic|rec(?:ording)?)\b/.test(name)) return 'voiceover';
      return 'music';
    }
    return 'audio';
  }

  const PRESETS = Object.freeze([
    {
      id: 'clean-podcast',
      category: 'Audio & Cleanup',
      title: 'Clean Podcast Polish',
      description: 'Remove background voices/noise/door slams, set music to 15%, keep original at 100%, and turn on Grand Hall lightly? No — clean dry foreground voice.',
      keywords: ['podcast', 'clean', 'voice', 'noise', 'background', 'interview', 'talk'],
      prompt: 'Remove background voices, noise, door slams, and claps. Set original volume to 100%, set music volume to 15%, and clean captions to single line.',
    },
    {
      id: 'noisy-outdoor-vlog',
      category: 'Audio & Cleanup',
      title: 'Fix Noisy Outdoor Vlog',
      description: 'Heavy dialogue isolation + door/clap transient suppression + smooth lower background bed.',
      keywords: ['vlog', 'outdoor', 'traffic', 'wind', 'loud', 'crowd', 'shout', 'clap', 'door'],
      prompt: 'Remove background voices, shouting, traffic, door slams, and claps. Set original volume to 100% and set music volume to 12%.',
    },
    {
      id: 'grand-hall-cinematic',
      category: 'Audio & Cleanup',
      title: 'Grand Hall Vocal Showcase',
      description: 'Spacious hall reverb on original/VO only (never music/SFX) with lower music.',
      keywords: ['reverb', 'hall', 'grand', 'sing', 'epic', 'cinematic', 'vocal', 'echo', 'poetry'],
      prompt: 'Apply Grand Hall Vocal reverb on original video audio, set original volume to 100%, and set music volume to 20%.',
    },
    {
      id: 'fast-cut-reel',
      category: 'Timeline & Cuts',
      title: 'Tight Fast-Cut Reel',
      description: 'Trim opening pause (0:00–0:03), bump pacing to 1.15x, and format 2-word captions.',
      keywords: ['cut', 'trim', 'fast', 'reel', 'short', 'tiktok', 'pace', 'speed', 'remove'],
      prompt: 'Cut from 0:00 to 0:03, set playback speed to 1.15x, and format captions in 2-word pairs with max 1.2 seconds each.',
    },
    {
      id: 'shorts-streaming-captions',
      category: 'Captions & Text',
      title: '2-Word Streaming Shorts Captions',
      description: 'Punchy 2-word pairs with progressive streaming reveal and uppercase emphasis.',
      keywords: ['caption', 'captions', 'subtitle', 'pair', '2-word', 'two words', 'stream', 'progressive', 'shorts'],
      prompt: 'Format captions in 2-word pairs with progressive streaming reveal, max 1.5 seconds each, single line, uppercase.',
    },
    {
      id: 'clean-subtitles',
      category: 'Captions & Text',
      title: 'Clean Single-Line Subtitles',
      description: 'Readable single-line captions max 3.5 seconds each without filler words.',
      keywords: ['subtitle', 'clean', 'filler', 'um', 'uh', 'read', 'accessible', 'single line'],
      prompt: 'Clean captions by removing filler words, converting to single line, and limiting each caption to max 3.5 seconds.',
    },
    {
      id: 'intro-title-card',
      category: 'Captions & Text',
      title: 'Intro Title Card (0–4s)',
      description: 'Adds a bold centered title text overlay for the first 4 seconds.',
      keywords: ['title', 'intro', 'opening', 'text', 'overlay', 'heading', 'banner', 'welcome'],
      prompt: 'Add text "Welcome to the Episode" from 0:00 to 0:04 at center with title style.',
    },
    {
      id: 'subscribe-end-callout',
      category: 'Captions & Text',
      title: 'Subscribe Callout Badge',
      description: 'Adds a high-contrast badge overlay near the bottom prompting viewers to subscribe.',
      keywords: ['subscribe', 'like', 'follow', 'outro', 'cta', 'badge', 'end', 'callout'],
      prompt: 'Add text "Subscribe for More!" from 0:05 to 0:09 at bottom with badge style.',
    },
    {
      id: 'lower-third-speaker',
      category: 'Captions & Text',
      title: 'Lower-Third Speaker Name',
      description: 'Professional lower-third speaker nameplate from 0:01 to 0:06.',
      keywords: ['name', 'speaker', 'host', 'guest', 'lower third', 'credit', 'label'],
      prompt: 'Add text "Host • VoiceCut Studio" from 0:01 to 0:06 at bottom-left with lower-third style.',
    },
    {
      id: 'upbeat-music-whoosh',
      category: 'Music & SFX',
      title: 'Upbeat Intro Music + Whoosh SFX',
      description: 'Music Agent generates upbeat intro music; SFX Agent adds a crisp transition whoosh.',
      keywords: ['upbeat', 'music', 'whoosh', 'transition', 'sfx', 'sound effect', 'intro', 'energy'],
      prompt: 'Generate music "upbeat energetic modern pop instrumental intro without vocals" for 15 seconds and generate sound effect "crisp cinematic whoosh transition" for 3 seconds.',
    },
    {
      id: 'emotional-piano-bed',
      category: 'Music & SFX',
      title: 'Emotional Piano Background',
      description: 'Generates gentle piano underscoring and sets music volume to 18%.',
      keywords: ['piano', 'sad', 'emotional', 'soft', 'calm', 'story', 'gentle', 'music'],
      prompt: 'Generate music "soft emotional acoustic piano background underscore without vocals" for 20 seconds and set music volume to 18%.',
    },
    {
      id: 'dramatic-trailer-sfx',
      category: 'Music & SFX',
      title: 'Dramatic Boom & Riser SFX',
      description: 'Adds cinematic trailer boom and tension riser sound effects.',
      keywords: ['boom', 'riser', 'trailer', 'dramatic', 'impact', 'hit', 'cinematic', 'sfx'],
      prompt: 'Generate sound effect "deep cinematic trailer boom with subtle tension riser" for 5 seconds.',
    },
    {
      id: 'lofi-study-bed',
      category: 'Music & SFX',
      title: 'Calm Lofi Beat Bed',
      description: 'Generates chill lofi hip-hop instrumental music tucked gently under voice.',
      keywords: ['lofi', 'chill', 'study', 'relax', 'beat', 'background', 'tutorial', 'music'],
      prompt: 'Generate music "calm warm lofi hip-hop instrumental beat for tutorial background" for 20 seconds and set music volume to 15%.',
    },
    {
      id: 'ai-broll-video',
      category: 'Visuals & AI Media',
      title: 'Generate Cinematic B-Roll Video',
      description: 'Visuals Agent calls the video generator to create a scenic B-roll clip.',
      keywords: ['video', 'b-roll', 'scene', 'generate video', 'clip', 'cinematic', 'ai video'],
      prompt: 'Generate video "golden hour aerial drone shot over peaceful green hills with soft sunlight, cinematic realistic".',
    },
    {
      id: 'ai-thumbnail-image',
      category: 'Visuals & AI Media',
      title: 'Generate Scene / Thumbnail Image',
      description: 'Visuals Agent generates a crisp image preview directly inside the chat feed.',
      keywords: ['image', 'picture', 'thumbnail', 'poster', 'photo', 'cover', 'ai image'],
      prompt: 'Generate image "vibrant modern podcast studio microphone with warm purple rim lighting, photorealistic".',
    },
    {
      id: 'full-viral-short',
      category: 'Full Workflows',
      title: 'Full Multi-Agent Short Polish',
      description: 'Runs 5 agents together: Audio Cleanup + Text Overlay + Captions + Music + SFX.',
      keywords: ['full', 'all', 'everything', 'viral', 'polish', 'multi', 'complete', 'team'],
      prompt: 'Remove background voices and claps, set music volume to 15%, add text "WATCH TILL THE END" from 0:00 to 0:03 at top with badge style, format captions in 2-word pairs with progressive streaming, and generate sound effect "bright subtle pop notification" for 2 seconds.',
    },
  ]);

  const GROQ_SETUP_STEPS = Object.freeze([
    'Open https://console.groq.com and sign in (free tier works with Llama 3.3 70B).',
    'Go to API Keys and click Create API Key. Copy the key that starts with gsk_.',
    'Open your Render dashboard -> select service "voicecut-processing" -> Environment.',
    'Add Environment Variable: Key = GROQ_API_KEY, Value = your gsk_... key. Click Save Changes.',
    'Wait ~1 minute for Render to redeploy. (For local testing, add GROQ_API_KEY=gsk_... to server/.env and restart.)',
    'Return to VoiceCut, check "Use cloud AI (Groq / OpenAI / HF)", and send any natural sentence — real Groq Llama-3.3-70B will coordinate all specialist agents and reply in chat.',
  ]);

  function parseTime(token) {
    const raw = String(token ?? '').trim().toLowerCase().replace(/s(?:ec(?:onds?)?)?$/, '');
    if (!raw) return null;
    if (raw.includes(':')) {
      const parts = raw.split(':').map(Number);
      if (parts.some((n) => !Number.isFinite(n) || n < 0) || parts.length < 2 || parts.length > 3) return null;
      return parts.length === 2 ? parts[0] * 60 + parts[1] : parts[0] * 3600 + parts[1] * 60 + parts[2];
    }
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  function extractQuotedText(raw, keywordRegex) {
    const q1 = raw.match(new RegExp(`${keywordRegex.source}[^"'“”]{0,24}["“]([^"”]{1,220})["”]`, 'i'));
    if (q1) return q1[1].trim();
    const q2 = raw.match(new RegExp(`${keywordRegex.source}[^'‘’]{0,24}['‘]([^'’]{1,220})['’]`, 'i'));
    if (q2) return q2[1].trim();
    return '';
  }

  function detectOverlayPosition(lower) {
    if (/\btop[\s-]?left\b/.test(lower)) return 'top-left';
    if (/\btop[\s-]?right\b/.test(lower)) return 'top-right';
    if (/\bbottom[\s-]?left\b/.test(lower)) return 'bottom-left';
    if (/\bbottom[\s-]?right\b/.test(lower)) return 'bottom-right';
    if (/\bcenter|middle\b/.test(lower)) return 'center';
    if (/\bbottom|lower\b/.test(lower)) return 'bottom';
    if (/\btop|upper\b/.test(lower)) return 'top';
    return 'top';
  }

  function detectOverlayStyle(lower) {
    if (/\blower[\s-]?third\b/.test(lower)) return 'lower-third';
    if (/\bbadge|pill|button\b/.test(lower)) return 'badge';
    if (/\bneon|glow\b/.test(lower)) return 'neon';
    if (/\boutline|stroke\b/.test(lower)) return 'outline';
    if (/\bclean|minimal|simple\b/.test(lower)) return 'clean';
    return 'title';
  }

  function extractDurationSec(text, fallback) {
    const m = String(text || '').match(/\b(?:for|duration|length)\s+(?:of\s+)?(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds?)\b/i);
    if (!m) return fallback;
    return Math.max(1, Math.min(60, Math.round(Number(m[1]))));
  }

  function agentForAction(action) {
    const type = String(action?.type || '');
    if (type === 'useAttachedAudio') {
      const target = String(action?.target || 'music').toLowerCase();
      if (target === 'sfx') return 'sfx';
      if (target === 'voiceover') return 'audio';
      return 'music';
    }
    return ACTION_TO_AGENT[type] || 'orchestrator';
  }

  function describeAction(action) {
    if (!action) return '';
    switch (action.type) {
      case 'useAttachedVideo': return `Loading attached video "${String(action.name || 'video').slice(0, 80)}" into the editor.`;
      case 'useAttachedAudio': return `Adding attached ${action.target || 'music'} file "${String(action.name || 'audio').slice(0, 80)}" to timeline at ${Number(action.start || 0).toFixed(1)}s.`;
      case 'useAttachedImage': return `Reviewing attached image "${String(action.name || 'image').slice(0, 80)}" for preview or Image-to-Video Studio.`;
      case 'cutRange': return `Cutting video from ${Number(action.start).toFixed(1)}s to ${Number(action.end).toFixed(1)}s.`;
      case 'setSpeed': return `Setting playback speed to ${Number(action.speed)}x.`;
      case 'setVolume': return `Setting ${action.target || 'original'} volume to ${Math.round(Number(action.volume))}%.`;
      case 'setMute': return `${action.muted ? 'Muting' : 'Unmuting'} ${action.target || 'original'} audio.`;
      case 'applyDialogueCleanup': return 'Applying non-destructive Clear Foreground Voice cleanup (background voices, noise, door slams, claps).';
      case 'resetDialogueCleanup': return 'Restoring original untouched video audio.';
      case 'setReverb': return `${action.enabled ? 'Enabling' : 'Disabling'} Grand Hall Vocal reverb on ${action.target === 'voiceover' ? 'voice-over' : 'original audio'}.`;
      case 'generateCaptions': return 'Transcribing the current video for captions.';
      case 'editCaptions': return `Updating captions: "${String(action.instruction || '').slice(0, 120)}".`;
      case 'addTextOverlay': return `Adding text "${String(action.text || '').slice(0, 60)}" from ${Number(action.start || 0).toFixed(1)}s to ${Number(action.end || 4).toFixed(1)}s (${action.position || 'top'}, ${action.style || 'title'}).`;
      case 'removeTextOverlay': return `Removing text overlays matching "${String(action.query || '').slice(0, 60)}".`;
      case 'clearTextOverlays': return 'Clearing all text overlays from the timeline.';
      case 'generateMusic': return `Generating music: "${String(action.prompt || '').slice(0, 80)}" (${Number(action.duration) || 15}s).`;
      case 'requestMusic': return `Preparing music request: "${String(action.prompt || '').slice(0, 80)}".`;
      case 'generateSfx': return `Generating sound effect: "${String(action.prompt || '').slice(0, 80)}" (${Number(action.duration) || 5}s).`;
      case 'requestSfx': return `Preparing sound effect request: "${String(action.prompt || '').slice(0, 80)}".`;
      case 'generateVoiceover': return `Generating voice-over narration: "${String(action.text || action.prompt || '').slice(0, 80)}".`;
      case 'requestVoiceover': return `Preparing voice-over request: "${String(action.prompt || '').slice(0, 80)}".`;
      case 'generateImage': return `Generating image: "${String(action.prompt || '').slice(0, 80)}".`;
      case 'generateVideo': return `Generating video clip: "${String(action.prompt || '').slice(0, 80)}".`;
      default: return `Running ${action.type}.`;
    }
  }

  function buildAgentPlan(actions, serverAgentPlan = null) {
    const list = Array.isArray(actions) ? actions.filter((a) => a && a.type) : [];
    const grouped = new Map();
    for (const action of list) {
      const id = agentForAction(action);
      if (!grouped.has(id)) grouped.set(id, []);
      grouped.get(id).push(action);
    }
    const planHints = new Map();
    if (Array.isArray(serverAgentPlan)) {
      for (const item of serverAgentPlan) {
        if (item && AGENTS[item.agent] && !planHints.has(item.agent)) planHints.set(item.agent, item);
      }
    }
    const orderedIds = ['timeline', 'audio', 'music', 'sfx', 'media', 'captions', 'text'];
    const steps = [];
    for (const id of orderedIds) {
      if (!grouped.has(id)) continue;
      const acts = grouped.get(id);
      const hint = planHints.get(id);
      steps.push({
        agent: id,
        agentMeta: AGENTS[id],
        actions: acts,
        task: String(hint?.task || acts.map(describeAction).join(' ')).slice(0, 280),
        say: String(hint?.say || `Taking care of: ${acts.map(describeAction).join(' ')}`).slice(0, 320),
      });
    }
    return steps;
  }

  // Deterministic local multi-agent planner (runs instantly with zero API keys,
  // and cleanly complements POST /api/editor/chat when Groq/OpenAI/HF is connected).
  function planLocalMultiAgent(message, options = {}) {
    const raw = String(message || '').trim();
    if (!raw) {
      return { reply: 'Type or speak what you want me to edit, and I will assign the right specialist agents.', actions: [], agentPlan: [], summary: '', matched: false };
    }
    const maxDur = Number.isFinite(Number(options.duration)) && Number(options.duration) > 0 ? Number(options.duration) : 86400;
    const playhead = Number.isFinite(Number(options.currentTime)) && Number(options.currentTime) >= 0 ? Number(options.currentTime) : 0;
    const lower = raw.toLowerCase();
    const actions = [];
    const attachments = Array.isArray(options.attachments) ? options.attachments : [];

    // 0. Attached files routed directly to the right specialist agents.
    const attachedVideos = attachments.filter((a) => (a.role === 'video' || (a.role === 'auto' && inferAttachmentRole(a) === 'video')));
    const attachedImages = attachments.filter((a) => (a.role === 'image' || (a.role === 'auto' && inferAttachmentRole(a) === 'image')));
    const attachedAudios = attachments.filter((a) => {
      const r = a.role === 'auto' ? inferAttachmentRole(a) : a.role;
      return r === 'music' || r === 'sfx' || r === 'voiceover' || r === 'audio';
    });

    if (attachedVideos.length) {
      const v = attachedVideos[0];
      actions.push({ type: 'useAttachedVideo', attachmentId: v.id, name: v.name });
    }
    const hasExplicitSfxAttachment = attachedAudios.some((a) => (a.role === 'auto' ? inferAttachmentRole(a) : a.role) === 'sfx');
    const hasExplicitMusicAttachment = attachedAudios.some((a) => (a.role === 'auto' ? inferAttachmentRole(a) : a.role) === 'music');
    for (const att of attachedAudios) {
      let target = att.role === 'auto' ? inferAttachmentRole(att) : att.role;
      if (target === 'audio') {
        target = /\b(?:sound\s+effects?|sfx)\b/i.test(lower) ? 'sfx'
          : /\b(?:voice[\s-]?over|narration|speech)\b/i.test(lower) ? 'voiceover'
          : 'music';
      }
      const ts = '(?:\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\.\\d+)?|\\d+(?:\\.\\d+)?\\s*(?:s|sec|secs|seconds?)?)';
      const atMatch = raw.match(new RegExp(`\\bat\\s+(${ts})\\b`, 'i'));
      const start = atMatch && parseTime(atMatch[1]) != null ? parseTime(atMatch[1]) : playhead;
      actions.push({ type: 'useAttachedAudio', attachmentId: att.id, target, name: att.name, start: Math.round(start * 100) / 100 });
    }
    for (const img of attachedImages) {
      actions.push({ type: 'useAttachedImage', attachmentId: img.id, name: img.name });
    }

    // Reuse VoiceCutEditorChat when available for core cut/cleanup/reverb/volume/speed/captions rules.
    const coreChat = (typeof root !== 'undefined' && root.VoiceCutEditorChat)
      ? root.VoiceCutEditorChat
      : (typeof require === 'function' ? (() => { try { return require('./editor-chat.js'); } catch { return null; } })() : null);

    if (coreChat && typeof coreChat.planLocalEdit === 'function') {
      const base = coreChat.planLocalEdit(raw, maxDur);
      for (const act of base.actions || []) {
        // Upgrade requestMusic/Sfx/Voiceover into actionable generation or attached-file actions.
        if (act.type === 'requestMusic' && (/\b(?:generate|create|make|add|put)\b/i.test(lower) || hasExplicitMusicAttachment)) continue;
        if (act.type === 'requestSfx' && (/\b(?:generate|create|make|add|put)\b/i.test(lower) || hasExplicitSfxAttachment)) continue;
        if (act.type === 'requestVoiceover' && /\b(?:generate|create|make|speak|read|narrate)\b/i.test(lower)) continue;
        actions.push(act);
      }
    }

    // Multiple volume commands in one sentence (e.g. "original volume to 100%, music volume to 15%").
    const multiVolRegex = /\b(?:set\s+)?(original(?:\s+audio|\s+video)?|background\s+music|music|voice[\s-]?over|sfx|sound\s+effects?)\s+(?:volume\s+)?(?:to\s+|at\s+)?(\d{1,3})\s*%?/gi;
    let mv;
    while ((mv = multiVolRegex.exec(lower)) !== null) {
      const word = mv[1];
      const volume = Math.max(0, Math.min(100, Number(mv[2])));
      const target = /music/.test(word) ? 'music' : /voice/.test(word) ? 'voiceover' : /sfx|sound\s+effect/.test(word) ? 'sfx' : 'original';
      if (!actions.some((a) => a.type === 'setVolume' && a.target === target)) {
        actions.push({ type: 'setVolume', target, volume });
      }
    }

    // Text overlay clearing / removal
    if (/\b(?:clear|remove\s+all|delete\s+all)\s+(?:the\s+)?(?:text\s+overlays?|on[\s-]?screen\s+texts?)\b/i.test(lower)) {
      actions.push({ type: 'clearTextOverlays' });
    } else if (/\b(?:remove|delete)\s+(?:the\s+)?(?:text|overlay)\b/i.test(lower)) {
      const q = extractQuotedText(raw, /(?:remove|delete)\s+(?:the\s+)?(?:text|overlay)/);
      if (q) actions.push({ type: 'removeTextOverlay', query: q });
    }

    // Timed Text Overlay additions (e.g. Add text "Subscribe!" from 0:05 to 0:09 at bottom with badge style)
    const addTextRegex = /\b(?:add|put|show|place|overlay)\s+(?:a\s+)?(?:text(?:\s+overlay)?|title|heading|label|callout|banner)(?:\s+saying|\s+reading)?\s+["“'‘]([^"”'’]{1,220})["”'’]/gi;
    let tm;
    const ts = '(?:\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\.\\d+)?|\\d+(?:\\.\\d+)?\\s*(?:s|sec|secs|seconds?)?)';
    while ((tm = addTextRegex.exec(raw)) !== null) {
      const text = tm[1].trim();
      const tail = raw.slice(tm.index, Math.min(raw.length, tm.index + tm[0].length + 120));
      const rangeMatch = tail.match(new RegExp(`\\b(?:from|between)\\s+(${ts})\\s+(?:to|and|-)\\s+(${ts})`, 'i'));
      const durMatch = tail.match(/\bfor\s+(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds?)\b/i);
      const atMatch = tail.match(new RegExp(`\\bat\\s+(${ts})\\b`, 'i'));
      let start = playhead;
      let end = playhead + 4;
      if (rangeMatch) {
        const a = parseTime(rangeMatch[1]);
        const b = parseTime(rangeMatch[2]);
        if (a != null && b != null && b > a) { start = a; end = b; }
      } else {
        if (atMatch) {
          const parsedAt = parseTime(atMatch[1]);
          if (parsedAt != null) start = parsedAt;
        }
        const dur = durMatch ? Math.max(0.5, Math.min(60, Number(durMatch[1]))) : 4;
        end = start + dur;
      }
      if (maxDur < 86400) {
        start = Math.max(0, Math.min(maxDur - 0.1, start));
        end = Math.max(start + 0.2, Math.min(maxDur, end));
      }
      const tailLower = tail.toLowerCase();
      actions.push({
        type: 'addTextOverlay',
        text,
        start: Math.round(start * 100) / 100,
        end: Math.round(end * 100) / 100,
        position: detectOverlayPosition(tailLower),
        style: detectOverlayStyle(tailLower),
      });
    }

    // Generate music (also handles "add music for that video" when no music file is attached!)
    const wantsGeneratedMusic = /\b(?:generate|create|make|compose)\s+(?:new\s+)?(?:ai\s+)?(?:background\s+)?music\b/i.test(lower) ||
      (!hasExplicitMusicAttachment && /\b(?:add|put)\s+(?:a\s+|some\s+)?(?:background\s+)?music\b/i.test(lower) && attachedVideos.length > 0);
    if (wantsGeneratedMusic) {
      const mPrompt = extractQuotedText(raw, /(?:generate|create|make|compose|add|put)\s+(?:a\s+|some\s+)?(?:new\s+)?(?:ai\s+)?(?:background\s+)?music/) ||
        raw.replace(/^.*?\b(?:generate|create|make|compose|add|put)\s+(?:a\s+|some\s+)?(?:new\s+)?(?:ai\s+)?(?:background\s+)?music\b[:\s]*/i, '').split(/\b(?:for\s+(?:that|this)\s+video|and\s+(?:generate|set|add|format|cut|remove)|for\s+\d+\s*s)/i)[0].trim() ||
        'subtle cinematic background instrumental music';
      actions.push({ type: 'generateMusic', prompt: mPrompt.slice(0, 320), duration: extractDurationSec(raw.slice(Math.max(0, lower.indexOf('music'))), 15), start: playhead });
    }

    // Generate sound effects (also handles "use this video and add sound effect for that video" when no SFX file is attached!)
    const wantsGeneratedSfx = /\b(?:generate|create|make)\s+(?:new\s+)?(?:ai\s+)?(?:sound\s+effects?|sfx)\b/i.test(lower) ||
      (!hasExplicitSfxAttachment && /\b(?:add|put)\s+(?:a\s+|some\s+)?(?:[\w-]+\s+){0,3}(?:sound\s+effects?|sfx)\b/i.test(lower));
    if (wantsGeneratedSfx) {
      const sRaw = raw.replace(/^.*?\b(?:generate|create|make|add|put)\s+(?:a\s+|some\s+)?/i, '');
      const extracted = extractQuotedText(raw, /(?:generate|create|make|add|put)\s+(?:a\s+|some\s+)?(?:new\s+)?(?:ai\s+)?(?:sound\s+effects?|sfx)/) ||
        sRaw.split(/\b(?:for\s+(?:that|this)\s+video|to\s+(?:that|this)\s+video|and\s+(?:generate|set|add|format|cut|remove)|for\s+\d+\s*s)/i)[0].trim();
      const sPrompt = (!extracted || /^(?:(?:a|some|new|ai)\s+)*(?:sound\s+effects?|sfx)\.?$/i.test(extracted))
        ? 'crisp cinematic whoosh transition sound effect'
        : extracted;
      const sIdx = Math.max(0, lower.search(/sound\s+effects?|sfx/));
      actions.push({ type: 'generateSfx', prompt: sPrompt.slice(0, 280), duration: extractDurationSec(raw.slice(sIdx), 5), start: playhead });
    }

    // Generate voice-over / narration
    if (/\b(?:generate|create|make|speak|read|narrate)\s+(?:a\s+)?(?:new\s+)?(?:ai\s+)?(?:voice[\s-]?over|narration)\b/i.test(lower)) {
      const vText = extractQuotedText(raw, /(?:generate|create|make|speak|read|narrate)\s+(?:a\s+)?(?:new\s+)?(?:ai\s+)?(?:voice[\s-]?over|narration)/);
      if (vText) {
        actions.push({ type: 'generateVoiceover', text: vText.slice(0, 1200), start: playhead });
      } else {
        actions.push({ type: 'requestVoiceover', prompt: raw });
      }
    }

    // Generate AI image
    if (/\b(?:generate|create|make)\s+(?:an?\s+)?(?:ai\s+)?(?:image|picture|thumbnail|poster|illustration|cover)\b/i.test(lower)) {
      const iPrompt = extractQuotedText(raw, /(?:generate|create|make)\s+(?:an?\s+)?(?:ai\s+)?(?:image|picture|thumbnail|poster|illustration|cover)/) ||
        raw.replace(/^.*?\b(?:generate|create|make)\s+(?:an?\s+)?(?:ai\s+)?(?:image|picture|thumbnail|poster|illustration|cover)\b[:\s]*/i, '').split(/\band\s+(?:generate|set|add|format|cut|remove)\b/i)[0].trim();
      if (iPrompt) actions.push({ type: 'generateImage', prompt: iPrompt.slice(0, 400), aspectRatio: /\b(?:9:16|vertical|short|reel)\b/i.test(lower) ? '9:16' : '16:9' });
    }

    // Generate AI video
    if (/\b(?:generate|create|make)\s+(?:an?\s+)?(?:ai\s+)?(?:video(?:\s+clip)?|b[\s-]?roll|scene)\b/i.test(lower)) {
      const vPrompt = extractQuotedText(raw, /(?:generate|create|make)\s+(?:an?\s+)?(?:ai\s+)?(?:video(?:\s+clip)?|b[\s-]?roll|scene)/) ||
        raw.replace(/^.*?\b(?:generate|create|make)\s+(?:an?\s+)?(?:ai\s+)?(?:video(?:\s+clip)?|b[\s-]?roll|scene)\b[:\s]*/i, '').split(/\band\s+(?:generate|set|add|format|cut|remove)\b/i)[0].trim();
      if (vPrompt) actions.push({ type: 'generateVideo', prompt: vPrompt.slice(0, 400), aspectRatio: /\b(?:9:16|vertical|short|reel)\b/i.test(lower) ? '9:16' : '16:9', duration: extractDurationSec(raw, 5) });
    }

    if (!actions.length) {
      return {
        reply: '',
        actions: [],
        agentPlan: [],
        summary: '',
        matched: false,
      };
    }

    // Deduplicate identical consecutive actions (keep order).
    const seen = new Set();
    const uniqueActions = [];
    for (const act of actions) {
      const key = JSON.stringify(act);
      if (seen.has(key)) continue;
      seen.add(key);
      uniqueActions.push(act);
    }

    const agentPlan = buildAgentPlan(uniqueActions);
    const agentNames = agentPlan.map((s) => s.agentMeta.name).join(', ');
    return {
      reply: `I am dispatching ${agentPlan.length} specialist agent${agentPlan.length === 1 ? '' : 's'}: ${agentNames}.`,
      actions: uniqueActions,
      agentPlan,
      summary: `Coordinated ${agentPlan.length} agent${agentPlan.length === 1 ? '' : 's'} (${uniqueActions.length} task${uniqueActions.length === 1 ? '' : 's'}).`,
      matched: true,
    };
  }

  function suggestPresetsForPrompt(prompt, limit = 6) {
    const text = String(prompt || '').trim().toLowerCase();
    if (!text) return PRESETS.slice(0, limit);
    const tokens = text.split(/[^a-z0-9-]+/).filter((w) => w.length >= 2);
    const scored = PRESETS.map((preset) => {
      let score = 0;
      const hay = (preset.title + ' ' + preset.description + ' ' + preset.category + ' ' + preset.keywords.join(' ')).toLowerCase();
      for (const kw of preset.keywords) {
        if (text.includes(kw)) score += 3;
      }
      for (const tok of tokens) {
        if (hay.includes(tok)) score += 1;
      }
      return { preset, score };
    });
    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((s) => s.preset);
  }

  const api = {
    AGENTS,
    ACTION_TO_AGENT,
    PRESETS,
    GROQ_SETUP_STEPS,
    inferAttachmentRole,
    parseTime,
    agentForAction,
    describeAction,
    buildAgentPlan,
    planLocalMultiAgent,
    suggestPresetsForPrompt,
    version: '1.1.0',
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VoiceCutEditorAgents = api;
})(typeof window !== 'undefined' ? window : globalThis);
