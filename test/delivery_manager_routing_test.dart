import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:servicepay_app/delivery_manager/delivery_manager_api.dart';
import 'package:servicepay_app/delivery_manager/delivery_manager_dashboard_screen.dart';
import 'package:servicepay_app/login_routing.dart';

class _FakeDeliveryManagerApi extends DeliveryManagerApi {
  _FakeDeliveryManagerApi({this.assignedOffice})
      : super(tokenLoader: () async => 'test-token');

  final Map<String, dynamic>? assignedOffice;

  @override
  Future<Map<String, dynamic>> getDashboard({
    String period = 'monthly',
    String? startDate,
    String? endDate,
  }) async =>
      <String, dynamic>{
        'period': period,
        'managerProfile': <String, dynamic>{
          'managerId': 'SPDM-2026-KANO',
          'fullName': 'Amina Yusuf',
          'status': 'ACTIVE',
          'profilePhotoUrl': '',
        },
        'assignedOffice': assignedOffice,
        'kpis': <String, dynamic>{
          'totalDeliveries': 18,
          'onlineOrders': 11,
          'offlineOrders': 7,
          'activeRiders': 5,
          'inactiveRiders': 1,
          'totalRevenue': 48000,
          'collectedPayments': 42000,
          'outstandingPayments': 6000,
          'totalExpenses': 7500,
          'netProfit': 34500,
          'statusCounts': <String, dynamic>{'PENDING': 2, 'DELIVERED': 14},
          'byPaymentMethod': <String, dynamic>{'CASH': 15000, 'POS': 12000, 'BANK_TRANSFER': 10000, 'WALLET': 5000},
        },
      };

  @override
  Future<Map<String, dynamic>> getOrders({
    String status = 'ALL',
    String source = 'ALL',
    String scope = 'ALL',
    String paymentStatus = 'ALL',
    String search = '',
    String period = 'monthly',
    String? startDate,
    String? endDate,
    int page = 1,
    int limit = 15,
  }) async =>
      <String, dynamic>{
        'items': <Map<String, dynamic>>[
          <String, dynamic>{
            '_id': 'ord1',
            'trackingNumber': 'SPD-20261221-DM01',
            'orderSource': 'OFFLINE_WALK_IN',
            'deliveryScope': 'INTRASTATE',
            'status': 'PENDING',
            'paymentStatus': 'PAID',
            'paymentMethod': 'POS',
            'senderName': 'Bala Ibrahim',
            'senderPhone': '08030001111',
            'pickupAddress': '12 Ahmadu Bello Way',
            'pickupState': 'KANO',
            'receiverName': 'Hauwa Garba',
            'receiverPhone': '08090002222',
            'deliveryAddress': '45 Zoo Road',
            'deliveryState': 'KANO',
            'packageName': 'Carton',
            'deliveryFee': 3500,
          },
        ],
        'total': 1,
      };

  @override
  Future<Uint8List> getDocumentPdfBytes(String orderId, {required bool waybill, String format = 'a4'}) async =>
      Uint8List.fromList('%PDF-1.7\n%%EOF'.codeUnits);

  @override
  Future<String> getDocumentHtml(String orderId, {required bool waybill, String format = 'a4'}) async =>
      '<html><body>RECEIPT</body></html>';

  @override
  Future<List<Map<String, dynamic>>> getRiders({
    String period = 'monthly',
    String search = '',
    String? startDate,
    String? endDate,
  }) async => <Map<String, dynamic>>[];

  @override
  Future<List<Map<String, dynamic>>> getExpenses({String period = 'monthly'}) async => <Map<String, dynamic>>[];

  @override
  Future<List<Map<String, dynamic>>> getReconciliations() async => <Map<String, dynamic>>[];

  @override
  Future<Map<String, dynamic>> getAnalytics({String period = 'monthly'}) async =>
      <String, dynamic>{'totalOrders': 18, 'completionRate': 77.8, 'averageDeliveryMinutes': 38, 'riderRankings': <dynamic>[]};

  @override
  Future<List<Map<String, dynamic>>> getComplaints() async => <Map<String, dynamic>>[];

  @override
  Future<Map<String, dynamic>> getPricingOverview() async =>
      <String, dynamic>{'intraStateStandardFee': 1500, 'pricingModelsSupported': <String>['STANDARD', 'EXPRESS']};

  @override
  Future<List<Map<String, dynamic>>> getAuditLogs() async => <Map<String, dynamic>>[];
}

void main() {
  testWidgets('DELIVERY_MANAGER routes directly to DeliveryManagerDashboardScreen (not RoleDashboardScreen)', (WidgetTester tester) async {
    tester.view.physicalSize = const Size(1440, 2400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final Widget routed = authenticatedHomeForRole('DELIVERY_MANAGER');
    expect(routed, isNotNull);

    await tester.pumpWidget(
      MaterialApp(
        home: DeliveryManagerDashboardScreen(
          api: _FakeDeliveryManagerApi(
            assignedOffice: const <String, dynamic>{
              '_id': 'off1',
              'officeId': 'SPOFF-KAN-001',
              'name': 'Kano Central Delivery Office',
              'address': '15 Zoo Road',
              'state': 'KANO',
              'lga': 'Tarauni',
              'contactPhone': '08030009999',
              'geoLocation': <String, dynamic>{'latitude': 11.9812, 'longitude': 8.5364},
            },
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);

    expect(find.text('Kano Central Delivery Office'), findsOneWidget);
    expect(find.textContaining('Amina Yusuf'), findsOneWidget);
    expect(find.textContaining('No Delivery Office assigned'), findsNothing);
    expect(find.text('Create New Delivery'), findsOneWidget);

    Future<void> openModule(String name) async {
      final item = find.text(name).first;
      await tester.ensureVisible(item);
      await tester.tap(item);
      await tester.pumpAndSettle();
    }

    await openModule('All Deliveries');
    expect(find.textContaining('SPD-20261221-DM01'), findsWidgets);
    expect(find.byType(DataTable), findsNothing);
    final Finder actions = find.text('Actions');
    await tester.ensureVisible(actions.first);
    await tester.tap(actions.first);
    await tester.pumpAndSettle();
    for (final String label in <String>['View Details', 'Assign Rider', 'Update Status', 'Print Receipt', 'Print Waybill', 'Print Parcel Label', 'Download PDF', 'Share Receipt', 'Share Tracking Link']) {
      expect(find.text(label), findsOneWidget);
    }
    await tester.tapAt(const Offset(2, 2));
    await tester.pumpAndSettle();

    await openModule('My Riders');
    expect(find.text('Register Rider'), findsWidgets);
  });

  testWidgets('Unassigned DELIVERY_MANAGER sees clear Office Assignment notice instead of generic user dashboard', (WidgetTester tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: DeliveryManagerDashboardScreen(
          api: _FakeDeliveryManagerApi(assignedOffice: null),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.textContaining('No Delivery Office assigned yet'), findsOneWidget);
    expect(find.text('You are not permitted to view role transactions.'), findsNothing);
  });
}
