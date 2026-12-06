import 'services/session_store.dart';
import 'dart:async';
import 'dart:convert';
import 'services/electricity_request_store.dart';

import 'package:flutter/material.dart';
import 'widgets/servicepay_brand_logo.dart';
import 'servicepay_theme.dart';
import 'services/electricity_payment_result.dart';
import 'widgets/purchase_processing.dart';
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';
import 'services/transaction_authorization_service.dart';
import 'services/biometric_auth_service.dart';

class ElectricityScreen extends StatefulWidget {
  const ElectricityScreen({super.key, this.magicPrefill});
  /// Optional reviewed Magic suggestions (memory only). Never auto-submits;
  /// every field stays editable and passes the screen's own validation.
  final Map<String, String>? magicPrefill;


  @override
  State<ElectricityScreen> createState() => _ElectricityScreenState();
}

class _ElectricityScreenState extends State<ElectricityScreen> {
  bool _processingPurchase = false;
  static const String baseUrl = 'https://api.servicepay.ng/api';

  static const Color primaryGreen = ServicePayColors.brand;

  final GlobalKey<FormState> formKey = GlobalKey<FormState>();

  final TextEditingController meterController = TextEditingController();

  final TextEditingController phoneController = TextEditingController();

  final TextEditingController amountController = TextEditingController();

  String selectedDiscoCode = '04';
  String selectedMeterTypeCode = '01';

  bool isVerifyingMeter = false;
  bool isPaying = false;
  final TransactionAuthorizationService _authorization =
      TransactionAuthorizationService();
  String? _validationToken;
  String? _pendingTransactionId;
  String _verifiedAddress = '';

  String verifiedCustomerName = '';
  String verifiedMeterNumber = '';
  String verifiedDiscoCode = '';
  String verifiedMeterTypeCode = '';

  List<Map<String, String>> discos = [];
  bool _catalogLoaded = false;
  bool _purchaseBlocked = true;
  String _catalogMessage = 'Loading the verified electricity catalogue...';

  @override
  void initState() {
    super.initState();
    final Map<String, String>? magic = widget.magicPrefill;
    if (magic != null) {
      meterController.text = magic['meter'] ?? '';
      amountController.text = magic['amount'] ?? '';
      final String type = (magic['meterType'] ?? '').toLowerCase();
      for (final Map<String, String> t in meterTypes) {
        if (t['name']!.toLowerCase() == type) selectedMeterTypeCode = t['code']!;
      }
    }
    _initializeElectricity();
  }

  Future<void> _initializeElectricity() async {
    await _loadCatalogue();
    final token = await getAuthToken();
    if (token == null || !mounted) return;
    try {
      final pending = await ElectricityRequestStore.read(token);
      if (pending == null || !mounted) return;
      final intent = pending['intent'] as Map;
      setState(() {
        _pendingTransactionId = pending['transactionId'] as String?;
        selectedDiscoCode = intent['electricCompany'].toString();
        selectedMeterTypeCode = intent['meterType'].toString();
        meterController.text = intent['meterNumber'].toString();
        phoneController.text = intent['phoneNumber'].toString();
        amountController.text = intent['amount'].toString();
      });
    } catch (_) {
      showMessage(
          'Unable to restore the last Electricity request. Check Transactions before paying.');
    }
  }

  Future<void> _checkPaymentStatus() async {
    final token = await getAuthToken();
    if (token == null || _pendingTransactionId == null || isBusy) return;
    setState(() {
      isPaying = true;
    });
    try {
      final response = await http.get(
          Uri.parse(
              '$baseUrl/electricity/transactions/$_pendingTransactionId/status'),
          headers: {
            'Authorization': 'Bearer $token'
          }).timeout(const Duration(seconds: 45));
      final body = decodeResponse(response.body);
      final data = body['data'];
      if (response.statusCode != 200 || data is! Map) {
        showMessage('Status is unavailable. Do not resend this purchase.');
        return;
      }
      final payment = Map<String, dynamic>.from(data);
      final status =
          electricityPaymentStatus(payment, pending: body['pending'] == true);
      payment['status'] = status;
      final amount = electricityPaymentAmount(payment);
      if (!mounted) return;
      await showPaymentResult(
          responseData: body, paymentData: payment, amount: amount);
      if (['SUCCESSFUL', 'FAILED'].contains(status)) {
        await ElectricityRequestStore.complete(token);
        if (mounted)
          setState(() {
            _pendingTransactionId = null;
          });
      }
    } catch (_) {
      showMessage('Status is unconfirmed. Check Transactions; do not resend.');
    } finally {
      if (mounted)
        setState(() {
          isPaying = false;
        });
    }
  }

