import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:servicepay_app/aggregator/onboarding_api.dart';
import 'package:servicepay_app/aggregator/onboarding_widgets.dart';
import 'package:servicepay_app/create_customer_screen.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  setUp(() => SharedPreferences.setMockInitialValues(
      <String, Object>{'token': 'aggregator-token'}));

  void phoneViewport(WidgetTester tester) {
    tester.view.physicalSize = const Size(360, 740);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
  }

  testWidgets('form sends contact details only, never credentials',
      (tester) async {
    phoneViewport(tester);
    Map<String, dynamic>? sent;
    final api = OnboardingApi(client: MockClient((http.Request request) async {
      sent = jsonDecode(request.body) as Map<String, dynamic>;
      return http.Response(
          jsonEncode({
            'success': true,
            'activationUrl': 'https://api.servicepay.ng/api/onboarding/activate'
          }),
          201);
    }));
    await tester.pumpWidget(MaterialApp(home: CreateCustomerScreen(api: api)));
    expect(find.textContaining('Password'), findsNothing);

    Future<void> tapSend() async {
      await tester.ensureVisible(find.text('Send invitation'));
      await tester.tap(find.text('Send invitation'));
      await tester.pumpAndSettle();
    }

    await tapSend();
    expect(sent, isNull, reason: 'offscreen required fields are validated');

    final fields = find.byType(TextFormField);
    await tester.enterText(fields.at(0), 'Amina');
    await tester.enterText(fields.at(1), 'Bello');
    await tester.enterText(fields.at(2), '08031110001');
    Future<void> choose(String label, String value) async {
      await tester.ensureVisible(find.text(label));
      await tester.tap(find.text(label));
      await tester.pumpAndSettle();
      await tester.tap(find.text(value).last);
      await tester.pumpAndSettle();
    }

    await choose('State', 'Abia');
    await choose('Local Government Area', 'Aba North');
    await tapSend();
    expect(sent, <String, dynamic>{
      'firstName': 'Amina',
      'lastName': 'Bello',
      'phone': '08031110001',
      'email': '',
      'state': 'Abia',
      'lga': 'Aba North',
    });
    expect(find.text('Send link on WhatsApp'), findsOneWidget);
  });

  testWidgets('dashboard panel shows the sections on a phone', (tester) async {
    phoneViewport(tester);
    final api = OnboardingApi(client: MockClient((http.Request request) async {
      final body = request.url.path.endsWith('summary')
          ? {
              'success': true,
              'summary': {
                'totalOnboarded': 3,
                'onboardedToday': 1,
                'activeCustomers': 2,
                'inactiveCustomers': 1,
                'customersWithTransactions': 2,
                'transactionVolume': 12500,
                'pendingActivations': 4
              }
            }
          : {
              'success': true,
              'referralLink': 'https://servicepay.ng/register?ref=SP-AGG-1'
            };
      return http.Response(jsonEncode(body), 200);
    }));
    await tester.pumpWidget(MaterialApp(
        home: Scaffold(
            body: SingleChildScrollView(
                child: AggregatorOnboardingPanel(api: api)))));
    await tester.pumpAndSettle();
    for (final label in [
      'Onboard New Customer',
      'Total Customers Onboarded',
      "Today's Onboarding",
      'Active Customers',
      'Inactive Customers',
      'Customers with Successful Transactions',
      'Total Transaction Volume',
      'Unique Referral Link',
      '₦12,500.00',
      'Onboarding History (4 pending)',
    ]) {
      expect(find.text(label), findsOneWidget, reason: label);
    }
    expect(tester.takeException(), isNull);
  });
}
