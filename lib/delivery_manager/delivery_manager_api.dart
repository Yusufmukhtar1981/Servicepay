import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';

import '../services/session_store.dart';

class DeliveryManagerApiException implements Exception {
  const DeliveryManagerApiException(
    this.message, {
    this.statusCode,
    this.code,
    this.existingAccount,
  });
  final String message;
  final int? statusCode;
  final String? code;
  final Map<String, dynamic>? existingAccount;

  @override
  String toString() => message;
}

class DeliveryManagerApi {
  DeliveryManagerApi({
    http.Client? client,
    this.baseUrl = 'https://api.servicepay.ng/api/delivery-center',
    this.requestTimeout = const Duration(seconds: 30),
    this.tokenLoader,
  }) : _client = client ?? http.Client();

  final http.Client _client;
  final String baseUrl;
  final Duration requestTimeout;
  final Future<String> Function()? tokenLoader;

  Future<String> _loadToken() async {
    if (tokenLoader != null) return (await tokenLoader!()).trim();
    final String? sessionToken = (await SessionStore.readToken())?.trim();
    if (sessionToken != null && sessionToken.isNotEmpty) {
      return sessionToken.toLowerCase().startsWith('bearer ')
          ? sessionToken.substring(7).trim()
          : sessionToken;
    }
    final SharedPreferences prefs = await SharedPreferences.getInstance();
    for (final String key in const <String>[
      'auth_token',
      'token',
      'access_token',
      'accessToken',
      'jwt_token',
      'jwt',
    ]) {
      String token = prefs.getString(key)?.trim() ?? '';
      if (token.toLowerCase().startsWith('bearer ')) {
        token = token.substring(7).trim();
      }
      if (token.isNotEmpty) return token;
    }
    throw const DeliveryManagerApiException(
      'Your session has expired. Please sign in again.',
      statusCode: 401,
    );
  }

  Future<String> authToken() => _loadToken();

  Future<Map<String, String>> _headers() async {
    final String token = await _loadToken();
    return <String, String>{
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'Authorization': 'Bearer $token',
    };
  }

  dynamic _decode(http.Response res) {
    Map<String, dynamic> body = <String, dynamic>{};
    try {
      final dynamic parsed = jsonDecode(res.body);
      if (parsed is Map) body = Map<String, dynamic>.from(parsed);
    } catch (_) {}
    if (res.statusCode < 200 || res.statusCode >= 300 || body['success'] == false) {
      throw DeliveryManagerApiException(
        body['message']?.toString().trim().isNotEmpty == true
            ? body['message'].toString()
            : 'Delivery Center request failed (${res.statusCode}).',
        statusCode: res.statusCode,
        code: body['code']?.toString(),
        existingAccount: body['existingAccount'] is Map
            ? Map<String, dynamic>.from(body['existingAccount'] as Map)
            : null,
      );
    }
    return body['data'];
  }

  Uri _uri(String path, [Map<String, String>? query]) {
    final Uri base = Uri.parse('$baseUrl$path');
    if (query == null || query.isEmpty) return base;
    return base.replace(queryParameters: query);
  }

  Future<Map<String, dynamic>> getDashboard({
    String period = 'monthly',
    String? startDate,
    String? endDate,
  }) async {
    final Map<String, String> q = <String, String>{'period': period};
    if (startDate != null && startDate.isNotEmpty) q['startDate'] = startDate;
    if (endDate != null && endDate.isNotEmpty) q['endDate'] = endDate;
    final http.Response res = await _client
        .get(_uri('/dashboard', q), headers: await _headers())
        .timeout(requestTimeout);
    return Map<String, dynamic>.from(_decode(res) as Map);
  }

  Future<Map<String, dynamic>> getOrders({
    String status = 'ALL',
    String source = 'ALL',
    String scope = 'ALL',
    String paymentStatus = 'ALL',
    String search = '',
    String period = 'monthly',
    String? startDate,
    String? endDate,
    int page = 1,
    int limit = 15,
  }) async {
    final Map<String, String> q = <String, String>{
      'status': status,
      'source': source,
      'scope': scope,
      'paymentStatus': paymentStatus,
      'period': period,
      'page': '$page',
      'limit': '$limit',
    };
    if (search.trim().isNotEmpty) q['search'] = search.trim();
    if (startDate != null && startDate.isNotEmpty) q['startDate'] = startDate;
    if (endDate != null && endDate.isNotEmpty) q['endDate'] = endDate;
    final http.Response res = await _client
        .get(_uri('/orders', q), headers: await _headers())
        .timeout(requestTimeout);
    return Map<String, dynamic>.from(_decode(res) as Map);
  }

