import 'dart:typed_data';

import 'package:flutter/material.dart';

import 'print_client.dart';
import 'print_dispatcher.dart';
import 'print_platform.dart' as platform;
import 'print_settings.dart';
import 'printer_settings_screen.dart';

const Map<String, String> _types = <String, String>{
  'receipt': 'Receipt',
  'waybill': 'Waybill',
  'label': 'Parcel Label',
  'barcode': 'Barcode & QR Code',
};

/// Print, reprint, preview, download and share for one delivery.
Future<void> showPrintSheet(BuildContext context, {required PrintClient client, required String deliveryId, required String tracking, bool autoStart = false, String type = 'receipt'}) =>
    showDialog<void>(
      context: context,
      builder: (_) => Dialog(
        insetPadding: const EdgeInsets.all(16),
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 460),
          child: PrintPanel(client: client, deliveryId: deliveryId, tracking: tracking, autoStart: autoStart, type: type),
        ),
      ),
    );

/// Opens printing after a registration only when the user turned it on.
Future<void> autoPrintIfEnabled(BuildContext context, {required PrintClient client, required String deliveryId, required String tracking}) async {
  if (deliveryId.isEmpty) return;
  final PrintSettings settings = await PrintSettings.load();
  if (!settings.autoPrint || !context.mounted) return;
  await showPrintSheet(context, client: client, deliveryId: deliveryId, tracking: tracking, autoStart: true);
}

class PrintPanel extends StatefulWidget {
  const PrintPanel({super.key, required this.client, required this.deliveryId, required this.tracking, this.autoStart = false, this.type = 'receipt'});
  final PrintClient client;
  final String deliveryId;
  final String tracking;
  final bool autoStart;
  final String type;

  @override
  State<PrintPanel> createState() => _PrintPanelState();
}

class _PrintPanelState extends State<PrintPanel> {
  PrintSettings? _settings;
  late String _type = widget.type;
  String _size = '80mm';
  int _copies = 1;
  bool _busy = false;
  bool _failed = false;
  String _status = '';
  Set<String> _printed = <String>{};

  bool get _isLabel => _type == 'label' || _type == 'barcode';

  @override
  void initState() {
    super.initState();
    _load(start: widget.autoStart);
    widget.client.printedTypes(widget.deliveryId).then((Set<String> types) {
      if (mounted) setState(() => _printed = <String>{..._printed, ...types});
    });
  }

  Future<void> _load({bool start = false}) async {
    final PrintSettings s = await PrintSettings.load();
    if (!mounted) return;
    setState(() {
      _settings = s;
      _size = _isLabel ? s.labelSize : s.receiptSize;
      _copies = s.copies;
    });
    if (start) await _print();
  }

