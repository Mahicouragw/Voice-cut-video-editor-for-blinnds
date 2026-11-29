# VoiceCut Studio 2.42.0 — Accessible Video Editor, AI Video Creation Studio, Smart Auto-Ducking & Neural Audio Suite

An accessible-first browser video editor, multi-scene AI Video Creation Studio, packaged Android WebView app (`flutter_app/`), and authenticated Node.js/FFmpeg AI media backend (`server/`).

For one-command GitHub device authorization and deployment, see [docs/GITHUB_DEVICE_DEPLOY.md](docs/GITHUB_DEVICE_DEPLOY.md) (`npm run all`). For manual deployment and API key instructions, see [AI_UPDATE_START_HERE.md](AI_UPDATE_START_HERE.md) and [docs/API_KEYS_GUIDE.md](docs/API_KEYS_GUIDE.md). For the full v2.42.0 end-to-end engineering audit and repair report, see [docs/COMPLETE_BUG_AUDIT_AND_REPAIR_REPORT.md](docs/COMPLETE_BUG_AUDIT_AND_REPAIR_REPORT.md).

## Key Capabilities in v2.42.0
- **Accessible SPA Shell (`HOME`, `AI VIDEO STUDIO`, `LIBRARY`, `SETTINGS`, `EDITOR`):** Keyboard-first and TalkBack/VoiceOver-friendly focus order, polite & assertive live announcements, +/- time and choice steppers on every numeric/time control, modal dialog focus restoration on close, and safe project reload/restore via IndexedDB.
- **Timeline Video Editing:** Non-destructive trim, split (`VoiceCutCore.splitAt` with 0ms contiguous segment coalescing), typed & marked range delete/split/keep, variable speed ranges (`0.5x`–`4x`), percentage crop presets + custom crop, `90°/180°/270°` rotation, freeze-frame holds, and CSS/Canvas video looks.
- **Multi-Track Audio, Voice Changer & Neural Cleanup:** Separate Voice-over, Music, and Sound Effect (SFX) tracks with gap-free track numbering, fades, per-clip/global noise reduction (on-device RNNoise WASM NR-2 + spectral NR-1, server DeepFilterNet, or cloud isolation), buried-voice rescue, quiet-gap detection & removal, and voice filters.
- **True Speech-Driven Auto-Ducking:**
  - Never boosts background music above the user's chosen track volume (`gain <= userVolume` at all times).
  - High-pass (100 Hz) + speech-band zero-crossing (`55 Hz – 3600 Hz`) + dynamic percentile/absolute floor (`-48 dBFS`) Voice Activity Detection ignores room hiss, low rumble, ultrasonic whine, and isolated transient claps.
  - Ducks music smoothly under both original video speech and voice-over clip speech (rising cleanly during pauses inside a VO clip after the configured `silenceWait`), with pre-warmed speech curves and transparent anti-clipping peak protection (`<= -0.17 dBFS`) across preview and export.
- **Deterministic MP4 / WebM Export & Seamless Merge:**
  - Direct WebCodecs `H.264 + AAC/Opus` fragmented MP4 muxing (`web/muxer.js`) with content-derived audio timestamps, automatic fallback to `MediaRecorder` on encoder failure, export shapes (`Original`, `Portrait 9:16`, `Landscape 16:9`, `Square 1:1`), and orientation verdicts.
  - Lossless/gapless browser MP4 merger (`web/merge.js`), **Extend Video** (frame-accurate seek at the retained timeline end + preserved audio clips and shifted captions), **Audio to Video** (`renderAudioVisualizerVideo` with live sound bars), and **Video to Audio** (untouched WAV extraction with clear silent-video detection).
- **Multi-Scene AI Video Creation Studio (`/api/studio/jobs` & `#/studio`):**
  - Prompt analysis & multi-scene planning (`6s` to `180s`), chronological beat splitting, scene-level checkpointing & single-scene regeneration, multilingual neural TTS (including Telugu, Hindi, Tamil, English), AI music & scene Foley, FFmpeg sidechain audio mastering, and explicit partial-failure warnings (`missingComponents` / `X-Missing-Components`) whenever an optional audio stem is unavailable.
- **Multilingual Captions (`SRT` / `VTT` / Burn-in):**
  - Space-boundary-safe `<= 2`-line wrapping that never splits Indic (`Telugu`, `Hindi`, `Tamil`, etc.) aksharas mid-word, bilingual Indic + English loanword script validation without false mismatch warnings, and automatic timestamp remapping across trims, cuts, and speed changes.