  Future<List<Map<String, dynamic>>> getCustomers({String search = ''}) async {
    final Map<String, String> q = <String, String>{};
    if (search.trim().isNotEmpty) q['search'] = search.trim();
    final http.Response res = await _client
        .get(_uri('/customers', q), headers: await _headers())
        .timeout(requestTimeout);
    final dynamic data = _decode(res);
    return data is List
        ? data.whereType<Map>().map((m) => Map<String, dynamic>.from(m)).toList()
        : <Map<String, dynamic>>[];
  }

  Future<List<Map<String, dynamic>>> getEmployees() async {
    final http.Response res = await _client
        .get(_uri('/employees'), headers: await _headers())
        .timeout(requestTimeout);
    final dynamic data = _decode(res);
    return data is List
        ? data.whereType<Map>().map((m) => Map<String, dynamic>.from(m)).toList()
        : <Map<String, dynamic>>[];
  }

  Future<Map<String, dynamic>> publicTrackOrder(String trackingNumber) async {
    final http.Response res = await _client
        .get(_uri('/public/track/${Uri.encodeComponent(trackingNumber.trim())}'))
        .timeout(requestTimeout);
    return Map<String, dynamic>.from(_decode(res) as Map);
  }

  Future<Map<String, dynamic>> createOfflineOrder(Map<String, dynamic> payload) async {
    final http.Response res = await _client
        .post(_uri('/orders/offline'), headers: await _headers(), body: jsonEncode(payload))
        .timeout(requestTimeout);
    return Map<String, dynamic>.from(_decode(res) as Map);
  }

  Future<Map<String, dynamic>> confirmPayment(
    String orderId, {
    required String paymentMethod,
    required String paymentReference,
    required double amountReceived,
  }) async {
    final http.Response res = await _client
        .post(
          _uri('/orders/$orderId/confirm-payment'),
          headers: await _headers(),
          body: jsonEncode(<String, dynamic>{
            'paymentMethod': paymentMethod,
            'paymentReference': paymentReference,
            'amountReceived': amountReceived,
          }),
        )
        .timeout(requestTimeout);
    return Map<String, dynamic>.from(_decode(res) as Map);
  }

  Future<Map<String, dynamic>> assignRider(String orderId, String riderId, {String note = ''}) async {
    final http.Response res = await _client
        .post(
          _uri('/orders/$orderId/assign'),
          headers: await _headers(),
          body: jsonEncode(<String, dynamic>{'riderId': riderId, 'note': note}),
        )
        .timeout(requestTimeout);
    return Map<String, dynamic>.from(_decode(res) as Map);
  }

  Future<Map<String, dynamic>> updateOrderStatus(
    String orderId, {
    required String status,
    String note = '',
    Map<String, dynamic>? proofOfDelivery,
  }) async {
    final http.Response res = await _client
        .post(
          _uri('/orders/$orderId/status'),
          headers: await _headers(),
          body: jsonEncode(<String, dynamic>{
            'status': status,
            'note': note,
            if (proofOfDelivery != null) 'proofOfDelivery': proofOfDelivery,
          }),
        )
        .timeout(requestTimeout);
    return Map<String, dynamic>.from(_decode(res) as Map);
  }

  Future<Uint8List> getDocumentPdfBytes(
    String orderId, {
    required bool waybill,
    String format = 'a4',
  }) async {
    final Map<String, String> headers = await _headers();
    headers['Accept'] = 'application/pdf';
    final http.Response res = await _client
        .get(
          _uri('/orders/$orderId/${waybill ? 'waybill.pdf' : 'receipt.pdf'}', <String, String>{'format': format}),
          headers: headers,
        )
        .timeout(requestTimeout);
    if (res.statusCode < 200 || res.statusCode >= 300) {
      String msg = 'Unable to generate ${waybill ? 'waybill' : 'receipt'} PDF (${res.statusCode}).';
      try {
        final dynamic decoded = jsonDecode(res.body);
        if (decoded is Map && decoded['message'] != null) msg = decoded['message'].toString();
      } catch (_) {}
      throw DeliveryManagerApiException(msg, statusCode: res.statusCode);
    }
    final Uint8List bytes = res.bodyBytes;
    if (bytes.length < 5 || bytes[0] != 0x25 || bytes[1] != 0x50 || bytes[2] != 0x44 || bytes[3] != 0x46) {
      throw const DeliveryManagerApiException('Server returned an invalid PDF file.');
    }
    return bytes;
  }

