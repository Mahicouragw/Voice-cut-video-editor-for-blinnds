# Complete End-to-End Bug Audit and Repair Report — VoiceCut Studio v2.42.0

**Repository:** `Mahicouragw/Voice-cut-video-editor-for-blinnds`  
**Audit & Repair Version:** `2.42.0`  
**Scope:** Full-stack audit across `index.html`, `web/` (`core.js`, `app.js`, `studio.js`, `captions.js`, `muxer.js`, `merge.js`, `nr.js`, `nr-neural.js`, `storage.js`, `config.js`, `styles.css`), `server/` (`server.js`, `studio-pipeline.js`, `providers.js`), `flutter_app/`, `scripts/`, `tests/`, and `.github/workflows/`.

---

## 1. Executive Summary

A principal-level architectural and code-path audit was conducted across all 16 functional domains of VoiceCut Studio. While core foundations (fragmented MP4 muxing, lossless MP4 merging, neural RNNoise WASM cleanup, Indic word-boundary caption wrapping, and authenticated FFmpeg server pipelines) were solid, **22 concrete engineering defects** were identified, root-caused, repaired with minimal surgical changes, and locked down with automated unit, FFmpeg/FFprobe, and headless Chromium Playwright E2E regression tests.

Key highlights of what was fixed:
1. **Auto-Ducking Overhaul:** Eliminated a severe gain bug where `duckedGain` boosted background music by `+30%` to `+80%` (`vol * (1 + level)`, up to `1.8x` gain!) during silence, causing loudness jumps and clipping. Replaced naive peak-ratio RMS speech detection with a **100 Hz high-pass + speech-band zero-crossing (`55–3600 Hz`) + `p20`/`p90` dynamic floor + `-48 dBFS` absolute floor + transient-click debounce VAD**, added **per-clip speech curve tracking for voice-over clips**, clamped live noise-floor adaptation during active speech, and pre-warmed speech curves before export so Preview and Export match deterministically.
2. **Export Reliability & Anti-Clipping:** Fixed WebCodecs export error handling so encoder/muxer failures cleanly fall back to `MediaRecorder` instead of setting `exportCancelled = true` and aborting; separated `MediaRecorder.onerror` (`Export failed: ...`) from user cancellation; and added transparent peak limiting (`> 0.99` block limiter in WebCodecs + `-0.5 dB` brickwall `DynamicsCompressorNode` in `MediaRecorder`) with `0.07–0.18 dB` passband flatness.
3. **Honest AI Studio Partial-Failure Reporting:** Eliminated silent partial success in `/api/studio/jobs`, `/api/studio/generate`, and `/api/generate-video` when TTS narration, music, or SFX fails—surfacing `missingComponents` and `warnings` end-to-end in HTTP headers, job status JSON, and Studio/Extend UI badges and screen-reader announcements.
4. **Timeline, Extend/Append, A2V/V2A, Multilingual Captions & Accessibility:** Fixed `captureLastVideoFrameElement` to await a real `seeked` event at the retained timeline end instead of `setTimeout(600)`, preserved user audio clips across Extend/Append while clearing stale clips/blob URLs on fresh uploads, enforced non-overlapping video segment invariants on Split/Delete/Duplicate, handled silent videos cleanly in Video-to-Audio, allowed bilingual Indic + English loanword transcripts in `captionScriptMismatch`, and restored keyboard/TalkBack focus to opener controls when modal `<dialog>` elements close.

---

## 2. System Architecture Overview

