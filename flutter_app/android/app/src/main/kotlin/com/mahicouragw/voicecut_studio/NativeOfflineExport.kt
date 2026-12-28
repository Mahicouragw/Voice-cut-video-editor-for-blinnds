package com.mahicouragw.voicecut_studio

import android.media.AudioFormat
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.CancellationException
import kotlin.math.abs
import kotlin.math.roundToInt

/** Native, device-independent audio rendering for an unchanged MP4 picture track. */
internal object NativeOfflineExport {
    data class Stem(val file: File, val gain: Float, val kind: String, val window: OfflineStemWindow)
    private const val RATE = 48_000
    private const val TIMEOUT_US = 10_000L
    private const val MAX_US = 120_000_000L
    private const val MAX_PCM_SAMPLES = 12_000_000
    private const val MAX_VIDEO_SAMPLE_BYTES = 16 * 1024 * 1024
    private val videoTypes = setOf("video/avc", "video/hevc")

    private data class Pcm(val samples: ShortArray, val rate: Int, val channels: Int, val frames: Int) {
        fun sample(time: Double, channel: Int): Float {
            val at = time * rate
            if (at < 0 || at >= frames) return 0f
            val i = at.toInt()
            val c = if (channels == 1) 0 else channel
            val a = samples[i * channels + c].toFloat()
            val b = samples[minOf(i + 1, frames - 1) * channels + c].toFloat()
            return (a + (b - a) * (at - i).toFloat()) / 32768f
        }
    }
    private data class Decoded(val stem: Stem, val pcm: Pcm, val lengthUs: Long) {
        fun sample(atUs: Double, channel: Int): Float {
            val elapsed = atUs - stem.window.startUs
            val envelope = stem.window.gainAt(elapsed, lengthUs)
            if (envelope == 0f) return 0f
            return pcm.sample((elapsed + stem.window.trimStartUs) / 1e6, channel) * stem.gain * envelope
        }
    }
    private fun extractor(file: File) = MediaExtractor().also {
        try { it.setDataSource(file.path) } catch (e: Exception) { it.release(); throw e }
    }
    private fun check(cancelled: () -> Boolean) {
        if (cancelled() || Thread.currentThread().isInterrupted) throw CancellationException()
    }
    private fun find(ex: MediaExtractor, prefix: String): Int = (0 until ex.trackCount).firstOrNull {
        ex.getTrackFormat(it).getString(MediaFormat.KEY_MIME)?.startsWith(prefix) == true
    } ?: -1

