import 'magic_input.dart';

MagicInput createInput() => _UnsupportedInput();

class _UnsupportedInput implements MagicInput {
  @override
  Future<String?> listenEnglish() async => throw const MagicInputException(
      'Voice input is available in the Android app. Please type your request here.');
  @override
  Future<String?> scanBill() async => throw const MagicInputException(
      'On-device bill scanning is available in the Android app. You can type your request here.');
  @override
  Future<void> stop() async {}
  @override
  void dispose() {}
}
