const {test} = require('node:test');
const assert = require('node:assert/strict');
const {makeManifest, LATEST_URL, ASSET, EXPECTED_SIGNER} = require('../scripts/latest-update-manifest');
const baseline = {version_name:'2.43.4',version_code:27};
const release = () => ({tag_name:'v2.43.6',draft:false,prerelease:false,assets:[{name:ASSET,state:'uploaded',size:123}]});
const badging = "package: name='com.mahicouragw.voicecut_studio' versionCode='29' versionName='2.43.6'";
const signer = `V2 Signer: certificate SHA-256 digest: ${EXPECTED_SIGNER}`;
test('verified latest release gets a stable, version-free APK URL and measured version', () => {
 const result = makeManifest(baseline,release(),badging,signer);
 assert.equal(result.apk_url,LATEST_URL); assert.equal(result.version_code,29); assert.equal(result.version_name,'2.43.6');
});
test('rejects missing alias, wrong version, stale version, wrong signer and wrong package', () => {
 let r=release();r.assets=[];assert.throws(()=>makeManifest(baseline,r,badging,signer),/does not contain/);
 assert.throws(()=>makeManifest(baseline,release(),badging.replace('2.43.6','2.43.4'),signer),/version/);
 assert.throws(()=>makeManifest(baseline,release(),badging.replace('29','27'),signer),/version/);
 assert.throws(()=>makeManifest(baseline,release(),badging.replace('com.mahicouragw','other'),signer),/package/);
 assert.throws(()=>makeManifest(baseline,release(),badging,'certificate SHA-256 digest: '+ 'a'.repeat(64)),/certificate/);
 assert.throws(()=>makeManifest(baseline,release(),badging,signer+'\ncertificate SHA-256 digest: '+'a'.repeat(64)),/certificate/);
});
test('rejects drafts and prereleases',()=>{for(const key of ['draft','prerelease']){const r=release();r[key]=true;assert.throws(()=>makeManifest(baseline,r,badging,signer));}});

test('release preparation keeps the safe baseline when the stable asset is absent', () => {
 const {spawnSync} = require('node:child_process'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'voicecut-manifest-test-'));
 try {
   const gh=path.join(dir,'gh'); fs.writeFileSync(gh, '#!/bin/sh\nprintf \'%s\\n\' \'{"tag_name":"v2.43.5","assets":[]}\'\n', {mode:0o755});
   const output=path.join(dir,'out.json');
   const result=spawnSync(process.execPath,[path.join(__dirname,'../scripts/latest-update-manifest.js'),output],{env:{...process.env,PATH:dir+path.delimiter+process.env.PATH},encoding:'utf8'});
   assert.equal(result.status,0,result.stderr);
   const baselineFile=require('../version.json');
   assert.deepEqual(JSON.parse(fs.readFileSync(output,'utf8')),baselineFile);
   assert.match(result.stdout,/No new APK will be advertised/);
 } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
