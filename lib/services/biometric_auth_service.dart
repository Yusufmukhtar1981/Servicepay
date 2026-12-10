import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:biometric_storage/biometric_storage.dart';
import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:http/http.dart' as http;
import 'package:local_auth/local_auth.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'session_store.dart';

class BiometricAuthResult {
  const BiometricAuthResult({
    required this.token,
    required this.user,
    this.refreshToken,
  });
  final String token;
  final Map<String, dynamic> user;
  final String? refreshToken;
}

enum BiometricAvailabilityCode {
  available,
  webUnsupported,
  noHardware,
  hardwareUnavailable,
  noBiometricEnrolled,
  noDeviceSecurity,
  lockedOut,
  permanentlyLockedOut,
  unknownError,
}

class BiometricCapabilityStatus {
  const BiometricCapabilityStatus({
    required this.code,
    required this.userMessage,
    this.hasHardware = false,
    this.hasEnrolledBiometrics = false,
    this.hasFingerprint = false,
    this.hasFace = false,
  });

  final BiometricAvailabilityCode code;
  final String userMessage;
  final bool hasHardware;
  final bool hasEnrolledBiometrics;
  final bool hasFingerprint;
  final bool hasFace;

  bool get isAvailable => code == BiometricAvailabilityCode.available;
  bool get isWebUnsupported => code == BiometricAvailabilityCode.webUnsupported;
  bool get isLockedOut =>
      code == BiometricAvailabilityCode.lockedOut ||
      code == BiometricAvailabilityCode.permanentlyLockedOut;
}

/// Small adapters keep native secure stores replaceable in unit tests.
abstract interface class BiometricKeyValueStore {
  Future<String?> read(String key);
  Future<void> write(String key, String value);
  Future<void> delete(String key);
}

class _SecureKeyValueStore implements BiometricKeyValueStore {
  _SecureKeyValueStore(this._storage);
  final FlutterSecureStorage _storage;
  @override
  Future<String?> read(String key) => _storage.read(key: key);
  @override
  Future<void> write(String key, String value) =>
      _storage.write(key: key, value: value);
  @override
  Future<void> delete(String key) => _storage.delete(key: key);
}

abstract interface class BiometricCredentialStore {
  Future<String?> read();
  Future<void> write(String credential);
  Future<void> delete();
}

typedef SessionTokenWriter = Future<void> Function(String token);

class BiometricPasswordRequired implements Exception {
  const BiometricPasswordRequired();
}

/// Authenticated symmetric envelope using a 256-bit wrapping key stored strictly
/// inside Android Keystore / iOS Keychain behind per-access biometric gating
/// (`authenticationValidityDurationSeconds: -1`).
///
/// Why: Each biometric ceremony (enrollment, login, or transaction grant)
/// requires EXACTLY ONE native biometric prompt to unlock the wrapping key.
/// Server-rotated credentials can then be re-encrypted with that unlocked key
/// before discarding it from memory, eliminating double Android prompts and
/// accidental credential wipes without weakening hardware biometric gating.
class _EnvelopeCipher {
  static List<int> _keystream(List<int> key, List<int> nonce, int length) {
    final List<int> out = <int>[];
    int counter = 0;
    while (out.length < length) {
      final Hmac hmac = Hmac(sha256, key);
      final List<int> block = hmac.convert(<int>[
        ...nonce,
        (counter >> 24) & 0xff,
        (counter >> 16) & 0xff,
        (counter >> 8) & 0xff,
        counter & 0xff,
      ]).bytes;
      out.addAll(block);
      counter++;
    }
    return out.sublist(0, length);
  }

  static String encrypt(String plaintext, List<int> key) {
    final Random rng = Random.secure();
    final List<int> nonce = List<int>.generate(16, (_) => rng.nextInt(256));
    final List<int> pt = utf8.encode(plaintext);
    final List<int> ks = _keystream(key, nonce, pt.length);
    final List<int> ct = List<int>.generate(pt.length, (i) => pt[i] ^ ks[i]);
    final List<int> tag =
        Hmac(sha256, key).convert(<int>[...nonce, ...ct]).bytes;
    return jsonEncode(<String, String>{
      'v': '1',
      'n': base64Url.encode(nonce),
      'c': base64Url.encode(ct),
      't': base64Url.encode(tag),
    });
  }

