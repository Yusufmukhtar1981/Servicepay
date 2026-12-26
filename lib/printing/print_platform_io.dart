import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/services.dart';
import 'package:path_provider/path_provider.dart';

import '../services/delivery_document_actions.dart';
import 'printer_commands.dart';
import 'printer_device.dart';

const MethodChannel _channel = MethodChannel('servicepay/printer');

/// Direct USB, Bluetooth and network printing is implemented for Android.
final bool directPrintingSupported = Platform.isAndroid;

Future<String> _temp(Uint8List pdf) async {
  final Directory dir = await getTemporaryDirectory();
  final File file = File('${dir.path}/servicepay-print.pdf');
  await file.writeAsBytes(pdf, flush: true);
  return file.path;
}

Future<String> systemPrint(Uint8List pdf, String name) =>
    printCustomerDeliveryDocument(pdfBytes: pdf, htmlContent: '', jobName: name.replaceAll('.pdf', ''));

Future<String> savePdf(Uint8List pdf, String name) => downloadCustomerDeliveryPdf(pdf, name);

Future<String> sharePdf(Uint8List pdf, String name) =>
    shareCustomerDeliveryPdf(pdf, name, title: 'ServicePay delivery document', text: name);

String _message(PlatformException error) => error.message ?? 'The printer could not be reached.';

Future<T> _call<T>(String method, Map<String, Object?> args) async {
  try {
    final T? result = await _channel.invokeMethod<T>(method, args);
    return result as T;
  } on PlatformException catch (error) {
    throw StateError(_message(error));
  } on MissingPluginException {
    throw StateError('Direct printing needs the latest ServicePay Android app.');
  }
}

Future<List<PrinterDevice>> listPrinters(String connection) async {
  final List<Object?> found = await _call<List<Object?>>('list', <String, Object?>{'connection': connection});
  return found.map((Object? item) {
    final Map<Object?, Object?> map = item! as Map<Object?, Object?>;
    return PrinterDevice('${map['address']}', '${map['name']}');
  }).toList();
}

Future<List<RasterPage>> rasterize(Uint8List pdf) async {
  final List<Object?> pages = await _call<List<Object?>>('raster', <String, Object?>{'path': await _temp(pdf)});
  return pages.map((Object? item) {
    final Map<Object?, Object?> map = item! as Map<Object?, Object?>;
    return RasterPage(map['width']! as int, map['height']! as int, map['gray']! as Uint8List);
  }).toList();
}

Future<List<Uint8List>> previewImages(Uint8List pdf) async {
  if (!Platform.isAndroid) return const <Uint8List>[];
  final List<Object?> pages = await _call<List<Object?>>('preview', <String, Object?>{'path': await _temp(pdf)});
  return pages.cast<Uint8List>();
}

Future<void> openPreview(Uint8List pdf) async {}

/// "192.168.1.50" or "192.168.1.50:9100".
Future<void> sendOverNetwork(String address, Uint8List bytes) async {
  final List<String> parts = address.trim().split(':');
  final int port = parts.length > 1 ? int.tryParse(parts[1]) ?? 0 : 9100;
  if (parts.first.isEmpty || port < 1 || port > 65535) {
    throw StateError('Enter the printer IP address in Printer Settings.');
  }
  Socket? socket;
  try {
    socket = await Socket.connect(parts.first, port, timeout: const Duration(seconds: 6));
    socket.add(bytes);
    await socket.flush().timeout(const Duration(seconds: 20));
    await socket.close().timeout(const Duration(seconds: 10));
  } catch (_) {
    throw StateError('The network printer is not reachable. Check that it is on and on the same Wi-Fi or LAN.');
  } finally {
    socket?.destroy();
  }
}

Future<void> sendToPrinter(String connection, String address, Uint8List bytes) async {
  assertPrinterSafe(bytes);
  if (connection == 'network') return sendOverNetwork(address, bytes);
  if (address.isEmpty) throw StateError('Select a printer in Printer Settings.');
  await _call<bool>('send', <String, Object?>{'connection': connection, 'address': address, 'bytes': bytes});
}
