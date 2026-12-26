import 'dart:convert';
import 'dart:math' as math;
import 'dart:typed_data';

/// One rendered PDF page at 203 dpi, one byte per pixel (0 black, 255 white).
class RasterPage {
  const RasterPage(this.width, this.height, this.gray);
  final int width;
  final int height;
  final Uint8List gray;
}

/// Widest dot line each paper size can print at 203 dpi.
int printableDots(String size) => const <String, int>{
      '58mm': 384,
      '80mm': 576,
      '80x50': 640,
      '100x100': 800,
      '100x150': 800,
      'a4': 576,
    }[size] ??
    576;

/// Dot width of an ESC/POS roll printer head: 72mm on 80mm paper (XP-80T),
/// 48mm on 58mm paper. A wider raster row corrupts the printout.
int headDots(String paper) => paper == '58mm' ? 384 : 576;

/// Longest single document and longest whole job, in dot rows (8 per mm).
const int maxPageRows = 4000;
const int maxJobRows = 16000;

bool _blankColumns(RasterPage page, int from, int to) {
  for (int y = 0; y < page.height; y++) {
    for (int x = from; x < to; x++) {
      if (page.gray[y * page.width + x] < 160) return false;
    }
  }
  return true;
}

/// Fits a page to the printer: trims equal blank side margins, or scales down
/// when the content itself is wider than the print head.
RasterPage fitToWidth(RasterPage page, int maxDots) {
  if (page.width <= maxDots) return page;
  final int cut = (page.width - maxDots) ~/ 2;
  final bool trim = page.width - maxDots <= page.width * 0.2 &&
      _blankColumns(page, 0, cut) &&
      _blankColumns(page, cut + maxDots, page.width);
  final int height = trim ? page.height : (page.height * maxDots / page.width).round();
  final Uint8List out = Uint8List(maxDots * height);
  final int left = (page.width - maxDots) ~/ 2;
  final double scale = page.width / maxDots;
  for (int y = 0; y < height; y++) {
    for (int x = 0; x < maxDots; x++) {
      if (trim) {
        out[y * maxDots + x] = page.gray[y * page.width + left + x];
      } else {
        // Darkest pixel of the source block keeps thin barcode bars.
        int darkest = 255;
        final int y1 = math.min(page.height, ((y + 1) * scale).ceil());
        final int x1 = math.min(page.width, ((x + 1) * scale).ceil());
        for (int sy = (y * scale).floor(); sy < y1; sy++) {
          for (int sx = (x * scale).floor(); sx < x1; sx++) {
            darkest = math.min(darkest, page.gray[sy * page.width + sx]);
          }
        }
        out[y * maxDots + x] = darkest;
      }
    }
  }
  return RasterPage(maxDots, height, out);
}

