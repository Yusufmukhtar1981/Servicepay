import 'dart:io';

/// Produces a reviewable native manifest candidate without touching the
/// original, signing configuration, package ID or backup.
String prepareMagicManifest(String xml) {
  if (!xml.contains('<manifest') ||
      !xml.contains(
          'xmlns:android="http://schemas.android.com/apk/res/android"') ||
      !xml.contains('<application')) {
    throw const FormatException('Expected an existing Android app manifest.');
  }
  var result = xml;
  for (final permission in ['RECORD_AUDIO', 'INTERNET']) {
    if (!result.contains('android.permission.$permission')) {
      final position = result.indexOf('<application');
      result = '${result.substring(0, position)}'
          '<uses-permission android:name="android.permission.$permission"/>\n'
          '${result.substring(position)}';
    }
  }
  if (!result.contains('android.speech.RecognitionService')) {
    const intent =
        '<intent><action android:name="android.speech.RecognitionService"/></intent>';
    if (result.contains('</queries>')) {
      result = result.replaceFirst('</queries>', '$intent\n</queries>');
    } else if (RegExp(r'<queries\s*/>').hasMatch(result)) {
      result = result.replaceFirst(
          RegExp(r'<queries\s*/>'), '<queries>$intent</queries>');
    } else {
      result = result.replaceFirst(
          '<application', '<queries>$intent</queries>\n<application');
    }
  }
  return result;
}

void main(List<String> args) {
  if (args.length != 2) {
    stderr.writeln(
        'Usage: dart run tool/magic_android_manifest.dart INPUT_MANIFEST NEW_OUTPUT_FILE');
    exitCode = 64;
    return;
  }
  final input = File(args[0]);
  final output = File(args[1]);
  if (input.absolute.path == output.absolute.path || output.existsSync()) {
    stderr.writeln(
        'Refusing to overwrite an existing file. Choose a new review output.');
    exitCode = 64;
    return;
  }
  output.writeAsStringSync(prepareMagicManifest(input.readAsStringSync()));
  stdout.writeln(
      'Prepared manifest candidate for local review. No source manifest was modified.');
}
