import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'widgets/prohibited_items_compliance.dart';
import 'package:crypto/crypto.dart';
import 'package:http/http.dart' as http;
import 'package:intl/intl.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'services/saved_numbers_cache.dart';
import 'services/session_store.dart';
import 'printing/print_client.dart';
import 'printing/print_sheet.dart';
import 'servicepay_theme.dart';
import 'feature_transaction_pin_dialog.dart';

/// Memory-only Magic suggestions for the delivery form.
class MagicDeliveryPrefill {
  const MagicDeliveryPrefill({
    this.pickupAddress = '',
    this.deliveryAddress = '',
    this.receiverName = '',
    this.receiverPhone = '',
    this.packageDescription = '',
    this.pickupState = '',
    this.deliveryState = '',
  });

  /// Optional state codes; applied only if the live coverage lists them.
  final String pickupState;
  final String deliveryState;
  final String pickupAddress;
  final String deliveryAddress;
  final String receiverName;
  final String receiverPhone;
  final String packageDescription;
}

class CreateDeliveryScreen extends StatefulWidget {
  const CreateDeliveryScreen({
    super.key,
    this.httpClient,
    this.magicMode = false,
    this.magicPrefill,
  });

  final http.Client? httpClient;

  /// Magic-only mode: explicit fee review, existing transaction PIN dialog and
  /// submission to the PIN-protected `POST /magic/delivery` endpoint.
  /// Default (false) leaves the legacy flow byte-for-byte unchanged.
  final bool magicMode;
  final MagicDeliveryPrefill? magicPrefill;

  @override
  State<CreateDeliveryScreen> createState() => _CreateDeliveryScreenState();
}

class _CreateDeliveryScreenState extends State<CreateDeliveryScreen> {
  late final http.Client _httpClient = widget.httpClient ?? http.Client();
  static const String baseUrl = 'https://api.servicepay.ng/api';

  static const Color primaryBlue = ServicePayColors.brandDeep;

  static const Color primaryGreen = ServicePayColors.brand;
  static const String pendingIdempotencyPreferencePrefix =
      'delivery_pending_idempotency_key_v1';

  final GlobalKey<FormState> formKey = GlobalKey<FormState>();

  final TextEditingController pickupController = TextEditingController();

  final TextEditingController deliveryController = TextEditingController();

  final TextEditingController senderNameController = TextEditingController();

  final TextEditingController senderPhoneController = TextEditingController();

  final TextEditingController receiverNameController = TextEditingController();

  final TextEditingController receiverPhoneController = TextEditingController();

  final TextEditingController packageDescriptionController =
      TextEditingController();

  bool isLoading = false;
  bool isLoadingCoverage = true;
  bool _prohibitedItemsAccepted = false;
  String coverageError = '';
  String selectedPickupStateCode = '';
  String selectedDeliveryStateCode = '';
  List<Map<String, dynamic>> deliveryStates = <Map<String, dynamic>>[];
  String profileName = '';
  String profilePhone = '';
  String profileAddress = '';
  bool useProfileDetails = false;
  String? pendingIdempotencyKey;
  double? deliveryPrice;
  int? deliveryPriceVersion;
  bool isLoadingPrice = true;
  String priceError = '';

  @override
  void initState() {
    super.initState();
    final MagicDeliveryPrefill? prefill = widget.magicPrefill;
    if (widget.magicMode && prefill != null) {
      // Memory-only suggestions. Every field stays editable and validated.
      pickupController.text = prefill.pickupAddress;
      deliveryController.text = prefill.deliveryAddress;
      receiverNameController.text = prefill.receiverName;
      receiverPhoneController.text = prefill.receiverPhone;
      packageDescriptionController.text = prefill.packageDescription;
    }

    loadInitialInformation();
  }

  @override
  void dispose() {
    if (widget.httpClient == null) _httpClient.close();
    pickupController.dispose();
    deliveryController.dispose();

    senderNameController.dispose();
    senderPhoneController.dispose();

    receiverNameController.dispose();
    receiverPhoneController.dispose();

    packageDescriptionController.dispose();
    _packageWeightController.dispose();

    super.dispose();
  }

  Future<void> loadInitialInformation() async {
    await Future.wait<void>([
      loadProfileDetails(),
      loadDeliveryCoverage(),
      loadDeliveryPrice(),
    ]);
  }

  Future<void> loadDeliveryPrice() async {
    if (mounted) {
      setState(() { isLoadingPrice = true; priceError = ''; });
    }
    try {
      final token = await getSavedToken();
      final response = await _httpClient.get(
        Uri.parse('$baseUrl/delivery/pricing'),
        headers: {'Authorization': 'Bearer $token', 'Accept': 'application/json'},
      ).timeout(const Duration(seconds: 35));
      final root = decodeResponse(response);
      final value = double.tryParse('${root['standardDeliveryFee']}');
      final version = int.tryParse('${root['version']}');
      if (response.statusCode != 200 || value == null || !value.isFinite ||
          value <= 0 || version == null || version < 0) {
        throw Exception('Unable to load the current Delivery price. Please retry.');
      }
      if (mounted) setState(() { deliveryPrice = value; deliveryPriceVersion = version; });
    } catch (error) {
      if (mounted) setState(() {
        deliveryPrice = null; deliveryPriceVersion = null;
        priceError = 'Unable to load the current Delivery price. Please retry.';
      });
    } finally {
      if (mounted) setState(() { isLoadingPrice = false; });
    }
  }

