/// Pure-Dart Magic conversation logic. Memory only: nothing here is persisted,
/// logged or treated as payment authority. PIN/NIN/BVN-like digit runs are
/// stripped before any text reaches the server interpreter.
library;

import '../services/magic_api.dart';

/// Client handlers that actually exist in this app. A server service is only
/// actionable when it is available AND maps to one of these handlers.
/// Flight booking is deliberately absent: it has no real client workflow.
enum MagicHandler {
  data,
  airtime,
  electricity,
  cable,
  exam,
  nin,
  bvn,
  delivery,
  deliveryStatus,
  marketplace,
  marketplaceOrders,
  wallet,
  walletFunding,
  transfer,
  history,
  profile,
  referral,
  support,
  solar,
  amana,
  edupay,
  empowerment,
  phoneFinancing,
  keke,
  organizations,
}

/// Fields each handler collects conversationally before the secure step.
/// Identity numbers (NIN/BVN) are never collected here: only the secure form.
const Map<MagicHandler, List<String>> magicRequiredSlots =
    <MagicHandler, List<String>>{
  MagicHandler.data: <String>['network', 'phone', 'bundle'],
  MagicHandler.airtime: <String>['network', 'phone', 'amount'],
  MagicHandler.electricity: <String>['meter', 'amount'],
  MagicHandler.cable: <String>['card'],
  MagicHandler.exam: <String>['examType', 'quantity'],
  MagicHandler.transfer: <String>['recipient', 'amount'],
  MagicHandler.support: <String>['complaint'],
  MagicHandler.delivery: <String>[
    'pickupAddress',
    'deliveryAddress',
    'receiverName',
    'receiverPhone',
    'packageDescription',
  ],
  MagicHandler.marketplace: <String>['query'],
};

/// Handlers recognised but with no live secure workflow in this app. Magic
/// explains this and never opens a screen that could look like a purchase.
const Set<MagicHandler> magicNoSecureWorkflow = <MagicHandler>{
  MagicHandler.cable,
};

/// Handlers whose hand-off leads to a debit or submission: explicit review.
const Set<MagicHandler> magicFinancialHandlers = <MagicHandler>{
  MagicHandler.data,
  MagicHandler.airtime,
  MagicHandler.electricity,
  MagicHandler.cable,
  MagicHandler.exam,
  MagicHandler.nin,
  MagicHandler.bvn,
  MagicHandler.delivery,
  MagicHandler.marketplace,
  MagicHandler.transfer,
  MagicHandler.support,
  MagicHandler.solar,
  MagicHandler.amana,
  MagicHandler.edupay,
  MagicHandler.empowerment,
  MagicHandler.phoneFinancing,
  MagicHandler.keke,
  MagicHandler.organizations,
};

/// camelCase / kebab / space ids to snake_lower: transactionStatus ->
/// transaction_status. Must run before lowercasing.
String magicNormalizeId(String raw) => raw
    .trim()
    .replaceAllMapped(RegExp(r'([a-z0-9])([A-Z])'),
        (Match m) => '${m[1]}_${m[2]}')
    .replaceAll(RegExp(r'[\s-]+'), '_')
    .toLowerCase();