  Future<String> getDocumentHtml(
    String orderId, {
    required bool waybill,
    String format = 'a4',
  }) async {
    final http.Response res = await _client
        .get(
          _uri('/orders/$orderId/${waybill ? 'waybill' : 'receipt'}', <String, String>{'format': format}),
          headers: await _headers(),
        )
        .timeout(requestTimeout);
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw DeliveryManagerApiException(
        'Unable to load ${waybill ? 'waybill' : 'receipt'} (${res.statusCode}).',
        statusCode: res.statusCode,
      );
    }
    return res.body;
  }

  Future<List<Map<String, dynamic>>> getRiders({
    String period = 'monthly',
    String search = '',
    String? startDate,
    String? endDate,
  }) async {
    final Map<String, String> q = <String, String>{'period': period};
    if (search.trim().isNotEmpty) q['search'] = search.trim();
    if (startDate != null && startDate.isNotEmpty) q['startDate'] = startDate;
    if (endDate != null && endDate.isNotEmpty) q['endDate'] = endDate;
    final http.Response res = await _client.get(_uri('/riders', q), headers: await _headers()).timeout(requestTimeout);
    final dynamic data = _decode(res);
    return data is List ? data.whereType<Map>().map((m) => Map<String, dynamic>.from(m)).toList() : <Map<String, dynamic>>[];
  }

  Future<Map<String, dynamic>> createRider(Map<String, dynamic> payload) async {
    final http.Response res = await _client
        .post(_uri('/riders'), headers: await _headers(), body: jsonEncode(payload))
        .timeout(requestTimeout);
    return Map<String, dynamic>.from(_decode(res) as Map);
  }

  Future<Map<String, dynamic>> linkExistingAccountAsRider(Map<String, dynamic> payload) async {
    final http.Response res = await _client
        .post(_uri('/riders/link-account'), headers: await _headers(), body: jsonEncode(payload))
        .timeout(requestTimeout);
    return Map<String, dynamic>.from(_decode(res) as Map);
  }

  Future<Map<String, dynamic>> updateRider(String riderId, Map<String, dynamic> payload) async {
    final http.Response res = await _client
        .patch(_uri('/riders/$riderId'), headers: await _headers(), body: jsonEncode(payload))
        .timeout(requestTimeout);
    return Map<String, dynamic>.from(_decode(res) as Map);
  }

  Future<Map<String, dynamic>> submitRiderDocuments(String riderId, Map<String, dynamic> payload) async {
    final http.Response res = await _client
        .post(_uri('/riders/$riderId/documents'), headers: await _headers(), body: jsonEncode(payload))
        .timeout(requestTimeout);
    return Map<String, dynamic>.from(_decode(res) as Map);
  }

  Future<List<Map<String, dynamic>>> getExpenses({String period = 'monthly'}) async {
    final http.Response res = await _client
        .get(_uri('/expenses', <String, String>{'period': period}), headers: await _headers())
        .timeout(requestTimeout);
    final dynamic data = _decode(res);
    return data is List ? data.whereType<Map>().map((m) => Map<String, dynamic>.from(m)).toList() : <Map<String, dynamic>>[];
  }

  Future<Map<String, dynamic>> recordExpense(Map<String, dynamic> payload) async {
    final http.Response res = await _client
        .post(_uri('/expenses'), headers: await _headers(), body: jsonEncode(payload))
        .timeout(requestTimeout);
    return Map<String, dynamic>.from(_decode(res) as Map);
  }

  Future<List<Map<String, dynamic>>> getReconciliations() async {
    final http.Response res = await _client.get(_uri('/reconciliations'), headers: await _headers()).timeout(requestTimeout);
    final dynamic data = _decode(res);
    return data is List ? data.whereType<Map>().map((m) => Map<String, dynamic>.from(m)).toList() : <Map<String, dynamic>>[];
  }

  Future<Map<String, dynamic>> submitReconciliation(Map<String, dynamic> payload) async {
    final http.Response res = await _client
        .post(_uri('/reconciliations'), headers: await _headers(), body: jsonEncode(payload))
        .timeout(requestTimeout);
    return Map<String, dynamic>.from(_decode(res) as Map);
  }

  Future<Map<String, dynamic>> getAnalytics({String period = 'monthly'}) async {
    final http.Response res = await _client
        .get(_uri('/reports/analytics', <String, String>{'period': period}), headers: await _headers())
        .timeout(requestTimeout);
    return Map<String, dynamic>.from(_decode(res) as Map);
  }

  Future<List<Map<String, dynamic>>> getComplaints() async {
    final http.Response res = await _client.get(_uri('/complaints'), headers: await _headers()).timeout(requestTimeout);
    final dynamic data = _decode(res);
    return data is List ? data.whereType<Map>().map((m) => Map<String, dynamic>.from(m)).toList() : <Map<String, dynamic>>[];
  }

  Future<Map<String, dynamic>> createComplaint(Map<String, dynamic> payload) async {
    final http.Response res = await _client
        .post(_uri('/complaints'), headers: await _headers(), body: jsonEncode(payload))
        .timeout(requestTimeout);
    return Map<String, dynamic>.from(_decode(res) as Map);
  }

  Future<Map<String, dynamic>> updateComplaint(String id, Map<String, dynamic> payload) async {
    final http.Response res = await _client
        .patch(_uri('/complaints/$id'), headers: await _headers(), body: jsonEncode(payload))
        .timeout(requestTimeout);
    return Map<String, dynamic>.from(_decode(res) as Map);
  }

  Future<Map<String, dynamic>> getPricingOverview() async {
    final http.Response res = await _client.get(_uri('/pricing'), headers: await _headers()).timeout(requestTimeout);
    return Map<String, dynamic>.from(_decode(res) as Map);
  }

  Future<Map<String, dynamic>> calculatePrice(Map<String, dynamic> payload) async {
    final http.Response res = await _client
        .post(_uri('/pricing/calculate'), headers: await _headers(), body: jsonEncode(payload))
        .timeout(requestTimeout);
    return Map<String, dynamic>.from(_decode(res) as Map);
  }

  Future<List<Map<String, dynamic>>> getQuotations() async {
    final http.Response res = await _client.get(_uri('/quotations'), headers: await _headers()).timeout(requestTimeout);
    final dynamic data = _decode(res);
    return data is List ? data.whereType<Map>().map((m) => Map<String, dynamic>.from(m)).toList() : <Map<String, dynamic>>[];
  }

  Future<Map<String, dynamic>> createQuotation(Map<String, dynamic> payload) async {
    final http.Response res = await _client
        .post(_uri('/quotations'), headers: await _headers(), body: jsonEncode(payload))
        .timeout(requestTimeout);
    return Map<String, dynamic>.from(_decode(res) as Map);
  }

  Future<Map<String, dynamic>> convertQuotation(String quotationId, Map<String, dynamic> payload) async {
    final http.Response res = await _client
        .post(_uri('/quotations/$quotationId/convert'), headers: await _headers(), body: jsonEncode(payload))
        .timeout(requestTimeout);
    return Map<String, dynamic>.from(_decode(res) as Map);
  }

  Future<List<Map<String, dynamic>>> getSupportTickets() async {
    final http.Response res = await _client.get(_uri('/support-tickets'), headers: await _headers()).timeout(requestTimeout);
    final dynamic data = _decode(res);
    return data is List ? data.whereType<Map>().map((m) => Map<String, dynamic>.from(m)).toList() : <Map<String, dynamic>>[];
  }

  Future<Map<String, dynamic>> createSupportTicket(Map<String, dynamic> payload) async {
    final http.Response res = await _client
        .post(_uri('/support-tickets'), headers: await _headers(), body: jsonEncode(payload))
        .timeout(requestTimeout);
    return Map<String, dynamic>.from(_decode(res) as Map);
  }

  Future<Map<String, dynamic>> replySupportTicket(String ticketId, String message, {String? status}) async {
    final http.Response res = await _client
        .post(
          _uri('/support-tickets/$ticketId/reply'),
          headers: await _headers(),
          body: jsonEncode(<String, dynamic>{
            'message': message,
            if (status != null && status.isNotEmpty) 'status': status,
          }),
        )
        .timeout(requestTimeout);
    return Map<String, dynamic>.from(_decode(res) as Map);
  }

  Future<List<Map<String, dynamic>>> getAuditLogs() async {
    final http.Response res = await _client.get(_uri('/audit-logs'), headers: await _headers()).timeout(requestTimeout);
    final dynamic data = _decode(res);
    return data is List ? data.whereType<Map>().map((m) => Map<String, dynamic>.from(m)).toList() : <Map<String, dynamic>>[];
  }
}
