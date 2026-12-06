import 'dart:convert';

import 'package:flutter/material.dart';
import '../servicepay_theme.dart';
import 'package:http/http.dart' as http;

import 'marketplace_seller_screen.dart';
import 'marketplace_my_orders_screen.dart';

import 'marketplace_product_details_screen.dart';
import 'marketplace_cart_screen.dart';
import 'marketplace_cart_store.dart';
import 'marketplace_shops_screen.dart';

class MarketplaceScreen extends StatefulWidget {
  const MarketplaceScreen({super.key, this.initialQuery = '', this.initialQuantity = 1});

  /// Optional Magic search and quantity. Search uses the existing catalogue
  /// endpoint; quantity only presets the existing Add to Cart action.
  final String initialQuery;
  final int initialQuantity;

  @override
  State<MarketplaceScreen> createState() => _MarketplaceScreenState();
}

class _MarketplaceScreenState extends State<MarketplaceScreen> {
  static const String baseUrl = 'https://api.servicepay.ng/api';

  bool isLoading = true;
  String errorMessage = '';
  String searchQuery = '';
  late final TextEditingController _searchController =
      TextEditingController(text: widget.initialQuery.trim());

  List<Map<String, dynamic>> products = [];

  @override
  void initState() {
    super.initState();
    searchQuery = widget.initialQuery.trim();
    loadProducts();
  }

  @override
  void dispose() {
    _searchController.dispose();
    super.dispose();
  }

