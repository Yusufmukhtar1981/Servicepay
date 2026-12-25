import 'package:flutter/material.dart';
import '../services/session_store.dart';

import 'print_client.dart';
import 'print_sheet.dart';
import 'printer_settings_screen.dart';

/// Signed-in printing for one record. [scope] selects the server permission check.
PrintClient recordPrintClient(String scope) => PrintClient(
      scope: scope,
      tokenLoader: SessionStore.readToken,
    );

Future<void> showRecordPrint(BuildContext context, {required String scope, required String id, required String tracking}) =>
    showPrintSheet(context, client: recordPrintClient(scope), deliveryId: id, tracking: tracking);

/// Opens printing after a registration only when the user turned it on.
Future<void> autoPrintRecord(BuildContext context, {required String scope, required String id, required String tracking}) =>
    autoPrintIfEnabled(context, client: recordPrintClient(scope), deliveryId: id, tracking: tracking);

/// Labelled print action for detail pages and registration results.
class RecordPrintButton extends StatelessWidget {
  const RecordPrintButton({super.key, required this.scope, required this.id, required this.tracking});
  final String scope;
  final String id;
  final String tracking;

  @override
  Widget build(BuildContext context) => FilledButton.icon(
        key: Key('record-print-$id'),
        onPressed: id.isEmpty ? null : () => showRecordPrint(context, scope: scope, id: id, tracking: tracking),
        icon: const Icon(Icons.print_outlined),
        label: const Text('Print, PDF or share'),
      );
}

class PrinterSettingsAction extends StatelessWidget {
  const PrinterSettingsAction({super.key});

  @override
  Widget build(BuildContext context) => IconButton(
        tooltip: 'Printer Settings',
        icon: const Icon(Icons.print_outlined),
        onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => PrinterSettingsScreen(client: recordPrintClient('delivery')))),
      );
}
