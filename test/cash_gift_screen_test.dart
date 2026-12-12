import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:servicepay_app/cash_gift/cash_gift_api.dart';
import 'package:servicepay_app/cash_gift/cash_gift_details_screen.dart';
import 'package:servicepay_app/cash_gift/cash_gift_screen.dart';
import 'package:servicepay_app/services/customer_push_navigation.dart';
import 'package:servicepay_app/services/customer_push_payload.dart';

void main() {
  testWidgets(
      'Customer Cash Gift verifies recipient, previews gift, confirms with PIN, and opens Gift Details',
      (tester) async {
    bool sentCalled = false;
    final mockClient = MockClient((req) async {
      final path = req.url.path;
      if (path.endsWith('/cash-gifts/config')) {
        return http.Response(
          jsonEncode(<String, dynamic>{
            'success': true,
            'data': <String, dynamic>{
              'enabled': true,
              'minAmount': 100,
              'maxAmount': 500000,
              'walletBalance': 25000,
              'senderName': 'Amina Yusuf',
              'occasions': CashGiftApi.defaultOccasions,
            },
          }),
          200,
        );
      }
      if (path.contains('/cash-gifts/recipient/08033334444')) {
        return http.Response(
          jsonEncode(<String, dynamic>{
            'success': true,
            'data': <String, dynamic>{
              'recipient': <String, dynamic>{
                'id': 'rec1',
                'fullName': 'Ibrahim Musa',
                'phone': '08033334444',
              },
            },
          }),
          200,
        );
      }
      if (path.endsWith('/cash-gifts/send')) {
        sentCalled = true;
        final body = jsonDecode(req.body) as Map<String, dynamic>;
        expect(body['pin'], '1234');
        expect(body['occasion'], 'Birthday');
        return http.Response(
          jsonEncode(<String, dynamic>{
            'success': true,
            'duplicate': false,
            'data': <String, dynamic>{
              'senderWalletBalance': 20000,
              'gift': <String, dynamic>{
                'id': 'gift-1',
                'reference': 'SPG-TEST-001',
                'senderName': 'Amina Yusuf',
                'recipientName': 'Ibrahim Musa',
                'amount': 5000,
                'occasion': 'Birthday',
                'message': 'Happy Birthday!',
                'status': 'SUCCESS',
                'createdAt': '2026-12-12T10:00:00.000Z',
              },
            },
          }),
          200,
        );
      }
      return http.Response(
        jsonEncode(<String, dynamic>{
          'success': true,
          'data': <String, dynamic>{'gifts': <dynamic>[]},
        }),
        200,
      );
    });

    final api = CashGiftApi(
      client: mockClient,
      baseUrl: 'https://api.test/api',
      tokenLoader: () async => 'test-token',
    );
    await tester.pumpWidget(MaterialApp(home: ServicePayCashGiftScreen(api: api)));
    await tester.pumpAndSettle();

    expect(find.text('Cash Gift'), findsOneWidget);
    expect(find.text('Send a Gift'), findsOneWidget);
    expect(find.text('Received Gifts'), findsOneWidget);
    expect(find.text('Sent Gifts'), findsOneWidget);
    expect(find.text('Gift History'), findsOneWidget);

    await tester.enterText(find.byKey(const Key('cash_gift_phone_field')), '08033334444');
    await tester.pumpAndSettle();
    expect(find.text('Ibrahim Musa'), findsOneWidget);

    await tester.enterText(find.byKey(const Key('cash_gift_amount_field')), '5000');
    await tester.enterText(find.byKey(const Key('cash_gift_message_field')), 'Happy Birthday!');

    await tester.ensureVisible(find.byKey(const Key('cash_gift_preview_btn')));
    await tester.tap(find.byKey(const Key('cash_gift_preview_btn')));
    await tester.pumpAndSettle();

    expect(find.text('Gift Preview'), findsOneWidget);
    expect(find.text('For Ibrahim Musa'), findsOneWidget);

    await tester.ensureVisible(find.byKey(const Key('cash_gift_confirm_send_btn')));
    await tester.tap(find.byKey(const Key('cash_gift_confirm_send_btn')));
    await tester.pumpAndSettle();

    await tester.enterText(find.byKey(const Key('cash_gift_pin_field')), '1234');
    await tester.tap(find.byKey(const Key('cash_gift_confirm_pin_btn')));
    await tester.pumpAndSettle();

    expect(sentCalled, isTrue);
    expect(find.text('Cash Gift Details'), findsOneWidget);
    expect(find.text('SPG-TEST-001'), findsOneWidget);
    expect(find.text('Amina Yusuf'), findsOneWidget);
    expect(find.text('Ibrahim Musa'), findsOneWidget);
  });

  test('Push notification destination routes CASH_GIFT to CashGiftDetailsScreen', () {
    final notif = <String, dynamic>{
      'action': 'CASH_GIFT',
      'referenceType': 'CASH_GIFT',
      'referenceId': '65f111111111111111111111',
      'reference': 'SPG-NOTIF-1',
    };
    expect(CustomerPushPayload.destination(notif), 'CASH_GIFT');
    final screen = customerPushDestination(notif);
    expect(screen, isA<CashGiftDetailsScreen>());
  });
}
