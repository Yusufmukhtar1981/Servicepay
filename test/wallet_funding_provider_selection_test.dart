import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:servicepay_app/wallet_screen.dart';
import 'package:shared_preferences/shared_preferences.dart';

http.Response _json(int status, Map<String, Object?> body) =>
    http.Response(jsonEncode(body), status);

Future<void> _pumpWallet(WidgetTester tester, http.Client client) async {
  SharedPreferences.setMockInitialValues(<String, Object>{
    'auth_token': 'test-customer-token',
    'user_role': 'CUSTOMER',
    'user_name': 'Amina Musa',
  });
  await tester.binding.setSurfaceSize(const Size(390, 950));
  addTearDown(() => tester.binding.setSurfaceSize(null));
  addTearDown(client.close);
  await tester.pumpWidget(
    MaterialApp(home: WalletScreen(virtualAccountClient: client)),
  );
  await tester.pumpAndSettle();
}

void main() {
  testWidgets(
      'shows only SecureWaveNG when Paystack is unapproved and never shows Fincra',
      (WidgetTester tester) async {
    final MockClient client = MockClient((http.Request request) async {
      if (request.url.path.endsWith('/securewave/virtual-account') &&
          request.method == 'GET') {
        return _json(200, <String, Object?>{
          'success': true,
          'data': <String, Object?>{
            'hasVirtualAccount': true,
            'customerName': 'Amina Musa',
            'virtualAccount': <String, Object?>{
              'provider': 'SECUREWAVENG',
              'status': 'ACTIVE',
              'accountNumber': '1234567890',
              'accountName': 'Amina Musa',
              'bankName': 'SafeHaven MFB',
            },
            'availableProviders': <Map<String, Object?>>[
              <String, Object?>{
                'provider': 'SECUREWAVENG',
                'displayName': 'SecureWaveNG',
                'isPrimary': true,
              },
              // Even if a stale response ever included FINCRA, UI must filter it out.
              <String, Object?>{
                'provider': 'FINCRA',
                'displayName': 'Fincra',
                'isPrimary': false,
              },
            ],
          },
        });
      }
      return _json(200, <String, Object?>{'success': true, 'data': <String, Object?>{}});
    });

    await _pumpWallet(tester, client);

    expect(find.byKey(const Key('funding_provider_SECUREWAVENG')), findsOneWidget);
    expect(find.byKey(const Key('funding_provider_PAYSTACK')), findsNothing);
    expect(find.byKey(const Key('funding_provider_FINCRA')), findsNothing);
    expect(find.text('1234567890'), findsWidgets);
    expect(find.text('Provider: SecureWaveNG'), findsOneWidget);
  });

  testWidgets(
      'customer can switch between SecureWaveNG and approved Paystack and create Paystack DVA independently',
      (WidgetTester tester) async {
    String? postedProvider;
    final MockClient client = MockClient((http.Request request) async {
      if (request.url.path.endsWith('/securewave/virtual-account') &&
          request.method == 'GET') {
        return _json(200, <String, Object?>{
          'success': true,
          'data': <String, Object?>{
            'hasVirtualAccount': true,
            'customerName': 'Amina Musa',
            'virtualAccount': <String, Object?>{
              'provider': 'SECUREWAVENG',
              'status': 'ACTIVE',
              'accountNumber': '1234567890',
              'accountName': 'Amina Musa',
              'bankName': 'SafeHaven MFB',
            },
            'availableProviders': <Map<String, Object?>>[
              <String, Object?>{
                'provider': 'SECUREWAVENG',
                'displayName': 'SecureWaveNG',
                'isPrimary': true,
              },
              <String, Object?>{
                'provider': 'PAYSTACK',
                'displayName': 'Paystack',
                'isPrimary': false,
              },
            ],
            'accountsByProvider': <String, Object?>{
              'SECUREWAVENG': <String, Object?>{
                'provider': 'SECUREWAVENG',
                'status': 'ACTIVE',
                'accountNumber': '1234567890',
                'accountName': 'Amina Musa',
                'bankName': 'SafeHaven MFB',
              },
              'PAYSTACK': <String, Object?>{
                'provider': 'PAYSTACK',
                'status': 'NOT_CREATED',
              },
            },
          },
        });
      }
      if (request.url.path.endsWith('/securewave/virtual-account') &&
          request.method == 'POST') {
        final Map<String, dynamic> body =
            jsonDecode(request.body) as Map<String, dynamic>;
        postedProvider = body['provider']?.toString();
        return _json(201, <String, Object?>{
          'success': true,
          'message': 'Paystack Dedicated Virtual Account created successfully.',
          'data': <String, Object?>{
            'provider': 'PAYSTACK',
            'status': 'ACTIVE',
            'accountNumber': '7099887766',
            'accountName': 'Amina Musa',
            'bankName': 'Wema Bank',
          },
        });
      }
      return _json(200, <String, Object?>{'success': true, 'data': <String, Object?>{}});
    });

    await _pumpWallet(tester, client);

    expect(find.text('1234567890'), findsWidgets);
    expect(find.byKey(const Key('funding_provider_PAYSTACK')), findsOneWidget);

    await tester.ensureVisible(find.byKey(const Key('funding_provider_PAYSTACK')));
    await tester.tap(find.byKey(const Key('funding_provider_PAYSTACK')));
    await tester.pumpAndSettle();

    expect(find.text('Create Virtual Account'), findsOneWidget);
    await tester.ensureVisible(find.text('Create Virtual Account'));
    await tester.tap(find.text('Create Virtual Account'));
    await tester.pumpAndSettle();

    expect(postedProvider, 'PAYSTACK');
    expect(find.text('7099887766'), findsWidgets);
    expect(find.text('Wema Bank'), findsWidgets);
    expect(find.text('Provider: Paystack'), findsOneWidget);

    // Switching back to SecureWaveNG preserves the existing SecureWaveNG account
    await tester.ensureVisible(find.byKey(const Key('funding_provider_SECUREWAVENG')));
    await tester.tap(find.byKey(const Key('funding_provider_SECUREWAVENG')));
    await tester.pumpAndSettle();

    expect(find.text('1234567890'), findsWidgets);
    expect(find.text('Provider: SecureWaveNG'), findsOneWidget);
  });
}
