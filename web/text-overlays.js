/* VoiceCut Studio — Timed Text Overlays (shared by browser, preview, export, and Node tests).
 * Supports placing styled, word-wrapped text overlays at exact timestamp ranges
 * (start..end) and screen positions. Rendered identically in live preview and
 * burned into MP4/WebM exports.
 */
(function (root) {
  'use strict';

  const POSITIONS = new Set(['top', 'center', 'bottom', 'top-left', 'top-right', 'bottom-left', 'bottom-right']);
  const STYLES = new Set(['clean', 'title', 'lower-third', 'badge', 'neon', 'outline']);

  function cleanOverlayText(raw) {
    return String(raw ?? '')
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => line.replace(/[^\S\n]+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, 4)
      .join('\n')
      .slice(0, 240);
  }

  function normalizeOne(raw, maxDur = 86400, fallbackIdx = 0) {
    if (!raw || typeof raw !== 'object') return null;
    const text = cleanOverlayText(raw.text);
    if (!text) return null;
    const safeMax = Number.isFinite(Number(maxDur)) && Number(maxDur) > 0 ? Number(maxDur) : 86400;
    const startRaw = Number(raw.start);
    const start = Math.max(0, Math.min(safeMax, Number.isFinite(startRaw) ? startRaw : 0));
    const hasExplicitEnd = raw.end !== undefined && raw.end !== null && raw.end !== '';
    const endRaw = Number(raw.end);
    const durationRaw = Number(raw.duration);
    if (hasExplicitEnd && (!Number.isFinite(endRaw) || endRaw <= start + 0.05)) return null;
    let end = hasExplicitEnd
      ? endRaw
      : start + (Number.isFinite(durationRaw) && durationRaw > 0 ? durationRaw : 4);
    end = Math.min(safeMax, end);
    if (!(end > start + 0.05)) return null;
    const pos = POSITIONS.has(String(raw.position || '').toLowerCase()) ? String(raw.position).toLowerCase() : 'top';
    const style = STYLES.has(String(raw.style || '').toLowerCase()) ? String(raw.style).toLowerCase() : 'title';
    const fontScale = Math.max(0.6, Math.min(2.2, Number(raw.fontScale ?? raw.fontSize) || (style === 'title' ? 1.25 : 1.0)));
    const color = /^#[0-9a-f]{3,8}$/i.test(String(raw.color || '')) ? String(raw.color) : '#ffffff';
    return {
      id: String(raw.id || `txt_${Date.now()}_${fallbackIdx}_${Math.random().toString(36).slice(2, 6)}`),
      text,
      start: Math.round(start * 100) / 100,
      end: Math.round(end * 100) / 100,
      position: pos,
      style,
      fontScale: Math.round(fontScale * 100) / 100,
      color,
      bold: raw.bold !== false,
    };
  }

  function normalize(list, maxDur = 86400) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (let i = 0; i < Math.min(list.length, 200); i++) {
      const item = normalizeOne(list[i], maxDur, i);
      if (item) out.push(item);
    }
    return out.sort((a, b) => a.start - b.start || a.end - b.end);
  }

  function activeAt(list, time) {
    if (!Array.isArray(list) || !list.length) return [];
    const t = Number(time) || 0;
    return list.filter((item) => item && item.text && t >= item.start && t <= item.end);
  }

  function addOverlay(list, item, maxDur = 86400) {
    const base = Array.isArray(list) ? list.slice() : [];
    const normalized = normalizeOne(item, maxDur, base.length);
    if (!normalized) return { list: base, added: null };
    base.push(normalized);
    base.sort((a, b) => a.start - b.start || a.end - b.end);
    return { list: base, added: normalized };
  }

  function removeMatching(list, query) {
    const base = Array.isArray(list) ? list.slice() : [];
    const q = String(query || '').trim().toLowerCase();
    if (!q) return { list: base, removed: 0 };
    const next = base.filter((item) => !String(item?.text || '').toLowerCase().includes(q) && item?.id !== q);
    return { list: next, removed: base.length - next.length };
  }

  function wrapLines(ctx, text, maxWidth) {
    const out = [];
    const paragraphs = String(text || '').split('\n');
    for (const para of paragraphs) {
      const words = para.split(/\s+/).filter(Boolean);
      if (!words.length) continue;
      let line = '';
      for (const w of words) {
        const cand = line ? `${line} ${w}` : w;
        if (line && ctx.measureText(cand).width > maxWidth) {
          out.push(line);
          line = w;
        } else {
          line = cand;
        }
      }
      if (line) out.push(line);
    }
    return out.slice(0, 4);
  }

  function styleBoxColors(style) {
    switch (style) {
      case 'badge': return { bg: 'rgba(124,92,255,0.92)', border: 'rgba(255,255,255,0.35)', glow: false };
      case 'lower-third': return { bg: 'rgba(14,17,28,0.86)', border: 'rgba(124,92,255,0.95)', glow: false };
      case 'neon': return { bg: 'rgba(8,10,18,0.58)', border: 'rgba(72,219,251,0.95)', glow: true };
      case 'outline': return { bg: 'transparent', border: 'transparent', glow: false };
      case 'clean': return { bg: 'rgba(0,0,0,0.48)', border: 'transparent', glow: false };
      case 'title':
      default: return { bg: 'rgba(12,12,20,0.72)', border: 'rgba(255,255,255,0.22)', glow: false };
    }
  }

  // Draws all active timed text overlays onto a 2D canvas (matching live preview geometry).
  function draw(ctx, overlays, width, height) {
    if (!ctx || !Array.isArray(overlays) || !overlays.length || !(width > 0 && height > 0)) return;
    const basePx = Math.max(14, Math.round(Math.min(height * 0.048, width * 0.056)));
    const safeW = width * 0.86;
    const padX = Math.max(12, Math.round(width * 0.024));
    const padY = Math.max(6, Math.round(height * 0.012));

    for (const ov of overlays) {
      if (!ov || !ov.text) continue;
      ctx.save();
      const px = Math.max(12, Math.min(Math.round(height * 0.14), Math.round(basePx * (ov.fontScale || 1))));
      const weight = ov.bold === false ? '600' : '800';
      ctx.font = `${weight} ${px}px system-ui, -apple-system, "Noto Sans Telugu", "Noto Sans Devanagari", "Noto Sans Tamil", "Noto Sans Kannada", "Noto Sans Malayalam", "Noto Sans Bengali", sans-serif`;
      const lines = wrapLines(ctx, ov.text, safeW - padX * 2);
      if (!lines.length) { ctx.restore(); continue; }
      const lineHeight = Math.round(px * 1.24);
      const maxLineW = Math.max(...lines.map((l) => ctx.measureText(l).width));
      const boxW = Math.min(safeW, maxLineW + padX * 2);
      const boxH = lines.length * lineHeight + padY * 2;
      const marginX = width * 0.06;
      const marginY = height * 0.07;

      let x = (width - boxW) / 2;
      let y = marginY;
      switch (ov.position) {
        case 'center': y = (height - boxH) / 2; break;
        case 'bottom': y = height - boxH - marginY * 1.8; break;
        case 'top-left': x = marginX; y = marginY; break;
        case 'top-right': x = width - boxW - marginX; y = marginY; break;
        case 'bottom-left': x = marginX; y = height - boxH - marginY * 1.8; break;
        case 'bottom-right': x = width - boxW - marginX; y = height - boxH - marginY * 1.8; break;
        case 'top':
        default: y = marginY; break;
      }

      const colors = styleBoxColors(ov.style);
      const radius = Math.min(14, Math.round(px * 0.35));
      if (colors.bg !== 'transparent') {
        ctx.fillStyle = colors.bg;
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(x, y, boxW, boxH, radius);
        else ctx.rect(x, y, boxW, boxH);
        ctx.fill();
      }
      if (colors.border !== 'transparent') {
        ctx.strokeStyle = colors.border;
        ctx.lineWidth = ov.style === 'lower-third' ? 3 : 2;
        if (ov.style === 'lower-third') {
          ctx.beginPath();
          ctx.moveTo(x, y + 3);
          ctx.lineTo(x, y + boxH - 3);
          ctx.stroke();
        } else {
          ctx.beginPath();
          if (ctx.roundRect) ctx.roundRect(x, y, boxW, boxH, radius);
          else ctx.rect(x, y, boxW, boxH);
          ctx.stroke();
        }
      }

      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = ov.color || '#ffffff';
      if (ov.style === 'outline' || colors.glow) {
        ctx.lineWidth = Math.max(2, Math.round(px * 0.12));
        ctx.strokeStyle = colors.glow ? 'rgba(72,219,251,0.9)' : 'rgba(0,0,0,0.92)';
      }
      lines.forEach((line, idx) => {
        const tx = x + boxW / 2;
        const ty = y + padY + lineHeight * (idx + 0.5);
        if (ov.style === 'outline' || colors.glow) ctx.strokeText(line, tx, ty);
        ctx.fillText(line, tx, ty);
      });
      ctx.restore();
    }
  }

  function formatSummary(list) {
    if (!Array.isArray(list) || !list.length) return 'No text overlays added.';
    return list.map((ov, i) => `${i + 1}. "${ov.text.replace(/\n/g, ' ')}" (${ov.start.toFixed(1)}s–${ov.end.toFixed(1)}s, ${ov.position}, ${ov.style})`).join('; ');
  }

  const api = {
    POSITIONS: Array.from(POSITIONS),
    STYLES: Array.from(STYLES),
    cleanOverlayText,
    normalizeOne,
    normalize,
    activeAt,
    addOverlay,
    removeMatching,
    draw,
    formatSummary,
    version: '1.0.0',
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VoiceCutTextOverlays = api;
})(typeof window !== 'undefined' ? window : globalThis);
