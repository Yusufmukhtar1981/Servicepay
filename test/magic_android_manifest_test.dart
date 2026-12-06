import 'package:flutter_test/flutter_test.dart';
import '../tool/magic_android_manifest.dart';

void main() {
  const manifest =
      '''<manifest xmlns:android="http://schemas.android.com/apk/res/android">
<queries><intent><action android:name="android.intent.action.PROCESS_TEXT"/></intent></queries>
<uses-permission android:name="android.permission.POST_NOTIFICATIONS"/>
<application android:label="ServicePay"><activity android:name=".MainActivity"/></application>
</manifest>''';
  test('native overlay preserves existing permissions, identity and queries',
      () {
    final result = prepareMagicManifest(manifest);
    expect(result, contains('android.permission.RECORD_AUDIO'));
    expect(result, contains('android.permission.INTERNET'));
    expect(result, contains('android.speech.RecognitionService'));
    expect(result, contains('android.intent.action.PROCESS_TEXT'));
    expect(result, contains('android.permission.POST_NOTIFICATIONS'));
    expect(result, contains('android:label="ServicePay"'));
    expect(result, contains('android:name=".MainActivity"'));
    expect(RegExp('<queries>').allMatches(result).length, 1);
    expect(prepareMagicManifest(result), result);
  });
  test('adds a query block only when needed', () {
    final result = prepareMagicManifest(
        manifest.replaceFirst(RegExp(r'<queries>.*</queries>'), ''));
    expect(RegExp('<queries>').allMatches(result).length, 1);
  });
  test('handles empty query blocks', () {
    final result = prepareMagicManifest(
        manifest.replaceFirst(RegExp(r'<queries>.*</queries>'), '<queries/>'));
    expect(RegExp('<queries>').allMatches(result).length, 1);
    expect(result, contains('android.speech.RecognitionService'));
  });
  test('rejects a non-manifest input', () {
    expect(() => prepareMagicManifest('<xml/>'), throwsFormatException);
  });
}
