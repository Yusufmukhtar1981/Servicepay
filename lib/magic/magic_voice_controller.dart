import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/foundation.dart';

enum MagicVoicePhase {
  ready,
  starting,
  recording,
  processing,
  review,
  responding,
  loadingSpeech,
  speaking,
  paused,
  interrupted,
  error,
}

abstract interface class MagicRecorderPort {
  Future<Stream<Uint8List>> start();
  Future<void> stop();
  Future<void> dispose();
}

abstract interface class MagicPlayerPort {
  Stream<bool> get completed;
  Future<void> play(Uint8List bytes);
  Future<void> pause();
  Future<void> resume();
  Future<void> stop();
  Future<void> dispose();
}

abstract interface class MagicVoiceApiPort {
  Future<String> transcribe(Uint8List wav, String language, String requestId);
  Future<Uint8List> synthesize(String text, String language, String requestId);
}

abstract interface class MagicVoiceSessionGuard {
  Future<void> checkSession();
}

class MagicVoiceSessionChanged implements Exception {
  const MagicVoiceSessionChanged();
}

/// Private, memory-only audio. No silence/partial-recognition event can finish
/// a recording. Only STOP or the absolute 60-second ceiling transcribes it.
/// OS interruptions discard capture rather than silently submitting a fragment.
class MagicVoiceController extends ChangeNotifier {
  MagicVoiceController({
    required this.recorder,
    required this.player,
    required this.api,
    required this.onTranscript,
    required this.newRequestId,
    this.onSessionChanged,
    Duration Function()? elapsed,
  }) : _elapsed = elapsed {
    _playback = player.completed.listen((_) {
      if (!_disposed && phase == MagicVoicePhase.speaking) {
        phase = MagicVoicePhase.ready;
        _notify();
      }
    });
  }

  static const maxSeconds = 60;
  static const maxPcmBytes = 16000 * 2 * maxSeconds;
  final MagicRecorderPort recorder;
  final MagicPlayerPort player;
  final MagicVoiceApiPort api;
  final Future<void> Function(String) onTranscript;
  final String Function() newRequestId;
  final VoidCallback? onSessionChanged;
  final Duration Function()? _elapsed;
  final Stopwatch _watch = Stopwatch();
  StreamSubscription<Uint8List>? _capture;
  StreamSubscription<bool>? _playback;
  Timer? _timer;
  final BytesBuilder _pcm = BytesBuilder(copy: true);
  int _bytes = 0;
  int _epoch = 0;
  int _speechEpoch = 0;
  bool _disposed = false;
  bool muted = false;
  int seconds = 0;
  String language = 'auto';
  String transcript = '';
  String? notice;
  MagicVoicePhase phase = MagicVoicePhase.ready;
  String? _lastResponseId;
  String? _cacheId;
  Uint8List? _cachedSpeech;
  String? _lastText;
  String _lastLanguage = 'en';
  String? _speechRequestId;
  bool get isRecording => phase == MagicVoicePhase.recording;
  bool get busy => <MagicVoicePhase>{
        MagicVoicePhase.starting,
        MagicVoicePhase.recording,
        MagicVoicePhase.processing,
        MagicVoicePhase.responding,
      }.contains(phase);
  bool get hasResponse => _lastText != null;
  String get timerLabel =>
      '${(seconds ~/ 60).toString().padLeft(2, '0')}:${(seconds % 60).toString().padLeft(2, '0')}';

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  Future<void> _checkSession() async {
    final client = api;
    if (client is MagicVoiceSessionGuard) {
      try {
        await (client as MagicVoiceSessionGuard).checkSession();
      } catch (_) {
        _cachedSpeech = null;
        _lastText = null;
        transcript = '';
        onSessionChanged?.call();
        rethrow;
      }
    }
  }

