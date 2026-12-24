import 'widgets/secret_visibility.dart';
import 'dart:async';
import 'dart:developer' as developer;

import 'package:flutter/material.dart';
import 'magic/magic_prefill.dart';
import 'widgets/servicepay_brand_logo.dart';
import 'widgets/pending_purchase_warning.dart';
import 'servicepay_theme.dart';

import 'services/api_service.dart';
import 'services/data_purchase_intent.dart';
import 'services/data_status_poller.dart';
import 'services/data_phone.dart';
import 'services/phone_network_suggestion.dart';
import 'receipt_screen.dart';
import 'widgets/saved_beneficiaries.dart';
import 'widgets/purchase_processing.dart';
import 'widgets/beneficiary_phone_entry.dart';

class DataScreen extends StatefulWidget {
  const DataScreen(
      {super.key,
      this.purchaseIntent,
      this.loadPlans,
      this.purchase,
      this.statusQuery,
      this.pendingContext,
      this.loadBeneficiaries,
      this.saveBeneficiary,
      this.businessKind,
      this.contactPicker,
      this.magicPrefill});
  /// Optional reviewed Magic suggestion. Never auto-submits.
  final MagicPurchasePrefill? magicPrefill;
  final String? businessKind;
  final BeneficiaryLoader? loadBeneficiaries;
  final BeneficiarySaver? saveBeneficiary;
  final DataPurchaseIntent? purchaseIntent;
  final Future<Map<String, dynamic>> Function(String network)? loadPlans;
  final Future<Map<String, dynamic>> Function(Map<String, dynamic> input)?
      purchase;
  final Future<Map<String, dynamic>> Function(String key, bool recordedOnly)?
      statusQuery;
  final PendingPurchaseContextLoader? pendingContext;
  final ContactPhonePicker? contactPicker;

  @override
  State<DataScreen> createState() => _DataScreenState();
}

class _DataScreenState extends State<DataScreen> {
  static const Color primaryGreen = ServicePayColors.brand;

  static const Color softGreen = ServicePayColors.brandSoft;

  final TextEditingController phoneController = TextEditingController();
  final FocusNode _phoneFocus = FocusNode();

  final List<String> networks = const <String>[
    'MTN',
    'Airtel',
    'Glo',
    '9mobile',
  ];

  String selectedNetwork = 'MTN';
  String selectedCategory = 'All';

  List<Map<String, dynamic>> dataPlans = <Map<String, dynamic>>[];

  bool isLoadingPlans = true;
  int _catalogGeneration = 0;
  bool isBuyingData = false;
  late final DataPurchaseIntent _purchaseIntent;
  late final PhoneNetworkSuggestionController _networkSuggestions;
  late final ContactPhonePicker _contactPicker;
  PurchasePhase _phase = PurchasePhase.idle;
  String? _pendingKey;
  DataStatusPoller? _statusPoller;

  void _watchSubmittedRequest({
    required String network,
    required String phone,
    required String code,
    required String name,
    required double price,
  }) {
    final key = _pendingKey;
    if (key == null || !mounted) return;
    _statusPoller?.stop();
    _statusPoller = DataStatusPoller(
      query: widget.statusQuery ??
          (key, recordedOnly) =>
              ApiService.dataPurchaseStatus(key, recordedOnly: recordedOnly),
      isVisible: () => mounted &&
          _pendingKey == key &&
          WidgetsBinding.instance.lifecycleState == AppLifecycleState.resumed &&
          (ModalRoute.of(context)?.isCurrent ?? true),
      onResult: (result) async {
        // HTTP/authentication failures are never evidence of a terminal result.
        final httpStatus = result['httpStatus'];
        if (result['authenticationRequired'] == true ||
            (httpStatus is int && (httpStatus < 200 || httpStatus >= 300))) {
          return false;
        }
        final outcome = purchaseOutcome(result);
        if (outcome != PurchasePhase.success && outcome != PurchasePhase.failed) {
          return false;
        }
        await _presentDataResult(result, network: network, phone: phone,
            code: code, name: name, price: price, automatic: true);
        return true;
      },
    )..start(key);
  }

  String plansError = '';

