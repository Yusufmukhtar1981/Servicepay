import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:url_launcher/url_launcher.dart';

import 'delivery_manager_api.dart';

const Color _spGreen = Color(0xFF0B6E4F);
const Color _spDarkGreen = Color(0xFF074734);

String _naira(dynamic value) {
  final double n = (value is num) ? value.toDouble() : double.tryParse('$value') ?? 0;
  return '₦${n.toStringAsFixed(2)}';
}

class DeliveryManagerSupportPricingTab extends StatefulWidget {
  const DeliveryManagerSupportPricingTab({
    super.key,
    required this.api,
    required this.pricing,
    required this.quotations,
    required this.complaints,
    required this.supportTickets,
    required this.auditLogs,
    required this.orders,
    required this.assignedOffice,
    required this.onRefresh,
    required this.onMessage,
  });

  final DeliveryManagerApi api;
  final Map<String, dynamic> pricing;
  final List<Map<String, dynamic>> quotations;
  final List<Map<String, dynamic>> complaints;
  final List<Map<String, dynamic>> supportTickets;
  final List<Map<String, dynamic>> auditLogs;
  final List<Map<String, dynamic>> orders;
  final Map<String, dynamic>? assignedOffice;
  final Future<void> Function() onRefresh;
  final void Function(String msg, {bool error}) onMessage;

  @override
  State<DeliveryManagerSupportPricingTab> createState() =>
      _DeliveryManagerSupportPricingTabState();
}

