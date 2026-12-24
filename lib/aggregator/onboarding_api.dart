import 'dart:convert';

import 'package:http/http.dart' as http;

import '../services/session_store.dart';

/// Aggregator customer onboarding. No customer passcode or PIN ever passes
/// through this client.
class OnboardingApi {
  OnboardingApi({http.Client? client}) : _client = client ?? http.Client();

  static const String baseUrl = 'https://api.servicepay.ng/api';
  final http.Client _client;

  Future<Map<String, dynamic>> get(String path,
          [Map<String, String> query = const <String, String>{}]) =>
      _send('GET', path, query: query);

  Future<Map<String, dynamic>> post(String path,
          [Map<String, dynamic> body = const <String, dynamic>{}]) =>
      _send('POST', path, body: body);

  Future<Map<String, dynamic>> _send(String method, String path,
      {Map<String, String>? query, Map<String, dynamic>? body}) async {
    final String? token = await SessionStore.readToken();
    if (token == null || token.isEmpty) {
      throw const OnboardingException('Please sign in again.');
    }
    final Uri uri = Uri.parse('$baseUrl/management/onboarding/$path')
        .replace(queryParameters: query == null || query.isEmpty ? null : query);
    final Map<String, String> headers = <String, String>{
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'Authorization': 'Bearer $token',
    };
    dynamic decoded;
    int status;
    try {
      final http.Response response = await (method == 'GET'
              ? _client.get(uri, headers: headers)
              : _client.post(uri, headers: headers, body: jsonEncode(body)))
          .timeout(const Duration(seconds: 45));
      status = response.statusCode;
      decoded = jsonDecode(response.body);
    } catch (_) {
      throw const OnboardingException(
          'Could not reach ServicePay. Check your connection and try again.');
    }
    if (status >= 200 && status < 300 && decoded is Map && decoded['success'] == true) {
      return Map<String, dynamic>.from(decoded);
    }
    throw OnboardingException(decoded is Map && decoded['message'] != null
        ? decoded['message'].toString()
        : 'Something went wrong. Please try again.');
  }
}

class OnboardingException implements Exception {
  const OnboardingException(this.message);
  final String message;
  @override
  String toString() => message;
}
