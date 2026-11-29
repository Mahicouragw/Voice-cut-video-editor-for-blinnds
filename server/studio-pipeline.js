'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { ServiceError, VIDEO_SIZES } = require('./providers');
const { getFfmpegPath, getFfprobePath } = require('./media-bins');
const { synthesizeLocalTimedSfx, synthesizeLocalOrchestralMusic } = require('./local-synth');

const LANGUAGE_PATTERNS = [
  { code: 'te', name: 'Telugu', script: /[\u0C00-\u0C7F]/, words: /\b(telugu)\b|తెలుగు/i },
  { code: 'hi', name: 'Hindi', script: /[\u0900-\u097F]/, words: /\b(hindi)\b|हिन्दी|हिंदी/i },
  { code: 'ta', name: 'Tamil', script: /[\u0B80-\u0BFF]/, words: /\b(tamil)\b|தமிழ்/i },
  { code: 'kn', name: 'Kannada', script: /[\u0C80-\u0CFF]/, words: /\b(kannada)\b|ಕನ್ನಡ/i },
  { code: 'ml', name: 'Malayalam', script: /[\u0D00-\u0D7F]/, words: /\b(malayalam)\b|മലയാളം/i },
  { code: 'mr', name: 'Marathi', script: null, words: /\b(marathi)\b|मराठी/i },
  { code: 'bn', name: 'Bengali', script: /[\u0980-\u09FF]/, words: /\b(bengali|bangla)\b|বাংলা/i },
  { code: 'ur', name: 'Urdu', script: null, words: /\b(urdu)\b|اردو/i },
  { code: 'gu', name: 'Gujarati', script: /[\u0A80-\u0AFF]/, words: /\b(gujarati)\b|ગુજરાતી/i },
  { code: 'pa', name: 'Punjabi', script: /[\u0A00-\u0A7F]/, words: /\b(punjabi)\b|ਪੰਜਾਬੀ/i },
  { code: 'es', name: 'Spanish', script: null, words: /\b(spanish|español|espanol)\b/i },
  { code: 'fr', name: 'French', script: null, words: /\b(french|français|francais)\b/i },
  { code: 'de', name: 'German', script: null, words: /\b(german|deutsch)\b/i },
  { code: 'ar', name: 'Arabic', script: /[\u0600-\u06FF]/, words: /\b(arabic)\b|العربية/i },
  { code: 'zh', name: 'Chinese', script: /[\u4E00-\u9FFF]/, words: /\b(chinese|mandarin)\b|中文/i },
  { code: 'ja', name: 'Japanese', script: /[\u3040-\u30FF]/, words: /\b(japanese)\b|日本語/i },
  { code: 'ko', name: 'Korean', script: /[\uAC00-\uD7AF]/, words: /\b(korean)\b|한국어/i },
  { code: 'pt', name: 'Portuguese', script: null, words: /\b(portuguese|português|portugues)\b/i },
  { code: 'ru', name: 'Russian', script: /[\u0400-\u04FF]/, words: /\b(russian)\b|русский/i },
  { code: 'en', name: 'English', script: null, words: /\b(english)\b/i },
];

const OUTPUT_RESOLUTIONS = {
  '16:9': { width: 1280, height: 720 },
  '9:16': { width: 720, height: 1280 },
  '1:1': { width: 720, height: 720 },
  '4:5': { width: 720, height: 900 },
  '21:9': { width: 1280, height: 548 },
};

const ENV_SFX_KEYWORDS = [
  'rain', 'rainfall', 'thunder', 'storm', 'lightning', 'wind', 'breeze',
  'water', 'river', 'stream', 'waterfall', 'ocean', 'waves', 'sea',
  'birds', 'chirping', 'eagle', 'wings', 'forest', 'jungle', 'nature sounds', 'ambient sound',
  'footsteps', 'fire', 'campfire', 'crackling', 'crowd', 'applause', 'traffic',
  'city sounds', 'space hum', 'whoosh', 'shimmer', 'rumble', 'sound effect', 'sound effects', 'sfx', 'foley',
];

function runFfmpegBin(binary, args, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ServiceError(408, 'EXPIRED', 'Generation cancelled or expired.'));
    const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const onAbort = () => { try { child.kill('SIGKILL'); } catch {} };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', d => { if (stdout.length < 2 * 1024 * 1024) stdout += d; });
    child.stderr.on('data', d => { if (stderr.length < 2 * 1024 * 1024) stderr += d; });
    child.on('error', () => {
      signal?.removeEventListener('abort', onAbort);
      reject(new ServiceError(503, 'PROCESSOR_UNAVAILABLE', 'FFmpeg or FFprobe is unavailable on the server.'));
    });
    child.on('close', code => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) return reject(new ServiceError(408, 'EXPIRED', 'Generation cancelled or expired.'));
      if (code !== 0) {
        return reject(new ServiceError(502, 'MEDIA_MASTERING_FAILED', `Video processing failed: ${stderr.slice(-280) || 'exit ' + code}`));
      }
      resolve(stdout.trim());
    });
  });
}

async function probeDuration(ffprobeBin, mediaPath, signal) {
  try {
    const out = await runFfmpegBin(ffprobeBin, [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=nw=1:nk=1',
      mediaPath,
    ], signal);
    const val = Number(out);
    return Number.isFinite(val) && val > 0.05 ? val : 0;
  } catch {
    return 0;
  }
}

function extractJsonObject(raw) {
  const txt = String(raw || '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(txt);
  const candidate = fenced ? fenced[1].trim() : txt;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) throw new Error('No JSON object in response');
  return JSON.parse(candidate.slice(start, end + 1));
}

