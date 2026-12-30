/* Pure helpers, shared by browser and Node tests. */
(function(root) {
  'use strict';
  const TTL_MS = 15 * 60 * 1000;
  // Project names stay on this device. Matching supports a small number of
  // spelling mistakes without sending project names to a remote service.
  function normalizeLibraryName(value) {
    return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC').toLocaleLowerCase();
  }
  function libraryWordDistance(a, b, limit) {
    const aa = Array.from(a), bb = Array.from(b);
    if (aa.length > 100 || bb.length > 100 || Math.abs(aa.length - bb.length) > limit) return limit + 1;
    const rows = Array.from({length: aa.length + 1}, () => new Uint16Array(bb.length + 1));
    for (let i = 0; i <= aa.length; i++) rows[i][0] = i;
    for (let j = 0; j <= bb.length; j++) rows[0][j] = j;
    for (let i = 1; i <= aa.length; i++) for (let j = 1; j <= bb.length; j++) {
      let best = Math.min(rows[i-1][j] + 1, rows[i][j-1] + 1, rows[i-1][j-1] + (aa[i-1] === bb[j-1] ? 0 : 1));
      if (i > 1 && j > 1 && aa[i-1] === bb[j-2] && aa[i-2] === bb[j-1]) best = Math.min(best, rows[i-2][j-2] + 1);
      rows[i][j] = best;
    }
    return rows[aa.length][bb.length];
  }
  function libraryLocalDate(value) {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return '';
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  }
  function searchLibraryProjects(projects, query, modifiedDate) {
    const text = normalizeLibraryName(query).trim();
    const terms = text.match(/[\p{L}\p{M}\p{N}]+/gu) || [];
    const date = String(modifiedDate || '');
    return (Array.isArray(projects) ? projects : []).filter(project => {
      if (date && libraryLocalDate(project.modified) !== date) return false;
      if (!text) return true;
      const name = normalizeLibraryName(project.name);
      if (name.includes(text)) return true;
      if (!terms.length) return false;
      const words = name.match(/[\p{L}\p{M}\p{N}]+/gu) || [];
      return terms.every(term => words.some(word => {
        if (word.includes(term)) return true;
        const len = Array.from(term).length;
        const tolerance = len >= 6 ? 2 : len >= 3 ? 1 : 0;
        return tolerance > 0 && libraryWordDistance(term, word, tolerance) <= tolerance;
      }));
    });
  }
  function mainRanges(project) {
    const start = Number(project.trimStart), end = Number(project.trimEnd || project.duration);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > project.duration + 0.01) throw new Error('Choose a valid start and end within the video.');
    const kept = (project.segments || []).map(s => ({start: Math.max(start, s.start), end: Math.min(end, s.end)})).filter(s => s.end > s.start).sort((a,b) => a.start-b.start);
    if (!kept.length) throw new Error('No video segments remain. Undo deletion or upload a video.');
    // Coalesce contiguous segments (e.g. after Split without Delete) so preview
    // and export never pause/seek/click across a 0ms split boundary.
    const merged = [kept[0]];
    for (let i = 1; i < kept.length; i++) {
      const prev = merged[merged.length - 1], cur = kept[i];
      if (cur.start <= prev.end + 0.002) prev.end = Math.max(prev.end, cur.end);
      else merged.push({start: cur.start, end: cur.end});
    }
    return merged;
  }
  function openingRanges(project) {
    return (Array.isArray(project.openingClips) ? project.openingClips : []).slice(0, 20)
      .filter(r => r && Number.isFinite(r.start) && Number.isFinite(r.end) && r.start >= 0 && r.end <= project.duration && r.end - r.start >= 0.05)
      .map(({ start, end }) => ({ start, end }));
  }
  function ranges(project) { return [...openingRanges(project), ...mainRanges(project)]; }
  function validMarkedRange(project, start, end) {
    return Number.isFinite(start) && Number.isFinite(end) && end - start >= 0.05 &&
      mainRanges(project).some(r => start >= r.start - 0.001 && end <= r.end + 0.001);
  }
  function clipAudioAt(project, time) {
    const entries = Array.isArray(project.clipAudioRanges) ? project.clipAudioRanges : [];
    for (let i = entries.length - 1; i >= Math.max(0, entries.length - 50); i--) {
      const r = entries[i];
      if (r && time >= r.start && time < r.end) return r;
    }
    return null;
  }
  // For MP4, plain containers first: explicit avc1 codec strings make Chrome (phone
  // Chrome especially) write cut-short MP4 files, while the default
  // container choice records reliably.
  function mimeOptions(format) {
    if (format === 'mp4') return ['video/mp4', 'video/mp4;codecs=avc1,opus', 'video/mp4;codecs=avc1.42E01E,mp4a.40.2'];
    // Chrome's default WebM encoder (often VP8) can stop writing video
    // frames while audio continues. Prefer VP9 where available; retain the
    // other choices for browsers that cannot record VP9.
    return ['video/webm;codecs=vp9,opus', 'video/webm', 'video/webm;codecs=vp8,opus'];
  }
  function mimeFor(format, supports) {
    const mime = mimeOptions(format).find(supports);
    if (!mime) throw new Error(format.toUpperCase() + ' recording is unavailable in this browser. Choose another format.');
    return mime;
  }
  // A phone recorder can silently write only the first seconds: anything
  // finite under half the expected length counts as cut short. Unmeasurable
  // files (WebM reports no length) pass so they are never wrongly rejected.
  function exportLooksShort(measured, expected) {
    if (!Number.isFinite(measured) || !Number.isFinite(expected) || expected <= 0) return false;
    if (expected <= 5) return measured < expected - 2;
    return measured < expected * 0.5;
  }
  function webmFallbackWarning(mime) {
    if (!/^video\/webm(?:;|$)/i.test(String(mime || '')) || /(?:^|[;,=])\s*vp9(?:\s*[,;]|$)/i.test(String(mime || ''))) return '';
    return ' This browser uses a different WebM recorder. The picture may stop early; preview the whole video before downloading.';
  }
  // Planning primitive only: positions supplied here are seconds on the
  // same kept/output timeline as videoSeconds. Export engines must explicitly
  // implement the held-picture and audio tail before exposing any toggle.
  function audioDurationPlan(videoSeconds, clips, extend) {
    const video = Number(videoSeconds);
    if (!Number.isFinite(video) || video < 0) throw new Error('Video duration is unavailable.');
    let lastAudioEnd = 0, invalidClips = 0;
    for (const clip of Array.isArray(clips) ? clips : []) {
      if (!clip) { invalidClips++; continue; }
      const start = Number(clip.startTime), duration = Number(clip.duration);
      const trimStart = Number(clip.trimStart ?? 0), trimEnd = Number(clip.trimEnd ?? 0);
      if (![start, duration, trimStart, trimEnd].every(Number.isFinite) ||
          start < 0 || duration < 0 || trimStart < 0 || trimEnd < 0 || trimStart + trimEnd > duration) {
        invalidClips++; continue;
      }
      const length = duration - trimStart - trimEnd;
      if (length > 0) lastAudioEnd = Math.max(lastAudioEnd, start + length);
    }
    const hasOverflow = lastAudioEnd > video;
    const outputDuration = extend === true && hasOverflow ? lastAudioEnd : video;
    return {videoDuration: video, lastAudioEnd, hasOverflow, outputDuration, extension: outputDuration - video, invalidClips};
  }
  // Each overlay owns its extension setting. Existing saved projects with the
  // former global setting keep their prior behavior until individually changed.
  function clipExtendsVideo(clip, legacyExtend = false) {
    return !!clip && (clip.extendVideo === true || (clip.extendVideo == null && legacyExtend === true));
  }
  function individualAudioDurationPlan(videoSeconds, clips, legacyExtend = false) {
    const base = audioDurationPlan(videoSeconds, clips, false);
    let enabledEnd = base.videoDuration;
    for (const clip of Array.isArray(clips) ? clips : []) {
      if (!clipExtendsVideo(clip, legacyExtend)) continue;
      const start=Number(clip.startTime), duration=Number(clip.duration), a=Number(clip.trimStart ?? 0), b=Number(clip.trimEnd ?? 0);
      if (![start,duration,a,b].every(Number.isFinite) || start<0 || duration<0 || a<0 || b<0 || a+b>duration) continue;
      const length=duration-a-b;
      if (length>0) enabledEnd=Math.max(enabledEnd,start+length);
    }
    return {...base, outputDuration:enabledEnd, extension:enabledEnd-base.videoDuration};
  }
  // Return non-destructive, kept-timeline intervals where a selected track is
  // replaced by sound effects. Muted effects don't replace anything. The
  // effect itself is never a target, and disabled tails stop at video end.
  function replacementIntervals(clips, targetId, videoSeconds, legacyExtend = false) {
    if (!Number.isFinite(videoSeconds) || videoSeconds < 0) throw new Error('Video duration is unavailable.');
    const intervals=[];
    for (const clip of Array.isArray(clips) ? clips : []) {
      if (!clip || clip.type!=='sfx' || clip.muted || clip.replaceAudio !== true || clip.id===targetId ||
          !Array.isArray(clip.replaceTargets) || !clip.replaceTargets.includes(targetId)) continue;
      const start=Number(clip.startTime), duration=Number(clip.duration), a=Number(clip.trimStart ?? 0), b=Number(clip.trimEnd ?? 0);
      if (![start,duration,a,b].every(Number.isFinite) || start<0 || duration<0 || a<0 || b<0 || a+b>duration) continue;
      const end=Math.min(start+duration-a-b, clipExtendsVideo(clip,legacyExtend) ? Infinity : videoSeconds);
      if (end>start) intervals.push({start,end});
    }
    intervals.sort((a,b)=>a.start-b.start);
    const merged=[];
    for (const interval of intervals) {
      const last=merged[merged.length-1];
      if(last && interval.start<=last.end) last.end=Math.max(last.end,interval.end);
      else merged.push({...interval});
    }
    return merged;
  }
  // A file name is not HTML. Downloads and the share sheet need a name that
  // devices accept: no entity escaping ("Tom &amp; Jerry"), no path separators
  // or reserved characters, no control codes, and never an empty stem.
  function safeFileName(name, fallback = 'VoiceCut video', maxLength = 80) {
    const cleaned = String(name ?? '')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .replace(/[\\/:*?"<>|]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+/, '')
      .slice(0, Math.max(1, Number(maxLength) || 80))
      .trim();
    return cleaned || String(fallback || 'VoiceCut video');
  }
  function extension(mime) { return mime.startsWith('video/mp4') ? 'mp4' : 'webm'; }
  function expired(createdAt, now = Date.now()) { return now - createdAt >= TTL_MS; }
  // Crop rectangle in source pixels. Presets are centered; custom uses percentages 0-100.
  function cropRect(preset, videoWidth, videoHeight, custom) {
    const vw = Number(videoWidth), vh = Number(videoHeight);
    if (!Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0) throw new Error('Video dimensions are unavailable.');
    const ratios = {'16:9': 16/9, '9:16': 9/16, '1:1': 1, '4:3': 4/3};
    if (preset === 'custom') {
      const x = Number(custom?.x), y = Number(custom?.y), w = Number(custom?.w), h = Number(custom?.h);
      if (![x,y,w,h].every(Number.isFinite) || x < 0 || y < 0 || w <= 0 || h <= 0 || x+w > 100.01 || y+h > 100.01) throw new Error('Crop values must be percentages inside the frame.');
      return {x: Math.round(vw*x/100), y: Math.round(vh*y/100), w: Math.max(2, Math.round(vw*w/100)), h: Math.max(2, Math.round(vh*h/100))};
    }
    if (!preset || preset === 'original' || !ratios[preset]) return {x: 0, y: 0, w: Math.round(vw), h: Math.round(vh)};
    const target = ratios[preset];
    let w = vw, h = vw/target;
    if (h > vh) { h = vh; w = vh*target; }
    w = Math.max(2, Math.round(w)); h = Math.max(2, Math.round(h));
    return {x: Math.round((vw-w)/2), y: Math.round((vh-h)/2), w, h};
  }
  // Remove [delStart, delEnd] from every segment, splitting segments that
  // straddle the range. Pure: returns new {start,end} pieces without ids.
  function deleteRange(project, delStart, delEnd) {
    const ds = Number(delStart), de = Number(delEnd);
    if (!Number.isFinite(ds) || !Number.isFinite(de) || ds < 0 || de - ds < 0.05 || de > project.duration + 0.01)
      throw new Error('Type a valid range inside the video, at least 0.05 seconds long.');
    const normalized = (project.segments && project.segments.length)
      ? project
      : {...project, segments: [{start: Number(project.trimStart) || 0, end: Number(project.trimEnd || project.duration)}]};
    const kept = mainRanges(normalized);
    if (!kept.some(r => Math.min(r.end, de) - Math.max(r.start, ds) >= 0.01))
      throw new Error('The selected range contains no remaining video to delete.');
    if (kept.every(r => r.start >= ds - 0.001 && r.end <= de + 0.001))
      throw new Error('That range covers the whole video. Delete a smaller range instead.');
    const out = [];
    for (const s of normalized.segments) {
      if (s.start < ds) out.push({start: s.start, end: Math.min(s.end, ds)});
      if (s.end > de) out.push({start: Math.max(s.start, de), end: s.end});
    }
    return out.filter(s => s.end - s.start >= 0.01);
  }
  // Split the segment containing pos into two pieces at pos. Pure: returns
  // new {start,end} pieces without ids. Points on a boundary are a no-op.
  function splitAt(project, pos) {
    const p = Number(pos);
    const start = Number(project.trimStart), end = Number(project.trimEnd || project.duration);
    if (!Number.isFinite(p) || p <= start || p >= end)
      throw new Error('Split point must be inside the trimmed video.');
    const segs = (project.segments && project.segments.length) ? project.segments : [{start, end}];
    const out = [];
    for (const s of segs) {
      if (p > s.start + 0.001 && p < s.end - 0.001) out.push({start: s.start, end: p}, {start: p, end: s.end});
      else out.push({start: s.start, end: s.end});
    }
    return out;
  }
  // Find quiet gaps in decoded audio. Pure: channels is an array of
  // Float32Array-like sample arrays, all the same length. Mirrors the server
  // silence ladder (-30/-25/-20 dBFS) with 0.1s edge padding so on-device
  // results match server results. Returns {gaps:[[start,end]...],thresholdDb}.
  function findGaps(channels, sampleRate, minSeconds) {
    const sr = Number(sampleRate), minLen = Number(minSeconds);
    if (!Array.isArray(channels) || !channels.length || !Number.isFinite(sr) || sr <= 0)
      throw new Error('Audio data is missing.');
    if (!Number.isFinite(minLen) || minLen < 0.5 || minLen > 30)
      throw new Error('Silence length must be between 0.5 and 30 seconds.');
    const len = channels[0].length;
    if (!len) return {gaps:[], thresholdDb:-30};
    const frame = Math.max(1, Math.floor(sr * 0.01));
    const frames = Math.ceil(len / frame);
    const db = new Array(frames);
    for (let f = 0; f < frames; f++) {
      let peak = 0;
      const s0 = f * frame, s1 = Math.min(len, s0 + frame);
      for (const ch of channels) for (let i = s0; i < s1; i++) { const a = Math.abs(ch[i]); if (a > peak) peak = a; }
      db[f] = 20 * Math.log10(peak + 1e-9);
    }
    for (const th of [-30, -25, -20]) {
      const raw = [];
      let start = -1;
      for (let f = 0; f <= frames; f++) {
        const quiet = f < frames && db[f] < th;
        if (quiet && start < 0) start = f;
        if (!quiet && start >= 0) { raw.push([start / 100, f / 100]); start = -1; }
      }
      const gaps = raw
        .filter(([a, b]) => b - a >= minLen - 0.05)
        .map(([a, b]) => [Math.max(0, a + 0.1), b - 0.1])
        .filter(([a, b]) => b - a >= 0.2)
        .map(([a, b]) => [Math.round(a * 100) / 100, Math.round(b * 100) / 100]);
      if (gaps.length) return {gaps, thresholdDb: th};
    }
    return {gaps:[], thresholdDb:-20};
  }
  // Total kept video length in seconds (trim window minus deleted segments).
  // Display code must never crash, so invalid projects fall back to duration.
  function retainedDuration(p) {
    try {
      const rs = ranges(p);
      const total = keptRangesDuration(rs, speedRangesOf(p));
      return total > 0 ? total : (Number(p.duration) || 0);
    } catch { return Number(p.duration) || 0; }
  }
  // Per-range playback speed (2.32): [{start,end,rate}] in original video
  // time. Sped parts contribute len/rate kept seconds, so the timeline,
  // seeks, captions and exports all shrink or stretch together.
  function speedRangesOf(p) {
    if (!p || !Array.isArray(p.speedRanges)) return [];
    return p.speedRanges
      .filter(s => s && Number.isFinite(s.start) && Number.isFinite(s.end) && Number.isFinite(s.rate) && s.end > s.start && s.rate > 0)
      .map(s => ({ start: s.start, end: s.end, rate: s.rate, id: s.id }))
      .sort((a, b) => a.start - b.start);
  }
  function speedAt(p, t) {
    const ts = Number(t);
    if (!Number.isFinite(ts)) return 1;
    for (const s of speedRangesOf(p)) { if (ts >= s.start && ts < s.end) return s.rate; }
    return 1;
  }
  function keptRangeLen(range, speeds) {
    if (!range || !(range.end > range.start)) return 0;
    const spd = Array.isArray(speeds) ? speeds : [];
    const pts = [range.start];
    for (const s of spd) {
      if (s.end > range.start && s.start < range.end) pts.push(Math.min(range.end, Math.max(range.start, s.start)), Math.min(range.end, Math.max(range.start, s.end)));
    }
    pts.push(range.end);
    pts.sort((a, b) => a - b);
    let kept = 0;
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i], b = pts[i + 1];
      if (b <= a) continue;
      const mid = (a + b) / 2;
      let rate = 1;
      for (const s of spd) { if (mid >= s.start && mid < s.end) { rate = s.rate; break; } }
      kept += (b - a) / rate;
    }
    return kept;
  }
  function keptRangesDuration(ranges, speeds) {
    const spd = Array.isArray(speeds) ? speeds : [];
    return (ranges || []).reduce((s, r) => s + keptRangeLen(r, spd), 0);
  }
  function addSpeedRange(p, start, end, rate) {
    const s = Number(start), e = Number(end), r = Number(rate);
    if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e - s < 0.05 || e > (Number(p.duration) || 0) + 0.01)
      throw new Error('Type a valid range inside the video, at least 0.05 seconds long.');
    if (!Number.isFinite(r) || r <= 0)
      throw new Error('Choose a valid speed.');
    const existing = speedRangesOf(p);
    for (const o of existing) {
      if (s < o.end - 0.001 && e > o.start + 0.001)
        throw new Error('That overlaps a speed range you already set. Delete it first or pick another part.');
    }
    return [...existing, { start: s, end: e, rate: r }].sort((a, b) => a.start - b.start);
  }
  // Ripple navigation: move deltaKept seconds along kept video, jumping
  // over deleted parts, clamped to the kept range. Returns the player time
  // (original timeline) to seek to. Unedited projects behave exactly like
  // plain currentTime += delta clamped to the trim window.
  function keptSeekAt(rs, time, delta, speeds) {
    try {
      const t = Number(time), d = Number(delta);
      if (!Array.isArray(rs) || !rs.length || !Number.isFinite(t) || !Number.isFinite(d)) return time;
      const spd = Array.isArray(speeds) ? speeds : [];
      const sorted = [...rs].filter(r => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start)
        .sort((a, b) => a.start - b.start);
      if (!sorted.length) return time;
      const total = keptRangesDuration(sorted, spd);
      const target = Math.max(0, Math.min(total, keptPositionAt(sorted, t, spd) + d));
      let acc = 0;
      for (const r of sorted) {
        const pts = [r.start];
        for (const s of spd) {
          if (s.end > r.start && s.start < r.end) pts.push(Math.min(r.end, Math.max(r.start, s.start)), Math.min(r.end, Math.max(r.start, s.end)));
        }
        pts.push(r.end);
        pts.sort((a, b) => a - b);
        for (let i = 0; i + 1 < pts.length; i++) {
          const a = pts[i], b = pts[i + 1];
          if (b <= a) continue;
          const mid = (a + b) / 2;
          let rate = 1;
          for (const s of spd) { if (mid >= s.start && mid < s.end) { rate = s.rate; break; } }
          const klen = (b - a) / rate;
          if (target <= acc + klen) return Math.min(b, a + (target - acc) * rate);
          acc += klen;
        }
      }
      return sorted[sorted.length - 1].end;
    } catch { return time; }
  }
  // Position on the kept timeline: maps a player time to seconds of kept
  // video before it (deleted parts contribute nothing). Display only.
  function keptPositionAt(rs, time, speeds) {
    try {
      const t = Number(time);
      if (!Array.isArray(rs) || !rs.length || !Number.isFinite(t)) return Math.max(0, t || 0);
      const spd = Array.isArray(speeds) ? speeds : [];
      let kept = 0;
      for (const r of rs) {
        if (t >= r.end) kept += keptRangeLen(r, spd);
        else if (t > r.start) { kept += keptRangeLen({ start: r.start, end: t }, spd); break; }
        else break;
      }
      return Math.max(0, kept);
    } catch { return Math.max(0, Number(time) || 0); }
  }
  // Player time for a kept-timeline second: the reverse of keptPositionAt.
  // A typed or recorded position maps back to the exact video spot, including
  // deleted parts (skipped) and sped parts (rate matters), so overlays land
  // where the user reads them instead of seconds late or early.
  function playerTimeAtKept(rs, kept, speeds) {
    const want = Math.max(0, Number(kept) || 0);
    if (!Array.isArray(rs) || !rs.length) return want;
    const spd = Array.isArray(speeds) ? speeds : [];
    let acc = 0;
    for (const r of rs) {
      if (!(r.end > r.start)) continue;
      const len = keptRangeLen(r, spd);
      if (want <= acc + len + 0.0005) {
        const pts = [r.start];
        for (const s of spd) {
          if (s.end > r.start && s.start < r.end) pts.push(Math.min(r.end, Math.max(r.start, s.start)), Math.min(r.end, Math.max(r.start, s.end)));
        }
        pts.push(r.end);
        pts.sort((a, b) => a - b);
        let run = acc;
        for (let i = 0; i + 1 < pts.length; i++) {
          const a = pts[i], b = pts[i + 1];
          if (b <= a) continue;
          const mid = (a + b) / 2;
          let rate = 1;
          for (const s of spd) { if (mid >= s.start && mid < s.end) { rate = s.rate; break; } }
          const klen = (b - a) / rate;
          if (want <= run + klen + 0.0005) return Math.min(b, a + (want - run) * rate);
          run += klen;
        }
        return r.end;
      }
      acc += len;
    }
    return rs[rs.length - 1].end;
  }
  // Seconds of KEPT timeline between two player times. Deleted parts and a
  // trimmed head contribute nothing, so overlay clips (music, voice-over,
  // sound effects) play continuously across cuts instead of skipping their
  // own audio, and a trimmed video does not start a song part-way through.
  function keptWindowOffset(rs, fromTime, toTime, speeds) {
    const from = Number(fromTime), to = Number(toTime);
    if (!Array.isArray(rs) || !rs.length || !Number.isFinite(from) || !Number.isFinite(to))
      return to - from;
    const spd = Array.isArray(speeds) ? speeds : [];
    return keptPositionAt(rs, to, spd) - keptPositionAt(rs, from, spd);
  }
  // Nominal [start,end] chunk windows for long-audio processing.
  function splitChunks(duration, chunkSeconds) {
    const total = Number(duration), len = Number(chunkSeconds);
    if (!Number.isFinite(total) || total <= 0) throw new Error('Audio duration is missing.');
    if (!Number.isFinite(len) || len < 1) throw new Error('Chunk length must be at least 1 second.');
    const out = [];
    for (let s = 0; s < total; s += len) out.push([s, Math.min(total, s + len)]);
    return out;
  }
  // Move a chunk boundary to the quietest moment within +/-searchSeconds so
  // separately processed parts join without clicks. samples is Float32Array-like
  // mono audio; returns seconds. Falls back to nominal when nothing is quiet.
  function chooseCutPoint(samples, sampleRate, nominalSeconds, searchSeconds = 2) {
    const sr = Number(sampleRate), nom = Number(nominalSeconds), search = Math.max(0.2, Number(searchSeconds) || 0);
    const len = samples ? samples.length : 0;
    if (!len || !Number.isFinite(sr) || sr <= 0 || !Number.isFinite(nom)) return nom;
    const total = len / sr;
    const win = Math.max(1, Math.floor(sr * 0.05));
    const energyAt = (t) => {
      const c = Math.floor(t * sr);
      const s0 = Math.max(0, c - win), s1 = Math.min(len, c + win);
      let e = 0;
      for (let i = s0; i < s1; i++) e += samples[i] * samples[i];
      return e / Math.max(1, s1 - s0);
    };
    let best = Math.min(Math.max(nom, 0.5), Math.max(0.5, total - 0.5));
    let bestE = energyAt(best);
    for (let t = Math.max(0.25, nom - search); t <= Math.min(total - 0.25, nom + search); t += 0.05) {
      const e = energyAt(t);
      if (e < bestE) { bestE = e; best = t; }
    }
    return Math.round(best * 100) / 100;
  }
  // Voice-activity curve at 10 frames/second: 1 where someone speaks, 0 in
  // silence. The threshold adapts to each recording (loudest frame sets the
  // scale), with a hangover so short pauses inside speech stay "voice".
  function computeVoiceCurve(samples, sampleRate) {
    const sr = Number(sampleRate);
    if (!samples || !samples.length || !Number.isFinite(sr) || sr <= 0) throw new Error('Audio is unavailable.');
    const step = Math.max(1, Math.floor(sr / 10));
    const n = Math.max(1, Math.ceil(samples.length / step));
    const energy = new Array(n);
    let peak = 0;
    for (let i = 0; i < n; i++) {
      const s0 = i * step, s1 = Math.min(samples.length, s0 + step);
      let e = 0, c = 0;
      for (let j = s0; j < s1; j += 7) { e += samples[j] * samples[j]; c++; }
      e = e / Math.max(1, c);
      energy[i] = e;
      if (e > peak) peak = e;
    }
    const floor = peak * 0.02 + 1e-6;
    const active = new Array(n).fill(0);
    for (let i = 0; i < n; i++) if (energy[i] > floor) active[i] = 1;
    for (let pass = 0; pass < 3; pass++) for (let i = 1; i < n; i++) if (active[i - 1] && !active[i] && energy[i] > floor * 0.25) active[i] = 1;
    for (let i = 0; i < n; i++) if (!active[i]) {
      let j = i;
      while (j < n && !active[j]) j++;
      if (j - i <= 2 && i > 0 && j < n) for (let k = i; k < j; k++) active[k] = 1;
      i = j;
    }
    return { frames: active, fps: 10, duration: samples.length / sr };
  }
  function voiceActiveAt(curve, t) {
    if (!curve || !curve.frames || !curve.frames.length) return false;
    const i = Math.floor(Number(t) * (curve.fps || 10));
    if (!Number.isFinite(i) || i < 0) return false;
    return !!curve.frames[Math.min(i, curve.frames.length - 1)];
  }
  // Keep only the retained ranges of decoded channel data, concatenated.
  // channels: array of Float32Arrays, all the same length. ranges: [{start,
  // end}] in seconds. Deleted parts never reach the result.
  function selectRanges(channels, sampleRate, ranges) {
    const sr = Number(sampleRate);
    if (!Array.isArray(channels) || !channels.length || !Number.isFinite(sr) || sr <= 0) throw new Error('Audio is unavailable.');
    const cuts = (ranges || []).map(r => ({start: Math.max(0, Number(r.start)), end: Math.max(0, Number(r.end))})).filter(r => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start);
    if (!cuts.length) throw new Error('No video segments remain. Undo deletion or upload a video.');
    const len = channels[0].length;
    const pieces = cuts.map(r => [Math.min(len, Math.floor(r.start * sr)), Math.min(len, Math.floor(r.end * sr))]).filter(([a, b]) => b > a);
    const total = pieces.reduce((s, [a, b]) => s + (b - a), 0);
    if (!total) throw new Error('No video segments remain. Undo deletion or upload a video.');
    const out = [];
    for (let c = 0; c < channels.length; c++) {
      const dst = new Float32Array(total);
      let o = 0;
      for (const [a, b] of pieces) { dst.set(channels[c].subarray(a, b), o); o += b - a; }
      out.push(dst);
    }
    return {channels: out, sampleRate: sr};
  }
  // Spread retained-only channels back onto the full timeline so enhanced
  // audio stays aligned with the video. Deleted parts become silence.
  function expandRanges(channels, sampleRate, fullLength, ranges) {
    const sr = Number(sampleRate), full = Math.floor(Number(fullLength));
    if (!Array.isArray(channels) || !channels.length || !Number.isFinite(sr) || sr <= 0 || !Number.isFinite(full) || full <= 0) throw new Error('Audio is unavailable.');
    const cuts = (ranges || []).map(r => ({start: Math.max(0, Number(r.start)), end: Math.max(0, Number(r.end))})).filter(r => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end > r.start);
    const out = channels.map(() => new Float32Array(full));
    let o = 0;
    for (const r of cuts) {
      const a = Math.min(full, Math.floor(r.start * sr)), b = Math.min(full, Math.floor(r.end * sr));
      const n = Math.min(b - a, channels[0].length - o);
      if (n <= 0) break;
      for (let c = 0; c < channels.length; c++) out[c].set(channels[c].subarray(o, o + n), a);
      o += n;
    }
    return {channels: out, sampleRate: sr};
  }
  // Plain-words recording failures: raw browser errors confuse, these guide.
  function recordErrorHint(name) {
    if (name === 'NotAllowedError' || name === 'SecurityError') return 'Microphone permission was denied. Allow the microphone for VoiceCut in the app settings, then try again.';
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return 'No microphone was found. Recording needs a working mic.';
    if (name === 'NotReadableError') return 'The microphone would not start. If another app is using the mic (calls, recorder, assistant), close it, wait a moment, then try again. If nothing uses the mic, update VoiceCut Studio to the latest version.';
    if (name === 'OverconstrainedError' || name === 'AbortError') return 'Recording was interrupted. Try again.';
    return '';
  }
  // Smart music gain: under voice the music drops by the ducking level, and
  // in silence it returns to the level the user set. Ducking only ever dips:
  // the volume chosen on the slider is the ceiling, so a 20 percent song can
  // never come back at 26, 38 or 60 percent (2.42).
  function duckedGain(volumePercent, duckLevel, voiceActive, duckingEnabled) {
    const vol = Math.min(1, Math.max(0, Number(volumePercent) || 0) / 100);
    if (!duckingEnabled) return vol;
    const level = Math.min(90, Math.max(0, Number(duckLevel) || 0)) / 100;
    return voiceActive ? vol * (1 - level) : vol;
  }
  // Transcript script check: proves which language the transcript really is.
  // Distinct scripts (Telugu, Tamil, Devanagari...) identify themselves;
  // kana marks Japanese even among shared Kanji. Latin-script languages
  // share letters, so Latin alone never contradicts a Latin choice.
  const CAPTION_SCRIPT_RANGES = [
    ['te', '\\u0C00-\\u0C7F'], ['ta', '\\u0B80-\\u0BFF'], ['dev', '\\u0900-\\u097F'],
    ['kn', '\\u0C80-\\u0CFF'], ['ml', '\\u0D00-\\u0D7F'], ['bn', '\\u0980-\\u09FF'],
    ['ur', '\\u0600-\\u06FF'], ['or', '\\u0B00-\\u0B7F'], ['zh', '\\u4E00-\\u9FFF'],
  ];
  function detectCaptionScript(text) {
    const s = String(text || '');
    const count = (range) => (s.match(new RegExp('[' + range + ']', 'g')) || []).length;
    if (count('\\u3040-\\u30FF') >= 2) return 'ja';
    let best = '', bestCount = 0;
    for (const [code, range] of CAPTION_SCRIPT_RANGES) {
      const n = count(range);
      if (n > bestCount) { bestCount = n; best = code; }
    }
    return bestCount >= 3 ? best : '';
  }
  function captionScriptGroup(code) {
    const raw = String(code || '').toLowerCase();
    if (raw === 'dev') return 'dev';
    const c = raw.slice(0, 2);
    if (c === 'hi' || c === 'mr') return 'dev';
    if (c === 'en' || c === 'es' || c === 'de' || c === 'ga' || c === 'mt' || c === 'la') return 'latin';
    return c || '';
  }
  // Returns the found script when the transcript contradicts the chosen
  // language ('latin' when a distinct script was chosen but none appears),
  // or '' when they agree, or the text is too short to judge.
  function captionScriptMismatch(cues, chosen) {
    const want = captionScriptGroup(chosen);
    if (!want) return '';
    const text = (cues || []).map(c => c.text).join(' ');
    if (text.split(/\s+/).filter(Boolean).length < 3) return '';
    const found = detectCaptionScript(text);
    if (want === 'latin') return found || '';
    if (found && captionScriptGroup(found) === want) return '';
    return found || 'latin';
  }
  const VIDEO_FILTERS = { film:'contrast(.88) saturate(.78) sepia(.12)', noir:'grayscale(1) contrast(1.42)', normal:'', bright:'brightness(1.25)', warm:'sepia(0.35) saturate(1.4)', cool:'brightness(1.05) contrast(1.08) saturate(1.2) hue-rotate(-12deg)', bw:'grayscale(1)', vintage:'sepia(0.5) contrast(1.1) brightness(0.95)', vivid:'saturate(1.8) contrast(1.15)', overflow:'brightness(1.15) saturate(1.35) contrast(1.05)' };
  const VOICE_FILTERS = { none:1, high:1.335, low:0.749, chipmunk:1.782, alien:1.5, robot:0.9, echo:1 };
  // 2.31: automatic sound processing is opt-in. Projects saved while noise
  // reduction defaulted to Medium and ducking defaulted to On carry those
  // values without the user ever choosing them. Pristine old defaults
  // (exactly Medium + On + 30% + no silence wait, never migrated) mean
  // untouched settings, so they migrate to Off once. Anything the user
  // actually changed (any level, any wait, a toggle) is left alone.
  function needsAutoProcessingMigration(p) {
    if (!p || p.autoProcessingMigrated) return false;
    const nr = p.originalAudio && p.originalAudio.noiseReduction;
    const d = p.ducking;
    return nr === 'medium' && !!d && d.enabled === true && d.level === 30 && !(d.silenceWait > 0);
  }
  function applyAutoProcessingMigration(p) {
    p.originalAudio.noiseReduction = 'off';
    p.ducking.enabled = false;
    p.autoProcessingMigrated = true;
    return p;
  }
  // 2.37: direct-path audio timestamps come from the CONTENT (kept-frame
  // count), never the encode wall-clock. Stamping at encode time collapses
  // under event-loop stalls: a burst of blocks encoded together gets
  // near-identical stamps, so the muxer writes ~0-duration samples the
  // player drops or overlaps — heard as pumping on loaded phones.
  function audioBlockTimestamp(baseUs, keptFrames, sampleRate, lastTs) {
    const ts = baseUs + Math.round((keptFrames * 1000000) / sampleRate);
    return Math.max(lastTs + 1, ts);
  }
  // A hidden page slows JavaScript down, so the export clock can run further
  // than the sound that has actually been captured. That difference is not
  // sound that has to be invented: a busy phone used to get silence written
  // into the file at that spot, and once the clock kept running the song was
  // squeezed or pushed out of time. The export waits for the sound instead.
  // These two helpers decide when, so the rule is testable on its own.
  function audioCaptureDeficitSec(exportedSec, capturedSec) {
    const want = Number(exportedSec), have = Number(capturedSec);
    if (!Number.isFinite(want) || !Number.isFinite(have)) return 0;
    return Math.max(0, want - have);
  }
  // 'hold' the picture until the sound arrives, 'resume' once it has caught
  // up, 'ok' while the two are within the tolerance. Two thresholds keep the
  // picture from stuttering on every packet.
  function audioCatchUpAction(deficitSec, holding, holdSec, resumeSec) {
    const hold = Number.isFinite(Number(holdSec)) ? Number(holdSec) : 0.3;
    const resume = Number.isFinite(Number(resumeSec)) ? Number(resumeSec) : 0.12;
    const deficit = Math.max(0, Number(deficitSec) || 0);
    if (holding) return deficit <= resume ? 'resume' : 'hold';
    return deficit > hold ? 'hold' : 'ok';
  }
  // Measure unprocessed AudioWorklet output using a single audio clock. A
  // wall clock and an audio-device clock need not run at identical rates;
  // subtracting their accumulated durations creates a false deficit over a
  // long export even when every audio block was delivered on time.
  function audioRenderBacklogSec(renderedFrame, deliveredFrame, sampleRate) {
    if (!Number.isSafeInteger(renderedFrame) || renderedFrame < 0 ||
        !Number.isSafeInteger(deliveredFrame) || deliveredFrame < 0 ||
        !Number.isFinite(sampleRate) || sampleRate <= 0) return Infinity;
    return Math.max(0, renderedFrame - deliveredFrame) / sampleRate;
  }
  // Retain only portions of an audio-thread block outside paused-export
  // intervals. Frame coordinates are AudioContext frames, not wall time, so
  // queued messages posted before a pause remain distinguishable from sound
  // rendered while the media elements were paused. Never synthesize samples.
  function audioSlicesOutsideHolds(startFrame, frameCount, holds) {
    if (!Number.isSafeInteger(startFrame) || startFrame < 0 || !Number.isSafeInteger(frameCount) || frameCount < 0) throw new Error('Invalid captured audio frame range');
    let slices = [[startFrame, startFrame + frameCount]];
    for (const hold of holds) {
      const from = hold.start, to = hold.end == null ? Infinity : hold.end;
      if (!Number.isSafeInteger(from) || from < 0 || !(to === Infinity || (Number.isSafeInteger(to) && to >= from))) throw new Error('Invalid audio hold range');
      slices = slices.flatMap(([a, b]) => {
        if (b <= from || a >= to) return [[a, b]];
        const kept = [];
        if (a < from) kept.push([a, from]);
        if (b > to) kept.push([to, b]);
        return kept;
      });
    }
    return slices.filter(([a, b]) => b > a).map(([a, b]) => ({ offset: a - startFrame, frames: b - a }));
  }
  // 2.39: track numbers survive deletes. Smallest positive int not in
  // use, so removing Track 1 of {1,2} frees 1 instead of duplicating 2.
  function nextTrackIndex(used) {
    const set = new Set((used || []).filter(n => Number.isInteger(n) && n > 0));
    let n = 1;
    while (set.has(n)) n++;
    return n;
  }
  // 2.40: export shape (Shorts portrait etc.). Resolution drives the
  // detail; rotation only affects Original.
  function exportShapeSize(shape, resolution, rotation, srcW, srcH) {
    const height = Number(resolution) || 1080;
    const even = (n) => Math.max(2, Math.round(n / 2) * 2);
    if (shape === 'portrait') return { width: height, height: even(height * 16 / 9) };
    if (shape === 'landscape') return { width: even(height * 16 / 9), height };
    if (shape === 'square') return { width: even(height), height };
    const rot = ((Number(rotation) % 360) + 360) % 360;
    const userPortrait = rot === 90 || rot === 270;
    // 2.41: Original follows the source picture, not a fixed wide frame.
    // srcW/srcH are display dims (the browser already applies phone
    // rotation tags), so only the user's own rotation swaps them, and the
    // box matches the equivalent shape at full detail.
    let eff = userPortrait ? 'portrait' : 'landscape';
    if (Number.isFinite(srcW) && srcW > 0 && Number.isFinite(srcH) && srcH > 0) {
      let w = srcW, h = srcH;
      if (userPortrait) { w = srcH; h = srcW; }
      const ar = w / h;
      eff = ar < 0.95 ? 'portrait' : ar > 1.05 ? 'landscape' : 'square';
    }
    if (eff === 'portrait') return { width: height, height: even(height * 16 / 9) };
    if (eff === 'square') return { width: even(height), height };
    return { width: even(height * 16 / 9), height };
  }
  // Shaped exports fill the frame from the middle (cover); Original fits.
  function exportShapeCover(shape) { return shape === 'portrait' || shape === 'landscape' || shape === 'square'; }
  // 2.41: plain-words verdict from MEASURED file dims, so a "still wide"
  // report can be settled from what the file really is. YouTube Shorts
  // need a tall picture under 3 minutes.
  function exportShapeVerdict(w, h, durSec) {
    if (!Number.isFinite(w) || w <= 0 || !Number.isFinite(h) || h <= 0)
      return { orientation: 'unknown', shorts: null, words: '' };
    const orientation = h > w ? 'portrait' : w > h ? 'landscape' : 'square';
    const dims = (orientation === 'portrait' ? 'Portrait' : orientation === 'landscape' ? 'Landscape' : 'Square') + ' ' + w + ' by ' + h + '.';
    const dur = Number(durSec);
    if (!Number.isFinite(dur)) return { orientation, shorts: null, words: dims };
    if (dur > 180)
      return { orientation, shorts: false, words: dims + ' Longer than 3 minutes, so YouTube lists it under Videos, not Shorts.' };
    if (orientation === 'portrait')
      return { orientation, shorts: true, words: dims + ' Good for Shorts.' };
    if (orientation === 'square')
      return { orientation, shorts: false, words: dims + ' Square video, so YouTube lists it under Videos. Choose the Portrait shape for Shorts.' };
    return { orientation, shorts: false, words: dims + ' Wide video, so YouTube lists it under Videos. Choose the Portrait shape for Shorts.' };
  }
  // Click-free 12ms linear de-click envelope applied across cut boundaries
  // on 1024-frame audio blocks so cuts never pop or click.
  function applyCutMicroFade(planarBuffer, channels, framesPerChannel, fadeFrames, mode) {
    const f = Math.max(1, Math.min(framesPerChannel, Math.floor(fadeFrames || 0)));
    if (!planarBuffer || !f) return planarBuffer;
    for (let c = 0; c < channels; c++) {
      const off = c * framesPerChannel;
      if (mode === 'out' || mode === 'both') {
        const start = framesPerChannel - f;
        for (let i = 0; i < f; i++) planarBuffer[off + start + i] *= 1 - (i + 1) / f;
      }
      if (mode === 'in' || mode === 'both') {
        for (let i = 0; i < f; i++) planarBuffer[off + i] *= i / f;
      }
    }
    return planarBuffer;
  }
  // Optional automatic fade-out for background music at the end of the
  // video. Returns a 0..1 multiplier for the given time left in the kept
  // timeline. Export and preview both call this, so the file matches what
  // was heard while editing. Silence (no fade configured) returns 1.
  function autoMusicFadeGain(remainingSec, enabled, fadeSec) {
    if (!enabled) return 1;
    const fade = Number(fadeSec);
    const left = Number(remainingSec);
    if (!Number.isFinite(fade) || fade <= 0) return 1;
    if (!Number.isFinite(left)) return 1;
    if (left <= 0) return 0;
    if (left >= fade) return 1;
    return left / fade;
  }
  const api = { TTL_MS, safeFileName, searchLibraryProjects, ranges, mainRanges, openingRanges, validMarkedRange, clipAudioAt, autoMusicFadeGain, mimeFor, mimeOptions, exportLooksShort, webmFallbackWarning, audioDurationPlan, clipExtendsVideo, individualAudioDurationPlan, replacementIntervals, extension, expired, cropRect, deleteRange, splitAt, findGaps, retainedDuration, keptPositionAt, playerTimeAtKept, keptSeekAt, splitChunks, chooseCutPoint, computeVoiceCurve, voiceActiveAt, selectRanges, expandRanges, recordErrorHint, duckedGain, detectCaptionScript, captionScriptGroup, captionScriptMismatch, VIDEO_FILTERS, VOICE_FILTERS, needsAutoProcessingMigration, applyAutoProcessingMigration, speedRangesOf, speedAt, keptRangeLen, keptRangesDuration, addSpeedRange, keptWindowOffset, audioBlockTimestamp, audioCaptureDeficitSec, audioCatchUpAction, audioRenderBacklogSec, audioSlicesOutsideHolds, applyCutMicroFade, nextTrackIndex, exportShapeSize, exportShapeCover, exportShapeVerdict };
  root.VoiceCutCore = api;
  if (typeof module !== 'undefined') module.exports = api;
})(globalThis);
