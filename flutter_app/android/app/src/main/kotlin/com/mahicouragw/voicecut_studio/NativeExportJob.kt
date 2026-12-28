package com.mahicouragw.voicecut_studio

import java.io.File
import java.util.concurrent.atomic.AtomicBoolean

internal class NativeExportJob(
    val id: String, val source: File, val stems: List<NativeOfflineExport.Stem>,
    val originalGain: Float, val duckGain: Float, val output: File,
) {
    val cancelled = AtomicBoolean(false)
    @Volatile var state = "queued"
    @Volatile var percent = 0
    @Volatile var message = ""
    fun snapshot() = mapOf("id" to id, "state" to state, "percent" to percent, "message" to message)
    fun discardInputs() { (stems.map { it.file } + source).distinct().forEach { it.delete() } }

    companion object {
        @Volatile var current: NativeExportJob? = null
    }
}
