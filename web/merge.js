/* VoiceCut video merge: join MP4/MOV clips into one file, in order, gapless.
 *
 * How it works: every picked clip is demuxed (pure MP4 reader below, no DOM),
 * decoded with WebCodecs, and re-encoded into one continuous file. Audio and
 * video timestamps are content-derived counters, so clips butt against each
 * other with no silence or black frames between them: the audio block
 * assembler carries its partial block across file boundaries, and each
 * clip's AAC encoder-delay (priming) is trimmed using the file's edit list.
 * Mixed clip sizes are letterboxed to the first clip with video; mixed frame
 * rates are absorbed by the continuous timestamps. Runs fully on-device.
 */
(function (root) {
  'use strict';

  // ---------------- Pure MP4 demuxer (no DOM; Node tests use this too) ----------------
  function readU32(b, o) { return ((b[o] * 16777216) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]) >>> 0; }
  function readI32(b, o) { const v = readU32(b, o); return v > 2147483647 ? v - 4294967296 : v; }
  function readU64(b, o) { return readU32(b, o) * 4294967296 + readU32(b, o + 4); }
  function readI64(b, o) { const hi = readI32(b, o); return hi * 4294967296 + readU32(b, o + 4); }
  function boxType(b, o) { return String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]); }
  function walkBoxes(b, start, end, cb) {
    let o = start;
    while (o + 8 <= end) {
      let size = readU32(b, o);
      let hdr = 8;
      if (size === 1) { size = readU64(b, o + 8); hdr = 16; }
      else if (size === 0) size = end - o;
      if (!(size >= hdr)) break;
      if (o + size > end || !Number.isSafeInteger(o + size)) break;
      cb(boxType(b, o), o + hdr, o + size, o);
      if (!(o + size > o)) break;
      o += size;
      if (o > end) break;
    }
  }
  function hexByte(n) { return n.toString(16).padStart(2, '0').toUpperCase(); }

  // AAC AudioSpecificConfig -> {objectType, sampleRate, channels}.
  const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  function parseAsc(asc) {
    if (!asc || asc.length < 2) throw new Error('bad-audio-config');
    const objectType = asc[0] >> 3;
    const freqIndex = ((asc[0] & 0x07) << 1) | (asc[1] >> 7);
    let sampleRate = 0;
    if (freqIndex === 0x0f) {
      if (asc.length < 5) throw new Error('bad-audio-config');
      // The explicit rate is the next 24 bits AFTER the 4-bit frequency index:
      // the top bit of asc[1] already belongs to the index, so masking it out
      // keeps the rate accurate instead of adding 2^24 Hz to it.
      sampleRate = ((asc[1] & 0x7f) << 17) | (asc[2] << 9) | (asc[3] << 1) | (asc[4] >> 7);
    } else {
      sampleRate = AAC_RATES[freqIndex] || 0;
    }
    // Channel configuration follows the rate in the bit stream: directly after
    // the 4-bit index, or after the 24 explicit rate bits. Reading it from the
    // indexed position in both cases turned mono explicit-rate files stereo.
    const chanCfg = freqIndex === 0x0f ? ((asc[4] >> 3) & 0x0f) : ((asc[1] >> 3) & 0x0f);
    const channels = [0, 1, 2, 3, 4, 5, 6, 8][chanCfg] || 2;
    if (!sampleRate) throw new Error('bad-audio-config');
    return { objectType: objectType || 2, sampleRate, channels };
  }

  // esds box content -> AudioSpecificConfig bytes.
  function parseEsds(content) {
    let asc = null;
    function walk(buf, start, end) {
      let o = start;
      while (o + 2 <= end && !asc) {
        const tag = buf[o++];
        let len = 0;
        for (let i = 0; i < 4 && o < end; i++) { const v = buf[o++]; len = (len << 7) | (v & 0x7f); if (!(v & 0x80)) break; }
        const payload = o, payloadEnd = Math.min(end, o + len);
        if (tag === 0x05) asc = buf.slice(payload, payloadEnd);
        else if (tag === 0x03) walk(buf, payload + 3, payloadEnd);
        else if (tag === 0x04) walk(buf, payload + 13, payloadEnd);
        o = payloadEnd;
      }
    }
    walk(content, 4, content.length); // skip version/flags + walk from ES_ID area
    if (!asc) throw new Error('bad-audio-config');
    return asc;
  }

  // Sample tables are run-length lists. Their declared run lengths multiply
  // out to the real sample count, so a damaged or hostile file could otherwise
  // ask for billions of array entries and freeze the tab while merging.
  // Every table is bounded by the bytes it actually contains, and the expanded
  // sample count is capped far above any real recording.
  const MAX_TABLE_SAMPLES = 4000000;
  function tableEntries(content, entryBytes) {
    const count = readU32(content, 4);
    // count === 0 is legal (for example a disabled track with empty tables);
    // every other count must match the bytes that are really present.
    if (!Number.isSafeInteger(count) || 8 + count * entryBytes > content.length)
      throw new Error('This file has an unreadable sample table.');
    return count;
  }
  function readStts(content) {
    const count = tableEntries(content, 8);
    const deltas = [];
    let total = 0;
    for (let i = 0, o = 8; i < count; i++, o += 8) {
      const n = readU32(content, o), d = readU32(content, o + 4);
      if (!n || !d) throw new Error('This file has an unreadable sample table.');
      total += n;
      if (!Number.isSafeInteger(total) || total > MAX_TABLE_SAMPLES)
        throw new Error('This file has an unreadable sample table.');
      for (let k = 0; k < n; k++) deltas.push(d);
    }
    return deltas;
  }
  function readCtts(content) {
    const version = content[0];
    const count = tableEntries(content, 8);
    const offs = [];
    let total = 0;
    for (let i = 0, o = 8; i < count; i++, o += 8) {
      const n = readU32(content, o);
      const v = version === 1 ? readI32(content, o + 4) : readU32(content, o + 4);
      if (!n) throw new Error('This file has an unreadable sample table.');
      total += n;
      if (!Number.isSafeInteger(total) || total > MAX_TABLE_SAMPLES)
        throw new Error('This file has an unreadable sample table.');
      for (let k = 0; k < n; k++) offs.push(v);
    }
    return offs;
  }
  function readStss(content) {
    const count = tableEntries(content, 4);
    const set = new Set();
    for (let i = 0; i < count; i++) set.add(readU32(content, 8 + i * 4));
    return set;
  }
  function readStsz(content) {
    const size = readU32(content, 4), count = readU32(content, 8);
    if (!Number.isSafeInteger(count) || count > MAX_TABLE_SAMPLES) throw new Error('This file has an unreadable sample table.');
    if (!count) return [];
    if (size !== 0) return new Array(count).fill(size);
    if (12 + count * 4 > content.length) throw new Error('This file has an unreadable sample table.');
    const out = new Array(count);
    for (let i = 0; i < count; i++) out[i] = readU32(content, 12 + i * 4);
    return out;
  }
  function readStsc(content) {
    const count = tableEntries(content, 12);
    const entries = [];
    for (let i = 0; i < count; i++) {
      entries.push({ first: readU32(content, 8 + i * 12), per: readU32(content, 12 + i * 12) });
    }
    return entries;
  }
  function readChunkOffsets(content, wide) {
    const count = tableEntries(content, wide ? 8 : 4);
    const out = new Array(count);
    for (let i = 0; i < count; i++) out[i] = wide ? readU64(content, 8 + i * 8) : readU32(content, 8 + i * 4);
    return out;
  }

  // Demux one MP4/MOV file into timed samples. Throws plain-word Errors.
  // Fragmented MP4 stores its samples in moof/traf/trun, not in stbl.
  function readFragments(file, tracks, defaults, fragments, media) {
    const invalid = () => { throw new Error('This fragmented MP4 has incomplete or unsupported sample data.'); };
    for (const fragment of fragments) {
      let priorEnd = fragment.offset;
      walkBoxes(file, fragment.start, fragment.end, (type, start, end) => {
        if (type !== 'traf') return;
        let header, decode, runs = [];
        walkBoxes(file, start, end, (name, s, e) => {
          if (name === 'tfhd') header = file.subarray(s,e);
          if (name === 'tfdt') decode = file.subarray(s,e);
          if (name === 'trun') runs.push(file.subarray(s,e));
        });
        if (!header || header.length < 8) invalid();
        const id = readU32(header,4), flags = readU32(header,0) & 0xffffff;
        const t = tracks.get(id), def = defaults.get(id) || {};
        let p = 8;
        const get = (bytes, offset, wide = false, signed = false) => {
          if (offset + (wide ? 8 : 4) > bytes.length) invalid();
          const val = wide ? readU64(bytes,offset) : signed ? readI32(bytes,offset) : readU32(bytes,offset);
          if (!Number.isSafeInteger(val)) invalid();
          return val;
        };
        let base = flags & 0x020000 ? fragment.offset : priorEnd;
        if (flags & 1) { base = get(header,p,true); p += 8; }
        const readHeader = () => { const v = get(header,p); p += 4; return v; };
        const desc = flags & 2 ? readHeader() : def.desc || 1;
        const duration = flags & 8 ? readHeader() : def.duration;
        const size = flags & 16 ? readHeader() : def.size;
        const sampleFlags = flags & 32 ? readHeader() : def.flags || 0;
        if (t?.codec && desc !== 1) invalid();
        let dts = decode ? get(decode,4,decode[0] === 1) : t?.fragmentEnd || 0;
        let offset = base;
        for (const run of runs) {
          const f = get(run,0) & 0xffffff, count = get(run,4);
          if (count > 1000000 || count > file.length) invalid();
          let q = 8;
          const next = signed => { const v = get(run,q,false,signed); q += 4; return v; };
          if (f & 1) offset = base + next(true);
          const firstFlags = f & 4 ? next() : sampleFlags;
          const payload = count ? media.find(box => offset >= box.start && offset < box.end) : null;
          if (count && !payload) invalid();
          for (let i=0; i<count; i++) {
            const dur = f & 0x100 ? next() : duration;
            const len = f & 0x200 ? next() : size;
            const sf = f & 0x400 ? next() : i === 0 ? firstFlags : sampleFlags;
            const cto = f & 0x800 ? next(run[0] === 1) : 0;
            if (!len || offset + len > payload.end) invalid();
            if (t?.codec) {
              if (!dur || !Number.isSafeInteger(dts+dur) || !Number.isSafeInteger(dts+cto)) invalid();
              t.samples.push({off:offset,size:len,dts,cts:dts+cto,key:!(sf & 0x10000)});
              dts += dur;
            }
            offset += len;
          }
        }
        priorEnd = offset;
        if (t?.codec) t.fragmentEnd = dts;
      });
    }
  }

  function demuxMp4(u8) {
    if (!u8 || u8.length < 32) throw new Error('This file is too small to be a video.');
    if (boxType(u8, 0) !== 'ftyp') throw new Error('This is not an MP4 or MOV file.');
    const out = { durationSec: 0, video: null, audio: null };
    let moov = null;
    const fragments = [], media = [], tracks = new Map(), defaults = new Map();
    walkBoxes(u8, 0, u8.length, (type, start, end, offset) => {
      if (type === 'moov' && !moov) moov = u8.subarray(start,end);
      if (type === 'moof') fragments.push({start,end,offset});
      if (type === 'mdat') media.push({start,end});
    });
    if (!moov) throw new Error('This file has no playable header.');
    let movieTimescale = 1000;
    walkBoxes(moov, 0, moov.length, (type, start, end) => {
      const c = moov.subarray(start, end);
      if (type === 'mvhd') {
        const v = c[0];
        movieTimescale = v === 1 ? readU32(c, 20) : readU32(c, 12);
        const dur = v === 1 ? readU64(c, 24) : readU32(c, 16);
        if (movieTimescale > 0) out.durationSec = dur / movieTimescale;
      } else if (type === 'mvex') {
        walkBoxes(moov,start,end,(name,a,b) => {
          if (name !== 'trex' || b-a < 24) return;
          defaults.set(readU32(moov,a+4),{desc:readU32(moov,a+8),duration:readU32(moov,a+12),size:readU32(moov,a+16),flags:readU32(moov,a+20)});
        });
      } else if (type === 'trak') {
        const track = parseTrak(u8, moov.subarray(start, end), movieTimescale);
        if (track) tracks.set(track.id,track);
        if (track && track.kind === 'vide' && !out.video) out.video = track;
        else if (track && track.kind === 'soun' && !out.audio) out.audio = track;
      }
    });
    if (fragments.length) {
      readFragments(u8,tracks,defaults,fragments,media);
      for (const track of tracks.values()) {
        if (!track.fragmentEnd || !track.samples.length) continue;
        track.durationSec = track.fragmentEnd / track.timescale;
        if (track.kind === 'vide') track.nominalFrameUs = Math.max(1000, Math.round(track.durationSec * 1e6 / track.samples.length));
        out.durationSec = Math.max(out.durationSec,track.durationSec);
      }
    }
    return out;
  }

  function parseTrak(file, trak, movieTimescale) {
    const t = { kind: null, codec: null, timescale: 0, durationSec: 0, tkDurationSec: 0, width: 0, height: 0, rotation: 0, codedWidth: 0, codedHeight: 0, desc: null, asc: null, sampleRate: 0, channels: 0, elstHeadSec: 0, elstSegSec: 0, samples: [], nominalFrameUs: 33367 };
    walkBoxes(trak, 0, trak.length, (type, start, end) => {
      const c = trak.subarray(start, end);
      if (type === 'tkhd') {
        const v = c[0];
        t.id = readU32(c,v === 1 ? 20 : 12);
        const dur = v === 1 ? readU64(c, 28) : readU32(c, 20);
        if (movieTimescale > 0) t.tkDurationSec = dur / movieTimescale;
        const wo = v === 1 ? 84 : 76;
        t.width = readU32(c, wo) >>> 16; t.height = readU32(c, wo + 4) >>> 16;
        // 2.41: phone rotation tags live in the tkhd matrix. Browsers
        // apply them to <video> but VideoDecoder outputs coded pixels,
        // so joined files must rotate here. Matrix is 9x int32 at +40/+48.
        try {
          const mo = v === 1 ? 48 : 40;
          const ma = readI32(c, mo) / 65536, mc = readI32(c, mo + 12) / 65536;
          const deg = (Math.round(Math.atan2(mc, ma) * 180 / Math.PI) + 360) % 360;
          const snap = (Math.round(deg / 90) * 90) % 360;
          if (Math.abs(deg - snap) < 4 || Math.abs(deg - snap) > 356) t.rotation = snap;
        } catch (e) { /* leave rotation 0 */ }
      } else if (type === 'edts') {
        walkBoxes(trak, start, end, (t2, s2, e2) => {
          if (t2 !== 'elst') return;
          const e = trak.subarray(s2, e2);
          const v = e[0];
          const count = readU32(e, 4);
          if (count < 1) return;
          let segDur, mediaTime;
          if (v === 1) { segDur = readU64(e, 8); mediaTime = readI64(e, 16); }
          else { segDur = readU32(e, 8); mediaTime = readI32(e, 12); }
          t.elstSegRaw = segDur; t.elstMediaRaw = mediaTime;
        });
      } else if (type === 'mdia') {
        parseMdia(file, trak.subarray(start, end), t);
      }
    });
    if (!t.kind || !t.timescale) return null;
    if (t.elstMediaRaw > 0) t.elstHeadSec = t.elstMediaRaw / t.timescale;
    if (t.elstSegRaw > 0 && movieTimescale > 0) t.elstSegSec = t.elstSegRaw / movieTimescale;
    return t;
  }

  function parseMdia(file, mdia, t) {
    let stbl = null;
    walkBoxes(mdia, 0, mdia.length, (type, start, end) => {
      const c = mdia.subarray(start, end);
      if (type === 'mdhd') {
        const v = c[0];
        t.timescale = v === 1 ? readU32(c, 20) : readU32(c, 12);
        const dur = v === 1 ? readU64(c, 24) : readU32(c, 16);
        if (t.timescale > 0) t.durationSec = dur / t.timescale;
      } else if (type === 'hdlr') {
        t.kind = String.fromCharCode(c[8], c[9], c[10], c[11]);
      } else if (type === 'minf') {
        walkBoxes(mdia, start, end, (t2, s2, e2) => { if (t2 === 'stbl') stbl = mdia.subarray(s2, e2); });
      }
    });
    if (t.kind !== 'vide' && t.kind !== 'soun') { t.kind = null; return; }
    if (!stbl) return;
    let deltas = [], ctts = [], syncSet = null, sizes = [], chunks = [], chunkOffs = [];
    walkBoxes(stbl, 0, stbl.length, (type, start, end) => {
      const c = stbl.subarray(start, end);
      if (type === 'stsd') parseStsd(stbl.subarray(start, end), t);
      else if (type === 'stts') deltas = readStts(c);
      else if (type === 'ctts') ctts = readCtts(c);
      else if (type === 'stss') syncSet = readStss(c);
      else if (type === 'stsz') sizes = readStsz(c);
      else if (type === 'stsc') chunks = readStsc(c);
      else if (type === 'stco') chunkOffs = readChunkOffsets(c, false);
      else if (type === 'co64') chunkOffs = readChunkOffsets(c, true);
    });
    if (!t.codec || !sizes.length || !chunkOffs.length || !deltas.length) return;
    // Per-chunk sample counts from the chunk map.
    const perChunk = new Array(chunkOffs.length);
    let ei = 0;
    for (let i = 0; i < chunkOffs.length; i++) {
      while (ei + 1 < chunks.length && chunks[ei + 1].first <= i + 1) ei++;
      perChunk[i] = chunks.length ? chunks[ei].per : 0;
    }
    const samples = [];
    let si = 0, dts = 0;
    for (let ci = 0; ci < chunkOffs.length && si < sizes.length; ci++) {
      let off = chunkOffs[ci];
      for (let k = 0; k < perChunk[ci] && si < sizes.length; k++, si++) {
        const cts = dts + (ctts[si] || 0);
        samples.push({ off, size: sizes[si], dts, cts, key: syncSet ? syncSet.has(si + 1) : true });
        off += sizes[si];
        dts += deltas[si] || 0;
      }
    }
    // Bounds-check every sample against the file.
    for (const s of samples) {
      if (!(s.off >= 0) || !(s.size > 0) || s.off + s.size > file.length) {
        throw new Error('This file looks damaged. Its picture or sound points outside the file.');
      }
    }
    t.samples = samples;
    if (t.kind === 'vide' && samples.length) {
      const totalUs = (t.durationSec > 0 ? t.durationSec : dts / (t.timescale || 30000)) * 1000000;
      t.nominalFrameUs = Math.min(1000000, Math.max(1000, Math.round(totalUs / samples.length)));
    }
  }

  function parseStsd(stsd, t) {
    const count = readU32(stsd, 4);
    if (count < 1) return;
    // First sample entry: size + fourcc + reserved + codec boxes.
    let o = 8;
    const entrySize = readU32(stsd, o);
    const fourcc = String.fromCharCode(stsd[o + 4], stsd[o + 5], stsd[o + 6], stsd[o + 7]);
    const entryEnd = Math.min(stsd.length, o + entrySize);
    if (fourcc === 'avc1' || fourcc === 'avc3') {
      walkBoxes(stsd, o + 86, entryEnd, (bt, bs, be) => {
        if (bt === 'avcC' && !t.desc) t.desc = stsd.slice(bs, be);
      });
      if (!t.desc || t.desc.length < 4) return;
      t.codec = 'avc1.' + hexByte(t.desc[1]) + hexByte(t.desc[2]) + hexByte(t.desc[3]);
      t.width = t.width || (stsd[o + 32] << 8) | stsd[o + 33];
      t.height = t.height || (stsd[o + 34] << 8) | stsd[o + 35];
      t.codedWidth = (stsd[o + 32] << 8) | stsd[o + 33];
      t.codedHeight = (stsd[o + 34] << 8) | stsd[o + 35];
    } else if (fourcc === 'mp4a') {
      // Sound entries version 0/1/2 put extensions at different offsets.
      for (const ext of [36, 52, 64]) {
        if (t.asc || o + ext + 8 > entryEnd) continue;
        walkBoxes(stsd, o + ext, entryEnd, (bt, bs, be) => {
          if (bt === 'esds' && !t.asc) {
            try { t.asc = parseEsds(stsd.slice(bs, be)); } catch (e) { t.asc = null; }
          }
        });
      }
      // mp4a v0: channels at +24, sample rate (16.16) at +32.
      t.channels = (stsd[o + 24] << 8) | stsd[o + 25];
      t.sampleRate = readU32(stsd, o + 32) >>> 16;
      if (t.asc) {
        try {
          const a = parseAsc(t.asc);
          t.sampleRate = a.sampleRate; t.channels = a.channels;
          t.codec = 'mp4a.40.' + a.objectType;
        } catch (e) { /* keep entry values, no codec */ }
      }
      if (!t.codec && t.sampleRate) t.codec = 'mp4a.40.2';
    } else if (fourcc === 'Opus') {
      for (const ext of [36, 52, 64]) {
        if (t.desc || o + ext + 8 > entryEnd) continue;
        walkBoxes(stsd, o + ext, entryEnd, (bt, bs, be) => {
          if (bt === 'dOps' && !t.desc) t.desc = stsd.slice(bs, be);
        });
      }
      if (t.desc && t.desc.length >= 12) {
        t.channels = t.desc[1] || 2;
        t.sampleRate = readU32(t.desc, 2) || 48000;
        t.preSkip = (t.desc[6] << 8) | t.desc[7];
        t.codec = 'opus';
      }
    } else {
      t.unsupportedFourcc = fourcc;
    }
  }

  // ---------------- Merge engine (browser, WebCodecs) ----------------
  function even(n) { return Math.max(2, Math.round(n) & ~1); }
  // Gap between merged clips, in seconds. 0 joins the clips straight together.
  // Anything invalid, negative or longer than a minute falls back to a sane value.
  function normaliseGapSeconds(value) {
    const n = Number(value);
    if (!isFinite(n) || n <= 0) return 0;
    return Math.min(60, Math.round(n * 10) / 10);
  }
  // Edge silence. Merging can keep every clip exactly as recorded, or drop
  // the quiet stretch at each clip's start and end so the real sound of
  // neighbouring clips meets at the join. This never adds silence.
  function normaliseSilenceMode(value) {
    return value === 'remove' ? 'remove' : 'keep';
  }
  // Peak level treated as silence: about -44 dBFS, below speech and music but
  // above the noise floor of a phone recording.
  const SILENCE_PEAK = 0.006;
  // Quiet samples at each end of a decoded PCM track. A track that is quiet
  // from start to finish reports allSilent so the caller leaves it alone.
  function silenceEdgeSamples(left, right, threshold) {
    const level = threshold > 0 ? threshold : SILENCE_PEAK;
    const n = left.length;
    const loud = (i) => Math.abs(left[i]) > level || (right && Math.abs(right[i]) > level);
    let lead = n;
    for (let i = 0; i < n; i++) { if (loud(i)) { lead = i; break; } }
    if (lead === n) return { lead: 0, tail: 0, allSilent: true };
    let tail = 0;
    for (let i = n - 1; i >= lead; i--) { if (loud(i)) break; tail++; }
    return { lead, tail, allSilent: false };
  }
  // Streaming version for sound that arrives in chunks: only counters are
  // kept, so a long clip never fills memory.
  function createSilenceScanner(threshold) {
    const level = threshold > 0 ? threshold : SILENCE_PEAK;
    let total = 0, lead = -1, trailing = 0;
    return {
      feed(left, right) {
        for (let i = 0; i < left.length; i++) {
          const loud = Math.abs(left[i]) > level || (right && Math.abs(right[i]) > level);
          if (loud) { if (lead < 0) lead = total; trailing = 0; }
          else if (lead >= 0) trailing++;
          total++;
        }
      },
      result() {
        if (lead < 0) return { lead: 0, tail: 0, allSilent: true };
        return { lead, tail: trailing, allSilent: false };
      },
    };
  }
  // How much decoded sound belongs to a clip's audio track: AAC priming at the
  // head and the container's exact length at the tail, both sanity-checked.
  function audioTrimPlan(at, outRate) {
    const sttsTotalSec = at.samples.length && at.timescale
      ? (at.samples[at.samples.length - 1].dts / at.timescale) + (at.durationSec / Math.max(1, at.samples.length))
      : at.durationSec;
    let skipOut = 0, validOut = Infinity;
    if (at.codec !== 'opus' && at.elstHeadSec > 0) {
      const sk = Math.round(at.elstHeadSec * outRate);
      if (sk > 0 && sk < sttsTotalSec * outRate * 0.5) skipOut = sk;
    }
    const exactSec = at.elstSegSec > 0 ? at.elstSegSec : (at.tkDurationSec > 0 ? at.tkDurationSec : 0);
    if (exactSec > 0) {
      const v = Math.round(exactSec * outRate);
      const approx = sttsTotalSec * outRate;
      if (v > approx * 0.5 && v < approx + outRate) validOut = v;
    }
    return { sttsTotalSec, skipOut, validOut };
  }
  // Display size: coded pixels with the rotation tag applied. Matches
  // what <video> reports as videoWidth/videoHeight (verified by probe).
  function displaySize(t) {
    const w = t.codedWidth || t.width || 0, h = t.codedHeight || t.height || 0;
    return (t.rotation === 90 || t.rotation === 270) ? { w: h, h: w } : { w, h };
  }

  // Sum the original and the mastered overlay at their existing levels.
  // Clamp only the final sum to the PCM range; never attenuate one source
  // simply because another source exists.
  function mixMasterAudio(out, blockSize, frames, sampleBase, left, right) {
    if (!left || !right) return;
    for (let i = 0; i < frames; i++) {
      const idx = sampleBase + i;
      out[i] = Math.max(-1, Math.min(1, out[i] + (idx < left.length ? left[idx] : 0)));
      out[blockSize + i] = Math.max(-1, Math.min(1, out[blockSize + i] + (idx < right.length ? right[idx] : 0)));
    }
  }

  // Streaming linear resampler with a CONTINUOUS fractional read position.
  // Decoded audio arrives in blocks (1024-frame AAC frames), and the read
  // position is carried across those blocks, so:
  //   * every block joins without a phase restart (no periodic 21 ms artefact),
  //   * the total length follows the true ratio instead of flooring each block
  //     (44.1 kHz -> 48 kHz used to gain or lose samples on every block, which
  //     drifts audio against the picture on long merges).
  // push() returns the output samples for one input block; the last input
  // sample is kept so the next block interpolates across the seam.
  function createStreamResampler(inputRate, outputRate) {
    const inRate = Number(inputRate), outRate = Number(outputRate);
    if (!(inRate > 0) || !(outRate > 0)) throw new Error('bad-resample-rate');
    const ratio = outRate / inRate;
    let position = 0;   // fractional read position, relative to the next block
    let previous = null; // last input sample of the previous block
    return {
      ratio,
      reset() { position = 0; previous = null; },
      push(plane) {
        if (!plane || !plane.length) return new Float32Array(0);
        const n = plane.length;
        const last = plane[n - 1];
        if (inRate === outRate) { previous = last; position = 0; return plane; }
        const first = previous === null || previous === undefined ? plane[0] : previous;
        const estimate = Math.max(0, Math.ceil((n - position) * ratio) + 2);
        const out = new Float32Array(estimate);
        let written = 0, pos = position;
        const step = 1 / ratio; // source samples advanced per output sample
        while (pos < n) {
          const i0 = Math.floor(pos), frac = pos - i0;
          const a = i0 < 0 ? first : plane[i0];
          const b = i0 + 1 >= n ? last : plane[i0 + 1];
          if (written < out.length) out[written++] = a + (b - a) * frac;
          pos += step;
        }
        position = pos - n;
        previous = last;
        return written === out.length ? out : out.subarray(0, written);
      },
    };
  }

  async function mergeMp4Files(files, opts) {
    opts = opts || {};
    const onProgress = opts.onProgress || function () {};
    const isCancelled = opts.isCancelled || function () { return false; };
    const Muxer = root.VoiceCutMuxer && root.VoiceCutMuxer.WCMuxer;
    if (!root.VideoDecoder || !root.AudioDecoder || !root.VideoEncoder || !root.AudioEncoder ||
        !root.VideoFrame || !root.AudioData || !Muxer || typeof document === 'undefined') {
      throw new Error('Merging needs Chrome or Edge on this device. Your browser cannot join videos.');
    }
    const list = Array.prototype.slice.call(files || []);
    if (!list.length) throw new Error('Pick at least two clips to merge.');
    if (list.length === 1) return { single: true, file: list[0] };
    let totalBytes = 0;
    for (const f of list) totalBytes += f.size || 0;
    if (totalBytes > 2 * 1024 * 1024 * 1024) throw new Error('The clips add up to more than 2 GB. Pick fewer or shorter clips.');
    const fail = (msg) => { throw new Error(msg); };
    const checkCancel = () => { if (isCancelled()) { const e = new Error('Merge cancelled.'); e.cancelled = true; throw e; } };
    const gapSec = normaliseGapSeconds(opts.gapSeconds);

    // Phase 1: read + demux every clip (metadata only is kept; bytes released).
    const clips = [];
    for (let i = 0; i < list.length; i++) {
      checkCancel();
      const f = list[i];
      const label = 'Clip ' + (i + 1) + ' (“' + (f.name || 'clip') + '”)';
      onProgress(i / list.length * 0.05, 'Reading ' + label);
      let head;
      try { head = new Uint8Array(await f.slice(0, 12).arrayBuffer()); }
      catch (e) { fail(label + ' could not be read.'); }
      if (head.length < 12 || String.fromCharCode(head[4], head[5], head[6], head[7]) !== 'ftyp') {
        fail(label + ' is not an MP4 or MOV file. Merge works with MP4 and MOV clips.');
      }
      let bytes;
      try { bytes = new Uint8Array(await f.arrayBuffer()); }
      catch (e) { fail(label + ' could not be read. It may be too large for this device.'); }
      let demuxed;
      try { demuxed = demuxMp4(bytes); }
      catch (e) { fail(label + ': ' + e.message.charAt(0).toLowerCase() + e.message.slice(1)); }
      if (demuxed.video && !demuxed.video.codec) {
        const cc = demuxed.video.unsupportedFourcc || 'unknown';
        fail(label + ' uses the ' + cc + ' picture format. Merge needs H.264 clips.');
      }
      if (demuxed.audio && !demuxed.audio.codec) {
        const cc = demuxed.audio.unsupportedFourcc || 'unknown';
        fail(label + ' uses the ' + cc + ' sound format. Merge needs AAC or Opus sound.');
      }
      if (!demuxed.video && !demuxed.audio) fail(label + ' has no playable picture or sound.');
      if (demuxed.video && !(demuxed.video.width > 0 && demuxed.video.height > 0)) demuxed.video = null;
      if (demuxed.video && !demuxed.video.samples.length) demuxed.video = null;
      if (demuxed.audio && !demuxed.audio.samples.length) demuxed.audio = null;
      if (!demuxed.video && !demuxed.audio) fail(label + ' has no playable picture or sound.');
      clips.push({ file: f, label, info: demuxed });
      bytes = null;
    }

    // Plan the output from the first clip that has each track.
    const firstVideo = clips.map(c => c.info.video).find(v => v);
    const firstAudio = clips.map(c => c.info.audio).find(a => a);
    const firstDisp = firstVideo ? displaySize(firstVideo) : null;
    const outW = firstDisp ? even(firstDisp.w) : 640;
    const outH = firstDisp ? even(firstDisp.h) : 360;
    const outRate = firstAudio ? firstAudio.sampleRate : 48000;
    const outCh = 2;
    const mixedSizes = clips.some(c => { if (!c.info.video) return false; const d = displaySize(c.info.video); return even(d.w) !== outW || even(d.h) !== outH; });
    let totalSamples = 0;
    for (const c of clips) {
      if (c.info.video) totalSamples += c.info.video.samples.length;
      if (c.info.audio) totalSamples += c.info.audio.samples.length;
    }
    totalSamples = Math.max(1, totalSamples);

    // Optional: drop the quiet stretch at each clip's start and end so the real
    // sound of neighbouring clips meets at the join. Measured by decoding each
    // clip's sound once, so nothing is guessed from a file name or a size.
    let encoderError = null;
    const silenceMode = normaliseSilenceMode(opts.silenceMode);
    const trims = clips.map(() => ({ leadSec: 0, tailSec: 0 }));
    let silenceRemovedSec = 0;
    const configureAudio = (adec, at, label) => {
      try {
        adec.configure({ codec: at.codec, sampleRate: at.sampleRate, numberOfChannels: Math.min(at.channels || 2, 8), description: at.asc || at.desc || undefined });
      } catch (e) {
        // Opus descriptions vary by browser: retry with the full dOps box.
        if (at.codec !== 'opus' || !at.desc) fail(label + ' uses sound this browser cannot read.');
        try {
          const full = new Uint8Array(at.desc.length + 8);
          const dv = new DataView(full.buffer);
          dv.setUint32(0, full.length);
          full.set([0x64, 0x4f, 0x70, 0x73], 4);
          full.set(at.desc, 8);
          adec.configure({ codec: 'opus', sampleRate: at.sampleRate, numberOfChannels: Math.min(at.channels || 2, 8), description: full });
        } catch (e2) { fail(label + ' uses sound this browser cannot read.'); }
      }
    };
    // Decode one clip's sound and count only the quiet samples at its edges.
    const scanClipEdges = async (clip, bytes) => {
      const at = clip.info.audio;
      if (!at) return null;
      const plan = audioTrimPlan(at, outRate);
      const scanner = createSilenceScanner();
      let skipped = 0, fed = 0, got = 0, edgeRate = at.sampleRate;
      const adec = new root.AudioDecoder({
        output: (ad) => {
          got++;
          try {
            const n = ad.numberOfFrames, inCh = ad.numberOfChannels;
            edgeRate = ad.sampleRate || edgeRate;
            const L = new Float32Array(n);
            ad.copyTo(L, { planeIndex: 0, frameCount: n, format: 'f32-planar' });
            let R = null;
            if (inCh > 1) {
              R = new Float32Array(n);
              ad.copyTo(R, { planeIndex: 1, frameCount: n, format: 'f32-planar' });
            }
            let start = 0;
            if (skipped < plan.skipOut) { start = Math.min(n, plan.skipOut - skipped); skipped += start; }
            if (start < n) scanner.feed(L.subarray(start), R ? R.subarray(start) : null);
          } finally { try { ad.close(); } catch (e) {} }
        },
        error: () => { if (!encoderError) encoderError = new Error(clip.label + ' has sound this browser cannot read.'); },
      });
      configureAudio(adec, at, clip.label);
      for (let si = 0; si < at.samples.length; si++) {
        if ((si & 63) === 0) {
          checkCancel();
          onProgress(0.01 + 0.04 * (si / Math.max(1, at.samples.length)), 'Listening for silence in ' + clip.label);
          while (fed - got > 240) await new Promise(r => setTimeout(r, 0));
        }
        const s = at.samples[si];
        const dur = si + 1 < at.samples.length
          ? Math.round((at.samples[si + 1].dts - s.dts) * 1000000 / at.timescale)
          : Math.round(1024 / at.sampleRate * 1000000);
        try {
          adec.decode(new root.EncodedAudioChunk({ type: 'key', timestamp: Math.round(s.dts * 1000000 / at.timescale), duration: Math.max(1, dur), data: bytes.subarray(s.off, s.off + s.size) }));
        } catch (e) { fail(clip.label + ' has damaged sound.'); }
        fed++;
      }
      try { await adec.flush(); } catch (e) {}
      try { adec.close(); } catch (e) {}
      if (encoderError) throw encoderError;
      const res = scanner.result();
      if (res.allSilent || !(edgeRate > 0)) return null;
      return { leadSec: res.lead / edgeRate, tailSec: res.tail / edgeRate };
    };
    if (silenceMode === 'remove') {
      for (let ci = 0; ci < clips.length; ci++) {
        const clip = clips[ci];
        if (!clip.info.audio) continue;
        checkCancel();
        let bytes;
        try { bytes = new Uint8Array(await clip.file.arrayBuffer()); }
        catch (e) { fail(clip.label + ' could not be read.'); }
        const found = await scanClipEdges(clip, bytes);
        bytes = null;
        if (!found) continue;
        const clipSec = Math.max(clip.info.video ? clip.info.video.durationSec : 0, clip.info.audio.durationSec);
        // Never trim a clip out of existence: keep at least a tenth of it.
        if (clipSec > 0 && found.leadSec + found.tailSec < clipSec * 0.9) {
          trims[ci] = { leadSec: found.leadSec, tailSec: found.tailSec };
          silenceRemovedSec += found.leadSec + found.tailSec;
        }
      }
    }

    // Encoders + muxer (same shapes as the export path).
    const mux = new Muxer({ fragmentUs: 1000000 });
    const fileParts = [];
    const drain = () => { for (const b of mux.takeBoxes()) fileParts.push(b); };
    const onEncoderError = (what) => () => { if (!encoderError) encoderError = new Error('The ' + what + ' stopped unexpectedly. Try fewer or shorter clips.'); };
    const audioCodecPick = async () => {
      for (const c of ['mp4a.40.2', 'opus']) {
        try {
          const sup = await root.AudioEncoder.isConfigSupported({ codec: c, sampleRate: outRate, numberOfChannels: outCh, bitrate: 128000 });
          if (sup && sup.supported) return c;
        } catch (e) {}
      }
      return null;
    };
    const audioCodec = await audioCodecPick();
    if (!audioCodec) fail('This browser cannot write merged sound. Try Chrome or Edge.');
    let pendingVideo = null;
    const venc = new root.VideoEncoder({
      output: (chunk, meta) => {
        try {
          if (meta && meta.decoderConfig && meta.decoderConfig.description && !mux.videoCfg) {
            mux.setVideoConfig(outW, outH, new Uint8Array(meta.decoderConfig.description));
          }
          const data = new Uint8Array(chunk.byteLength);
          chunk.copyTo(data);
          const cur = { ts: chunk.timestamp, key: chunk.type === 'key', data };
          if (pendingVideo) {
            mux.addVideoSample(pendingVideo.ts, Math.max(1, cur.ts - pendingVideo.ts), pendingVideo.key, pendingVideo.data);
            drain();
          }
          pendingVideo = cur;
        } catch (e) { if (!encoderError) encoderError = e; }
      },
      error: onEncoderError('video writer'),
    });
    const vBitrate = outH > 1080 ? 16000000 : outH > 720 ? 10000000 : 6000000;
    const avcCodec = outH > 720 ? 'avc1.42E028' : 'avc1.42E01E';
    try {
      const fpsGuess = firstVideo ? Math.min(60, Math.max(10, Math.round(1000000 / firstVideo.nominalFrameUs))) : 30;
      venc.configure({ codec: avcCodec, width: outW, height: outH, bitrate: vBitrate, framerate: fpsGuess, avc: { format: 'avc' } });
    } catch (e) { fail('This browser cannot write merged video. Try Chrome or Edge.'); }
    const aenc = new root.AudioEncoder({
      output: (chunk, meta) => {
        try {
          if (!mux.audioCfg) {
            const desc = meta && meta.decoderConfig && meta.decoderConfig.description;
            mux.setAudioConfig({
              codec: audioCodec === 'mp4a.40.2' ? 'aac' : 'opus',
              sampleRate: outRate, channels: outCh, bitrate: 128000,
              asc: desc ? new Uint8Array(desc) : null,
            });
          }
          const data = new Uint8Array(chunk.byteLength);
          chunk.copyTo(data);
          mux.addAudioSample(chunk.timestamp, chunk.duration || Math.round(1024 / outRate * 1000000), data);
          drain();
        } catch (e) { if (!encoderError) encoderError = e; }
      },
      error: onEncoderError('sound writer'),
    });
    try {
      aenc.configure({ codec: audioCodec, sampleRate: outRate, numberOfChannels: outCh, bitrate: 128000 });
    } catch (e) { fail('This browser cannot write merged sound. Try Chrome or Edge.'); }
    drain();

    // Continuous content-derived cursors: the gapless mechanism.
    let videoCursorUs = 0;
    let audioBlockCount = 0;
    let samplesDone = 0;
    const scaleCanvas = document.createElement('canvas');
    scaleCanvas.width = outW; scaleCanvas.height = outH;
    const scaleCtx = scaleCanvas.getContext('2d');
    scaleCtx.fillStyle = '#000000';
        // Optional full-timeline mastered audio overlay (voiceover + ducked music + SFX)
        // Allows Studio multi-scene fallback to bake complete narration, ducked music, and SFX into the MP4!
        let extL = null, extR = null;
        if (opts.masterAudio && opts.masterAudio.left && opts.masterAudio.right) {
          const mRate = opts.masterAudio.sampleRate || outRate;
          const resampleMaster = (src) => {
            if (mRate === outRate) return src;
            const ratio = outRate / mRate;
            const n = Math.max(0, Math.floor(src.length * ratio));
            const dst = new Float32Array(n);
            for (let i = 0; i < n; i++) {
              const pos = i / ratio;
              const i0 = Math.floor(pos), f = pos - i0;
              const a = src[Math.min(src.length - 1, i0)] || 0;
              const b = src[Math.min(src.length - 1, i0 + 1)] || 0;
              dst[i] = a + (b - a) * f;
            }
            return dst;
          };
          extL = resampleMaster(opts.masterAudio.left);
          extR = resampleMaster(opts.masterAudio.right);
        }
    let aCarryL = [], aCarryR = [], aCarryLen = 0;
    const pushStereo = (l, r) => {
      aCarryL.push(l); aCarryR.push(r); aCarryLen += l.length;
      const BLOCK = 1024;
      while (aCarryLen >= BLOCK) {
        const out = new Float32Array(BLOCK * 2);
        let need = BLOCK, qi = 0;
        while (need > 0) {
          const hl = aCarryL[qi], hr = aCarryR[qi];
          const off = hl._off || 0;
          const take = Math.min(need, hl.length - off);
          out.set(hl.subarray(off, off + take), (BLOCK - need));
          out.set(hr.subarray(off, off + take), (BLOCK - need) + BLOCK);
          hl._off = off + take;
          need -= take;
          if (hl._off >= hl.length) qi++;
        }
        aCarryL = aCarryL.slice(qi); aCarryR = aCarryR.slice(qi);
        aCarryLen -= BLOCK;
        const sampleBase = audioBlockCount * BLOCK;
        mixMasterAudio(out, BLOCK, BLOCK, sampleBase, extL, extR);
        const ts = Math.round((audioBlockCount * BLOCK * 1000000) / outRate);
        audioBlockCount++;
        aenc.encode(new root.AudioData({
          format: 'f32-planar', sampleRate: outRate, numberOfFrames: BLOCK,
          numberOfChannels: 2, timestamp: ts, data: out.buffer,
        }));
        if (encoderError) throw encoderError;
      }
    };
    const checkEncoder = () => { if (encoderError) throw encoderError; };

    const closeCodecs = () => {
      try { venc.close(); } catch (e) {}
      try { aenc.close(); } catch (e) {}
    };

    try {
      for (let ci = 0; ci < clips.length; ci++) {
        checkCancel(); checkEncoder();
        const clip = clips[ci];
        onProgress(0.05 + 0.9 * (samplesDone / totalSamples), 'Joining ' + clip.label);
        let bytes;
        try { bytes = new Uint8Array(await clip.file.arrayBuffer()); }
        catch (e) { fail(clip.label + ' could not be read a second time.'); }
        const info = clip.info;
        const trim = trims[ci];
        const toUs = (v, ts) => Math.round((v * 1000000) / ts);

        // ---- Video pass ----
        let videoAdvancedUs = 0, videoYielded = false;
        if (info.video) {
          const vt = info.video;
          const vStartUs = videoCursorUs;
          const vDisp = displaySize(vt);
          const vRotRad = -(vt.rotation || 0) * Math.PI / 180;
          const needCanvas = even(vDisp.w) !== outW || even(vDisp.h) !== outH || vRotRad !== 0;
          // Presentation-order grid from the container: decoder output
          // timestamps echo input order, so durations come from here.
          const presCtsUs = vt.samples.map(s => s.cts).sort((a, b) => a - b).map(c => toUs(c, vt.timescale));
          let pending = null, pendingKey = true, fed = 0, got = 0, frameIdx = 0, prevCtsUs = -1;
          const nominalUs = vt.nominalFrameUs;
          // Remove-silence cuts the quiet stretch from the picture too, so
          // sound and picture stay in step at every join.
          const vDurUs = Math.round((vt.durationSec || 0) * 1000000);
          const leadUs = Math.round(trim.leadSec * 1000000);
          const endUs = vDurUs > 0 ? Math.max(0, vDurUs - Math.round(trim.tailSec * 1000000)) : 0;
          const emitFrame = (frame, durUs, key, startUs) => {
            if (startUs < leadUs || (endUs > 0 && startUs >= endUs)) {
              try { frame.close(); } catch (e) {}
              return;
            }
            videoYielded = true;
            if (!(durUs > 0)) durUs = nominalUs;
            durUs = Math.min(2000000, Math.max(1, Math.round(durUs)));
            const ts = videoCursorUs;
            videoCursorUs += durUs;
            try {
              if (needCanvas) {
                scaleCtx.fillStyle = '#000000';
                scaleCtx.fillRect(0, 0, outW, outH);
                const s = Math.min(outW / vDisp.w, outH / vDisp.h);
                const fw = frame.codedWidth || vt.width, fh = frame.codedHeight || vt.height;
                scaleCtx.save();
                scaleCtx.translate(outW / 2, outH / 2);
                if (vRotRad) scaleCtx.rotate(vRotRad);
                scaleCtx.scale(s, s);
                scaleCtx.drawImage(frame, -fw / 2, -fh / 2, fw, fh);
                scaleCtx.restore();
                frame.close();
                const vf = new root.VideoFrame(scaleCanvas, { timestamp: ts, duration: durUs });
                venc.encode(vf, { keyFrame: !!key });
                vf.close();
              } else {
                let vf;
                try { vf = new root.VideoFrame(frame, { timestamp: ts, duration: durUs }); }
                catch (e) {
                  scaleCtx.drawImage(frame, 0, 0, outW, outH);
                  vf = new root.VideoFrame(scaleCanvas, { timestamp: ts, duration: durUs });
                }
                frame.close();
                venc.encode(vf, { keyFrame: !!key });
                vf.close();
              }
            } catch (e) { fail(clip.label + ' has a picture frame this browser cannot write.'); }
            checkEncoder();
          };
          const vdec = new root.VideoDecoder({
            output: (frame) => {
              got++;
              const myCtsUs = frameIdx < presCtsUs.length ? presCtsUs[frameIdx] : (prevCtsUs >= 0 ? prevCtsUs + nominalUs : 0);
              frameIdx++;
              if (pending) { emitFrame(pending, myCtsUs - prevCtsUs, pendingKey, prevCtsUs >= 0 ? prevCtsUs : 0); pendingKey = false; }
              pending = frame; prevCtsUs = myCtsUs;
            },
            error: (e) => { if (!encoderError) encoderError = new Error(clip.label + ' has a picture this browser cannot read.'); },
          });
          try {
            vdec.configure({ codec: vt.codec, description: vt.desc, codedWidth: vt.codedWidth || vt.width, codedHeight: vt.codedHeight || vt.height });
          } catch (e) { fail(clip.label + ' uses a picture format this browser cannot read.'); }
          for (let si = 0; si < vt.samples.length; si++) {
            checkEncoder();
            if ((si & 31) === 0) {
              checkCancel();
              onProgress(0.05 + 0.9 * ((samplesDone + si) / totalSamples), 'Joining ' + clip.label);
              while (fed - got > 120) await new Promise(r => setTimeout(r, 0));
            }
            const s = vt.samples[si];
            const dur = si + 1 < vt.samples.length ? toUs(vt.samples[si + 1].cts - s.cts, vt.timescale) : nominalUs;
            try {
              vdec.decode(new root.EncodedVideoChunk({ type: s.key ? 'key' : 'delta', timestamp: toUs(s.dts, vt.timescale), duration: Math.max(1, dur), data: bytes.subarray(s.off, s.off + s.size) }));
            } catch (e) { fail(clip.label + ' has a damaged picture.'); }
            fed++;
          }
          samplesDone += vt.samples.length;
          try { await vdec.flush(); } catch (e) {}
          try { vdec.close(); } catch (e) {}
          checkEncoder();
          if (pending) { emitFrame(pending, nominalUs, pendingKey, prevCtsUs >= 0 ? prevCtsUs : 0); pending = null; }
          videoAdvancedUs = videoCursorUs - vStartUs;
        }

        // ---- Audio pass ----
        let audioAdvancedSec = 0;
        if (info.audio) {
          const at = info.audio;
          // Exact trims: edit-list head (AAC priming) and exact tail; sanity-checked.
          // Remove-silence adds the measured quiet stretch at each edge on top.
          const plan = audioTrimPlan(at, outRate);
          const skipOut = plan.skipOut + Math.round(trim.leadSec * outRate);
          let validOut = plan.validOut;
          if (trim.tailSec > 0) {
            const decodedTotal = Math.max(0, Math.round(plan.sttsTotalSec * outRate) - plan.skipOut);
            validOut = Math.min(validOut, Math.max(0, decodedTotal - Math.round(trim.tailSec * outRate)));
          }
          let skipped = 0, emitted = 0;
          let resL = null, resR = null, resRate = 0;
          let currentInRate = at.sampleRate;
          // Linear resample to the output rate (streaming, bounded state).
          // The fractional read position is carried across decoded blocks by
          // createStreamResampler, so the sound neither drifts against the
          // picture nor restarts its phase at every block boundary.
          const resampleBoth = (L, R) => {
            const rate = currentInRate || at.sampleRate;
            if (!L.length) return { left: L, right: R || L };
            if (!resL || resRate !== rate) {
              resRate = rate;
              resL = createStreamResampler(rate, outRate);
              resR = createStreamResampler(rate, outRate);
            }
            const left = resL.push(L);
            const right = R ? resR.push(R) : left;
            return { left, right };
          };
          let fed = 0, got = 0;
          const adec = new root.AudioDecoder({
            output: (ad) => {
              got++;
              try {
                const n = ad.numberOfFrames;
                const inCh = ad.numberOfChannels;
                currentInRate = ad.sampleRate || at.sampleRate;
                const planes = [];
                for (let c = 0; c < Math.min(inCh, 2); c++) {
                  const plane = new Float32Array(n);
                  ad.copyTo(plane, { planeIndex: c, frameCount: n, format: 'f32-planar' });
                  planes.push(plane);
                }
                const inL = planes[0] || new Float32Array(n);
                const inR = inCh > 1 ? (planes[1] || new Float32Array(n)) : null;
                const resampled = resampleBoth(inL, inR);
                let L = resampled.left;
                let R = resampled.right;
                let start = 0;
                if (skipped < skipOut) { start = Math.min(L.length, skipOut - skipped); skipped += start; }
                let end = L.length;
                if (emitted + (end - start) > validOut) end = start + Math.max(0, validOut - emitted);
                if (end > start) { pushStereo(L.subarray(start, end), R.subarray(start, end)); emitted += end - start; }
              } finally { try { ad.close(); } catch (e) {} }
            },
            error: () => { if (!encoderError) encoderError = new Error(clip.label + ' has sound this browser cannot read.'); },
          });
          configureAudio(adec, at, clip.label);
          for (let si = 0; si < at.samples.length; si++) {
            checkEncoder();
            if ((si & 63) === 0) {
              checkCancel();
              onProgress(0.05 + 0.9 * ((samplesDone + si) / totalSamples), 'Joining ' + clip.label);
              while (fed - got > 240) await new Promise(r => setTimeout(r, 0));
            }
            const s = at.samples[si];
            const dur = si + 1 < at.samples.length ? toUs(at.samples[si + 1].dts - s.dts, at.timescale) : Math.round(1024 / at.sampleRate * 1000000);
            try {
              adec.decode(new root.EncodedAudioChunk({ type: 'key', timestamp: toUs(s.dts, at.timescale), duration: Math.max(1, dur), data: bytes.subarray(s.off, s.off + s.size) }));
            } catch (e) { fail(clip.label + ' has damaged sound.'); }
            fed++;
          }
          samplesDone += at.samples.length;
          try { await adec.flush(); } catch (e) {}
          try { adec.close(); } catch (e) {}
          checkEncoder();
          audioAdvancedSec = emitted / outRate;
          resL = resR = null; resRate = 0;
        } else {
          // No sound: silent stretch matching this clip's picture length.
          const fillSec = videoAdvancedUs / 1000000;
          const total = Math.round(fillSec * outRate);
          const CHUNK = 4096;
          for (let o = 0; o < total; o += CHUNK) {
            checkEncoder();
            if (((o / CHUNK) & 63) === 0) checkCancel();
            const n = Math.min(CHUNK, total - o);
            pushStereo(new Float32Array(n), new Float32Array(n));
          }
          audioAdvancedSec = total / outRate;
        }

        // Still picture when the clip has sound but no (decodable) picture.
        if ((!info.video || !videoYielded) && audioAdvancedSec > 0) {
          const stillFps = 30, stepUs = Math.round(1000000 / stillFps);
          const frames = Math.max(1, Math.round(audioAdvancedSec * stillFps));
          scaleCtx.fillStyle = '#141824';
          scaleCtx.fillRect(0, 0, outW, outH);
          for (let fi = 0; fi < frames; fi++) {
            checkEncoder();
            if ((fi & 31) === 0) checkCancel();
            const vf = new root.VideoFrame(scaleCanvas, { timestamp: videoCursorUs, duration: stepUs });
            venc.encode(vf, { keyFrame: fi === 0 });
            vf.close();
            videoCursorUs += stepUs;
          }
        }
        // Optional silence + black screen after this clip, before the next one.
        if (gapSec > 0 && ci + 1 < clips.length) {
          checkEncoder(); checkCancel();
          onProgress(0.05 + 0.9 * (samplesDone / totalSamples), 'Adding ' + gapSec + ' seconds of silence');
          const stepUs = Math.round(1000000 / 30);
          const frames = Math.max(1, Math.round(gapSec * 30));
          try {
            scaleCtx.fillStyle = '#000000';
            scaleCtx.fillRect(0, 0, outW, outH);
            for (let fi = 0; fi < frames; fi++) {
              if ((fi & 15) === 0) { checkEncoder(); checkCancel(); }
              const vf = new root.VideoFrame(scaleCanvas, { timestamp: videoCursorUs, duration: stepUs });
              venc.encode(vf, { keyFrame: fi === 0 });
              vf.close();
              videoCursorUs += stepUs;
            }
          } catch (e) { fail('The gap between clips could not be written.'); }
          const total = Math.round(gapSec * outRate);
          const CHUNK = 4096;
          for (let o = 0; o < total; o += CHUNK) {
            if (((o / CHUNK) & 63) === 0) { checkEncoder(); checkCancel(); }
            const n = Math.min(CHUNK, total - o);
            pushStereo(new Float32Array(n), new Float32Array(n));
          }
        }
        bytes = null;
        onProgress(0.05 + 0.9 * (samplesDone / totalSamples), clip.label + ' joined');
      }

      // Final partial audio block only (mid-merge partials carried across).
      if (aCarryLen > 0) {
        const BLOCK = 1024;
        const out = new Float32Array(BLOCK * 2);
        let qp = 0;
        for (let qi = 0; qi < aCarryL.length; qi++) {
          const hl = aCarryL[qi], hr = aCarryR[qi];
          const off = hl._off || 0;
          const len = hl.length - off;
          out.set(hl.subarray(off), qp);
          out.set(hr.subarray(off), qp + BLOCK);
          qp += len;
        }
        const sampleBase = audioBlockCount * BLOCK;
        mixMasterAudio(out, BLOCK, qp, sampleBase, extL, extR);
        const ts = Math.round((audioBlockCount * BLOCK * 1000000) / outRate);
        audioBlockCount++;
        aenc.encode(new root.AudioData({
          format: 'f32-planar', sampleRate: outRate, numberOfFrames: BLOCK,
          numberOfChannels: 2, timestamp: ts, data: out.buffer,
        }));
        checkEncoder();
      }
      aCarryL = []; aCarryR = []; aCarryLen = 0;
      try { await venc.flush(); } catch (e) {}
      try { await aenc.flush(); } catch (e) {}
      checkEncoder();
      if (pendingVideo) {
        mux.addVideoSample(pendingVideo.ts, 33367, pendingVideo.key, pendingVideo.data);
        pendingVideo = null;
      }
      drain();
      let boxes = [];
      try { boxes = mux.finish(); } catch (e) { fail('The joined file came out empty.'); }
      for (const b of boxes) fileParts.push(b);
      try {
        const moovPart = fileParts.find(b => b.length > 8 && b[4] === 0x6d && b[5] === 0x6f && b[6] === 0x6f && b[7] === 0x76);
        if (moovPart) root.VoiceCutMuxer.patchMoovDurations(moovPart, mux.totalDurations());
      } catch (e) {}
      onProgress(1, 'Finishing');
      try { console.log('[VoiceCut merge] videoUs=' + videoCursorUs + ' audioBlocks=' + audioBlockCount + ' mux=' + JSON.stringify(mux.totalDurations())); } catch (e) {}
      const blob = new Blob(fileParts, { type: 'video/mp4' });
      fileParts.length = 0;
      closeCodecs();
      if (!blob.size) fail('The joined file came out empty.');
      return {
        file: new File([blob], 'merged-videos.mp4', { type: 'video/mp4' }),
        durationSec: Math.max(videoCursorUs / 1000000, (audioBlockCount * 1024) / outRate),
        mixedSizes,
        count: clips.length,
        gapSeconds: gapSec,
        silenceMode,
        silenceRemovedSec: Math.round(silenceRemovedSec * 100) / 100,
      };
    } catch (e) {
      closeCodecs();
      throw e;
    }
  }

  const api = { mixMasterAudio, demuxMp4, mergeMp4Files, parseAsc, displaySize, normaliseGapSeconds, normaliseSilenceMode, silenceEdgeSamples, createSilenceScanner, createStreamResampler, audioTrimPlan };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VoiceCutMerge = api;
})(typeof self !== 'undefined' ? self : this);
