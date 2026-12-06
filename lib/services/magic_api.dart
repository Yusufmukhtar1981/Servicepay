import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;

import 'api_service.dart';
import 'customer_feature_config_service.dart';
import 'session_store.dart';

/// One Magic catalogue entry as reported by the authenticated server.
/// Availability is authoritative only from a successful server response.
class MagicService {
  const MagicService({
    required this.id,
    required this.title,
    required this.titleHa,
    required this.featureKey,
    required this.available,
    this.reason = '',
    this.fields = const <String>[],
  });

  final String id;
  final String title;
  final String titleHa;
  final String featureKey;
  final bool available;
  final String reason;
  final List<String> fields;

  String label(bool hausa) =>
      hausa && titleHa.trim().isNotEmpty ? titleHa : title;

  static MagicService? fromJson(Object? raw) {
    if (raw is! Map) return null;
    final String id = (raw['id'] ?? '').toString().trim();
    final String title = (raw['title'] ?? '').toString().trim();
    if (id.isEmpty || title.isEmpty || id.length > 64) return null;
    final Object? fields = raw['fields'];
    return MagicService(
      id: id,
      title: title,
      titleHa: (raw['titleHa'] ?? '').toString().trim(),
      // Server sends camelCase (cableTv); gates use SNAKE_UPPER (CABLE_TV).
      featureKey: CustomerFeatureConfigurationService.normalizeKey(
          (raw['featureKey'] ?? '').toString()),
      // Only an explicit boolean true is availability. Anything else fails closed.
      available: raw['available'] == true,
      reason: (raw['reason'] ?? '').toString().trim(),
      fields: fields is List
          ? fields.map((Object? f) => f.toString()).take(20).toList()
          : const <String>[],
    );
  }
}

class MagicCatalogue {
  const MagicCatalogue({required this.services, required this.aiEnabled});
  final List<MagicService> services;
  final bool aiEnabled;

  MagicService? byId(String? id) {
    if (id == null) return null;
    // Interpreter may echo camelCase or snake_case; compare normalised forms.
    final String want = CustomerFeatureConfigurationService.normalizeKey(id);
    for (final MagicService s in services) {
      if (s.id == id ||
          CustomerFeatureConfigurationService.normalizeKey(s.id) == want) {
        return s;
      }
    }
    return null;
  }
}

/// Server interpretation. Never payment authority: it only names a service
/// and candidate slots which the customer must still review.
class MagicInterpretation {
  const MagicInterpretation({
    required this.serviceId,
    required this.slots,
    required this.language,
    required this.aiUsed,
  });
  final String? serviceId;
  final Map<String, String> slots;
  final String language;
  final bool aiUsed;
}

class MagicApiException implements Exception {
  const MagicApiException(this.message, {this.sessionChanged = false});
  final String message;
  final bool sessionChanged;
  @override
  String toString() => message;
}

typedef MagicTokenReader = Future<String?> Function();

/// Bounded, read-only (interpretation-only) Magic API client.
/// - Uses the SessionStore token and ApiService.baseUrl.
/// - Never logs tokens, bodies or recognised text.
/// - Rejects any response whose session changed while in flight.
/// - Never retries.
class MagicApi {
  MagicApi({
    http.Client? client,
    MagicTokenReader? readToken,
    this.baseUrl = ApiService.baseUrl,
    this.timeout = const Duration(seconds: 12),
  })  : _client = client,
        _readToken = readToken ?? SessionStore.readToken;

  final http.Client? _client;
  final MagicTokenReader _readToken;
  final String baseUrl;
  final Duration timeout;

  static const int maxMessageLength = 2000;
  static const Set<String> _slotKeys = <String>{
    'phone', 'network', 'amount', 'bundleSize', 'reference', 'query'
  };

  Future<String> _token() async {
    String? token = (await _readToken())?.trim();
    if (token != null && token.toLowerCase().startsWith('bearer ')) {
      token = token.substring(7).trim();
    }
    if (token == null || token.isEmpty) {
      throw const MagicApiException('Please sign in again to use Magic.',
          sessionChanged: true);
    }
    return token;
  }

