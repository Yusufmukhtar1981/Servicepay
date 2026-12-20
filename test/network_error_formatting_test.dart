import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:servicepay_app/services/api_service.dart';

void main() {
  test('ApiService.formatNetworkError produces clear customer messages for DNS, TLS, timeout, and socket errors', () {
    expect(
      ApiService.formatNetworkError(TimeoutException('timed out')),
      contains('Connection timed out'),
    );
    expect(
      ApiService.formatNetworkError(
        http.ClientException("SocketException: Failed host lookup: 'api.servicepay.ng'"),
      ),
      contains('DNS error'),
    );
    expect(
      ApiService.formatNetworkError(
        Exception('HandshakeException: Connection terminated during handshake'),
      ),
      contains('secure connection'),
    );
    expect(
      ApiService.formatNetworkError(
        http.ClientException('Connection reset by peer'),
      ),
      contains('Unable to reach ServicePay'),
    );
    expect(
      ApiService.formatNetworkError(const FormatException('Unexpected character')),
      contains('unreadable response'),
    );
  });

  test('ApiService.secondaryReadTimeout allows at least 10 seconds for Nigerian mobile networks', () {
    expect(ApiService.secondaryReadTimeout.inSeconds, greaterThanOrEqualTo(10));
  });
}
