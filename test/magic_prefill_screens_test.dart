import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:servicepay_app/help_support_screen.dart';
import 'package:servicepay_app/marketplace/marketplace_cart_store.dart';
import 'package:servicepay_app/marketplace/marketplace_product_details_screen.dart';
import 'package:servicepay_app/magic/magic_assistant.dart';
import 'package:servicepay_app/magic/magic_conversation.dart';
import 'package:servicepay_app/magic/magic_router.dart';
import 'package:servicepay_app/marketplace/marketplace_screen.dart';
import 'package:servicepay_app/transfer_screen.dart';
import 'package:servicepay_app/exam_pin_screen.dart';
import 'package:servicepay_app/electricity_screen.dart';
import 'package:servicepay_app/transactions_screen.dart';
import 'package:servicepay_app/services/magic_api.dart';

const MagicService svc = MagicService(
    id: 'x', title: 'X', titleHa: '', featureKey: '', available: true);

MagicLaunch l(MagicHandler h, Map<String, String> s) =>
    MagicLaunch(handler: h, service: svc, slots: s);

void main() {
  test('router passes reviewed slots into real form prefills', () {
    final e = magicDestination(l(MagicHandler.electricity, {
      'meter': '45012345678',
      'amount': '5000',
      'provider': 'Kano',
      'meterType': 'Prepaid',
    })) as ElectricityScreen;
    expect(e.magicPrefill, {
      'meter': '45012345678',
      'amount': '5000',
      'provider': 'Kano',
      'meterType': 'Prepaid'
    });
    final x = magicDestination(
        l(MagicHandler.exam, {'examType': 'WAEC', 'quantity': '2'})) as ExamPinScreen;
    expect(x.magicPrefill, {'examType': 'WAEC', 'quantity': '2'});
    final t = magicDestination(l(MagicHandler.transfer,
        {'recipient': '08031234567', 'amount': '500'})) as TransferScreen;
    expect(t.magicPrefill!['recipient'], '08031234567');
    final h = magicDestination(l(MagicHandler.history, {'reference': 'SP123456'}))
        as TransactionsScreen;
    expect(h.initialSearch, 'SP123456');
    final m = magicDestination(
            l(MagicHandler.marketplace, {'query': 'rice', 'quantity': '3'}))
        as MarketplaceScreen;
    expect(m.initialQuery, 'rice');
    expect(m.initialQuantity, 3);
    final s = magicDestination(
            l(MagicHandler.support, {'complaint': 'Airtime never arrived'}))
        as SupportRequestScreen;
    expect(s.initialDescription, 'Airtime never arrived');
  });

  testWidgets('support complaint prefill is editable and not auto-submitted',
      (tester) async {
    await tester.pumpWidget(const MaterialApp(
        home: SupportRequestScreen(
            initialSubject: 'ServicePay Magic request',
            initialDescription: 'Airtime never arrived')));
    await tester.pump();
    expect(find.text('Airtime never arrived'), findsOneWidget);
    await tester.enterText(find.text('Airtime never arrived'), 'Edited');
    expect(find.text('Edited'), findsOneWidget);
  });

  testWidgets('marketplace quantity uses existing cart store, no checkout',
      (tester) async {
    MarketplaceCartStore.items.value = [];
    await tester.pumpWidget(const MaterialApp(
        home: MarketplaceProductDetailsScreen(
            product: {'_id': 'p1', 'title': 'Rice 5kg', 'price': 7450},
            quantity: 3)));
    await tester.pump();
    final add = find.text('Add to Cart');
    await tester.ensureVisible(add);
    await tester.tap(add);
    await tester.pump();
    expect(MarketplaceCartStore.count, 3);
    expect(find.text('3 units added to cart.'), findsOneWidget);
    MarketplaceCartStore.items.value = [];
  });
}
