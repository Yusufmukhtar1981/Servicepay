import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:servicepay_app/widgets/delivery_document_dialog.dart';

void main() {
  final sampleOrder = <String, dynamic>{
    '_id': '65f000000000000000000099',
    'trackingNumber': 'SP-TEST-5601',
    'deliveryFee': 3500,
    'paymentStatus': 'PAID',
    'senderName': 'Musa Bello',
    'senderPhone': '08011112222',
    'receiverName': 'Amina Sani',
    'receiverPhone': '08033334444',
    'pickupAddress': 'Kano',
    'deliveryAddress': 'Abuja',
  };

  testWidgets('DeliveryDocumentDialog exposes 4 separate actions and Share Receipt shares actual PDF bytes',
      (WidgetTester tester) async {
    Uint8List? sharedBytes;
    String? sharedFilename;
    final fakePdf = Uint8List.fromList(<int>[0x25, 0x50, 0x44, 0x46, 0x2D, 0x31, 0x2E, 0x34]);

    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: DeliveryDocumentDialog(
            delivery: sampleOrder,
            pdfFetcher: (id, {required waybill, required format}) async => fakePdf,
            htmlFetcher: (id, {required waybill, required format}) async => '<html></html>',
            shareAction: (bytes, filename, {required title, required text}) async {
              sharedBytes = bytes;
              sharedFilename = filename;
              return 'PDF shared successfully.';
            },
            downloadAction: (bytes, filename) async => 'PDF downloaded.',
            printAction: ({required pdfBytes, required htmlContent, required jobName}) async => 'Print opened.',
          ),
        ),
      ),
    );

    expect(find.text('Share Receipt'), findsOneWidget);
    expect(find.text('Download PDF'), findsOneWidget);
    expect(find.text('Print Receipt'), findsOneWidget);
    expect(find.text('Share Tracking Link'), findsOneWidget);

    await tester.tap(find.text('Share Receipt'));
    await tester.pumpAndSettle();

    expect(sharedBytes, equals(fakePdf));
    expect(sharedFilename, contains('servicepay-receipt-SP-TEST-5601'));
    expect(find.text('PDF shared successfully.'), findsOneWidget);
  });

  testWidgets('DeliveryDocumentDialog converts TimeoutException into friendly message with Retry button',
      (WidgetTester tester) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: DeliveryDocumentDialog(
            delivery: sampleOrder,
            pdfFetcher: (id, {required waybill, required format}) async {
              throw TimeoutException('Future not completed', const Duration(seconds: 30));
            },
            shareAction: (bytes, filename, {required title, required text}) async => 'ok',
            downloadAction: (bytes, filename) async => 'ok',
            printAction: ({required pdfBytes, required htmlContent, required jobName}) async => 'ok',
          ),
        ),
      ),
    );

    await tester.tap(find.text('Download PDF'));
    await tester.pumpAndSettle();

    expect(find.textContaining('TimeoutException'), findsNothing);
    expect(find.textContaining('took too long to load'), findsOneWidget);
    expect(find.text('Retry'), findsOneWidget);
  });
}
