import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:servicepay_app/dashboard_screen.dart';
import 'package:servicepay_app/data_screen.dart';

void main() {
  for (final failedRefresh in [false, true]) {
    testWidgets('returning from DATA refreshes authoritative wallet, '
        'failedRefresh=$failedRefresh', (tester) async {
      SharedPreferences.setMockInitialValues({
        'user_name': 'Fixture Customer',
        'user_role': 'CUSTOMER',
        'auth_token': 'isolated-wallet-return-fixture',
        'wallet_balance': 1000.0,
      });
      await tester.binding.setSurfaceSize(const Size(390, 1000));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      var walletReads = 0;
      var balance = 1000;
      final client = MockClient((request) async {
        if (request.url.path.endsWith('/wallet')) {
          walletReads++;
          if (walletReads > 1 && failedRefresh) return http.Response('{}', 503);
          return http.Response(jsonEncode({'walletBalance': balance}), 200);
        }
        return http.Response('{}', 404);
      });
      await tester.pumpWidget(MaterialApp(home: DashboardScreen(client: client)));
      for (var i = 0; i < 15; i++) {
        await tester.pump(const Duration(milliseconds: 40));
      }
      final initialReads = walletReads;
      expect(initialReads, greaterThan(0));
      final data = find.text('Data').first;
      await tester.ensureVisible(data);
      await tester.tap(data);
      for (var i = 0; i < 10; i++) {
        await tester.pump(const Duration(milliseconds: 40));
      }
      expect(find.byType(DataScreen), findsOneWidget);
      // Simulate a changed backend result; this test never buys DATA.
      balance = 900;
      Navigator.of(tester.element(find.byType(DataScreen))).pop();
      for (var i = 0; i < 12; i++) {
        await tester.pump(const Duration(milliseconds: 40));
      }
      expect(walletReads, initialReads + 1);
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getDouble('wallet_balance'), failedRefresh ? 1000.0 : 900.0);
      await tester.pumpWidget(const SizedBox());
    });
  }
}
