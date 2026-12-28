package com.mahicouragw.voicecut_studio

import kotlin.math.exp

/** One gain value per stereo frame; clocked only by the encoded sample count. */
internal class OfflineDucking(rate: Int, private val floor: Float) {
    private val attack = (1 - exp(-1.0 / (rate * 0.035))).toFloat()
    private val release = (1 - exp(-1.0 / (rate * 0.32))).toFloat()
    private val holdFrames = rate / 8
    private var hold = 0
    private var gain = 1f

    fun step(voiceActive: Boolean): Float {
        if (voiceActive) hold = holdFrames
        val goal = if (hold > 0) floor else 1f
        if (hold > 0) hold--
        gain += (goal - gain) * if (goal < gain) attack else release
        return gain
    }
}

/** The source window is half-open. Fades use the trimmed, not the source, time. */
internal data class OfflineStemWindow(val startUs: Long, val trimStartUs: Long, val trimEndUs: Long,
                                      val fadeInUs: Long, val fadeOutUs: Long) {
    fun lengthUs(sourceUs: Long): Long = sourceUs - trimStartUs - trimEndUs
    fun gainAt(elapsedUs: Double, lengthUs: Long): Float {
        if (elapsedUs < 0 || elapsedUs >= lengthUs) return 0f
        val up = if (fadeInUs == 0L) 1.0 else elapsedUs / fadeInUs
        val down = if (fadeOutUs == 0L) 1.0 else (lengthUs - elapsedUs) / fadeOutUs
        return minOf(1.0, up, down).toFloat()
    }
}
