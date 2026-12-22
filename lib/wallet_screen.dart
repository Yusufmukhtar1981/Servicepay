import 'services/session_store.dart';
import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';

import 'transactions_screen.dart';
import 'customer_experience_screen.dart';
import 'servicepay_theme.dart';
import 'widgets/customer_dashboard_visuals.dart';
import 'services/customer_feature_config_service.dart';

class WalletScreen extends StatefulWidget {
  const WalletScreen({super.key, this.virtualAccountClient});

  final http.Client? virtualAccountClient;

  @override
  State<WalletScreen> createState() => _WalletScreenState();
}

class _WalletScreenState extends State<WalletScreen> {
  static const String baseUrl = 'https://api.servicepay.ng/api';

  bool isLoading = true;
  bool isRefreshing = false;
  bool hideBalance = false;
  bool isUsingSavedBalance = false;

  String walletNotice = '';

  bool isVirtualAccountLoading = false;
  bool isCreatingVirtualAccount = false;
  bool _vaConsentRecorded = true;
  bool _authorizingConsent = false;
  bool _virtualAccountNeedsStatusCheck = false;
  String _virtualAccountError = '';
  int _virtualAccountReadRevision = 0;

  double walletBalance = 0.0;

  String userName = 'Servicepay Customer';
  String userPhone = '';

  String virtualAccountProvider = '';
  String virtualAccountNumber = '';
  String virtualAccountName = '';
  String virtualAccountBank = '';
  String virtualAccountStatus = 'NOT_CREATED';
  String virtualAccountFailureReason = '';

  List<Map<String, dynamic>> _availableFundingProviders =
      const <Map<String, dynamic>>[
    <String, dynamic>{
      'provider': 'SECUREWAVENG',
      'displayName': 'SecureWaveNG',
      'isPrimary': true,
    },
  ];
  Map<String, Map<String, dynamic>> _accountsByProvider =
      <String, Map<String, dynamic>>{};
  String _selectedFundingProvider = 'SECUREWAVENG';

  List<dynamic> transactions = [];

  bool get hasVirtualAccount {
    return virtualAccountStatus == 'ACTIVE' &&
        virtualAccountNumber.trim().isNotEmpty;
  }

  @override
  void initState() {
    super.initState();
    _loadWallet();
  }

  Future<void> _loadWallet({
    bool showRefreshLoader = false,
  }) async {
    if (!mounted) return;

    setState(() {
      if (showRefreshLoader) {
        isRefreshing = true;
      } else {
        isLoading = true;
      }
    });

    try {
      final SharedPreferences prefs = await SharedPreferences.getInstance();

      final String? token = (await SessionStore.readToken());

      final String savedName = prefs.getString('user_name') ??
          prefs.getString('full_name') ??
          prefs.getString('name') ??
          'Servicepay Customer';

      final String savedPhone =
          prefs.getString('user_phone') ?? prefs.getString('phone') ?? '';

      final double savedBalance = prefs.getDouble('wallet_balance') ?? 0.0;

      if (mounted) {
        setState(() {
          userName = savedName;
          userPhone = savedPhone;
          walletBalance = savedBalance;
          isUsingSavedBalance = true;
        });
      }

      if (token == null || token.trim().isEmpty) {
        _showMessage(
          'Your login session is unavailable. Please sign in again.',
          isError: true,
        );
        if (mounted) {
          setState(() {
            walletNotice =
                'Wallet balance could not be refreshed because your session is unavailable.';
          });
        }
        return;
      }

      await Future.wait([
        _fetchWallet(
          token: token,
          prefs: prefs,
          savedBalance: savedBalance,
        ),
        _fetchVirtualAccount(
          token: token,
          showMessageOnFailure: false,
        ),
      ]);
    } on TimeoutException {
      if (mounted) {
        setState(() {
          walletNotice =
              'Wallet refresh timed out. Showing the last balance saved on this device.';
        });
      }
      _showMessage(
        'Wallet refresh timed out. Please try again.',
        isError: true,
      );
    } catch (_) {
      if (mounted) {
        setState(() {
          walletNotice =
              'Unable to connect. Showing the last balance saved on this device.';
        });
      }
      _showMessage(
        'Unable to connect to Servicepay. Your saved wallet information is still available.',
        isError: true,
      );
    } finally {
      if (mounted) {
        setState(() {
          isLoading = false;
          isRefreshing = false;
        });
      }
    }
  }

  Future<void> _fetchWallet({
    required String token,
    required SharedPreferences prefs,
    required double savedBalance,
  }) async {
    try {
      final http.Response response = await http.get(
        Uri.parse('$baseUrl/wallet'),
        headers: {
          'Accept': 'application/json',
          'Authorization': 'Bearer $token',
        },
      ).timeout(
        const Duration(seconds: 30),
      );

      final dynamic decoded = _decodeResponse(response.body);

      if (response.statusCode >= 200 && response.statusCode < 300) {
        final double newBalance = _extractBalance(decoded) ?? savedBalance;

        final List<dynamic> newTransactions = _extractTransactions(decoded);

        await prefs.setDouble(
          'wallet_balance',
          newBalance,
        );

        if (!mounted) return;

        setState(() {
          walletBalance = newBalance;
          transactions = newTransactions;
          isUsingSavedBalance = false;
          walletNotice = '';
        });
      } else {
        final String message = _extractMessage(
          decoded,
          fallback: 'Unable to refresh wallet right now.',
        );

        _showMessage(
          message,
          isError: true,
        );
        if (mounted) {
          setState(() {
            isUsingSavedBalance = true;
            walletNotice =
                '$message Showing the last balance saved on this device.';
          });
        }
      }
    } on TimeoutException {
      if (!mounted) return;
      setState(() {
        isUsingSavedBalance = true;
        walletNotice =
            'Wallet refresh timed out. Showing the last balance saved on this device.';
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        isUsingSavedBalance = true;
        walletNotice =
            'Unable to connect. Showing the last balance saved on this device.';
      });
    }
  }

  Future<void> _fetchVirtualAccount({
    required String token,
    bool showMessageOnFailure = true,
  }) async {
    if (!mounted) return;

    final int revision = ++_virtualAccountReadRevision;
    setState(() {
      isVirtualAccountLoading = true;
      _virtualAccountError = '';
    });

    try {
      final get = widget.virtualAccountClient?.get ?? http.get;
      final Uri uri = Uri.parse('$baseUrl/securewave/virtual-account').replace(
        queryParameters: <String, String>{
          '_ts': DateTime.now().millisecondsSinceEpoch.toString(),
        },
      );
      final http.Response response = await get(
        uri,
        headers: {
          'Accept': 'application/json',
          'Cache-Control': 'no-cache',
          'Authorization': 'Bearer $token',
        },
      ).timeout(
        const Duration(seconds: 30),
      );

      if (!mounted || revision != _virtualAccountReadRevision) return;
      final dynamic decoded = _decodeResponse(response.body);

      if (response.statusCode >= 200 && response.statusCode < 300) {
        if (!_applyVirtualAccountResponse(decoded)) {
          setState(() {
            _virtualAccountError =
                'Virtual account and funding providers could not be confirmed.';
          });
          if (showMessageOnFailure) {
            _showMessage('Virtual account status could not be confirmed.',
                isError: true);
          }
        }
      } else {
        final String message = _extractMessage(
          decoded,
          fallback: 'Unable to retrieve your virtual account.',
        );
        setState(() {
          _virtualAccountError = message;
        });

        if (showMessageOnFailure) {
          _showMessage(
            message,
            isError: true,
          );
        }
      }
    } catch (_) {
      if (mounted && revision == _virtualAccountReadRevision) {
        setState(() {
          _virtualAccountError =
              'Unable to connect to the virtual account service. Tap Retry to load funding providers.';
        });
      }
      if (revision == _virtualAccountReadRevision && showMessageOnFailure) {
        _showMessage(
          'Unable to connect to the virtual account service.',
          isError: true,
        );
      }
    } finally {
      if (mounted && revision == _virtualAccountReadRevision) {
        setState(() {
          isVirtualAccountLoading = false;
        });
      }
    }
  }

