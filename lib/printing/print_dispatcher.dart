import 'dart:typed_data';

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

/// Sends a prepared PDF using the saved connection.
Future<PrintOutcome> dispatchPrint(Uint8List pdf, String size, String name, PrintSettings settings) async {
  // A4 goes through the operating system driver.
  if (settings.connection == 'system' || size == 'a4' || !platform.directPrintingSupported) {
    final String message = await platform.systemPrint(pdf, name);
    return PrintOutcome(message, method: 'system', result: 'dialog_opened');
  }
  final List<RasterPage> pages = await platform.rasterize(pdf);
  final Uint8List job = settings.language == 'tspl' ? tsplJob(pages, size) : escPosJob(pages, size);
  await platform.sendToPrinter(settings.connection, settings.printerAddress, job);
  return PrintOutcome('Sent to the printer. Check that the paper came out.', method: settings.connection, result: 'sent');
}