  Future<String> getDeliveryIdempotencyKey() async {
    if (pendingIdempotencyKey != null &&
        pendingIdempotencyKey!.isNotEmpty) {
      return pendingIdempotencyKey!;
    }
    final SharedPreferences preferences = await SharedPreferences.getInstance();
    final String idempotencyPreferenceKey =
        _idempotencyPreferenceKey(preferences);
    final String? storedKey = preferences
        .getString(idempotencyPreferenceKey)
        ?.trim();
    if (storedKey != null &&
        RegExp(r'^[A-Za-z0-9._:-]{16,128}$').hasMatch(storedKey)) {
      pendingIdempotencyKey = storedKey;
      return storedKey;
    }

    final Random random = Random.secure();
    final String generatedKey = List<int>.generate(
      24,
      (_) => random.nextInt(256),
    )
        .map((int byte) => byte.toRadixString(16).padLeft(2, '0'))
        .join();
    await preferences.setString(
      idempotencyPreferenceKey,
      generatedKey,
    );
    pendingIdempotencyKey = generatedKey;
    return generatedKey;
  }

  Future<void> clearDeliveryIdempotencyKey() async {
    final SharedPreferences preferences = await SharedPreferences.getInstance();
    await preferences.remove(
      _idempotencyPreferenceKey(preferences),
    );
    pendingIdempotencyKey = null;
  }

  String _idempotencyPreferenceKey(SharedPreferences preferences) {
    final String userId = preferences.getString('user_id')?.trim() ?? '';
    return '$pendingIdempotencyPreferencePrefix-${userId.isEmpty ? 'default' : userId}';
  }

  Map<String, dynamic> mapFromDynamic(
    dynamic value,
  ) {
    if (value is Map) {
      return Map<String, dynamic>.from(
        value,
      );
    }

    return <String, dynamic>{};
  }

  List<Map<String, dynamic>> listFromDynamic(
    dynamic value,
  ) {
    if (value is! List) {
      return <Map<String, dynamic>>[];
    }

    return value
        .whereType<Map>()
        .map(
          (Map item) => Map<String, dynamic>.from(
            item,
          ),
        )
        .toList();
  }

  String text(
    dynamic value, {
    String fallback = '',
  }) {
    final String result = value?.toString().trim() ?? '';

    return result.isEmpty ? fallback : result;
  }

  Map<String, dynamic> decodeResponse(
    http.Response response,
  ) {
    final String body = response.body.trim();

    if (body.isEmpty) {
      return <String, dynamic>{};
    }

    try {
      final dynamic decoded = jsonDecode(body);

      return mapFromDynamic(
        decoded,
      );
    } catch (_) {
      return <String, dynamic>{};
    }
  }

  Future<String> getSavedToken() async {
    return (await SessionStore.readToken())?.trim() ?? '';
  }

  Future<void> loadProfileDetails() async {
    final SharedPreferences preferences = await SharedPreferences.getInstance();

    if (!mounted) {
      return;
    }

    setState(() {
      profileName = preferences.getString('user_name') ??
          preferences.getString('full_name') ??
          '';
      profilePhone = preferences.getString('user_phone') ??
          preferences.getString('phone') ??
          '';
      profileAddress = preferences.getString('user_address') ??
          preferences.getString('profile_address') ??
          preferences.getString('address') ??
          '';
    });
  }

  void applyProfileDetails() {
    setState(() {
      senderNameController.text = profileName;
      senderPhoneController.text = profilePhone;
      if (profileAddress.isNotEmpty) {
        pickupController.text = profileAddress;
      }
      useProfileDetails = true;
    });
  }

