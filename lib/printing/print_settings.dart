import 'package:shared_preferences/shared_preferences.dart';

/// Printer preferences, stored on this device only.
class PrintSettings {
  PrintSettings({
    this.connection = 'system',
    this.printerAddress = '',
    this.printerName = '',
    this.language = 'escpos',
    this.receiptSize = '80mm',
    this.labelSize = '100x150',
    this.copies = 1,
    this.previewFirst = false,
    this.autoPrint = false,
    this.model = 'other',
  });

  /// system, usb, bluetooth or network.
  String connection;
  String printerAddress;
  String printerName;

  /// escpos (receipt printers) or tspl (label printers).
  String language;
  String receiptSize;
  String labelSize;
  int copies;
  bool previewFirst;
  bool autoPrint;

  /// Which printer the user said they have; fills in paper and language.
  String model;

  static const Map<String, String> models = <String, String>{
    'other': 'Other / not listed',
    'xp80t': 'Xprinter XP-80T (80mm receipt)',
    'escpos80': 'Other 80mm ESC/POS receipt printer',
    'escpos58': '58mm ESC/POS receipt printer',
    'tspl': 'TSPL label printer',
    'a4': 'A4 office printer',
  };

  void applyModel(String value) {
    model = value;
    if (value == 'xp80t' || value == 'escpos80') {
      language = 'escpos';
      receiptSize = '80mm';
      labelSize = '80mm';
    } else if (value == 'escpos58') {
      language = 'escpos';
      receiptSize = '58mm';
      labelSize = '58mm';
    } else if (value == 'tspl') {
      language = 'tspl';
      labelSize = '100x150';
    } else if (value == 'a4') {
      connection = 'system';
      receiptSize = 'a4';
      labelSize = 'a4';
    }
  }

  static const List<String> receiptSizes = <String>['80mm', '58mm', 'a4'];
  static const List<String> labelSizes = <String>['100x150', '100x100', '80x50', '80mm', '58mm', 'a4'];

  static String sizeName(String size) => const <String, String>{
        'a4': 'A4',
        '80mm': '80mm thermal',
        '58mm': '58mm thermal',
        '100x150': 'Label 100 x 150mm',
        '100x100': 'Label 100 x 100mm',
        '80x50': 'Label 80 x 50mm',
      }[size] ??
      size;

  static Future<PrintSettings> load() async {
    final SharedPreferences p = await SharedPreferences.getInstance();
    String pick(String key, List<String> allowed) {
      final String? v = p.getString(key);
      return allowed.contains(v) ? v! : allowed.first;
    }

    return PrintSettings(
      connection: pick('print.connection', const <String>['system', 'usb', 'bluetooth', 'network']),
      printerAddress: p.getString('print.address') ?? '',
      printerName: p.getString('print.name') ?? '',
      language: pick('print.language', const <String>['escpos', 'tspl']),
      receiptSize: pick('print.receiptSize', receiptSizes),
      labelSize: pick('print.labelSize', labelSizes),
      copies: (p.getInt('print.copies') ?? 1).clamp(1, 10),
      previewFirst: p.getBool('print.preview') ?? false,
      autoPrint: p.getBool('print.auto') ?? false,
      model: models.containsKey(p.getString('print.model')) ? p.getString('print.model')! : 'other',
    );
  }

  Future<void> save() async {
    final SharedPreferences p = await SharedPreferences.getInstance();
    await p.setString('print.connection', connection);
    await p.setString('print.address', printerAddress);
    await p.setString('print.name', printerName);
    await p.setString('print.language', language);
    await p.setString('print.receiptSize', receiptSize);
    await p.setString('print.labelSize', labelSize);
    await p.setInt('print.copies', copies);
    await p.setBool('print.preview', previewFirst);
    await p.setBool('print.auto', autoPrint);
    await p.setString('print.model', model);
  }
}
