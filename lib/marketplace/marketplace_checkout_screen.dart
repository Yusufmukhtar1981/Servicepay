import '../widgets/secret_visibility.dart';
import '../services/session_store.dart';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';

import 'marketplace_cart_store.dart';
import 'marketplace_checkout_options.dart';
import 'marketplace_checkout_request.dart';
import '../feature_transaction_pin_dialog.dart';
import '../services/biometric_auth_service.dart';
import '../services/transaction_authorization_service.dart';
import '../servicepay_theme.dart';

class MarketplaceCheckoutScreen extends StatefulWidget {
  const MarketplaceCheckoutScreen({super.key, this.optionsClient, this.orderClient});

  /// Test seam for the checkout-options request only; production uses the
  /// default client. Order placement is unaffected.
  final http.Client? optionsClient;
  final http.Client? orderClient;

  @override
  State<MarketplaceCheckoutScreen> createState() =>
      _MarketplaceCheckoutScreenState();
}

class _MarketplaceCheckoutScreenState extends State<MarketplaceCheckoutScreen> {
  static const String baseUrl = marketplaceApiBaseUrl;

  static const Color primary = ServicePayColors.brand;
  static const Color softGreen = ServicePayColors.brandSoft;

  final formKey = GlobalKey<FormState>();

  final nameController = TextEditingController();
  final phoneController = TextEditingController();
  final addressController = TextEditingController();
  final stateController = TextEditingController();
  final lgaController = TextEditingController();
  final noteController = TextEditingController();
  final transactionPinController = TextEditingController();

  bool loadingProfile = true;
  bool placingOrder = false;

  MarketplaceCheckoutOptions? checkoutOptions;
  bool loadingOptions = true;
  String? optionsError;
  FulfillmentMethod? fulfillmentMethod;

  late String checkoutIdempotencyKey;

  @override
  void initState() {
    super.initState();
    _loadSavedCustomerDetails();
    _loadCheckoutOptions();
  }

  Future<void> _loadCheckoutOptions() async {
    setState(() {
      loadingOptions = true;
      optionsError = null;
    });
    try {
      final token = await _getToken();
      final options = await MarketplaceCheckoutOptions.fetch(token ?? '',
          client: widget.optionsClient);
      if (!mounted) return;
      setState(() {
        checkoutOptions = options;
        if (fulfillmentMethod != null && !options.isAllowed(fulfillmentMethod!)) {
          fulfillmentMethod = null;
        }
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        checkoutOptions = null;
        optionsError = error.toString().replaceFirst('Exception: ', '');
      });
    } finally {
      if (mounted) setState(() => loadingOptions = false);
    }
  }

  @override
  void dispose() {
    nameController.dispose();
    phoneController.dispose();
    addressController.dispose();
    stateController.dispose();
    lgaController.dispose();
    noteController.dispose();
    transactionPinController.dispose();
    super.dispose();
  }

  Future<void> _loadSavedCustomerDetails() async {
    try {
      final prefs = await SharedPreferences.getInstance();

      nameController.text =
          prefs.getString('user_name') ?? prefs.getString('full_name') ?? '';

      phoneController.text =
          prefs.getString('user_phone') ?? prefs.getString('phone') ?? '';

      addressController.text =
          prefs.getString('user_address') ?? prefs.getString('address') ?? '';

      stateController.text =
          prefs.getString('user_state') ?? prefs.getString('state') ?? '';

      lgaController.text =
          prefs.getString('user_lga') ?? prefs.getString('lga') ?? '';
    } catch (_) {
      // Customer can still enter all details manually.
    }

    if (!mounted) return;

    setState(() {
      loadingProfile = false;
    });
  }

  Future<String?> _getToken() async {
    return SessionStore.readToken();
  }

  String _money(num value) {
    final text = value.toStringAsFixed(2);
    final parts = text.split('.');

    final chars = parts.first.split('').reversed.toList();
    final chunks = <String>[];

    for (var i = 0; i < chars.length; i += 3) {
      chunks.add(
        chars.skip(i).take(3).toList().reversed.join(),
      );
    }

    final whole = chunks.reversed.join(',');

    return '₦$whole.${parts.last}';
  }

