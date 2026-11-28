import 'dart:convert';

import 'package:http/http.dart' as http;

/// Uses the same build-time resolver as other ServicePay clients so preview
/// builds can point at a preview API (SERVICEPAY_API_BASE_URL).
const String marketplaceApiBaseUrl = String.fromEnvironment(
  'SERVICEPAY_API_BASE_URL',
  defaultValue: 'https://api.servicepay.ng/api',
);

enum FulfillmentMethod { pickup, delivery }

extension FulfillmentMethodWire on FulfillmentMethod {
  String get wire => this == FulfillmentMethod.pickup ? 'PICKUP' : 'DELIVERY';
  String get label => this == FulfillmentMethod.pickup ? 'Pickup' : 'Delivery';
}

/// Server-controlled checkout options. Delivery is only offered when the
/// server reports it enabled AND supplies a configured fee.
class MarketplaceCheckoutOptions {
  const MarketplaceCheckoutOptions({
    required this.pickupEnabled,
    required this.deliveryEnabled,
    required this.deliveryFee,
    required this.commissionEnabled,
  });

  final bool pickupEnabled;
  final bool deliveryEnabled;
  final double? deliveryFee;
  final bool commissionEnabled;

  bool get deliveryAvailable => deliveryEnabled && deliveryFee != null;

  bool isAllowed(FulfillmentMethod method) => method == FulfillmentMethod.pickup
      ? pickupEnabled
      : deliveryAvailable;

  /// Commission is never added to the buyer total.
  double buyerTotal(double subtotal, FulfillmentMethod? method) =>
      subtotal +
      (method == FulfillmentMethod.delivery && deliveryAvailable
          ? deliveryFee!
          : 0);

  static MarketplaceCheckoutOptions? fromResponse(dynamic body) {
    if (body is! Map || body['success'] != true) return null;
    final o = body['options'];
    if (o is! Map) return null;
    final rawFee = o['deliveryFee'];
    final fee = rawFee is num
        ? rawFee.toDouble()
        : (rawFee == null ? null : double.tryParse('$rawFee'));
    return MarketplaceCheckoutOptions(
      pickupEnabled: o['pickupEnabled'] == true,
      deliveryEnabled: o['deliveryEnabled'] == true,
      deliveryFee: fee != null && fee >= 0 ? fee : null,
      commissionEnabled: o['commissionEnabled'] == true,
    );
  }

  /// Exact buyer total sent as expectedTotalAmount, rounded to kobo so the
  /// server's strict equality check matches its own toMoney() result.
  double expectedTotalAmount(double subtotal, FulfillmentMethod method) =>
      (buyerTotal(subtotal, method) * 100).round() / 100;

  static Future<MarketplaceCheckoutOptions> fetch(
    String token, {
    http.Client? client,
    String baseUrl = marketplaceApiBaseUrl,
  }) async {
    final c = client ?? http.Client();
    try {
      final res = await c.get(
        Uri.parse('$baseUrl/marketplace/checkout-options'),
        headers: {
          'Accept': 'application/json',
          if (token.trim().isNotEmpty) 'Authorization': 'Bearer ${token.trim()}',
        },
      ).timeout(const Duration(seconds: 20));
      dynamic body;
      try {
        body = jsonDecode(res.body);
      } catch (_) {}
      final parsed = res.statusCode >= 200 && res.statusCode < 300
          ? fromResponse(body)
          : null;
      if (parsed == null) {
        final msg = body is Map ? body['message'] : null;
        throw Exception(
            msg?.toString() ?? 'Checkout options are unavailable right now.');
      }
      return parsed;
    } finally {
      if (client == null) c.close();
    }
  }
}

/// Pure validation used by the checkout form and widget tests.
abstract final class MarketplaceFulfillmentValidation {
  static String? method(
      MarketplaceCheckoutOptions? options, FulfillmentMethod? method) {
    if (options == null) {
      return 'Checkout options have not loaded yet.';
    }
    if (method == null) return 'Choose Pickup or Delivery.';
    if (!options.isAllowed(method)) {
      return '${method.label} is not available right now.';
    }
    return null;
  }

  static String? deliveryField(
      FulfillmentMethod? method, String? value, String message) {
    if (method != FulfillmentMethod.delivery) return null;
    return (value ?? '').trim().isEmpty ? message : null;
  }

  static Map<String, dynamic> fulfillmentFields({
    required FulfillmentMethod method,
    required String address,
    required String state,
    required String lga,
    required String note,
  }) {
    return {
      'fulfillmentMethod': method.wire,
      if (method == FulfillmentMethod.delivery) ...{
        'deliveryAddress': address.trim(),
        'state': state.trim(),
        'lga': lga.trim(),
        'deliveryNote': note.trim(),
      } else if (note.trim().isNotEmpty)
        'deliveryNote': note.trim(),
    };
  }
}
