import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:http/http.dart' as http;

import '../services/session_store.dart';
import '../servicepay_theme.dart';
import 'marketplace_checkout_options.dart';
import 'marketplace_seller_report.dart';

class MarketplaceSellerReportsScreen extends StatefulWidget {
  const MarketplaceSellerReportsScreen({super.key});

  @override
  State<MarketplaceSellerReportsScreen> createState() => _SellerReportsState();
}

class _SellerReportsState extends State<MarketplaceSellerReportsScreen> {
  static const pageSize = 30;
  DateTimeRange? range;
  MarketplaceSellerReport? report;
  String? error;
  bool loading = true;
  int shown = pageSize;

  @override
  void initState() {
    super.initState();
    _load();
  }

  String _day(DateTime d) => d.toIso8601String().substring(0, 10);

  Future<void> _load() async {
    setState(() {
      loading = true;
      error = null;
    });
    try {
      final token = await SessionStore.readToken();
      final uri = Uri.parse('$marketplaceApiBaseUrl/marketplace/seller/reports').replace(
          queryParameters: range == null ? null : {'from': _day(range!.start), 'to': _day(range!.end)});
      final res = await http.get(uri, headers: {
        'Accept': 'application/json',
        if (token != null && token.isNotEmpty) 'Authorization': 'Bearer $token',
      }).timeout(const Duration(seconds: 30));
      dynamic body;
      try {
        body = jsonDecode(res.body);
      } catch (_) {}
      final parsed = res.statusCode < 300 ? MarketplaceSellerReport.fromResponse(body) : null;
      if (parsed == null) {
        throw Exception(body is Map && body['message'] != null ? '${body['message']}' : 'Reports are unavailable right now.');
      }
      if (mounted) setState(() {
        report = parsed;
        shown = pageSize;
      });
    } catch (e) {
      if (mounted) setState(() => error = e.toString().replaceFirst('Exception: ', ''));
    } finally {
      if (mounted) setState(() => loading = false);
    }
  }

  String _money(double? v) => v == null ? 'Unavailable' : '\u20A6${v.toStringAsFixed(2)}';
  String _count(double? v) => v == null ? 'Unavailable' : v.toInt().toString();

  Widget _tile(String label, String value, {String? note, bool strong = false}) => Container(
        width: 165,
        padding: const EdgeInsets.all(14),
        decoration: BoxDecoration(
          color: strong ? ServicePayColors.brand : ServicePayColors.surface,
          borderRadius: BorderRadius.circular(16),
          border: Border.all(color: ServicePayColors.border),
        ),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text(label, style: TextStyle(fontSize: 12, color: strong ? Colors.white70 : ServicePayColors.muted)),
          const SizedBox(height: 6),
          Text(value, style: TextStyle(fontWeight: FontWeight.w800, fontSize: 17, color: strong ? Colors.white : null)),
          if (note != null) ...[
            const SizedBox(height: 4),
            Text(note, style: TextStyle(fontSize: 11, color: strong ? Colors.white70 : ServicePayColors.muted)),
          ],
        ]),
      );

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: ServicePayColors.canvas,
      appBar: AppBar(
        title: const Text('Store Reports'),
        backgroundColor: ServicePayColors.canvas,
        foregroundColor: ServicePayColors.accent,
        elevation: 0,
        actions: [IconButton(tooltip: 'Refresh', onPressed: loading ? null : _load, icon: const Icon(Icons.refresh_rounded))],
      ),
      body: loading
          ? const Center(child: CircularProgressIndicator())
          : error != null
              ? Center(
                  child: Padding(
                    padding: const EdgeInsets.all(28),
                    child: Column(mainAxisSize: MainAxisSize.min, children: [
                      Text(error!, textAlign: TextAlign.center),
                      const SizedBox(height: 12),
                      FilledButton(onPressed: _load, child: const Text('Retry')),
                    ]),
                  ),
                )
              : _body(report!),
    );
  }

  Widget _body(MarketplaceSellerReport r) {
    final s = r.summary;
    final entries = r.settlements.take(shown).toList();
    return RefreshIndicator(
      onRefresh: _load,
      child: ListView(padding: const EdgeInsets.all(16), children: [
        Row(children: [
          OutlinedButton.icon(
            icon: const Icon(Icons.date_range_rounded, size: 18),
            label: Text(range == null ? 'All time' : '${_day(range!.start)} to ${_day(range!.end)}'),
            onPressed: () async {
              final picked = await showDateRangePicker(
                  context: context, firstDate: DateTime(2023), lastDate: DateTime.now(), initialDateRange: range);
              if (picked != null) {
                setState(() => range = picked);
                _load();
              }
            },
          ),
          if (range != null)
            IconButton(
                tooltip: 'Clear dates',
                onPressed: () {
                  setState(() => range = null);
                  _load();
                },
                icon: const Icon(Icons.close_rounded)),
        ]),
        const SizedBox(height: 14),
        Wrap(spacing: 10, runSpacing: 10, children: [
          _tile('Total sales', _money(s['totalSales']), note: 'Paid item value'),
          _tile('Commission', _money(s['commissionAmount']), note: 'Deducted from your sales'),
          _tile('Your net', _money(s['merchantNetAmount']), note: 'Sales minus commission'),
          _tile('Settled earnings', _money(s['settledEarnings']), note: 'Credited to your wallet', strong: true),
          _tile('Held earnings', _money(s['heldEarnings']), note: 'Awaiting buyer confirmation'),
          if (s['deliveryEarnings'] != null)
            _tile('Delivery earnings', _money(s['deliveryEarnings']), note: 'Delivery fees credited; no commission'),
          _tile('Orders', _count(s['totalOrders'])),
          _tile('Completed', _count(s['completedOrders'])),
          _tile('Pending', _count(s['pendingOrders'])),
          _tile('Cancelled', _count(s['cancelledOrders'])),
        ]),
        const SizedBox(height: 18),
        const Text('Wallet settlements', style: TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        const SizedBox(height: 8),
        if (entries.isEmpty)
          const Text('No settlements yet. Earnings settle after the buyer confirms receipt.',
              style: TextStyle(color: ServicePayColors.muted))
        else
          for (final e in entries)
            ListTile(
              contentPadding: EdgeInsets.zero,
              leading: const Icon(Icons.account_balance_wallet_outlined, color: ServicePayColors.accent),
              title: Text('${e['reference'] ?? 'Settlement'}'),
              subtitle: Text([
                if (MarketplaceSellerReport.settlementKind(e) != null) MarketplaceSellerReport.settlementKind(e)!,
                DateTime.tryParse('${e['createdAt']}')?.toLocal().toString().substring(0, 16) ?? '',
              ].where((t) => t.isNotEmpty).join('  -  ')),
              trailing: Text(_money(e['amount'] is num ? (e['amount'] as num).toDouble() : double.tryParse('${e['amount']}')),
                  style: const TextStyle(fontWeight: FontWeight.w800)),
            ),
        if (r.settlements.length > shown)
          TextButton(onPressed: () => setState(() => shown += pageSize), child: const Text('Show more')),
        const SizedBox(height: 18),
        const Text('External payouts', style: TextStyle(fontWeight: FontWeight.w800, fontSize: 16)),
        const SizedBox(height: 8),
        Container(
          padding: const EdgeInsets.all(14),
          decoration: BoxDecoration(
              color: ServicePayColors.surface,
              borderRadius: BorderRadius.circular(14),
              border: Border.all(color: ServicePayColors.border)),
          child: Text(r.payoutMessage, style: const TextStyle(color: ServicePayColors.muted)),
        ),
      ]),
    );
  }
}
