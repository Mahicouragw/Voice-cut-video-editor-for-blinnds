const {test} = require('node:test');
const assert = require('node:assert/strict');
const {releaseTarget, validateReleaseAsset} = require('../scripts/verify-release-manifest');
const manifest = {version_name:'2.43.5',version_code:28,apk_url:'https://github.com/Mahicouragw/Voice-cut-video-editor-for-blinnds/releases/download/v2.43.5/voicecut.apk'};
const release = () => ({tag_name:'v2.43.5',draft:false,prerelease:false,assets:[{name:'voicecut.apk',browser_download_url:manifest.apk_url,state:'uploaded',size:123}]});
test('matching published APK asset is accepted', () => assert.equal(validateReleaseAsset(manifest, release()).name, 'voicecut.apk'));
test('missing, empty, unpublished and mismatched assets fail', () => {
  for (const edit of [r => r.assets=[], r => r.assets[0].size=0, r => r.assets[0].state='new', r => r.assets[0].name='app-debug.apk', r => r.tag_name='v2.43.4', r => r.draft=true, r => r.prerelease=true]) {
    const r = release(); edit(r); assert.throws(() => validateReleaseAsset(manifest,r));
  }
});
test('untrusted paths and malformed versions fail before contacting GitHub', () => {
  for (const bad of ['https://evil.example/x.apk','http://github.com/a.apk',manifest.apk_url+'?x=y',manifest.apk_url.replace('/v2.43.5/','/v2.43.4/'),manifest.apk_url.replace('voicecut.apk','nested/file.apk')]) {
    assert.throws(() => releaseTarget({...manifest, apk_url:bad}));
  }
  assert.throws(() => releaseTarget({...manifest,version_code:0}));
});
