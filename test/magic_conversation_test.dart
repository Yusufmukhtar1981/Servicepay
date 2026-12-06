import 'package:flutter_test/flutter_test.dart';
import 'package:servicepay_app/magic/magic_conversation.dart';

void main() {
  group('MagicExtractor', () {
    test('English data command with phone, network and bundle', () {
      final x = MagicExtractor.extract('Buy MTN data for 0801 234 5678, 2GB.');
      expect(x.handler, MagicHandler.data);
      expect(x.slots['phone'], '08012345678');
      expect(x.slots['network'], 'MTN');
      expect(x.slots['bundle'], '2GB');
      expect(x.hausa, isFalse);
    });

    test('Hausa and mixed commands', () {
      final a = MagicExtractor.extract('Sayi min Airtel data na ₦500');
      expect(a.handler, MagicHandler.data);
      expect(a.slots['network'], 'Airtel');
      expect(a.slots['amount'], '500');
      expect(a.hausa, isTrue);
      final b = MagicExtractor.extract('Ka saya min airtime 1,000 naira +2348031234567');
      expect(b.handler, MagicHandler.airtime);
      expect(b.slots['amount'], '1000');
      expect(b.slots['phone'], '08031234567');
      expect(MagicExtractor.extract('Duba min balance').handler, MagicHandler.wallet);
      expect(MagicExtractor.extract('Ina son tura kudi').handler, MagicHandler.transfer);
      expect(MagicExtractor.extract('Ina son delivery').handler, MagicHandler.delivery);
      expect(MagicExtractor.extract('Duba min transaction dina').handler,
          MagicHandler.history);
    });

    test('ambiguous payment requests and cancel never pick a service', () {
      expect(MagicExtractor.extract('buy data and airtime').handler, isNull);
      expect(MagicExtractor.extract('cancel').cancel, isTrue);
      expect(MagicExtractor.network('mtn or glo'), isNull);
    });

    test('sensitive digit runs are redacted, phones kept', () {
      final r = MagicExtractor.redactSensitive(
          'my nin 12345678901 pin 1234 phone 08012345678');
      expect(r, isNot(contains('12345678901')));
      expect(r, isNot(contains('1234 ')));
      expect(r, contains('08012345678'));
    });
  });

  test('conversation accumulates fields across turns', () {
    final c = MagicConversation();
    c.apply(MagicExtractor.extract('Buy data'));
    expect(c.handler, MagicHandler.data);
    expect(c.pendingSlot, 'network');
    c.apply(MagicExtractor.extract('Glo'), rawAnswer: 'Glo');
    expect(c.pendingSlot, 'phone');
    c.apply(MagicExtractor.extract('07051234567'), rawAnswer: '07051234567');
    expect(c.pendingSlot, 'bundle');
    c.apply(MagicExtractor.extract('5GB'), rawAnswer: '5GB');
    expect(c.complete, isTrue);
    expect(c.slots, {'network': 'Glo', 'phone': '07051234567', 'bundle': '5GB'});
    // Free text never becomes a structured financial field.
    final d = MagicConversation()..apply(MagicExtractor.extract('buy airtime'));
    d.apply(MagicExtractor.extract('lots'), rawAnswer: 'lots');
    expect(d.slots.containsKey('network'), isFalse);
    // Delivery free-text slots accumulate.
    final del = MagicConversation()..apply(MagicExtractor.extract('I need a rider'));
    expect(del.pendingSlot, 'pickupAddress');
    del.apply(MagicExtractor.extract('12 Zoo Road Kano'), rawAnswer: '12 Zoo Road Kano');
    expect(del.slots['pickupAddress'], '12 Zoo Road Kano');
    c.apply(MagicExtractor.extract('cancel'));
    expect(c.handler, isNull);
    expect(c.slots, isEmpty);
  });

  group('live plan matching', () {
    final plans = <Map<String, dynamic>>[
      {'code': 'm1', 'name': 'MTN 1GB SME 30 days', 'price': '300'},
      {'code': 'm2', 'name': 'MTN 2GB SME 30 days', 'price': '₦600'},
      {'code': 'm2b', 'name': 'MTN 2 GB Direct', 'price': '650'},
      {'code': 'm5', 'name': 'MTN 5GB', 'price': '1,500'},
      {'code': '', 'name': 'MTN 5GB broken', 'price': '1'},
      {'code': 'm0', 'name': 'MTN 10GB', 'price': '0'},
    ];
    test('exact', () {
      final m = matchDataPlan(plans, bundle: '5GB');
      expect(m.kind, MagicPlanMatchKind.exact);
      expect(m.single!['code'], 'm5');
      expect(matchDataPlan(plans, amount: '600').single!['code'], 'm2');
    });
    test('ambiguous asks customer to choose', () {
      final m = matchDataPlan(plans, bundle: '2GB');
      expect(m.kind, MagicPlanMatchKind.ambiguous);
      expect(m.plans.map((p) => p['code']), ['m2', 'm2b']);
    });
    test('never invents a plan', () {
      expect(matchDataPlan(plans, bundle: '3GB').kind, MagicPlanMatchKind.none);
      expect(matchDataPlan(plans, bundle: '10GB').kind, MagicPlanMatchKind.none);
      expect(matchDataPlan(const [], bundle: '1GB').kind, MagicPlanMatchKind.none);
    });
  });
}