MagicHandler? magicHandlerFor(MagicService s) {
  final String id = magicNormalizeId(s.id);
  const Map<String, MagicHandler> byId = <String, MagicHandler>{
    'data': MagicHandler.data,
    'airtime': MagicHandler.airtime,
    'electricity': MagicHandler.electricity,
    'cable': MagicHandler.cable,
    'cable_tv': MagicHandler.cable,
    'exam': MagicHandler.exam,
    'exam_pin': MagicHandler.exam,
    'nin': MagicHandler.nin,
    'nin_verification': MagicHandler.nin,
    'bvn': MagicHandler.bvn,
    'bvn_verification': MagicHandler.bvn,
    'delivery': MagicHandler.delivery,
    'delivery_status': MagicHandler.deliveryStatus,
    'marketplace': MagicHandler.marketplace,
    'marketplace_orders': MagicHandler.marketplaceOrders,
    'marketplace_order_status': MagicHandler.marketplaceOrders,
    'order_status': MagicHandler.marketplaceOrders,
    'wallet': MagicHandler.wallet,
    'wallet_balance': MagicHandler.wallet,
    'wallet_funding': MagicHandler.walletFunding,
    'transfer': MagicHandler.transfer,
    'servicepay_transfer': MagicHandler.transfer,
    'history': MagicHandler.history,
    'transactions': MagicHandler.history,
    'transaction_history': MagicHandler.history,
    'transaction_status': MagicHandler.history,
    'profile': MagicHandler.profile,
    'referral': MagicHandler.referral,
    'referrals': MagicHandler.referral,
    'support': MagicHandler.support,
    'ai_support': MagicHandler.support,
    'complaint': MagicHandler.support,
    'solar': MagicHandler.solar,
    'amana': MagicHandler.amana,
    'edupay': MagicHandler.edupay,
    'edu_pay': MagicHandler.edupay,
    'empowerment': MagicHandler.empowerment,
    'phone_financing': MagicHandler.phoneFinancing,
    'keke': MagicHandler.keke,
    'keke_napep': MagicHandler.keke,
    'transport': MagicHandler.keke,
    'organizations': MagicHandler.organizations,
  };
  final MagicHandler? direct = byId[id];
  if (direct != null) return direct;
  const Map<String, MagicHandler> byFeature = <String, MagicHandler>{
    'DATA': MagicHandler.data,
    'AIRTIME': MagicHandler.airtime,
    'ELECTRICITY': MagicHandler.electricity,
    'CABLE_TV': MagicHandler.cable,
    'EXAM_PIN': MagicHandler.exam,
    'NIN_VERIFICATION': MagicHandler.nin,
    'BVN_VERIFICATION': MagicHandler.bvn,
    'DELIVERY': MagicHandler.delivery,
    'MARKETPLACE': MagicHandler.marketplace,
    'WALLET_FUNDING': MagicHandler.walletFunding,
    'SERVICEPAY_TRANSFER': MagicHandler.transfer,
    'REFERRAL': MagicHandler.referral,
    'AI_SUPPORT': MagicHandler.support,
    'SOLAR': MagicHandler.solar,
    'AMANA': MagicHandler.amana,
    'EDUPAY': MagicHandler.edupay,
    'EMPOWERMENT': MagicHandler.empowerment,
    'PHONE_FINANCING': MagicHandler.phoneFinancing,
    'KEKE_NAPEP': MagicHandler.keke,
    'ORGANIZATIONS': MagicHandler.organizations,
  };
  // WALLET feature alone is not a handler: unknown ids gated by WALLET must
  // not silently become a wallet view.
  return byFeature[s.featureKey];
}

/// Validates one free-text answer for a pending slot. Returns null if invalid.
String? magicSlotValue(String slot, String raw) {
  final String a = raw.trim();
  if (a.isEmpty || a.length > 200) return null;
  String? digits(int min, int max) {
    final RegExpMatch? m = RegExp('(?<!\\d)(\\d{$min,$max})(?!\\d)')
        .firstMatch(a.replaceAll(RegExp(r'(?<=\d)[ -](?=\d)'), ''));
    return m?[1];
  }

  switch (slot) {
    case 'receiverPhone':
    case 'recipient':
    case 'phone':
      for (final RegExpMatch m
          in RegExp(r'\+?\d[\d -]{9,15}\d').allMatches(a)) {
        final String? p = MagicExtractor.normalizePhone(m[0]!);
        if (p != null) return p;
      }
      return null;
    case 'amount':
      final RegExpMatch? m =
          RegExp(r'(\d[\d,]{0,9}(?:\.\d{1,2})?)').firstMatch(a);
      if (m == null) return null;
      final String v = m[1]!.replaceAll(',', '');
      final double? n = double.tryParse(v);
      return n != null && n > 0 && n <= 5000000 ? v : null;
    case 'meter':
      return digits(6, 13);
    case 'card':
      return digits(8, 12);
    case 'quantity':
      final String? q = digits(1, 2);
      final int? n = q == null ? null : int.tryParse(q);
      return n != null && n >= 1 && n <= 10 ? '$n' : null;
    case 'examType':
      return RegExp(r'\b(waec|neco|nabteb|jamb)\b', caseSensitive: false)
          .firstMatch(a)?[1]
          ?.toUpperCase();
    case 'reference':
      final RegExpMatch? m = RegExp(r'\b([A-Za-z0-9][A-Za-z0-9_-]{5,63})\b')
          .firstMatch(a);
      return m?[1];
    case 'network':
      return MagicExtractor.network(a);
    case 'bundle':
      final RegExpMatch? m =
          RegExp(r'(\d+(?:\.\d+)?)\s*(gb|mb|tb)\b', caseSensitive: false)
              .firstMatch(a);
      return m == null ? null : '${m[1]}${m[2]!.toUpperCase()}';
    default:
      // Never accept identity-number-like digits as free text.
      return RegExp(r'\d{10,}').hasMatch(a.replaceAll(RegExp(r'[ -]'), '')) &&
              slot != 'pickupAddress' &&
              slot != 'deliveryAddress'
          ? null
          : a;
  }
}

