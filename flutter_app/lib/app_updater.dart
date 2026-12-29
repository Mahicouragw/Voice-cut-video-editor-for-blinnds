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

/// Some CDNs answer anonymous clients more reliably when a User-Agent is sent.
const String _userAgent = 'VoiceCut-Studio-Updater/1.0 (Android)';

/// A download that failed for a reason worth telling the user about, so the
/// panel can explain what happened instead of a generic "try again".
class UpdateException implements Exception {
  const UpdateException(this.message);

  final String message;

  @override
  String toString() => message;
}

/// One available release, read from the version manifest.
class UpdateInfo {
  const UpdateInfo({
    required this.versionName,
    required this.versionCode,
    required this.title,
    required this.changelog,
    required this.apkUrls,
    required this.forceUpdate,
  });

  final String versionName;
  final int versionCode;
  final String title;
  final String changelog;

  /// Where the APK can be downloaded, best link first. `apk_url` is always
  /// first; `apk_fallbacks` adds mirrors that are tried if it fails, so one
  /// unreachable host can never stop an update.
  final List<String> apkUrls;
  final bool forceUpdate;

  /// The primary download link.
  String get apkUrl => apkUrls.first;

  static Uri? _apkUri(Object? raw) {
    if (raw is! String) return null;
    final uri = Uri.tryParse(raw.trim());
    if (uri == null || !uri.hasAuthority) return null;
    // HTTPS only: an APK is installed with the app's own permissions, so a
    // plain-HTTP download link could be replaced in transit by a hostile build.
    if (uri.scheme != 'https') return null;
    return uri;
  }

