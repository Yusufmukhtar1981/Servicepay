import 'package:flutter_test/flutter_test.dart';
import 'package:servicepay_app/marketplace/marketplace_checkout_options.dart';
import 'package:servicepay_app/marketplace/marketplace_order_financials.dart';

void main() {
  final pickupOnly = MarketplaceCheckoutOptions.fromResponse({
    'success': true,
    'options': {'pickupEnabled': true, 'deliveryEnabled': false, 'deliveryFee': null, 'commissionEnabled': true},
  })!;
  final both = MarketplaceCheckoutOptions.fromResponse({
    'success': true,
    'options': {'pickupEnabled': true, 'deliveryEnabled': true, 'deliveryFee': 1500, 'commissionEnabled': true},
  })!;

  test('checkout rejected until options load and method chosen', () {
    expect(MarketplaceFulfillmentValidation.method(null, FulfillmentMethod.pickup), isNotNull);
    expect(MarketplaceFulfillmentValidation.method(both, null), isNotNull);
    expect(MarketplaceFulfillmentValidation.method(both, FulfillmentMethod.delivery), isNull);
  });

  test('delivery unavailable when disabled or unconfigured', () {
    expect(MarketplaceFulfillmentValidation.method(pickupOnly, FulfillmentMethod.delivery), isNotNull);
    final noFee = MarketplaceCheckoutOptions.fromResponse({
      'success': true,
      'options': {'pickupEnabled': true, 'deliveryEnabled': true, 'deliveryFee': null},
    })!;
    expect(noFee.deliveryAvailable, isFalse);
    expect(MarketplaceCheckoutOptions.fromResponse({'success': false}), isNull);
  });

  test('address only required for delivery', () {
    expect(MarketplaceFulfillmentValidation.deliveryField(FulfillmentMethod.pickup, '', 'x'), isNull);
    expect(MarketplaceFulfillmentValidation.deliveryField(FulfillmentMethod.delivery, ' ', 'x'), 'x');
    final pickup = MarketplaceFulfillmentValidation.fulfillmentFields(
        method: FulfillmentMethod.pickup, address: 'a', state: 's', lga: 'l', note: '');
    expect(pickup, {'fulfillmentMethod': 'PICKUP'});
    final delivery = MarketplaceFulfillmentValidation.fulfillmentFields(
        method: FulfillmentMethod.delivery, address: ' 2 Ade St ', state: 'Lagos', lga: 'Ikeja', note: 'Gate');
    expect(delivery['fulfillmentMethod'], 'DELIVERY');
    expect(delivery['deliveryAddress'], '2 Ade St');
  });

  test('buyer total adds delivery fee only, never commission', () {
    expect(both.expectedTotalAmount(10000.105, FulfillmentMethod.delivery), 11500.11);
    expect(both.expectedTotalAmount(10000, FulfillmentMethod.pickup), 10000);
  });

  test('merchant financial mapping', () {
    final f = MarketplaceOrderFinancials.fromOrder(
        {'fulfillmentMethod': 'delivery', 'commissionAmount': 300, 'merchantNetAmount': '9700'});
    expect(f.fulfillmentLabel, 'Delivery');
    expect(f.commissionAmount, 300);
    expect(f.merchantNetAmount, 9700);
    expect(MarketplaceOrderFinancials.fromOrder({}).fulfillmentLabel, contains('legacy'));
  });
}