  static String? decrypt(String envelopeJson, List<int> key) {
    try {
      final dynamic parsed = jsonDecode(envelopeJson);
      if (parsed is! Map || parsed['v'] != '1') return null;
      final List<int> nonce = base64Url.decode(parsed['n'].toString());
      final List<int> ct = base64Url.decode(parsed['c'].toString());
      final List<int> tag = base64Url.decode(parsed['t'].toString());
      final List<int> expected =
          Hmac(sha256, key).convert(<int>[...nonce, ...ct]).bytes;
      if (tag.length != expected.length) return null;
      int diff = 0;
      for (int i = 0; i < tag.length; i++) {
        diff |= tag[i] ^ expected[i];
      }
      if (diff != 0) return null;
      final List<int> ks = _keystream(key, nonce, ct.length);
      final List<int> pt = List<int>.generate(ct.length, (i) => ct[i] ^ ks[i]);
      return utf8.decode(pt);
    } catch (_) {
      return null;
    }
  }
}

class _EnvelopeBiometricCredentialStore implements BiometricCredentialStore {
  _EnvelopeBiometricCredentialStore(this._kvStore);

  static const String _wrapKeyStorageName = 'servicepay_biometric_wrap_key';
  static const String _legacyCredentialStorageName =
      'servicepay_biometric_credential';
  static const String _wrappedCipherKey =
      'servicepay_biometric_wrapped_credential_v1';

  final BiometricKeyValueStore _kvStore;
  BiometricStorageFile? _wrapKeyFile;
  BiometricStorageFile? _legacyFile;
  List<int>? _activeWrapKey;

  Future<BiometricStorageFile> _getWrapKeyFile() async {
    return _wrapKeyFile ??= await BiometricStorage().getStorage(
      _wrapKeyStorageName,
      options: StorageFileInitOptions(
        authenticationRequired: true,
        authenticationValidityDurationSeconds: -1,
        androidBiometricOnly: true,
        darwinBiometricOnly: true,
      ),
      promptInfo: const PromptInfo(
        androidPromptInfo: AndroidPromptInfo(
          title: 'Verify your identity',
          subtitle: 'Use your fingerprint or face to continue',
          negativeButton: 'Cancel',
        ),
        iosPromptInfo: IosPromptInfo(accessTitle: 'Verify your identity'),
      ),
    );
  }

  Future<BiometricStorageFile> _getLegacyFile() async {
    return _legacyFile ??= await BiometricStorage().getStorage(
      _legacyCredentialStorageName,
      options: StorageFileInitOptions(
        authenticationRequired: true,
        authenticationValidityDurationSeconds: -1,
        androidBiometricOnly: true,
        darwinBiometricOnly: true,
      ),
      promptInfo: const PromptInfo(
        androidPromptInfo: AndroidPromptInfo(
          title: 'Verify your identity',
          negativeButton: 'Cancel',
        ),
        iosPromptInfo: IosPromptInfo(accessTitle: 'Verify your identity'),
      ),
    );
  }

  void clearSessionKey() {
    if (_activeWrapKey != null) {
      for (int i = 0; i < _activeWrapKey!.length; i++) {
        _activeWrapKey![i] = 0;
      }
      _activeWrapKey = null;
    }
  }

  @override
  Future<String?> read() async {
    final String? ciphertext = await _kvStore.read(_wrappedCipherKey);
    if (ciphertext != null && ciphertext.isNotEmpty) {
      // Single hardware-backed biometric prompt unlocks the wrapping key.
      final String? rawKey = await (await _getWrapKeyFile()).read();
      if (rawKey == null || rawKey.isEmpty) return null;
      final List<int> key = base64Url.decode(rawKey);
      final String? credential = _EnvelopeCipher.decrypt(ciphertext, key);
      if (credential == null || credential.isEmpty) return null;
      _activeWrapKey = key;
      return credential;
    }
    // Seamless backward compatibility for existing pre-envelope enrollments.
    final String? legacy = await (await _getLegacyFile()).read();
    return legacy;
  }

