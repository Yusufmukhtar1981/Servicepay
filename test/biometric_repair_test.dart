import 'dart:async';
import 'dart:convert';

import 'package:biometric_storage/biometric_storage.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:local_auth/local_auth.dart';
import 'package:local_auth_platform_interface/types/auth_messages.dart';
import 'package:servicepay_app/services/biometric_auth_service.dart';
import 'package:servicepay_app/services/transaction_authorization_service.dart';
import 'package:shared_preferences/shared_preferences.dart';

class _TestLocalAuth extends LocalAuthentication {
  _TestLocalAuth({
    this.deviceSupported = true,
    this.canCheck = true,
    this.types = const <BiometricType>[BiometricType.fingerprint],
    this.error,
  });

  final bool deviceSupported;
  final bool canCheck;
  final List<BiometricType> types;
  final Object? error;

  @override
  Future<bool> isDeviceSupported() async {
    if (error != null) throw error!;
    return deviceSupported;
  }

  @override
  Future<bool> get canCheckBiometrics async => canCheck;

  @override
  Future<List<BiometricType>> getAvailableBiometrics() async => types;

  @override
  Future<bool> authenticate({
    required String localizedReason,
    Iterable<AuthMessages> authMessages = const <AuthMessages>[],
    AuthenticationOptions options = const AuthenticationOptions(),
  }) async =>
      true;
}

class _MemoryKvStore implements BiometricKeyValueStore {
  final Map<String, String> map = <String, String>{};
  @override
  Future<String?> read(String key) async => map[key];
  @override
  Future<void> write(String key, String value) async => map[key] = value;
  @override
  Future<void> delete(String key) async => map.remove(key);
}

class _MemoryCredStore implements BiometricCredentialStore {
  _MemoryCredStore([this.value]);
  String? value;
  Object? readError;
  int readCalls = 0;
  int writeCalls = 0;

  @override
  Future<String?> read() async {
    readCalls++;
    if (readError != null) throw readError!;
    return value;
  }

  @override
  Future<void> write(String credential) async {
    writeCalls++;
    value = credential;
  }

