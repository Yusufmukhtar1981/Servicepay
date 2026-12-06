import 'dart:convert';
import 'dart:typed_data';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:servicepay_app/services/magic_voice_api.dart';
import 'package:servicepay_app/magic/magic_voice_controller.dart';

void main() {
  test(
      'voice uses SessionStore-style bearer auth and sends one bounded complete clip',
      () async {
    var requests = 0;
    final api = MagicVoiceApi(
        readToken: () async => 'customer-a',
        client: MockClient((r) async {
          requests++;
          expect(r.url.path, endsWith('/magic/voice/transcribe'));
          expect(r.headers['Authorization'], 'Bearer customer-a');
          expect(r.headers['Content-Type'], 'audio/wav');
          expect(r.headers['X-Magic-Request-Id'], 'request-reference-1234');
          return http.Response(
              jsonEncode({'success': true, 'text': 'Ina son MTN data'}), 200);
        }));
    expect(
        await api.transcribe(Uint8List(3200), 'auto', 'request-reference-1234'),
        'Ina son MTN data');
    expect(requests, 1);
  });
  test('logout/account change rejects a captured clip before any request',
      () async {
    var token = 'customer-a', requests = 0;
    final api = MagicVoiceApi(
        readToken: () async => token,
        client: MockClient((_) async {
          requests++;
          return http.Response('', 200);
        }));
    await api.checkSession();
    token = 'customer-b';
    await expectLater(
        api.transcribe(Uint8List(3200), 'en', 'reference-12345678'),
        throwsA(isA<MagicVoiceSessionChanged>()));
    expect(requests, 0);
  });
  test(
      'late transcript from an old session is never returned to a new customer',
      () async {
    var token = 'customer-a', requests = 0;
    final api = MagicVoiceApi(
        readToken: () async => token,
        client: MockClient((_) async {
          requests++;
          token = 'customer-b';
          return http.Response(
              jsonEncode({'success': true, 'text': 'private old transcript'}),
              200);
        }));
    await expectLater(
        api.transcribe(Uint8List(3200), 'ha', 'reference-12345678'),
        throwsA(isA<MagicVoiceSessionChanged>()));
    expect(requests, 1);
  });
  test(
      'failed requests never automatically retry and never return malformed audio',
      () async {
    var requests = 0;
    final api = MagicVoiceApi(
        readToken: () async => 'customer',
        client: MockClient((_) async {
          requests++;
          return http.Response('upstream', 503);
        }));
    await expectLater(
        api.synthesize('Which network?', 'en', 'reference-12345678'),
        throwsA(isA<FormatException>()));
    expect(requests, 1);
  });
}
