/* Developer-configured backend. Normal users never edit this file and never see these values in the UI. */
window.VoiceCutConfig = (() => {
  'use strict';
  // Primary and automatic-failover HTTPS backend origins.
  // If the primary origin is unreachable or sleeping, VoiceCut seamlessly switches to the live backup origin.
  const BACKEND_URL = 'https://server-rust-sigma.vercel.app';
  const BACKEND_URLS = [
    'https://server-rust-sigma.vercel.app',
    'https://voice-cut-video-editor-for-blinnds.onrender.com',
  ];
  // Hidden developer-only override, never linked from the UI and never stored.
  // Open the app with #dev-backend=<encoded-https-url>&dev-key=<key> for this tab only.
  function devOverride() {
    try {
      const hashPart = String(location.hash || '').replace(/^#\/?/, '');
      const query = hashPart.includes('?') ? hashPart.split('?').slice(1).join('?') : hashPart;
      const params = new URLSearchParams(query);
      const url = params.get('dev-backend');
      if (!url) return null;
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:') return null;
      return {url: parsed.origin, key: params.get('dev-key') || ''};
    } catch { return null; }
  }
  return {BACKEND_URL, BACKEND_URLS, devOverride};
})();
