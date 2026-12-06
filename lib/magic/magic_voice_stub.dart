import 'dart:typed_data';
import 'magic_voice_controller.dart';

MagicRecorderPort createRecorder() => _UnavailableRecorder();
MagicPlayerPort createPlayer() => _UnavailablePlayer();
bool get voiceSupported => false;

class _UnavailableRecorder implements MagicRecorderPort {
  @override
  Future<Stream<Uint8List>> start() async =>
      throw UnsupportedError('Use the Android app or type your request.');
  @override
  Future<void> stop() async {}
  @override
  Future<void> dispose() async {}
}

class _UnavailablePlayer implements MagicPlayerPort {
  @override
  Stream<bool> get completed => const Stream<bool>.empty();
  @override
  Future<void> play(Uint8List bytes) async =>
      throw UnsupportedError('Android audio required');
  @override
  Future<void> pause() async {}
  @override
  Future<void> resume() async {}
  @override
  Future<void> stop() async {}
  @override
  Future<void> dispose() async {}
}