  Future<void> _run(Future<String> Function() action) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _failed = false;
      _status = '';
    });
    try {
      final String message = await action();
      if (mounted) setState(() => _status = message);
    } catch (error) {
      if (mounted) {
        setState(() {
          _failed = true;
          _status = '$error'.replaceFirst('Bad state: ', '');
        });
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  String get _fileName => 'servicepay-$_type-${widget.tracking.replaceAll(RegExp(r'[^A-Za-z0-9_-]'), '_')}-$_size.pdf';

  Future<Uint8List> _document(int copies) => widget.client.document(widget.deliveryId, type: _type, size: _size, copies: copies);

  Future<bool> _confirmPreview(Uint8List pdf) async {
    final List<Uint8List> images = await platform.previewImages(pdf);
    if (!mounted) return false;
    return await showDialog<bool>(
          context: context,
          builder: (BuildContext context) => AlertDialog(
            title: const Text('Print preview'),
            content: SizedBox(
              width: 360,
              child: images.isEmpty
                  ? OutlinedButton(onPressed: () => platform.openPreview(pdf), child: const Text('Open preview'))
                  : SingleChildScrollView(child: Column(children: <Widget>[for (final Uint8List image in images) Image.memory(image)])),
            ),
            actions: <Widget>[
              TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('Close')),
              FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('Print')),
            ],
          ),
        ) ??
        false;
  }

  Future<void> _print({bool preview = false}) => _run(() async {
        final PrintSettings s = _settings!;
        final String type = _type, size = _size;
        final int copies = _copies;
        String method = s.connection;
        try {
          final Uint8List pdf = await _document(copies);
          if ((preview || s.previewFirst) && !await _confirmPreview(pdf)) return '';
          final PrintOutcome outcome = await dispatchPrint(pdf, size, _fileName, s);
          method = outcome.method;
          await widget.client.record(widget.deliveryId, action: 'print', type: type, size: size, method: method, result: outcome.result, copies: copies);
          if (mounted) _printed = <String>{..._printed, type};
          return outcome.message;
        } catch (_) {
          await widget.client.record(widget.deliveryId, action: 'print', type: type, size: size, method: method, result: 'failed', copies: copies);
          rethrow;
        }
      });

  Future<void> _file(String action) => _run(() async {
        final Uint8List pdf = await _document(1);
        final String message = action == 'share' ? await platform.sharePdf(pdf, _fileName) : await platform.savePdf(pdf, _fileName);
        await widget.client.record(widget.deliveryId, action: action, type: _type, size: _size, method: 'file', result: 'completed');
        return message;
      });

  @override
  Widget build(BuildContext context) {
    final PrintSettings? s = _settings;
    final List<String> sizes = _isLabel ? PrintSettings.labelSizes : PrintSettings.receiptSizes;
    final bool reprint = _printed.contains(_type);
    final String name = _types[_type]!;
    return SingleChildScrollView(
      padding: const EdgeInsets.all(16),
      child: s == null
          ? const Center(child: CircularProgressIndicator())
          : Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: <Widget>[
              Row(children: <Widget>[
                Expanded(child: Text('Print ${widget.tracking}', style: Theme.of(context).textTheme.titleMedium)),
                IconButton(
                  tooltip: 'Printer Settings',
                  icon: const Icon(Icons.settings),
                  onPressed: _busy
                      ? null
                      : () async {
                          await Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => PrinterSettingsScreen(client: widget.client)));
                          await _load();
                        },
                ),
                IconButton(tooltip: 'Close', icon: const Icon(Icons.close), onPressed: () => Navigator.of(context).maybePop()),
              ]),
              Wrap(spacing: 8, runSpacing: 4, children: <Widget>[
                for (final MapEntry<String, String> e in _types.entries)
                  ChoiceChip(
                    label: Text(e.value),
                    selected: _type == e.key,
                    onSelected: _busy
                        ? null
                        : (_) => setState(() {
                              _type = e.key;
                              _size = _isLabel ? s.labelSize : s.receiptSize;
                              _status = '';
                            }),
                  ),
              ]),
              const SizedBox(height: 12),
              Row(children: <Widget>[
                Expanded(
                  child: DropdownButtonFormField<String>(
                    key: ValueKey<String>('size-$_type-$_size'),
                    value: _size,
                    isExpanded: true,
                    decoration: const InputDecoration(labelText: 'Paper size'),
                    items: <DropdownMenuItem<String>>[for (final String v in sizes) DropdownMenuItem<String>(value: v, child: Text(PrintSettings.sizeName(v)))],
                    onChanged: _busy ? null : (String? v) => setState(() => _size = v ?? _size),
                  ),
                ),
                IconButton(tooltip: 'Fewer copies', icon: const Icon(Icons.remove), onPressed: _busy || _copies <= 1 ? null : () => setState(() => _copies--)),
                Text('$_copies'),
                IconButton(tooltip: 'More copies', icon: const Icon(Icons.add), onPressed: _busy || _copies >= 10 ? null : () => setState(() => _copies++)),
              ]),
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 8),
                child: Text(s.connection == 'system' || !platform.directPrintingSupported ? 'Printer: system print window' : 'Printer: ${s.printerName.isEmpty ? 'not selected' : s.printerName} (${s.connection})'),
              ),
              if ((_size == '80mm' || _size == '58mm') && (s.connection == 'system' || !platform.directPrintingSupported))
                Padding(
                  padding: const EdgeInsets.only(bottom: 8),
                  child: Text(platform.directPrintingSupported ? usbThermalHint : driverThermalHint, style: Theme.of(context).textTheme.bodySmall),
                ),
              FilledButton.icon(onPressed: _busy ? null : _print, icon: const Icon(Icons.print), label: Text('${reprint ? 'Reprint' : 'Print'} $name')),
              Wrap(alignment: WrapAlignment.center, spacing: 8, children: <Widget>[
                TextButton(onPressed: _busy ? null : () => _print(preview: true), child: const Text('Preview')),
                TextButton(onPressed: _busy ? null : () => _file('download'), child: const Text('Download PDF')),
                TextButton(onPressed: _busy ? null : () => _file('share'), child: Text('Share $name')),
                if (_failed && s.connection != 'system')
                  TextButton(
                    onPressed: _busy
                        ? null
                        : () => _run(() async => platform.systemPrint(await _document(_copies), _fileName)),
                    child: const Text('Use system printing'),
                  ),
              ]),
              if (_busy) const LinearProgressIndicator(),
              if (_status.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.only(top: 8),
                  child: Text(_status, key: const Key('print-status'), style: TextStyle(color: _failed ? Theme.of(context).colorScheme.error : null)),
                ),
            ]),
    );
  }
}