/// Packs a page into 1 bit per pixel, MSB first, with 1 meaning black.
Uint8List packBits(RasterPage page) {
  final int rowBytes = (page.width + 7) ~/ 8;
  final Uint8List bits = Uint8List(rowBytes * page.height);
  for (int y = 0; y < page.height; y++) {
    for (int x = 0; x < page.width; x++) {
      if (page.gray[y * page.width + x] < 160) {
        bits[y * rowBytes + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  }
  return bits;
}

/// ESC @ (reset) and FS . (leave double-byte character mode).
const List<int> _escPosStart = <int>[0x1b, 0x40, 0x1c, 0x2e];
const List<int> _feedAndCut = <int>[0x1b, 0x64, 0x03, 0x1d, 0x56, 0x42, 0x00];

void _checkLength(List<RasterPage> pages) {
  final int total = pages.fold(0, (int sum, RasterPage p) => sum + p.height);
  if (pages.isEmpty || total == 0) throw StateError('The document is empty.');
  if (total > maxJobRows || pages.any((RasterPage p) => p.height > maxPageRows)) {
    throw StateError('This document is too long for a thermal printer. Nothing was sent.');
  }
}

/// ESC/POS raster job (XP-80T and compatible USB, network and Bluetooth printers).
/// [paper] is the roll loaded in the printer and limits the row width.
Uint8List escPosJob(List<RasterPage> pages, String size, {String paper = '80mm'}) {
  final int dots = math.min(printableDots(size), headDots(paper));
  final List<RasterPage> fitted = pages.map((RasterPage p) => fitToWidth(p, dots)).toList();
  _checkLength(fitted);
  final BytesBuilder job = BytesBuilder();
  job.add(_escPosStart);
  for (final RasterPage page in fitted) {
    final int rowBytes = (page.width + 7) ~/ 8;
    final Uint8List bits = packBits(page);
    // Short bands: small printer buffers drop very tall images.
    for (int top = 0; top < page.height; top += 128) {
      final int rows = math.min(128, page.height - top);
      job.add(<int>[0x1d, 0x76, 0x30, 0, rowBytes & 0xff, rowBytes >> 8, rows & 0xff, rows >> 8]);
      job.add(Uint8List.sublistView(bits, top * rowBytes, (top + rows) * rowBytes));
    }
    job.add(_feedAndCut);
  }
  return job.toBytes();
}

/// Plain ASCII test: no graphics, to prove the link and ESC/POS language first.
Uint8List escPosTextTest() {
  final BytesBuilder job = BytesBuilder();
  job.add(_escPosStart);
  job.add(ascii.encode('ServicePay text test\n'
      'If you can read this line, the\n'
      'connection and ESC/POS work.\n'
      '1234567890 ABCDEFGHIJ\n'));
  job.add(_feedAndCut);
  return job.toBytes();
}

bool _matches(Uint8List b, int at, List<int> expected) {
  if (at + expected.length > b.length) return false;
  for (int i = 0; i < expected.length; i++) {
    if (b[at + i] != expected[i]) return false;
  }
  return true;
}

/// Last check before any byte reaches a printer. Every byte of an ESC/POS job
/// must belong to a command this app generates, so PDF, HTML, Base64 or image
/// files can never be sent raw. TSPL jobs must start with their SIZE command.
void assertPrinterSafe(Uint8List job) {
  Never refuse() => throw StateError('This is not a valid printer job. Nothing was sent.');
  if (_matches(job, 0, 'SIZE '.codeUnits)) return;
  if (!_matches(job, 0, _escPosStart)) refuse();
  int i = _escPosStart.length;
  while (i < job.length) {
    if (_matches(job, i, const <int>[0x1d, 0x76, 0x30, 0]) && i + 8 <= job.length) {
      final int rowBytes = job[i + 4] | (job[i + 5] << 8);
      final int rows = job[i + 6] | (job[i + 7] << 8);
      final int next = i + 8 + rowBytes * rows;
      if (rowBytes < 1 || rowBytes > 72 || rows < 1 || next > job.length) refuse();
      i = next;
    } else if (_matches(job, i, _feedAndCut)) {
      i += _feedAndCut.length;
    } else if (job[i] == 0x0a || (job[i] >= 0x20 && job[i] < 0x7f)) {
      // Short text lines only; a document file has far longer printable runs.
      int end = i;
      while (end < job.length && job[end] != 0x0a && job[end] >= 0x20 && job[end] < 0x7f) {
        end++;
      }
      if (end - i > 48 || end >= job.length || job[end] != 0x0a) refuse();
      i = end + 1;
    } else {
      refuse();
    }
  }
}

/// TSPL job for label printers. TSPL prints the 0 bits, so the image is inverted.
Uint8List tsplJob(List<RasterPage> pages, String size) {
  final BytesBuilder job = BytesBuilder();
  void line(String command) => job.add(ascii.encode('$command\r\n'));
  _checkLength(pages);
  for (final RasterPage raw in pages) {
    final RasterPage page = fitToWidth(raw, printableDots(size));
    final int rowBytes = (page.width + 7) ~/ 8;
    final Uint8List bits = packBits(page);
    for (int i = 0; i < bits.length; i++) {
      bits[i] = ~bits[i] & 0xff;
    }
    line('SIZE ${(page.width / 8).round()} mm,${(page.height / 8).round()} mm');
    line('GAP 2 mm,0 mm');
    line('DIRECTION 1');
    line('CLS');
    job.add(ascii.encode('BITMAP 0,0,$rowBytes,${page.height},0,'));
    job.add(bits);
    line('');
    line('PRINT 1,1');
  }
  return job.toBytes();
}
