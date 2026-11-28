/// Read-only mapping of server financial snapshot fields for merchant and
/// buyer order views. Missing values stay null so the UI can say so.
class MarketplaceOrderFinancials {
  const MarketplaceOrderFinancials({
    this.fulfillmentMethod,
    this.commissionAmount,
    this.merchantNetAmount,
    this.deliveryFee,
  });

  final String? fulfillmentMethod;
  final double? commissionAmount;
  final double? merchantNetAmount;
  final double? deliveryFee;

  static double? _num(dynamic v) =>
      v is num ? v.toDouble() : (v == null ? null : double.tryParse('$v'));

  factory MarketplaceOrderFinancials.fromOrder(Map<String, dynamic> order) {
    final method = '${order['fulfillmentMethod'] ?? ''}'.trim().toUpperCase();
    return MarketplaceOrderFinancials(
      fulfillmentMethod: method.isEmpty ? null : method,
      commissionAmount: _num(order['commissionAmount']),
      merchantNetAmount: _num(order['merchantNetAmount']),
      deliveryFee: _num(order['deliveryFee']),
    );
  }

  String get fulfillmentLabel => switch (fulfillmentMethod) {
        'PICKUP' => 'Pickup',
        'DELIVERY' => 'Delivery',
        null => 'Not recorded (legacy order)',
        final other => other,
      };
}
