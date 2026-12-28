package com.mahicouragw.voicecut_studio

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat

/**
 * Keeps an export alive while the user is in another app, and keeps TalkBack
 * working normally.
 *
 * The editor renders in a WebView. Android slows a hidden page down and can
 * freeze it, and the audio graph stops with it: that is what turned the minutes
 * spent away from the app into silence inside the exported file. A foreground
 * service of type mediaProcessing, plus a partial wake lock, is the documented
 * way to keep that work running. Its notification is silent and low priority so
 * it never talks over TalkBack or interrupts a notification being read.
 */
class ExportService : Service() {
    companion object {
        internal const val NATIVE_ACTION = "com.mahicouragw.voicecut_studio.NATIVE_EXPORT"
        private const val NATIVE_CANCEL = "com.mahicouragw.voicecut_studio.CANCEL_NATIVE_EXPORT"
        private const val CHANNEL_ID = "voicecut_export"
        private const val NOTIFICATION_ID = 4207

        // A long export is still an export: six hours is the platform limit for
        // this service type, and the lock is released the moment the job ends.
        private const val WAKE_LOCK_TIMEOUT_MS = 6 * 60 * 60 * 1000L
    }

    private var worker: Thread? = null
    private var activeJob: NativeExportJob? = null
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == NATIVE_CANCEL) {
            activeJob?.takeIf { it.id == intent.getStringExtra("job") }?.cancelled?.set(true)
            if (activeJob == null) stopSelf(startId)
            return START_NOT_STICKY
        }
        createChannel()
        startForeground(NOTIFICATION_ID, buildNotification())
        if (wakeLock == null) {
            val power = getSystemService(Context.POWER_SERVICE) as? PowerManager
            wakeLock = power?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "VoiceCut:export")?.apply {
                setReferenceCounted(false)
                acquire(WAKE_LOCK_TIMEOUT_MS)
            }
        }
        if (intent?.action == NATIVE_ACTION && worker == null) {
            val job = NativeExportJob.current
            if (job == null || job.id != intent.getStringExtra("job")) { stopSelf(); return START_NOT_STICKY }
            activeJob = job
            worker = Thread({
                try {
                    job.state = "running"
                    NativeOfflineExport.render(job.source, job.stems, job.originalGain, job.duckGain, job.output, job.cancelled::get) { p ->
                        if (p > job.percent) {
                            job.percent = p
                            runCatching { getSystemService(NotificationManager::class.java)?.notify(NOTIFICATION_ID, buildNotification(p)) }
                        }
                    }
                    if (job.cancelled.get()) throw java.util.concurrent.CancellationException()
                    job.percent = 100
                    job.state = "complete"
                } catch (_: java.util.concurrent.CancellationException) {
                    job.output.delete()
                    job.state = "cancelled"
                } catch (e: Exception) {
                    job.output.delete()
                    job.message = if (e is IllegalArgumentException || e is IllegalStateException) e.message.orEmpty() else "Android could not finish encoding the video."
                    job.state = "failed"
                } finally {
                    job.discardInputs()
                    releaseWakeLock()
                    stopSelf()
                }
            }, "VoiceCut codec export").apply { start() }
        }
        // If the system does kill the process, restarting a half-finished
        // export on its own would be a lie about the file: the user is asked to
        // export again instead.
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        if (activeJob?.state == "running" || activeJob?.state == "queued") activeJob?.cancelled?.set(true)
        worker?.interrupt()
        releaseWakeLock()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            stopForeground(STOP_FOREGROUND_REMOVE)
        } else {
            @Suppress("DEPRECATION")
            stopForeground(true)
        }
        super.onDestroy()
    }

    @Synchronized private fun releaseWakeLock() {
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (_: Exception) {
        }
        wakeLock = null
    }

    private fun createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(CHANNEL_ID, "VoiceCut export", NotificationManager.IMPORTANCE_LOW)
        channel.description = "Shown while a video export keeps running in the background"
        channel.setSound(null, null)
        channel.enableVibration(false)
        manager.createNotificationChannel(channel)
    }

    private fun buildNotification(percent: Int? = null): Notification {
        val openApp = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("VoiceCut is exporting")
            .setContentText("You can use other apps. You will be told when it is finished.")
            .setContentIntent(openApp)
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setOnlyAlertOnce(true)
            .setProgress(100, percent ?: 0, percent == null)
        activeJob?.let { job ->
            val cancel = PendingIntent.getService(this, 1,
                Intent(this, ExportService::class.java).setAction(NATIVE_CANCEL).putExtra("job",job.id),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            builder.addAction(android.R.drawable.ic_menu_close_clear_cancel,"Cancel export",cancel)
        }
        return builder.build()
    }
}