  @override
  void initState() {
    super.initState();
    _purchaseIntent = widget.purchaseIntent ?? DataPurchaseIntent();
    final MagicPurchasePrefill? magic = widget.magicPrefill;
    if (magic != null) {
      if (magic.safeNetwork != null) selectedNetwork = magic.safeNetwork!;
      if (magic.safePhone != null) phoneController.text = magic.safePhone!;
    }
    _contactPicker = widget.contactPicker ?? ContactPhonePicker();
    _networkSuggestions = PhoneNetworkSuggestionController(
      phoneController: phoneController,
      onSuggestion: (network) async {
        if (!mounted ||
            !networks.contains(network) ||
            network == selectedNetwork) {
          return;
        }
        setState(() => selectedNetwork = network);
        await loadDataPlans();
      },
    );
    loadDataPlans();
  }

  @override
  void dispose() {
    _statusPoller?.stop();
    _networkSuggestions.dispose();
    phoneController.dispose();
    _phoneFocus.dispose();
    super.dispose();
  }

  bool get isBusy => isLoadingPlans || isBuyingData;

  int comparePlans(Map<String, dynamic> a, Map<String, dynamic> b) {
    double volume(Map<String, dynamic> plan) {
      final match =
          RegExp(r'(\d+(?:\.\d+)?)\s*(MB|GB|TB)', caseSensitive: false)
              .firstMatch(getPlanName(plan));
      if (match == null) return double.infinity;
      final size = double.parse(match.group(1)!);
      return size *
          (match.group(2)!.toUpperCase() == 'TB'
              ? 1024 * 1024
              : match.group(2)!.toUpperCase() == 'GB'
                  ? 1024
                  : 1);
    }

    final byVolume = volume(a).compareTo(volume(b));
    return byVolume != 0
        ? byVolume
        : parseAmount(a['price']).compareTo(parseAmount(b['price']));
  }

  double parseAmount(dynamic amount) {
    final String value =
        amount.toString().replaceAll('₦', '').replaceAll(',', '').trim();

    return double.tryParse(value) ?? 0;
  }

  String formatAmount(dynamic amount) {
    final double value = parseAmount(amount);

    if (value == value.roundToDouble()) {
      return value.toStringAsFixed(0);
    }

    return value.toStringAsFixed(2);
  }

  String getPlanCode(
    Map<String, dynamic> plan,
  ) {
    return plan['code']?.toString().trim() ??
        plan['id']?.toString().trim() ??
        '';
  }

  String getPlanName(
    Map<String, dynamic> plan,
  ) {
    return plan['name']?.toString().trim() ??
        plan['description']?.toString().trim() ??
        'Data Plan';
  }

  String getCategory(
    Map<String, dynamic> plan,
  ) {
    final String name = getPlanName(plan).toUpperCase();

    if (name.contains('SME')) {
      return 'SME';
    }

    if (name.contains('AWOOF')) {
      return 'Awoof';
    }

    if (name.contains('DIRECT')) {
      return 'Direct';
    }

    return 'Other';
  }

  String getBundleSize(
    Map<String, dynamic> plan,
  ) {
    final String name = getPlanName(plan);

    final RegExp pattern = RegExp(
      r'(\d+(?:\.\d+)?)\s*(MB|GB|TB)',
      caseSensitive: false,
    );

    final RegExpMatch? match = pattern.firstMatch(name);

    if (match == null) {
      return name;
    }

    final String number = match.group(1) ?? '';

    final String unit = (match.group(2) ?? '').toUpperCase();

    return '$number $unit';
  }

  String getValidity(
    Map<String, dynamic> plan,
  ) {
    final String name = getPlanName(plan);

    final RegExp dayPattern = RegExp(
      r'(\d+)\s*day',
      caseSensitive: false,
    );

    final RegExpMatch? dayMatch = dayPattern.firstMatch(name);

    if (dayMatch != null) {
      final String days = dayMatch.group(1) ?? '';

      return '$days Day${days == '1' ? '' : 's'}';
    }

    if (name.toUpperCase().contains('WEEKLY')) {
      return 'Weekly';
    }

    if (name.toUpperCase().contains('MONTHLY')) {
      return 'Monthly';
    }

    if (name.toUpperCase().contains('DAILY')) {
      return 'Daily';
    }

    return '';
  }

  bool isValidPhone(String phone) {
    return RegExp(
      r'^0\d{10}$',
    ).hasMatch(phone);
  }

  List<String> get categories {
    final Set<String> found = dataPlans.map(getCategory).toSet();

    final List<String> result = <String>['All'];

    for (final String item in const <String>[
      'SME',
      'Awoof',
      'Direct',
      'Other',
    ]) {
      if (found.contains(item)) {
        result.add(item);
      }
    }

    return result;
  }

