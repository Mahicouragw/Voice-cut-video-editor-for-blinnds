const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const output = path.join(root, 'dist');
fs.rmSync(output, {recursive:true, force:true});
fs.mkdirSync(output, {recursive:true});
fs.copyFileSync(path.join(root, 'index.html'), path.join(output, 'index.html'));
fs.cpSync(path.join(root, 'web'), path.join(output, 'web'), {recursive:true});
// The installed APK reads this on launch to find newer builds, so it has to be
// published with the site.
fs.copyFileSync(path.join(root, 'version.json'), path.join(output, 'version.json'));
console.log('Built dist/: public web assets only. No server files or secrets.');