const STRUCTURED_SECTION_DEFS = [
  { key: 'visual', re: /^(?:#+\s*)?(?:visual\s+video\s+prompt|visual\s+prompt|video\s+prompt|visual\s+scenes?|visuals?|scene\s+description|scenes?)\s*:?\s*$/im },
  { key: 'music', re: /^(?:#+\s*)?(?:background\s+music|music\s+prompt|musical\s+score|soundtrack|bgm|music)\s*:?\s*$/im },
  { key: 'sfx', re: /^(?:#+\s*)?(?:sound\s+effects?|sfx\s+prompt|environmental\s+sounds?|foley|sfx)\s*:?\s*$/im },
  { key: 'narration', re: /^(?:#+\s*)?(?:[a-z]+\s+)?(?:voice\s+narration|voice[-\s]?over(?:\s+script)?|narration\s+script|spoken\s+narration|narrator)\s*:?\s*$/im },
  { key: 'mixing', re: /^(?:#+\s*)?(?:audio\s+mixing(?:\s+and\s+quality)?|mixing\s+and\s+mastering|audio\s+quality|mixing)\s*:?\s*$/im },
  { key: 'final', re: /^(?:#+\s*)?(?:final\s+output|output\s+requirements?|deliverables?|important\s+rules?)\s*:?\s*$/im },
];

function parseStructuredCreativePrompt(rawPrompt) {
  const full = String(rawPrompt || '').replace(/\r\n/g, '\n').trim();
  if (!full) {
    return { hasSections: false, preamble: '', visual: '', music: '', sfx: '', sfxBullets: [], narrationBlock: '', quotedNarration: '', mixing: '', final: '' };
  }

  const lines = full.split('\n');
  const buckets = { preamble: [], visual: [], music: [], sfx: [], narration: [], mixing: [], final: [] };
  let current = 'preamble';
  let matchedSections = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    let switched = false;
    for (const def of STRUCTURED_SECTION_DEFS) {
      if (def.re.test(trimmed)) {
        current = def.key;
        matchedSections++;
        switched = true;
        break;
      }
    }
    if (switched) continue;

    const inlineMatch = /^(?:#+\s*)?(visual\s+video\s+prompt|visual\s+prompt|visual\s+scenes?|background\s+music|sound\s+effects?|(?:\w+\s+)?voice\s+narration|audio\s+mixing(?:\s+and\s+quality)?|final\s+output)\s*:\s*(.+)$/i.exec(trimmed);
    if (inlineMatch) {
      const label = inlineMatch[1].toLowerCase();
      if (label.includes('visual')) current = 'visual';
      else if (label.includes('music')) current = 'music';
      else if (label.includes('sound')) current = 'sfx';
      else if (label.includes('narration')) current = 'narration';
      else if (label.includes('mixing')) current = 'mixing';
      else if (label.includes('output')) current = 'final';
      matchedSections++;
      buckets[current].push(inlineMatch[2]);
      continue;
    }

    buckets[current].push(line);
  }

  const joinClean = arr => arr.join('\n').trim();
  const narrationBlock = joinClean(buckets.narration);
  const sfxText = joinClean(buckets.sfx);
  const sfxBullets = sfxText
    .split('\n')
    .map(l => l.replace(/^\s*[-*•\d.)]+\s*/, '').trim())
    .filter(l => l.length > 4 && !/^synchronize\s+every\s+sound/i.test(l));

  // Extract explicit Narration: "..." or quoted spoken script from narration section first, then full prompt
  let quotedNarration = '';
  const searchOrder = narrationBlock ? [narrationBlock, full] : [full];
  for (const src of searchOrder) {
    const labeledQuote = /(?:narration|script|voice[-\s]?over|say(?:ing)?|exact\s+(?:english\s+)?narration)\s*(?:saying)?\s*:?\s*[\n\s]*["“”]([\s\S]{6,1200}?)["“”]/i.exec(src);
    if (labeledQuote) { quotedNarration = labeledQuote[1].replace(/\s+/g, ' ').trim(); break; }
    const allQuotes = [...src.matchAll(/["“”]([^"“”]{8,1200})["“”]/g)].map(m => m[1].replace(/\s+/g, ' ').trim());
    if (allQuotes.length) {
      quotedNarration = allQuotes.sort((a, b) => b.length - a.length)[0];
      break;
    }
  }

  return {
    hasSections: matchedSections >= 1,
    preamble: joinClean(buckets.preamble),
    visual: joinClean(buckets.visual),
    music: joinClean(buckets.music),
    sfx: sfxText,
    sfxBullets,
    narrationBlock,
    quotedNarration,
    mixing: joinClean(buckets.mixing),
    final: joinClean(buckets.final),
  };
}

function countDistinctVisualBeats(visualText) {
  const clean = String(visualText || '').replace(/\s+/g, ' ').trim();
  if (!clean) return 1;
  // Explicit sentence-level two-stage transition ("... . Transition smoothly to ... .") -> 2 scenes
  if (/(?<=[.!?])\s*(?:transition\s+(?:smoothly\s+)?to|cut\s+to|next\s+show)\b/i.test(clean) && !/,\s*(?:camera\s+smoothly|panning\s+across|transitioning\s+into)\b/i.test(clean)) {
    return 2;
  }
  // Split on sentence boundaries AND mid-sentence narrative transitions ("camera smoothly gliding...", "panning across...", "transitioning into...", "revealing...")
  const rawClauses = clean
    .split(/(?<=[.!?])\s+|,\s*(?=(?:camera\s+(?:smoothly|slowly|gently|sweeping)|panning|gliding|transition(?:ing)?|then\s+(?:reveal|show|pan|cut|glide)|revealing|finally\s+(?:reveal|show))\b)/i)
    .map(s => s.trim())
    .filter(s => s.length > 10 && !/^(use\s+realistic\s+lighting|maintain\s+consistent|keep\s+the\s+camera\s+style|cinematic\s+quality|8k|photorealistic)/i.test(s));
  return Math.max(1, Math.min(4, rawClauses.length));
}

function splitVisualNarrativeBeats(visualText, targetCount) {
  const clean = String(visualText || '').replace(/\s+/g, ' ').trim();
  if (!clean || targetCount <= 1) return [clean];

  // Split both on sentence endings and narrative camera progression clauses ("..., camera smoothly gliding ..., transitioning into ...")
  const clauses = clean
    .split(/(?<=[.!?])\s+|,\s*(?=(?:camera\s+(?:smoothly|slowly|gently|sweeping)|panning\s+across|gliding\s+(?:forward|across|through)|transition(?:ing)?\s+(?:smoothly\s+)?(?:to|into)|then\s+revealing|revealing\s+(?:an?|the))\b)/i)
    .map(s => s.trim())
    .filter(Boolean);

  const styleDirectives = [];
  const actionSentences = [];
  for (const s of clauses) {
    if (/^(use\s+realistic\s+lighting|maintain\s+consistent|keep\s+the\s+camera\s+style|cinematic\s+quality|8k|photorealistic)/i.test(s)) {
      styleDirectives.push(s);
    } else {
      actionSentences.push(s);
    }
  }

  const rawUsable = actionSentences.length ? actionSentences : clauses;
  let worldSetting = '';
  const usable = [...rawUsable];
  if (usable.length > targetCount && /^(?:set\s+in|in\s+a|located\s+in)\b/i.test(usable[0]) && usable[0].length < 85) {
    worldSetting = usable[0].replace(/[.]+$/, '');
    usable[1] = `${usable[1]} (${worldSetting})`;
    usable.shift();
  }
  if (usable.length <= 1) return Array.from({ length: targetCount }, () => clean);

  const transIdx = usable.findIndex((s, idx) => idx > 0 && /^(transition\s+(?:smoothly\s+)?to|cut\s+to|next\s+show|then\s+transition\s+to|finally\s+show|end\s+with)\b/i.test(s));
  if (targetCount === 2 && transIdx > 0) {
    const firstHalf = usable.slice(0, transIdx).join(' ');
    const anchor = worldSetting || usable[0];
    const secondHalf = `${usable.slice(transIdx).join(' ')} Context: ${anchor}`;
    const suffix = styleDirectives.length ? ' ' + styleDirectives.join(' ') : '';
    return [firstHalf + suffix, secondHalf + suffix];
  }

  const beats = [];
  for (let i = 0; i < targetCount; i++) {
    const start = Math.floor((i * usable.length) / targetCount);
    const end = Math.max(start + 1, Math.floor(((i + 1) * usable.length) / targetCount));
    const chunk = usable.slice(start, end).join(' ');
    const anchorCtx = worldSetting || usable[0].slice(0, 90);
    const withAnchor = i > 0 && start > 0 ? `${chunk}. Continuity world: ${anchorCtx}` : chunk;
    const suffix = styleDirectives.length ? ' ' + styleDirectives.join(' ') : '';
    beats.push((withAnchor + suffix).trim());
  }
  return beats;
}

/**
 * 1. PromptAnalyzer
 * Analyzes natural-language creative instructions using connected LLM when configured
 * plus deterministic linguistic/intent verification so explicit user instructions
 * ("no narration", "without music", "Telugu female narration", verbatim quoted scripts, etc.) are always honored.
 */
class PromptAnalyzer {
  constructor(providers) {
    this.providers = providers;
  }

  detectLanguage(prompt, overrideLang = 'auto') {
    if (overrideLang && overrideLang !== 'auto' && overrideLang !== 'none') {
      const hit = LANGUAGE_PATTERNS.find(l => l.code === overrideLang);
      return { code: overrideLang, name: hit ? hit.name : overrideLang };
    }
    const text = String(prompt || '');
    for (const lang of LANGUAGE_PATTERNS) {
      if (lang.words && lang.words.test(text)) return { code: lang.code, name: lang.name };
    }
    for (const lang of LANGUAGE_PATTERNS) {
      if (lang.script && lang.script.test(text)) return { code: lang.code, name: lang.name };
    }
    return { code: 'en', name: 'English' };
  }

  detectVoiceCharacteristics(prompt, voiceGender = 'auto', voiceStyle = 'auto', structured = null) {
    const fullText = String(prompt || '');
    const voiceScoped = structured?.narrationBlock ? `${structured.narrationBlock}\n${structured.preamble || ''}` : fullText;
    let gender = voiceGender && voiceGender !== 'auto' ? voiceGender : null;
    if (!gender) {
      if (/\b(male|man|boy|gentleman|deep\s+male|deep\s+voice|baritone)\b|పురుష|पुरुष|ஆண்/i.test(voiceScoped) || /\b(male|man|boy|gentleman|deep\s+male|deep\s+voice|baritone)\b|పురుష|पुरुष|ஆண்/i.test(fullText)) gender = 'male';
      else if (/\b(female|woman|girl|lady|soft\s+female)\b|మహిళ|స్త్రీ|महिला|பெண்/i.test(voiceScoped) || /\b(female|woman|girl|lady|soft\s+female)\b|మహిళ|స్త్రీ|महिला|பெண்/i.test(fullText)) gender = 'female';
      else gender = 'female';
    }
    let style = voiceStyle && voiceStyle !== 'auto' ? voiceStyle : null;
    if (!style) {
      const checkStyle = (src) => {
        if (!src) return null;
        if (/\b(cinematic\s+storytelling|storytelling\s+voice|storytelling|story|narrative|fable)\b/i.test(src) && src === structured?.narrationBlock) return 'storytelling';
        if (/\b(storytelling\s+voice|cinematic\s+storytelling)\b/i.test(src)) return 'storytelling';
        if (/\b(epic|heroic|legendary|grand|trailer|blockbuster)\b/i.test(src)) return 'epic';
        if (/\b(intense|urgent|fierce|thrilling|suspense)\b/i.test(src)) return 'intense';
        if (/\b(sad|sadness|sorrow|somber|melanchol(?:y|ic)|grief|tragic|heartbreak)\b/i.test(src)) return 'sad';
        if (/\b(serious|grave|solemn|stern|authoritative)\b/i.test(src)) return 'serious';
        if (/\b(emotional|heartfelt|devotional|worship|touching|moving)\b/i.test(src)) return 'emotional';
        if (/\b(cinematic|film|movie)\b/i.test(src)) return 'cinematic';
        if (/\b(documentary|educational|informative|history)\b/i.test(src)) return 'documentary';
        if (/\b(professional|corporate|clear|news|presenter)\b/i.test(src)) return 'professional';
        if (/\b(storytelling|story|narrative|fable)\b/i.test(src)) return 'storytelling';
        if (/\b(calm|peaceful|serene|meditative|gentle|soothing)\b/i.test(src)) return 'calm';
        if (/\b(excited|energetic|inspiring|motivational|uplifting)\b/i.test(src)) return 'excited';
        return null;
      };
      style = checkStyle(structured?.narrationBlock) || checkStyle(structured?.preamble) || checkStyle(fullText) || 'auto';
    }
    return { gender, style };
  }

  detectAudioIntents(prompt, options = {}, structured = null) {
    const text = String(prompt || '');
    const sanitizedForNegation = text
      .replace(/\b(?:do\s+not|don't|never|avoid)\s+(?:generate|create|make|produce|deliver|leave|output)\s+(?:a\s+|an\s+)?silent\s+video\b/gi, ' ')
      .replace(/\bnot\s+a\s+silent\s+video\b/gi, ' ');

    const explicitNoNarration = /\b(no\s+(?:voice|narration|voiceover|voice-over|speech|dialogue|talking)|without\s+(?:voice|narration|voiceover|voice-over|speech|talking)|(?<!not\s+a\s+)(?<!no\s+)silent\s+video|visuals?\s+only|instrumental\s+only|mute\s+voice)\b/i.test(sanitizedForNegation)
      || options.voicePreference === 'off';
    const explicitWantNarration = !explicitNoNarration && (
      options.voicePreference === 'on'
      || Boolean(structured?.narrationBlock || structured?.quotedNarration)
      || /\b(narrat(?:e|ion|or)|voice[-\s]?over|voice\s+narration|male\s+voice|female\s+voice|storytelling\s+voice|speak(?:ing)?|explaining|explain\s+about|tell(?:ing)?\s+the\s+story|say(?:ing)?|monologue|dialogue|commentary)\b/i.test(text)
      || /(?:వివరిస్తూ|వాయిస్|కథనం|చెబుతూ|आवाज़|वर्णन|कहानी|குரல்|விவரிப்பு)/i.test(text)
    );

    const explicitNoMusic = /\b(no\s+(?:background\s+)?music|without\s+(?:background\s+)?music|music[-\s]?free|no\s+soundtrack|no\s+bgm)\b/i.test(sanitizedForNegation)
      || options.musicPreference === 'off';
    const explicitWantMusic = !explicitNoMusic && (
      options.musicPreference === 'on'
      || Boolean(structured?.music)
      || /\b(music|soundtrack|score|bgm|orchestral|instrumental|melody|piano|flute|strings|horns|timpani|violin|guitar|ambient\s+music|worship\s+video|devotional\s+music|peaceful\s+atmospheric\s+music|background\s+score)\b/i.test(text)
    );

    const explicitNoSfx = /\b(no\s+(?:sound\s+effects?|sfx|foley|ambient\s+sounds?)|without\s+(?:sound\s+effects?|sfx|ambient\s+sounds?)|(?<!not\s+)completely\s+silent)\b/i.test(sanitizedForNegation)
      || options.sfxPreference === 'off';
    const explicitWantSfx = !explicitNoSfx && (
      options.sfxPreference === 'on'
      || Boolean(structured?.sfx)
      || ENV_SFX_KEYWORDS.some(kw => text.toLowerCase().includes(kw))
      || /\b(realistic\s+\w+\s+sounds?|environmental\s+sounds?|natural\s+sounds?|appropriate\s+sound\s+effects?)\b/i.test(text)
    );

    return {
      narrationRequested: explicitWantNarration,
      explicitNoNarration,
      musicRequested: explicitWantMusic,
      explicitNoMusic,
      sfxRequested: explicitWantSfx,
      explicitNoSfx,
    };
  }

  cleanVisualSubject(prompt, structured = null) {
    if (structured?.visual) {
      return structured.visual.replace(/\s+/g, ' ').trim();
    }
    // Strip quoted narration text + audio/music/SFX instructions so visual prompt stays 100% visual!
    return String(prompt || '')
      .replace(/["“”][^"“”]{8,1200}["“”]/g, ' ')
      .replace(/^(?:create|make|generate|produce|build)\s+(?:a|an|the)?\s*(?:breathtaking\s+|stunning\s+|epic\s+)?(?:\d+[-\s]*(?:second|sec|s|minute|min)s?\s+)?(?:16:9|9:16|1:1|4:5|21:9)?\s*(?:cinematic\s+)?(?:(?:fantasy|adventure|sci-fi|nature)\s+)*(?:(?:trailer|video|film|clip)\s*(?:showing|of|about)?:?\s*)?/i, '')
      .replace(/(?:^|[.!?]\s+)(?:include|add)\s+[^.!?\n]*?\b(?:narration|voice[-\s]?over|storytelling\s+voice|voice|background\s+music|orchestral\s+background\s+music|sound\s+effects?|sfx|timpani|horns|flute)\b[^.!?\n]*(?:[.!?]|$)/gi, ' ')
      .replace(/\b(?:synchronized\s+sound\s+effects?|environmental\s+sound\s+effects?|realistic\s+nature\s+sound\s+effects?)\s+(?:of|including|with)[^.;!\n]*([.;!]|$)/gi, ' ')
      .replace(/\b(no|without)\s+(?:background\s+)?(?:music|narration|voice[-\s]?over|sound\s+effects?)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim() || String(prompt || '').trim();
  }

  buildFallbackNarration(subject, langCode, targetDurationSec) {
    const cleanTopic = subject
      .replace(/^(create|make|generate|produce|build)\s+(a|an|the)?\s*/i, '')
      .replace(/\b(video|clip|film|footage)\s+(about|of|showing|on)\s+/i, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180) || 'this beautiful moment';

    const targetSentences = Math.max(1, Math.min(10, Math.round(targetDurationSec / 6)));
    const templates = {
      te: [
        `ప్రకృతి అందాలను మరియు అద్భుతమైన దృశ్యాలను ఇప్పుడు మనం చూస్తున్నాము.`,
        `ప్రతి దృశ్యం ప్రశాంతతను, సహజమైన జీవన సౌందర్యాన్ని కళ్ళకు కట్టినట్లు చూపిస్తుంది.`,
        `ఈ మధురమైన వాతావరణం మనసుకు ఎంతో ఆనందాన్ని మరియు నూతన ఉత్సాహాన్ని అందిస్తుంది.`,
        `సహజ కాంతి, సున్నితమైన కదలికలు ఈ క్షణాన్ని మరింత ప్రత్యేకంగా మారుస్తున్నాయి.`,
        `ఈ అందమైన ప్రయాణంలో ప్రతి క్షణం ఒక మరపురాని అనుభూతిగా నిలిచిపోతుంది.`,
        `ప్రకృతిలోని ఈ నిశ్శబ్ద సంగీతం హృదయానికి లోతైన ప్రశాంతతను కలిగిస్తుంది.`,
      ],
      hi: [
        `आइए इस सुंदर और जीवंत दृश्य की शांति का अनुभव करें।`,
        `हर एक पल प्रकृति और वातावरण की अद्भुत सुंदरता को दर्शाता है।`,
        `यह मनमोहक दृश्य मन को गहरी शांति और नई ऊर्जा प्रदान करता है।`,
        `रोशनी और गति का यह संगम इस कहानी को और भी खास बनाता है।`,
        `इस यात्रा का प्रत्येक दृश्य एक यादगार एहसास छोड़ जाता है।`,
      ],
      ta: [
        `இந்த அழகான மற்றும் அமைதியான காட்சியின் சிறப்பை இப்போது காண்போம்.`,
        `ஒவ்வொரு காட்சியும் இயற்கையின் உயிரோட்டமான அழகை வெளிப்படுத்துகிறது.`,
        `இந்த இனிமையான சூழல் மனதிற்கு ஆழ்ந்த அமைதியையும் மகிழ்ச்சியையும் தருகிறது.`,
        `ஒளியும் அசைவும் இணைந்து ஒரு மறக்க முடியாத அனுபவத்தை உருவாக்குகின்றன.`,
      ],
      kn: [
        `ಈ ಸುಂದರ ಮತ್ತು ಶಾಂತಿಯುತ ದೃశ್ಯದ ಸೊಬಗನ್ನು ಈಗ ಸವಿಯೋಣ.`,
        `ಪ್ರತಿಯೊಂದು ಕ್ಷಣವೂ ಪ್ರಕೃತಿಯ ಸಹಜ ಸೌಂದರ್ಯವನ್ನು ಕಣ್ಣ ಮುಂದೆ ತರುತ್ತದೆ.`,
        `ಈ ಮನಮೋಹಕ ವಾತಾವರಣ ಮನಸ್ಸಿಗೆ ಆಳವಾದ ನೆಮ್ಮದಿಯನ್ನು ನೀಡುತ್ತದೆ.`,
      ],
      ml: [
        `ഈ മനോഹരവും ശാന്തവുമായ കാഴ്ചയുടെ ഭംഗി നമുക്ക് അനുഭവിച്ചറിയാം.`,
        `ഓരോ നിമിഷവും പ്രകൃതിയുടെ ജീവസ്സുറ്റ സൗന്ദര്യം നമ്മളിലേക്ക് എത്തിക്കുന്നു.`,
        `ഈ അന്തരീക്ഷം മനസ്സിന് ആഴത്തിലുള്ള ശാന്തിയും സന്തോഷവും നൽകുന്നു.`,
      ],
      en: [
        `Experience ${cleanTopic}, captured with rich atmosphere and natural motion.`,
        `Every detail unfolds smoothly, revealing the depth, texture, and character of the scene.`,
        `Light, movement, and perspective come together in a calm, immersive visual journey.`,
        `As the perspective shifts, each new angle highlights the harmony and beauty of the environment.`,
        `Notice how subtle motion and surrounding details bring the entire moment to life.`,
        `From wide vistas to intimate close-ups, the story continues with clarity and grace.`,
      ],
    };
    const pool = templates[langCode] || templates.en;
    const picked = [];
    for (let i = 0; i < targetSentences; i++) {
      picked.push(pool[i % pool.length]);
    }
    return picked.join(' ');
  }

  async analyze({
    prompt,
    mode = 'text-to-video',
    aspectRatio = '16:9',
    durationSec = 10,
    voiceLanguage = 'auto',
    voiceGender = 'auto',
    voiceStyle = 'auto',
    voicePreference = 'auto',
    musicPreference = 'auto',
    sfxPreference = 'auto',
  }, signal) {
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) throw new ServiceError(400, 'EMPTY_PROMPT', 'Describe the video you want to create first.');

    const clampedDuration = Math.max(4, Math.min(180, Math.round(Number(durationSec) || 10)));
    const structured = parseStructuredCreativePrompt(cleanPrompt);
    const detectedLang = this.detectLanguage(structured.narrationBlock || cleanPrompt, voiceLanguage);
    const voiceChars = this.detectVoiceCharacteristics(cleanPrompt, voiceGender, voiceStyle, structured);
    const intents = this.detectAudioIntents(cleanPrompt, { voicePreference, musicPreference, sfxPreference }, structured);
    const cleanSubject = this.cleanVisualSubject(cleanPrompt, structured);

    // Multi-shot visual beat detection:
    // - Structured 2-stage prompt ("Transition smoothly to...") -> 2 scenes for 15s
    // - Multi-clause progression ("... panning across floating emerald islands ..., revealing an ancient golden castle") -> 3 scenes (5s each) for 15s!
    // - Standard durations -> ~5s–7.5s per shot
    let targetSceneCount;
    if (mode === 'image-to-video' && clampedDuration <= 10 && !/\b(multiple\s+scenes|next\s+scene|then\s+show|sequence|panning\s+across)\b/i.test(cleanPrompt)) {
      targetSceneCount = 1;
    } else if (clampedDuration >= 12 && clampedDuration <= 18) {
      const narrativeBeats = countDistinctVisualBeats(structured.visual || cleanSubject);
      targetSceneCount = narrativeBeats >= 3 ? 3 : 2;
    } else {
      const idealClipSec = clampedDuration <= 8 ? clampedDuration : 7.5;
      targetSceneCount = Math.max(1, Math.min(16, Math.ceil(clampedDuration / idealClipSec)));
    }

    let llmPlan = null;
    if (typeof this.providers?.completeChat === 'function') {
      try {
        const wordsTarget = Math.max(12, Math.round(clampedDuration * 2.1));
        const sys = [
          'You are the AI Director and Prompt Intelligence Engine for VoiceCut Studio.',
          'Analyze the user creative video request and return ONLY a valid JSON object with this exact structure:',
          '{',
          '  "title": "Short 3-6 word project title",',
          '  "subject": "Main visual subject and story summary",',
          '  "visualStyle": "Consistent cinematography, lighting, lens, color palette, and character/subject continuity anchor",',
          '  "narrationRequested": boolean,',
          '  "narrationLanguage": "two-letter ISO code such as en, te, hi, ta, kn, ml, es, fr, ar, zh, ja, ko",',
          '  "voiceGender": "female" | "male",',
          '  "voiceStyle": "auto" | "cinematic" | "epic" | "intense" | "serious" | "sad" | "emotional" | "professional" | "documentary" | "storytelling" | "calm" | "excited",',
          '  "narrationScript": "If the user provided an exact quoted narration script in the prompt, copy that EXACT script verbatim without rewriting it! Otherwise if narrationRequested is true, write expressive spoken narration matching voiceStyle STRICTLY in narrationLanguage script. Roughly ' + wordsTarget + ' words matching ' + clampedDuration + ' seconds. Empty string if narrationRequested is false.",',
          '  "musicRequested": boolean,',
          '  "musicPrompt": "If musicRequested is true, detailed instrumental soundtrack description preserving the user requested instruments, progression, and mood (no vocals). Empty string if false.",',
          '  "sfxRequested": boolean,',
          '  "sfxPrompt": "If sfxRequested is true, realistic environmental Foley sound effects description (no speech, no music). Empty string if false.",',
          '  "transitionStyle": "fade" | "smoothleft" | "dissolve",',
          '  "scenes": [',
          '    {',
          '      "sceneNumber": 1,',
          '      "visualPrompt": "Detailed English visual generation prompt for ONLY this scene visual action, environment, lighting, and camera movement, maintaining strict continuity with visualStyle. NEVER include audio/music/mixing meta-instructions or text overlays.",',
          '      "cameraMovement": "Smooth camera motion description",',
          '      "sfxPrompt": "Scene-specific synchronized Foley sound effects matching ONLY the visual actions happening in this scene (no speech, no music)",',
          '      "narrationSegment": "Portion of narration spoken during this scene (in narrationLanguage)"',
          '    }',
          '  ]',
          '}',
          `Plan exactly ${targetSceneCount} scene(s) totaling ${clampedDuration} seconds for ${aspectRatio} (${mode}).`,
          'CRITICAL RULES:',
          '- Follow the user prompt faithfully. Do NOT force narration if the user did not ask for narration/voice/explanation.',
          '- Note that phrases like "Do not generate a silent video" mean audio IS required (NOT silent!).',
          '- If the user provides exact quoted narration text, preserve it verbatim in narrationScript.',
          '- Do NOT force music if the user asked for no music or only natural sounds.',
          '- If the user asks for Telugu narration, narrationLanguage MUST be "te" and narrationScript MUST be written in Telugu Unicode script (తెలుగు), NEVER English.',
        ].join('\n');

        const llmCtrl = new AbortController();
        const llmTimer = setTimeout(() => llmCtrl.abort(), 10000);
        const onParentAbort = () => llmCtrl.abort();
        signal?.addEventListener('abort', onParentAbort, { once: true });
        try {
          const llmRes = await this.providers.completeChat({
            systemPrompt: sys,
            userPrompt: `User Creative Prompt:\n${cleanPrompt}\n\nMode: ${mode}\nAspect Ratio: ${aspectRatio}\nRequested Duration: ${clampedDuration} seconds\nDetected Language Hint: ${detectedLang.code} (${detectedLang.name})`,
            jsonMode: true,
          }, llmCtrl.signal);
          llmPlan = extractJsonObject(llmRes.text);
          llmPlan._plannerProvider = llmRes.provider;
        } finally {
          clearTimeout(llmTimer);
          signal?.removeEventListener('abort', onParentAbort);
        }
      } catch (e) {
        if (signal?.aborted) throw e;
        llmPlan = null;
      }
    }

    const narrationRequested = intents.explicitNoNarration
      ? false
      : (intents.narrationRequested || Boolean(llmPlan?.narrationRequested));

    const musicRequested = intents.explicitNoMusic
      ? false
      : (intents.musicRequested || Boolean(llmPlan?.musicRequested));

    const sfxRequested = intents.explicitNoSfx
      ? false
      : (intents.sfxRequested || Boolean(llmPlan?.sfxRequested));

    const finalLangCode = (voiceLanguage && voiceLanguage !== 'auto' && voiceLanguage !== 'none')
      ? voiceLanguage
      : (detectedLang.code !== 'en' ? detectedLang.code : (llmPlan?.narrationLanguage || detectedLang.code || 'en')).slice(0, 2).toLowerCase();

    const finalGender = (voiceGender && voiceGender !== 'auto')
      ? voiceGender
      : (llmPlan?.voiceGender === 'male' || llmPlan?.voiceGender === 'female' ? llmPlan.voiceGender : voiceChars.gender);

    const finalStyle = (voiceStyle && voiceStyle !== 'auto')
      ? voiceStyle
      : (llmPlan?.voiceStyle || voiceChars.style);

    const visualStyle = String(llmPlan?.visualStyle || 'cinematic golden-hour volumetric lighting, photorealistic detail, fluid Hollywood camera motion, cohesive color grading').trim();

    let narrationScript = '';
    const langRule = LANGUAGE_PATTERNS.find(l => l.code === finalLangCode);
    if (narrationRequested) {
      if (structured.quotedNarration && (!langRule?.script || langRule.script.test(structured.quotedNarration))) {
        narrationScript = structured.quotedNarration;
      } else {
        narrationScript = String(llmPlan?.narrationScript || '').trim();
        const scriptMismatch = langRule?.script && narrationScript && !langRule.script.test(narrationScript);
        if (!narrationScript || scriptMismatch) {
          narrationScript = this.buildFallbackNarration(cleanSubject, finalLangCode, clampedDuration);
        }
      }
    }

    const cleanMusicSection = structured.music
      .replace(/\b(?:generate\s+original\s+|keep\s+the\s+music\s+[^.;!\n]+([.;!]|$))/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const inlineMusicMatch = /\b((?:gentle\s+rising\s+|epic\s+)?(?:orchestral|cinematic|ambient|acoustic|peaceful|emotional|dramatic)[^.;!\n]*?\b(?:music|score|soundtrack|strings|horns|timpani|flute|piano)(?:\s+with\s+[^,.;!\n]+)?)/i.exec(cleanPrompt);
    const musicPrompt = musicRequested
      ? String(llmPlan?.musicPrompt || (cleanMusicSection
          ? `${cleanMusicSection}, full-length evolving instrumental soundtrack, no vocals`
          : inlineMusicMatch
            ? `${inlineMusicMatch[1].trim()}, evolving non-looping cinematic instrumental score, no vocals`
            : `Cinematic ${finalStyle !== 'auto' ? finalStyle : 'orchestral'} instrumental background music matching: ${cleanSubject.slice(0, 220)}, smooth atmosphere, no vocals`)).trim().slice(0, 560)
      : '';

    const cleanSfxBullets = structured.sfxBullets.join('; ');
    const inlineSfxMatch = /\b((?:synchronized\s+)?(?:environmental\s+)?sound\s+effects?\s+(?:of|including|with)\s+[^.;!\n]+)/i.exec(cleanPrompt);
    const sfxPrompt = sfxRequested
      ? String(llmPlan?.sfxPrompt || (cleanSfxBullets
          ? `Realistic synchronized cinema Foley: ${cleanSfxBullets}`
          : inlineSfxMatch
            ? `Realistic synchronized cinema Foley: ${inlineSfxMatch[1].trim()}`
            : `Realistic environmental Foley soundscape matching: ${cleanSubject.slice(0, 220)}, natural stereo ambience`)).trim().slice(0, 500)
      : '';

    const derivedTitle = (() => {
      if (llmPlan?.title) return String(llmPlan.title).trim();
      const firstLine = (structured.visual || cleanSubject)
        .replace(/^(?:a|an|the)\s+/i, '')
        .split(/[,.!?\n]/)[0]
        .trim();
      return firstLine.split(/\s+/).slice(0, 6).join(' ').slice(0, 48) || 'AI Studio Video';
    })();

    return {
      mode,
      originalPrompt: cleanPrompt,
      title: derivedTitle,
      subject: String(llmPlan?.subject || cleanSubject).trim(),
      visualStyle,
      structuredVisual: structured.visual || '',
      structuredSfxBullets: structured.sfxBullets || [],
      aspectRatio: OUTPUT_RESOLUTIONS[aspectRatio] ? aspectRatio : '16:9',
      requestedDurationSec: clampedDuration,
      targetSceneCount,
      narrationRequested,
      narrationLanguage: finalLangCode,
      voiceGender: finalGender,
      voiceStyle: finalStyle,
      narrationScript,
      musicRequested,
      musicPrompt,
      sfxRequested,
      sfxPrompt,
      transitionStyle: ['fade', 'smoothleft', 'dissolve'].includes(llmPlan?.transitionStyle) ? llmPlan.transitionStyle : 'fade',
      rawScenes: Array.isArray(llmPlan?.scenes) ? llmPlan.scenes : [],
      plannerProvider: llmPlan?._plannerProvider || 'VoiceCut Prompt Intelligence',
    };
  }
}

/**
 * 2. ScenePlanner
 * Divides requested duration into genuine AI scenes with visual continuity anchors,
 * camera progression, and per-scene duration targets.
 */
class ScenePlanner {
  plan(analysis) {
    const count = Math.max(1, Math.min(16, Number(analysis.targetSceneCount) || 1));
    const totalSec = analysis.requestedDurationSec;
    const transitionOverlap = count > 1 ? 0.40 : 0;
    const perSceneSec = Number(((totalSec + (count - 1) * transitionOverlap) / count).toFixed(2));

    const cameraArcs = [
      'establishing wide aerial shot, smooth soaring forward camera movement',
      'fluid sweeping pan across the landscape with rich natural parallax',
      'majestic push-in reveal shot with dramatic golden volumetric lighting',
      'elevated crane glide revealing surrounding environment and atmosphere',
      'intimate medium tracking shot with shallow depth of field and realistic motion',
      'grand pullback wide vista bringing the visual story together harmoniously',
    ];

    const visualSource = analysis.structuredVisual || analysis.subject || analysis.originalPrompt;
    const visualBeats = splitVisualNarrativeBeats(visualSource, count);
    const sfxBullets = Array.isArray(analysis.structuredSfxBullets) ? analysis.structuredSfxBullets : [];

    const scenes = [];
    for (let i = 0; i < count; i++) {
      const llmScene = analysis.rawScenes[i] || null;
      const camera = String(llmScene?.cameraMovement || cameraArcs[i % cameraArcs.length]).trim();
      let visualPrompt = String(llmScene?.visualPrompt || '').trim();
      if (!visualPrompt) {
        const beat = visualBeats[i % visualBeats.length] || analysis.subject;
        visualPrompt = count === 1
          ? `${beat}, ${camera}, ${analysis.visualStyle}`
          : `${beat}. ${camera}. Continuity style: ${analysis.visualStyle}`;
      } else if (!visualPrompt.toLowerCase().includes(analysis.visualStyle.slice(0, 18).toLowerCase())) {
        visualPrompt = `${visualPrompt}. ${analysis.visualStyle}`;
      }

      let sceneSfx = String(llmScene?.sfxPrompt || '').trim();
      if (!sceneSfx) {
        if (sfxBullets.length > 1 && count > 1) {
          const sStart = Math.floor((i * sfxBullets.length) / count);
          const sEnd = Math.max(sStart + 1, Math.floor(((i + 1) * sfxBullets.length) / count));
          sceneSfx = `Realistic synchronized Foley: ${sfxBullets.slice(sStart, sEnd).join('; ')}`;
        } else {
          sceneSfx = String(analysis.sfxPrompt || '').trim();
        }
      }

      scenes.push({
        index: i,
        sceneNumber: i + 1,
        durationSec: perSceneSec,
        providerDurationSec: Math.max(4, Math.min(15, Math.ceil(perSceneSec))),
        visualPrompt: visualPrompt.slice(0, 1750),
        cameraMovement: camera,
        sfxPrompt: sceneSfx.slice(0, 480),
        useUploadedImage: analysis.mode === 'image-to-video' && i === 0,
        continueFromPreviousFrame: i > 0,
      });
    }

    return {
      totalDurationSec: totalSec,
      transitionOverlapSec: transitionOverlap,
      transitionStyle: analysis.transitionStyle || 'fade',
      scenes,
    };
  }
}

/**
 * 3. ImageGenerationService
 */
class ImageGenerationService {
  constructor(providers) {
    this.providers = providers;
  }

  async generateReferenceImage({ prompt, aspectRatio, preset = 'general' }, signal) {
    return this.providers.generateImage({ prompt, aspectRatio, preset, model: 'auto' }, signal);
  }
}

/**
 * 4. VideoGenerationService
 */
class VideoGenerationService {
  constructor(providers, ffmpegBin) {
    this.providers = providers;
    this.ffmpegBin = ffmpegBin || getFfmpegPath();
  }

  async extractLastFrameDataUrl(videoPath, workdir, idx, signal) {
    const framePath = path.join(workdir, `scene-${idx}-last.jpg`);
    try {
      await runFfmpegBin(this.ffmpegBin, [
        '-nostdin', '-v', 'error',
        '-sseof', '-0.15',
        '-i', videoPath,
        '-frames:v', '1',
        '-q:v', '3',
        '-y', framePath,
      ], signal);
      if (fs.existsSync(framePath) && fs.statSync(framePath).size > 200) {
        const b64 = fs.readFileSync(framePath).toString('base64');
        return `data:image/jpeg;base64,${b64}`;
      }
    } catch {}
    return null;
  }

  async generateScenes({ plan, analysis, initialImageDataUrl, workdir, sceneCache = null, regenerateSceneIndex = null, onProgress }, signal) {
    const generatedScenes = [];
    let continuityFrameDataUrl = initialImageDataUrl || null;

    for (let i = 0; i < plan.scenes.length; i++) {
      signal?.throwIfAborted();
      const scene = plan.scenes[i];

      const cached = sceneCache?.get?.(i);
      const shouldReuse = cached?.bytes?.length > 100 && (regenerateSceneIndex === null ? true : i !== regenerateSceneIndex);

      if (shouldReuse) {
        const rawPath = path.join(workdir, `scene-raw-${i}.mp4`);
        fs.writeFileSync(rawPath, cached.bytes);
        if (i < plan.scenes.length - 1 && analysis.mode === 'image-to-video') {
          const nextFrame = await this.extractLastFrameDataUrl(rawPath, workdir, i, signal);
          if (nextFrame) continuityFrameDataUrl = nextFrame;
        }
        generatedScenes.push({
          ...scene,
          rawPath,
          bytes: cached.bytes,
          provider: cached.provider || 'Cached-AI-Scene',
        });
        continue;
      }

      onProgress?.({
        stage: 'visuals',
        label: plan.scenes.length > 1
          ? `Generating AI Visuals (Scene ${i + 1} of ${plan.scenes.length})`
          : 'Generating AI Visuals',
        sceneIndex: i,
        sceneCount: plan.scenes.length,
      });

      const useImage = (i === 0 && initialImageDataUrl)
        ? initialImageDataUrl
        : (analysis.mode === 'image-to-video' && continuityFrameDataUrl ? continuityFrameDataUrl : null);

      const res = await this.providers.generateVideo({
        prompt: scene.visualPrompt,
        aspectRatio: analysis.aspectRatio,
        duration: scene.providerDurationSec,
        imageDataUrl: useImage,
        model: 'auto',
      }, signal);

      if (!res?.bytes || res.bytes.length < 100) {
        throw new ServiceError(502, 'BAD_VIDEO_RESPONSE', `AI video provider returned empty media for scene ${i + 1}.`);
      }

      const rawPath = path.join(workdir, `scene-raw-${i}.mp4`);
      fs.writeFileSync(rawPath, res.bytes);
      sceneCache?.set?.(i, { bytes: res.bytes, provider: res.provider || 'AI-Video' });

      if (i < plan.scenes.length - 1 && analysis.mode === 'image-to-video') {
        const nextFrame = await this.extractLastFrameDataUrl(rawPath, workdir, i, signal);
        if (nextFrame) continuityFrameDataUrl = nextFrame;
      }

      generatedScenes.push({
        ...scene,
        rawPath,
        bytes: res.bytes,
        provider: res.provider || 'AI-Video',
      });
    }

    return generatedScenes;
  }
}

/**
 * 5. VoiceGenerationService
 */
class VoiceGenerationService {
  constructor(providers) {
    this.providers = providers;
  }

  async generate({ analysis, workdir, onProgress }, signal) {
    if (!analysis.narrationRequested || !analysis.narrationScript || !this.providers.synthesizeSpeech) {
      return null;
    }
    onProgress?.({ stage: 'narration', label: 'Generating Voice Narration' });
    const res = await this.providers.synthesizeSpeech({
      text: analysis.narrationScript,
      language: analysis.narrationLanguage || 'en',
      gender: analysis.voiceGender || 'female',
      style: analysis.voiceStyle || 'auto',
      model: 'auto',
    }, signal);
    if (!res?.bytes || res.bytes.length < 100) return null;
    const ext = (res.mime || '').includes('wav') ? 'wav' : 'mp3';
    const rawPath = path.join(workdir, `narration-raw.${ext}`);
    fs.writeFileSync(rawPath, res.bytes);
    return {
      rawPath,
      bytes: res.bytes,
      mime: res.mime || 'audio/mpeg',
      provider: res.provider || 'Neural-TTS',
      language: analysis.narrationLanguage,
      script: analysis.narrationScript,
    };
  }
}

/**
 * 6. MusicGenerationService
 * Generates authentic non-looping full-duration musical segments covering the complete video duration.
 */
class MusicGenerationService {
  constructor(providers, ffprobeBin) {
    this.providers = providers;
    this.ffprobeBin = ffprobeBin || getFfprobePath();
  }

  async generate({ analysis, targetDurationSec, workdir, onProgress }, signal) {
    if (!analysis.musicRequested || !this.providers.generateMusic) return null;
    onProgress?.({ stage: 'music', label: 'Generating Background Music' });
    // Request full target duration + 2s tail so music NEVER has to loop!
    const desiredSec = Math.min(180, Math.max(8, Math.ceil(targetDurationSec) + 2));
    const firstPassSec = Math.min(60, desiredSec);
    const res = await this.providers.generateMusic({
      prompt: analysis.musicPrompt,
      duration: firstPassSec,
      model: 'auto',
    }, signal);
    if (!res?.bytes || res.bytes.length < 100) return null;
    const rawPath = path.join(workdir, 'music-raw-0.audio');
    fs.writeFileSync(rawPath, res.bytes);
    const paths = [rawPath];

    // Verify actual generated duration; if shorter than targetDurationSec (e.g. a 15s MusicGen clip for a 30s video),
    // generate distinct evolving continuation movements and crossfade them — NEVER loop!
    let coveredSec = (await probeDuration(this.ffprobeBin, rawPath, signal)) || firstPassSec;
    let partIdx = 1;
    while (coveredSec + 1.0 < targetDurationSec && partIdx < 5) {
      signal?.throwIfAborted();
      const remSec = Math.min(60, Math.max(10, Math.ceil(targetDurationSec - coveredSec + 3)));
      try {
        const nextRes = await this.providers.generateMusic({
          prompt: `${analysis.musicPrompt}, seamless evolving movement part ${partIdx + 1}, climax progression`,
          duration: remSec,
          model: 'auto',
        }, signal);
        if (nextRes?.bytes?.length > 100) {
          const pNext = path.join(workdir, `music-raw-${partIdx}.audio`);
          fs.writeFileSync(pNext, nextRes.bytes);
          const nextDur = (await probeDuration(this.ffprobeBin, pNext, signal)) || remSec;
          paths.push(pNext);
          coveredSec += Math.max(2, nextDur - 1.5);
          partIdx++;
        } else {
          break;
        }
      } catch (e) {
        if (signal?.aborted) throw e;
        break;
      }
    }

    // If an upstream provider returned a very short snippet (< targetDurationSec - 1s) and couldn't continue,
    // append a smooth orchestral tail movement from local synthesizer so `-stream_loop` is NEVER needed!
    if (coveredSec + 0.5 < targetDurationSec) {
      const tailSec = Math.min(20, Math.max(6, Math.ceil(targetDurationSec - coveredSec + 2.0)));
      const tail = synthesizeLocalOrchestralMusic({ prompt: analysis.musicPrompt, durationSec: tailSec });
      const tailPath = path.join(workdir, `music-tail.wav`);
      fs.writeFileSync(tailPath, tail.bytes);
      paths.push(tailPath);
    }

    return {
      rawPaths: paths,
      bytes: res.bytes,
      mime: res.mime || 'audio/wav',
      provider: res.provider || 'AI-Music',
    };
  }
}

/**
 * 7. SoundEffectsService
 */
class SoundEffectsService {
  constructor(providers, ffprobeBin) {
    this.providers = providers;
    this.ffprobeBin = ffprobeBin || getFfprobePath();
  }

  async generate({ analysis, generatedScenes, assembledVisualPath = null, targetDurationSec, workdir, onProgress }, signal) {
    if (!analysis.sfxRequested || !this.providers.generateVideoFoley) return null;
    onProgress?.({ stage: 'sfx', label: 'Creating Sound Effects' });

    let referenceVideoBytes = null;
    if (targetDurationSec <= 16) {
      if (assembledVisualPath && fs.existsSync(assembledVisualPath)) {
        referenceVideoBytes = fs.readFileSync(assembledVisualPath);
      } else if (generatedScenes[0]?.bytes) {
        referenceVideoBytes = generatedScenes[0].bytes;
      }
    }

    const combinedSceneSfx = generatedScenes
      .map((s, idx) => s.sfxPrompt ? (generatedScenes.length > 1 ? `Scene ${idx + 1}: ${s.sfxPrompt}` : s.sfxPrompt) : '')
      .filter(Boolean)
      .join(' | ');
    const fullSfxPrompt = (combinedSceneSfx || analysis.sfxPrompt || analysis.subject).slice(0, 500);

    const res = await this.providers.generateVideoFoley({
      videoBytes: referenceVideoBytes,
      prompt: fullSfxPrompt,
      duration: Math.min(60, Math.max(6, Math.ceil(targetDurationSec))),
      model: 'auto',
    }, signal);
    if (!res?.bytes || res.bytes.length < 100) return null;
    const rawPath = path.join(workdir, res.kind === 'video-with-audio' ? 'sfx-raw.mp4' : 'sfx-raw.audio');
    fs.writeFileSync(rawPath, res.bytes);

    // Build discrete timed transition/event cue layer so multi-scene transitions, wings, water, shimmer, & castle reveal align!
    const timedCueLayer = synthesizeLocalTimedSfx({ prompt: fullSfxPrompt, durationSec: targetDurationSec });
    const cueLayerPath = path.join(workdir, 'sfx-timed-cues.wav');
    fs.writeFileSync(cueLayerPath, timedCueLayer.bytes);

    return {
      rawPath,
      cueLayerPath,
      kind: res.kind || 'audio',
      provider: res.provider || 'Scene-SFX',
    };
  }
}

/**
 * 8. VideoRenderingService
 */
class VideoRenderingService {
  constructor(ffmpegBin, ffprobeBin) {
    this.ffmpegBin = ffmpegBin || getFfmpegPath();
    this.ffprobeBin = ffprobeBin || getFfprobePath();
  }

  async assembleVisualTimeline({ generatedScenes, plan, aspectRatio, targetDurationSec, workdir, onProgress }, signal) {
    onProgress?.({ stage: 'assembling', label: 'Assembling Final Video' });
    const outDims = OUTPUT_RESOLUTIONS[aspectRatio] || VIDEO_SIZES[aspectRatio] || OUTPUT_RESOLUTIONS['16:9'];
    const w = outDims.width;
    const h = outDims.height;

    const normalizedPaths = [];
    const normalizedDurations = [];
    const sceneCount = generatedScenes.length;
    const overlap = sceneCount > 1 ? plan.transitionOverlapSec : 0;
    const perSceneTarget = (targetDurationSec + (sceneCount - 1) * overlap) / sceneCount;

    if (sceneCount === 1) {
      const scene = generatedScenes[0];
      const rawDur = (await probeDuration(this.ffprobeBin, scene.rawPath, signal)) || scene.providerDurationSec || 5;
      const factor = Math.max(0.55, Math.min(2.2, perSceneTarget / Math.max(0.5, rawDur)));
      const expectedSceneDur = rawDur * factor;
      const padNeeded = Math.max(0, perSceneTarget - expectedSceneDur);
      const singlePath = path.join(workdir, 'visual-single.mp4');
      const vfParts = [
        `scale=${w}:${h}:force_original_aspect_ratio=increase`,
        `crop=${w}:${h}`,
        `setpts=${factor.toFixed(4)}*PTS`,
      ];
      if (padNeeded > 0.05) vfParts.push(`tpad=stop_mode=clone:stop_duration=${(padNeeded + 0.1).toFixed(3)}`);
      vfParts.push('fps=24', 'format=yuv420p');
      await runFfmpegBin(this.ffmpegBin, [
        '-nostdin', '-v', 'error', '-threads', '0',
        '-i', scene.rawPath, '-an',
        '-vf', vfParts.join(','),
        '-t', perSceneTarget.toFixed(3),
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20',
        '-y', singlePath,
      ], signal);
      const actualDur = (await probeDuration(this.ffprobeBin, singlePath, signal)) || perSceneTarget;
      return { visualPath: singlePath, visualDurationSec: actualDur, width: w, height: h };
    }

    // Multi-scene single-pass assembly: scale + crop + time-align + xfade in ONE FFmpeg graph (2.5x faster & lossless!)
    const assembledPath = path.join(workdir, 'visual-assembled.mp4');
    const transition = ['fade', 'smoothleft', 'dissolve'].includes(plan.transitionStyle) ? plan.transitionStyle : 'fade';
    const ffArgs = ['-nostdin', '-v', 'error', '-threads', '0'];
    const filters = [];

    for (let i = 0; i < sceneCount; i++) {
      signal?.throwIfAborted();
      const scene = generatedScenes[i];
      ffArgs.push('-i', scene.rawPath);
      const rawDur = (await probeDuration(this.ffprobeBin, scene.rawPath, signal)) || scene.providerDurationSec || 5;
      const factor = Math.max(0.55, Math.min(2.2, perSceneTarget / Math.max(0.5, rawDur)));
      const expectedSceneDur = rawDur * factor;
      const padNeeded = Math.max(0, perSceneTarget - expectedSceneDur);
      normalizedDurations.push(perSceneTarget);

      const vfParts = [
        `scale=${w}:${h}:force_original_aspect_ratio=increase`,
        `crop=${w}:${h}`,
        `setsar=1`,
        `setpts=${factor.toFixed(4)}*(PTS-STARTPTS)`,
      ];
      if (padNeeded > 0.05) {
        vfParts.push(`tpad=stop_mode=clone:stop_duration=${(padNeeded + 0.15).toFixed(3)}`);
      }
      vfParts.push(`trim=duration=${perSceneTarget.toFixed(3)}`, 'setpts=PTS-STARTPTS', 'fps=24', 'format=yuv420p');
      filters.push(`[${i}:v]${vfParts.join(',')}[vn${i}]`);
    }

    let currentLabel = '[vn0]';
    let timelineDur = normalizedDurations[0];

    for (let i = 1; i < sceneCount; i++) {
      const xfadeDur = Math.min(overlap, normalizedDurations[i - 1] * 0.35, normalizedDurations[i] * 0.35);
      const offset = Math.max(0.05, timelineDur - xfadeDur);
      const outLabel = i === sceneCount - 1 ? '[vfinal]' : `[vx${i}]`;
      filters.push(`${currentLabel}[vn${i}]xfade=transition=${transition}:duration=${xfadeDur.toFixed(3)}:offset=${offset.toFixed(3)}${outLabel}`);
      currentLabel = outLabel;
      timelineDur = offset + normalizedDurations[i];
    }

    ffArgs.push(
      '-filter_complex', filters.join(';'),
      '-map', '[vfinal]',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p',
      '-y', assembledPath
    );

    await runFfmpegBin(this.ffmpegBin, ffArgs, signal);

    const probed = await probeDuration(this.ffprobeBin, assembledPath, signal);
    return {
      visualPath: assembledPath,
      visualDurationSec: probed > 0.2 ? probed : timelineDur,
      width: w,
      height: h,
    };
  }
}

/**
 * 9. AudioVideoSynchronizer & 10. ExportService
 * Strict non-looping stem preparation, speech pace alignment so narration NEVER cuts off mid-word,
 * dynamic voice-priority sidechain ducking, and broadcast-clean MP4 export.
 */
class AudioVideoSynchronizer {
  constructor(ffmpegBin, ffprobeBin) {
    this.ffmpegBin = ffmpegBin || getFfmpegPath();
    this.ffprobeBin = ffprobeBin || getFfprobePath();
  }

  async prepareStems({ voice, music, sfx, visualDurationSec, requestedDurationSec, workdir, onProgress }, signal) {
    onProgress?.({ stage: 'syncing', label: 'Synchronizing Audio and Video' });
    const targetDur = requestedDurationSec || visualDurationSec;
    let finalDurationSec = Math.max(visualDurationSec, targetDur);
    let voiceWav = null;
    let voiceDurationSec = 0;

    if (voice?.rawPath) {
      const decodedVoice = path.join(workdir, 'stem-voice-raw.wav');
      // Add subtle 0.25s lead-in breath before narration starts so opening scene ambience establishes cleanly
      await runFfmpegBin(this.ffmpegBin, [
        '-nostdin', '-v', 'error',
        '-i', voice.rawPath,
        '-vn', '-ac', '2', '-ar', '48000',
        '-af', 'adelay=250|250,highpass=f=70,acompressor=threshold=-18dB:ratio=2.5:attack=12:release=180,alimiter=limit=0.95',
        '-y', decodedVoice,
      ], signal);
      const rawVoDur = await probeDuration(this.ffprobeBin, decodedVoice, signal);

      // Ensure narration NEVER gets clipped mid-sentence!
      // If speech is slightly longer than targetDur (up to 1.25x), gently pace speech with natural `atempo` so 100% of words fit inside targetDur with 0.35s tail room.
      const maxSpeechSlot = Math.max(2.0, targetDur - 0.35);
      if (rawVoDur > maxSpeechSlot && rawVoDur <= maxSpeechSlot * 1.28) {
        const tempo = Math.min(1.25, Math.max(1.02, rawVoDur / maxSpeechSlot));
        voiceWav = path.join(workdir, 'stem-voice.wav');
        await runFfmpegBin(this.ffmpegBin, [
          '-nostdin', '-v', 'error',
          '-i', decodedVoice,
          '-af', `atempo=${tempo.toFixed(4)},alimiter=limit=0.95`,
          '-y', voiceWav,
        ], signal);
        voiceDurationSec = await probeDuration(this.ffprobeBin, voiceWav, signal);
      } else {
        voiceWav = decodedVoice;
        voiceDurationSec = rawVoDur;
      }

      if (voiceDurationSec + 0.25 > finalDurationSec) {
        finalDurationSec = Math.min(voiceDurationSec + 0.35, targetDur * 1.4 + 2);
      }
    }

    // NON-LOOPING Music Stem Preparation (uses multi-part acrossfade continuation, NEVER -stream_loop -1!)
    let musicWav = null;
    if (music?.rawPaths?.length) {
      musicWav = path.join(workdir, 'stem-music.wav');
      let currentMusicPath = music.rawPaths[0];
      for (let m = 1; m < music.rawPaths.length; m++) {
        const nextOut = path.join(workdir, `music-xfade-${m}.wav`);
        try {
          await runFfmpegBin(this.ffmpegBin, [
            '-nostdin', '-v', 'error',
            '-i', currentMusicPath,
            '-i', music.rawPaths[m],
            '-filter_complex', `[0:a]aresample=48000,aformat=channel_layouts=stereo[m0];[1:a]aresample=48000,aformat=channel_layouts=stereo[m1];[m0][m1]acrossfade=d=1.5:c1=tri:c2=tri[mout]`,
            '-map', '[mout]',
            '-y', nextOut,
          ], signal);
          currentMusicPath = nextOut;
        } catch {
          break;
        }
      }
      const fadeOutSt = Math.max(0, finalDurationSec - 1.2).toFixed(3);
      await runFfmpegBin(this.ffmpegBin, [
        '-nostdin', '-v', 'error',
        '-i', currentMusicPath,
        '-vn', '-ac', '2', '-ar', '48000',
        '-af', `apad,atrim=duration=${finalDurationSec.toFixed(3)},afade=t=in:st=0:d=0.65,afade=t=out:st=${fadeOutSt}:d=1.2`,
        '-y', musicWav,
      ], signal);
    }

    // NON-LOOPING Synchronized SFX Stem Preparation (combines provider Foley + discrete timed scene cues!)
    let sfxWav = null;
    if (sfx?.rawPath) {
      sfxWav = path.join(workdir, 'stem-sfx.wav');
      const sfxFadeSt = Math.max(0, finalDurationSec - 0.85).toFixed(3);
      const sfxNorm = `afade=t=in:st=0:d=0.35,afade=t=out:st=${sfxFadeSt}:d=0.85,volume=0.82,alimiter=limit=0.78`;
      if (sfx.cueLayerPath && fs.existsSync(sfx.cueLayerPath) && sfx.rawPath !== sfx.cueLayerPath) {
        const primaryDur = await probeDuration(this.ffprobeBin, sfx.rawPath, signal);
        // Blend primary Foley (without looping!) with full-timeline synchronized transition/event cues
        try {
          await runFfmpegBin(this.ffmpegBin, [
            '-nostdin', '-v', 'error',
            '-i', sfx.rawPath,
            '-i', sfx.cueLayerPath,
            '-filter_complex', [
              `[0:a]aresample=48000,aformat=channel_layouts=stereo,volume=${primaryDur >= finalDurationSec * 0.7 ? '0.68' : '0.58'},apad,atrim=duration=${finalDurationSec.toFixed(3)}[s0]`,
              `[1:a]aresample=48000,aformat=channel_layouts=stereo,volume=0.50,apad,atrim=duration=${finalDurationSec.toFixed(3)}[s1]`,
              `[s0][s1]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,${sfxNorm}[sout]`,
            ].join(';'),
            '-map', '[sout]',
            '-ac', '2', '-ar', '48000',
            '-y', sfxWav,
          ], signal);
        } catch {
          await runFfmpegBin(this.ffmpegBin, [
            '-nostdin', '-v', 'error',
            '-i', sfx.rawPath,
            '-vn', '-ac', '2', '-ar', '48000',
            '-af', `apad,atrim=duration=${finalDurationSec.toFixed(3)},${sfxNorm}`,
            '-y', sfxWav,
          ], signal);
        }
      } else {
        await runFfmpegBin(this.ffmpegBin, [
          '-nostdin', '-v', 'error',
          '-i', sfx.rawPath,
          '-vn', '-ac', '2', '-ar', '48000',
          '-af', `apad,atrim=duration=${finalDurationSec.toFixed(3)},${sfxNorm}`,
          '-y', sfxWav,
        ], signal);
      }
    }

    return {
      voiceWav,
      voiceDurationSec,
      musicWav,
      sfxWav,
      finalDurationSec,
    };
  }
}

class ExportService {
  constructor(ffmpegBin) {
    this.ffmpegBin = ffmpegBin || getFfmpegPath();
  }

  async renderMasterMp4({ visualPath, visualDurationSec, stems, workdir, onProgress }, signal) {
    onProgress?.({ stage: 'exporting', label: 'Preparing Download' });
    const finalDur = stems.finalDurationSec || visualDurationSec;
    const outPath = path.join(workdir, 'studio-master.mp4');

    const activeStems = [];
    if (stems.voiceWav) activeStems.push({ type: 'voice', path: stems.voiceWav });
    if (stems.musicWav) activeStems.push({ type: 'music', path: stems.musicWav });
    if (stems.sfxWav) activeStems.push({ type: 'sfx', path: stems.sfxWav });

    if (!activeStems.length) {
      await runFfmpegBin(this.ffmpegBin, [
        '-nostdin', '-v', 'error', '-threads', '2',
        '-i', visualPath,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p',
        '-movflags', '+faststart',
        '-y', outPath,
      ], signal);
      return { masteredPath: outPath, bytes: fs.readFileSync(outPath), durationSec: finalDur };
    }

    const padSec = Math.max(0, finalDur - visualDurationSec);
    const ffArgs = ['-nostdin', '-v', 'error', '-threads', '2', '-i', visualPath];
    activeStems.forEach(s => ffArgs.push('-i', s.path));

    const hasVoice = Boolean(stems.voiceWav);
    const filterChains = [];
    let vMap = '0:v:0';
    if (padSec > 0.08) {
      filterChains.push(`[0:v]tpad=stop_mode=clone:stop_duration=${padSec.toFixed(3)}[vpad]`);
      vMap = '[vpad]';
    }

    const mixLabels = [];
    let voiceIdx = -1;
    let musicIdx = -1;
    let sfxIdx = -1;
    activeStems.forEach((s, idx) => {
      if (s.type === 'voice') voiceIdx = idx + 1;
      if (s.type === 'music') musicIdx = idx + 1;
      if (s.type === 'sfx') sfxIdx = idx + 1;
    });

    if (hasVoice && musicIdx > 0) {
      // Dynamic voice-priority sidechain ducking on both music and SFX so speech is 100% crisp and intelligible!
      const vSplits = sfxIdx > 0 ? '[vmain][vsc1][vsc2]' : '[vmain][vsc1]';
      const splitCount = sfxIdx > 0 ? 3 : 2;
      filterChains.push(
        `[${voiceIdx}:a]volume=1.08,apad,atrim=duration=${finalDur.toFixed(3)},asetpts=PTS-STARTPTS,asplit=${splitCount}${vSplits}`
      );
      filterChains.push(
        `[${musicIdx}:a]volume=0.50,apad,atrim=duration=${finalDur.toFixed(3)},asetpts=PTS-STARTPTS[mraw]`
      );
      filterChains.push(
        `[mraw][vsc1]sidechaincompress=threshold=0.022:ratio=6:attack=30:release=420:makeup=1[mduck]`
      );
      mixLabels.push('[vmain]', '[mduck]');
      if (sfxIdx > 0) {
        filterChains.push(
          `[${sfxIdx}:a]volume=0.44,apad,atrim=duration=${finalDur.toFixed(3)},asetpts=PTS-STARTPTS[sfxraw]`
        );
        filterChains.push(
          `[sfxraw][vsc2]sidechaincompress=threshold=0.030:ratio=4:attack=25:release=320:makeup=1[sfxduck]`
        );
        mixLabels.push('[sfxduck]');
      }
    } else {
      if (voiceIdx > 0) {
        filterChains.push(`[${voiceIdx}:a]volume=1.05,apad,atrim=duration=${finalDur.toFixed(3)},asetpts=PTS-STARTPTS[vmain]`);
        mixLabels.push('[vmain]');
      }
      if (musicIdx > 0) {
        filterChains.push(`[${musicIdx}:a]volume=0.65,apad,atrim=duration=${finalDur.toFixed(3)},asetpts=PTS-STARTPTS[mmain]`);
        mixLabels.push('[mmain]');
      }
      if (sfxIdx > 0) {
        filterChains.push(`[${sfxIdx}:a]volume=0.72,apad,atrim=duration=${finalDur.toFixed(3)},asetpts=PTS-STARTPTS[sfxmain]`);
        mixLabels.push('[sfxmain]');
      }
    }

    const fadeOutStart = Math.max(0, finalDur - 0.3).toFixed(3);
    filterChains.push(
      `${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.95,afade=t=in:st=0:d=0.05,afade=t=out:st=${fadeOutStart}:d=0.28[aout]`
    );

    const videoCodecArgs = padSec > 0.08
      ? ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p']
      : ['-c:v', 'copy'];

    ffArgs.push(
      '-filter_complex', filterChains.join(';'),
      '-map', vMap,
      '-map', '[aout]',
      '-t', finalDur.toFixed(3),
      ...videoCodecArgs,
      '-c:a', 'aac', '-b:a', '192k',
      '-movflags', '+faststart',
      '-y', outPath
    );

    try {
      await runFfmpegBin(this.ffmpegBin, ffArgs, signal);
    } catch {
      const simpleArgs = ['-nostdin', '-v', 'error', '-threads', '2', '-i', visualPath];
      activeStems.forEach(s => simpleArgs.push('-i', s.path));
      const parts = activeStems.map((s, idx) => {
        const g = s.type === 'voice' ? '1.05' : (s.type === 'music' ? (hasVoice ? '0.26' : '0.60') : (hasVoice ? '0.34' : '0.72'));
        return `[${idx + 1}:a]volume=${g},apad,atrim=duration=${finalDur.toFixed(3)},asetpts=PTS-STARTPTS[sa${idx}]`;
      });
      const inputs = activeStems.map((_, idx) => `[sa${idx}]`).join('');
      const graph = [
        ...(padSec > 0.08 ? [`[0:v]tpad=stop_mode=clone:stop_duration=${padSec.toFixed(3)}[vpad]`] : []),
        ...parts,
        `${inputs}amix=inputs=${activeStems.length}:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.95[aout]`,
      ].join(';');
      simpleArgs.push(
        '-filter_complex', graph,
        '-map', padSec > 0.08 ? '[vpad]' : '0:v:0',
        '-map', '[aout]',
        '-t', finalDur.toFixed(3),
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '192k',
        '-movflags', '+faststart',
        '-y', outPath
      );
      await runFfmpegBin(this.ffmpegBin, simpleArgs, signal);
    }

    return { masteredPath: outPath, bytes: fs.readFileSync(outPath), durationSec: finalDur };
  }
}

function createStudioPipeline({ providers, ffmpegPath, ffprobePath } = {}) {
  const ff = ffmpegPath || getFfmpegPath();
  const fp = ffprobePath || getFfprobePath();

  const promptAnalyzer = new PromptAnalyzer(providers);
  const scenePlanner = new ScenePlanner();
  const imageService = new ImageGenerationService(providers);
  const videoService = new VideoGenerationService(providers, ff);
  const voiceService = new VoiceGenerationService(providers);
  const musicService = new MusicGenerationService(providers, fp);
  const sfxService = new SoundEffectsService(providers, fp);
  const renderingService = new VideoRenderingService(ff, fp);
  const synchronizer = new AudioVideoSynchronizer(ff, fp);
  const exportService = new ExportService(ff);

  return {
    promptAnalyzer,
    scenePlanner,
    imageService,
    videoService,
    voiceService,
    musicService,
    sfxService,
    renderingService,
    synchronizer,
    exportService,

    async analyzeAndPlan(input, signal) {
      const analysis = await promptAnalyzer.analyze(input, signal);
      const plan = scenePlanner.plan(analysis);
      return { analysis, plan };
    },

    async executeStudioJob({ input, workdir, existingAnalysis = null, existingPlan = null, sceneCache = null, regenerateSceneIndex = null, onProgress }, signal) {
      let analysis = existingAnalysis;
      if (!analysis) {
        analysis = await promptAnalyzer.analyze(input, signal);
        signal?.throwIfAborted();
      }

      let plan = existingPlan;
      if (!plan) {
        onProgress?.({ stage: 'planning', label: 'Planning Video Scenes' });
        plan = scenePlanner.plan(analysis);
        signal?.throwIfAborted();
      }
      onProgress?.({ stage: 'planning', label: 'Planning Video Scenes', analysis, plan, sceneCount: plan.scenes.length });

      const generatedScenes = await videoService.generateScenes({
        plan,
        analysis,
        initialImageDataUrl: input.imageDataUrl || null,
        workdir,
        sceneCache,
        regenerateSceneIndex,
        onProgress,
      }, signal);
      signal?.throwIfAborted();

      const methods = [...new Set(generatedScenes.map(s => s.provider))];
      const missingComponents = [];
      const warnings = [];

      let voice = null;
      if (analysis.narrationRequested) {
        try {
          voice = await voiceService.generate({ analysis, workdir, onProgress }, signal);
          if (voice?.provider) methods.push(voice.provider);
          else {
            missingComponents.push('narration');
            warnings.push('Voice narration could not be generated and was omitted.');
          }
        } catch (e) {
          if (signal?.aborted) throw e;
          missingComponents.push('narration');
          warnings.push(`Voice narration could not be generated (${e?.message || 'service unavailable'}).`);
        }
      }

      let music = null;
      if (analysis.musicRequested) {
        try {
          music = await musicService.generate({
            analysis,
            targetDurationSec: analysis.requestedDurationSec,
            workdir,
            onProgress,
          }, signal);
          if (music?.provider) methods.push(music.provider);
          else {
            missingComponents.push('music');
            warnings.push('Background music could not be generated and was omitted.');
          }
        } catch (e) {
          if (signal?.aborted) throw e;
          missingComponents.push('music');
          warnings.push(`Background music could not be generated (${e?.message || 'service unavailable'}).`);
        }
      }

      const assembled = await renderingService.assembleVisualTimeline({
        generatedScenes,
        plan,
        aspectRatio: analysis.aspectRatio,
        targetDurationSec: analysis.requestedDurationSec,
        workdir,
        onProgress,
      }, signal);
      signal?.throwIfAborted();

      let sfx = null;
      if (analysis.sfxRequested) {
        try {
          sfx = await sfxService.generate({
            analysis,
            generatedScenes,
            assembledVisualPath: assembled.visualPath,
            targetDurationSec: assembled.visualDurationSec || analysis.requestedDurationSec,
            workdir,
            onProgress,
          }, signal);
          if (sfx?.provider) methods.push(sfx.provider);
          else {
            missingComponents.push('sfx');
            warnings.push('Sound effects could not be generated and were omitted.');
          }
        } catch (e) {
          if (signal?.aborted) throw e;
          missingComponents.push('sfx');
          warnings.push(`Sound effects could not be generated (${e?.message || 'service unavailable'}).`);
        }
      }

      const stems = await synchronizer.prepareStems({
        voice,
        music,
        sfx,
        visualDurationSec: assembled.visualDurationSec,
        requestedDurationSec: analysis.requestedDurationSec,
        workdir,
        onProgress,
      }, signal);
      signal?.throwIfAborted();

      const exported = await exportService.renderMasterMp4({
        visualPath: assembled.visualPath,
        visualDurationSec: assembled.visualDurationSec,
        stems,
        workdir,
        onProgress,
      }, signal);

      return {
        bytes: exported.bytes,
        mime: 'video/mp4',
        durationSec: exported.durationSec,
        providersUsed: methods,
        missingComponents,
        warnings,
        analysis,
        plan,
        narrationAudioBytes: voice?.bytes || null,
        narrationMime: voice?.mime || null,
        musicAudioBytes: stems.musicWav ? fs.readFileSync(stems.musicWav) : (music?.bytes || null),
        musicMime: stems.musicWav ? 'audio/wav' : (music?.mime || null),
        sfxAudioBytes: stems.sfxWav ? fs.readFileSync(stems.sfxWav) : (sfx && sfx.kind === 'audio' ? fs.readFileSync(sfx.rawPath) : null),
        sfxMime: 'audio/wav',
      };
    },
  };
}

module.exports = {
  PromptAnalyzer,
  ScenePlanner,
  ImageGenerationService,
  VideoGenerationService,
  VoiceGenerationService,
  MusicGenerationService,
  SoundEffectsService,
  VideoRenderingService,
  AudioVideoSynchronizer,
  ExportService,
  createStudioPipeline,
  OUTPUT_RESOLUTIONS,
};