/// Result of local extraction from one utterance.
class MagicExtraction {
  const MagicExtraction({
    this.handler,
    this.slots = const <String, String>{},
    this.hausa = false,
    this.cancel = false,
  });
  final MagicHandler? handler;
  final Map<String, String> slots;
  final bool hausa;
  final bool cancel;
}

abstract final class MagicExtractor {
  static final RegExp _hausa = RegExp(
      r"\b(?:sayi|saya|min|ina|son|duba|tura|kudi|kuɗi|kai|kaya|wani|wuri|na|da|ka|dina|nawa|biya|wuta|a'a|kar|kada)\b",
      unicode: true);

  static final RegExp _labelled = RegExp(
      r'\b(pin|nin|bvn|transaction pin|lambar sirri)\b'
      r'(?:\s*(?:number|no\.?|lamba|code))?'
      r'(?:\s*(?:is|=|:|#|dina|na|ta|shine|ne|ce|my))*'
      r'\s*\+?\d[\d -]*\d',
      caseSensitive: false);

  /// Hides only labelled PIN/NIN/BVN values (keeps meter/card numbers).
  static String redactLabelled(String text) =>
      text.replaceAllMapped(_labelled, (Match m) => '${m[1]} [hidden]');

  /// True when [text] contains a labelled PIN/NIN/BVN value.
  static bool hasLabelledSecret(String text) => _labelled.hasMatch(text);

  static bool looksHausa(String text) =>
      _hausa.allMatches(text.toLowerCase()).length >= 2;

  /// Long digit runs that are not Nigerian phone numbers (NIN/BVN/PIN/account)
  /// are redacted before text leaves the device or appears in chat.
  static String redactSensitive(String text) {
    // Labelled identity/PIN values are hidden even when the digits would
    // look like a valid phone number (e.g. "my NIN is 08012345678").
    String out = text.replaceAllMapped(_labelled, (Match m) => '${m[1]} [hidden]');
    out = out.replaceAllMapped(RegExp(r'\+?\d[\d -]{8,}\d'), (Match m) {
      return normalizePhone(m[0]!) != null ? m[0]! : '[hidden]';
    });
    return out;
  }

  static String? normalizePhone(String raw) {
    final String d = raw.replaceAll(RegExp(r'[^\d+]'), '');
    final RegExpMatch? m =
        RegExp(r'^(?:\+?234|0)([789][01]\d{8})$').firstMatch(d);
    return m == null ? null : '0${m[1]}';
  }

  static String? network(String text) {
    final String t = text.toLowerCase();
    final Set<String> found = <String>{
      if (RegExp(r'\bmtn\b').hasMatch(t)) 'MTN',
      if (RegExp(r'\bairtel\b').hasMatch(t)) 'Airtel',
      if (RegExp(r'\bglo\b|\bglobacom\b').hasMatch(t)) 'Glo',
      if (RegExp(r'\b9\s?mobile\b|\betisalat\b').hasMatch(t)) '9mobile',
    };
    return found.length == 1 ? found.single : null;
  }

