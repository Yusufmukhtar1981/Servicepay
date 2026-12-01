import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:servicepay_app/dashboard_screen.dart';
import 'package:servicepay_app/wallet_screen.dart';
import 'package:servicepay_app/widgets/customer_dashboard_visibility.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _testAccount = {
  'status': 'ACTIVE',
  'accountNumber': '0000000042',
  'accountName': 'Test Customer',
  'bankName': 'Fixture Bank',
};

http.Response _response(int status, Map<String, Object?> body) =>
    http.Response(jsonEncode(body), status);

http.Response _saved(Map<String, Object?> account) => _response(
    200, {'success': true, 'data': {'virtualAccount': account}});

Future<void> _openWallet(WidgetTester tester, http.Client client) async {
  SharedPreferences.setMockInitialValues({
    'auth_token': 'fixture-token',
    'user_role': 'CUSTOMER',
    'user_name': 'Test Customer',
  });
  await tester.binding.setSurfaceSize(const Size(390, 950));
  addTearDown(() => tester.binding.setSurfaceSize(null));
  addTearDown(client.close);
  await tester.pumpWidget(
    MaterialApp(home: WalletScreen(virtualAccountClient: client)),
  );
  await tester.pumpAndSettle();
}

Future<void> _tap(WidgetTester tester, String label) async {
  final button = find.text(label);
  await tester.ensureVisible(button);
  await tester.pump();
  await tester.tap(button);
  await tester.pump();
}

void main() {
  testWidgets('one request displays confirmed account details and success',
      (tester) async {
    final create = Completer<http.Response>();
    int posts = 0;
    await _openWallet(tester, MockClient((request) async {
      expect(request.url.path, '/api/securewave/virtual-account');
      expect(request.headers['Authorization'], 'Bearer fixture-token');
      if (request.method == 'GET') return _saved({'status': 'NOT_CREATED'});
      posts++;
      return create.future;
    }));
    await _tap(tester, 'Create Virtual Account');
    final creation = find.ancestor(
      of: find.text('Creating Account...'),
      matching: find.byWidgetPredicate((widget) => widget is FilledButton),
    );
    expect(tester.widget<FilledButton>(creation).onPressed, isNull);
    await tester.tap(creation, warnIfMissed: false);
    expect(posts, 1);
    create.complete(_response(201, {'success': true, 'data': _testAccount}));
    await tester.pumpAndSettle();
    expect(find.text('0000000042'), findsWidgets);
    expect(find.text('Fixture Bank'), findsWidgets);
    expect(find.text('Test Customer'), findsWidgets);
    expect(find.text('Virtual account created successfully.'), findsOneWidget);
    expect(posts, 1);
  });

  testWidgets('incomplete success does not show success or allow a blind retry',
      (tester) async {
    int posts = 0;
    int reads = 0;
    await _openWallet(tester, MockClient((request) async {
      if (request.method == 'POST') {
        posts++;
        return _response(201, {
          'success': true,
          'data': {'status': 'ACTIVE', 'accountNumber': '0000000042'},
        });
      }
      reads++;
      return switch (reads) {
        1 => _saved({'status': 'NOT_CREATED'}),
        2 => _response(503, {'success': false}),
        3 => _saved({'status': 'PENDING'}),
        _ => _saved(_testAccount),
      };
    }));
    await _tap(tester, 'Create Virtual Account');
    await tester.pumpAndSettle();
    expect(find.text('Virtual account created successfully.'), findsNothing);
    expect(find.text('0000000042'), findsNothing);
    expect(find.text('Create Virtual Account'), findsNothing);
    await _tap(tester, 'Check Account Status');
    await tester.pumpAndSettle();
    expect(find.text('Check Account Status'), findsOneWidget);
    await _tap(tester, 'Check Account Status');
    await tester.pumpAndSettle();
    expect(find.text('0000000042'), findsWidgets);
    expect(posts, 1);
    expect(reads, 4);
  });

  testWidgets('transport failure reads the saved result without re-creating',
      (tester) async {
    int posts = 0;
    int reads = 0;
    await _openWallet(tester, MockClient((request) async {
      if (request.method == 'POST') {
        posts++;
        throw http.ClientException('fixture transport failure');
      }
      return ++reads == 1
          ? _saved({'status': 'NOT_CREATED'})
          : _saved(_testAccount);
    }));
    await _tap(tester, 'Create Virtual Account');
    await tester.pumpAndSettle();
    expect(find.text('Your virtual account is ready.'), findsOneWidget);
    expect(find.text('0000000042'), findsWidgets);
    expect(posts, 1);
    expect(reads, 2);
  });

  testWidgets('provider failure stays failed and does not generate on its own',
      (tester) async {
    int posts = 0;
    await _openWallet(tester, MockClient((request) async {
      if (request.method == 'POST') {
        posts++;
        return _response(503, {
          'success': false,
          'message': 'Virtual account service is temporarily unavailable.',
        });
      }
      return _saved({'status': posts == 0 ? 'NOT_CREATED' : 'FAILED'});
    }));
    await _tap(tester, 'Create Virtual Account');
    await tester.pumpAndSettle();
    expect(find.text('Retry Virtual Account'), findsOneWidget);
    expect(find.text('Virtual account service is temporarily unavailable.'),
        findsOneWidget);
    expect(posts, 1);
  });

  testWidgets('reopening Home reads the current saved virtual account',
      (tester) async {
    SharedPreferences.setMockInitialValues({
      'auth_token': 'fixture-token',
      'user_role': 'CUSTOMER',
      'user_name': 'Test Customer',
    });
    final visibility = ValueNotifier<bool>(true);
    addTearDown(visibility.dispose);
    int reads = 0;
    final client = MockClient((request) async {
      if (request.url.path.endsWith('/securewave/virtual-account')) {
        expect(request.method, 'GET');
        return _saved(++reads == 1 ? {'status': 'NOT_CREATED'} : _testAccount);
      }
      return http.Response('{}', 404);
    });
    addTearDown(client.close);
    await tester.pumpWidget(MaterialApp(
      home: ValueListenableBuilder<bool>(
        valueListenable: visibility,
        child: DashboardScreen(client: client),
        builder: (_, visible, child) =>
            CustomerDashboardVisibility(visible: visible, child: child!),
      ),
    ));
    await tester.pump(const Duration(milliseconds: 200));
    expect(reads, 1);
    expect(find.byKey(const Key('customer-funding-account')), findsNothing);
    visibility.value = false;
    await tester.pump();
    visibility.value = true;
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 200));
    expect(reads, 2);
    expect(find.text('0000000042'), findsOneWidget);
  });
}
