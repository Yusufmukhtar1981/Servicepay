import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:http/http.dart' as http;

import '../servicepay_theme.dart';
import 'marketplace_checkout_options.dart';
import 'marketplace_product_details_screen.dart';

Future<Map<String, dynamic>> _getJson(Uri uri, http.Client? client) async {
  final res = await (client?.get ?? http.get)(uri, headers: {'Accept': 'application/json'}).timeout(const Duration(seconds: 30));
  dynamic body;
  try {
    body = jsonDecode(res.body);
  } catch (_) {}
  if (res.statusCode >= 300 || body is! Map || body['success'] != true) {
    throw Exception(body is Map && body['message'] != null ? '${body['message']}' : 'Shops are unavailable right now.');
  }
  return Map<String, dynamic>.from(body);
}

List<Map<String, dynamic>> _list(dynamic v) =>
    v is List ? v.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList() : [];

Widget _logo(Map<String, dynamic> shop, double size) {
  final url = '${shop['logoUrl'] ?? ''}';
  final name = '${shop['storeName'] ?? shop['businessName'] ?? 'S'}';
  final fallback = Container(
    width: size,
    height: size,
    alignment: Alignment.center,
    decoration: BoxDecoration(color: ServicePayColors.brandSoft, borderRadius: BorderRadius.circular(14)),
    child: Text(name.isEmpty ? 'S' : name[0].toUpperCase(),
        style: TextStyle(fontWeight: FontWeight.w900, fontSize: size / 2.4, color: ServicePayColors.accent)),
  );
  if (!url.startsWith('http')) return fallback;
  return ClipRRect(
    borderRadius: BorderRadius.circular(14),
    child: Image.network(url, width: size, height: size, fit: BoxFit.cover, errorBuilder: (_, __, ___) => fallback),
  );
}

class MarketplaceShopsScreen extends StatefulWidget {
  const MarketplaceShopsScreen({super.key, this.client});
  final http.Client? client;
  @override
  State<MarketplaceShopsScreen> createState() => _ShopsState();
}

class _ShopsState extends State<MarketplaceShopsScreen> {
  final q = TextEditingController();
  final stateCtl = TextEditingController();
  List<Map<String, dynamic>> shops = [];
  int page = 1;
  int pages = 1;
  bool loading = true;
  String? error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    q.dispose();
    stateCtl.dispose();
    super.dispose();
  }

  Future<void> _load([int p = 1]) async {
    setState(() {
      loading = true;
      error = null;
    });
    try {
      final body = await _getJson(Uri.parse('$marketplaceApiBaseUrl/marketplace/shops').replace(queryParameters: {
        if (q.text.trim().isNotEmpty) 'q': q.text.trim(),
        if (stateCtl.text.trim().isNotEmpty) 'state': stateCtl.text.trim(),
        'page': '$p',
        'limit': '20',
      }), widget.client);
      final pg = body['pagination'] is Map ? body['pagination'] as Map : const {};
      if (mounted) setState(() {
        shops = _list(body['shops']);
        page = int.tryParse('${pg['page'] ?? p}') ?? p;
        pages = int.tryParse('${pg['pages'] ?? 1}') ?? 1;
      });
    } catch (e) {
      if (mounted) setState(() => error = e.toString().replaceFirst('Exception: ', ''));
    } finally {
      if (mounted) setState(() => loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: ServicePayColors.canvas,
      appBar: AppBar(
          title: const Text('Browse Shops'),
          backgroundColor: ServicePayColors.canvas,
          foregroundColor: ServicePayColors.accent,
          elevation: 0),
      body: Column(children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
          child: Row(children: [
            Expanded(
              flex: 3,
              child: TextField(
                controller: q,
                onSubmitted: (_) => _load(),
                decoration: const InputDecoration(hintText: 'Search shops', prefixIcon: Icon(Icons.search_rounded)),
              ),
            ),
            const SizedBox(width: 10),
            Expanded(
              flex: 2,
              child: TextField(
                controller: stateCtl,
                onSubmitted: (_) => _load(),
                decoration: const InputDecoration(hintText: 'State'),
              ),
            ),
          ]),
        ),
        Expanded(
          child: loading
              ? const Center(child: CircularProgressIndicator())
              : error != null
                  ? Center(
                      child: Column(mainAxisSize: MainAxisSize.min, children: [
                        Text(error!),
                        TextButton(onPressed: _load, child: const Text('Retry')),
                      ]),
                    )
                  : shops.isEmpty
                      ? const Center(child: Text('No shops found.'))
                      : ListView.separated(
                          padding: const EdgeInsets.all(16),
                          itemCount: shops.length,
                          separatorBuilder: (_, __) => const SizedBox(height: 10),
                          itemBuilder: (_, i) {
                            final s = shops[i];
                            return Material(
                              color: ServicePayColors.surface,
                              borderRadius: BorderRadius.circular(18),
                              child: ListTile(
                                contentPadding: const EdgeInsets.all(12),
                                leading: _logo(s, 48),
                                title: Text('${s['storeName'] ?? s['businessName'] ?? 'Shop'}',
                                    style: const TextStyle(fontWeight: FontWeight.w800)),
                                subtitle: Text(
                                  [
                                    if ('${s['description'] ?? ''}'.trim().isNotEmpty) '${s['description']}',
                                    [s['lga'], s['state']].where((e) => e != null && '$e'.isNotEmpty).join(', '),
                                  ].where((e) => e.isNotEmpty).join('\n'),
                                  maxLines: 3,
                                  overflow: TextOverflow.ellipsis,
                                ),
                                trailing: const Icon(Icons.chevron_right_rounded),
                                onTap: () => Navigator.of(context).push(MaterialPageRoute(
                                    builder: (_) => MarketplaceShopDetailScreen(shopId: '${s['_id']}', preview: s, client: widget.client))),
                              ),
                            );
                          },
                        ),
        ),
        if (pages > 1)
          Row(mainAxisAlignment: MainAxisAlignment.center, children: [
            IconButton(onPressed: page > 1 ? () => _load(page - 1) : null, icon: const Icon(Icons.chevron_left_rounded)),
            Text('Page $page of $pages'),
            IconButton(onPressed: page < pages ? () => _load(page + 1) : null, icon: const Icon(Icons.chevron_right_rounded)),
          ]),
      ]),
    );
  }
}

