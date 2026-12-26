import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;

import '../servicepay_theme.dart';
import 'prohibited_items_compliance.dart';
import '../services/delivery_document_actions.dart';
import '../printing/print_client.dart';
import '../printing/print_sheet.dart';
import '../services/session_store.dart';
import '../printing/print_dispatcher.dart';

typedef DeliveryDocFetcher = Future<Uint8List> Function(
  String orderId, {
  required bool waybill,
  required String format,
});

typedef DeliveryHtmlFetcher = Future<String> Function(
  String orderId, {
  required bool waybill,
  required String format,
});

class DeliveryDocumentDialog extends StatefulWidget {
  const DeliveryDocumentDialog({
    super.key,
    required this.delivery,
    this.initialWaybill = false,
    this.apiBaseUrl = 'https://api.servicepay.ng/api',
    this.apiPathPrefix = '/delivery',
    this.authTokenOverride,
    this.pdfFetcher,
    this.htmlFetcher,
    this.downloadAction = downloadCustomerDeliveryPdf,
    this.shareAction = shareCustomerDeliveryPdf,
    this.printAction = printDeliveryDocument,
  });

  final Map<String, dynamic> delivery;
  final bool initialWaybill;
  final String apiBaseUrl;
  final String apiPathPrefix;
  final String? authTokenOverride;
  final DeliveryDocFetcher? pdfFetcher;
  final DeliveryHtmlFetcher? htmlFetcher;
  final Future<String> Function(Uint8List bytes, String filename) downloadAction;
  final Future<String> Function(
    Uint8List bytes,
    String filename, {
    required String title,
    required String text,
  }) shareAction;
  final Future<String> Function({
    required Uint8List pdfBytes,
    required String htmlContent,
    required String jobName,
  }) printAction;

  @override
  State<DeliveryDocumentDialog> createState() => _DeliveryDocumentDialogState();
}

class _DeliveryDocumentDialogState extends State<DeliveryDocumentDialog> {
  late bool _isWaybill;
  String _paperFormat = 'a4';
  bool _busy = false;
  String? _statusMessage;
  bool _statusIsError = false;
  String? _lastFailedMode;
  final Map<String, Uint8List> _pdfCache = <String, Uint8List>{};
  final Map<String, String> _htmlCache = <String, String>{};

  String _friendlyError(Object err) {
    final String raw = err.toString().replaceFirst('Bad state: ', '');
    final String lower = raw.toLowerCase();
    if (err is TimeoutException || lower.contains('timeoutexception') || lower.contains('future not completed')) {
      return 'The receipt took too long to load on this connection. Tap Retry to try again.';
    }
    if (lower.contains('socketexception') || lower.contains('failed host lookup') || lower.contains('clientexception')) {
      return 'Network connection was interrupted while preparing the receipt. Check your internet and tap Retry.';
    }
    return raw;
  }

  Future<String> _resolveToken() async {
    if (widget.authTokenOverride != null && widget.authTokenOverride!.trim().isNotEmpty) {
      return widget.authTokenOverride!.trim();
    }
    return (await SessionStore.readToken())?.trim() ?? '';
  }

  @override
  void initState() {
    super.initState();
    _isWaybill = widget.initialWaybill;
  }

