import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:http_parser/http_parser.dart';

import '../services/api_service.dart';
import '../services/session_store.dart';

class PropertiesApiException implements Exception {
  const PropertiesApiException(
    this.message, {
    this.statusCode,
    this.code,
    this.details = const <String>[],
  });

  final String message;
  final int? statusCode;
  final String? code;
  final List<String> details;

  String get detailedMessage {
    final StringBuffer out = StringBuffer(message);
    if (statusCode != null || (code != null && code!.isNotEmpty)) {
      final List<String> meta = <String>[
        if (statusCode != null) 'HTTP $statusCode',
        if (code != null && code!.isNotEmpty) code!,
      ];
      out.write(' (${meta.join(' • ')})');
    }
    if (details.isNotEmpty) {
      out.write('\n');
      for (final String d in details) {
        out.write('\n• $d');
      }
    }
    return out.toString();
  }

  @override
  String toString() => message;
}

String formatPropertyNgn(num amount) {
  final bool neg = amount < 0;
  final String whole = amount.abs().round().toString();
  final StringBuffer out = StringBuffer();
  for (int i = 0; i < whole.length; i++) {
    final int rem = whole.length - i;
    if (i > 0 && rem % 3 == 0) out.write(',');
    out.write(whole[i]);
  }
  return '${neg ? '-' : ''}₦$out';
}

String formatPropertyDate(String? iso) {
  if (iso == null || iso.isEmpty) return '';
  final DateTime? dt = DateTime.tryParse(iso);
  if (dt == null) return '';
  final DateTime wat = dt.toUtc().add(const Duration(hours: 1));
  const List<String> m = <String>[
    'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
    'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
  ];
  return '${wat.day.toString().padLeft(2, '0')} ${m[wat.month - 1]} ${wat.year}';
}

String propertyCategoryLabel(String? code) {
  switch ((code ?? '').toUpperCase()) {
    case 'RENT_HOUSE':
      return 'Rent a House';
    case 'BUY_HOUSE':
      return 'Buy a House';
    case 'BUY_LAND':
      return 'Buy Land';
    case 'COMMERCIAL':
      return 'Commercial';
    case 'SHORT_LET':
      return 'Short-let';
    default:
      return code ?? 'Property';
  }
}

String propertyFurnishingLabel(String? code) {
  switch ((code ?? '').toUpperCase()) {
    case 'FURNISHED':
      return 'Furnished';
    case 'SEMI_FURNISHED':
      return 'Semi-Furnished';
    case 'UNFURNISHED':
      return 'Unfurnished';
    case 'NOT_APPLICABLE':
      return 'N/A';
    default:
      return code ?? '';
  }
}

String propertyPaymentTermsLabel(String? code) {
  switch ((code ?? '').toUpperCase()) {
    case 'ANNUAL':
      return '/ year';
    case 'MONTHLY':
      return '/ month';
    case 'DAILY':
      return '/ night';
    case 'OUTRIGHT':
      return 'Outright';
    case 'INSTALLMENT':
      return 'Installment';
    case 'NEGOTIABLE':
      return 'Negotiable';
    default:
      return '';
  }
}

class PropertiesApi {
  PropertiesApi({
    http.Client? client,
    String? baseUrl,
    Future<String?> Function()? tokenLoader,
  })  : _client = client ?? http.Client(),
        _baseUrl = (baseUrl ?? ApiService.baseUrl).replaceAll(RegExp(r'/+$'), ''),
        _tokenLoader = tokenLoader ?? SessionStore.readToken;

  final http.Client _client;
  final String _baseUrl;
  final Future<String?> Function() _tokenLoader;

  static const Duration _timeout = Duration(seconds: 45);

  Uri _uri(String path, [Map<String, String>? query]) {
    final Map<String, String> clean = <String, String>{};
    if (query != null) {
      for (final MapEntry<String, String> e in query.entries) {
        final String v = e.value.trim();
        if (v.isNotEmpty) clean[e.key] = v;
      }
    }
    return Uri.parse('$_baseUrl/properties$path')
        .replace(queryParameters: clean.isEmpty ? null : clean);
  }

  Future<Map<String, String>> _headers({bool requireAuth = false}) async {
    final String? token = await _tokenLoader();
    if (requireAuth && (token == null || token.trim().isEmpty)) {
      throw const PropertiesApiException(
        'Please sign in to your ServicePay account to continue.',
        statusCode: 401,
      );
    }
    return <String, String>{
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      if (token != null && token.trim().isNotEmpty)
        'Authorization': 'Bearer ${token.trim()}',
    };
  }