  Future<void> startRecording() async {
    if (_disposed || busy) return;
    final epoch = ++_epoch;
    phase = MagicVoicePhase.starting;
    notice = null;
    transcript = '';
    _pcm.clear();
    _bytes = 0;
    seconds = 0;
    _notify();
    try {
      await stopSpeech(); // Must release playback before opening microphone.
      await _checkSession();
      if (_disposed || epoch != _epoch) return;
      final stream = await recorder.start();
      if (_disposed || epoch != _epoch) {
        await recorder.stop();
        return;
      }
      _watch
        ..reset()
        ..start();
      phase = MagicVoicePhase.recording;
      _capture = stream.listen(
          (chunk) {
            if (!isRecording || epoch != _epoch) return;
            final remaining = maxPcmBytes - _bytes;
            final take = chunk.length > remaining ? remaining : chunk.length;
            if (take > 0) {
              _pcm.add(chunk.sublist(0, take));
              _bytes += take;
            }
            if (_bytes >= maxPcmBytes) {
              seconds = maxSeconds;
              unawaited(stopRecording());
            }
          },
          onError: (_) => unawaited(interrupt()),
          onDone: () {
            if (isRecording) unawaited(interrupt());
          });
      _timer = Timer.periodic(const Duration(milliseconds: 100), (_) {
        if (!isRecording) return;
        final elapsed = _elapsed?.call() ?? _watch.elapsed;
        final value = elapsed.inSeconds.clamp(0, maxSeconds);
        if (seconds != value) {
          seconds = value;
          _notify();
        }
        if (elapsed >= const Duration(seconds: maxSeconds)) {
          unawaited(stopRecording());
        }
      });
      _notify();
    } catch (_) {
      if (!_disposed && epoch == _epoch) {
        phase = MagicVoicePhase.error;
        notice =
            'Microphone unavailable. Check permission or type your request.';
        _notify();
      }
    }
  }

  Future<void> stopRecording() async {
    if (!isRecording || _disposed) return;
    final epoch = _epoch;
    phase = MagicVoicePhase.processing; // Claim STOP before awaiting plugin.
    _timer?.cancel();
    _timer = null;
    _watch.stop();
    _notify();
    try {
      await recorder.stop();
      await _capture?.cancel();
      _capture = null;
      if (_disposed || epoch != _epoch) return;
      final pcm = _pcm.takeBytes();
      _bytes = 0;
      if (pcm.length < 3200 || !pcm.any((b) => b != 0)) {
        throw const FormatException('Empty audio');
      }
      final result =
          await api.transcribe(magicPcmWav(pcm), language, newRequestId());
      if (_disposed || epoch != _epoch) return;
      transcript = result.trim();
      if (transcript.isEmpty) throw const FormatException('Empty transcript');
      phase = MagicVoicePhase.review;
      notice =
          'Review and edit your words, then send. Nothing has been submitted to Magic.';
    } catch (error) {
      if (_disposed || epoch != _epoch) return;
      if (error is MagicVoiceSessionChanged) {
        _cachedSpeech = null;
        _lastText = null;
        transcript = '';
        onSessionChanged?.call();
      }
      phase = MagicVoicePhase.error;
      notice =
          'Voice could not be transcribed. Nothing was submitted. Please record again or type.';
    } finally {
      // A cancelled request may finish after the next recording has started.
      if (epoch == _epoch) _pcm.clear();
      _notify();
    }
  }

  Future<void> cancelRecording() async {
    if (_disposed) return;
    final epoch = ++_epoch;
    phase = MagicVoicePhase.processing;
    _timer?.cancel();
    _timer = null;
    _watch.stop();
    try {
      await _capture?.cancel();
    } catch (_) {/* best-effort release */}
    _capture = null;
    try {
      await recorder.stop();
    } catch (_) {/* best-effort release */}
    if (_disposed || epoch != _epoch) return;
    _pcm.clear();
    _bytes = 0;
    transcript = '';
    phase = MagicVoicePhase.ready;
    notice = 'Recording cancelled. Nothing was submitted.';
    _notify();
  }

  Future<void> interrupt() async {
    await cancelRecording();
    final epoch = _epoch;
    await stopSpeech();
    if (_disposed || epoch != _epoch) return;
    phase = MagicVoicePhase.interrupted;
    notice = 'Audio was interrupted. No partial request was submitted.';
    _notify();
  }

  Future<void> submitTranscript(String edited) async {
    final text = edited.trim();
    if (_disposed ||
        phase != MagicVoicePhase.review ||
        text.isEmpty ||
        text.length > 2000) {
      return;
    }
    final epoch = _epoch;
    transcript = '';
    phase = MagicVoicePhase.responding;
    notice = null;
    _notify();
    try {
      await _checkSession();
      if (_disposed || epoch != _epoch) return;
      await onTranscript(text);
    } catch (_) {
      if (!_disposed && epoch == _epoch) {
        notice = 'Magic could not process this request. Please try typing.';
      }
    } finally {
      if (!_disposed &&
          epoch == _epoch &&
          phase == MagicVoicePhase.responding) {
        phase = MagicVoicePhase.ready;
      }
      _notify();
    }
  }

