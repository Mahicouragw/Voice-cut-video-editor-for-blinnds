const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../web/core');
const captions = require('../web/captions');

const project = {duration: 60, trimStart: 0, trimEnd: 60, segments: [{start:0,end:60}],
  openingClips: [{start:25,end:35}, {start:25,end:35}]};

test('duplicate marked excerpt twice at 0:00 before the original edit', () => {
  assert.deepEqual(core.ranges(project), [{start:25,end:35},{start:25,end:35},{start:0,end:60}]);
  assert.equal(core.retainedDuration(project), 80);
  assert.equal(core.playerTimeAtKept(core.ranges(project), 11), 26);
  assert.equal(core.playerTimeAtKept(core.ranges(project), 21), 1);
  assert.deepEqual(captions.forExport([{start:26,end:27,text:'Result'}], core.ranges(project)).map(c => c.start), [1,11,46]);
});

test('marks must be contiguous and clip processing does not affect adjacent audio', () => {
  const cut = {...project, segments: [{start:0,end:28},{start:30,end:60}]};
  assert.equal(core.validMarkedRange(cut,25,35), false);
  assert.equal(core.validMarkedRange(cut,30,35), true);
  const scoped = {...project, clipAudioRanges: [{start:25,end:35,volume:60}]};
  assert.equal(core.clipAudioAt(scoped,25).volume, 60);
  assert.equal(core.clipAudioAt(scoped,35), null);
  assert.equal(core.clipAudioAt(scoped,0), null);
});