  String _productId(Map<String, dynamic> item) {
    final raw =
        item['_id'] ?? item['id'] ?? item['productId'] ?? item['product'];

    if (raw is Map) {
      return '${raw['_id'] ?? raw['id'] ?? ''}'.trim();
    }

    return '$raw'.trim();
  }

  int _quantity(Map<String, dynamic> item) {
    final raw = item['quantity'];

    if (raw is int) {
      return raw < 1 ? 1 : raw;
    }

    final parsed = int.tryParse('$raw') ?? 1;

    return parsed < 1 ? 1 : parsed;
  }

  double _price(Map<String, dynamic> item) {
    final raw = item['price'] ?? item['sellingPrice'] ?? item['amount'] ?? 0;

    if (raw is num) {
      return raw.toDouble();
    }

    return double.tryParse('$raw') ?? 0;
  }

  String _title(Map<String, dynamic> item) {
    return '${item['title'] ?? item['name'] ?? 'Marketplace Product'}';
  }

  Future<Map<String, dynamic>?> _authorizeCheckout({
    required String token,
    required Map<String, dynamic> body,
  }) async {
    final enteredPin = transactionPinController.text.trim();
    if (enteredPin.isNotEmpty) return {'transactionPin': enteredPin};

    final enrolled = await BiometricAuthService().isEnrolled();
    if (!mounted) return null;
    var choice = await showDialog<String>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('Authorize Marketplace order'),
        content: const Text('Choose how to authorize this wallet payment.'),
        actions: [
          if (enrolled)
            TextButton(
              onPressed: () => Navigator.pop(dialogContext, 'biometric'),
              child: const Text('Biometrics'),
            ),
          TextButton(
            onPressed: () => Navigator.pop(dialogContext, 'pin'),
            child: const Text('Transaction PIN'),
          ),
        ],
      ),
    );
    if (choice == 'biometric') {
      try {
        final grant =
            await TransactionAuthorizationService().authorizeTransaction(
          token: token,
          operation: 'MARKETPLACE_ORDER',
          requestBody: body,
          idempotencyKey: checkoutIdempotencyKey,
        );
        final deviceId =
            grant == null ? null : await BiometricAuthService().deviceId();
        if (grant != null && deviceId != null) {
          return {'biometricGrant': grant, 'deviceId': deviceId};
        }
      } catch (_) {
        // Fall through to the legacy PIN dialog.
      }
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
              content: Text(
                  'Biometric authorization was cancelled or unavailable.')),
        );
      }
      choice = 'pin';
    }
    if (choice == 'pin') {
      if (!mounted) return null;
      final pin = await showFeatureTransactionPinDialog(
        context,
        title: 'Authorize Marketplace order',
        message: 'Enter your transaction PIN to continue.',
      );
      return pin == null ? null : {'transactionPin': pin};
    }
    return null;
  }

  Future<void> _placeOrder() async {
    if (placingOrder) return;

    final methodError = MarketplaceFulfillmentValidation.method(
        checkoutOptions, fulfillmentMethod);
    if (methodError != null) {
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(methodError)));
      return;
    }

    if (!(formKey.currentState?.validate() ?? false)) {
      return;
    }

    final cart = MarketplaceCartStore.items.value;

    if (cart.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('Your cart is empty.'),
        ),
      );
      return;
    }

    final orderItems = <Map<String, dynamic>>[];

    for (final raw in cart) {
      final item = Map<String, dynamic>.from(raw);
      final id = _productId(item);

      if (id.isEmpty) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text(
              'One of the products has an invalid product ID.',
            ),
          ),
        );
        return;
      }

      orderItems.add({
        'productId': id,
        'quantity': _quantity(item),
      });
    }

    final token = await _getToken();

    if (token == null || token.trim().isEmpty) {
      if (!mounted) return;

      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text(
            'Your login session was not found. Please login again.',
          ),
        ),
      );
      return;
    }

    setState(() {
      placingOrder = true;
    });

    try {
      final requestBody = <String, dynamic>{
        'items': orderItems,
        'customerName': nameController.text.trim(),
        'customerPhone': phoneController.text.trim(),
        ...MarketplaceFulfillmentValidation.fulfillmentFields(
          method: fulfillmentMethod!,
          address: addressController.text,
          state: stateController.text,
          lga: lgaController.text,
          note: noteController.text,
        ),
        'paymentMethod': 'WALLET',
        // Server rejects with MARKETPLACE_PRICE_CHANGED if this differs.
        'expectedTotalAmount': checkoutOptions!.expectedTotalAmount(
          cart.fold<double>(
              0, (sum, item) => sum + (_price(Map<String, dynamic>.from(item)) * _quantity(Map<String, dynamic>.from(item)))),
          fulfillmentMethod!,
        ),
      };
      final checkoutRequest =
          await MarketplaceCheckoutRequest.prepare(token, requestBody);
      checkoutIdempotencyKey = checkoutRequest.key;
      final authorization = await _authorizeCheckout(
        token: token,
        body: requestBody,
      );
      if (authorization == null) return;
      requestBody.addAll(authorization);
      await checkoutRequest.ensurePersisted();
      final response = await (widget.orderClient?.post ?? http.post)(
            Uri.parse('$baseUrl/marketplace/orders'),
            headers: {
              'Content-Type': 'application/json',
              'Accept': 'application/json',
              'Authorization': 'Bearer ${token.trim()}',
              'Idempotency-Key': checkoutIdempotencyKey,
            },
            body: jsonEncode(requestBody),
          )
          .timeout(const Duration(seconds: 45));

      dynamic decoded;

      try {
        decoded = jsonDecode(response.body);
      } catch (_) {
        decoded = null;
      }

      final success = response.statusCode >= 200 &&
          response.statusCode < 300 &&
          decoded is Map &&
          decoded['success'] == true &&
          decoded['order'] is Map &&
          RegExp(r'^[a-fA-F0-9]{24}$')
              .hasMatch('${decoded['order']['_id'] ?? ''}');

      if (!mounted) return;

      if (!success) {
        if (response.statusCode >= 200 && response.statusCode < 300) {
          throw StateError(
              'Payment result could not be confirmed. Check My Orders or retry this same checkout.');
        }
        String message = 'Unable to place Marketplace order.';

        if (decoded is Map &&
            decoded['message'] != null &&
            '${decoded['message']}'.trim().isNotEmpty) {
          message = '${decoded['message']}';
        }

        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(message),
          ),
        );
        return;
      }

      MarketplaceCartStore.clear();

      String reference = '';

      final order = decoded['order'] as Map;
      reference =
          '${order['reference'] ?? order['orderReference'] ?? order['_id'] ?? ''}';

      final acknowledged = await showDialog<bool>(
        context: context,
        barrierDismissible: false,
        builder: (dialogContext) {
          return AlertDialog(
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(24),
            ),
            icon: const CircleAvatar(
              radius: 28,
              backgroundColor: softGreen,
              child: Icon(
                Icons.check_circle_rounded,
                color: ServicePayColors.accent,
                size: 38,
              ),
            ),
            title: Text(
              decoded['duplicate'] == true
                  ? 'Previous Order Found'
                  : 'Order Placed Successfully',
              textAlign: TextAlign.center,
            ),
            content: Text(
              reference.trim().isEmpty
                  ? 'Your Marketplace order has been received successfully.'
                  : '${decoded['duplicate'] == true ? 'This retry did not create another order. Review the original order in My Orders.' : 'Your Marketplace order has been received successfully.'}\n\nReference: $reference',
              textAlign: TextAlign.center,
            ),
            actionsAlignment: MainAxisAlignment.center,
            actions: [
              FilledButton(
                style: FilledButton.styleFrom(
                  backgroundColor: ServicePayColors.accent, foregroundColor: ServicePayColors.onAccent,
                ),
                onPressed: () {
                  Navigator.of(dialogContext).pop(true);
                },
                child: const Text('Done'),
              ),
            ],
          );
        },
      );
      if (acknowledged == true) await checkoutRequest.acknowledge();

      if (!mounted) return;

      Navigator.of(context).pop(true);
    } catch (error) {
      if (!mounted) return;

      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            error is StateError
                ? error.message
                : error.toString().contains('TimeoutException')
                ? 'Request timed out. Please check your internet connection and try again.'
                : 'Could not place order. Please try again.',
          ),
        ),
      );
    } finally {
      if (mounted) {
        setState(() {
          placingOrder = false;
        });
      }
    }
  }

  InputDecoration _inputDecoration({
    required String label,
    required IconData icon,
    String? hint,
  }) {
    return InputDecoration(
      labelText: label,
      hintText: hint,
      prefixIcon: Icon(icon),
      filled: true,
      fillColor: ServicePayColors.surface,
      border: OutlineInputBorder(
        borderRadius: BorderRadius.circular(16),
        borderSide: const BorderSide(
          color: Color(0xFF49668D),
        ),
      ),
      enabledBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(16),
        borderSide: const BorderSide(
          color: Color(0xFF49668D),
        ),
      ),
      focusedBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(16),
        borderSide: const BorderSide(
          color: primary,
          width: 1.5,
        ),
      ),
    );
  }

  Widget _fulfillmentSelector() {
    if (loadingOptions) {
      return Container(
        key: const Key('marketplace-options-loading'),
        height: 64,
        decoration: BoxDecoration(
          color: softGreen,
          borderRadius: BorderRadius.circular(16),
        ),
        alignment: Alignment.center,
        child: const Text('Loading pickup and delivery options...',
            style: TextStyle(color: ServicePayColors.muted)),
      );
    }
    final options = checkoutOptions;
    if (options == null) {
      return Container(
        key: const Key('marketplace-options-error'),
        padding: const EdgeInsets.all(14),
        decoration: BoxDecoration(
          color: ServicePayColors.surface,
          borderRadius: BorderRadius.circular(16),
          border: Border.all(color: ServicePayColors.border),
        ),
        child: Row(
          children: [
            const Icon(Icons.cloud_off_rounded),
            const SizedBox(width: 10),
            Expanded(
              child: Text(optionsError ??
                  'Checkout options are unavailable. Checkout is paused until they load.'),
            ),
            TextButton(
              onPressed: _loadCheckoutOptions,
              child: const Text('Retry'),
            ),
          ],
        ),
      );
    }
    Widget tile(FulfillmentMethod method, IconData icon, String subtitle) {
      final allowed = options.isAllowed(method);
      final selected = fulfillmentMethod == method;
      return Expanded(
        child: InkWell(
          key: Key('fulfillment-${method.wire}'),
          borderRadius: BorderRadius.circular(16),
          onTap: allowed && !placingOrder
              ? () => setState(() => fulfillmentMethod = method)
              : null,
          child: Opacity(
            opacity: allowed ? 1 : 0.5,
            child: Container(
              padding: const EdgeInsets.all(14),
              decoration: BoxDecoration(
                color: selected ? softGreen : ServicePayColors.surface,
                borderRadius: BorderRadius.circular(16),
                border: Border.all(
                  color: selected ? primary : const Color(0xFF49668D),
                  width: selected ? 1.8 : 1,
                ),
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(children: [
                    Icon(icon, color: ServicePayColors.accent),
                    const Spacer(),
                    Icon(
                      selected
                          ? Icons.radio_button_checked
                          : Icons.radio_button_unchecked,
                      size: 18,
                    ),
                  ]),
                  const SizedBox(height: 8),
                  Text(method.label,
                      style: const TextStyle(fontWeight: FontWeight.w800)),
                  const SizedBox(height: 2),
                  Text(subtitle,
                      style: const TextStyle(
                          color: ServicePayColors.muted, fontSize: 12)),
                ],
              ),
            ),
          ),
        ),
      );
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const Text('How do you want to receive this order?',
            style: TextStyle(fontWeight: FontWeight.w800, fontSize: 15)),
        const SizedBox(height: 10),
        Row(children: [
          tile(FulfillmentMethod.pickup, Icons.storefront_outlined,
              options.pickupEnabled ? 'Collect from the seller' : 'Unavailable'),
          const SizedBox(width: 10),
          tile(
            FulfillmentMethod.delivery,
            Icons.local_shipping_outlined,
            options.deliveryAvailable
                ? 'Fee ${_money(options.deliveryFee!)}'
                : 'Not available',
          ),
        ]),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: ServicePayColors.canvas,
      appBar: AppBar(
        title: const Text('Checkout'),
        backgroundColor: ServicePayColors.canvas,
        foregroundColor: ServicePayColors.accent,
        elevation: 0,
      ),
      body: loadingProfile
          ? const Center(
              child: CircularProgressIndicator(),
            )
          : ValueListenableBuilder<List<Map<String, dynamic>>>(
              valueListenable: MarketplaceCartStore.items,
              builder: (context, cart, _) {
                final subtotal = cart.fold<double>(
                  0,
                  (sum, item) => sum + (_price(item) * _quantity(item)),
                );
                final deliveryFee =
                    fulfillmentMethod == FulfillmentMethod.delivery
                        ? checkoutOptions?.deliveryFee
                        : null;
                final total = checkoutOptions == null
                    ? subtotal
                    : checkoutOptions!.buyerTotal(subtotal, fulfillmentMethod);
                final canSubmit = !placingOrder &&
                    cart.isNotEmpty &&
                    MarketplaceFulfillmentValidation.method(
                            checkoutOptions, fulfillmentMethod) ==
                        null;

                return Form(
                  key: formKey,
                  child: ListView(
                    padding: const EdgeInsets.all(16),
                    children: [
                      Container(
                        padding: const EdgeInsets.all(18),
                        decoration: BoxDecoration(
                          color: primary,
                          borderRadius: BorderRadius.circular(22),
                        ),
                        child: const Row(
                          children: [
                            CircleAvatar(
                              backgroundColor: Colors.white24,
                              child: Icon(
                                Icons.local_shipping_rounded,
                                color: Colors.white,
                              ),
                            ),
                            SizedBox(width: 14),
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    'Fulfillment Information',
                                    style: TextStyle(
                                      color: Colors.white,
                                      fontWeight: FontWeight.w800,
                                      fontSize: 17,
                                    ),
                                  ),
                                  SizedBox(height: 4),
                                  Text(
                                    'Choose pickup or delivery, then confirm your details.',
                                    style: TextStyle(
                                      color: Colors.white70,
                                      height: 1.3,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ],
                        ),
                      ),
                      const SizedBox(height: 18),
                      TextFormField(
                        controller: nameController,
                        textInputAction: TextInputAction.next,
                        decoration: _inputDecoration(
                          label: 'Customer Name',
                          icon: Icons.person_outline_rounded,
                        ),
                        validator: (value) {
                          if ((value ?? '').trim().isEmpty) {
                            return 'Customer name is required';
                          }
                          return null;
                        },
                      ),
                      const SizedBox(height: 12),
                      TextFormField(
                        controller: phoneController,
                        keyboardType: TextInputType.phone,
                        textInputAction: TextInputAction.next,
                        decoration: _inputDecoration(
                          label: 'Phone Number',
                          icon: Icons.phone_outlined,
                        ),
                        validator: (value) {
                          if ((value ?? '').trim().isEmpty) {
                            return 'Phone number is required';
                          }
                          return null;
                        },
                      ),
                      const SizedBox(height: 12),
                      _fulfillmentSelector(),
                      const SizedBox(height: 12),
                      if (fulfillmentMethod == FulfillmentMethod.delivery) ...[
                      TextFormField(
                        controller: addressController,
                        minLines: 2,
                        maxLines: 3,
                        decoration: _inputDecoration(
                          label: 'Delivery Address',
                          icon: Icons.location_on_outlined,
                          hint: 'Street, area, landmark...',
                        ),
                        validator: (value) {
                          return MarketplaceFulfillmentValidation.deliveryField(
                              fulfillmentMethod,
                              value,
                              'Delivery address is required');
                        },
                      ),
                      const SizedBox(height: 12),
                      Row(
                        children: [
                          Expanded(
                            child: TextFormField(
                              controller: stateController,
                              textInputAction: TextInputAction.next,
                              decoration: _inputDecoration(
                                label: 'State',
                                icon: Icons.map_outlined,
                              ),
                              validator: (value) {
                                return MarketplaceFulfillmentValidation
                                    .deliveryField(fulfillmentMethod, value,
                                        'State required');
                              },
                            ),
                          ),
                          const SizedBox(width: 10),
                          Expanded(
                            child: TextFormField(
                              controller: lgaController,
                              decoration: _inputDecoration(
                                label: 'LGA',
                                icon: Icons.place_outlined,
                              ),
                              validator: (value) {
                                return MarketplaceFulfillmentValidation
                                    .deliveryField(fulfillmentMethod, value,
                                        'LGA required');
                              },
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 12),
                      ],
                      TextFormField(
                        controller: noteController,
                        minLines: 2,
                        maxLines: 4,
                        decoration: _inputDecoration(
                          label: fulfillmentMethod == FulfillmentMethod.delivery
                              ? 'Delivery Instructions (Optional)'
                              : 'Note to Seller (Optional)',
                          icon: Icons.notes_rounded,
                          hint: fulfillmentMethod == FulfillmentMethod.delivery
                              ? 'Any special delivery instruction'
                              : 'Pickup timing or other note',
                        ),
                      ),
                      const SizedBox(height: 20),
                      const Text(
                        'Secure Wallet Payment',
                        style: TextStyle(
                          fontWeight: FontWeight.w800,
                          fontSize: 16,
                        ),
                      ),
                      const SizedBox(height: 10),
                      Container(
                        padding: const EdgeInsets.all(16),
                        decoration: BoxDecoration(
                          color: softGreen,
                          borderRadius: BorderRadius.circular(18),
                          border: Border.all(
                            color: ServicePayColors.border,
                          ),
                        ),
                        child: const Row(
                          children: [
                            Icon(
                              Icons.account_balance_wallet_outlined,
                              color: ServicePayColors.accent,
                            ),
                            SizedBox(width: 12),
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    'ServicePay Wallet',
                                    style: TextStyle(
                                      fontWeight: FontWeight.w800,
                                    ),
                                  ),
                                  SizedBox(height: 3),
                                  Text(
                                    'Your final total is confirmed securely by ServicePay.',
                                    style: TextStyle(
                                      color: ServicePayColors.muted,
                                      fontSize: 12,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ],
                        ),
                      ),
                      const SizedBox(height: 12),
                      SecretVisibility(builder: (hidden, secretToggle) => TextFormField(
                        controller: transactionPinController,
                        keyboardType: TextInputType.number,
                        obscureText: hidden,
                        maxLength: 4,
                        textInputAction: TextInputAction.done,
                        decoration: (_inputDecoration(
                          label: 'Transaction PIN',
                          icon: Icons.lock_outline_rounded,
                          hint: 'Enter your 4-digit PIN',
                        ).copyWith(counterText: '')).copyWith(suffixIcon: secretToggle),
                        validator: (value) {
                          if (!RegExp(r'^\d{4}$')
                              .hasMatch((value ?? '').trim())) {
                            return 'Enter your 4-digit transaction PIN';
                          }
                          return null;
                        },
                      )),
                      const SizedBox(height: 22),
                      const Text(
                        'Order Summary',
                        style: TextStyle(
                          fontWeight: FontWeight.w800,
                          fontSize: 16,
                        ),
                      ),
                      const SizedBox(height: 10),
                      Container(
                        padding: const EdgeInsets.all(16),
                        decoration: BoxDecoration(
                          color: ServicePayColors.surface,
                          borderRadius: BorderRadius.circular(20),
                          border: Border.all(
                            color: const Color(0xFF49668D),
                          ),
                        ),
                        child: Column(
                          children: [
                            for (final item in cart) ...[
                              Row(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Expanded(
                                    child: Text(
                                      _title(item),
                                      style: const TextStyle(
                                        fontWeight: FontWeight.w600,
                                      ),
                                    ),
                                  ),
                                  const SizedBox(width: 12),
                                  Text(
                                    '${_quantity(item)} × ${_money(_price(item))}',
                                    style: const TextStyle(
                                      fontWeight: FontWeight.w700,
                                    ),
                                  ),
                                ],
                              ),
                              const SizedBox(height: 10),
                            ],
                            const Divider(),
                            Row(
                              children: [
                                const Expanded(
                                  child: Text(
                                    'Subtotal',
                                    style: TextStyle(
                                      color: ServicePayColors.muted,
                                    ),
                                  ),
                                ),
                                Text(
                                  _money(subtotal),
                                  style: const TextStyle(
                                    fontWeight: FontWeight.w700,
                                  ),
                                ),
                              ],
                            ),
                            if (deliveryFee != null) ...[
                              const SizedBox(height: 10),
                              Row(
                                children: [
                                  const Expanded(
                                    child: Text(
                                      'Delivery fee',
                                      style: TextStyle(
                                        color: ServicePayColors.muted,
                                      ),
                                    ),
                                  ),
                                  Text(
                                    _money(deliveryFee),
                                    style: const TextStyle(
                                      fontWeight: FontWeight.w700,
                                    ),
                                  ),
                                ],
                              ),
                            ],
                            const SizedBox(height: 10),
                            Row(
                              children: [
                                const Expanded(
                                  child: Text(
                                    'Total',
                                    style: TextStyle(
                                      fontWeight: FontWeight.w800,
                                      fontSize: 17,
                                    ),
                                  ),
                                ),
                                Text(
                                  _money(total),
                                  style: const TextStyle(
                                    color: ServicePayColors.accent,
                                    fontWeight: FontWeight.w900,
                                    fontSize: 19,
                                  ),
                                ),
                              ],
                            ),
                          ],
                        ),
                      ),
                      const SizedBox(height: 22),
                      SizedBox(
                        height: 54,
                        child: FilledButton.icon(
                          style: FilledButton.styleFrom(
                            backgroundColor: ServicePayColors.accent, foregroundColor: ServicePayColors.onAccent,
                            shape: RoundedRectangleBorder(
                              borderRadius: BorderRadius.circular(16),
                            ),
                          ),
                          onPressed:
                              canSubmit ? _placeOrder : null,
                          icon: placingOrder
                              ? const SizedBox(
                                  width: 20,
                                  height: 20,
                                  child: CircularProgressIndicator(
                                    strokeWidth: 2.3,
                                    color: ServicePayColors.onAccent,
                                  ),
                                )
                              : const Icon(
                                  Icons.lock_outline_rounded,
                                ),
                          label: Text(
                            placingOrder
                                ? 'Placing Order...'
                                : checkoutOptions == null
                                    ? (loadingOptions
                                        ? 'Loading checkout options...'
                                        : 'Checkout options unavailable')
                                    : fulfillmentMethod == null
                                        ? 'Choose Pickup or Delivery'
                                        : 'Place Order • ${_money(total)}',
                            style: const TextStyle(
                              fontWeight: FontWeight.w800,
                              fontSize: 16,
                            ),
                          ),
                        ),
                      ),
                      const SizedBox(height: 30),
                    ],
                  ),
                );
              },
            ),
    );
  }
}