  Future<void> _loadCatalogue() async {
    try {
      final token = await getAuthToken();
      final response = await http
          .get(Uri.parse('$baseUrl/electricity/companies'), headers: {
        'Authorization': 'Bearer $token'
      }).timeout(const Duration(seconds: 60));
      final data = decodeResponse(response.body);
      if (response.statusCode != 200 ||
          data['success'] != true ||
          data['companies'] is! List) {
        throw Exception('Catalogue unavailable');
      }
      final rows = (data['companies'] as List)
          .map((row) => <String, String>{
                'code': row['code'].toString(),
                'name': row['name'].toString(),
                'shortName': row['shortName'].toString(),
              })
          .toList();
      if (rows.isEmpty) throw Exception('Catalogue empty');
      if (!mounted) return;
      setState(() {
        discos = rows;
        if (!rows.any((row) => row['code'] == selectedDiscoCode))
          selectedDiscoCode = rows.first['code']!;
        // Magic provider applies only when it names exactly one live disco.
        final String wanted =
            (widget.magicPrefill?['provider'] ?? '').trim().toLowerCase();
        if (wanted.isNotEmpty) {
          final List<Map<String, String>> hits = rows
              .where((Map<String, String> r) =>
                  r['name']!.toLowerCase().contains(wanted) ||
                  r['shortName']!.toLowerCase() == wanted)
              .toList();
          if (hits.length == 1) selectedDiscoCode = hits.single['code']!;
        }
        _catalogLoaded = true;
        _purchaseBlocked = data['purchaseBlocked'] == true;
        _catalogMessage = _purchaseBlocked
            ? 'Electricity activation is pending provider minimum-amount evidence and a controlled payment test. No debit will be made.'
            : 'Verify the meter customer name before paying.';
      });
    } catch (_) {
      if (mounted)
        setState(() {
          _catalogMessage =
              'Electricity catalogue is unavailable. Retry loading; no purchase was made.';
        });
    }
  }

  final List<Map<String, String>> meterTypes = const [
    {
      'code': '01',
      'name': 'Prepaid',
    },
    {
      'code': '02',
      'name': 'Postpaid',
    },
  ];

  bool get isBusy {
    return isVerifyingMeter || isPaying;
  }

  Map<String, String> get selectedDisco {
    if (discos.isEmpty) return {};
    return discos.firstWhere(
      (item) => item['code'] == selectedDiscoCode,
      orElse: () => discos.first,
    );
  }

  Map<String, String> get selectedMeterType {
    return meterTypes.firstWhere(
      (item) => item['code'] == selectedMeterTypeCode,
      orElse: () => meterTypes.first,
    );
  }

  bool get meterIsVerified {
    return verifiedCustomerName.isNotEmpty &&
        verifiedMeterNumber == meterController.text.trim() &&
        verifiedDiscoCode == selectedDiscoCode &&
        verifiedMeterTypeCode == selectedMeterTypeCode;
  }

  @override
  void dispose() {
    meterController.dispose();
    phoneController.dispose();
    amountController.dispose();
    super.dispose();
  }

