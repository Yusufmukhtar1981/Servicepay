import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:servicepay_app/airtime_screen.dart';
import 'package:servicepay_app/services/data_purchase_intent.dart';
import 'package:servicepay_app/services/session_store.dart';
import 'package:servicepay_app/transactions_screen.dart';

class _DataStorage implements DataPurchaseIntentStorage {
  final values = <String, String>{};
  @override
  Future<String?> read(String key) async => values[key];
  @override
  Future<void> write(String key, String value) async => values[key] = value;
  @override
  Future<void> delete(String key) async => values.remove(key);
}

class _AirtimeStorage implements AirtimePurchaseIntentStorage {
  final values = <String, String>{};
  @override
  Future<String?> read(String key) async => values[key];
  @override
  Future<void> write(String key, String value) async => values[key] = value;
  @override
  Future<void> delete(String key) async => values.remove(key);
}

void _expectNoRequestNotices() {
  for (final text in [
    'Purchase verification',
    'DATA request',
    'AIRTIME request',
    'Pending — we are checking the payment outcome.',
    'Hide notice',
    'Restore notice',
    'Resolve unrecorded request',
  ]) {
    expect(find.text(text), findsNothing);
  }
  expect(find.textContaining('Request data-'), findsNothing);
  expect(find.byTooltip('Check request'), findsNothing);
  expect(find.byTooltip('Retry recovery'), findsNothing);
}

Map<String, dynamic> _record(String id, String status) => {
      'id': 'transaction:$id',
      'sourceId': id,
      'source': 'TRANSACTION',
      'type': 'DATA',
      'reference': 'DATA-REAL-$id',
      'amount': 100,
      'direction': 'DEBIT',
      'status': status,
      'createdAt': '2026-12-05T10:00:00Z',
    };