    private fun decode(file: File, maxSamples: Int, cancelled: () -> Boolean): Pcm? {
        val ex = extractor(file)
        var codec: MediaCodec? = null
        try {
            val index = find(ex, "audio/")
            if (index < 0) return null
            require(maxSamples > 0) { "The audio exceeds the native export memory limit." }
            val format = ex.getTrackFormat(index)
            ex.selectTrack(index)
            val decoder = MediaCodec.createDecoderByType(format.getString(MediaFormat.KEY_MIME)!!)
            codec = decoder
            decoder.configure(format, null, null, 0)
            decoder.start()
            val info = MediaCodec.BufferInfo()
            var inputDone = false
            var end = false
            var channels = 0
            var rate = 0
            var frames = 0
            var data = ShortArray(minOf(maxSamples, 8192))
            var lastProgress = System.nanoTime()
            while (!end) {
                check(cancelled)
                if (System.nanoTime() - lastProgress > 15_000_000_000L) error("Audio decoder stopped responding.")
                if (!inputDone) {
                    val i = decoder.dequeueInputBuffer(TIMEOUT_US)
                    if (i >= 0) {
                        val input = decoder.getInputBuffer(i)!!.apply { clear() }
                        val n = ex.readSampleData(input, 0)
                        if (n < 0) {
                            decoder.queueInputBuffer(i, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                            inputDone = true
                        } else {
                            require(ex.sampleFlags and MediaExtractor.SAMPLE_FLAG_ENCRYPTED == 0) { "Protected audio cannot be exported." }
                            decoder.queueInputBuffer(i, 0, n, ex.sampleTime, 0)
                            ex.advance()
                        }
                    }
                }
                val i = decoder.dequeueOutputBuffer(info, TIMEOUT_US)
                if (i == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    val output = decoder.outputFormat
                    val nextRate = output.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                    val nextChannels = output.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                    require(nextRate in 8000..96000 && nextChannels in 1..2 &&
                        (!output.containsKey(MediaFormat.KEY_PCM_ENCODING) || output.getInteger(MediaFormat.KEY_PCM_ENCODING) == AudioFormat.ENCODING_PCM_16BIT)) { "Unsupported decoded audio format." }
                    require(frames == 0 || (nextRate == rate && nextChannels == channels)) { "Audio format changed mid-track." }
                    rate = nextRate; channels = nextChannels
                } else if (i >= 0) {
                    try {
                        if (info.size > 0) {
                            require(channels > 0 && info.size % (channels * 2) == 0) { "Invalid decoded audio buffer." }
                            require(info.presentationTimeUs in -1_000_000L..(MAX_US+1_000_000L)) { "Unsupported audio timestamp." }
                            val offset = (info.presentationTimeUs.toDouble() * rate / 1_000_000).roundToInt()
                            val count = info.size / (channels * 2)
                            val from = maxOf(0, -offset)
                            val stop = offset.toLong() + count
                            require(stop <= maxSamples / channels) { "The audio exceeds the native export memory limit." }
                            if (from < count) {
                                val needed = stop.toInt() * channels
                                if (needed > data.size) data = data.copyOf(maxOf(needed, minOf(maxSamples, data.size * 2)))
                                val pcm = decoder.getOutputBuffer(i)!!.duplicate().order(ByteOrder.nativeOrder())
                                pcm.position(info.offset + from * channels * 2)
                                for (j in (offset + from) * channels until needed) data[j] = pcm.short
                                frames = maxOf(frames, stop.toInt())
                            }
                        }
                        end = info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0
                        lastProgress = System.nanoTime()
                    } finally { decoder.releaseOutputBuffer(i, false) }
                }
            }
            require(frames > 0) { "An audio track could not be decoded." }
            return Pcm(data.copyOf(frames * channels), rate, channels, frames)
        } finally {
            codec?.let { runCatching { it.stop() }; runCatching { it.release() } }
            ex.release()
        }
    }

    fun render(source: File, stems: List<Stem>, originalGain: Float, duckGain: Float, output: File,
               cancelled: () -> Boolean, progress: (Int) -> Unit) {
        require(stems.size <= 8 && originalGain in 0f..2f && duckGain in 0f..1f)
        val ex = extractor(source)
        var encoder: MediaCodec? = null
        var mux: MediaMuxer? = null
        var started = false
        var complete = false
        try {
            val video = find(ex, "video/")
            require(video >= 0) { "Native export needs a video track." }
            val format = ex.getTrackFormat(video)
            require(format.getString(MediaFormat.KEY_MIME) in videoTypes) { "Native export supports H.264 or HEVC picture." }
            val duration = format.getLong(MediaFormat.KEY_DURATION)
            require(duration in 1L..MAX_US) { "Native export currently supports videos up to two minutes." }
            ex.selectTrack(video)
            require(ex.sampleTime == 0L && ex.sampleFlags and MediaExtractor.SAMPLE_FLAG_SYNC != 0) { "This video needs a picture editor before native export." }
            val tracks = mutableListOf<Decoded>()
            var budget = MAX_PCM_SAMPLES
            val inputs = (if (originalGain > 0f) listOf(Stem(source, originalGain, "original", OfflineStemWindow(0, 0, 0, 0, 0))) else emptyList()) + stems
            for ((index, stem) in inputs.withIndex()) {
                check(cancelled)
                val window = stem.window
                require(window.startUs in 0L..duration && stem.gain in 0f..2f && stem.kind in setOf("original", "voiceover", "music", "sfx"))
                require(listOf(window.trimStartUs,window.trimEndUs,window.fadeInUs,window.fadeOutUs).all { it in 0L..MAX_US }) { "Invalid audio trim or fade." }
                val pcm = decode(stem.file, budget, cancelled)
                if (pcm == null) { require(stem.kind == "original") { "An added track has no usable audio." }; continue }
                budget -= pcm.samples.size
                val lengthUs = window.lengthUs(pcm.frames.toLong() * 1_000_000 / pcm.rate)
                require(lengthUs > 0) { "An audio trim leaves no sound." }
                tracks.add(Decoded(stem, pcm, lengthUs))
                progress((index + 1) * 25 / inputs.size)
            }
            val writer = MediaMuxer(output.path, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
            mux = writer
            if (format.containsKey(MediaFormat.KEY_ROTATION)) {
                val rotation = format.getInteger(MediaFormat.KEY_ROTATION)
                if (rotation in listOf(0,90,180,270)) writer.setOrientationHint(rotation)
            }
            val videoOut = writer.addTrack(format)
            if (tracks.isNotEmpty()) {
                val enc = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC)
                encoder = enc
                val out = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, RATE, 2)
                out.setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
                out.setInteger(MediaFormat.KEY_BIT_RATE, 160000)
                enc.configure(out, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
                enc.start()
                val total = ((duration * RATE + 999999) / 1000000).toInt()
                val info = MediaCodec.BufferInfo()
                val ducking = OfflineDucking(RATE, duckGain)
                val voice = tracks.filter { it.stem.kind == "voiceover" }
                var next = 0
                var inputDone = false
                var done = false
                var lastProgress = System.nanoTime()
                var audioOut = -1
                while (!done) {
                    check(cancelled)
                    if (System.nanoTime() - lastProgress > 15_000_000_000L) error("Audio encoder stopped responding.")
                    if (!inputDone) {
                        val index = enc.dequeueInputBuffer(TIMEOUT_US)
                        if (index >= 0) {
                            val input = enc.getInputBuffer(index)!!.apply { clear(); order(ByteOrder.nativeOrder()) }
                            val count = minOf(input.remaining() / 4, total - next, 1024)
                            require(count > 0 || next == total) { "Audio encoder input buffer is too small." }
                            val pts = next.toLong() * 1_000_000 / RATE
                            for (frame in next until next + count) {
                                val t = frame.toDouble() * 1_000_000 / RATE
                                val active = voice.any { abs(it.sample(t, 0)) > 0.018f || abs(it.sample(t, 1)) > 0.018f }
                                val music = ducking.step(active)
                                for (channel in 0..1) {
                                    var sample = 0f
                                    for (track in tracks) {
                                        sample += track.sample(t, channel) * if (track.stem.kind == "music") music else 1f
                                    }
                                    input.putShort((sample.coerceIn(-1f, 32767f / 32768f) * 32768).roundToInt().toShort())
                                }
                            }
                            inputDone = count == 0
                            enc.queueInputBuffer(index, 0, count * 4, pts, if (inputDone) MediaCodec.BUFFER_FLAG_END_OF_STREAM else 0)
                            next += count
                        }
                    }
                    val index = enc.dequeueOutputBuffer(info, TIMEOUT_US)
                    if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                        audioOut = writer.addTrack(enc.outputFormat)
                        writer.start(); started = true
                    } else if (index >= 0) {
                        try {
                            if (info.size > 0 && info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) {
                                check(audioOut >= 0)
                                writer.writeSampleData(audioOut, enc.getOutputBuffer(index)!!, info)
                            }
                            done = info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0
                            lastProgress = System.nanoTime()
                            progress(25 + next * 45 / total)
                        } finally { enc.releaseOutputBuffer(index, false) }
                    }
                }
            } else { writer.start(); started = true }
            val info = MediaCodec.BufferInfo()
            var buffer = ByteBuffer.allocateDirect(128 * 1024)
            while (ex.sampleTime >= 0) {
                check(cancelled)
                val sampleSize = ex.sampleSize
                require(sampleSize in 1L..MAX_VIDEO_SAMPLE_BYTES.toLong()) { "A video frame is too large for native export." }
                if (sampleSize > buffer.capacity()) buffer = ByteBuffer.allocateDirect(sampleSize.toInt())
                buffer.clear()
                val n = ex.readSampleData(buffer, 0)
                require(n == sampleSize.toInt()) { "Incomplete picture frame." }
                val pts = ex.sampleTime
                info.set(0, n, pts, if (ex.sampleFlags and MediaExtractor.SAMPLE_FLAG_SYNC != 0) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0)
                writer.writeSampleData(videoOut, buffer, info)
                progress(70 + (pts * 29 / duration).toInt().coerceIn(0, 29))
                ex.advance()
            }
            check(cancelled)
            writer.stop(); started = false
            complete = true
        } finally {
            encoder?.let { runCatching { it.stop() }; runCatching { it.release() } }
            runCatching { ex.release() }
            mux?.let { if (started) runCatching { it.stop() }; runCatching { it.release() } }
            if (!complete) output.delete()
        }
    }
}
