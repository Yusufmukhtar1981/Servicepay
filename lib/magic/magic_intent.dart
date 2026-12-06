/// Navigation intents only. This library cannot submit or retry payments.
enum MagicIntent { airtime, data, electricity, cable, wallet, history, unknown }

extension MagicIntentLabel on MagicIntent {
  String title(bool hausa) => switch (this) {
        MagicIntent.airtime => hausa ? 'Sayi katin waya' : 'Buy airtime',
        MagicIntent.data => hausa ? 'Sayi data' : 'Buy data',
        MagicIntent.electricity =>
          hausa ? 'Biyan wutar lantarki' : 'Pay electricity bill',
        MagicIntent.cable =>
          hausa ? 'Biyan talabijin' : 'Pay cable subscription',
        MagicIntent.wallet => hausa ? 'Duba walat' : 'Check wallet balance',
        MagicIntent.history =>
          hausa ? 'Tarihin ciniki' : 'Check transaction status',
        MagicIntent.unknown => hausa ? 'Zaɓi sabis' : 'Choose a service',
      };
}

class MagicParser {
  /// Conservative whole-word matching: ambiguous multi-service requests never
  /// choose an arbitrary payment service. Numbers are never payment authority.
  static MagicIntent parse(String input) {
    final text = input
        .toLowerCase()
        .replaceAll(RegExp(r'[^\p{L}\p{N}\s]', unicode: true), ' ');
    if (text.trim().isEmpty || text.length > 2000) return MagicIntent.unknown;
    // Never interpret a negative/cancel request as an instruction to continue.
    if (RegExp(r"\b(?:not|don|cancel|stop|never|kar|kada)\b").hasMatch(text)) {
      return MagicIntent.unknown;
    }
    final matches = <MagicIntent>{};
    void match(MagicIntent intent, String pattern) {
      if (RegExp(pattern, caseSensitive: false, unicode: true).hasMatch(text)) {
        matches.add(intent);
      }
    }

    match(MagicIntent.airtime, r'\b(?:airtime|recharge|katin waya)\b');
    match(MagicIntent.data, r'\b(?:data|internet|bundle)\b');
    match(MagicIntent.electricity,
        r'\b(?:electricity|electric|power bill|meter|wutar lantarki|nepa)\b');
    match(MagicIntent.cable, r'\b(?:cable|dstv|gotv|startimes|talabijin)\b');
    match(MagicIntent.wallet, r'\b(?:wallet|balance|walat|ma auni)\b');
    match(MagicIntent.history,
        r'\b(?:transaction|transactions|history|status|tarihin ciniki)\b');
    return matches.length == 1 ? matches.single : MagicIntent.unknown;
  }
}

class MagicBill {
  const MagicBill({this.accountNumber = '', this.amount = ''});
  final String accountNumber;
  final String amount;

  /// Only clearly labelled values are suggestions. Conflicting matches,
  /// unlabelled digits, OCR letter substitutions and implausible values remain
  /// empty for manual entry. Leading zeroes are significant.
  static MagicBill parse(String text) {
    final accounts = <String>{};
    final amounts = <String>{};
    final accountPattern = RegExp(
      r'(?:meter|account|customer|smartcard|iuc)\s*(?:(?:number|no\.?|id)\s*)?[:#\-]?\s*([0-9][0-9 \-]{4,24}[0-9])(?=\s|$)',
      caseSensitive: false,
    );
    for (final line in text.split(RegExp(r'[\r\n]+'))) {
      for (final match in accountPattern.allMatches(line)) {
        final value = match[1]!.replaceAll(RegExp(r'[ \-]'), '');
        if (value.length >= 6 && value.length <= 20) accounts.add(value);
      }
      final amountMatch = RegExp(
        r'(?:amount(?:\s+due)?|total(?:\s+due)?)\s*[:=\-]?\s*(?:₦|NGN|Naira)?\s*([0-9]+(?:,[0-9]{3})*(?:\.[0-9]{1,2})?)\s*$',
        caseSensitive: false,
      ).firstMatch(line);
      if (amountMatch != null) {
        final value = amountMatch[1]!.replaceAll(',', '');
        final number = double.tryParse(value);
        if (number != null && number > 0 && number <= 100000000) {
          amounts.add(value);
        }
      }
    }
    return MagicBill(
      accountNumber: accounts.length == 1 ? accounts.single : '',
      amount: amounts.length == 1 ? amounts.single : '',
    );
  }
}
