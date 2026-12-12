# Independent audio in MP4 export

The direct MP4 exporter now attempts sample-clock audio mixing for a limited
subset of projects. It decodes supported AAC-in-MP4/M4A tracks using WebCodecs,
reads their MP4 edit lists, maps raw decoded samples to the container timeline,
resamples when needed, and mixes configured track gain, mute, fades, positioning
and music auto-fade. Encoding uses the resulting sample clock, not live project
playback or the Android output audio device. This does not disable TalkBack or
its announcements. The video picture still uses the existing playback-driven
renderer, with a check that fails export rather than saving if its clock gets
significantly out of sync.

## Scope and fallback

The independent path is currently restricted to direct MP4 output, one kept
video range (trimming is supported), normal speed, no freezes, no ducking,
normalization, enhanced audio or noise-reduction effects, and source audio in
the supported non-fragmented AAC-in-MP4/M4A subset. It supports the optional
held-picture audio extension for these projects. Unsupported source formats,
containers, effects, multiple ranges, or limits fall back to the existing live
recording path, which still has the reported audio-focus risks. The user is
informed when the live path is used. No setting is intentionally discarded to
force independent mixing. WebM output still uses live recording.

Source bytes and decoded PCM are each capped at 192 MiB, but these are estimates
and post-decode checks, **not** a hard peak-memory bound: decoding/resampling
can allocate additional buffers before their sizes can be checked. Large
projects therefore need a streaming implementation and device testing.

The MP4 edit-list reader is intentionally narrow: one media edit with an
optional leading empty edit and unit rate, exactly one audio track, and no
fragmented MP4. Unsupported edits are rejected. The decoder checks sample
bounds, AAC codec support, timestamp continuity, decoded-block coverage and
format before using a source. The underlying general demuxer is not a full
validator of arbitrary files; further container hardening is still needed.
`decodeAudioData` itself is not treated as proof of timeline alignment.

## Tests and remaining validation

Browser tests export real encoded files through the editor. They repeat
multitrack gain and fluctuation checks while programmatically suspending the
output AudioContext and repeatedly requesting progress; test extension OFF and
ON; and check a source MP4 with a delayed original audio track. Separate tests
continue exercising the live-capture hold/recovery and failure paths. These are
synthetic Chromium tests, not actual TalkBack or Android audio focus.

Actual Android devices must still be tested repeatedly with TalkBack, different
source formats and real user projects, including background and screen lock.
A foreground service and wake lock do not guarantee WebView execution while
hidden; currently the picture renderer is playback-driven, so background
completion is not guaranteed. Do not represent the full reported issue as
resolved solely on the strength of these tests.
