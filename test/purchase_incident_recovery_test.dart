import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:servicepay_app/airtime_screen.dart';
import 'package:servicepay_app/services/data_purchase_intent.dart';
import 'package:servicepay_app/widgets/bill_purchase_recovery.dart';

class _DataStorage implements DataPurchaseIntentStorage {
  final values = <String, String>{};
  @override
  Future<String?> read(String key) async => values[key];
  @override
  Future<void> write(String key, String value) async {
    values[key] = value;
  }

  @override
  Future<void> delete(String key) async {
    values.remove(key);
  }
}

class _AirtimeStorage implements AirtimePurchaseIntentStorage {
  final values = <String, String>{};
  @override
  Future<String?> read(String key) async => values[key];
  @override
  Future<void> write(String key, String value) async {
    values[key] = value;
  }

  @override
  Future<void> delete(String key) async {
    values.remove(key);
  }
}

void main() {
  setUp(() => TestWidgetsFlutterBinding.ensureInitialized()
      .handleAppLifecycleStateChanged(AppLifecycleState.resumed));
  testWidgets(
      'Airtime keeps waiting for a verified catalogue beyond four seconds',
      (tester) async {
    final catalog = Completer<Map<String, dynamic>>();
    await tester.pumpWidget(MaterialApp(
        home: AirtimeScreen(
      loadBeneficiaries: () async => [],
      loadNetworks: () => catalog.future,
    )));
    await tester.pump(const Duration(seconds: 5));
    expect(find.textContaining('could not be loaded'), findsNothing);
    await tester.enterText(find.byType(TextField).first, '08012345678');
    catalog.complete({
      'success': true,
      'data': [
        {'displayName': 'MTN', 'networkId': 1},
        {'displayName': 'Airtel', 'networkId': 2},
        {'displayName': 'Glo', 'networkId': 3},
        {'displayName': '9mobile', 'networkId': 4},
      ]
    });
    await tester.pumpAndSettle();
    final dropdown = tester
        .widget<DropdownButton<String>>(find.byType(DropdownButton<String>));
    expect(dropdown.items!.length, 4);
    expect(find.textContaining('could not be loaded'), findsNothing);
  });

  testWidgets(
      'Airtime shows reauthentication rather than false provider outage',
      (tester) async {
    await tester.pumpWidget(MaterialApp(
        home: AirtimeScreen(
      loadBeneficiaries: () async => [],
      loadNetworks: () async => {'success': false, 'httpStatus': 401},
    )));
    await tester.pumpAndSettle();
    expect(find.text('Sign in again'), findsOneWidget);
    expect(find.textContaining('Your session has expired'), findsOneWidget);
    expect(find.text('Retry loading networks'), findsNothing);
  });

  testWidgets(
      'expired DATA status is handled in History and retains the old key',
      (tester) async {
    tester.view.physicalSize = const Size(1000, 1400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final intent = DataPurchaseIntent(
        storage: _DataStorage(), accountId: () async => 'customer');
    final key = await intent.keyForSubmission(
        network: 'MTN', phone: '08012345678', planCode: 'x', price: 100);
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: BillPurchaseRecovery(
          isActive: true,
          dataIntent: intent,
          airtimeIntent: AirtimePurchaseIntent(
            storage: _AirtimeStorage(),
          ),
          dataStatusQuery: (_) async => {
            'httpStatus': 401,
            'authenticationRequired': true,
            'pending': true,
          },
        ),
      ),
    ));
    await tester.pumpAndSettle();
    expect(find.text('Sign in again'), findsOneWidget);
    expect(find.textContaining('Its key remains saved'), findsOneWidget);
    expect(find.text('Start a separate purchase'), findsNothing);
    expect((await intent.pending())!['key'], key);
  });

  testWidgets('History automatically checks retained requests and removes only final results',
      (tester) async {
    tester.view.physicalSize = const Size(1000, 1400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final intent = DataPurchaseIntent(
        storage: _DataStorage(), accountId: () async => 'customer');
    final first = await intent.keyForSubmission(
        network: 'MTN', phone: '08012345678', planCode: 'x', price: 100);
    await intent.markSubmitted(first);
    await intent.rememberReference(first, 'DATA-confirmed-reference');
    await intent.retainForSeparatePurchase(first);
    final second = await intent.keyForSubmission(
        network: 'MTN', phone: '08012345678', planCode: 'x', price: 100);
    await intent.markSubmitted(second);
    await intent.retainForSeparatePurchase(second);
    final queried = <String>[];
    await tester.pumpWidget(MaterialApp(home: Scaffold(body: BillPurchaseRecovery(
      isActive: true, dataIntent: intent,
      airtimeIntent: AirtimePurchaseIntent(storage: _AirtimeStorage()),
      dataStatusQuery: (reference) async {
        queried.add(reference);
        return reference == 'DATA-confirmed-reference'
            ? {'success': true, 'httpStatus': 200, 'status': 'SUCCESSFUL',
                'reference': reference}
            : {'httpStatus': 404, 'status': 'UNKNOWN'};
      },
    ))));
    await tester.pumpAndSettle();
    expect(queried, containsAll(['DATA-confirmed-reference', second]));
    expect((await intent.retained()).map((entry) => entry['key']),
        [second]);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets('hide confirmation and restore preserve a pending request without dispatch', (tester) async {
    tester.view.physicalSize = const Size(420, 1000);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final intent = DataPurchaseIntent(storage: _DataStorage(), accountId: () async => 'visibility-test');
    final key = await intent.keyForSubmission(
        network: 'MTN', phone: '08012345678', planCode: 'x', price: 100);
    final airtime = AirtimePurchaseIntent(storage: _AirtimeStorage());
    Widget page(bool hidden) => MaterialApp(home: Scaffold(body: BillPurchaseRecovery(
      isActive: true, showHidden: hidden, dataIntent: intent, airtimeIntent: airtime,
      dataStatusQuery: (_) async => {
        'httpStatus': 200, 'status': 'PENDING', 'pending': true,
        'statusVerificationAvailable': false, 'supportReviewRequired': true,
      },
    )));
    await tester.pumpWidget(page(false));
    await tester.pumpAndSettle();
    expect(find.byTooltip('Check request'), findsOneWidget);
    expect(tester.widget<IconButton>(find.ancestor(
      of: find.byTooltip('Check request'), matching: find.byType(IconButton))).onPressed, isNull);
    await tester.tap(find.text('Hide notice'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();
    expect(await intent.hiddenHistoryRequests(), isEmpty);
    await tester.tap(find.text('Hide notice'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Confirm'));
    await tester.pumpAndSettle();
    expect(find.text('DATA request'), findsNothing);
    expect((await intent.pending())?['key'], key);
    await tester.pumpWidget(page(true));
    await tester.pumpAndSettle();
    expect(find.text('Restore notice'), findsOneWidget);
    await tester.tap(find.text('Restore notice'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Confirm'));
    await tester.pumpAndSettle();
    expect(await intent.hiddenHistoryRequests(), isEmpty);
    expect((await intent.pending())?['key'], key);
    expect(tester.takeException(), isNull);
    await tester.pumpWidget(const SizedBox.shrink());
  });
}
