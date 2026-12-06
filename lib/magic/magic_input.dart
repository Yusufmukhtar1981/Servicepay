import 'magic_input_stub.dart' if (dart.library.io) 'magic_input_mobile.dart'
    as platform;

/// Acquisition only: never persists recognized text or sends a payment.
abstract class MagicInput {
  Future<String?> listenEnglish();
  Future<String?> scanBill();
  Future<void> stop();
  void dispose();
}

/// Optional capability: locale-aware listening. Hausa is used only when the
/// device actually reports a Hausa speech locale; otherwise English is used and
/// [MagicHeard.hausaLocale] is false so the UI can say so honestly.
abstract interface class MagicMultilingualInput {
  Future<MagicHeard?> listen({required bool preferHausa});
}

class MagicHeard {
  const MagicHeard(this.text, {required this.hausaLocale});
  final String text;
  final bool hausaLocale;
}

class MagicInputException implements Exception {
  const MagicInputException(this.message);
  final String message;
}

MagicInput createMagicInput() => platform.createInput();
