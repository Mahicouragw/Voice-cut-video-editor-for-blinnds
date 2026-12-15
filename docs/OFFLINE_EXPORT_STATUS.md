# Independent audio in MP4 export

The direct MP4 exporter now attempts sample-clock audio mixing for a limited
subset of projects. It decodes supported AAC-in-MP4/M4A tracks using WebCodecs,
reads their MP4 edit lists, maps raw decoded samples to the container timeline,
and also decodes strictly checked MP3 and uncompressed WAVE overlays. It
resamples when needed, and mixes configured track gain, mute, fades, positioning
and music auto-fade. Encoding uses the resulting sample clock, not live project
playback or the Android output audio device. This does not disable TalkBack or
its announcements. The video picture still uses the existing playback-driven
renderer, with a check that fails export rather than saving if its clock gets
significantly out of sync.

## Scope and fallback

The independent path is currently restricted to direct MP4 output, one or
more kept video ranges (trims and cuts are supported), normal speed, no freezes, no ducking,
normalization, enhanced audio or noise-reduction effects. Original video audio
must use the supported non-fragmented AAC-in-MP4 subset. Overlaid tracks may
also use checked MP3 or uncompressed PCM/32-bit float WAVE; unsupported frame
layouts, WAVE variants and changing formats still fall back. It supports the optional
held-picture audio extension and selected-track sound-effect silence for these projects. Each track has its own extension setting; effects mute only explicitly selected tracks for their interval. Unsupported source formats,
containers, effects, or limits fall back to the existing live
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
`decodeAudioData` itself is not treated as proof of MP4 timeline alignment.
MP3 overlays require a contiguous, single-format MPEG Layer III frame stream;
WAVE overlays require a complete, uncompressed, mono/stereo PCM or float RIFF
file. Decoded output length and channels are checked. Synthetic Chromium
compared playback and decoded cue intervals for CBR, VBR and no-Xing MP3s,
but this does not establish behavior for every file or Android WebView.

## Tests and remaining validation

Browser tests export real encoded files through the editor. They repeat
multitrack gain and fluctuation checks while programmatically suspending the
output AudioContext and repeatedly requesting progress, including cut and
reopened projects; compare preview and export for 5% MP3 or WAVE music
with WAVE sound effects; test extension OFF and ON; and check a source MP4 with a delayed original audio track. Separate tests
continue exercising the live-capture hold/recovery and failure paths. These are
synthetic Chromium tests, not actual TalkBack or Android audio focus.

Actual Android devices must still be tested repeatedly with TalkBack, different
source formats and real user projects, including background and screen lock.
A foreground service and wake lock do not guarantee WebView execution while
hidden; currently the picture renderer is playback-driven, so background
completion is not guaranteed. Do not represent the full reported issue as
resolved solely on the strength of these tests.

## Per-track options and audio replacement

New audio clips default to no extension; a control appears on the track and in
My Files only when the trimmed clip extends past the kept picture timeline.
Existing projects that used the former global extension setting retain it for
clips without an individual setting. Effects can optionally silence explicitly
selected tracks without moving them. In independent MP4 mixing these intervals
are sample-clocked; in the live fallback changes depend on the page's sync
loop and may be delayed by a busy or throttled device. Freeze holds pause audio
and are added to the output separately; the editing timeline excludes holds.

My Files can replace a selected music or sound-effect file while retaining its
identity, placement and compatible settings. Saved projects retain old source
files to support project history, increasing storage use. The legacy setting
previously called normalization is actually a fixed 1.5× whole-mix export
boost, not loudness normalization or a limiter; it may clip and remains off
by default. This change corrects a confirmed live-export bug that boosted only
the original track and left that gain in subsequent previews. It does not
explain or establish a fix for the reported normalization-off device issue.
