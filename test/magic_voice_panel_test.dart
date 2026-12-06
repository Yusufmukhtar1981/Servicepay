import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:servicepay_app/magic/magic_voice_controller.dart';
import 'package:servicepay_app/magic/magic_voice_panel.dart';
import 'magic_voice_controller_test.dart' show Recorder, Player, VoiceApi;

void main() {
  for (final scale in [1.0, 2.0]) {
    testWidgets(
        'voice controls fit 320px at text scale $scale with reduced motion',
        (tester) async {
      tester.view.resetPhysicalSize();
      tester.view.physicalSize = const Size(320, 900);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      final c = MagicVoiceController(
          recorder: Recorder(),
          player: Player(),
          api: VoiceApi(),
          onTranscript: (_) async {},
          newRequestId: () => 'reference-12345678');
      await tester.pumpWidget(MaterialApp(
          home: MediaQuery(
              data: MediaQueryData(
                  size: const Size(320, 900),
                  disableAnimations: true,
                  textScaler: TextScaler.linear(scale)),
              child: Scaffold(
                  body: SingleChildScrollView(
                      child: MagicVoicePanel(controller: c))))));
      expect(find.byKey(const Key('magic-voice-mic')), findsOneWidget);
      expect(tester.takeException(), isNull);
      c.phase = MagicVoicePhase.recording;
      c.seconds = 20;
      await tester.pumpWidget(MaterialApp(
          home: MediaQuery(
              data: MediaQueryData(
                  size: const Size(320, 900),
                  disableAnimations: true,
                  textScaler: TextScaler.linear(scale)),
              child: Scaffold(
                  body: SingleChildScrollView(
                      child: MagicVoicePanel(controller: c))))));
      expect(find.text('00:20 / 01:00'), findsOneWidget);
      expect(find.byKey(const Key('magic-voice-stop')), findsOneWidget);
      expect(find.byKey(const Key('magic-voice-cancel')), findsOneWidget);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox());
      c.dispose();
      await tester.pump();
    });
  }
  testWidgets('transcript stays editable and Send is explicit', (tester) async {
    String? submitted;
    final c = MagicVoiceController(
        recorder: Recorder(),
        player: Player(),
        api: VoiceApi(),
        onTranscript: (s) async {
          submitted = s;
        },
        newRequestId: () => 'reference-12345678');
    c.phase = MagicVoicePhase.review;
    c.transcript = 'MTN data';
    await tester.pumpWidget(MaterialApp(
        home: Scaffold(
            body:
                SingleChildScrollView(child: MagicVoicePanel(controller: c)))));
    expect(submitted, isNull);
    await tester.enterText(
        find.byKey(const Key('magic-voice-transcript')), 'MTN 2GB data');
    await tester.ensureVisible(find.byKey(const Key('magic-voice-send')));
    await tester.tap(find.byKey(const Key('magic-voice-send')));
    await tester.pump();
    expect(submitted, 'MTN 2GB data');
    await tester.pumpWidget(const SizedBox());
    c.dispose();
    await tester.pump();
  });
}
