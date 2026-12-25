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

/// Fits a page to the printer: trims equal side margins, or scales down when
/// the content itself is wider than the print head.
RasterPage fitToWidth(RasterPage page, int maxDots) {
  if (page.width <= maxDots) return page;
  final bool trim = page.width - maxDots <= page.width * 0.2;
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

/// ESC/POS raster job (XP-80T and compatible USB, network and Bluetooth printers).
Uint8List escPosJob(List<RasterPage> pages, String size) {
  final BytesBuilder job = BytesBuilder();
  job.add(const <int>[0x1b, 0x40]); // initialise
  for (final RasterPage raw in pages) {
    final RasterPage page = fitToWidth(raw, printableDots(size));
    final int rowBytes = (page.width + 7) ~/ 8;
    final Uint8List bits = packBits(page);
    // Short bands: small printer buffers drop very tall images.
    for (int top = 0; top < page.height; top += 128) {
      final int rows = math.min(128, page.height - top);
      job.add(<int>[0x1d, 0x76, 0x30, 0, rowBytes & 0xff, rowBytes >> 8, rows & 0xff, rows >> 8]);
      job.add(Uint8List.sublistView(bits, top * rowBytes, (top + rows) * rowBytes));
    }
    job.add(const <int>[0x1b, 0x64, 0x03, 0x1d, 0x56, 0x42, 0x00]); // feed and cut
  }
  return job.toBytes();
}

/// TSPL job for label printers. TSPL prints the 0 bits, so the image is inverted.
Uint8List tsplJob(List<RasterPage> pages, String size) {
  final BytesBuilder job = BytesBuilder();
  void line(String command) => job.add(ascii.encode('$command\r\n'));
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
