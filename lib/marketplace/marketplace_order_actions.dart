/// Pure order-action rules shared by buyer and seller order screens.
abstract final class MarketplaceOrderActions {
  static String _u(dynamic v) => '${v ?? ''}'.trim().toUpperCase().replaceAll(' ', '_');

  /// Buyer receipt confirmation: delivery orders once SHIPPED/OUT_FOR_DELIVERY,
  /// pickup orders once READY (confirm collection). Funds must still be held.
  static bool buyerCanConfirm(Map<String, dynamic> order) {
    final status = _u(order['orderStatus']);
    final funds = _u(order['fundsStatus'] ?? 'HELD');
    if (funds != 'HELD') return false;
    if (_u(order['fulfillmentMethod']) == 'PICKUP') return status == 'READY';
    return status == 'SHIPPED' || status == 'OUT_FOR_DELIVERY';
  }

  static bool isPickup(Map<String, dynamic> order) =>
      _u(order['fulfillmentMethod']) == 'PICKUP';

  /// Seller may reject (refund buyer) only while PAID and funds HELD.
  static bool sellerCanReject(Map<String, dynamic> order) =>
      _u(order['orderStatus']) == 'PAID' &&
      _u(order['paymentStatus'] ?? 'PAID') == 'PAID' &&
      _u(order['fundsStatus'] ?? 'HELD') == 'HELD';

  static String reference(Map<String, dynamic> order) =>
      '${order['orderReference'] ?? order['reference'] ?? order['_id'] ?? ''}'.trim();
}
