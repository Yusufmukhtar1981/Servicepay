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

  testWidgets(
      'Customer creates shareable ServicePay Gift Link, sees WhatsApp/SMS/Copy share card, and cancels with refund',
      (tester) async {
    bool linkCreated = false;
    bool linkCancelled = false;

    final mockClient = MockClient((req) async {
      final path = req.url.path;
      if (path.endsWith('/cash-gifts/config')) {
        return http.Response(
          jsonEncode(<String, dynamic>{
            'success': true,
            'data': <String, dynamic>{
              'enabled': true,
              'giftLinkEnabled': true,
              'minAmount': 100,
              'maxAmount': 500000,
              'walletBalance': 30000,
              'senderName': 'Amina Yusuf',
              'occasions': CashGiftApi.defaultOccasions,
            },
          }),
          200,
        );
      }
      if (path.endsWith('/cash-gifts/links') && req.method == 'POST') {
        linkCreated = true;
        return http.Response(
          jsonEncode(<String, dynamic>{
            'success': true,
            'duplicate': false,
            'data': <String, dynamic>{
              'giftUrl': 'https://api.servicepay.ng/gift/securetoken1234567890',
              'shareText': 'Claim your ₦5,000 ServicePay Gift Link!',
              'gift': <String, dynamic>{
                'id': 'gl-1',
                'reference': 'SPGL-TEST-001',
                'deliveryMode': 'LINK',
                'senderName': 'Amina Yusuf',
                'recipientName': '',
                'amount': 5000,
                'occasion': 'Birthday',
                'message': 'Enjoy!',
                'status': 'PENDING',
                'giftStatus': 'PENDING',
                'giftUrl': 'https://api.servicepay.ng/gift/securetoken1234567890',
                'shareText': 'Claim your ₦5,000 ServicePay Gift Link!',
                'canCancel': true,
                'createdAt': '2026-12-13T10:00:00.000Z',
              },
            },
          }),
          200,
          headers: const <String, String>{
            'content-type': 'application/json; charset=utf-8',
          },
        );
      }
      if (path.endsWith('/cash-gifts/links/SPGL-TEST-001/cancel')) {
        linkCancelled = true;
        return http.Response(
          jsonEncode(<String, dynamic>{
            'success': true,
            'message': 'Gift Link cancelled and refunded to your ServicePay wallet.',
            'data': <String, dynamic>{
              'gift': <String, dynamic>{
                'id': 'gl-1',
                'reference': 'SPGL-TEST-001',
                'deliveryMode': 'LINK',
                'senderName': 'Amina Yusuf',
                'amount': 5000,
                'occasion': 'Birthday',
                'status': 'REVERSED',
                'giftStatus': 'CANCELLED',
                'canCancel': false,
                'createdAt': '2026-12-13T10:00:00.000Z',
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

    await tester.tap(find.byKey(const Key('cash_gift_mode_link')));
    await tester.pumpAndSettle();

    // Verify Recipient Name & Lock to Phone Number have explicit high-contrast dark hint/label/text styles
    final nameField = tester.widget<TextField>(
      find.byKey(const Key('gift_link_recipient_name_field')),
    );
    final phoneField = tester.widget<TextField>(
      find.byKey(const Key('gift_link_recipient_phone_field')),
    );
    expect(nameField.decoration?.hintStyle?.color, const Color(0xFF475569));
    expect(nameField.decoration?.labelStyle?.color, const Color(0xFF0F3D2E));
    expect(nameField.style?.color, const Color(0xFF102A22));
    expect(nameField.cursorColor, const Color(0xFF0F3D2E));
    expect(phoneField.decoration?.hintStyle?.color, const Color(0xFF475569));
    expect(phoneField.decoration?.labelStyle?.color, const Color(0xFF0F3D2E));
    expect(phoneField.style?.color, const Color(0xFF102A22));
    expect(phoneField.cursorColor, const Color(0xFF0F3D2E));

    await tester.enterText(find.byKey(const Key('cash_gift_amount_field')), '5000');
    await tester.enterText(find.byKey(const Key('cash_gift_message_field')), 'Enjoy!');
    await tester.ensureVisible(find.byKey(const Key('cash_gift_preview_btn')));
    await tester.tap(find.byKey(const Key('cash_gift_preview_btn')));
    await tester.pumpAndSettle();

    await tester.ensureVisible(find.byKey(const Key('cash_gift_confirm_send_btn')));
    await tester.tap(find.byKey(const Key('cash_gift_confirm_send_btn')));
    await tester.pumpAndSettle();

    await tester.enterText(find.byKey(const Key('cash_gift_pin_field')), '1234');
    await tester.tap(find.byKey(const Key('cash_gift_confirm_pin_btn')));
    await tester.pumpAndSettle();

    expect(linkCreated, isTrue);
    expect(find.byKey(const Key('gift_link_share_card')), findsOneWidget);
    expect(find.byKey(const Key('gift_link_share_whatsapp_btn')), findsOneWidget);
    expect(find.byKey(const Key('gift_link_share_sms_btn')), findsOneWidget);
    expect(find.byKey(const Key('gift_link_copy_btn')), findsOneWidget);

    await tester.ensureVisible(find.byKey(const Key('cancel_gift_link_btn')));
    await tester.tap(find.byKey(const Key('cancel_gift_link_btn')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('confirm_cancel_gift_link_btn')));
    await tester.pumpAndSettle();

    expect(linkCancelled, isTrue);
    expect(find.text('CANCELLED'), findsWidgets);
  });

  testWidgets(
      'Customer claims a ServicePay Gift Link in-app with OTP verification',
      (tester) async {
    bool otpRequested = false;
    bool claimed = false;

    final mockClient = MockClient((req) async {
      final path = req.url.path;
      if (path.endsWith('/cash-gifts/config')) {
        return http.Response(
          jsonEncode(<String, dynamic>{
            'success': true,
            'data': <String, dynamic>{
              'enabled': true,
              'walletBalance': 1000,
              'occasions': CashGiftApi.defaultOccasions,
            },
          }),
          200,
        );
      }
      if (path.endsWith('/cash-gifts/links/public/tokenabc1234567890')) {
        return http.Response(
          jsonEncode(<String, dynamic>{
            'success': true,
            'data': <String, dynamic>{
              'gift': <String, dynamic>{
                'reference': 'SPGL-CLAIM-1',
                'senderName': 'Amina Yusuf',
                'amount': 4000,
                'occasion': 'Thank You',
                'message': 'Appreciation!',
                'giftStatus': 'PENDING',
                'claimable': true,
              },
            },
          }),
          200,
        );
      }
      if (path.endsWith('/cash-gifts/links/tokenabc1234567890/claim/request-otp')) {
        otpRequested = true;
        return http.Response(
          jsonEncode(<String, dynamic>{
            'success': true,
            'message': 'Verification code sent.',
          }),
          200,
        );
      }
      if (path.endsWith('/cash-gifts/links/tokenabc1234567890/claim')) {
        claimed = true;
        return http.Response(
          jsonEncode(<String, dynamic>{
            'success': true,
            'data': <String, dynamic>{
              'gift': <String, dynamic>{
                'id': 'gl-claim-1',
                'reference': 'SPGL-CLAIM-1',
                'deliveryMode': 'LINK',
                'senderName': 'Amina Yusuf',
                'recipientName': 'Ibrahim Musa',
                'amount': 4000,
                'occasion': 'Thank You',
                'status': 'SUCCESS',
                'giftStatus': 'CLAIMED',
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

    await tester.tap(find.byKey(const Key('cash_gift_open_claim_btn')));
    await tester.pumpAndSettle();

    await tester.enterText(
      find.byKey(const Key('claim_gift_link_input')),
      'https://api.servicepay.ng/gift/tokenabc1234567890',
    );
    await tester.tap(find.byKey(const Key('claim_gift_link_preview_btn')));
    await tester.pumpAndSettle();

    expect(find.text('From: Amina Yusuf'), findsOneWidget);
    await tester.tap(find.byKey(const Key('claim_gift_link_send_otp_btn')));
    await tester.pumpAndSettle();
    expect(otpRequested, isTrue);

    await tester.enterText(
      find.byKey(const Key('claim_gift_link_otp_input')),
      '654321',
    );
    await tester.tap(find.byKey(const Key('claim_gift_link_submit_btn')));
    await tester.pumpAndSettle();

    expect(claimed, isTrue);
    expect(find.text('SPGL-CLAIM-1'), findsOneWidget);
    expect(find.text('CLAIMED'), findsWidgets);
  });
}
