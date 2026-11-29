# VoiceCut Studio — Verification & Repair Report (v2.42.0)

For the comprehensive 16-area architecture audit, root-cause analysis, and defect ledger, see **[docs/COMPLETE_BUG_AUDIT_AND_REPAIR_REPORT.md](COMPLETE_BUG_AUDIT_AND_REPAIR_REPORT.md)**.

## Summary of v2.42.0 Audit & Repairs
- **Auto-Ducking & Audio Mastering (`web/core.js`, `web/app.js`):**
  - Fixed `duckedGain` so background music is **never boosted above the user's chosen track volume** (`vol` in silence, `vol * (1 - level)` under active speech — eliminating the legacy `vol * (1 + level)` up-to-`1.8x` over-boost and distortion).
  - Replaced naive RMS voice-curve thresholding in `computeVoiceCurve` with a 100 Hz first-order high-pass filter, speech-band zero-crossing rate gating (`55 Hz .. 3600 Hz`), `p20`/`p90` percentile dynamic floor, absolute `-48 dBFS` speech floor (`1.6e-5`), and single-frame transient click rejection.
  - Added per-clip speech curve analysis (`clipVoiceCurves` + `ensureClipVoiceCurve`) for voice-over clips so music ducks only during spoken words in a VO clip and rises cleanly during silent pauses, pre-warmed before both WebCodecs and `MediaRecorder` exports.
  - Fixed `tapSpeaking` live noise-floor adaptation so sustained speech never adapts the floor upward and prematurely un-ducks music mid-sentence.
  - Added transparent anti-clipping peak protection (`> 0.99` scaled to `0.98 / peak` in WebCodecs PCM blocks and `-0.5 dB` brickwall `DynamicsCompressorNode` on `MediaRecorder` export mixes) while keeping normal single-track flatness at `0.07–0.18 dB`.
- **Timeline Editing & Project Lifecycle (`web/app.js`):**
  - Delegated `splitVideo()` to `VoiceCutCore.splitAt` so playhead splits respect trimmed bounds and coalesce seamlessly in `ranges()`.
  - Guarded `deleteClip()` from deleting the final remaining video segment and fixed `btnDuplicateSegment` so video segments never create overlapping ranges while duplicated audio clips receive a fresh `trackIndex` and independent `blob:` URL.
  - Fixed `loadVideoFile` to clear previous clips and revoke old `blob:` URLs on fresh uploads while supporting `{ preserveClips: true }` for **Extend Video** and **Append Another Video Clip**.
  - Hydrated clip `blob:` URLs on Undo/Redo (`restoreSnapshot`) and revoked session `blob:` URLs on project switch/delete.
- **Export, Audio-to-Video & Video-to-Audio (`web/app.js`, `web/studio.js`):**
  - Fixed `doExportWebCodecs` so runtime `VideoEncoder`/`AudioEncoder`/muxer errors reject cleanly into `doExport`'s `MediaRecorder` fallback instead of masquerading as user cancellation, and separated `MediaRecorder.onerror` (`Export failed: ...`) from user cancel.
  - Hardened `renderAudioVisualizerVideo` (`web/studio.js`) with `isCancelled` checks, `> 0.99` peak limiting, safe WebCodecs encoder error capture + automatic `MediaRecorder` fallback, and real live waveform rendering in fallback mode.
  - Improved `extractAudioFromVideoBlob` to detect video-only/silent MP4s and report `"This video has no audio track to extract."` instead of raw browser `EncodingError` exceptions.
- **AI Video Studio, Extend Video & Creative Tools (`server/studio-pipeline.js`, `server/server.js`, `web/app.js`):**
  - Eliminated silent partial success: whenever requested narration, background music, or SFX fails or is unconfigured, the server and client explicitly track and surface `missingComponents` and `warnings` (`X-Missing-Components`, `X-Generation-Warnings`, `X-Studio-Plan`, and Studio UI warning badges/announcements).
  - Replaced the arbitrary `600ms` timeout in `captureLastVideoFrameElement` with an awaited `seekTo` at the retained timeline end (`ranges.at(-1).end - 0.08`) and restored `prevTime`.
  - Added duplicate-click busy guards, `AbortSignal` propagation, MIME validation (`image/*`), and `finally` button state restoration across Studio and Editor AI flows.
- **Multilingual Captions & Accessibility (`web/core.js`, `web/app.js`, `index.html`):**
  - Fixed `captionScriptMismatch` so bilingual Indic/CJK transcripts containing English loanwords (`>= 2` target-script characters) never emit false language-mismatch warnings.
  - Added `showDialogAccessible` / `wireAccessibleDialogClose` to restore keyboard/screen-reader focus to the opener button whenever `#helpDialog`, `#confirmDialog`, `#recordDialog`, `#videoRecordDialog`, or `#aiProcessingDialog` closes, and dynamic `Mute`/`Unmute` `aria-label` updates on timeline clip buttons.

## Verification Performed in Workspace
- **JavaScript syntax checks (`node --check`):** Passed across all `web/*.js`, `server/*.js`, and `scripts/*.{js,cjs}` files.
- **Root unit & build tests (`npm test`):** **149/149 passed** (including new VAD hiss/rumble/whine/clap immunity tests, non-boosting `duckedGain` tests, and bilingual `captionScriptMismatch` tests).
- **Backend & Studio pipeline tests (`npm --prefix server test`):** **35/35 passed** (including real FFmpeg multi-scene stitching, checkpoint resume, single-scene regeneration, and `missingComponents` partial-failure header/plan verification).
- **Production static build (`npm run build`):** Built `dist/` cleanly with zero server files or secrets.
- **Export audio flatness & spectrum probe (`node scripts/export-audio-check.cjs`):** Passed across untouched MP4 (`0.13 dB`), head-deleted MP4 (`0.12 dB`), untouched WebM (`0.18 dB`), head-deleted WebM (`0.14 dB`), and MP4 + music mix (`0.07 dB`).
- **Headless Chromium E2E suite (`npm run test:browser`):** Passed end-to-end with zero console/page errors, including Studio partial-failure warnings, dialog focus restoration, silent-video V2A handling, A2V conversion, Append clip preservation, and Goertzel FFT verification of real exported MP4 auto-ducking (`musicDuringSilence > 3.3x musicDuringSpeech`, zero clipping).

## Remaining External / Device Items
- Live paid/cloud third-party provider entitlements (OpenAI, ElevenLabs, Groq, Deepgram, AssemblyAI, Cloudflare) are mocked in automated tests and require real credentials on the deployed backend to verify live quota/network behavior.
- Physical Android handset testing with TalkBack and signed Play Store AAB release builds remain external to this Linux container workspace.

---

# Historical Verification Summaries (v1.1 – v2.10)

- **v2.10.0+12:** Added user-started camera capture, accessible Reload project/view persistence, trusted-origin Android WebView camera/mic permissions, multi-project IndexedDB library, crop/rotate/freeze export, neural WASM noise reduction (NR-2), WebCodecs fragmented MP4 muxer, browser MP4 merger, and AI Video Creation Studio.
- **v1.2:** Added authenticated cloud captioning & audio isolation routes, burn-in & SRT/VTT subtitle timing across cuts/speed, 10-minute/100 MB upload guardrails, and 15-minute temporary file cleanup.
- **v1.1:** Separated HTML/CSS/JS architecture, IndexedDB blob persistence, structured-clone undo/redo, WebAudio graph reuse on export, and public-only `dist/` static build.