  /// The update described by [manifest], or null when the manifest is
  /// unreadable, incomplete, not https, or not newer than [installedVersionCode].
  /// Nothing here can throw: a broken manifest just means "no update".
  static UpdateInfo? fromManifest(String manifest, int installedVersionCode) {
    try {
      final data = jsonDecode(manifest);
      if (data is! Map) return null;
      final name = data['version_name'];
      final code = data['version_code'];
      final primary = _apkUri(data['apk_url']);
      if (name is! String || name.trim().isEmpty) return null;
      if (code is! int) return null;
      if (primary == null) return null;
      if (code <= installedVersionCode) return null;
      final title = data['title'];
      final changelog = data['changelog'];
      final urls = <String>[primary.toString()];
      final fallbacks = data['apk_fallbacks'];
      if (fallbacks is List) {
        for (final raw in fallbacks) {
          final uri = _apkUri(raw);
          if (uri == null) continue;
          final value = uri.toString();
          if (!urls.contains(value)) urls.add(value);
        }
      }
      return UpdateInfo(
        versionName: name.trim(),
        versionCode: code,
        title: (title is String && title.trim().isNotEmpty) ? title.trim() : 'Update to the latest version',
        changelog: changelog is String ? changelog.trim() : '',
        apkUrls: urls,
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

  /// How long a single download attempt may go without receiving a single byte
  /// before it is treated as a dead connection.
  static const Duration _idleTimeout = Duration(seconds: 30);

  /// An APK smaller than this cannot be a real build of this app.
  static const int _minimumApkBytes = 512 * 1024;

  /// versionCode of the APK that is actually installed, from Android itself.
  static Future<int> installedVersionCode() async {
    try {
      return await _channel.invokeMethod<int>('versionCode') ?? 0;
    } catch (_) {
      return 0;
    }
  }

  /// The human version name of the installed APK, e.g. 2.43.3. Empty if the
  /// platform cannot report it.
  static Future<String> installedVersionName() async {
    try {
      return await _channel.invokeMethod<String>('versionName') ?? '';
    } catch (_) {
      return '';
    }
  }

  /// A newer release, or null when the manifest is valid and not newer.
  /// Offline and invalid manifests throw instead of falsely reporting up to date.
  static Future<UpdateInfo?> checkForUpdate() async {
    final installed = await installedVersionCode();
    final body = await _fetchManifest();
    if (UpdateInfo.fromManifest(body, -1) == null) {
      throw const UpdateException('The update information is invalid. Try again later.');
    }
    return UpdateInfo.fromManifest(body, installed);
  }

  static HttpClient _newClient() => HttpClient()
    ..connectionTimeout = _timeout
    ..userAgent = _userAgent;

  static Future<String> _fetchManifest() async {
    final client = _newClient();
    try {
      final request = await client.getUrl(Uri.parse(updateManifestUrl)).timeout(_timeout);
      request.headers.set(HttpHeaders.cacheControlHeader, 'no-cache');
      final response = await request.close().timeout(_timeout);
      if (response.statusCode != HttpStatus.ok) {
        final status = response.statusCode;
        await response.drain<void>();
        throw UpdateException('The update server answered $status.');
      }
      return await response.transform(utf8.decoder).join().timeout(_timeout);
    } on UpdateException {
      rethrow;
    } catch (_) {
      throw const UpdateException('Could not check for updates. Check your connection and try again.');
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
  /// file so names like update(1).apk can never appear. Every link from the
  /// manifest is tried, twice, before giving up; a failed or cancelled download
  /// deletes what it wrote.
  static Future<File> downloadApk(
    UpdateInfo info, {
    required void Function(double) onProgress,
    bool Function()? isCancelled,
  }) async {
    final dir = await updatesDirectory();
    final file = File('${dir.path}/update.apk');
    Object? lastError;
    for (final url in info.apkUrls) {
      for (var attempt = 0; attempt < 2; attempt++) {
        if (isCancelled?.call() ?? false) throw const UpdateCancelled();
        try {
          return await _downloadOnce(
            Uri.parse(url),
            file,
            onProgress: onProgress,
            isCancelled: isCancelled,
          );
        } on UpdateCancelled {
          rethrow;
        } catch (error) {
          lastError = error;
          await clearCachedApk();
        }
      }
    }
    throw UpdateException('The new version could not be downloaded. ${_reason(lastError)}');
  }

  /// One transfer. Fails loudly when the connection stalls, when the file is
  /// shorter than the server promised (a truncated APK is what makes Android
  /// say "There was a problem parsing the package"), or when what arrived is
  /// not an APK at all.
  static Future<File> _downloadOnce(
    Uri uri,
    File file, {
    required void Function(double) onProgress,
    bool Function()? isCancelled,
  }) async {
    final client = _newClient();
    IOSink? sink;
    try {
      onProgress(0);
      final request = await client.getUrl(uri).timeout(_timeout);
      request.followRedirects = true;
      request.maxRedirects = 10;
      request.headers.set(HttpHeaders.acceptHeader, '*/*');
      final response = await request.close().timeout(const Duration(seconds: 45));
      if (response.statusCode != HttpStatus.ok) {
        await response.drain<void>();
        throw UpdateException('The download server answered ${response.statusCode}.');
      }
      final total = response.contentLength;
      var received = 0;
      sink = file.openWrite(mode: FileMode.write);
      // Stream.timeout fires when no chunk arrives for that long, so a stalled
      // transfer fails instead of leaving the progress panel spinning forever.
      await for (final chunk in response.timeout(_idleTimeout)) {
        if (isCancelled?.call() ?? false) throw const UpdateCancelled();
        sink.add(chunk);
        received += chunk.length;
        if (total > 0) onProgress((received / total).clamp(0, 1).toDouble());
      }
      await sink.flush();
      await sink.close();
      sink = null;
      final length = await file.length();
      if (received <= 0 || length <= 0) {
        throw const UpdateException('The download came back empty.');
      }
      if (total > 0 && length != total) {
        throw UpdateException('The download stopped at $length of $total bytes.');
      }
      if (length < _minimumApkBytes) {
        throw const UpdateException('The downloaded file is too small to be an app.');
      }
      if (!await _isZipArchive(file)) {
        throw const UpdateException('The downloaded file is not a valid app package.');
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

  /// An APK is a ZIP archive, so it starts with "PK\u0003\u0004". Catching this
  /// here means the package installer is never handed an HTML error page.
  static Future<bool> _isZipArchive(File file) async {
    RandomAccessFile? handle;
    try {
      handle = await file.open();
      final head = await handle.read(4);
      return head.length == 4 &&
          head[0] == 0x50 &&
          head[1] == 0x4B &&
          head[2] == 0x03 &&
          head[3] == 0x04;
    } catch (_) {
      return false;
    } finally {
      try {
        await handle?.close();
      } catch (_) {}
    }
  }

  static String _reason(Object? error) {
    if (error is UpdateException) return error.message;
    if (error is TimeoutException) return 'The download server did not answer in time.';
    if (error is SocketException || error is HttpException) {
      return 'The connection to the download server failed.';
    }
    return 'Check your connection and try again.';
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

  /// Opens the APK link in the phone's browser. The update panel offers this
  /// when the in-app transfer cannot finish, so there is always a way to get
  /// the new build.
  static Future<bool> openInBrowser(String url) async {
    try {
      return await _channel.invokeMethod<bool>('openUrl', {'url': url}) ?? false;
    } catch (_) {
      return false;
    }
  }
}
