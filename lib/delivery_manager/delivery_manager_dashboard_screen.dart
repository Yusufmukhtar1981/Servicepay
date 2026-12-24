import '../widgets/secret_visibility.dart';
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../login_screen.dart';
import '../services/delivery_document_actions.dart';
import '../services/session_store.dart';
import 'delivery_manager_api.dart';
import 'delivery_manager_charts.dart';
import '../widgets/prohibited_items_compliance.dart';

class _DmNavGroup {
  const _DmNavGroup(this.title, this.items);
  final String title;
  final List<_DmNavItem> items;
}

class _DmNavItem {
  const _DmNavItem(this.id, this.icon);
  final String id;
  final IconData icon;
}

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
    extends State<DeliveryManagerDashboardScreen> {
  static const Color _sidebarBg = Color(0xFF063727);
  static const Color _sidebarActive = Color(0xFF0F6B4D);
  static const Color _brandDark = Color(0xFF073B2A);
  static const Color _brandGreen = Color(0xFF0B6E4F);
  static const Color _brandSoft = Color(0xFFEBF6F1);
  static const Color _pageBg = Color(0xFFF3F7F5);
  static const Color _border = Color(0xFFDCE8E2);
  static const Color _muted = Color(0xFF516B60);

  static const List<_DmNavGroup> _navGroups = <_DmNavGroup>[
    _DmNavGroup('Overview', <_DmNavItem>[
      _DmNavItem('Dashboard', Icons.dashboard_rounded),
    ]),
    _DmNavGroup('Delivery Operations', <_DmNavItem>[
      _DmNavItem('New Delivery', Icons.add_circle_outline_rounded),
      _DmNavItem('All Deliveries', Icons.inventory_2_outlined),
      _DmNavItem('Online Deliveries', Icons.public_rounded),
      _DmNavItem('Offline Deliveries', Icons.storefront_outlined),
      _DmNavItem('Assigned Deliveries', Icons.assignment_ind_outlined),
      _DmNavItem('Interstate Deliveries', Icons.local_shipping_outlined),
      _DmNavItem('Live Tracking', Icons.my_location_rounded),
    ]),
    _DmNavGroup('Riders and Staff', <_DmNavItem>[
      _DmNavItem('My Riders', Icons.two_wheeler_rounded),
      _DmNavItem('Register Rider', Icons.person_add_alt_1_outlined),
      _DmNavItem('Rider Performance', Icons.leaderboard_outlined),
      _DmNavItem('Branch Employees', Icons.groups_outlined),
    ]),
    _DmNavGroup('Office Management', <_DmNavItem>[
      _DmNavItem('Branch Profile', Icons.apartment_rounded),
      _DmNavItem('Service Areas', Icons.map_outlined),
      _DmNavItem('Customers', Icons.people_outline_rounded),
      _DmNavItem('Delivery Pricing', Icons.sell_outlined),
    ]),
    _DmNavGroup('Finance and Reports', <_DmNavItem>[
      _DmNavItem('Delivery Revenue', Icons.payments_outlined),
      _DmNavItem('Collections', Icons.account_balance_wallet_outlined),
      _DmNavItem('Outstanding Payments', Icons.pending_actions_rounded),
      _DmNavItem('Rider Earnings', Icons.monetization_on_outlined),
      _DmNavItem('Expenses', Icons.receipt_long_outlined),
      _DmNavItem('Financial Reports', Icons.bar_chart_rounded),
      _DmNavItem('Receipts', Icons.print_outlined),
      _DmNavItem('Printer Settings', Icons.settings_input_component_outlined),
    ]),
    _DmNavGroup('Support and Settings', <_DmNavItem>[
      _DmNavItem('Complaints', Icons.report_problem_outlined),
      _DmNavItem('Notifications', Icons.notifications_none_rounded),
      _DmNavItem('Support', Icons.support_agent_rounded),
      _DmNavItem('Settings', Icons.tune_rounded),
      _DmNavItem('Sign Out', Icons.logout_rounded),
    ]),
  ];

  final GlobalKey<ScaffoldState> _scaffoldKey = GlobalKey<ScaffoldState>();
  late final DeliveryManagerApi _api;

  bool _sidebarCollapsed = false;
  String _activeModule = 'Dashboard';
  String _period = 'monthly';
  String _customStart = '';
  String _customEnd = '';

  String _orderSearch = '';
  String _orderStatus = 'ALL';
  String _orderPayment = 'ALL';
  int _orderPage = 1;
  int _orderTotal = 0;
  int _orderTotalPages = 1;

  String _riderSearch = '';
  String _customerSearch = '';

  String _printerType = 'THERMAL_BLUETOOTH';
  String _paperSize = '80mm';
  int _printCopies = 1;
  String _printerName = '';

  Timer? _clockTimer;
  DateTime _now = DateTime.now();

  bool _loading = true;
  String _error = '';
  Map<String, dynamic> _dashboard = <String, dynamic>{};
  List<Map<String, dynamic>> _orders = <Map<String, dynamic>>[];
  List<Map<String, dynamic>> _riders = <Map<String, dynamic>>[];
  List<Map<String, dynamic>> _customers = <Map<String, dynamic>>[];
  List<Map<String, dynamic>> _employees = <Map<String, dynamic>>[];
  List<Map<String, dynamic>> _expenses = <Map<String, dynamic>>[];
  List<Map<String, dynamic>> _complaints = <Map<String, dynamic>>[];
  List<Map<String, dynamic>> _supportTickets = <Map<String, dynamic>>[];
  Map<String, dynamic> _pricing = <String, dynamic>{};

  final TextEditingController _trackCtrl = TextEditingController();
  Map<String, dynamic>? _trackResult;
  String _trackError = '';
  bool _trackLoading = false;
  Map<String, dynamic>? _quoteResult;

  @override
  void initState() {
    super.initState();
    _api = widget.api ?? DeliveryManagerApi();
    _loadPrinterPrefs();
    _loadAll();
    _clockTimer = Timer.periodic(const Duration(seconds: 30), (_) {
      if (mounted) setState(() => _now = DateTime.now());
    });
  }

  @override
  void dispose() {
    _clockTimer?.cancel();
    _trackCtrl.dispose();
    super.dispose();
  }

  Future<void> _loadPrinterPrefs() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      if (!mounted) return;
      setState(() {
        _printerType = prefs.getString('sp_dm_printer_type') ?? 'THERMAL_BLUETOOTH';
        _paperSize = prefs.getString('sp_dm_paper_size') ?? '80mm';
        _printCopies = prefs.getInt('sp_dm_print_copies') ?? 1;
        _printerName = prefs.getString('sp_dm_printer_name') ?? '';
      });
    } catch (_) {}
  }

  Future<void> _savePrinterPrefs() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString('sp_dm_printer_type', _printerType);
    await prefs.setString('sp_dm_paper_size', _paperSize);
    await prefs.setInt('sp_dm_print_copies', _printCopies);
    await prefs.setString('sp_dm_printer_name', _printerName);
    _snack('Printer settings saved (${_paperSize.toUpperCase()}, $_printCopies copy/copies)');
  }

  String _naira(dynamic v) {
    final double n = v is num ? v.toDouble() : double.tryParse('$v') ?? 0;
    final String fixed = n.toStringAsFixed(n == n.roundToDouble() ? 0 : 2);
    final List<String> parts = fixed.split('.');
    final String intPart = parts[0].replaceAllMapped(
      RegExp(r'(\d{1,3})(?=(\d{3})+(?!\d))'),
      (m) => '${m[1]},',
    );
    return parts.length > 1 ? '₦$intPart.${parts[1]}' : '₦$intPart';
  }

  String _fmtDateTime(dynamic v) {
    if (v == null) return '—';
    final DateTime? dt = DateTime.tryParse(v.toString())?.toLocal();
    if (dt == null) return v.toString();
    const months = <String>[
      'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
      'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
    ];
    final String hh = dt.hour.toString().padLeft(2, '0');
    final String mm = dt.minute.toString().padLeft(2, '0');
    return '${months[dt.month - 1]} ${dt.day}, ${dt.year} $hh:$mm';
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

  String _effectiveOrderSource() {
    if (_activeModule == 'Online Deliveries') return 'ONLINE_APP';
    if (_activeModule == 'Offline Deliveries') return 'OFFLINE_OFFICE';
    return 'ALL';
  }

  String _effectiveOrderScope() {
    if (_activeModule == 'Interstate Deliveries') return 'INTERSTATE';
    return 'ALL';
  }

  String _effectiveOrderStatus() {
    if (_activeModule == 'Assigned Deliveries') return 'ASSIGNED';
    return _orderStatus;
  }

  String _effectiveOrderPayment() {
    if (_activeModule == 'Outstanding Payments') return 'UNPAID';
    if (_activeModule == 'Collections') return 'PAID';
    return _orderPayment;
  }

  Future<void> _loadAll() async {
    if (mounted) {
      setState(() {
        _loading = true;
        _error = '';
      });
    }
    try {
      final List<dynamic> res = await Future.wait<dynamic>(<Future<dynamic>>[
        _api.getDashboard(
          period: _period,
          startDate: _period == 'custom' ? _customStart : null,
          endDate: _period == 'custom' ? _customEnd : null,
        ),
        _api.getOrders(
          status: _effectiveOrderStatus(),
          source: _effectiveOrderSource(),
          scope: _effectiveOrderScope(),
          paymentStatus: _effectiveOrderPayment(),
          search: _orderSearch,
          period: _period,
          startDate: _period == 'custom' ? _customStart : null,
          endDate: _period == 'custom' ? _customEnd : null,
          page: _orderPage,
          limit: 15,
        ),
        _api.getRiders(period: _period, search: _riderSearch),
        _api.getCustomers(search: _customerSearch).catchError((_) => <Map<String, dynamic>>[]),
        _api.getEmployees().catchError((_) => <Map<String, dynamic>>[]),
        _api.getExpenses(period: _period).catchError((_) => <Map<String, dynamic>>[]),
        _api.getComplaints().catchError((_) => <Map<String, dynamic>>[]),
        _api.getSupportTickets().catchError((_) => <Map<String, dynamic>>[]),
        _api.getPricingOverview().catchError((_) => <String, dynamic>{}),
      ]);
      if (!mounted) return;
      final Map<String, dynamic> ordPayload = Map<String, dynamic>.from(res[1] as Map);
      final int total = (ordPayload['total'] as num?)?.toInt() ?? 0;
      final int limit = (ordPayload['limit'] as num?)?.toInt() ?? 15;
      setState(() {
        _dashboard = Map<String, dynamic>.from(res[0] as Map);
        _orders = (ordPayload['items'] as List? ?? const <dynamic>[])
            .whereType<Map>()
            .map((m) => Map<String, dynamic>.from(m))
            .toList();
        _orderTotal = total;
        _orderTotalPages = (total / (limit > 0 ? limit : 15)).ceil().clamp(1, 9999);
        _riders = List<Map<String, dynamic>>.from(res[2] as List);
        _customers = List<Map<String, dynamic>>.from(res[3] as List);
        _employees = List<Map<String, dynamic>>.from(res[4] as List);
        _expenses = List<Map<String, dynamic>>.from(res[5] as List);
        _complaints = List<Map<String, dynamic>>.from(res[6] as List);
        _supportTickets = List<Map<String, dynamic>>.from(res[7] as List);
        _pricing = Map<String, dynamic>.from(res[8] as Map);
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _loading = false;
        _error = e.toString();
      });
    }
  }

  Future<void> _reloadOrdersOnly() async {
    try {
      final Map<String, dynamic> ordPayload = await _api.getOrders(
        status: _effectiveOrderStatus(),
        source: _effectiveOrderSource(),
        scope: _effectiveOrderScope(),
        paymentStatus: _effectiveOrderPayment(),
        search: _orderSearch,
        period: _period,
        startDate: _period == 'custom' ? _customStart : null,
        endDate: _period == 'custom' ? _customEnd : null,
        page: _orderPage,
        limit: 15,
      );
      if (!mounted) return;
      final int total = (ordPayload['total'] as num?)?.toInt() ?? 0;
      final int limit = (ordPayload['limit'] as num?)?.toInt() ?? 15;
      setState(() {
        _orders = (ordPayload['items'] as List? ?? const <dynamic>[])
            .whereType<Map>()
            .map((m) => Map<String, dynamic>.from(m))
            .toList();
        _orderTotal = total;
        _orderTotalPages = (total / (limit > 0 ? limit : 15)).ceil().clamp(1, 9999);
      });
    } catch (e) {
      _snack(e.toString(), error: true);
    }
  }

  Future<void> _reloadRidersOnly() async {
    try {
      final list = await _api.getRiders(period: _period, search: _riderSearch);
      if (!mounted) return;
      setState(() => _riders = list);
    } catch (e) {
      _snack(e.toString(), error: true);
    }
  }

  Future<void> _reloadCustomersOnly() async {
    try {
      final list = await _api.getCustomers(search: _customerSearch);
      if (!mounted) return;
      setState(() => _customers = list);
    } catch (e) {
      _snack(e.toString(), error: true);
    }
  }

  void _selectModule(String mod) {
    if (mod == 'Sign Out') {
      _confirmSignOut();
      return;
    }
    if (mod == 'Register Rider') {
      setState(() => _activeModule = 'My Riders');
      WidgetsBinding.instance.addPostFrameCallback((_) => _openRegisterRiderDialog());
      return;
    }
    setState(() {
      _activeModule = mod;
      _orderPage = 1;
    });
    if (<String>[
      'All Deliveries',
      'Online Deliveries',
      'Offline Deliveries',
      'Assigned Deliveries',
      'Interstate Deliveries',
      'Outstanding Payments',
      'Collections',
      'Receipts',
    ].contains(mod)) {
      _reloadOrdersOnly();
    }
  }

  Future<void> _confirmSignOut() async {
    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Sign Out'),
        content: const Text('End your current Delivery Manager session and return to sign in?'),
        actions: <Widget>[
          TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
          FilledButton(
            style: FilledButton.styleFrom(backgroundColor: Colors.red.shade700),
            onPressed: () => Navigator.pop(ctx, true),
            child: const Text('Sign Out'),
          ),
        ],
      ),
    );
    if (ok != true || !mounted) return;
    try {
      await SessionStore.clear();
      final prefs = await SharedPreferences.getInstance();
      await prefs.clear();
    } catch (_) {}
    if (!mounted) return;
    Navigator.of(context).pushAndRemoveUntil(
      MaterialPageRoute<void>(builder: (_) => const LoginScreen()),
      (_) => false,
    );
  }

  Widget _officialBrandLogo({bool compact = false}) {
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: compact ? CrossAxisAlignment.center : CrossAxisAlignment.start,
      children: <Widget>[
        Container(
          padding: EdgeInsets.symmetric(horizontal: compact ? 5 : 9, vertical: 5),
          decoration: BoxDecoration(
            color: Colors.white,
            borderRadius: BorderRadius.circular(10),
          ),
          child: Image.asset(
            'assets/image/servicepay_logo.png',
            height: compact ? 30 : 42,
            fit: BoxFit.contain,
          ),
        ),
        if (!compact) ...<Widget>[
          const SizedBox(height: 5),
          const Text(
            'Delivery & Logistics',
            style: TextStyle(
              fontSize: 11.5,
              fontWeight: FontWeight.w700,
              letterSpacing: 0.4,
              color: Color(0xFFC8EFE0),
            ),
          ),
        ],
      ],
    );
  }

  Widget _buildSidebar({required bool isDrawer}) {
    final bool collapsed = !isDrawer && _sidebarCollapsed;
    final List<dynamic> alerts = (_dashboard['alerts'] as List?) ?? const <dynamic>[];
    return Container(
      width: collapsed ? 76 : 258,
      color: _sidebarBg,
      child: Column(
        children: <Widget>[
          Container(
            padding: const EdgeInsets.fromLTRB(14, 14, 10, 12),
            decoration: const BoxDecoration(
              border: Border(bottom: BorderSide(color: Color(0x18FFFFFF))),
            ),
            child: Row(
              mainAxisAlignment:
                  collapsed ? MainAxisAlignment.center : MainAxisAlignment.spaceBetween,
              children: <Widget>[
                Flexible(child: _officialBrandLogo(compact: collapsed)),
                if (!isDrawer)
                  IconButton(
                    tooltip: collapsed ? 'Expand sidebar' : 'Collapse sidebar',
                    onPressed: () => setState(() => _sidebarCollapsed = !_sidebarCollapsed),
                    icon: Icon(
                      collapsed ? Icons.chevron_right_rounded : Icons.chevron_left_rounded,
                      color: const Color(0xFFD8F3E6),
                    ),
                  ),
              ],
            ),
          ),
          Expanded(
            child: ListView(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 10),
              children: <Widget>[
                for (final group in _navGroups) ...<Widget>[
                  if (!collapsed)
                    Padding(
                      padding: const EdgeInsets.fromLTRB(10, 12, 10, 5),
                      child: Text(
                        group.title.toUpperCase(),
                        style: const TextStyle(
                          fontSize: 10,
                          fontWeight: FontWeight.w700,
                          letterSpacing: 0.9,
                          color: Color(0xFF8BC5AD),
                        ),
                      ),
                    ),
                  for (final item in group.items)
                    Padding(
                      padding: const EdgeInsets.only(bottom: 2),
                      child: Material(
                        color: _activeModule == item.id
                            ? _sidebarActive
                            : Colors.transparent,
                        borderRadius: BorderRadius.circular(10),
                        child: InkWell(
                          borderRadius: BorderRadius.circular(10),
                          onTap: () {
                            if (isDrawer) Navigator.of(context).pop();
                            _selectModule(item.id);
                          },
                          child: Tooltip(
                            message: item.id,
                            child: Padding(
                              padding: EdgeInsets.symmetric(
                                horizontal: collapsed ? 0 : 11,
                                vertical: 9,
                              ),
                              child: Row(
                                mainAxisAlignment: collapsed
                                    ? MainAxisAlignment.center
                                    : MainAxisAlignment.start,
                                children: <Widget>[
                                  Icon(item.icon, size: 18, color: Colors.white),
                                  if (!collapsed) ...<Widget>[
                                    const SizedBox(width: 10),
                                    Expanded(
                                      child: Text(
                                        item.id,
                                        overflow: TextOverflow.ellipsis,
                                        style: TextStyle(
                                          fontSize: 13,
                                          fontWeight: _activeModule == item.id
                                              ? FontWeight.w700
                                              : FontWeight.w500,
                                          color: Colors.white,
                                        ),
                                      ),
                                    ),
                                    if (item.id == 'Notifications' && alerts.isNotEmpty)
                                      Container(
                                        padding: const EdgeInsets.symmetric(
                                          horizontal: 6,
                                          vertical: 2,
                                        ),
                                        decoration: BoxDecoration(
                                          color: Colors.red.shade600,
                                          borderRadius: BorderRadius.circular(99),
                                        ),
                                        child: Text(
                                          '${alerts.length}',
                                          style: const TextStyle(
                                            fontSize: 10,
                                            fontWeight: FontWeight.w700,
                                            color: Colors.white,
                                          ),
                                        ),
                                      ),
                                  ],
                                ],
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
                ],
              ],
            ),
          ),
          if (!collapsed)
            Container(
              padding: const EdgeInsets.all(12),
              decoration: const BoxDecoration(
                border: Border(top: BorderSide(color: Color(0x18FFFFFF))),
              ),
              child: const Text(
                'ServicePay Delivery & Logistics',
                style: TextStyle(fontSize: 11, color: Color(0xFF8BC5AD)),
              ),
            ),
        ],
      ),
    );
  }

  Widget _buildHeader(bool isMobile) {
    final Map<String, dynamic> mgr =
        Map<String, dynamic>.from((_dashboard['managerProfile'] as Map?) ?? const {});
    final Map<String, dynamic> off =
        Map<String, dynamic>.from((_dashboard['assignedOffice'] as Map?) ?? const {});
    final Map<String, dynamic> terr =
        Map<String, dynamic>.from((_dashboard['territory'] as Map?) ?? const {});
    final List<dynamic> alerts = (_dashboard['alerts'] as List?) ?? const <dynamic>[];

    final String officeName = (off['name'] ?? 'Assigned Delivery Office').toString();
    final String officeCode = (off['officeCode'] ?? off['code'] ?? 'OFFICE').toString();
    final String managerName = (mgr['fullName'] ?? mgr['name'] ?? 'Delivery Manager').toString();
    final String officeAddr = <String>[
      (off['address'] ?? '').toString(),
      (off['lga'] ?? '').toString(),
      (off['state'] ?? '').toString(),
    ].where((s) => s.trim().isNotEmpty).join(', ');
    final List<dynamic> covStates = (terr['states'] as List?) ?? const <dynamic>[];
    final String coverageText = covStates.isNotEmpty
        ? covStates.join(', ')
        : (off['state'] ?? 'Authorized Territory').toString();
    final String statusText = (off['status'] ?? 'ACTIVE').toString().toUpperCase();

    return Container(
      padding: EdgeInsets.symmetric(horizontal: isMobile ? 12 : 20, vertical: 10),
      decoration: const BoxDecoration(
        color: Colors.white,
        border: Border(bottom: BorderSide(color: _border)),
      ),
      child: Row(
        children: <Widget>[
          if (isMobile)
            IconButton(
              icon: const Icon(Icons.menu_rounded, color: _brandDark),
              onPressed: () => _scaffoldKey.currentState?.openDrawer(),
            ),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Wrap(
                  spacing: 7,
                  runSpacing: 4,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: <Widget>[
                    Text(
                      officeName,
                      style: TextStyle(
                        fontSize: isMobile ? 14 : 16,
                        fontWeight: FontWeight.w800,
                        color: _brandDark,
                      ),
                    ),
                    _badge(officeCode, bg: const Color(0xFFE5ECE8), fg: const Color(0xFF334E42)),
                    _badge(
                      statusText,
                      bg: statusText == 'ACTIVE' ? const Color(0xFFDCFCE7) : const Color(0xFFFEF3C7),
                      fg: statusText == 'ACTIVE' ? const Color(0xFF166534) : const Color(0xFF92400E),
                    ),
                  ],
                ),
                const SizedBox(height: 3),
                Text(
                  isMobile
                      ? '$managerName • ${_fmtDateTime(_now)}'
                      : '$managerName • ${officeAddr.isNotEmpty ? officeAddr : 'ServicePay Delivery Network'} • Coverage: $coverageText • ${_fmtDateTime(_now)}',
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 11.8, color: _muted),
                ),
              ],
            ),
          ),
          IconButton(
            tooltip: 'Refresh live data',
            onPressed: _loadAll,
            icon: const Icon(Icons.refresh_rounded, color: _brandDark),
          ),
          Stack(
            children: <Widget>[
              IconButton(
                tooltip: 'Notifications',
                onPressed: () => _selectModule('Notifications'),
                icon: const Icon(Icons.notifications_none_rounded, color: _brandDark),
              ),
              if (alerts.isNotEmpty)
                Positioned(
                  right: 6,
                  top: 6,
                  child: Container(
                    padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                    decoration: BoxDecoration(
                      color: Colors.red.shade600,
                      borderRadius: BorderRadius.circular(99),
                    ),
                    child: Text(
                      '${alerts.length}',
                      style: const TextStyle(fontSize: 10, color: Colors.white, fontWeight: FontWeight.w800),
                    ),
                  ),
                ),
            ],
          ),
          PopupMenuButton<String>(
            tooltip: 'Profile menu',
            onSelected: (v) {
              if (v == 'profile') _selectModule('Branch Profile');
              if (v == 'settings') _selectModule('Settings');
              if (v == 'logout') _confirmSignOut();
            },
            itemBuilder: (_) => const <PopupMenuEntry<String>>[
              PopupMenuItem<String>(value: 'profile', child: Text('Branch Profile')),
              PopupMenuItem<String>(value: 'settings', child: Text('Settings & Printer')),
              PopupMenuDivider(),
              PopupMenuItem<String>(
                value: 'logout',
                child: Text('Sign Out', style: TextStyle(color: Colors.red)),
              ),
            ],
            child: CircleAvatar(
              radius: 17,
              backgroundColor: _brandGreen,
              child: Text(
                managerName.isNotEmpty ? managerName[0].toUpperCase() : 'D',
                style: const TextStyle(color: Colors.white, fontWeight: FontWeight.w800),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _badge(String text, {required Color bg, required Color fg}) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
      decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(99)),
      child: Text(
        text,
        style: TextStyle(fontSize: 10.8, fontWeight: FontWeight.w700, color: fg),
      ),
    );
  }

  Widget _statusBadge(String raw) {
    final s = raw.toUpperCase();
    Color bg = const Color(0xFFE5ECE8);
    Color fg = const Color(0xFF334E42);
    if (<String>['DELIVERED', 'PAID', 'ACTIVE', 'ONLINE', 'AVAILABLE', 'RESOLVED'].contains(s)) {
      bg = const Color(0xFFDCFCE7);
      fg = const Color(0xFF166534);
    } else if (<String>['FAILED', 'CANCELLED', 'UNPAID', 'SUSPENDED'].contains(s)) {
      bg = const Color(0xFFFEE2E2);
      fg = const Color(0xFF991B1B);
    } else if (<String>['ASSIGNED', 'ACCEPTED', 'PICKED_UP', 'IN_TRANSIT'].contains(s)) {
      bg = const Color(0xFFDBEAFE);
      fg = const Color(0xFF1E40AF);
    } else if (<String>['PENDING', 'RETURNED', 'BUSY', 'OPEN'].contains(s)) {
      bg = const Color(0xFFFEF3C7);
      fg = const Color(0xFF92400E);
    }
    return _badge(s.replaceAll('_', ' '), bg: bg, fg: fg);
  }

  Widget _sectionCard({required String title, String? subtitle, Widget? trailing, required Widget child}) {
    return Container(
      width: double.infinity,
      margin: const EdgeInsets.only(bottom: 16),
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: _border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(title, style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w800, color: _brandDark)),
                    if (subtitle != null)
                      Text(subtitle, style: const TextStyle(fontSize: 12, color: _muted)),
                  ],
                ),
              ),
              if (trailing != null) trailing,
            ],
          ),
          const SizedBox(height: 12),
          child,
        ],
      ),
    );
  }

  Widget _buildDateFilterBar() {
    const List<List<String>> presets = <List<String>>[
      <String>['today', 'Today'],
      <String>['yesterday', 'Yesterday'],
      <String>['weekly', 'Weekly'],
      <String>['monthly', 'Monthly'],
      <String>['yearly', 'Yearly'],
      <String>['custom', 'Custom Range'],
    ];
    return Container(
      margin: const EdgeInsets.only(bottom: 16),
      padding: const EdgeInsets.all(8),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: _border),
      ),
      child: Wrap(
        spacing: 6,
        runSpacing: 6,
        crossAxisAlignment: WrapCrossAlignment.center,
        children: <Widget>[
          for (final p in presets)
            ChoiceChip(
              label: Text(p[1]),
              selected: _period == p[0],
              selectedColor: _brandGreen,
              labelStyle: TextStyle(
                fontSize: 12,
                fontWeight: FontWeight.w600,
                color: _period == p[0] ? Colors.white : _brandDark,
              ),
              onSelected: (_) async {
                if (p[0] == 'custom') {
                  final DateTimeRange? picked = await showDateRangePicker(
                    context: context,
                    firstDate: DateTime(2023),
                    lastDate: DateTime.now().add(const Duration(days: 1)),
                  );
                  if (picked == null) return;
                  setState(() {
                    _period = 'custom';
                    _customStart = picked.start.toIso8601String().substring(0, 10);
                    _customEnd = picked.end.toIso8601String().substring(0, 10);
                  });
                  _loadAll();
                } else {
                  setState(() => _period = p[0]);
                  _loadAll();
                }
              },
            ),
          if (_period == 'custom' && _customStart.isNotEmpty)
            Text('$_customStart to $_customEnd', style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w700, color: _brandGreen)),
        ],
      ),
    );
  }

  Widget _buildDashboardView(double width) {
    final Map<String, dynamic> k = Map<String, dynamic>.from((_dashboard['kpis'] as Map?) ?? const {});
    final Map<String, dynamic> sc = Map<String, dynamic>.from((k['statusCounts'] as Map?) ?? const {});
    final Map<String, dynamic> ch = Map<String, dynamic>.from((_dashboard['charts'] as Map?) ?? const {});
    final int inTransit = ((sc['IN_TRANSIT'] as num?)?.toInt() ?? 0) + ((sc['PICKED_UP'] as num?)?.toInt() ?? 0);

    final int cols = width >= 1120 ? 4 : (width >= 720 ? 3 : 2);
    final List<Widget> kpiCards = <Widget>[
      _kpi('Total Deliveries', '${k['totalDeliveries'] ?? 0}', 'Selected period', Icons.inventory_2_outlined, _brandGreen),
      _kpi("Today's Deliveries", '${k['todayDeliveries'] ?? 0}', 'Created today', Icons.today_rounded, const Color(0xFF2563EB)),
      _kpi('Online Deliveries', '${k['onlineOrders'] ?? 0}', 'ServicePay app/web', Icons.public_rounded, const Color(0xFF0F766E)),
      _kpi('Offline Deliveries', '${k['offlineOrders'] ?? 0}', 'Registered at office', Icons.storefront_outlined, const Color(0xFF7C3AED)),
      _kpi('Pending Deliveries', '${sc['PENDING'] ?? 0}', 'Awaiting dispatch', Icons.hourglass_top_rounded, const Color(0xFFD97706)),
      _kpi('Assigned Deliveries', '${sc['ASSIGNED'] ?? 0}', 'Assigned to riders', Icons.assignment_ind_outlined, const Color(0xFF2563EB)),
      _kpi('In Transit', '$inTransit', 'Picked up / moving', Icons.local_shipping_outlined, const Color(0xFF7C3AED)),
      _kpi('Completed Deliveries', '${sc['DELIVERED'] ?? 0}', 'Delivered packages', Icons.check_circle_outline_rounded, _brandGreen),
      _kpi('Failed Deliveries', '${sc['FAILED'] ?? 0}', 'Needs follow-up', Icons.error_outline_rounded, Colors.red.shade700),
      _kpi('Returned Deliveries', '${sc['RETURNED'] ?? 0}', 'Returned to sender', Icons.assignment_return_outlined, const Color(0xFFD97706)),
      _kpi('Cancelled Deliveries', '${sc['CANCELLED'] ?? 0}', 'Cancelled orders', Icons.cancel_outlined, Colors.grey.shade700),
      _kpi('Total Riders', '${k['totalRiders'] ?? 0}', 'Office-assigned fleet', Icons.two_wheeler_rounded, _brandGreen),
      _kpi('Online Riders', '${k['onlineRiders'] ?? k['activeRiders'] ?? 0}', 'Currently online', Icons.wifi_tethering_rounded, const Color(0xFF0F766E)),
      _kpi('Available Riders', '${k['availableRiders'] ?? 0}', 'Ready for dispatch', Icons.verified_user_outlined, const Color(0xFF2563EB)),
      _kpi('Total Customers', '${k['totalCustomers'] ?? _customers.length}', 'Office customers', Icons.people_outline_rounded, const Color(0xFF7C3AED)),
      _kpi('Delivery Revenue', _naira(k['totalRevenue']), 'Excludes cancelled', Icons.payments_outlined, _brandGreen),
      _kpi('Amount Collected', _naira(k['collectedPayments']), 'Confirmed payments', Icons.account_balance_wallet_outlined, const Color(0xFF0F766E)),
      _kpi('Outstanding Payments', _naira(k['outstandingPayments']), 'Unpaid balances', Icons.pending_actions_rounded, const Color(0xFFD97706)),
      _kpi('Rider Earnings', _naira(k['riderEarnings']), 'Rider commission share', Icons.monetization_on_outlined, const Color(0xFF2563EB)),
      _kpi('Office Expenses', _naira(k['totalExpenses']), 'Fuel, repairs & ops', Icons.receipt_long_outlined, Colors.red.shade700),
      _kpi('Net Revenue', _naira(k['netProfit']), 'Company earnings − expenses', Icons.trending_up_rounded, ((k['netProfit'] as num?) ?? 0) >= 0 ? _brandGreen : Colors.red.shade700),
    ];

    final List<Map<String, dynamic>> delPerf = _listMap(ch['deliveryPerformance'] ?? _dashboard['chartSeries']);
    final List<Map<String, dynamic>> revTrends = _listMap(ch['revenueTrends'] ?? _dashboard['chartSeries']);
    final List<Map<String, dynamic>> revVsExp = _listMap(ch['revenueVsExpenses'] ?? _dashboard['chartSeries']);
    final List<Map<String, dynamic>> riderPerf = _listMap(ch['riderPerformance']);
    final Map<String, dynamic> onOff = Map<String, dynamic>.from((ch['onlineVsOffline'] as Map?) ?? const {});
    final Map<String, dynamic> locInt = Map<String, dynamic>.from((ch['localVsInterstate'] as Map?) ?? const {});
    final bool twoColCharts = width >= 920;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        _buildDateFilterBar(),
        GridView.count(
          crossAxisCount: cols,
          shrinkWrap: true,
          physics: const NeverScrollableScrollPhysics(),
          mainAxisSpacing: 10,
          crossAxisSpacing: 10,
          childAspectRatio: width < 600 ? 1.55 : 2.15,
          children: kpiCards,
        ),
        const SizedBox(height: 16),
        _sectionCard(
          title: 'Quick Actions',
          subtitle: 'Execute daily dispatch, rider, customer, and reporting tasks',
          child: Wrap(
            spacing: 10,
            runSpacing: 10,
            children: <Widget>[
              _qaBtn('Create New Delivery', Icons.add_box_outlined, () => _selectModule('New Delivery')),
              _qaBtn('Register Rider', Icons.two_wheeler_rounded, _openRegisterRiderDialog),
              _qaBtn('Assign Delivery', Icons.assignment_ind_outlined, () => _selectModule('All Deliveries')),
              _qaBtn('Track Delivery', Icons.my_location_rounded, () => _selectModule('Live Tracking')),
              _qaBtn('Register Customer', Icons.person_add_outlined, () => _selectModule('New Delivery')),
              _qaBtn('Print Receipt', Icons.print_outlined, () => _selectModule('Receipts')),
              _qaBtn('View Reports', Icons.bar_chart_rounded, () => _selectModule('Financial Reports')),
              _qaBtn('Contact Support', Icons.support_agent_rounded, () => _selectModule('Support')),
            ],
          ),
        ),
        _chartRow(twoColCharts, <Widget>[
          _sectionCard(
            title: 'Delivery Performance',
            subtitle: 'Total orders vs delivered & failed',
            child: DeliveryGroupedBarChart(
              series: delPerf,
              keys: const <String>['orders', 'delivered', 'failed'],
              labels: const <String>['Orders', 'Delivered', 'Failed'],
              colors: const <Color>[_brandGreen, Color(0xFF2563EB), Color(0xFFDC2626)],
            ),
          ),
          _sectionCard(
            title: 'Revenue Trends',
            subtitle: 'Delivery revenue vs amount collected',
            child: DeliveryAreaTrendChart(
              series: revTrends,
              key1: 'revenue',
              key2: 'collected',
              label1: 'Delivery Revenue',
              label2: 'Collected',
            ),
          ),
        ]),
        _chartRow(twoColCharts, <Widget>[
          _sectionCard(
            title: 'Order Status Distribution',
            subtitle: 'Live breakdown of delivery statuses',
            child: DeliveryDonutChart(
              centerLabel: 'Orders',
              segments: <DeliveryChartSegment>[
                DeliveryChartSegment(label: 'Delivered', value: ((sc['DELIVERED'] as num?) ?? 0).toDouble(), color: _brandGreen),
                DeliveryChartSegment(label: 'In Transit', value: inTransit.toDouble(), color: const Color(0xFF2563EB)),
                DeliveryChartSegment(label: 'Assigned', value: ((sc['ASSIGNED'] as num?) ?? 0).toDouble(), color: const Color(0xFF7C3AED)),
                DeliveryChartSegment(label: 'Pending', value: ((sc['PENDING'] as num?) ?? 0).toDouble(), color: const Color(0xFFD97706)),
                DeliveryChartSegment(label: 'Failed / Returned', value: (((sc['FAILED'] as num?) ?? 0) + ((sc['RETURNED'] as num?) ?? 0)).toDouble(), color: const Color(0xFFDC2626)),
                DeliveryChartSegment(label: 'Cancelled', value: ((sc['CANCELLED'] as num?) ?? 0).toDouble(), color: const Color(0xFF94A3B8)),
              ],
            ),
          ),
          _sectionCard(
            title: 'Online vs Offline Deliveries',
            subtitle: 'App/Web requests vs office counter orders',
            child: DeliveryDonutChart(
              centerLabel: 'Source',
              segments: <DeliveryChartSegment>[
                DeliveryChartSegment(label: 'Online (${_naira(onOff['onlineRevenue'])})', value: ((onOff['onlineCount'] as num?) ?? (k['onlineOrders'] as num?) ?? 0).toDouble(), color: _brandGreen),
                DeliveryChartSegment(label: 'Offline (${_naira(onOff['offlineRevenue'])})', value: ((onOff['offlineCount'] as num?) ?? (k['offlineOrders'] as num?) ?? 0).toDouble(), color: const Color(0xFF7C3AED)),
              ],
            ),
          ),
        ]),
        _chartRow(twoColCharts, <Widget>[
          _sectionCard(
            title: 'Revenue vs Expenses',
            subtitle: 'Collected revenue compared to office expenses',
            child: DeliveryGroupedBarChart(
              series: revVsExp,
              keys: const <String>['revenue', 'expenses'],
              labels: const <String>['Collected Revenue', 'Office Expenses'],
              colors: const <Color>[_brandGreen, Color(0xFFDC2626)],
              isMoney: true,
            ),
          ),
          _sectionCard(
            title: 'Individual Rider Performance',
            subtitle: 'Completed deliveries by office riders',
            child: DeliveryHorizontalBarChart(
              items: riderPerf.map((r) => <String, dynamic>{
                'label': (r['riderName'] ?? 'Rider').toString(),
                'value': (r['delivered'] as num?)?.toDouble() ?? 0,
                'sub': '${r['delivered'] ?? 0} done / ${r['totalAssigned'] ?? 0} assigned',
              }).toList(),
            ),
          ),
        ]),
        _sectionCard(
          title: 'Local vs Interstate Deliveries',
          subtitle: 'Intra-state vs cross-state delivery split',
          child: DeliveryDonutChart(
            centerLabel: 'Scope',
            segments: <DeliveryChartSegment>[
              DeliveryChartSegment(label: 'Local (${_naira(locInt['localRevenue'])})', value: ((locInt['localCount'] as num?) ?? 0).toDouble(), color: _brandGreen),
              DeliveryChartSegment(label: 'Interstate (${_naira(locInt['interstateRevenue'])})', value: ((locInt['interstateCount'] as num?) ?? 0).toDouble(), color: const Color(0xFFD97706)),
            ],
          ),
        ),
        _sectionCard(
          title: 'Live Deliveries ($_orderTotal)',
          subtitle: 'Search, filter, assign riders, confirm payments, and print receipts',
          trailing: TextButton(
            onPressed: () => _selectModule('All Deliveries'),
            child: const Text('Open Full Table'),
          ),
          child: _buildOrdersTableWidget(width < 760, false),
        ),
      ],
    );
  }

  Widget _chartRow(bool twoCol, List<Widget> children) {
    if (!twoCol) return Column(children: children);
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Expanded(child: children[0]),
        const SizedBox(width: 14),
        Expanded(child: children[1]),
      ],
    );
  }

  Widget _kpi(String label, String val, String sub, IconData icon, Color tone) {
    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(13),
        border: Border.all(color: _border),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisAlignment: MainAxisAlignment.center,
              children: <Widget>[
                Text(label, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 11.2, fontWeight: FontWeight.w600, color: _muted)),
                const SizedBox(height: 4),
                Text(val, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 17.5, fontWeight: FontWeight.w800, color: _brandDark)),
                const SizedBox(height: 2),
                Text(sub, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 10.5, color: _muted)),
              ],
            ),
          ),
          Container(
            width: 34,
            height: 34,
            decoration: BoxDecoration(color: tone.withValues(alpha: 0.12), borderRadius: BorderRadius.circular(9)),
            child: Icon(icon, size: 18, color: tone),
          ),
        ],
      ),
    );
  }

  Widget _qaBtn(String label, IconData icon, VoidCallback onTap) {
    return OutlinedButton.icon(
      style: OutlinedButton.styleFrom(
        foregroundColor: _brandDark,
        backgroundColor: _brandSoft,
        side: const BorderSide(color: _border),
        padding: const EdgeInsets.symmetric(horizontal: 13, vertical: 11),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
      ),
      onPressed: onTap,
      icon: Icon(icon, size: 17, color: _brandGreen),
      label: Text(label, style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w700)),
    );
  }

  List<Map<String, dynamic>> _listMap(dynamic raw) {
    if (raw is! List) return const <Map<String, dynamic>>[];
    return raw.whereType<Map>().map((m) => Map<String, dynamic>.from(m)).toList();
  }

  Widget _buildOrdersTableWidget(bool isMobile, bool receiptMode) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Wrap(
          spacing: 8,
          runSpacing: 8,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: <Widget>[
            SizedBox(
              width: isMobile ? double.infinity : 260,
              child: TextField(
                decoration: InputDecoration(
                  hintText: 'Search tracking, customer, phone, rider...',
                  prefixIcon: const Icon(Icons.search_rounded, size: 18),
                  isDense: true,
                  border: OutlineInputBorder(borderRadius: BorderRadius.circular(9)),
                ),
                onChanged: (v) => _orderSearch = v,
                onSubmitted: (_) {
                  _orderPage = 1;
                  _reloadOrdersOnly();
                },
              ),
            ),
            SizedBox(
              width: 155,
              child: DropdownButtonFormField<String>(
                // ignore: deprecated_member_use
                value: _orderStatus,
                isDense: true,
                decoration: InputDecoration(
                  labelText: 'Status',
                  border: OutlineInputBorder(borderRadius: BorderRadius.circular(9)),
                  contentPadding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                ),
                items: const <String>[
                  'ALL', 'PENDING', 'ASSIGNED', 'ACCEPTED', 'PICKED_UP', 'IN_TRANSIT', 'DELIVERED', 'FAILED', 'RETURNED', 'CANCELLED',
                ].map((s) => DropdownMenuItem<String>(value: s, child: Text(s.replaceAll('_', ' ')))).toList(),
                onChanged: (v) {
                  setState(() {
                    _orderStatus = v ?? 'ALL';
                    _orderPage = 1;
                  });
                  _reloadOrdersOnly();
                },
              ),
            ),
            SizedBox(
              width: 140,
              child: DropdownButtonFormField<String>(
                // ignore: deprecated_member_use
                value: _orderPayment,
                isDense: true,
                decoration: InputDecoration(
                  labelText: 'Payment',
                  border: OutlineInputBorder(borderRadius: BorderRadius.circular(9)),
                  contentPadding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                ),
                items: const <String>['ALL', 'PAID', 'UNPAID', 'REFUNDED']
                    .map((s) => DropdownMenuItem<String>(value: s, child: Text(s)))
                    .toList(),
                onChanged: (v) {
                  setState(() {
                    _orderPayment = v ?? 'ALL';
                    _orderPage = 1;
                  });
                  _reloadOrdersOnly();
                },
              ),
            ),
            FilledButton.icon(
              style: FilledButton.styleFrom(backgroundColor: _brandGreen),
              onPressed: () {
                _orderPage = 1;
                _reloadOrdersOnly();
              },
              icon: const Icon(Icons.search_rounded, size: 16),
              label: const Text('Search'),
            ),
          ],
        ),
        const SizedBox(height: 12),
        if (_orders.isEmpty)
          const Padding(
            padding: EdgeInsets.symmetric(vertical: 28),
            child: Center(
              child: Text('No deliveries match your current office scope and filters.', style: TextStyle(color: _muted)),
            ),
          )
        else if (isMobile)
          Column(
            children: _orders.map((o) => _mobileOrderCard(o, receiptMode)).toList(),
          )
        else
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: DataTable(
              headingRowColor: WidgetStateProperty.all(const Color(0xFFF6FAF8)),
              columnSpacing: 14,
              columns: const <DataColumn>[
                DataColumn(label: Text('Tracking ID')),
                DataColumn(label: Text('Customer')),
                DataColumn(label: Text('Pickup')),
                DataColumn(label: Text('Destination')),
                DataColumn(label: Text('Rider')),
                DataColumn(label: Text('Fee')),
                DataColumn(label: Text('Payment')),
                DataColumn(label: Text('Status')),
                DataColumn(label: Text('Date')),
                DataColumn(label: Text('Actions')),
              ],
              rows: _orders.map((o) {
                final String id = (o['_id'] ?? '').toString();
                final String trk = (o['trackingNumber'] ?? '—').toString();
                final String status = (o['status'] ?? 'PENDING').toString();
                final String paySt = (o['paymentStatus'] ?? 'UNPAID').toString();
                final String riderName = (o['riderName'] ?? (o['assignedRiderId'] is Map ? (o['assignedRiderId']['fullName'] ?? o['assignedRiderId']['name']) : null) ?? 'Unassigned').toString();
                return DataRow(
                  cells: <DataCell>[
                    DataCell(Text(trk, style: const TextStyle(fontWeight: FontWeight.w700))),
                    DataCell(Text('${o['senderName'] ?? '—'} → ${o['receiverName'] ?? '—'}')),
                    DataCell(Text((o['pickupAddress'] ?? o['pickupState'] ?? '—').toString(), overflow: TextOverflow.ellipsis)),
                    DataCell(Text((o['deliveryAddress'] ?? o['deliveryState'] ?? '—').toString(), overflow: TextOverflow.ellipsis)),
                    DataCell(Text(riderName)),
                    DataCell(Text(_naira(o['deliveryFee']), style: const TextStyle(fontWeight: FontWeight.w700))),
                    DataCell(_statusBadge(paySt)),
                    DataCell(_statusBadge(status)),
                    DataCell(Text(_fmtDateTime(o['createdAt']), style: const TextStyle(fontSize: 11.5, color: _muted))),
                    DataCell(Row(
                      mainAxisSize: MainAxisSize.min,
                      children: _orderActionButtons(id, trk, status, paySt, ((o['deliveryFee'] as num?) ?? 0).toDouble(), receiptMode),
                    )),
                  ],
                );
              }).toList(),
            ),
          ),
        const SizedBox(height: 10),
        Row(
          mainAxisAlignment: MainAxisAlignment.spaceBetween,
          children: <Widget>[
            Text('Showing ${_orders.length} of $_orderTotal • Page $_orderPage of $_orderTotalPages', style: const TextStyle(fontSize: 12, color: _muted)),
            Row(
              children: <Widget>[
                OutlinedButton(
                  onPressed: _orderPage > 1
                      ? () {
                          setState(() => _orderPage -= 1);
                          _reloadOrdersOnly();
                        }
                      : null,
                  child: const Text('Prev'),
                ),
                const SizedBox(width: 6),
                OutlinedButton(
                  onPressed: _orderPage < _orderTotalPages
                      ? () {
                          setState(() => _orderPage += 1);
                          _reloadOrdersOnly();
                        }
                      : null,
                  child: const Text('Next'),
                ),
              ],
            ),
          ],
        ),
      ],
    );
  }

  Widget _mobileOrderCard(Map<String, dynamic> o, bool receiptMode) {
    final String id = (o['_id'] ?? '').toString();
    final String trk = (o['trackingNumber'] ?? '—').toString();
    final String status = (o['status'] ?? 'PENDING').toString();
    final String paySt = (o['paymentStatus'] ?? 'UNPAID').toString();
    final String riderName = (o['riderName'] ?? 'Unassigned').toString();
    return Container(
      margin: const EdgeInsets.only(bottom: 10),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: _border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: <Widget>[
              Text(trk, style: const TextStyle(fontWeight: FontWeight.w800, color: _brandDark)),
              _statusBadge(status),
            ],
          ),
          const SizedBox(height: 6),
          Text('${o['senderName'] ?? '—'} → ${o['receiverName'] ?? '—'}', style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600)),
          Text('${o['pickupState'] ?? ''} → ${o['deliveryState'] ?? ''} • Rider: $riderName', style: const TextStyle(fontSize: 11.8, color: _muted)),
          const SizedBox(height: 6),
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: <Widget>[
              Text(_naira(o['deliveryFee']), style: const TextStyle(fontWeight: FontWeight.w800, color: _brandGreen)),
              _statusBadge(paySt),
            ],
          ),
          const Divider(height: 16),
          Wrap(
            spacing: 6,
            runSpacing: 6,
            children: _orderActionButtons(id, trk, status, paySt, ((o['deliveryFee'] as num?) ?? 0).toDouble(), receiptMode),
          ),
        ],
      ),
    );
  }

  List<Widget> _orderActionButtons(String id, String trk, String status, String paySt, double fee, bool receiptMode) {
    return <Widget>[
      if (!receiptMode) ...<Widget>[
        TextButton(onPressed: () => _openAssignRiderDialog(id, trk), child: const Text('Assign')),
        TextButton(onPressed: () => _openUpdateStatusDialog(id, trk, status), child: const Text('Status')),
        if (paySt != 'PAID')
          TextButton(onPressed: () => _openConfirmPaymentDialog(id, trk, fee), child: const Text('Confirm Pay')),
      ],
      TextButton(onPressed: () => _receiptAction(id, trk, mode: 'share'), child: const Text('Share Receipt')),
      TextButton(onPressed: () => _receiptAction(id, trk, mode: 'pdf'), child: const Text('Download PDF')),
      TextButton(onPressed: () => _receiptAction(id, trk, mode: 'print'), child: const Text('Print Receipt')),
      TextButton(
        onPressed: () {
          final link = 'https://servicepay.ng/#/track/${Uri.encodeComponent(trk)}';
          Clipboard.setData(ClipboardData(text: link));
          _snack('Tracking link copied: $link');
        },
        child: const Text('Share Tracking Link'),
      ),
    ];
  }

  Future<void> _receiptAction(String orderId, String trk, {required String mode}) async {
    try {
      final safeTrk = trk.replaceAll(RegExp(r'[^A-Za-z0-9_-]'), '_');
      final fileName = 'servicepay-receipt-$safeTrk-$_paperSize.pdf';
      if (mode == 'share') {
        final Uint8List bytes = await _api.getDocumentPdfBytes(orderId, waybill: false, format: _paperSize);
        final msg = await shareCustomerDeliveryPdf(
          bytes,
          fileName,
          title: 'ServicePay Delivery Receipt - $trk',
          text: 'ServicePay Delivery Receipt for tracking $trk',
        );
        _snack(msg);
      } else if (mode == 'pdf') {
        final Uint8List bytes = await _api.getDocumentPdfBytes(orderId, waybill: false, format: _paperSize);
        final msg = await downloadCustomerDeliveryPdf(bytes, fileName);
        _snack(msg);
      } else {
        final String html = await _api.getDocumentHtml(orderId, waybill: false, format: _paperSize);
        final Uint8List bytes = await _api.getDocumentPdfBytes(orderId, waybill: false, format: _paperSize);
        final msg = await printCustomerDeliveryDocument(pdfBytes: bytes, htmlContent: html, jobName: 'ServicePay-Receipt-$safeTrk');
        _snack(msg);
      }
    } catch (e) {
      final raw = e.toString();
      final msg = raw.toLowerCase().contains('timeout')
          ? 'Receipt request timed out on this connection. Please tap again to retry.'
          : raw;
      _snack(msg, error: true);
    }
  }

  Future<void> _openAssignRiderDialog(String orderId, String trk) async {
    if (_riders.isEmpty) {
      _snack('No riders assigned to your office yet. Register a rider first.', error: true);
      return;
    }
    String selectedRider = (_riders.first['_id'] ?? '').toString();
    final noteCtrl = TextEditingController();
    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setS) => AlertDialog(
          title: Text('Assign Office Rider — $trk'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              DropdownButtonFormField<String>(
                // ignore: deprecated_member_use
                value: selectedRider,
                decoration: const InputDecoration(labelText: 'Select Authorized Office Rider'),
                items: _riders.map((r) => DropdownMenuItem<String>(
                  value: (r['_id'] ?? '').toString(),
                  child: Text('${r['fullName'] ?? r['name']} (${r['availabilityStatus'] ?? (r['isAvailable'] == true ? 'ONLINE' : 'OFFLINE')})'),
                )).toList(),
                onChanged: (v) => setS(() => selectedRider = v ?? selectedRider),
              ),
              const SizedBox(height: 10),
              TextField(controller: noteCtrl, decoration: const InputDecoration(labelText: 'Dispatch Note')),
            ],
          ),
          actions: <Widget>[
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('Assign Rider')),
          ],
        ),
      ),
    );
    if (ok != true) return;
    try {
      await _api.assignRider(orderId, selectedRider, note: noteCtrl.text.trim());
      _snack('Rider assigned to $trk');
      _loadAll();
    } catch (e) {
      _snack(e.toString(), error: true);
    }
  }

  Future<void> _openUpdateStatusDialog(String orderId, String trk, String current) async {
    String next = current;
    final noteCtrl = TextEditingController();
    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setS) => AlertDialog(
          title: Text('Update Delivery Status — $trk'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              DropdownButtonFormField<String>(
                // ignore: deprecated_member_use
                value: next,
                decoration: const InputDecoration(labelText: 'New Status'),
                items: const <String>[
                  'PENDING', 'ASSIGNED', 'ACCEPTED', 'PICKED_UP', 'IN_TRANSIT', 'DELIVERED', 'FAILED', 'RETURNED', 'CANCELLED',
                ].map((s) => DropdownMenuItem<String>(value: s, child: Text(s.replaceAll('_', ' ')))).toList(),
                onChanged: (v) => setS(() => next = v ?? next),
              ),
              const SizedBox(height: 10),
              TextField(controller: noteCtrl, decoration: const InputDecoration(labelText: 'Status Note')),
            ],
          ),
          actions: <Widget>[
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('Update')),
          ],
        ),
      ),
    );
    if (ok != true) return;
    try {
      await _api.updateOrderStatus(orderId, status: next, note: noteCtrl.text.trim());
      _snack('Status updated to $next');
      _loadAll();
    } catch (e) {
      _snack(e.toString(), error: true);
    }
  }

  Future<void> _openConfirmPaymentDialog(String orderId, String trk, double fee) async {
    String method = 'CASH';
    final refCtrl = TextEditingController();
    final amtCtrl = TextEditingController(text: fee.toStringAsFixed(0));
    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setS) => AlertDialog(
          title: Text('Confirm Payment — $trk'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              DropdownButtonFormField<String>(
                // ignore: deprecated_member_use
                value: method,
                decoration: const InputDecoration(labelText: 'Payment Method'),
                items: const <String>['CASH', 'POS', 'BANK_TRANSFER']
                    .map((s) => DropdownMenuItem<String>(value: s, child: Text(s.replaceAll('_', ' '))))
                    .toList(),
                onChanged: (v) => setS(() => method = v ?? method),
              ),
              const SizedBox(height: 8),
              TextField(controller: amtCtrl, keyboardType: TextInputType.number, decoration: const InputDecoration(labelText: 'Amount Received (₦)')),
              const SizedBox(height: 8),
              TextField(controller: refCtrl, decoration: const InputDecoration(labelText: 'POS / Transfer Reference')),
            ],
          ),
          actions: <Widget>[
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('Confirm Payment')),
          ],
        ),
      ),
    );
    if (ok != true) return;
    try {
      await _api.confirmPayment(
        orderId,
        paymentMethod: method,
        paymentReference: refCtrl.text.trim(),
        amountReceived: double.tryParse(amtCtrl.text.trim()) ?? fee,
      );
      _snack('Payment confirmed for $trk');
      _loadAll();
    } catch (e) {
      _snack(e.toString(), error: true);
    }
  }

  Future<void> _openRegisterRiderDialog() async {
    final nameCtrl = TextEditingController();
    final emailCtrl = TextEditingController();
    final phoneCtrl = TextEditingController();
    final passCtrl = TextEditingController();
    final addrCtrl = TextEditingController();
    final plateCtrl = TextEditingController();
    final areaCtrl = TextEditingController();
    final emNameCtrl = TextEditingController();
    final emPhoneCtrl = TextEditingController();
    String veh = 'MOTORCYCLE';
    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setS) => AlertDialog(
          title: const Text('Register Office Rider'),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                TextField(controller: nameCtrl, decoration: const InputDecoration(labelText: 'Full Name *')),
                TextField(controller: emailCtrl, decoration: const InputDecoration(labelText: 'Email Address *')),
                TextField(controller: phoneCtrl, decoration: const InputDecoration(labelText: 'Phone Number *')),
                SecretVisibility(builder: (hidden, secretToggle) => TextField(controller: passCtrl, obscureText: hidden, decoration: (const InputDecoration(labelText: 'Initial Password (min 6 chars) *')).copyWith(suffixIcon: secretToggle))),
                TextField(controller: addrCtrl, decoration: const InputDecoration(labelText: 'Residential Address *')),
                DropdownButtonFormField<String>(
                  // ignore: deprecated_member_use
                  value: veh,
                  decoration: const InputDecoration(labelText: 'Vehicle Type'),
                  items: const <String>['MOTORCYCLE', 'TRICYCLE', 'BICYCLE', 'CAR', 'VAN', 'TRUCK']
                      .map((v) => DropdownMenuItem<String>(value: v, child: Text(v)))
                      .toList(),
                  onChanged: (v) => setS(() => veh = v ?? veh),
                ),
                TextField(controller: plateCtrl, decoration: const InputDecoration(labelText: 'Plate Number *')),
                TextField(controller: areaCtrl, decoration: const InputDecoration(labelText: 'Operating Area')),
                TextField(controller: emNameCtrl, decoration: const InputDecoration(labelText: 'Emergency Contact Name *')),
                TextField(controller: emPhoneCtrl, decoration: const InputDecoration(labelText: 'Emergency Contact Phone *')),
              ],
            ),
          ),
          actions: <Widget>[
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('Register Rider')),
          ],
        ),
      ),
    );
    if (ok != true) return;
    try {
      await _api.createRider(<String, dynamic>{
        'fullName': nameCtrl.text.trim(),
        'email': emailCtrl.text.trim(),
        'phone': phoneCtrl.text.trim(),
        'password': passCtrl.text,
        'riderAddress': addrCtrl.text.trim(),
        'residentialAddress': addrCtrl.text.trim(),
        'vehicleType': veh,
        'plateNumber': plateCtrl.text.trim(),
        'operationalLocation': areaCtrl.text.trim(),
        'emergencyContactName': emNameCtrl.text.trim(),
        'emergencyContactPhone': emPhoneCtrl.text.trim(),
      });
      _snack('Rider registered under your office');
      _loadAll();
    } catch (e) {
      _snack(e.toString(), error: true);
    }
  }

  Widget _buildNewDeliveryView() {
    final sn = TextEditingController();
    final sp = TextEditingController();
    final pa = TextEditingController();
    final ps = TextEditingController(text: (_dashboard['assignedOffice']?['state'] ?? '').toString());
    final rn = TextEditingController();
    final rp = TextEditingController();
    final da = TextEditingController();
    final ds = TextEditingController(text: (_dashboard['assignedOffice']?['state'] ?? '').toString());
    final pkg = TextEditingController();
    final fee = TextEditingController(text: '2500');
    String payMethod = 'CASH';
    String payStatus = 'PAID';
    String scope = 'LOCAL';
    bool prohibitedAccepted = false;

    return StatefulBuilder(
      builder: (ctx, setS) => _sectionCard(
        title: 'Create New Offline / Counter Delivery',
        subtitle: 'Register walk-in or phone delivery orders with automatic tracking ID & printable receipt',
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Wrap(
              spacing: 12,
              runSpacing: 10,
              children: <Widget>[
                _fieldBox(sn, 'Sender Name *'),
                _fieldBox(sp, 'Sender Phone *'),
                _fieldBox(pa, 'Pickup Address *'),
                _fieldBox(ps, 'Pickup State *'),
                _fieldBox(rn, 'Receiver Name *'),
                _fieldBox(rp, 'Receiver Phone *'),
                _fieldBox(da, 'Delivery Address *'),
                _fieldBox(ds, 'Destination State *'),
                _fieldBox(pkg, 'Package Description *'),
                _fieldBox(fee, 'Delivery Fee (₦) *', numOnly: true),
                SizedBox(
                  width: 220,
                  child: DropdownButtonFormField<String>(
                    // ignore: deprecated_member_use
                    value: scope,
                    decoration: const InputDecoration(labelText: 'Delivery Scope', border: OutlineInputBorder()),
                    items: const <String>['LOCAL', 'INTERSTATE']
                        .map((s) => DropdownMenuItem<String>(value: s, child: Text(s)))
                        .toList(),
                    onChanged: (v) => setS(() => scope = v ?? scope),
                  ),
                ),
                SizedBox(
                  width: 220,
                  child: DropdownButtonFormField<String>(
                    // ignore: deprecated_member_use
                    value: payMethod,
                    decoration: const InputDecoration(labelText: 'Payment Method', border: OutlineInputBorder()),
                    items: const <String>['CASH', 'POS', 'BANK_TRANSFER']
                        .map((s) => DropdownMenuItem<String>(value: s, child: Text(s.replaceAll('_', ' '))))
                        .toList(),
                    onChanged: (v) => setS(() => payMethod = v ?? payMethod),
                  ),
                ),
                SizedBox(
                  width: 220,
                  child: DropdownButtonFormField<String>(
                    // ignore: deprecated_member_use
                    value: payStatus,
                    decoration: const InputDecoration(labelText: 'Payment Status', border: OutlineInputBorder()),
                    items: const <String>['PAID', 'UNPAID']
                        .map((s) => DropdownMenuItem<String>(value: s, child: Text(s)))
                        .toList(),
                    onChanged: (v) => setS(() => payStatus = v ?? payStatus),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 14),
            ProhibitedItemsDeclarationCheckbox(
              value: prohibitedAccepted,
              isStaffOrder: true,
              onChanged: (bool checked) =>
                  setS(() => prohibitedAccepted = checked),
            ),
            const SizedBox(height: 16),
            FilledButton.icon(
              style: FilledButton.styleFrom(backgroundColor: _brandGreen, padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 14)),
              onPressed: () async {
                if (!prohibitedAccepted) {
                  _snack(ProhibitedItemsCompliance.requiredErrorMessage, error: true);
                  return;
                }
                try {
                  final res = await _api.createOfflineOrder(<String, dynamic>{
                    'senderName': sn.text.trim(),
                    'senderPhone': sp.text.trim(),
                    'pickupAddress': pa.text.trim(),
                    'pickupState': ps.text.trim(),
                    'receiverName': rn.text.trim(),
                    'receiverPhone': rp.text.trim(),
                    'deliveryAddress': da.text.trim(),
                    'deliveryState': ds.text.trim(),
                    'packageName': pkg.text.trim(),
                    'deliveryFee': double.tryParse(fee.text.trim()) ?? 0,
                    'deliveryScope': scope,
                    'paymentMethod': payMethod,
                    'paymentStatus': payStatus,
                    'prohibitedItemsDeclarationAccepted': prohibitedAccepted,
                    'prohibitedItemsDeclaration': <String, dynamic>{
                      'accepted': prohibitedAccepted,
                      'version': ProhibitedItemsCompliance.declarationVersion,
                      'channel': 'DELIVERY_MANAGER_DASHBOARD',
                    },
                  });
                  _snack('Order created: ${res['trackingNumber'] ?? 'OK'}');
                  _selectModule('All Deliveries');
                } catch (e) {
                  _snack(e.toString(), error: true);
                }
              },
              icon: const Icon(Icons.check_rounded),
              label: const Text('Create Delivery Order'),
            ),
          ],
        ),
      ),
    );
  }

  Widget _fieldBox(TextEditingController c, String lbl, {bool numOnly = false}) {
    return SizedBox(
      width: 240,
      child: TextField(
        controller: c,
        keyboardType: numOnly ? TextInputType.number : TextInputType.text,
        decoration: InputDecoration(labelText: lbl, border: const OutlineInputBorder(), isDense: true),
      ),
    );
  }

  Widget _buildRidersView(bool perfOnly) {
    return _sectionCard(
      title: perfOnly ? 'Rider Performance Rankings' : 'My Office Riders (${_riders.length})',
      subtitle: 'Strictly isolated to riders registered under or assigned to your authorized office',
      trailing: FilledButton.icon(
        style: FilledButton.styleFrom(backgroundColor: _brandGreen),
        onPressed: _openRegisterRiderDialog,
        icon: const Icon(Icons.person_add_alt_1_rounded, size: 16),
        label: const Text('Register Rider'),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: TextField(
                  decoration: InputDecoration(
                    hintText: 'Search rider name, phone, email, ID, plate...',
                    prefixIcon: const Icon(Icons.search_rounded, size: 18),
                    isDense: true,
                    border: OutlineInputBorder(borderRadius: BorderRadius.circular(9)),
                  ),
                  onChanged: (v) => _riderSearch = v,
                  onSubmitted: (_) => _reloadRidersOnly(),
                ),
              ),
              const SizedBox(width: 8),
              FilledButton(
                style: FilledButton.styleFrom(backgroundColor: _brandGreen),
                onPressed: _reloadRidersOnly,
                child: const Text('Search'),
              ),
            ],
          ),
          const SizedBox(height: 12),
          if (_riders.isEmpty)
            const Padding(
              padding: EdgeInsets.all(24),
              child: Center(child: Text('No riders found in your authorized office.', style: TextStyle(color: _muted))),
            )
          else
            Column(
              children: _riders.map((r) {
                final perf = Map<String, dynamic>.from((r['performance'] as Map?) ?? const {});
                final gps = Map<String, dynamic>.from((r['gps'] as Map?) ?? const {});
                return Container(
                  margin: const EdgeInsets.only(bottom: 10),
                  padding: const EdgeInsets.all(12),
                  decoration: BoxDecoration(
                    borderRadius: BorderRadius.circular(11),
                    border: Border.all(color: _border),
                  ),
                  child: Row(
                    children: <Widget>[
                      CircleAvatar(
                        backgroundColor: _brandSoft,
                        child: const Icon(Icons.two_wheeler_rounded, color: _brandGreen),
                      ),
                      const SizedBox(width: 12),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: <Widget>[
                            Wrap(
                              spacing: 6,
                              children: <Widget>[
                                Text((r['fullName'] ?? r['name'] ?? 'Rider').toString(), style: const TextStyle(fontWeight: FontWeight.w800, color: _brandDark)),
                                _statusBadge((r['availabilityStatus'] ?? (r['isAvailable'] == true ? 'ONLINE' : 'OFFLINE')).toString()),
                              ],
                            ),
                            Text('${r['riderId'] ?? ''} • ${r['phone'] ?? ''} • ${r['vehicleType'] ?? 'MOTORCYCLE'} ${r['plateNumber'] ?? ''}', style: const TextStyle(fontSize: 12, color: _muted)),
                            Text(
                              'Delivered: ${perf['delivered'] ?? 0} / ${perf['totalAssigned'] ?? 0} (${perf['completionRate'] ?? 0}%) • Earned: ${_naira(perf['earnedTotal'])} • GPS: ${gps['status'] == 'LIVE_CONSENTED' ? 'Live (${gps['latitude']}, ${gps['longitude']})' : 'Unavailable (Real GPS only)'}',
                              style: const TextStyle(fontSize: 11.5, color: _muted),
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                );
              }).toList(),
            ),
        ],
      ),
    );
  }

  Widget _buildLiveTrackingView() {
    return _sectionCard(
      title: 'Live Delivery & GPS Tracking',
      subtitle: 'Lookup real tracking timeline and authorized live rider GPS (never simulated)',
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: TextField(
                  controller: _trackCtrl,
                  decoration: const InputDecoration(hintText: 'Enter Tracking Number...', border: OutlineInputBorder(), isDense: true),
                  onSubmitted: (_) => _runTrackLookup(),
                ),
              ),
              const SizedBox(width: 8),
              FilledButton(
                style: FilledButton.styleFrom(backgroundColor: _brandGreen),
                onPressed: _trackLoading ? null : _runTrackLookup,
                child: Text(_trackLoading ? 'Searching...' : 'Track'),
              ),
            ],
          ),
          if (_trackError.isNotEmpty)
            Padding(padding: const EdgeInsets.only(top: 10), child: Text(_trackError, style: TextStyle(color: Colors.red.shade700))),
          if (_trackResult != null) ...<Widget>[
            const SizedBox(height: 12),
            Container(
              padding: const EdgeInsets.all(14),
              decoration: BoxDecoration(color: _brandSoft, borderRadius: BorderRadius.circular(11), border: Border.all(color: _border)),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Row(
                    mainAxisAlignment: MainAxisAlignment.spaceBetween,
                    children: <Widget>[
                      Text((_trackResult!['trackingNumber'] ?? '').toString(), style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 15)),
                      _statusBadge((_trackResult!['status'] ?? '').toString()),
                    ],
                  ),
                  const SizedBox(height: 6),
                  Text('Route: ${_trackResult!['pickupState'] ?? ''} → ${_trackResult!['deliveryState'] ?? ''}', style: const TextStyle(fontSize: 12.5)),
                  if (_trackResult!['riderName'] != null) Text('Assigned Rider: ${_trackResult!['riderName']}', style: const TextStyle(fontSize: 12.5)),
                ],
              ),
            ),
          ],
        ],
      ),
    );
  }

  Future<void> _runTrackLookup() async {
    if (_trackCtrl.text.trim().isEmpty) return;
    setState(() {
      _trackLoading = true;
      _trackError = '';
      _trackResult = null;
    });
    try {
      final res = await _api.publicTrackOrder(_trackCtrl.text.trim());
      if (!mounted) return;
      setState(() {
        _trackResult = res;
        _trackLoading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _trackError = e.toString();
        _trackLoading = false;
      });
    }
  }

  Widget _buildPricingView() {
    final originCtrl = TextEditingController(text: (_dashboard['assignedOffice']?['state'] ?? '').toString());
    final destCtrl = TextEditingController(text: (_dashboard['assignedOffice']?['state'] ?? '').toString());
    final wtCtrl = TextEditingController(text: '2');
    return _sectionCard(
      title: 'Delivery Pricing & Approved Tariff Calculator',
      subtitle: 'Compute verified quotes from ServicePay Head Office approved delivery pricing',
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Wrap(
            spacing: 10,
            runSpacing: 10,
            children: <Widget>[
              _fieldBox(originCtrl, 'Pickup State'),
              _fieldBox(destCtrl, 'Destination State'),
              _fieldBox(wtCtrl, 'Weight (kg)', numOnly: true),
            ],
          ),
          const SizedBox(height: 10),
          FilledButton.icon(
            style: FilledButton.styleFrom(backgroundColor: _brandGreen),
            onPressed: () async {
              try {
                final q = await _api.calculatePrice(<String, dynamic>{
                  'pickupState': originCtrl.text.trim(),
                  'deliveryState': destCtrl.text.trim(),
                  'weightKg': double.tryParse(wtCtrl.text.trim()) ?? 1,
                });
                if (!mounted) return;
                setState(() => _quoteResult = q);
              } catch (e) {
                _snack(e.toString(), error: true);
              }
            },
            icon: const Icon(Icons.calculate_outlined, size: 17),
            label: const Text('Calculate Delivery Quote'),
          ),
          if (_quoteResult != null) ...<Widget>[
            const SizedBox(height: 12),
            Container(
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(color: _brandSoft, borderRadius: BorderRadius.circular(10)),
              child: Text(
                'Quoted Delivery Fee: ${_naira(_quoteResult!['deliveryFee'] ?? _quoteResult!['totalFee'] ?? 0)} (${_quoteResult!['pricingType'] ?? 'STANDARD'})',
                style: const TextStyle(fontWeight: FontWeight.w800, color: _brandDark),
              ),
            ),
          ],
          const SizedBox(height: 14),
          Text('Configured Approved Routes: ${(_pricing['interstateRoutes'] as List?)?.length ?? 0}', style: const TextStyle(fontSize: 12.5, color: _muted)),
        ],
      ),
    );
  }

  Widget _buildCustomersView() {
    return _sectionCard(
      title: 'Office Customers (${_customers.length})',
      subtitle: 'Customers who placed deliveries through your authorized office',
      child: Column(
        children: <Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: TextField(
                  decoration: const InputDecoration(hintText: 'Search customer name or phone...', prefixIcon: Icon(Icons.search_rounded), isDense: true, border: OutlineInputBorder()),
                  onChanged: (v) => _customerSearch = v,
                  onSubmitted: (_) => _reloadCustomersOnly(),
                ),
              ),
              const SizedBox(width: 8),
              FilledButton(style: FilledButton.styleFrom(backgroundColor: _brandGreen), onPressed: _reloadCustomersOnly, child: const Text('Search')),
            ],
          ),
          const SizedBox(height: 12),
          if (_customers.isEmpty)
            const Padding(padding: EdgeInsets.all(20), child: Text('No customers recorded for this office yet.', style: TextStyle(color: _muted)))
          else
            Column(
              children: _customers.map((c) => ListTile(
                contentPadding: EdgeInsets.zero,
                leading: CircleAvatar(backgroundColor: _brandSoft, child: const Icon(Icons.person_outline, color: _brandGreen)),
                title: Text((c['name'] ?? 'Customer').toString(), style: const TextStyle(fontWeight: FontWeight.w700)),
                subtitle: Text('${c['phone'] ?? ''} • Orders: ${c['totalOrders'] ?? 0} (${c['completedOrders'] ?? 0} delivered)'),
                trailing: Column(
                  mainAxisAlignment: MainAxisAlignment.center,
                  crossAxisAlignment: CrossAxisAlignment.end,
                  children: <Widget>[
                    Text(_naira(c['totalSpent']), style: const TextStyle(fontWeight: FontWeight.w800, color: _brandDark)),
                    if (((c['outstandingBalance'] as num?) ?? 0) > 0)
                      Text('Due: ${_naira(c['outstandingBalance'])}', style: TextStyle(fontSize: 11, color: Colors.red.shade700)),
                  ],
                ),
              )).toList(),
            ),
        ],
      ),
    );
  }

  Widget _buildEmployeesView() {
    return _sectionCard(
      title: 'Branch Employees (${_employees.length})',
      subtitle: 'Authorized staff assigned to your delivery office',
      child: _employees.isEmpty
          ? const Padding(padding: EdgeInsets.all(20), child: Text('No additional employees assigned to this office.', style: TextStyle(color: _muted)))
          : Column(
              children: _employees.map((e) => ListTile(
                contentPadding: EdgeInsets.zero,
                leading: CircleAvatar(backgroundColor: _brandSoft, child: const Icon(Icons.badge_outlined, color: _brandGreen)),
                title: Text((e['fullName'] ?? e['name'] ?? 'Staff').toString(), style: const TextStyle(fontWeight: FontWeight.w700)),
                subtitle: Text('${e['email'] ?? ''} • ${e['phone'] ?? ''}'),
                trailing: _statusBadge((e['role'] ?? 'STAFF').toString()),
              )).toList(),
            ),
    );
  }

  Widget _buildExpensesView() {
    return _sectionCard(
      title: 'Office Operating Expenses (${_expenses.length})',
      subtitle: 'Track fuel, rider maintenance, packaging, and branch costs',
      trailing: FilledButton.icon(
        style: FilledButton.styleFrom(backgroundColor: _brandGreen),
        onPressed: _openRecordExpenseDialog,
        icon: const Icon(Icons.add_rounded, size: 16),
        label: const Text('Record Expense'),
      ),
      child: _expenses.isEmpty
          ? const Padding(padding: EdgeInsets.all(20), child: Text('No expenses recorded in this period.', style: TextStyle(color: _muted)))
          : Column(
              children: _expenses.map((e) => ListTile(
                contentPadding: EdgeInsets.zero,
                title: Text((e['description'] ?? e['title'] ?? e['category'] ?? 'Expense').toString(), style: const TextStyle(fontWeight: FontWeight.w700)),
                subtitle: Text('${e['category'] ?? 'OTHER'} • ${_fmtDateTime(e['incurredAt'] ?? e['createdAt'])}'),
                trailing: Text(_naira(e['amount']), style: const TextStyle(fontWeight: FontWeight.w800, color: Color(0xFF991B1B))),
              )).toList(),
            ),
    );
  }

  Future<void> _openRecordExpenseDialog() async {
    final descCtrl = TextEditingController();
    final amtCtrl = TextEditingController();
    String cat = 'FUEL';
    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setS) => AlertDialog(
          title: const Text('Record Office Expense'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              DropdownButtonFormField<String>(
                // ignore: deprecated_member_use
                value: cat,
                decoration: const InputDecoration(labelText: 'Category'),
                items: const <String>['FUEL', 'MAINTENANCE', 'PACKAGING', 'UTILITIES', 'SALARY', 'OTHER']
                    .map((s) => DropdownMenuItem<String>(value: s, child: Text(s)))
                    .toList(),
                onChanged: (v) => setS(() => cat = v ?? cat),
              ),
              TextField(controller: descCtrl, decoration: const InputDecoration(labelText: 'Description *')),
              TextField(controller: amtCtrl, keyboardType: TextInputType.number, decoration: const InputDecoration(labelText: 'Amount (₦) *')),
            ],
          ),
          actions: <Widget>[
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('Save')),
          ],
        ),
      ),
    );
    if (ok != true) return;
    try {
      await _api.recordExpense(<String, dynamic>{
        'category': cat,
        'description': descCtrl.text.trim(),
        'amount': double.tryParse(amtCtrl.text.trim()) ?? 0,
      });
      _snack('Expense recorded');
      _loadAll();
    } catch (e) {
      _snack(e.toString(), error: true);
    }
  }

  Widget _buildSupportView() {
    return _sectionCard(
      title: 'Head Office Support Tickets (${_supportTickets.length})',
      subtitle: 'Raise operational tickets directly with ServicePay Head Office Support',
      trailing: FilledButton.icon(
        style: FilledButton.styleFrom(backgroundColor: _brandGreen),
        onPressed: _openCreateSupportTicketDialog,
        icon: const Icon(Icons.add_comment_outlined, size: 16),
        label: const Text('New Ticket'),
      ),
      child: _supportTickets.isEmpty
          ? const Padding(padding: EdgeInsets.all(20), child: Text('No support tickets raised yet.', style: TextStyle(color: _muted)))
          : Column(
              children: _supportTickets.map((t) => ListTile(
                contentPadding: EdgeInsets.zero,
                title: Text((t['subject'] ?? 'Support Ticket').toString(), style: const TextStyle(fontWeight: FontWeight.w700)),
                subtitle: Text('${t['ticketCode'] ?? ''} • ${t['category'] ?? ''} • ${_fmtDateTime(t['createdAt'])}'),
                trailing: _statusBadge((t['status'] ?? 'OPEN').toString()),
              )).toList(),
            ),
    );
  }

  Future<void> _openCreateSupportTicketDialog() async {
    final subjCtrl = TextEditingController();
    final msgCtrl = TextEditingController();
    String cat = 'OPERATIONS';
    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setS) => AlertDialog(
          title: const Text('Create Head Office Support Ticket'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              DropdownButtonFormField<String>(
                // ignore: deprecated_member_use
                value: cat,
                decoration: const InputDecoration(labelText: 'Category'),
                items: const <String>['OPERATIONS', 'RIDERS', 'PRICING', 'BILLING', 'TECHNICAL', 'OTHER']
                    .map((s) => DropdownMenuItem<String>(value: s, child: Text(s)))
                    .toList(),
                onChanged: (v) => setS(() => cat = v ?? cat),
              ),
              TextField(controller: subjCtrl, decoration: const InputDecoration(labelText: 'Subject *')),
              TextField(controller: msgCtrl, maxLines: 3, decoration: const InputDecoration(labelText: 'Message *')),
            ],
          ),
          actions: <Widget>[
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            FilledButton(onPressed: () => Navigator.pop(ctx, true), child: const Text('Submit Ticket')),
          ],
        ),
      ),
    );
    if (ok != true) return;
    try {
      await _api.createSupportTicket(<String, dynamic>{
        'category': cat,
        'subject': subjCtrl.text.trim(),
        'message': msgCtrl.text.trim(),
      });
      _snack('Support ticket submitted to Head Office');
      _loadAll();
    } catch (e) {
      _snack(e.toString(), error: true);
    }
  }

  Widget _buildComplaintsView() {
    return _sectionCard(
      title: 'Customer Complaints (${_complaints.length})',
      subtitle: 'Log and resolve customer delivery issues within your office',
      child: _complaints.isEmpty
          ? const Padding(padding: EdgeInsets.all(20), child: Text('No complaints logged for this office.', style: TextStyle(color: _muted)))
          : Column(
              children: _complaints.map((c) => ListTile(
                contentPadding: EdgeInsets.zero,
                title: Text('${c['customerName'] ?? 'Customer'} — ${c['category'] ?? ''}', style: const TextStyle(fontWeight: FontWeight.w700)),
                subtitle: Text('${c['trackingNumber'] ?? ''} • ${c['description'] ?? ''}'),
                trailing: _statusBadge((c['status'] ?? 'OPEN').toString()),
              )).toList(),
            ),
    );
  }

  Widget _buildNotificationsView() {
    final List<dynamic> alerts = (_dashboard['alerts'] as List?) ?? const <dynamic>[];
    return _sectionCard(
      title: 'Operational Alerts & Notifications (${alerts.length})',
      subtitle: 'Real-time dispatch, payment, and failed-delivery alerts',
      child: alerts.isEmpty
          ? const Padding(padding: EdgeInsets.all(20), child: Text('All operations look healthy — no active alerts.', style: TextStyle(color: _muted)))
          : Column(
              children: alerts.map((a) {
                final m = Map<String, dynamic>.from(a as Map);
                return ListTile(
                  contentPadding: EdgeInsets.zero,
                  leading: Icon(Icons.notifications_active_rounded, color: m['severity'] == 'HIGH' ? Colors.red.shade700 : const Color(0xFFD97706)),
                  title: Text((m['message'] ?? '').toString(), style: const TextStyle(fontWeight: FontWeight.w600)),
                  trailing: _statusBadge((m['severity'] ?? 'INFO').toString()),
                );
              }).toList(),
            ),
    );
  }

  Widget _buildPrinterSettingsView() {
    final nameCtrl = TextEditingController(text: _printerName);
    return _sectionCard(
      title: 'Receipt Printer Settings',
      subtitle: 'Configure 58mm / 80mm thermal printers or A4 office printing',
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Wrap(
            spacing: 12,
            runSpacing: 10,
            children: <Widget>[
              SizedBox(
                width: 240,
                child: DropdownButtonFormField<String>(
                  // ignore: deprecated_member_use
                  value: _printerType,
                  decoration: const InputDecoration(labelText: 'Printer Type', border: OutlineInputBorder()),
                  items: const <String>['THERMAL_BLUETOOTH', 'THERMAL_USB', 'WIFI_PRINTER', 'A4_OFFICE']
                      .map((s) => DropdownMenuItem<String>(value: s, child: Text(s.replaceAll('_', ' '))))
                      .toList(),
                  onChanged: (v) => setState(() => _printerType = v ?? _printerType),
                ),
              ),
              SizedBox(
                width: 220,
                child: DropdownButtonFormField<String>(
                  // ignore: deprecated_member_use
                  value: _paperSize,
                  decoration: const InputDecoration(labelText: 'Paper Format', border: OutlineInputBorder()),
                  items: const <String>['58mm', '80mm', 'a4']
                      .map((s) => DropdownMenuItem<String>(value: s, child: Text(s.toUpperCase())))
                      .toList(),
                  onChanged: (v) => setState(() => _paperSize = v ?? _paperSize),
                ),
              ),
              SizedBox(
                width: 240,
                child: TextField(
                  controller: nameCtrl,
                  decoration: const InputDecoration(labelText: 'Default Printer Name', border: OutlineInputBorder()),
                  onChanged: (v) => _printerName = v,
                ),
              ),
            ],
          ),
          const SizedBox(height: 14),
          FilledButton(
            style: FilledButton.styleFrom(backgroundColor: _brandGreen),
            onPressed: _savePrinterPrefs,
            child: const Text('Save Printer Settings'),
          ),
        ],
      ),
    );
  }

  Widget _buildBranchProfileView() {
    final off = Map<String, dynamic>.from((_dashboard['assignedOffice'] as Map?) ?? const {});
    final mgr = Map<String, dynamic>.from((_dashboard['managerProfile'] as Map?) ?? const {});
    final terr = Map<String, dynamic>.from((_dashboard['territory'] as Map?) ?? const {});
    return _sectionCard(
      title: _activeModule == 'Service Areas' ? 'Assigned Service & Coverage Areas' : 'Delivery Office Profile',
      subtitle: 'Verified office identity and Head Office territory assignment',
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text('Office Name: ${off['name'] ?? 'ServicePay Delivery Office'}', style: const TextStyle(fontWeight: FontWeight.w700)),
          const SizedBox(height: 6),
          Text('Office ID / Code: ${off['officeCode'] ?? off['code'] ?? '—'}'),
          Text('Delivery Manager: ${mgr['fullName'] ?? mgr['name'] ?? '—'} (${mgr['email'] ?? ''})'),
          Text('Address: ${off['address'] ?? '—'}, ${off['lga'] ?? ''}, ${off['state'] ?? ''}'),
          Text('Assigned Coverage States: ${((terr['states'] as List?) ?? const []).join(', ')}'),
          Text('Operational Status: ${off['status'] ?? 'ACTIVE'}'),
        ],
      ),
    );
  }

  Widget _buildBody(double width) {
    final bool isMobile = width < 760;
    if (_loading) {
      return const Padding(
        padding: EdgeInsets.symmetric(vertical: 80),
        child: Center(child: CircularProgressIndicator(color: _brandGreen)),
      );
    }
    if (_error.isNotEmpty) {
      return Column(
        children: <Widget>[
          Container(
            padding: const EdgeInsets.all(14),
            decoration: BoxDecoration(color: const Color(0xFFFEE2E2), borderRadius: BorderRadius.circular(10)),
            child: Text(_error, style: const TextStyle(color: Color(0xFF991B1B))),
          ),
          const SizedBox(height: 10),
          FilledButton(onPressed: _loadAll, child: const Text('Retry')),
        ],
      );
    }

    switch (_activeModule) {
      case 'Dashboard':
      case 'Financial Reports':
      case 'Delivery Revenue':
      case 'Rider Earnings':
        return _buildDashboardView(width);
      case 'New Delivery':
        return _buildNewDeliveryView();
      case 'All Deliveries':
      case 'Online Deliveries':
      case 'Offline Deliveries':
      case 'Assigned Deliveries':
      case 'Interstate Deliveries':
      case 'Collections':
      case 'Outstanding Payments':
        return _sectionCard(
          title: '$_activeModule ($_orderTotal)',
          subtitle: 'Office-isolated delivery records with live search, filters, and pagination',
          trailing: FilledButton.icon(
            style: FilledButton.styleFrom(backgroundColor: _brandGreen),
            onPressed: () => _selectModule('New Delivery'),
            icon: const Icon(Icons.add_rounded, size: 16),
            label: const Text('New Delivery'),
          ),
          child: _buildOrdersTableWidget(isMobile, false),
        );
      case 'Receipts':
        return _sectionCard(
          title: 'Printable Delivery Receipts ($_orderTotal)',
          subtitle: 'Default format: ${_paperSize.toUpperCase()} • Print HTML, download PDF, or share tracking link',
          trailing: OutlinedButton(
            onPressed: () => _selectModule('Printer Settings'),
            child: const Text('Printer Settings'),
          ),
          child: _buildOrdersTableWidget(isMobile, true),
        );
      case 'Live Tracking':
        return _buildLiveTrackingView();
      case 'My Riders':
        return _buildRidersView(false);
      case 'Rider Performance':
        return _buildRidersView(true);
      case 'Branch Employees':
        return _buildEmployeesView();
      case 'Branch Profile':
      case 'Service Areas':
        return _buildBranchProfileView();
      case 'Customers':
        return _buildCustomersView();
      case 'Delivery Pricing':
        return _buildPricingView();
      case 'Expenses':
        return _buildExpensesView();
      case 'Printer Settings':
      case 'Settings':
        return _buildPrinterSettingsView();
      case 'Complaints':
        return _buildComplaintsView();
      case 'Notifications':
        return _buildNotificationsView();
      case 'Support':
        return _buildSupportView();
      default:
        return _buildDashboardView(width);
    }
  }

  @override
  Widget build(BuildContext context) {
    return LayoutBuilder(
      builder: (context, constraints) {
        final double width = constraints.maxWidth;
        final bool isMobile = width < 960;
        final int bnIdx = _activeModule == 'Dashboard'
            ? 0
            : (<String>['All Deliveries', 'Online Deliveries', 'Offline Deliveries', 'Assigned Deliveries', 'Interstate Deliveries'].contains(_activeModule)
                ? 1
                : (_activeModule == 'New Delivery'
                    ? 2
                    : (_activeModule == 'My Riders' || _activeModule == 'Rider Performance' ? 3 : 4)));

        return Scaffold(
          key: _scaffoldKey,
          backgroundColor: _pageBg,
          drawer: isMobile ? Drawer(child: _buildSidebar(isDrawer: true)) : null,
          bottomNavigationBar: isMobile
              ? BottomNavigationBar(
                  currentIndex: bnIdx,
                  type: BottomNavigationBarType.fixed,
                  selectedItemColor: _brandGreen,
                  unselectedItemColor: _muted,
                  onTap: (i) {
                    if (i == 0) _selectModule('Dashboard');
                    if (i == 1) _selectModule('All Deliveries');
                    if (i == 2) _selectModule('New Delivery');
                    if (i == 3) _selectModule('My Riders');
                    if (i == 4) _scaffoldKey.currentState?.openDrawer();
                  },
                  items: const <BottomNavigationBarItem>[
                    BottomNavigationBarItem(icon: Icon(Icons.dashboard_rounded), label: 'Home'),
                    BottomNavigationBarItem(icon: Icon(Icons.inventory_2_outlined), label: 'Deliveries'),
                    BottomNavigationBarItem(icon: Icon(Icons.add_circle_outline_rounded), label: 'New'),
                    BottomNavigationBarItem(icon: Icon(Icons.two_wheeler_rounded), label: 'Riders'),
                    BottomNavigationBarItem(icon: Icon(Icons.menu_rounded), label: 'More'),
                  ],
                )
              : null,
          body: SafeArea(
            child: Row(
              children: <Widget>[
                if (!isMobile) _buildSidebar(isDrawer: false),
                Expanded(
                  child: Column(
                    children: <Widget>[
                      _buildHeader(isMobile),
                      Expanded(
                        child: SingleChildScrollView(
                          padding: EdgeInsets.all(isMobile ? 12 : 20),
                          child: _buildBody(width),
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }
}
