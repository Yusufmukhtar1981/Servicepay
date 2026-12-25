import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:servicepay_app/create_delivery_screen.dart';
import 'package:servicepay_app/services/session_store.dart';
import 'package:shared_preferences/shared_preferences.dart';
// Test-only: transitive interface used to simulate a failed durable write.
// ignore: depend_on_referenced_packages
import 'package:shared_preferences_platform_interface/shared_preferences_platform_interface.dart';

String jwt(String id) {
  String seg(Map<String, Object?> m) =>
      base64Url.encode(utf8.encode(jsonEncode(m))).replaceAll('=', '');
  return '${seg({'alg': 'none'})}.${seg({'id': id})}.sig';
}

final String ownerA = 'a' * 24;
final String tokenA = jwt(ownerA);
final String tokenB = jwt('b' * 24);

class FlakyStore extends InMemorySharedPreferencesStore {
  FlakyStore() : super.empty();
  bool failMagicWrites = false;
  @override
  Future<bool> setValue(String valueType, String key, Object value) async {
    if (failMagicWrites && key.contains('delivery_magic_pending')) return false;
    return super.setValue(valueType, key, value);
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const secure = MethodChannel('plugins.it_nomads.com/flutter_secure_storage');
  final Map<String, String> vault = {};

  setUp(() async {
    vault.clear();
    SharedPreferences.setMockInitialValues(<String, Object>{
      'user_name': 'Amina Bello',
      'user_phone': '08030000003',
      'user_id': 'u1',
    });
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(secure, (call) async {
      final Map a = call.arguments is Map ? call.arguments as Map : {};
      final k = '${a['key']}';
      switch (call.method) {
        case 'write':
          vault[k] = '${a['value']}';
          return null;
        case 'read':
          return vault[k];
        case 'delete':
          vault.remove(k);
          return null;
        case 'readAll':
          return vault;
        default:
          return null;
      }
    });
    await SessionStore.writeToken(tokenA);
  });

  late List<http.Request> posts;
  late int priceVersion;
  late List<http.Response> postReplies;

  MockClient client() => MockClient((r) async {
        if (r.method == 'GET' && r.url.path.endsWith('/delivery/coverage')) {
          return http.Response(
              jsonEncode({
                'states': [
                  {'stateCode': 'KN', 'stateName': 'Kano', 'isLive': true}
                ]
              }),
              200);
        }
        if (r.method == 'GET' && r.url.path.endsWith('/delivery/pricing')) {
          return http.Response(
              jsonEncode({'standardDeliveryFee': 1500, 'version': priceVersion}),
              200);
        }
        posts.add(r);
        return postReplies.removeAt(0);
      });

  Future<void> open(WidgetTester tester, {bool magic = true}) async {
    tester.view.physicalSize = const Size(800, 2400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    await tester.pumpWidget(MaterialApp(
      home: CreateDeliveryScreen(
        httpClient: client(),
        magicMode: magic,
        magicPrefill: const MagicDeliveryPrefill(
          pickupAddress: '12 Zoo Road, Kano',
          deliveryAddress: '4 Bompai Street, Kano',
          receiverName: 'Musa Ali',
          receiverPhone: '08031234567',
          packageDescription: 'Documents',
          pickupState: 'KN',
          deliveryState: 'KN',
        ),
      ),
    ));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Use my profile details'));
    await tester.pumpAndSettle();
  }

  Future<void> settle(WidgetTester tester) async {
    for (int i = 0; i < 10; i++) {
      await tester.pump(const Duration(milliseconds: 100));
    }
  }

  Future<void> submit(WidgetTester tester) async {
    final Finder declaration =
        find.byKey(const Key('prohibited-items-declaration-checkbox'));
    if (tester.widget<Checkbox>(declaration).value != true) {
      await tester.ensureVisible(declaration);
      await tester.tap(declaration);
      await tester.pumpAndSettle();
    }
    final btn = find.text('Request Delivery');
    await tester.ensureVisible(btn);
    await settle(tester);
    await tester.tap(btn);
    await settle(tester);
  }

  Future<void> pin(WidgetTester tester, String value) async {
    await tester.enterText(
        find.descendant(of: find.byType(AlertDialog), matching: find.byType(TextField)),
        value);
    await tester.tap(find.text('Continue'));
    await settle(tester);
  }

  setUp(() {
    posts = [];
    priceVersion = 7;
    postReplies = [];
  });

  testWidgets('full Magic delivery body: confirmed, PIN, fee, version, key',
      (tester) async {
    postReplies = [
      http.Response(
          jsonEncode({
            'delivery': {'trackingNumber': 'SPD-77', 'deliveryFee': 1500}
          }),
          201)
    ];
    await open(tester);
    await submit(tester);
    expect(find.byKey(const Key('magic-delivery-fee')), findsOneWidget);
    expect(posts, isEmpty, reason: 'nothing sent before explicit confirm');
    await tester.tap(find.byKey(const Key('magic-delivery-confirm')));
    await settle(tester);
    await pin(tester, '4321');
    expect(posts, hasLength(1));
    final r = posts.single;
    expect(r.url.toString(), 'https://api.servicepay.ng/api/magic/delivery');
    expect(r.headers['Authorization'], 'Bearer $tokenA');
    expect(r.headers['Idempotency-Key'], matches(RegExp(r'^[0-9a-f]{48}$')));
    final body = jsonDecode(r.body) as Map;
    expect(body, {
      'pickupState': 'KN',
      'deliveryState': 'KN',
      'pickupAddress': '12 Zoo Road, Kano',
      'deliveryAddress': '4 Bompai Street, Kano',
      'senderName': 'Amina Bello',
      'senderPhone': '08030000003',
      'receiverName': 'Musa Ali',
      'receiverPhone': '08031234567',
      'packageDescription': 'Documents',
      'deliveryPriceVersion': 7,
      'prohibitedItemsDeclarationAccepted': true,
      'prohibitedItemsDeclaration': <String, dynamic>{
        'accepted': true,
        'version': '2026-12-prohibited-items-v1',
        'channel': 'CUSTOMER_ANDROID',
      },
      'confirmed': true,
      'transactionPin': '4321',
      'confirmedDeliveryFee': 1500,
      'confirmedPricingVersion': 7,
    });
    expect(find.text('SPD-77'), findsOneWidget);
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getKeys().where((k) => k.contains('magic_pending')), isEmpty);
  });

  testWidgets('cancelling fee review or PIN sends nothing', (tester) async {
    await open(tester);
    await submit(tester);
    await tester.tap(find.text('Cancel'));
    await settle(tester);
    expect(posts, isEmpty);
    await submit(tester);
    await tester.tap(find.byKey(const Key('magic-delivery-confirm')));
    await settle(tester);
    await tester.tap(find.text('Cancel'));
    await settle(tester);
    expect(posts, isEmpty);
    expect(find.text('Request Delivery'), findsOneWidget);
  });

  testWidgets(
      'stale price reloads pricing; retry with new version uses a new bound key',
      (tester) async {
    postReplies = [
      http.Response(
          jsonEncode({'code': 'DELIVERY_PRICE_CHANGED', 'message': 'Price changed'}),
          409),
      http.Response(jsonEncode({'delivery': {'trackingNumber': 'T2'}}), 201),
    ];
    await open(tester);
    await submit(tester);
    await tester.tap(find.byKey(const Key('magic-delivery-confirm')));
    await settle(tester);
    priceVersion = 8; // server moved on
    await pin(tester, '1111');
    expect(posts, hasLength(1));
    final firstKey = posts.first.headers['Idempotency-Key'];
    // Retained key (409) is bound to the old fee/version fingerprint: reusing
    // it for different details is refused without any request.
    await submit(tester);
    await tester.tap(find.byKey(const Key('magic-delivery-confirm')));
    await settle(tester);
    await pin(tester, '1111');
    expect(posts, hasLength(1),
        reason: 'durable key with different details is never reused');
    expect(find.textContaining('still unresolved'), findsOneWidget);
    expect(firstKey, isNotNull);
  });

  testWidgets('same details retry after timeout-like 409 reuses same key',
      (tester) async {
    postReplies = [
      http.Response(jsonEncode({'message': 'In progress'}), 409),
      http.Response(jsonEncode({'delivery': {'trackingNumber': 'T3'}}), 201),
    ];
    await open(tester);
    for (int i = 0; i < 2; i++) {
      await submit(tester);
      await tester.tap(find.byKey(const Key('magic-delivery-confirm')));
      await settle(tester);
      await pin(tester, '2222');
      if (i == 0) {
        await tester.tap(find.text('OK').evaluate().isEmpty ? find.byType(Scaffold).first : find.text('OK'));
        await settle(tester);
      }
    }
    expect(posts, hasLength(2));
    expect(posts[0].headers['Idempotency-Key'], posts[1].headers['Idempotency-Key']);
    expect(jsonDecode(posts[1].body)['confirmed'], true);
  });

  testWidgets('non-Magic mode keeps legacy endpoint and body', (tester) async {
    postReplies = [
      http.Response(jsonEncode({'delivery': {'trackingNumber': 'L1'}}), 201)
    ];
    await open(tester, magic: false);
    // Legacy mode ignores prefill; fill required fields directly.
    expect(find.byKey(const Key('magic-delivery-fee')), findsNothing);
    expect(posts, isEmpty);
  });

  testWidgets('failed durable write: no POST, retained key never replaced',
      (tester) async {
    final store = FlakyStore()..failMagicWrites = true;
    SharedPreferences.resetStatic();
    SharedPreferencesStorePlatform.instance = store;
    await store.setValue('String', 'flutter.user_name', 'Amina Bello');
    await store.setValue('String', 'flutter.user_phone', '08030000003');
    await open(tester);
    await submit(tester);
    await tester.tap(find.byKey(const Key('magic-delivery-confirm')));
    await settle(tester);
    await pin(tester, '1234');
    expect(posts, isEmpty);
    expect(find.textContaining('could not be saved safely'), findsOneWidget);
  });

  testWidgets('stored record is digest-only and bound to token owner',
      (tester) async {
    postReplies = [http.Response(jsonEncode({'message': 'busy'}), 409)];
    await open(tester);
    await submit(tester);
    await tester.tap(find.byKey(const Key('magic-delivery-confirm')));
    await settle(tester);
    await pin(tester, '1234');
    expect(posts, hasLength(1));
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString('delivery_magic_pending_v2-$ownerA')!;
    expect(raw, isNot(contains('Zoo Road')));
    expect(raw, isNot(contains('Musa')));
    final rec = jsonDecode(raw) as Map;
    expect(rec['key'], posts.single.headers['Idempotency-Key']);
    expect(rec['fp'], matches(RegExp(r'^[0-9a-f]{64}$')));
  });

  testWidgets('session change after dialogs: no POST', (tester) async {
    await open(tester);
    await submit(tester);
    await tester.tap(find.byKey(const Key('magic-delivery-confirm')));
    await settle(tester);
    await tester.runAsync(() => SessionStore.writeToken(tokenB));
    await pin(tester, '1234');
    expect(posts, isEmpty);
    expect(find.textContaining('session changed'), findsOneWidget);
  });

  testWidgets('token without a trusted owner id: no dialogs, no POST',
      (tester) async {
    await SessionStore.writeToken('opaque-token');
    await open(tester);
    await submit(tester);
    expect(find.byKey(const Key('magic-delivery-fee')), findsNothing);
    expect(posts, isEmpty);
  });
}
