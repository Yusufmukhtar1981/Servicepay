import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../widgets/servicepay_brand_logo.dart';
import '../servicepay_theme.dart';
import '../widgets/delivery_document_dialog.dart';
import 'rider_auth_session.dart';
import 'rider_create_order_screen.dart';
import 'rider_earnings_performance_screen.dart';
import 'rider_operations_api.dart';
import 'rider_network.dart';
import 'rider_withdrawal_screen.dart';

class RiderDashboardHomeScreen extends StatefulWidget {
  const RiderDashboardHomeScreen({
    super.key,
    required this.onOpenAssignedOrders,
    required this.onOpenEarningsTab,
  });

  final VoidCallback onOpenAssignedOrders;
  final VoidCallback onOpenEarningsTab;

  @override
  State<RiderDashboardHomeScreen> createState() => _RiderDashboardHomeScreenState();
}

class _RiderDashboardHomeScreenState extends State<RiderDashboardHomeScreen> {
  Timer? _liveTimer;
  bool _loading = true;
  bool _togglingOnline = false;
  bool _syncingDrafts = false;
  String? _error;
  Map<String, dynamic> _data = <String, dynamic>{};
  int _draftCount = 0;

  @override
  void initState() {
    super.initState();
    _loadAll();
    // Assignments and availability changes made elsewhere show up on their own.
    _liveTimer = Timer.periodic(const Duration(seconds: 20), (_) {
      final AppLifecycleState? state = WidgetsBinding.instance.lifecycleState;
      if (!mounted || _loading || _togglingOnline || ModalRoute.of(context)?.isCurrent != true) return;
      if (state != null && state != AppLifecycleState.resumed) return;
      _loadAll(quiet: true);
    });
  }

  @override
  void dispose() {
    _liveTimer?.cancel();
    super.dispose();
  }

