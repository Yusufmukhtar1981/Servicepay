import 'dart:typed_data';

import 'delivery_document_actions_stub.dart'
    if (dart.library.html) 'delivery_document_actions_web.dart'
    if (dart.library.io) 'delivery_document_actions_io.dart' as impl;

Future<String> downloadCustomerDeliveryPdf(Uint8List bytes, String filename) =>
    impl.downloadCustomerDeliveryPdf(bytes, filename);

Future<String> shareCustomerDeliveryPdf(
  Uint8List bytes,
  String filename, {
  required String title,
  required String text,
}) =>
    impl.shareCustomerDeliveryPdf(bytes, filename, title: title, text: text);

Future<String> printCustomerDeliveryDocument({
  required Uint8List pdfBytes,
  required String htmlContent,
  required String jobName,
}) =>
    impl.printCustomerDeliveryDocument(
      pdfBytes: pdfBytes,
      htmlContent: htmlContent,
      jobName: jobName,
    );