  static MagicExtraction extract(String input) {
    // Labelled identity/PIN values never reach any slot (phone, recipient...).
    final String raw = redactLabelled(
        input.length > 2000 ? input.substring(0, 2000) : input);
    final String t = raw.toLowerCase();
    final bool hausa = looksHausa(raw);
    if (RegExp(r"\b(?:cancel|stop|never mind|start over|a'a|soke|bari)\b")
        .hasMatch(t)) {
      return MagicExtraction(cancel: true, hausa: hausa);
    }
    final Map<String, String> slots = <String, String>{};

    // Phone: allow spaces/dashes inside the number.
    for (final RegExpMatch m
        in RegExp(r'(?<!\d)(?:\+?234|0)[789][01](?:[ -]?\d){8}(?!\d)').allMatches(raw)) {
      final String? p = normalizePhone(m[0]!);
      if (p != null) {
        slots['phone'] = p;
        break;
      }
    }
    final String? net = network(raw);
    if (net != null) slots['network'] = net;

    final RegExpMatch? bundle =
        RegExp(r'(\d+(?:\.\d+)?)\s*(gb|mb|tb)\b', caseSensitive: false)
            .firstMatch(raw);
    if (bundle != null) {
      slots['bundle'] = '${bundle[1]}${bundle[2]!.toUpperCase()}';
    }

    final RegExpMatch? amount = RegExp(
            r'(?:₦|\bngn\s*|\bn(?=\d))\s*([\d,]{2,9}(?:\.\d{1,2})?)|([\d,]{2,9}(?:\.\d{1,2})?)\s*(?:naira|ngn)\b',
            caseSensitive: false)
        .firstMatch(raw);
    if (amount != null) {
      final String v = (amount[1] ?? amount[2])!.replaceAll(',', '');
      final double? n = double.tryParse(v);
      if (n != null && n > 0 && n <= 5000000) {
        slots['amount'] = v.endsWith('.0') ? v.substring(0, v.length - 2) : v;
      }
    }

    final RegExpMatch? meter = RegExp(
            r'\b(?:meter|mita)\b\D{0,12}(\d[\d -]{4,16}\d)',
            caseSensitive: false)
        .firstMatch(raw);
    if (meter != null) {
      final String? v = magicSlotValue('meter', meter[1]!);
      if (v != null) slots['meter'] = v;
    }
    final RegExpMatch? card = RegExp(
            r'\b(?:smartcard|smart card|iuc|decoder)\b\D{0,12}(\d[\d -]{6,14}\d)',
            caseSensitive: false)
        .firstMatch(raw);
    if (card != null) {
      final String? v = magicSlotValue('card', card[1]!);
      if (v != null) slots['card'] = v;
    }
    final String? exam = magicSlotValue('examType', raw);
    if (exam != null) slots['examType'] = exam;
    final RegExpMatch? qty = RegExp(
            r'\b(\d{1,2})\s*(?:x\s*)?(?:units?|pins?|pieces?|pcs|guda)\b',
            caseSensitive: false)
        .firstMatch(raw);
    if (qty != null) {
      final String? v = magicSlotValue('quantity', qty[1]!);
      if (v != null) slots['quantity'] = v;
    }
    final RegExpMatch? ref = RegExp(
            r'\b(?:ref|reference|tracking|order)\s*(?:no\.?|number|id)?\s*[:#]?\s*([A-Za-z0-9][A-Za-z0-9_-]{5,63})\b',
            caseSensitive: false)
        .firstMatch(raw);
    if (ref != null && RegExp(r'\d').hasMatch(ref[1]!)) {
      slots['reference'] = ref[1]!;
    }
    final RegExpMatch? prepaid =
        RegExp(r'\b(prepaid|postpaid)\b', caseSensitive: false).firstMatch(raw);
    if (prepaid != null) {
      final String v = prepaid[1]!.toLowerCase();
      slots['meterType'] = v == 'prepaid' ? 'Prepaid' : 'Postpaid';
    }
    final RegExpMatch? disco = RegExp(
            r'\b(ikeja|eko|abuja|kano|kaduna|jos|ibadan|enugu|port harcourt|benin|yola|aba)\b',
            caseSensitive: false)
        .firstMatch(raw);
    if (disco != null) slots['provider'] = disco[1]!;

    final MagicHandler? h = _service(t);
    // Role-specific phone meaning.
    if (h == MagicHandler.transfer && slots['phone'] != null) {
      slots['recipient'] = slots.remove('phone')!;
    }
    if (h == MagicHandler.delivery && slots['phone'] != null) {
      slots['receiverPhone'] = slots.remove('phone')!;
    }
    if (h == MagicHandler.marketplace) {
      final RegExpMatch? q = RegExp(
              r'\b(?:search(?: for)?|find|buy|order|nema|sayi)\s+(?:\d{1,2}\s+)?(?:units? of\s+)?([a-z][a-z0-9 ]{1,60}?)(?:\s+(?:on|in|from) (?:the )?market(?:place)?)?\s*$',
              caseSensitive: false)
          .firstMatch(raw.trim());
      final String? item = q?[1]?.trim();
      if (item != null &&
          !RegExp(r'^(?:product|products|something|marketplace)$',
                  caseSensitive: false)
              .hasMatch(item)) {
        slots['query'] = item;
      }
    }
    if (h == MagicHandler.support) {
      final String c = raw.trim();
      if (c.split(RegExp(r'\s+')).length >= 5) {
        slots['complaint'] = MagicExtractor.redactSensitive(c);
      }
    }
    return MagicExtraction(handler: h, slots: slots, hausa: hausa);
  }

