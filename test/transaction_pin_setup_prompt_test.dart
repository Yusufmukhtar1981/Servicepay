import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:servicepay_app/widgets/secret_visibility.dart';
import 'package:servicepay_app/widgets/transaction_pin_setup_prompt.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  Future<void> run(WidgetTester tester, bool pinSet, String token) async {
    SharedPreferences.setMockInitialValues({'token': token});
    final client = MockClient((request) async {
      expect(request.method, 'GET');
      return http.Response(
          jsonEncode({'success': true, 'transactionPinSet': pinSet}), 200);
    });
    await tester.pumpWidget(MaterialApp(
      home: Builder(
        builder: (context) => TextButton(
          onPressed: () =>
              TransactionPinSetupPrompt.maybeShow(context, client: client),
          child: const Text('go'),
        ),
      ),
    ));
    await tester.tap(find.text('go'));
    await tester.pumpAndSettle();
  }

  testWidgets('asks a customer without a PIN, once, and allows Later',
      (tester) async {
    await run(tester, false, 'no-pin');
    expect(find.text('Set up your Transaction PIN'), findsOneWidget);
    await tester.tap(find.text('Later'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('go'));
    await tester.pumpAndSettle();
    expect(find.text('Set up your Transaction PIN'), findsNothing);
  });

  testWidgets('leaves a customer with a PIN alone', (tester) async {
    await run(tester, true, 'has-pin');
    expect(find.text('Set up your Transaction PIN'), findsNothing);
  });

  testWidgets('eye icon shows and hides a secret field', (tester) async {
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: SecretVisibility(
          builder: (hidden, toggle) => TextField(
              obscureText: hidden,
              decoration: InputDecoration(suffixIcon: toggle)),
        ),
      ),
    ));
    bool obscured() =>
        tester.widget<TextField>(find.byType(TextField)).obscureText;
    expect(obscured(), isTrue);
    await tester.tap(find.byTooltip('Show'));
    await tester.pump();
    expect(obscured(), isFalse);
    await tester.tap(find.byTooltip('Hide'));
    await tester.pump();
    expect(obscured(), isTrue);
  });
}
