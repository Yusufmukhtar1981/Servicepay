import 'package:flutter_test/flutter_test.dart';
import 'package:servicepay_app/secure_registration_screen.dart';

void main() {
  test('registration payload confirms the account passcode without collecting KYC or PIN', () {
    final payload = buildRegistrationPayload(
      fullName: 'Ada Okafor',
      phone: '08012345678',
      email: 'ada@example.com',
      password: '001234',
      confirmPassword: '001234',
      state: 'Lagos',
      lga: 'Ikeja',
    );

    expect(payload['confirmPassword'], '001234');
    expect(payload['registrationMode'], 'PASSCODE_V1');
    for (final key in ['transactionPin','nin','bvn','dateOfBirth']) {
      expect(payload.containsKey(key), isFalse);
    }
  });

  test('registration payload includes only a non-empty validated code', () {
    Map<String, dynamic> payloadFor(String code) {
      return buildRegistrationPayload(
        fullName: 'Ada Okafor',
        phone: '08012345678',
        email: 'ada@example.com',
        password: '001234',
        confirmPassword: '001234',
        state: 'Lagos',
        lga: 'Ikeja',
        referralCode: code,
      );
    }

    final applied = payloadFor('SP-AB12');
    final omitted = payloadFor('');

    expect(applied['referralCode'], 'SP-AB12');
    expect(omitted.containsKey('referralCode'), isFalse);
  });
}