  static MagicHandler? _service(String t) {
    final Map<MagicHandler, RegExp> rules = <MagicHandler, RegExp>{
      MagicHandler.data: RegExp(r'\b(?:data|bundle|internet)\b|\d\s*(?:gb|mb)\b'),
      MagicHandler.airtime: RegExp(r'\b(?:airtime|recharge|katin waya|kati)\b'),
      MagicHandler.electricity:
          RegExp(r'\b(?:electricity|meter|nepa|wutar lantarki|wuta|light bill)\b'),
      MagicHandler.cable: RegExp(r'\b(?:cable|dstv|gotv|startimes|talabijin)\b'),
      MagicHandler.exam: RegExp(r'\b(?:waec|neco|nabteb|jamb|exam|jarrabawa)\b'),
      MagicHandler.nin: RegExp(r'\b(?:nin|national identity|shaidar dan kasa)\b'),
      MagicHandler.bvn: RegExp(r'\bbvn\b'),
      MagicHandler.solar: RegExp(r'\bsolar\b'),
      MagicHandler.amana: RegExp(r'\bamana\b'),
      MagicHandler.edupay: RegExp(r'\b(?:edupay|school fees?|kudin makaranta)\b'),
      MagicHandler.empowerment: RegExp(r'\bempowerment\b'),
      MagicHandler.phoneFinancing: RegExp(
          r'\b(?:phone financ(?:e|ing)|financ(?:e|ing).*phone|phone.*instal{1,2}ments?|biyan waya kashi)\b'),
      MagicHandler.keke: RegExp(r'\b(?:keke|napep|tricycle)\b'),
      MagicHandler.organizations: RegExp(r'\b(?:organi[sz]ations?|association|kungiya)\b'),
      MagicHandler.marketplaceOrders: RegExp(r'\b(?:my orders?|order status|track (?:my )?order)\b'),
      MagicHandler.deliveryStatus: RegExp(
          r'\b(?:track|tracking)\b.*\b(?:delivery|package|kaya)\b|\b(?:delivery|package)\s+status\b'),
      MagicHandler.delivery: RegExp(
          r'\b(?:delivery|deliver|rider|send a package|package|kai min kaya|kaya)\b'),
      MagicHandler.transfer: RegExp(
          r'\b(?:transfer|send money|tura kudi|tura kuɗi|tura)\b'),
      MagicHandler.walletFunding:
          RegExp(r'\b(?:fund|funding|top up|add money|saka kudi)\b'),
      MagicHandler.wallet: RegExp(r'\b(?:balance|wallet|walat|nawa nake da)\b'),
      MagicHandler.history: RegExp(
          r'\b(?:transaction|transactions|history|status|tarihi|tarihin ciniki)\b'),
      MagicHandler.referral: RegExp(r'\b(?:referral|refer|invite|gayyata)\b'),
      MagicHandler.support: RegExp(
          r'\b(?:complaint|complain|support|ticket|help|korafi|taimako)\b'),
      MagicHandler.profile: RegExp(r'\b(?:profile|my details|bayanai na)\b'),
      MagicHandler.marketplace: RegExp(
          r'\b(?:marketplace|market|kasuwa|shop|product|order)\b'),
    };
    final List<MagicHandler> hits = <MagicHandler>[
      for (final MapEntry<MagicHandler, RegExp> e in rules.entries)
        if (e.value.hasMatch(t)) e.key,
    ];
    // Specific wins over generic for known overlaps.
    if (hits.contains(MagicHandler.deliveryStatus)) {
      hits.remove(MagicHandler.delivery);
      hits.remove(MagicHandler.history);
    }
    if (hits.contains(MagicHandler.walletFunding)) hits.remove(MagicHandler.wallet);
    if (hits.contains(MagicHandler.marketplaceOrders)) {
      hits.remove(MagicHandler.marketplace);
      hits.remove(MagicHandler.history);
    }
    if (hits.contains(MagicHandler.keke)) hits.remove(MagicHandler.delivery);
    if (hits.contains(MagicHandler.data) && hits.contains(MagicHandler.airtime)) {
      return null; // ambiguous: never pick a payment service arbitrarily
    }
    if (hits.length > 1 && hits.contains(MagicHandler.history)) {
      hits.remove(MagicHandler.history);
    }
    if (hits.length > 1 && hits.contains(MagicHandler.wallet)) {
      hits.remove(MagicHandler.wallet);
    }
    return hits.length == 1 ? hits.single : null;
  }
}

