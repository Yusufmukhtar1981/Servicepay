import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:servicepay_app/printing/print_dispatcher.dart';
import 'package:servicepay_app/printing/print_settings.dart';
import 'package:servicepay_app/printing/printer_commands.dart';

RasterPage solid(int width, int height) => RasterPage(width, height, Uint8List(width * height));

/// Row widths, in bytes, of every raster band in a job.
List<int> rowBytes(Uint8List job) {
  final List<int> found = <int>[];
  for (int i = 4; i + 8 <= job.length && job[i] == 0x1d && job[i + 1] == 0x76;) {
    final int w = job[i + 4] | (job[i + 5] << 8), h = job[i + 6] | (job[i + 7] << 8);
    found.add(w);
    i += 8 + w * h;
  }
  return found;
}

void main() {
  test('label and barcode stock never exceed the 576-dot XP-80T head', () {
    for (final (String size, int width) in <(String, int)>[('100x150', 799), ('100x100', 799), ('80x50', 639), ('80mm', 639)]) {
      final Uint8List job = escPosJob(<RasterPage>[solid(width, 40)], size);
      expect(rowBytes(job), everyElement(72), reason: size);
      assertPrinterSafe(job);
    }
    expect(rowBytes(escPosJob(<RasterPage>[solid(639, 40)], '80mm', paper: '58mm')), everyElement(48));
  });

  test('margins holding content are scaled, not cut off', () {
    final RasterPage page = solid(640, 8);
    page.gray.fillRange(0, page.gray.length, 255);
    page.gray[5] = 0;
    expect(fitToWidth(page, 576).gray.sublist(0, 6), contains(0));
  });

  test('PDF, HTML, Base64, images and stray bytes are refused', () {
    final String pdf = '%PDF-1.7\n1 0 obj\nstream\n';
    for (final List<int> raw in <List<int>>[
      utf8.encode(pdf),
      utf8.encode('<!DOCTYPE html><html></html>'),
      utf8.encode(base64.encode(utf8.encode(pdf))),
      <int>[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a],
      <int>[0x1b, 0x40, 0x1c, 0x2e, ...utf8.encode(pdf), 0x00, 0xff],
      <int>[0x1b, 0x40, 0x1c, 0x2e, ...utf8.encode('${base64.encode(List<int>.filled(300, 7))}\n')],
      <int>[...escPosJob(<RasterPage>[solid(576, 4)], '80mm'), 0x00],
      escPosJob(<RasterPage>[solid(576, 4)], '80mm').sublist(0, 40),
    ]) {
      expect(() => assertPrinterSafe(Uint8List.fromList(raw)), throwsStateError);
    }
  });

  test('text test is short, plain, initialised and cut once', () {
    final Uint8List job = escPosTextTest();
    assertPrinterSafe(job);
    expect(job.length, lessThan(160));
    expect(job.sublist(0, 4), <int>[0x1b, 0x40, 0x1c, 0x2e]);
    expect(job.sublist(job.length - 4), <int>[0x1d, 0x56, 0x42, 0x00]);
  });

  test('runaway lengths are refused before anything is sent', () {
    expect(() => escPosJob(<RasterPage>[solid(576, maxPageRows + 1)], '80mm'), throwsStateError);
    expect(() => escPosJob(List<RasterPage>.filled(5, solid(576, maxPageRows)), '80mm'), throwsStateError);
    expect(() => escPosJob(<RasterPage>[], '80mm'), throwsStateError);
  });

  test('TSPL applies only to die-cut labels, never to receipt rolls', () {
    final PrintSettings tspl = PrintSettings(language: 'tspl');
    expect(usesTspl('80mm', tspl), isFalse);
    expect(usesTspl('58mm', tspl), isFalse);
    expect(usesTspl('100x150', tspl), isTrue);
    expect(usesTspl('100x150', PrintSettings()), isFalse);
  });
}
