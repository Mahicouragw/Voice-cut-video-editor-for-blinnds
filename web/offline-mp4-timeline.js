/* Experimental, strict MP4 audio edit-list reader. This only describes an
 * audio track's media-time -> movie-time mapping. It is NOT a demuxer, does
 * not validate sample tables/codecs/priming or verify decoder behavior, and
 * must not be used to mark decodeAudioData as timeline-aligned. */
(function (root) {
  'use strict';
  class UnsupportedTimeline extends Error {
    constructor(message) { super(message); this.name = 'UnsupportedTimeline'; }
  }
  const fail = message => { throw new UnsupportedTimeline(message); };
  function inspect(input, options = {}) {
    const b = input instanceof Uint8Array ? input : input instanceof ArrayBuffer ? new Uint8Array(input) : null;
    if (!b) fail('MP4 bytes are required.');
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const requireBytes = (p, n, end) => { if (!Number.isSafeInteger(p) || !Number.isSafeInteger(n) || p < 0 || n < 0 || p+n > end) fail('Truncated MP4 metadata.'); };
    const u32 = (p,end) => { requireBytes(p,4,end); return view.getUint32(p); };
    const i32 = (p,end) => { requireBytes(p,4,end); return view.getInt32(p); };
    const u64 = (p,end) => { requireBytes(p,8,end); const n=view.getBigUint64(p); if(n>BigInt(Number.MAX_SAFE_INTEGER)) fail('MP4 time or size is too large.'); return Number(n); };
    const i64 = (p,end) => { requireBytes(p,8,end); const n=view.getBigInt64(p); if(n>BigInt(Number.MAX_SAFE_INTEGER)||n<BigInt(Number.MIN_SAFE_INTEGER)) fail('MP4 time is too large.'); return Number(n); };
    const type = p => String.fromCharCode(b[p],b[p+1],b[p+2],b[p+3]);
    function boxes(start,end) {
      const out=[];let p=start;
      while(p<end) {
        requireBytes(p,8,end);
        let size=u32(p,end),header=8;
        const name=type(p+4);
        if(size===1){size=u64(p+8,end);header=16;}
        else if(size===0)size=end-p;
        if(size<header || size>end-p) fail('Invalid MP4 box size.');
        out.push({type:name,start:p+header,end:p+size});
        p+=size;
      }
      return out;
    }
    function one(list,name,required=true) {
      const found=list.filter(x=>x.type===name);
      if(found.length>1 || (required && found.length!==1)) fail('Missing or duplicate '+name+' box.');
      return found[0];
    }
    function oneIdentical(list,name) {
      const found=list.filter(x=>x.type===name), first=found[0];
      if(!first) fail('Missing '+name+' box.');
      for(const box of found.slice(1)) {
        if(box.end-box.start!==first.end-first.start) fail('Conflicting '+name+' boxes.');
        for(let i=0;i<box.end-box.start;i++) if(b[box.start+i]!==b[first.start+i]) fail('Conflicting '+name+' boxes.');
      }
      return first;
    }
    function timescale(box, kind) {
      requireBytes(box.start,1,box.end);
      const version=b[box.start];
      if(version!==0 && version!==1) fail('Unsupported '+kind+' version.');
      const scale=u32(box.start+(version===1?20:12),box.end);
      if(!scale) fail('Invalid '+kind+' timescale.');
      return scale;
    }
    const top=boxes(0,b.length);
    if(!top.length || top[0].type!=='ftyp' || top.some(x=>x.type==='moof')) fail('Only non-fragmented MP4 metadata is supported.');
    const moov=one(top,'moov');
    const movie=boxes(moov.start,moov.end);
    if(movie.some(x=>x.type==='mvex')) fail('Fragmented MP4 is unsupported.');
    const movieScale=timescale(one(movie,'mvhd'),'movie');
    const tracks=[];
    for(const trak of movie.filter(x=>x.type==='trak')) {
      const children=boxes(trak.start,trak.end), mdia=one(children,'mdia');
      const media=boxes(mdia.start,mdia.end), hdlr=one(media,'hdlr');
      requireBytes(hdlr.start+8,4,hdlr.end);
      if(type(hdlr.start+8)!=='soun') continue;
      const mediaScale=timescale(one(media,'mdhd'),'media');
      let sampleCount;
      if (options.requireSampleTable) {
        const minf=one(media,'minf'), stbl=one(boxes(minf.start,minf.end),'stbl');
        const table=boxes(stbl.start,stbl.end);
        if (table.some(x=>x.type==='ctts' || x.type==='stz2')) fail('Unsupported audio sample timing table.');
        const stsd=one(table,'stsd'), stsz=one(table,'stsz'), stts=one(table,'stts'), stsc=one(table,'stsc');
        const offsets=table.filter(x=>x.type==='stco' || x.type==='co64');
        if(offsets.length!==1) fail('Missing or duplicate chunk offsets.');
        requireBytes(stsd.start,16,stsd.end);
        if(u32(stsd.start+4,stsd.end)!==1 || type(stsd.start+12)!=='mp4a') fail('Unsupported audio sample descriptions.');
        const sampleEntrySize=u32(stsd.start+8,stsd.end);
        if(sampleEntrySize<36 || stsd.start+8+sampleEntrySize!==stsd.end) fail('Invalid audio sample description.');
        requireBytes(stsz.start,12,stsz.end);
        const fixedSize=u32(stsz.start+4,stsz.end);sampleCount=u32(stsz.start+8,stsz.end);
        if(!sampleCount || (!fixedSize && stsz.start+12+sampleCount*4!==stsz.end) || (fixedSize && stsz.start+12!==stsz.end)) fail('Invalid audio sample sizes.');
        const entries=(box,width)=>{
          requireBytes(box.start,8,box.end);const count=u32(box.start+4,box.end);
          if(!count || box.start+8+count*width!==box.end) fail('Invalid audio sample table.');
          return count;
        };
        const timingEntries=entries(stts,8);let timed=0;
        for(let i=0;i<timingEntries;i++) {
          const p=stts.start+8+i*8,n=u32(p,stts.end),delta=u32(p+4,stts.end);
          if(!n || !delta) fail('Invalid audio sample timing.');timed+=n;
        }
        if(timed!==sampleCount) fail('Audio sample timing count does not match.');
        const offsetBox=offsets[0], chunkCount=entries(offsetBox,offsetBox.type==='co64'?8:4);
        const chunkEntries=entries(stsc,12);let described=0,previous=0;
        for(let i=0;i<chunkEntries;i++) {
          const p=stsc.start+8+i*12,first=u32(p,stsc.end),per=u32(p+4,stsc.end),desc=u32(p+8,stsc.end);
          const next=i+1<chunkEntries?u32(p+12,stsc.end):chunkCount+1;
          if((i===0 && first!==1) || first<=previous || first>chunkCount || next<=first || next>chunkCount+1 || !per || desc!==1) fail('Unsupported audio chunk mapping.');
          described+=(next-first)*per;previous=first;
        }
        if(!Number.isSafeInteger(described) || described!==sampleCount) fail('Audio chunk count does not match.');
      }
      const edts=oneIdentical(children,'edts');
      const elst=oneIdentical(boxes(edts.start,edts.end),'elst');
      requireBytes(elst.start,8,elst.end);
      const version=b[elst.start];
      if(version!==0 && version!==1) fail('Unsupported edit-list version.');
      const count=u32(elst.start+4,elst.end), width=version===1?20:12;
      if(count<1 || count>2) fail('Only one media edit and an optional leading empty edit are supported.');
      if(elst.start+8+count*width!==elst.end) fail('Invalid edit-list length.');
      const edits=[];
      for(let i=0;i<count;i++) {
        const p=elst.start+8+i*width;
        const duration=version===1?u64(p,elst.end):u32(p,elst.end);
        const mediaTime=version===1?i64(p+8,elst.end):i32(p+4,elst.end);
        const rp=p+(version===1?16:8);
        requireBytes(rp,4,elst.end);
        if(view.getInt16(rp)!==1 || view.getInt16(rp+2)!==0) fail('Non-unit edit rate is unsupported.');
        if(duration<=0 || mediaTime < -1) fail('Invalid edit-list entry.');
        edits.push({duration,mediaTime});
      }
      const empty=edits.length===2?edits[0]:null, content=edits[edits.length-1];
      if((empty && empty.mediaTime!==-1) || content.mediaTime<0) fail('Only a leading empty edit followed by media is supported.');
      const result={movieScale,mediaScale,movieStart:empty?empty.duration:0,mediaStart:content.mediaTime,duration:content.duration};
      if(options.requireSampleTable) result.sampleCount=sampleCount;
      tracks.push(result);
    }
    if(tracks.length!==1) fail('Exactly one audio track with a supported edit list is required.');
    return tracks[0];
  }
  // Translate the edit to sample boundaries on a shared sample grid. The
  // media window is for raw timestamped PCM, not decodeAudioData output.
  function sampleWindow(edit, rate) {
    if(!edit || !Number.isSafeInteger(rate) || rate<1) fail('Invalid sample rate.');
    for(const k of ['movieScale','mediaScale','movieStart','mediaStart','duration'])
      if(!Number.isSafeInteger(edit[k]) || edit[k] < (k==='movieScale'||k==='mediaScale'||k==='duration'?1:0)) fail('Invalid edit mapping.');
    const round=(n,d)=>{const v=(BigInt(n)*BigInt(rate)*2n+BigInt(d))/(2n*BigInt(d));if(v>BigInt(Number.MAX_SAFE_INTEGER)) fail('Sample position is too large.');return Number(v);};
    if(!Number.isSafeInteger(edit.movieStart+edit.duration)) fail('Invalid edit duration.');
    const movieStart=round(edit.movieStart,edit.movieScale);
    const movieEnd=round(edit.movieStart+edit.duration,edit.movieScale);
    const mediaStart=round(edit.mediaStart,edit.mediaScale);
    if(movieEnd<=movieStart) fail('Invalid edit duration.');
    return {movieStart,movieEnd,mediaStart};
  }
  // Intersect a *timestamped raw decoded* block with the media edit. Positions
  // must already refer to the same sample grid as mediaStart. This does not
  // compensate for decoders that trim or retimestamp PCM themselves.
  function mapBlock(edit, rate, blockStart, frames) {
    if(!Number.isSafeInteger(blockStart) || blockStart<0 || !Number.isSafeInteger(frames) || frames<0 || !Number.isSafeInteger(blockStart+frames)) fail('Invalid PCM block.');
    const w=sampleWindow(edit,rate), mediaEnd=w.mediaStart+w.movieEnd-w.movieStart;
    if(!Number.isSafeInteger(mediaEnd)) fail('Media duration is too large.');
    const first=Math.max(blockStart,w.mediaStart), last=Math.min(blockStart+frames,mediaEnd);
    if(first>=last) return null;
    return {sourceOffset:first-blockStart, movieStart:w.movieStart+first-w.mediaStart, frames:last-first};
  }
  // Lightweight header-only check using Blob.slice() so silent MP4 videos
  // (screen recordings, visual renders) do not force live audio capture.
  // Returns true if a 'soun' track exists, false if a valid moov has tracks
  // without 'soun', or null if the container cannot be classified safely.
  async function hasAudioTrack(file) {
    if (!file || typeof file.slice !== 'function' || !Number.isFinite(file.size) || file.size < 16) return null;
    const typeOf = (bytes, p) => String.fromCharCode(bytes[p], bytes[p + 1], bytes[p + 2], bytes[p + 3]);
    let pos = 0, seenFtyp = false, moovStart = -1, moovEnd = -1, hops = 0;
    while (pos + 8 <= file.size && hops++ < 256) {
      const head = new Uint8Array(await file.slice(pos, Math.min(file.size, pos + 16)).arrayBuffer());
      if (head.length < 8) return null;
      const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
      let size = view.getUint32(0), header = 8;
      const name = typeOf(head, 4);
      if (size === 1) {
        if (head.length < 16) return null;
        const big = view.getBigUint64(8);
        if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
        size = Number(big); header = 16;
      } else if (size === 0) size = file.size - pos;
      if (size < header || pos + size > file.size) return null;
      if (hops === 1) { if (name !== 'ftyp') return null; seenFtyp = true; }
      if (name === 'moov') {
        if (moovStart >= 0) return null;
        moovStart = pos + header; moovEnd = pos + size;
      }
      pos += size;
    }
    if (!seenFtyp || moovStart < 0 || moovEnd - moovStart > 32 * 1024 * 1024) return null;
    const moov = new Uint8Array(await file.slice(moovStart, moovEnd).arrayBuffer());
    const mv = new DataView(moov.buffer, moov.byteOffset, moov.byteLength);
    const listBoxes = (start, end) => {
      const out = []; let p = start;
      while (p + 8 <= end) {
        let size = mv.getUint32(p), header = 8;
        const name = typeOf(moov, p + 4);
        if (size === 1) {
          if (p + 16 > end) return null;
          const big = mv.getBigUint64(p + 8);
          if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
          size = Number(big); header = 16;
        } else if (size === 0) size = end - p;
        if (size < header || p + size > end) return null;
        out.push({ type: name, start: p + header, end: p + size });
        p += size;
      }
      return out;
    };
    const movie = listBoxes(0, moov.length);
    if (!movie) return null;
    const traks = movie.filter(x => x.type === 'trak');
    if (!traks.length) return null;
    for (const trak of traks) {
      const children = listBoxes(trak.start, trak.end);
      const mdia = children && children.find(x => x.type === 'mdia');
      if (!mdia) continue;
      const media = listBoxes(mdia.start, mdia.end);
      const hdlr = media && media.find(x => x.type === 'hdlr');
      if (hdlr && hdlr.start + 12 <= hdlr.end && typeOf(moov, hdlr.start + 8) === 'soun') return true;
    }
    return false;
  }
  const api={inspect,sampleWindow,mapBlock,hasAudioTrack,UnsupportedTimeline};
  if(typeof module!=='undefined' && module.exports) module.exports=api;
  else root.VoiceCutOfflineMp4Timeline=api;
})(globalThis);
