import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:servicepay_app/widgets/delivery_document_dialog.dart';

void main() {
  testWidgets('DeliveryDocumentDialog supports Receipt/Waybill toggle, A4/80mm/58mm, Download, Share, and Print', (WidgetTester tester) async {
    final List<String> calls = <String>[];

    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: DeliveryDocumentDialog(
            delivery: const <String, dynamic>{
              '_id': 'del_123',
              'trackingNumber': 'SPD-20261220-CUST1',
              'orderSource': 'ONLINE_APP',
              'status': 'IN_TRANSIT',
              'paymentStatus': 'PAID',
              'senderName': 'Musa Bello',
              'senderPhone': '08030001111',
              'pickupAddress': '12 Ahmadu Bello Way, Kano',
              'receiverName': 'Zainab Ali',
              'receiverPhone': '08090002222',
              'deliveryAddress': '45 Zoo Road, Kano',
              'deliveryFee': 2500,
              'officeSnapshot': <String, dynamic>{
                'name': 'Kano Central Delivery Office',
                'contactPhone': '08030009999',
              },
              'managerSnapshot': <String, dynamic>{
                'fullName': 'Amina Yusuf',
              },
            },
            pdfFetcher: (String id, {required bool waybill, required String format}) async {
              calls.add('pdf:$id:${waybill ? 'waybill' : 'receipt'}:$format');
              return Uint8List.fromList('%PDF-1.7\n%%EOF'.codeUnits);
            },
            htmlFetcher: (String id, {required bool waybill, required String format}) async {
              calls.add('html:$id:${waybill ? 'waybill' : 'receipt'}:$format');
              return '<html><body>SERVICEPAY RECEIPT</body></html>';
            },
            downloadAction: (Uint8List bytes, String filename) async {
              calls.add('download:$filename:${bytes.length}');
              return 'PDF downloaded: $filename';
            },
            shareAction: (Uint8List bytes, String filename, {required String title, required String text}) async {
              calls.add('share:$filename:${bytes.length}');
              return 'PDF shared successfully.';
            },
            printAction: ({required Uint8List pdfBytes, required String htmlContent, required String jobName}) async {
              calls.add('print:$jobName');
              return 'Print preview opened.';
            },
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.textContaining('Kano Central Delivery Office'), findsOneWidget);
    expect(find.textContaining('Amina Yusuf'), findsOneWidget);
    expect(find.text('A4 Paper'), findsOneWidget);
    expect(find.text('80mm Thermal'), findsOneWidget);
    expect(find.text('58mm Thermal'), findsOneWidget);

    await tester.tap(find.text('Download PDF'));
    await tester.pumpAndSettle();
    expect(find.textContaining('PDF downloaded: servicepay-receipt-SPD-20261220-CUST1-a4.pdf'), findsOneWidget);

    await tester.tap(find.text('80mm Thermal'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Share Receipt'));
    await tester.pumpAndSettle();
    expect(find.text('PDF shared successfully.'), findsOneWidget);

    await tester.tap(find.text('Waybill'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('58mm Thermal'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Print Receipt'));
    await tester.pumpAndSettle();
    expect(find.text('Print preview opened.'), findsOneWidget);

    expect(calls.any((c) => c.startsWith('download:servicepay-receipt-SPD-20261220-CUST1-a4.pdf')), isTrue);
    expect(calls.any((c) => c.startsWith('share:servicepay-receipt-SPD-20261220-CUST1-80mm.pdf')), isTrue);
    expect(calls.any((c) => c.startsWith('print:ServicePay-Waybill-SPD-20261220-CUST1')), isTrue);
  });
}
