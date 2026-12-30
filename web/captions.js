/* Timed captions. Pure helpers are shared by the browser, server and tests. */
(function(root) {
  'use strict';
  const MAX_LINE_CHARS = 42;
  const MAX_LINES_PER_CUE = 2;
  const MAX_CUE_WORDS = 8;
  const MAX_CUE_DURATION = 4.2;
  const PAUSE_BREAK_SECONDS = 0.65;
  const cleanText = text => String(text ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g,'')
    .replace(/\r\n?/g,'\n')
    .split('\n')
    .map(part=>part.replace(/[^\S\n]+/g,' ').trim())
    .filter(Boolean)
    .join('\n')
    .slice(0,1000);
  function graphemeLength(text) {
    const s = String(text ?? '');
    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
      let n = 0;
      for (const _ of new Intl.Segmenter(undefined, {granularity:'grapheme'}).segment(s)) n++;
      return n;
    }
    return Array.from(s).length;
  }
  function hasIndicScript(text) {
    return /[\u0900-\u0D7F]/.test(String(text ?? ''));
  }
  function effectiveMaxLineChars(text, explicitMax) {
    if (explicitMax !== undefined) return explicitMax;
    return hasIndicScript(text) ? 28 : MAX_LINE_CHARS;
  }
  // Wrap plain text on space boundaries only (never mid-word or mid-conjunct).
  // Aim for <= maxLineChars graphemes per line and <= maxLines lines when balanced.
  function wrapCueText(text, maxLineChars, maxLines = MAX_LINES_PER_CUE) {
    const cleaned = cleanText(text);
    if (!cleaned) return '';
    const lineLimit = effectiveMaxLineChars(cleaned, maxLineChars);
    if (cleaned.includes('\n')) {
      const explicit = cleaned.split('\n').map(l=>l.trim()).filter(Boolean);
      if (explicit.length <= maxLines && explicit.every(l=>graphemeLength(l) <= lineLimit)) return explicit.join('\n');
    }
    const words = cleaned.replace(/\n+/g, ' ').split(' ').filter(Boolean);
    if (words.length <= 1) return words[0] || '';
    const totalLen = words.reduce((sum, w) => sum + graphemeLength(w), 0) + (words.length - 1);
    if (totalLen <= lineLimit) return words.join(' ');
    // For 2-line cards, pick the balanced split point on a space boundary so neither line breaks mid-word.
    if (maxLines === 2) {
      let bestIdx = -1, bestScore = Infinity;
      for (let i = 1; i < words.length; i++) {
        const left = words.slice(0, i).join(' ');
        const right = words.slice(i).join(' ');
        const lLen = graphemeLength(left), rLen = graphemeLength(right);
        const over = Math.max(0, lLen - lineLimit) + Math.max(0, rLen - lineLimit);
        const punctBonus = /[,;:—–.!?।。！？]$/.test(words[i - 1]) ? -3 : 0;
        const score = over * 100 + Math.abs(lLen - rLen) + punctBonus;
        if (score < bestScore) { bestScore = score; bestIdx = i; }
      }
      if (bestIdx > 0) return words.slice(0, bestIdx).join(' ') + '\n' + words.slice(bestIdx).join(' ');
    }
    const lines = [];
    let current = '';
    for (const word of words) {
      const candidate = current ? current + ' ' + word : word;
      if (current && graphemeLength(candidate) > lineLimit && lines.length + 1 < maxLines) {
        lines.push(current);
        current = word;
      } else {
        current = candidate;
      }
    }
    if (current) lines.push(current);
    return lines.join('\n');
  }
  // Split a long segment into natural phrase chunks on word boundaries with proportional timing.
  function splitSegmentToCues(start, end, text, maxLineChars) {
    const cleaned = cleanText(text).replace(/\n+/g, ' ');
    const lineLimit = effectiveMaxLineChars(cleaned, maxLineChars);
    const words = cleaned.split(' ').filter(Boolean);
    const maxCueChars = lineLimit * MAX_LINES_PER_CUE;
    if (words.length <= MAX_CUE_WORDS && graphemeLength(cleaned) <= maxCueChars) {
      return [{start, end, text: wrapCueText(cleaned, lineLimit, MAX_LINES_PER_CUE)}];
    }
    const groups = [];
    let cur = [], curChars = 0;
    for (const w of words) {
      const wLen = graphemeLength(w);
      const nextChars = cur.length ? curChars + 1 + wLen : wLen;
      if (cur.length && (cur.length >= MAX_CUE_WORDS || nextChars > maxCueChars)) {
        groups.push(cur);
        cur = [w];
        curChars = wLen;
      } else {
        cur.push(w);
        curChars = nextChars;
        if (cur.length >= 3 && (/[,;:—–]$/.test(w) && curChars >= Math.floor(lineLimit * 0.7) || /[.!?।。！？]$/.test(w))) {
          groups.push(cur);
          cur = [];
          curChars = 0;
        }
      }
    }
    if (cur.length) {
      // Avoid a 1-word orphan tail when it comfortably fits the previous card without exceeding 2 lines.
      if (cur.length === 1 && groups.length && graphemeLength(groups.at(-1).join(' ') + ' ' + cur[0]) <= maxCueChars + 6) {
        groups.at(-1).push(cur[0]);
      } else {
        groups.push(cur);
      }
    }
    const weights = groups.map(g => Math.max(1, g.reduce((s, w) => s + graphemeLength(w), 0)));
    const totalWeight = weights.reduce((a, b) => a + b, 0);
    const span = Math.max(0.01, end - start);
    let cursor = start;
    return groups.map((g, idx) => {
      const cStart = cursor;
      const cEnd = idx === groups.length - 1 ? end : Math.min(end, cStart + span * (weights[idx] / totalWeight));
      cursor = cEnd;
      return {start: cStart, end: Math.max(cEnd, cStart + 0.001), text: wrapCueText(g.join(' '), lineLimit, MAX_LINES_PER_CUE)};
    });
  }
  function validate(cues, maxDuration=86400) {
    if (!Array.isArray(cues) || cues.length > 2000) throw new Error('Expected at most 2,000 caption cues.');
    return cues.map(c => {
      const start=Number(c.start), end=Number(c.end), text=cleanText(c.text);
      if (!Number.isFinite(start) || !Number.isFinite(end) || start<0 || end<=start || end>maxDuration+0.1 || !text) throw new Error('Each caption needs text and valid start/end times within the media.');
      return {start,end,text};
    }).sort((a,b)=>a.start-b.start || a.end-b.end);
  }
  function fromTranscript(data, duration) {
    const words = Array.isArray(data.words) ? data.words.filter(w=>Number.isFinite(w.start) && Number.isFinite(w.end) && w.start>=0 && w.end>w.start && w.start<duration && cleanText(w.word)).sort((a,b)=>a.start-b.start) : [];
    let cues=[];
    if (words.length) {
      let group=[];
      const flush=()=>{
        if (!group.length) return;
        const joined = group.map(w=>cleanText(w.word).replace(/\n+/g,' ')).join(' ');
        cues.push({start:group[0].start,end:Math.min(duration,group.at(-1).end),text:wrapCueText(joined,undefined,MAX_LINES_PER_CUE)});
        group=[];
      };
      for (const w of words) {
        const wText = cleanText(w.word).replace(/\n+/g,' ');
        const currentText = group.map(x=>cleanText(x.word).replace(/\n+/g,' ')).join(' ');
        const maxCueChars = effectiveMaxLineChars(currentText + ' ' + wText) * MAX_LINES_PER_CUE;
        const maxWords = hasIndicScript(currentText + ' ' + wText) ? 6 : MAX_CUE_WORDS;
        const nextLen = currentText ? graphemeLength(currentText) + 1 + graphemeLength(wText) : graphemeLength(wText);
        if (group.length && (
          group.length >= maxWords ||
          w.end - group[0].start > MAX_CUE_DURATION ||
          w.start - group.at(-1).end > PAUSE_BREAK_SECONDS ||
          nextLen > maxCueChars
        )) flush();
        group.push(w);
        if (/[.!?।。！？]$/.test(wText) || (group.length >= 4 && /[,;:—–]$/.test(wText))) flush();
      }
      flush();
    } else if (Array.isArray(data.segments)) {
      for (const s of data.segments) {
        if (Number.isFinite(s.start) && Number.isFinite(s.end) && s.start>=0 && s.end>s.start && s.start<duration && cleanText(s.text) && !(s.no_speech_prob>0.8)) {
          cues.push(...splitSegmentToCues(s.start, Math.min(duration, s.end), s.text));
        }
      }
    } else throw new Error('Provider did not return timed words or segments.');
    return validate(cues,duration);
  }
  // Emit 1 cue per spoken word using exact word timestamps when available,
  // or proportional grapheme/character-length weights when splitting phrase segments.
  function splitSpanByWordChars(start,end,text,maxDur) {
    const words=cleanText(text).split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const safeEnd=Math.min(maxDur||Infinity,end);
    const totalDur=safeEnd-start;
    if (!Number.isFinite(totalDur)||totalDur<=0) return [];
    if (words.length===1) return [{start,end:safeEnd,text:words[0]}];
    const weights=words.map(w=>Math.max(1,graphemeLength(w)));
    const weightSum=weights.reduce((a,b)=>a+b,0);
    const out=[];
    let cursor=start;
    for (let i=0;i<words.length;i++) {
      const share=(weights[i]/weightSum)*totalDur;
      const wEnd=i===words.length-1?safeEnd:Math.min(safeEnd,cursor+Math.max(0.04,share));
      if (wEnd>cursor) out.push({start:cursor,end:wEnd,text:words[i]});
      cursor=wEnd;
    }
    return out;
  }
  function wordByWordFromTranscript(data,duration) {
    if (!data||!Number.isFinite(duration)||duration<=0) throw new Error('Invalid transcript or media duration.');
    const raw=[];
    if (Array.isArray(data.words)&&data.words.length) {
      const sorted=data.words
        .map(w=>({word:cleanText(w?.word??w?.text??''),start:Number(w?.start),end:Number(w?.end)}))
        .filter(w=>w.word&&Number.isFinite(w.start)&&Number.isFinite(w.end)&&w.start>=0&&w.start<duration)
        .sort((a,b)=>a.start-b.start||a.end-b.end);
      for (let i=0;i<sorted.length;i++) {
        const cur=sorted[i];
        const nextStart=i+1<sorted.length?sorted[i+1].start:duration;
        const maxEnd=Math.min(duration,nextStart>cur.start?nextStart:duration);
        const wEnd=Math.min(maxEnd,Math.max(cur.end,cur.start+0.04));
        if (wEnd>cur.start) raw.push({start:cur.start,end:wEnd,text:cur.word});
      }
      return validate(raw,duration);
    }
    if (Array.isArray(data.segments)&&data.segments.length) {
      for (const s of data.segments) {
        if (Number.isFinite(s.start)&&Number.isFinite(s.end)&&s.start>=0&&s.end>s.start&&s.start<duration&&cleanText(s.text)&&!(s.no_speech_prob>0.8)) {
          raw.push(...splitSpanByWordChars(s.start,s.end,s.text,duration));
        }
      }
      return validate(raw,duration);
    }
    return [];
  }
  function wordByWordFromCues(cues,duration) {
    const safe=Array.isArray(cues)?cues:[];
    const maxDur=Number.isFinite(duration)&&duration>0?duration:Infinity;
    const out=[];
    for (const c of safe) {
      const start=Number(c?.start),end=Number(c?.end);
      if (!Number.isFinite(start)||!Number.isFinite(end)||end<=start||start>=maxDur) continue;
      out.push(...splitSpanByWordChars(Math.max(0,start),Math.min(maxDur,end),c.text,maxDur));
    }
    return validate(out,Number.isFinite(maxDur)?maxDur:undefined);
  }
  function active(cues,time) { return (cues || []).filter(c=>time>=c.start && time<c.end).map(c=>c.text).join('\n'); }
  function forExport(cues,ranges,speed=1,speeds=[]) {
    if (!Number.isFinite(speed) || speed<=0) throw new Error('Invalid playback speed.');
    const spd=Array.isArray(speeds)?speeds.filter(s=>s&&Number.isFinite(s.start)&&Number.isFinite(s.end)&&Number.isFinite(s.rate)&&s.end>s.start&&s.rate>0):[];
    const rateAt=t=>{ for (const s of spd) { if (t>=s.start&&t<s.end) return s.rate; } return 1; };
    let offset=0; const output=[];
    for (const range of ranges) {
      const pts=[range.start];
      for (const s of spd) { if (s.end>range.start&&s.start<range.end) pts.push(Math.min(range.end,Math.max(range.start,s.start)),Math.min(range.end,Math.max(range.start,s.end))); }
      pts.push(range.end); pts.sort((a,b)=>a-b);
      for (let i=0;i+1<pts.length;i++) {
        const a=pts[i],b=pts[i+1];
        if (b<=a) continue;
        const rate=rateAt((a+b)/2);
        for (const cue of validate(cues)) {
          const start=Math.max(cue.start,a), end=Math.min(cue.end,b);
          if (end>start) output.push({text:cue.text,start:(offset+(start-a)/rate)/speed,end:(offset+(end-a)/rate)/speed});
        }
        offset+=(b-a)/rate;
      }
    }
    return output.sort((a,b)=>a.start-b.start);
  }
  function timecode(seconds,comma=false) {
    const total=Math.max(0,Math.round(seconds*1000));
    const pad=(v,n=2)=>String(v).padStart(n,'0');
    return `${pad(Math.floor(total/3600000))}:${pad(Math.floor(total/60000)%60)}:${pad(Math.floor(total/1000)%60)}${comma?',':'.'}${pad(total%1000,3)}`;
  }
  function serialize(cues,format='srt') {
    const escape=text=>wrapCueText(text,undefined,MAX_LINES_PER_CUE).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
    return (format==='vtt'?'WEBVTT\n\n':'')+validate(cues).map((c,i)=>`${i+1}\n${timecode(c.start,format==='srt')} --> ${timecode(Math.max(c.end,c.start+0.001),format==='srt')}\n${escape(c.text)}\n`).join('\n');
  }
  // Wrap lines strictly on word boundaries (spaces and explicit newlines).
  // Never split words mid-syllable, mid-character, or across Indic conjuncts/vowel signs (మాత్రలు).
  function linesFor(ctx,text,width) {
    const lines=[];
    const paragraphs=String(text ?? '').split('\n');
    for (const para of paragraphs) {
      const words=para.trim().split(/\s+/).filter(Boolean);
      if (!words.length) continue;
      let line='';
      for (const word of words) {
        const candidate=line ? line+' '+word : word;
        if (line && ctx.measureText(candidate).width>width) {
          lines.push(line);
          line=word;
        } else {
          line=candidate;
        }
      }
      if (line) lines.push(line);
    }
    return lines;
  }
  function widestLine(ctx,lines) {
    let max=0;
    for (const line of lines) {
      const w=ctx.measureText(line).width;
      if (w>max) max=w;
    }
    return max;
  }
  // Inspect cues before export/publishing to flag mid-word wraps, overflow (>2 lines),
  // overlaps, ultra-short flashes, or safe-margin risks.
  function inspectCues(cues, maxLineChars = MAX_LINE_CHARS) {
    const issues=[];
    const list=Array.isArray(cues) ? cues : [];
    for (let i=0;i<list.length;i++) {
      const c=list[i];
      const raw=String(c?.text ?? '');
      const explicitLines=raw.split('\n').map(s=>s.trim()).filter(Boolean);
      const rendered=explicitLines.length>1 ? explicitLines : wrapCueText(raw,maxLineChars,MAX_LINES_PER_CUE).split('\n').filter(Boolean);
      if (rendered.length>MAX_LINES_PER_CUE) {
        issues.push({index:i,type:'too_many_lines',message:`Caption ${i+1} spans ${rendered.length} lines (keep to at most ${MAX_LINES_PER_CUE} lines).`});
      }
      const longToken=raw.split(/\s+/).find(w=>graphemeLength(w)>maxLineChars);
      if (longToken) {
        issues.push({index:i,type:'unbroken_token',message:`Caption ${i+1} has a single unbroken token of ${graphemeLength(longToken)} characters without spaces.`});
      } else if (rendered.some(l=>graphemeLength(l)>maxLineChars+4)) {
        issues.push({index:i,type:'line_too_long',message:`Caption ${i+1} exceeds safe line length (${maxLineChars} characters per line).`});
      }
      if (Number.isFinite(c?.start) && Number.isFinite(c?.end)) {
        if (c.end-c.start<0.35) {
          issues.push({index:i,type:'too_short',message:`Caption ${i+1} flashes for ${(c.end-c.start).toFixed(2)}s (under 0.35s).`});
        }
        if (i>0 && Number.isFinite(list[i-1]?.end) && c.start<list[i-1].end-0.01) {
          issues.push({index:i,type:'overlap',message:`Caption ${i+1} overlaps with Caption ${i}.`});
        }
      }
    }
    return issues;
  }
  function styleFor(style) {
    if(style==='gold') return {color:'#ffe38a',background:'#14233b'};
    if(style==='paper') return {color:'#111',background:'#fff'};
    return {color:'#fff',background:'rgba(0,0,0,0.82)'};
  }
  function draw(ctx,text,width,height,style) {
    if (!text) return;
    ctx.save();
    const safeWidth=width*0.84;
    const minSize=10;
    let size=Math.max(14,Math.round(Math.min(height*0.043,width*0.052)));
    const fontFor=px=>`600 ${px}px system-ui, -apple-system, "Noto Sans Telugu", "Noto Sans Devanagari", "Noto Sans Tamil", "Noto Sans Kannada", "Noto Sans Malayalam", "Noto Sans Bengali", sans-serif`;
    // Normalize single-line cues into balanced <=2-line word-wrapped text first when needed.
    const prepared=String(text).includes('\n') ? String(text) : wrapCueText(text,undefined,MAX_LINES_PER_CUE);
    ctx.font=fontFor(size);
    let lines=linesFor(ctx,prepared,safeWidth);
    // Shrink font cleanly so lines fit <= 2 lines (or vertical budget) AND no single word exceeds safeWidth,
    // rather than horizontally squishing glyphs or splitting words mid-syllable.
    while (size>minSize && (
      lines.length>MAX_LINES_PER_CUE && !String(text).includes('\n') ||
      lines.length*size*1.35>height*0.42 ||
      widestLine(ctx,lines)>safeWidth
    )) {
      size--;
      ctx.font=fontFor(size);
      lines=linesFor(ctx,prepared,safeWidth);
    }
    const lineHeight=size*1.38;
    const padX=Math.max(10,Math.round(size*0.55)), padY=Math.max(6,Math.round(size*0.32));
    const boxW=Math.min(width*0.88, Math.max(width*0.24, widestLine(ctx,lines)+padX*2));
    const boxH=lines.length*lineHeight+padY*2;
    const bottom=height*0.91, top=Math.max(height*0.06, bottom-boxH);
    const colors=styleFor(style);ctx.fillStyle=colors.background;
    ctx.fillRect((width-boxW)/2, top, boxW, boxH);
    ctx.textAlign='center';ctx.textBaseline='top';ctx.fillStyle=colors.color;
    lines.forEach((line,i)=>ctx.fillText(line,width/2,top+padY+i*lineHeight,safeWidth));
    ctx.restore();
  }
  // Parse "MM:SS", "HH:MM:SS", "MM:SS.mmm", or plain seconds like "12.5" / "12s".
  function parseTimestamp(token) {
    const raw = String(token ?? '').trim().toLowerCase().replace(/s(?:ec(?:onds?)?)?$/, '');
    if (!raw) return null;
    if (raw.includes(':')) {
      const parts = raw.split(':').map(Number);
      if (parts.some(n => !Number.isFinite(n) || n < 0) || parts.length < 2 || parts.length > 3) return null;
      return parts.length === 2 ? parts[0] * 60 + parts[1] : parts[0] * 3600 + parts[1] * 60 + parts[2];
    }
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  function extractScope(text) {
    const ts = '(?:\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\.\\d+)?|\\d+(?:\\.\\d+)?\\s*(?:s|sec|secs|seconds?)?)';
    const rangeRe = new RegExp(`\\b(?:from|between)\\s+(${ts})\\s+(?:to|and|-)\\s+(${ts})`, 'i');
    const rm = text.match(rangeRe);
    if (rm) {
      const a = parseTimestamp(rm[1]), b = parseTimestamp(rm[2]);
      if (a != null && b != null && b > a) return { start: a, end: b };
    }
    const atRe = new RegExp(`\\bat\\s+(${ts})\\b`, 'i');
    const am = text.match(atRe);
    if (am) {
      const a = parseTimestamp(am[1]);
      if (a != null) return { at: a };
    }
    return null;
  }
  function cueInScope(cue, scope) {
    if (!scope) return true;
    if (scope.at != null) return scope.at >= cue.start - 0.5 && scope.at <= cue.end + 0.5;
    return cue.end > scope.start && cue.start < scope.end;
  }
  // Deterministic rule-based caption editor (works offline / without LLM keys).
  // Supports: timestamp-scoped edits, add/delete/replace, shifting times,
  // setting/capping duration, grouping into pairs or N-word chunks, streaming
  // word-by-word (or progressive reveal), single-line split, merging short cues,
  // case changes, and removing filler words.
  function applyEditInstruction(cues, instruction, maxDuration = 86400) {
    const inst = String(instruction ?? '').trim();
    if (!inst) throw new Error('Describe how you want to edit the captions.');
    const safeMax = Number.isFinite(Number(maxDuration)) && Number(maxDuration) > 0 ? Number(maxDuration) : 86400;
    let working = validate((cues || []).map(c => ({ start: c.start, end: c.end, text: c.text })), safeMax);
    const lower = inst.toLowerCase();
    const scope = extractScope(inst);
    const actions = [];

    // 1. Add a new caption: "add caption at 0:05 for 3 seconds: Hello everyone"
    const addMatch = inst.match(/\badd\s+(?:a\s+)?caption\b[\s\S]*?(?::|saying|with\s+text|text)\s*["“]?([^"”\n]+)["”]?$/i);
    if (addMatch && scope) {
      const start = scope.start != null ? scope.start : scope.at;
      const durMatch = inst.match(/\b(?:for|duration|last(?:ing)?)\s+(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds?)?\b/i);
      const dur = durMatch ? Math.max(0.2, Number(durMatch[1])) : 3;
      const end = scope.end != null ? scope.end : Math.min(safeMax, start + dur);
      if (start < safeMax && end > start) {
        working.push({ start, end, text: wrapCueText(addMatch[1].trim()) });
        actions.push(`added caption at ${timecode(start)}`);
        return { cues: validate(working, safeMax), summary: `Applied: ${actions.join(', ')}.`, matched: true };
      }
    }

    // 2. Delete captions in a timestamp/range
    if (/\b(?:delete|remove)\s+(?:all\s+)?captions?\b/i.test(lower) && scope) {
      const before = working.length;
      working = working.filter(c => !cueInScope(c, scope));
      actions.push(`removed ${before - working.length} caption${before - working.length === 1 ? '' : 's'}`);
    }

    // 3. Replace text at timestamp or range: 'at 0:10 change caption to "Welcome back"'
    const replaceMatch = inst.match(/\b(?:change|replace|set|edit|update|make)\b(?:\s+(?:the\s+)?(?:caption|text))?(?:\s+text)?\s+(?:to|with)\s+["“]([^"”]+)["”]/i)
      || inst.match(/\b(?:change|replace|set|update)\s+(?:the\s+)?(?:caption|text)\s+(?:to|with)\s+([^\n.,;]+)$/i);
    if (replaceMatch && scope) {
      let replaced = 0;
      const replacement = cleanText(replaceMatch[1]);
      if (replacement) {
        working = working.map(c => {
          if (!cueInScope(c, scope)) return c;
          replaced++;
          return { ...c, text: wrapCueText(replacement) };
        });
        if (replaced) actions.push(`updated text on ${replaced} caption${replaced === 1 ? '' : 's'}`);
      }
    }

    // 4. Remove filler words (um, uh, erm, hmm)
    if (/\b(?:remove|strip|clean)\s+(?:filler|uh|um)\b|\bfiller\s+words?\b/i.test(lower)) {
      let cleanedCount = 0;
      working = working.map(c => {
        if (!cueInScope(c, scope)) return c;
        const next = cleanText(c.text.replace(/\b(um+|uh+|erm+|hmm+)\b[,\s]*/gi, ' '));
        if (next && next !== c.text) { cleanedCount++; return { ...c, text: next }; }
        return c;
      }).filter(c => c.text.trim().length > 0);
      if (cleanedCount) actions.push(`removed filler words from ${cleanedCount} caption${cleanedCount === 1 ? '' : 's'}`);
    }

    // 5. Shift timing earlier / later
    const shiftMatch = lower.match(/\b(?:shift|move|delay|advance)\b[\s\S]*?(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds?)\s*(earlier|later|forward|back(?:ward)?|ahead)?/i);
    if (shiftMatch && /\b(?:shift|move|delay|advance|earlier|later|forward|back)\b/i.test(lower)) {
      let delta = Number(shiftMatch[1]);
      const dir = (shiftMatch[2] || '').toLowerCase();
      if (dir === 'earlier' || dir === 'back' || dir === 'backward' || /\bearlier\b/.test(lower)) delta = -Math.abs(delta);
      else if (dir === 'later' || dir === 'forward' || dir === 'ahead' || /\b(?:later|delay)\b/.test(lower)) delta = Math.abs(delta);
      if (Number.isFinite(delta) && delta !== 0) {
        let shifted = 0;
        working = working.map(c => {
          if (!cueInScope(c, scope)) return c;
          const dur = Math.max(0.1, c.end - c.start);
          const start = Math.max(0, Math.min(safeMax - 0.1, c.start + delta));
          const end = Math.min(safeMax, Math.max(start + 0.1, c.end + delta === start + dur ? c.end + delta : start + dur));
          shifted++;
          return { ...c, start, end };
        });
        if (shifted) actions.push(`shifted ${shifted} caption${shifted === 1 ? '' : 's'} by ${delta > 0 ? '+' : ''}${delta.toFixed(2)}s`);
      }
    }

    // 6. Merge short/adjacent captions
    if (/\b(?:merge|combine|join)\b/i.test(lower) && /\bcaptions?\b|\bshort\b|\blines?\b/i.test(lower)) {
      const merged = [];
      for (const c of working) {
        const prev = merged[merged.length - 1];
        if (prev && cueInScope(prev, scope) && cueInScope(c, scope) && (c.start - prev.end <= 0.6) && (c.end - prev.start <= 5)) {
          prev.end = c.end;
          prev.text = wrapCueText((prev.text + ' ' + c.text).replace(/\n+/g, ' '));
        } else {
          merged.push({ ...c });
        }
      }
      actions.push(`merged from ${working.length} to ${merged.length} captions`);
      working = merged;
    }

    // 7. Split into pairs / N-word chunks / streaming (progressive reveal or word-by-word)
    const pairWordsMatch = lower.match(/\b(\d+)\s*(?:words?\s*(?:per\s*(?:caption|cue|line|pair)|at\s+a\s+time)|word\s*(?:pairs?|chunks?|captions?|stream))\b/);
    const wantsProgressive = /\b(?:progressive|typewriter|build\s*up|reveal|accumulate|karaoke)\b/i.test(lower);
    const wantsWordByWord = /\b(?:word\s+by\s+word|one\s+word\s+at\s+a\s+time|single\s+word)\b/i.test(lower);
    const wantsPairs = /\b(?:pairs?|two\s+words?|2\s+words?)\b/i.test(lower);
    const wantsStream = /\b(?:stream(?:ing)?|more\s+stream|faster\s+captions?|short(?:er)?\s+bursts?)\b/i.test(lower);
    if (pairWordsMatch || wantsWordByWord || wantsPairs || wantsStream || wantsProgressive) {
      const wordsPerCue = wantsWordByWord ? 1
        : pairWordsMatch ? Math.max(1, Math.min(8, Number(pairWordsMatch[1])))
        : wantsPairs ? 2
        : wantsStream ? 2 : 3;
      const expanded = [];
      let changed = 0;
      for (const c of working) {
        if (!cueInScope(c, scope)) { expanded.push(c); continue; }
        const words = c.text.replace(/\n+/g, ' ').split(/\s+/).filter(Boolean);
        if (words.length <= (wantsProgressive ? 1 : wordsPerCue)) { expanded.push(c); continue; }
        const span = Math.max(0.05, c.end - c.start);
        const chunks = [];
        for (let i = 0; i < words.length; i += wordsPerCue) {
          chunks.push(wantsProgressive ? words.slice(0, Math.min(words.length, i + wordsPerCue)) : words.slice(i, i + wordsPerCue));
        }
        const weights = wantsProgressive
          ? chunks.map(() => 1)
          : chunks.map(g => Math.max(1, g.reduce((s, w) => s + graphemeLength(w), 0)));
        const totalW = weights.reduce((a, b) => a + b, 0);
        let cur = c.start;
        chunks.forEach((g, idx) => {
          const end = idx === chunks.length - 1 ? c.end : Math.min(c.end, cur + span * (weights[idx] / totalW));
          expanded.push({ start: cur, end: Math.max(cur + 0.05, end), text: g.join(' ') });
          cur = end;
        });
        changed++;
      }
      if (changed) {
        working = expanded;
        actions.push(wantsProgressive
          ? `converted ${changed} caption${changed === 1 ? '' : 's'} to progressive ${wordsPerCue}-word streaming`
          : `split ${changed} caption${changed === 1 ? '' : 's'} into ${wordsPerCue}-word ${wordsPerCue === 2 ? 'pairs' : 'chunks'}`);
      }
    }

    // 8. Duration cap or fixed duration per caption
    const maxDurMatch = lower.match(/\b(?:max(?:imum)?|at\s+most|no\s+longer\s+than|under)\s+(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds?)\b/);
    const exactDurMatch = !maxDurMatch && lower.match(/\b(?:each\s+caption|duration(?:\s+of)?|last(?:ing)?|for)\s+(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds?)\b/);
    if ((maxDurMatch || exactDurMatch) && !addMatch && !shiftMatch) {
      const target = Math.max(0.2, Math.min(30, Number((maxDurMatch || exactDurMatch)[1])));
      let adjusted = 0;
      working = working.map(c => {
        if (!cueInScope(c, scope)) return c;
        const curDur = c.end - c.start;
        const nextDur = maxDurMatch ? Math.min(curDur, target) : target;
        const nextEnd = Math.min(safeMax, c.start + nextDur);
        if (Math.abs(nextEnd - c.end) > 0.01 && nextEnd > c.start) {
          adjusted++;
          return { ...c, end: nextEnd };
        }
        return c;
      });
      if (adjusted) actions.push(`adjusted duration on ${adjusted} caption${adjusted === 1 ? '' : 's'} (${maxDurMatch ? 'max ' : ''}${target}s)`);
    }

    // 9. Single-line formatting
    if (/\b(?:single\s+line|one\s+line|1\s+line)\b/i.test(lower)) {
      working = working.map(c => cueInScope(c, scope) ? { ...c, text: c.text.replace(/\n+/g, ' ').trim() } : c);
      actions.push('converted captions to single line');
    }

    // 10. Casing
    if (/\b(?:upper\s*case|all\s+caps|capital\s+letters)\b/i.test(lower)) {
      working = working.map(c => cueInScope(c, scope) ? { ...c, text: c.text.toUpperCase() } : c);
      actions.push('converted text to uppercase');
    } else if (/\b(?:lower\s*case)\b/i.test(lower)) {
      working = working.map(c => cueInScope(c, scope) ? { ...c, text: c.text.toLowerCase() } : c);
      actions.push('converted text to lowercase');
    }

    // Resolve accidental overlaps created by fixed-duration expansions.
    working.sort((a, b) => a.start - b.start || a.end - b.end);
    for (let i = 0; i + 1 < working.length; i++) {
      if (working[i].end > working[i + 1].start) {
        const clamped = Math.max(working[i].start + 0.05, working[i + 1].start - 0.01);
        working[i].end = Math.min(working[i].end, clamped);
      }
    }
    const result = validate(working.filter(c => c.end > c.start && c.text.trim()), safeMax);
    if (!actions.length) return { cues: result, summary: '', matched: false };
    return { cues: result, summary: `Applied: ${actions.join(', ')}. (${result.length} captions total.)`, matched: true };
  }
  const api={cleanText,graphemeLength,wrapCueText,splitSegmentToCues,inspectCues,linesFor,validate,fromTranscript,wordByWordFromTranscript,wordByWordFromCues,active,forExport,timecode,serialize,draw,styleFor,parseTimestamp,applyEditInstruction};
  root.VoiceCutCaptions=api;
  if(typeof module!=='undefined') module.exports=api;
})(globalThis);