/// Bundle size normalised to megabytes, or null.
double? magicBundleMb(String text) {
  final RegExpMatch? m =
      RegExp(r'(\d+(?:\.\d+)?)\s*(MB|GB|TB)', caseSensitive: false)
          .firstMatch(text);
  if (m == null) return null;
  final double n = double.parse(m[1]!);
  return switch (m[2]!.toUpperCase()) {
    'TB' => n * 1024 * 1024,
    'GB' => n * 1024,
    _ => n,
  };
}

double magicPrice(Object? raw) =>
    double.tryParse(
        raw.toString().replaceAll('₦', '').replaceAll(',', '').trim()) ??
    0;

String magicPlanCode(Map<String, dynamic> p) =>
    (p['code'] ?? p['id'] ?? '').toString().trim();

String magicPlanName(Map<String, dynamic> p) =>
    (p['name'] ?? p['description'] ?? '').toString().trim();

enum MagicPlanMatchKind { exact, ambiguous, none }

class MagicPlanMatch {
  const MagicPlanMatch(this.kind, this.plans);
  final MagicPlanMatchKind kind;
  final List<Map<String, dynamic>> plans;
  Map<String, dynamic>? get single =>
      kind == MagicPlanMatchKind.exact ? plans.single : null;
}

/// Matches only against real catalogue rows. Never invents a plan or price.
MagicPlanMatch matchDataPlan(
  List<Map<String, dynamic>> plans, {
  String? bundle,
  String? amount,
}) {
  final List<Map<String, dynamic>> valid = plans
      .where((Map<String, dynamic> p) =>
          magicPlanCode(p).isNotEmpty && magicPrice(p['price']) > 0)
      .toList();
  Iterable<Map<String, dynamic>> hits = valid;
  final double? mb = bundle == null ? null : magicBundleMb(bundle);
  if (bundle != null && mb == null) {
    return const MagicPlanMatch(MagicPlanMatchKind.none, <Map<String, dynamic>>[]);
  }
  if (mb != null) {
    hits = hits.where((Map<String, dynamic> p) =>
        magicBundleMb(magicPlanName(p)) == mb);
  }
  final double? price = amount == null ? null : double.tryParse(amount);
  if (price != null) {
    hits = hits.where((Map<String, dynamic> p) => magicPrice(p['price']) == price);
  }
  if (mb == null && price == null) {
    return MagicPlanMatch(
        valid.isEmpty ? MagicPlanMatchKind.none : MagicPlanMatchKind.ambiguous,
        valid);
  }
  final List<Map<String, dynamic>> list = hits.toList();
  if (list.isEmpty) {
    return const MagicPlanMatch(MagicPlanMatchKind.none, <Map<String, dynamic>>[]);
  }
  return MagicPlanMatch(
      list.length == 1 ? MagicPlanMatchKind.exact : MagicPlanMatchKind.ambiguous,
      list);
}

