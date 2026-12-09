'use strict';
// Generate the Pages update manifest from a published latest release. An APK
// must pass Android metadata and signing checks before it is advertised.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const REPOSITORY = 'Mahicouragw/Voice-cut-video-editor-for-blinnds';
const ASSET = 'voicecut-studio-for-blinds-latest.apk';
const LATEST_URL = `https://github.com/${REPOSITORY}/releases/latest/download/${ASSET}`;
// SHA-256 of the signing certificate on the published 2.43.4 release. It is
// the repository's existing debug signing identity, not a new signing key.
const EXPECTED_SIGNER = '6d5393de27645b8abbf4c4a62f101b63783944da61f3d975f03c32dd86ef1e50';
const APPLICATION_ID = 'com.mahicouragw.voicecut_studio';

function makeManifest(baseline, release, badging, signerOutput) {
  if (!release || release.draft || release.prerelease || !/^v\d+\.\d+\.\d+$/.test(release.tag_name || '')) throw new Error('Latest release is not a stable versioned release.');
  const asset = (release.assets || []).find(a => a.name === ASSET);
  if (!asset || asset.state !== 'uploaded' || !(asset.size > 0)) throw new Error(`Latest release does not contain ${ASSET}.`);
  const packageLine = badging.split(/\r?\n/).find(line => line.startsWith('package: ')) || '';
  const field = name => packageLine.match(new RegExp(`(?:^|\\s)${name}='([^']*)'`))?.[1];
  const versionName = field('versionName');
  const versionCode = Number(field('versionCode'));
  if (field('name') !== APPLICATION_ID || versionName !== release.tag_name.slice(1) || !Number.isSafeInteger(versionCode) || versionCode <= Number(baseline.version_code)) throw new Error('APK package or version does not match the release tag, or is not newer than the baseline.');
  const certificates = [...signerOutput.matchAll(/certificate SHA-256 digest:\s*([a-f\d]{64})/gi)].map(m => m[1].toLowerCase());
  if (!certificates.length || certificates.some(cert => cert !== EXPECTED_SIGNER)) throw new Error('APK signing certificate does not match the previously published app.');
  return {
    version_name: versionName,
    version_code: versionCode,
    title: 'VoiceCut Studio update',
    changelog: 'A newer version of VoiceCut Studio is available.',
    apk_url: LATEST_URL,
    apk_fallbacks: [],
    force_update: false,
  };
}

function main() {
  const dest = process.argv[2] || path.join(__dirname, '..', 'dist', 'version.json');
  const baseline = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'version.json'), 'utf8'));
  const release = JSON.parse(execFileSync('gh', ['api', `repos/${REPOSITORY}/releases/latest`], {encoding:'utf8'}));
  const asset = (release.assets || []).find(a => a.name === ASSET && a.state === 'uploaded' && a.size > 0);
  if (!asset) {
    console.log(`Latest release has no ${ASSET}; retaining the checked-in manifest. No new APK will be advertised.`);
    fs.writeFileSync(dest, JSON.stringify(baseline, null, 2) + '\n');
    return;
  }
  if (release.draft || release.prerelease || !/^v\d+\.\d+\.\d+$/.test(release.tag_name || '')) {
    throw new Error('Latest release is not a stable versioned release.');
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'voicecut-latest-'));
  try {
    execFileSync('gh', ['release', 'download', release.tag_name, '--repo', REPOSITORY, '--pattern', ASSET, '--dir', temp], {stdio:'inherit'});
    const apk = path.join(temp, ASSET);
    const badging = execFileSync('aapt', ['dump', 'badging', apk], {encoding:'utf8'});
    const signer = execFileSync('apksigner', ['verify', '--print-certs', apk], {encoding:'utf8'});
    const manifest = makeManifest(baseline, release, badging, signer);
    fs.writeFileSync(dest, JSON.stringify(manifest, null, 2) + '\n');
    console.log(`Verified APK metadata and signer; prepared update manifest for ${manifest.version_name} (${manifest.version_code}).`);
  } finally { fs.rmSync(temp, {recursive:true, force:true}); }
}
if (require.main === module) {
  try { main(); } catch (error) { console.error(`Cannot publish update manifest: ${error.message}`); process.exitCode = 1; }
}
module.exports = {makeManifest, LATEST_URL, ASSET, EXPECTED_SIGNER};
