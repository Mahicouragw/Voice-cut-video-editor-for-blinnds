# Audio engine audit and remaining work

This is a partial engineering audit, not a claim that all device-specific
fluctuation, speech separation or background-execution issues are resolved.

## Confirmed defects addressed here

* Applying cleanup to original video audio created a separate processed clip
  at 100% and muted the video element as a routing guard. The original track's
  volume and mute controls then controlled only that muted video element. In a
  real Chromium export, a 20% setting measured -29.09 dB before cleanup but
  -15.07 dB afterwards when 100% original balance was chosen. The processed
  clip now follows the original volume, mute and fades. Reopening older
  processed projects preserves the clip's previously audible gain until the
  original volume is changed. The editor displays that effective legacy gain.
  Original source muting remains separate to prevent double playback.
* On-device cleanup of recordings longer than ten minutes mutated its decoded
  input buffer while independently processing chunks. Thus the before/after
  comparison and residual-original balance could use already processed input.
  Chunk joins were hard boundaries with separately initialized neural or
  spectral state and fractional-time rounding could leave an unprocessed
  sample. Chunk assembly now preserves input, uses integer boundaries,
  overlapping processor context and linear crossfades. It cannot recover
  syllables a denoiser suppresses within a chunk or guarantee no artifacts.
* For videos with cuts, the cleanup comparison's processed player was built
  before the noise/voice balance was applied. It is now made from the final
  balanced retained audio, matching what will be applied.
* Previously, any project with more than one kept video range bypassed the
  independent mixer. It now handles supported normal-speed cuts: PCM ranges
  are assembled on a sample clock and the picture clock is re-anchored at each
  cut. This removes the live playback graph from audio capture **for that
  supported subset**, not for all projects. See OFFLINE_EXPORT_STATUS.md.

## Still unconfirmed or unsupported

The reported recurring normalization-off issue on a physical Android device
has not been reproduced or diagnosed. Existing WebM export, noise-reduction
effects, enhanced tracks, ducking, speed/freeze edits and unsupported input
codecs still use the live recording path and can be affected by audio focus,
AudioContext lifecycle or device throttling. Long cleanup now needs a separate
full-length output buffer in addition to the original; on memory-constrained
phones this may fail, and the 30-minute UI limit is not a peak-memory promise.
There is no integrated per-track Grand Hall reverb or foreground-speaker
separation. RNNoise and spectral denoising are not speaker separation: other
voices, especially overlapping speech, may remain, and aggressive levels can
alter or remove quiet syllables. Do not imply otherwise to users.

Microphone capture currently requests browser defaults first (`audio: true`),
so browser/OS echo cancellation, noise suppression or automatic gain control
may be active depending on the device. This is a hypothesis for input-level
variation, not a demonstrated cause of the user's export issue. A future
recording design should report actual applied track settings and provide safe,
accessible processing choices, with device tests for feedback and TalkBack.

Track percentages are linear amplitude: 5%=0.05 (-26.02 dB), 20%=0.20
(-13.98 dB), 50%=0.50 (-6.02 dB), 100%=1 (0 dB). Summed tracks and the
optional fixed 1.5x export boost can clip; that boost is not normalization.
WebM and fallback paths are not independent of browser audio focus. Picture
capture is still playback-driven, and a wake lock/foreground service cannot
promise completion while a WebView is frozen in the background. Synthetic
Chromium progress clicks and suspended contexts are not physical TalkBack or
Android background/lock-screen tests.

## Follow-up: common overlay formats

The earlier independent MP4 path required every audio source, including music
and sound effects, to be AAC in a checked MP4/M4A container. An ordinary MP3
or WAVE overlay therefore caused an otherwise supported cut project to use
live capture. This is a verified eligibility limitation, not proof of the
physical device's fluctuation cause. The independent path now admits a narrow
checked MP3/WAVE overlay subset; the video source still requires strict MP4
timing inspection. Tests compare preview and exported music levels after cuts,
add a WAVE sound effect, reopen and repeat while requesting progress with a
suspended output AudioContext. Other codecs, WAVE encodings, effects and
unsupported timelines still fall back. Actual Android/TalkBack verification
is essential before claiming the reported issue is fixed.
