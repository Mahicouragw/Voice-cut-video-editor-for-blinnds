'use strict';
// Check that the update manifest references an actually published GitHub asset.
// This does not verify the APK's package, version, or signing certificate.
const fs = require('node:fs');
const path = require('node:path');
const REPOSITORY = 'Mahicouragw/Voice-cut-video-editor-for-blinnds';

function releaseTarget(manifest) {
  if (!/^\d+\.\d+\.\d+$/.test(manifest.version_name || '') ||
      !Number.isInteger(manifest.version_code) || manifest.version_code <= 0) {
    throw new Error('Invalid version name or version code in update manifest.');
  }
  const url = new URL(manifest.apk_url);
  const prefix = `/${REPOSITORY}/releases/download/v${manifest.version_name}/`;
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port ||
      url.username || url.password || url.search || url.hash || !url.pathname.startsWith(prefix)) {
    throw new Error('APK URL must refer to this repository and the advertised version tag.');
  }
  const filename = decodeURIComponent(url.pathname.slice(prefix.length));
  if (!filename || filename.includes('/') || !filename.endsWith('.apk')) {
    throw new Error('APK URL must name one APK release asset.');
  }
  return {url: url.href, tag: `v${manifest.version_name}`, filename};
}

function validateReleaseAsset(manifest, release) {
  const {url, tag, filename} = releaseTarget(manifest);
  if (!release || release.tag_name !== tag || release.draft || release.prerelease) {
    throw new Error(`Release ${tag} is not published as a stable release.`);
  }
  const asset = (release.assets || []).find(a => a.name === filename && a.browser_download_url === url);
  if (!asset || asset.state !== 'uploaded' || !(asset.size > 0)) {
    throw new Error(`Published release ${tag} has no uploaded nonempty asset ${filename}.`);
  }
  return asset;
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'version.json'), 'utf8'));
  const {tag} = releaseTarget(manifest);
  const headers = {'Accept': 'application/vnd.github+json', 'User-Agent': 'VoiceCut-release-verifier'};
  if (process.env.GH_TOKEN) headers.Authorization = `Bearer ${process.env.GH_TOKEN}`;
  const response = await fetch(`https://api.github.com/repos/${REPOSITORY}/releases/tags/${encodeURIComponent(tag)}`, {headers, signal: AbortSignal.timeout(20000)});
  if (!response.ok) throw new Error(`Could not check release ${tag}: GitHub returned ${response.status}.`);
  const asset = validateReleaseAsset(manifest, await response.json());
  console.log(`Verified published release asset ${tag}/${asset.name} (${asset.size} bytes). APK metadata and signing require separate verification.`);
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = {releaseTarget, validateReleaseAsset};
