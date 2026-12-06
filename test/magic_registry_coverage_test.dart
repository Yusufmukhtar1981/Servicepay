import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:servicepay_app/magic/magic_conversation.dart';
import 'package:servicepay_app/magic/magic_assistant.dart';
import 'package:servicepay_app/magic/magic_router.dart';
import 'package:servicepay_app/phone_financing/phone_financing_screen.dart';
import 'package:servicepay_app/services/magic_api.dart';

// Release verification compares this fixture with the actual backend WORKFLOWS,
// not a handwritten set of suggestions. Every registered handler is covered.
const magicBackendRegistry = r'''[
["airtime","airtime"],["data","data"],["electricity","electricity"],
["cableTv","cableTv"],["examPin","examPin"],["ninVerification","ninVerification"],
["bvnVerification","bvnVerification"],["wallet","wallet"],["walletFunding","walletFunding"],
["servicepayTransfer","servicepayTransfer"],["delivery","delivery"],
["deliveryStatus","delivery"],["marketplace","marketplace"],
["marketplaceOrders","marketplace"],["history","wallet"],["transactionStatus","wallet"],
["profile","wallet"],["referral","referral"],["support","aiSupport"],["solar","solar"],
["empowerment","empowerment"],["amana","amana"],["edupay","edupay"],
["phoneFinancing","phoneFinancing"],["kekeNapep","kekeNapep"],["organizations","organizations"]
]''';

void main() {
  test('every backend-registered workflow has an explicit client handler', () {
    final rows = jsonDecode(magicBackendRegistry) as List<dynamic>;
    for (final row in rows) {
      final service = MagicService.fromJson(<String, dynamic>{
        'id': row[0], 'title': row[0], 'featureKey': row[1], 'available': true,
      })!;
      expect(magicHandlerFor(service), isNotNull, reason: service.id);
    }
  });

  test('Phone Financing is recognised and requires explicit review', () {
    for (final command in <String>[
      'I want phone financing', 'finance a phone', 'biyan waya kashi',
    ]) {
      expect(MagicExtractor.extract(command).handler, MagicHandler.phoneFinancing);
    }
    expect(magicFinancialHandlers, contains(MagicHandler.phoneFinancing));
  });

  test('Phone Financing opens its existing guarded workflow and feature key', () {
    final launch = MagicLaunch(
      handler: MagicHandler.phoneFinancing,
      service: MagicService.fromJson(<String, dynamic>{
        'id': 'phoneFinancing', 'title': 'Phone Financing',
        'featureKey': 'phoneFinancing', 'available': true,
      })!,
      slots: const <String, String>{},
    );
    expect(magicGateKey(launch), 'PHONE_FINANCING');
    expect(magicDestination(launch), isA<PhoneFinancingScreen>());
  });
}
