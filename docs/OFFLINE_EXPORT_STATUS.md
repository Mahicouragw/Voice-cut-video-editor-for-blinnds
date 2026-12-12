# Offline audio export: experimental foundation

The editor **does not yet use** `web/offline-project-audio.js` or
`web/offline-audio.js` to export. Current MP4 and WebM editor export still
captures a live playback graph, so a passing offline test does not establish
that TalkBack, audio focus, backgrounding, or screen lock is fixed.

The experimental project adapter decodes mono/stereo input to a common sample
rate and maps kept ranges, basic gains, trims, fades and music auto-fade onto
sample-clock mixer blocks. It rejects several known unsupported operations
instead of silently removing them. It is not a complete audit of every project
setting and must not be wired to the editor as a fallback without one.

## Blocking issue: container time versus decoded PCM time

`OfflineAudioContext.decodeAudioData` can discard a source track's container
start offset. For example, an MP4 with audio beginning near one second can
produce decoded PCM containing that audio at sample zero. Treating decoded
PCM sample zero as the video timeline's zero would move speech nearly one
second early. `tests/offline-project-audio.browser.cjs` reproduces this with
an actual offset MP4 and checks that an unverified source is rejected. The
adapter requires explicit `sourceTimelineAlignmentVerified: true` after a
caller independently verifies **every** decoded source; it does not perform
that verification itself. Correct handling must parse and map container edit
lists, track start timestamps, encoder delay and padding for each supported
format and browser decoder. The current MP4 demuxer is not a general solution
for all containers and edit lists.

## Before integrating

- Provide format-specific timestamp mapping and tests with delayed tracks,
  encoder priming, nonzero and complex edit lists, variable timestamps and
  both old and new projects; verify MP4 and WebM inputs and outputs. Replace
  the manually asserted alignment guard with per-source verified mappings.
- Preserve speed edits, freezes, enhanced original audio, noise processing,
  ducking, normalization and any other project effects, or explicitly refuse
  export rather than render a different project. Compare preview and export.
- Implement bounded streaming decode and encode, video frame rendering, muxing,
  progress, cancellation, lifecycle recovery and explicit failure handling.
  Present size checks are conservative estimates before decoding and checks
  after decoding, **not** a hard peak-memory bound for a malicious or
  inaccurate-duration input. They cannot prevent the decoder allocating memory
  before its output can be checked.
- Repeatedly inspect encoded output; test actual Android devices with TalkBack,
  audio focus interruptions, backgrounding and screen lock. A foreground
  service and wake lock do not guarantee WebView execution while hidden.

The browser regression currently decodes synthetic MP4/M4A sources offline,
constructs a cut/multitrack project, renders it in two different block sizes,
encodes AAC externally and measures duration, gain, fades and extension. It
does not test the editor's export integration or physical Android.
