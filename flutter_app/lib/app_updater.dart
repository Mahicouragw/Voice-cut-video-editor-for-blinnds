import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:path_provider/path_provider.dart';

/// Where the app reads the newest release. This is served from the same site
/// the editor loads, so publishing a new version.json is enough: no app rebuild
/// is needed for the update check itself.
const String updateManifestUrl =
    'https://mahicouragw.github.io/Voice-cut-video-editor-for-blinnds/version.json';

/// One available release, read from the version manifest.
class UpdateInfo {
  const UpdateInfo({
    required this.versionName,
    required this.versionCode,
    required this.title,
    required this.changelog,
    required this.apkUrl,
    required this.forceUpdate,
  });

  final String versionName;
  final int versionCode;
  final String title;
  final String changelog;
  final String apkUrl;
  final bool forceUpdate;

  /// The update described by [manifest], or null when the manifest is
  /// unreadable, incomplete, not http(s), or not newer than [installedVersionCode].
  /// Nothing here can throw: a broken manifest just means "no update".
  static UpdateInfo? fromManifest(String manifest, int installedVersionCode) {
    try {
      final data = jsonDecode(manifest);
      if (data is! Map) return null;
      final name = data['version_name'];
      final code = data['version_code'];
      final apk = data['apk_url'];
      if (name is! String || name.trim().isEmpty) return null;
      if (code is! int) return null;
      if (apk is! String) return null;
      final uri = Uri.tryParse(apk.trim());
      if (uri == null || !uri.hasAuthority || (uri.scheme != 'https' && uri.scheme != 'http')) return null;
      if (code <= installedVersionCode) return null;
      final title = data['title'];
      final changelog = data['changelog'];
      return UpdateInfo(
        versionName: name.trim(),
        versionCode: code,
        title: (title is String && title.trim().isNotEmpty) ? title.trim() : 'Update to the latest version',
        changelog: changelog is String ? changelog.trim() : '',
        apkUrl: apk.trim(),
        forceUpdate: data['force_update'] == true,
      );
    } catch (_) {
      return null;
    }
  }
}

/// Thrown when the user stops a download; the partial file is already deleted.
class UpdateCancelled implements Exception {
  const UpdateCancelled();
}

/// Version checks, the private-cache download, and the native installer.
class UpdateService {
  static const MethodChannel _channel = MethodChannel('voicecut/updater');
  static const Duration _timeout = Duration(seconds: 10);

  /// versionCode of the APK that is actually installed, from Android itself.
  static Future<int> installedVersionCode() async {
    try {
      return await _channel.invokeMethod<int>('versionCode') ?? 0;
    } catch (_) {
      return 0;
    }
  }

  /// A newer release, or null when up to date, offline, or the manifest is bad.
  static Future<UpdateInfo?> checkForUpdate() async {
    final installed = await installedVersionCode();
    final body = await _fetchManifest();
    if (body == null) return null;
    return UpdateInfo.fromManifest(body, installed);
  }

  static Future<String?> _fetchManifest() async {
    final client = HttpClient()..connectionTimeout = _timeout;
    try {
      final request = await client.getUrl(Uri.parse(updateManifestUrl)).timeout(_timeout);
      request.headers.set(HttpHeaders.cacheControlHeader, 'no-cache');
      final response = await request.close().timeout(_timeout);
      if (response.statusCode != HttpStatus.ok) {
        await response.drain<void>();
        return null;
      }
      return await response.transform(utf8.decoder).join().timeout(_timeout);
    } catch (_) {
      // Offline, DNS failure or a server error: an update check never crashes
      // the app and never blocks the editor from loading.
      return null;
    } finally {
      client.close(force: true);
    }
  }

  /// The app's own cache folder for installers: never public Downloads.
  static Future<Directory> updatesDirectory() async {
    final cache = await getTemporaryDirectory();
    final dir = Directory('${cache.path}/updates');
    if (!await dir.exists()) await dir.create(recursive: true);
    return dir;
  }

  /// Downloads into `cacheDir/updates/update.apk`, always overwriting the same
  /// file so names like update(1).apk can never appear. A failed or cancelled
  /// download deletes what it wrote.
  static Future<File> downloadApk(
    UpdateInfo info, {
    required void Function(double) onProgress,
    bool Function()? isCancelled,
  }) async {
    final dir = await updatesDirectory();
    final file = File('${dir.path}/update.apk');
    final client = HttpClient()..connectionTimeout = _timeout;
    IOSink? sink;
    try {
      final request = await client.getUrl(Uri.parse(info.apkUrl)).timeout(_timeout);
      request.followRedirects = true;
      final response = await request.close().timeout(const Duration(seconds: 30));
      if (response.statusCode != HttpStatus.ok) {
        await response.drain<void>();
        throw HttpException('Update download failed with status ${response.statusCode}');
      }
      final total = response.contentLength;
      var received = 0;
      sink = file.openWrite(mode: FileMode.write);
      await for (final chunk in response) {
        if (isCancelled != null && isCancelled()) throw const UpdateCancelled();
        sink.add(chunk);
        received += chunk.length;
        if (total > 0) onProgress((received / total).clamp(0, 1).toDouble());
      }
      await sink.flush();
      await sink.close();
      sink = null;
      if (received <= 0 || await file.length() <= 0) {
        throw const HttpException('The update file came out empty.');
      }
      onProgress(1);
      return file;
    } catch (_) {
      try {
        await sink?.close();
      } catch (_) {}
      await clearCachedApk();
      rethrow;
    } finally {
      client.close(force: true);
    }
  }

  /// Deletes every cached installer. Runs on startup and after a failed or
  /// cancelled download, so no APK piles up in storage over time.
  static Future<void> clearCachedApk() async {
    try {
      final dir = await updatesDirectory();
      await for (final entity in dir.list()) {
        if (entity is! File) continue;
        try {
          await entity.delete();
        } catch (_) {}
      }
    } catch (_) {}
  }

  /// Android 8+ only lets an app install packages when the user allowed it.
  static Future<bool> canInstallPackages() async {
    try {
      return await _channel.invokeMethod<bool>('canInstall') ?? false;
    } catch (_) {
      return false;
    }
  }

  /// Opens this app's own "Install unknown apps" screen.
  static Future<bool> openInstallSettings() async {
    try {
      return await _channel.invokeMethod<bool>('openInstallSettings') ?? false;
    } catch (_) {
      return false;
    }
  }

  /// Hands the cached file to Android's package installer through FileProvider.
  static Future<bool> installApk(File file) async {
    try {
      return await _channel.invokeMethod<bool>('installApk', {'path': file.path}) ?? false;
    } catch (_) {
      return false;
    }
  }
}
