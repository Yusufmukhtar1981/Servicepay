import 'package:flutter/material.dart';
import '../cash_gift/cash_gift_details_screen.dart';
import '../kyc_screen.dart';
import '../marketplace/marketplace_my_orders_screen.dart';
import '../notifications_screen.dart';
import '../profile_screen.dart';
import '../solar_screen.dart';
import '../support_tickets_screen.dart';
import '../track_delivery_screen.dart';
import '../transactions_screen.dart';
import '../wallet_screen.dart';
import 'customer_push_payload.dart';

/// Only a notification fetched from the authenticated, ownership-scoped API
/// reaches here. Arbitrary deep links and URLs are deliberately unsupported.
Widget customerPushDestination(Map<String, dynamic> notification) {
  switch (CustomerPushPayload.destination(notification)) {
    case 'TRANSACTION':
      return notification['type'] == 'WALLET'
          ? const WalletScreen() : const TransactionsScreen();
    case 'KYC':
      return const KycScreen();
    case 'SECURITY':
      return const ProfileScreen();
    case 'DELIVERY':
      return const TrackDeliveryScreen();
    case 'MARKETPLACE':
      return const MarketplaceMyOrdersScreen();
    case 'SOLAR':
      return const SolarScreen();
    case 'SUPPORT':
      return const SupportTicketsScreen();
    case 'CASH_GIFT':
      return CashGiftDetailsScreen(
        giftId: notification['referenceId']?.toString(),
        reference: notification['reference']?.toString(),
      );
    default:
      return const NotificationsScreen();
  }
}
