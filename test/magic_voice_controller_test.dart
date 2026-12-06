import 'dart:async';
import 'dart:typed_data';
import 'package:flutter_test/flutter_test.dart';
import 'package:servicepay_app/magic/magic_voice_controller.dart';

// These exercise audio orchestration, not Flutter frames or real elapsed
// recording time. Use a supplied elapsed clock and the real async event queue:
// plugin-like Stream cancellation must not wait on a widget fake-clock pump.
class AudioPump {
  Future<void> pump([Duration? elapsed]) => Future<void>.delayed(
      elapsed == null ? Duration.zero : const Duration(milliseconds: 120));
}

void audioTest(String name, Future<void> Function(AudioPump) body,
    {Timeout? timeout}) {
  test(name, () => body(AudioPump()),
      timeout: timeout ?? const Timeout(Duration(seconds: 8)));
}

class Recorder implements MagicRecorderPort {
  StreamController<Uint8List>? stream;
  int starts = 0, stops = 0;
  @override
  Future<Stream<Uint8List>> start() async {
    starts++;
    stream = StreamController<Uint8List>();
    return stream!.stream;
  }

  void audio() => stream!.add(Uint8List.fromList(List<int>.filled(3200, 1)));
  @override
  Future<void> stop() async {
    stops++;
  }

  @override
  Future<void> dispose() async {
    await stream?.close();
  }
}

class Player implements MagicPlayerPort {
  int plays = 0, stops = 0, pauses = 0, resumes = 0;
  final done = StreamController<bool>.broadcast();
  @override
  Stream<bool> get completed => done.stream;
  @override
  Future<void> play(Uint8List b) async {
    plays++;
  }

  @override
  Future<void> stop() async {
    stops++;
  }

  @override
  Future<void> pause() async {
    pauses++;
  }

  @override
  Future<void> resume() async {
    resumes++;
  }

  @override
  Future<void> dispose() async {
    await done.close();
  }
}

class VoiceApi implements MagicVoiceApiPort {
  int transcriptions = 0, syntheses = 0;
  String text = 'Magic, ina son MTN data 2GB please';
  Completer<String>? lateTranscript;
  Completer<Uint8List>? lateSpeech;
  bool fail = false;
  final List<String> languages = [], ids = [];
  @override
  Future<String> transcribe(Uint8List b, String language, String id) async {
    transcriptions++;
    languages.add(language);
    expect(String.fromCharCodes(b.sublist(0, 4)), 'RIFF');
    if (fail) throw StateError('offline');
    return lateTranscript?.future ?? text;
  }

  @override
  Future<Uint8List> synthesize(String text, String language, String id) async {
    syntheses++;
    ids.add(id);
    if (fail) throw StateError('offline');
    return lateSpeech?.future ?? Uint8List(300);
  }
}

class SessionVoiceApi extends VoiceApi implements MagicVoiceSessionGuard {
  bool active = true;
  @override
  Future<void> checkSession() async {
    if (!active) throw const MagicVoiceSessionChanged();
  }
}