void main() {
  const storageChannel =
      MethodChannel('plugins.it_nomads.com/flutter_secure_storage');

  setUp(() async {
    TestWidgetsFlutterBinding.ensureInitialized()
        .handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    SharedPreferences.setMockInitialValues({});
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(storageChannel, (_) async => null);
    await SessionStore.clear();
    await SessionStore.writeToken('isolated-history-session');
  });

  tearDown(() async {
    await SessionStore.clear();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(storageChannel, null);
  });

  test('obsolete notice implementation and state producer are removed', () {
    expect(
        File('lib/widgets/bill_purchase_recovery.dart').existsSync(), isFalse);
    final history = File('lib/transactions_screen.dart').readAsStringSync();
    final coordinator =
        File('lib/widgets/bill_purchase_reconciler.dart').readAsStringSync();
    expect(history, isNot(contains('BillPurchaseRecovery')));
    for (final forbidden in [
      '_RecoveryRow',
      'hiddenHistoryRequests',
      'setHistoryRequestHidden',
      'dataRetireRequest',
      'retireUnrecordedDataRequest',
      'showDialog',
      'SnackBar',
      'Purchase verification',
      'Hide notice',
      'Request data-',
      'purchaseData(',
    ]) {
      expect(coordinator, isNot(contains(forbidden)));
    }
    expect(coordinator,
        contains('Widget build(BuildContext context) => widget.child'));
  });

  testWidgets(
      'refresh, reopen and logout/login never recreate notices or remove real records',
      (tester) async {
    tester.view.physicalSize = const Size(1000, 1700);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final saved = _DataStorage();
    DataPurchaseIntent intent() =>
        DataPurchaseIntent(storage: saved, accountId: () async => 'customer-a');
    final first = await intent().keyForSubmission(
        network: 'MTN', phone: '08012345678', planCode: 'a', price: 100);
    await intent().markSubmitted(first);
    await intent().retainForSeparatePurchase(first);
    final second = await intent().keyForSubmission(
        network: 'MTN', phone: '08012345678', planCode: 'b', price: 100);
    // A legacy notice preference must neither render a card nor erase custody.
    await intent().setHistoryRequestHidden(first, true);
    final originalStorage = Map<String, String>.from(saved.values);
    final airtime = AirtimePurchaseIntent(storage: _AirtimeStorage());
    final ledger = [
      _record('pending-fixture', 'PENDING'),
      _record('paid-fixture', 'SUCCESSFUL')
    ];
    final originalLedger = jsonEncode(ledger);
    var loads = 0;

    Widget page() => MaterialApp(
          home: TransactionsScreen(
            dataIntent: intent(),
            airtimeIntent: airtime,
            dataStatusQuery: (_) async =>
                {'httpStatus': 200, 'status': 'PENDING'},
          ),
        );

    await http.runWithClient(() async {
      for (var visit = 0; visit < 3; visit++) {
        await tester.pumpWidget(page());
        await tester.pumpAndSettle();
        _expectNoRequestNotices();
        final cards = tester.widgetList<CustomerTransactionCard>(
            find.byType(CustomerTransactionCard));
        expect(cards.length, 2);
        expect(cards.map((card) => card.status),
            containsAll(['PENDING', 'SUCCESSFUL']));
        await tester.tap(find.byTooltip('Refresh'));
        await tester.pumpAndSettle();
        _expectNoRequestNotices();
        expect(find.byType(CustomerTransactionCard), findsNWidgets(2));
        await tester.tap(find.byType(CustomerTransactionCard).first);
        await tester.pumpAndSettle();
        expect(find.text('Transaction ID'), findsOneWidget);
        expect(find.textContaining('DATA-REAL-'), findsWidgets);
        _expectNoRequestNotices();
        // Closing/reopening discards all widget state, but not persisted keys.
        await tester.pumpWidget(const SizedBox.shrink());
        await tester.pumpAndSettle();
        if (visit == 1) {
          await SessionStore.clear();
          await SessionStore.writeToken('isolated-history-session-after-login');
        }
      }
      expect(loads, greaterThanOrEqualTo(6));
      expect(saved.values, originalStorage);
      expect((await intent().pending())?['key'], second);
      expect((await intent().retained()).single['key'], first);
      expect(jsonEncode(ledger), originalLedger);
    },
        () => MockClient((request) async {
              expect(request.method, 'GET',
                  reason: 'No purchase/refund/visibility writes');
              expect(request.url.path, '/api/transactions');
              loads++;
              return http.Response(
                  jsonEncode({
                    'success': true,
                    'transactions': ledger,
                    'pagination': {'hasMore': false},
                  }),
                  200);
            }));
  });

  testWidgets(
      'new pending and server-confirmed resolution stay in ordinary history without notices',
      (tester) async {
    tester.view.physicalSize = const Size(1000, 1700);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final saved = _DataStorage();
    final intent = DataPurchaseIntent(
        storage: saved, accountId: () async => 'resolution-customer');
    var resolved = false;
    final ledger = <Map<String, dynamic>>[];
    final requests = <String>[];

    await http.runWithClient(() async {
      await tester.pumpWidget(MaterialApp(
        home: TransactionsScreen(
          dataIntent: intent,
          airtimeIntent: AirtimePurchaseIntent(storage: _AirtimeStorage()),
          dataStatusQuery: (_) async => resolved
              ? {
                  'success': true,
                  'httpStatus': 200,
                  'status': 'SUCCESSFUL',
                  'reference': 'DATA-REAL-new-fixture'
                }
              : {'httpStatus': 200, 'status': 'PENDING'},
        ),
      ));
      await tester.pumpAndSettle();
      _expectNoRequestNotices();
      final key = await intent.keyForSubmission(
          network: 'MTN', phone: '08012345678', planCode: 'new', price: 100);
      ledger.add(_record('new-fixture', 'PENDING'));
      await tester.tap(find.byTooltip('Refresh'));
      await tester.pumpAndSettle();
      _expectNoRequestNotices();
      expect(
          tester
              .widget<CustomerTransactionCard>(
                  find.byType(CustomerTransactionCard))
              .status,
          'PENDING');
      await tester.pump(const Duration(seconds: 30));
      await tester.pumpAndSettle();
      expect((await intent.pending())?['key'], key);
      _expectNoRequestNotices();
      resolved = true;
      ledger.single['status'] = 'SUCCESSFUL'; // Mock server evidence only.
      await tester.pump(const Duration(seconds: 30));
      await tester.pumpAndSettle();
      expect(await intent.pending(), isNull);
      expect(ledger.single['id'], 'transaction:new-fixture');
      expect(
          tester
              .widget<CustomerTransactionCard>(
                  find.byType(CustomerTransactionCard))
              .status,
          'SUCCESSFUL');
      _expectNoRequestNotices();
      expect(requests, everyElement('GET /api/transactions'));
      await tester.pumpWidget(const SizedBox.shrink());
    },
        () => MockClient((request) async {
              requests.add('${request.method} ${request.url.path}');
              return http.Response(
                  jsonEncode({
                    'success': true,
                    'transactions': ledger,
                    'pagination': {'hasMore': false},
                  }),
                  200);
            }));
  });
}
