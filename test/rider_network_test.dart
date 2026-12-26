import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:servicepay_app/rider/rider_network.dart';

void main() {
  RiderNetworkApi api(Map<String, dynamic> data, List<String> calls) => RiderNetworkApi(
        tokenLoader: () async => 'token',
        client: MockClient((http.Request request) async {
          calls.add('${request.method} ${request.url.path}');
          return http.Response(jsonEncode(<String, dynamic>{'success': true, 'data': data}), 200);
        }),
      );

  for (final Size size in <Size>[const Size(320, 640), const Size(768, 1024), const Size(1366, 800)]) {
    testWidgets('sign-up, open orders and remittance fit ${size.width.toInt()}px', (WidgetTester tester) async {
      tester.view.physicalSize = size;
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);

      await tester.pumpWidget(const MaterialApp(home: RiderApplicationScreen()));
      await tester.ensureVisible(find.text('Submit Application'));
      await tester.tap(find.text('Submit Application'));
      await tester.pump();
      expect(find.text('Full name is required.'), findsOneWidget);
      expect(find.text('Driving licence'), findsOneWidget);
      final Object? problem = tester.takeException();
      expect(problem, isNull, reason: problem is FlutterError ? problem.toStringDeep() : null);

      final List<String> calls = <String>[];
      await tester.pumpWidget(MaterialApp(
        home: OpenOrdersScreen(
          key: const ValueKey<String>('open'),
          api: api(<String, dynamic>{
            'online': true,
            'orders': <Object>[
              <String, dynamic>{'_id': 'o1', 'pickupArea': 'Nassarawa, KANO', 'destinationArea': 'Fagge, KANO', 'packageCategory': 'GENERAL', 'deliveryFee': 1500, 'createdAt': '2026-12-26T10:00:00Z'},
            ],
          }, calls),
        ),
      ));
      await tester.pumpAndSettle();
      expect(find.text('Fee: ₦1500'), findsOneWidget);
      await tester.ensureVisible(find.text('Accept Order'));
      await tester.tap(find.text('Accept Order'));
      await tester.pumpAndSettle();
      expect(calls, contains('POST /api/rider-network/marketplace/o1/accept'));

      await tester.pumpWidget(MaterialApp(
        home: RemittanceScreen(
          key: const ValueKey<String>('cash'),
          api: api(<String, dynamic>{
            'orders': <Object>[
              <String, dynamic>{'_id': 'o2', 'trackingNumber': 'SP-DELIVERY-WITH-A-VERY-LONG-NUMBER', 'deliveryFee': 3200, 'paymentStatus': 'UNPAID'},
            ],
          }, calls),
        ),
      ));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Remit'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), 'TRF-9');
      await tester.tap(find.text('Submit'));
      await tester.pumpAndSettle();
      expect(calls, contains('POST /api/rider-network/deliveries/o2/remittance'));
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox());
    });
  }
}