  List<Map<String, dynamic>> get visiblePlans {
    final List<Map<String, dynamic>> result = selectedCategory == 'All'
        ? List<Map<String, dynamic>>.from(
            dataPlans,
          )
        : dataPlans
            .where(
              (Map<String, dynamic> plan) =>
                  getCategory(plan) == selectedCategory,
            )
            .toList();

    result.sort(comparePlans);

    return result;
  }

  void showMessage(
    String message, {
    bool isError = false,
  }) {
    if (!mounted) return;

    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(message),
          behavior: SnackBarBehavior.floating,
          backgroundColor: isError ? Colors.red.shade700 : primaryGreen,
        ),
      );
  }

  Future<void> loadDataPlans() async {
    if (!mounted) return;
    final generation = ++_catalogGeneration;
    final network = selectedNetwork;

    setState(() {
      isLoadingPlans = true;
      plansError = '';
      dataPlans = <Map<String, dynamic>>[];
      selectedCategory = 'All';
    });

    try {
      final Map<String, dynamic> result = widget.loadPlans != null
          ? await widget.loadPlans!(network).timeout(const Duration(seconds: 8))
          : await ApiService.getDataPlans(network: network, businessKind: widget.businessKind)
              .timeout(const Duration(seconds: 8));

      if (!mounted || generation != _catalogGeneration) return;

      if (result['success'] != true) {
        setState(() {
          plansError =
              result['message']?.toString() ?? 'Unable to load data plans.';
        });
        return;
      }

      final dynamic rawPlans = result['plans'];

      final List<Map<String, dynamic>> plans = <Map<String, dynamic>>[];

      if (rawPlans is List) {
        for (final dynamic item in rawPlans) {
          if (item is Map) {
            final Map<String, dynamic> plan = Map<String, dynamic>.from(item);

            if (getPlanCode(plan).isNotEmpty &&
                parseAmount(plan['price']) > 0) {
              plans.add(plan);
            }
          }
        }
      }

      plans.sort(comparePlans);

      if (!mounted || generation != _catalogGeneration) return;

      setState(() {
        dataPlans = plans;

        if (plans.isEmpty) {
          plansError =
              'No active data plans were returned for $selectedNetwork.';
        }
      });
    } catch (error) {
      if (!mounted || generation != _catalogGeneration) return;

      setState(() {
        plansError = error.toString().replaceFirst(
              'Exception: ',
              '',
            );
      });
    } finally {
      if (mounted && generation == _catalogGeneration) {
        setState(() {
          isLoadingPlans = false;
        });
      }
    }
  }

  Future<void> buyPlan(
    Map<String, dynamic> plan,
  ) async {
    if (isBusy) return;
    // A customer's explicitly initiated independent purchase must not receive
    // another intent's foreground result. That intent remains saved in History.
    _statusPoller?.stop();

    final String phone = normalizeDataPhone(phoneController.text);

    if (!isValidPhone(phone)) {
      showMessage(
        'Please enter a valid 11-digit phone number.',
        isError: true,
      );
      return;
    }

    final String code = getPlanCode(plan);

    final String name = getPlanName(plan);

    final double price = parseAmount(plan['price']);
    final String? productQuote = plan['productQuote']?.toString();

    if (code.isEmpty || price <= 0) {
      showMessage(
        'This data plan is invalid.',
        isError: true,
      );
      return;
    }

    final String network = selectedNetwork;
    // Claim the whole confirmation flow, not just the network call: two taps
    // must never open two independent Buy dialogs.
    setState(() {
      isBuyingData = true;
      _phase = PurchasePhase.confirming;
    });
    String? preparedKey;
    try {
      final old = await _purchaseIntent.pending();
      await _purchaseIntent.retained();
      if (!mounted) return;
      bool confirmationSubmitted = false;
      final bool? confirmed = await showDialog<bool>(
        context: context,
        builder: (BuildContext dialogContext) {
          return AlertDialog(
            title: const Text(
              'Confirm Data Purchase',
            ),
            content: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text(
                  getBundleSize(plan),
                  style: const TextStyle(
                    fontSize: 20,
                    fontWeight: FontWeight.w800,
                  ),
                ),
                const SizedBox(height: 6),
                Text(name),
                const SizedBox(height: 14),
                Text(
                  'Network: $selectedNetwork',
                ),
                Text(
                  'Phone: $phone',
                ),
                const SizedBox(height: 10),
                Text(
                  '₦${formatAmount(price)}',
                  style: const TextStyle(
                    color: ServicePayColors.accent,
                    fontSize: 22,
                    fontWeight: FontWeight.w900,
                  ),
                ),
                const SizedBox(height: 10),
                const Text(
                  'Confirming authorizes ONE NEW purchase and a separate wallet charge.',
                ),
              ],
            ),
            actions: <Widget>[
              TextButton(
                onPressed: () => Navigator.pop(
                  dialogContext,
                  false,
                ),
                child: const Text('Cancel'),
              ),
              FilledButton(
                onPressed: () {
                  if (confirmationSubmitted) return;
                  confirmationSubmitted = true;
                  Navigator.pop(dialogContext, true);
                },
                child: const Text('Buy Data'),
              ),
            ],
          );
        },
      );

      if (confirmed != true || !mounted) return;
      String transactionPin = '';
      final TextEditingController transactionPinController =
          TextEditingController();
      bool pinSubmitted = false;
      final pinRoute = DialogRoute<String>(
        context: context,
        barrierDismissible: false,
        builder: (dialogContext) {
          return StatefulBuilder(builder: (dialogContext, setPinState) {
            return AlertDialog(
              title: const Text('Enter Transaction PIN'),
              content: SecretVisibility(builder: (hidden, secretToggle) => TextField(
                controller: transactionPinController,
                autofocus: true,
                obscureText: hidden,
                keyboardType: TextInputType.number,
                maxLength: 4,
                decoration: (const InputDecoration(
                  labelText: '4-digit PIN',
                  hintText: '••••',
                  counterText: '',
                  border: OutlineInputBorder(),
                )).copyWith(suffixIcon: secretToggle),
              )),
              actions: [
                TextButton(
                  onPressed: () => Navigator.of(dialogContext).pop(),
                  child: const Text('Cancel'),
                ),
                ElevatedButton(
                  onPressed: pinSubmitted
                      ? null
                      : () {
                          if (pinSubmitted) return;
                          final pin = transactionPinController.text.trim();
                          if (!RegExp(r'^\d{4}$').hasMatch(pin)) return;
                          setPinState(() => pinSubmitted = true);
                          setState(() {
                            _phase = PurchasePhase.processing;
                          });
                          Navigator.of(dialogContext).pop(
                            pin,
                          );
                        },
                  child: const Text('Confirm'),
                ),
              ],
            );
          });
        },
      );

      final String? enteredPin = await Navigator.of(context).push(pinRoute);
      pinRoute.completed.then((_) => transactionPinController.dispose());
      transactionPin = enteredPin ?? '';

      if (transactionPin.isEmpty) {
        return;
      }

      if (!RegExp(r'^\d{4}$').hasMatch(transactionPin)) {
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            const SnackBar(
              content: Text('Please enter a valid 4-digit Transaction PIN.'),
            ),
          );
        }
        return;
      }

      // Archive only after the second confirmation (PIN), immediately before
      // reserving the new purchase identity.
      if (old != null) {
        await _purchaseIntent.retainForSeparatePurchase(old['key'] as String);
        if (!mounted) return;
      }
      final String idempotencyKey = await _purchaseIntent.keyForSubmission(
        network: network,
        phone: phone,
        planCode: code,
        price: price,
        productQuote: productQuote,
        planName: name,
        preparedOnly: true,
      );
      preparedKey = idempotencyKey;
      await _purchaseIntent.markSubmitted(idempotencyKey);
      if (!mounted) return;
      setState(() => _pendingKey = idempotencyKey);
      final Map<String, dynamic> result = widget.purchase != null
          ? await widget.purchase!({
              'transactionPin': transactionPin,
              'network': network,
              'phone': phone,
              'planCode': code,
              'productQuote': productQuote,
              if (widget.businessKind != null) 'businessKind': widget.businessKind,
              'amount': price,
              'acknowledgePendingPurchase': true,
              'idempotencyKey': idempotencyKey
            }).timeout(ApiService.dataPaymentTimeout)
          : await ApiService.buyData(
              transactionPin: transactionPin,
              network: network,
              acknowledgePendingPurchase: true,
              phone: phone,
              planCode: code,
              productQuote: productQuote,
              businessKind: widget.businessKind,

              // Backward compatibility only.
              // Backend now determines real selling price.
              amount: price,
              idempotencyKey: idempotencyKey,
            ).timeout(ApiService.dataPaymentTimeout);

      await _presentDataResult(result,
          network: network, phone: phone, code: code, name: name, price: price);
      if (_phase == PurchasePhase.pending) {
        _watchSubmittedRequest(network: network, phone: phone, code: code,
            name: name, price: price);
      }
    } catch (error) {
      if (mounted) {
        setState(() {
          _phase = _pendingKey == null
              ? PurchasePhase.failed
              : PurchasePhase.pending;
        });
      }
      showMessage(error is TimeoutException && _pendingKey != null
          ? 'PROCESSING: We could not confirm the result yet. The request key is saved; check History. Do not submit again.'
          : _pendingKey == null
              ? '${error.toString().replaceFirst('Exception: ', '')} '
                  'No new purchase was started.'
              : 'PROCESSING: The request is not confirmed. Its key remains saved; check History.',
          isError: _pendingKey == null);
      if (_pendingKey != null) {
        _watchSubmittedRequest(network: network, phone: phone, code: code,
            name: name, price: price);
      }
    } finally {
      try {
        if (preparedKey != null) {
          await _purchaseIntent.cancelPreparation(preparedKey);
        }
      } finally {
        if (mounted) {
          setState(() {
            isBuyingData = false;
            if (_phase == PurchasePhase.confirming) _phase = PurchasePhase.idle;
          });
        }
      }
    }
  }

  Future<void> _presentDataResult(
    Map<String, dynamic> result, {
    required String network,
    required String phone,
    required String code,
    required String name,
    required double price,
    bool automatic = false,
  }) async {
    final responseToFrame = Stopwatch()..start();
    if (result['newRequestNotAdmitted'] == true) {
      if (_pendingKey != null) await _purchaseIntent.finish(_pendingKey!);
      if (!mounted) return;
      setState(() {
        _pendingKey = null;
        _phase = PurchasePhase.idle;
      });
      showMessage(result['message']?.toString() ??
          'No new purchase was admitted. Check History for the earlier request before trying again.');
      return;
    }
    final outcome =
        result['requestRetired'] == true && result['status'] == 'FAILED'
            ? PurchasePhase.failed
            : purchaseOutcome(result);
    final bool success = outcome == PurchasePhase.success;
    if (!mounted) return;
    setState(() {
      _phase = outcome;
    });
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      developer.Timeline.instantSync('servicepay.data.response_to_frame',
          arguments: {
            'microseconds': responseToFrame.elapsedMicroseconds,
            'terminal': outcome == PurchasePhase.success ||
                outcome == PurchasePhase.failed,
          });
    });

    String message = result['message']?.toString() ??
        result['response_description']?.toString() ??
        result['description']?.toString() ??
        result['error']?.toString() ??
        (success ? 'Data purchase successful.' : 'Data purchase failed.');

    final String reference = result['reference']?.toString() ?? '';

    final String status = result['status']?.toString().toUpperCase() ?? '';
    if (outcome == PurchasePhase.pending &&
        _pendingKey != null &&
        reference.isNotEmpty) {
      await _purchaseIntent.rememberReference(_pendingKey!, reference);
    }
    if (outcome == PurchasePhase.success || outcome == PurchasePhase.failed) {
      if (_pendingKey != null) await _purchaseIntent.finish(_pendingKey!);
      if (mounted) {
        setState(() {
          _pendingKey = null;
        });
      }
    }
    if (!mounted) return;

    if (outcome == PurchasePhase.pending) {
      message =
          'We’re verifying this purchase. You can check its status in History.';
    }
    if (!success && (status == 'REFUNDED' || status == 'REVERSED')) {
      message = '$message Your wallet has been refunded.';
    }

    if (reference.isNotEmpty) {
      message = '$message Reference: $reference';
    }

    if (!automatic || outcome != PurchasePhase.pending) {
      showMessage(
        message,
        isError: !success && outcome != PurchasePhase.pending,
      );
    }

    if (success) {
      final String receiptPhone = result['phone']?.toString() ??
          (result['transaction'] is Map
              ? (result['transaction'] as Map)['phone']?.toString()
              : null) ??
          phone;
      final String receiptNetwork = network;

      final String receiptPlan = result['planName']?.toString() ??
          result['plan_name']?.toString() ??
          result['dataPlan']?.toString() ??
          result['data_plan']?.toString() ??
          name;

      final String receiptAmount = result['amountCharged']?.toString() ??
          result['amount_charged']?.toString() ??
          result['amount']?.toString() ??
          price.toString();

      final String receiptReference = reference;

      final String receiptStatus = status.isNotEmpty ? status : 'SUCCESSFUL';

      final DateTime now =
          DateTime.tryParse('${result['createdAt'] ?? ''}')?.toLocal() ??
              DateTime.now();

      final String receiptDate = '${now.day.toString().padLeft(2, '0')}/'
          '${now.month.toString().padLeft(2, '0')}/'
          '${now.year} '
          '${now.hour.toString().padLeft(2, '0')}:'
          '${now.minute.toString().padLeft(2, '0')}';

      phoneController.clear();

      if (!mounted) return;

      await showDialog<void>(
        context: context,
        barrierDismissible: false,
        builder: (BuildContext dialogContext) {
          return AlertDialog(
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(22),
            ),
            icon: const Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                ServicePayBrandLogo(size: 48),
                SizedBox(height: 8),
                Icon(Icons.check_circle_rounded,
                    color: ServicePayColors.accent, size: 42),
              ],
            ),
            title: const Text(
              'Data Purchase Successful',
              textAlign: TextAlign.center,
              style: TextStyle(
                fontWeight: FontWeight.w800,
              ),
            ),
            content: SingleChildScrollView(
              child: Text(
                'Network: $receiptNetwork\nPhone: $receiptPhone\n'
                'Data plan: $receiptPlan\nAmount: ₦$receiptAmount\n'
                'Reference: $receiptReference\nDate/time: $receiptDate',
              ),
            ),
            actionsAlignment: MainAxisAlignment.center,
            actions: [
              TextButton(
                onPressed: () {
                  Navigator.of(dialogContext).pop();
                },
                child: const Text('Done'),
              ),
              FilledButton.icon(
                onPressed: () {
                  Navigator.of(dialogContext).pop();

                  Navigator.of(context).push(
                    MaterialPageRoute(
                      builder: (_) => ReceiptScreen(
                        serviceName: 'Data Purchase',
                        amount: receiptAmount,
                        status: receiptStatus,
                        reference: receiptReference,
                        date: receiptDate,
                        details: {
                          'Network': receiptNetwork,
                          'Phone Number': receiptPhone,
                          'Data Plan': receiptPlan,
                        },
                      ),
                    ),
                  );
                },
                icon: const Icon(
                  Icons.receipt_long_rounded,
                ),
                label: const Text(
                  'View Receipt',
                ),
              ),
            ],
          );
        },
      );
    }
  }

  /// Shows the Magic-matched live plan. The customer taps to open the
  /// existing review, confirmation and PIN flow; nothing is submitted here.
  Widget _magicPlanBanner() {
    final String? code = widget.magicPrefill?.planCode;
    if (code == null || code.isEmpty || isLoadingPlans) {
      return const SizedBox.shrink();
    }
    Map<String, dynamic>? plan;
    for (final Map<String, dynamic> p in dataPlans) {
      if (getPlanCode(p) == code) plan = p;
    }
    final Map<String, dynamic>? matched = plan;
    return Container(
      key: const Key('magic-data-banner'),
      width: double.infinity,
      margin: const EdgeInsets.fromLTRB(16, 12, 16, 0),
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: ServicePayColors.brandSoft,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: ServicePayColors.accent),
      ),
      child: matched == null
          ? const Text(
              'The plan Magic matched is no longer listed. Please choose a plan below.',
              style: TextStyle(color: ServicePayColors.warning))
          : Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              const Text('Magic matched this live plan',
                  style: TextStyle(
                      color: ServicePayColors.muted,
                      fontWeight: FontWeight.w600)),
              const SizedBox(height: 4),
              Text(
                  '${getPlanName(matched)} - NGN ${formatAmount(matched['price'])}',
                  style: const TextStyle(
                      color: ServicePayColors.ink,
                      fontWeight: FontWeight.w800,
                      fontSize: 16)),
              const SizedBox(height: 10),
              FilledButton(
                key: const Key('magic-data-review'),
                onPressed: isBusy ? null : () => buyPlan(matched),
                child: const Text('Review and confirm'),
              ),
            ]),
    );
  }

  Widget buildNetworkSelector() {
    return SizedBox(
      height: 46,
      child: ListView.separated(
        scrollDirection: Axis.horizontal,
        itemCount: networks.length,
        separatorBuilder: (_, __) => const SizedBox(width: 8),
        itemBuilder: (
          BuildContext context,
          int index,
        ) {
          final String network = networks[index];

          final bool selected = selectedNetwork == network;

          return ChoiceChip(
            label: Text(network),
            selected: selected,
            selectedColor: primaryGreen,
            backgroundColor: ServicePayColors.surface,
            side: BorderSide(
              color: selected ? primaryGreen : ServicePayColors.border,
            ),
            labelStyle: TextStyle(
              color: selected ? Colors.white : ServicePayColors.ink,
              fontWeight: FontWeight.w700,
            ),
            onSelected: isBuyingData
                ? null
                : (_) async {
                    _networkSuggestions.markManualSelection();
                    if (selected) return;

                    setState(() {
                      selectedNetwork = network;
                    });

                    await loadDataPlans();
                  },
          );
        },
      ),
    );
  }

  Widget buildCategorySelector() {
    return SizedBox(
      height: 42,
      child: ListView.separated(
        scrollDirection: Axis.horizontal,
        itemCount: categories.length,
        separatorBuilder: (_, __) => const SizedBox(width: 7),
        itemBuilder: (
          BuildContext context,
          int index,
        ) {
          final String category = categories[index];

          return FilterChip(
            label: Text(category),
            selected: selectedCategory == category,
            selectedColor: softGreen,
            checkmarkColor: primaryGreen,
            onSelected: (_) {
              setState(() {
                selectedCategory = category;
              });
            },
          );
        },
      ),
    );
  }

  Widget buildPlanCard(
    Map<String, dynamic> plan,
  ) {
    final String name = getPlanName(plan);

    final String bundle = getBundleSize(plan);

    final String category = getCategory(plan);

    final String validity = getValidity(plan);

    return Card(
      elevation: 0,
      color: ServicePayColors.surface,
      margin: const EdgeInsets.only(
        bottom: 12,
      ),
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(18),
        side: BorderSide(
          color: ServicePayColors.border,
        ),
      ),
      child: InkWell(
        borderRadius: BorderRadius.circular(18),
        onTap: isBusy ? null : () => buyPlan(plan),
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Row(
            children: <Widget>[
              Container(
                width: 52,
                height: 52,
                decoration: BoxDecoration(
                  color: softGreen,
                  borderRadius: BorderRadius.circular(
                    15,
                  ),
                ),
                child: const Icon(
                  Icons.signal_cellular_alt_rounded,
                  color: ServicePayColors.accent,
                ),
              ),
              const SizedBox(width: 13),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      bundle,
                      style: const TextStyle(
                        fontSize: 17,
                        fontWeight: FontWeight.w900,
                      ),
                    ),
                    const SizedBox(
                      height: 3,
                    ),
                    Text(
                      [
                        category,
                        validity,
                      ]
                          .where(
                            (String value) => value.isNotEmpty,
                          )
                          .join(' • '),
                      style: TextStyle(
                        color: ServicePayColors.muted,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(
                      height: 4,
                    ),
                    Text(
                      name,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        color: ServicePayColors.muted,
                        fontSize: 12,
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 10),
              Column(
                crossAxisAlignment: CrossAxisAlignment.end,
                children: <Widget>[
                  Text(
                    '₦${formatAmount(plan['price'])}',
                    style: const TextStyle(
                      color: ServicePayColors.accent,
                      fontSize: 18,
                      fontWeight: FontWeight.w900,
                    ),
                  ),
                  const SizedBox(
                    height: 8,
                  ),
                  FilledButton(
                    onPressed: isBusy ? null : () => buyPlan(plan),
                    style: FilledButton.styleFrom(
                      backgroundColor: ServicePayColors.accent, foregroundColor: ServicePayColors.onAccent,
                      padding: const EdgeInsets.symmetric(
                        horizontal: 16,
                      ),
                    ),
                    child: const Text('Buy'),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final List<Map<String, dynamic>> displayed = visiblePlans;

    return Scaffold(
      backgroundColor: ServicePayColors.canvas,
      appBar: AppBar(
        backgroundColor: primaryGreen,
        foregroundColor: Colors.white,
        title: const Text(
          'Buy Data',
          style: TextStyle(
            fontWeight: FontWeight.w800,
          ),
        ),
        actions: <Widget>[
          IconButton(
            tooltip: 'Refresh',
            onPressed: isBuyingData ? null : loadDataPlans,
            icon: const Icon(
              Icons.refresh_rounded,
            ),
          ),
        ],
      ),
      body: PurchaseProcessing(
          processing: _phase == PurchasePhase.processing,
          pending: _phase == PurchasePhase.pending,
          nonBlocking: true,
          requestId: _pendingKey,
          service: 'data',
          child: RefreshIndicator(
            onRefresh: loadDataPlans,
            child: CustomScrollView(
              slivers: <Widget>[
                SliverToBoxAdapter(
                    child: Column(children: [
                  _magicPlanBanner(),
                  Container(
                    width: double.infinity,
                    color: ServicePayColors.surface,
                    padding: const EdgeInsets.fromLTRB(
                      16,
                      16,
                      16,
                      14,
                    ),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: <Widget>[
                        BeneficiaryPhoneEntry(
                          phoneController: phoneController,
                          focusNode: _phoneFocus,
                          suggestions: _networkSuggestions,
                          selectedNetwork: selectedNetwork,
                          picker: _contactPicker,
                          enabled: true,
                          onFieldTap: _phoneFocus.requestFocus,
                          onMessage: (message) =>
                              showMessage(message, isError: true),
                          decoration: InputDecoration(
                            labelText: 'Beneficiary Phone Number',
                            hintText: '08012345678',
                            counterText: '',
                            prefixIcon: const Icon(
                              Icons.phone_android_rounded,
                            ),
                            filled: true,
                            fillColor: ServicePayColors.surfaceRaised,
                            border: OutlineInputBorder(
                              borderRadius: BorderRadius.circular(
                                14,
                              ),
                            ),
                          ),
                        ),
                        SavedBeneficiaries(
                          loadBeneficiaries: widget.loadBeneficiaries,
                          saveBeneficiary: widget.saveBeneficiary,
                          phoneController: phoneController,
                          network: selectedNetwork,
                          serviceType: 'DATA',
                        ),
                        const SizedBox(
                          height: 14,
                        ),
                        const Text(
                          'Network',
                          style: TextStyle(
                            fontWeight: FontWeight.w800,
                          ),
                        ),
                        const SizedBox(
                          height: 8,
                        ),
                        buildNetworkSelector(),
                        if (!isLoadingPlans && dataPlans.isNotEmpty) ...[
                          const SizedBox(
                            height: 14,
                          ),
                          const Text(
                            'Data Type',
                            style: TextStyle(
                              fontWeight: FontWeight.w800,
                            ),
                          ),
                          const SizedBox(
                            height: 8,
                          ),
                          buildCategorySelector(),
                        ],
                      ],
                    ),
                  ),
                ])),
                if (isLoadingPlans ||
                    plansError.isNotEmpty ||
                    displayed.isEmpty)
                  SliverToBoxAdapter(
                    child: SizedBox(
                        height: 240,
                        child: isLoadingPlans
                            ? const Center(
                                child: CircularProgressIndicator(),
                              )
                            : plansError.isNotEmpty
                                ? Center(
                                    child: Padding(
                                      padding: const EdgeInsets.all(
                                        24,
                                      ),
                                      child: Column(
                                        mainAxisSize: MainAxisSize.min,
                                        children: <Widget>[
                                          const Icon(
                                            Icons.error_outline_rounded,
                                            size: 46,
                                            color: Color(0xFFF9928B),
                                          ),
                                          const SizedBox(
                                            height: 12,
                                          ),
                                          Text(
                                            plansError,
                                            textAlign: TextAlign.center,
                                          ),
                                          const SizedBox(
                                            height: 14,
                                          ),
                                          FilledButton.icon(
                                            onPressed: loadDataPlans,
                                            icon: const Icon(
                                              Icons.refresh_rounded,
                                            ),
                                            label: const Text(
                                              'Try Again',
                                            ),
                                          ),
                                        ],
                                      ),
                                    ),
                                  )
                                : displayed.isEmpty
                                    ? const Center(
                                        child: Text(
                                          'No plans found in this category.',
                                        ),
                                      )
                                    : const SizedBox.shrink()),
                  ),
                if (!isLoadingPlans &&
                    plansError.isEmpty &&
                    displayed.isNotEmpty)
                  SliverPadding(
                    padding: const EdgeInsets.all(16),
                    sliver: SliverList(
                      delegate: SliverChildBuilderDelegate(
                        (context, index) => buildPlanCard(displayed[index]),
                        childCount: displayed.length,
                      ),
                    ),
                  ),
              ],
            ),
          ),
      ),
    );
  }
}