  Future<void> loadDeliveryCoverage() async {
    if (mounted) {
      setState(() {
        isLoadingCoverage = true;
        coverageError = '';
      });
    }

    try {
      final http.Response response = await _httpClient.get(
        Uri.parse(
          '$baseUrl/delivery/coverage',
        ),
        headers: const {
          'Accept': 'application/json',
        },
      ).timeout(
        const Duration(
          seconds: 35,
        ),
      );

      final Map<String, dynamic> root = decodeResponse(response);

      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw Exception(
          text(
            root['message'],
            fallback: 'Unable to load Delivery Coverage.',
          ),
        );
      }

      final Map<String, dynamic> data = mapFromDynamic(
        root['data'],
      );

      final List<Map<String, dynamic>> states = listFromDynamic(
        data['states'] ?? root['states'],
      );

      states.sort(
        (
          Map<String, dynamic> first,
          Map<String, dynamic> second,
        ) {
          return text(
            first['stateName'],
          ).compareTo(
            text(
              second['stateName'],
            ),
          );
        },
      );

      if (!mounted) {
        return;
      }

      setState(() {
        deliveryStates = states;

        isLoadingCoverage = false;
        coverageError = '';
        final MagicDeliveryPrefill? magic = widget.magicPrefill;
        if (widget.magicMode && magic != null) {
          bool listed(String code) => states.any((Map<String, dynamic> s) =>
              text(s['stateCode']).toUpperCase() == code.toUpperCase());
          if (selectedPickupStateCode.isEmpty &&
              magic.pickupState.isNotEmpty &&
              listed(magic.pickupState)) {
            selectedPickupStateCode = magic.pickupState.toUpperCase();
          }
          if (selectedDeliveryStateCode.isEmpty &&
              magic.deliveryState.isNotEmpty &&
              listed(magic.deliveryState)) {
            selectedDeliveryStateCode = magic.deliveryState.toUpperCase();
          }
        }
      });
    } on TimeoutException {
      if (!mounted) {
        return;
      }

      setState(() {
        isLoadingCoverage = false;

        coverageError = 'The server took too long to load Delivery Coverage.';
      });
    } catch (error) {
      if (!mounted) {
        return;
      }

      setState(() {
        isLoadingCoverage = false;

        coverageError = error.toString().replaceFirst(
              'Exception: ',
              '',
            );
      });
    }
  }

  void showMessage(
    String message, {
    bool isError = true,
  }) {
    if (!mounted) {
      return;
    }

    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(
            message,
          ),
          behavior: SnackBarBehavior.floating,
          duration: const Duration(
            seconds: 5,
          ),
          backgroundColor: isError ? Colors.red.shade700 : primaryGreen,
        ),
      );
  }

  String getErrorMessage(
    http.Response response,
  ) {
    final Map<String, dynamic> result = decodeResponse(response);

    return text(
      result['message'],
      fallback: 'Unable to create delivery request.',
    );
  }

  Map<String, dynamic>? findState(
    String stateCode,
  ) {
    if (stateCode.trim().isEmpty) {
      return null;
    }

    for (final Map<String, dynamic> state in deliveryStates) {
      if (text(
            state['stateCode'],
          ).toUpperCase() ==
          stateCode.toUpperCase()) {
        return state;
      }
    }

    return null;
  }

  bool isStateLive(
    String stateCode,
  ) {
    final Map<String, dynamic>? state = findState(stateCode);

    return state?['isLive'] == true;
  }

  String stateName(
    String stateCode,
  ) {
    final Map<String, dynamic>? state = findState(stateCode);

    return text(
      state?['stateName'],
      fallback: stateCode,
    );
  }

  String stateUnavailableMessage(
    String stateCode,
  ) {
    final Map<String, dynamic>? state = findState(stateCode);

    final String name = text(
      state?['stateName'],
      fallback: stateCode,
    );

    return text(
      state?['unavailableMessage'],
      fallback: 'ServicePay Delivery is not yet available in $name. '
          'We will notify you when the service becomes live.',
    );
  }

  void handleStateSelection({
    required String stateCode,
    required bool pickup,
  }) {
    setState(() {
      if (pickup) {
        selectedPickupStateCode = stateCode;
      } else {
        selectedDeliveryStateCode = stateCode;
      }
    });

    if (!isStateLive(stateCode)) {
      showStateNotLiveDialog(
        stateCode: stateCode,
        pickup: pickup,
      );
    }
  }

  Future<void> showStateNotLiveDialog({
    required String stateCode,
    required bool pickup,
  }) async {
    final String name = stateName(stateCode);

    final String message = stateUnavailableMessage(
      stateCode,
    );

    await showDialog<void>(
      context: context,
      builder: (
        BuildContext dialogContext,
      ) {
        return AlertDialog(
          icon: const Icon(
            Icons.location_off_outlined,
            color: Colors.orange,
            size: 50,
          ),
          title: Text(
            '$name is Not Live Yet',
            textAlign: TextAlign.center,
          ),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                message,
                textAlign: TextAlign.center,
                style: const TextStyle(
                  height: 1.5,
                ),
              ),
              const SizedBox(
                height: 14,
              ),
              Text(
                pickup
                    ? 'You cannot create a pickup request from this state yet.'
                    : 'You cannot create a delivery request to this state yet.',
                textAlign: TextAlign.center,
                style: const TextStyle(
                  color: ServicePayColors.muted,
                  fontSize: 13,
                  height: 1.4,
                ),
              ),
            ],
          ),
          actionsAlignment: MainAxisAlignment.center,
          actions: [
            FilledButton(
              onPressed: () {
                Navigator.pop(
                  dialogContext,
                );
              },
              style: FilledButton.styleFrom(
                backgroundColor: ServicePayColors.accent, foregroundColor: ServicePayColors.onAccent,
              ),
              child: const Text(
                'Okay',
              ),
            ),
          ],
        );
      },
    );
  }

  bool validateSelectedStates() {
    if (selectedPickupStateCode.isEmpty) {
      showMessage(
        'Please select the pickup state.',
      );

      return false;
    }

    if (selectedDeliveryStateCode.isEmpty) {
      showMessage(
        'Please select the destination state.',
      );

      return false;
    }

    if (!isStateLive(
      selectedPickupStateCode,
    )) {
      showStateNotLiveDialog(
        stateCode: selectedPickupStateCode,
        pickup: true,
      );

      return false;
    }

    if (!isStateLive(
      selectedDeliveryStateCode,
    )) {
      showStateNotLiveDialog(
        stateCode: selectedDeliveryStateCode,
        pickup: false,
      );

      return false;
    }

    return true;
  }

  // Optional details Head Office may price separately.
  String _packageCategory = 'GENERAL';
  final TextEditingController _packageWeightController = TextEditingController();
  // The exact total the customer accepted when it differs from the standard fee.
  double? _quotedFee;

  Future<bool> _confirmQuotedFee(double total) async =>
      await showDialog<bool>(
        context: context,
        builder: (BuildContext context) => AlertDialog(
          title: const Text('Confirm delivery price'),
          content: Text('The complete price for this parcel is ₦${total.toStringAsFixed(2)}. It will be debited from your wallet.'),
          actions: <Widget>[
            TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('Cancel')),
            FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('Confirm Price')),
          ],
        ),
      ) ??
      false;

  Future<void> createDelivery() async {
    if (!_prohibitedItemsAccepted) {
      showMessage(ProhibitedItemsCompliance.requiredErrorMessage);
      return;
    }
    if (isLoadingPrice || deliveryPrice == null || deliveryPriceVersion == null) {
      await loadDeliveryPrice();
      return;
    }
    FocusScope.of(context).unfocus();

    if (!(formKey.currentState?.validate() ?? false)) {
      return;
    }
    if (!validateSelectedStates()) {
      return;
    }

    final String token = await getSavedToken();

    if (token.isEmpty) {
      showMessage(
        'Your login session has expired. Please log in again.',
      );

      return;
    }

    setState(() {
      isLoading = true;
    });

    Map<String, Object?> magicFields = const <String, Object?>{};
    String? magicOwner;
    if (widget.magicMode) {
      magicOwner = SavedNumbersCache.ownerForToken(token);
      if (magicOwner == null) {
        setState(() => isLoading = false);
        showMessage('Your login session could not be confirmed. Please log in again.');
        return;
      }
      final Map<String, Object?>? approved = await _magicReviewAndAuthorize();
      if (approved == null) {
        if (mounted) setState(() => isLoading = false);
        return;
      }
      // The session must be unchanged after the review and PIN dialogs.
      if (!await _sameSession(token)) {
        if (mounted) setState(() => isLoading = false);
        showMessage('Your session changed. Nothing was sent.');
        return;
      }
      magicFields = approved;
    }

    try {
      final String idempotencyKey;
      if (widget.magicMode) {
        final String? durable = await _persistMagicRequest(magicOwner!);
        if (durable == null) return; // message already shown, nothing sent
        // Final check immediately before dispatch.
        if (!await _sameSession(token)) {
          showMessage('Your session changed. Nothing was sent.');
          return;
        }
        idempotencyKey = durable;
      } else {
        idempotencyKey = await getDeliveryIdempotencyKey();
      }
      final http.Response response = await _httpClient
          .post(
            Uri.parse(
              widget.magicMode ? '$baseUrl/magic/delivery' : '$baseUrl/delivery',
            ),
            headers: {
              'Accept': 'application/json',
              'Content-Type': 'application/json',
              'Authorization': 'Bearer $token',
              'Idempotency-Key': idempotencyKey,
            },
            body: jsonEncode({
              'pickupState': selectedPickupStateCode,
              'deliveryState': selectedDeliveryStateCode,
              'pickupAddress': pickupController.text.trim(),
              'deliveryAddress': deliveryController.text.trim(),
              'senderName': senderNameController.text.trim(),
              'senderPhone': senderPhoneController.text.trim(),
              'receiverName': receiverNameController.text.trim(),
              'receiverPhone': receiverPhoneController.text.trim(),
              'packageDescription': packageDescriptionController.text.trim(),
              'deliveryPriceVersion': deliveryPriceVersion,
              if (_packageCategory != 'GENERAL') 'packageCategory': _packageCategory,
              if (double.tryParse(_packageWeightController.text.trim()) != null)
                'packageWeight': double.parse(_packageWeightController.text.trim()),
              if (_quotedFee != null) 'quotedFee': _quotedFee,
              'prohibitedItemsDeclarationAccepted': _prohibitedItemsAccepted,
              'prohibitedItemsDeclaration': <String, dynamic>{
                'accepted': _prohibitedItemsAccepted,
                'version': ProhibitedItemsCompliance.declarationVersion,
                'channel': kIsWeb ? 'CUSTOMER_WEB' : 'CUSTOMER_ANDROID',
              },
              ...magicFields,
            }),
          )
          .timeout(
            const Duration(
              seconds: 40,
            ),
          );

      final Map<String, dynamic> priced = response.statusCode == 409 ? decodeResponse(response) : <String, dynamic>{};
      final double? total = double.tryParse('${priced['total']}');
      if (priced['code'] == 'DELIVERY_PRICE_CHANGED' && total != null && total != _quotedFee && !widget.magicMode && mounted) {
        if (await _confirmQuotedFee(total) && mounted) {
          _quotedFee = total;
          await createDelivery();
          _quotedFee = null;
        }
        return;
      }

      if (response.statusCode == 200 || response.statusCode == 201) {
        final Map<String, dynamic> root = decodeResponse(response);
        if (widget.magicMode) {
          await _clearMagicRequest(magicOwner!);
        } else {
          await clearDeliveryIdempotencyKey();
        }

        final Map<String, dynamic> delivery = mapFromDynamic(
          root['delivery'] ??
              mapFromDynamic(
                root['data'],
              )['delivery'],
        );

        final String trackingNumber = text(
          delivery['trackingNumber'],
        );
        final double? savedDeliveryFee =
            double.tryParse('${delivery['deliveryFee']}');
        final String confirmedFee = savedDeliveryFee != null &&
                savedDeliveryFee.isFinite && savedDeliveryFee > 0
            ? 'Delivery Fee: ${NumberFormat.currency(locale: 'en_NG', symbol: '₦', decimalDigits: 2).format(savedDeliveryFee)}'
            : 'View Delivery History for the saved delivery fee.';

        if (!mounted) {
          return;
        }

        await showDialog<void>(
          context: context,
          barrierDismissible: false,
          builder: (
            BuildContext dialogContext,
          ) {
            return AlertDialog(
              icon: const Icon(
                Icons.check_circle,
                color: ServicePayColors.accent,
                size: 58,
              ),
              title: const Text(
                'Request Created',
                textAlign: TextAlign.center,
              ),
              content: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  const Text(
                    'Your delivery request has been submitted successfully.',
                    textAlign: TextAlign.center,
                  ),
                  const SizedBox(
                    height: 14,
                  ),
                  Text(
                    confirmedFee,
                    textAlign: TextAlign.center,
                    style: const TextStyle(
                      color: ServicePayColors.accent,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                  if (trackingNumber.isNotEmpty) ...[
                    const SizedBox(
                      height: 18,
                    ),
                    const Text(
                      'Tracking Number',
                      style: TextStyle(
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(
                      height: 6,
                    ),
                    SelectableText(
                      trackingNumber,
                      textAlign: TextAlign.center,
                      style: const TextStyle(
                        fontWeight: FontWeight.w800,
                        fontSize: 16,
                        color: ServicePayColors.accent,
                      ),
                    ),
                  ],
                ],
              ),
              actionsAlignment: MainAxisAlignment.center,
              actions: [
                FilledButton(
                  onPressed: () {
                    Navigator.pop(
                      dialogContext,
                    );
                  },
                  style: FilledButton.styleFrom(
                    backgroundColor: ServicePayColors.accent, foregroundColor: ServicePayColors.onAccent,
                  ),
                  child: const Text(
                    'Done',
                  ),
                ),
              ],
            );
          },
        );

        if (mounted) {
          await autoPrintIfEnabled(
            context,
            client: PrintClient(scope: 'delivery', tokenLoader: SessionStore.readToken),
            deliveryId: delivery['_id']?.toString() ?? '',
            tracking: trackingNumber,
          );
        }

        if (mounted) {
          Navigator.pop(
            context,
            true,
          );
        }
      } else {
        if (decodeResponse(response)['code'] == 'DELIVERY_PRICE_CHANGED') {
          await loadDeliveryPrice();
        }
        final String message = getErrorMessage(response);
        if (response.statusCode >= 400 &&
            response.statusCode < 500 &&
            response.statusCode != 408 &&
            response.statusCode != 409) {
          if (widget.magicMode) {
            await _clearMagicRequest(magicOwner!);
          } else {
            await clearDeliveryIdempotencyKey();
          }
        }

        showMessage(
          message,
        );
      }
    } on TimeoutException {
      showMessage(
        'The server took too long to respond. Please try again.',
      );
    } on http.ClientException {
      showMessage(
        'Unable to connect to the ServicePay server.',
      );
    } catch (error) {
      showMessage(
        'Unable to create the delivery request. Please try again.',
      );
    } finally {
      if (mounted) {
        setState(() {
          isLoading = false;
        });
      }
    }
  }

  static const String magicPendingPrefix = 'delivery_magic_pending_v2';

  Future<bool> _sameSession(String token) async {
    try {
      return (await SessionStore.readToken())?.trim() == token;
    } catch (_) {
      return false;
    }
  }

  /// SHA-256 digest of every mutable request field (never the PIN), so
  /// addresses and names are not stored in plaintext.
  String _magicFingerprint() => sha256
      .convert(utf8.encode(jsonEncode(<Object?>[
        selectedPickupStateCode,
        selectedDeliveryStateCode,
        pickupController.text.trim(),
        deliveryController.text.trim(),
        senderNameController.text.trim(),
        senderPhoneController.text.trim(),
        receiverNameController.text.trim(),
        receiverPhoneController.text.trim(),
        packageDescriptionController.text.trim(),
        deliveryPrice,
        deliveryPriceVersion,
      ])))
      .toString();

  /// Durably (re)persists the retained key + fingerprint for the token owner
  /// before EVERY Magic POST. Returns the key, or null (nothing may be sent)
  /// when persistence fails or an unresolved request has different details.
  /// A retained key is never replaced: only success or a terminal 4xx clears.
  Future<String?> _persistMagicRequest(String owner) async {
    try {
      final SharedPreferences preferences = await SharedPreferences.getInstance();
      final String slot = '$magicPendingPrefix-$owner';
      final String fp = _magicFingerprint();
      String key;
      final String? raw = preferences.getString(slot);
      if (raw != null) {
        final Object? stored = jsonDecode(raw);
        if (stored is! Map ||
            stored['key'] is! String ||
            !RegExp(r'^[a-f0-9]{48}$').hasMatch(stored['key'] as String)) {
          showMessage('A previous delivery request could not be verified. '
              'Check Delivery History before sending another.');
          return null;
        }
        if (stored['fp'] != fp) {
          showMessage('An earlier delivery request with different details is '
              'still unresolved. Check Delivery History before sending another.');
          return null;
        }
        key = stored['key'] as String;
      } else {
        final Random random = Random.secure();
        key = List<int>.generate(24, (_) => random.nextInt(256))
            .map((int b) => b.toRadixString(16).padLeft(2, '0'))
            .join();
      }
      final String record = jsonEncode(<String, String>{'key': key, 'fp': fp});
      final bool ok = await preferences.setString(slot, record);
      if (!ok || preferences.getString(slot) != record) {
        throw StateError('not persisted');
      }
      return key;
    } catch (_) {
      showMessage('This request could not be saved safely on this device. '
          'Nothing was sent. Please try again.');
      return null;
    }
  }

  Future<void> _clearMagicRequest(String owner) async {
    try {
      final SharedPreferences preferences = await SharedPreferences.getInstance();
      await preferences.remove('$magicPendingPrefix-$owner');
    } catch (_) {
      // Retained key stays bound; a later identical retry reuses it.
    }
  }

  /// Explicit fee review then the existing secure PIN dialog. The PIN is sent
  /// only to the server for verification; nothing is verified on the client.
  Future<Map<String, Object?>?> _magicReviewAndAuthorize() async {
    final double? fee = deliveryPrice;
    final int? version = deliveryPriceVersion;
    if (fee == null || version == null) return null;
    final String feeText = NumberFormat.currency(
            locale: 'en_NG', symbol: '\u20A6', decimalDigits: 2)
        .format(fee);
    final bool? confirmed = await showDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (BuildContext dialogContext) => AlertDialog(
        title: const Text('Review delivery'),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text('From: ${pickupController.text.trim()}'),
            const SizedBox(height: 6),
            Text('To: ${deliveryController.text.trim()}'),
            const SizedBox(height: 6),
            Text('Recipient: ${receiverNameController.text.trim()}, '
                '${receiverPhoneController.text.trim()}'),
            const SizedBox(height: 6),
            Text('Package: ${packageDescriptionController.text.trim()}'),
            const SizedBox(height: 12),
            Text('Total charge from wallet: $feeText',
                key: const Key('magic-delivery-fee'),
                style: const TextStyle(fontWeight: FontWeight.w800)),
            const SizedBox(height: 6),
            const Text('A rider is assigned by ServicePay after the request '
                'is accepted. You will see the real status in Delivery History.'),
          ],
        ),
        actions: <Widget>[
          TextButton(
              onPressed: () => Navigator.pop(dialogContext, false),
              child: const Text('Cancel')),
          FilledButton(
              key: const Key('magic-delivery-confirm'),
              onPressed: () => Navigator.pop(dialogContext, true),
              child: const Text('Confirm and enter PIN')),
        ],
      ),
    );
    if (confirmed != true || !mounted) return null;
    final String? pin = await showFeatureTransactionPinDialog(
      context,
      message: 'Enter your 4-digit transaction PIN to pay $feeText for this delivery.',
    );
    if (pin == null || pin.isEmpty) return null;
    return <String, Object?>{
      'confirmed': true,
      'transactionPin': pin,
      'confirmedDeliveryFee': fee,
      'confirmedPricingVersion': version,
    };
  }

  String? validateRequired(
    String? value,
    String fieldName,
  ) {
    if (value == null || value.trim().isEmpty) {
      return 'Please enter $fieldName.';
    }

    return null;
  }

  String? validatePhone(
    String? value,
  ) {
    final String phone = value?.replaceAll(
          RegExp(r'\s+'),
          '',
        ) ??
        '';

    if (phone.isEmpty) {
      return 'Please enter a phone number.';
    }

    if (!RegExp(
      r'^[0-9+]{10,15}$',
    ).hasMatch(phone)) {
      return 'Please enter a valid phone number.';
    }

    return null;
  }

  Widget buildSectionTitle(
    String title,
  ) {
    return Padding(
      padding: const EdgeInsets.only(
        top: 8,
        bottom: 12,
      ),
      child: Text(
        title,
        style: const TextStyle(
          fontSize: 17,
          fontWeight: FontWeight.w700,
          color: Color(0xFFA0B6E3),
        ),
      ),
    );
  }

  Widget buildStateDropdown({
    required String label,
    required String selectedValue,
    required IconData icon,
    required bool pickup,
  }) {
    return Padding(
      padding: const EdgeInsets.only(
        bottom: 14,
      ),
      child: DropdownButtonFormField<String>(
        value: selectedValue.isEmpty ? null : selectedValue,
        isExpanded: true,
        decoration: InputDecoration(
          labelText: label,
          prefixIcon: Icon(
            icon,
          ),
          filled: true,
          fillColor: ServicePayColors.surface,
          border: OutlineInputBorder(
            borderRadius: BorderRadius.circular(
              14,
            ),
          ),
          enabledBorder: OutlineInputBorder(
            borderRadius: BorderRadius.circular(
              14,
            ),
            borderSide: BorderSide(
              color: ServicePayColors.border,
            ),
          ),
          focusedBorder: OutlineInputBorder(
            borderRadius: BorderRadius.circular(
              14,
            ),
            borderSide: const BorderSide(
              color: primaryBlue,
              width: 1.5,
            ),
          ),
        ),
        items: deliveryStates.map(
          (
            Map<String, dynamic> state,
          ) {
            final String code = text(
              state['stateCode'],
            );

            final String name = text(
              state['stateName'],
              fallback: code,
            );

            final bool live = state['isLive'] == true;

            return DropdownMenuItem<String>(
              value: code,
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      name,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  const SizedBox(
                    width: 8,
                  ),
                  Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 7,
                      vertical: 3,
                    ),
                    decoration: BoxDecoration(
                      color: live
                          ? Colors.green.withValues(
                              alpha: 0.12,
                            )
                          : Colors.orange.withValues(
                              alpha: 0.12,
                            ),
                      borderRadius: BorderRadius.circular(
                        20,
                      ),
                    ),
                    child: Text(
                      live ? 'LIVE' : 'NOT LIVE',
                      style: TextStyle(
                        color: live
                            ? ServicePayColors.accent
                            : Colors.orange.shade800,
                        fontSize: 9,
                        fontWeight: FontWeight.w800,
                      ),
                    ),
                  ),
                ],
              ),
            );
          },
        ).toList(),
        onChanged: isLoading || isLoadingCoverage || coverageError.isNotEmpty
            ? null
            : (String? value) {
                if (value == null || value.isEmpty) {
                  return;
                }

                handleStateSelection(
                  stateCode: value,
                  pickup: pickup,
                );
              },
        validator: (
          String? value,
        ) {
          if (value == null || value.isEmpty) {
            return 'Please select ${label.toLowerCase()}.';
          }

          if (!isStateLive(value)) {
            return '${stateName(value)} is not live yet.';
          }

          return null;
        },
      ),
    );
  }

  Widget buildTextField({
    required TextEditingController controller,
    required String label,
    required IconData icon,
    String? hint,
    int maxLines = 1,
    TextInputType keyboardType = TextInputType.text,
    String? Function(String?)? validator,
  }) {
    return Padding(
      padding: const EdgeInsets.only(
        bottom: 14,
      ),
      child: TextFormField(
        controller: controller,
        maxLines: maxLines,
        keyboardType: keyboardType,
        validator: validator ??
            (
              String? value,
            ) =>
                validateRequired(
                  value,
                  label.toLowerCase(),
                ),
        decoration: InputDecoration(
          labelText: label,
          hintText: hint,
          prefixIcon: maxLines == 1 ? Icon(icon) : null,
          alignLabelWithHint: maxLines > 1,
          filled: true,
          fillColor: ServicePayColors.surface,
          border: OutlineInputBorder(
            borderRadius: BorderRadius.circular(
              14,
            ),
            borderSide: BorderSide(
              color: ServicePayColors.border,
            ),
          ),
          enabledBorder: OutlineInputBorder(
            borderRadius: BorderRadius.circular(
              14,
            ),
            borderSide: BorderSide(
              color: ServicePayColors.border,
            ),
          ),
          focusedBorder: OutlineInputBorder(
            borderRadius: BorderRadius.circular(
              14,
            ),
            borderSide: const BorderSide(
              color: primaryBlue,
              width: 1.5,
            ),
          ),
        ),
      ),
    );
  }

  Widget buildCoverageLoadingCard() {
    if (isLoadingCoverage) {
      return Container(
        width: double.infinity,
        margin: const EdgeInsets.only(
          bottom: 16,
        ),
        padding: const EdgeInsets.all(
          16,
        ),
        decoration: BoxDecoration(
          color: const Color(0xFF162D4B),
          borderRadius: BorderRadius.circular(
            14,
          ),
        ),
        child: const Row(
          children: [
            SizedBox(
              width: 23,
              height: 23,
              child: CircularProgressIndicator(
                strokeWidth: 2.4,
              ),
            ),
            SizedBox(width: 12),
            Expanded(
              child: Text(
                'Loading ServicePay Delivery Coverage...',
              ),
            ),
          ],
        ),
      );
    }

    if (coverageError.isNotEmpty) {
      return Container(
        width: double.infinity,
        margin: const EdgeInsets.only(
          bottom: 16,
        ),
        padding: const EdgeInsets.all(
          16,
        ),
        decoration: BoxDecoration(
          color: Colors.red.withValues(
            alpha: 0.08,
          ),
          borderRadius: BorderRadius.circular(
            14,
          ),
          border: Border.all(
            color: Colors.red.withValues(
              alpha: 0.25,
            ),
          ),
        ),
        child: Column(
          children: [
            Text(
              coverageError,
              textAlign: TextAlign.center,
              style: const TextStyle(
                color: Color(0xFFF9928B),
              ),
            ),
            const SizedBox(
              height: 10,
            ),
            FilledButton.icon(
              onPressed: loadDeliveryCoverage,
              icon: const Icon(
                Icons.refresh_rounded,
              ),
              label: const Text(
                'Try Again',
              ),
            ),
          ],
        ),
      );
    }

    final int liveCount = deliveryStates
        .where(
          (
            Map<String, dynamic> state,
          ) =>
              state['isLive'] == true,
        )
        .length;

    return Container(
      width: double.infinity,
      margin: const EdgeInsets.only(
        bottom: 16,
      ),
      padding: const EdgeInsets.all(
        14,
      ),
      decoration: BoxDecoration(
        color: liveCount > 0
            ? Colors.green.withValues(
                alpha: 0.08,
              )
            : Colors.orange.withValues(
                alpha: 0.08,
              ),
        borderRadius: BorderRadius.circular(
          14,
        ),
        border: Border.all(
          color: liveCount > 0
              ? Colors.green.withValues(
                  alpha: 0.25,
                )
              : Colors.orange.withValues(
                  alpha: 0.25,
                ),
        ),
      ),
      child: Row(
        children: [
          Icon(
            liveCount > 0 ? Icons.check_circle_outline : Icons.info_outline,
            color: liveCount > 0 ? ServicePayColors.accent : Colors.orange,
          ),
          const SizedBox(
            width: 10,
          ),
          Expanded(
            child: Text(
              liveCount > 0
                  ? 'ServicePay Delivery is currently live in $liveCount location${liveCount == 1 ? '' : 's'}.'
                  : 'ServicePay Delivery has not been activated in any state yet.',
              style: const TextStyle(
                height: 1.4,
                fontWeight: FontWeight.w600,
              ),
            ),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(
    BuildContext context,
  ) {
    return Scaffold(
      backgroundColor: ServicePayColors.canvas,
      appBar: AppBar(
        title: const Text(
          'Create Delivery Request',
          style: TextStyle(
            fontWeight: FontWeight.w700,
          ),
        ),
        centerTitle: true,
        backgroundColor: ServicePayColors.brand,
        foregroundColor: Colors.white,
        elevation: 0,
      ),
      body: SafeArea(
        child: Form(
          key: formKey,
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(
              18,
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Container(
                  width: double.infinity,
                  padding: const EdgeInsets.all(
                    17,
                  ),
                  decoration: BoxDecoration(
                    color: ServicePayColors.surface,
                    borderRadius: BorderRadius.circular(
                      16,
                    ),
                  ),
                  child: const Row(
                    children: [
                      Icon(
                        Icons.local_shipping_outlined,
                        color: ServicePayColors.accent,
                        size: 30,
                      ),
                      SizedBox(
                        width: 13,
                      ),
                      Expanded(
                        child: Text(
                          'Enter the pickup and receiver details below. '
                          'Your request will be reviewed and assigned to a rider.',
                          style: TextStyle(
                            color: Color(
                              0xFF1E3A5F,
                            ),
                            height: 1.4,
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(
                  height: 18,
                ),
                Card(
                  margin: const EdgeInsets.only(bottom: 8),
                  elevation: 0,
                  color: ServicePayColors.surface,
                  shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(14),
                  ),
                  child: CheckboxListTile(
                    value: useProfileDetails,
                    onChanged: isLoading
                        ? null
                        : (bool? value) {
                            if (value == true) {
                              applyProfileDetails();
                            } else {
                              setState(() {
                                useProfileDetails = false;
                              });
                            }
                          },
                    secondary: const Icon(
                      Icons.person_pin_circle_outlined,
                      color: ServicePayColors.accent,
                    ),
                    title: const Text(
                      'Use my profile details',
                      style: TextStyle(fontWeight: FontWeight.w700),
                    ),
                    subtitle: const Text(
                      'Automatically fill in your pickup name, phone number, and address.',
                    ),
                    controlAffinity: ListTileControlAffinity.trailing,
                    contentPadding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 4,
                    ),
                    activeColor: ServicePayColors.accent,
                  ),
                ),
                buildSectionTitle(
                  'Delivery Coverage',
                ),
                buildCoverageLoadingCard(),
                buildStateDropdown(
                  label: 'Pickup State',
                  selectedValue: selectedPickupStateCode,
                  icon: Icons.location_on_outlined,
                  pickup: true,
                ),
                buildStateDropdown(
                  label: 'Destination State',
                  selectedValue: selectedDeliveryStateCode,
                  icon: Icons.flag_outlined,
                  pickup: false,
                ),
                buildSectionTitle(
                  'Pickup Details',
                ),
                buildTextField(
                  controller: senderNameController,
                  label: 'Pickup Name',
                  icon: Icons.person_outline,
                ),
                buildTextField(
                  controller: senderPhoneController,
                  label: 'Pickup Phone Number',
                  icon: Icons.phone_outlined,
                  keyboardType: TextInputType.phone,
                  validator: validatePhone,
                ),
                buildTextField(
                  controller: pickupController,
                  label: 'Pickup Address',
                  icon: Icons.location_on_outlined,
                  hint: 'Enter the full pickup address',
                  maxLines: 2,
                ),
                buildSectionTitle(
                  'Receiver Information',
                ),
                buildTextField(
                  controller: receiverNameController,
                  label: 'Receiver Name',
                  icon: Icons.person_pin_outlined,
                ),
                buildTextField(
                  controller: receiverPhoneController,
                  label: 'Receiver Phone',
                  icon: Icons.phone_android_outlined,
                  keyboardType: TextInputType.phone,
                  validator: validatePhone,
                ),
                buildTextField(
                  controller: deliveryController,
                  label: 'Receiver Address',
                  icon: Icons.flag_circle_outlined,
                  hint: 'Enter the full receiver address',
                  maxLines: 2,
                ),
                buildTextField(
                  controller: packageDescriptionController,
                  label: 'Delivery Note / Item Description',
                  icon: Icons.description_outlined,
                  hint: 'Optional instructions or item details',
                  maxLines: 3,
                  validator: (_) => null,
                ),
                DropdownButtonFormField<String>(
                  value: _packageCategory,
                  isExpanded: true,
                  decoration: const InputDecoration(labelText: 'Package type', border: OutlineInputBorder()),
                  items: const <String>['GENERAL', 'DOCUMENTS', 'ELECTRONICS', 'FASHION', 'FOOD', 'PHARMACEUTICALS', 'SPARE_PARTS', 'FRAGILE']
                      .map((String c) => DropdownMenuItem<String>(value: c, child: Text(c.replaceAll('_', ' '))))
                      .toList(),
                  onChanged: (String? v) => setState(() => _packageCategory = v ?? 'GENERAL'),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: _packageWeightController,
                  keyboardType: const TextInputType.numberWithOptions(decimal: true),
                  decoration: const InputDecoration(labelText: 'Weight in kg (optional)', border: OutlineInputBorder()),
                ),
                const SizedBox(height: 10),
                Card(
                  margin: const EdgeInsets.only(top: 4, bottom: 16),
                  elevation: 0,
                  color: ServicePayColors.brandSoft,
                  shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(14),
                  ),
                  child: ListTile(
                    subtitle: priceError.isEmpty ? null : Text(priceError),
                    leading: Icon(
                      Icons.payments_outlined,
                      color: ServicePayColors.accent,
                    ),
                    title: Text(
                      'Delivery Fee',
                      style: TextStyle(fontWeight: FontWeight.w700),
                    ),
                    trailing: isLoadingPrice
                        ? const SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2))
                        : deliveryPrice == null
                        ? TextButton(onPressed: loadDeliveryPrice, child: const Text('Retry price'))
                        : Text(
                      NumberFormat.currency(locale: 'en_NG', symbol: '₦', decimalDigits: 2).format(deliveryPrice),
                      style: const TextStyle(
                        color: ServicePayColors.accent,
                        fontSize: 17,
                        fontWeight: FontWeight.w800,
                      ),
                    ),
                  ),
                ),
                const SizedBox(
                  height: 12,
                ),
                ProhibitedItemsDeclarationCheckbox(
                  value: _prohibitedItemsAccepted,
                  onChanged: (bool checked) =>
                      setState(() => _prohibitedItemsAccepted = checked),
                ),
                const SizedBox(
                  height: 12,
                ),
                SizedBox(
                  width: double.infinity,
                  height: 54,
                  child: FilledButton.icon(
                    onPressed: isLoading ||
                            isLoadingPrice ||
                            deliveryPrice == null ||
                            !_prohibitedItemsAccepted
                        ? null
                        : createDelivery,
                    icon: isLoading
                        ? const SizedBox(
                            width: 22,
                            height: 22,
                            child: CircularProgressIndicator(
                              strokeWidth: 2.5,
                              color: Colors.white,
                            ),
                          )
                        : const Icon(
                            Icons.send_rounded,
                          ),
                    label: Text(
                      isLoading ? 'Submitting...' : 'Request Delivery',
                      style: const TextStyle(
                        fontSize: 16,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    style: FilledButton.styleFrom(
                      backgroundColor: ServicePayColors.accent, foregroundColor: ServicePayColors.onAccent,
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(
                          14,
                        ),
                      ),
                    ),
                  ),
                ),
                const SizedBox(
                  height: 16,
                ),
                Center(
                  child: Text(
                    deliveryPrice == null
                        ? 'The current Admin-configured delivery fee must load before you can submit.'
                        : 'The current delivery fee of ${NumberFormat.currency(locale: 'en_NG', symbol: '₦', decimalDigits: 2).format(deliveryPrice)} will be debited from your wallet.',
                    textAlign: TextAlign.center,
                    style: const TextStyle(
                      fontSize: 12,
                      color: Color(
                        0xFF6B7280,
                      ),
                      height: 1.4,
                    ),
                  ),
                ),
                const SizedBox(
                  height: 22,
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