  Map<String, dynamic> _decode(http.Response res) {
    Map<String, dynamic> body = <String, dynamic>{};
    try {
      final dynamic parsed = jsonDecode(res.body);
      if (parsed is Map) body = Map<String, dynamic>.from(parsed);
    } catch (_) {}

    if (res.statusCode < 200 || res.statusCode >= 300 || body['success'] != true) {
      final List<String> parsedDetails = <String>[];
      final dynamic rawDetails = body['details'];
      if (rawDetails is List) {
        for (final dynamic item in rawDetails) {
          if (item is Map && item['message'] != null) {
            parsedDetails.add(item['message'].toString());
          } else if (item != null && item.toString().trim().isNotEmpty) {
            parsedDetails.add(item.toString().trim());
          }
        }
      }
      final String msg = body['message']?.toString().trim().isNotEmpty == true
          ? body['message'].toString().trim()
          : 'Request failed (HTTP ${res.statusCode}).';
      debugPrint(
        '[PropertiesApi] Error HTTP ${res.statusCode} code=${body['code']} message=$msg details=$parsedDetails',
      );
      throw PropertiesApiException(
        msg,
        statusCode: res.statusCode,
        code: body['code']?.toString(),
        details: parsedDetails,
      );
    }
    final dynamic data = body['data'];
    return data is Map
        ? Map<String, dynamic>.from(data)
        : <String, dynamic>{'value': data};
  }

  Future<Map<String, dynamic>> searchProperties(Map<String, String> filters) async {
    final http.Response res = await _client
        .get(_uri('', filters), headers: await _headers())
        .timeout(_timeout);
    return _decode(res);
  }

  Future<Map<String, dynamic>> getPropertyDetails(String id) async {
    final http.Response res = await _client
        .get(_uri('/$id'), headers: await _headers())
        .timeout(_timeout);
    return _decode(res);
  }

  Future<Map<String, dynamic>> getPricing() async {
    final http.Response res = await _client
        .get(_uri('/pricing'), headers: await _headers())
        .timeout(_timeout);
    return _decode(res);
  }

  Future<bool> toggleFavorite(String propertyId) async {
    final http.Response res = await _client
        .post(_uri('/$propertyId/favorite'),
            headers: await _headers(requireAuth: true))
        .timeout(_timeout);
    final Map<String, dynamic> data = _decode(res);
    return data['isFavorite'] == true;
  }

  Future<List<Map<String, dynamic>>> listFavorites() async {
    final http.Response res = await _client
        .get(_uri('/favorites'), headers: await _headers(requireAuth: true))
        .timeout(_timeout);
    final Map<String, dynamic> data = _decode(res);
    final dynamic items = data['items'];
    if (items is! List) return <Map<String, dynamic>>[];
    return items
        .whereType<Map>()
        .map((m) => Map<String, dynamic>.from(m))
        .toList();
  }

  Future<Map<String, dynamic>> submitInquiry(
    String propertyId, {
    required String message,
    String senderContactPhone = '',
    String channel = 'IN_APP',
  }) async {
    final http.Response res = await _client
        .post(
          _uri('/$propertyId/inquiries'),
          headers: await _headers(requireAuth: true),
          body: jsonEncode(<String, dynamic>{
            'message': message,
            'senderContactPhone': senderContactPhone,
            'channel': channel,
          }),
        )
        .timeout(_timeout);
    return _decode(res);
  }

  Future<Map<String, dynamic>> reportProperty(
    String propertyId, {
    required String reason,
    String details = '',
  }) async {
    final http.Response res = await _client
        .post(
          _uri('/$propertyId/report'),
          headers: await _headers(requireAuth: true),
          body: jsonEncode(<String, dynamic>{
            'reason': reason,
            'details': details,
          }),
        )
        .timeout(_timeout);
    return _decode(res);
  }

  // ---------- Agent / Owner ----------

  Future<Map<String, dynamic>> getAgentDashboard() async {
    final http.Response res = await _client
        .get(_uri('/agent/dashboard'), headers: await _headers(requireAuth: true))
        .timeout(_timeout);
    return _decode(res);
  }

  Future<Map<String, dynamic>> registerOrUpdateAgent(
    Map<String, dynamic> payload,
  ) async {
    try {
      final http.Response res = await _client
          .post(
            _uri('/agent/register'),
            headers: await _headers(requireAuth: true),
            body: jsonEncode(payload),
          )
          .timeout(_timeout);
      return _decode(res);
    } on TimeoutException {
      throw const PropertiesApiException(
        'Registration timed out. Please check your internet connection and try again.',
        statusCode: 408,
        code: 'NETWORK_TIMEOUT',
      );
    } on PropertiesApiException {
      rethrow;
    } catch (_) {
      throw const PropertiesApiException(
        'Network error while saving your profile. Please check your connection and try again.',
        code: 'NETWORK_ERROR',
      );
    }
  }