  @override
  Future<void> delete() async => value = null;
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    TransactionAuthorizationService.setTransactionBiometricsEnabled(false);
  });

  test('checkCapability accurately separates web, no hardware, no enrolled fingerprint, no screen lock, and lockout', () async {
    // Web browser unsupported
    final webSvc = BiometricAuthService(isWebOverride: true);
    final webCap = await webSvc.checkCapability();
    expect(webCap.isWebUnsupported, isTrue);
    expect(webCap.isAvailable, isFalse);

    // No hardware
    final noHwSvc = BiometricAuthService(
      isWebOverride: false,
      localAuthentication: _TestLocalAuth(deviceSupported: false, canCheck: false),
      storageCapabilityChecker: () async => CanAuthenticateResponse.errorNoHardware,
    );
    final noHwCap = await noHwSvc.checkCapability();
    expect(noHwCap.code, BiometricAvailabilityCode.noHardware);
    expect(noHwCap.hasHardware, isFalse);

    // Hardware present but no fingerprint enrolled
    final noFpSvc = BiometricAuthService(
      isWebOverride: false,
      localAuthentication: _TestLocalAuth(deviceSupported: true, canCheck: true, types: const []),
      storageCapabilityChecker: () async => CanAuthenticateResponse.errorNoBiometricEnrolled,
    );
    final noFpCap = await noFpSvc.checkCapability();
    expect(noFpCap.code, BiometricAvailabilityCode.noBiometricEnrolled);
    expect(noFpCap.hasHardware, isTrue);
    expect(noFpCap.hasEnrolledBiometrics, isFalse);

    // No device screen lock configured
    final noLockSvc = BiometricAuthService(
      isWebOverride: false,
      localAuthentication: _TestLocalAuth(),
      storageCapabilityChecker: () async => CanAuthenticateResponse.errorPasscodeNotSet,
    );
    expect((await noLockSvc.checkCapability()).code, BiometricAvailabilityCode.noDeviceSecurity);

    // Locked out
    final lockedSvc = BiometricAuthService(
      isWebOverride: false,
      localAuthentication: _TestLocalAuth(error: PlatformException(code: 'LockedOut')),
      credentialStore: _MemoryCredStore(),
    );
    final lockedCap = await lockedSvc.checkCapability();
    expect(lockedCap.isLockedOut, isTrue);

    // Supported with fingerprint + face
    final okSvc = BiometricAuthService(
      isWebOverride: false,
      localAuthentication: _TestLocalAuth(
        types: const <BiometricType>[BiometricType.fingerprint, BiometricType.face],
      ),
      storageCapabilityChecker: () async => CanAuthenticateResponse.success,
    );
    final okCap = await okSvc.checkCapability();
    expect(okCap.isAvailable, isTrue);
    expect(okCap.hasFingerprint, isTrue);
    expect(okCap.hasFace, isTrue);
  });

  test('cancelled biometric login never logs in and preserves local enrollment', () async {
    final kv = _MemoryKvStore()..map['servicepay_biometric_device_id'] = 'dev-1';
    final creds = _MemoryCredStore('cred-1')
      ..readError = AuthException(AuthExceptionCode.userCanceled, 'User cancelled');
    final tokens = <String>[];

    final svc = BiometricAuthService(
      isWebOverride: false,
      localAuthentication: _TestLocalAuth(),
      keyValueStore: kv,
      credentialStore: creds,
      sessionTokenWriter: (t) async => tokens.add(t),
    );

    final res = await svc.login();
    expect(res, isNull);
    expect(tokens, isEmpty);
    expect(svc.lastErrorCode, 'BIOMETRIC_CANCELLED');
    // Enrollment MUST NOT be wiped on cancellation
    expect(await svc.isEnrolled(), isTrue);
    expect(creds.value, 'cred-1');
  });

  test('expired/revoked biometric session returns null and clears local enrollment', () async {
    final kv = _MemoryKvStore()..map['servicepay_biometric_device_id'] = 'dev-1';
    final creds = _MemoryCredStore('cred-1');
    final client = MockClient((_) async => http.Response(
          jsonEncode(<String, Object?>{'success': false, 'message': 'Expired'}),
          401,
        ));

    final svc = BiometricAuthService(
      isWebOverride: false,
      localAuthentication: _TestLocalAuth(),
      keyValueStore: kv,
      credentialStore: creds,
      client: client,
    );

    final res = await svc.login();
    expect(res, isNull);
    expect(svc.lastErrorCode, 'SESSION_EXPIRED');
    expect(await svc.isEnrolled(), isFalse);
  });

  test('transaction biometric authorization succeeds, rotates credential, and blocks concurrent duplicates', () async {
    final kv = _MemoryKvStore()..map['servicepay_biometric_device_id'] = 'dev-tx';
    final creds = _MemoryCredStore('cred-old');
    final completer = Completer<http.Response>();
    int grantCalls = 0;

    final client = MockClient((http.Request req) async {
      if (req.url.path.endsWith('/devices/current')) {
        return http.Response(
          jsonEncode(<String, Object?>{
            'device': <String, Object?>{
              'deviceId': 'dev-tx',
              'loginEnabled': true,
              'transactionEnabled': true,
            },
          }),
          200,
        );
      }
      if (req.url.path.endsWith('/grant')) {
        grantCalls++;
        return completer.future;
      }
      return http.Response('{}', 404);
    });

    final bio = BiometricAuthService(
      isWebOverride: false,
      localAuthentication: _TestLocalAuth(),
      keyValueStore: kv,
      credentialStore: creds,
      client: client,
    );
    final txAuth = TransactionAuthorizationService(biometrics: bio, client: client);
    TransactionAuthorizationService.setTransactionBiometricsEnabled(true);

    final firstFuture = txAuth.authorizeTransaction(
      token: 'jwt-1',
      operation: TransactionAuthorizationService.transfer,
      requestBody: <String, dynamic>{'amount': 5000},
      idempotencyKey: 'idem-tx-1',
    );
    // Immediate duplicate call while first is in flight must be rejected cleanly
    final secondResult = await txAuth.authorizeTransaction(
      token: 'jwt-1',
      operation: TransactionAuthorizationService.transfer,
      requestBody: <String, dynamic>{'amount': 5000},
      idempotencyKey: 'idem-tx-1',
    );
    expect(secondResult, isNull);

    completer.complete(
      http.Response(
        jsonEncode(<String, Object?>{
          'biometricGrant': 'grant-xyz',
          'credential': 'cred-rotated',
        }),
        200,
      ),
    );
    final firstResult = await firstFuture;
    expect(firstResult, 'grant-xyz');
    expect(grantCalls, 1);
    expect(creds.value, 'cred-rotated');
  });
}
