import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:crypto/crypto.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// One durable request identity per customer/cart until its receipt is acknowledged.
/// Fulfillment/address changes cannot turn an uncertain cart retry into a new debit.
class MarketplaceCheckoutRequest {
  MarketplaceCheckoutRequest._(this.storageKey, this.key);
  final String storageKey;
  final String key;
  static final _preparations = <String, Future<void>>{};

  static Future<MarketplaceCheckoutRequest> prepare(
      String token, Map<String, dynamic> body) async {
    final parts = token.split('.');
    if (parts.length != 3) throw StateError('Please sign in again.');
    final claims = jsonDecode(
        utf8.decode(base64Url.decode(base64Url.normalize(parts[1]))));
    final owner = claims['id'] ?? claims['userId'] ?? claims['sub'];
    if (owner is! String || !RegExp(r'^[a-fA-F0-9]{24}$').hasMatch(owner)) {
      throw StateError('Please sign in again.');
    }
    final quantities = <String, int>{};
    for (final raw in body['items'] as List) {
      final item = Map<String, dynamic>.from(raw as Map);
      final id = '${item['productId'] ?? item['product'] ?? ''}';
      final quantity = item['quantity'];
      if (id.isEmpty || quantity is! int || quantity < 1) {
        throw StateError('Your cart is invalid. Please review it.');
      }
      quantities[id] = (quantities[id] ?? 0) + quantity;
    }
    if (quantities.isEmpty) throw StateError('Your cart is empty.');
    final ids = quantities.keys.toList()..sort();
    final fingerprint = sha256.convert(utf8.encode(jsonEncode(
        [for (final id in ids) [id, quantities[id]]])));
    final storageKey =
        'marketplace.checkout.${owner.toLowerCase()}.$fingerprint';
    final preceding = _preparations[storageKey];
    final completed = Completer<void>();
    _preparations[storageKey] = completed.future;
    try {
      if (preceding != null) await preceding;
      final prefs = await SharedPreferences.getInstance();
      final saved = prefs.getString(storageKey);
      if (saved != null && !RegExp(r'^marketplace-[0-9]+-[0-9]+$').hasMatch(saved)) {
        throw StateError('Cannot recover this checkout safely. Check My Orders.');
      }
      final key = saved ??
          'marketplace-${DateTime.now().microsecondsSinceEpoch}-${Random.secure().nextInt(0x100000000)}';
      final attempt = MarketplaceCheckoutRequest._(storageKey, key);
      await attempt.ensurePersisted();
      return attempt;
    } finally {
      completed.complete();
      if (identical(_preparations[storageKey], completed.future)) {
        _preparations.remove(storageKey);
      }
    }
  }

  /// Re-write before every send: SharedPreferences reads can reflect a failed
  /// optimistic cache write rather than a durable platform-store value.
  Future<void> ensurePersisted() async {
    final prefs = await SharedPreferences.getInstance();
    final current = prefs.getString(storageKey);
    if (current != null && current != key) {
      throw StateError('Another checkout is active. Check My Orders before retrying.');
    }
    if (!await prefs.setString(storageKey, key)) {
      throw StateError('Cannot save checkout safely. No payment was submitted.');
    }
  }

  /// Only call after a valid server receipt AND explicit customer acknowledgment.
  Future<void> acknowledge() async {
    final prefs = await SharedPreferences.getInstance();
    if (prefs.getString(storageKey) == key &&
        !await prefs.remove(storageKey)) {
      throw StateError(
          'Order confirmed, but retry cleanup failed. Check My Orders before paying again.');
    }
  }
}
