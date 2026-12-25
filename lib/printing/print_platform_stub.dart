import 'dart:typed_data';

import 'printer_commands.dart';
import 'printer_device.dart';

const bool directPrintingSupported = false;

Never _unsupported() => throw StateError('This is not available on this device.');

Future<String> systemPrint(Uint8List pdf, String name) async => _unsupported();
Future<String> savePdf(Uint8List pdf, String name) async => _unsupported();
Future<String> sharePdf(Uint8List pdf, String name) async => _unsupported();
Future<List<PrinterDevice>> listPrinters(String connection) async => _unsupported();
Future<List<RasterPage>> rasterize(Uint8List pdf) async => _unsupported();
Future<List<Uint8List>> previewImages(Uint8List pdf) async => _unsupported();
Future<void> openPreview(Uint8List pdf) async => _unsupported();
Future<void> sendToPrinter(String connection, String address, Uint8List bytes) async => _unsupported();
