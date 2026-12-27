import 'dart:convert';
import 'dart:io';
import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter/semantics.dart';
import 'package:flutter_inappwebview/flutter_inappwebview.dart';
import 'package:permission_handler/permission_handler.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:path_provider/path_provider.dart';
import 'package:share_plus/share_plus.dart';
import 'package:gal/gal.dart';

import 'app_updater.dart';

// The app loads the live VoiceCut website, so website updates apply
// automatically without rebuilding or reinstalling the app.
const siteUrl = 'https://mahicouragw.github.io/Voice-cut-video-editor-for-blinnds/';
const siteOrigin = 'https://mahicouragw.github.io';

final FlutterLocalNotificationsPlugin notificationsPlugin = FlutterLocalNotificationsPlugin();

// Export jobs run in a native foreground service so Android keeps the page and
// its audio graph working while the user reads notifications or uses another
// app. Started on Export, stopped when the job ends.
const MethodChannel exportChannel = MethodChannel('voicecut/export');

// Only Android can hand accessibility focus to the WebView view itself, which
// is what actually moves TalkBack off the native toolbar and into the page.
const MethodChannel a11yChannel = MethodChannel('voicecut/a11y');

// One channel for every finished job. The sound is the device's own recorded
// notification ringtone, so it plays offline and is never a synthesised tone.
final AndroidNotificationChannel _jobChannel = AndroidNotificationChannel(
  'voicecut_jobs',
  'VoiceCut job updates',
  description: 'Completion alerts for captions, cleanup, silence removal and export',
  importance: Importance.high,
  playSound: true,
  enableVibration: true,
);

// A title's own id means a repeated alert for the same kind of job replaces
// the previous one instead of stacking duplicate notifications.
int _notificationId(String title) {
  var hash = 0;
  for (final unit in title.codeUnits) {
    hash = (hash * 31 + unit) & 0x7fffffff;
  }
  return hash == 0 ? 1 : hash;
}

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await notificationsPlugin.initialize(
    const InitializationSettings(android: AndroidInitializationSettings('@mipmap/ic_launcher')),
  );
  final android = notificationsPlugin.resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>();
  await android?.createNotificationChannel(_jobChannel);
  await _cleanupStaleExports();
  // Any installer APK left behind by an earlier update attempt is removed
  // before the app starts, so cached downloads never pile up.
  await UpdateService.clearCachedApk();
  runApp(const VoiceCutApp());
}

// Shared files are kept after the share sheet closes: other apps read the
// file after our call returns, so deleting it there truncated long videos to
// the few seconds that had already been copied. Old files are cleared here on
// the next launch instead.
Future<void> _cleanupStaleExports() async {
  try {
    final directory = await getTemporaryDirectory();
    final cutoff = DateTime.now().subtract(const Duration(hours: 12));
    await for (final entity in directory.list()) {
      if (entity is! File) continue;
      final name = entity.uri.pathSegments.last;
      if (!name.startsWith('voicecut_')) continue;
      if ((await entity.stat()).modified.isBefore(cutoff)) {
        try { await entity.delete(); } catch (_) {}
      }
    }
  } catch (_) {}
}

class VoiceCutApp extends StatelessWidget {
  const VoiceCutApp({super.key});
  @override
  Widget build(BuildContext context) => MaterialApp(
    title: 'VoiceCut Studio',
    debugShowCheckedModeBanner: false,
    theme: ThemeData.dark(useMaterial3: true),
    home: const EditorPage(),
  );
}

class EditorPage extends StatefulWidget {
  const EditorPage({super.key});
  @override
  State<EditorPage> createState() => _EditorPageState();
}

// One large file arriving from the page in small base64 parts, streamed
// straight to a temporary file so large exports (hundreds of MB) do not
// accumulate in a boxed Dart List<int> and exhaust device memory.
class _ChunkedTransfer {
  _ChunkedTransfer({required this.extension, required this.action, required this.total, required this.file, required this.sink});
  final String extension;
  final String action;
  final int total;
  final File file;
  final IOSink sink;
  int received = 0;
  int nextIndex = 0;
  bool closed = false;
  bool get complete => received >= total;
  Future<void> finish() async {
    if (closed) return;
    closed = true;
    await sink.flush();
    await sink.close();
  }
  Future<void> discard() async {
    try { await finish(); } catch (_) {}
    try { if (await file.exists()) await file.delete(); } catch (_) {}
  }
}

