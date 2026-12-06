import 'dart:async';
import 'dart:io';
import 'dart:typed_data';
import 'package:audioplayers/audioplayers.dart';
import 'package:record/record.dart';
import 'magic_voice_controller.dart';

MagicRecorderPort createRecorder() => _AndroidRecorder();
MagicPlayerPort createPlayer() => _VoicePlayer();
bool get voiceSupported => Platform.isAndroid;

class _AndroidRecorder implements MagicRecorderPort {
  AudioRecorder? _recorder;
  bool _closed = false;
  @override
  Future<Stream<Uint8List>> start() async {
    if (!Platform.isAndroid || _closed) {
      throw UnsupportedError('Android recording required');
    }
    final recorder = _recorder ??= AudioRecorder();
    if (!await recorder.hasPermission()) {
      throw StateError('Microphone permission denied');
    }
    return recorder.startStream(const RecordConfig(
      encoder: AudioEncoder.pcm16bits,
      sampleRate: 16000,
      numChannels: 1,
      autoGain: true,
      echoCancel: true,
      noiseSuppress: true,
    ));
  }

  @override
  Future<void> stop() async {
    await _recorder?.stop();
  }

  @override
  Future<void> dispose() async {
    _closed = true;
    await _recorder?.dispose();
    _recorder = null;
  }
}

class _VoicePlayer implements MagicPlayerPort {
  final _completed = StreamController<bool>.broadcast();
  AudioPlayer? _player;
  StreamSubscription<void>? _completion;
  bool _closed = false;
  int _epoch = 0;
  @override
  Stream<bool> get completed => _completed.stream;
  @override
  Future<void> play(Uint8List bytes) async {
    if (_closed) return;
    await stop();
    final epoch = _epoch;
    final player = _player = AudioPlayer();
    _completion = player.onPlayerComplete.listen((_) {
      if (!_closed && epoch == _epoch) _completed.add(true);
    });
    await player.setAudioContext(AudioContext(
        android: const AudioContextAndroid(
      contentType: AndroidContentType.speech,
      usageType: AndroidUsageType.media,
      audioFocus: AndroidAudioFocus.gainTransient,
    )));
    if (!_closed && epoch == _epoch) {
      await player.play(BytesSource(bytes, mimeType: 'audio/mpeg'));
    }
  }

  @override
  Future<void> pause() async {
    await _player?.pause();
  }

  @override
  Future<void> resume() async {
    await _player?.resume();
  }

  @override
  Future<void> stop() async {
    ++_epoch;
    final old = _player;
    _player = null;
    await _completion?.cancel();
    _completion = null;
    await old?.dispose(); // Releases focus before microphone capture.
  }

  @override
  Future<void> dispose() async {
    _closed = true;
    await stop();
    await _completed.close();
  }
}