  Future<Uint8List> _fetchPdf(String orderId, {required bool waybill, required String format}) async {
    final String cacheKey = '$orderId:$waybill:$format';
    final Uint8List? cached = _pdfCache[cacheKey];
    if (cached != null && cached.isNotEmpty) return cached;

    if (widget.pdfFetcher != null) {
      final bytes = await widget.pdfFetcher!(orderId, waybill: waybill, format: format);
      _pdfCache[cacheKey] = bytes;
      return bytes;
    }
    final token = await _resolveToken();
    if (token.isEmpty) {
      throw StateError('Your session has expired. Please sign in again.');
    }
    final path = waybill ? 'waybill.pdf' : 'receipt.pdf';
    final uri = Uri.parse('${widget.apiBaseUrl}${widget.apiPathPrefix}/$orderId/$path?format=$format');
    final res = await http.get(
      uri,
      headers: <String, String>{
        'Authorization': 'Bearer $token',
        'Accept': 'application/pdf',
      },
    ).timeout(const Duration(seconds: 20));
    if (res.statusCode < 200 || res.statusCode >= 300) {
      String msg = 'Unable to generate PDF (${res.statusCode}).';
      try {
        final decoded = jsonDecode(res.body);
        if (decoded is Map && decoded['message'] != null) {
          msg = decoded['message'].toString();
        }
      } catch (_) {}
      throw StateError(msg);
    }
    _pdfCache[cacheKey] = res.bodyBytes;
    return res.bodyBytes;
  }

