import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:servicepay_app/referral_attribution_service.dart';
import 'package:servicepay_app/secure_registration_screen.dart';
import 'package:servicepay_app/servicepay_theme.dart';
import 'package:servicepay_app/login_screen.dart';
import 'package:servicepay_app/widgets/registration_details_fields.dart';
import 'package:shared_preferences/shared_preferences.dart';

const orderedKeys = [
  'reg-fullName',
  'reg-phone',
  'reg-email',
  'reg-state',
  'reg-lga',
  'reg-password',
  'reg-confirmPassword',
  'reg-pin',
  'reg-confirmPin'
];
Finder field(String k) => find.byWidgetPredicate((w) {
      final key = w.key;
      return key is ValueKey<String> &&
          (key.value == k ||
              (k == 'reg-lga' && key.value.startsWith('reg-lga-')));
    });
void main() {
  late List<http.Request> requests;
  Future<void> pump(WidgetTester t, {Size size = const Size(800, 2600)}) async {
    SharedPreferences.setMockInitialValues({});
    t.view.physicalSize = size;
    t.view.devicePixelRatio = 1;
    addTearDown(t.view.reset);
    requests = [];
    final client = MockClient((req) async {
      requests.add(req);
      return http.Response(
          jsonEncode({'success': req.url.path.endsWith('/auth/register')}),
          req.url.path.endsWith('/auth/register') ? 201 : 404);
    });
    await t.pumpWidget(MaterialApp(
        theme: ServicePayTheme.customer(),
        home: SecureRegistrationScreen(
            client: client,
            referralService: ReferralAttributionService(client: client))));
    await t.pumpAndSettle();
  }

  Future<void> choose(WidgetTester t, String key, String value) async {
    await t.ensureVisible(field(key));
    await t.tap(field(key));
    await t.pumpAndSettle();
    await t.tap(find.text(value).last);
    await t.pumpAndSettle();
  }

  Future<void> valid(WidgetTester t) async {
    for (final pair in {
      'reg-fullName': 'Ada Okafor',
      'reg-phone': '+234 803 123 4567',
      'reg-email': 'Ada@Example.com',
      'reg-password': '001234',
      'reg-confirmPassword': '001234',
      'reg-pin': '0420',
      'reg-confirmPin': '0420',
    }.entries) {
      await t.ensureVisible(field(pair.key));
      await t.enterText(field(pair.key), pair.value);
    }
    await choose(t, 'reg-state', 'Lagos');
    await choose(t, 'reg-lga', 'Ikeja');
    await t.ensureVisible(find.byKey(const Key('reg-terms')));
    await t.tap(find.byKey(const Key('reg-terms')));
    await t.pumpAndSettle();
  }

  Future<void> submit(WidgetTester t) async {
    FocusManager.instance.primaryFocus?.unfocus();
    await t.ensureVisible(find.byKey(const Key('reg-submit')));
    await t.tap(find.byKey(const Key('reg-submit')));
    for (var n = 0; n < 8; n++) {
      await t.pump(const Duration(milliseconds: 100));
    }
  }

  testWidgets('exactly nine inputs retain the requested order and branding',
      (t) async {
    await pump(t);
    double y = -1;
    for (final k in orderedKeys) {
      expect(field(k), findsOneWidget);
      expect(t.getTopLeft(field(k)).dy, greaterThan(y));
      y = t.getTopLeft(field(k)).dy;
    }
    expect(find.byType(TextFormField), findsNWidgets(7));
    for (final k in [
      'reg-dob',
      'reg-identity',
      'reg-address',
      'reg-gender',
      'reg-kyc',
      'reg-referral'
    ]) {
      expect(field(k), findsNothing);
    }
    expect(find.text('Create a 6-digit passcode to secure your account.'),
        findsOneWidget);
    expect(find.textContaining('uppercase'), findsNothing);
    expect(find.byType(PageView), findsNothing);
  });
  testWidgets(
      'passcodes and PINs have numeric keyboards, hidden text and working toggles',
      (t) async {
    await pump(t);
    for (final k in ['password', 'confirmPassword', 'pin', 'confirmPin']) {
      EditableText edit() => t.widget<EditableText>(find.descendant(
          of: field('reg-$k'), matching: find.byType(EditableText)));
      expect(edit().obscureText, isTrue);
      expect(edit().keyboardType, TextInputType.number);
      expect(edit().enableSuggestions, isFalse);
      expect(edit().autocorrect, isFalse);
      await t.tap(find.byKey(Key('toggle-$k')));
      await t.pump();
      expect(edit().obscureText, isFalse);
      await t.tap(find.byKey(Key('toggle-$k')));
      await t.pump();
      expect(edit().obscureText, isTrue);
    }
  });
  for (final value in ['', '12345', '1234567', 'abcdef', '12a456', '１２３４５６']) {
    test('strict passcode rejects ${value.length}-character invalid fixture',
        () {
      expect(RegistrationValidators.passcode(value), isNotNull);
    });
  }
  test('six digits including leading zeros are accepted', () {
    expect(RegistrationValidators.passcode('001234'), isNull);
  });
  testWidgets('changing state clears stale LGA', (t) async {
    await pump(t);
    await submit(t);
    expect(find.text('Select your state.'), findsOneWidget);
    await choose(t, 'reg-state', 'Lagos');
    expect(find.text('Select your state.'), findsNothing);
    await choose(t, 'reg-lga', 'Ikeja');
    expect(find.text('Select your LGA.'), findsNothing);
    await choose(t, 'reg-state', 'FCT');
    expect(find.text('Ikeja'), findsNothing);
  });
  for (final pair in {
    'reg-password': '12345',
    'reg-confirmPassword': '1234567',
    'reg-email': 'not-email',
    'reg-phone': '08012',
  }.entries) {
    testWidgets('phone-height submit cannot bypass offscreen ${pair.key}',
        (t) async {
      await pump(t);
      await valid(t);
      await t.enterText(field(pair.key), pair.value);
      t.view.physicalSize = const Size(390, 844);
      await t.pumpAndSettle();
      await submit(t);
      expect(requests.where((r) => r.url.path.endsWith('/auth/register')),
          isEmpty);
      expect(
          find.text('Please correct the highlighted fields.'), findsOneWidget);
      expect(t.takeException(), isNull);
    });
  }
  testWidgets(
      'submit preserves zeros, normalizes contacts, sends the PIN and no KYC',
      (t) async {
    await pump(t);
    await valid(t);
    await submit(t);
    final body = jsonDecode(requests
        .singleWhere((r) => r.url.path.endsWith('/auth/register'))
        .body) as Map;
    expect(body['password'], '001234');
    expect(body['confirmPassword'], '001234');
    expect(body['registrationMode'], 'PASSCODE_V2');
    expect(body['transactionPin'], '0420');
    expect(body['confirmTransactionPin'], '0420');
    expect(body['phone'], '08031234567');
    expect(body['email'], 'ada@example.com');
    expect(body['state'], 'Lagos');
    expect(body['lga'], 'Ikeja');
    for (final key in [
      'nin',
      'bvn',
      'dateOfBirth',
      'identityType',
      'kycConsent'
    ]) {
      expect(body.containsKey(key), isFalse);
    }
    expect(find.text('Account Created'), findsOneWidget);
    final state = t.state(find.byType(SecureRegistrationScreen)) as dynamic;
    expect(state.passwordController.text, isEmpty);
    expect(state.confirmPasswordController.text, isEmpty);
    expect(state.pinController.text, isEmpty);
    expect(state.confirmPinController.text, isEmpty);
    await t.tap(find.text('Continue'));
    await t.pump();
    await t.pump(const Duration(milliseconds: 400));
    await t.pump(const Duration(milliseconds: 400));
    expect(find.byType(LoginScreen), findsOneWidget);
  });
  testWidgets('invalid or mismatched transaction PINs never reach the server',
      (t) async {
    await pump(t);
    await valid(t);
    await t.enterText(field('reg-pin'), '12a');
    await t.enterText(field('reg-confirmPin'), '1234');
    await submit(t);
    expect(find.text('Enter exactly 4 digits for your Transaction PIN.'),
        findsOneWidget);
    expect(find.text('Transaction PINs do not match.'), findsOneWidget);
    expect(requests.where((r) => r.url.path.endsWith('/auth/register')), isEmpty);
  });
  testWidgets('terms still require customer consent', (t) async {
    await pump(t);
    await valid(t);
    await t.tap(find.byKey(const Key('reg-terms')));
    await submit(t);
    expect(
        requests.where((r) => r.url.path.endsWith('/auth/register')), isEmpty);
    expect(find.text('Please accept the Terms and Privacy Policy.'),
        findsOneWidget);
  });
  test('Nigerian phone formats still normalize', () {
    expect(normalizeNigerianPhone('08031234567'), '08031234567');
    expect(normalizeNigerianPhone('2348031234567'), '08031234567');
    expect(normalizeNigerianPhone('+2348031234567'), '08031234567');
  });
}
