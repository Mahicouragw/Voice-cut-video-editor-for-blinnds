package com.mahicouragw.voicecut_studio

import android.media.MediaExtractor
import android.media.MediaFormat
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.CancellationException

@RunWith(AndroidJUnit4::class)
class NativeOfflineExportDeviceTest {
    @Test fun rendersRealCodecOutputAndCleansCancelledJob() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val dir = File(instrumentation.targetContext.cacheDir, "native-codec-test").apply { mkdirs() }
        try {
            val input = File(dir, "source.mp4")
            instrumentation.context.assets.open("native-codec-source.mp4").use { source ->
                input.outputStream().use { target -> source.copyTo(target) }
            }
            val output = File(dir, "completed.mp4")
            val updates = mutableListOf<Int>()
            val window = OfflineStemWindow(0, 100_000, 100_000, 50_000, 100_000)
            val voice = NativeOfflineExport.Stem(input, 0.7f, "voiceover", window)
            val bed = NativeOfflineExport.Stem(input, 0.2f, "music", window)
            NativeOfflineExport.render(input, listOf(voice, bed), 0f, 0.3f, output, { false }, { updates.add(it) })
            assertTrue(output.length() > 1000)
            assertTrue(updates.last() >= 90)
            val extractor = MediaExtractor()
            try {
                extractor.setDataSource(output.path)
                assertEquals(2, extractor.trackCount)
                val formats = (0 until extractor.trackCount).map(extractor::getTrackFormat)
                assertTrue(formats.any { it.getString(MediaFormat.KEY_MIME) == MediaFormat.MIMETYPE_VIDEO_AVC })
                val audio = formats.single { it.getString(MediaFormat.KEY_MIME) == MediaFormat.MIMETYPE_AUDIO_AAC }
                assertEquals(48_000, audio.getInteger(MediaFormat.KEY_SAMPLE_RATE))
                assertEquals(2, audio.getInteger(MediaFormat.KEY_CHANNEL_COUNT))
                assertTrue(audio.getLong(MediaFormat.KEY_DURATION) > 1_800_000)
            } finally { extractor.release() }
            val cancelled = File(dir, "cancelled.mp4")
            try {
                NativeOfflineExport.render(input, listOf(voice), 0f, 0.3f, cancelled, { true }, {})
                throw AssertionError("Cancelled job returned successfully")
            } catch (_: CancellationException) {
                assertFalse(cancelled.exists())
            }
        } finally { dir.deleteRecursively() }
    }
}
