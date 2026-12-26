import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:servicepay_app/printing/print_client.dart';
import 'package:servicepay_app/printing/print_platform_io.dart' show sendOverNetwork;
import 'package:servicepay_app/printing/print_settings.dart';
import 'package:servicepay_app/printing/print_sheet.dart';
import 'package:servicepay_app/printing/printer_commands.dart';
import 'package:servicepay_app/printing/printer_settings_screen.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// A page whose first dot in each row is black, the rest white.
RasterPage page(int width, int height, {int blackColumn = 0}) {
  final Uint8List gray = Uint8List(width * height)..fillRange(0, width * height, 255);
  for (int y = 0; y < height; y++) {
    gray[y * width + blackColumn] = 0;
  }
  return RasterPage(width, height, gray);
}

PrintClient client(MockClient mock) => PrintClient(scope: 'delivery', tokenLoader: () async => 't', baseUrl: 'https://api.test/api', client: mock);

void main() {
  setUp(() => SharedPreferences.setMockInitialValues(<String, Object>{}));

  test('paper margins are trimmed to the print head without scaling', () {
    final RasterPage out = fitToWidth(page(640, 10, blackColumn: 32), 576);
    expect(<int>[out.width, out.height, out.gray[0]], <int>[576, 10, 0]);
    final RasterPage narrow = fitToWidth(page(464, 10, blackColumn: 40), 384);
    expect(<int>[narrow.width, narrow.gray[0]], <int>[384, 0]);
  });

  test('ESC/POS job initialises, sends banded raster and cuts each page', () {
    final Uint8List job = escPosJob(<RasterPage>[page(576, 130), page(576, 4)], '80mm');
    expect(job.sublist(0, 12), <int>[0x1b, 0x40, 0x1c, 0x2e, 0x1d, 0x76, 0x30, 0, 72, 0, 128, 0]);
    expect(job[12], 0x80);
    const List<int> cut = <int>[0x1d, 0x56, 0x42, 0x00];
    int cuts = 0;
    for (int i = 0; i + 4 <= job.length; i++) {
      if (job[i] == cut[0] && job[i + 1] == cut[1] && job[i + 2] == cut[2] && job[i + 3] == cut[3]) cuts++;
    }
    expect(cuts, 2);
    expect(job.length, 4 + (8 + 72 * 128) + (8 + 72 * 2) + 7 + (8 + 72 * 4) + 7);
  });

  test('TSPL label job is sized in millimetres and inverts the image', () {
    final Uint8List job = tsplJob(<RasterPage>[page(800, 8)], '100x150');
    final String text = latin1.decode(job);
    expect(text, startsWith('SIZE 100 mm,1 mm\r\n'));
    expect(text, contains('BITMAP 0,0,100,8,0,'));
    expect(text, endsWith('PRINT 1,1\r\n'));
    expect(job[text.indexOf('0,0,100,8,0,') + 12], 0x7f);
  });

  test('network printing delivers the exact bytes, and reports an unreachable printer', () async {
    final ServerSocket server = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
    final Future<List<int>> received = server.first.then((Socket s) => s.fold<List<int>>(<int>[], (all, chunk) => all..addAll(chunk)));
    final Uint8List job = escPosJob(<RasterPage>[page(576, 300)], '80mm');
    final int port = server.port;
    await sendOverNetwork('127.0.0.1:$port', job);
    expect(await received, job);
    await server.close();
    await expectLater(sendOverNetwork('127.0.0.1:$port', job), throwsStateError);
    await expectLater(sendOverNetwork('', job), throwsStateError);
  });

  testWidgets('print panel offers every document, reprint, download and share', (WidgetTester tester) async {
    final List<String> requests = <String>[];
    final PrintClient c = client(MockClient((http.Request r) async {
      requests.add('${r.method} ${r.url.path}');
      return http.Response(jsonEncode(<String, Object>{'data': <Object>[<String, Object>{'action': 'DOCUMENT_PRINT', 'metadata': <String, Object>{'docType': 'receipt', 'result': 'sent'}}]}), 200);
    }));
    await tester.pumpWidget(MaterialApp(home: Scaffold(body: PrintPanel(client: c, deliveryId: 'd1', tracking: 'SPD-1'))));
    await tester.pumpAndSettle();
    expect(find.text('Reprint Receipt'), findsOneWidget);
    for (final String label in <String>['Waybill', 'Parcel Label', 'Barcode & QR Code', 'Download PDF', 'Share Receipt', 'Preview']) {
      expect(find.text(label), findsOneWidget, reason: label);
    }
    await tester.tap(find.text('Parcel Label'));
    await tester.pumpAndSettle();
    expect(find.text('Print Parcel Label'), findsOneWidget);
    expect(find.text('Label 100 x 150mm'), findsOneWidget);
    expect(requests, <String>['GET /api/printing/delivery/d1/events'], reason: 'opening never creates or changes anything');
  });

  testWidgets('a refused document shows the server message and records a failed attempt', (WidgetTester tester) async {
    final List<String> posted = <String>[];
    final PrintClient c = client(MockClient((http.Request r) async {
      if (r.method == 'POST') posted.add(r.body);
      if (r.url.path.endsWith('document.pdf')) return http.Response(jsonEncode(<String, String>{'message': 'Not authorised.'}), 403);
      return http.Response('{"data":[]}', 200);
    }));
    await tester.pumpWidget(MaterialApp(home: Scaffold(body: PrintPanel(client: c, deliveryId: 'd1', tracking: 'SPD-1'))));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Print Receipt'));
    await tester.pumpAndSettle();
    expect(find.text('Not authorised.'), findsOneWidget);
    expect(posted.single, contains('"result":"failed"'));
  });

  testWidgets('printer settings are saved on the device', (WidgetTester tester) async {
    await tester.binding.setSurfaceSize(const Size(420, 1200));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(MaterialApp(home: PrinterSettingsScreen(client: client(MockClient((_) async => http.Response('', 200))))));
    await tester.pumpAndSettle();
    expect(find.text('Test Print'), findsOneWidget);
    await tester.tap(find.text('Print automatically after registering a delivery'));
    await tester.tap(find.text('Save preferences'));
    await tester.pumpAndSettle();
    expect((await PrintSettings.load()).autoPrint, isTrue);
  });
}
