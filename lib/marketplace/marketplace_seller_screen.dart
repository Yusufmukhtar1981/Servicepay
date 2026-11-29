import '../services/session_store.dart';
import 'dart:convert';

import 'package:flutter/material.dart';
import '../servicepay_theme.dart';
import 'package:http/http.dart' as http;

import 'marketplace_seller_orders_screen.dart';
import 'marketplace_seller_reports_screen.dart';
import 'seller_products/seller_product_api.dart';
import 'seller_products/seller_product_editor_screen.dart';
import 'seller_products/seller_review_feedback.dart';

class MarketplaceSellerScreen extends StatefulWidget {
  const MarketplaceSellerScreen({super.key, this.productApi, this.pickImages});

  /// Test seams; production uses SessionStore-backed defaults.
  final SellerProductApi? productApi;
  final SellerImagePicker? pickImages;

  @override
  State<MarketplaceSellerScreen> createState() =>
      _MarketplaceSellerScreenState();
}

class _MarketplaceSellerScreenState extends State<MarketplaceSellerScreen> {
  static const String baseUrl = 'https://api.servicepay.ng/api/marketplace';

  final storeNameController = TextEditingController();
  final businessNameController = TextEditingController();
  final phoneController = TextEditingController();
  final emailController = TextEditingController();
  final stateController = TextEditingController();
  final lgaController = TextEditingController();
  final addressController = TextEditingController();
  final descriptionController = TextEditingController();

  bool loading = true;
  bool savingMerchant = false;

  Map<String, dynamic>? merchant;
  List<Map<String, dynamic>> products = [];

  @override
  void initState() {
    super.initState();
    loadSellerData();
  }

  Future<String> token() async {
    return (await SessionStore.readToken()) ?? '';
  }

  Map<String, String> headers(String authToken) => {
        'Content-Type': 'application/json',
        if (authToken.isNotEmpty) 'Authorization': 'Bearer $authToken',
      };

  Future<void> loadSellerData() async {
    if (mounted) {
      setState(() => loading = true);
    }

    try {
      final authToken = await token();

      final responses = await Future.wait([
        http.get(
          Uri.parse('$baseUrl/merchant/me'),
          headers: headers(authToken),
        ),
        http.get(
          Uri.parse('$baseUrl/products/mine'),
          headers: headers(authToken),
        ),
      ]);

      final merchantBody =
          jsonDecode(responses[0].body) as Map<String, dynamic>;
      final productsBody =
          jsonDecode(responses[1].body) as Map<String, dynamic>;

      final loadedMerchant = merchantBody['merchant'];

      if (loadedMerchant is Map<String, dynamic>) {
        merchant = loadedMerchant;

        storeNameController.text = '${loadedMerchant['storeName'] ?? ''}';
        businessNameController.text = '${loadedMerchant['businessName'] ?? ''}';
        phoneController.text = '${loadedMerchant['phone'] ?? ''}';
        emailController.text = '${loadedMerchant['email'] ?? ''}';
        stateController.text = '${loadedMerchant['state'] ?? ''}';
        lgaController.text = '${loadedMerchant['lga'] ?? ''}';
        addressController.text = '${loadedMerchant['address'] ?? ''}';
        descriptionController.text = '${loadedMerchant['description'] ?? ''}';
      }

      final rawProducts = productsBody['products'];

      if (rawProducts is List) {
        products = rawProducts
            .whereType<Map>()
            .map(
              (item) => Map<String, dynamic>.from(item),
            )
            .toList();
      }
    } catch (_) {
      if (mounted) {
        showMessage('Unable to load seller account.');
      }
    } finally {
      if (mounted) {
        setState(() => loading = false);
      }
    }
  }

  Future<void> saveMerchant() async {
    if (storeNameController.text.trim().isEmpty) {
      showMessage('Enter your store name.');
      return;
    }

    setState(() => savingMerchant = true);

    try {
      final authToken = await token();

      final response = await http.post(
        Uri.parse('$baseUrl/merchant/register'),
        headers: headers(authToken),
        body: jsonEncode({
          'storeName': storeNameController.text.trim(),
          'businessName': businessNameController.text.trim(),
          'phone': phoneController.text.trim(),
          'email': emailController.text.trim(),
          'state': stateController.text.trim(),
          'lga': lgaController.text.trim(),
          'address': addressController.text.trim(),
          'description': descriptionController.text.trim(),
        }),
      );

      final body = jsonDecode(response.body) as Map<String, dynamic>;

      if (response.statusCode >= 200 &&
          response.statusCode < 300 &&
          body['success'] == true) {
        merchant = Map<String, dynamic>.from(body['merchant'] as Map);

        if (mounted) {
          setState(() {});
          showMessage('Seller account saved successfully.');
        }
      } else {
        showMessage(
          '${body['message'] ?? 'Unable to save seller account.'}',
        );
      }
    } catch (_) {
      showMessage('Unable to save seller account.');
    } finally {
      if (mounted) {
        setState(() => savingMerchant = false);
      }
    }
  }