| Layer | Key Modules | Responsibilities |
|---|---|---|
| **Accessible SPA Shell & Editor** | `index.html`, `web/styles.css`, `web/app.js` | Hash router (`#/home`, `#/studio`, `#/library`, `#/settings`, `#/editor`), TalkBack/ARIA live announcements, +/- time steppers, modal dialogs, WebAudio mixing graph, preview loop, undo/redo snapshots. |
| **Pure Core & Media Engines** | `web/core.js`, `web/captions.js`, `web/muxer.js`, `web/merge.js`, `web/studio.js` | Retained timeline math (`ranges`, `splitAt`, `deleteRange`, `speedRanges`), speech VAD (`computeVoiceCurve`, `voiceActiveAt`, `duckedGain`), Indic-safe caption wrapping & SRT/VTT remapping, moov-first fMP4 muxer (`WCMuxer`), browser MP4 demuxer/remuxer (`VoiceCutMerge`), and `renderAudioVisualizerVideo`. |
| **On-Device DSP & Neural Audio** | `web/nr.js`, `web/nr-neural.js`, `web/vendor/rnnoise.js` | Spectral subtraction/notch NR-1, RNNoise WASM recurrent neural network NR-2 with buried-voice rescue and voiced presence lift, chunked 30-minute processing. |
| **Client Persistence** | `web/storage.js`, `web/config.js` | IndexedDB multi-project blob + metadata storage (`VoiceCutDB`), legacy migration, runtime backend configuration. |
| **AI & FFmpeg Backend** | `server/server.js`, `server/studio-pipeline.js`, `server/providers.js` | Auth & per-IP quota middleware, 15-minute temp-file Reaper & request deadlines, multi-provider STT/TTS/Video/Image/Music/SFX adapters, multi-scene Studio orchestrator with scene checkpointing and FFmpeg sidechain audio mastering. |
| **Mobile Wrapper** | `flutter_app/lib/main.dart`, `AndroidManifest.xml` | Android `InAppWebView` shell, origin-locked camera/mic permissions, chunked native file save/share bridge, opt-in notifications. |

---

## 3. Complete Bug Inventory Table

