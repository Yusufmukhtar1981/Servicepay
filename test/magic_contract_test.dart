import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:servicepay_app/magic/magic_assistant.dart';
import 'package:servicepay_app/magic/magic_conversation.dart';
import 'package:servicepay_app/magic/magic_router.dart';
import 'package:servicepay_app/magic/magic_speech.dart';
import 'package:servicepay_app/services/magic_api.dart';

/// Server-shaped catalogue: camelCase ids and featureKeys.
const List<Map<String, Object?>> serverServices = <Map<String, Object?>>[
  {'id': 'data', 'title': 'Data', 'featureKey': 'data', 'available': true},
  {'id': 'airtime', 'title': 'Airtime', 'featureKey': 'airtime', 'available': true},
  {'id': 'electricity', 'title': 'Electricity', 'featureKey': 'electricity', 'available': true},
  {'id': 'cableTv', 'title': 'Cable TV', 'featureKey': 'cableTv', 'available': true},
  {'id': 'examPin', 'title': 'Exam PIN', 'featureKey': 'examPin', 'available': true},
  {'id': 'servicepayTransfer', 'title': 'Transfer', 'featureKey': 'servicepayTransfer', 'available': false, 'reason': 'paused'},
  {'id': 'walletFunding', 'title': 'Fund wallet', 'featureKey': 'walletFunding', 'available': true},
  {'id': 'transactionStatus', 'title': 'Transaction status', 'featureKey': 'wallet', 'available': true},
  {'id': 'wallet', 'title': 'Wallet', 'featureKey': 'wallet', 'available': true},
  {'id': 'ninVerification', 'title': 'NIN', 'featureKey': 'ninVerification', 'available': true},
  {'id': 'delivery', 'title': 'Delivery', 'featureKey': 'delivery', 'available': true},
  {'id': 'deliveryStatus', 'title': 'Delivery status', 'featureKey': 'delivery', 'available': true},
  {'id': 'marketplace', 'title': 'Marketplace', 'featureKey': 'marketplace', 'available': true},
  {'id': 'solar', 'title': 'Solar', 'featureKey': 'solar', 'available': true},
  {'id': 'kekeNapep', 'title': 'Keke', 'featureKey': 'kekeNapep', 'available': true},
  {'id': 'flightBooking', 'title': 'Flights', 'featureKey': 'flightBooking', 'available': true},
  {'id': 'support', 'title': 'Support', 'featureKey': 'aiSupport', 'available': true},
];

Future<MagicCatalogue> loadServer() => MagicApi(
      baseUrl: 'https://x.test/api',
      readToken: () async => 'tok',
      client: MockClient((_) async => http.Response(
          jsonEncode({'success': true, 'services': serverServices, 'ai': {'enabled': false}}),
          200)),
    ).services();

