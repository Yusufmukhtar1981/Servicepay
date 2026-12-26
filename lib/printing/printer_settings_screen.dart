import 'package:flutter/material.dart';

import 'print_client.dart';
import 'print_dispatcher.dart';
import 'print_platform.dart' as platform;
import 'print_settings.dart';
import 'printer_device.dart';

const String usbThermalHint = 'Xprinter XP-80T on USB: set Connection type to USB. System printing hands a PDF to another print service, and a raw service prints it as random characters.';
const String driverThermalHint = 'Thermal printer on a computer: install its own driver (XP-80, not "Generic / Text Only" or RAW), choose 80mm paper and 100% scale.';

class PrinterSettingsScreen extends StatefulWidget {
  const PrinterSettingsScreen({super.key, required this.client});
  final PrintClient client;

  @override
  State<PrinterSettingsScreen> createState() => _PrinterSettingsScreenState();
}

class _PrinterSettingsScreenState extends State<PrinterSettingsScreen> {
  PrintSettings? _settings;
  List<PrinterDevice> _printers = <PrinterDevice>[];
  final TextEditingController _address = TextEditingController();
  String _status = '';
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    PrintSettings.load().then((PrintSettings s) {
      if (!mounted) return;
      _address.text = s.connection == 'network' ? s.printerAddress : '';
      setState(() => _settings = s);
    });
  }

  @override
  void dispose() {
    _address.dispose();
    super.dispose();
  }

  Future<void> _run(Future<String> Function() action) async {
    setState(() {
      _busy = true;
      _status = '';
    });
    try {
      final String message = await action();
      if (mounted) setState(() => _status = message);
    } catch (error) {
      if (mounted) setState(() => _status = '$error'.replaceFirst('Bad state: ', ''));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _find() => _run(() async {
        final List<PrinterDevice> found = await platform.listPrinters(_settings!.connection);
        setState(() => _printers = found);
        if (found.isNotEmpty) return '${found.length} device(s) found. Tap one to select it.';
        return _settings!.connection == 'usb'
            ? 'No USB printer found. Connect it with an OTG cable and switch it on.'
            : 'No paired Bluetooth devices. Pair the printer in Android Bluetooth settings first.';
      });

  Future<void> _save() async {
    final PrintSettings s = _settings!;
    if (s.connection == 'network') {
      s.printerAddress = _address.text.trim();
      s.printerName = 'Network printer';
    }
    await s.save();
  }

  Widget _dropdown(String label, String value, Map<String, String> items, ValueChanged<String> changed) => Padding(
        padding: const EdgeInsets.only(bottom: 12),
        child: DropdownButtonFormField<String>(
          key: ValueKey<String>('$label$value'),
          value: value,
          isExpanded: true,
          decoration: InputDecoration(labelText: label, border: const OutlineInputBorder()),
          items: items.entries.map((e) => DropdownMenuItem<String>(value: e.key, child: Text(e.value))).toList(),
          onChanged: (String? v) {
            if (v != null) setState(() => changed(v));
          },
        ),
      );

  @override
  Widget build(BuildContext context) {
    final PrintSettings? s = _settings;
    if (s == null) return const Scaffold(body: Center(child: CircularProgressIndicator()));
    final bool direct = platform.directPrintingSupported;
    return Scaffold(
      appBar: AppBar(title: const Text('Printer Settings')),
      body: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 560),
          child: ListView(padding: const EdgeInsets.all(16), children: <Widget>[
            _dropdown('Printer model', s.model, PrintSettings.models, (String v) => s.applyModel(v)),
            _dropdown('Connection type', direct ? s.connection : 'system', <String, String>{
              'system': 'System printing (any installed printer)',
              if (direct) 'usb': 'USB (Xprinter XP-80T and compatible)',
              if (direct) 'bluetooth': 'Bluetooth ESC/POS or POS built-in',
              if (direct) 'network': 'Wi-Fi / LAN printer',
            }, (String v) {
              s.connection = v;
              s.printerAddress = '';
              s.printerName = '';
              _address.clear();
              _printers = <PrinterDevice>[];
              _status = '';
            }),
            Padding(
              padding: const EdgeInsets.only(bottom: 12),
              child: Text(
                !direct || s.connection == 'system'
                    ? 'Status: uses the print window. ServicePay cannot see whether that printer is connected.'
                    : s.printerName.isEmpty && s.connection != 'network'
                        ? 'Status: no printer selected.'
                        : 'Status: printer selected. Run Test Print to check the connection.',
                key: const Key('connection-status'),
              ),
            ),
            if (!direct)
              const Padding(
                padding: EdgeInsets.only(bottom: 12),
                child: Text('Choose the printer (A4, thermal, label, USB, Wi-Fi or LAN) in the print window. Install it on this computer first. Direct printer connections are available in the Android app.'),
              ),
            if (direct && (s.connection == 'usb' || s.connection == 'bluetooth')) ...<Widget>[
              Text(s.printerName.isEmpty ? 'No printer selected' : 'Selected: ${s.printerName}'),
              OutlinedButton.icon(onPressed: _busy ? null : _find, icon: const Icon(Icons.search), label: const Text('Find printers')),
              for (final PrinterDevice d in _printers)
                ListTile(
                  leading: Icon(s.printerAddress == d.address ? Icons.check_circle : Icons.print_outlined),
                  title: Text(d.name),
                  subtitle: Text(d.address),
                  onTap: () => setState(() {
                    s.printerAddress = d.address;
                    s.printerName = d.name;
                  }),
                ),
              const SizedBox(height: 12),
            ],
            if (direct && s.connection == 'network')
              Padding(
                padding: const EdgeInsets.only(bottom: 12),
                child: TextField(controller: _address, keyboardType: TextInputType.url, decoration: const InputDecoration(labelText: 'Printer IP address', hintText: '192.168.1.50', helperText: 'Port 9100 is used unless you add another', border: OutlineInputBorder())),
              ),
            if (direct && s.connection != 'system')
              _dropdown('Printer language', s.language, const <String, String>{'escpos': 'ESC/POS (receipt printers)', 'tspl': 'TSPL (label printers)'}, (String v) => s.language = v),
            _dropdown('Receipt and waybill paper', s.receiptSize, <String, String>{for (final String v in PrintSettings.receiptSizes) v: PrintSettings.sizeName(v)}, (String v) => s.receiptSize = v),
            _dropdown('Label and barcode paper', s.labelSize, <String, String>{for (final String v in PrintSettings.labelSizes) v: PrintSettings.sizeName(v)}, (String v) => s.labelSize = v),
            _dropdown('Number of copies', '${s.copies}', <String, String>{for (int i = 1; i <= 10; i++) '$i': '$i'}, (String v) => s.copies = int.parse(v)),
            SwitchListTile(title: const Text('Show preview before printing'), value: s.previewFirst, onChanged: (bool v) => setState(() => s.previewFirst = v)),
            SwitchListTile(title: const Text('Print automatically after registering a delivery'), value: s.autoPrint, onChanged: (bool v) => setState(() => s.autoPrint = v)),
            if (direct && s.connection == 'system')
              const Padding(padding: EdgeInsets.only(bottom: 8), child: Text(usbThermalHint, key: Key('thermal-hint'))),
            if (!direct)
              const Padding(padding: EdgeInsets.only(bottom: 8), child: Text(driverThermalHint, key: Key('thermal-hint'))),
            const SizedBox(height: 8),
            FilledButton(
              onPressed: _busy
                  ? null
                  : () => _run(() async {
                        await _save();
                        return 'Printer preferences saved on this device.';
                      }),
              child: const Text('Save preferences'),
            ),
            const SizedBox(height: 8),
            if (direct && s.connection != 'system') ...<Widget>[
              OutlinedButton.icon(
                onPressed: _busy || s.language == 'tspl'
                    ? null
                    : () => _run(() async {
                          await _save();
                          return (await dispatchTextTest(s)).message;
                        }),
                icon: const Icon(Icons.text_fields),
                label: const Text('1. Short Text Test'),
              ),
              const SizedBox(height: 8),
            ],
            OutlinedButton.icon(
              onPressed: _busy
                  ? null
                  : () => _run(() async {
                        await _save();
                        final PrintOutcome outcome = await dispatchPrint(await widget.client.testPage(s.receiptSize), s.receiptSize, 'servicepay-test.pdf', s);
                        return outcome.message;
                      }),
              icon: const Icon(Icons.receipt_long),
              label: const Text('Test Print'),
            ),
            if (_busy) const Padding(padding: EdgeInsets.all(12), child: LinearProgressIndicator()),
            if (_status.isNotEmpty) Padding(padding: const EdgeInsets.all(12), child: Text(_status, key: const Key('printer-status'))),
            const ExpansionTile(
              title: Text('Troubleshooting'),
              childrenPadding: EdgeInsets.fromLTRB(16, 0, 16, 12),
              expandedCrossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text('• Random characters or endless paper: switch the printer off, delete waiting jobs, then use the printer maker’s driver (computer) or the USB connection type (Android). Do not use a Generic or RAW driver.'),
                Text('• Nothing prints: check power, paper, cable and that the printer is selected. On Android, allow the USB or Bluetooth permission.'),
                Text('• Page cut off or tiny: choose the paper size that matches the roll, 100% scale and no margins.'),
                Text('• Wi-Fi or LAN: printer and phone must be on the same network; port 9100 is usual.'),
                Text('• A submitted job does not prove paper came out. Check the printer before printing again.'),
                Text('• Printing problems? Use Preview, Download PDF or Share from the print window.'),
              ],
            ),
          ]),
        ),
      ),
    );
  }
}