  Future<void> speakResponse(String id, String text, String responseLanguage,
      {bool replay = false}) async {
    if (_disposed ||
        isRecording ||
        phase == MagicVoicePhase.starting ||
        phase == MagicVoicePhase.processing ||
        phase == MagicVoicePhase.review ||
        (!replay && id == _lastResponseId)) {
      return;
    }
    if (_lastResponseId != id) _speechRequestId = newRequestId();
    _lastResponseId = id;
    _lastText = text;
    _lastLanguage = responseLanguage;
    if (muted) {
      _notify();
      return;
    }
    final epoch = ++_speechEpoch;
    try {
      await player.stop();
      await _checkSession();
      if (_disposed || epoch != _speechEpoch) return;
      phase = MagicVoicePhase.loadingSpeech;
      _notify();
      final bytes = _cacheId == id && _cachedSpeech != null
          ? _cachedSpeech!
          : await api.synthesize(text, responseLanguage, _speechRequestId!);
      await _checkSession();
      if (_disposed || epoch != _speechEpoch || muted) return;
      _cachedSpeech = bytes;
      _cacheId = id;
      phase = MagicVoicePhase.speaking;
      _notify();
      await player.play(bytes);
    } catch (error) {
      if (_disposed || epoch != _speechEpoch) return;
      if (error is MagicVoiceSessionChanged) {
        _cachedSpeech = null;
        _lastText = null;
        transcript = '';
        onSessionChanged?.call();
      }
      phase = MagicVoicePhase.error;
      notice =
          'Spoken reply unavailable. You can still read and use Magic. Check connection or the daily voice budget.';
      _notify();
    }
  }

  Future<void> replay() async {
    if (_lastText != null && _lastResponseId != null && !busy) {
      await speakResponse(_lastResponseId!, _lastText!, _lastLanguage,
          replay: true);
    }
  }

  Future<void> pause() async {
    if (phase != MagicVoicePhase.speaking) return;
    final epoch = _speechEpoch;
    await player.pause();
    if (_disposed || epoch != _speechEpoch || phase != MagicVoicePhase.speaking) {
      return;
    }
    phase = MagicVoicePhase.paused;
    _notify();
  }

  Future<void> resume() async {
    if (phase != MagicVoicePhase.paused || muted) return;
    final epoch = _speechEpoch;
    await player.resume();
    if (_disposed || epoch != _speechEpoch || phase != MagicVoicePhase.paused) {
      return;
    }
    phase = MagicVoicePhase.speaking;
    _notify();
  }

  Future<void> stopSpeech() async {
    final epoch = ++_speechEpoch;
    try {
      await player.stop();
    } catch (_) {
      if (!_disposed && epoch == _speechEpoch) {
        phase = MagicVoicePhase.error;
        notice =
            'Audio could not be stopped. Please close Magic before recording.';
        _notify();
      }
      return;
    }
    if (_disposed || epoch != _speechEpoch) return;
    if (<MagicVoicePhase>{
      MagicVoicePhase.speaking,
      MagicVoicePhase.paused,
      MagicVoicePhase.loadingSpeech
    }.contains(phase)) {
      phase = MagicVoicePhase.ready;
    }
    _notify();
  }

  Future<void> toggleMute() async {
    muted = !muted;
    if (muted) await stopSpeech();
    _notify();
  }

  @override
  void dispose() {
    _disposed = true;
    ++_epoch;
    ++_speechEpoch;
    _timer?.cancel();
    _watch.stop();
    _pcm.clear();
    _cachedSpeech = null;
    _lastText = null;
    transcript = '';
    unawaited(_capture?.cancel() ?? Future<void>.value());
    unawaited(_playback?.cancel() ?? Future<void>.value());
    unawaited(recorder.dispose());
    unawaited(player.dispose());
    super.dispose();
  }
}

Uint8List magicPcmWav(Uint8List pcm) {
  if (pcm.length > MagicVoiceController.maxPcmBytes || pcm.length.isOdd) {
    throw const FormatException('Invalid PCM length');
  }
  final bytes = Uint8List(44 + pcm.length);
  final data = ByteData.sublistView(bytes);
  void tag(int offset, String value) =>
      bytes.setRange(offset, offset + value.length, value.codeUnits);
  tag(0, 'RIFF');
  data.setUint32(4, 36 + pcm.length, Endian.little);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  data.setUint32(16, 16, Endian.little);
  data.setUint16(20, 1, Endian.little);
  data.setUint16(22, 1, Endian.little);
  data.setUint32(24, 16000, Endian.little);
  data.setUint32(28, 32000, Endian.little);
  data.setUint16(32, 2, Endian.little);
  data.setUint16(34, 16, Endian.little);
  tag(36, 'data');
  data.setUint32(40, pcm.length, Endian.little);
  bytes.setRange(44, bytes.length, pcm);
  return bytes;
}