  @override
  Future<void> write(String credential) async {
    if (_activeWrapKey != null) {
      final String ciphertext =
          _EnvelopeCipher.encrypt(credential, _activeWrapKey!);
      await _kvStore.write(_wrappedCipherKey, ciphertext);
      return;
    }
    // Fresh enrollment: generate 256-bit wrapping key, store behind single
    // native biometric prompt, and keep in memory only for immediate rotation.
    final Random rng = Random.secure();
    final List<int> key = List<int>.generate(32, (_) => rng.nextInt(256));
    await (await _getWrapKeyFile()).write(base64Url.encode(key));
    final String ciphertext = _EnvelopeCipher.encrypt(credential, key);
    await _kvStore.write(_wrappedCipherKey, ciphertext);
    _activeWrapKey = key;
  }

  @override
  Future<void> delete() async {
    clearSessionKey();
    await _kvStore.delete(_wrappedCipherKey);
    try {
      await (await _getWrapKeyFile()).delete();
    } catch (_) {}
    try {
      await (await _getLegacyFile()).delete();
    } catch (_) {}
  }
}

class BiometricDeviceSettings {
  const BiometricDeviceSettings({
    required this.deviceId,
    required this.loginEnabled,
    required this.transactionEnabled,
  });
  final String? deviceId;
  final bool loginEnabled;
  final bool transactionEnabled;
}

/// Biometric credentials are opaque server credentials. The value is only
/// readable after a successful native biometric prompt backed by platform
/// Keystore / Keychain access control.
class BiometricAuthService {
  BiometricAuthService({
    LocalAuthentication? localAuthentication,
    FlutterSecureStorage? storage,
    http.Client? client,
    BiometricKeyValueStore? keyValueStore,
    BiometricCredentialStore? credentialStore,
    SessionTokenWriter? sessionTokenWriter,
    Future<CanAuthenticateResponse> Function()? storageCapabilityChecker,
    bool? isWebOverride,
  })  : _auth = localAuthentication ?? LocalAuthentication(),
        _client = client ?? http.Client(),
        _keyValueStore = keyValueStore ??
            _SecureKeyValueStore(
              storage ??
                  const FlutterSecureStorage(
                    aOptions: AndroidOptions(encryptedSharedPreferences: true),
                    iOptions: IOSOptions(
                      accessibility: KeychainAccessibility.first_unlock,
                    ),
                  ),
            ),
        _credentialStore = credentialStore,
        _sessionTokenWriter = sessionTokenWriter ?? SessionStore.writeToken,
        _storageCapabilityChecker = storageCapabilityChecker,
        _isWebOverride = isWebOverride;

  static const baseUrl = 'https://api.servicepay.ng/api';
  static const Duration requestTimeout = Duration(seconds: 25);
  static const _deviceKey = 'servicepay_biometric_device_id';
  static const _enrollmentMarker = 'servicepay_biometric_enrolled';

  final LocalAuthentication _auth;
  final http.Client _client;
  final BiometricKeyValueStore _keyValueStore;
  BiometricCredentialStore? _credentialStore;
  final SessionTokenWriter _sessionTokenWriter;
  final Future<CanAuthenticateResponse> Function()? _storageCapabilityChecker;
  final bool? _isWebOverride;

  String? _lastCredential;
  String? _lastErrorMessage;
  String? _lastErrorCode;

  String? get lastErrorMessage => _lastErrorMessage;
  String? get lastErrorCode => _lastErrorCode;

  bool get _isWeb => _isWebOverride ?? kIsWeb;

  void _setError(String code, String message) {
    _lastErrorCode = code;
    _lastErrorMessage = message;
  }

  void _clearError() {
    _lastErrorCode = null;
    _lastErrorMessage = null;
  }

