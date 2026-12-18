/* VoiceCut Studio — Natural-Language Video Editor Chat Planner.
 * Translates plain spoken/typed user requests into safe, validated edit actions
 * covering cuts, volume/mute, dialogue cleanup (background voices, door slams,
 * claps), Grand Hall Vocal reverb, captions (timing, pairs, streaming), speed,
 * and music/SFX/voice-over creation prompts.
 * Works immediately without API keys via deterministic rules, and pairs with
 * POST /api/editor/chat when a cloud LLM key is configured.
 */
(function (root) {
  'use strict';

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

  function parseRange(text) {
    const ts = '(?:\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\.\\d+)?|\\d+(?:\\.\\d+)?\\s*(?:s|sec|secs|seconds?)?)';
    const m = text.match(new RegExp(`\\b(?:from|between)\\s+(${ts})\\s+(?:to|and|-)\\s+(${ts})`, 'i'));
    if (!m) return null;
    const start = parseTime(m[1]);
    const end = parseTime(m[2]);
    return start != null && end != null && end > start ? { start, end } : null;
  }

  // Returns { actions: [...], summary: string, matched: boolean }.
  // Never fabricates media: music/SFX/voiceover generation requests emit
  // explicit generator intents so the UI honestly runs the configured tool or
  // tells the user which control/key to use.
  function planLocalEdit(message, duration = 86400) {
    const raw = String(message || '').trim();
    if (!raw) return { actions: [], summary: 'Type or speak an editing instruction first.', matched: false };
    const lower = raw.toLowerCase();
    const maxDur = Number.isFinite(Number(duration)) && Number(duration) > 0 ? Number(duration) : 86400;
    const actions = [];
    const notes = [];

    // 1. Cut / delete unwanted video section (works in both single and compound spoken commands).
    const ts = '(?:\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\.\\d+)?|\\d+(?:\\.\\d+)?\\s*(?:s|sec|secs|seconds?)?)';
    const cutRangeMatch = raw.match(new RegExp(`\\b(?:cut|delete|remove|trim\\s+out|drop)(?:\\s+(?:the\\s+)?(?:section|part|video|clip|segment))?\\s+(?:from|between)\\s+(${ts})\\s+(?:to|and|-)\\s+(${ts})`, 'i'));
    if (cutRangeMatch) {
      const a = parseTime(cutRangeMatch[1]);
      const b = parseTime(cutRangeMatch[2]);
      if (a != null && b != null && b > a) {
        const start = Math.max(0, Math.min(maxDur, a));
        const end = Math.max(start, Math.min(maxDur, b));
        if (end > start) {
          actions.push({ type: 'cutRange', start, end });
          notes.push(`cut video from ${start.toFixed(1)}s to ${end.toFixed(1)}s`);
        }
      }
    }

    // 2. Dialogue cleanup / background voices / door closing / claps
    if (/\b(?:clear\s+foreground|dialogue\s+isolation|background\s+voice|other\s+voices?|people\s+talking|shouting|door\s*(?:closing|slam)|clap(?:ping|s)?|knock(?:ing)?)\b/i.test(lower)) {
      if (/\b(?:reset|turn\s+off|disable)\b/i.test(lower) && /\b(?:dialogue|cleanup|isolation)\b/i.test(lower)) {
        actions.push({ type: 'resetDialogueCleanup' });
        notes.push('reset dialogue cleanup to original audio');
      } else {
        actions.push({
          type: 'applyDialogueCleanup',
          preset: 'clear_foreground_voice',
          transientReduction: /\b(?:door|clap|bang|knock)\b/i.test(lower) ? 80 : 70,
          backgroundVoiceReduction: /\b(?:voice|shouting|talking|people)\b/i.test(lower) ? 75 : 65,
        });
        notes.push('apply Clear Foreground Voice (background voices, noise, door slams, and claps)');
      }
    }

    // 3. Grand Hall Vocal Reverb
    if (/\b(?:grand\s+hall|reverb|echo|hall\s+vocal)\b/i.test(lower)) {
      if (/\b(?:turn\s+off|disable|remove|reset)\b/i.test(lower)) {
        actions.push({ type: 'setReverb', target: 'original', enabled: false });
        notes.push('turn off Grand Hall Vocal reverb');
      } else {
        const target = /\bvoice[\s-]?over\b/i.test(lower) ? 'voiceover' : 'original';
        actions.push({ type: 'setReverb', target, preset: 'grand_hall_vocal', enabled: true });
        notes.push(`apply Grand Hall Vocal reverb on ${target === 'voiceover' ? 'voice-over' : 'original video audio'}`);
      }
    }

    // 4. Track volume & mute
    const volMatch = lower.match(/\b(?:set\s+)?(music|background\s+music|original(?:\s+audio|\s+video)?|voice[\s-]?over|sfx|sound\s+effects?)\s+(?:volume\s+)?(?:to\s+|at\s+)?(\d{1,3})\s*%?/i);
    if (volMatch) {
      const targetWord = volMatch[1];
      const pct = Math.max(0, Math.min(100, Number(volMatch[2])));
      const target = /music/.test(targetWord) ? 'music'
        : /voice/.test(targetWord) ? 'voiceover'
        : /sfx|sound\s+effect/.test(targetWord) ? 'sfx' : 'original';
      actions.push({ type: 'setVolume', target, volume: pct });
      notes.push(`set ${target} volume to ${pct}%`);
    } else if (/\bmute\s+(music|original|voice[\s-]?over|sfx|sound\s+effects?)\b/i.test(lower)) {
      const m = lower.match(/\bmute\s+(music|original|voice[\s-]?over|sfx|sound\s+effects?)\b/i);
      const target = /music/.test(m[1]) ? 'music' : /voice/.test(m[1]) ? 'voiceover' : /sfx|sound/.test(m[1]) ? 'sfx' : 'original';
      actions.push({ type: 'setMute', target, muted: true });
      notes.push(`mute ${target}`);
    } else if (/\bunmute\s+(music|original|voice[\s-]?over|sfx|sound\s+effects?)\b/i.test(lower)) {
      const m = lower.match(/\bunmute\s+(music|original|voice[\s-]?over|sfx|sound\s+effects?)\b/i);
      const target = /music/.test(m[1]) ? 'music' : /voice/.test(m[1]) ? 'voiceover' : /sfx|sound/.test(m[1]) ? 'sfx' : 'original';
      actions.push({ type: 'setMute', target, muted: false });
      notes.push(`unmute ${target}`);
    }

    // 5. Playback speed
    const speedMatch = lower.match(/\b(?:speed|playback\s+speed)\s+(?:to\s+|at\s+)?(\d+(?:\.\d+)?)\s*x?\b/i);
    if (speedMatch) {
      const speed = Math.max(0.25, Math.min(4, Number(speedMatch[1])));
      actions.push({ type: 'setSpeed', speed });
      notes.push(`set playback speed to ${speed}x`);
    }

    // 6. Captions instructions
    if (!/\b(?:word by word|word pairs|streaming|progressive)\b/i.test(raw) && (/\b(?:generate|create|add|make|transcribe)\b.{0,30}\b(?:captions?|subtitles?)\b/i.test(raw) || /క్యాప్షన్.*(?:జనరేట్|చేయ|పెట్టు)/u.test(raw))) {
      actions.push({ type: 'generateCaptions' });
      notes.push('generate captions from the current video');
    } else if (/\b(?:caption|captions|subtitle|subtitles|pairs?|word\s+by\s+word|streaming|progressive)\b/i.test(lower)) {
      actions.push({ type: 'editCaptions', instruction: raw });
      notes.push('edit captions');
    }

    // 7. Music / SFX / Voice-over creation intents (routed to real generator panels).
    if (/\b(?:add|generate|create|make|put)\b/i.test(lower) && /\b(?:background\s+music|music\s+track|music)\b/i.test(lower) && !volMatch) {
      actions.push({ type: 'requestMusic', prompt: raw });
      notes.push('open background music generator prompt');
    }
    if (/\b(?:add|generate|create|make|put)\b/i.test(lower) && /\b(?:sound\s+effect|sfx)\b/i.test(lower) && !volMatch) {
      actions.push({ type: 'requestSfx', prompt: raw });
      notes.push('open sound effect generator prompt');
    }
    if (/\b(?:add|generate|create|record|put)\b/i.test(lower) && /\b(?:voice[\s-]?over|narration)\b/i.test(lower) && !volMatch) {
      actions.push({ type: 'requestVoiceover', prompt: raw });
      notes.push('open voice-over prompt');
    }

    if (!actions.length) {
      return { actions: [], summary: '', matched: false };
    }
    return {
      actions,
      summary: `Planned: ${notes.join('; ')}.`,
      matched: true,
    };
  }

  const api = {
    parseTime,
    parseRange,
    planLocalEdit,
    version: '1.0.0',
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VoiceCutEditorChat = api;
})(typeof window !== 'undefined' ? window : globalThis);
