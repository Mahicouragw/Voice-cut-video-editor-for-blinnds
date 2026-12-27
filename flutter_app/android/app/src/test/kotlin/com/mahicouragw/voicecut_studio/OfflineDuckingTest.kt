package com.mahicouragw.voicecut_studio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class OfflineDuckingTest {
    @Test fun attacksHoldsAndRestoresWithoutAPlaybackClock() {
        val envelope = OfflineDucking(48000, 0.25f)
        assertEquals(1f, envelope.step(false), 0f)
        val first = envelope.step(true)
        assertTrue(first in 0.99f..0.99999f)
        repeat(10000) { envelope.step(true) }
        val quietInsideSentence = envelope.step(false)
        repeat(2500) { assertTrue(envelope.step(false) <= quietInsideSentence) }
        repeat(48000) { envelope.step(false) }
        assertTrue(envelope.step(false) > 0.94f)
        repeat(96000) { envelope.step(false) }
        assertTrue(envelope.step(false) > 0.999f)
    }

    @Test fun trimWindowAndFadesAreSampleTimeBased() {
        val edit = OfflineStemWindow(1_000_000, 500_000, 700_000, 100_000, 200_000)
        val length = edit.lengthUs(2_000_000)
        assertEquals(800_000L, length)
        assertEquals(0f, edit.gainAt(-1.0, length), 0f)
        assertEquals(0.5f, edit.gainAt(50_000.0, length), 0f)
        assertEquals(1f, edit.gainAt(400_000.0, length), 0f)
        assertEquals(0.5f, edit.gainAt(700_000.0, length), 0f)
        assertEquals(0f, edit.gainAt(length.toDouble(), length), 0f)
    }
}
