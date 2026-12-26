import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';

import 'rider_auth_session.dart';

class RiderOperationsApi {
  static const String baseUrl = 'https://api.servicepay.ng/api';
  static const Duration _timeout = Duration(seconds: 25);

  static Future<Map<String, String>> _headers({String? idempotencyKey}) async {
    final String token = await RiderAuthSession.token();
    if (token.isEmpty) {
      throw StateError('Your rider session has expired. Please sign in again.');
    }
    return <String, String>{
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'Authorization': 'Bearer $token',
      if (idempotencyKey != null && idempotencyKey.trim().isNotEmpty)
        'Idempotency-Key': idempotencyKey.trim(),
    };
  }

  static Map<String, dynamic> _parse(http.Response res) {
    final dynamic decoded = res.body.trim().isEmpty ? <String, dynamic>{} : jsonDecode(res.body);
    final Map<String, dynamic> map =
        decoded is Map ? Map<String, dynamic>.from(decoded) : <String, dynamic>{};
    if (res.statusCode == 401) {
      RiderAuthSession.handleUnauthorized();
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw StateError(map['message']?.toString() ?? 'Request failed (${res.statusCode}).');
    }
    return map;
  }

  static String friendlyError(Object e) {
    final String raw = e.toString().replaceFirst('Bad state: ', '').replaceFirst('Exception: ', '');
    final String lower = raw.toLowerCase();
    if (e is TimeoutException || lower.contains('timeoutexception') || lower.contains('future not completed')) {
      return 'Connection timed out. Please check your internet and tap Retry.';
    }
    if (lower.contains('socketexception') || lower.contains('failed host lookup') || lower.contains('clientexception')) {
      return 'No internet connection detected. You can save an offline draft and sync when online.';
    }
    return raw;
  }

  static Future<Map<String, dynamic>> getDashboardSummary() async {
    final res = await http
        .get(Uri.parse('$baseUrl/riders/dashboard-summary'), headers: await _headers())
        .timeout(_timeout);
    final body = _parse(res);
    return Map<String, dynamic>.from((body['data'] ?? body) as Map);
  }

  static Future<Map<String, dynamic>> getDeliveryPricing() async {
    final res = await http
        .get(Uri.parse('$baseUrl/riders/delivery-pricing'), headers: await _headers())
        .timeout(_timeout);
    final body = _parse(res);
    return Map<String, dynamic>.from((body['data'] ?? body) as Map);
  }

  static Future<Map<String, dynamic>> createDeliveryOrder(
    Map<String, dynamic> payload, {
    required String idempotencyKey,
  }) async {
    final res = await http
        .post(
          Uri.parse('$baseUrl/riders/deliveries'),
          headers: await _headers(idempotencyKey: idempotencyKey),
          body: jsonEncode(payload),
        )
        .timeout(_timeout);
    final body = _parse(res);
    return Map<String, dynamic>.from((body['data'] ?? body) as Map);
  }

  static Future<List<Map<String, dynamic>>> getDeliveries({String scope = 'assigned', String? status}) async {
    final params = <String, String>{'scope': scope};
    if (status != null && status.isNotEmpty && status != 'ALL') {
      params['status'] = status;
    }
    final uri = Uri.parse('$baseUrl/riders/deliveries').replace(queryParameters: params);
    final res = await http.get(uri, headers: await _headers()).timeout(_timeout);
    final body = _parse(res);
    final dynamic rawList = body['deliveries'] ?? (body['data'] is Map ? (body['data'] as Map)['deliveries'] : null);
    if (rawList is! List) return <Map<String, dynamic>>[];
    return rawList.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
  }

  static Future<Map<String, dynamic>> getEarningsReport({
    String period = 'monthly',
    DateTime? startDate,
    DateTime? endDate,
  }) async {
    final params = <String, String>{'period': period};
    if (startDate != null) params['startDate'] = startDate.toIso8601String();
    if (endDate != null) params['endDate'] = endDate.toIso8601String();
    final uri = Uri.parse('$baseUrl/riders/earnings-report').replace(queryParameters: params);
    final res = await http.get(uri, headers: await _headers()).timeout(_timeout);
    final body = _parse(res);
    return Map<String, dynamic>.from((body['data'] ?? body) as Map);
  }

  static Future<void> setAvailability(bool online) async {
    final String value = online ? 'ONLINE' : 'OFFLINE';
    final res = await http
        .post(
          Uri.parse('$baseUrl/riders/availability'),
          headers: await _headers(),
          body: jsonEncode(<String, dynamic>{
            'status': value,
            'availabilityStatus': value,
          }),
        )
        .timeout(_timeout);
    _parse(res);
  }

  static Future<Map<String, dynamic>> trackByCode(String trackingNumber) async {
    final cleaned = trackingNumber.trim();
    if (cleaned.isEmpty) throw StateError('Enter a tracking number.');
    final res = await http
        .get(
          Uri.parse('$baseUrl/delivery-center/public/track/${Uri.encodeComponent(cleaned)}'),
          headers: const <String, String>{'Accept': 'application/json'},
        )
        .timeout(_timeout);
    final body = _parse(res);
    return Map<String, dynamic>.from((body['data'] ?? body) as Map);
  }
}

class RiderOfflineDraftStore {
  static const String _storageKey = 'servicepay_rider_offline_order_drafts_v1';

  static Future<List<Map<String, dynamic>>> loadDrafts() async {
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(_storageKey);
    if (raw == null || raw.trim().isEmpty) return <Map<String, dynamic>>[];
    try {
      final decoded = jsonDecode(raw);
      if (decoded is! List) return <Map<String, dynamic>>[];
      return decoded.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList();
    } catch (_) {
      return <Map<String, dynamic>>[];
    }
  }

  static Future<void> saveDraft(Map<String, dynamic> draft) async {
    final list = await loadDrafts();
    final key = draft['idempotencyKey']?.toString() ?? '';
    list.removeWhere((item) => item['idempotencyKey']?.toString() == key);
    list.insert(0, draft);
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_storageKey, jsonEncode(list));
  }

  static Future<void> removeDraft(String idempotencyKey) async {
    final list = await loadDrafts();
    list.removeWhere((item) => item['idempotencyKey']?.toString() == idempotencyKey);
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_storageKey, jsonEncode(list));
  }

  static Future<int> syncAllDrafts() async {
    final drafts = await loadDrafts();
    int synced = 0;
    for (final draft in drafts) {
      final key = draft['idempotencyKey']?.toString() ?? '';
      if (key.isEmpty) continue;
      final payload = Map<String, dynamic>.from(draft['payload'] as Map? ?? <String, dynamic>{});
      payload['orderSource'] = 'RIDER_OFFLINE';
      try {
        await RiderOperationsApi.createDeliveryOrder(payload, idempotencyKey: key);
        await removeDraft(key);
        synced += 1;
      } catch (_) {
        // Leave remaining drafts safely stored for next sync attempt
      }
    }
    return synced;
  }
}
