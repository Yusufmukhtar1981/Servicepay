import 'package:flutter_test/flutter_test.dart';
import 'package:servicepay_app/magic/magic_intent.dart';

void main() {
  group('Magic routes intentions only', () {
    final examples = <String, MagicIntent>{
      'Buy airtime': MagicIntent.airtime,
      'Buy data for 08012345678': MagicIntent.data,
      'Pay electricity bill': MagicIntent.electricity,
      'Pay cable subscription': MagicIntent.cable,
      'Check wallet balance': MagicIntent.wallet,
      'Check transaction status': MagicIntent.history,
      'Sayi katin waya': MagicIntent.airtime,
      'Biyan wutar lantarki': MagicIntent.electricity,
      'Duba walat': MagicIntent.wallet,
      'Tarihin ciniki': MagicIntent.history,
    };
    for (final item in examples.entries) {
      test(item.key, () => expect(MagicParser.parse(item.key), item.value));
    }
    for (final value in [
      '',
      'buy database',
      'fundamental',
      'balance data',
      'buy airtime and data',
      "don't buy data",
      'cancel airtime',
      'kada sayi data',
      'send money',
      '08012345678',
      'hello there',
    ]) {
      test('manual choice for "$value"', () {
        expect(MagicParser.parse(value), MagicIntent.unknown);
      });
    }
    test('bounded input', () {
      expect(MagicParser.parse('data ${'x' * 2000}'), MagicIntent.unknown);
    });
    test('every service has bilingual labels', () {
      for (final intent in MagicIntent.values) {
        expect(intent.title(false), isNotEmpty);
        expect(intent.title(true), isNotEmpty);
      }
    });
  });
  group('Bill suggestions never invent details', () {
    test('labelled numbers preserve zeroes', () {
      final bill = MagicBill.parse(
          'Meter number: 00123456789\nAmount Due: NGN 5,000.50');
      expect(bill.accountNumber, '00123456789');
      expect(bill.amount, '5000.50');
    });
    test('ambiguous accounts and amounts remain empty', () {
      final bill = MagicBill.parse(
          'Meter: 00123456789\nAccount: 9876543210\nAmount: 100\nTotal: 200');
      expect(bill.accountNumber, isEmpty);
      expect(bill.amount, isEmpty);
    });
    test('unlabelled number, date and OCR letters are not invented', () {
      final bill = MagicBill.parse(
          '2026-12-05\n08012345678\nMeter: OO123456789\nAmount: five thousand');
      expect(bill.accountNumber, isEmpty);
      expect(bill.amount, isEmpty);
    });
    test('repeated identical value is not conflicting', () {
      final bill = MagicBill.parse('Meter: 00123456789\nMeter: 00123456789');
      expect(bill.accountNumber, '00123456789');
    });
    test('missing, zero, negative or implausible amount is not supplied', () {
      for (final input in [
        'Amount: 0',
        'Amount: -10',
        'Total: 9999999999',
        'A bill'
      ]) {
        expect(MagicBill.parse(input).amount, isEmpty);
      }
    });
  });
}
