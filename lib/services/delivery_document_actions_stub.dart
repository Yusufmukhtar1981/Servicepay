import 'dart:typed_data';

Future<String> downloadCustomerDeliveryPdf(Uint8List bytes, String filename) async {
  if (bytes.isEmpty) throw StateError('Generated PDF is empty.');
  return 'PDF prepared ($filename).';
}

Future<String> shareCustomerDeliveryPdf(
  Uint8List bytes,
  String filename, {
  required String title,
  required String text,
}) async {
  if (bytes.isEmpty) throw StateError('Generated PDF is empty.');
  return 'PDF ready to share ($filename).';
}

Future<String> printCustomerDeliveryDocument({
  required Uint8List pdfBytes,
  required String htmlContent,
  required String jobName,
}) async {
  if (pdfBytes.isEmpty && htmlContent.trim().isEmpty) {
    throw StateError('Printable document is empty.');
  }
  return 'Print preview prepared.';
}
