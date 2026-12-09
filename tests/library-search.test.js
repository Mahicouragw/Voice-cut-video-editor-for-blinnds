const {test} = require('node:test');
const assert = require('node:assert/strict');
const {searchLibraryProjects} = require('../web/core');
const projects = [
  {name:'Family Vacation', modified:new Date(2026, 11, 8, 23, 59).getTime()},
  {name:'Birthday Concert', modified:new Date(2026, 11, 9, 1, 0).getTime()},
  {name:'తెలుగు పాట', modified:new Date(2026, 11, 8, 8, 0).getTime()},
  {name:'Café Recording', modified:new Date(2026, 11, 8, 12, 0).getTime()},
];
const names = (query, date) => searchLibraryProjects(projects, query, date).map(p => p.name);
test('finds full and partial names without case or Latin accent sensitivity', () => {
  assert.deepEqual(names('FAMILY'), ['Family Vacation']);
  assert.deepEqual(names('fam vac'), ['Family Vacation']);
  assert.deepEqual(names('cafe'), ['Café Recording']);
  assert.deepEqual(names('తెలుగు'), ['తెలుగు పాట']);
});
test('finds small misspellings including transposition', () => {
  assert.deepEqual(names('famliy'), ['Family Vacation']);
  assert.deepEqual(names('vacaton'), ['Family Vacation']);
  assert.deepEqual(names('birthdy concer'), ['Birthday Concert']);
  assert.deepEqual(names('zz'), []);
});
test('date is the local last-modified day, independently or with a name', () => {
  assert.deepEqual(names('', '2026-12-08'), ['Family Vacation','తెలుగు పాట','Café Recording']);
  assert.deepEqual(names('family', '2026-12-09'), []);
  assert.deepEqual(names('family', '2026-12-08'), ['Family Vacation']);
  assert.equal(names('', '').length, 4);
});
test('punctuation-only queries and missing data are handled safely', () => {
  assert.deepEqual(names('###'), []);
  assert.deepEqual(searchLibraryProjects(null, '', ''), []);
  assert.deepEqual(searchLibraryProjects([{name:'a',modified:undefined}], '', '2026-12-08'), []);
});