  void clearMeterVerification() {
    if (!mounted) {
      return;
    }

    setState(() {
      verifiedCustomerName = '';
      verifiedMeterNumber = '';
      verifiedDiscoCode = '';
      verifiedMeterTypeCode = '';
    });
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
          content: Text(message),
          behavior: SnackBarBehavior.floating,
          backgroundColor: isError ? const Color(0xFFDC2626) : primaryGreen,
        ),
      );
  }

  Map<String, dynamic> decodeResponse(
    String body,
  ) {
    if (body.trim().isEmpty) {
      return {};
    }

    try {
      final dynamic decoded = jsonDecode(body);

      if (decoded is Map) {
        return Map<String, dynamic>.from(decoded);
      }
    } catch (_) {
      return {};
    }

    return {};
  }

  String responseMessage(
    Map<String, dynamic> responseData, {
    required String fallback,
  }) {
    final dynamic value = responseData['message'] ??
        responseData['error'] ??
        responseData['detail'];

    final String message = value?.toString().trim() ?? '';

    return message.isEmpty ? fallback : message;
  }

  Future<String?> getAuthToken() async {
    final String token = (await SessionStore.readToken()) ?? '';

    if (token.trim().isEmpty) {
      return null;
    }

    return token.trim();
  }

  String? validateMeterNumber(
    String? value,
  ) {
    final String meterNumber = value?.trim() ?? '';

    if (meterNumber.isEmpty) {
      return 'Enter the meter number';
    }

    if (!RegExp(r'^[A-Za-z0-9]+$').hasMatch(meterNumber)) {
      return 'Meter number must contain letters or numbers only';
    }

    if (meterNumber.length < 5) {
      return 'Enter a valid meter number';
    }

    return null;
  }

  String? validatePhone(
    String? value,
  ) {
    final String phone = value?.trim() ?? '';

    if (phone.isEmpty) {
      return 'Enter a phone number';
    }

    if (!RegExp(r'^0\d{10}$').hasMatch(phone)) {
      return 'Enter a valid 11-digit phone number';
    }

    return null;
  }

  String? validateAmount(
    String? value,
  ) {
    final String amountText = value?.trim() ?? '';

    if (amountText.isEmpty) {
      return 'Enter the electricity amount';
    }

    final double? amount = double.tryParse(amountText);

    if (amount == null) {
      return 'Enter a valid amount';
    }

    if (amount < 1000) {
      return 'Minimum electricity amount is ₦1,000';
    }

    if (amount > 200000) {
      return 'Maximum electricity amount is ₦200,000';
    }

    return null;
  }

  Future<void> verifyMeter() async {
    if (!_catalogLoaded) {
      showMessage(_catalogMessage);
      return;
    }
    FocusScope.of(context).unfocus();

    final String? validationError = validateMeterNumber(meterController.text);

    if (validationError != null) {
      showMessage(validationError);
      return;
    }

    if (isBusy) {
      return;
    }

    setState(() {
      isVerifyingMeter = true;
      verifiedCustomerName = '';
      verifiedMeterNumber = '';
      verifiedDiscoCode = '';
      verifiedMeterTypeCode = '';
    });

    try {
      final String? token = await getAuthToken();

      if (token == null) {
        showMessage(
          'Your login session has expired. Please log out and log in again.',
        );
        return;
      }

      final http.Response response = await http
          .post(
            Uri.parse(
              '$baseUrl/electricity/verify-meter',
            ),
            headers: {
              'Accept': 'application/json',
              'Content-Type': 'application/json',
              'Authorization': 'Bearer $token',
            },
            body: jsonEncode({
              'electricCompany': selectedDiscoCode,
              'meterType': selectedMeterTypeCode,
              'meterNumber': meterController.text.trim(),
            }),
          )
          .timeout(
            const Duration(seconds: 50),
          );

      final Map<String, dynamic> responseData = decodeResponse(response.body);

      if (!mounted) {
        return;
      }

      final bool successful = response.statusCode >= 200 &&
          response.statusCode < 300 &&
          responseData['success'] == true;

      if (!successful) {
        showMessage(
          responseMessage(
            responseData,
            fallback: 'Unable to verify the meter number.',
          ),
        );
        return;
      }

      final dynamic customerValue = responseData['customer'];

      if (customerValue is! Map) {
        showMessage(
          'The server returned incomplete meter information.',
        );
        return;
      }

      final Map<String, dynamic> customer =
          Map<String, dynamic>.from(customerValue);

      final String customerName = customer['name']?.toString().trim() ?? '';

      final String meterNumber = customer['meterNumber']?.toString().trim() ??
          meterController.text.trim();

      if (customerName.isEmpty) {
        showMessage(
          'Customer name was not returned for this meter.',
        );
        return;
      }

      setState(() {
        _validationToken = responseData['validationToken']?.toString();
        _verifiedAddress = customer['address']?.toString() ?? '';
        verifiedCustomerName = customerName;
        verifiedMeterNumber = meterNumber;
        verifiedDiscoCode = selectedDiscoCode;
        verifiedMeterTypeCode = selectedMeterTypeCode;
      });

      showMessage(
        'Account details returned. Confirm them and your known prepaid/postpaid type; the provider does not verify the type.',
        isError: false,
      );
    } on TimeoutException {
      showMessage(
        'Meter verification timed out. Please try again.',
      );
    } on http.ClientException {
      showMessage(
        'Unable to connect to the electricity provider.',
      );
    } catch (_) {
      showMessage(
        'Unable to verify the meter number.',
      );
    } finally {
      if (mounted) {
        setState(() {
          isVerifyingMeter = false;
        });
      }
    }
  }

  Future<String?> requestTransactionPin({
    required double amount,
  }) async {
    final TextEditingController pinController = TextEditingController();

    bool hidePin = true;
    String errorMessage = '';

    final pinRoute = DialogRoute<String>(
      context: context,
      barrierDismissible: false,
      builder: (
        BuildContext dialogContext,
      ) {
        return StatefulBuilder(
          builder: (
            BuildContext context,
            StateSetter setDialogState,
          ) {
            void submitPin() {
              final String enteredPin = pinController.text.trim();

              if (!RegExp(r'^\d{4}$').hasMatch(enteredPin)) {
                setDialogState(() {
                  errorMessage = 'Enter your valid 4-digit transaction PIN.';
                });
                return;
              }

              Navigator.pop(
                dialogContext,
                enteredPin,
              );
            }

            return AlertDialog(
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(22),
              ),
              title: const Text(
                'Confirm Electricity Payment',
                style: TextStyle(
                  fontWeight: FontWeight.w800,
                ),
              ),
              content: SingleChildScrollView(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Container(
                      width: double.infinity,
                      padding: const EdgeInsets.all(16),
                      decoration: BoxDecoration(
                        color: ServicePayColors.brandSoft,
                        borderRadius: BorderRadius.circular(15),
                        border: Border.all(
                          color: ServicePayColors.border,
                        ),
                      ),
                      child: Column(
                        children: [
                          const Icon(
                            Icons.electric_bolt_rounded,
                            color: ServicePayColors.accent,
                            size: 42,
                          ),
                          const SizedBox(height: 8),
                          Text(
                            verifiedCustomerName,
                            textAlign: TextAlign.center,
                            style: const TextStyle(
                              fontSize: 18,
                              fontWeight: FontWeight.w900,
                            ),
                          ),
                          if (_verifiedAddress.isNotEmpty)
                            Text(_verifiedAddress, textAlign: TextAlign.center),
                          const Text(
                              'By entering your PIN, you confirm this account and your selected prepaid/postpaid type.'),
                          const SizedBox(height: 4),
                          Text(
                            '${selectedDisco['shortName']} • '
                            '${selectedMeterType['name']}',
                            textAlign: TextAlign.center,
                            style: const TextStyle(
                              color: ServicePayColors.muted,
                            ),
                          ),
                          const SizedBox(height: 4),
                          Text(
                            meterController.text.trim(),
                            style: const TextStyle(
                              color: ServicePayColors.muted,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                          const Padding(
                            padding: EdgeInsets.symmetric(
                              vertical: 12,
                            ),
                            child: Divider(),
                          ),
                          const Text(
                            'Amount',
                            style: TextStyle(
                              color: ServicePayColors.muted,
                            ),
                          ),
                          const SizedBox(height: 3),
                          Text(
                            '₦${amount.toStringAsFixed(2)}',
                            style: const TextStyle(
                              color: ServicePayColors.accent,
                              fontSize: 27,
                              fontWeight: FontWeight.w900,
                            ),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(height: 18),
                    TextField(
                      controller: pinController,
                      autofocus: true,
                      obscureText: hidePin,
                      keyboardType: TextInputType.number,
                      textInputAction: TextInputAction.done,
                      maxLength: 4,
                      inputFormatters: [
                        FilteringTextInputFormatter.digitsOnly,
                        LengthLimitingTextInputFormatter(4),
                      ],
                      onChanged: (_) {
                        if (errorMessage.isNotEmpty) {
                          setDialogState(() {
                            errorMessage = '';
                          });
                        }
                      },
                      onSubmitted: (_) {
                        submitPin();
                      },
                      decoration: InputDecoration(
                        labelText: 'Transaction PIN',
                        hintText: 'Enter 4-digit PIN',
                        counterText: '',
                        prefixIcon: const Icon(
                          Icons.pin_outlined,
                          color: ServicePayColors.accent,
                        ),
                        suffixIcon: IconButton(
                          onPressed: () {
                            setDialogState(() {
                              hidePin = !hidePin;
                            });
                          },
                          icon: Icon(
                            hidePin
                                ? Icons.visibility_outlined
                                : Icons.visibility_off_outlined,
                          ),
                        ),
                        errorText: errorMessage.isEmpty ? null : errorMessage,
                        filled: true,
                        fillColor: ServicePayColors.surface,
                        border: OutlineInputBorder(
                          borderRadius: BorderRadius.circular(14),
                        ),
                      ),
                    ),
                    const SizedBox(height: 8),
                    const Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Icon(
                          Icons.lock_outline_rounded,
                          size: 18,
                          color: ServicePayColors.muted,
                        ),
                        SizedBox(width: 7),
                        Expanded(
                          child: Text(
                            'Confirm the customer name and meter number before entering your PIN.',
                            style: TextStyle(
                              color: ServicePayColors.muted,
                              fontSize: 12,
                              height: 1.4,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
              actions: [
                TextButton(
                  onPressed: () {
                    Navigator.pop(dialogContext);
                  },
                  child: const Text('Cancel'),
                ),
                FilledButton(
                  onPressed: submitPin,
                  style: FilledButton.styleFrom(
                    backgroundColor: ServicePayColors.accent, foregroundColor: ServicePayColors.onAccent,
                  ),
                  child: const Text('Pay Now'),
                ),
              ],
            );
          },
        );
      },
    );

    final String? pin = await Navigator.of(context).push(pinRoute);
    pinRoute.completed.then((_) => pinController.dispose());

    return pin;
  }

  Future<void> payElectricity() async {
    if (isBusy) return;
    setState(() {
      isPaying = true;
    });
    try {
      await _payElectricityCore();
    } finally {
      if (mounted)
        setState(() {
          isPaying = false;
        });
    }
  }

  Future<void> _payElectricityCore() async {
    if (!_catalogLoaded || _purchaseBlocked) {
      showMessage(_catalogMessage);
      return;
    }
    FocusScope.of(context).unfocus();

    if (!(formKey.currentState?.validate() ?? false)) {
      return;
    }

    if (!meterIsVerified) {
      showMessage(
        'Verify the meter number before making payment.',
      );
      return;
    }

    final double amount = double.parse(
      amountController.text.trim(),
    );

    final String? token = await getAuthToken();
    if (token == null) {
      showMessage('Please sign in again.');
      return;
    }
    String idempotencyKey;
    try {
      idempotencyKey = await ElectricityRequestStore.persist(token, {
        'electricCompany': selectedDiscoCode,
        'meterType': selectedMeterTypeCode,
        'meterNumber': meterController.text.trim(),
        'phoneNumber': phoneController.text.trim(),
        'amount': amount.toStringAsFixed(2),
      });
    } catch (_) {
      showMessage(
          'Cannot safely submit. Check any unresolved Electricity request in Transactions.');
      return;
    }
    Map<String, dynamic> quoteData;
    try {
      final quote = await http
          .post(Uri.parse('$baseUrl/electricity/quote'),
              headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer $token'
              },
              body: jsonEncode({'amount': amount}))
          .timeout(const Duration(seconds: 30));
      final body = decodeResponse(quote.body);
      if (quote.statusCode != 200 || body['data'] is! Map)
        throw StateError('Quote unavailable');
      quoteData = Map<String, dynamic>.from(body['data'] as Map);
    } catch (_) {
      showMessage(
          'Cannot confirm Electricity pricing. No payment was submitted.');
      return;
    }
    final Map<String, dynamic> authorizationBody = {
      'electricCompany': selectedDiscoCode,
      'meterType': selectedMeterTypeCode,
      'meterNumber': meterController.text.trim(),
      'phoneNumber': phoneController.text.trim(),
      'amount': amount,
      'idempotencyKey': idempotencyKey,
    };
    String? biometricGrant;
    {
      final BiometricDeviceSettings? settings =
          await BiometricAuthService().settings(token);
      if (settings?.transactionEnabled == true) {
        biometricGrant = await _authorization.authorizeTransaction(
          token: token,
          operation: 'ELECTRICITY_PAYMENT',
          requestBody: authorizationBody,
          idempotencyKey: idempotencyKey,
        );
      }
    }
    final String? pin = biometricGrant == null
        ? await requestTransactionPin(
            amount: (quoteData['customerSellingPrice'] as num).toDouble())
        : '';

    if (pin == null || !mounted) {
      if (pin == null) {
        final saved = await ElectricityRequestStore.read(token);
        if (saved?['phase'] == 'UNSUBMITTED')
          await ElectricityRequestStore.complete(token);
      }
      return;
    }

    setState(() {
      isPaying = true;
      _processingPurchase = true;
    });

    try {
      await ElectricityRequestStore.markSubmitted(token);
      final http.Response response = await http
          .post(
            Uri.parse(
              '$baseUrl/electricity/pay',
            ),
            headers: {
              'Accept': 'application/json',
              'Content-Type': 'application/json',
              'Authorization': 'Bearer $token',
              'Idempotency-Key': idempotencyKey,
            },
            body: jsonEncode({
              'electricCompany': selectedDiscoCode,
              'meterType': selectedMeterTypeCode,
              'meterNumber': meterController.text.trim(),
              'phoneNumber': phoneController.text.trim(),
              'amount': amount,
              'pin': pin,
              'biometricGrant': biometricGrant,
              'deviceId': await BiometricAuthService().deviceId(),
              'idempotencyKey': idempotencyKey,
              'validationToken': _validationToken,
              'customerConfirmed': true,
              'customerSellingPrice': quoteData['customerSellingPrice'],
            }),
          )
          .timeout(
            const Duration(seconds: 75),
          );

      final Map<String, dynamic> responseData = decodeResponse(response.body);
      if (mounted)
        setState(() {
          _processingPurchase = false;
        });

      if (!mounted) {
        return;
      }

      final bool successful = response.statusCode >= 200 &&
          response.statusCode < 300 &&
          (responseData['success'] == true ||
              responseData['data'] is Map &&
                  (responseData['data'] as Map)['status'] == 'FAILED');

      if (!successful) {
        final dynamic data = responseData['data'];

        if (data is Map && data['walletBalance'] != null) {
          await saveWalletBalance(
            data['walletBalance'],
          );
        }

        showMessage(
          responseMessage(
            responseData,
            fallback: 'Electricity payment failed. Please try again.',
          ),
        );
        return;
      }

      final dynamic dataValue = responseData['data'];

      final Map<String, dynamic> paymentData = dataValue is Map
          ? Map<String, dynamic>.from(dataValue)
          : <String, dynamic>{};

      await saveWalletBalance(
        paymentData['walletBalance'],
      );

      if (!mounted) {
        return;
      }

      await ElectricityRequestStore.rememberResult(token, paymentData);
      _pendingTransactionId = paymentData['transactionId']?.toString();
      await showPaymentResult(
        responseData: responseData,
        paymentData: paymentData,
        amount: amount,
      );

      if (!mounted) {
        return;
      }

      final String status =
          paymentData['status']?.toString().toUpperCase() ?? '';

      if (status == 'SUCCESSFUL' || status == 'FAILED') {
        await ElectricityRequestStore.complete(token);
        _pendingTransactionId = null;
        meterController.clear();
        phoneController.clear();
        amountController.clear();

        setState(() {
          verifiedCustomerName = '';
          verifiedMeterNumber = '';
          verifiedDiscoCode = '';
          verifiedMeterTypeCode = '';
        });
      }
    } on TimeoutException {
      if (mounted)
        setState(() {
          _processingPurchase = false;
        });
      showMessage(
        'The electricity payment is taking longer than expected. Check Transactions before trying again.',
      );
    } on http.ClientException {
      if (mounted)
        setState(() {
          _processingPurchase = false;
        });
      showMessage(
        'Unable to connect to the electricity payment server.',
      );
    } catch (_) {
      if (mounted)
        setState(() {
          _processingPurchase = false;
        });
      showMessage(
        'Unable to complete the electricity payment.',
      );
    } finally {
      if (mounted) {
        setState(() {
          isPaying = false;
          _processingPurchase = false;
        });
      }
    }
  }

  Future<void> saveWalletBalance(
    dynamic value,
  ) async {
    if (value == null) {
      return;
    }

    final double? walletBalance = double.tryParse(
      value.toString(),
    );

    if (walletBalance == null) {
      return;
    }

    final SharedPreferences preferences = await SharedPreferences.getInstance();

    await preferences.setDouble(
      'wallet_balance',
      walletBalance,
    );
  }

  Future<void> showPaymentResult({
    required Map<String, dynamic> responseData,
    required Map<String, dynamic> paymentData,
    required double amount,
  }) async {
    final String status =
        paymentData['status']?.toString().trim().toUpperCase() ?? 'PENDING';

    final String customerName =
        paymentData['customerName']?.toString().trim() ?? verifiedCustomerName;

    final String meterNumber = paymentData['meterNumber']?.toString().trim() ??
        meterController.text.trim();

    final String companyName =
        paymentData['electricityCompany']?.toString().trim() ??
            selectedDisco['name'] ??
            '';

    final String companyShortName =
        paymentData['electricityCompanyShortName']?.toString().trim() ??
            selectedDisco['shortName'] ??
            '';

    final String meterType = paymentData['meterType']?.toString().trim() ??
        selectedMeterType['name'] ??
        '';

    final String reference = paymentData['reference']?.toString().trim() ?? '';

    final String orderId = paymentData['orderId']?.toString().trim() ?? '';

    final String meterToken =
        paymentData['meterToken']?.toString().trim() ?? '';

    final String units = paymentData['units']?.toString().trim() ?? '';

    final bool pending = responseData['pending'] == true || status == 'PENDING';

    final bool successful = status == 'SUCCESSFUL';

    final Color statusColor = successful
        ? ServicePayColors.success
        : pending
            ? const Color(0xFFF59E0B)
            : const Color(0xFFDC2626);

    final IconData statusIcon = successful
        ? Icons.check_circle_rounded
        : pending
            ? Icons.hourglass_top_rounded
            : Icons.error_rounded;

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
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(22),
          ),
          icon: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              const ServicePayBrandLogo(size: 48),
              const SizedBox(height: 8),
              Icon(statusIcon, color: statusColor, size: 42),
            ],
          ),
          title: Text(
            successful
                ? 'Electricity Payment Successful'
                : pending
                    ? 'Payment Processing'
                    : 'Payment Status',
            textAlign: TextAlign.center,
            style: const TextStyle(
              fontWeight: FontWeight.w800,
            ),
          ),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(
                  responseMessage(
                    responseData,
                    fallback: pending
                        ? 'The electricity request is awaiting confirmation.'
                        : 'Electricity payment completed.',
                  ),
                  textAlign: TextAlign.center,
                ),
                const SizedBox(height: 18),
                _ReceiptRow(
                  label: 'Status',
                  value: status,
                  valueColor: statusColor,
                ),
                _ReceiptRow(
                  label: 'Amount',
                  value: '₦${amount.toStringAsFixed(2)}',
                ),
                _ReceiptRow(
                  label: 'Customer',
                  value: customerName,
                ),
                _ReceiptRow(
                  label: 'Meter Number',
                  value: meterNumber,
                ),
                _ReceiptRow(
                  label: 'Company',
                  value: companyShortName.isEmpty
                      ? companyName
                      : '$companyName ($companyShortName)',
                ),
                _ReceiptRow(
                  label: 'Meter Type',
                  value: meterType,
                ),
                if (meterToken.isNotEmpty)
                  _ReceiptRow(
                    label: 'Meter Token',
                    value: meterToken,
                    valueColor: ServicePayColors.accent,
                  ),
                if (units.isNotEmpty)
                  _ReceiptRow(
                    label: 'Units',
                    value: units,
                  ),
                if (reference.isNotEmpty)
                  _ReceiptRow(
                    label: 'Reference',
                    value: reference,
                  ),
                if (orderId.isNotEmpty)
                  _ReceiptRow(
                    label: 'Order ID',
                    value: orderId,
                    showDivider: false,
                  ),
                if (pending) ...[
                  const SizedBox(height: 14),
                  Container(
                    padding: const EdgeInsets.all(12),
                    decoration: BoxDecoration(
                      color: const Color(0xFF4B4016),
                      borderRadius: BorderRadius.circular(12),
                      border: Border.all(
                        color: const Color(0xFFAB922B),
                      ),
                    ),
                    child: const Text(
                      'Do not make another payment for this meter until you check the Transactions page.',
                      textAlign: TextAlign.center,
                      style: TextStyle(
                        color: Color(0xFFF4B68F),
                        height: 1.4,
                      ),
                    ),
                  ),
                ],
              ],
            ),
          ),
          actions: [
            SizedBox(
              width: double.infinity,
              child: FilledButton(
                onPressed: () {
                  Navigator.pop(dialogContext);
                },
                style: FilledButton.styleFrom(
                  backgroundColor: statusColor,
                ),
                child: const Text('Done'),
              ),
            ),
          ],
        );
      },
    );
  }

  InputDecoration inputDecoration({
    required String label,
    required String hint,
    required IconData icon,
    Widget? suffixIcon,
    String? prefixText,
  }) {
    return InputDecoration(
      labelText: label,
      hintText: hint,
      prefixIcon: Icon(
        icon,
        color: ServicePayColors.accent,
      ),
      suffixIcon: suffixIcon,
      prefixText: prefixText,
      filled: true,
      fillColor: ServicePayColors.surface,
      enabledBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(14),
        borderSide: const BorderSide(
          color: ServicePayColors.border,
        ),
      ),
      focusedBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(14),
        borderSide: const BorderSide(
          color: primaryGreen,
          width: 1.4,
        ),
      ),
      errorBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(14),
        borderSide: const BorderSide(
          color: Color(0xFFDC2626),
        ),
      ),
      focusedErrorBorder: OutlineInputBorder(
        borderRadius: BorderRadius.circular(14),
        borderSide: const BorderSide(
          color: Color(0xFFDC2626),
          width: 1.4,
        ),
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
        backgroundColor: primaryGreen,
        foregroundColor: Colors.white,
        title: const Text(
          'Electricity Bill',
          style: TextStyle(
            fontWeight: FontWeight.w800,
          ),
        ),
      ),
      body: PurchaseProcessing(
        processing: _processingPurchase,
        service: 'electricity',
        child: SafeArea(
          child: Form(
            key: formKey,
            child: ListView(
              padding: const EdgeInsets.fromLTRB(
                18,
                18,
                18,
                32,
              ),
              children: [
                Text(_catalogMessage,
                    style: const TextStyle(fontWeight: FontWeight.w600)),
                if (!_catalogLoaded)
                  TextButton(
                      onPressed: _loadCatalogue,
                      child: const Text('Retry loading electricity providers')),
                const SizedBox(height: 12),
                Container(
                  padding: const EdgeInsets.all(19),
                  decoration: BoxDecoration(
                    gradient: const LinearGradient(
                      colors: [
                        ServicePayColors.brand,
                        ServicePayColors.brandDeep,
                      ],
                    ),
                    borderRadius: BorderRadius.circular(20),
                  ),
                  child: const Row(
                    children: [
                      CircleAvatar(
                        radius: 29,
                        backgroundColor: Colors.white24,
                        child: Icon(
                          Icons.electric_bolt_rounded,
                          color: Colors.white,
                          size: 34,
                        ),
                      ),
                      SizedBox(width: 15),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              'Pay Electricity Bill',
                              style: TextStyle(
                                color: Colors.white,
                                fontSize: 21,
                                fontWeight: FontWeight.bold,
                              ),
                            ),
                            SizedBox(height: 5),
                            Text(
                              'Verify the meter owner before completing payment.',
                              style: TextStyle(
                                color: Colors.white,
                                height: 1.4,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 24),
                const Text(
                  'Electricity Company',
                  style: TextStyle(
                    fontWeight: FontWeight.w700,
                  ),
                ),
                const SizedBox(height: 8),
                DropdownButtonFormField<String>(
                  value: selectedDiscoCode,
                  isExpanded: true,
                  decoration: inputDecoration(
                    label: 'Electricity Company',
                    hint: 'Select electricity company',
                    icon: Icons.apartment_rounded,
                  ),
                  items: discos.map((disco) {
                    return DropdownMenuItem<String>(
                      value: disco['code'],
                      child: Text(
                        '${disco['name']} (${disco['shortName']})',
                        overflow: TextOverflow.ellipsis,
                      ),
                    );
                  }).toList(),
                  onChanged: isBusy
                      ? null
                      : (String? value) {
                          if (value == null) {
                            return;
                          }

                          setState(() {
                            selectedDiscoCode = value;
                            verifiedCustomerName = '';
                            verifiedMeterNumber = '';
                            verifiedDiscoCode = '';
                            verifiedMeterTypeCode = '';
                          });
                        },
                ),
                const SizedBox(height: 18),
                const Text(
                  'Meter Type',
                  style: TextStyle(
                    fontWeight: FontWeight.w700,
                  ),
                ),
                const SizedBox(height: 8),
                DropdownButtonFormField<String>(
                  value: selectedMeterTypeCode,
                  decoration: inputDecoration(
                    label: 'Meter Type',
                    hint: 'Select meter type',
                    icon: Icons.speed_rounded,
                  ),
                  items: meterTypes.map((meterType) {
                    return DropdownMenuItem<String>(
                      value: meterType['code'],
                      child: Text(
                        meterType['name'] ?? '',
                      ),
                    );
                  }).toList(),
                  onChanged: isBusy
                      ? null
                      : (String? value) {
                          if (value == null) {
                            return;
                          }

                          setState(() {
                            selectedMeterTypeCode = value;
                            verifiedCustomerName = '';
                            verifiedMeterNumber = '';
                            verifiedDiscoCode = '';
                            verifiedMeterTypeCode = '';
                          });
                        },
                ),
                const SizedBox(height: 18),
                const Text(
                  'Meter Number',
                  style: TextStyle(
                    fontWeight: FontWeight.w700,
                  ),
                ),
                const SizedBox(height: 8),
                TextFormField(
                  controller: meterController,
                  enabled: !isBusy,
                  keyboardType: TextInputType.number,
                  inputFormatters: [
                    FilteringTextInputFormatter.allow(
                      RegExp(r'[A-Za-z0-9]'),
                    ),
                    LengthLimitingTextInputFormatter(20),
                  ],
                  validator: validateMeterNumber,
                  onChanged: (_) {
                    if (verifiedCustomerName.isNotEmpty) {
                      clearMeterVerification();
                    }
                  },
                  decoration: inputDecoration(
                    label: 'Meter Number',
                    hint: 'Enter meter number',
                    icon: Icons.numbers_rounded,
                    suffixIcon: TextButton(
                      onPressed: isBusy ? null : verifyMeter,
                      child: isVerifyingMeter
                          ? const SizedBox(
                              width: 19,
                              height: 19,
                              child: CircularProgressIndicator(
                                strokeWidth: 2,
                                color: ServicePayColors.accent,
                              ),
                            )
                          : const Text(
                              'Verify',
                              style: TextStyle(
                                color: ServicePayColors.accent,
                                fontWeight: FontWeight.w800,
                              ),
                            ),
                    ),
                  ),
                ),
                if (meterIsVerified) ...[
                  const SizedBox(height: 13),
                  Container(
                    padding: const EdgeInsets.all(15),
                    decoration: BoxDecoration(
                      color: ServicePayColors.brandSoft,
                      borderRadius: BorderRadius.circular(15),
                      border: Border.all(
                        color: ServicePayColors.border,
                      ),
                    ),
                    child: Row(
                      children: [
                        const CircleAvatar(
                          backgroundColor: ServicePayColors.brandSoft,
                          child: Icon(
                            Icons.person_rounded,
                            color: ServicePayColors.accent,
                          ),
                        ),
                        const SizedBox(width: 12),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              const Text(
                                'Meter Customer',
                                style: TextStyle(
                                  color: ServicePayColors.muted,
                                  fontSize: 12,
                                ),
                              ),
                              const SizedBox(height: 3),
                              Text(
                                verifiedCustomerName,
                                style: const TextStyle(
                                  fontSize: 16,
                                  fontWeight: FontWeight.w900,
                                ),
                              ),
                              const SizedBox(height: 2),
                              Text(
                                '${selectedDisco['shortName']} • '
                                '${selectedMeterType['name']}',
                                style: const TextStyle(
                                  color: ServicePayColors.muted,
                                ),
                              ),
                            ],
                          ),
                        ),
                        const Icon(
                          Icons.verified_rounded,
                          color: ServicePayColors.accent,
                        ),
                      ],
                    ),
                  ),
                ],
                const SizedBox(height: 18),
                const Text(
                  'Phone Number',
                  style: TextStyle(
                    fontWeight: FontWeight.w700,
                  ),
                ),
                const SizedBox(height: 8),
                TextFormField(
                  controller: phoneController,
                  enabled: !isBusy,
                  keyboardType: TextInputType.phone,
                  maxLength: 11,
                  inputFormatters: [
                    FilteringTextInputFormatter.digitsOnly,
                    LengthLimitingTextInputFormatter(11),
                  ],
                  validator: validatePhone,
                  decoration: inputDecoration(
                    label: 'Phone Number',
                    hint: 'Enter 11-digit phone number',
                    icon: Icons.phone_outlined,
                  ).copyWith(
                    counterText: '',
                  ),
                ),
                const SizedBox(height: 18),
                const Text(
                  'Amount',
                  style: TextStyle(
                    fontWeight: FontWeight.w700,
                  ),
                ),
                const SizedBox(height: 8),
                TextFormField(
                  controller: amountController,
                  enabled: !isBusy,
                  keyboardType: const TextInputType.numberWithOptions(
                    decimal: true,
                  ),
                  inputFormatters: [
                    FilteringTextInputFormatter.allow(
                      RegExp(r'^\d*\.?\d{0,2}'),
                    ),
                  ],
                  validator: validateAmount,
                  decoration: inputDecoration(
                    label: 'Electricity Amount',
                    hint: '₦1,000 — ₦200,000',
                    icon: Icons.payments_outlined,
                    prefixText: '₦ ',
                  ),
                ),
                const SizedBox(height: 16),
                if (_pendingTransactionId != null)
                  OutlinedButton.icon(
                      onPressed: isBusy ? null : _checkPaymentStatus,
                      icon: const Icon(Icons.refresh),
                      label:
                          const Text('Check pending payment — never resend')),
                Container(
                  padding: const EdgeInsets.all(14),
                  decoration: BoxDecoration(
                    color: const Color(0xFF4B4016),
                    borderRadius: BorderRadius.circular(14),
                    border: Border.all(
                      color: const Color(0xFFAB922B),
                    ),
                  ),
                  child: const Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Icon(
                        Icons.info_outline_rounded,
                        color: Color(0xFFF9C68B),
                      ),
                      SizedBox(width: 9),
                      Expanded(
                        child: Text(
                          'ServicePay entry minimum is ₦1,000; this is not proof of the provider minimum. Verify the meter account before continuing.',
                          style: TextStyle(
                            color: Color(0xFFF4B68F),
                            height: 1.4,
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 23),
                SizedBox(
                  height: 55,
                  child: FilledButton.icon(
                    onPressed: isBusy || !_catalogLoaded || _purchaseBlocked
                        ? null
                        : payElectricity,
                    style: FilledButton.styleFrom(
                      backgroundColor: ServicePayColors.accent, foregroundColor: ServicePayColors.onAccent,
                    ),
                    icon: isPaying
                        ? const SizedBox(
                            width: 22,
                            height: 22,
                            child: CircularProgressIndicator(
                              strokeWidth: 2.4,
                              color: ServicePayColors.onAccent,
                            ),
                          )
                        : const Icon(
                            Icons.electric_bolt_rounded,
                          ),
                    label: Text(
                      isPaying
                          ? 'Processing Payment...'
                          : meterIsVerified
                              ? 'Pay Electricity Bill'
                              : 'Verify Meter First',
                      style: const TextStyle(
                        fontSize: 16,
                        fontWeight: FontWeight.w800,
                      ),
                    ),
                  ),
                ),
                const SizedBox(height: 18),
                const Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Icon(
                      Icons.lock_outline_rounded,
                      color: ServicePayColors.muted,
                      size: 19,
                    ),
                    SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        'Electricity payments are protected with meter verification and your transaction PIN.',
                        style: TextStyle(
                          color: ServicePayColors.muted,
                          height: 1.4,
                        ),
                      ),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _ReceiptRow extends StatelessWidget {
  final String label;
  final String value;
  final Color? valueColor;
  final bool showDivider;

  const _ReceiptRow({
    required this.label,
    required this.value,
    this.valueColor,
    this.showDivider = true,
  });

  @override
  Widget build(
    BuildContext context,
  ) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.symmetric(
        vertical: 10,
      ),
      decoration: BoxDecoration(
        border: showDivider
            ? const Border(
                bottom: BorderSide(
                  color: ServicePayColors.border,
                ),
              )
            : null,
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 105,
            child: Text(
              label,
              style: const TextStyle(
                color: ServicePayColors.muted,
                fontWeight: FontWeight.w600,
              ),
            ),
          ),
          const SizedBox(width: 10),
          Expanded(
            child: SelectableText(
              value,
              textAlign: TextAlign.right,
              style: TextStyle(
                color: valueColor ?? const Color(0xFF171A18),
                fontWeight: FontWeight.w800,
              ),
            ),
          ),
        ],
      ),
    );
  }
}