class _EditorPageState extends State<EditorPage> with WidgetsBindingObserver {
  InAppWebViewController? webController;
  String? error;
  bool loading = true;
  // Update state: checked once per launch, and a download waiting for the
  // "Install unknown apps" permission resumes when the user comes back.
  bool _updateChecked = false;
  UpdateInfo? _pendingInstall;
  // An available update found at launch is shown as a reachable banner under
  // the app bar, never as a modal dialog: a dialog opened before the page is
  // in the accessibility tree left TalkBack able to reach only the two app bar
  // buttons and nothing else.
  UpdateInfo? _availableUpdate;
  Future<File?>? _preparedUpdate;
  UpdateInfo? _preparedInfo;
  bool _preparingUpdate = false;
  bool _preparationCancelled = false;
  bool _installingUpdate = false;
  double _preparationProgress = 0;
  ValueNotifier<double>? _updateProgressDialog;
  // TalkBack starts on the native toolbar (Reload and Check for updates) and
  // can bounce back there instead of walking into the WebView. Closing the
  // toolbar removes those two buttons, gives the WebView accessibility focus
  // and makes the editor content the next thing to read. The bar comes back
  // from one Show toolbar button placed after the page, so the user is never
  // stranded in chrome they cannot leave.
  bool _toolbarHidden = false;
  Timer? _loadWatchdog;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    // If the site never finishes loading, never leave the user staring at a
    // spinner with only the reload/update buttons: surface a retry instead.
    _loadWatchdog = Timer(const Duration(seconds: 25), () {
      if (!mounted) return;
      if (loading && error == null) {
        setState(() { loading = false; error = 'The editor took too long to load. Check your connection, then retry.'; });
      }
    });
    WidgetsBinding.instance.addPostFrameCallback((_) => _checkForUpdates(auto: true));
  }

  @override
  void dispose() {
    _loadWatchdog?.cancel();
    for (final transfer in _transfers.values) { transfer.discard(); }
    _transfers.clear();
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    final waiting = _pendingInstall;
    if (state == AppLifecycleState.resumed && waiting != null) {
      _pendingInstall = null;
      // The permission screen was opened from this app: finish the update
      // the user already asked for instead of making them tap Update again.
      _downloadAndInstall(waiting);
    }
  }

  void _announceUpdate(String message) {
    SemanticsService.announce(message, TextDirection.ltr);
  }

  /// Gives accessibility focus to the WebView and then to the page's main
  /// landmark. The native call comes first: page focus alone leaves TalkBack
  /// on the Flutter toolbar.
  Future<void> _requestContentFocus() async {
    try {
      await a11yChannel.invokeMethod<bool>('focusContent');
    } catch (_) {
      // Without the native bridge the page-level focus below still runs.
    }
    final controller = webController;
    if (controller == null) return;
    try {
      await controller.evaluateJavascript(source: "try { var el = document.getElementById('main-content'); if (el) { if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex','-1'); el.focus({preventScroll:true}); } } catch (e) {}");
    } catch (_) {
      // A page that will not take focus still has the WebView focus above.
    }
  }

  void _closeToolbar() {
    setState(() {
      _toolbarHidden = true;
      _availableUpdate = null;
    });
    _requestContentFocus();
    _announceUpdate('Toolbar closed. You are in the editor content.');
  }

  void _showToolbar() {
    setState(() => _toolbarHidden = false);
    _announceUpdate('Toolbar shown. Reload page and Check for updates are available.');
  }

  Widget _showToolbarBar() => Material(
    color: const Color(0xFF14202E),
    child: SizedBox(
      width: double.infinity,
      child: TextButton.icon(
        onPressed: _showToolbar,
        icon: const Icon(Icons.expand_more),
        label: const Text('Show toolbar'),
      ),
    ),
  );

  Future<void> _checkForUpdates({bool auto = false}) async {
    if (auto && _updateChecked) return;
    _updateChecked = true;
    if (!auto) _announceUpdate('Checking for an update.');
    UpdateInfo? info;
    try {
      info = await UpdateService.checkForUpdate();
    } on UpdateException catch (error) {
      if (mounted && !auto) _announceUpdate(error.message);
      return;
    }
    if (!mounted) return;
    if (info == null) {
      if (!auto) _announceUpdate('VoiceCut is up to date.');
      return;
    }
    _prepareUpdate(info);
    if (auto && !info.forceUpdate) {
      // Never put a dialog between the user and the editor at launch. The
      // banner is native, so TalkBack walks straight into it.
      setState(() => _availableUpdate = info);
      _announceUpdate('Version ${info.versionName} is available. Use the Update button at the top of the screen, or Check for updates in Settings.');
      return;
    }
    _announceUpdate('Version ${info.versionName} is available. ${info.changelog}');
    await _showUpdateDialog(info);
  }

  // Download once when a newer update is found. Installation remains a user
  // action and Android will still require its normal confirmation. A failed
  // background download is retried if the user presses Update.
  void _prepareUpdate(UpdateInfo info) {
    if (_preparedUpdate != null) return;
    _preparedInfo = info;
    _preparationCancelled = false;
    _preparationProgress = 0;
    _preparingUpdate = true;
    _preparedUpdate = () async {
      try {
        final file = await UpdateService.downloadApk(
          info,
          onProgress: (value) {
            _preparationProgress = value;
            _updateProgressDialog?.value = value;
          },
          isCancelled: () => _preparationCancelled,
        );
        if (mounted) _announceUpdate('Update downloaded. Select Update to install it.');
        return file;
      } catch (_) {
        if (mounted && !_preparationCancelled) _announceUpdate('Update download failed. Select Update to retry.');
        return null;
      } finally {
        _preparingUpdate = false;
        if (mounted) setState(() {});
      }
    }();
  }

  Widget _updateBanner(UpdateInfo info) => Material(
    color: const Color(0xFF1B3A5C),
    child: Padding(
      padding: const EdgeInsets.fromLTRB(12, 8, 12, 8),
      child: Row(children: [
        Expanded(child: Text(_preparingUpdate ? 'Version ${info.versionName} is downloading.' : 'Version ${info.versionName} is available.', style: const TextStyle(fontSize: 15))),
        TextButton(
          onPressed: () => setState(() => _availableUpdate = null),
          child: const Text('Later'),
        ),
        const SizedBox(width: 8),
        FilledButton(
          onPressed: () {
            final pending = _availableUpdate;
            if (pending == null) return;
            setState(() => _availableUpdate = null);
            _startUpdate(pending);
          },
          child: const Text('Update'),
        ),
      ]),
    ),
  );

  Future<void> _showUpdateDialog(UpdateInfo info) async {
    final choice = await showDialog<String>(
      context: context,
      barrierDismissible: !info.forceUpdate,
      builder: (context) => PopScope(
        canPop: !info.forceUpdate,
        child: AlertDialog(
          title: Text(info.title.isEmpty ? 'Update to the latest version' : info.title),
          content: SingleChildScrollView(
            child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text('Version ${info.versionName}', style: Theme.of(context).textTheme.titleMedium),
              const SizedBox(height: 8),
              Text(info.changelog.isEmpty ? 'Bug fixes, faster performance, and improvements.' : info.changelog),
              if (info.forceUpdate) ...[
                const SizedBox(height: 12),
                const Text('This update is required to keep using VoiceCut.'),
              ],
            ]),
          ),
          actions: [
            if (!info.forceUpdate)
              TextButton(onPressed: () => Navigator.of(context).pop('later'), child: const Text('Later')),
            FilledButton(onPressed: () => Navigator.of(context).pop('update'), child: const Text('Update')),
          ],
        ),
      ),
    );
    if (choice != 'update') {
      if (!info.forceUpdate) _announceUpdate('Update postponed.');
      return;
    }
    await _startUpdate(info);
  }

  Future<void> _startUpdate(UpdateInfo info) async {
    if (await UpdateService.canInstallPackages()) {
      await _downloadAndInstall(info);
      return;
    }
    _pendingInstall = info;
    final openSettings = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('Allow the update to install'),
        content: const Text('Android needs your permission before VoiceCut can install the update. Turn on "Allow from this source", then come back: the update finishes by itself.'),
        actions: [
          TextButton(onPressed: () => Navigator.of(context).pop(false), child: const Text('Later')),
          FilledButton(onPressed: () => Navigator.of(context).pop(true), child: const Text('Open settings')),
        ],
      ),
    );
    if (openSettings == true) {
      await UpdateService.openInstallSettings();
    } else {
      _pendingInstall = null;
    }
  }

  /// A failed transfer is never a dead end: the panel offers a retry and a
  /// browser download, which works even when the in-app link does not.
  Future<void> _showUpdateTrouble(UpdateInfo info, String reason) async {
    final choice = await showDialog<String>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('Update did not finish'),
        content: SingleChildScrollView(
          child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(reason),
            const SizedBox(height: 8),
            const Text('You can download the same file in your browser and open it from your downloads.'),
          ]),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.of(context).pop('later'), child: const Text('Later')),
          TextButton(onPressed: () => Navigator.of(context).pop('browser'), child: const Text('Download in browser')),
          FilledButton(onPressed: () => Navigator.of(context).pop('retry'), child: const Text('Try again')),
        ],
      ),
    );
    if (!mounted) return;
    if (choice == 'browser') {
      final opened = await UpdateService.openInBrowser(info.apkUrl);
      _announceUpdate(opened
          ? 'The download opened in your browser.'
          : 'No browser could be opened on this device.');
    } else if (choice == 'retry') {
      await _downloadAndInstall(info);
    }
  }

  Future<void> _downloadAndInstall(UpdateInfo info) async {
    if (!mounted || _installingUpdate) return;
    _installingUpdate = true;
    final progress = ValueNotifier<double>(_preparationProgress);
    _updateProgressDialog = progress;
    var cancelled = false;
    var dialogShown = true;
    void closeDialog() {
      if (!dialogShown) return;
      dialogShown = false;
      if (mounted) Navigator.of(context, rootNavigator: true).pop();
    }

    showDialog<void>(
      context: context,
      barrierDismissible: false,
      builder: (context) => PopScope(
        canPop: false,
        child: AlertDialog(
          title: const Text('Downloading update'),
          content: ValueListenableBuilder<double>(
            valueListenable: progress,
            builder: (context, value, _) => Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
              LinearProgressIndicator(value: value <= 0 ? null : value, semanticsLabel: 'Update download progress'),
              const SizedBox(height: 8),
              Text('${(value * 100).clamp(0, 100).toStringAsFixed(0)} percent'),
            ]),
          ),
          actions: [
            TextButton(onPressed: () { cancelled = true; _preparationCancelled = true; }, child: const Text('Cancel')),
          ],
        ),
      ),
    );

    try {
      File? file;
      if (_preparedUpdate != null) {
        final preparedFor = _preparedInfo;
        final preparedFile = await _preparedUpdate;
        _preparedUpdate = null;
        _preparedInfo = null;
        if (preparedFor?.versionCode == info.versionCode && preparedFor?.apkUrl == info.apkUrl) {
          file = preparedFile;
        } else if (preparedFile != null) {
          await UpdateService.clearCachedApk();
        }
      }
      if (cancelled) throw const UpdateCancelled();
      file ??= await UpdateService.downloadApk(
        info,
        onProgress: (value) { if (!cancelled) progress.value = value; },
        isCancelled: () => cancelled,
      );
      if (cancelled) { await UpdateService.clearCachedApk(); throw const UpdateCancelled(); }
      closeDialog();
      final launched = await UpdateService.installApk(file);
      if (!mounted) return;
      if (launched) {
        _announceUpdate('Update downloaded. Finish the install in the screen that opened.');
      } else {
        _announceUpdate('Android could not open the installer.');
        await _showUpdateTrouble(info, 'Android could not open the installer for the new version.');
      }
    } on UpdateCancelled {
      closeDialog();
      if (mounted) _announceUpdate('Update cancelled. The downloaded file was deleted.');
    } on UpdateException catch (error) {
      closeDialog();
      if (!mounted) return;
      _announceUpdate('The update download failed.');
      await _showUpdateTrouble(info, error.message);
    } catch (_) {
      closeDialog();
      if (!mounted) return;
      _announceUpdate('The update download failed.');
      await _showUpdateTrouble(info, 'The new version could not be downloaded.');
    } finally {
      closeDialog();
      _updateProgressDialog = null;
      progress.dispose();
      _installingUpdate = false;
    }
  }
  final Map<String, _ChunkedTransfer> _transfers = {};
  int _transferSeq = 0;
  String _transferExt(dynamic value) => value == 'mp4' ? 'mp4' : 'webm';
  // Save into the device gallery (needs no storage permission on modern
  // Android: Gal writes through MediaStore) or open the share sheet.
  Future<void> _deliverVideoFile(File file, String extension, String action) async {
    if (action == 'save') {
      try {
        // Gal copies into the gallery through MediaStore, so the temp file
        // is safe to remove once the copy has finished.
        await Gal.putVideo(file.path, album: 'VoiceCut');
      } finally {
        if (await file.exists()) await file.delete();
      }
    } else {
      // Never delete a shared file: the receiving app (Drive, Photos,
      // WhatsApp) reads it after this call returns, and removing it early is
      // what made shared videos stop after a few seconds.
      await Share.shareXFiles([XFile(file.path, mimeType: 'video/$extension')], subject: 'VoiceCut export');
    }
  }
  Future<void> _deliverVideoBytes(List<int> bytes, String extension, String action) async {
    final directory = await getTemporaryDirectory();
    final file = File('${directory.path}/voicecut_${DateTime.now().millisecondsSinceEpoch}.$extension');
    await file.writeAsBytes(bytes, flush: true);
    await _deliverVideoFile(file, extension, action);
  }
  void retry() {
    setState(() { loading = true; error = null; });
    webController?.reload();
  }
  @override
  // A native bar with a Reload button gives TalkBack a starting point, and
  // hybrid composition exposes the page as native views so swiping walks
  // straight into the editor buttons.
  Widget build(BuildContext context) => Scaffold(
    appBar: _toolbarHidden
        ? null
        : AppBar(
            title: const Text('VoiceCut Studio'),
            // The first thing TalkBack meets is the way out of the toolbar.
            leading: IconButton(
              icon: const Icon(Icons.close),
              tooltip: 'Close toolbar and go to the editor',
              onPressed: _closeToolbar,
            ),
            actions: [
              IconButton(
                icon: const Icon(Icons.system_update),
                tooltip: 'Check for updates',
                onPressed: () => _checkForUpdates(),
              ),
              IconButton(
                icon: const Icon(Icons.refresh),
                tooltip: 'Reload page',
                onPressed: retry,
              ),
            ],
          ),
    body: SafeArea(child: Column(children: [
      if (_availableUpdate != null) _updateBanner(_availableUpdate!),
      Expanded(child: Stack(children: [
      InAppWebView(
        initialUrlRequest: URLRequest(url: WebUri(siteUrl)),
        initialSettings: InAppWebViewSettings(
          javaScriptEnabled: true,
          // Hybrid composition keeps TalkBack focus inside the page.
          useHybridComposition: true,
          // The editor starts clip playback from the timeline, not from taps:
          // programmatic playback must be allowed or clips stay silent.
          mediaPlaybackRequiresUserGesture: false,
          useShouldOverrideUrlLoading: true,
          supportZoom: true,
          allowFileAccessFromFileURLs: false,
          allowUniversalAccessFromFileURLs: false,
        ),
        shouldOverrideUrlLoading: (controller, action) async {
          // Never block the page we are supposed to show: a cancelled main
          // frame load leaves the spinner up forever and traps the user on
          // the reload/update bar. Only cancel navigations that clearly leave
          // the VoiceCut site (e.g. an external link tapped inside the page).
          final url = action.request.url;
          if (url == null) return NavigationActionPolicy.ALLOW;
          if (url.origin == siteOrigin) return NavigationActionPolicy.ALLOW;
          if (url.host == Uri.parse(siteUrl).host) return NavigationActionPolicy.ALLOW;
          return NavigationActionPolicy.CANCEL;
        },
        onWebViewCreated: (controller) {
          webController = controller;
          controller.addJavaScriptHandler(handlerName: 'shareSubtitles', callback: (args) async {
            final url = await controller.getUrl();
            if (url?.origin != siteOrigin || args.length != 2 || args[0] is! String) throw StateError('Invalid subtitle request');
            final text = args[0] as String;
            if (text.length > 3000000) throw StateError('Subtitle file too large');
            final extension = args[1] == 'vtt' ? 'vtt' : 'srt';
            final directory = await getTemporaryDirectory();
            final file = File('${directory.path}/voicecut_captions_${DateTime.now().millisecondsSinceEpoch}.$extension');
            try {
              await file.writeAsString(text);
              // Kept after sharing: the caption app reads it after we return.
              await Share.shareXFiles([XFile(file.path, mimeType: extension == 'vtt' ? 'text/vtt' : 'application/x-subrip')], subject: 'VoiceCut captions');
            } catch (_) {
              if (await file.exists()) await file.delete();
              rethrow;
            }
            return true;
          });
          controller.addJavaScriptHandler(handlerName: 'exportServiceStart', callback: (args) async {
            // Only our own page may ask for the service, so a stray frame cannot
            // keep the app in the foreground on its own.
            final url = await controller.getUrl();
            if (url?.origin != siteOrigin) throw StateError('Invalid export service request');
            try {
              return await exportChannel.invokeMethod<bool>('start') ?? false;
            } catch (_) {
              // The website still exports without it; it just cannot promise
              // the background part. Never fail the export over this.
              return false;
            }
          });
          controller.addJavaScriptHandler(handlerName: 'exportServiceStop', callback: (args) async {
            final url = await controller.getUrl();
            if (url?.origin != siteOrigin) throw StateError('Invalid export service request');
            try {
              return await exportChannel.invokeMethod<bool>('stop') ?? false;
            } catch (_) {
              return false;
            }
          });
          controller.addJavaScriptHandler(handlerName: 'shareExport', callback: (args) async {
            final url = await controller.getUrl();
            if (url?.origin != siteOrigin || args.length != 2 || args[0] is! String) throw StateError('Invalid export request');
            final encoded = args[0] as String;
            if (encoded.length > 56 * 1024 * 1024) throw StateError('Export too large. Use Chrome for exports larger than 40 MB.');
            final extension = args[1] == 'mp4' ? 'mp4' : 'webm';
            final directory = await getTemporaryDirectory();
            final file = File('${directory.path}/voicecut_${DateTime.now().millisecondsSinceEpoch}.$extension');
            try {
              await file.writeAsBytes(base64Decode(encoded), flush: true);
              // Kept after sharing so the cloud app can finish reading the
              // whole file instead of only its first seconds.
              await Share.shareXFiles([XFile(file.path, mimeType: 'video/$extension')], subject: 'VoiceCut export');
            } catch (_) {
              if (await file.exists()) await file.delete();
              rethrow;
            }
            return true;
          });
          controller.addJavaScriptHandler(handlerName: 'saveExport', callback: (args) async {
            final url = await controller.getUrl();
            if (url?.origin != siteOrigin || args.length != 2 || args[0] is! String) throw StateError('Invalid export request');
            final encoded = args[0] as String;
            if (encoded.length > 56 * 1024 * 1024) throw StateError('Export too large for one message. Use the chunked transfer.');
            await _deliverVideoBytes(base64Decode(encoded), _transferExt(args[1]), 'save');
            return true;
          });
          controller.addJavaScriptHandler(handlerName: 'shareExportStart', callback: (args) async {
            final url = await controller.getUrl();
            if (url?.origin != siteOrigin || args.length != 3 || args[0] is! String || args[1] is! String || args[2] is! num) throw StateError('Invalid export request');
            final total = (args[2] as num).toInt();
            if (total <= 0 || total > 2 * 1024 * 1024 * 1024) throw StateError('Export size not supported.');
            final seq = _transferSeq++;
            final ext = _transferExt(args[0]);
            final id = 't${DateTime.now().millisecondsSinceEpoch}_$seq';
            final directory = await getTemporaryDirectory();
            final file = File('${directory.path}/voicecut_${DateTime.now().millisecondsSinceEpoch}_$seq.$ext');
            _transfers[id] = _ChunkedTransfer(
              extension: ext,
              action: args[1] == 'save' ? 'save' : 'share',
              total: total,
              file: file,
              sink: file.openWrite(),
            );
            return id;
          });
          controller.addJavaScriptHandler(handlerName: 'shareExportChunk', callback: (args) async {
            final url = await controller.getUrl();
            if (url?.origin != siteOrigin || args.length != 3 || args[0] is! String || args[1] is! num || args[2] is! String) throw StateError('Invalid export part');
            final transfer = _transfers[args[0] as String];
            if (transfer == null) throw StateError('Unknown export transfer');
            if ((args[1] as num).toInt() != transfer.nextIndex) throw StateError('Export parts arrived out of order');
            final part = base64Decode(args[2] as String);
            if (transfer.received + part.length > transfer.total) {
              _transfers.remove(args[0] as String);
              await transfer.discard();
              throw StateError('Export larger than announced');
            }
            transfer.sink.add(part);
            transfer.received += part.length;
            transfer.nextIndex++;
            if (transfer.nextIndex % 8 == 0) await transfer.sink.flush();
            return transfer.received;
          });
          controller.addJavaScriptHandler(handlerName: 'nativeExportAvailable', callback: (args) async {
            final url = await controller.getUrl();
            if (url?.origin != siteOrigin || args.isNotEmpty) return false;
            return await exportChannel.invokeMethod<bool>('nativeAvailable') ?? false;
          });
          controller.addJavaScriptHandler(handlerName: 'nativeExportStart', callback: (args) async {
            final url = await controller.getUrl();
            if (url?.origin != siteOrigin || args.length != 4 || args[0] is! String || args[1] is! List || args[2] is! num || args[3] is! num) throw StateError('Invalid native export request');
            final stems = args[1] as List;
            if (stems.length > 8) throw StateError('Native export supports up to eight added audio tracks');
            final adopted = <_ChunkedTransfer>[];
            Future<String> take(Object? id) async {
              if (id is! String) throw StateError('Invalid input transfer');
              final transfer = _transfers.remove(id);
              if (transfer == null) throw StateError('Missing input transfer');
              adopted.add(transfer);
              await transfer.finish();
              if (!transfer.complete) throw StateError('Input transfer is incomplete');
              return transfer.file.path;
            }
            try {
              final source = await take(args[0]);
              final inputs = <Map<String, Object?>>[];
              for (final value in stems) {
                if (value is! Map || value['startUs'] is! num || value['gain'] is! num || value['kind'] is! String) throw StateError('Invalid audio track');
                inputs.add({'file': await take(value['id']), 'startUs': (value['startUs'] as num).toInt(), 'gain': value['gain'], 'kind': value['kind'],
                  for (final key in ['trimStartUs', 'trimEndUs', 'fadeInUs', 'fadeOutUs']) key: (value[key] as num?)?.toInt() ?? 0});
              }
              final id = await exportChannel.invokeMethod<String>('nativeStart', {'source': source, 'stems': inputs, 'originalGain': args[2], 'duckGain': args[3]});
              if (id == null) throw StateError('Android export did not start');
              return id;
            } catch (_) {
              for (final transfer in adopted) { await transfer.discard(); }
              rethrow;
            }
          });
          for (final method in ['nativeStatus', 'nativeCancel', 'nativeOutput']) {
            controller.addJavaScriptHandler(handlerName: method, callback: (args) async {
              final url = await controller.getUrl();
              if (url?.origin != siteOrigin || args.length != 1 || args[0] is! String) throw StateError('Invalid native export request');
              if (method == 'nativeOutput') {
                final path = await exportChannel.invokeMethod<String>(method, {'id': args[0]});
                if (path == null) throw StateError('No completed native export');
                // Retain the completed export if saving fails so the user can retry.
                await Gal.putVideo(path, album: 'VoiceCut');
                return true;
              }
              return exportChannel.invokeMethod<Object?>(method, {'id': args[0]});
            });
          }
          controller.addJavaScriptHandler(handlerName: 'shareExportFinish', callback: (args) async {
            final url = await controller.getUrl();
            if (url?.origin != siteOrigin || args.length != 1 || args[0] is! String) throw StateError('Invalid export request');
            final transfer = _transfers.remove(args[0] as String);
            if (transfer == null) throw StateError('Unknown export transfer');
            await transfer.finish();
            if (!transfer.complete) {
              await transfer.discard();
              throw StateError('Export is incomplete');
            }
            await _deliverVideoFile(transfer.file, transfer.extension, transfer.action);
            return true;
          });
          controller.addJavaScriptHandler(handlerName: 'shareExportAbort', callback: (args) async {
            if (args.isNotEmpty && args[0] is String) {
              final transfer = _transfers.remove(args[0] as String);
              if (transfer != null) await transfer.discard();
            }
            return true;
          });
          controller.addJavaScriptHandler(handlerName: 'requestNotificationPermission', callback: (args) async {
            final url = await controller.getUrl();
            if (url?.origin != siteOrigin) throw StateError('Invalid notification request');
            final android = notificationsPlugin.resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>();
            return await android?.requestNotificationsPermission() ?? false;
          });
          // Settings on the page shows the installed version and can run the
          // same checked update flow as the toolbar button.
          controller.addJavaScriptHandler(handlerName: 'appVersion', callback: (args) async {
            final url = await controller.getUrl();
            if (url?.origin != siteOrigin) throw StateError('Invalid version request');
            final name = await UpdateService.installedVersionName();
            final code = await UpdateService.installedVersionCode();
            return name.isEmpty ? '' : '$name (build $code)';
          });
          controller.addJavaScriptHandler(handlerName: 'checkForUpdates', callback: (args) async {
            final url = await controller.getUrl();
            if (url?.origin != siteOrigin) throw StateError('Invalid update request');
            try {
              final info = await UpdateService.checkForUpdate();
              if (info == null) return 'VoiceCut is up to date.';
              if (mounted) await _showUpdateDialog(info);
              return 'Version ${info.versionName} is available. ${info.changelog}';
            } on UpdateException catch (error) {
              return error.message;
            }
          });
          controller.addJavaScriptHandler(handlerName: 'showNotification', callback: (args) async {
            final url = await controller.getUrl();
            if (url?.origin != siteOrigin || args.length != 2 || args[0] is! String || args[1] is! String) throw StateError('Invalid notification request');
            final title = (args[0] as String).trim();
            final body = (args[1] as String).trim();
            if (title.isEmpty || body.isEmpty || title.length > 100 || body.length > 500) throw StateError('Invalid notification text');
            final details = NotificationDetails(android: AndroidNotificationDetails(
              _jobChannel.id, _jobChannel.name,
              channelDescription: _jobChannel.description,
              importance: _jobChannel.importance, priority: Priority.high,
              playSound: true, enableVibration: true,
            ));
            // Same job type reuses its id, so finishing twice never stacks
            // two copies of the same alert.
            await notificationsPlugin.show(_notificationId(title), title, body, details);
            return true;
          });
        },
        onPermissionRequest: (controller, request) async {
          final trusted = request.origin.origin == siteOrigin;
          final captureResources = <PermissionResourceType>{
            PermissionResourceType.CAMERA,
            PermissionResourceType.MICROPHONE,
          };
          final supportedRequest = request.resources.isNotEmpty && request.resources.every(captureResources.contains);
          var granted = trusted && supportedRequest;
          if (granted && request.resources.contains(PermissionResourceType.CAMERA)) {
            granted = await Permission.camera.request().isGranted;
          }
          if (granted && request.resources.contains(PermissionResourceType.MICROPHONE)) {
            granted = await Permission.microphone.request().isGranted;
          }
          return PermissionResponse(resources: request.resources, action: granted ? PermissionResponseAction.GRANT : PermissionResponseAction.DENY);
        },
        onLoadStart: (controller, url) {
          if (mounted) setState(() { loading = true; error = null; });
        },
        onProgressChanged: (controller, progress) {
          // Keep the spinner honest while the page streams in, but never let a
          // stalled progress value trap TalkBack on the loading overlay.
          if (progress >= 100 && mounted && loading) {
            setState(() { loading = false; error = null; });
          }
        },
        onLoadStop: (controller, url) {
          _loadWatchdog?.cancel(); _loadWatchdog = null;
          if (mounted) setState(() { loading = false; error = null; });
          // Move TalkBack focus straight into the loaded app content instead of
          // leaving it on the reload/update bar.
          controller.evaluateJavascript(source: "try { var el = document.getElementById('main-content'); if (el) { if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex','-1'); el.focus({preventScroll:true}); } } catch (e) {}");
          // A reload while the toolbar is closed must not drop the reading
          // cursor back onto native chrome: hand it to the page again.
          if (_toolbarHidden) _requestContentFocus();
          SemanticsService.announce('VoiceCut editor loaded.', TextDirection.ltr);
        },
        onReceivedError: (controller, request, details) {
          _loadWatchdog?.cancel(); _loadWatchdog = null;
          if (request.isForMainFrame == true && mounted) setState(() { loading = false; error = 'Could not load the editor. Check your internet connection, then retry.'; });
          if (request.isForMainFrame == true) SemanticsService.announce('Could not load the editor. Check your internet connection, then tap Retry.', TextDirection.ltr);
        },
      ),
      if (loading) const Center(child: CircularProgressIndicator(semanticsLabel: 'Loading editor')),
      if (error != null) Center(child: SingleChildScrollView(child: Column(mainAxisSize: MainAxisSize.min, children: [
        Semantics(liveRegion: true, child: Padding(padding: const EdgeInsets.all(16), child: Text(error!, textAlign: TextAlign.center))),
        ElevatedButton(onPressed: retry, child: const Text('Retry')),
        // The page failed, so the web Settings screen is unreachable: keep the
        // same recovery actions here as native, reachable buttons.
        TextButton(onPressed: () => _checkForUpdates(), child: const Text('Check for updates')),
        TextButton(onPressed: () => UpdateService.openInBrowser(siteUrl), child: const Text('Open in browser')),
      ]))),
    ])),
      // After the page in reading order, so swiping goes: page content, then
      // the one button that brings the toolbar back.
      if (_toolbarHidden) _showToolbarBar(),
    ])),
  );
}
