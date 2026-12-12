const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
function harness(callHandler) {
  const app=fs.readFileSync(path.join(__dirname,'../web/app.js'),'utf8');
  const start=app.indexOf('  function exportServiceCall(name){');
  const end=app.indexOf('  // Lifecycle counts',start);
  assert.ok(start>=0&&end>start);
  const messages=[];
  const context={window:callHandler?{flutter_inappwebview:{callHandler}}:{},isExporting:true,exportCancelled:false,announce:m=>messages.push(m),console,setTimeout,clearTimeout};
  vm.createContext(context);
  vm.runInContext(app.slice(start,end)+'\nthis.start=startExportBackgroundJob; this.stop=stopExportBackgroundJob;',context);
  return {context,messages};
}
test('a native service refusal is reported instead of treating the bridge as success',async()=>{
  const {context,messages}=harness(async()=>false);
  assert.equal(await context.start(),false);
  assert.match(messages[0],/service is unavailable.*Keep this app open/);
});
test('a confirmed service start does not issue an unavailable warning',async()=>{
  const {context,messages}=harness(async()=>true);
  assert.equal(await context.start(),true);
  assert.deepEqual(messages,[]);
});
test('a late service failure does not warn about a finished export',async()=>{
  let finish; const {context,messages}=harness(name=>name==='exportServiceStart'?new Promise(resolve=>{finish=resolve;}):Promise.resolve(true));
  const started=context.start(); context.stop(); finish(false); await started;
  assert.deepEqual(messages,[]);
});
test('a browser without the bridge does not falsely report background availability',async()=>{
  const {context,messages}=harness();
  assert.equal(await context.start(),false);
  assert.match(messages[0],/service is unavailable/);
});

test('an unresponsive bridge is reported after the acknowledgement deadline',async()=>{
  const {context,messages}=harness(()=>new Promise(()=>{}));
  let expire; context.setTimeout=fn=>{expire=fn;return 1;}; context.clearTimeout=()=>{};
  const started=context.start(); expire();
  assert.equal(await started,false);
  assert.match(messages[0],/service is unavailable/);
});
