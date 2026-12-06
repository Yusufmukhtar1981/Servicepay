import 'package:flutter/services.dart';

/// Optional spoken guidance via a native bridge (no paid speech service).
/// Only called on an explicit tap, only with Magic's own non-sensitive
/// guidance text (never customer input, numbers or identity data).
///
/// Spoken replies are NOT shipped: no verified speech capability exists, so
/// this defaults to unavailable and no button is shown. A future verified AI
/// speech capability must opt in explicitly with [verifiedCapability].
class MagicSpeech {
  MagicSpeech({MethodChannel? channel, this.verifiedCapability = false})
      : _channel = channel ?? const MethodChannel('servicepay/magic_speech');

  final MethodChannel _channel;

  /// Must be explicitly set by a verified capability; never inferred.
  final bool verifiedCapability;
  bool _missing = false;

  /// False unless explicitly verified and the platform has not reported a
  /// missing implementation. The UI hides the action when false.
  bool get supported => verifiedCapability && !_missing;

  /// Returns true only if the platform accepted the request.
  Future<bool> speak(String text, {required bool hausa}) async {
    if (!supported) return false;
    final String safe = magicSpeakable(text);
    if (safe.isEmpty) return false;
    try {
      final Object? ok = await _channel.invokeMethod<Object?>(
          'speak', <String, String>{'text': safe, 'language': hausa ? 'ha' : 'en'});
      return ok != false;
    } on MissingPluginException {
      _missing = true;
      return false;
    } on PlatformException {
      return false;
    }
  }

  Future<void> stop() async {
    if (!supported) return;
    try {
      await _channel.invokeMethod<void>('stop');
    } on MissingPluginException {
      _missing = true;
    } on PlatformException {
      // Nothing to stop.
    }
  }
}

/// Strips any digit run of 4+ (phones, meters, references, amounts) so only
/// generic guidance is ever spoken. Bounded length.
String magicSpeakable(String text) {
  final String s = text
      .replaceAll(RegExp(r'\d[\d ,.-]{2,}\d'), '')
      .replaceAll(RegExp(r'\s{2,}'), ' ')
      .trim();
  return s.length > 400 ? s.substring(0, 400) : s;
}