- **Android Wrapper (`flutter_app`, v2.10.0+12):** Trusted-origin camera/microphone WebView grants, chunked large-file save/share bridge, and opt-in completion notifications.

## Source Layout
- `index.html`: Accessible SPA shell, Studio workspace, Editor panels, dialogs, and ARIA live regions.
- `web/core.js`: Pure editing math (`ranges`, `splitAt`, `deleteRange`, `computeVoiceCurve`, `voiceActiveAt`, `duckedGain`, `captionScriptMismatch`, export shapes).
- `web/app.js`: Main UI controller, WebAudio graph, smart ducking, WebCodecs & MediaRecorder export, Studio client flows, Extend/Append, A2V/V2A, and IndexedDB autosave.
- `web/studio.js`: Browser `renderAudioVisualizerVideo` and local creative prompt analyzer.
- `web/muxer.js` & `web/merge.js`: Fragmented MP4 muxer (`WCMuxer`, `patchMoovDurations`) and browser MP4 demux/remux merger (`VoiceCutMerge`).
- `web/captions.js`: Word-timestamp grouping, Indic-safe line wrapping, cut/speed remapping, SRT/VTT serialization, and Canvas burn-in.
- `web/nr.js` & `web/nr-neural.js`: Spectral noise reduction (NR-1) and RNNoise WASM neural cleanup (NR-2) with clarity lift and buried-voice rescue.
- `web/storage.js`: IndexedDB multi-project media & metadata persistence.
- `server/server.js`, `server/studio-pipeline.js`, `server/providers.js`: Express AI media server, multi-scene FFmpeg Studio pipeline, and provider adapters.
- `flutter_app/`: Android WebView shell with native gallery save/share and trusted-origin media permissions.

## Local Development
With Node.js 22+:
```bash
npm ci
npm start
```
Open `http://localhost:3000`. `npm run build` outputs public static web assets into `dist/` without server files or secrets.

## Backend Configuration
Deploy the root `Dockerfile` on your host, or run locally with Node 22+ and `ffmpeg`/`ffprobe` on `PATH`.

Example environment variables (keep private on your server — never commit real keys):
```dotenv
GROQ_API_KEY=replace_privately_on_your_backend
DEEPGRAM_API_KEY=replace_privately_on_your_backend
ASSEMBLYAI_API_KEY=replace_privately_on_your_backend
OPENAI_API_KEY=replace_privately_on_your_backend
ELEVENLABS_API_KEY=replace_privately_on_your_backend
CLOUDFLARE_ACCOUNT_ID=replace_privately_on_your_backend
CLOUDFLARE_API_TOKEN=replace_privately_on_your_backend
HF_TOKEN=replace_privately_on_your_backend
POLLINATIONS_API_KEY=replace_privately_on_your_backend
SERVER_ACCESS_KEY=your_separate_random_64_character_key
PUBLIC_MODE=false
ALLOWED_ORIGIN=https://mahicouragw.github.io
ALLOW_ANDROID_APP=true
MAX_AI_REQUESTS_PER_HOUR=20
```

## Verification & Automated Tests
Install dependencies, `ffmpeg`/`ffprobe`, and Chromium, then run:
```bash
npm ci
npm --prefix server ci
npm test
npm --prefix server test
npm run build
npx playwright install --with-deps chromium
npm run test:browser
node scripts/export-audio-check.cjs
```
- `npm test`: **149/149** unit, muxer, neural NR, caption, Studio, and UI contract tests.
- `npm --prefix server test`: **35/35** backend security, provider contract, FFmpeg processing, multi-scene Studio, checkpointing, and partial-failure warning tests.
- `npm run test:browser`: End-to-end Playwright Chromium verification across routing, library, mic/camera capture, NR-1/NR-2, captions, SRT/VTT, crop/rotate/freeze/shape export, gapless & rotated video merge, Studio jobs + 404 fallback + partial-failure warnings, dialog focus restoration, V2A/A2V, Append clip preservation, and real FFT-verified auto-ducking export.
- `node scripts/export-audio-check.cjs`: Real-time MP4/WebM export audio flatness (`<= 0.18 dB`) and frequency-content verification.

## Operational Limits
- Server upload processing accepts media up to **10 minutes and 100 MB**; temporary server files are wiped immediately after each request and on a 15-minute deadline.
- On-device neural cleanup and silence detection support recordings up to **30 minutes** (processed in memory-safe chunks).
- Captions transcribe one selected speech source at a time; review AI transcripts and timing before publishing.
