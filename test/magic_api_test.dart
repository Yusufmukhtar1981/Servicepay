import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:servicepay_app/services/magic_api.dart';

void main() {
  test('services: authenticated GET, explicit availability only', () async {
    late http.Request seen;
    final api = MagicApi(
      baseUrl: 'https://x.test/api',
      readToken: () async => 'Bearer tok',
      client: MockClient((r) async {
        seen = r;
        return http.Response(
            jsonEncode({
              'success': true,
              'services': [
                {'id': 'data', 'title': 'Data', 'featureKey': 'DATA', 'available': true},
                {'id': 'cable', 'title': 'Cable', 'available': 'true'},
                {'id': '', 'title': 'Bad'},
              ],
              'ai': {'enabled': true},
            }),
            200);
      }),
    );
    final c = await api.services();
    expect(seen.url.toString(), 'https://x.test/api/magic/services');
    expect(seen.headers['Authorization'], 'Bearer tok');
    expect(c.services.length, 2);
    expect(c.byId('cable')!.available, isFalse);
    expect(c.aiEnabled, isTrue);
  });

  test('services fail closed on error or malformed body', () async {
    for (final res in [
      http.Response('oops', 500),
      http.Response('{"success":true}', 200),
      http.Response('not json', 200),
    ]) {
      final api = MagicApi(
          readToken: () async => 't', client: MockClient((_) async => res));
      await expectLater(api.services(), throwsA(isA<MagicApiException>()));
    }
  });

  test('session change during request is rejected', () async {
    var token = 'a';
    final api = MagicApi(
      readToken: () async => token,
      client: MockClient((_) async {
        token = 'b';
        return http.Response('{"success":true,"services":[]}', 200);
      }),
    );
    await expectLater(
        api.services(),
        throwsA(isA<MagicApiException>()
            .having((e) => e.sessionChanged, 'sessionChanged', isTrue)));
  });

  test('no token: no request is sent', () async {
    var calls = 0;
    final api = MagicApi(
        readToken: () async => null,
        client: MockClient((_) async {
          calls++;
          return http.Response('{}', 200);
        }));
    await expectLater(api.services(), throwsA(isA<MagicApiException>()));
    expect(calls, 0);
  });

  test('interpret bounds input and filters slots', () async {
    late Map body;
    final api = MagicApi(
      readToken: () async => 't',
      client: MockClient((r) async {
        body = jsonDecode(r.body) as Map;
        return http.Response(
            jsonEncode({
              'success': true,
              'interpretation': {
                'serviceId': 'data',
                'slots': {'phone': '08012345678', 'transactionPin': '1234'},
                'language': 'ha',
              },
              'aiUsed': false,
            }),
            200);
      }),
    );
    final i = await api.interpret(
        message: 'sayi data', language: 'xx', slots: {'phone': '1', 'pin': '9'});
    expect(body['language'], 'auto');
    expect((body['context'] as Map)['slots'], {'phone': '1'});
    expect(i.slots, {'phone': '08012345678'});
    expect(i.language, 'ha');
    await expectLater(api.interpret(message: 'x' * 2001),
        throwsA(isA<MagicApiException>()));
  });
}