  Future<void> openProductEditor([Map<String, dynamic>? product]) async {
    if (merchant == null) {
      showMessage('Create your seller account first.');
      return;
    }
    final saved = await Navigator.of(context).push<bool>(
      MaterialPageRoute(
        builder: (_) => SellerProductEditorScreen(
          product: product,
          api: widget.productApi,
          pickImages: widget.pickImages,
        ),
      ),
    );
    if (saved == true) {
      showMessage(product == null
          ? 'Product submitted for review.'
          : 'Changes submitted for review.');
      await loadSellerData();
    }
  }

  Future<void> deactivateProduct(Map<String, dynamic> product) async {
    final id = '${product['_id'] ?? product['id'] ?? ''}'.trim();
    if (id.isEmpty) return;

    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('Deactivate product?'),
        content: const Text(
          'This product will be removed from Marketplace browsing. It can only return after review.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('Keep active'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: const Text('Deactivate'),
          ),
        ],
      ),
    );

    if (confirmed != true) return;

    try {
      final authToken = await token();
      final response = await http.delete(
        Uri.parse('$baseUrl/products/$id'),
        headers: headers(authToken),
      );
      final body = jsonDecode(response.body);
      if (response.statusCode < 200 ||
          response.statusCode >= 300 ||
          body is! Map ||
          body['success'] != true) {
        showMessage(
          body is Map
              ? '${body['message'] ?? 'Unable to deactivate product.'}'
              : 'Unable to deactivate product.',
        );
        return;
      }
      showMessage('Product deactivated.');
      await loadSellerData();
    } catch (_) {
      showMessage('Unable to deactivate product.');
    }
  }

  void showMessage(String message) {
    if (!mounted) return;

    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(message)),
    );
  }

  InputDecoration decoration(String label) {
    return InputDecoration(
      labelText: label,
      border: OutlineInputBorder(
        borderRadius: BorderRadius.circular(14),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      floatingActionButton: FloatingActionButton.extended(
        heroTag: 'marketplace_my_store_orders',
        onPressed: () {
          Navigator.of(context).push(
            MaterialPageRoute(
              builder: (_) => const MarketplaceSellerOrdersScreen(),
            ),
          );
        },
        icon: const Icon(Icons.receipt_long_rounded),
        label: const Text(
          'My Store Orders',
          style: TextStyle(fontWeight: FontWeight.w700),
        ),
      ),
      backgroundColor: ServicePayColors.canvas,
      appBar: AppBar(
        title: const Text('Marketplace Seller'),
        backgroundColor: ServicePayColors.canvas,
        foregroundColor: ServicePayColors.accent,
        elevation: 0,
        actions: [
          IconButton(
            tooltip: 'Store reports',
            onPressed: () => Navigator.of(context).push(
              MaterialPageRoute(builder: (_) => const MarketplaceSellerReportsScreen()),
            ),
            icon: const Icon(Icons.insights_outlined),
          ),
          IconButton(
            onPressed: loadSellerData,
            icon: const Icon(Icons.refresh_rounded),
          ),
        ],
      ),
      body: loading
          ? const Center(
              child: CircularProgressIndicator(),
            )
          : RefreshIndicator(
              onRefresh: loadSellerData,
              child: ListView(
                padding: const EdgeInsets.all(16),
                children: [
                  Container(
                    padding: const EdgeInsets.all(18),
                    decoration: BoxDecoration(
                      color: ServicePayColors.brand,
                      borderRadius: BorderRadius.circular(22),
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        const Icon(
                          Icons.storefront_rounded,
                          color: Colors.white,
                          size: 34,
                        ),
                        const SizedBox(height: 12),
                        Text(
                          merchant == null
                              ? 'Become a Seller'
                              : '${merchant!['storeName'] ?? 'My Store'}',
                          style: const TextStyle(
                            color: Colors.white,
                            fontSize: 22,
                            fontWeight: FontWeight.w800,
                          ),
                        ),
                        const SizedBox(height: 6),
                        Text(
                          merchant == null
                              ? 'Create your ServicePay Marketplace store and start listing products.'
                              : 'Manage your store and Marketplace products.',
                          style: const TextStyle(
                            color: Colors.white70,
                            height: 1.4,
                          ),
                        ),
                      ],
                    ),
                  ),
                  const SizedBox(height: 20),
                  const Text(
                    'Seller Profile',
                    style: TextStyle(
                      fontSize: 18,
                      fontWeight: FontWeight.w800,
                    ),
                  ),
                  const SizedBox(height: 12),
                  TextField(
                    controller: storeNameController,
                    decoration: decoration('Store Name *'),
                  ),
                  const SizedBox(height: 12),
                  TextField(
                    controller: businessNameController,
                    decoration: decoration('Business Name'),
                  ),
                  const SizedBox(height: 12),
                  TextField(
                    controller: phoneController,
                    decoration: decoration('Phone'),
                  ),
                  const SizedBox(height: 12),
                  TextField(
                    controller: emailController,
                    decoration: decoration('Email'),
                  ),
                  const SizedBox(height: 12),
                  Row(
                    children: [
                      Expanded(
                        child: TextField(
                          controller: stateController,
                          decoration: decoration('State'),
                        ),
                      ),
                      const SizedBox(width: 12),
                      Expanded(
                        child: TextField(
                          controller: lgaController,
                          decoration: decoration('LGA'),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 12),
                  TextField(
                    controller: addressController,
                    decoration: decoration('Business Address'),
                  ),
                  const SizedBox(height: 12),
                  TextField(
                    controller: descriptionController,
                    minLines: 2,
                    maxLines: 4,
                    decoration: decoration('Store Description'),
                  ),
                  const SizedBox(height: 14),
                  SizedBox(
                    height: 52,
                    child: FilledButton.icon(
                      onPressed: savingMerchant ? null : saveMerchant,
                      icon: savingMerchant
                          ? const SizedBox(
                              width: 18,
                              height: 18,
                              child: CircularProgressIndicator(
                                strokeWidth: 2,
                              ),
                            )
                          : const Icon(Icons.store_rounded),
                      label: Text(
                        merchant == null
                            ? 'Create Seller Account'
                            : 'Save Seller Profile',
                      ),
                    ),
                  ),
                  if (merchant != null) ...[
                    const SizedBox(height: 28),
                    SizedBox(
                      height: 52,
                      child: FilledButton.icon(
                        key: const Key('seller-open-add-product'),
                        onPressed: () => openProductEditor(),
                        icon: const Icon(Icons.add_box_rounded),
                        label: const Text('Add Product'),
                      ),
                    ),
                    const SizedBox(height: 28),
                    Row(
                      mainAxisAlignment: MainAxisAlignment.spaceBetween,
                      children: [
                        const Text(
                          'My Products',
                          style: TextStyle(
                            fontSize: 18,
                            fontWeight: FontWeight.w800,
                          ),
                        ),
                        Text(
                          '${products.length} products',
                          style: const TextStyle(
                            color: ServicePayColors.muted,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 12),
                    if (products.isEmpty)
                      Container(
                        padding: const EdgeInsets.all(24),
                        alignment: Alignment.center,
                        child: const Text(
                          'You have not added any products yet.',
                        ),
                      )
                    else
                      ...products.map(_productCard),
                  ],
                  const SizedBox(height: 30),
                ],
              ),
            ),
    );
  }

  Widget _productCard(Map<String, dynamic> product) {
    final urls = productImageUrls(product);
    final status = '${product['status'] ?? 'PENDING'}'.toUpperCase();
    Widget placeholder() => const ColoredBox(
          color: ServicePayColors.brandSoft,
          child: Icon(Icons.inventory_2_outlined),
        );
    return Card(
      margin: const EdgeInsets.only(bottom: 12),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(12, 12, 4, 12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                SizedBox(
                  width: 60,
                  height: 60,
                  child: ClipRRect(
                    borderRadius: BorderRadius.circular(12),
                    child: urls.isEmpty
                        ? placeholder()
                        : Image.network(
                            sellerThumbnailUrl(urls.first, 160),
                            fit: BoxFit.cover,
                            errorBuilder: (_, __, ___) => placeholder(),
                          ),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        '${product['title'] ?? 'Product'}',
                        style: const TextStyle(fontWeight: FontWeight.w700),
                      ),
                      const SizedBox(height: 3),
                      Text(
                        '\u20A6${product['price'] ?? 0}  |  Stock ${product['stock'] ?? 0}'
                        '  |  ${urls.length} photo${urls.length == 1 ? '' : 's'}',
                        style: const TextStyle(color: ServicePayColors.muted),
                      ),
                      const SizedBox(height: 3),
                      Text(
                        status,
                        style: const TextStyle(
                          fontWeight: FontWeight.w800,
                          fontSize: 12,
                          color: ServicePayColors.accent,
                        ),
                      ),
                    ],
                  ),
                ),
                PopupMenuButton<String>(
                  tooltip: 'Product options',
                  onSelected: (value) {
                    if (value == 'edit') openProductEditor(product);
                    if (value == 'deactivate') deactivateProduct(product);
                  },
                  itemBuilder: (_) => [
                    const PopupMenuItem<String>(
                      value: 'edit',
                      child: Text('Edit and resubmit'),
                    ),
                    if (status != 'SUSPENDED')
                      const PopupMenuItem<String>(
                        value: 'deactivate',
                        child: Text('Deactivate product'),
                      ),
                  ],
                ),
              ],
            ),
            Padding(
              padding: const EdgeInsets.only(top: 10, right: 8),
              child: SellerReviewFeedback(product: product),
            ),
            if (SellerReviewState.of(product).needsAction)
              Align(
                alignment: Alignment.centerLeft,
                child: TextButton.icon(
                  key: Key('seller-correct-${product['_id'] ?? product['id']}'),
                  onPressed: () => openProductEditor(product),
                  icon: const Icon(Icons.edit_outlined),
                  label: const Text('Correct and resubmit'),
                ),
              ),
          ],
        ),
      ),
    );
  }
}
