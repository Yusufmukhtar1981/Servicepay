import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import 'package:servicepay_app/marketplace/marketplace_cart_store.dart';
import 'package:servicepay_app/marketplace/marketplace_checkout_screen.dart';
import 'package:servicepay_app/marketplace/marketplace_shops_screen.dart';
import 'package:servicepay_app/services/session_store.dart';

http.Response _json(Object body, [int code = 200]) =>
    http.Response(jsonEncode(body), code, headers: {'content-type': 'application/json'});

void main() {
  setUp(() async {
    FlutterSecureStorage.setMockInitialValues({});
    SharedPreferences.setMockInitialValues({});
    await SessionStore.clear();
    MarketplaceCartStore.clear();
    SharedPreferences.setMockInitialValues({'auth_token': 'mock-token-not-real'});
    MarketplaceCartStore.add({'_id': 'p1', 'title': 'Ankara fabric', 'price': 5000});
  });
  tearDown(MarketplaceCartStore.clear);

  Future<void> pump(WidgetTester tester, Widget w) async {
    tester.view.physicalSize = const Size(1000, 2600);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(MaterialApp(home: w));
    await tester.pumpAndSettle();
  }

  FilledButton placeButton(WidgetTester tester) =>
      tester.widget<FilledButton>(find.byWidgetPredicate((w) => w is FilledButton).last);
  Finder placeFinder() => find.byWidgetPredicate((w) => w is FilledButton).last;

  testWidgets('checkout stays blocked when options fail to load', (tester) async {
    final client = MockClient((_) async => _json({'success': false, 'message': 'Options offline'}, 503));
    await pump(tester, MarketplaceCheckoutScreen(optionsClient: client));
    expect(find.byKey(const Key('marketplace-options-error')), findsOneWidget);
    expect(find.text('Options offline'), findsOneWidget);
    expect(find.text('Checkout options unavailable'), findsOneWidget);
    expect(placeButton(tester).onPressed, isNull);
  });

  testWidgets('pickup hides address; delivery shows address and server fee', (tester) async {
    final requests = <Uri>[];
    final client = MockClient((req) async {
      requests.add(req.url);
      return _json({
        'success': true,
        'options': {'pickupEnabled': true, 'deliveryEnabled': true, 'deliveryFee': 1500, 'commissionEnabled': true},
      });
    });
    await pump(tester, MarketplaceCheckoutScreen(optionsClient: client));
    expect(requests.single.path, endsWith('/marketplace/checkout-options'));
    expect(find.text('Choose Pickup or Delivery'), findsOneWidget);
    expect(placeButton(tester).onPressed, isNull);

    await tester.tap(find.byKey(const Key('fulfillment-PICKUP')));
    await tester.pumpAndSettle();
    expect(find.text('Delivery Address'), findsNothing);
    expect(find.text('Delivery fee'), findsNothing);
    expect(find.textContaining('Place Order'), findsOneWidget);
    expect(find.textContaining('5,000.00'), findsWidgets);

    await tester.tap(find.byKey(const Key('fulfillment-DELIVERY')));
    await tester.pumpAndSettle();
    expect(find.text('Delivery Address'), findsOneWidget);
    expect(find.text('Delivery fee'), findsOneWidget);
    expect(find.textContaining('6,500.00'), findsWidgets);
  });

  testWidgets('delivery tile disabled when server has no fee', (tester) async {
    final client = MockClient((_) async => _json({
          'success': true,
          'options': {'pickupEnabled': true, 'deliveryEnabled': false, 'deliveryFee': null},
        }));
    await pump(tester, MarketplaceCheckoutScreen(optionsClient: client));
    await tester.tap(find.byKey(const Key('fulfillment-DELIVERY')));
    await tester.pumpAndSettle();
    expect(find.text('Delivery Address'), findsNothing);
    expect(find.text('Choose Pickup or Delivery'), findsOneWidget);
  });

  testWidgets('shop list navigates to shop products', (tester) async {
    final client = MockClient((req) async {
      if (req.url.path.endsWith('/marketplace/shops')) {
        return _json({
          'success': true,
          'shops': [{'_id': 's1', 'storeName': 'Kano Leatherworks', 'state': 'Kano', 'lga': 'Nassarawa'}],
          'pagination': {'page': 1, 'pages': 1, 'total': 1},
        });
      }
      expect(req.url.path, endsWith('/marketplace/shops/s1'));
      return _json({
        'success': true,
        'shop': {'_id': 's1', 'storeName': 'Kano Leatherworks', 'description': 'Hand-tooled bags'},
        'products': [{'_id': 'p9', 'title': 'Leather satchel', 'price': 18500}],
      });
    });
    await pump(tester, MarketplaceShopsScreen(client: client));
    expect(find.text('Kano Leatherworks'), findsOneWidget);
    await tester.tap(find.text('Kano Leatherworks'));
    await tester.pumpAndSettle();
    expect(find.text('Hand-tooled bags'), findsOneWidget);
    expect(find.text('Leather satchel'), findsOneWidget);
  });

  Future<MockClient> preparePayment(WidgetTester tester, MockClient orders) async {
    await SessionStore.clear();
    final encoded = base64Url.encode(utf8.encode(jsonEncode({'id': '012345678901234567890123'})));
    await SessionStore.writeToken('synthetic.$encoded.invalid-signature');
    final options = MockClient((_) async => _json({
      'success': true,
      'options': {'pickupEnabled': true, 'deliveryEnabled': false, 'deliveryFee': null},
    }));
    await pump(tester, MarketplaceCheckoutScreen(optionsClient: options, orderClient: orders));
    await tester.tap(find.byKey(const Key('fulfillment-PICKUP')));
    await tester.pumpAndSettle();
    await tester.enterText(find.widgetWithText(TextFormField, 'Customer Name'), 'Synthetic Customer');
    await tester.enterText(find.widgetWithText(TextFormField, 'Phone Number'), '00000000000');
    await tester.enterText(find.widgetWithText(TextFormField, 'Transaction PIN'), '1234');
    return options;
  }

  testWidgets('wallet checkout persists its key before POST and retires it only on receipt acknowledgment', (tester) async {
    final orders = MockClient((request) async {
      final prefs = await SharedPreferences.getInstance();
      final pending = prefs.getKeys().where((k) => k.startsWith('marketplace.checkout.'));
      expect(pending.length, 1);
      expect(prefs.getString(pending.single), request.headers['Idempotency-Key']);
      expect(request.url.path, endsWith('/marketplace/orders'));
      final body = jsonDecode(request.body);
      expect(body['fulfillmentMethod'], 'PICKUP');
      expect(body['expectedTotalAmount'], 5000);
      expect(body.containsKey('commissionAmount'), isFalse);
      return _json({'success': true, 'order': {'_id': '012345678901234567890125', 'orderReference': 'LOCAL-RECEIPT'}}, 201);
    });
    await preparePayment(tester, orders);
    await tester.ensureVisible(placeFinder());
    await tester.tap(placeFinder());
    // The processing indicator intentionally remains active until the receipt
    // is acknowledged; bounded frames do not wait for that ongoing animation.
    await tester.pump(const Duration(seconds: 1));
    await tester.pump(const Duration(milliseconds: 400));
    expect(find.text('Order Placed Successfully'), findsOneWidget);
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getKeys().where((k) => k.startsWith('marketplace.checkout.')), isNotEmpty);
    await tester.tap(find.text('Done'));
    await tester.pumpAndSettle();
    expect(prefs.getKeys().where((k) => k.startsWith('marketplace.checkout.')), isEmpty);
    expect(MarketplaceCartStore.count, 0);
  });

  testWidgets('malformed success retains the cart and reuses its durable retry identity', (tester) async {
    final keys = <String?>[];
    final orders = MockClient((request) async {
      keys.add(request.headers['Idempotency-Key']);
      return _json({'success': true}); // No trustworthy order receipt.
    });
    await preparePayment(tester, orders);
    await tester.ensureVisible(placeFinder());
    await tester.tap(placeFinder());
    await tester.pumpAndSettle();
    expect(find.textContaining('Payment result could not be confirmed'), findsOneWidget);
    expect(MarketplaceCartStore.count, 1);
    await tester.tap(placeFinder());
    await tester.pumpAndSettle();
    expect(keys.length, 2);
    expect(keys.toSet().length, 1);
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getKeys().where((k) => k.startsWith('marketplace.checkout.')), isNotEmpty);
  });
}