  Future<void> _assertSameSession(String token) async {
    String? now = (await _readToken())?.trim();
    if (now != null && now.toLowerCase().startsWith('bearer ')) {
      now = now.substring(7).trim();
    }
    if (now != token) {
      throw const MagicApiException(
          'Your session changed. Nothing from the previous session was used.',
          sessionChanged: true);
    }
  }

  Future<T> _withClient<T>(Future<T> Function(http.Client c) run) async {
    final http.Client c = _client ?? http.Client();
    try {
      return await run(c);
    } finally {
      if (_client == null) c.close();
    }
  }

  Map<String, dynamic> _decode(http.Response r) {
    if (r.statusCode == 401) {
      throw const MagicApiException('Please sign in again to use Magic.',
          sessionChanged: true);
    }
    if (r.statusCode < 200 || r.statusCode >= 300) {
      throw const MagicApiException(
          'Magic services are unavailable right now.');
    }
    try {
      final Object? d = jsonDecode(r.body);
      if (d is Map && d['success'] == true) {
        return Map<String, dynamic>.from(d);
      }
    } on FormatException {
      // fall through
    }
    throw const MagicApiException('Magic received an invalid response.');
  }

  /// Fails closed: any error means no service is shown as operational.
  Future<MagicCatalogue> services() async {
    final String token = await _token();
    final http.Response r = await _withClient((c) => c.get(
          Uri.parse('$baseUrl/magic/services'),
          headers: <String, String>{
            'Accept': 'application/json',
            'Authorization': 'Bearer $token',
          },
        ).timeout(timeout));
    await _assertSameSession(token);
    final Map<String, dynamic> body = _decode(r);
    final Object? raw = body['services'];
    if (raw is! List) {
      throw const MagicApiException('Magic received an invalid response.');
    }
    final Object? ai = body['ai'];
    return MagicCatalogue(
      services: raw
          .map(MagicService.fromJson)
          .whereType<MagicService>()
          .take(100)
          .toList(),
      aiEnabled: ai is Map && ai['enabled'] == true,
    );
  }

  Future<MagicInterpretation> interpret({
    required String message,
    String language = 'auto',
    String? serviceId,
    Map<String, String> slots = const <String, String>{},
  }) async {
    final String text = message.trim();
    if (text.isEmpty || text.length > maxMessageLength) {
      throw const MagicApiException('Please keep your request shorter.');
    }
    final String token = await _token();
    final Map<String, String> safeSlots = <String, String>{
      for (final MapEntry<String, String> e in slots.entries)
        if (_slotKeys.contains(e.key)) e.key: e.value,
    };
    final http.Response r = await _withClient((c) => c
        .post(
          Uri.parse('$baseUrl/magic/interpret'),
          headers: <String, String>{
            'Accept': 'application/json',
            'Content-Type': 'application/json',
            'Authorization': 'Bearer $token',
          },
          body: jsonEncode(<String, Object?>{
            'message': text,
            'language': const <String>{'auto', 'en', 'ha'}.contains(language)
                ? language
                : 'auto',
            'context': <String, Object?>{
              if (serviceId != null) 'serviceId': serviceId,
              'slots': safeSlots,
            },
          }),
        )
        .timeout(timeout));
    await _assertSameSession(token);
    final Map<String, dynamic> body = _decode(r);
    final Object? i = body['interpretation'];
    if (i is! Map) {
      throw const MagicApiException('Magic received an invalid response.');
    }
    final Object? rawSlots = i['slots'];
    final Map<String, String> out = <String, String>{};
    if (rawSlots is Map) {
      rawSlots.forEach((Object? k, Object? v) {
        final String key = k.toString();
        if (_slotKeys.contains(key) && v != null) {
          final String value = v.toString().trim();
          if (value.isNotEmpty && value.length <= 200) out[key] = value;
        }
      });
    }
    final Object? sid = i['serviceId'];
    return MagicInterpretation(
      serviceId: sid is String && sid.trim().isNotEmpty ? sid.trim() : null,
      slots: out,
      language: i['language'] == 'ha' ? 'ha' : 'en',
      aiUsed: body['aiUsed'] == true,
    );
  }
}
