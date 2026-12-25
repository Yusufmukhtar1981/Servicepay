import 'dart:convert';
import 'dart:typed_data';

import 'package:http/http.dart' as http;

/// Server calls for one dashboard scope: delivery, center, rider or partner.
class PrintClient {
  PrintClient({
    required this.scope,
    required this.tokenLoader,
    this.baseUrl = const String.fromEnvironment('SERVICEPAY_API_BASE_URL', defaultValue: 'https://api.servicepay.ng/api'),
    http.Client? client,
  }) : _client = client ?? http.Client();

  final String scope;
  final Future<String?> Function() tokenLoader;
  final String baseUrl;
  final http.Client _client;

  Future<Map<String, String>> _headers() async => <String, String>{
        'Authorization': 'Bearer ${(await tokenLoader())?.trim() ?? ''}',
        'Content-Type': 'application/json',
      };

  String _record(String id) => '$baseUrl/printing/$scope/${Uri.encodeComponent(id)}';

  Future<Uint8List> _pdf(Uri uri, Map<String, String> headers) async {
    final http.Response response;
    try {
      response = await _client.get(uri, headers: headers).timeout(const Duration(seconds: 25));
    } catch (_) {
      throw StateError('Network problem while preparing the document. Please try again.');
    }
    if (response.statusCode == 200) return response.bodyBytes;
    String message = 'Unable to prepare the document (${response.statusCode}).';
    try {
      message = '${(jsonDecode(response.body) as Map<String, dynamic>)['message'] ?? message}';
    } catch (_) {}
    throw StateError(message);
  }

  Future<Uint8List> document(String id, {required String type, required String size, int copies = 1}) async =>
      _pdf(Uri.parse('${_record(id)}/document.pdf?type=$type&size=$size&copies=$copies'), await _headers());

  Future<Uint8List> testPage(String size) =>
      _pdf(Uri.parse('$baseUrl/printing/test-page.pdf?size=$size'), const <String, String>{});

  /// Audit trail only. A logging failure never blocks or repeats printing.
  Future<void> record(String id, {required String action, required String type, required String size, required String method, required String result, int copies = 1}) async {
    try {
      await _client
          .post(Uri.parse('${_record(id)}/events'),
              headers: await _headers(),
              body: jsonEncode(<String, Object>{'action': action, 'docType': type, 'size': size, 'method': method, 'result': result, 'copies': copies}))
          .timeout(const Duration(seconds: 10));
    } catch (_) {}
  }

  /// Document types already sent to a printer for this delivery.
  Future<Set<String>> printedTypes(String id) async {
    try {
      final http.Response response = await _client.get(Uri.parse('${_record(id)}/events'), headers: await _headers()).timeout(const Duration(seconds: 10));
      final List<dynamic> events = (jsonDecode(response.body) as Map<String, dynamic>)['data'] as List<dynamic>;
      return events
          .cast<Map<String, dynamic>>()
          .where((e) => '${e['action']}'.contains('PRINT') && (e['metadata'] as Map?)?['result'] != 'failed')
          .map((e) => '${(e['metadata'] as Map?)?['docType']}')
          .toSet();
    } catch (_) {
      return <String>{};
    }
  }
}