  String _fundingProviderDisplayName(String provider) {
    switch (provider.trim().toUpperCase()) {
      case 'PAYSTACK':
        return 'Paystack';
      case 'SECUREWAVENG':
      case '':
        return 'SecureWaveNG';
      default:
        return provider.trim();
    }
  }

  void _selectFundingProvider(String providerId) {
    final String normalized = providerId.trim().toUpperCase();
    if (normalized.isEmpty || normalized == _selectedFundingProvider) return;
    if (!_availableFundingProviders.any(
        (p) => _stringValue(p['provider']).toUpperCase() == normalized)) {
      return;
    }
    final Map<String, dynamic> account =
        _accountsByProvider[normalized] ??
            const <String, dynamic>{'status': 'NOT_CREATED'};
    setState(() {
      _selectedFundingProvider = normalized;
    });
    _applyVirtualAccount(account);
  }

  bool _applyVirtualAccountResponse(
    dynamic decoded,
  ) {
    if (decoded is! Map || decoded['success'] != true) {
      return false;
    }

    final dynamic responseData = decoded['data'];

    if (responseData is! Map) {
      return false;
    }

    // Parse available providers (Fincra is intentionally never shown to customers).
    final dynamic rawProviders = responseData['availableProviders'];
    List<Map<String, dynamic>> parsedProviders = _availableFundingProviders;
    if (rawProviders is List) {
      final List<Map<String, dynamic>> allowed = rawProviders
          .whereType<Map>()
          .map((Map item) => Map<String, dynamic>.from(item))
          .where((Map<String, dynamic> item) {
            final String id = _stringValue(item['provider']).toUpperCase();
            return id == 'SECUREWAVENG' || id == 'PAYSTACK';
          })
          .toList(growable: false);
      if (allowed.isNotEmpty) {
        parsedProviders = allowed;
      }
    }

    final Map<String, Map<String, dynamic>> nextAccounts =
        <String, Map<String, dynamic>>{};
    final dynamic rawByProvider = responseData['accountsByProvider'];
    if (rawByProvider is Map) {
      for (final MapEntry<dynamic, dynamic> entry in rawByProvider.entries) {
        final String key = entry.key.toString().trim().toUpperCase();
        if ((key == 'SECUREWAVENG' || key == 'PAYSTACK') && entry.value is Map) {
          nextAccounts[key] = Map<String, dynamic>.from(entry.value as Map);
        }
      }
    }

    final dynamic accountData = responseData['virtualAccount'] ??
        responseData['virtual_account'] ??
        responseData;

    if (accountData is Map) {
      final String accProvider =
          _stringValue(accountData['provider']).toUpperCase();
      final String key =
          accProvider == 'PAYSTACK' ? 'PAYSTACK' : 'SECUREWAVENG';
      nextAccounts.putIfAbsent(
        key,
        () => Map<String, dynamic>.from(accountData),
      );
    }

    String nextSelected = _selectedFundingProvider;
    if (!parsedProviders.any(
        (p) => _stringValue(p['provider']).toUpperCase() == nextSelected)) {
      nextSelected = _stringValue(parsedProviders.first['provider']).toUpperCase();
    }

    if (mounted) {
      setState(() {
        _availableFundingProviders = parsedProviders;
        _accountsByProvider = nextAccounts;
        _selectedFundingProvider = nextSelected;
        if (responseData.containsKey('consentRecorded')) {
          _vaConsentRecorded = responseData['consentRecorded'] == true;
        }
      });
    }

    final Map<String, dynamic>? selectedAccount = nextAccounts[nextSelected];
    if (selectedAccount != null) {
      return _applyVirtualAccount(selectedAccount);
    }

    return accountData is Map && _applyVirtualAccount(accountData);
  }

  bool get _hasConfirmedVirtualAccount =>
      hasVirtualAccount &&
      RegExp(r'^\d{10}$').hasMatch(virtualAccountNumber) &&
      virtualAccountName.isNotEmpty &&
      virtualAccountBank.isNotEmpty;

  Future<void> _checkVirtualAccountStatus() async {
    if (isCreatingVirtualAccount || isVirtualAccountLoading) return;
    final token = (await SessionStore.readToken()) ?? '';
    if (token.trim().isEmpty) {
      _showMessage('Your session has expired. Please sign in again.',
          isError: true);
      return;
    }
    if (isCreatingVirtualAccount || isVirtualAccountLoading) return;
    await _fetchVirtualAccount(token: token);
  }

  Future<void> _authorizeVirtualAccountConsent() async {
    if (_authorizingConsent || isCreatingVirtualAccount) return;
    setState(() => _authorizingConsent = true);
    try {
      final token = (await SessionStore.readToken()) ?? '';
      if (token.trim().isEmpty) {
        _showMessage('Your session has expired. Please login again.', isError: true);
        return;
      }
      final post = widget.virtualAccountClient?.post ?? http.post;
      final response = await post(
        Uri.parse('$baseUrl/securewave/virtual-account/authorize-consent'),
        headers: <String, String>{
          'Content-Type': 'application/json',
          'Authorization': 'Bearer $token',
        },
        body: jsonEncode(<String, dynamic>{
          'consentAccepted': true,
          'source': 'IN_APP_PROMPT',
        }),
      ).timeout(const Duration(seconds: 55));

      if (!mounted) return;
      final dynamic decoded = _decodeResponse(response.body);
      if (response.statusCode >= 200 && response.statusCode < 300) {
        setState(() => _vaConsentRecorded = true);
        await _fetchVirtualAccount(token: token, showMessageOnFailure: false);
        _showMessage(
          'Virtual account authorization saved. Your funding account is ready.',
          isError: false,
        );
      } else {
        _showMessage(
          _extractMessage(decoded, fallback: 'Unable to authorize virtual account right now.'),
          isError: true,
        );
      }
    } catch (_) {
      if (mounted) {
        _showMessage('Unable to complete virtual account authorization.', isError: true);
      }
    } finally {
      if (mounted) setState(() => _authorizingConsent = false);
    }
  }