void main() {
  audioTest(
      'logout before Send wipes the reviewed transcript without submitting',
      (tester) async {
    final api = SessionVoiceApi();
    var submitted = false, cleared = false;
    final c = MagicVoiceController(
        recorder: Recorder(),
        player: Player(),
        api: api,
        onTranscript: (_) async {
          submitted = true;
        },
        onSessionChanged: () {
          cleared = true;
        },
        newRequestId: () => 'a' * 24);
    c.phase = MagicVoicePhase.review;
    c.transcript = 'Private old transcript';
    api.active = false;
    await c.submitTranscript(c.transcript);
    expect(submitted, false);
    expect(c.transcript, '');
    expect(cleared, true);
    c.dispose();
    await tester.pump();
  });
  for (final duration in [5, 20, 45, 59]) {
    audioTest(
        '$duration simulated seconds and long silence never auto-stop or submit',
        (tester) async {
      final r = Recorder(), p = Player(), api = VoiceApi();
      var elapsed = Duration.zero, sends = 0;
      final c = MagicVoiceController(
          recorder: r,
          player: p,
          api: api,
          onTranscript: (_) async {
            sends++;
          },
          newRequestId: () => 'a' * 24,
          elapsed: () => elapsed);
      await c.startRecording();
      r.audio();
      await tester.pump();
      elapsed = Duration(seconds: duration);
      await tester.pump(Duration(seconds: duration));
      expect(c.isRecording, true);
      expect(c.seconds, duration);
      expect(api.transcriptions, 0);
      expect(sends, 0);
      await c.stopRecording();
      expect(c.phase, MagicVoicePhase.review);
      expect(api.transcriptions, 1);
      expect(sends, 0);
      await c.submitTranscript(c.transcript);
      expect(sends, 1);
      c.dispose();
      await tester.pump();
    }, timeout: const Timeout(Duration(seconds: 8)));
  }
  audioTest('60-second limit transcribes once and waits for review',
      (tester) async {
    final r = Recorder(), p = Player(), api = VoiceApi();
    var elapsed = Duration.zero;
    final c = MagicVoiceController(
        recorder: r,
        player: p,
        api: api,
        onTranscript: (_) async => fail('No automatic submission'),
        newRequestId: () => 'a' * 24,
        elapsed: () => elapsed);
    await c.startRecording();
    r.audio();
    await tester.pump();
    elapsed = const Duration(seconds: 60);
    await tester.pump(const Duration(seconds: 60));
    await tester.pump();
    expect(c.seconds, 60);
    expect(c.phase, MagicVoicePhase.review);
    expect(api.transcriptions, 1);
    await c.stopRecording();
    expect(api.transcriptions, 1);
    c.dispose();
    await tester.pump();
  });
  audioTest(
      'CANCEL and a recognizer-independent stream interruption submit nothing',
      (tester) async {
    final r = Recorder(), p = Player(), api = VoiceApi();
    final c = MagicVoiceController(
        recorder: r,
        player: p,
        api: api,
        onTranscript: (_) async => fail('No automatic submission'),
        newRequestId: () => 'a' * 24);
    await c.startRecording();
    r.audio();
    await tester.pump();
    await c.cancelRecording();
    expect(api.transcriptions, 0);
    expect(c.transcript, '');
    await c.startRecording();
    r.audio();
    await r.stream!.close();
    await tester.pump();
    expect(c.phase, MagicVoicePhase.interrupted);
    expect(api.transcriptions, 0);
    c.dispose();
    await tester.pump();
  });
  audioTest('Hausa, English and mixed transcripts stay editable until Send',
      (tester) async {
    for (final language in ['ha', 'en', 'auto']) {
      final r = Recorder(), p = Player(), api = VoiceApi();
      final sent = <String>[];
      final c = MagicVoiceController(
          recorder: r,
          player: p,
          api: api,
          onTranscript: (s) async {
            sent.add(s);
          },
          newRequestId: () => 'a' * 24);
      c.language = language;
      await c.startRecording();
      r.audio();
      await tester.pump();
      await c.stopRecording();
      expect(api.languages.single, language);
      expect(sent, isEmpty);
      await c.submitTranscript('reviewed and corrected');
      expect(sent.single, 'reviewed and corrected');
      c.dispose();
      await tester.pump();
    }
  });
  audioTest(
      'speaks once, pauses, resumes, caches replay and stops before microphone',
      (tester) async {
    final r = Recorder(), p = Player(), api = VoiceApi();
    final c = MagicVoiceController(
        recorder: r,
        player: p,
        api: api,
        onTranscript: (_) async {},
        newRequestId: () => 'a' * 24);
    await c.speakResponse('reply1', 'Wane network?', 'ha');
    await c.speakResponse('reply1', 'Wane network?', 'ha');
    expect(p.plays, 1);
    expect(api.syntheses, 1);
    await c.pause();
    expect(c.phase, MagicVoicePhase.paused);
    await c.resume();
    expect(c.phase, MagicVoicePhase.speaking);
    await c.stopSpeech();
    await c.replay();
    expect(p.plays, 2);
    expect(api.syntheses, 1);
    final previousStops = p.stops;
    await c.startRecording();
    expect(p.stops, greaterThan(previousStops));
    expect(r.starts, 1);
    expect(c.isRecording, true);
    await c.cancelRecording();
    await c.toggleMute();
    await c.speakResponse('reply2', 'Which network?', 'en');
    expect(api.syntheses, 1);
    c.dispose();
    await tester.pump();
  });
  audioTest(
      'late transcription cannot erase the next recording or submit a cancelled clip',
      (tester) async {
    final r = Recorder(), p = Player(), api = VoiceApi();
    api.lateTranscript = Completer<String>();
    final c = MagicVoiceController(
        recorder: r,
        player: p,
        api: api,
        onTranscript: (_) async => fail('No automatic submission'),
        newRequestId: () => 'a' * 24);
    await c.startRecording();
    r.audio();
    await tester.pump();
    final pending = c.stopRecording();
    await tester.pump();
    await c.cancelRecording();
    await c.startRecording();
    r.audio();
    await tester.pump();
    api.lateTranscript!.complete('old account text');
    await pending;
    expect(c.isRecording, true);
    expect(c.transcript, '');
    api.lateTranscript = null;
    await c.stopRecording();
    expect(c.phase, MagicVoicePhase.review);
    c.dispose();
    await tester.pump();
  });
  audioTest(
      'late synthesis after recording starts never plays into the microphone',
      (tester) async {
    final r = Recorder(), p = Player(), api = VoiceApi();
    api.lateSpeech = Completer<Uint8List>();
    final c = MagicVoiceController(
        recorder: r,
        player: p,
        api: api,
        onTranscript: (_) async {},
        newRequestId: () => 'a' * 24);
    final pending = c.speakResponse('reply', 'Which network?', 'en');
    await tester.pump();
    await c.startRecording();
    api.lateSpeech!.complete(Uint8List(300));
    await pending;
    expect(p.plays, 0);
    expect(c.isRecording, true);
    await c.cancelRecording();
    c.dispose();
    await tester.pump();
  });
  audioTest('offline or empty recordings never submit to Magic',
      (tester) async {
    final r = Recorder(), p = Player(), api = VoiceApi();
    final c = MagicVoiceController(
        recorder: r,
        player: p,
        api: api,
        onTranscript: (_) async => fail('No submission'),
        newRequestId: () => 'a' * 24);
    await c.startRecording();
    await c.stopRecording();
    expect(api.transcriptions, 0);
    expect(c.phase, MagicVoicePhase.error);
    api.fail = true;
    await c.startRecording();
    r.audio();
    await tester.pump();
    await c.stopRecording();
    expect(c.phase, MagicVoicePhase.error);
    c.dispose();
    await tester.pump();
  });
}
