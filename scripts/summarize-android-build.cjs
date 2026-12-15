// Produce a bounded GitHub Actions error annotation with the cause as well as
// the final build status. Gradle stack traces can push the cause far above a
// simple `tail`. This script reports only; it never changes the build result.
const fs = require('node:fs');
function summarize(text) {
  const lines = String(text).split(/\r?\n/);
  const marker = /(?:^\s*\* What went wrong:|^\s*FAILURE:|^\s*BUILD FAILED|^\s*Caused by:|Could not (?:resolve|find|get|download|read)|Received status code\s+\d+|OutOfMemoryError|^\s*error:)/i;
  const chosen = [], seen = new Set();
  function add(line) {
    const value = line.trim();
    if (value && !seen.has(value) && chosen.length < 100) { seen.add(value); chosen.push(value); }
  }
  for (let i=0;i<lines.length;i++) {
    if (!marker.test(lines[i])) continue;
    add(lines[i]);
    if (/^\s*\* What went wrong:/.test(lines[i])) {
      for(let j=i+1;j<Math.min(lines.length,i+9);j++) add(lines[j]);
    }
  }
  const summary = (chosen.length ? chosen : lines.slice(-60)).join('\n').replace(/\0/g,'').slice(0,5000);
  return summary.replace(/%/g,'%25').replace(/\r/g,'%0D').replace(/\n/g,'%0A');
}
if (require.main === module) {
  try { process.stdout.write(summarize(fs.readFileSync(process.argv[2], 'utf8'))); }
  catch(e) { console.error('Cannot summarize Android build log:', e.message); process.exitCode=1; }
}
module.exports={summarize};
