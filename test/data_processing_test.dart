import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:servicepay_app/data_screen.dart';
import 'package:servicepay_app/airtime_screen.dart';
import 'package:servicepay_app/services/data_purchase_intent.dart';
import 'package:servicepay_app/widgets/purchase_processing.dart';
import 'package:servicepay_app/widgets/bill_purchase_reconciler.dart';

class MemoryIntent implements DataPurchaseIntentStorage {
  final entries = <String, String>{};
  @override
  Future<String?> read(String key) async => entries[key];
  @override
  Future<void> write(String key, String value) async {
    entries[key] = value;
  }

  @override
  Future<void> delete(String key) async {
    entries.remove(key);
  }
}

class MemoryAirtimeIntent implements AirtimePurchaseIntentStorage {
  final entries = <String, String>{};
  @override
  Future<String?> read(String key) async => entries[key];
  @override
  Future<void> write(String key, String value) async {
    entries[key] = value;
  }

  @override
  Future<void> delete(String key) async {
    entries.remove(key);
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() => TestWidgetsFlutterBinding.ensureInitialized()
      .handleAppLifecycleStateChanged(AppLifecycleState.resumed));
  for (final width in <double>[320, 360, 390]) {
    testWidgets(
        'processing stays visible after scrolling on ${width.toInt()}px mobile',
        (tester) async {
      tester.view.physicalSize = Size(width, 800);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      final result = Completer<Map<String, dynamic>>();
      int submits = 0;
      await tester.pumpWidget(MaterialApp(
          home: DataScreen(
        pendingContext: (_) async => {'success': true, 'pendingCount': 0},
        loadBeneficiaries: () async => [],
        purchaseIntent: DataPurchaseIntent(
            storage: MemoryIntent(), accountId: () async => 'mobile-test'),
        loadPlans: (_) async => {
          'success': true,
          'plans': List.generate(
              15,
              (index) => {
                    'code': 'DATA-MTN-$index',
                    'name': '1GB SME $index',
                    'price': 100
                  }),
        },
        purchase: (_) {
          submits++;
          return result.future;
        },
      )));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField).first, '08012345678');
      await tester.drag(find.byType(CustomScrollView), const Offset(0, -420));
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.text('Buy').first);
      await tester.tap(find.text('Buy').first);
      await tester.pumpAndSettle();
      await tester.tap(find.text('Buy Data').last);
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField).last, '0000');
      await tester.tap(find.text('Confirm'));
      await tester.tap(find.text('Confirm'), warnIfMissed: false);
      await tester.pump();
      expect(
          tester
              .widget<PurchaseProcessing>(find.byType(PurchaseProcessing))
              .processing,
          isTrue);
      expect(
          tester
              .widget<PurchaseProcessing>(find.byType(PurchaseProcessing))
              .nonBlocking,
          isTrue);
      await tester.pump(const Duration(milliseconds: 200));
      final bounds = tester.getRect(find
          .text('ServicePay is processing your transaction. Please wait...'));
      expect(bounds.top, greaterThanOrEqualTo(0));
      expect(bounds.bottom, lessThan(800));
      expect(bounds.left, greaterThanOrEqualTo(0));
      expect(bounds.right, lessThanOrEqualTo(width));
      expect(submits, 1);
      await tester.pump(const Duration(seconds: 2));
      expect(
          find.text(
              'ServicePay is processing your transaction. Please wait...'),
          findsOneWidget);
      expect(submits, 1);
      result.complete({
        'success': true,
        'status': 'SUCCESSFUL',
        'reference': 'DATA-mobile-proof',
        'amount': 100
      });
      await tester.pump();
      await tester.pumpAndSettle();
      expect(
          find.text(
              'ServicePay is processing your transaction. Please wait...'),
          findsNothing);
      expect(find.text('Data Purchase Successful'), findsOneWidget);
      expect(submits, 1);
      expect(tester.takeException(), isNull);
    });
  }
  for (final finalStatus in ['SUCCESSFUL', 'FAILED', 'PENDING', 'UNKNOWN']) {
    testWidgets('PIN immediately processes once then renders $finalStatus',
        (tester) async {
      tester.view.physicalSize = const Size(1000, 1200);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      final storage = MemoryIntent();
      final intent = DataPurchaseIntent(
          storage: storage, accountId: () async => 'test-customer');
      final result = Completer<Map<String, dynamic>>();
      int submits = 0;
      String? submittedKey;
      await tester.pumpWidget(MaterialApp(
          home: DataScreen(
        pendingContext: (_) async => {'success': true, 'pendingCount': 0},
        loadBeneficiaries: () async => [],
        purchaseIntent: intent,
        loadPlans: (_) async => {
          'success': true,
          'plans': [
            {'code': 'DATA-MTN-test', 'name': '1GB SME', 'price': 100},
          ]
        },
        purchase: (request) {
          submittedKey = request['idempotencyKey'] as String;
          submits++;
          return result.future;
        },
      )));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField).first, '08012345678');
      await tester.tap(find.text('Buy').first);
      await tester.pumpAndSettle();
      await tester.tap(find.text('Buy Data').last);
      await tester.pumpAndSettle();
      expect(storage.entries, isEmpty,
          reason: 'No new identity is reserved before PIN admission.');
      await tester.enterText(find.byType(TextField).last, '0000');
      await tester.tap(find.text('Confirm'));
      await tester.tap(find.text('Confirm'), warnIfMissed: false);
      await tester.pump();
      expect(
          tester
              .widget<PurchaseProcessing>(find.byType(PurchaseProcessing))
              .processing,
          isTrue,
          reason:
              'progress is enabled on the first frame, before the API completes');
      await tester.pump(const Duration(milliseconds: 400));
      expect(submits, 1);
      expect(storage.entries.values.single, contains(submittedKey!));
      expect(storage.entries.values.single, contains('"submitted":true'));
      expect(
          find.text(
              'ServicePay is processing your transaction. Please wait...'),
          findsOneWidget);
      final progressBounds = tester.getRect(find
          .text('ServicePay is processing your transaction. Please wait...'));
      expect(progressBounds.top, greaterThanOrEqualTo(0));
      expect(progressBounds.bottom, lessThanOrEqualTo(1200));
      expect(find.text('Data Purchase Successful'), findsNothing);
      final phoneField = tester.widget<TextField>(find.byType(TextField).first);
      expect(phoneField.enabled, true,
          reason: 'processing does not disable the next beneficiary input');
      // Bill-payment progress is informational and does not veto route pops.
      await tester.binding.handlePopRoute();
      await tester.pump();
      expect(find.byType(DataScreen), findsOneWidget);
      if (finalStatus == 'SUCCESSFUL') {
        await tester.pump(const Duration(seconds: 30));
        expect(submits, 1);
        expect(tester.widget<PurchaseProcessing>(
            find.byType(PurchaseProcessing)).processing, isTrue);
        expect(storage.entries, isNotEmpty,
            reason: 'a legitimate provider wait must survive the old 25s deadline');
      }
      result.complete({
        'success': finalStatus != 'FAILED',
        'status': finalStatus,
        'reference': 'DATA-proof',
        'amount': 100,
        'dispatchStatus': finalStatus == 'FAILED' ? 'REFUNDED' : 'UNKNOWN',
        'message': finalStatus == 'FAILED'
            ? 'Provider rejected the purchase; refund confirmed.'
            : 'Result',
      });
      await tester.pump(const Duration(milliseconds: 16));
      expect(
          tester.widget<PurchaseProcessing>(
              find.byType(PurchaseProcessing)).processing,
          isFalse,
          reason: 'A returned result must stop processing on the next test '
              'frame, not wait for the 60-second maximum deadline.');
      await tester.pumpAndSettle();
      expect(
          find.text(
              'ServicePay is processing your transaction. Please wait...'),
          findsNothing);
      expect(submits, 1);
      expect(find.text('Data Purchase Successful'),
          finalStatus == 'SUCCESSFUL' ? findsOneWidget : findsNothing);
      expect(storage.entries.isEmpty,
          finalStatus == 'SUCCESSFUL' || finalStatus == 'FAILED');
      if (finalStatus == 'PENDING' || finalStatus == 'UNKNOWN') {
        await tester.pumpWidget(const SizedBox());
        await tester.pumpWidget(MaterialApp(
            home: Scaffold(
          body: BillPurchaseReconciler(
            isActive: true,
            dataIntent: DataPurchaseIntent(
                storage: storage, accountId: () async => 'test-customer'),
            airtimeIntent:
                AirtimePurchaseIntent(storage: MemoryAirtimeIntent()),
            dataStatusQuery: (_) async => {
              'success': true,
              'status': 'PENDING',
              'reference': 'DATA-proof'
            },
          ),
        )));
        await tester.pumpAndSettle();
        expect(find.textContaining('Still verifying'), findsNothing);
        expect(find.byTooltip('Check request'), findsNothing);
        await tester.pump(const Duration(seconds: 30));
        await tester.pumpAndSettle();
        expect(submits, 1,
            reason: 'reopening and checking status never purchases again');
        expect(storage.entries, isNotEmpty);
      }
    });
  }
  testWidgets('new pending DATA becomes successful through GET without resubmitting',
      (tester) async {
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    tester.view.physicalSize = const Size(1000, 1200);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final intent = DataPurchaseIntent(
        storage: MemoryIntent(), accountId: () async => 'foreground-status');
    var submits = 0;
    var queries = 0;
    String? originalKey;
    await tester.pumpWidget(MaterialApp(home: DataScreen(
      purchaseIntent: intent,
      pendingContext: (_) async => {'success': true, 'pendingCount': 0},
      loadBeneficiaries: () async => [],
      loadPlans: (_) async => {'success': true, 'plans': [
        {'code': 'foreground-plan', 'name': '1GB SME', 'price': 100},
      ]},
      purchase: (input) async {
        submits++;
        originalKey = input['idempotencyKey'] as String;
        return {'status': 'PENDING', 'pending': true, 'reference': 'DATA-original'};
      },
      statusQuery: (key, recordedOnly) async {
        queries++;
        // Saved immutable key, not a newly generated purchase identity.
        if (key != originalKey) throw StateError('Changed request identity');
        return {'success': true, 'status': 'SUCCESSFUL',
          'reference': 'DATA-original', 'amount': 100};
      },
    )));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField).first, '08012345678');
    await tester.tap(find.text('Buy').first);
    await tester.pumpAndSettle();
    await tester.tap(find.text('Buy Data').last);
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField).last, '0000');
    await tester.tap(find.text('Confirm'));
    await tester.pumpAndSettle();
    expect(submits, 1);
    expect(await intent.pending(), isNotNull);
    await tester.pump(const Duration(seconds: 2));
    await tester.pumpAndSettle();
    expect(queries, 1);
    expect(submits, 1);
    expect(await intent.pending(), isNull);
    expect(find.text('Data Purchase Successful'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
  });
  testWidgets('DATA timeout remains PROCESSING with its durable key',
      (tester) async {
    tester.view.physicalSize = const Size(1000, 1200);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final storage = MemoryIntent();
    final intent = DataPurchaseIntent(
        storage: storage, accountId: () async => 'timeout-customer');
    final response = Completer<Map<String, dynamic>>();
    var submits = 0;
    await tester.pumpWidget(MaterialApp(
        home: DataScreen(
      purchaseIntent: intent,
      loadBeneficiaries: () async => [],
      loadPlans: (_) async => {
        'success': true,
        'plans': [
          {'code': 'timeout-plan', 'name': '1GB SME', 'price': 100}
        ]
      },
      purchase: (_) {
        submits++;
        return response.future;
      },
    )));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField).first, '08012345678');
    await tester.tap(find.text('Buy').first);
    await tester.pumpAndSettle();
    await tester.tap(find.text('Buy Data').last);
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField).last, '0000');
    await tester.tap(find.text('Confirm'));
    await tester.pump();
    expect(submits, 1);
    final key = (await intent.pending())!['key'];
    await tester.pump(const Duration(seconds: 61));
    await tester.pumpAndSettle();
    expect(submits, 1, reason: 'timeout must not trigger a resend');
    expect((await intent.pending())!['key'], key);
    expect(find.textContaining('PROCESSING'), findsWidgets);
    expect(find.text('Data Purchase Successful'), findsNothing);
    response.complete({'status': 'PENDING', 'pending': true});
    await tester.pump();
    await tester.pumpWidget(const SizedBox());
  });
  test('acceptance, a missing reference and unknown failure are not delivery',
      () {
    expect(purchaseOutcome({'success': true, 'status': 'PENDING'}),
        PurchasePhase.pending);
    expect(purchaseOutcome({'success': true, 'status': 'SUCCESSFUL'}),
        PurchasePhase.pending);
    expect(purchaseOutcome({'success': false, 'httpStatus': 500}),
        PurchasePhase.pending);
    expect(purchaseOutcome({'success': false, 'httpStatus': 400}),
        PurchasePhase.failed);
    expect(
        purchaseOutcome({
          'success': false,
          'status': 'FAILED',
          'httpStatus': 422,
          'reference': 'DATA-refunded',
          'dispatchStatus': 'REFUNDED',
          'pending': false
        }),
        PurchasePhase.failed);
    expect(
        purchaseOutcome({
          'success': false,
          'status': 'FAILED',
          'httpStatus': 422,
          'reference': 'DATA-uncertain',
          'walletDebitHeld': true
        }),
        PurchasePhase.pending);
  });
}