  Future<BiometricCapabilityStatus> checkCapability() async {
    if (_isWeb) {
      return const BiometricCapabilityStatus(
        code: BiometricAvailabilityCode.webUnsupported,
        userMessage:
            'Biometric authentication is available in the ServicePay Android mobile app. Continue using your password and transaction PIN on the web.',
      );
    }

    try {
      final bool deviceSupported = await _auth.isDeviceSupported();
      final bool canCheck = await _auth.canCheckBiometrics;
      List<BiometricType> enrolledTypes = const <BiometricType>[];
      if (deviceSupported && canCheck) {
        try {
          enrolledTypes = await _auth
              .getAvailableBiometrics()
              .timeout(const Duration(seconds: 2));
        } catch (_) {}
      }

      final bool hasFingerprint =
          enrolledTypes.contains(BiometricType.fingerprint) ||
              enrolledTypes.contains(BiometricType.strong);
      final bool hasFace = enrolledTypes.contains(BiometricType.face);

      // Verify Android Keystore / BiometricStorage strong-biometric readiness
      // when using the real platform plugin (not overridden in unit tests).
      if (_credentialStore == null || _storageCapabilityChecker != null) {
        try {
          final CanAuthenticateResponse storageStatus =
              await (_storageCapabilityChecker?.call() ??
                      BiometricStorage().canAuthenticate())
                  .timeout(const Duration(seconds: 2));
          if (storageStatus == CanAuthenticateResponse.errorNoHardware ||
              storageStatus == CanAuthenticateResponse.unsupported) {
            return const BiometricCapabilityStatus(
              code: BiometricAvailabilityCode.noHardware,
              hasHardware: false,
              userMessage:
                  'This device does not have supported biometric hardware. Continue using your password and transaction PIN.',
            );
          }
          if (storageStatus == CanAuthenticateResponse.errorHwUnavailable) {
            return const BiometricCapabilityStatus(
              code: BiometricAvailabilityCode.hardwareUnavailable,
              hasHardware: true,
              userMessage:
                  'Biometric hardware is currently unavailable. Please try again shortly or use your password.',
            );
          }
          if (storageStatus == CanAuthenticateResponse.errorNoBiometricEnrolled) {
            return const BiometricCapabilityStatus(
              code: BiometricAvailabilityCode.noBiometricEnrolled,
              hasHardware: true,
              hasEnrolledBiometrics: false,
              userMessage:
                  'No fingerprint or strong face unlock is registered on this phone. Add a fingerprint in your Android Security settings first.',
            );
          }
          if (storageStatus == CanAuthenticateResponse.errorPasscodeNotSet) {
            return const BiometricCapabilityStatus(
              code: BiometricAvailabilityCode.noDeviceSecurity,
              hasHardware: true,
              hasEnrolledBiometrics: false,
              userMessage:
                  'Device screen lock security is not configured. Set a screen lock and fingerprint in your Android settings first.',
            );
          }
        } catch (_) {
          // Fall back to local_auth checks when plugin channel is unavailable in tests.
        }
      }

      if (!deviceSupported) {
        return const BiometricCapabilityStatus(
          code: BiometricAvailabilityCode.noHardware,
          hasHardware: false,
          userMessage:
              'This device does not support biometric authentication. Continue using your password and transaction PIN.',
        );
      }

      if (!canCheck) {
        return const BiometricCapabilityStatus(
          code: BiometricAvailabilityCode.noBiometricEnrolled,
          hasHardware: true,
          hasEnrolledBiometrics: false,
          userMessage:
              'No fingerprint or face unlock is enrolled on this device. Register one in your phone settings first.',
        );
      }

      return BiometricCapabilityStatus(
        code: BiometricAvailabilityCode.available,
        hasHardware: true,
        hasEnrolledBiometrics: true,
        hasFingerprint: hasFingerprint,
        hasFace: hasFace,
        userMessage: 'Biometric authentication is ready on this device.',
      );
    } on PlatformException catch (e) {
      final String code = e.code.toLowerCase();
      if (code.contains('permanentlylockedout')) {
        return const BiometricCapabilityStatus(
          code: BiometricAvailabilityCode.permanentlyLockedOut,
          hasHardware: true,
          userMessage:
              'Biometrics are locked on this device. Unlock your phone with your screen PIN/password first.',
        );
      }
      if (code.contains('lockedout')) {
        return const BiometricCapabilityStatus(
          code: BiometricAvailabilityCode.lockedOut,
          hasHardware: true,
          userMessage:
              'Too many failed attempts. Biometrics are temporarily locked—try again shortly or use your password/PIN.',
        );
      }
      if (code.contains('notenrolled')) {
        return const BiometricCapabilityStatus(
          code: BiometricAvailabilityCode.noBiometricEnrolled,
          hasHardware: true,
          userMessage:
              'No fingerprint or face unlock is enrolled on this device. Register one in your phone settings first.',
        );
      }
      if (code.contains('passcodenotset')) {
        return const BiometricCapabilityStatus(
          code: BiometricAvailabilityCode.noDeviceSecurity,
          hasHardware: true,
          userMessage:
              'Device screen lock is not configured. Set up screen security in your phone settings first.',
        );
      }
      return const BiometricCapabilityStatus(
        code: BiometricAvailabilityCode.unknownError,
        userMessage:
            'Unable to verify biometric support on this device. Continue using your password and transaction PIN.',
      );
    } catch (_) {
      return const BiometricCapabilityStatus(
        code: BiometricAvailabilityCode.unknownError,
        userMessage:
            'Unable to verify biometric support on this device. Continue using your password and transaction PIN.',
      );
    }
  }