MagicApi apiFor(MagicCatalogue c) => MagicApi(
      baseUrl: 'https://x.test/api',
      readToken: () async => 'tok',
      client: MockClient((_) async => http.Response(
          jsonEncode({
            'success': true,
            'services': serverServices,
            'ai': {'enabled': false}
          }),
          200)),
    );

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('camelCase featureKey normalised to SNAKE_UPPER', () async {
    final c = await loadServer();
    expect(c.byId('cableTv')!.featureKey, 'CABLE_TV');
    expect(c.byId('examPin')!.featureKey, 'EXAM_PIN');
    expect(c.byId('servicepayTransfer')!.featureKey, 'SERVICEPAY_TRANSFER');
    expect(c.byId('walletFunding')!.featureKey, 'WALLET_FUNDING');
    expect(c.byId('support')!.featureKey, 'AI_SUPPORT');
    expect(c.byId('cable_tv')!.id, 'cableTv');
  });

  test('camelCase ids map to the right handler (not WALLET fallthrough)',
      () async {
    final c = await loadServer();
    MagicHandler? h(String id) => magicHandlerFor(c.byId(id)!);
    expect(h('transactionStatus'), MagicHandler.history);
    expect(h('cableTv'), MagicHandler.cable);
    expect(h('examPin'), MagicHandler.exam);
    expect(h('servicepayTransfer'), MagicHandler.transfer);
    expect(h('walletFunding'), MagicHandler.walletFunding);
    expect(h('ninVerification'), MagicHandler.nin);
    expect(h('deliveryStatus'), MagicHandler.deliveryStatus);
    expect(h('kekeNapep'), MagicHandler.keke);
    expect(h('wallet'), MagicHandler.wallet);
    expect(h('flightBooking'), isNull, reason: 'no simulated flights');
    final launch = MagicLaunch(
        handler: MagicHandler.transfer,
        service: c.byId('servicepayTransfer')!,
        slots: const {});
    expect(magicGateKey(launch), 'SERVICEPAY_TRANSFER');
    expect(
        magicGateKey(MagicLaunch(
            handler: MagicHandler.cable,
            service: c.byId('cableTv')!,
            slots: const {})),
        'CABLE_TV');
  });

  test('unknown id with WALLET feature is not treated as wallet', () {
    expect(
        magicHandlerFor(const MagicService(
            id: 'somethingNew',
            title: 'X',
            titleHa: '',
            featureKey: 'WALLET',
            available: true)),
        isNull);
  });

  group('extended slot collection', () {
    test('electricity meter, provider, type, amount', () {
      final x = MagicExtractor.extract(
          'Pay electricity for meter 4501 2345 678 Kano prepaid N5,000');
      expect(x.handler, MagicHandler.electricity);
      expect(x.slots['meter'], '45012345678');
      expect(x.slots['provider'], 'Kano');
      expect(x.slots['meterType'], 'Prepaid');
      expect(x.slots['amount'], '5000');
    });
    test('exam type and quantity across turns', () {
      final conv = MagicConversation();
      conv.apply(MagicExtractor.extract('buy exam pin'), rawAnswer: 'buy exam pin');
      expect(conv.pendingSlot, 'examType');
      conv.apply(MagicExtractor.extract('neco'), rawAnswer: 'neco');
      expect(conv.slots['examType'], 'NECO');
      expect(conv.pendingSlot, 'quantity');
      conv.apply(MagicExtractor.extract('3'), rawAnswer: '3');
      expect(conv.slots['quantity'], '3');
      expect(conv.complete, isTrue);
      conv.pendingSlot = 'quantity';
      conv.slots.remove('quantity');
      conv.apply(MagicExtractor.extract('50'), rawAnswer: '50');
      expect(conv.slots['quantity'], isNull, reason: 'bounded 1..10');
    });
    test('transfer recipient is not the generic phone slot', () {
      final x = MagicExtractor.extract('transfer 2000 naira to 0803 123 4567');
      expect(x.handler, MagicHandler.transfer);
      expect(x.slots['recipient'], '08031234567');
      expect(x.slots['amount'], '2000');
    });
    test('support complaint is redacted, short complaint asked for', () {
      final x = MagicExtractor.extract(
          'support I was charged twice, my pin 1234 and 12345678901');
      expect(x.handler, MagicHandler.support);
      expect(x.slots['complaint'], isNot(contains('1234')));
      expect(x.slots['complaint'], isNot(contains('12345678901')));
      final conv = MagicConversation();
      conv.apply(MagicExtractor.extract('help'), rawAnswer: 'help');
      expect(conv.pendingSlot, 'complaint');
      conv.apply(const MagicExtraction(), rawAnswer: 'my bvn is 22334455667');
      expect(conv.slots['complaint'] ?? '', isNot(contains('22334455667')),
          reason: 'identity values never retained in chat slots');
    });
    test('transaction status reference', () {
      final x = MagicExtractor.extract('check transaction status ref SP2024ABC991');
      expect(x.handler, MagicHandler.history);
      expect(x.slots['reference'], 'SP2024ABC991');
    });
    test('marketplace query and quantity', () {
      final x = MagicExtractor.extract('buy 3 units of rice on the marketplace');
      expect(x.handler, MagicHandler.marketplace);
      expect(x.slots['query'], 'rice');
      expect(x.slots['quantity'], '3');
      expect(MagicExtractor.extract('track my order').handler,
          MagicHandler.marketplaceOrders);
    });
    test('NIN/BVN collect nothing in chat', () {
      expect(magicRequiredSlots[MagicHandler.nin], isNull);
      expect(magicRequiredSlots[MagicHandler.bvn], isNull);
    });
    test('new services recognised', () {
      expect(MagicExtractor.extract('apply for solar').handler, MagicHandler.solar);
      expect(MagicExtractor.extract('book a keke').handler, MagicHandler.keke);
      expect(MagicExtractor.extract('pay school fees').handler, MagicHandler.edupay);
    });
  });

  test('cable is refused: no live secure checkout, never launchable', () async {
    final c = await loadServer();
    final ctl = MagicAssistantController(
        api: apiFor(c),
        loadPlans: (_) async => <String, dynamic>{},
        onLaunch: (_) async => fail('must not launch'));
    await ctl.loadCatalogue();
    ctl.selectService(ctl.catalogue!.byId('cableTv')!);
    await Future<void>.delayed(Duration.zero);
    expect(ctl.canLaunch, isFalse);
    expect(ctl.messages.last.text, contains('Nothing was started'));
  });

  test('unavailable transfer never actionable', () async {
    final c = await loadServer();
    final ctl = MagicAssistantController(
        api: apiFor(c),
        loadPlans: (_) async => <String, dynamic>{},
        onLaunch: (_) async => fail('must not launch'));
    await ctl.loadCatalogue();
    await ctl.send('transfer 500 naira to 08031234567');
    expect(ctl.canLaunch, isFalse);
    expect(ctl.messages.last.text, contains('paused'));
  });

  test('support flow launches only after review with redacted complaint',
      () async {
    final c = await loadServer();
    MagicLaunch? got;
    final ctl = MagicAssistantController(
        api: apiFor(c),
        loadPlans: (_) async => <String, dynamic>{},
        onLaunch: (l) async => got = l);
    await ctl.loadCatalogue();
    await ctl.send('complaint I was charged twice yesterday evening');
    expect(ctl.readyForReview, isTrue);
    await ctl.launch();
    expect(got, isNull);
    ctl.setReviewed(true);
    await ctl.launch();
    expect(got!.handler, MagicHandler.support);
    expect(got!.slots['complaint'], contains('charged twice'));
  });

  group('speech capability', () {
    const channel = MethodChannel('servicepay/magic_speech');
    tearDown(() => TestDefaultBinaryMessengerBinding
        .instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null));

    test('defaults unavailable: no channel call even if a handler exists',
        () async {
      final calls = <MethodCall>[];
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (call) async {
        calls.add(call);
        return true;
      });
      final sp = MagicSpeech(channel: channel);
      expect(sp.supported, isFalse);
      expect(await sp.speak('Hello', hausa: false), isFalse);
      await sp.stop();
      expect(calls, isEmpty);
    });

    test('explicitly verified capability speaks digit-free text only',
        () async {
      final calls = <MethodCall>[];
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(channel, (call) async {
        calls.add(call);
        return true;
      });
      final sp = MagicSpeech(channel: channel, verifiedCapability: true);
      expect(await sp.speak('Send to 0803 123 4567 now', hausa: true), isTrue);
      final args = calls.single.arguments as Map;
      expect(args['language'], 'ha');
      expect(args['text'], isNot(contains('0803')));
    });

    test('verified but missing plugin hides', () async {
      final sp = MagicSpeech(channel: channel, verifiedCapability: true);
      expect(await sp.speak('Hello', hausa: false), isFalse);
      expect(sp.supported, isFalse);
    });

    test('controller without verified speech exposes no Read aloud', () async {
      final c = await loadServer();
      final ctl = MagicAssistantController(
          api: apiFor(c),
          loadPlans: (_) async => <String, dynamic>{},
          onLaunch: (_) async {});
      expect(ctl.speech, isNull);
    });
  });

  group('labelled identity/PIN redaction', () {
    const samples = <String>[
      'my NIN is 08012345678',
      'BVN dina 08012345678',
      'nin=08012345678',
      'my bvn: 0801 234 5678',
      'PIN is 0803',
      'lambar sirri 4321',
      'NIN number 08012345678 please',
    ];
    for (final text in samples) {
      test('hidden in chat, interpreter text and slots: $text', () {
        final red = MagicExtractor.redactSensitive(text);
        expect(red, isNot(contains(RegExp(r'\d{4}'))));
        expect(red, contains('[hidden]'));
        final x = MagicExtractor.extract(text);
        for (final v in x.slots.values) {
          expect(v, isNot(contains(RegExp(r'\d{4}'))), reason: '$text -> $v');
        }
        expect(x.slots.containsKey('phone'), isFalse);
      });
    }

    test('pending slot never captures a labelled identity value', () {
      final conv = MagicConversation();
      conv.apply(MagicExtractor.extract('buy airtime mtn'),
          rawAnswer: 'buy airtime mtn');
      expect(conv.pendingSlot, 'phone');
      const answer = 'my NIN is 08012345678';
      conv.apply(MagicExtractor.extract(answer), rawAnswer: answer);
      expect(conv.slots['phone'], isNull);
      expect(conv.slots.values.join(), isNot(contains('08012345678')));
      // Mentioning NIN routes to the secure native NIN form; no value kept.
      expect(conv.handler, MagicHandler.nin);
      const transfer = 'transfer 500 naira, BVN dina 08012345678';
      final t = MagicExtractor.extract(transfer);
      expect(t.slots['recipient'], isNull);
    });

    test('unlabelled phone and meter numbers still work', () {
      expect(MagicExtractor.extract('airtime for 08012345678').slots['phone'],
          '08012345678');
      expect(MagicExtractor.extract('meter 45012345678 electricity').slots['meter'],
          '45012345678');
    });

    test('assistant chat history and interpreter never see the value',
        () async {
      final c = await loadServer();
      final ctl = MagicAssistantController(
          api: apiFor(c),
          loadPlans: (_) async => <String, dynamic>{},
          onLaunch: (_) async {});
      await ctl.loadCatalogue();
      await ctl.send('buy airtime mtn');
      await ctl.send('my NIN is 08012345678');
      expect(ctl.messages.map((m) => m.text).join(' '),
          isNot(contains('08012345678')));
      expect(ctl.conversation.slots.values.join(),
          isNot(contains('08012345678')));
    });
  });
}
