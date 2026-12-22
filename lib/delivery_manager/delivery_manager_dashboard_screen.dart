import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../login_screen.dart';
import '../services/delivery_document_actions.dart';
import '../services/session_store.dart';
import '../widgets/delivery_document_dialog.dart';
import 'delivery_manager_api.dart';
import 'delivery_manager_riders_widgets.dart';
import 'delivery_manager_support_pricing_widgets.dart';

class DeliveryManagerDashboardScreen extends StatefulWidget {
  const DeliveryManagerDashboardScreen({
    super.key,
    this.api,
  });

  final DeliveryManagerApi? api;

  @override
  State<DeliveryManagerDashboardScreen> createState() =>
      _DeliveryManagerDashboardScreenState();
}

class _DeliveryManagerDashboardScreenState
    extends State<DeliveryManagerDashboardScreen>
    with SingleTickerProviderStateMixin {
  static const Color _brandGreen = Color(0xFF0B6E4F);
  static const Color _brandDark = Color(0xFF074D37);
  static const Color _brandSurface = Color(0xFFF3FAF6);

  late final DeliveryManagerApi _api;
  late final TabController _tabController;

  String _period = 'monthly';
  String _orderStatus = 'ALL';
  String _orderSource = 'ALL';
  String _orderScope = 'ALL';
  String _orderSearch = '';
  bool _loading = true;
  String _error = '';

  Map<String, dynamic> _dashboard = <String, dynamic>{};
  List<Map<String, dynamic>> _orders = <Map<String, dynamic>>[];
  List<Map<String, dynamic>> _riders = <Map<String, dynamic>>[];
  List<Map<String, dynamic>> _expenses = <Map<String, dynamic>>[];
  List<Map<String, dynamic>> _reconciliations = <Map<String, dynamic>>[];
  List<Map<String, dynamic>> _complaints = <Map<String, dynamic>>[];
  List<Map<String, dynamic>> _quotations = <Map<String, dynamic>>[];
  List<Map<String, dynamic>> _supportTickets = <Map<String, dynamic>>[];
  List<Map<String, dynamic>> _auditLogs = <Map<String, dynamic>>[];
  Map<String, dynamic> _analytics = <String, dynamic>{};
  Map<String, dynamic> _pricing = <String, dynamic>{};

  @override
  void initState() {
    super.initState();
    _api = widget.api ?? DeliveryManagerApi();
    _tabController = TabController(length: 6, vsync: this);
    _loadAll();
  }

  @override
  void dispose() {
    _tabController.dispose();
    super.dispose();
  }

  String _naira(dynamic value) {
    final double n = (value is num) ? value.toDouble() : double.tryParse('$value') ?? 0;
    return '₦${n.toStringAsFixed(2)}';
  }

  void _snack(String msg, {bool error = false}) {
    if (!mounted) return;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(msg),
          backgroundColor: error ? Colors.red.shade700 : _brandGreen,
          behavior: SnackBarBehavior.floating,
        ),
      );
  }

  Future<void> _signOut() async {
    try {
      await SessionStore.clear();
      final SharedPreferences prefs = await SharedPreferences.getInstance();
      await prefs.clear();
    } catch (_) {}
    if (!mounted) return;
    Navigator.of(context).pushAndRemoveUntil(
      MaterialPageRoute<void>(builder: (_) => const LoginScreen()),
      (_) => false,
    );
  }

  Future<void> _loadAll() async {
    if (mounted) {
      setState(() {
        _loading = true;
        _error = '';
      });
    }
    try {
      final List<dynamic> results = await Future.wait<dynamic>(<Future<dynamic>>[
        _api.getDashboard(period: _period),
        _api.getOrders(
          status: _orderStatus,
          source: _orderSource,
          scope: _orderScope,
          search: _orderSearch,
          period: _period,
        ),
        _api.getRiders(period: _period),
        _api.getExpenses(period: _period),
        _api.getReconciliations(),
        _api.getAnalytics(period: _period),
        _api.getComplaints(),
        _api.getPricingOverview(),
        _api.getAuditLogs(),
        _api.getQuotations(),
        _api.getSupportTickets(),
      ]);
      if (!mounted) return;
      final Map<String, dynamic> ordersPayload = Map<String, dynamic>.from(results[1] as Map);
      setState(() {
        _dashboard = Map<String, dynamic>.from(results[0] as Map);
        _orders = (ordersPayload['items'] as List? ?? const <dynamic>[])
            .whereType<Map>()
            .map((m) => Map<String, dynamic>.from(m))
            .toList();
        _riders = List<Map<String, dynamic>>.from(results[2] as List);
        _expenses = List<Map<String, dynamic>>.from(results[3] as List);
        _reconciliations = List<Map<String, dynamic>>.from(results[4] as List);
        _analytics = Map<String, dynamic>.from(results[5] as Map);
        _complaints = List<Map<String, dynamic>>.from(results[6] as List);
        _pricing = Map<String, dynamic>.from(results[7] as Map);
        _auditLogs = List<Map<String, dynamic>>.from(results[8] as List);
        _quotations = List<Map<String, dynamic>>.from(results[9] as List);
        _supportTickets = List<Map<String, dynamic>>.from(results[10] as List);
      });
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = e.toString());
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _openCreateOfflineOrderDialog() async {
    final Map<String, dynamic>? office = _dashboard['assignedOffice'] is Map
        ? Map<String, dynamic>.from(_dashboard['assignedOffice'] as Map)
        : null;
    final TextEditingController senderName = TextEditingController();
    final TextEditingController senderPhone = TextEditingController();
    final TextEditingController receiverName = TextEditingController();
    final TextEditingController receiverPhone = TextEditingController();
    final TextEditingController pickupAddr = TextEditingController(text: office?['address']?.toString() ?? '');
    final TextEditingController deliveryAddr = TextEditingController();
    final TextEditingController pickupState = TextEditingController(text: office?['state']?.toString() ?? '');
    final TextEditingController deliveryState = TextEditingController(text: office?['state']?.toString() ?? '');
    final TextEditingController pickupLga = TextEditingController(text: office?['lga']?.toString() ?? '');
    final TextEditingController parcelDesc = TextEditingController();
    final TextEditingController qty = TextEditingController(text: '1');
    final TextEditingController weight = TextEditingController(text: '1');
    final TextEditingController fee = TextEditingController();
    final TextEditingController payRef = TextEditingController();
    String scope = 'INTRASTATE';
    String source = 'OFFLINE_WALK_IN';
    String speed = 'STANDARD';
    String payMethod = 'CASH';
    String payStatus = 'PAID';

    final bool? created = await showDialog<bool>(
      context: context,
      builder: (BuildContext ctx) => StatefulBuilder(
        builder: (BuildContext ctx, StateSetter setDlg) => AlertDialog(
          title: const Text('Create Offline / Walk-in Delivery Order'),
          content: SizedBox(
            width: 520,
            child: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Row(
                    children: <Widget>[
                      Expanded(
                        child: DropdownButtonFormField<String>(
                          // ignore: deprecated_member_use
                          value: scope,
                          decoration: const InputDecoration(labelText: 'Delivery Scope'),
                          items: const <DropdownMenuItem<String>>[
                            DropdownMenuItem(value: 'INTRASTATE', child: Text('Local / Intra-State')),
                            DropdownMenuItem(value: 'INTERSTATE', child: Text('Interstate')),
                          ],
                          onChanged: (v) => setDlg(() => scope = v ?? scope),
                        ),
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: DropdownButtonFormField<String>(
                          // ignore: deprecated_member_use
                          value: source,
                          decoration: const InputDecoration(labelText: 'Order Source'),
                          items: const <DropdownMenuItem<String>>[
                            DropdownMenuItem(value: 'OFFLINE_WALK_IN', child: Text('Walk-in Customer')),
                            DropdownMenuItem(value: 'OFFLINE_OFFICE', child: Text('Office Desk')),
                            DropdownMenuItem(value: 'OFFLINE_PHONE', child: Text('Phone Booking')),
                          ],
                          onChanged: (v) => setDlg(() => source = v ?? source),
                        ),
                      ),
                    ],
                  ),
                  TextField(controller: senderName, decoration: const InputDecoration(labelText: 'Sender Full Name *')),
                  TextField(controller: senderPhone, decoration: const InputDecoration(labelText: 'Sender Phone *')),
                  TextField(controller: receiverName, decoration: const InputDecoration(labelText: 'Receiver Full Name *')),
                  TextField(controller: receiverPhone, decoration: const InputDecoration(labelText: 'Receiver Phone *')),
                  TextField(controller: pickupAddr, decoration: const InputDecoration(labelText: 'Pickup Address *')),
                  TextField(controller: deliveryAddr, decoration: const InputDecoration(labelText: 'Delivery Address *')),
                  Row(
                    children: <Widget>[
                      Expanded(child: TextField(controller: pickupState, decoration: const InputDecoration(labelText: 'Pickup State *'))),
                      const SizedBox(width: 8),
                      Expanded(child: TextField(controller: deliveryState, decoration: const InputDecoration(labelText: 'Delivery State *'))),
                    ],
                  ),
                  TextField(controller: pickupLga, decoration: const InputDecoration(labelText: 'Pickup LGA')),
                  TextField(controller: parcelDesc, decoration: const InputDecoration(labelText: 'Parcel Description *')),
                  Row(
                    children: <Widget>[
                      Expanded(child: TextField(controller: qty, keyboardType: TextInputType.number, decoration: const InputDecoration(labelText: 'Quantity'))),
                      const SizedBox(width: 8),
                      Expanded(child: TextField(controller: weight, keyboardType: TextInputType.number, decoration: const InputDecoration(labelText: 'Weight (kg)'))),
                      const SizedBox(width: 8),
                      Expanded(child: TextField(controller: fee, keyboardType: TextInputType.number, decoration: const InputDecoration(labelText: 'Fee (₦) *'))),
                    ],
                  ),
                  Row(
                    children: <Widget>[
                      Expanded(
                        child: DropdownButtonFormField<String>(
                          // ignore: deprecated_member_use
                          value: speed,
                          decoration: const InputDecoration(labelText: 'Speed'),
                          items: const <DropdownMenuItem<String>>[
                            DropdownMenuItem(value: 'STANDARD', child: Text('Standard')),
                            DropdownMenuItem(value: 'EXPRESS', child: Text('Express')),
                            DropdownMenuItem(value: 'SAME_DAY', child: Text('Same Day')),
                          ],
                          onChanged: (v) => setDlg(() => speed = v ?? speed),
                        ),
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: DropdownButtonFormField<String>(
                          // ignore: deprecated_member_use
                          value: payMethod,
                          decoration: const InputDecoration(labelText: 'Payment Method'),
                          items: const <DropdownMenuItem<String>>[
                            DropdownMenuItem(value: 'CASH', child: Text('Cash')),
                            DropdownMenuItem(value: 'POS', child: Text('POS')),
                            DropdownMenuItem(value: 'BANK_TRANSFER', child: Text('Bank Transfer')),
                            DropdownMenuItem(value: 'WALLET', child: Text('Wallet')),
                          ],
                          onChanged: (v) => setDlg(() => payMethod = v ?? payMethod),
                        ),
                      ),
                    ],
                  ),
                  DropdownButtonFormField<String>(
                    // ignore: deprecated_member_use
                    value: payStatus,
                    decoration: const InputDecoration(labelText: 'Payment Status'),
                    items: const <DropdownMenuItem<String>>[
                      DropdownMenuItem(value: 'PAID', child: Text('Paid')),
                      DropdownMenuItem(value: 'PENDING', child: Text('Pending / Pay on Delivery')),
                    ],
                    onChanged: (v) => setDlg(() => payStatus = v ?? payStatus),
                  ),
                  TextField(controller: payRef, decoration: const InputDecoration(labelText: 'Payment / POS / Bank Reference')),
                ],
              ),
            ),
          ),
          actions: <Widget>[
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            ElevatedButton(
              style: ElevatedButton.styleFrom(backgroundColor: _brandGreen, foregroundColor: Colors.white),
              onPressed: () async {
                try {
                  final Map<String, dynamic> res = await _api.createOfflineOrder(<String, dynamic>{
                    'deliveryScope': scope,
                    'orderSource': source,
                    'serviceSpeed': speed,
                    'senderName': senderName.text.trim(),
                    'senderPhone': senderPhone.text.trim(),
                    'receiverName': receiverName.text.trim(),
                    'receiverPhone': receiverPhone.text.trim(),
                    'pickupAddress': pickupAddr.text.trim(),
                    'deliveryAddress': deliveryAddr.text.trim(),
                    'pickupState': pickupState.text.trim(),
                    'deliveryState': deliveryState.text.trim(),
                    'pickupLga': pickupLga.text.trim(),
                    'packageName': parcelDesc.text.trim(),
                    'packageDescription': parcelDesc.text.trim(),
                    'packageQuantity': int.tryParse(qty.text) ?? 1,
                    'packageWeight': double.tryParse(weight.text) ?? 1,
                    'deliveryFee': double.tryParse(fee.text) ?? 0,
                    'paymentMethod': payMethod,
                    'paymentStatus': payStatus,
                    'paymentReference': payRef.text.trim(),
                  });
                  if (ctx.mounted) Navigator.pop(ctx, true);
                  _snack('Offline order created: ${res['trackingNumber']}');
                } catch (e) {
                  _snack(e.toString(), error: true);
                }
              },
              child: const Text('Create Order'),
            ),
          ],
        ),
      ),
    );
    if (created == true) await _loadAll();
  }

  Future<void> _openAssignRiderDialog(Map<String, dynamic> order) async {
    if (_riders.isEmpty) {
      _snack('No riders are available in your assigned office yet.', error: true);
      return;
    }
    String selectedRider = _riders.first['_id'].toString();
    final TextEditingController noteCtrl = TextEditingController();
    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (BuildContext ctx) => StatefulBuilder(
        builder: (BuildContext ctx, StateSetter setDlg) => AlertDialog(
          title: Text('Assign Rider — ${order['trackingNumber']}'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              DropdownButtonFormField<String>(
                // ignore: deprecated_member_use
                value: selectedRider,
                decoration: const InputDecoration(labelText: 'Select Office Rider'),
                items: _riders
                    .map((r) => DropdownMenuItem<String>(
                          value: r['_id'].toString(),
                          child: Text('${r['fullName'] ?? r['name']} (${r['phone'] ?? ''})'),
                        ))
                    .toList(),
                onChanged: (v) => setDlg(() => selectedRider = v ?? selectedRider),
              ),
              TextField(controller: noteCtrl, decoration: const InputDecoration(labelText: 'Dispatch Note')),
            ],
          ),
          actions: <Widget>[
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            ElevatedButton(
              style: ElevatedButton.styleFrom(backgroundColor: _brandGreen, foregroundColor: Colors.white),
              onPressed: () async {
                try {
                  await _api.assignRider(order['_id'].toString(), selectedRider, note: noteCtrl.text.trim());
                  if (ctx.mounted) Navigator.pop(ctx, true);
                  _snack('Rider assigned to ${order['trackingNumber']}.');
                } catch (e) {
                  _snack(e.toString(), error: true);
                }
              },
              child: const Text('Assign Rider'),
            ),
          ],
        ),
      ),
    );
    if (ok == true) await _loadAll();
  }

  Future<void> _openUpdateStatusDialog(Map<String, dynamic> order) async {
    String nextStatus = 'PICKED_UP';
    final TextEditingController noteCtrl = TextEditingController();
    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (BuildContext ctx) => StatefulBuilder(
        builder: (BuildContext ctx, StateSetter setDlg) => AlertDialog(
          title: Text('Update Status — ${order['trackingNumber']}'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              DropdownButtonFormField<String>(
                // ignore: deprecated_member_use
                value: nextStatus,
                decoration: const InputDecoration(labelText: 'Next Status'),
                items: const <String>['ASSIGNED', 'ACCEPTED', 'PICKED_UP', 'IN_TRANSIT', 'DELIVERED', 'FAILED', 'RETURNED', 'CANCELLED']
                    .map((s) => DropdownMenuItem<String>(value: s, child: Text(s)))
                    .toList(),
                onChanged: (v) => setDlg(() => nextStatus = v ?? nextStatus),
              ),
              TextField(controller: noteCtrl, decoration: const InputDecoration(labelText: 'Operational Note / POD')),
            ],
          ),
          actions: <Widget>[
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            ElevatedButton(
              style: ElevatedButton.styleFrom(backgroundColor: _brandGreen, foregroundColor: Colors.white),
              onPressed: () async {
                try {
                  await _api.updateOrderStatus(order['_id'].toString(), status: nextStatus, note: noteCtrl.text.trim());
                  if (ctx.mounted) Navigator.pop(ctx, true);
                  _snack('Order ${order['trackingNumber']} updated to $nextStatus.');
                } catch (e) {
                  _snack(e.toString(), error: true);
                }
              },
              child: const Text('Update Status'),
            ),
          ],
        ),
      ),
    );
    if (ok == true) await _loadAll();
  }

  Future<void> _openConfirmPaymentDialog(Map<String, dynamic> order) async {
    String method = 'CASH';
    final TextEditingController refCtrl = TextEditingController();
    final double fee = double.tryParse('${order['deliveryFee'] ?? 0}') ?? 0;
    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (BuildContext ctx) => StatefulBuilder(
        builder: (BuildContext ctx, StateSetter setDlg) => AlertDialog(
          title: Text('Confirm Payment — ${order['trackingNumber']}'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Text('Delivery Fee: ${_naira(fee)}', style: const TextStyle(fontWeight: FontWeight.bold)),
              const SizedBox(height: 8),
              DropdownButtonFormField<String>(
                // ignore: deprecated_member_use
                value: method,
                decoration: const InputDecoration(labelText: 'Payment Method'),
                items: const <DropdownMenuItem<String>>[
                  DropdownMenuItem(value: 'CASH', child: Text('Cash')),
                  DropdownMenuItem(value: 'POS', child: Text('POS')),
                  DropdownMenuItem(value: 'BANK_TRANSFER', child: Text('Bank Transfer')),
                ],
                onChanged: (v) => setDlg(() => method = v ?? method),
              ),
              TextField(controller: refCtrl, decoration: const InputDecoration(labelText: 'Receipt / POS / Bank Reference')),
            ],
          ),
          actions: <Widget>[
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            ElevatedButton(
              style: ElevatedButton.styleFrom(backgroundColor: _brandGreen, foregroundColor: Colors.white),
              onPressed: () async {
                try {
                  await _api.confirmPayment(
                    order['_id'].toString(),
                    paymentMethod: method,
                    paymentReference: refCtrl.text.trim(),
                    amountReceived: fee,
                  );
                  if (ctx.mounted) Navigator.pop(ctx, true);
                  _snack('Payment confirmed for ${order['trackingNumber']}.');
                } catch (e) {
                  _snack(e.toString(), error: true);
                }
              },
              child: const Text('Confirm Payment'),
            ),
          ],
        ),
      ),
    );
    if (ok == true) await _loadAll();
  }

  Future<void> _openDocumentDialog(Map<String, dynamic> order, {required bool waybill}) async {
    await showDialog<void>(
      context: context,
      builder: (_) => DeliveryDocumentDialog(
        delivery: order,
        initialWaybill: waybill,
        pdfFetcher: (String orderId, {required bool waybill, required String format}) =>
            _api.getDocumentPdfBytes(orderId, waybill: waybill, format: format),
        htmlFetcher: (String orderId, {required bool waybill, required String format}) =>
            _api.getDocumentHtml(orderId, waybill: waybill, format: format),
        downloadAction: downloadCustomerDeliveryPdf,
        shareAction: shareCustomerDeliveryPdf,
        printAction: ({required Uint8List pdfBytes, required String htmlContent, required String jobName}) =>
            printCustomerDeliveryDocument(
              pdfBytes: kIsWeb ? Uint8List(0) : pdfBytes,
              htmlContent: htmlContent,
              jobName: jobName,
            ),
      ),
    );
  }

  Widget _kpiCard(String label, String value, IconData icon, {Color? accent}) {
    final Color c = accent ?? _brandGreen;
    return Container(
      width: 195,
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: c.withValues(alpha: 0.22)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(icon, size: 17, color: c),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  label,
                  style: TextStyle(fontSize: 12, color: Colors.grey.shade700, fontWeight: FontWeight.w600),
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          Text(value, style: TextStyle(fontSize: 19, fontWeight: FontWeight.w800, color: c)),
        ],
      ),
    );
  }

  Widget _buildManagerIdentityCard() {
    final Map<String, dynamic> mgr = Map<String, dynamic>.from(
        _dashboard['managerProfile'] as Map? ?? const <String, dynamic>{});
    final Map<String, dynamic>? office = _dashboard['assignedOffice'] is Map
        ? Map<String, dynamic>.from(_dashboard['assignedOffice'] as Map)
        : null;
    final String fullName = (mgr['fullName']?.toString().trim() ?? '');
    final String managerId = (mgr['managerId']?.toString().trim() ?? '');
    final String status = (mgr['status']?.toString().trim() ?? 'ACTIVE');
    final String photoUrl = (mgr['profilePhotoUrl']?.toString().trim() ?? '');
    final String initials = fullName.isNotEmpty
        ? fullName.split(RegExp(r'\s+')).where((s) => s.isNotEmpty).take(2).map((s) => s[0].toUpperCase()).join()
        : 'DM';

    final Map<String, dynamic> geo = office != null && office['geoLocation'] is Map
        ? Map<String, dynamic>.from(office['geoLocation'] as Map)
        : <String, dynamic>{};
    final String geoText = (geo['latitude'] != null && geo['longitude'] != null)
        ? '${geo['latitude']}, ${geo['longitude']}${(geo['landmark']?.toString().isNotEmpty == true) ? ' (${geo['landmark']})' : ''}'
        : ((geo['landmark']?.toString().isNotEmpty == true) ? geo['landmark'].toString() : 'Not set');

    return Container(
      margin: const EdgeInsets.only(bottom: 14),
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        gradient: const LinearGradient(
          colors: <Color>[_brandDark, _brandGreen],
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
        ),
        borderRadius: BorderRadius.circular(14),
      ),
      child: Wrap(
        spacing: 20,
        runSpacing: 14,
        crossAxisAlignment: WrapCrossAlignment.center,
        children: <Widget>[
          Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              CircleAvatar(
                radius: 30,
                backgroundColor: Colors.white.withValues(alpha: 0.2),
                backgroundImage: photoUrl.isNotEmpty ? NetworkImage(photoUrl) : null,
                child: photoUrl.isEmpty
                    ? Text(initials, style: const TextStyle(color: Colors.white, fontSize: 20, fontWeight: FontWeight.bold))
                    : null,
              ),
              const SizedBox(width: 14),
              Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    fullName.isNotEmpty ? fullName : 'Delivery Manager',
                    style: const TextStyle(color: Colors.white, fontSize: 17, fontWeight: FontWeight.w800),
                  ),
                  const SizedBox(height: 3),
                  Row(
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      Text('Manager ID: $managerId', style: const TextStyle(color: Colors.white70, fontSize: 12.5)),
                      const SizedBox(width: 8),
                      Container(
                        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                        decoration: BoxDecoration(
                          color: status == 'ACTIVE' ? Colors.greenAccent.shade400 : Colors.orangeAccent,
                          borderRadius: BorderRadius.circular(999),
                        ),
                        child: Text(status, style: const TextStyle(color: Color(0xFF073B2A), fontSize: 11, fontWeight: FontWeight.w800)),
                      ),
                    ],
                  ),
                ],
              ),
            ],
          ),
          if (office != null)
            Container(
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: Colors.white.withValues(alpha: 0.14),
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: Colors.white24),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    'Office: ${office['name']} (${office['officeId'] ?? office['officeCode']})',
                    style: const TextStyle(color: Colors.white, fontWeight: FontWeight.w700, fontSize: 14),
                  ),
                  const SizedBox(height: 4),
                  Text('Address: ${office['address']} — ${office['lga']}, ${office['state']}', style: const TextStyle(color: Colors.white70, fontSize: 12.5)),
                  Text('Location: $geoText  •  Contact: ${office['contactPhone']}', style: const TextStyle(color: Colors.white70, fontSize: 12.5)),
                ],
              ),
            )
          else
            Container(
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: Colors.amber.shade700.withValues(alpha: 0.25),
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: Colors.amberAccent),
              ),
              child: const Text(
                'No Delivery Office assigned yet. Please contact Head Office to assign your Delivery Office to unlock office orders, riders, and reports.',
                style: TextStyle(color: Colors.white, fontSize: 13, fontWeight: FontWeight.w600),
              ),
            ),
        ],
      ),
    );
  }

  Widget _buildOverviewTab() {
    final Map<String, dynamic> kpis = Map<String, dynamic>.from(_dashboard['kpis'] as Map? ?? const <String, dynamic>{});
    final Map<String, dynamic> statusCounts = Map<String, dynamic>.from(kpis['statusCounts'] as Map? ?? const <String, dynamic>{});
    final Map<String, dynamic> payBreakdown = Map<String, dynamic>.from(kpis['byPaymentMethod'] as Map? ?? const <String, dynamic>{});

    return ListView(
      padding: const EdgeInsets.all(16),
      children: <Widget>[
        _buildManagerIdentityCard(),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: <Widget>[
            for (final String p in const <String>['daily', 'weekly', 'monthly', 'yearly', 'all'])
              ChoiceChip(
                label: Text(p.toUpperCase()),
                selected: _period == p,
                selectedColor: _brandGreen.withValues(alpha: 0.16),
                onSelected: (_) {
                  setState(() => _period = p);
                  _loadAll();
                },
              ),
            const SizedBox(width: 6),
            ElevatedButton.icon(
              style: ElevatedButton.styleFrom(backgroundColor: _brandGreen, foregroundColor: Colors.white),
              onPressed: _openCreateOfflineOrderDialog,
              icon: const Icon(Icons.add_box_outlined, size: 18),
              label: const Text('Create Offline Delivery'),
            ),
          ],
        ),
        const SizedBox(height: 14),
        Wrap(
          spacing: 12,
          runSpacing: 12,
          children: <Widget>[
            _kpiCard('Total Deliveries', '${kpis['totalDeliveries'] ?? 0}', Icons.local_shipping_outlined),
            _kpiCard('Online App Orders', '${kpis['onlineOrders'] ?? 0}', Icons.phone_android),
            _kpiCard('Offline Walk-in/Desk', '${kpis['offlineOrders'] ?? 0}', Icons.storefront),
            _kpiCard('Active / Inactive Riders', '${kpis['activeRiders'] ?? 0} / ${kpis['inactiveRiders'] ?? 0}', Icons.two_wheeler),
            _kpiCard('Total Revenue', _naira(kpis['totalRevenue']), Icons.payments_outlined),
            _kpiCard('Collected Payments', _naira(kpis['collectedPayments']), Icons.verified_outlined, accent: Colors.teal.shade700),
            _kpiCard('Outstanding Payments', _naira(kpis['outstandingPayments']), Icons.pending_actions, accent: Colors.orange.shade800),
            _kpiCard('Total Expenses', _naira(kpis['totalExpenses']), Icons.receipt_long, accent: Colors.red.shade700),
            _kpiCard('Net Profit', _naira(kpis['netProfit']), Icons.trending_up, accent: _brandDark),
          ],
        ),
        const SizedBox(height: 16),
        Card(
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                const Text('Delivery Status Breakdown', style: TextStyle(fontWeight: FontWeight.bold, fontSize: 15)),
                const SizedBox(height: 8),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: statusCounts.entries.map((e) => Chip(label: Text('${e.key}: ${e.value}'))).toList(),
                ),
                const Divider(height: 22),
                const Text('Collected Revenue by Payment Method', style: TextStyle(fontWeight: FontWeight.bold, fontSize: 15)),
                const SizedBox(height: 8),
                Wrap(
                  spacing: 16,
                  runSpacing: 8,
                  children: <Widget>[
                    Text('Cash: ${_naira(payBreakdown['CASH'])}'),
                    Text('POS: ${_naira(payBreakdown['POS'])}'),
                    Text('Bank Transfer: ${_naira(payBreakdown['BANK_TRANSFER'])}'),
                    Text('Wallet: ${_naira(payBreakdown['WALLET'])}'),
                  ],
                ),
              ],
            ),
          ),
        ),
      ],
    );
  }

  Widget _buildOrdersTab() {
    return Column(
      children: <Widget>[
        Padding(
          padding: const EdgeInsets.all(12),
          child: Wrap(
            spacing: 8,
            runSpacing: 8,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: <Widget>[
              SizedBox(
                width: 220,
                child: TextField(
                  decoration: const InputDecoration(
                    hintText: 'Search tracking #, sender, receiver...',
                    prefixIcon: Icon(Icons.search),
                    isDense: true,
                    border: OutlineInputBorder(),
                  ),
                  onSubmitted: (v) {
                    setState(() => _orderSearch = v);
                    _loadAll();
                  },
                ),
              ),
              DropdownButton<String>(
                value: _orderStatus,
                items: const <String>['ALL', 'PENDING', 'ASSIGNED', 'ACCEPTED', 'PICKED_UP', 'IN_TRANSIT', 'DELIVERED', 'FAILED', 'RETURNED', 'CANCELLED']
                    .map((s) => DropdownMenuItem(value: s, child: Text('Status: $s')))
                    .toList(),
                onChanged: (v) {
                  setState(() => _orderStatus = v ?? 'ALL');
                  _loadAll();
                },
              ),
              DropdownButton<String>(
                value: _orderSource,
                items: const <String>['ALL', 'ONLINE_APP', 'OFFLINE_WALK_IN', 'OFFLINE_OFFICE', 'OFFLINE_PHONE']
                    .map((s) => DropdownMenuItem(value: s, child: Text('Source: $s')))
                    .toList(),
                onChanged: (v) {
                  setState(() => _orderSource = v ?? 'ALL');
                  _loadAll();
                },
              ),
              DropdownButton<String>(
                value: _orderScope,
                items: const <String>['ALL', 'INTRASTATE', 'INTERSTATE']
                    .map((s) => DropdownMenuItem(value: s, child: Text('Scope: $s')))
                    .toList(),
                onChanged: (v) {
                  setState(() => _orderScope = v ?? 'ALL');
                  _loadAll();
                },
              ),
              ElevatedButton.icon(
                style: ElevatedButton.styleFrom(backgroundColor: _brandGreen, foregroundColor: Colors.white),
                onPressed: _openCreateOfflineOrderDialog,
                icon: const Icon(Icons.add),
                label: const Text('Create Offline Delivery'),
              ),
            ],
          ),
        ),
        Expanded(
          child: _orders.isEmpty
              ? const Center(child: Text('No delivery orders match the current filter.'))
              : ListView.separated(
                  padding: const EdgeInsets.all(12),
                  itemCount: _orders.length,
                  separatorBuilder: (_, __) => const SizedBox(height: 8),
                  itemBuilder: (_, int i) {
                    final Map<String, dynamic> o = _orders[i];
                    final bool unpaidOffline =
                        o['paymentStatus'] != 'PAID' && o['paymentMethod'] != 'WALLET' && o['status'] != 'CANCELLED';
                    return Card(
                      child: Padding(
                        padding: const EdgeInsets.all(12),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: <Widget>[
                            Wrap(
                              spacing: 8,
                              runSpacing: 6,
                              crossAxisAlignment: WrapCrossAlignment.center,
                              children: <Widget>[
                                Text(
                                  '${o['trackingNumber']} • ${o['orderSource'] ?? 'ONLINE_APP'} • ${o['deliveryScope'] ?? 'INTRASTATE'}',
                                  style: const TextStyle(fontWeight: FontWeight.bold, color: _brandDark),
                                ),
                                Chip(label: Text('${o['status']}')),
                                Chip(label: Text('${o['paymentStatus']} (${o['paymentMethod'] ?? 'WALLET'})')),
                              ],
                            ),
                            const SizedBox(height: 6),
                            Text('From: ${o['senderName']} (${o['senderPhone']}) — ${o['pickupAddress']} (${o['pickupState'] ?? ''})'),
                            Text('To: ${o['receiverName']} (${o['receiverPhone']}) — ${o['deliveryAddress']} (${o['deliveryState'] ?? ''})'),
                            Text('Parcel: ${o['packageName']} • Fee: ${_naira(o['deliveryFee'])} • Rider: ${(o['riderName']?.toString().isNotEmpty == true) ? o['riderName'] : 'Unassigned'}'),
                            const SizedBox(height: 8),
                            Wrap(
                              spacing: 8,
                              runSpacing: 6,
                              children: <Widget>[
                                OutlinedButton.icon(
                                  onPressed: () => _openAssignRiderDialog(o),
                                  icon: const Icon(Icons.two_wheeler, size: 16),
                                  label: const Text('Assign Rider'),
                                ),
                                if (unpaidOffline)
                                  OutlinedButton.icon(
                                    onPressed: () => _openConfirmPaymentDialog(o),
                                    icon: const Icon(Icons.verified, size: 16),
                                    label: const Text('Confirm Payment'),
                                  ),
                                OutlinedButton.icon(
                                  onPressed: () => _openUpdateStatusDialog(o),
                                  icon: const Icon(Icons.sync_alt, size: 16),
                                  label: const Text('Update Status'),
                                ),
                                OutlinedButton.icon(
                                  onPressed: () async {
                                    final String url = o['trackingUrl']?.toString() ?? 'https://servicepay.ng/#/track/${o['trackingNumber']}';
                                    await Clipboard.setData(ClipboardData(text: url));
                                    _snack('Tracking link copied: $url');
                                  },
                                  icon: const Icon(Icons.link, size: 16),
                                  label: const Text('Track Link'),
                                ),
                                OutlinedButton.icon(
                                  onPressed: () => _openDocumentDialog(o, waybill: false),
                                  icon: const Icon(Icons.receipt_long, size: 16),
                                  label: const Text('Receipt (PDF/Print/Share)'),
                                ),
                                OutlinedButton.icon(
                                  onPressed: () => _openDocumentDialog(o, waybill: true),
                                  icon: const Icon(Icons.description_outlined, size: 16),
                                  label: const Text('Waybill'),
                                ),
                              ],
                            ),
                          ],
                        ),
                      ),
                    );
                  },
                ),
        ),
      ],
    );
  }

  Widget _buildRidersTab() {
    final Map<String, dynamic> identity = Map<String, dynamic>.from(
      _dashboard['identity'] as Map? ?? const <String, dynamic>{},
    );
    final dynamic rawOffice = _dashboard['assignedOffice'] ?? identity['office'];
    final Map<String, dynamic>? assignedOffice = rawOffice is Map
        ? Map<String, dynamic>.from(rawOffice)
        : null;
    return DeliveryManagerRidersTab(
      api: _api,
      riders: _riders,
      assignedOffice: assignedOffice,
      period: _period,
      onPeriodChanged: (String nextPeriod) {
        setState(() => _period = nextPeriod);
        _loadAll();
      },
      onRefresh: _loadAll,
      onMessage: _snack,
    );
  }

  Widget _buildFinancialsTab() {
    return ListView(
      padding: const EdgeInsets.all(14),
      children: <Widget>[
        Wrap(
          spacing: 10,
          runSpacing: 8,
          children: <Widget>[
            ElevatedButton.icon(
              style: ElevatedButton.styleFrom(backgroundColor: _brandGreen, foregroundColor: Colors.white),
              onPressed: () async {
                final TextEditingController desc = TextEditingController();
                final TextEditingController amt = TextEditingController();
                String cat = 'FUEL';
                final bool? ok = await showDialog<bool>(
                  context: context,
                  builder: (BuildContext ctx) => StatefulBuilder(
                    builder: (BuildContext ctx, StateSetter setDlg) => AlertDialog(
                      title: const Text('Record Office Delivery Expense'),
                      content: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: <Widget>[
                          DropdownButtonFormField<String>(
                            // ignore: deprecated_member_use
                            value: cat,
                            decoration: const InputDecoration(labelText: 'Category'),
                            items: const <String>['FUEL', 'BIKE_MAINTENANCE', 'PACKAGING', 'STAFF_ALLOWANCE', 'INTERSTATE_LINEHAUL', 'OFFICE_UTILITIES', 'OTHER']
                                .map((c) => DropdownMenuItem(value: c, child: Text(c)))
                                .toList(),
                            onChanged: (v) => setDlg(() => cat = v ?? cat),
                          ),
                          TextField(controller: desc, decoration: const InputDecoration(labelText: 'Description *')),
                          TextField(controller: amt, keyboardType: TextInputType.number, decoration: const InputDecoration(labelText: 'Amount (₦) *')),
                        ],
                      ),
                      actions: <Widget>[
                        TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
                        ElevatedButton(
                          style: ElevatedButton.styleFrom(backgroundColor: _brandGreen, foregroundColor: Colors.white),
                          onPressed: () async {
                            try {
                              await _api.recordExpense(<String, dynamic>{
                                'category': cat,
                                'description': desc.text.trim(),
                                'amount': double.tryParse(amt.text) ?? 0,
                              });
                              if (ctx.mounted) Navigator.pop(ctx, true);
                              _snack('Expense recorded.');
                            } catch (e) {
                              _snack(e.toString(), error: true);
                            }
                          },
                          child: const Text('Save Expense'),
                        ),
                      ],
                    ),
                  ),
                );
                if (ok == true) await _loadAll();
              },
              icon: const Icon(Icons.add),
              label: const Text('Record Expense'),
            ),
            OutlinedButton.icon(
              onPressed: () async {
                final TextEditingController cashCtrl = TextEditingController(text: '0');
                final TextEditingController posCtrl = TextEditingController(text: '0');
                final TextEditingController bankCtrl = TextEditingController(text: '0');
                final TextEditingController noteCtrl = TextEditingController();
                final bool? ok = await showDialog<bool>(
                  context: context,
                  builder: (BuildContext ctx) => AlertDialog(
                    title: const Text('Submit Daily Payment Reconciliation'),
                    content: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        TextField(controller: cashCtrl, keyboardType: TextInputType.number, decoration: const InputDecoration(labelText: 'Cash Collected (₦)')),
                        TextField(controller: posCtrl, keyboardType: TextInputType.number, decoration: const InputDecoration(labelText: 'POS Collected (₦)')),
                        TextField(controller: bankCtrl, keyboardType: TextInputType.number, decoration: const InputDecoration(labelText: 'Bank Transfer Collected (₦)')),
                        TextField(controller: noteCtrl, decoration: const InputDecoration(labelText: 'Reconciliation Notes')),
                      ],
                    ),
                    actions: <Widget>[
                      TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
                      ElevatedButton(
                        style: ElevatedButton.styleFrom(backgroundColor: _brandGreen, foregroundColor: Colors.white),
                        onPressed: () async {
                          try {
                            await _api.submitReconciliation(<String, dynamic>{
                              'cashCollected': double.tryParse(cashCtrl.text) ?? 0,
                              'posCollected': double.tryParse(posCtrl.text) ?? 0,
                              'bankTransferCollected': double.tryParse(bankCtrl.text) ?? 0,
                              'notes': noteCtrl.text.trim(),
                            });
                            if (ctx.mounted) Navigator.pop(ctx, true);
                            _snack('Daily payment reconciliation submitted.');
                          } catch (e) {
                            _snack(e.toString(), error: true);
                          }
                        },
                        child: const Text('Submit'),
                      ),
                    ],
                  ),
                );
                if (ok == true) await _loadAll();
              },
              icon: const Icon(Icons.fact_check_outlined),
              label: const Text('Submit Daily Reconciliation'),
            ),
          ],
        ),
        const SizedBox(height: 12),
        Card(
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text('Office Operational Expenses (${_expenses.length})', style: const TextStyle(fontWeight: FontWeight.bold)),
                for (final Map<String, dynamic> e in _expenses.take(20))
                  ListTile(
                    dense: true,
                    title: Text('${e['category']} — ${e['description']}'),
                    trailing: Text(_naira(e['amount']), style: const TextStyle(fontWeight: FontWeight.bold)),
                  ),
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
                Text('Daily Payment Reconciliations (${_reconciliations.length})', style: const TextStyle(fontWeight: FontWeight.bold)),
                for (final Map<String, dynamic> rec in _reconciliations.take(15))
                  ListTile(
                    dense: true,
                    title: Text('${rec['dateKey'] ?? ''} — Status: ${rec['status'] ?? 'SUBMITTED'}'),
                    subtitle: Text('Cash: ${_naira(rec['cashCollected'])} • POS: ${_naira(rec['posCollected'])} • Bank: ${_naira(rec['bankTransferCollected'])}'),
                  ),
              ],
            ),
          ),
        ),
      ],
    );
  }

  Widget _buildReportsTab() {
    final List<dynamic> rankings = _analytics['riderRankings'] as List? ?? const <dynamic>[];
    return ListView(
      padding: const EdgeInsets.all(14),
      children: <Widget>[
        Wrap(
          spacing: 12,
          runSpacing: 12,
          children: <Widget>[
            _kpiCard('Total Orders', '${_analytics['totalOrders'] ?? 0}', Icons.inventory_2_outlined),
            _kpiCard('Completion Rate', '${_analytics['completionRate'] ?? 0}%', Icons.check_circle_outline),
            _kpiCard('Avg Delivery Time', '${_analytics['averageDeliveryMinutes'] ?? 0} mins', Icons.timer_outlined),
          ],
        ),
        const SizedBox(height: 14),
        Card(
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                const Text('Rider Performance Rankings', style: TextStyle(fontWeight: FontWeight.bold, fontSize: 15)),
                const SizedBox(height: 8),
                if (rankings.isEmpty) const Text('No rider performance data in this period yet.'),
                for (final dynamic r in rankings)
                  ListTile(
                    dense: true,
                    title: Text('${(r as Map)['riderName']}'),
                    subtitle: Text('Completed: ${r['completed']} • Failed: ${r['failed']}'),
                    trailing: Text(_naira(r['revenue']), style: const TextStyle(fontWeight: FontWeight.bold)),
                  ),
              ],
            ),
          ),
        ),
      ],
    );
  }

  Widget _buildSupportTab() {
    final Map<String, dynamic> identity = Map<String, dynamic>.from(
      _dashboard['identity'] as Map? ?? const <String, dynamic>{},
    );
    final dynamic rawOffice = _dashboard['assignedOffice'] ?? identity['office'];
    final Map<String, dynamic>? assignedOffice = rawOffice is Map
        ? Map<String, dynamic>.from(rawOffice)
        : null;
    return DeliveryManagerSupportPricingTab(
      api: _api,
      pricing: _pricing,
      quotations: _quotations,
      complaints: _complaints,
      supportTickets: _supportTickets,
      auditLogs: _auditLogs,
      orders: _orders,
      assignedOffice: assignedOffice,
      onRefresh: _loadAll,
      onMessage: _snack,
    );
  }

  Widget _buildOfficeIdentityBanner() {
    final Map<String, dynamic> office = Map<String, dynamic>.from(
      _dashboard['assignedOffice'] as Map? ?? const <String, dynamic>{},
    );
    final Map<String, dynamic> mgr = Map<String, dynamic>.from(
      _dashboard['managerProfile'] as Map? ?? const <String, dynamic>{},
    );
    if (office.isEmpty && mgr.isEmpty) return const SizedBox.shrink();
    final String officeName = '${office['name'] ?? 'Unassigned Delivery Office'}';
    final String officeCode = '${office['officeCode'] ?? 'N/A'}';
    final String managerName = '${mgr['fullName'] ?? mgr['name'] ?? 'Delivery Manager'}';
    final String address = '${office['address'] ?? 'Address not configured'}';
    final String stateLga = <String>[
      if ('${office['lga'] ?? ''}'.trim().isNotEmpty) '${office['lga']}',
      if ('${office['state'] ?? ''}'.trim().isNotEmpty) '${office['state']}',
    ].join(', ');
    final String status = '${office['status'] ?? (office.isEmpty ? 'UNASSIGNED' : 'ACTIVE')}'.toUpperCase();
    final bool isActive = status == 'ACTIVE';

    return Container(
      width: double.infinity,
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
      decoration: const BoxDecoration(
        color: _brandDark,
        border: Border(bottom: BorderSide(color: Color(0x33B7E4C7))),
      ),
      child: Wrap(
        spacing: 16,
        runSpacing: 6,
        crossAxisAlignment: WrapCrossAlignment.center,
        alignment: WrapAlignment.spaceBetween,
        children: <Widget>[
          Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Wrap(
                spacing: 8,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: <Widget>[
                  const Icon(Icons.store_mall_directory_outlined, color: Color(0xFFB7E4C7), size: 18),
                  Text(
                    '$officeName ($officeCode)',
                    style: const TextStyle(color: Colors.white, fontWeight: FontWeight.w800, fontSize: 14.5),
                  ),
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                    decoration: BoxDecoration(
                      color: isActive ? const Color(0xFF1B8A5A) : Colors.orange.shade800,
                      borderRadius: BorderRadius.circular(999),
                    ),
                    child: Text(status, style: const TextStyle(color: Colors.white, fontSize: 10.5, fontWeight: FontWeight.w700)),
                  ),
                ],
              ),
              const SizedBox(height: 3),
              Text(
                'Manager: $managerName • ${stateLga.isNotEmpty ? '$stateLga • ' : ''}$address',
                style: const TextStyle(color: Color(0xFFD8F3DC), fontSize: 12),
              ),
            ],
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: _brandSurface,
      appBar: AppBar(
        backgroundColor: _brandGreen,
        foregroundColor: Colors.white,
        title: const Text('ServicePay Delivery Management Center', style: TextStyle(fontWeight: FontWeight.w800)),
        actions: <Widget>[
          IconButton(
            tooltip: 'Refresh Dashboard',
            onPressed: _loading ? null : _loadAll,
            icon: const Icon(Icons.refresh),
          ),
          IconButton(
            tooltip: 'Sign Out',
            onPressed: _signOut,
            icon: const Icon(Icons.logout),
          ),
        ],
        bottom: TabBar(
          controller: _tabController,
          isScrollable: true,
          indicatorColor: Colors.white,
          labelColor: Colors.white,
          unselectedLabelColor: Colors.white70,
          tabs: const <Tab>[
            Tab(icon: Icon(Icons.dashboard_outlined), text: 'Overview'),
            Tab(icon: Icon(Icons.local_shipping_outlined), text: 'Orders & Offline'),
            Tab(icon: Icon(Icons.two_wheeler), text: 'Riders'),
            Tab(icon: Icon(Icons.account_balance_outlined), text: 'Financials'),
            Tab(icon: Icon(Icons.analytics_outlined), text: 'Reports'),
            Tab(icon: Icon(Icons.support_agent), text: 'Support & Pricing'),
          ],
        ),
      ),
      body: _loading
          ? const Center(child: CircularProgressIndicator(color: _brandGreen))
          : _error.isNotEmpty
              ? Center(
                  child: Padding(
                    padding: const EdgeInsets.all(24),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        Text(_error, style: const TextStyle(color: Colors.red, fontWeight: FontWeight.w600), textAlign: TextAlign.center),
                        const SizedBox(height: 12),
                        ElevatedButton(onPressed: _loadAll, child: const Text('Retry')),
                      ],
                    ),
                  ),
                )
              : Column(
                  children: <Widget>[
                    _buildOfficeIdentityBanner(),
                    Expanded(
                      child: TabBarView(
                        controller: _tabController,
                        children: <Widget>[
                          _buildOverviewTab(),
                          _buildOrdersTab(),
                          _buildRidersTab(),
                          _buildFinancialsTab(),
                          _buildReportsTab(),
                          _buildSupportTab(),
                        ],
                      ),
                    ),
                  ],
                ),
    );
  }
}
