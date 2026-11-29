import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:servicepay_app/transaction_presentation.dart';
import 'package:servicepay_app/transactions_screen.dart';

void main() {
  testWidgets('Airtime history opens full balance details and preserves verification access', (tester) async {
    SharedPreferences.setMockInitialValues({'servicepay_secure_session_present': true});
    const storage = MethodChannel('plugins.it_nomads.com/flutter_secure_storage');
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(storage, (call) async =>
            call.method == 'read' ? 'isolated-widget-session' : null);
    addTearDown(() {
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(storage, null);
    });
    await http.runWithClient(() async {
      await tester.pumpWidget(const MaterialApp(home: TransactionsScreen(isActive: false)));
      await tester.pumpAndSettle();
      expect(find.text('Balance Before: ₦500.00'), findsOneWidget);
      await tester.tap(find.text('Airtime'));
      await tester.pumpAndSettle();
      expect(find.text('Balance Before'), findsOneWidget);
      expect(find.text('Balance After'), findsOneWidget);
      expect(find.text('Transaction ID'), findsOneWidget);
      expect(find.text('t1'), findsOneWidget);
      expect(find.text('Airtime status & verification'), findsOneWidget);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    }, () => MockClient((request) async {
      expect(request.method, 'GET');
      expect(request.url.path, '/api/transactions');
      return http.Response(jsonEncode({
        'success': true,
        'transactions': [{
          'id': 'transaction:t1', 'sourceId': 't1', 'source': 'TRANSACTION',
          'type': 'AIRTIME', 'reference': 'WIDGET-AIRTIME-ONLY',
          'amount': 100, 'direction': 'DEBIT', 'status': 'SUCCESSFUL',
          'createdAt': '2026-11-29T10:00:00Z',
          'balanceBefore': 500, 'balanceAfter': 400,
          'balanceSnapshot': {'available': true, 'source': 'IMMUTABLE_WALLET_LEDGER'},
        }],
        'pagination': {'hasMore': false},
      }), 200);
    }));
  });

  test('only authenticated ledger projections display balances, including zero', () {
    final data = <String, dynamic>{
      'balanceBefore': 100, 'balanceAfter': 0,
      'balanceSnapshot': {
        'available': true, 'source': 'IMMUTABLE_WALLET_LEDGER'
      },
    };
    final p = TransactionPresentation(data);
    expect(p.balanceBefore, 100);
    expect(p.balanceAfter, 0);
    expect(p.details.map((e) => '${e.key}: ${e.value}'),
        containsAll(['Balance Before: ₦100.00', 'Balance After: ₦0.00']));
    for (final payload in <Map<String, dynamic>>[
      {}, {'walletBalance': 9000},
      {'balanceBefore': 100, 'balanceAfter': 0},
      {'providerResponse': data},
      {...data, 'balanceBefore': null, 'balanceAfter': double.nan},
    ]) {
      final missing = TransactionPresentation(payload);
      expect(missing.balanceBefore, isNull);
      expect(missing.balanceAfter, isNull);
      expect(missing.balanceText(missing.balanceBefore), 'Not Available');
    }
  });

  testWidgets('phone history card wraps reference and balances without overflow', (tester) async {
    tester.view.physicalSize = const Size(320, 900);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    var opened = false;
    await tester.pumpWidget(MaterialApp(home: Scaffold(body: SingleChildScrollView(
      child: CustomerTransactionCard(
        title: 'Airtime Purchase', description: '08000000000',
        amount: 100, direction: 'DEBIT', status: 'SUCCESSFUL',
        date: '29/11/2026 14:30', icon: Icons.phone,
        statusColor: Colors.green, directionColor: Colors.white,
        balanceBefore: 500, balanceAfter: 400,
        reference: 'SERVICEPAY-TRANSACTION-REFERENCE-1234567890',
        onTap: () { opened = true; },
      ),
    ))));
    expect(find.text('Balance Before: ₦500.00'), findsOneWidget);
    expect(find.text('Balance After: ₦400.00'), findsOneWidget);
    expect(tester.takeException(), isNull);
    await tester.tap(find.text('Airtime Purchase'));
    expect(opened, isTrue);
  });
}
