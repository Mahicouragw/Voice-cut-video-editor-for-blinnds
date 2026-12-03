import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:voicecut_studio/app_updater.dart';

void main() {
  Map<String, Object?> manifest({int code = 23, String name = '2.43.0'}) => {
        'version_name': name,
        'version_code': code,
        'title': 'Update to the latest version',
        'changelog': 'Remove silence between clips.',
        'apk_url': 'https://github.com/Mahicouragw/Voice-cut-video-editor-for-blinnds/releases/download/v$name/voicecut-studio-$name-release.apk',
        'force_update': false,
      };

  test('a newer build is offered with its notes', () {
    final info = UpdateInfo.fromManifest(jsonEncode(manifest()), 22);
    expect(info, isNotNull);
    expect(info!.versionName, '2.43.0');
    expect(info.versionCode, 23);
    expect(info.title, 'Update to the latest version');
    expect(info.changelog, 'Remove silence between clips.');
    expect(info.forceUpdate, isFalse);
    expect(info.apkUrl, endsWith('.apk'));
  });

  test('the same or an older build is not offered', () {
    expect(UpdateInfo.fromManifest(jsonEncode(manifest()), 23), isNull);
    expect(UpdateInfo.fromManifest(jsonEncode(manifest()), 24), isNull);
  });

  test('force_update is honoured', () {
    final body = manifest()..['force_update'] = true;
    expect(UpdateInfo.fromManifest(jsonEncode(body), 1)!.forceUpdate, isTrue);
    // Anything other than a real true stays optional.
    final loose = manifest()..['force_update'] = 'yes';
    expect(UpdateInfo.fromManifest(jsonEncode(loose), 1)!.forceUpdate, isFalse);
  });

  test('a broken or incomplete manifest means no update, never a crash', () {
    for (final body in [
      'not json',
      '[]',
      '{}',
      jsonEncode({'version_name': '', 'version_code': 23, 'apk_url': 'https://x/y.apk'}),
      jsonEncode({'version_name': '2.43.0', 'version_code': '23', 'apk_url': 'https://x/y.apk'}),
      jsonEncode({'version_name': '2.43.0', 'version_code': 23}),
      jsonEncode({'version_name': '2.43.0', 'version_code': 23, 'apk_url': 'javascript:alert(1)'}),
      jsonEncode({'version_name': '2.43.0', 'version_code': 23, 'apk_url': 'not a url'}),
    ]) {
      expect(UpdateInfo.fromManifest(body, 1), isNull, reason: body);
    }
  });

  test('mirror links are kept and unusable ones are dropped', () {
    final body = manifest()
      ..['apk_fallbacks'] = [
        'https://mahicouragw.github.io/Voice-cut-video-editor-for-blinnds/downloads/voicecut-studio-2.43.1-release.apk',
        'javascript:alert(1)',
        'not a url',
        'https://example.com/mirror.apk',
      ];
    final info = UpdateInfo.fromManifest(jsonEncode(body), 1)!;
    expect(info.apkUrl, startsWith('https://github.com/'));
    expect(info.apkUrls.length, 3);
    expect(info.apkUrls[1], contains('mahicouragw.github.io'));
    expect(info.apkUrls.last, 'https://example.com/mirror.apk');
  });

  test('a missing title or changelog still gives a usable panel', () {
    final body = manifest()
      ..['title'] = '   '
      ..remove('changelog');
    final info = UpdateInfo.fromManifest(jsonEncode(body), 1);
    expect(info!.title, 'Update to the latest version');
    expect(info.changelog, '');
  });
}
