/* Developer-configured backend. Normal users never edit this file and never see these values in the UI. */
window.VoiceCutConfig = (() => {
  'use strict';
  // The app owner sets their public backend origin here before deploying.
  // Leave null to ship without cloud AI: the app shows a friendly
  // "temporarily unavailable" message instead of asking users for keys or URLs.
  const BACKEND_URL = 'https://voice-cut-video-editor-for-blinnds.onrender.com';
  // Developer backend override is available only from a local test editor.
  // Never accept a server access key or a provider API key from the page URL.
  function devOverride() {
    try {
      if (!['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)) return null;
      const hashPart = String(location.hash || '').replace(/^#\/?/, '');
      const query = hashPart.includes('?') ? hashPart.split('?').slice(1).join('?') : hashPart;
      const params = new URLSearchParams(query);
      const url = params.get('dev-backend');
      if (!url) return null;
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:') return null;
      return {url: parsed.origin, key: ''};
    } catch { return null; }
  }
  return {BACKEND_URL, devOverride};
})();
