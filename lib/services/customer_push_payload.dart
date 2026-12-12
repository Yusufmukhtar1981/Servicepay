import 'dart:convert';

/// Untrusted FCM data is an identifier, never an instruction to move money.
class CustomerPushPayload {
  const CustomerPushPayload({required this.notificationId, required this.userId, this.manual = false});
  final String notificationId;
  final String userId;
  final bool manual;
  static final _id = RegExp(r'^[a-fA-F0-9]{24}$');

  static CustomerPushPayload? fromData(Map<String, dynamic> data) {
    if (data['type'] == 'SERVICEPAY_MANUAL_NOTIFICATION') {
      final request = data['requestId']?.toString() ?? '';
      final user = data['userId']?.toString() ?? '';
      return _id.hasMatch(request) && (user.isEmpty || _id.hasMatch(user))
          ? CustomerPushPayload(notificationId: request, userId: user, manual: true)
          : null;
    }
    if (data['type'] != 'CUSTOMER_NOTIFICATION') return null;
    final id = data['notificationId']?.toString() ?? '';
    final user = data['userId']?.toString() ?? '';
    return _id.hasMatch(id) && _id.hasMatch(user)
        ? CustomerPushPayload(notificationId: id, userId: user)
        : null;
  }

  Map<String, String> toData() => {
        'type': manual ? 'SERVICEPAY_MANUAL_NOTIFICATION' : 'CUSTOMER_NOTIFICATION',
        if (manual) 'requestId': notificationId else 'notificationId': notificationId,
        'userId': userId,
      };

  static CustomerPushPayload? decode(String? raw) {
    try {
      final data = jsonDecode(raw ?? '');
      return data is Map
          ? fromData(Map<String, dynamic>.from(data))
          : null;
    } catch (_) {
      return null;
    }
  }

  /// Local session scoping only. The API must still authenticate/authorize.
  static String? subject(String? jwt) {
    try {
      final parts = jwt!.split('.');
      if (parts.length != 3) return null;
      final data = jsonDecode(utf8.decode(base64Url.decode(base64Url.normalize(parts[1]))));
      final id = (data['id'] ?? data['userId'] ?? data['_id'])?.toString();
      return id != null && _id.hasMatch(id) ? id : null;
    } catch (_) {
      return null;
    }
  }

  static String destination(Map<String, dynamic> notification) {
    final action = notification['action']?.toString().toUpperCase() ?? '';
    const allowed = {
      'TRANSACTION', 'KYC', 'SECURITY', 'DELIVERY', 'MARKETPLACE',
      'SOLAR', 'PHONE', 'SUPPORT', 'CASH_GIFT',
    };
    return allowed.contains(action) ? action : 'NOTIFICATIONS';
  }
}
