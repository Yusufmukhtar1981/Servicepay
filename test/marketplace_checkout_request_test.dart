import 'dart:convert';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
// The platform store is required to reproduce the plugin's optimistic-cache failure.
// ignore: depend_on_referenced_packages
import 'package:shared_preferences_platform_interface/shared_preferences_platform_interface.dart';
import 'package:servicepay_app/marketplace/marketplace_checkout_request.dart';

class FailingPreferences extends InMemorySharedPreferencesStore {
  FailingPreferences() : super.withData({});
  int attempts = 0;
  @override
  Future<bool> setValue(String valueType, String key, Object value) async {
    attempts++;
    return false;
  }
}

String token(String id, [String signature = 'synthetic']) =>
    'header.${base64Url.encode(utf8.encode(jsonEncode({'id': id})))}.$signature';

void main() {
  const owner = '012345678901234567890123';
  const other = '012345678901234567890124';
  final cart = <String, dynamic>{
    'items': [{'productId': 'p1', 'quantity': 1}],
    'fulfillmentMethod': 'PICKUP', 'expectedTotalAmount': 1000,
  };
  setUp(() => SharedPreferences.setMockInitialValues({}));

  test('retry identity survives token renewal and fulfillment changes', () async {
    final first = await MarketplaceCheckoutRequest.prepare(token(owner), cart);
    final retry = await MarketplaceCheckoutRequest.prepare(
        token(owner, 'renewed'), {...cart, 'fulfillmentMethod': 'DELIVERY', 'expectedTotalAmount': 1250});
    expect(retry.key, first.key);
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getString(first.storageKey), first.key);
    expect(prefs.getString(first.storageKey), isNot(contains('header.')));
  });

  test('different owners and independent carts never share retry identities', () async {
    final first = await MarketplaceCheckoutRequest.prepare(token(owner), cart);
    final second = await MarketplaceCheckoutRequest.prepare(token(other), cart);
    final third = await MarketplaceCheckoutRequest.prepare(token(owner), {
      'items': [{'productId': 'p2', 'quantity': 1}],
    });
    expect({first.key, second.key, third.key}.length, 3);
  });

  test('concurrent preparations of one cart serialize onto a single key', () async {
    final requests = await Future.wait(List.generate(6,
        (_) => MarketplaceCheckoutRequest.prepare(token(owner), cart)));
    expect(requests.map((r) => r.key).toSet().length, 1);
  });

  test('failed native writes cannot be accepted from optimistic cache on retry', () async {
    await SharedPreferences.getInstance();
    final disk = FailingPreferences();
    SharedPreferencesStorePlatform.instance = disk;
    await expectLater(MarketplaceCheckoutRequest.prepare(token(owner), cart), throwsStateError);
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getKeys().where((k) => k.startsWith('marketplace.checkout.')), isNotEmpty);
    await expectLater(MarketplaceCheckoutRequest.prepare(token(owner), cart), throwsStateError);
    expect(disk.attempts, 2);
  });

  test('only receipt acknowledgment retires a retry key for a fresh purchase', () async {
    final first = await MarketplaceCheckoutRequest.prepare(token(owner), cart);
    await first.ensurePersisted();
    final repeated = await MarketplaceCheckoutRequest.prepare(token(owner), cart);
    expect(repeated.key, first.key);
    await first.acknowledge();
    final fresh = await MarketplaceCheckoutRequest.prepare(token(owner), cart);
    expect(fresh.key, isNot(first.key));
  });

  test('malformed identities fail closed before a checkout can be sent', () async {
    await expectLater(MarketplaceCheckoutRequest.prepare('not-a-session', cart), throwsStateError);
  });
}
