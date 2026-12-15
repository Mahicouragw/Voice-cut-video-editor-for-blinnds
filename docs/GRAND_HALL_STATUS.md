# Grand Hall development status

Grand Hall is **not available in the editor**. The signal-processing experiment in `tests/experimental/grand-hall.js` is not loaded or shipped by the web build. It must not be presented as a completed feature.

The experiment creates a repeatable stereo impulse response and a Web Audio dry/wet, pre-delay and high-pass graph. Unit tests check settings, repeatability, width and decay. `tests/grand-hall-prototype.browser.cjs` checks actual OfflineAudioContext bypass, dry/wet, pre-delay and stereo tails in Chromium. These tests do not demonstrate that it sounds like a satisfactory hall for real speech, that it is efficient enough on a phone, or that any editor or export path uses it.

Before exposing a control:

- Decide and test reverb behavior at seek, cut, clip end, audio replacement, freeze, extension and project end; do not bring deleted speech back through an effect tail. Implement the same timeline behavior in preview and both export methods.
- Add independently saved, accessible settings for original audio and each applicable voice-over; deal explicitly with processed/enhanced original audio, mute, fades, volume, noise reduction, selection, undo and project reopen. Never modify the source recording.
- Integrate with the independent MP4 mixer without silently falling back to the live audio graph merely because reverb is enabled. Handle memory, cancellation and convolution CPU on long projects and constrained devices. Also support the existing live-capture fallback without doubling routes or leaking nodes.
- Compare rendered speech and objective signals across preview and export, including repeated exports and reopen, and check gain/clipping. Test real Android WebView and TalkBack. The dry and wet signals can sum above full scale; no automatic loudness or clipping guarantee is implied by the prototype.