| ID | Severity | Area | File(s) | Summary of Defect | Status |
|---|---|---|---|---|---|
| **BUG-01** | Critical | Auto-Ducking | `web/core.js` | `duckedGain` multiplied music volume by `(1 + level)` (up to `1.8x`) during silence, boosting music above user volume and causing clipping/pumping. | **Fixed** |
| **BUG-02** | Critical | Auto-Ducking VAD | `web/core.js` | `computeVoiceCurve` used `max * 0.04` with `1e-7` floor (`-70 dBFS`) and no frequency/ZCR filtering: faint room hiss triggered 100% speech ducking, while a single loud clap blinded speech detection. | **Fixed** |
| **BUG-03** | High | Auto-Ducking (VO Clips) | `web/app.js` | Voice-over clips had no precomputed speech curves (`clipVoiceCurves`), causing music to stay ducked across multi-second silent pauses inside a VO clip. | **Fixed** |
| **BUG-04** | High | Auto-Ducking (Live Tap) | `web/app.js` | `tapSpeaking` adapted `tap.floor` upward (`e * 0.002`) even during sustained speech, creeping up and un-ducking music mid-sentence, and lacked an absolute speech energy floor. | **Fixed** |
| **BUG-05** | High | Export Ducking Parity | `web/app.js` | `doExportWebCodecs` and `doExport` started real-time rendering before awaiting `ensureVoiceCurve()` and `ensureClipVoiceCurve()`, causing initial export seconds to miss offline speech curves. | **Fixed** |
| **BUG-06** | High | Export Fallback | `web/app.js` | `doExportWebCodecs` encoder error callbacks called `cancelExport()` (`exportCancelled = true`), causing `doExport` to treat encoder crashes as user cancellation and skip the `MediaRecorder` fallback. | **Fixed** |
| **BUG-07** | Medium | Export Error Reporting | `web/app.js` | `MediaRecorder.onerror` set `exportCancelled = true`, displaying `"Export cancelled"` instead of `"Export failed: ..."` when runtime recording failed. | **Fixed** |
| **BUG-08** | Medium | Audio Mastering / Peak Safety | `web/app.js`, `web/studio.js` | Multi-track summing (100% original + 100% VO + 100% SFX + music) in `doExportWebCodecs`, `doExport`, and `renderAudioVisualizerVideo` had no peak protection above `0 dBFS`. | **Fixed** |
| **BUG-09** | High | AI Studio Pipeline | `server/studio-pipeline.js`, `server/server.js`, `web/app.js` | When TTS narration, AI music, or SFX failed during Studio or `/api/generate-video`, errors were silently swallowed and UI reported full `"Completed"` success despite missing audio layers. | **Fixed** |
| **BUG-10** | High | Project Lifecycle / Clips | `web/app.js` | `loadVideoFile` did not clear `project.clips` on fresh video import (leaking previous video's music/VO tracks), yet clearing unconditionally would break Extend/Append without `{ preserveClips: true }`. | **Fixed** |
| **BUG-11** | High | Timeline Invariants | `web/app.js` | `splitVideo()` bypassed `VoiceCutCore.splitAt`, `deleteClip()` allowed deleting the last video segment, and `btnDuplicateSegment` pushed overlapping `[seg.start, seg.end]` video segments and shared mutable clip `url`/`trackIndex`. | **Fixed** |
| **BUG-12** | Medium | Undo/Redo & Memory | `web/app.js` | `restoreSnapshot` left `clip.url` empty if revoked, and `openProjectById`/`resetProjectState`/`loadVideoFile` leaked session `blob:` URLs across project switches/deletes. | **Fixed** |
| **BUG-13** | High | Extend Video | `web/app.js` | `captureLastVideoFrameElement` used a blind `setTimeout(done, 600)` at `video.duration - 0.08` (ignoring trims/cuts and racing slow seeks) and did not await frame readiness. | **Fixed** |
| **BUG-14** | Medium | Audio-to-Video (`studio.js`) | `web/studio.js`, `web/app.js` | `renderAudioVisualizerVideo` lacked `isCancelled` support, omitted waveform bars in its `MediaRecorder` fallback, and did not cleanly fall back to `MediaRecorder` if `VideoEncoder.output`/`error` threw mid-loop. | **Fixed** |
| **BUG-15** | Medium | Video-to-Audio | `web/app.js` | `extractAudioFromVideoBlob` threw raw browser `EncodingError: Unable to decode audio data` when given a valid video without an audio stream. | **Fixed** |
| **BUG-16** | Medium | Multilingual Captions | `web/core.js` | `captionScriptMismatch` flagged valid bilingual Telugu/Hindi transcripts containing English brand/tech words as `"latin"` mismatches whenever English letters outnumbered Indic aksharas. | **Fixed** |
| **BUG-17** | Medium | AI Concurrency & Cancel | `web/app.js` | `requestServerJson` lacked external `AbortSignal` support, and Studio/Editor creative actions (`runAudioToVideoFlow`, `runGenerateImageFlow`, `runExtendVideoFlow`, `appendAnotherVideoClip`, `runAiVoiceoverInEditor`, `runAiMusicInEditor`, `runAiSfxInEditor`) lacked re-entrancy guards and button disable/restore `finally` blocks. | **Fixed** |
| **BUG-18** | Low | AI Image Validation | `web/app.js` | `fetchAiImageElement` did not verify `blob.type.startsWith('image/')` on fallback responses before attempting image decode. | **Fixed** |
| **BUG-19** | Medium | Accessibility (Dialogs) | `web/app.js` | Closing modal `<dialog>` elements (`#helpDialog`, `#confirmDialog`, `#recordDialog`, `#videoRecordDialog`, `#aiProcessingDialog`) did not reliably restore keyboard/screen-reader focus to the triggering control. | **Fixed** |
| **BUG-20** | Low | Accessibility (Timeline ARIA) | `web/app.js` | Timeline clip Mute/Unmute button `aria-label` remained hardcoded as `"Mute <name>, button"` even when the clip was already muted (`Unmute`). | **Fixed** |
| **BUG-21** | Low | Dead UI Hook Cleanup | `web/app.js` | `runAudioToVideoFlow` referenced removed `#a2vCleanNoise` checkbox; cleaned up to match the pure lossless Audio-to-Video UI contract. | **Fixed** |
| **BUG-22** | Low | Version Metadata Drift | `index.html`, `package.json` | Settings About card still displayed `Version 2.10.0` while package version was `2.41.0`; synchronized to `2.42.0`. | **Fixed** |

---

## 4. Detailed Root-Cause Analysis per Bug

### BUG-01 through BUG-05: Auto-Ducking Gain, Speech VAD, VO Curves & Export Parity
- **Root Cause:**
  1. `VoiceCutCore.duckedGain(clipVolume, duckingLevel, voiceActive, duckingEnabled)` returned `vol * (1 + level)` when `voiceActive === false`. For a music track at `100%` volume with `50%` ducking, music played at **`150%` gain (`+3.5 dB`)** in silence, clipping loud mixes and violating user volume settings.
  2. `computeVoiceCurve` computed raw unfiltered frame energy with threshold `Math.max(1e-7, peak * 0.04)`. On a quiet recording containing only `-60 dBFS` room hiss (`energy ~ 1e-6 > 1e-7`), every frame exceeded `peak * 0.04`, causing music to duck permanently even with zero speech. Conversely, a single `0 dBFS` mic pop (`peak = 1.0`) set `floor = 0.04` (`-14 dBFS`), causing normal `-20 dBFS` speech to be missed completely.
  3. `syncAudioPlayback` only checked `voiceCurve` for the main video and treated any playing `voiceover` clip as `voiceActive = true` for its entire `[startTime, end]` span, never un-ducking during multi-second pauses inside a narration track.
  4. `tapSpeaking` updated `tap.floor = tap.floor * 0.998 + e * 0.002` even while `tap.loud === true`, allowing `tap.floor` to drift up during long monologues.
  5. `doExportWebCodecs` and `doExport` began real-time playback before `ensureVoiceCurve()` and `ensureClipVoiceCurve()` resolved.
- **Fix:**
  - `duckedGain` now returns `vol * (1 - level)` when `voiceActive` and `vol` otherwise—never exceeding user volume.
  - `computeVoiceCurve` applies a first-order 100 Hz high-pass filter, computes zero-crossing rate in Hz (`55 Hz .. min(3600, 0.44 * sr/stride)`), uses `p20 * 4.5` and `p90 * 0.025` percentiles (immune to single-frame spikes) bounded below by `MIN_SPEECH_ENERGY = 1.6e-5` (`~ -48 dBFS`), rejects isolated `<100ms` transient clicks, and bridges `<= 200ms` inter-word dips.
  - Added `clipVoiceCurves` (`Map`) + `ensureClipVoiceCurve(clip)` for VO clips and pre-warmed both video and clip curves at the start of `doExportWebCodecs` and `doExport`.
  - Updated `tapSpeaking` to adapt `tap.floor` upward only when `!tap.loud` (clamped to `[2e-6, 5e-4]`) with `MIN_SPEECH_E = 1.6e-5`.

### BUG-06, BUG-07 & BUG-08: Export Failover, Error Reporting & Anti-Clipping
- **Root Cause:** In `doExportWebCodecs`, `VideoEncoder` and `AudioEncoder` `error` callbacks invoked `cancelExport()`, which set `exportCancelled = true` and resolved `donePromise` without rejecting. `doExport`'s `catch` saw `exportCancelled === true` and aborted instead of falling back to `MediaRecorder`. Similarly, `MediaRecorder.onerror` set `exportCancelled = true`, masking encoder failures as cancellations. Neither export path had a ceiling clamp when summing multiple `100%` tracks.
- **Fix:** Parameterized `finishPump(err)` and `exportCleanup(err)` to reject `donePromise` on encoder/muxer errors while leaving `exportCancelled = false`, enabling seamless fallback to `MediaRecorder`. Added `recorderFailedMsg` in `doExport` to report real `MediaRecorder` errors accurately. Added a transparent per-block peak limiter (`blockPeak > 0.99 -> 0.98 / blockPeak`) in `doExportWebCodecs` and a `-0.5 dB` threshold / `20:1` ratio `DynamicsCompressorNode` on `wireExportAudio` for `MediaRecorder` exports.

### BUG-09: Silent Partial Failure in AI Studio Pipeline
- **Root Cause:** Both `server/studio-pipeline.js` (`executeStudioJob`) and `server/server.js` (`/api/generate-video`) caught TTS, music, and SFX provider errors so video generation could still finish, but discarded the failure state. Clients displayed `"Completed"` with full Voice/Music/SFX plan badges even when narration or music failed completely.
- **Fix:** Added `job.missingComponents` and `job.warnings` in `studio-pipeline.js`, exposed `X-Missing-Components` and `X-Generation-Warnings` headers (plus `CORS` `Access-Control-Expose-Headers`) on `/api/studio/generate` and `/api/generate-video`, included `missingComponents`/`warnings` in `/api/studio/jobs/:id`, and updated `startStudioVideoGeneration` and `runExtendVideoFlow` in `web/app.js` to show `"Completed with Warnings"`, accurate summary badges, and explicit user/screen-reader notices.

### BUG-10, BUG-11, BUG-12 & BUG-13: Timeline Invariants, Blob Lifecycle & Extend/Append
- **Root Cause:** `loadVideoFile` left `project.clips` intact on fresh uploads (leaking old tracks into new projects), whereas `runExtendVideoFlow` and `appendAnotherVideoClip` needed `loadVideoFile` to keep existing tracks. `splitVideo()` mutated segments manually instead of calling `VoiceCutCore.splitAt`; `deleteClip()` could delete the sole remaining video segment; `btnDuplicateSegment` pushed identical `[seg.start, seg.end]` ranges; and `captureLastVideoFrameElement` used `setTimeout(done, 600)` at `video.duration - 0.08`.
- **Fix:** Added `{ preserveClips }` option to `loadVideoFile` (default `false` clears `project.clips` and revokes old `blob:` URLs; `true` preserves user audio clips and rebinds audio nodes/VO curves). Updated `splitVideo()`, `deleteClip()`, and `btnDuplicateSegment` to preserve strict non-overlapping segment invariants. Replaced `captureLastVideoFrameElement`'s `600ms` timeout with awaited `seekTo` at `ranges.at(-1).end - 0.08` and restored `prevTime`.

### BUG-14 through BUG-22: A2V, V2A, Multilingual Captions, Concurrency & Accessibility
- **Root Cause & Fix:**
  - `web/studio.js`: Added `isCancelled` checks, `> 0.99` audio peak protection, `encoderError` capture + `finally` frame/encoder cleanup + `MediaRecorder` fallback, and live waveform slice calculation in `MediaRecorder` mode.
  - `extractAudioFromVideoBlob`: Caught `decodeAudioData` failures, probed `measureBlobSize(videoFile)`, and surfaced `"This video has no audio track to extract."` for video-only files.
  - `captionScriptMismatch` (`web/core.js`): Added `countScriptChars` so transcripts containing `>= 2` characters of the requested non-Latin script alongside English loanwords pass cleanly while pure wrong-script outputs are still flagged.
  - `requestServerJson` & creative flows (`web/app.js`): Added `AbortSignal` support, `creativeBusy` re-entrancy guards, `image/*` MIME checks, and `finally` button restoration.
  - Accessibility (`web/app.js`, `index.html`, `package.json`): Added `showDialogAccessible` + `wireAccessibleDialogClose` to restore focus to the opener element when any modal dialog closes, dynamic `Mute`/`Unmute` `aria-label` updates on timeline clips, and synchronized version `2.42.0`.

---

## 5. Exact Files and Functions Modified

- `web/core.js`:
  - `computeVoiceCurve(samples, sampleRate)`
  - `duckedGain(clipVolume, duckingLevel, voiceActive, duckingEnabled)`
  - `countScriptChars(text)` & `captionScriptMismatch(cues, language)`
- `web/studio.js`:
  - `renderAudioVisualizerVideo(options)`
- `web/app.js`:
  - `renderTimeline()` (dynamic `Mute`/`Unmute` `aria-label`)
  - `loadVideoFile(file, onLoaded, options)` (`preserveClips`, `blob:` revocation, VO curve hydration)
  - `openProjectById(targetId)`, `resetProjectState()`, `restoreSnapshot(snap)` (`blob:` lifecycle & hydration)
  - `clipVoiceCurves`, `ensureClipVoiceCurve(clip)`, `tapSpeaking(tap, dbFloor)`, `syncAudioPlayback()`
  - `splitVideo()`, `deleteClip(id)`, `btnDuplicateSegment` handler
  - `wireExportAudio(destNode)`, `doExportWebCodecs()`, `doExport(exportAttempt)`
  - `requestServerJson(endpoint, payload, options)`, `fetchAiImageElement(...)`, `synthesizeNarrationBuffer(...)`
  - `runAudioToVideoFlow()`, `extractAudioFromVideoBlob(...)`, `startStudioVideoGeneration(...)`
  - `buildGeneratedClip(...)`, `captureLastVideoFrameElement()`, `runExtendVideoFlow()`, `appendAnotherVideoClip(...)`
  - `runGenerateImageFlow()`, `runAiVoiceoverInEditor()`, `runAiMusicInEditor()`, `runAiSfxInEditor()`
  - `showDialogAccessible(dialog)` & `wireAccessibleDialogClose(dialog)`
- `server/studio-pipeline.js`:
  - `createStudioJob(...)` & `executeStudioJob(...)` (`missingComponents` & `warnings` tracking)
- `server/server.js`:
  - CORS `Access-Control-Expose-Headers`, `GET /api/studio/jobs/:id`, `POST /api/studio/generate`, `POST /api/generate-video`
- `index.html` & `package.json`:
  - Synchronized version `2.42.0` and updated About summary.
- `tests/smart-audio.test.js`, `tests/core.test.js`, `tests/editor-ui.test.js`, `server/studio-pipeline.test.js`, `tests/browser.cjs`:
  - Updated assertions for the non-boosting `duckedGain` contract and added comprehensive unit, server, and Playwright E2E regression tests.

---

## 6. Deep Dive: Auto-Ducking Architecture & Verification

### Signal Flow & Mathematical Contract
1. **Gain Contract (`VoiceCutCore.duckedGain`):**
   - Let $V = \text{clamp}(\text{clipVolume}, 0, 100) / 100$ and $D = \text{clamp}(\text{duckingLevel}, 0, 95) / 100$.
   - When `duckingEnabled === false` or `voiceActive === false`: $\text{gain} = V$ (strictly $\le V$, zero artificial boost).
   - When `duckingEnabled === true` and `voiceActive === true`: $\text{gain} = V \cdot (1 - D)$.
2. **Offline Speech Curve (`VoiceCutCore.computeVoiceCurve` at 10 Hz / 100 ms frames):**
   - **100 Hz First-Order High-Pass Filter:** $y[n] = \alpha (y[n-1] + x[n] - x[n-1])$ removes DC offset, mic handling thumps, and HVAC/fan sub-bass rumble.
   - **Zero-Crossing Speech-Band Gate:** Effective frame ZCR in Hz must fall within $[55\text{ Hz}, \min(3600\text{ Hz}, 0.44 \cdot f_{\text{eff}})]$, rejecting pure sub-bass and ultrasonic/white-noise hiss.
   - **Percentile + Absolute Energy Floor:** $\text{floor} = \max(1.6 \times 10^{-5}, 4.5 \cdot P_{20}, 0.025 \cdot P_{90})$, ensuring quiet room hiss (`< -48 dBFS`) never false-triggers while a single `0 dBFS` transient pop cannot blind normal speech.
   - **Debounce & Hangover:** Single-frame (`< 100 ms`) isolated spikes are zeroed; `300 ms` trailing hangover and `<= 200 ms` syllable bridging prevent mid-word pumping.
3. **Multi-Source Speech Detection & Smooth Envelope:**
   - Speech is active if **either** the unmuted original video audio is inside a retained segment and `voiceActiveAt(voiceCurve, video.currentTime)` (falling back to `liveVoiceSpeaking()` while decoding) **or** any unmuted `voiceover` clip is at timeline offset `off` where `voiceActiveAt(clipCurve, clip.trimStart + off)` is true.
   - `duckingSilenceWait` (`0s`, `0.5s`, `1s`, `2s`, `3s`) holds ducking across brief conversational pauses before ramping music back up smoothly (`setTargetAtTime` $\tau = 0.08\text{ s}$ attack, $\tau = 0.25\text{ s}$ release).
4. **End-to-End Spectral Verification:**
   - Verified in `tests/browser.cjs` using Goertzel 1000 Hz spectral energy analysis on an actual exported MP4 (`speech-then-silence.mp4` + `1000 Hz` music bed at 70% ducking): 1 kHz music amplitude during silence (`0.0410`) measured **`3.33x` (`+10.5 dB`) higher** than during the ducked speech window (`0.0123`), with peak sample `0.1657` (`<= 1.0`, zero clipping).

---

## 7. Deep Dive: Export, Merge, Audio-to-Video, Video-to-Audio & AI Studio Pipelines

- **Export Pipeline (`doExportWebCodecs` & `doExport`):**
  - Pre-warms speech curves before starting the export clock.
  - Encodes Constrained Baseline H.264 (`avc1.42E01E` / `avc1.42E028`) + AAC/Opus into moov-first fragmented MP4 (`WCMuxer` + `patchMoovDurations`) with content-derived audio block timestamps (`VoiceCutCore.audioBlockTimestamp`).
  - Automatically falls back to `MediaRecorder` if WebCodecs is unsupported or encounters a hardware/driver encoder error mid-stream, while respecting explicit user cancellation immediately.
- **Seamless MP4 Merge & Extend (`VoiceCutMerge.mergeMp4Files`, `runExtendVideoFlow`, `appendAnotherVideoClip`):**
  - Normalizes mixed resolutions, frame rates, sample rates, channel counts, and rotation matrices (`tkhd`/`mvhd`) with `0.11–0.15 dB` boundary RMS flatness.
  - `captureLastVideoFrameElement` seeks deterministically to the last retained segment's end frame and restores the playhead, while `{ preserveClips: true }` keeps existing timeline music/VO/SFX tracks intact.
- **Audio-to-Video & Video-to-Audio:**
  - `renderAudioVisualizerVideo` renders aspect-accurate (`16:9`, `9:16`, `1:1`, `4:5`, `21:9`) animated sound bars with untouched audio fidelity, peak safety, cancellation support, and `MediaRecorder` fallback.
  - `extractAudioFromVideoBlob` writes bit-accurate PCM WAV from any video with audio and gives a clear plain-language notice on video-only files.
- **AI Video Creation Studio (`/api/studio/jobs`):**
  - Supports multi-scene planning (`6s–180s`), scene-level checkpoint caching (`resumeJobId`), single-scene regeneration (`regenerateSceneIndex`), resilient client-side multi-scene fallback if `/api/studio/jobs` returns `404`, FFmpeg `sidechaincompress` stem mastering, and explicit `missingComponents` warning propagation.

---

## 8. Test Suite Additions & Verification Matrix

| Suite / Command | Result | Coverage Highlights |
|---|---|---|
| `node --check` (`web/*.js`, `server/*.js`, `scripts/*`) | **PASS (0 errors)** | Syntax validation across every client, server, and build script. |
| `npm test` (`tests/*.test.js`) | **149 / 149 PASS** | Core timeline math, `splitAt`/`deleteRange`, `computeVoiceCurve` hiss/rumble/whine/clap immunity, non-boosting `duckedGain`, bilingual `captionScriptMismatch`, NR-1 & RNNoise WASM NR-2, fMP4 muxer soak tests, UI/ARIA contracts, Android manifest/WebView security. |
| `npm --prefix server test` (`server/*.test.js`) | **35 / 35 PASS** | Auth/CORS/quotas, 15-min deadline cleanup, OpenAI/Groq/Deepgram/AssemblyAI/ElevenLabs/Cloudflare/HF/Pollinations/Edge-TTS adapters, FFmpeg silence/reverse/enhance, multi-scene Studio stitching, checkpoint resume, single-scene regeneration, and `X-Missing-Components` partial-failure reporting. |
| `npm run build` | **PASS** | Generates clean public-only `dist/` bundle; verified free of server code or secrets. |
| `node scripts/export-audio-check.cjs` | **PASS** | Real-time Chromium MP4 & WebM exports verified with `ffprobe`/FFT: untouched MP4 flatness `0.13 dB`, cut MP4 `0.12 dB`, untouched WebM `0.18 dB`, cut WebM `0.14 dB`, MP4 + music mix `0.07 dB`. |
| `npm run test:browser` (`tests/browser.cjs`) | **PASS (0 errors)** | Full headless Chromium Playwright E2E suite including routing, library, mic/camera capture, neural cleanup, captions/SRT/VTT/burn-in, crop/rotate/freeze/shape exports, lossless & rotated MP4 merges, Studio E2E + 404 fallback + partial-failure warning UI, dialog focus restoration, silent-video V2A, A2V conversion, Append clip preservation, and Goertzel-verified auto-ducking MP4 export. |

---

## 9. Accessibility, Security & Performance Checklist

- **Accessibility:**
  - All views, panels, tracks, and clip controls expose descriptive `aria-label`s (including dynamic `Mute`/`Unmute` state).
  - Polite (`#aria-live-polite`) and assertive (`#aria-live-assertive`) live regions announce state transitions, errors, and partial-generation notices clearly.
  - All 5 modal `<dialog>` elements restore focus to their opener control on close (`showDialogAccessible` / `wireAccessibleDialogClose`).
  - All 14 numeric/time/select controls provide keyboard- and TalkBack-friendly `−`/`+` steppers.
- **Security & Privacy:**
  - Zero API keys or secrets in frontend code, `dist/`, or Git history; backend keys read strictly from `process.env` and error payloads sanitized before returning to clients.
  - Untrusted file, clip, and project names escaped via `escapeHTML` before DOM insertion (verified against `<img src=x onerror=...>` XSS payloads in E2E).
  - Server enforces bearer auth (or per-IP rate quotas in `PUBLIC_MODE`), explicit `X-Upload-Consent: yes` on cloud routes, 100 MB / 10-minute input bounds, and immediate + 15-minute `fs.rmSync` cleanup.
  - Android `InAppWebView` restricts camera/microphone grants strictly to the trusted VoiceCut HTTPS origin.
- **Memory & Performance:**
  - Session `blob:` object URLs revoked on fresh video load, project switch, project delete, Studio regeneration, and recording preview cleanup.
  - Long on-device audio cleanup (`> 10 min` up to `30 min`) executes in bounded chunks cut at quiet points (`chooseCutPoint`).

---

## 10. Residual Risks & Operational Recommendations

1. **Live Third-Party Provider Quotas:** Automated suites deterministically mock external cloud APIs (Groq, Deepgram, AssemblyAI, OpenAI, ElevenLabs, Cloudflare Workers AI, Hugging Face ZeroGPU, Pollinations). When deploying `server/`, configure at least one primary and fallback provider key and run a 10-second smoke test against `/health` and `/capabilities`.
2. **Browser Background-Tab Throttling During Real-Time Export:** Because HTMLMediaElement-driven WebAudio capture runs on real-time media playback, backgrounding the browser tab pauses/cancels export by design (`visibilitychange` guard) rather than producing a desynchronized or silent file; users are announced to keep the tab visible until export completes.
3. **Physical TalkBack / VoiceOver Device Sign-Off:** Automated ARIA, focus-order, keyboard, and headless Chromium checks all pass; periodic human verification with Android TalkBack on a physical handset remains recommended prior to Play Store APK/AAB releases.
