import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:http/http.dart' as http;

import '../services/api_service.dart';
import '../services/session_store.dart';

class CashGiftApiException implements Exception {
  CashGiftApiException(
    this.message, {
    this.statusCode = 0,
    this.code = '',
    this.details = const <String, dynamic>{},
  });

  final String message;
  final int statusCode;
  final String code;
  final Map<String, dynamic> details;

  @override
  String toString() => message;
}

class CashGiftApi {
  CashGiftApi({
    http.Client? client,
    String? baseUrl,
    Future<String?> Function()? tokenLoader,
  })  : _client = client ?? http.Client(),
        _baseUrl = baseUrl ?? ApiService.baseUrl,
        _tokenLoader = tokenLoader;

  final http.Client _client;
  final String _baseUrl;
  final Future<String?> Function()? _tokenLoader;

  static const List<String> defaultOccasions = <String>[
    'Birthday',
    'Congratulations',
    'Wedding',
    'Thank You',
    'Eid Mubarak',
    'Just Because',
  ];

  static String generateIdempotencyKey() {
    final rand = Random.secure();
    final bytes = List<int>.generate(12, (_) => rand.nextInt(256));
    final hex = bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();
    return 'spg-${DateTime.now().millisecondsSinceEpoch}-$hex';
  }

  Future<Map<String, String>> _headers() async {
    final token = _tokenLoader != null
        ? await _tokenLoader!()
        : await SessionStore.readToken();
    return <String, String>{
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      if (token != null && token.isNotEmpty) 'Authorization': 'Bearer $token',
    };
  }

  Map<String, dynamic> _decode(http.Response res) {
    Map<String, dynamic> body = <String, dynamic>{};
    try {
      final parsed = jsonDecode(res.body);
      if (parsed is Map) {
        body = Map<String, dynamic>.from(parsed);
      }
    } catch (_) {
      body = <String, dynamic>{};
    }

    if (res.statusCode >= 200 && res.statusCode < 300) {
      return body;
    }

    final message = body['message']?.toString().trim();
    throw CashGiftApiException(
      (message != null && message.isNotEmpty)
          ? message
          : 'Request failed (HTTP ${res.statusCode}). Please try again.',
      statusCode: res.statusCode,
      code: body['code']?.toString() ?? '',
      details: body['details'] is Map
          ? Map<String, dynamic>.from(body['details'] as Map)
          : const <String, dynamic>{},
    );
  }

  Future<Map<String, dynamic>> getConfig() async {
    final res = await _client
        .get(Uri.parse('$_baseUrl/cash-gifts/config'), headers: await _headers())
        .timeout(const Duration(seconds: 25));
    final body = _decode(res);
    return body['data'] is Map
        ? Map<String, dynamic>.from(body['data'] as Map)
        : <String, dynamic>{};
  }

  Future<Map<String, dynamic>> lookupRecipient(String phone) async {
    final clean = phone.trim();
    final res = await _client
        .get(
          Uri.parse('$_baseUrl/cash-gifts/recipient/${Uri.encodeComponent(clean)}'),
          headers: await _headers(),
        )
        .timeout(const Duration(seconds: 25));
    final body = _decode(res);
    final data = body['data'] is Map
        ? Map<String, dynamic>.from(body['data'] as Map)
        : <String, dynamic>{};
    return data['recipient'] is Map
        ? Map<String, dynamic>.from(data['recipient'] as Map)
        : <String, dynamic>{};
  }

  Future<Map<String, dynamic>> sendGift({
    required String recipientPhone,
    required double amount,
    required String occasion,
    required String message,
    required String pin,
    required String idempotencyKey,
  }) async {
    final headers = await _headers();
    headers['Idempotency-Key'] = idempotencyKey;
    final res = await _client
        .post(
          Uri.parse('$_baseUrl/cash-gifts/send'),
          headers: headers,
          body: jsonEncode(<String, dynamic>{
            'recipientPhone': recipientPhone.trim(),
            'amount': amount,
            'occasion': occasion,
            'message': message.trim(),
            'pin': pin.trim(),
            'idempotencyKey': idempotencyKey,
          }),
        )
        .timeout(const Duration(seconds: 35));
    return _decode(res);
  }

  Future<List<Map<String, dynamic>>> getGifts(String scope) async {
    final path = switch (scope) {
      'received' => 'received',
      'sent' => 'sent',
      _ => 'history',
    };
    final res = await _client
        .get(Uri.parse('$_baseUrl/cash-gifts/$path'), headers: await _headers())
        .timeout(const Duration(seconds: 25));
    final body = _decode(res);
    final data = body['data'] is Map
        ? Map<String, dynamic>.from(body['data'] as Map)
        : <String, dynamic>{};
    final raw = data['gifts'];
    if (raw is List) {
      return raw
          .whereType<Map>()
          .map((e) => Map<String, dynamic>.from(e))
          .toList();
    }
    return <Map<String, dynamic>>[];
  }

  Future<Map<String, dynamic>> getGiftDetails(String idOrReference) async {
    final res = await _client
        .get(
          Uri.parse('$_baseUrl/cash-gifts/${Uri.encodeComponent(idOrReference)}'),
          headers: await _headers(),
        )
        .timeout(const Duration(seconds: 25));
    final body = _decode(res);
    final data = body['data'] is Map
        ? Map<String, dynamic>.from(body['data'] as Map)
        : <String, dynamic>{};
    return data['gift'] is Map
        ? Map<String, dynamic>.from(data['gift'] as Map)
        : <String, dynamic>{};
  }
}
