import 'package:flutter_test/flutter_test.dart';
import 'package:servicepay_app/secure_registration_screen.dart';

void main() {
  test('registration payload confirms the account passcode and transaction PIN without collecting KYC', () {
    final payload = buildRegistrationPayload(
      fullName: 'Ada Okafor',
      phone: '08012345678',
      email: 'ada@example.com',
      password: '001234',
      confirmPassword: '001234',
      state: 'Lagos',
      lga: 'Ikeja',
      transactionPin: '0420',
      confirmTransactionPin: '0420',
    );

    expect(payload['confirmPassword'], '001234');
    expect(payload['registrationMode'], 'PASSCODE_V2');
    expect(payload['transactionPin'], '0420');
    expect(payload['confirmTransactionPin'], '0420');
    for (final key in ['nin','bvn','dateOfBirth']) {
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
        transactionPin: '0420',
        confirmTransactionPin: '0420',
        referralCode: code,
      );
    }

    final applied = payloadFor('SP-AB12');
    final omitted = payloadFor('');

    expect(applied['referralCode'], 'SP-AB12');
    expect(omitted.containsKey('referralCode'), isFalse);
  });
}
