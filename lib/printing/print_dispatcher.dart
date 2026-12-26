import 'dart:typed_data';

import '../services/delivery_document_actions.dart';

import 'print_platform.dart' as platform;
import 'print_settings.dart';
import 'printer_commands.dart';

class PrintOutcome {
  const PrintOutcome(this.message, {required this.method, required this.result});
  final String message;
  final String method;

  /// sent (bytes accepted by the printer link) or dialog_opened. Never "printed".
  final String result;
}

/// TSPL is only for die-cut label stock. Receipt rolls always use ESC/POS,
/// because a receipt printer prints TSPL commands as random characters.
bool usesTspl(String size, PrintSettings settings) =>
    settings.language == 'tspl' && const <String>['100x150', '100x100', '80x50'].contains(size);

bool _sending = false;

/// One direct job at a time, so repeated taps cannot print duplicates.
Future<T> _exclusive<T>(Future<T> Function() work) async {
  if (_sending) throw StateError('A print job is already being sent. Please wait.');
  _sending = true;
  try {
    return await work();
  } finally {
    _sending = false;
  }
}

Future<PrintOutcome> _sendDirect(List<RasterPage> pages, String size, PrintSettings settings) async {
  final Uint8List job = usesTspl(size, settings)
      ? tsplJob(pages, size)
      : escPosJob(pages, size, paper: settings.receiptSize);
  await platform.sendToPrinter(settings.connection, settings.printerAddress, job);
  return PrintOutcome('Sent to the printer. Check that the paper came out.', method: settings.connection, result: 'sent');
}

/// Short plain-text test for a direct connection, before any graphics.
Future<PrintOutcome> dispatchTextTest(PrintSettings settings) => _exclusive(() async {
      await platform.sendToPrinter(settings.connection, settings.printerAddress, escPosTextTest());
      return PrintOutcome('Text test sent. You should see four readable lines.', method: settings.connection, result: 'sent');
    });

/// For the older delivery document dialog: thermal pages follow the saved
/// direct connection; A4 pages and system printing use the operating system.
Future<String> printDeliveryDocument({required Uint8List pdfBytes, required String htmlContent, required String jobName}) async {
  if (platform.directPrintingSupported) {
    final PrintSettings settings = await PrintSettings.load();
    if (settings.connection != 'system') {
      return _exclusive(() async {
        final List<RasterPage> pages = await platform.rasterize(pdfBytes);
        // A4 and larger pages are wider than any roll or label (100mm = 800 dots).
        if (pages.any((RasterPage p) => p.width > 900)) {
          return printCustomerDeliveryDocument(pdfBytes: pdfBytes, htmlContent: htmlContent, jobName: jobName);
        }
        final String size = pages.first.width < 500 ? '58mm' : '80mm';
        return (await _sendDirect(pages, size, settings)).message;
      });
    }
  }
  return printCustomerDeliveryDocument(pdfBytes: pdfBytes, htmlContent: htmlContent, jobName: jobName);
}

/// Sends a prepared PDF using the saved connection.
Future<PrintOutcome> dispatchPrint(Uint8List pdf, String size, String name, PrintSettings settings) async {
  // A4 goes through the operating system driver.
  if (settings.connection == 'system' || size == 'a4' || !platform.directPrintingSupported) {
    final String message = await platform.systemPrint(pdf, name);
    return PrintOutcome(message, method: 'system', result: 'dialog_opened');
  }
  return _exclusive(() async => _sendDirect(await platform.rasterize(pdf), size, settings));
}
