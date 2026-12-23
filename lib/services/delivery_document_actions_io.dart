import 'dart:io';

import 'package:flutter/services.dart';
import 'package:path_provider/path_provider.dart';
import 'package:share_plus/share_plus.dart';

const MethodChannel _nativePrintChannel = MethodChannel('servicepay/native_print');

String _safePdfName(String raw) {
  final cleaned = raw.trim().replaceAll(RegExp(r'[^A-Za-z0-9._-]'), '_');
  if (cleaned.isEmpty) return 'servicepay-delivery-receipt.pdf';
  return cleaned.toLowerCase().endsWith('.pdf') ? cleaned : '$cleaned.pdf';
}

bool _isValidPdf(Uint8List bytes) =>
    bytes.length >= 5 &&
    bytes[0] == 0x25 &&
    bytes[1] == 0x50 &&
    bytes[2] == 0x44 &&
    bytes[3] == 0x46;

Future<String> downloadCustomerDeliveryPdf(Uint8List bytes, String filename) async {
  if (!_isValidPdf(bytes)) {
    throw StateError('Received invalid PDF data from server.');
  }
  final safeName = _safePdfName(filename);

  if (Platform.isAndroid) {
    try {
      final tempDir = await getTemporaryDirectory();
      final tempFile = File('${tempDir.path}/$safeName');
      await tempFile.writeAsBytes(bytes, flush: true);
      final String? savedLocation = await _nativePrintChannel
          .invokeMethod<String>(
            'savePdfToDownloads',
            <String, dynamic>{
              'filePath': tempFile.path,
              'fileName': safeName,
            },
          )
          .timeout(const Duration(seconds: 12));
      if (savedLocation != null && savedLocation.trim().isNotEmpty) {
        return 'PDF saved to Downloads: $safeName';
      }
    } on MissingPluginException {
      // Fall back to app-accessible storage below
    } catch (_) {
      // Fall back to app-accessible storage below
    }
  }

  Directory? targetDir;
  if (Platform.isAndroid) {
    try {
      targetDir = await getExternalStorageDirectory();
    } catch (_) {}
  }
  targetDir ??= await getApplicationDocumentsDirectory();
  final file = File('${targetDir.path}/$safeName');
  await file.writeAsBytes(bytes, flush: true);
  return 'PDF saved: $safeName';
}

Future<String> shareCustomerDeliveryPdf(
  Uint8List bytes,
  String filename, {
  required String title,
  required String text,
}) async {
  if (!_isValidPdf(bytes)) {
    throw StateError('Received invalid PDF data from server.');
  }
  final safeName = _safePdfName(filename);
  final tempDir = await getTemporaryDirectory();
  final file = File('${tempDir.path}/$safeName');
  await file.writeAsBytes(bytes, flush: true);

  await SharePlus.instance.share(
    ShareParams(
      title: title,
      subject: title,
      text: text,
      files: <XFile>[
        XFile(file.path, mimeType: 'application/pdf', name: safeName),
      ],
      fileNameOverrides: <String>[safeName],
    ),
  );
  return 'PDF share sheet opened ($safeName).';
}

Future<String> printCustomerDeliveryDocument({
  required Uint8List pdfBytes,
  required String htmlContent,
  required String jobName,
}) async {
  if (!_isValidPdf(pdfBytes)) {
    throw StateError('Received invalid PDF data for printing.');
  }
  final safeName = _safePdfName(jobName);
  final tempDir = await getTemporaryDirectory();
  final file = File('${tempDir.path}/$safeName');
  await file.writeAsBytes(pdfBytes, flush: true);

  if (Platform.isAndroid) {
    try {
      final bool? started = await _nativePrintChannel
          .invokeMethod<bool>(
            'printPdf',
            <String, dynamic>{
              'filePath': file.path,
              'jobName': jobName,
            },
          )
          .timeout(const Duration(seconds: 12));
      if (started == true) {
        return 'Android print preview opened.';
      }
    } on MissingPluginException {
      // Fallback below opens Android share sheet so user can pick any printer app.
    } catch (_) {
      // Fallback below
    }
  }

  await SharePlus.instance.share(
    ShareParams(
      title: 'Print $jobName',
      text: 'Open with your printer app to print $jobName',
      files: <XFile>[
        XFile(file.path, mimeType: 'application/pdf', name: safeName),
      ],
      fileNameOverrides: <String>[safeName],
    ),
  );
  return 'Select your printer app to print $safeName.';
}
