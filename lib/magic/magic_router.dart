import 'package:flutter/widgets.dart';

import '../airtime_screen.dart';
import '../bvn_verification_screen.dart';
import '../amana_screen.dart';
import '../edupay/edupay_screen.dart';
import '../empowerment_screen.dart';
import '../keke_order_screen.dart';
import '../marketplace/marketplace_my_orders_screen.dart';
import '../organizations/organizations_screen.dart';
import '../solar_screen.dart';
import '../create_delivery_screen.dart';
import '../data_screen.dart';
import '../delivery_history_screen.dart';
import '../electricity_screen.dart';
import '../exam_pin_screen.dart';
import '../help_support_screen.dart';
import '../id_verification_screen.dart';
import '../marketplace/marketplace_screen.dart';
import '../profile_screen.dart';
import '../phone_financing/phone_financing_screen.dart';
import '../referral_screen.dart';
import '../transactions_screen.dart';
import '../transfer_screen.dart';
import '../wallet_screen.dart';
import 'magic_assistant.dart';
import 'magic_conversation.dart';
import 'magic_prefill.dart';

/// Canonical feature key whose existing gate must also pass. Magic never
/// weakens an ordinary feature gate.
String magicGateKey(MagicLaunch l) {
  if (l.service.featureKey.isNotEmpty) return l.service.featureKey;
  return switch (l.handler) {
    MagicHandler.data => 'DATA',
    MagicHandler.airtime => 'AIRTIME',
    MagicHandler.electricity => 'ELECTRICITY',
    MagicHandler.cable => 'CABLE_TV',
    MagicHandler.exam => 'EXAM_PIN',
    MagicHandler.nin => 'NIN_VERIFICATION',
    MagicHandler.bvn => 'BVN_VERIFICATION',
    MagicHandler.marketplaceOrders => 'MARKETPLACE',
    MagicHandler.solar => 'SOLAR',
    MagicHandler.amana => 'AMANA',
    MagicHandler.edupay => 'EDUPAY',
    MagicHandler.empowerment => 'EMPOWERMENT',
    MagicHandler.phoneFinancing => 'PHONE_FINANCING',
    MagicHandler.keke => 'KEKE_NAPEP',
    MagicHandler.organizations => 'ORGANIZATIONS',
    MagicHandler.delivery || MagicHandler.deliveryStatus => 'DELIVERY',
    MagicHandler.marketplace => 'MARKETPLACE',
    MagicHandler.wallet => 'WALLET',
    MagicHandler.walletFunding => 'WALLET_FUNDING',
    MagicHandler.transfer => 'SERVICEPAY_TRANSFER',
    MagicHandler.referral => 'REFERRAL',
    MagicHandler.support => 'AI_SUPPORT',
    MagicHandler.history || MagicHandler.profile => 'WALLET',
  };
}

/// Existing secure workflow for a reviewed Magic request. Financial screens
/// keep their own catalogue pricing, confirmation, PIN, persisted request keys
/// and status verification; Magic only supplies reviewed suggestions.
Widget magicDestination(MagicLaunch l, {Widget Function()? electricity}) {
  final Map<String, String> s = l.slots;
  return switch (l.handler) {
    MagicHandler.data => DataScreen(
        magicPrefill: MagicPurchasePrefill(
          network: s['network'],
          phone: s['phone'],
          planCode: l.plan == null ? null : magicPlanCode(l.plan!),
        ),
      ),
    MagicHandler.airtime => AirtimeScreen(
        magicPrefill: MagicPurchasePrefill(
          network: s['network'],
          phone: s['phone'],
          amount: s['amount'],
        ),
      ),
    MagicHandler.electricity => s.isEmpty && electricity != null
        ? electricity()
        : ElectricityScreen(magicPrefill: _pick(s, const <String>[
            'meter', 'amount', 'provider', 'meterType'])),
    // CableScreen has no live purchase API; Magic refuses before launch
    // (magicNoSecureWorkflow). Never reached by a reviewed launch.
    MagicHandler.cable => const HelpSupportScreen(),
    MagicHandler.exam => ExamPinScreen(
        magicPrefill: _pick(s, const <String>['examType', 'quantity', 'phone'])),
    // Identity numbers are typed only in these secure native forms.
    MagicHandler.nin => const IdVerificationScreen(),
    MagicHandler.bvn => const BvnVerificationScreen(),
    MagicHandler.delivery => CreateDeliveryScreen(
        magicMode: true,
        magicPrefill: MagicDeliveryPrefill(
          pickupAddress: s['pickupAddress'] ?? '',
          deliveryAddress: s['deliveryAddress'] ?? '',
          receiverName: s['receiverName'] ?? '',
          receiverPhone: s['receiverPhone'] ?? '',
          packageDescription: s['packageDescription'] ?? '',
        ),
      ),
    MagicHandler.deliveryStatus => const DeliveryHistoryScreen(),
    MagicHandler.marketplace => MarketplaceScreen(
        initialQuery: s['query'] ?? '',
        initialQuantity: int.tryParse(s['quantity'] ?? '') ?? 1),
    MagicHandler.marketplaceOrders => const MarketplaceMyOrdersScreen(),
    MagicHandler.wallet || MagicHandler.walletFunding => const WalletScreen(),
    MagicHandler.transfer => TransferScreen(
        magicPrefill: _pick(s, const <String>['recipient', 'amount'])),
    MagicHandler.history =>
      TransactionsScreen(initialSearch: s['reference'] ?? ''),
    MagicHandler.profile => const ProfileScreen(),
    MagicHandler.referral => const ReferralScreen(),
    MagicHandler.support => SupportRequestScreen(
        initialSubject: 'ServicePay Magic request',
        initialDescription: s['complaint'] ?? '',
        transactionLookupId: s['reference'],
      ),
    MagicHandler.solar => const SolarScreen(),
    MagicHandler.amana => const AmanaScreen(),
    MagicHandler.edupay => const EduPayScreen(),
    MagicHandler.empowerment => const EmpowermentScreen(),
    MagicHandler.phoneFinancing => const PhoneFinancingScreen(),
    MagicHandler.keke => const KekeOrderScreen(),
    MagicHandler.organizations => const OrganizationsScreen(),
  };
}

Map<String, String> _pick(Map<String, String> s, List<String> keys) =>
    <String, String>{
      for (final String k in keys)
        if ((s[k] ?? '').trim().isNotEmpty) k: s[k]!.trim(),
    };