  Future<Map<String, dynamic>> createListing(Map<String, dynamic> payload) async {
    try {
      final http.Response res = await _client
          .post(
            _uri(''),
            headers: await _headers(requireAuth: true),
            body: jsonEncode(payload),
          )
          .timeout(_timeout);
      return _decode(res);
    } on TimeoutException {
      throw const PropertiesApiException(
        'Property submission timed out. Please check your internet connection and try again.',
        statusCode: 408,
        code: 'NETWORK_TIMEOUT',
      );
    } on PropertiesApiException {
      rethrow;
    } catch (e) {
      debugPrint('[PropertiesApi] createListing network error: $e');
      throw PropertiesApiException(
        'Network error while submitting property: $e',
        code: 'NETWORK_ERROR',
      );
    }
  }

  Future<Map<String, dynamic>> updateListing(
    String id,
    Map<String, dynamic> payload,
  ) async {
    try {
      final http.Response res = await _client
          .put(
            _uri('/$id'),
            headers: await _headers(requireAuth: true),
            body: jsonEncode(payload),
          )
          .timeout(_timeout);
      return _decode(res);
    } on TimeoutException {
      throw const PropertiesApiException(
        'Updating property timed out. Please check your internet connection and try again.',
        statusCode: 408,
        code: 'NETWORK_TIMEOUT',
      );
    } on PropertiesApiException {
      rethrow;
    } catch (e) {
      debugPrint('[PropertiesApi] updateListing network error: $e');
      throw PropertiesApiException(
        'Network error while updating property: $e',
        code: 'NETWORK_ERROR',
      );
    }
  }

  Future<void> deleteListing(String id) async {
    final http.Response res = await _client
        .delete(_uri('/$id'), headers: await _headers(requireAuth: true))
        .timeout(_timeout);
    _decode(res);
  }

  Future<Map<String, dynamic>> replyInquiry(String inquiryId, String reply) async {
    final http.Response res = await _client
        .post(
          _uri('/agent/inquiries/$inquiryId/reply'),
          headers: await _headers(requireAuth: true),
          body: jsonEncode(<String, dynamic>{'reply': reply}),
        )
        .timeout(_timeout);
    return _decode(res);
  }

  Future<Map<String, dynamic>> uploadImageBytes({
    required Uint8List bytes,
    required String filename,
    String mimeType = 'image/jpeg',
    String purpose = 'listing',
  }) async {
    final String? token = await _tokenLoader();
    if (token == null || token.trim().isEmpty) {
      throw const PropertiesApiException('Sign in to upload images.', statusCode: 401);
    }
    final http.MultipartRequest req = http.MultipartRequest('POST', _uri('/upload/image'));
    req.headers['Authorization'] = 'Bearer ${token.trim()}';
    req.fields['purpose'] = purpose;
    final List<String> parts = mimeType.split('/');
    req.files.add(
      http.MultipartFile.fromBytes(
        'file',
        bytes,
        filename: filename,
        contentType: parts.length == 2 ? MediaType(parts[0], parts[1]) : MediaType('image', 'jpeg'),
      ),
    );
    final http.StreamedResponse streamed = await _client.send(req).timeout(const Duration(minutes: 2));
    final http.Response res = await http.Response.fromStream(streamed);
    return _decode(res);
  }

  Future<Map<String, dynamic>> uploadVideoBytes({
    required Uint8List bytes,
    required String filename,
    String mimeType = 'video/mp4',
  }) async {
    final String? token = await _tokenLoader();
    if (token == null || token.trim().isEmpty) {
      throw const PropertiesApiException('Sign in to upload videos.', statusCode: 401);
    }
    final http.MultipartRequest req = http.MultipartRequest('POST', _uri('/upload/video'));
    req.headers['Authorization'] = 'Bearer ${token.trim()}';
    final List<String> parts = mimeType.split('/');
    req.files.add(
      http.MultipartFile.fromBytes(
        'file',
        bytes,
        filename: filename,
        contentType: parts.length == 2 ? MediaType(parts[0], parts[1]) : MediaType('video', 'mp4'),
      ),
    );
    final http.StreamedResponse streamed = await _client.send(req).timeout(const Duration(minutes: 3));
    final http.Response res = await http.Response.fromStream(streamed);
    return _decode(res);
  }

  Future<Map<String, dynamic>> payForListingService({
    required String paymentType,
    required String transactionPin,
    required String idempotencyKey,
    String? propertyId,
  }) async {
    final http.Response res = await _client
        .post(
          _uri('/payments'),
          headers: await _headers(requireAuth: true),
          body: jsonEncode(<String, dynamic>{
            'paymentType': paymentType,
            'transactionPin': transactionPin,
            'idempotencyKey': idempotencyKey,
            if (propertyId != null && propertyId.isNotEmpty) 'propertyId': propertyId,
          }),
        )
        .timeout(_timeout);
    return _decode(res);
  }
}
