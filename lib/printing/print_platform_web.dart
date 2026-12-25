// ignore_for_file: deprecated_member_use, avoid_web_libraries_in_flutter

import 'dart:async';
import 'dart:html' as html;
import 'dart:js_interop';
import 'dart:js_interop_unsafe';
import 'dart:typed_data';

import 'printer_commands.dart';
import 'printer_device.dart';

/// Browsers print through the operating system's printer drivers.
const bool directPrintingSupported = false;

Never _unsupported() => throw StateError('Choose the printer in your browser print window.');

String _url(Uint8List pdf) => html.Url.createObjectUrlFromBlob(html.Blob(<Object>[pdf], 'application/pdf'));

Future<String> systemPrint(Uint8List pdf, String name) async {
  final html.IFrameElement frame = html.IFrameElement()
    ..style.position = 'fixed'
    ..style.right = '0'
    ..style.bottom = '0'
    ..style.width = '1px'
    ..style.height = '1px'
    ..style.border = '0'
    ..src = _url(pdf);
  final Completer<void> loaded = Completer<void>();
  frame.onLoad.first.then((_) {
    if (!loaded.isCompleted) loaded.complete();
  });
  html.document.body?.append(frame);
  try {
    await loaded.future.timeout(const Duration(seconds: 8));
    await Future<void>.delayed(const Duration(milliseconds: 300));
    final JSObject window = (frame as JSObject).getProperty<JSObject>('contentWindow'.toJS);
    window.callMethod<JSAny?>('focus'.toJS);
    window.callMethod<JSAny?>('print'.toJS);
  } catch (_) {
    throw StateError('This browser could not open printing. Use Preview or Download PDF.');
  } finally {
    Timer(const Duration(minutes: 2), frame.remove);
  }
  return 'Print window opened. Check the printer for the paper.';
}

Future<String> savePdf(Uint8List pdf, String name) async {
  final html.AnchorElement anchor = html.AnchorElement(href: _url(pdf))
    ..download = name
    ..style.display = 'none';
  html.document.body?.append(anchor);
  anchor.click();
  anchor.remove();
  return 'PDF downloaded: $name';
}

Future<String> sharePdf(Uint8List pdf, String name) async {
  try {
    final JSObject navigator = globalContext.getProperty<JSObject>('navigator'.toJS);
    if (navigator.has('canShare')) {
      final html.File file = html.File(<Object>[pdf], name, <String, Object>{'type': 'application/pdf'});
      final JSObject data = JSObject()
        ..setProperty('title'.toJS, name.toJS)
        ..setProperty('files'.toJS, <JSAny>[file as JSAny].toJS);
      if (navigator.callMethod<JSBoolean>('canShare'.toJS, data).toDart) {
        await navigator.callMethod<JSPromise<JSAny?>>('share'.toJS, data).toDart;
        return 'PDF shared.';
      }
    }
  } catch (error) {
    if ('$error'.contains('AbortError')) throw StateError('Share cancelled.');
  }
  await savePdf(pdf, name);
  return 'This browser cannot share files. The PDF was downloaded.';
}

Future<void> openPreview(Uint8List pdf) async {
  html.window.open(_url(pdf), '_blank');
}

Future<List<PrinterDevice>> listPrinters(String connection) async => _unsupported();
Future<List<RasterPage>> rasterize(Uint8List pdf) async => _unsupported();
Future<List<Uint8List>> previewImages(Uint8List pdf) async => const <Uint8List>[];
Future<void> sendToPrinter(String connection, String address, Uint8List bytes) async => _unsupported();
