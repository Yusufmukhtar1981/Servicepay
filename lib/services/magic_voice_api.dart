import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:http/http.dart' as http;

import '../magic/magic_voice_controller.dart';
import 'api_service.dart';
import 'session_store.dart';

/// One session owner for the entire lifetime of the voice panel, including
/// cached playback. Never rebind an old transcript/audio response to a new user.
class MagicVoiceApi implements MagicVoiceApiPort, MagicVoiceSessionGuard {
  MagicVoiceApi(
      {http.Client? client,
      Future<String?> Function()? readToken,
      this.baseUrl = ApiService.baseUrl})
      : _client = client,
        _readToken = readToken ?? SessionStore.readToken;
  final http.Client? _client;
  final Future<String?> Function() _readToken;
  final String baseUrl;
  String? _owner;

  @override
  Future<void> checkSession() async {
    final token = (await _readToken())
        ?.trim()
        .replaceFirst(RegExp(r'^Bearer\s+', caseSensitive: false), '');
    if (token == null || token.isEmpty || (_owner != null && token != _owner)) {
      throw const MagicVoiceSessionChanged();
    }
    _owner ??= token;
  }

  Future<http.Response> _post(
      String path, Object body, String contentType, String requestId) async {
    await checkSession();
    final token = _owner!;
    final client = _client ?? http.Client();
    try {
      final response = await client
          .post(Uri.parse('$baseUrl/magic/voice/$path'),
              headers: <String, String>{
                'Authorization': 'Bearer $token',
                'Content-Type': contentType,
                'X-Magic-Request-Id': requestId
              },
              body: body)
          .timeout(const Duration(seconds: 35));
      await checkSession();
      if (response.statusCode == 401) throw const MagicVoiceSessionChanged();
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw const FormatException(
            'Voice unavailable or daily budget reached');
      }
      return response;
    } finally {
      if (_client == null) client.close();
    }
  }

  @override
  Future<String> transcribe(
      Uint8List wav, String language, String requestId) async {
    final response = await _post(
        'transcribe?language=$language', wav, 'audio/wav', requestId);
    final Object? body = jsonDecode(response.body);
    if (body is! Map ||
        body['success'] != true ||
        body['text'] is! String ||
        (body['text'] as String).length > 2000) {
      throw const FormatException('Invalid transcript');
    }
    return body['text'] as String;
  }

  @override
  Future<Uint8List> synthesize(
      String text, String language, String requestId) async {
    final response = await _post(
        'speak',
        jsonEncode(<String, String>{
          'text': text,
          'language': language,
        }),
        'application/json',
        requestId);
    if (!(response.headers['content-type'] ?? '').startsWith('audio/') ||
        response.bodyBytes.length > 1024 * 1024 ||
        response.bodyBytes.length < 128) {
      throw const FormatException('Invalid spoken response');
    }
    return response.bodyBytes;
  }
}
