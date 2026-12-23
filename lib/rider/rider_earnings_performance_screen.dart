import 'package:flutter/material.dart';

import '../servicepay_theme.dart';
import 'rider_operations_api.dart';
import 'rider_withdrawal_screen.dart';

class RiderEarningsPerformanceScreen extends StatefulWidget {
  const RiderEarningsPerformanceScreen({super.key, this.initialFocus = 'earnings'});

  final String initialFocus;

  @override
  State<RiderEarningsPerformanceScreen> createState() => _RiderEarningsPerformanceScreenState();
}

class _RiderEarningsPerformanceScreenState extends State<RiderEarningsPerformanceScreen> {
  String _period = 'monthly';
  DateTime? _customStart;
  DateTime? _customEnd;
  bool _loading = true;
  String? _error;
  Map<String, dynamic> _data = <String, dynamic>{};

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
      final res = await RiderOperationsApi.getEarningsReport(
        period: _period,
        startDate: _customStart,
        endDate: _customEnd,
      );
      if (!mounted) return;
      setState(() => _data = res);
    } catch (e) {
      if (!mounted) return;
      setState(() => _error = RiderOperationsApi.friendlyError(e));
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _pickCustomRange() async {
    final now = DateTime.now();
    final range = await showDateRangePicker(
      context: context,
      firstDate: DateTime(now.year - 2),
      lastDate: now,
    );
    if (range == null) return;
    setState(() {
      _period = 'custom';
      _customStart = range.start;
      _customEnd = range.end;
    });
    _load();
  }

  String _money(num v) => '₦${v.toDouble().toStringAsFixed(2)}';

  @override
  Widget build(BuildContext context) {
    final metrics = _data['metrics'] is Map
        ? Map<String, dynamic>.from(_data['metrics'] as Map)
        : <String, dynamic>{};
    final wallet = _data['wallet'] is Map
        ? Map<String, dynamic>.from(_data['wallet'] as Map)
        : <String, dynamic>{};
    final chart = _data['chart'] is List
        ? (_data['chart'] as List).whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList()
        : <Map<String, dynamic>>[];
    final history = _data['history'] is List
        ? (_data['history'] as List).whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList()
        : <Map<String, dynamic>>[];
    final withdrawals = _data['withdrawals'] is List
        ? (_data['withdrawals'] as List).whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList()
        : <Map<String, dynamic>>[];
    final bool paused = _data['commissionPaused'] == true;
    final bool financialLoaded = wallet['financialDataLoaded'] == true;

    return Scaffold(
      appBar: AppBar(
        title: Text(widget.initialFocus == 'performance' ? 'Performance Reports' : 'Rider Earnings & Performance'),
        backgroundColor: ServicePayColors.brand,
        foregroundColor: Colors.white,
        actions: <Widget>[
          IconButton(
            tooltip: 'Withdrawals',
            icon: const Icon(Icons.account_balance_wallet_outlined),
            onPressed: () => Navigator.of(context).push(
              MaterialPageRoute<void>(builder: (_) => const RiderWithdrawalScreen()),
            ),
          ),
        ],
      ),
      body: RefreshIndicator(
        onRefresh: _load,
        child: ListView(
          padding: const EdgeInsets.all(16),
          children: <Widget>[
            Wrap(
              spacing: 8,
              runSpacing: 6,
              children: <Widget>[
                for (final p in const <List<String>>[
                  ['daily', 'Daily'],
                  ['weekly', 'Weekly'],
                  ['monthly', 'Monthly'],
                  ['yearly', 'Yearly'],
                ])
                  ChoiceChip(
                    label: Text(p[1]),
                    selected: _period == p[0],
                    onSelected: (_) {
                      setState(() {
                        _period = p[0];
                        _customStart = null;
                        _customEnd = null;
                      });
                      _load();
                    },
                  ),
                ActionChip(
                  avatar: const Icon(Icons.date_range_rounded, size: 16),
                  label: Text(_period == 'custom' ? 'Custom ✓' : 'Custom Range'),
                  onPressed: _pickCustomRange,
                ),
              ],
            ),
            const SizedBox(height: 12),
            if (paused)
              Container(
                padding: const EdgeInsets.all(12),
                margin: const EdgeInsets.only(bottom: 12),
                decoration: BoxDecoration(
                  color: const Color(0xFFFFF7ED),
                  borderRadius: BorderRadius.circular(10),
                  border: Border.all(color: const Color(0xFFFDBA74)),
                ),
                child: const Text(
                  'Commission distribution is currently paused by Head Office policy. Historical earned and settled figures remain displayed truthfully below.',
                  style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: Color(0xFF9A3412)),
                ),
              ),
            if (_loading)
              const Padding(
                padding: EdgeInsets.all(32),
                child: Center(child: CircularProgressIndicator(color: ServicePayColors.brand)),
              )
            else if (_error != null)
              Card(
                color: Colors.red.shade50,
                child: Padding(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                    children: <Widget>[
                      Text(_error!, style: TextStyle(color: Colors.red.shade900)),
                      const SizedBox(height: 8),
                      FilledButton.icon(onPressed: _load, icon: const Icon(Icons.refresh), label: const Text('Retry')),
                    ],
                  ),
                ),
              )
            else ...<Widget>[
              if (financialLoaded) ...<Widget>[
                Container(
                  width: double.infinity,
                  padding: const EdgeInsets.all(16),
                  decoration: BoxDecoration(
                    gradient: const LinearGradient(
                      colors: <Color>[Color(0xFF073B2A), Color(0xFF159447)],
                      begin: Alignment.topLeft,
                      end: Alignment.bottomRight,
                    ),
                    borderRadius: BorderRadius.circular(18),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      const Text('Available Balance',
                          style: TextStyle(color: Color(0xFFD8F3DC), fontSize: 12, fontWeight: FontWeight.w600)),
                      const SizedBox(height: 4),
                      Text(
                        _money((wallet['availableBalance'] as num?) ?? 0),
                        style: const TextStyle(color: Colors.white, fontSize: 28, fontWeight: FontWeight.w900),
                      ),
                      const SizedBox(height: 12),
                      Wrap(
                        spacing: 14,
                        runSpacing: 8,
                        children: <Widget>[
                          _walletMini('Pending Earnings', _money((wallet['pendingEarnings'] as num?) ?? 0)),
                          _walletMini('Total Earnings', _money((wallet['totalEarnings'] as num?) ?? 0)),
                          _walletMini('Total Withdrawn', _money((wallet['totalWithdrawn'] as num?) ?? 0)),
                          _walletMini('Pending Withdrawals', _money((wallet['pendingWithdrawals'] as num?) ?? 0)),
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
                          onPressed: () async {
                            await Navigator.of(context).push(
                              MaterialPageRoute<void>(builder: (_) => const RiderWithdrawalScreen()),
                            );
                            if (mounted) _load();
                          },
                          icon: const Icon(Icons.account_balance_wallet_rounded, size: 19),
                          label: const Text('Withdraw Earnings', style: TextStyle(fontWeight: FontWeight.w900, fontSize: 14.5)),
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 16),
              ],
              GridView.count(
                shrinkWrap: true,
                physics: const NeverScrollableScrollPhysics(),
                crossAxisCount: 2,
                mainAxisSpacing: 10,
                crossAxisSpacing: 10,
                childAspectRatio: 1.55,
                children: <Widget>[
                  _kpi('Completed Deliveries', '${metrics['completedDeliveries'] ?? 0}', Icons.check_circle_outline, ServicePayColors.brand),
                  _kpi('Delivery Success Rate', '${metrics['deliverySuccessRate'] ?? 0}%', Icons.trending_up_rounded, const Color(0xFF047857)),
                  _kpi('Attributable Revenue', _money((metrics['totalAttributableRevenue'] as num?) ?? 0), Icons.receipt_long_outlined, const Color(0xFF1D4ED8)),
                  _kpi('Rider Earnings', _money((metrics['riderEarnings'] as num?) ?? 0), Icons.account_balance_wallet_outlined, const Color(0xFF0B6E4F)),
                  _kpi('Paid Earnings', _money((metrics['paidEarnings'] as num?) ?? 0), Icons.verified_outlined, const Color(0xFF15803D)),
                  _kpi('Outstanding Earnings', _money((metrics['outstandingEarnings'] as num?) ?? 0), Icons.schedule_rounded, const Color(0xFFB45309)),
                ],
              ),
              const SizedBox(height: 18),
              const Text('Performance Chart', style: TextStyle(fontSize: 16, fontWeight: FontWeight.w800, color: Color(0xFF073B2A))),
              const SizedBox(height: 8),
              _buildBarChart(chart),
              const SizedBox(height: 18),
              const Text('Earnings History', style: TextStyle(fontSize: 16, fontWeight: FontWeight.w800, color: Color(0xFF073B2A))),
              const SizedBox(height: 8),
              if (history.isEmpty)
                const Card(
                  child: Padding(
                    padding: EdgeInsets.all(18),
                    child: Text('No completed deliveries recorded in this period yet.', style: TextStyle(color: Colors.black54)),
                  ),
                )
              else
                ...history.map((h) => Card(
                      margin: const EdgeInsets.only(bottom: 8),
                      child: ListTile(
                        leading: const CircleAvatar(
                          backgroundColor: Color(0xFFEAF7F0),
                          child: Icon(Icons.local_shipping_outlined, color: ServicePayColors.brand, size: 20),
                        ),
                        title: Text(h['trackingNumber']?.toString() ?? '-', style: const TextStyle(fontWeight: FontWeight.w700)),
                        subtitle: Text('Fee: ${_money((h['deliveryFee'] as num?) ?? 0)} • ${h['commissionStatus'] ?? 'PENDING'}'),
                        trailing: Text(
                          _money((h['commissionAmount'] as num?) ?? 0),
                          style: const TextStyle(fontWeight: FontWeight.w800, color: ServicePayColors.brand),
                        ),
                      ),
                    )),
              const SizedBox(height: 18),
              Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: <Widget>[
                  const Text('Withdrawal History', style: TextStyle(fontSize: 16, fontWeight: FontWeight.w800, color: Color(0xFF073B2A))),
                  TextButton(
                    onPressed: () async {
                      await Navigator.of(context).push(
                        MaterialPageRoute<void>(builder: (_) => const RiderWithdrawalScreen()),
                      );
                      if (mounted) _load();
                    },
                    child: const Text('Withdraw / Manage'),
                  ),
                ],
              ),
              const SizedBox(height: 8),
              if (withdrawals.isEmpty)
                const Card(
                  child: Padding(
                    padding: EdgeInsets.all(18),
                    child: Text('No withdrawal requests yet.', style: TextStyle(color: Colors.black54)),
                  ),
                )
              else
                ...withdrawals.map((w) {
                  final st = (w['displayStatus'] ?? w['status'] ?? 'PENDING').toString().toUpperCase();
                  final Color stColor = st == 'SUCCESSFUL' || st == 'PAID'
                      ? const Color(0xFF15803D)
                      : st == 'REJECTED' || st == 'FAILED'
                          ? const Color(0xFFB91C1C)
                          : const Color(0xFFB45309);
                  return Card(
                    margin: const EdgeInsets.only(bottom: 8),
                    child: ListTile(
                      leading: CircleAvatar(
                        backgroundColor: stColor.withValues(alpha: 0.12),
                        child: Icon(Icons.account_balance_outlined, color: stColor, size: 20),
                      ),
                      title: Text(_money((w['amount'] as num?) ?? 0), style: const TextStyle(fontWeight: FontWeight.w800)),
                      subtitle: Text('${w['bankName'] ?? ''} • ${w['accountNumber'] ?? ''}\nRef: ${w['reference'] ?? '-'}'),
                      isThreeLine: true,
                      trailing: Chip(
                        label: Text(st, style: TextStyle(color: stColor, fontSize: 10.5, fontWeight: FontWeight.w800)),
                        backgroundColor: stColor.withValues(alpha: 0.12),
                        side: BorderSide.none,
                      ),
                    ),
                  );
                }),
            ],
          ],
        ),
      ),
    );
  }

  Widget _walletMini(String label, String value) => Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Text(label, style: const TextStyle(color: Color(0xFFB7E4C7), fontSize: 10.5, fontWeight: FontWeight.w600)),
          Text(value, style: const TextStyle(color: Colors.white, fontSize: 12.5, fontWeight: FontWeight.w800)),
        ],
      );

  Widget _kpi(String label, String value, IconData icon, Color color) => Container(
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
            Icon(icon, color: color, size: 20),
            Text(value, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 17, fontWeight: FontWeight.w900, color: color)),
            Text(label, maxLines: 1, overflow: TextOverflow.ellipsis, style: const TextStyle(fontSize: 11.5, color: Colors.black54, fontWeight: FontWeight.w600)),
          ],
        ),
      );

  Widget _buildBarChart(List<Map<String, dynamic>> chart) {
    if (chart.isEmpty) {
      return const Card(
        child: Padding(
          padding: EdgeInsets.all(18),
          child: Text('No chart data available for this period yet.', style: TextStyle(color: Colors.black54)),
        ),
      );
    }
    final int maxCompleted = chart
        .map((c) => (c['completed'] as num?)?.toInt() ?? 0)
        .fold<int>(1, (a, b) => b > a ? b : a);
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: SizedBox(
          height: 150,
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: chart.take(12).map((c) {
              final int count = (c['completed'] as num?)?.toInt() ?? 0;
              final double frac = maxCompleted > 0 ? (count / maxCompleted) : 0;
              final String lbl = (c['label']?.toString() ?? '').split('-').last;
              return Expanded(
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 3),
                  child: Column(
                    mainAxisAlignment: MainAxisAlignment.end,
                    children: <Widget>[
                      Text('$count', style: const TextStyle(fontSize: 10, fontWeight: FontWeight.w700)),
                      const SizedBox(height: 4),
                      Container(
                        height: 92 * frac + 6,
                        decoration: BoxDecoration(
                          color: ServicePayColors.brand,
                          borderRadius: BorderRadius.circular(6),
                        ),
                      ),
                      const SizedBox(height: 4),
                      Text(lbl, style: const TextStyle(fontSize: 10, color: Colors.black54)),
                    ],
                  ),
                ),
              );
            }).toList(),
          ),
        ),
      ),
    );
  }
}