  Future<bool> isSupported() async {
    final BiometricCapabilityStatus cap = await checkCapability();
    return cap.isAvailable;
  }

  static Future<bool> hasEnrollmentMarker() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      return prefs.getBool(_enrollmentMarker) == true;
    } catch (_) {
      return false;
    }
  }

  Future<bool> authenticate({String reason = 'Verify your identity'}) async {
    _clearError();
    final BiometricCapabilityStatus cap = await checkCapability();
    if (!cap.isAvailable) {
      _setError(cap.code.name, cap.userMessage);
      return false;
    }
    try {
      final bool ok = await _auth.authenticate(
        localizedReason: reason,
        options: const AuthenticationOptions(
          biometricOnly: true,
          stickyAuth: true,
          useErrorDialogs: true,
        ),
      );
      if (!ok) {
        _setError(
          'BIOMETRIC_CANCELLED',
          'Biometric verification was cancelled or did not match. Try again or use your password/PIN.',
        );
      }
      return ok;
    } on PlatformException catch (e) {
      _recordPlatformAuthError(e);
      return false;
    }
  }

  void _recordAuthException(AuthException e) {
    switch (e.code) {
      case AuthExceptionCode.userCanceled:
      case AuthExceptionCode.canceled:
        _setError(
          'BIOMETRIC_CANCELLED',
          'Biometric prompt was cancelled. Try again or use your password/PIN.',
        );
        break;
      case AuthExceptionCode.timeout:
        _setError(
          'BIOMETRIC_TIMEOUT',
          'Biometric verification timed out. Please try again.',
        );
        break;
      case AuthExceptionCode.linuxAppArmorDenied:
      case AuthExceptionCode.unknown:
        final String msg = e.message.toLowerCase();
        if (msg.contains('lock')) {
          _setError(
            'BIOMETRIC_LOCKED_OUT',
            'Biometrics are temporarily locked after too many attempts. Use your password/PIN or try again shortly.',
          );
        } else if (msg.contains('enroll') || msg.contains('no biometric')) {
          _setError(
            'NO_BIOMETRIC_ENROLLED',
            'No eligible fingerprint or strong face biometric is enrolled on this phone.',
          );
        } else {
          _setError(
            'BIOMETRIC_FAILED',
            'Biometric verification failed. Try again or use your password/PIN.',
          );
        }
        break;
    }
  }

  void _recordPlatformAuthError(PlatformException e) {
    final String code = e.code.toLowerCase();
    if (code.contains('lockedout')) {
      _setError(
        'BIOMETRIC_LOCKED_OUT',
        'Biometrics are temporarily locked after too many failed attempts. Use your password or PIN instead.',
      );
    } else if (code.contains('notenrolled')) {
      _setError(
        'NO_BIOMETRIC_ENROLLED',
        'No fingerprint or face unlock is enrolled in your device settings.',
      );
    } else if (code.contains('passcodenotset')) {
      _setError(
        'NO_DEVICE_SECURITY',
        'Set up a screen lock in your phone settings before enabling biometrics.',
      );
    } else {
      _setError(
        'BIOMETRIC_FAILED',
        'Biometric authentication could not be completed. Try again or use your password/PIN.',
      );
    }
  }

  Future<String?> deviceId() => _keyValueStore.read(_deviceKey);

  Future<BiometricCredentialStore> _store() async {
    return _credentialStore ??=
        _EnvelopeBiometricCredentialStore(_keyValueStore);
  }

  void clearTransientKey() => _finishEnvelopeOperation();

  void _finishEnvelopeOperation() {
    if (_credentialStore is _EnvelopeBiometricCredentialStore) {
      (_credentialStore! as _EnvelopeBiometricCredentialStore).clearSessionKey();
    }
  }

  /// Reading the opaque credential always invokes the native access-control
  /// prompt. It is never stored in plaintext.
  Future<String?> credentialAfterAuthentication() async {
    _clearError();
    try {
      final credential = await (await _store()).read();
      // The storage plugin returns null when the file is gone, including
      // after Android deletes it upon permanent key invalidation.
      if (credential == null) {
        _setError(
          'CREDENTIAL_MISSING',
          'Your saved biometric setup is no longer valid on this device. Sign in with your password and re-enable biometrics.',
        );
        await clearLocalEnrollment();
      }
      return credential;
    } on AuthException catch (e) {
      // Cancelling, switching apps, or a temporary OS lock is NOT opt-out.
      _recordAuthException(e);
      return null;
    } on PlatformException catch (e) {
      // Native errors can be transient; never infer key loss from one.
      _recordPlatformAuthError(e);
      return null;
    }
  }

  Future<void> rotateCredential(String credential) async {
    if (credential.trim().isEmpty) return;
    await (await _store()).write(credential);
  }

  Future<bool> isEnrolled() async => (await deviceId()) != null;

  Future<void> clearLocalEnrollment() async {
    _finishEnvelopeOperation();
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.remove(_enrollmentMarker);
    } catch (_) {
      // Tests and unsupported embedders may not register shared preferences.
    }
    await _keyValueStore.delete(_deviceKey);
    try {
      await (await _store()).delete();
    } catch (_) {
      // Invalidated keystore entries are already safely unusable.
    }
  }

  Future<BiometricAuthResult?> login() async {
    _clearError();
    try {
      final BiometricCapabilityStatus cap = await checkCapability();
      if (!cap.isAvailable) {
        _setError(cap.code.name, cap.userMessage);
        return null;
      }
      if (!await isEnrolled()) {
        _setError(
          'NOT_ENROLLED',
          'Biometric login is not set up on this device. Sign in with your password first.',
        );
        return null;
      }
      final id = await _keyValueStore.read(_deviceKey);
      final credential = await credentialAfterAuthentication();
      if (id == null || credential == null) return null;

      final response = await _client
          .post(
            Uri.parse('$baseUrl/auth/biometric/login'),
            headers: const {
              'Content-Type': 'application/json',
              'Accept': 'application/json',
            },
            body: jsonEncode({'deviceId': id, 'credential': credential}),
          )
          .timeout(requestTimeout);

      if (response.statusCode < 200 || response.statusCode >= 300) {
        String serverMsg =
            'Biometric sign-in failed. Please sign in with your password.';
        try {
          final dynamic decoded = jsonDecode(response.body);
          if (decoded is Map && decoded['message'] != null) {
            serverMsg = decoded['message'].toString();
          }
        } catch (_) {}
        if (response.statusCode == 401 || response.statusCode == 404) {
          _setError(
            'SESSION_EXPIRED',
            'Your biometric session has expired or been revoked. Sign in with your password to continue.',
          );
          await clearLocalEnrollment();
        } else {
          _setError('LOGIN_FAILED', serverMsg);
        }
        return null;
      }

      final body = jsonDecode(response.body) as Map<String, dynamic>;
      final nextCredential = body['credential']?.toString();
      if (nextCredential == null || nextCredential.isEmpty) {
        _setError(
          'INVALID_RESPONSE',
          'Biometric sign-in could not be verified. Please sign in with your password.',
        );
        await clearLocalEnrollment();
        return null;
      }
      try {
        await rotateCredential(nextCredential);
      } catch (_) {
        // The old credential has already been rotated by the server. Do not
        // retry it or publish a session whose replacement could not be saved.
        _setError(
          'ROTATION_FAILED',
          'Could not refresh secure biometric key. Sign in with your password and re-enable biometrics.',
        );
        await clearLocalEnrollment();
        return null;
      }
      final data =
          body['data'] is Map ? Map<String, dynamic>.from(body['data']) : body;
      final token = (body['token'] ?? body['accessToken'] ?? data['token'] ?? '')
          .toString();
      if (token.isEmpty) return null;
      final rawUser = data['user'] is Map ? data['user'] : body['user'];
      final user = rawUser is Map
          ? Map<String, dynamic>.from(rawUser)
          : <String, dynamic>{};
      if (user.isEmpty) return null;

      await _sessionTokenWriter(token);
      final refresh = body['refreshToken'] ?? data['refreshToken'];
      return BiometricAuthResult(
        token: token,
        user: user,
        refreshToken: refresh is String ? refresh : null,
      );
    } on TimeoutException {
      _setError(
        'TIMEOUT',
        'Biometric sign-in timed out. Check your internet connection and try again.',
      );
      return null;
    } catch (_) {
      _setError(
        'LOGIN_ERROR',
        'Unable to complete biometric sign-in. Try again or use your password.',
      );
      return null;
    } finally {
      _finishEnvelopeOperation();
    }
  }

  /// Enroll after password authentication. The password itself is never
  /// accepted by this service or persisted.
  Future<bool> enroll(String passwordJwt) async {
    _clearError();
    final BiometricCapabilityStatus cap = await checkCapability();
    if (!cap.isAvailable) {
      _setError(cap.code.name, cap.userMessage);
      return false;
    }
    final id = await _newDeviceId();
    http.Response response;
    try {
      response = await _client
          .post(
            Uri.parse('$baseUrl/auth/biometric/enroll'),
            headers: {
              'Authorization': 'Bearer $passwordJwt',
              'Content-Type': 'application/json',
            },
            body: jsonEncode({'deviceId': id}),
          )
          .timeout(requestTimeout);
    } on TimeoutException {
      _setError(
        'TIMEOUT',
        'Biometric setup timed out. Check your connection and try again.',
      );
      return false;
    }

    if (response.statusCode == 403) {
      final decoded = jsonDecode(response.body);
      if (decoded is Map && decoded['code'] == 'PASSWORD_REAUTH_REQUIRED') {
        _setError(
          'PASSWORD_REAUTH_REQUIRED',
          'For your security, sign in with your password again before enabling biometrics.',
        );
        throw const BiometricPasswordRequired();
      }
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      String msg = 'Biometric setup could not be started. Try again.';
      try {
        final decoded = jsonDecode(response.body);
        if (decoded is Map && decoded['message'] != null) {
          msg = decoded['message'].toString();
        }
      } catch (_) {}
      _setError('ENROLL_FAILED', msg);
      return false;
    }

    final body = jsonDecode(response.body) as Map<String, dynamic>;
    final credential = body['credential']?.toString();
    if (credential == null || credential.isEmpty) return false;
    final enrolledDeviceId = body['deviceId']?.toString();
    if (enrolledDeviceId == null || enrolledDeviceId.isEmpty) return false;
    try {
      // Single native enrollment prompt stores the Keystore-gated wrapping key
      // and writes the encrypted server credential.
      await rotateCredential(credential);
      _lastCredential = credential;
      await _keyValueStore.write(_deviceKey, enrolledDeviceId);
      final prefs = await SharedPreferences.getInstance();
      await prefs.setBool(_enrollmentMarker, true);
      return true;
    } on AuthException catch (e) {
      _recordAuthException(e);
      await _revokeServerDevice(passwordJwt, enrolledDeviceId);
      await clearLocalEnrollment();
      return false;
    } on PlatformException catch (e) {
      _recordPlatformAuthError(e);
      await _revokeServerDevice(passwordJwt, enrolledDeviceId);
      await clearLocalEnrollment();
      return false;
    } catch (_) {
      _setError(
        'ENROLL_STORAGE_ERROR',
        'Could not save biometric credentials securely on this phone.',
      );
      await _revokeServerDevice(passwordJwt, enrolledDeviceId);
      await clearLocalEnrollment();
      return false;
    }
  }

  Future<String> _newDeviceId() async {
    final random = Random.secure();
    return base64Url.encode(List<int>.generate(24, (_) => random.nextInt(256)));
  }

  Future<bool> revoke(String token) async {
    _clearError();
    try {
      final id = await _keyValueStore.read(_deviceKey);
      if (id != null) {
        final response = await _client
            .post(
              Uri.parse('$baseUrl/auth/biometric/logout'),
              headers: {
                'Authorization': 'Bearer $token',
                'Content-Type': 'application/json',
              },
              body: jsonEncode({'deviceId': id}),
            )
            .timeout(requestTimeout);
        if (response.statusCode < 200 || response.statusCode >= 300) {
          _setError('REVOKE_FAILED', 'Unable to disable biometrics right now.');
          return false;
        }
      }
      await clearLocalEnrollment();
      return true;
    } on TimeoutException {
      _setError('TIMEOUT', 'Request timed out. Please try again.');
      return false;
    }
  }

  Future<BiometricDeviceSettings?> settings(String token) async {
    final id = await deviceId();
    if (id == null || id.isEmpty) return null;
    try {
      final response = await _client
          .get(
            Uri.parse(
              '$baseUrl/auth/biometric/devices/current?deviceId=${Uri.encodeQueryComponent(id)}',
            ),
            headers: {
              'Authorization': 'Bearer $token',
              'Accept': 'application/json',
            },
          )
          .timeout(requestTimeout);
      if (response.statusCode == 404) {
        await clearLocalEnrollment();
        return null;
      }
      if (response.statusCode < 200 || response.statusCode >= 300) return null;
      final raw = jsonDecode(response.body);
      final envelope = Map<String, dynamic>.from(raw as Map);
      final data = envelope['device'] is Map
          ? Map<String, dynamic>.from(envelope['device'])
          : envelope['data'] is Map
              ? Map<String, dynamic>.from(envelope['data'])
              : envelope;
      return BiometricDeviceSettings(
        deviceId: data['deviceId']?.toString(),
        loginEnabled: data['loginEnabled'] == true,
        transactionEnabled: data['transactionEnabled'] == true,
      );
    } catch (_) {
      return null;
    }
  }

  Future<bool> updateSettings(
    String token, {
    required bool loginEnabled,
    required bool transactionEnabled,
  }) async {
    _clearError();
    try {
      final id = await deviceId();
      if (id == null || id.isEmpty) return false;
      String? credential;
      if (loginEnabled || transactionEnabled) {
        credential = _lastCredential ?? await credentialAfterAuthentication();
        if (credential == null || credential.isEmpty) return false;
      }
      final response = await _client
          .patch(
            Uri.parse('$baseUrl/auth/biometric/devices/${Uri.encodeComponent(id)}'),
            headers: {
              'Authorization': 'Bearer $token',
              'Content-Type': 'application/json',
              'Accept': 'application/json',
            },
            body: jsonEncode({
              'loginEnabled': loginEnabled,
              'transactionEnabled': transactionEnabled,
              if (credential != null) 'credential': credential,
            }),
          )
          .timeout(requestTimeout);
      _lastCredential = null;
      if (response.statusCode >= 200 && response.statusCode < 300) {
        Map<String, dynamic> envelope = <String, dynamic>{};
        try {
          final raw = jsonDecode(response.body);
          if (raw is Map) envelope = Map<String, dynamic>.from(raw);
        } catch (_) {}
        final rotated = envelope['credential']?.toString() ??
            (envelope['data'] is Map
                ? (envelope['data'] as Map)['credential']?.toString()
                : null);
        if (rotated != null && rotated.isNotEmpty) {
          try {
            await rotateCredential(rotated);
          } catch (_) {
            await _revokeServerDevice(token, id);
            await clearLocalEnrollment();
            _setError(
              'ROTATION_FAILED',
              'Could not update secure biometric key. Please re-enable biometrics.',
            );
            return false;
          }
        }
      }
      if (response.statusCode == 404) {
        await clearLocalEnrollment();
      }
      return response.statusCode >= 200 && response.statusCode < 300;
    } on TimeoutException {
      _setError('TIMEOUT', 'Saving biometric settings timed out. Try again.');
      return false;
    } finally {
      _finishEnvelopeOperation();
    }
  }

  Future<void> _revokeServerDevice(String token, String id) async {
    try {
      await _client
          .post(
            Uri.parse('$baseUrl/auth/biometric/logout'),
            headers: {
              'Authorization': 'Bearer $token',
              'Content-Type': 'application/json',
            },
            body: jsonEncode({'deviceId': id}),
          )
          .timeout(const Duration(seconds: 10));
    } catch (_) {
      // Enrollment failure must never leave local credentials enabled.
    }
  }
}
