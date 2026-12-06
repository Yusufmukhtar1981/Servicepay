/// Reviewed, memory-only suggestions passed from Magic into an existing
/// purchase screen. A prefill never submits, never bypasses validation,
/// catalogue pricing, confirmation, PIN or idempotency, and is never stored.
class MagicPurchasePrefill {
  const MagicPurchasePrefill({
    this.network,
    this.phone,
    this.amount,
    this.planCode,
  });

  /// Display label: MTN, Airtel, Glo or 9mobile.
  final String? network;
  final String? phone;

  /// Airtime amount in naira (digits, optional 2dp).
  final String? amount;

  /// Exact catalogue plan code matched by Magic from live plans.
  final String? planCode;

  static const Set<String> networks = <String>{'MTN', 'Airtel', 'Glo', '9mobile'};

  String? get safeNetwork => networks.contains(network) ? network : null;

  String? get safePhone {
    final String p = (phone ?? '').trim();
    return RegExp(r'^0[789][01]\d{8}$').hasMatch(p) ? p : null;
  }

  String? get safeAmount {
    final String a = (amount ?? '').trim();
    return RegExp(r'^\d{1,7}(?:\.\d{1,2})?$').hasMatch(a) ? a : null;
  }
}