/// Multi-turn state. Slots accumulate across turns for the current service
/// and are cleared on service change, cancel, session change or exit.
class MagicConversation {
  MagicHandler? handler;
  String? serviceId;
  final Map<String, String> slots = <String, String>{};
  String? pendingSlot;
  bool hausa = false;

  void reset() {
    handler = null;
    serviceId = null;
    slots.clear();
    pendingSlot = null;
  }

  /// Applies one turn. Free-text answers fill [pendingSlot] when the turn did
  /// not supply a structured value for it.
  void apply(MagicExtraction x, {String rawAnswer = ''}) {
    if (x.cancel) {
      reset();
      return;
    }
    if (x.handler != null && x.handler != handler) {
      handler = x.handler;
      serviceId = null;
      slots.clear();
    }
    x.slots.forEach((String k, String v) => slots[k] = v);
    final String? want = pendingSlot;
    if (want != null && !slots.containsKey(want)) {
      final String? v =
          magicSlotValue(want, MagicExtractor.redactLabelled(rawAnswer));
      if (v != null) slots[want] = v;
    }
    if (want == 'receiverPhone' && x.slots['phone'] != null) {
      slots['receiverPhone'] = x.slots['phone']!;
      slots.remove('phone');
    }
    pendingSlot = nextMissing();
  }

  String? nextMissing() {
    final List<String> req = magicRequiredSlots[handler] ?? const <String>[];
    for (final String f in req) {
      if (f == 'bundle' && (slots.containsKey('bundle') || slots.containsKey('amount'))) {
        continue;
      }
      if (!slots.containsKey(f) || slots[f]!.trim().isEmpty) return f;
    }
    return null;
  }

  bool get complete => handler != null && nextMissing() == null;

  String question(String slot, bool ha) => switch (slot) {
        'network' => ha ? 'Wane network? MTN, Airtel, Glo ko 9mobile?' : 'Which network: MTN, Airtel, Glo or 9mobile?',
        'phone' => ha ? 'Wace lambar waya za a saka wa?' : 'Which phone number should receive it?',
        'amount' => ha ? 'Naira nawa?' : 'How much, in naira?',
        'bundle' => ha ? 'Wane girman data kake so? Misali 2GB.' : 'Which data bundle size? For example 2GB.',
        'pickupAddress' => ha ? 'Ina za a dauki kayan?' : 'Where should the rider pick up the package?',
        'deliveryAddress' => ha ? 'Ina za a kai kayan?' : 'Where should it be delivered?',
        'receiverName' => ha ? 'Sunan wanda zai karba?' : 'What is the recipient\'s name?',
        'receiverPhone' => ha ? 'Lambar wayar wanda zai karba?' : 'What is the recipient\'s phone number?',
        'packageDescription' => ha ? 'Me ke cikin kayan?' : 'What is in the package?',
        'query' => ha ? 'Wane kaya kake nema?' : 'Which product are you looking for?',
        'meter' => ha ? 'Lambar mita?' : 'What is the meter number?',
        'card' => ha ? 'Lambar smartcard ko IUC?' : 'What is the smartcard or IUC number?',
        'examType' => ha ? 'Wace jarrabawa? WAEC, NECO, NABTEB ko JAMB?' : 'Which exam: WAEC, NECO, NABTEB or JAMB?',
        'quantity' => ha ? 'Guda nawa? (1 zuwa 10)' : 'How many? (1 to 10)',
        'recipient' => ha ? 'Lambar wayar ServicePay ta wanda za a tura wa?' : 'What is the recipient\'s ServicePay phone number?',
        'complaint' => ha ? 'Fada mana matsalar a takaice. Kada ka rubuta PIN ko NIN.' : 'Briefly describe the problem. Do not include any PIN, NIN or BVN.',
        _ => ha ? 'Da fatan a kara bayani.' : 'Please tell me a little more.',
      };
}