  Future<void> _loadAll({bool quiet = false}) async {
    if (!quiet) {
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    try {
      final results = await Future.wait<dynamic>(<Future<dynamic>>[
        RiderOperationsApi.getDashboardSummary(),
        RiderOfflineDraftStore.loadDrafts(),
      ]);
      if (!mounted) return;
      setState(() {
        _data = results[0] as Map<String, dynamic>;
        _draftCount = (results[1] as List).length;
      });
    } catch (e) {
      if (!mounted || quiet) return;
      setState(() => _error = RiderOperationsApi.friendlyError(e));
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _toggleOnline(bool online) async {
    if (_togglingOnline) return;
    setState(() => _togglingOnline = true);
    try {
      await RiderOperationsApi.setAvailability(online);
      await _loadAll();
      if (mounted) {
        _snack(online ? 'You are now ONLINE and ready for deliveries.' : 'You are now OFFLINE.');
      }
    } catch (e) {
      if (mounted) _snack(RiderOperationsApi.friendlyError(e), error: true);
    } finally {
      if (mounted) setState(() => _togglingOnline = false);
    }
  }

  Future<void> _syncDrafts() async {
    if (_syncingDrafts) return;
    setState(() => _syncingDrafts = true);
    try {
      final int synced = await RiderOfflineDraftStore.syncAllDrafts();
      await _loadAll();
      if (mounted) {
        _snack(synced > 0
            ? 'Synced $synced offline order draft${synced == 1 ? '' : 's'} successfully.'
            : 'Drafts could not sync yet. Check your internet connection.');
      }
    } finally {
      if (mounted) setState(() => _syncingDrafts = false);
    }
  }

  void _snack(String msg, {bool error = false}) {
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(
      content: Text(msg),
      backgroundColor: error ? const Color(0xFFB91C1C) : ServicePayColors.brand,
      behavior: SnackBarBehavior.floating,
    ));
  }

  String _money(num v) => '₦${v.toDouble().toStringAsFixed(0)}';

  Future<void> _openCreateOrder() async {
    final created = await Navigator.of(context).push<bool>(
      MaterialPageRoute<bool>(
        builder: (_) => RiderCreateOrderScreen(onOrderCreated: () => _loadAll()),
      ),
    );
    if (created == true) _loadAll();
  }

  Future<void> _openTrackDialog({bool qrMode = false}) async {
    final ctrl = TextEditingController();
    Map<String, dynamic>? result;
    String? err;
    bool busy = false;

    await showDialog<void>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDlg) => AlertDialog(
          title: Row(
            children: <Widget>[
              Icon(qrMode ? Icons.qr_code_scanner_rounded : Icons.track_changes_rounded,
                  color: ServicePayColors.brand),
              const SizedBox(width: 8),
              Expanded(child: Text(qrMode ? 'Scan / Verify Tracking QR' : 'Track Delivery')),
            ],
          ),
          content: SizedBox(
            width: 380,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                TextField(
                  controller: ctrl,
                  decoration: InputDecoration(
                    labelText: qrMode ? 'Paste or Enter QR Tracking Code' : 'Tracking Number',
                    hintText: 'e.g. SP-DEL-...',
                    border: const OutlineInputBorder(),
                  ),
                ),
                if (busy) ...<Widget>[
                  const SizedBox(height: 10),
                  const LinearProgressIndicator(color: ServicePayColors.brand),
                ],
                if (err != null) ...<Widget>[
                  const SizedBox(height: 10),
                  Text(err!, style: const TextStyle(color: Color(0xFFB91C1C), fontSize: 12.5)),
                ],
                if (result != null) ...<Widget>[
                  const SizedBox(height: 12),
                  Container(
                    width: double.infinity,
                    padding: const EdgeInsets.all(10),
                    decoration: BoxDecoration(
                      color: const Color(0xFFEAF7F0),
                      borderRadius: BorderRadius.circular(10),
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        Text('Tracking: ${result!['trackingNumber'] ?? '-'}',
                            style: const TextStyle(fontWeight: FontWeight.w800)),
                        Text('Status: ${result!['status'] ?? '-'}'),
                        if (result!['officeName'] != null) Text('Office: ${result!['officeName']}'),
                        if (result!['pickupState'] != null || result!['deliveryState'] != null)
                          Text('Route: ${result!['pickupState'] ?? '-'} → ${result!['deliveryState'] ?? '-'}'),
                      ],
                    ),
                  ),
                ],
              ],
            ),
          ),
          actions: <Widget>[
            TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Close')),
            FilledButton(
              style: FilledButton.styleFrom(backgroundColor: ServicePayColors.brand),
              onPressed: busy
                  ? null
                  : () async {
                      setDlg(() {
                        busy = true;
                        err = null;
                        result = null;
                      });
                      try {
                        final res = await RiderOperationsApi.trackByCode(ctrl.text);
                        setDlg(() => result = res);
                      } catch (e) {
                        setDlg(() => err = RiderOperationsApi.friendlyError(e));
                      } finally {
                        setDlg(() => busy = false);
                      }
                    },
              child: const Text('Track Now'),
            ),
          ],
        ),
      ),
    );
  }

  void _openContactManager(Map<String, dynamic>? manager, Map<String, dynamic>? office) {
    final name = manager?['fullName']?.toString() ?? 'Assigned Delivery Manager';
    final phone = manager?['phone']?.toString() ?? office?['contactPhone']?.toString() ?? '09136151515';
    final email = manager?['email']?.toString() ?? '';
    showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Contact Delivery Manager'),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text(name, style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w800)),
            if (office?['name'] != null) Text('Office: ${office!['name']}'),
            const SizedBox(height: 8),
            Text('Phone: $phone', style: const TextStyle(fontWeight: FontWeight.w700)),
            if (email.isNotEmpty) Text('Email: $email'),
          ],
        ),
        actions: <Widget>[
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Close')),
          FilledButton.icon(
            style: FilledButton.styleFrom(backgroundColor: ServicePayColors.brand),
            onPressed: () {
              Clipboard.setData(ClipboardData(text: phone));
              Navigator.pop(ctx);
              _snack('Manager phone copied: $phone');
            },
            icon: const Icon(Icons.copy_rounded, size: 16),
            label: const Text('Copy Phone'),
          ),
        ],
      ),
    );
  }

  void _openCustomerSupport() {
    const supportPhone = '09136151515';
    showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('ServicePay Customer Support'),
        content: const Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text('24/7 ServicePay Delivery & Logistics Support', style: TextStyle(fontWeight: FontWeight.w700)),
            SizedBox(height: 8),
            Text('Support Phone: $supportPhone', style: TextStyle(fontSize: 15, fontWeight: FontWeight.w800, color: ServicePayColors.brand)),
            SizedBox(height: 4),
            Text('Website: https://servicepay.ng'),
          ],
        ),
        actions: <Widget>[
          TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Close')),
          FilledButton.icon(
            style: FilledButton.styleFrom(backgroundColor: ServicePayColors.brand),
            onPressed: () {
              Clipboard.setData(const ClipboardData(text: supportPhone));
              Navigator.pop(ctx);
              _snack('Support number copied: $supportPhone');
            },
            icon: const Icon(Icons.copy_rounded, size: 16),
            label: const Text('Copy Number'),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final rider = _data['rider'] is Map ? Map<String, dynamic>.from(_data['rider'] as Map) : <String, dynamic>{};
    final office = _data['office'] is Map ? Map<String, dynamic>.from(_data['office'] as Map) : null;
    final manager = _data['deliveryManager'] is Map ? Map<String, dynamic>.from(_data['deliveryManager'] as Map) : null;
    final summary = _data['summary'] is Map ? Map<String, dynamic>.from(_data['summary'] as Map) : <String, dynamic>{};

    final String availability = rider['availabilityStatus']?.toString().toUpperCase() ?? 'OFFLINE';
    // BUSY is an online rider on a job; they can still switch off new work.
    final bool isOnline = availability == 'ONLINE' || availability == 'BUSY';
    final bool hasProfileData = rider.isNotEmpty;
    final String riderName = hasProfileData && (rider['fullName']?.toString().trim().isNotEmpty ?? false)
        ? rider['fullName'].toString().trim()
        : (_loading ? 'Loading rider profile...' : 'Rider Profile Unavailable');
    final String riderCode = hasProfileData && (rider['riderId']?.toString().trim().isNotEmpty ?? false)
        ? rider['riderId'].toString().trim()
        : '—';
    final String officeName = office != null && (office['name']?.toString().trim().isNotEmpty ?? false)
        ? office['name'].toString().trim()
        : (hasProfileData ? 'No Office Assigned' : '—');
    final String officeLoc = <String>[
      office?['lga']?.toString() ?? '',
      office?['state']?.toString() ?? rider['riderState']?.toString() ?? '',
    ].where((s) => s.trim().isNotEmpty).join(', ');
    final String managerName = manager?['fullName']?.toString().trim() ?? '';
    final String photoUrl = rider['profilePhoto']?.toString() ?? '';
    final bool financialLoaded = summary['financialDataLoaded'] == true;

    return Scaffold(
      backgroundColor: const Color(0xFFF3FAF6),
      body: RefreshIndicator(
        onRefresh: () => _loadAll(),
        child: ListView(
          padding: EdgeInsets.zero,
          children: <Widget>[
            // Branded Official ServicePay Green Header
            Container(
              padding: EdgeInsets.fromLTRB(16, MediaQuery.of(context).padding.top + 14, 16, 20),
              decoration: const BoxDecoration(
                gradient: LinearGradient(
                  colors: <Color>[Color(0xFF073B2A), Color(0xFF0B6E4F)],
                  begin: Alignment.topLeft,
                  end: Alignment.bottomRight,
                ),
                borderRadius: BorderRadius.vertical(bottom: Radius.circular(24)),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Row(
                    children: <Widget>[
                      const ServicePayBrandLogo(size: 36, decorative: true),
                      const SizedBox(width: 10),
                      const Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: <Widget>[
                            Text('ServicePay', style: TextStyle(color: Colors.white, fontSize: 18, fontWeight: FontWeight.w900)),
                            Text('Delivery & Logistics', style: TextStyle(color: Color(0xFFB7E4C7), fontSize: 11.5, fontWeight: FontWeight.w600)),
                          ],
                        ),
                      ),
                      IconButton(
                        tooltip: 'Notifications',
                        icon: const Icon(Icons.notifications_outlined, color: Colors.white),
                        onPressed: widget.onOpenAssignedOrders,
                      ),
                      CircleAvatar(
                        radius: 20,
                        backgroundColor: Colors.white24,
                        backgroundImage: photoUrl.isNotEmpty ? NetworkImage(photoUrl) : null,
                        child: photoUrl.isEmpty
                            ? Text(
                                riderName.isNotEmpty ? riderName[0].toUpperCase() : 'R',
                                style: const TextStyle(color: Colors.white, fontWeight: FontWeight.w800),
                              )
                            : null,
                      ),
                    ],
                  ),
                  const SizedBox(height: 14),
                  Row(
                    children: <Widget>[
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: <Widget>[
                            Text(riderName, style: const TextStyle(color: Colors.white, fontSize: 17, fontWeight: FontWeight.w800)),
                            const SizedBox(height: 2),
                            Text('Rider ID: $riderCode', style: const TextStyle(color: Color(0xFFD8F3DC), fontSize: 12)),
                            const SizedBox(height: 2),
                            Text(
                              officeLoc.isNotEmpty ? '$officeName • $officeLoc' : officeName,
                              style: const TextStyle(color: Color(0xFFB7E4C7), fontSize: 12, fontWeight: FontWeight.w600),
                            ),
                            if (managerName.isNotEmpty) ...<Widget>[
                              const SizedBox(height: 2),
                              Text(
                                'Manager: $managerName',
                                style: const TextStyle(color: Color(0xFFD8F3DC), fontSize: 11.5),
                              ),
                            ],
                          ],
                        ),
                      ),
                      Container(
                        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                        decoration: BoxDecoration(
                          color: Colors.white.withValues(alpha: 0.14),
                          borderRadius: BorderRadius.circular(999),
                        ),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: <Widget>[
                            Text(_togglingOnline ? 'SAVING…' : availability == 'BUSY' ? 'ON A JOB' : isOnline ? 'ONLINE' : 'OFFLINE',
                                style: TextStyle(
                                  color: isOnline ? const Color(0xFF86EFAC) : Colors.white70,
                                  fontSize: 11,
                                  fontWeight: FontWeight.w800,
                                )),
                            Switch(
                              value: isOnline,
                              activeColor: const Color(0xFF22C55E),
                              onChanged: _togglingOnline ? null : _toggleOnline,
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),

            Padding(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  // Prominent Primary CTA: Create New Delivery Order
                  SizedBox(
                    width: double.infinity,
                    height: 54,
                    child: FilledButton.icon(
                      style: FilledButton.styleFrom(
                        backgroundColor: ServicePayColors.brand,
                        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
                      ),
                      onPressed: _openCreateOrder,
                      icon: const Icon(Icons.add_box_rounded, size: 22),
                      label: const Text('Create New Delivery Order',
                          style: TextStyle(fontSize: 15.5, fontWeight: FontWeight.w800)),
                    ),
                  ),

                  if (_draftCount > 0) ...<Widget>[
                    const SizedBox(height: 10),
                    Card(
                      color: const Color(0xFFFFFBEB),
                      child: ListTile(
                        leading: const Icon(Icons.cloud_upload_outlined, color: Color(0xFFB45309)),
                        title: Text('$_draftCount offline order draft${_draftCount == 1 ? '' : 's'} waiting to sync',
                            style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 13)),
                        trailing: FilledButton(
                          onPressed: _syncingDrafts ? null : _syncDrafts,
                          child: Text(_syncingDrafts ? 'Syncing...' : 'Sync Now'),
                        ),
                      ),
                    ),
                  ],

                  if (_error != null) ...<Widget>[
                    const SizedBox(height: 12),
                    Card(
                      color: Colors.red.shade50,
                      child: ListTile(
                        title: Text(_error!, style: TextStyle(color: Colors.red.shade900, fontSize: 13)),
                        trailing: TextButton(onPressed: () => _loadAll(), child: const Text('Retry')),
                      ),
                    ),
                  ],

                  if (financialLoaded) ...<Widget>[
                    const SizedBox(height: 14),
                    _buildEarningsBalanceCard(summary),
                  ],

                  const SizedBox(height: 18),
                  const Text('Live Summary', style: TextStyle(fontSize: 16, fontWeight: FontWeight.w800, color: Color(0xFF073B2A))),
                  const SizedBox(height: 10),
                  if (_loading && summary.isEmpty)
                    const Center(child: Padding(padding: EdgeInsets.all(20), child: CircularProgressIndicator(color: ServicePayColors.brand)))
                  else if (!financialLoaded && _error != null)
                    Card(
                      child: Padding(
                        padding: const EdgeInsets.all(16),
                        child: Column(
                          children: <Widget>[
                            const Text('Financial and delivery statistics could not be loaded right now.',
                                style: TextStyle(fontWeight: FontWeight.w700)),
                            const SizedBox(height: 8),
                            FilledButton.icon(
                              style: FilledButton.styleFrom(backgroundColor: ServicePayColors.brand),
                              onPressed: () => _loadAll(),
                              icon: const Icon(Icons.refresh_rounded, size: 18),
                              label: const Text('Reload Dashboard'),
                            ),
                          ],
                        ),
                      ),
                    )
                  else
                    GridView.count(
                      shrinkWrap: true,
                      physics: const NeverScrollableScrollPhysics(),
                      crossAxisCount: 2,
                      mainAxisSpacing: 10,
                      crossAxisSpacing: 10,
                      childAspectRatio: 1.7,
                      children: <Widget>[
                        _metricCard("Today's Orders", '${summary['todayTotalOrders'] ?? 0}', Icons.today_rounded, ServicePayColors.brand),
                        _metricCard('Assigned Orders', '${summary['assignedOrders'] ?? 0}', Icons.assignment_ind_outlined, const Color(0xFF0F766E)),
                        _metricCard('Pending Orders', '${summary['pendingOrders'] ?? 0}', Icons.hourglass_top_rounded, const Color(0xFFB45309)),
                        _metricCard('Picked-up', '${summary['pickedUpOrders'] ?? 0}', Icons.inventory_2_outlined, const Color(0xFF1D4ED8)),
                        _metricCard('In-Transit', '${summary['inTransitOrders'] ?? 0}', Icons.local_shipping_outlined, const Color(0xFF2563EB)),
                        _metricCard('Delivered', '${summary['deliveredOrders'] ?? 0}', Icons.check_circle_outline_rounded, const Color(0xFF15803D)),
                        _metricCard('Failed / Cancelled', '${summary['failedOrCancelledOrders'] ?? 0}', Icons.cancel_outlined, const Color(0xFFB91C1C)),
                        _metricCard("Today's Earnings", _money((summary['todayEarnings'] as num?) ?? 0), Icons.payments_outlined, ServicePayColors.brand),
                        _metricCard('Weekly Earnings', _money((summary['weeklyEarnings'] as num?) ?? 0), Icons.calendar_view_week_outlined, const Color(0xFF047857)),
                        _metricCard('Monthly Earnings', _money((summary['monthlyEarnings'] as num?) ?? 0), Icons.calendar_month_outlined, const Color(0xFF065F46)),
                        _metricCard('Total Earnings', _money((summary['totalEarnings'] as num?) ?? 0), Icons.account_balance_wallet_outlined, const Color(0xFF073B2A)),
                      ],
                    ),

                  const SizedBox(height: 20),
                  const Text('Quick Actions', style: TextStyle(fontSize: 16, fontWeight: FontWeight.w800, color: Color(0xFF073B2A))),
                  const SizedBox(height: 10),
                  GridView.count(
                    shrinkWrap: true,
                    physics: const NeverScrollableScrollPhysics(),
                    crossAxisCount: 3,
                    mainAxisSpacing: 10,
                    crossAxisSpacing: 10,
                    childAspectRatio: 0.98,
                    children: <Widget>[
                      _quickAction('Create Order', Icons.add_box_outlined, _openCreateOrder),
                      _quickAction('Open Orders', Icons.storefront_outlined, () => _openNetwork(OpenOrdersScreen(api: _networkApi()))),
                      _quickAction('Cash Remittance', Icons.payments_outlined, () => _openNetwork(RemittanceScreen(api: _networkApi()))),
                      _quickAction('My Assigned', Icons.assignment_outlined, widget.onOpenAssignedOrders),
                      _quickAction('My Created', Icons.edit_note_rounded, () => _openOrdersPage('My Created Orders', 'created')),
                      _quickAction('Track Delivery', Icons.track_changes_rounded, () => _openTrackDialog(qrMode: false)),
                      _quickAction('Scan QR Code', Icons.qr_code_scanner_rounded, () => _openTrackDialog(qrMode: true)),
                      _quickAction('History', Icons.history_rounded, () => _openOrdersPage('Delivery History', 'all')),
                      _quickAction('My Earnings', Icons.account_balance_wallet_outlined, widget.onOpenEarningsTab),
                      _quickAction('Withdraw', Icons.account_balance_rounded, _openWithdrawEarnings),
                      _quickAction('Receipts', Icons.receipt_long_outlined, () => _openOrdersPage('Delivery Receipts', 'all', receiptsMode: true)),
                      _quickAction('Performance', Icons.bar_chart_rounded, () {
                        Navigator.of(context).push(MaterialPageRoute<void>(
                          builder: (_) => const RiderEarningsPerformanceScreen(initialFocus: 'performance'),
                        ));
                      }),
                      _quickAction('Delivery Mgr', Icons.support_agent_rounded, () => _openContactManager(manager, office)),
                      _quickAction('Support', Icons.headset_mic_outlined, _openCustomerSupport),
                    ],
                  ),
                  const SizedBox(height: 24),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  RiderNetworkApi _networkApi() => RiderNetworkApi(tokenLoader: RiderAuthSession.token);

  void _openNetwork(Widget screen) =>
      Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => screen));

  Future<void> _openWithdrawEarnings() async {
    await Navigator.of(context).push(
      MaterialPageRoute<void>(builder: (_) => const RiderWithdrawalScreen()),
    );
    if (mounted) _loadAll();
  }

  Widget _buildEarningsBalanceCard(Map<String, dynamic> summary) {
    final double available = ((summary['availableBalance'] as num?) ?? 0).toDouble();
    final double pendingEarn = ((summary['pendingEarnings'] as num?) ?? 0).toDouble();
    final double totalEarn = ((summary['totalEarnings'] as num?) ?? 0).toDouble();
    final double totalWithdrawn = ((summary['totalWithdrawn'] as num?) ?? 0).toDouble();
    final double pendingWd = ((summary['pendingWithdrawals'] as num?) ?? 0).toDouble();

    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        gradient: const LinearGradient(
          colors: <Color>[Color(0xFF0B6E4F), Color(0xFF159447)],
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
        ),
        borderRadius: BorderRadius.circular(18),
        boxShadow: <BoxShadow>[
          BoxShadow(
            color: const Color(0xFF0B6E4F).withValues(alpha: 0.22),
            blurRadius: 12,
            offset: const Offset(0, 6),
          ),
        ],
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              const Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text('Available Balance',
                        style: TextStyle(color: Color(0xFFD8F3DC), fontSize: 12, fontWeight: FontWeight.w600)),
                    SizedBox(height: 2),
                  ],
                ),
              ),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                decoration: BoxDecoration(
                  color: Colors.white.withValues(alpha: 0.16),
                  borderRadius: BorderRadius.circular(999),
                ),
                child: const Text('Settled & Withdrawable',
                    style: TextStyle(color: Colors.white, fontSize: 10.5, fontWeight: FontWeight.w700)),
              ),
            ],
          ),
          Text(
            '₦${available.toStringAsFixed(2)}',
            style: const TextStyle(color: Colors.white, fontSize: 28, fontWeight: FontWeight.w900),
          ),
          const SizedBox(height: 12),
          Wrap(
            spacing: 14,
            runSpacing: 8,
            children: <Widget>[
              _balanceChip('Pending Earnings', '₦${pendingEarn.toStringAsFixed(2)}'),
              _balanceChip('Total Earnings', '₦${totalEarn.toStringAsFixed(2)}'),
              _balanceChip('Total Withdrawn', '₦${totalWithdrawn.toStringAsFixed(2)}'),
              _balanceChip('Pending Withdrawals', '₦${pendingWd.toStringAsFixed(2)}'),
            ],
          ),
          const SizedBox(height: 14),
          SizedBox(
            width: double.infinity,
            height: 46,
            child: FilledButton.icon(
              style: FilledButton.styleFrom(
                backgroundColor: Colors.white,
                foregroundColor: const Color(0xFF073B2A),
                shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
              ),
              onPressed: _openWithdrawEarnings,
              icon: const Icon(Icons.account_balance_wallet_rounded, size: 19),
              label: const Text('Withdraw Earnings', style: TextStyle(fontWeight: FontWeight.w900, fontSize: 14.5)),
            ),
          ),
        ],
      ),
    );
  }

  Widget _balanceChip(String label, String value) => Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Text(label, style: const TextStyle(color: Color(0xFFB7E4C7), fontSize: 10.5, fontWeight: FontWeight.w600)),
          Text(value, style: const TextStyle(color: Colors.white, fontSize: 12.5, fontWeight: FontWeight.w800)),
        ],
      );

  void _openOrdersPage(String title, String scope, {bool receiptsMode = false}) {
    Navigator.of(context).push(MaterialPageRoute<void>(
      builder: (_) => RiderOrdersListScreen(title: title, scope: scope, receiptsMode: receiptsMode),
    ));
  }

  Widget _metricCard(String title, String value, IconData icon, Color color) => Container(
        padding: const EdgeInsets.all(12),
        decoration: BoxDecoration(
          color: Colors.white,
          borderRadius: BorderRadius.circular(14),
          border: Border.all(color: const Color(0xFFDCEEE4)),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisAlignment: MainAxisAlignment.spaceBetween,
          children: <Widget>[
            Row(
              children: <Widget>[
                Icon(icon, color: color, size: 18),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 11.5, color: Colors.black54, fontWeight: FontWeight.w600)),
                ),
              ],
            ),
            Text(value, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 18, fontWeight: FontWeight.w900, color: color)),
          ],
        ),
      );

  Widget _quickAction(String label, IconData icon, VoidCallback onTap) => InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(14),
        child: Container(
          padding: const EdgeInsets.all(10),
          decoration: BoxDecoration(
            color: Colors.white,
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: const Color(0xFFDCEEE4)),
          ),
          child: Column(
            mainAxisAlignment: MainAxisAlignment.center,
            children: <Widget>[
              CircleAvatar(
                radius: 20,
                backgroundColor: const Color(0xFFEAF7F0),
                child: Icon(icon, color: ServicePayColors.brand, size: 20),
              ),
              const SizedBox(height: 8),
              Text(label,
                  textAlign: TextAlign.center,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 11.5, fontWeight: FontWeight.w700, color: Color(0xFF073B2A))),
            ],
          ),
        ),
      );
}