  Future<void> _createVirtualAccount() async {
    if (isCreatingVirtualAccount ||
        isVirtualAccountLoading ||
        hasVirtualAccount ||
        _virtualAccountNeedsStatusCheck ||
        !const {
          'NOT_CREATED',
          'FAILED',
          'CONSENT_REQUIRED',
          'PROVIDER_UNAVAILABLE',
          'PROVIDER_LIMIT_REACHED',
        }.contains(virtualAccountStatus)) {
      return;
    }

    setState(() {
      isCreatingVirtualAccount = true;
    });

    String token = '';
    bool dispatched = false;
    try {
      token = (await SessionStore.readToken()) ?? '';
      if (!mounted) return;

      if (token.trim().isEmpty) {
        _showMessage(
          'Your login session has expired. Please sign in again.',
          isError: true,
        );
        return;
      }

      final post = widget.virtualAccountClient?.post ?? http.post;
      dispatched = true;
      final bool isPaystackSelected = _selectedFundingProvider == 'PAYSTACK';
      final http.Response response = await post(
        Uri.parse(
          '$baseUrl/securewave/virtual-account',
        ),
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'Authorization': 'Bearer $token',
        },
        body: isPaystackSelected
            ? jsonEncode(<String, dynamic>{
                'provider': 'PAYSTACK',
                'consentAccepted': true,
              })
            : null,
      ).timeout(
        const Duration(seconds: 55),
      );

      final dynamic decoded = _decodeResponse(response.body);
      final bool success = response.statusCode >= 200 &&
          response.statusCode < 300 &&
          decoded is Map &&
          decoded['success'] == true;
      final dynamic details = success ? decoded['data'] : null;

      if (details is Map &&
          _applyVirtualAccount(details, requireConfirmedAccount: true)) {
        final String resolvedProvider =
            _stringValue(details['provider']).toUpperCase();
        final String providerKey = resolvedProvider.isNotEmpty
            ? resolvedProvider
            : _selectedFundingProvider;
        // A concurrent refresh started before the POST completed may be stale.
        ++_virtualAccountReadRevision;
        if (mounted) {
          setState(() {
            _accountsByProvider = <String, Map<String, dynamic>>{
              ..._accountsByProvider,
              providerKey: Map<String, dynamic>.from(details),
            };
            isVirtualAccountLoading = false;
          });
        }
        _showMessage(
          _extractMessage(
            decoded,
            fallback: 'Virtual account created successfully.',
          ),
          isError: false,
        );
        return;
      }
      await _verifyVirtualAccountAfterRequest(token,
          rejectionMessage: response.statusCode >= 400
              ? _extractMessage(decoded,
                  fallback: 'Unable to create your virtual account.')
              : null);
    } catch (_) {
      if (dispatched) {
        await _verifyVirtualAccountAfterRequest(token);
      } else {
        _showMessage('Unable to start the virtual account request.',
            isError: true);
      }
    } finally {
      if (mounted) {
        setState(() {
          isCreatingVirtualAccount = false;
        });
      }
    }
  }

  Future<void> _verifyVirtualAccountAfterRequest(
    String token, {
    String? rejectionMessage,
  }) async {
    if (!mounted) return;
    setState(() => _virtualAccountNeedsStatusCheck = true);
    // A transport error may mean the server completed the request. Read the
    // saved result once; never send another creation request automatically.
    await _fetchVirtualAccount(token: token, showMessageOnFailure: false);
    if (_hasConfirmedVirtualAccount) {
      _showMessage('Your virtual account is ready.', isError: false);
    } else if (rejectionMessage != null && virtualAccountStatus != 'PENDING') {
      _showMessage(rejectionMessage, isError: true);
    } else {
      _showMessage(
        'Account creation has not been confirmed. Check your account status before trying again.',
        isError: true,
      );
    }
  }

  bool _applyVirtualAccount(
    Map<dynamic, dynamic> accountData, {
    bool requireConfirmedAccount = false,
  }) {
    if (!mounted) return false;
    final status = _stringValue(accountData['status']).toUpperCase();
    if (!const {'NOT_CREATED', 'FAILED', 'PENDING', 'DISABLED', 'ACTIVE'}
        .contains(status)) {
      return false;
    }
    final number =
        _stringValue(accountData['accountNumber'] ?? accountData['account_number']);
    final name =
        _stringValue(accountData['accountName'] ?? accountData['account_name']);
    final bank = _stringValue(accountData['bankName'] ??
        accountData['bank_name'] ??
        accountData['bank']);
    if (requireConfirmedAccount &&
        (status != 'ACTIVE' ||
            !RegExp(r'^\d{10}$').hasMatch(number) ||
            name.isEmpty ||
            bank.isEmpty)) {
      return false;
    }
    setState(() {
      virtualAccountProvider = _stringValue(accountData['provider']);
      virtualAccountNumber = number;
      virtualAccountName = name;
      virtualAccountBank = bank;
      virtualAccountStatus = status;
      _virtualAccountNeedsStatusCheck = false;
      virtualAccountFailureReason = _stringValue(
        accountData['failureReason'] ?? accountData['failure_reason'],
      );
    });
    return true;
  }

  Future<void> _copyAccountNumber([
    String? accountNumberOverride,
    String? providerLabel,
  ]) async {
    final String targetNumber =
        (accountNumberOverride ?? virtualAccountNumber).trim();
    if (targetNumber.isEmpty) return;

    await Clipboard.setData(
      ClipboardData(
        text: targetNumber,
      ),
    );

    final String label = (providerLabel ?? '').trim();
    _showMessage(
      label.isNotEmpty
          ? '$label account number copied.'
          : 'Account number copied.',
      isError: false,
    );
  }

  List<Map<String, dynamic>> _activeVirtualAccounts() {
    const List<String> order = <String>['SECUREWAVENG', 'PAYSTACK'];
    final List<Map<String, dynamic>> active = <Map<String, dynamic>>[];

    for (final String providerKey in order) {
      final Map<String, dynamic>? raw = _accountsByProvider[providerKey];
      if (raw == null) continue;
      final String number = _stringValue(
        raw['accountNumber'] ?? raw['account_number'],
      );
      final String rawStatus = _stringValue(raw['status']).toUpperCase();
      final String effectiveStatus =
          rawStatus.isEmpty && number.isNotEmpty ? 'ACTIVE' : rawStatus;
      if (effectiveStatus == 'ACTIVE' && number.isNotEmpty) {
        active.add(<String, dynamic>{
          'provider': providerKey,
          'accountNumber': number,
          'accountName': _stringValue(
            raw['accountName'] ?? raw['account_name'],
          ),
          'bankName': _stringValue(
            raw['bankName'] ?? raw['bank_name'],
          ),
          'status': effectiveStatus,
        });
      }
    }

    if (active.isEmpty && hasVirtualAccount) {
      final String fallbackProvider = virtualAccountProvider.isNotEmpty
          ? virtualAccountProvider
          : _selectedFundingProvider;
      active.add(<String, dynamic>{
        'provider': fallbackProvider,
        'accountNumber': virtualAccountNumber,
        'accountName': virtualAccountName,
        'bankName': virtualAccountBank,
        'status': virtualAccountStatus,
      });
    }

    return active;
  }

  Future<void> _openTransactionsScreen() async {
    await _openWalletDestination(const TransactionsScreen());
  }

  Future<void> _openWalletDestination(Widget screen) async {
    await Navigator.push(
      context,
      MaterialPageRoute<void>(builder: (_) => screen),
    );

    if (!mounted) return;
    await _loadWallet(showRefreshLoader: true);
  }

  dynamic _decodeResponse(String body) {
    if (body.trim().isEmpty) {
      return null;
    }

    try {
      return jsonDecode(body);
    } catch (_) {
      return null;
    }
  }

  String _stringValue(
    dynamic value, {
    String fallback = '',
  }) {
    if (value == null) {
      return fallback;
    }

    final String result = value.toString().trim();

    return result.isEmpty ? fallback : result;
  }

  double? _extractBalance(dynamic data) {
    if (data is! Map) {
      return null;
    }

    final List<dynamic> possibleValues = [
      data['walletBalance'],
      data['wallet_balance'],
      data['balance'],
      data['availableBalance'],
      data['available_balance'],
      data['data'] is Map ? data['data']['walletBalance'] : null,
      data['data'] is Map ? data['data']['wallet_balance'] : null,
      data['data'] is Map ? data['data']['balance'] : null,
      data['wallet'] is Map ? data['wallet']['balance'] : null,
      data['user'] is Map ? data['user']['walletBalance'] : null,
      data['user'] is Map ? data['user']['balance'] : null,
    ];

    for (final dynamic value in possibleValues) {
      final double? parsed = _toDouble(value);

      if (parsed != null) {
        return parsed;
      }
    }

    return null;
  }

  List<dynamic> _extractTransactions(
    dynamic data,
  ) {
    if (data is! Map) {
      return [];
    }

    final dynamic directTransactions = data['transactions'];

    if (directTransactions is List) {
      return directTransactions;
    }

    final dynamic responseData = data['data'];

    if (responseData is Map) {
      final dynamic nestedTransactions = responseData['transactions'];

      if (nestedTransactions is List) {
        return nestedTransactions;
      }
    }

    if (responseData is List) {
      return responseData;
    }

    return [];
  }

  double? _toDouble(dynamic value) {
    if (value == null) {
      return null;
    }

    if (value is num) {
      return value.toDouble();
    }

    return double.tryParse(
      value.toString().replaceAll(',', '').trim(),
    );
  }

  String _extractMessage(
    dynamic data, {
    required String fallback,
  }) {
    if (data is Map) {
      final dynamic message =
          data['message'] ?? data['error'] ?? data['detail'];

      if (message != null && message.toString().trim().isNotEmpty) {
        return message.toString();
      }
    }

    return fallback;
  }

  void _showMessage(
    String message, {
    required bool isError,
  }) {
    if (!mounted) return;

    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(message),
          backgroundColor:
              isError ? const Color(0xFFDC2626) : const Color(0xFF059669),
          behavior: SnackBarBehavior.floating,
        ),
      );
  }

  String _formatMoney(double amount) {
    final String fixed = amount.toStringAsFixed(2);

    final List<String> parts = fixed.split('.');

    final String whole = parts.first;
    final String decimal = parts.last;

    final StringBuffer formatted = StringBuffer();

    for (int index = 0; index < whole.length; index++) {
      formatted.write(whole[index]);

      final int remaining = whole.length - index - 1;

      if (remaining > 0 && remaining % 3 == 0) {
        formatted.write(',');
      }
    }

    return '${formatted.toString()}.$decimal';
  }

  String _formatDate(dynamic value) {
    if (value == null) {
      return 'Recently';
    }

    try {
      final DateTime date = DateTime.parse(
        value.toString(),
      ).toLocal();

      final String day = date.day.toString().padLeft(2, '0');

      final String month = date.month.toString().padLeft(2, '0');

      final String hour = date.hour.toString().padLeft(2, '0');

      final String minute = date.minute.toString().padLeft(2, '0');

      return '$day/$month/${date.year}, $hour:$minute';
    } catch (_) {
      return value.toString();
    }
  }

  String _transactionTitle(
    dynamic transaction,
  ) {
    if (transaction is! Map) {
      return 'Wallet Transaction';
    }

    final dynamic title = transaction['title'] ??
        transaction['description'] ??
        transaction['serviceType'] ??
        transaction['type'];

    if (title == null || title.toString().trim().isEmpty) {
      return 'Wallet Transaction';
    }

    return title
        .toString()
        .replaceAll('_', ' ')
        .toLowerCase()
        .split(' ')
        .map(
          (String word) => word.isEmpty
              ? ''
              : '${word[0].toUpperCase()}${word.substring(1)}',
        )
        .join(' ');
  }

  double _transactionAmount(
    dynamic transaction,
  ) {
    if (transaction is! Map) {
      return 0.0;
    }

    return _toDouble(
          transaction['amount'] ?? transaction['value'],
        ) ??
        0.0;
  }

  bool _isCreditTransaction(
    dynamic transaction,
  ) {
    if (transaction is! Map) {
      return false;
    }

    final String type = (transaction['transactionType'] ??
            transaction['type'] ??
            transaction['direction'] ??
            '')
        .toString()
        .toUpperCase();

    final String serviceType =
        (transaction['serviceType'] ?? '').toString().toUpperCase();

    return type.contains('CREDIT') ||
        type.contains('INCOMING') ||
        type.contains('RECEIVED') ||
        serviceType.contains('FUNDING') ||
        serviceType.contains('DEPOSIT');
  }

  String _transactionStatus(
    dynamic transaction,
  ) {
    if (transaction is! Map) {
      return '';
    }

    return (transaction['status'] ?? '').toString().toUpperCase();
  }

  Color _statusColor(String status) {
    switch (status.toUpperCase()) {
      case 'ACTIVE':
      case 'SUCCESS':
      case 'SUCCESSFUL':
      case 'COMPLETED':
      case 'APPROVED':
        return ServicePayColors.success;

      case 'FAILED':
      case 'CANCELLED':
      case 'REVERSED':
      case 'REJECTED':
        return ServicePayColors.danger;

      case 'PENDING':
      case 'PROCESSING':
        return ServicePayColors.warning;

      default:
        return ServicePayColors.muted;
    }
  }

  String _virtualAccountMessage() {
    final bool isPaystack = _selectedFundingProvider == 'PAYSTACK';
    if (_virtualAccountNeedsStatusCheck) {
      return 'Your request could not be confirmed. Check your account status before trying again.';
    }
    switch (virtualAccountStatus) {
      case 'PENDING':
      case 'PROCESSING':
        return isPaystack
            ? 'Your Paystack virtual account request is being processed. Check its status before trying again.'
            : 'Your virtual account request is being processed. Check its status before trying again.';

      case 'CONSENT_REQUIRED':
        return 'Tap Authorize Virtual Account once to automatically receive your dedicated Paystack (Wema Bank) funding account.';

      case 'IDENTITY_VERIFICATION_REQUIRED':
        return virtualAccountFailureReason.isNotEmpty
            ? virtualAccountFailureReason
            : 'Identity verification is required before Paystack can issue your virtual account.';

      case 'MISSING_CUSTOMER_INFORMATION':
        return virtualAccountFailureReason.isNotEmpty
            ? virtualAccountFailureReason
            : 'Please complete your profile name, email, and phone number to generate a virtual account.';

      case 'PROVIDER_UNAVAILABLE':
      case 'PROVIDER_LIMIT_REACHED':
        return virtualAccountFailureReason.isNotEmpty
            ? virtualAccountFailureReason
            : 'This bank provider is temporarily unavailable. You can still fund your wallet using your other virtual account.';

      case 'FAILED':
        return virtualAccountFailureReason.isNotEmpty
            ? virtualAccountFailureReason
            : isPaystack
                ? 'Paystack virtual account creation was unsuccessful. Tap Retry to try again.'
                : 'Virtual account creation was unsuccessful. Tap Retry to try again.';

      case 'DISABLED':
        return 'This virtual account is currently unavailable.';

      default:
        return isPaystack
            ? 'Create a Paystack dedicated bank account to fund your ServicePay wallet automatically.'
            : 'Create a dedicated bank account for funding your ServicePay wallet.';
    }
  }

  @override
  Widget build(BuildContext context) {
    return CustomerFeatureGate(
      featureKey: 'WALLET',
      child: Scaffold(
        backgroundColor: ServicePayColors.canvas,
        appBar: AppBar(
          backgroundColor: ServicePayColors.canvas,
          foregroundColor: ServicePayColors.ink,
          iconTheme: const IconThemeData(
            color: ServicePayColors.ink,
          ),
          surfaceTintColor: Colors.transparent,
          elevation: 0,
          titleSpacing: 20,
          title: const Text(
            'Wallet',
            style: TextStyle(
              color: ServicePayColors.ink,
              fontSize: 24,
              fontWeight: FontWeight.w700,
            ),
          ),
          actions: [
            IconButton(
              tooltip: 'Refresh wallet',
              onPressed: isRefreshing
                  ? null
                  : () {
                      _loadWallet(
                        showRefreshLoader: true,
                      );
                    },
              icon: isRefreshing
                  ? const SizedBox(
                      width: 22,
                      height: 22,
                      child: CircularProgressIndicator(
                        strokeWidth: 2.4,
                        color: ServicePayColors.accent,
                      ),
                    )
                  : const Icon(
                      Icons.refresh_rounded,
                      color: ServicePayColors.ink,
                    ),
            ),
            const SizedBox(width: 8),
          ],
        ),
        body: isLoading
            ? const Center(
                child: CircularProgressIndicator(
                  color: ServicePayColors.accent,
                ),
              )
            : RefreshIndicator(
                color: ServicePayColors.brand,
                onRefresh: () => _loadWallet(
                  showRefreshLoader: true,
                ),
                child: LayoutBuilder(
                  builder: (
                    BuildContext context,
                    BoxConstraints constraints,
                  ) {
                    final double horizontalPadding =
                        constraints.maxWidth >= 700 ? 32 : 16;

                    final double contentWidth = constraints.maxWidth >= 900
                        ? 850
                        : constraints.maxWidth;

                    return SingleChildScrollView(
                      physics: const AlwaysScrollableScrollPhysics(),
                      padding: EdgeInsets.fromLTRB(
                        horizontalPadding,
                        8,
                        horizontalPadding,
                        30,
                      ),
                      child: Center(
                        child: ConstrainedBox(
                          constraints: BoxConstraints(
                            maxWidth: contentWidth,
                          ),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              _buildWalletCard(),
                              if (walletNotice.isNotEmpty) ...[
                                const SizedBox(height: 12),
                                _buildWalletNotice(),
                              ],
                              const SizedBox(height: 18),
                              _buildVirtualAccountCard(),
                              const SizedBox(height: 18),
                              _buildAccountStatementEntry(),
                              const SizedBox(height: 26),
                              _buildTransactionsSection(),
                            ],
                          ),
                        ),
                      ),
                    );
                  },
                ),
              ),
      ),
    );
  }

  Widget _buildWalletCard() {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(22),
      decoration: BoxDecoration(
        gradient: const LinearGradient(
          colors: <Color>[
            CustomerDashboardPalette.walletStart,
            CustomerDashboardPalette.walletEnd,
          ],
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
        ),
        borderRadius: BorderRadius.circular(26),
        boxShadow: [
          BoxShadow(
            color: const Color(0x59020C0A),
            blurRadius: 24,
            offset: const Offset(0, 12),
          ),
        ],
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                width: 46,
                height: 46,
                decoration: BoxDecoration(
                  color: CustomerDashboardPalette.onWallet.withValues(alpha: 0.12),
                  borderRadius: BorderRadius.circular(15),
                ),
                child: const Icon(
                  Icons.account_balance_wallet_rounded,
                  color: CustomerDashboardPalette.onWallet,
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      userName,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        color: CustomerDashboardPalette.onWallet,
                        fontSize: 16,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    if (userPhone.isNotEmpty)
                      Text(
                        userPhone,
                        style: TextStyle(
                          color: CustomerDashboardPalette.onWallet,
                          fontSize: 15,
                          fontWeight: FontWeight.w500,
                        ),
                      ),
                  ],
                ),
              ),
              IconButton(
                tooltip: hideBalance ? 'Show balance' : 'Hide balance',
                onPressed: () {
                  setState(() {
                    hideBalance = !hideBalance;
                  });
                },
                icon: Icon(
                  hideBalance
                      ? Icons.visibility_off_rounded
                      : Icons.visibility_rounded,
                  color: CustomerDashboardPalette.onWallet,
                ),
              ),
            ],
          ),
          const SizedBox(height: 28),
          Text(
            isUsingSavedBalance ? 'Last Saved Balance' : 'Available Balance',
            style: TextStyle(
              color: CustomerDashboardPalette.onWallet,
              fontSize: 16,
              fontWeight: FontWeight.w600,
            ),
          ),
          const SizedBox(height: 5),
          AnimatedSwitcher(
            duration: const Duration(
              milliseconds: 250,
            ),
            child: Text(
              hideBalance ? '₦ ••••••••' : '₦${_formatMoney(walletBalance)}',
              key: ValueKey(hideBalance),
              style: const TextStyle(
                color: CustomerDashboardPalette.onWallet,
                fontSize: 36,
                fontWeight: FontWeight.w700,
                letterSpacing: -0.5,
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildWalletNotice() {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: const Color(0xFF4B3316),
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: const Color(0xFFAB702B)),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Icon(
            Icons.info_outline_rounded,
            color: Color(0xFFF8AB8C),
            size: 20,
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Text(
              walletNotice,
              style: const TextStyle(
                color: Color(0xFFF2AA91),
                fontSize: 14,
                height: 1.4,
                fontWeight: FontWeight.w600,
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildVirtualAccountCard() {
    if (isVirtualAccountLoading) {
      return Container(
        width: double.infinity,
        padding: const EdgeInsets.all(22),
        decoration: _whiteCardDecoration(),
        child: const Row(
          children: [
            CircularProgressIndicator(
              strokeWidth: 2.5,
              color: ServicePayColors.accent,
            ),
            SizedBox(width: 14),
            Expanded(
              child: Text(
                'Loading funding providers and virtual account...',
                style: TextStyle(
                  color: ServicePayColors.ink,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
          ],
        ),
      );
    }

    if (_virtualAccountError.isNotEmpty &&
        !hasVirtualAccount &&
        !_virtualAccountNeedsStatusCheck &&
        virtualAccountStatus != 'PENDING') {
      return Container(
        width: double.infinity,
        padding: const EdgeInsets.all(20),
        decoration: _whiteCardDecoration(),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Icon(
                  Icons.error_outline_rounded,
                  color: ServicePayColors.danger,
                  size: 22,
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Text(
                    _virtualAccountError,
                    style: const TextStyle(
                      color: ServicePayColors.ink,
                      fontSize: 14,
                      fontWeight: FontWeight.w600,
                      height: 1.4,
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 14),
            OutlinedButton.icon(
              key: const Key('virtual_account_retry_button'),
              onPressed: _checkVirtualAccountStatus,
              icon: const Icon(Icons.refresh_rounded),
              label: const Text('Retry'),
            ),
          ],
        ),
      );
    }

    final List<Map<String, dynamic>> activeAccounts = _activeVirtualAccounts();
    final bool selectedProviderHasActiveAccount = activeAccounts.any(
      (Map<String, dynamic> acc) =>
          _stringValue(acc['provider']).toUpperCase() ==
          _selectedFundingProvider,
    );

    if (activeAccounts.isNotEmpty) {
      return Container(
        width: double.infinity,
        padding: const EdgeInsets.all(16),
        decoration: _whiteCardDecoration(),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                const Expanded(
                  child: Text(
                    'Virtual Accounts',
                    style: TextStyle(
                      color: ServicePayColors.ink,
                      fontSize: 16,
                      fontWeight: FontWeight.w800,
                    ),
                  ),
                ),
                Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 9,
                    vertical: 4,
                  ),
                  decoration: BoxDecoration(
                    color: ServicePayColors.brandSoft,
                    borderRadius: BorderRadius.circular(20),
                  ),
                  child: Text(
                    activeAccounts.length == 1
                        ? '1 Active'
                        : '${activeAccounts.length} Active',
                    style: const TextStyle(
                      color: ServicePayColors.accent,
                      fontSize: 11.5,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 10),
            _buildFundingProviderSelector(),
            if (!_vaConsentRecorded &&
                !activeAccounts.any((a) =>
                    _stringValue(a['provider']).toUpperCase() == 'PAYSTACK')) ...[
              const SizedBox(height: 10),
              Container(
                width: double.infinity,
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(
                  color: ServicePayColors.brandSoft,
                  borderRadius: BorderRadius.circular(12),
                  border: Border.all(
                    color: ServicePayColors.accent.withValues(alpha: 0.28),
                  ),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Text(
                      'Authorize Paystack (Wema Bank) Virtual Account',
                      style: TextStyle(
                        color: ServicePayColors.ink,
                        fontSize: 13.5,
                        fontWeight: FontWeight.w800,
                      ),
                    ),
                    const SizedBox(height: 4),
                    const Text(
                      'Authorize once to automatically generate your second dedicated bank transfer account for instant wallet funding.',
                      style: TextStyle(
                        color: ServicePayColors.muted,
                        fontSize: 12.5,
                        height: 1.35,
                      ),
                    ),
                    const SizedBox(height: 10),
                    SizedBox(
                      width: double.infinity,
                      child: FilledButton.icon(
                        key: const Key('authorize_va_consent_button'),
                        style: FilledButton.styleFrom(
                          backgroundColor: ServicePayColors.accent,
                          foregroundColor: ServicePayColors.onAccent,
                        ),
                        onPressed: _authorizingConsent
                            ? null
                            : _authorizeVirtualAccountConsent,
                        icon: _authorizingConsent
                            ? const SizedBox(
                                width: 16,
                                height: 16,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                  color: Colors.white,
                                ),
                              )
                            : const Icon(Icons.verified_user_rounded, size: 18),
                        label: Text(
                          _authorizingConsent
                              ? 'Authorizing & Generating...'
                              : 'Authorize Virtual Account',
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ],
            const SizedBox(height: 12),
            ...List<Widget>.generate(activeAccounts.length, (int index) {
              final Map<String, dynamic> acc = activeAccounts[index];
              return Padding(
                padding: EdgeInsets.only(
                  bottom: index < activeAccounts.length - 1 ? 10 : 0,
                ),
                child: _buildCompactVirtualAccountCard(acc),
              );
            }),
            if (!selectedProviderHasActiveAccount) ...[
              const SizedBox(height: 12),
              _buildSelectedProviderSetupBanner(),
            ],
            const SizedBox(height: 10),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 9),
              decoration: BoxDecoration(
                color: ServicePayColors.brandSoft,
                borderRadius: BorderRadius.circular(12),
              ),
              child: const Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Icon(
                    Icons.bolt_rounded,
                    size: 16,
                    color: ServicePayColors.accent,
                  ),
                  SizedBox(width: 7),
                  Expanded(
                    child: Text(
                      'Transfers to any active account above credit your ServicePay wallet automatically.',
                      style: TextStyle(
                        color: ServicePayColors.accent,
                        fontSize: 12.5,
                        fontWeight: FontWeight.w600,
                        height: 1.35,
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
      );
    }

    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(18),
      decoration: _whiteCardDecoration(),
      child: Column(
        children: [
          Align(
            alignment: Alignment.centerLeft,
            child: _buildFundingProviderSelector(),
          ),
          const SizedBox(height: 14),
          _buildSelectedProviderSetupBanner(),
        ],
      ),
    );
  }

  Widget _buildCompactVirtualAccountCard(Map<String, dynamic> account) {
    final String providerKey =
        _stringValue(account['provider']).toUpperCase();
    final bool isPaystack = providerKey == 'PAYSTACK';
    final String providerLabel = _fundingProviderDisplayName(providerKey);
    final String bankName = _stringValue(account['bankName']).isNotEmpty
        ? _stringValue(account['bankName'])
        : '$providerLabel Virtual Account';
    final String accountNumber = _stringValue(account['accountNumber']);
    final String accountName = _stringValue(account['accountName']).isNotEmpty
        ? _stringValue(account['accountName'])
        : userName;
    final String status = _stringValue(account['status']).isNotEmpty
        ? _stringValue(account['status']).toUpperCase()
        : 'ACTIVE';

    final List<Color> cardGradient = isPaystack
        ? const <Color>[Color(0xFF0E4429), Color(0xFF15803D)]
        : const <Color>[Color(0xFF082F1E), Color(0xFF14532D)];

    return Container(
      key: Key('virtual_account_card_$providerKey'),
      width: double.infinity,
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 13),
      decoration: BoxDecoration(
        gradient: LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: cardGradient,
        ),
        borderRadius: BorderRadius.circular(16),
        border: Border.all(
          color: const Color(0xFF22C55E).withValues(alpha: 0.38),
          width: 1,
        ),
        boxShadow: [
          BoxShadow(
            color: const Color(0xFF0B3D24).withValues(alpha: 0.16),
            blurRadius: 10,
            offset: const Offset(0, 4),
          ),
        ],
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                width: 32,
                height: 32,
                decoration: BoxDecoration(
                  color: const Color(0xFF22C55E).withValues(alpha: 0.2),
                  borderRadius: BorderRadius.circular(10),
                  border: Border.all(
                    color: const Color(0xFF4ADE80).withValues(alpha: 0.45),
                  ),
                ),
                child: Icon(
                  isPaystack
                      ? Icons.layers_rounded
                      : Icons.account_balance_rounded,
                  size: 17,
                  color: const Color(0xFF86EFAC),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      providerLabel,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        color: Colors.white,
                        fontSize: 14,
                        fontWeight: FontWeight.w800,
                        letterSpacing: 0.2,
                      ),
                    ),
                    Text(
                      'Provider: $providerLabel',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        color: Colors.white.withValues(alpha: 0.78),
                        fontSize: 11,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              Container(
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
                decoration: BoxDecoration(
                  color: const Color(0xFF22C55E).withValues(alpha: 0.22),
                  borderRadius: BorderRadius.circular(20),
                  border: Border.all(
                    color: const Color(0xFF4ADE80).withValues(alpha: 0.75),
                  ),
                ),
                child: Text(
                  status,
                  style: const TextStyle(
                    color: Color(0xFFBBF7D0),
                    fontSize: 10.5,
                    fontWeight: FontWeight.w800,
                    letterSpacing: 0.4,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 11),
          Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      bankName,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        color: Color(0xFFBBF7D0),
                        fontSize: 12,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    const SizedBox(height: 2),
                    FittedBox(
                      fit: BoxFit.scaleDown,
                      alignment: Alignment.centerLeft,
                      child: Text(
                        accountNumber,
                        style: const TextStyle(
                          color: Colors.white,
                          fontSize: 22,
                          letterSpacing: 1.4,
                          fontWeight: FontWeight.w800,
                        ),
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              Material(
                color: const Color(0xFF22C55E).withValues(alpha: 0.22),
                borderRadius: BorderRadius.circular(11),
                child: InkWell(
                  key: Key('copy_account_number_$providerKey'),
                  borderRadius: BorderRadius.circular(11),
                  onTap: () =>
                      _copyAccountNumber(accountNumber, providerLabel),
                  child: const Padding(
                    padding: EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(
                          Icons.copy_rounded,
                          size: 15,
                          color: Colors.white,
                        ),
                        SizedBox(width: 4),
                        Text(
                          'Copy',
                          style: TextStyle(
                            color: Colors.white,
                            fontSize: 12,
                            fontWeight: FontWeight.w700,
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          Container(
            width: double.infinity,
            padding: const EdgeInsets.only(top: 7),
            decoration: BoxDecoration(
              border: Border(
                top: BorderSide(
                  color: Colors.white.withValues(alpha: 0.14),
                ),
              ),
            ),
            child: Row(
              children: [
                Text(
                  'Account Name: ',
                  style: TextStyle(
                    color: Colors.white.withValues(alpha: 0.72),
                    fontSize: 11.5,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                Expanded(
                  child: Text(
                    accountName,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      color: Colors.white,
                      fontSize: 12,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildSelectedProviderSetupBanner() {
    final bool isPaystack = _selectedFundingProvider == 'PAYSTACK';
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: ServicePayColors.brandSoft,
        borderRadius: BorderRadius.circular(15),
        border: Border.all(
          color: ServicePayColors.brand.withValues(alpha: 0.22),
        ),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Container(
                width: 36,
                height: 36,
                decoration: BoxDecoration(
                  color: ServicePayColors.brand.withValues(alpha: 0.12),
                  borderRadius: BorderRadius.circular(11),
                ),
                child: Icon(
                  isPaystack
                      ? Icons.layers_rounded
                      : Icons.account_balance_rounded,
                  color: ServicePayColors.accent,
                  size: 19,
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  isPaystack
                      ? 'Paystack Dedicated Virtual Account'
                      : 'SecureWaveNG Dedicated Virtual Account',
                  style: const TextStyle(
                    color: ServicePayColors.ink,
                    fontSize: 14.5,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 6),
          Text(
            _virtualAccountMessage(),
            style: const TextStyle(
              color: ServicePayColors.muted,
              fontSize: 13,
              height: 1.4,
            ),
          ),
          const SizedBox(height: 12),
          if ((_virtualAccountNeedsStatusCheck ||
                  virtualAccountStatus == 'PENDING' ||
                  virtualAccountStatus == 'PROCESSING') &&
              !isCreatingVirtualAccount)
            OutlinedButton.icon(
              onPressed: isVirtualAccountLoading
                  ? null
                  : _checkVirtualAccountStatus,
              icon: const Icon(Icons.refresh_rounded, size: 18),
              label: const Text('Check Account Status'),
            )
          else if (virtualAccountStatus == 'CONSENT_REQUIRED' ||
              (isPaystack && !_vaConsentRecorded))
            SizedBox(
              width: double.infinity,
              child: FilledButton.icon(
                key: const Key('authorize_va_consent_empty_button'),
                style: FilledButton.styleFrom(
                  backgroundColor: ServicePayColors.accent,
                  foregroundColor: ServicePayColors.onAccent,
                ),
                onPressed: _authorizingConsent
                    ? null
                    : _authorizeVirtualAccountConsent,
                icon: const Icon(Icons.verified_user_rounded, size: 18),
                label: Text(
                  _authorizingConsent
                      ? 'Authorizing & Generating...'
                      : 'Authorize Virtual Account',
                ),
              ),
            )
          else if (const {
            'NOT_CREATED',
            'FAILED',
            'PROVIDER_UNAVAILABLE',
            'PROVIDER_LIMIT_REACHED',
          }.contains(virtualAccountStatus))
            SizedBox(
              width: double.infinity,
              child: FilledButton.icon(
                key: Key(
                  isPaystack
                      ? 'create_paystack_virtual_account_button'
                      : 'create_virtual_account_button',
                ),
                onPressed: isCreatingVirtualAccount || isVirtualAccountLoading
                    ? null
                    : _createVirtualAccount,
                style: FilledButton.styleFrom(
                  backgroundColor: ServicePayColors.brand,
                  foregroundColor: Colors.white,
                  minimumSize: const Size.fromHeight(44),
                  shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(12),
                  ),
                ),
                icon: isCreatingVirtualAccount
                    ? const SizedBox(
                        width: 17,
                        height: 17,
                        child: CircularProgressIndicator(
                          strokeWidth: 2.2,
                          color: Colors.white,
                        ),
                      )
                    : const Icon(
                        Icons.add_card_rounded,
                        size: 18,
                      ),
                label: Text(
                  isCreatingVirtualAccount
                      ? (isPaystack
                          ? 'Creating Paystack Account...'
                          : 'Creating Account...')
                      : virtualAccountStatus == 'FAILED'
                          ? 'Retry Virtual Account'
                          : 'Create Virtual Account',
                  style: const TextStyle(
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }

  BoxDecoration _whiteCardDecoration() {
    return BoxDecoration(
      color: ServicePayColors.surface,
      borderRadius: BorderRadius.circular(22),
      border: Border.all(
        color: ServicePayColors.border,
      ),
      boxShadow: [
        BoxShadow(
          color: Colors.black.withValues(
            alpha: 0.035,
          ),
          blurRadius: 14,
          offset: const Offset(0, 5),
        ),
      ],
    );
  }

  Widget _buildFundingProviderSelector() {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const Text(
          'Funding Provider',
          style: TextStyle(
            color: ServicePayColors.muted,
            fontSize: 12,
            fontWeight: FontWeight.w700,
          ),
        ),
        const SizedBox(height: 8),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: _availableFundingProviders.map((Map<String, dynamic> item) {
            final String id = _stringValue(item['provider']).toUpperCase();
            final String label = _stringValue(item['displayName']).isNotEmpty
                ? _stringValue(item['displayName'])
                : _fundingProviderDisplayName(id);
            final bool selected = id == _selectedFundingProvider;
            return ChoiceChip(
              key: Key('funding_provider_$id'),
              label: Text(
                label,
                style: TextStyle(
                  color: selected ? Colors.white : ServicePayColors.ink,
                  fontWeight: FontWeight.w700,
                  fontSize: 13,
                ),
              ),
              selected: selected,
              selectedColor: ServicePayColors.brand,
              backgroundColor: ServicePayColors.brandSoft,
              showCheckmark: false,
              onSelected: isCreatingVirtualAccount
                  ? null
                  : (_) => _selectFundingProvider(id),
            );
          }).toList(growable: false),
        ),
      ],
    );
  }

  Widget _statusBadge(String status) {
    final Color color = _statusColor(status);

    return Container(
      padding: const EdgeInsets.symmetric(
        horizontal: 9,
        vertical: 5,
      ),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.16),
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: color.withValues(alpha: 0.7)),
      ),
      child: Text(
        status,
        style: TextStyle(
          color: color,
          fontSize: 12,
          fontWeight: FontWeight.w700,
        ),
      ),
    );
  }

  Widget _buildAccountStatementEntry() {
    return Material(
      color: ServicePayColors.surface,
      borderRadius: BorderRadius.circular(20),
      child: InkWell(
        onTap: () => Navigator.of(context).push(
          MaterialPageRoute<void>(
            builder: (_) => const GenerateStatementScreen(),
          ),
        ),
        borderRadius: BorderRadius.circular(20),
        child: Container(
          padding: const EdgeInsets.all(16),
          decoration: _whiteCardDecoration(),
          child: const Row(
            children: [
              CircleAvatar(
                radius: 23,
                backgroundColor: ServicePayColors.brandSoft,
                child: Icon(
                  Icons.description_outlined,
                  color: ServicePayColors.accent,
                ),
              ),
              SizedBox(width: 13),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      'Generate Statement',
                      style: TextStyle(
                        color: ServicePayColors.ink,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    SizedBox(height: 3),
                    Text(
                      'Get a server-prepared PDF for your chosen dates',
                      style: TextStyle(
                        color: ServicePayColors.muted,
                        fontSize: 14,
                      ),
                    ),
                  ],
                ),
              ),
              Icon(
                Icons.chevron_right_rounded,
                color: ServicePayColors.muted,
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildTransactionsSection() {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        const Text(
          'Recent Transactions',
          style: TextStyle(
            color: ServicePayColors.ink,
            fontSize: 19,
            fontWeight: FontWeight.w700,
          ),
        ),
        Align(
          alignment: Alignment.centerRight,
          child: TextButton.icon(
            onPressed: _openTransactionsScreen,
            icon: const Icon(
              Icons.arrow_forward_rounded,
              size: 17,
            ),
            label: const Text(
              'See All Transactions',
              style: TextStyle(
                color: ServicePayColors.accent,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
        ),
        const SizedBox(height: 2),
        if (transactions.isEmpty)
          _buildEmptyTransactions()
        else
          Container(
            decoration: _whiteCardDecoration(),
            child: ListView.separated(
              itemCount: transactions.length > 10 ? 10 : transactions.length,
              shrinkWrap: true,
              physics: const NeverScrollableScrollPhysics(),
              separatorBuilder: (_, __) => const Divider(
                height: 1,
                indent: 76,
                color: ServicePayColors.border,
              ),
              itemBuilder: (
                BuildContext context,
                int index,
              ) {
                return _buildTransactionTile(
                  transactions[index],
                );
              },
            ),
          ),
      ],
    );
  }

  Widget _buildEmptyTransactions() {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.symmetric(
        horizontal: 24,
        vertical: 40,
      ),
      decoration: _whiteCardDecoration(),
      child: const Column(
        children: [
          Icon(
            Icons.receipt_long_rounded,
            color: ServicePayColors.accent,
            size: 42,
          ),
          SizedBox(height: 15),
          Text(
            'No transactions yet',
            style: TextStyle(
              color: ServicePayColors.ink,
              fontSize: 16,
              fontWeight: FontWeight.w700,
            ),
          ),
          SizedBox(height: 6),
          Text(
            'Your wallet transactions will appear here.',
            textAlign: TextAlign.center,
            style: TextStyle(
              color: ServicePayColors.muted,
              fontSize: 15,
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildTransactionTile(
    dynamic transaction,
  ) {
    final bool isCredit = _isCreditTransaction(transaction);

    final double amount = _transactionAmount(transaction);

    final String status = _transactionStatus(transaction);

    final dynamic dateValue = transaction is Map
        ? transaction['createdAt'] ??
            transaction['date'] ??
            transaction['updatedAt']
        : null;

    final Color transactionColor =
        isCredit ? ServicePayColors.success : ServicePayColors.danger;

    final String txProvider = transaction is Map
        ? _stringValue(transaction['provider']).toUpperCase()
        : '';
    final bool showProviderLabel = isCredit &&
        (txProvider == 'SECUREWAVENG' || txProvider == 'PAYSTACK');

    return ListTile(
      contentPadding: const EdgeInsets.symmetric(
        horizontal: 16,
        vertical: 9,
      ),
      leading: Container(
        width: 46,
        height: 46,
        decoration: BoxDecoration(
          color: transactionColor.withValues(alpha: 0.10),
          borderRadius: BorderRadius.circular(15),
        ),
        child: Icon(
          isCredit ? Icons.south_west_rounded : Icons.north_east_rounded,
          color: transactionColor,
          size: 22,
        ),
      ),
      title: Text(
        _transactionTitle(transaction),
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
        style: const TextStyle(
          color: ServicePayColors.ink,
          fontSize: 14,
          fontWeight: FontWeight.w700,
        ),
      ),
      subtitle: Padding(
        padding: const EdgeInsets.only(top: 5),
        child: Wrap(
          spacing: 8,
          runSpacing: 4,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            Text(
              _formatDate(dateValue),
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(
                color: ServicePayColors.muted,
                fontSize: 14,
              ),
            ),
            if (showProviderLabel)
              Text(
                'via ${_fundingProviderDisplayName(txProvider)}',
                style: const TextStyle(
                  color: ServicePayColors.accent,
                  fontSize: 12,
                  fontWeight: FontWeight.w700,
                ),
              ),
            if (status.isNotEmpty) _statusBadge(status),
          ],
        ),
      ),
      trailing: Text(
        '${isCredit ? '+' : '-'}₦${_formatMoney(amount)}',
        style: TextStyle(
          color: transactionColor,
          fontSize: 15,
          fontWeight: FontWeight.w700,
        ),
      ),
    );
  }
}