  Future<void> loadProducts() async {
    setState(() {
      isLoading = true;
      errorMessage = '';
    });

    try {
      final uri = Uri.parse(
        '$baseUrl/marketplace?q=${Uri.encodeQueryComponent(searchQuery)}',
      );

      final response = await http.get(uri).timeout(const Duration(seconds: 30));

      final dynamic decoded = jsonDecode(response.body);

      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw Exception(
          decoded is Map ? decoded['message'] : 'Marketplace request failed.',
        );
      }

      final List<dynamic> rawProducts = decoded['products'] ?? [];

      if (!mounted) return;

      setState(() {
        products = rawProducts
            .whereType<Map>()
            .map(
              (item) => Map<String, dynamic>.from(item),
            )
            .toList();

        isLoading = false;
      });
    } catch (error) {
      if (!mounted) return;

      setState(() {
        isLoading = false;
        errorMessage = 'Unable to load Marketplace right now.';
      });
    }
  }

  String money(dynamic value) {
    final number = double.tryParse('$value') ?? 0;

    return '₦${number.toStringAsFixed(0)}';
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      // MARKETPLACE_SELLER_ENTRY_V1
      floatingActionButton: FloatingActionButton.extended(
        onPressed: () {
          Navigator.of(context).push(
            MaterialPageRoute(
              builder: (_) => MarketplaceSellerScreen(),
            ),
          );
        },
        icon: const Icon(Icons.storefront_rounded),
        label: const Text(
          'Sell / My Store',
          style: TextStyle(
            fontWeight: FontWeight.w700,
          ),
        ),
      ),

      backgroundColor: ServicePayColors.canvas,
      appBar: AppBar(
        title: const Text('Marketplace'),
        backgroundColor: ServicePayColors.canvas,
        foregroundColor: ServicePayColors.accent,
        elevation: 0,
        actions: [
          IconButton(
            tooltip: 'Browse shops',
            onPressed: () => Navigator.of(context).push(
              MaterialPageRoute(builder: (_) => const MarketplaceShopsScreen()),
            ),
            icon: const Icon(Icons.storefront_outlined),
          ),
          IconButton(
            tooltip: 'My Orders',
            onPressed: () {
              Navigator.of(context).push(
                MaterialPageRoute(
                  builder: (_) => const MarketplaceMyOrdersScreen(),
                ),
              );
            },
            icon: const Icon(Icons.receipt_long_outlined),
          ),
          ValueListenableBuilder<List<Map<String, dynamic>>>(
            valueListenable: MarketplaceCartStore.items,
            builder: (context, cartItems, _) {
              final int cartCount = cartItems.fold<int>(
                0,
                (sum, item) => sum + ((item['quantity'] as int?) ?? 1),
              );

              return Stack(
                clipBehavior: Clip.none,
                children: [
                  IconButton(
                    tooltip: 'Cart',
                    onPressed: () {
                      Navigator.of(context).push(
                        MaterialPageRoute(
                          builder: (_) => const MarketplaceCartScreen(),
                        ),
                      );
                    },
                    icon: const Icon(
                      Icons.shopping_cart_outlined,
                    ),
                  ),
                  if (cartCount > 0)
                    Positioned(
                      right: 4,
                      top: 4,
                      child: Container(
                        constraints: const BoxConstraints(
                          minWidth: 18,
                          minHeight: 18,
                        ),
                        padding: const EdgeInsets.symmetric(
                          horizontal: 5,
                        ),
                        decoration: BoxDecoration(
                          color: Colors.red,
                          borderRadius: BorderRadius.circular(20),
                        ),
                        alignment: Alignment.center,
                        child: Text(
                          cartCount > 99 ? '99+' : '$cartCount',
                          style: const TextStyle(
                            color: Colors.white,
                            fontSize: 10,
                            fontWeight: FontWeight.w800,
                          ),
                        ),
                      ),
                    ),
                ],
              );
            },
          ),
          IconButton(
            onPressed: loadProducts,
            icon: const Icon(Icons.refresh_rounded),
          ),
        ],
      ),
      body: RefreshIndicator(
        onRefresh: loadProducts,
        child: ListView(
          padding: const EdgeInsets.all(16),
          children: [
            Container(
              padding: const EdgeInsets.all(20),
              decoration: BoxDecoration(
                color: ServicePayColors.brand,
                borderRadius: BorderRadius.circular(24),
              ),
              child: const Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Icon(
                    Icons.storefront_rounded,
                    color: Colors.white,
                    size: 34,
                  ),
                  SizedBox(height: 16),
                  Text(
                    'ServicePay Marketplace',
                    style: TextStyle(
                      color: Colors.white,
                      fontSize: 24,
                      fontWeight: FontWeight.w800,
                    ),
                  ),
                  SizedBox(height: 8),
                  Text(
                    'Discover products and services from trusted ServicePay merchants.',
                    style: TextStyle(
                      color: Colors.white70,
                      height: 1.4,
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(height: 18),
            TextField(
              key: const Key('marketplace-search'),
              controller: _searchController,
              textInputAction: TextInputAction.search,
              onSubmitted: (value) {
                searchQuery = value.trim();
                loadProducts();
              },
              decoration: InputDecoration(
                hintText: 'Search Marketplace',
                prefixIcon: const Icon(Icons.search_rounded),
                filled: true,
                fillColor: ServicePayColors.surface,
                border: OutlineInputBorder(
                  borderRadius: BorderRadius.circular(18),
                  borderSide: BorderSide.none,
                ),
              ),
            ),
            const SizedBox(height: 22),
            Row(
              children: [
                const Expanded(
                  child: Text(
                    'Discover',
                    style: TextStyle(
                      fontSize: 21,
                      fontWeight: FontWeight.w800,
                    ),
                  ),
                ),
                Text(
                  '${products.length} items',
                  style: const TextStyle(
                    color: ServicePayColors.muted,
                  ),
                ),
              ],
            ),
            const SizedBox(height: 14),
            if (isLoading)
              const Padding(
                padding: EdgeInsets.all(40),
                child: Center(
                  child: CircularProgressIndicator(),
                ),
              )
            else if (errorMessage.isNotEmpty)
              Padding(
                padding: const EdgeInsets.all(30),
                child: Column(
                  children: [
                    const Icon(
                      Icons.cloud_off_rounded,
                      size: 42,
                    ),
                    const SizedBox(height: 12),
                    Text(errorMessage),
                    const SizedBox(height: 14),
                    FilledButton(
                      onPressed: loadProducts,
                      child: const Text('Try again'),
                    ),
                  ],
                ),
              )
            else if (products.isEmpty)
              const Padding(
                padding: EdgeInsets.symmetric(
                  vertical: 50,
                ),
                child: Center(
                  child: Column(
                    children: [
                      Icon(
                        Icons.storefront_outlined,
                        size: 50,
                        color: ServicePayColors.muted,
                      ),
                      SizedBox(height: 14),
                      Text(
                        'Marketplace products will appear here.',
                      ),
                    ],
                  ),
                ),
              )
            else
              GridView.builder(
                itemCount: products.length,
                shrinkWrap: true,
                physics: const NeverScrollableScrollPhysics(),
                // Responsive: 2 columns on phones, more on tablet/desktop, so
                // card names and prices stay within a normal viewport.
                gridDelegate: const SliverGridDelegateWithMaxCrossAxisExtent(
                  maxCrossAxisExtent: 260,
                  mainAxisExtent: 300,
                  crossAxisSpacing: 12,
                  mainAxisSpacing: 12,
                ),
                itemBuilder: (
                  context,
                  index,
                ) {
                  final product = products[index];

                  final imageUrl = '${product['imageUrl'] ?? ''}';

                  return InkWell(
                    borderRadius: BorderRadius.circular(20),
                    onTap: () {
                      Navigator.of(context).push(
                        MaterialPageRoute(
                          builder: (_) => MarketplaceProductDetailsScreen(
                            product: Map<String, dynamic>.from(product),
                            quantity: widget.initialQuantity,
                          ),
                        ),
                      );
                    },
                    child: Container(
                      decoration: BoxDecoration(
                        color: ServicePayColors.surface,
                        borderRadius: BorderRadius.circular(20),
                        border: Border.all(
                          color: ServicePayColors.border,
                        ),
                      ),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Expanded(
                            child: ClipRRect(
                              borderRadius: const BorderRadius.vertical(
                                top: Radius.circular(20),
                              ),
                              child: imageUrl.isNotEmpty
                                  ? Image.network(
                                      imageUrl,
                                      width: double.infinity,
                                      fit: BoxFit.cover,
                                      errorBuilder: (
                                        context,
                                        error,
                                        stackTrace,
                                      ) =>
                                          const _ProductPlaceholder(),
                                    )
                                  : const _ProductPlaceholder(),
                            ),
                          ),
                          Padding(
                            padding: const EdgeInsets.all(
                              12,
                            ),
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  '${product['title'] ?? 'Product'}',
                                  maxLines: 2,
                                  overflow: TextOverflow.ellipsis,
                                  style: const TextStyle(
                                    color: ServicePayColors.ink,
                                    fontWeight: FontWeight.w700,
                                    fontSize: 15,
                                  ),
                                ),
                                const SizedBox(height: 5),
                                Text(
                                  '${product['merchantName'] ?? 'ServicePay Merchant'}',
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: const TextStyle(
                                    color: ServicePayColors.muted,
                                    fontSize: 12,
                                  ),
                                ),
                                const SizedBox(height: 8),
                                Text(
                                  money(
                                    product['price'],
                                  ),
                                  style: const TextStyle(
                                    color: ServicePayColors.accent,
                                    fontWeight: FontWeight.w800,
                                    fontSize: 16,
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
              ),
          ],
        ),
      ),
    );
  }
}

class _ProductPlaceholder extends StatelessWidget {
  const _ProductPlaceholder();

  @override
  Widget build(BuildContext context) {
    return Container(
      color: ServicePayColors.brandSoft,
      alignment: Alignment.center,
      child: const Icon(
        Icons.shopping_bag_outlined,
        size: 44,
        color: ServicePayColors.accent,
      ),
    );
  }
}