  Future<String> _fetchHtml(String orderId, {required bool waybill, required String format}) async {
    final String cacheKey = '$orderId:$waybill:$format';
    final String? cached = _htmlCache[cacheKey];
    if (cached != null && cached.isNotEmpty) return cached;

    if (widget.htmlFetcher != null) {
      final html = await widget.htmlFetcher!(orderId, waybill: waybill, format: format);
      _htmlCache[cacheKey] = html;
      return html;
    }
    final token = await _resolveToken();
    if (token.isEmpty) {
      throw StateError('Your session has expired. Please sign in again.');
    }
    final path = waybill ? 'waybill' : 'receipt';
    final uri = Uri.parse('${widget.apiBaseUrl}${widget.apiPathPrefix}/$orderId/$path?format=$format');
    final res = await http.get(
      uri,
      headers: <String, String>{
        'Authorization': 'Bearer $token',
        'Accept': 'text/html',
      },
    ).timeout(const Duration(seconds: 20));
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw StateError('Unable to load printable preview (${res.statusCode}).');
    }
    _htmlCache[cacheKey] = res.body;
    return res.body;
  }

  Future<void> _shareTrackingLink(String tracking) async {
    final String link = 'https://api.servicepay.ng/track?code=${Uri.encodeComponent(tracking)}';
    await Clipboard.setData(ClipboardData(text: link));
    if (!mounted) return;
    setState(() {
      _statusMessage = 'Tracking link copied: $link';
      _statusIsError = false;
      _lastFailedMode = null;
    });
  }

  Future<void> _runAction(String mode) async {
    if (_busy) return;
    final orderId = widget.delivery['_id']?.toString() ?? '';
    final tracking = widget.delivery['trackingNumber']?.toString() ?? orderId;
    if (orderId.isEmpty) {
      setState(() {
        _statusMessage = 'Delivery order ID is missing.';
        _statusIsError = true;
      });
      return;
    }

    setState(() {
      _busy = true;
      _statusMessage = null;
      _statusIsError = false;
    });

    final docLabel = _isWaybill ? 'Waybill' : 'Receipt';
    final safeTracking = tracking.replaceAll(RegExp(r'[^A-Za-z0-9_-]'), '_');
    final fileName =
        'servicepay-${_isWaybill ? 'waybill' : 'receipt'}-$safeTracking-$_paperFormat.pdf';

    try {
      String message;
      if (mode == 'download') {
        final pdf = await _fetchPdf(orderId, waybill: _isWaybill, format: _paperFormat);
        message = await widget.downloadAction(pdf, fileName);
      } else if (mode == 'share') {
        final pdf = await _fetchPdf(orderId, waybill: _isWaybill, format: _paperFormat);
        message = await widget.shareAction(
          pdf,
          fileName,
          title: 'ServicePay Delivery $docLabel - $tracking',
          text: 'ServicePay Delivery $docLabel for tracking $tracking',
        );
      } else {
        final Uint8List pdf = kIsWeb
            ? Uint8List(0)
            : await _fetchPdf(orderId, waybill: _isWaybill, format: _paperFormat);
        final String html = kIsWeb
            ? await _fetchHtml(orderId, waybill: _isWaybill, format: _paperFormat)
            : '';
        message = await widget.printAction(
          pdfBytes: pdf,
          htmlContent: html,
          jobName: 'ServicePay-$docLabel-$safeTracking',
        );
      }
      if (!mounted) return;
      setState(() {
        _statusMessage = message;
        _statusIsError = false;
        _lastFailedMode = null;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _statusMessage = _friendlyError(e);
        _statusIsError = true;
        _lastFailedMode = mode;
      });
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final o = widget.delivery;
    final tracking = o['trackingNumber']?.toString() ?? '-';
    final docLabel = _isWaybill ? 'Waybill' : 'Receipt';
    final feeNum = double.tryParse('${o['deliveryFee'] ?? 0}') ?? 0;
    final orderSource = (o['orderSource']?.toString() ?? 'ONLINE_APP').toUpperCase();
    final orderType = orderSource.startsWith('OFFLINE') ? 'OFFLINE ORDER' : 'ONLINE ORDER';
    final office = o['officeSnapshot'] is Map
        ? Map<String, dynamic>.from(o['officeSnapshot'] as Map)
        : null;
    final mgr = o['managerSnapshot'] is Map
        ? Map<String, dynamic>.from(o['managerSnapshot'] as Map)
        : null;

    return AlertDialog(
      title: Row(
        children: <Widget>[
          const Icon(Icons.receipt_long, color: ServicePayColors.brand),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              'Delivery $docLabel',
              style: const TextStyle(fontWeight: FontWeight.w800),
            ),
          ),
        ],
      ),
      content: SizedBox(
        width: 460,
        child: SingleChildScrollView(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Wrap(
                spacing: 8,
                runSpacing: 6,
                children: <Widget>[
                  ChoiceChip(
                    label: const Text('Receipt'),
                    selected: !_isWaybill,
                    onSelected: _busy ? null : (_) => setState(() => _isWaybill = false),
                  ),
                  ChoiceChip(
                    label: const Text('Waybill'),
                    selected: _isWaybill,
                    onSelected: _busy ? null : (_) => setState(() => _isWaybill = true),
                  ),
                ],
              ),
              const SizedBox(height: 8),
              Wrap(
                spacing: 8,
                runSpacing: 6,
                children: <Widget>[
                  ChoiceChip(
                    label: const Text('A4 Paper'),
                    selected: _paperFormat == 'a4',
                    onSelected: _busy ? null : (_) => setState(() => _paperFormat = 'a4'),
                  ),
                  ChoiceChip(
                    label: const Text('80mm Thermal'),
                    selected: _paperFormat == '80mm',
                    onSelected: _busy ? null : (_) => setState(() => _paperFormat = '80mm'),
                  ),
                  ChoiceChip(
                    label: const Text('58mm Thermal'),
                    selected: _paperFormat == '58mm',
                    onSelected: _busy ? null : (_) => setState(() => _paperFormat = '58mm'),
                  ),
                ],
              ),
              const SizedBox(height: 12),
              Container(
                width: double.infinity,
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(
                  color: const Color(0xFFF3FAF6),
                  borderRadius: BorderRadius.circular(10),
                  border: Border.all(color: const Color(0xFF0B6E4F).withValues(alpha: 0.3)),
                ),
                child: DefaultTextStyle(
                  style: const TextStyle(color: Color(0xFF073B2A), fontSize: 12.5, height: 1.4),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        'SERVICEPAY DELIVERY ${docLabel.toUpperCase()} (${_paperFormat.toUpperCase()})',
                        style: const TextStyle(fontWeight: FontWeight.w800, color: Color(0xFF0B6E4F)),
                      ),
                      const SizedBox(height: 4),
                      Text('Tracking #: $tracking • $orderType'),
                      if (office != null && (office['name']?.toString().isNotEmpty == true))
                        Text('Office: ${office['name']} (${office['contactPhone'] ?? ''})'),
                      if (mgr != null && (mgr['fullName']?.toString().isNotEmpty == true))
                        Text('Delivery Manager: ${mgr['fullName']}'),
                      const Divider(height: 14),
                      Text('Sender: ${o['senderName'] ?? '-'} (${o['senderPhone'] ?? '-'})'),
                      Text('Pickup: ${o['pickupAddress'] ?? '-'}'),
                      Text('Receiver: ${o['receiverName'] ?? '-'} (${o['receiverPhone'] ?? '-'})'),
                      Text('Delivery: ${o['deliveryAddress'] ?? '-'}'),
                      const Divider(height: 14),
                      Text(
                        'Charge: ₦${feeNum.toStringAsFixed(2)} • ${o['paymentStatus'] ?? 'UNPAID'}',
                        style: const TextStyle(fontWeight: FontWeight.w700),
                      ),
                      const Text('Includes official ServicePay logo & scannable tracking QR.'),
                      const ProhibitedItemsReceiptDisclaimer(compact: true),
                    ],
                  ),
                ),
              ),
              if (_busy) ...<Widget>[
                const SizedBox(height: 10),
                const LinearProgressIndicator(color: ServicePayColors.brand),
              ],
              if (_statusMessage != null) ...<Widget>[
                const SizedBox(height: 10),
                Container(
                  width: double.infinity,
                  padding: const EdgeInsets.all(10),
                  decoration: BoxDecoration(
                    color: _statusIsError ? Colors.red.shade50 : Colors.green.shade50,
                    borderRadius: BorderRadius.circular(8),
                    border: Border.all(
                      color: _statusIsError ? Colors.red.shade300 : Colors.green.shade400,
                    ),
                  ),
                  child: Text(
                    _statusMessage!,
                    style: TextStyle(
                      color: _statusIsError ? Colors.red.shade900 : Colors.green.shade900,
                      fontSize: 12.5,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
      actions: <Widget>[
        TextButton(
          onPressed: _busy ? null : () => Navigator.of(context).pop(),
          child: const Text('Close'),
        ),
        OutlinedButton.icon(
          onPressed: _busy
              ? null
              : () => showPrintSheet(
                    context,
                    client: PrintClient(
                      scope: widget.apiPathPrefix.startsWith('/rider') ? 'rider' : 'delivery',
                      tokenLoader: _resolveToken,
                      baseUrl: widget.apiBaseUrl,
                    ),
                    deliveryId: widget.delivery['_id']?.toString() ?? '',
                    tracking: tracking,
                  ),
          icon: const Icon(Icons.tune_rounded, size: 17),
          label: const Text('Labels & Printers'),
        ),
        if (_lastFailedMode != null)
          OutlinedButton.icon(
            onPressed: _busy ? null : () => _runAction(_lastFailedMode!),
            icon: const Icon(Icons.refresh_rounded, size: 17),
            label: const Text('Retry'),
          ),
        OutlinedButton.icon(
          onPressed: _busy ? null : () => _shareTrackingLink(tracking),
          icon: const Icon(Icons.link_rounded, size: 17),
          label: const Text('Share Tracking Link'),
        ),
        OutlinedButton.icon(
          onPressed: _busy ? null : () => _runAction('print'),
          icon: const Icon(Icons.print_outlined, size: 17),
          label: const Text('Print Receipt'),
        ),
        OutlinedButton.icon(
          onPressed: _busy ? null : () => _runAction('download'),
          icon: const Icon(Icons.download_outlined, size: 17),
          label: const Text('Download PDF'),
        ),
        FilledButton.icon(
          style: FilledButton.styleFrom(
            backgroundColor: ServicePayColors.brand,
            foregroundColor: Colors.white,
          ),
          onPressed: _busy ? null : () => _runAction('share'),
          icon: const Icon(Icons.share_outlined, size: 17),
          label: const Text('Share Receipt'),
        ),
      ],
    );
  }
}