class _DeliveryManagerSupportPricingTabState
    extends State<DeliveryManagerSupportPricingTab> {
  int _section = 0; // 0: Pricing, 1: Calculator, 2: Complaints, 3: Head Office Support, 4: Audit Logs

  // Calculator controllers
  final TextEditingController _pickupStateCtrl = TextEditingController();
  final TextEditingController _pickupLgaCtrl = TextEditingController();
  final TextEditingController _pickupAddrCtrl = TextEditingController();
  final TextEditingController _destStateCtrl = TextEditingController();
  final TextEditingController _destLgaCtrl = TextEditingController();
  final TextEditingController _destAddrCtrl = TextEditingController();
  final TextEditingController _weightCtrl = TextEditingController(text: '1');
  final TextEditingController _distanceCtrl = TextEditingController(text: '0');
  String _packageType = 'PARCEL';
  String _deliveryType = 'STANDARD';
  bool _calculating = false;
  Map<String, dynamic>? _calcResult;

  String _complaintFilter = 'ALL';

  @override
  void initState() {
    super.initState();
    final String st = '${widget.assignedOffice?['state'] ?? ''}'.trim();
    final String lga = '${widget.assignedOffice?['lga'] ?? ''}'.trim();
    final String addr = '${widget.assignedOffice?['address'] ?? ''}'.trim();
    _pickupStateCtrl.text = st;
    _destStateCtrl.text = st;
    _pickupLgaCtrl.text = lga;
    _pickupAddrCtrl.text = addr;
  }

  @override
  void dispose() {
    _pickupStateCtrl.dispose();
    _pickupLgaCtrl.dispose();
    _pickupAddrCtrl.dispose();
    _destStateCtrl.dispose();
    _destLgaCtrl.dispose();
    _destAddrCtrl.dispose();
    _weightCtrl.dispose();
    _distanceCtrl.dispose();
    super.dispose();
  }

  Future<void> _calculatePrice() async {
    setState(() => _calculating = true);
    try {
      final Map<String, dynamic> res = await widget.api.calculatePrice(<String, dynamic>{
        'pickupState': _pickupStateCtrl.text.trim(),
        'pickupLga': _pickupLgaCtrl.text.trim(),
        'pickupAddress': _pickupAddrCtrl.text.trim(),
        'destinationState': _destStateCtrl.text.trim(),
        'destinationLga': _destLgaCtrl.text.trim(),
        'destinationAddress': _destAddrCtrl.text.trim(),
        'packageType': _packageType,
        'packageWeight': double.tryParse(_weightCtrl.text.trim()) ?? 1,
        'deliveryType': _deliveryType,
        'distanceKm': double.tryParse(_distanceCtrl.text.trim()) ?? 0,
      });
      if (mounted) setState(() => _calcResult = res);
    } catch (e) {
      widget.onMessage(e.toString(), error: true);
    } finally {
      if (mounted) setState(() => _calculating = false);
    }
  }

  Future<void> _saveQuotation() async {
    try {
      final Map<String, dynamic> q = await widget.api.createQuotation(<String, dynamic>{
        'pickupState': _pickupStateCtrl.text.trim(),
        'pickupLga': _pickupLgaCtrl.text.trim(),
        'pickupAddress': _pickupAddrCtrl.text.trim(),
        'destinationState': _destStateCtrl.text.trim(),
        'destinationLga': _destLgaCtrl.text.trim(),
        'destinationAddress': _destAddrCtrl.text.trim(),
        'packageType': _packageType,
        'packageWeight': double.tryParse(_weightCtrl.text.trim()) ?? 1,
        'deliveryType': _deliveryType,
        'distanceKm': double.tryParse(_distanceCtrl.text.trim()) ?? 0,
      });
      widget.onMessage('Quotation ${q['quotationNumber']} saved (${_naira(q['totalFee'])}).');
      await widget.onRefresh();
    } catch (e) {
      widget.onMessage(e.toString(), error: true);
    }
  }

  Future<void> _shareQuotation(Map<String, dynamic> q, {bool whatsapp = false}) async {
    final String summary =
        'ServicePay Delivery Quotation ${q['quotationNumber'] ?? ''}\n'
        'Route: ${q['pickupState'] ?? ''} -> ${q['destinationState'] ?? ''} (${q['deliveryScope'] ?? ''})\n'
        'Package: ${q['packageType'] ?? 'PARCEL'} • ${q['packageWeight'] ?? 1} kg • ${q['deliveryType'] ?? 'STANDARD'}\n'
        'Approved Fee: ${_naira(q['totalFee'])}';
    if (whatsapp) {
      final Uri uri = Uri.parse('https://wa.me/?text=${Uri.encodeComponent(summary)}');
      await launchUrl(uri, mode: LaunchMode.externalApplication);
      return;
    }
    await Clipboard.setData(ClipboardData(text: summary));
    widget.onMessage('Quotation details copied to clipboard for sharing/printing.');
  }

  Future<void> _openConvertQuotationDialog(Map<String, dynamic> q) async {
    final TextEditingController sName = TextEditingController();
    final TextEditingController sPhone = TextEditingController();
    final TextEditingController rName = TextEditingController();
    final TextEditingController rPhone = TextEditingController();
    String payMethod = 'CASH';
    bool submitting = false;

    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (BuildContext ctx) => StatefulBuilder(
        builder: (BuildContext ctx, StateSetter setDlg) => AlertDialog(
          title: Text('Convert ${q['quotationNumber']} to Order'),
          content: SizedBox(
            width: 440,
            child: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Text(
                    '${q['pickupState']} -> ${q['destinationState']} • Approved Fee: ${_naira(q['totalFee'])}',
                    style: const TextStyle(fontWeight: FontWeight.w600, color: _spDarkGreen),
                  ),
                  const SizedBox(height: 8),
                  TextField(controller: sName, decoration: const InputDecoration(labelText: 'Sender Full Name *')),
                  TextField(controller: sPhone, keyboardType: TextInputType.phone, decoration: const InputDecoration(labelText: 'Sender Phone *')),
                  TextField(controller: rName, decoration: const InputDecoration(labelText: 'Receiver Full Name *')),
                  TextField(controller: rPhone, keyboardType: TextInputType.phone, decoration: const InputDecoration(labelText: 'Receiver Phone *')),
                  DropdownButtonFormField<String>(
                    // ignore: deprecated_member_use
                    value: payMethod,
                    decoration: const InputDecoration(labelText: 'Payment Method'),
                    items: const <DropdownMenuItem<String>>[
                      DropdownMenuItem(value: 'CASH', child: Text('Cash')),
                      DropdownMenuItem(value: 'POS', child: Text('POS')),
                      DropdownMenuItem(value: 'BANK_TRANSFER', child: Text('Bank Transfer')),
                    ],
                    onChanged: (v) => setDlg(() => payMethod = v ?? payMethod),
                  ),
                ],
              ),
            ),
          ),
          actions: <Widget>[
            TextButton(onPressed: submitting ? null : () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            ElevatedButton(
              style: ElevatedButton.styleFrom(backgroundColor: _spGreen, foregroundColor: Colors.white),
              onPressed: submitting
                  ? null
                  : () async {
                      setDlg(() => submitting = true);
                      try {
                        final Map<String, dynamic> res = await widget.api.convertQuotation(
                          q['_id'].toString(),
                          <String, dynamic>{
                            'senderName': sName.text.trim(),
                            'senderPhone': sPhone.text.trim(),
                            'receiverName': rName.text.trim(),
                            'receiverPhone': rPhone.text.trim(),
                            'paymentMethod': payMethod,
                          },
                        );
                        if (ctx.mounted) Navigator.pop(ctx, true);
                        final Map<String, dynamic> ord = Map<String, dynamic>.from(res['order'] as Map? ?? const <String, dynamic>{});
                        widget.onMessage('Converted to order ${ord['trackingNumber'] ?? ''}.');
                      } catch (e) {
                        setDlg(() => submitting = false);
                        widget.onMessage(e.toString(), error: true);
                      }
                    },
              child: Text(submitting ? 'Converting...' : 'Convert to Order'),
            ),
          ],
        ),
      ),
    );
    if (ok == true) await widget.onRefresh();
  }

  Future<void> _openCreateComplaintDialog() async {
    String? selectedOrderId = widget.orders.isNotEmpty ? widget.orders.first['_id'].toString() : null;
    final TextEditingController nameCtrl = TextEditingController(
      text: widget.orders.isNotEmpty ? '${widget.orders.first['senderName'] ?? ''}' : '',
    );
    final TextEditingController phoneCtrl = TextEditingController(
      text: widget.orders.isNotEmpty ? '${widget.orders.first['senderPhone'] ?? ''}' : '',
    );
    final TextEditingController descCtrl = TextEditingController();
    final TextEditingController evidenceCtrl = TextEditingController();
    String category = 'DELAY';
    String priority = 'MEDIUM';

    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (BuildContext ctx) => StatefulBuilder(
        builder: (BuildContext ctx, StateSetter setDlg) => AlertDialog(
          title: const Text('Log Customer Complaint'),
          content: SizedBox(
            width: 480,
            child: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  if (widget.orders.isNotEmpty)
                    DropdownButtonFormField<String>(
                      // ignore: deprecated_member_use
                      value: selectedOrderId,
                      isExpanded: true,
                      decoration: const InputDecoration(labelText: 'Select Office Delivery Order'),
                      items: widget.orders.take(50).map((o) {
                        return DropdownMenuItem<String>(
                          value: o['_id'].toString(),
                          child: Text('${o['trackingNumber']} — ${o['senderName'] ?? ''} -> ${o['receiverName'] ?? ''}'),
                        );
                      }).toList(),
                      onChanged: (v) {
                        setDlg(() {
                          selectedOrderId = v;
                          final Map<String, dynamic>? match = widget.orders.where((o) => o['_id'].toString() == v).firstOrNull;
                          if (match != null) {
                            nameCtrl.text = '${match['senderName'] ?? ''}';
                            phoneCtrl.text = '${match['senderPhone'] ?? ''}';
                          }
                        });
                      },
                    ),
                  TextField(controller: nameCtrl, decoration: const InputDecoration(labelText: 'Customer Name *')),
                  TextField(controller: phoneCtrl, keyboardType: TextInputType.phone, decoration: const InputDecoration(labelText: 'Customer Phone *')),
                  DropdownButtonFormField<String>(
                    // ignore: deprecated_member_use
                    value: category,
                    decoration: const InputDecoration(labelText: 'Category'),
                    items: const <String>['DELAY', 'MISSING_PARCEL', 'DAMAGED_PARCEL', 'RIDER_BEHAVIOR', 'PAYMENT_DISPUTE', 'OTHER']
                        .map((c) => DropdownMenuItem<String>(value: c, child: Text(c)))
                        .toList(),
                    onChanged: (v) => setDlg(() => category = v ?? category),
                  ),
                  DropdownButtonFormField<String>(
                    // ignore: deprecated_member_use
                    value: priority,
                    decoration: const InputDecoration(labelText: 'Priority'),
                    items: const <String>['LOW', 'MEDIUM', 'HIGH', 'URGENT']
                        .map((p) => DropdownMenuItem<String>(value: p, child: Text(p)))
                        .toList(),
                    onChanged: (v) => setDlg(() => priority = v ?? priority),
                  ),
                  TextField(controller: descCtrl, maxLines: 3, decoration: const InputDecoration(labelText: 'Complaint Details *')),
                  TextField(controller: evidenceCtrl, decoration: const InputDecoration(labelText: 'Supporting Evidence URL / Reference (optional)')),
                ],
              ),
            ),
          ),
          actions: <Widget>[
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            ElevatedButton(
              style: ElevatedButton.styleFrom(backgroundColor: _spGreen, foregroundColor: Colors.white),
              onPressed: () async {
                try {
                  await widget.api.createComplaint(<String, dynamic>{
                    if (selectedOrderId != null) 'deliveryId': selectedOrderId,
                    'customerName': nameCtrl.text.trim(),
                    'customerPhone': phoneCtrl.text.trim(),
                    'category': category,
                    'priority': priority,
                    'description': descCtrl.text.trim(),
                    if (evidenceCtrl.text.trim().isNotEmpty) 'evidenceUrl': evidenceCtrl.text.trim(),
                  });
                  if (ctx.mounted) Navigator.pop(ctx, true);
                  widget.onMessage('Customer complaint logged.');
                } catch (e) {
                  widget.onMessage(e.toString(), error: true);
                }
              },
              child: const Text('Submit Complaint'),
            ),
          ],
        ),
      ),
    );
    if (ok == true) await widget.onRefresh();
  }

  Future<void> _openUpdateComplaintDialog(Map<String, dynamic> c, {String? presetStatus}) async {
    String status = presetStatus ?? '${c['status'] ?? 'IN_PROGRESS'}';
    if (!<String>['OPEN', 'IN_PROGRESS', 'ESCALATED', 'RESOLVED', 'CLOSED'].contains(status)) {
      status = 'IN_PROGRESS';
    }
    final TextEditingController noteCtrl = TextEditingController();
    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (BuildContext ctx) => StatefulBuilder(
        builder: (BuildContext ctx, StateSetter setDlg) => AlertDialog(
          title: Text('Update ${c['complaintNumber'] ?? 'Complaint'}'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              DropdownButtonFormField<String>(
                // ignore: deprecated_member_use
                value: status,
                decoration: const InputDecoration(labelText: 'Status'),
                items: const <String>['OPEN', 'IN_PROGRESS', 'ESCALATED', 'RESOLVED', 'CLOSED']
                    .map((s) => DropdownMenuItem<String>(value: s, child: Text(s)))
                    .toList(),
                onChanged: (v) => setDlg(() => status = v ?? status),
              ),
              TextField(controller: noteCtrl, maxLines: 3, decoration: const InputDecoration(labelText: 'Response / Resolution Note *')),
            ],
          ),
          actions: <Widget>[
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            ElevatedButton(
              style: ElevatedButton.styleFrom(backgroundColor: _spGreen, foregroundColor: Colors.white),
              onPressed: () async {
                try {
                  await widget.api.updateComplaint(c['_id'].toString(), <String, dynamic>{
                    'status': status,
                    'responseMessage': noteCtrl.text.trim(),
                  });
                  if (ctx.mounted) Navigator.pop(ctx, true);
                  widget.onMessage('Complaint updated to $status.');
                } catch (e) {
                  widget.onMessage(e.toString(), error: true);
                }
              },
              child: const Text('Save Update'),
            ),
          ],
        ),
      ),
    );
    if (ok == true) await widget.onRefresh();
  }

  Future<void> _openCreateSupportTicketDialog({String presetCategory = 'OTHER', String presetSubject = ''}) async {
    String category = presetCategory;
    String priority = 'MEDIUM';
    final TextEditingController subjectCtrl = TextEditingController(text: presetSubject);
    final TextEditingController descCtrl = TextEditingController();

    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (BuildContext ctx) => StatefulBuilder(
        builder: (BuildContext ctx, StateSetter setDlg) => AlertDialog(
          title: const Text('Contact Head Office Support'),
          content: SizedBox(
            width: 460,
            child: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  DropdownButtonFormField<String>(
                    // ignore: deprecated_member_use
                    value: category,
                    decoration: const InputDecoration(labelText: 'Issue Category'),
                    items: const <DropdownMenuItem<String>>[
                      DropdownMenuItem(value: 'PRICING', child: Text('Pricing Issues')),
                      DropdownMenuItem(value: 'RIDER', child: Text('Rider Issues')),
                      DropdownMenuItem(value: 'DELIVERY', child: Text('Delivery Issues')),
                      DropdownMenuItem(value: 'PAYMENT', child: Text('Payment Issues')),
                      DropdownMenuItem(value: 'TECHNICAL', child: Text('Technical Issues')),
                      DropdownMenuItem(value: 'INTERSTATE', child: Text('Interstate Delivery Issues')),
                      DropdownMenuItem(value: 'OTHER', child: Text('Other Operational Complaint')),
                    ],
                    onChanged: (v) => setDlg(() => category = v ?? category),
                  ),
                  DropdownButtonFormField<String>(
                    // ignore: deprecated_member_use
                    value: priority,
                    decoration: const InputDecoration(labelText: 'Priority'),
                    items: const <String>['LOW', 'MEDIUM', 'HIGH', 'URGENT']
                        .map((p) => DropdownMenuItem<String>(value: p, child: Text(p)))
                        .toList(),
                    onChanged: (v) => setDlg(() => priority = v ?? priority),
                  ),
                  TextField(controller: subjectCtrl, decoration: const InputDecoration(labelText: 'Subject *')),
                  TextField(controller: descCtrl, maxLines: 4, decoration: const InputDecoration(labelText: 'Describe the issue for Head Office *')),
                ],
              ),
            ),
          ),
          actions: <Widget>[
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            ElevatedButton(
              style: ElevatedButton.styleFrom(backgroundColor: _spGreen, foregroundColor: Colors.white),
              onPressed: () async {
                try {
                  final Map<String, dynamic> t = await widget.api.createSupportTicket(<String, dynamic>{
                    'category': category,
                    'priority': priority,
                    'subject': subjectCtrl.text.trim(),
                    'description': descCtrl.text.trim(),
                  });
                  if (ctx.mounted) Navigator.pop(ctx, true);
                  widget.onMessage('Support ticket ${t['ticketNumber']} sent to Head Office.');
                } catch (e) {
                  widget.onMessage(e.toString(), error: true);
                }
              },
              child: const Text('Send to Head Office'),
            ),
          ],
        ),
      ),
    );
    if (ok == true) await widget.onRefresh();
  }

  Future<void> _openReplyTicketDialog(Map<String, dynamic> t) async {
    final TextEditingController msgCtrl = TextEditingController();
    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (BuildContext ctx) => AlertDialog(
        title: Text('Reply — ${t['ticketNumber']}'),
        content: TextField(controller: msgCtrl, maxLines: 3, decoration: const InputDecoration(labelText: 'Message *')),
        actions: <Widget>[
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
          ElevatedButton(
            style: ElevatedButton.styleFrom(backgroundColor: _spGreen, foregroundColor: Colors.white),
            onPressed: () async {
              try {
                await widget.api.replySupportTicket(t['_id'].toString(), msgCtrl.text.trim());
                if (ctx.mounted) Navigator.pop(ctx, true);
                widget.onMessage('Reply sent.');
              } catch (e) {
                widget.onMessage(e.toString(), error: true);
              }
            },
            child: const Text('Send Reply'),
          ),
        ],
      ),
    );
    if (ok == true) await widget.onRefresh();
  }

  Widget _pricingBadge(bool configured, String configuredText) {
    if (configured) {
      return Text(configuredText, style: const TextStyle(fontWeight: FontWeight.bold, color: _spDarkGreen));
    }
    return Wrap(
      spacing: 8,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: <Widget>[
        const Chip(
          label: Text('Pricing Not Configured', style: TextStyle(fontSize: 11, color: Colors.deepOrange)),
          backgroundColor: Color(0xFFFFF3E0),
          visualDensity: VisualDensity.compact,
        ),
        TextButton(
          onPressed: () => _openCreateSupportTicketDialog(
            presetCategory: 'PRICING',
            presetSubject: 'Request Head Office to configure delivery pricing',
          ),
          child: const Text('Contact Head Office'),
        ),
      ],
    );
  }

  Widget _buildPricingSection() {
    final Map<String, dynamic> intra = Map<String, dynamic>.from(widget.pricing['intraState'] as Map? ?? const <String, dynamic>{});
    final Map<String, dynamic> inter = Map<String, dynamic>.from(widget.pricing['interstate'] as Map? ?? const <String, dynamic>{});
    final Map<String, dynamic> models = Map<String, dynamic>.from(widget.pricing['pricingModels'] as Map? ?? const <String, dynamic>{});
    final List<dynamic> routes = inter['routes'] as List? ?? const <dynamic>[];
    final bool intraOk = intra['configured'] == true && intra['price'] != null;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Card(
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                const Text('Approved Production Delivery Pricing (Head Office Controlled)', style: TextStyle(fontWeight: FontWeight.bold, fontSize: 15)),
                const SizedBox(height: 6),
                const Text(
                  'Delivery Managers view approved rates read-only. To request a pricing change or new route, contact Head Office.',
                  style: TextStyle(fontSize: 12, color: Colors.black54),
                ),
                const Divider(height: 18),
                ListTile(
                  dense: true,
                  contentPadding: EdgeInsets.zero,
                  title: const Text('Intra-State Standard Delivery'),
                  trailing: _pricingBadge(intraOk, _naira(intra['price'])),
                ),
                ListTile(
                  dense: true,
                  contentPadding: EdgeInsets.zero,
                  title: const Text('Interstate Delivery Routes'),
                  trailing: _pricingBadge(routes.isNotEmpty, '${routes.length} Active Route(s)'),
                ),
                for (final MapEntry<String, String> entry in const <MapEntry<String, String>>[
                  MapEntry('distanceBased', 'Distance-Based Pricing'),
                  MapEntry('zoneBased', 'Zone / State-Pair Pricing'),
                  MapEntry('weightBased', 'Weight-Based Pricing'),
                  MapEntry('expressDelivery', 'Express Delivery Pricing'),
                  MapEntry('additionalCharges', 'Additional Applicable Charges'),
                ])
                  Builder(builder: (_) {
                    final Map<String, dynamic> m = Map<String, dynamic>.from(models[entry.key] as Map? ?? const <String, dynamic>{});
                    final bool ok = m['configured'] == true;
                    return ListTile(
                      dense: true,
                      contentPadding: EdgeInsets.zero,
                      title: Text(entry.value),
                      trailing: _pricingBadge(ok, '${m['count'] ?? 1} Configured'),
                    );
                  }),
              ],
            ),
          ),
        ),
        const SizedBox(height: 10),
        Card(
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text('Active Interstate Route Tariffs (${routes.length})', style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 15)),
                const SizedBox(height: 6),
                if (routes.isEmpty)
                  _pricingBadge(false, '')
                else
                  for (final dynamic r in routes)
                    ListTile(
                      dense: true,
                      contentPadding: EdgeInsets.zero,
                      title: Text('${(r as Map)['originState']} -> ${r['destinationState']} (${r['pricingMode'] ?? 'FIXED'})'),
                      subtitle: Text(
                        '${r['pricePerKg'] != null ? 'Per Kg: ${_naira(r['pricePerKg'])} • ' : ''}'
                        '${r['expressFee'] != null ? 'Express: +${_naira(r['expressFee'])}' : 'Standard Tariff'}',
                      ),
                      trailing: _pricingBadge(r['baseFare'] != null, _naira(r['baseFare'])),
                    ),
              ],
            ),
          ),
        ),
      ],
    );
  }

  Widget _buildCalculatorSection() {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Card(
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                const Text('Delivery Price Calculator & Quotation Generator', style: TextStyle(fontWeight: FontWeight.bold, fontSize: 15)),
                const SizedBox(height: 10),
                Row(
                  children: <Widget>[
                    Expanded(child: TextField(controller: _pickupStateCtrl, decoration: const InputDecoration(labelText: 'Pickup State *', isDense: true))),
                    const SizedBox(width: 8),
                    Expanded(child: TextField(controller: _pickupLgaCtrl, decoration: const InputDecoration(labelText: 'Pickup LGA', isDense: true))),
                  ],
                ),
                TextField(controller: _pickupAddrCtrl, decoration: const InputDecoration(labelText: 'Pickup Address', isDense: true)),
                const SizedBox(height: 8),
                Row(
                  children: <Widget>[
                    Expanded(child: TextField(controller: _destStateCtrl, decoration: const InputDecoration(labelText: 'Destination State *', isDense: true))),
                    const SizedBox(width: 8),
                    Expanded(child: TextField(controller: _destLgaCtrl, decoration: const InputDecoration(labelText: 'Destination LGA', isDense: true))),
                  ],
                ),
                TextField(controller: _destAddrCtrl, decoration: const InputDecoration(labelText: 'Destination Address', isDense: true)),
                const SizedBox(height: 8),
                Row(
                  children: <Widget>[
                    Expanded(
                      child: DropdownButtonFormField<String>(
                        // ignore: deprecated_member_use
                        value: _packageType,
                        isDense: true,
                        decoration: const InputDecoration(labelText: 'Package Type'),
                        items: const <String>['PARCEL', 'DOCUMENT', 'ELECTRONICS', 'FRAGILE', 'BULK']
                            .map((p) => DropdownMenuItem<String>(value: p, child: Text(p)))
                            .toList(),
                        onChanged: (v) => setState(() => _packageType = v ?? _packageType),
                      ),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: DropdownButtonFormField<String>(
                        // ignore: deprecated_member_use
                        value: _deliveryType,
                        isDense: true,
                        decoration: const InputDecoration(labelText: 'Delivery Type'),
                        items: const <String>['STANDARD', 'EXPRESS']
                            .map((d) => DropdownMenuItem<String>(value: d, child: Text(d)))
                            .toList(),
                        onChanged: (v) => setState(() => _deliveryType = v ?? _deliveryType),
                      ),
                    ),
                  ],
                ),
                Row(
                  children: <Widget>[
                    Expanded(child: TextField(controller: _weightCtrl, keyboardType: TextInputType.number, decoration: const InputDecoration(labelText: 'Weight (kg)', isDense: true))),
                    const SizedBox(width: 8),
                    Expanded(child: TextField(controller: _distanceCtrl, keyboardType: TextInputType.number, decoration: const InputDecoration(labelText: 'Distance (km, optional)', isDense: true))),
                  ],
                ),
                const SizedBox(height: 12),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: <Widget>[
                    ElevatedButton.icon(
                      style: ElevatedButton.styleFrom(backgroundColor: _spGreen, foregroundColor: Colors.white),
                      onPressed: _calculating ? null : _calculatePrice,
                      icon: const Icon(Icons.calculate_outlined, size: 18),
                      label: Text(_calculating ? 'Calculating...' : 'Calculate Approved Fee'),
                    ),
                    if (_calcResult != null && _calcResult!['pricingConfigured'] == true)
                      OutlinedButton.icon(
                        onPressed: _saveQuotation,
                        icon: const Icon(Icons.description_outlined, size: 18),
                        label: const Text('Save Quotation'),
                      ),
                  ],
                ),
                if (_calcResult != null) ...<Widget>[
                  const SizedBox(height: 12),
                  Container(
                    width: double.infinity,
                    padding: const EdgeInsets.all(12),
                    decoration: BoxDecoration(
                      color: _calcResult!['pricingConfigured'] == true ? const Color(0xFFEBF7F1) : const Color(0xFFFFF3E0),
                      borderRadius: BorderRadius.circular(10),
                    ),
                    child: _calcResult!['pricingConfigured'] == true
                        ? Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: <Widget>[
                              Text(
                                'Approved Delivery Fee: ${_naira(_calcResult!['totalFee'])}',
                                style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 16, color: _spDarkGreen),
                              ),
                              Text(
                                'Base: ${_naira(_calcResult!['baseFee'])} • Weight: ${_naira(_calcResult!['weightSurcharge'])} • Express: ${_naira(_calcResult!['expressSurcharge'])} • Source: ${_calcResult!['pricingSource']}',
                                style: const TextStyle(fontSize: 12),
                              ),
                            ],
                          )
                        : Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: <Widget>[
                              const Text('Pricing Not Configured', style: TextStyle(fontWeight: FontWeight.bold, color: Colors.deepOrange)),
                              Text('${_calcResult!['message'] ?? ''}', style: const TextStyle(fontSize: 12.5)),
                              TextButton(
                                onPressed: () => _openCreateSupportTicketDialog(
                                  presetCategory: 'PRICING',
                                  presetSubject: 'Configure route ${_pickupStateCtrl.text.trim()} -> ${_destStateCtrl.text.trim()}',
                                ),
                                child: const Text('Contact Head Office'),
                              ),
                            ],
                          ),
                  ),
                ],
              ],
            ),
          ),
        ),
        const SizedBox(height: 10),
        Card(
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text('Saved Office Quotations (${widget.quotations.length})', style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 15)),
                const SizedBox(height: 6),
                if (widget.quotations.isEmpty)
                  const Text('No quotations saved yet. Use the calculator above to generate one.')
                else
                  for (final Map<String, dynamic> q in widget.quotations.take(20))
                    Card(
                      margin: const EdgeInsets.only(bottom: 8),
                      elevation: 0,
                      color: const Color(0xFFF7FBF9),
                      child: Padding(
                        padding: const EdgeInsets.all(10),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: <Widget>[
                            Row(
                              children: <Widget>[
                                Expanded(
                                  child: Text(
                                    '${q['quotationNumber']} • ${q['pickupState']} -> ${q['destinationState']}',
                                    style: const TextStyle(fontWeight: FontWeight.bold),
                                  ),
                                ),
                                Chip(
                                  label: Text('${q['status']}', style: const TextStyle(fontSize: 11)),
                                  visualDensity: VisualDensity.compact,
                                ),
                              ],
                            ),
                            Text('${q['packageType']} • ${q['packageWeight']} kg • ${q['deliveryType']} • Fee: ${_naira(q['totalFee'])}'),
                            if (q['convertedTrackingNumber'] != null && '${q['convertedTrackingNumber']}'.isNotEmpty)
                              Text('Converted Order: ${q['convertedTrackingNumber']}', style: const TextStyle(color: _spDarkGreen, fontWeight: FontWeight.w600, fontSize: 12)),
                            const SizedBox(height: 6),
                            Wrap(
                              spacing: 8,
                              children: <Widget>[
                                OutlinedButton.icon(
                                  onPressed: () => _shareQuotation(q),
                                  icon: const Icon(Icons.copy, size: 15),
                                  label: const Text('Copy / Print'),
                                ),
                                OutlinedButton.icon(
                                  onPressed: () => _shareQuotation(q, whatsapp: true),
                                  icon: const Icon(Icons.share, size: 15),
                                  label: const Text('WhatsApp'),
                                ),
                                if (q['status'] != 'CONVERTED')
                                  ElevatedButton.icon(
                                    style: ElevatedButton.styleFrom(backgroundColor: _spGreen, foregroundColor: Colors.white),
                                    onPressed: () => _openConvertQuotationDialog(q),
                                    icon: const Icon(Icons.local_shipping_outlined, size: 15),
                                    label: const Text('Convert to Order'),
                                  ),
                              ],
                            ),
                          ],
                        ),
                      ),
                    ),
              ],
            ),
          ),
        ),
      ],
    );
  }

  Widget _buildComplaintsSection() {
    final List<Map<String, dynamic>> filtered = _complaintFilter == 'ALL'
        ? widget.complaints
        : widget.complaints.where((c) => '${c['status']}'.toUpperCase() == _complaintFilter).toList();

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Wrap(
          spacing: 8,
          runSpacing: 8,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: <Widget>[
            ElevatedButton.icon(
              style: ElevatedButton.styleFrom(backgroundColor: _spGreen, foregroundColor: Colors.white),
              onPressed: _openCreateComplaintDialog,
              icon: const Icon(Icons.add_comment_outlined, size: 18),
              label: const Text('Log Customer Complaint'),
            ),
            for (final String st in const <String>['ALL', 'OPEN', 'IN_PROGRESS', 'ESCALATED', 'RESOLVED', 'CLOSED'])
              ChoiceChip(
                label: Text(st, style: const TextStyle(fontSize: 11.5)),
                selected: _complaintFilter == st,
                onSelected: (_) => setState(() => _complaintFilter = st),
              ),
          ],
        ),
        const SizedBox(height: 10),
        if (filtered.isEmpty)
          const Card(child: Padding(padding: EdgeInsets.all(20), child: Text('No customer complaints in this view.')))
        else
          for (final Map<String, dynamic> c in filtered)
            Card(
              margin: const EdgeInsets.only(bottom: 10),
              child: Padding(
                padding: const EdgeInsets.all(12),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Row(
                      children: <Widget>[
                        Expanded(
                          child: Text(
                            '${c['complaintNumber'] ?? ''} • ${c['trackingNumber'] ?? 'General'} (${c['category'] ?? ''})',
                            style: const TextStyle(fontWeight: FontWeight.bold),
                          ),
                        ),
                        Chip(label: Text('${c['status'] ?? 'OPEN'}', style: const TextStyle(fontSize: 11)), visualDensity: VisualDensity.compact),
                      ],
                    ),
                    Text('Customer: ${c['customerName'] ?? ''} (${c['customerPhone'] ?? ''}) • Priority: ${c['priority'] ?? 'MEDIUM'}', style: const TextStyle(fontSize: 12.5, color: Colors.black54)),
                    const SizedBox(height: 4),
                    Text('${c['description'] ?? ''}'),
                    if ((c['timeline'] as List?)?.isNotEmpty == true) ...<Widget>[
                      const SizedBox(height: 6),
                      Text(
                        'Latest update: ${((c['timeline'] as List).last as Map)['note'] ?? ''}',
                        style: const TextStyle(fontSize: 12, color: _spDarkGreen),
                      ),
                    ],
                    const SizedBox(height: 8),
                    Wrap(
                      spacing: 8,
                      children: <Widget>[
                        OutlinedButton(onPressed: () => _openUpdateComplaintDialog(c, presetStatus: 'IN_PROGRESS'), child: const Text('Respond / Update')),
                        if ('${c['status']}' != 'ESCALATED')
                          OutlinedButton(onPressed: () => _openUpdateComplaintDialog(c, presetStatus: 'ESCALATED'), child: const Text('Escalate to Head Office')),
                        if ('${c['status']}' != 'RESOLVED' && '${c['status']}' != 'CLOSED')
                          ElevatedButton(
                            style: ElevatedButton.styleFrom(backgroundColor: _spGreen, foregroundColor: Colors.white),
                            onPressed: () => _openUpdateComplaintDialog(c, presetStatus: 'RESOLVED'),
                            child: const Text('Mark Resolved'),
                          ),
                      ],
                    ),
                  ],
                ),
              ),
            ),
      ],
    );
  }

  Widget _buildHeadOfficeSupportSection() {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        ElevatedButton.icon(
          style: ElevatedButton.styleFrom(backgroundColor: _spGreen, foregroundColor: Colors.white),
          onPressed: () => _openCreateSupportTicketDialog(),
          icon: const Icon(Icons.support_agent, size: 18),
          label: const Text('New Head Office Support Ticket'),
        ),
        const SizedBox(height: 10),
        if (widget.supportTickets.isEmpty)
          const Card(child: Padding(padding: EdgeInsets.all(20), child: Text('No support tickets opened with Head Office yet.')))
        else
          for (final Map<String, dynamic> t in widget.supportTickets)
            Card(
              margin: const EdgeInsets.only(bottom: 10),
              child: Padding(
                padding: const EdgeInsets.all(12),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Row(
                      children: <Widget>[
                        Expanded(
                          child: Text(
                            '${t['ticketNumber'] ?? ''} — ${t['subject'] ?? ''}',
                            style: const TextStyle(fontWeight: FontWeight.bold),
                          ),
                        ),
                        Chip(label: Text('${t['status'] ?? 'OPEN'}', style: const TextStyle(fontSize: 11)), visualDensity: VisualDensity.compact),
                      ],
                    ),
                    Text('Category: ${t['category']} • Priority: ${t['priority']} • Created: ${t['createdAt'] ?? ''}', style: const TextStyle(fontSize: 12, color: Colors.black54)),
                    const SizedBox(height: 4),
                    Text('${t['description'] ?? ''}'),
                    if ((t['replies'] as List?)?.isNotEmpty == true) ...<Widget>[
                      const Divider(height: 14),
                      for (final dynamic rep in (t['replies'] as List))
                        Padding(
                          padding: const EdgeInsets.only(bottom: 4),
                          child: Text(
                            '[${(rep as Map)['actorRole']}] ${rep['actorName']}: ${rep['message']}',
                            style: const TextStyle(fontSize: 12.5, color: _spDarkGreen),
                          ),
                        ),
                    ],
                    const SizedBox(height: 6),
                    OutlinedButton.icon(
                      onPressed: () => _openReplyTicketDialog(t),
                      icon: const Icon(Icons.reply, size: 16),
                      label: const Text('Reply'),
                    ),
                  ],
                ),
              ),
            ),
      ],
    );
  }

  Widget _buildAuditLogsSection() {
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text('Office Audit Logs (${widget.auditLogs.length}) — Strictly Scoped to Your Office', style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 15)),
            const SizedBox(height: 8),
            if (widget.auditLogs.isEmpty)
              const Text('No audit events recorded for your office yet.')
            else
              for (final Map<String, dynamic> a in widget.auditLogs.take(50))
                ListTile(
                  dense: true,
                  contentPadding: EdgeInsets.zero,
                  title: Text('${a['action']} — ${a['summary'] ?? ''}'),
                  subtitle: Text('${a['createdAt'] ?? ''} • Role: ${a['actorRole'] ?? ''}'),
                ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final List<String> labels = <String>[
      'Delivery Pricing',
      'Price Calculator',
      'Complaints (${widget.complaints.length})',
      'Head Office Support (${widget.supportTickets.length})',
      'Office Audit Logs',
    ];
    return ListView(
      padding: const EdgeInsets.all(14),
      children: <Widget>[
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: List<Widget>.generate(labels.length, (int i) {
            return ChoiceChip(
              label: Text(labels[i]),
              selected: _section == i,
              selectedColor: _spGreen.withValues(alpha: 0.16),
              onSelected: (_) => setState(() => _section = i),
            );
          }),
        ),
        const SizedBox(height: 12),
        if (_section == 0) _buildPricingSection(),
        if (_section == 1) _buildCalculatorSection(),
        if (_section == 2) _buildComplaintsSection(),
        if (_section == 3) _buildHeadOfficeSupportSection(),
        if (_section == 4) _buildAuditLogsSection(),
      ],
    );
  }
}