class RiderOrdersListScreen extends StatefulWidget {
  const RiderOrdersListScreen({
    super.key,
    required this.title,
    required this.scope,
    this.receiptsMode = false,
  });

  final String title;
  final String scope;
  final bool receiptsMode;

  @override
  State<RiderOrdersListScreen> createState() => _RiderOrdersListScreenState();
}

class _RiderOrdersListScreenState extends State<RiderOrdersListScreen> {
  bool _loading = true;
  String? _error;
  List<Map<String, dynamic>> _orders = <Map<String, dynamic>>[];

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final list = await RiderOperationsApi.getDeliveries(scope: widget.scope);
      if (!mounted) return;
      setState(() => _orders = list);
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = RiderOperationsApi.friendlyError(e));
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _openReceipt(Map<String, dynamic> order) async {
    final token = await RiderAuthSession.token();
    if (!mounted) return;
    await showDialog<void>(
      context: context,
      builder: (_) => DeliveryDocumentDialog(
        delivery: order,
        apiPathPrefix: '/riders/deliveries',
        authTokenOverride: token,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: Text(widget.title),
        backgroundColor: ServicePayColors.brand,
        foregroundColor: Colors.white,
      ),
      body: RefreshIndicator(
        onRefresh: _load,
        child: _loading
            ? const Center(child: CircularProgressIndicator(color: ServicePayColors.brand))
            : _error != null
                ? Center(
                    child: Padding(
                      padding: const EdgeInsets.all(20),
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: <Widget>[
                          Text(_error!, textAlign: TextAlign.center),
                          const SizedBox(height: 10),
                          FilledButton(onPressed: _load, child: const Text('Retry')),
                        ],
                      ),
                    ),
                  )
                : _orders.isEmpty
                    ? ListView(
                        children: const <Widget>[
                          SizedBox(height: 80),
                          Center(child: Text('No delivery orders found yet.', style: TextStyle(color: Colors.black54))),
                        ],
                      )
                    : ListView.builder(
                        padding: const EdgeInsets.all(14),
                        itemCount: _orders.length,
                        itemBuilder: (_, int i) {
                          final o = _orders[i];
                          final trk = o['trackingNumber']?.toString() ?? '-';
                          final st = o['status']?.toString() ?? 'PENDING';
                          final fee = ((o['deliveryFee'] as num?) ?? 0).toDouble();
                          return Card(
                            margin: const EdgeInsets.only(bottom: 10),
                            child: Padding(
                              padding: const EdgeInsets.all(12),
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: <Widget>[
                                  Row(
                                    children: <Widget>[
                                      Expanded(
                                        child: Text(trk, style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 14)),
                                      ),
                                      Chip(
                                        label: Text(st, style: const TextStyle(fontSize: 11, fontWeight: FontWeight.w700)),
                                        visualDensity: VisualDensity.compact,
                                      ),
                                    ],
                                  ),
                                  Text('${o['senderName'] ?? '-'} → ${o['receiverName'] ?? '-'}'),
                                  Text('₦${fee.toStringAsFixed(2)} • ${o['paymentMethod'] ?? 'CASH'} (${o['paymentStatus'] ?? 'UNPAID'})',
                                      style: const TextStyle(fontSize: 12.5, color: Colors.black54)),
                                  const SizedBox(height: 8),
                                  Align(
                                    alignment: Alignment.centerRight,
                                    child: FilledButton.icon(
                                      style: FilledButton.styleFrom(backgroundColor: ServicePayColors.brand),
                                      onPressed: () => _openReceipt(o),
                                      icon: const Icon(Icons.receipt_long_outlined, size: 17),
                                      label: const Text('Receipt (Share / PDF / Print)'),
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          );
                        },
                      ),
      ),
    );
  }
}
