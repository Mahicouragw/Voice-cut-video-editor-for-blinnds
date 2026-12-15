const {test}=require('node:test');
const assert=require('node:assert/strict');
const {summarize}=require('../scripts/summarize-android-build.cjs');
test('includes the original download cause even when the tail is a stack trace',()=>{
 const trace=Array.from({length:200},(_,i)=>` at gradle.worker${i}`).join('\n');
 const result=summarize(`* What went wrong:\nCould not resolve kotlin\nReceived status code 429 from server: Too Many Requests\n${trace}\nBUILD FAILED`);
 assert.match(result,/Could not resolve kotlin/);
 assert.match(result,/Received status code 429/);
 assert.match(result,/BUILD FAILED/);
 assert.ok(!result.includes('worker199'));
});
test('escapes Actions command characters and bounds output',()=>{
 const result=summarize('* What went wrong:\nerror: 50%\r\nBUILD FAILED');
 assert.match(result,/50%25/);assert.match(result,/%0A/);assert.ok(!result.includes('\n'));
 assert.ok(summarize('Could not resolve '+ '%'.repeat(20000)).length<=15000);
 assert.ok(!summarize('error: null\0byte').includes('\0'));
});
test('falls back to the most recent log lines when no marker is found',()=>{
 const result=summarize(Array.from({length:80},(_,i)=>`line ${i}`).join('\n'));
 assert.ok(result.includes('line 79'));assert.ok(!result.includes('line 1%0A'));
});
