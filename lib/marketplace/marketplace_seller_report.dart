/// Model for GET /marketplace/seller/reports. Held earnings are buyer payments
/// awaiting confirmation; settled earnings are credited to the wallet ledger;
/// external payouts are reported separately and may be unavailable.
class MarketplaceSellerReport {
  const MarketplaceSellerReport({
    required this.summary,
    required this.settlements,
    required this.payoutAvailable,
    required this.payoutMessage,
  });

  final Map<String, double?> summary;
  final List<Map<String, dynamic>> settlements;
  final bool payoutAvailable;
  final String payoutMessage;

  static const summaryKeys = [
    'totalOrders', 'completedOrders', 'pendingOrders', 'cancelledOrders',
    'totalSales', 'commissionAmount', 'merchantNetAmount', 'settledEarnings', 'heldEarnings', 'deliveryEarnings',
  ];

  /// Human label for a settlement entry type, if the server supplies one.
  static String? settlementKind(Map<String, dynamic> entry) {
    final raw = '${entry['service'] ?? entry['settlementType'] ?? entry['type'] ?? entry['category'] ?? ''}'.toUpperCase();
    if (raw.isEmpty) return null;
    if (raw.contains('DELIVERY')) return 'Delivery fee';
    if (raw.contains('PRODUCT') || raw.contains('SALE') || raw.contains('MARKETPLACE')) return 'Product sale';
    return raw.replaceAll('_', ' ');
  }

  static double? _n(dynamic v) => v is num ? v.toDouble() : (v == null ? null : double.tryParse('$v'));

  static MarketplaceSellerReport? fromResponse(dynamic body) {
    if (body is! Map || body['success'] != true) return null;
    final s = body['summary'] is Map ? body['summary'] as Map : const {};
    final p = body['payoutHistory'] is Map ? body['payoutHistory'] as Map : const {};
    return MarketplaceSellerReport(
      summary: {for (final k in summaryKeys) k: _n(s[k])},
      settlements: body['settlements'] is List
          ? (body['settlements'] as List).whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList()
          : const [],
      payoutAvailable: p['available'] == true,
      payoutMessage: '${p['message'] ?? 'External payout history is not available.'}',
    );
  }
}
