package com.mahicouragw.voicecut_studio

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.view.ViewGroup
import android.view.accessibility.AccessibilityNodeInfo
import android.webkit.WebView
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import java.io.File

class MainActivity : FlutterActivity() {
    private val updaterChannel = "voicecut/updater"
    private val exportChannel = "voicecut/export"
    private val a11yChannel = "voicecut/a11y"

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        // The page starts this when the user presses Export and stops it when
        // the file is ready, cancelled or failed. Without it Android may freeze
        // the hidden WebView and its audio graph mid-export.
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, exportChannel)
            .setMethodCallHandler { call, result ->
                when (call.method) {
                    "start" -> result.success(startExportService())
                    "stop" -> result.success(stopExportService())
                    "nativeAvailable" -> result.success(Build.VERSION.SDK_INT >= 28)
                    "nativeStart" -> try {
                        @Suppress("UNCHECKED_CAST")
                        result.success(startNativeExport(call.arguments as Map<String, Any?>))
                    } catch (e: Exception) { result.error("NATIVE_EXPORT", e.message, null) }
                    "nativeStatus" -> {
                        val job = NativeExportJob.current?.takeIf { it.id == call.argument<String>("id") }
                        result.success(job?.snapshot())
                    }
                    "nativeCancel" -> {
                        val job = NativeExportJob.current?.takeIf { it.id == call.argument<String>("id") }
                        result.success(job?.cancelled?.compareAndSet(false, true) ?: false)
                    }
                    "nativeOutput" -> {
                        val job = NativeExportJob.current?.takeIf { it.id == call.argument<String>("id") && it.state == "complete" }
                        result.success(job?.output?.path)
                    }
                    else -> result.notImplemented()
                }
            }
        // Flutter's own toolbar is a native accessibility region, so TalkBack
        // can stay on it instead of entering the page. Only the platform can
        // give the WebView view accessibility focus, which is what moves the
        // reading cursor into the editor content.
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, a11yChannel)
            .setMethodCallHandler { call, result ->
                when (call.method) {
                    "focusContent" -> result.success(focusWebContent())
                    else -> result.notImplemented()
                }
            }
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, updaterChannel)
            .setMethodCallHandler { call, result ->
                when (call.method) {
                    "versionCode" -> result.success(installedVersionCode())
                    "versionName" -> result.success(installedVersionName())
                    "canInstall" -> result.success(canInstallPackages())
                    "openInstallSettings" -> result.success(openInstallSettings())
                    "installApk" -> {
                        val path = call.argument<String>("path")
                        if (path.isNullOrBlank()) {
                            result.error("bad_path", "No update file was given.", null)
                        } else {
                            result.success(installApk(File(path)))
                        }
                    }
                    "openUrl" -> {
                        val url = call.argument<String>("url")
                        result.success(if (url.isNullOrBlank()) false else openUrl(url))
                    }
                    else -> result.notImplemented()
                }
            }
    }

    // MethodChannel handlers run on the Android main thread, so the focus move
    // can report its real result instead of assuming it worked.
    private fun focusWebContent(): Boolean {
        val webView = findWebView(window?.decorView as? ViewGroup) ?: return false
        webView.requestFocus()
        // TalkBack tracks accessibility focus separately from input focus, so
        // both are requested (API 16+).
        webView.performAccessibilityAction(
            AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS,
            null
        )
        return true
    }

    private fun findWebView(group: ViewGroup?): WebView? {
        if (group == null) return null
        for (index in 0 until group.childCount) {
            when (val child = group.getChildAt(index)) {
                is WebView -> return child
                is ViewGroup -> findWebView(child)?.let { return it }
            }
        }
        return null
    }

    private fun startNativeExport(args: Map<String, Any?>): String {
        require(Build.VERSION.SDK_INT >= 28) { "Native export requires Android 9 or later." }
        val previous = NativeExportJob.current
        check(previous?.state !in listOf("queued", "running")) { "An export is already running." }
        fun staged(value: Any?): File {
            val file = File(value as? String ?: error("Missing staged file.")).canonicalFile
            require(file.parentFile == cacheDir.canonicalFile && file.name.startsWith("voicecut_") && file.isFile && file.length() in 1L..256L*1024*1024) { "Invalid staged media file." }
            return file
        }
        val source = staged(args["source"])
        val list = args["stems"] as? List<*> ?: emptyList<Any>()
        require(list.size <= 8)
        val stems = list.map {
            val item = it as Map<*, *>
            fun time(key: String) = (item[key] as? Number)?.toLong() ?: 0L
            NativeOfflineExport.Stem(staged(item["file"]), (item["gain"] as Number).toFloat(), item["kind"] as String,
                OfflineStemWindow(time("startUs"), time("trimStartUs"), time("trimEndUs"), time("fadeInUs"), time("fadeOutUs")))
        }
        val id = java.util.UUID.randomUUID().toString()
        val job = NativeExportJob(id, source, stems, (args["originalGain"] as Number).toFloat(), (args["duckGain"] as Number).toFloat(), File(cacheDir,"voicecut_native_$id.mp4"))
        previous?.output?.delete()
        NativeExportJob.current = job
        try {
            ContextCompat.startForegroundService(this, Intent(this, ExportService::class.java).setAction(ExportService.NATIVE_ACTION).putExtra("job",id))
        } catch (e: Exception) { NativeExportJob.current = null; throw e }
        return id
    }

    private fun startExportService(): Boolean = try {
        val intent = Intent(this, ExportService::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            ContextCompat.startForegroundService(this, intent)
        } else {
            startService(intent)
        }
        true
    } catch (e: Exception) {
        false
    }

    private fun stopExportService(): Boolean = try {
        if (NativeExportJob.current?.state in listOf("queued", "running")) false else stopService(Intent(this, ExportService::class.java))
    } catch (e: Exception) {
        false
    }

    private fun installedVersionName(): String = try {
        packageManager.getPackageInfo(packageName, 0).versionName ?: ""
    } catch (e: Exception) {
        ""
    }

    private fun installedVersionCode(): Long {
        val info = packageManager.getPackageInfo(packageName, 0)
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.longVersionCode
        } else {
            @Suppress("DEPRECATION")
            info.versionCode.toLong()
        }
    }

    // Android 8.0 (API 26) and newer need the user to allow installs from this
    // app before the package installer will open.
    private fun canInstallPackages(): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.O || packageManager.canRequestPackageInstalls()

    private fun openInstallSettings(): Boolean = try {
        val intent = Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:$packageName")
        )
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        startActivity(intent)
        true
    } catch (e: Exception) {
        false
    }

    // Fallback for a download that cannot finish in the app: the same APK link
    // opens in the phone's browser, which always has a working file transfer.
    private fun openUrl(url: String): Boolean = try {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        startActivity(intent)
        true
    } catch (e: Exception) {
        false
    }

    // The downloaded APK lives in cacheDir/updates, so it is shared with the
    // installer through FileProvider instead of a public file path.
    private fun installApk(file: File): Boolean = try {
        if (!file.exists() || file.length() <= 0L) {
            false
        } else {
            val uri = FileProvider.getUriForFile(this, "$packageName.updates", file)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            startActivity(intent)
            true
        }
    } catch (e: Exception) {
        false
    }
}
