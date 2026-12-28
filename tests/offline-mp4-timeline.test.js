const {test}=require('node:test');
const assert=require('node:assert/strict');
const timeline=require('../web/offline-mp4-timeline');
const box=(name,...parts)=>{const data=Buffer.concat(parts),out=Buffer.alloc(8);out.writeUInt32BE(data.length+8);out.write(name,4,4,'ascii');return Buffer.concat([out,data]);};
const header=(scale,version=0)=>{const b=Buffer.alloc(version?32:20);b[0]=version;b.writeUInt32BE(scale,version?20:12);return b;};
const handler=name=>{const b=Buffer.alloc(12);b.write(name,8);return box('hdlr',b);};
const editList=(edits,version=0)=>{const b=Buffer.alloc(8+edits.length*(version?20:12));b[0]=version;b.writeUInt32BE(edits.length,4);edits.forEach((e,i)=>{let o=8+i*(version?20:12);if(version){b.writeBigUInt64BE(BigInt(e[0]),o);b.writeBigInt64BE(BigInt(e[1]),o+8);o+=16;}else {b.writeUInt32BE(e[0],o);b.writeInt32BE(e[1],o+4);o+=8;}b.writeInt16BE(e[2]??1,o);b.writeInt16BE(e[3]??0,o+2);});return box('edts',box('elst',b));};
const track=(edits,version=0,kind='soun')=>box('trak',box('mdia',box('mdhd',header(48000,version)),handler(kind)),...(edits?[editList(edits,version)]:[]));
const movie=(tracks,version=0,extra=[])=>Buffer.concat([box('ftyp',Buffer.from('isom0000')),box('moov',box('mvhd',header(1000,version)),...tracks,...extra)]);
for(const version of [0,1]) test(`version ${version} edit lists map encoder delay and leading empty edits`,()=>{
 const edit=timeline.inspect(movie([track([[1000,-1],[2000,1024]],version)],version));
 assert.deepEqual(edit,{movieScale:1000,mediaScale:48000,movieStart:1000,mediaStart:1024,duration:2000});
 assert.deepEqual(timeline.sampleWindow(edit,48000),{movieStart:48000,movieEnd:144000,mediaStart:1024});
 assert.deepEqual(timeline.mapBlock(edit,48000,1000,64),{sourceOffset:24,movieStart:48000,frames:40});
 assert.equal(timeline.mapBlock(edit,48000,0,1024),null);
 assert.deepEqual(timeline.mapBlock(edit,48000,96000,2000),{sourceOffset:0,movieStart:142976,frames:1024});
});
test('sample boundaries use a consistent rounded movie grid',()=>{
 const e={movieScale:1000,mediaScale:44100,movieStart:101,mediaStart:1024,duration:999};
 assert.deepEqual(timeline.sampleWindow(e,48000),{movieStart:4848,movieEnd:52800,mediaStart:1115});
 const a=timeline.mapBlock(e,48000,1115,1000), b=timeline.mapBlock(e,48000,2115,1000);
 assert.equal(a.movieStart+a.frames,b.movieStart);
});
test('refuses complex, incomplete or unsupported mappings',()=>{
 const invalid=[movie([track(null)]),movie([track([[100,-1]])]),movie([track([[10,0],[10,10]])]),movie([track([[10,-1],[10,0],[10,10]])]),movie([track([[10,0,0]])]),movie([track([[10,0,1,1]])]),movie([track([[0,0]])]),movie([track([[10,-2]])]),movie([track([[10,0]]),track([[10,0]])]),movie([track([[10,0]])],0,[box('mvex')]),movie([track([[10,0]],0,'vide')])];
 for(const input of invalid)assert.throws(()=>timeline.inspect(input),{name:'UnsupportedTimeline'});
});
test('rejects truncated boxes, out-of-range blocks and unsafe edit values',()=>{
 const input=movie([track([[10,0]])]);
 for(const cut of [1,7,16,input.length-1])assert.throws(()=>timeline.inspect(input.subarray(0,cut)),{name:'UnsupportedTimeline'});
 assert.throws(()=>timeline.mapBlock({movieScale:1,mediaScale:1,movieStart:0,mediaStart:0,duration:1},48000,-1,10),/Invalid PCM/);
 assert.throws(()=>timeline.sampleWindow({movieScale:1,mediaScale:1,movieStart:Number.MAX_SAFE_INTEGER,mediaStart:0,duration:2},48000),/duration/);
});
test('strict decoder preflight verifies audio sample descriptions and table counts',()=>{
 const full=(name,...body)=>box(name,Buffer.alloc(4),...body);
 const ints=(...values)=>{const b=Buffer.alloc(values.length*4);values.forEach((v,i)=>b.writeUInt32BE(v,i*4));return b;};
 function checked({descriptions=1,descriptionIndex=1,samples=2,timed=2,delta=1024,chunks=1,chunkEntries=2,withCtts=false}={}){
   const entry=box('mp4a',Buffer.alloc(28));
   const sampleTable=box('stbl',full('stsd',ints(descriptions),entry),full('stsz',ints(50,samples)),full('stts',ints(1,timed,delta)),full('stsc',ints(1,1,chunkEntries,descriptionIndex)),full('stco',ints(chunks,...Array(chunks).fill(40))),...(withCtts?[full('ctts',ints(1,2,0))]:[]));
   return movie([box('trak',box('mdia',box('mdhd',header(48000)),handler('soun'),box('minf',sampleTable)),editList([[1000,1024]]))]);
 }
 assert.equal(timeline.inspect(checked(),{requireSampleTable:true}).sampleCount,2);
 for(const opts of [{descriptions:2},{descriptionIndex:2},{samples:3},{timed:3},{delta:0},{chunkEntries:1},{withCtts:true}])
   assert.throws(()=>timeline.inspect(checked(opts),{requireSampleTable:true}),{name:'UnsupportedTimeline'});
 assert.throws(()=>timeline.inspect(movie([track([[10,0]])]),{requireSampleTable:true}),{name:'UnsupportedTimeline'});
});

test('identical duplicate edit boxes are read once but disagreements fail closed',()=>{
 const media=box('mdia',box('mdhd',header(48000)),handler('soun'));
 const edit=editList([[1000,1024]]);
 const normal=timeline.inspect(movie([box('trak',media,edit)]));
 assert.deepEqual(timeline.inspect(movie([box('trak',media,edit,edit)])),normal);
 assert.throws(()=>timeline.inspect(movie([box('trak',media,edit,editList([[1000,2048]]))])),/Conflicting edts/);
});
