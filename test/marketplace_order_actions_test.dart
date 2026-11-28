import 'package:flutter_test/flutter_test.dart';
import 'package:servicepay_app/marketplace/marketplace_order_actions.dart';
import 'package:servicepay_app/marketplace/marketplace_seller_report.dart';

void main() {
  test('pickup READY can be confirmed; delivery READY cannot', () {
    expect(MarketplaceOrderActions.buyerCanConfirm({'orderStatus': 'READY', 'fulfillmentMethod': 'PICKUP', 'fundsStatus': 'HELD'}), isTrue);
    expect(MarketplaceOrderActions.buyerCanConfirm({'orderStatus': 'READY', 'fulfillmentMethod': 'DELIVERY'}), isFalse);
    expect(MarketplaceOrderActions.buyerCanConfirm({'orderStatus': 'OUT_FOR_DELIVERY', 'fulfillmentMethod': 'DELIVERY'}), isTrue);
    expect(MarketplaceOrderActions.buyerCanConfirm({'orderStatus': 'SHIPPED'}), isTrue);
    expect(MarketplaceOrderActions.buyerCanConfirm({'orderStatus': 'SHIPPED', 'fundsStatus': 'SETTLED'}), isFalse);
  });

  test('seller reject only PAID and HELD', () {
    expect(MarketplaceOrderActions.sellerCanReject({'orderStatus': 'PAID', 'paymentStatus': 'PAID', 'fundsStatus': 'HELD'}), isTrue);
    expect(MarketplaceOrderActions.sellerCanReject({'orderStatus': 'ACCEPTED', 'fundsStatus': 'HELD'}), isFalse);
    expect(MarketplaceOrderActions.sellerCanReject({'orderStatus': 'PAID', 'fundsStatus': 'REFUNDED'}), isFalse);
  });

  test('seller report keeps held, settled and payout distinct', () {
    expect(MarketplaceSellerReport.settlementKind({'service': 'MARKETPLACE_DELIVERY_SETTLEMENT'}), 'Delivery fee');
    expect(MarketplaceSellerReport.settlementKind({'service': 'MARKETPLACE_SETTLEMENT'}), 'Product sale');
    final r = MarketplaceSellerReport.fromResponse({
      'success': true,
      'summary': {'settledEarnings': 9700, 'heldEarnings': '4850.5', 'commissionAmount': 300},
      'settlements': [{'amount': 9700, 'reference': 'MKT-1'}],
      'payoutHistory': {'available': false, 'message': 'Not configured'},
    })!;
    expect(r.summary['settledEarnings'], 9700);
    expect(r.summary['heldEarnings'], 4850.5);
    expect(r.summary['totalSales'], isNull);
    expect(r.payoutAvailable, isFalse);
    expect(r.settlements.single['reference'], 'MKT-1');
    expect(MarketplaceSellerReport.fromResponse({'success': false}), isNull);
    final d = MarketplaceSellerReport.fromResponse({'success': true, 'summary': {'deliveryEarnings': 1500}})!;
    expect(d.summary['deliveryEarnings'], 1500);
    expect(MarketplaceSellerReport.settlementKind({'settlementType': 'MARKETPLACE_DELIVERY_FEE'}), 'Delivery fee');
    expect(MarketplaceSellerReport.settlementKind({'amount': 1}), isNull);
  });
}