class MarketplaceShopDetailScreen extends StatefulWidget {
  const MarketplaceShopDetailScreen({super.key, required this.shopId, this.preview = const {}, this.client});
  final http.Client? client;
  final String shopId;
  final Map<String, dynamic> preview;
  @override
  State<MarketplaceShopDetailScreen> createState() => _ShopDetailState();
}

class _ShopDetailState extends State<MarketplaceShopDetailScreen> {
  Map<String, dynamic>? shop;
  List<Map<String, dynamic>> products = [];
  bool loading = true;
  String? error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    setState(() {
      loading = true;
      error = null;
    });
    try {
      final body = await _getJson(Uri.parse('$marketplaceApiBaseUrl/marketplace/shops/${widget.shopId}'), widget.client);
      if (mounted) setState(() {
        shop = body['shop'] is Map ? Map<String, dynamic>.from(body['shop']) : widget.preview;
        products = _list(body['products']);
      });
    } catch (e) {
      if (mounted) setState(() => error = e.toString().replaceFirst('Exception: ', ''));
    } finally {
      if (mounted) setState(() => loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = shop ?? widget.preview;
    return Scaffold(
      backgroundColor: ServicePayColors.canvas,
      appBar: AppBar(
          title: Text('${s['storeName'] ?? s['businessName'] ?? 'Shop'}'),
          backgroundColor: ServicePayColors.canvas,
          foregroundColor: ServicePayColors.accent,
          elevation: 0),
      body: loading
          ? const Center(child: CircularProgressIndicator())
          : error != null
              ? Center(
                  child: Column(mainAxisSize: MainAxisSize.min, children: [
                    Text(error!),
                    TextButton(onPressed: _load, child: const Text('Retry')),
                  ]),
                )
              : ListView(padding: const EdgeInsets.all(16), children: [
                  Row(children: [
                    _logo(s, 64),
                    const SizedBox(width: 14),
                    Expanded(
                      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                        Text('${s['storeName'] ?? s['businessName'] ?? 'Shop'}',
                            style: const TextStyle(fontWeight: FontWeight.w900, fontSize: 19)),
                        if ('${s['description'] ?? ''}'.trim().isNotEmpty) Text('${s['description']}'),
                      ]),
                    ),
                  ]),
                  const SizedBox(height: 18),
                  if (products.isEmpty) const Text('This shop has no available products right now.'),
                  for (final p in products)
                    Card(
                      elevation: 0,
                      color: ServicePayColors.surface,
                      child: ListTile(
                        title: Text('${p['title'] ?? p['name'] ?? 'Product'}',
                            style: const TextStyle(fontWeight: FontWeight.w700)),
                        subtitle: Text('\u20A6${(double.tryParse('${p['price'] ?? 0}') ?? 0).toStringAsFixed(2)}'),
                        trailing: const Icon(Icons.chevron_right_rounded),
                        onTap: () => Navigator.of(context).push(MaterialPageRoute(
                            builder: (_) => MarketplaceProductDetailsScreen(product: p))),
                      ),
                    ),
                ]),
    );
  }
}
