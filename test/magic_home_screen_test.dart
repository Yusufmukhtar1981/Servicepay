import 'dart:async';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:servicepay_app/magic/magic_home_screen.dart';
import 'package:servicepay_app/magic/magic_input.dart';
import 'package:servicepay_app/magic/magic_intent.dart';

class FakeMagicInput implements MagicInput {
  int voiceCalls = 0;
  int scanCalls = 0;
  int stopCalls = 0;
  String? speech = 'Buy data';
  String? bill = 'Meter: 00123456789\nAmount Due: NGN 5,000.50';
  Completer<String?>? pendingVoice;
  Completer<String?>? pendingScan;
  bool denied = false;
  @override
  Future<String?> listenEnglish() async {
    voiceCalls++;
    if (denied) {
      throw const MagicInputException('Microphone permission denied.');
    }
    return pendingVoice == null ? speech : pendingVoice!.future;
  }

  @override
  Future<String?> scanBill() async {
    scanCalls++;
    return pendingScan == null ? bill : pendingScan!.future;
  }

  @override
  Future<void> stop() async {
    stopCalls++;
  }

  @override
  void dispose() {}
}

void main() {
  Future<void> launch(WidgetTester tester, FakeMagicInput input,
      Future<void> Function(MagicIntent) open,
      {double width = 390, double scale = 1}) async {
    tester.view.physicalSize = Size(width, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    await tester.pumpWidget(MaterialApp(
      builder: (context, child) => MediaQuery(
        data: MediaQuery.of(context).copyWith(
            disableAnimations: true, textScaler: TextScaler.linear(scale)),
        child: child!,
      ),
      home: MagicHomeScreen(input: input, onOpen: open),
    ));
    await tester.pumpAndSettle();
  }

  Future<void> tapKey(WidgetTester tester, String key) async {
    final finder = find.byKey(Key(key));
    if (finder.evaluate().isEmpty) {
      await tester.scrollUntilVisible(finder, 180,
          maxScrolls: 30,
          scrollable: find
              .descendant(
                  of: find.byType(ListView), matching: find.byType(Scrollable))
              .first);
    }
    await tester.ensureVisible(finder);
    await tester.pumpAndSettle();
    await tester.tap(finder);
    await tester.pumpAndSettle();
  }

  Future<void> type(WidgetTester tester, String text) async {
    if (find.byKey(const Key('magic-request')).evaluate().isEmpty) {
      await tester.scrollUntilVisible(
          find.byKey(const Key('magic-request')), 180,
          maxScrolls: 30,
          scrollable: find
              .descendant(
                  of: find.byType(ListView), matching: find.byType(Scrollable))
              .first);
    }
    await tester.ensureVisible(find.byKey(const Key('magic-request')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('magic-request')), text);
    await tapKey(tester, 'magic-submit');
  }

  testWidgets('lazy inputs and explicit request confirmation', (tester) async {
    final input = FakeMagicInput();
    final calls = <MagicIntent>[];
    await launch(tester, input, (intent) async {
      calls.add(intent);
    });
    expect(input.voiceCalls + input.scanCalls, 0);
    await type(tester, 'Buy data');
    expect(calls, isEmpty);
    await tapKey(tester, 'magic-continue');
    expect(calls, [MagicIntent.data]);
  });

  testWidgets('unknown and ambiguous requests offer manual choices only',
      (tester) async {
    final calls = <MagicIntent>[];
    await launch(tester, FakeMagicInput(), (i) async {
      calls.add(i);
    });
    await type(tester, 'buy airtime and data');
    expect(find.byKey(const Key('magic-continue')), findsNothing);
    expect(calls, isEmpty);
    await tapKey(tester, 'magic-choice-airtime');
    // Manual choices also require the separate Continue action.
    expect(calls, isEmpty);
    await tapKey(tester, 'magic-continue');
    expect(calls, [MagicIntent.airtime]);
  });

  testWidgets('voice result never navigates until confirmed', (tester) async {
    final input = FakeMagicInput();
    final calls = <MagicIntent>[];
    await launch(tester, input, (i) async {
      calls.add(i);
    });
    await tapKey(tester, 'magic-voice');
    expect(input.voiceCalls, 1);
    expect(calls, isEmpty);
    await tapKey(tester, 'magic-continue');
    expect(calls, [MagicIntent.data]);
  });

  testWidgets('permission denial leaves typed requests usable', (tester) async {
    final input = FakeMagicInput()..denied = true;
    await launch(tester, input, (_) async {});
    await tapKey(tester, 'magic-voice');
    expect(find.text('Microphone permission denied.'), findsOneWidget);
    await type(tester, 'wallet balance');
    expect(find.byKey(const Key('magic-continue')), findsOneWidget);
  });

  testWidgets('stopping voice discards late recognition', (tester) async {
    final input = FakeMagicInput()..pendingVoice = Completer<String?>();
    final calls = <MagicIntent>[];
    await launch(tester, input, (i) async {
      calls.add(i);
    });
    await tapKey(tester, 'magic-voice');
    await tapKey(tester, 'magic-voice'); // Stop, not a second recognition.
    input.pendingVoice!.complete('Buy airtime');
    await tester.pumpAndSettle();
    expect(input.voiceCalls, 1);
    expect(input.stopCalls, 1);
    expect(find.byKey(const Key('magic-continue')), findsNothing);
    expect(calls, isEmpty);
  });

  testWidgets('backgrounding stops voice and invalidates its result',
      (tester) async {
    final input = FakeMagicInput()..pendingVoice = Completer<String?>();
    await launch(tester, input, (_) async {});
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tapKey(tester, 'magic-voice');
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    input.pendingVoice!.complete('Buy data');
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pumpAndSettle();
    expect(input.stopCalls, 1);
    expect(find.byKey(const Key('magic-continue')), findsNothing);
  });

  testWidgets('scan review is editable and requires reconfirmation after edits',
      (tester) async {
    final calls = <MagicIntent>[];
    await launch(tester, FakeMagicInput(), (i) async {
      calls.add(i);
    });
    await tapKey(tester, 'magic-scan');
    final account =
        tester.widget<TextField>(find.byKey(const Key('magic-bill-account')));
    expect(account.controller!.text, '00123456789');
    expect(
        tester
            .widget<TextField>(find.byKey(const Key('magic-bill-amount')))
            .controller!
            .text,
        '5000.50');
    await tester.ensureVisible(find.byKey(const Key('magic-continue')));
    expect(
        tester
            .widget<FilledButton>(find.byKey(const Key('magic-continue')))
            .onPressed,
        isNull);
    await tapKey(tester, 'magic-bill-confirm');
    await tester.ensureVisible(find.byKey(const Key('magic-bill-account')));
    await tester.enterText(
        find.byKey(const Key('magic-bill-account')), '00098765432');
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.byKey(const Key('magic-continue')));
    expect(
        tester
            .widget<FilledButton>(find.byKey(const Key('magic-continue')))
            .onPressed,
        isNull);
    expect(calls, isEmpty);
    await tapKey(tester, 'magic-bill-confirm');
    await tapKey(tester, 'magic-continue');
    expect(calls, [MagicIntent.electricity]);
  });

  testWidgets('camera lifecycle does not discard a successful scan',
      (tester) async {
    final input = FakeMagicInput()..pendingScan = Completer<String?>();
    await launch(tester, input, (_) async {});
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tapKey(tester, 'magic-scan');
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    input.pendingScan!.complete('Meter: 00123456789');
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('magic-bill-account')), findsOneWidget);
    expect(input.stopCalls, 0);
  });

  testWidgets('cancelled scan does not create invented fields', (tester) async {
    final input = FakeMagicInput()..bill = null;
    await launch(tester, input, (_) async {});
    await tapKey(tester, 'magic-scan');
    expect(find.byKey(const Key('magic-bill-account')), findsNothing);
    expect(find.text('Scan cancelled. Nothing was kept.'), findsOneWidget);
  });

  testWidgets('duplicate taps cannot open two service screens', (tester) async {
    final navigation = Completer<void>();
    int calls = 0;
    await launch(tester, FakeMagicInput(), (_) async {
      calls++;
      await navigation.future;
    });
    await type(tester, 'Buy airtime');
    final button = find.byKey(const Key('magic-continue'));
    await tester.ensureVisible(button);
    await tester.pumpAndSettle();
    await tester.tap(button);
    await tester.pump();
    await tester.tap(button);
    await tester.pump();
    expect(calls, 1);
    navigation.complete();
    await tester.pumpAndSettle();
  });

  testWidgets('Hausa text support does not advertise Hausa speech',
      (tester) async {
    await launch(tester, FakeMagicInput(), (_) async {});
    await tester.tap(find.text('HA'));
    await tester.pumpAndSettle();
    expect(find.text('Barka da zuwa ServicePay Magic'), findsOneWidget);
    await type(tester, 'sayi katin waya');
    expect(find.text('Sayi katin waya'), findsWidgets);
  });

  for (final width in [320.0, 430.0]) {
    testWidgets('layout at $width with large text', (tester) async {
      await launch(tester, FakeMagicInput(), (_) async {},
          width: width, scale: 1.6);
      await type(tester, 'Buy data');
      await tester.ensureVisible(find.byKey(const Key('magic-continue')));
      expect(tester.takeException(), isNull);
    });
  }

  test('Magic source cannot call payment APIs or bypass existing confirmation',
      () {
    for (final file in Directory('lib/magic').listSync().whereType<File>()) {
      final source = file.readAsStringSync();
      expect(source, isNot(contains('ApiService')));
      expect(source, isNot(contains('/clubkonnect/')));
      expect(source, isNot(contains('package:http/')));
      expect(source, isNot(contains('transactionPin:')));
    }
    final dashboard = File('lib/dashboard_screen.dart').readAsStringSync();
    final start = dashboard.indexOf('Future<void> _openMagicService');
    final end =
        dashboard.indexOf('List<_DashboardService> popularServices()', start);
    final integration = dashboard.substring(start, end);
    expect(integration, contains('feature.isBlocked || !feature.visible'));
    expect(integration, contains('intent == MagicIntent.cable'));
    for (final screen in [
      'AirtimeScreen',
      'DataScreen',
      'ElectricityScreen',
      'WalletScreen',
      'TransactionsScreen'
    ]) {
      expect(integration, contains(screen));
    }
    expect(integration, isNot(contains('CableScreen()')));
  });
}
