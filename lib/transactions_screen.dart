import 'services/session_store.dart';
import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:http/http.dart' as http;

import 'customer_experience_screen.dart';
import 'help_support_screen.dart';
import 'receipt_screen.dart';
import 'services/support_api_service.dart';
import 'services/api_service.dart';
import 'transaction_presentation.dart';
import 'servicepay_theme.dart';
import 'services/data_purchase_intent.dart';
import 'airtime_screen.dart' show AirtimePurchaseIntent;
import 'widgets/bill_purchase_recovery.dart';
import 'airtime_result_screen.dart';
import 'airtime_receipt_screen.dart';

bool isAirtimeHistoryRecord(
  Map<String, dynamic> transaction, {
  String title = '',
}) {
  final service = (transaction['serviceType'] ??
          transaction['service'] ??
          transaction['type'] ??
          title)
      .toString()
      .toUpperCase();
  return service.contains('AIRTIME');
}

String airtimeHistoryIdentity(Map<String, dynamic> transaction) {
  for (final key in const [
    'reference',
    'transactionReference',
    'idempotencyKey',
    'requestKey',
  ]) {
    final value = transaction[key]?.toString().trim() ?? '';
    if (value.isNotEmpty) return value;
  }
  return '';
}

String? airtimeHistoryIdempotencyKey(Map<String, dynamic> transaction) {
  for (final key in const ['idempotencyKey', 'requestKey']) {
    final value = transaction[key]?.toString().trim() ?? '';
    if (value.isNotEmpty) return value;
  }
  return null;
}

class TransactionsScreen extends StatefulWidget {
  const TransactionsScreen({
    super.key,
    this.isActive = true,
    this.dataIntent,
    this.airtimeIntent,
    this.dataStatusQuery,
    this.dataRetireRequest,
    this.airtimeStatusQuery,
  });

  final bool isActive;
  final DataPurchaseIntent? dataIntent;
  final AirtimePurchaseIntent? airtimeIntent;
  final Future<Map<String, dynamic>> Function(String reference)?
      dataStatusQuery;
  final Future<Map<String, dynamic>> Function(String key)? dataRetireRequest;
  final Future<Map<String, dynamic>> Function(String key)? airtimeStatusQuery;

  @override
  State<TransactionsScreen> createState() => _TransactionsScreenState();
}

class _TransactionsScreenState extends State<TransactionsScreen> {
  static const String baseUrl = 'https://api.servicepay.ng/api';

  static const Color primaryGreen = ServicePayColors.brand;
  static const int pageSize = 20;

  final TextEditingController searchController = TextEditingController();
  final ScrollController scrollController = ScrollController();
  final TransactionIssueSubmissionKeys issueSubmissionKeys =
      TransactionIssueSubmissionKeys();

  bool isLoading = true;
  bool isRefreshing = false;
  bool isLoadingMore = false;
  bool isPreparingStatement = false;
  bool hasMore = false;
  bool _showHidden = false;

  String searchQuery = '';
  String selectedFilter = 'ALL';
  String selectedType = 'ALL';
  String selectedDateRange = 'ALL_TIME';
  DateTimeRange? customDateRange;
  String errorMessage = '';
  String? nextCursor;

  List<Map<String, dynamic>> transactions = [];
  Timer? _pendingRefreshTimer;

  final List<String> filters = const [
    'ALL',
    'PROCESSING',
    'SUCCESSFUL',
    'PENDING',
    'FAILED',
    'REVERSED',
  ];

  @override
  void initState() {
    super.initState();
    loadTransactions();
    _pendingRefreshTimer = Timer.periodic(const Duration(seconds: 30), (_) {
      if (!mounted ||
          !widget.isActive ||
          isLoading ||
          isRefreshing ||
          isLoadingMore ||
          (scrollController.hasClients && scrollController.offset > 100)) {
        return;
      }
      if (transactions.any((row) => const <String>{
            'PENDING',
            'PROCESSING',
            'UNKNOWN'
          }.contains((row['status'] ?? '').toString().toUpperCase()))) {
        unawaited(loadTransactions(showRefreshLoader: true));
      }
    });
    scrollController.addListener(_loadMoreWhenNeeded);
  }

  @override
  void didUpdateWidget(covariant TransactionsScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.isActive && !oldWidget.isActive) {
      unawaited(loadTransactions(showRefreshLoader: true));
    }
  }

  @override
  void dispose() {
    _pendingRefreshTimer?.cancel();
    searchController.dispose();
    scrollController.dispose();
    super.dispose();
  }

  void _refreshAfterBillVerification() {
    if (!mounted ||
        !widget.isActive ||
        isLoading ||
        isRefreshing ||
        isLoadingMore ||
        (scrollController.hasClients && scrollController.offset > 100)) {
      return;
    }
    unawaited(loadTransactions(showRefreshLoader: true));
  }

  void _loadMoreWhenNeeded() {
    if (!scrollController.hasClients ||
        scrollController.position.extentAfter > 320) {
      return;
    }

    loadMoreTransactions();
  }

  Future<void> loadTransactions({
    bool showRefreshLoader = false,
    bool reset = true,
  }) async {
    if (!mounted) return;

    if ((!reset && isLoadingMore) || (reset && isRefreshing)) {
      return;
    }

    setState(() {
      if (!reset) {
        isLoadingMore = true;
      } else if (showRefreshLoader) {
        isRefreshing = true;
      } else {
        isLoading = true;
      }

      if (reset) {
        errorMessage = '';
      }
    });

    try {
      final String token = (await SessionStore.readToken()) ?? '';

      if (token.trim().isEmpty) {
        throw Exception(
          'Your login session has expired. Please log in again.',
        );
      }

      final Map<String, String> queryParameters = {
        'limit': '$pageSize',
        if (_showHidden) 'hidden': 'true',
      };

      if (!reset && nextCursor != null && nextCursor!.isNotEmpty) {
        queryParameters['before'] = nextCursor!;
      }

      final http.Response response = await http.get(
        Uri.parse('$baseUrl/transactions').replace(
          queryParameters: queryParameters,
        ),
        headers: {
          'Accept': 'application/json',
          'Authorization': 'Bearer $token',
        },
      ).timeout(
        const Duration(seconds: 30),
      );

      final dynamic decoded = _decodeResponse(response.body);

      if (response.statusCode >= 200 && response.statusCode < 300) {
        final List<Map<String, dynamic>> loaded = _extractTransactions(decoded);
        final Map<String, dynamic> pagination = _extractPagination(decoded);

        if (!mounted) return;

        setState(() {
          final Map<String, Map<String, dynamic>> combined = {
            for (final transaction
                in reset ? <Map<String, dynamic>>[] : transactions)
              _transactionId(transaction): transaction,
          };

          for (final transaction in loaded) {
            combined[_transactionId(transaction)] = transaction;
          }

          transactions = combined.values.toList()
            ..sort((left, right) {
              final DateTime? rightDate = _transactionDate(right);
              final DateTime? leftDate = _transactionDate(left);

              return (rightDate?.millisecondsSinceEpoch ?? 0).compareTo(
                leftDate?.millisecondsSinceEpoch ?? 0,
              );
            });

          hasMore = pagination['hasMore'] == true;
          nextCursor = pagination['nextCursor']?.toString();
        });
      } else {
        throw Exception(
          _extractMessage(
            decoded,
            fallback: 'Unable to load transactions.',
          ),
        );
      }
    } catch (error) {
      if (!mounted) return;

      setState(() {
        if (transactions.isEmpty) {
          errorMessage = error.toString().replaceFirst('Exception: ', '');
        }
      });
    } finally {
      if (mounted) {
        setState(() {
          isLoading = false;
          isRefreshing = false;
          isLoadingMore = false;
        });
      }
    }
  }

  Future<void> loadMoreTransactions() async {
    if (!hasMore || nextCursor == null || nextCursor!.isEmpty) {
      return;
    }

    await loadTransactions(
      reset: false,
    );
  }

  dynamic _decodeResponse(String body) {
    if (body.trim().isEmpty) return null;

    try {
      return jsonDecode(body);
    } catch (_) {
      return null;
    }
  }

  List<Map<String, dynamic>> _extractTransactions(
    dynamic data,
  ) {
    dynamic list;

    if (data is List) {
      list = data;
    } else if (data is Map) {
      list = data['transactions'] ??
          (data['data'] is Map ? data['data']['transactions'] : null) ??
          (data['wallet'] is Map ? data['wallet']['transactions'] : null);

      if (list == null && data['data'] is List) {
        list = data['data'];
      }
    }

    if (list is! List) {
      return [];
    }

    return list
        .whereType<Map>()
        .map(
          (item) => Map<String, dynamic>.from(
            item,
          ),
        )
        .toList();
  }

  Map<String, dynamic> _extractPagination(dynamic data) {
    if (data is! Map) {
      return const {};
    }

    final dynamic nestedData = data['data'];

    if (nestedData is Map && nestedData['pagination'] is Map) {
      return Map<String, dynamic>.from(nestedData['pagination'] as Map);
    }

    if (data['pagination'] is Map) {
      return Map<String, dynamic>.from(data['pagination'] as Map);
    }

    return const {};
  }

  String _transactionId(Map<String, dynamic> transaction) {
    final dynamic value =
        transaction['id'] ?? transaction['_id'] ?? transaction['reference'];

    return value?.toString() ?? '';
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

  List<Map<String, dynamic>> get filteredTransactions {
    return transactions.where((transaction) {
      final presentation = TransactionPresentation(transaction);
      final bool matchesFilter =
          selectedFilter == 'ALL' || presentation.status == selectedFilter;
      final bool matchesType = selectedType == 'ALL' ||
          presentation.title.toUpperCase() == selectedType;
      return matchesFilter &&
          matchesType &&
          _matchesDateRange(presentation.date) &&
          presentation.matchesSearch(searchQuery);
    }).toList();
  }

  bool _matchesDateRange(DateTime? date) {
    return transactionDateMatchesRange(
      date: date,
      range: selectedDateRange,
      now: DateTime.now(),
      customRange: customDateRange,
    );
  }

  Future<void> _selectHistoryDateRange(String value) async {
    if (value != 'CUSTOM') {
      setState(() => selectedDateRange = value);
      return;
    }
    final DateTime now = DateTime.now();
    final DateTimeRange? selected = await showDateRangePicker(
      context: context,
      firstDate: DateTime(2000),
      lastDate: now,
      initialDateRange: customDateRange ??
          DateTimeRange(
            start: now.subtract(const Duration(days: 29)),
            end: now,
          ),
      helpText: 'Filter transaction dates',
    );
    if (selected != null && mounted) {
      setState(() {
        customDateRange = selected;
        selectedDateRange = 'CUSTOM';
      });
    }
  }

  List<String> get _types => [
        'ALL',
        ...transactions
            .map((item) => TransactionPresentation(item).title.toUpperCase())
            .toSet()
            .toList()
          ..sort(),
      ];

  String _transactionTitle(
    Map<String, dynamic> transaction,
  ) {
    return TransactionPresentation(transaction).title;
  }

  String _transactionDescription(
    Map<String, dynamic> transaction,
  ) {
    return TransactionPresentation(transaction).description;
  }

  String _transactionReference(
    Map<String, dynamic> transaction,
  ) {
    return TransactionPresentation(transaction).reference;
  }

  String _transactionStatus(
    Map<String, dynamic> transaction,
  ) {
    return TransactionPresentation(transaction).status;
  }

  double _transactionAmount(
    Map<String, dynamic> transaction,
  ) {
    return TransactionPresentation(transaction).amount;
  }

  String _transactionDirection(
    Map<String, dynamic> transaction,
  ) {
    return TransactionPresentation(transaction).direction;
  }

  Color _directionColor(String direction) {
    return direction == 'CREDIT'
        ? ServicePayColors.success
        : ServicePayColors.danger;
  }

  String _formattedAmount(
    double amount,
    String direction,
  ) {
    final String sign = direction == 'CREDIT' ? '+' : '-';
    return '$sign₦${amount.toStringAsFixed(2)}';
  }

  DateTime? _transactionDate(
    Map<String, dynamic> transaction,
  ) {
    final dynamic value = transaction['createdAt'] ??
        transaction['date'] ??
        transaction['transactionDate'] ??
        transaction['updatedAt'];

    if (value == null) return null;

    return DateTime.tryParse(
      value.toString(),
    )?.toLocal();
  }

  String _formatDate(DateTime? date) {
    if (date == null) {
      return 'Date unavailable';
    }

    final String day = date.day.toString().padLeft(2, '0');

    final String month = date.month.toString().padLeft(2, '0');

    final String hour = date.hour.toString().padLeft(2, '0');

    final String minute = date.minute.toString().padLeft(2, '0');

    return '$day/$month/${date.year} • $hour:$minute';
  }

  String _formatTitle(String value) {
    final String cleaned =
        value.replaceAll('_', ' ').replaceAll('-', ' ').trim().toLowerCase();

    if (cleaned.isEmpty) {
      return 'Transaction';
    }

    return cleaned
        .split(' ')
        .where((word) => word.isNotEmpty)
        .map(
          (word) => '${word[0].toUpperCase()}${word.substring(1)}',
        )
        .join(' ');
  }

  IconData _transactionIcon(String title) {
    final String value = title.toLowerCase();

    if (value.contains('airtime')) {
      return Icons.phone_android_rounded;
    }

    if (value.contains('data')) {
      return Icons.wifi_rounded;
    }

    if (value.contains('transfer')) {
      return Icons.send_rounded;
    }

    if (value.contains('fund') || value.contains('wallet')) {
      return Icons.account_balance_wallet_rounded;
    }

    if (value.contains('delivery') || value.contains('logistic')) {
      return Icons.local_shipping_rounded;
    }

    if (value.contains('electric')) {
      return Icons.lightbulb_rounded;
    }

    if (value.contains('cable')) {
      return Icons.live_tv_rounded;
    }

    if (value.contains('verification') || value.contains('identity')) {
      return Icons.verified_user_rounded;
    }

    return Icons.receipt_long_rounded;
  }

  Color _statusColor(String status) {
    switch (status) {
      case 'SUCCESSFUL':
        return ServicePayColors.success;
      case 'FAILED':
      case 'REVERSED':
        return ServicePayColors.danger;
      default:
        return ServicePayColors.warning;
    }
  }

  void _openReceipt(Map<String, dynamic> transaction) {
    final presentation = TransactionPresentation(transaction);
    if (_isAirtime(transaction)) {
      final identity = airtimeHistoryIdentity(transaction);
      if (identity.isEmpty) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
              content: Text('Airtime reference is not available yet.')),
        );
        return;
      }
      Navigator.of(context).push<void>(
        MaterialPageRoute<void>(
          builder: (_) => AirtimeReceiptScreen(
            identity: identity,
            transaction: transaction,
          ),
        ),
      );
      return;
    }
    final Map<String, String> details = <String, String>{
      for (final MapEntry<String, String> detail in presentation.details)
        detail.key: detail.value,
    };

    Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => ReceiptScreen(
          serviceName: presentation.title,
          amount: presentation.amount.toStringAsFixed(2),
          status: presentation.statusLabel,
          reference: presentation.reference,
          date: _formatDate(presentation.date),
          details: details,
        ),
      ),
    );
  }

  Future<void> _refreshTransactionStatus(
    Map<String, dynamic> transaction,
  ) async {
    final TransactionPresentation presentation =
        TransactionPresentation(transaction);
    if (presentation.lookupId.isEmpty) return;

    var progressOpen = false;
    try {
      if (mounted) {
        progressOpen = true;
        showDialog<void>(
          context: context,
          barrierDismissible: false,
          builder: (_) => const AlertDialog(
            content: Row(
              children: [
                SizedBox(
                  width: 22,
                  height: 22,
                  child: CircularProgressIndicator(strokeWidth: 2),
                ),
                SizedBox(width: 16),
                Expanded(child: Text('Checking transaction status...')),
              ],
            ),
          ),
        );
      }
      final String token = (await SessionStore.readToken()) ?? '';
      if (token.trim().isEmpty) {
        throw Exception('Your login session has expired.');
      }
      if (transaction['statusVerificationAvailable'] == true &&
          (transaction['type'] ?? '').toString().toUpperCase() == 'DATA') {
        await ApiService.dataPurchaseStatus(presentation.reference);
      }
      final http.Response response = await http.get(
        Uri.parse(
          '$baseUrl/transactions/${Uri.encodeComponent(presentation.lookupId)}',
        ),
        headers: <String, String>{
          'Accept': 'application/json',
          'Authorization': 'Bearer $token',
        },
      ).timeout(const Duration(seconds: 30));
      final dynamic decoded = _decodeResponse(response.body);
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw Exception(
          _extractMessage(
            decoded,
            fallback: 'Unable to refresh this transaction.',
          ),
        );
      }
      final dynamic raw =
          decoded is Map ? decoded['transaction'] ?? decoded['data'] : null;
      if (raw is! Map) {
        throw Exception('Transaction status returned an invalid response.');
      }
      final Map<String, dynamic> refreshed = Map<String, dynamic>.from(raw);
      if (!mounted) return;
      setState(() {
        final int index = transactions.indexWhere(
          (Map<String, dynamic> item) =>
              TransactionPresentation(item).lookupId == presentation.lookupId,
        );
        if (index >= 0) transactions[index] = refreshed;
      });
      if (progressOpen && Navigator.of(context).canPop()) {
        Navigator.of(context).pop();
        progressOpen = false;
      }
      if (Navigator.of(context).canPop()) {
        Navigator.of(context).pop();
      }
      _showTransactionDetails(refreshed);
      final TransactionPresentation updated =
          TransactionPresentation(refreshed);
      final dynamic statusCheck =
          decoded is Map ? decoded['statusCheck'] : null;
      final String explanation = statusCheck is Map
          ? (statusCheck['message'] ?? '').toString().trim()
          : '';
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            explanation.isEmpty
                ? 'Status: ${updated.status}.'
                : 'Status: ${updated.status}. $explanation',
          ),
        ),
      );
    } catch (error) {
      if (!mounted) return;
      if (progressOpen && Navigator.of(context).canPop()) {
        Navigator.of(context).pop();
        progressOpen = false;
      }
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(error.toString().replaceFirst('Exception: ', '')),
        ),
      );
    }
  }

  Future<void> _reportTransactionIssue(
    Map<String, dynamic> transaction,
  ) async {
    final TransactionPresentation presentation =
        TransactionPresentation(transaction);
    if (presentation.lookupId.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('This transaction cannot be reported right now.'),
        ),
      );
      return;
    }

    final String idempotencyKey =
        await issueSubmissionKeys.forTransaction(presentation.lookupId);
    if (!mounted) return;
    final title = presentation.title.toUpperCase();
    final category = title.contains('TRANSFER')
        ? 'TRANSFER'
        : title.contains('WITHDRAW')
            ? 'WITHDRAWAL'
            : title.contains('AIRTIME') || title.contains('DATA')
                ? 'AIRTIME_DATA'
                : title.contains('ELECTRIC') || title.contains('BILL')
                    ? 'BILLS'
                    : 'TRANSACTION';
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => SupportRequestScreen(
          initialCategory: category,
          initialSubject: 'Issue with ${presentation.title}',
          transactionLookupId: presentation.lookupId,
          transactionSummary:
              '${presentation.title}\nReference: ${presentation.reference}\nAmount: ₦${presentation.amount.toStringAsFixed(2)}\nStatus: ${presentation.status}\nDate: ${_formatDate(presentation.date)}',
          idempotencyKey: idempotencyKey,
          onCreated: (_) => issueSubmissionKeys.complete(presentation.lookupId),
        ),
      ),
    );
  }

  Future<void> _openStatement() async {
    // Use the same authoritative PDF flow as Wallet. Do not infer balances
    // from a client-side transaction-history page or export a raster image.
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => const GenerateStatementScreen(),
      ),
    );
  }

  void _openAirtimeStatus(Map<String, dynamic> transaction) {
    if (_isAirtime(transaction)) {
      final identity = airtimeHistoryIdentity(transaction);
      if (identity.isEmpty) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
              content: Text('Airtime reference is not available yet.')),
        );
        return;
      }
      Navigator.of(context).push<void>(
        MaterialPageRoute<void>(
          builder: (_) => AirtimeResultScreen(
            identity: identity,
            initialResult: transaction,
            phone: (transaction['phone'] ?? transaction['recipient'] ?? '')
                .toString(),
            network: (transaction['network'] ?? '').toString(),
            amount: _transactionAmount(transaction).toStringAsFixed(2),
            idempotencyKey: airtimeHistoryIdempotencyKey(transaction),
            requery: (identity) {
              final key = airtimeHistoryIdempotencyKey(transaction);
              return key != null
                  ? ApiService.requeryAirtime(idempotencyKey: key)
                  : ApiService.requeryAirtimeReference(identity);
            },
          ),
        ),
      );
      return;
    }
  }

  void _showTransactionDetails(
    Map<String, dynamic> transaction,
  ) {
    final String title = _transactionTitle(transaction);
    final String status = _transactionStatus(transaction);
    final String description = _transactionDescription(transaction);
    final String reference = _transactionReference(transaction);
    final double amount = _transactionAmount(transaction);
    final DateTime? date = _transactionDate(transaction);
    final String direction = _transactionDirection(transaction);
    final presentation = TransactionPresentation(transaction);
    showModalBottomSheet(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
      builder: (context) {
        return Container(
          padding: const EdgeInsets.fromLTRB(
            20,
            20,
            20,
            28,
          ),
          decoration: const BoxDecoration(
            color: ServicePayColors.surface,
            borderRadius: BorderRadius.vertical(
              top: Radius.circular(26),
            ),
          ),
          child: SafeArea(
            top: false,
            child: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Container(
                    width: 46,
                    height: 5,
                    decoration: BoxDecoration(
                      color: ServicePayColors.surface,
                      borderRadius: BorderRadius.circular(20),
                    ),
                  ),
                  const SizedBox(height: 20),
                  CircleAvatar(
                    radius: 31,
                    backgroundColor: ServicePayColors.brandSoft,
                    child: Icon(
                      _transactionIcon(title),
                      color: ServicePayColors.accent,
                      size: 31,
                    ),
                  ),
                  const SizedBox(height: 13),
                  Text(
                    title,
                    textAlign: TextAlign.center,
                    style: const TextStyle(
                      fontSize: 21,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                  const SizedBox(height: 6),
                  Text(
                    _formattedAmount(amount, direction),
                    style: TextStyle(
                      color: _directionColor(direction),
                      fontSize: 27,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                  const SizedBox(height: 10),
                  Container(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 6,
                    ),
                    decoration: BoxDecoration(
                      color: _statusColor(status).withValues(alpha: 0.12),
                      borderRadius: BorderRadius.circular(20),
                    ),
                    child: Text(
                      TransactionPresentation(transaction)
                          .statusLabel
                          .toUpperCase(),
                      style: TextStyle(
                        color: _statusColor(status),
                        fontWeight: FontWeight.w700,
                        fontSize: 14,
                      ),
                    ),
                  ),
                  const SizedBox(height: 22),
                  _DetailRow(
                    label: 'Date',
                    value: _formatDate(date),
                  ),
                  _DetailRow(
                    label: 'Direction',
                    value: direction,
                  ),
                  if (description.isNotEmpty)
                    _DetailRow(
                      label: 'Description',
                      value: description,
                    ),
                  if (reference.isNotEmpty)
                    _DetailRow(
                      label: 'Reference',
                      value: reference,
                    ),
                  for (final detail in presentation.details)
                    _DetailRow(label: detail.key, value: detail.value),
                  const SizedBox(height: 16),
                  _TransactionTimeline(
                    transaction: transaction,
                    status: status,
                  ),
                  const SizedBox(height: 16),
                  if (_isAirtime(transaction))
                    SizedBox(
                      width: double.infinity,
                      child: OutlinedButton.icon(
                        onPressed: () {
                          Navigator.of(context).pop();
                          _openAirtimeStatus(transaction);
                        },
                        icon: const Icon(Icons.phone_android),
                        label: const Text('Airtime status & verification'),
                      ),
                    ),
                  if (transaction['canHide'] == true ||
                      transaction['customerHidden'] == true)
                    SizedBox(
                      width: double.infinity,
                      child: OutlinedButton.icon(
                        icon: Icon(transaction['customerHidden'] == true
                            ? Icons.visibility_outlined
                            : Icons.visibility_off_outlined),
                        label: Text(transaction['customerHidden'] == true
                            ? 'Restore to history'
                            : 'Hide from history'),
                        onPressed: () async {
                          Navigator.of(context).pop();
                          await _changeVisibility(transaction);
                        },
                      ),
                    ),
                  if (presentation.lookupId.isNotEmpty &&
                      transaction['statusVerificationAvailable'] == true)
                    SizedBox(
                      width: double.infinity,
                      child: OutlinedButton.icon(
                        onPressed: () => _refreshTransactionStatus(transaction),
                        icon: const Icon(Icons.refresh_rounded),
                        label: const Text('Check transaction status'),
                      ),
                    ),
                  if (status == 'SUCCESSFUL')
                    SizedBox(
                      width: double.infinity,
                      child: FilledButton.icon(
                        onPressed: () => _openReceipt(transaction),
                        icon: const Icon(Icons.receipt_long_rounded),
                        label: const Text('View receipt'),
                      ),
                    ),
                  SizedBox(
                    width: double.infinity,
                    child: TextButton.icon(
                      onPressed: () => _reportTransactionIssue(transaction),
                      icon: const Icon(Icons.support_agent_rounded),
                      label: const Text('Report an issue'),
                    ),
                  ),
                ],
              ),
            ),
          ),
        );
      },
    );
  }

  bool _isAirtime(Map<String, dynamic> transaction) {
    return isAirtimeHistoryRecord(
      transaction,
      title: _transactionTitle(transaction),
    );
  }

  Future<void> _changeVisibility(Map<String, dynamic> transaction) async {
    final restore = transaction['customerHidden'] == true;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(restore ? 'Restore transaction?' : 'Hide transaction?'),
        content: Text(restore
            ? 'This entry will return to your transaction history.'
            : 'This only hides the entry from your history. It does not cancel the payment or issue a refund. Pending payments can still complete. You can restore it from hidden transactions.'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('Cancel')),
          TextButton(onPressed: () => Navigator.pop(context, true), child: Text(restore ? 'Restore' : 'Hide')),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    try {
      final token = await SessionStore.readToken();
      if (token == null || token.isEmpty) throw Exception('Please sign in again.');
      final id = TransactionPresentation(transaction).lookupId;
      final response = await http.patch(
        Uri.parse('$baseUrl/transactions/${Uri.encodeComponent(id)}/visibility'),
        headers: {'Authorization': 'Bearer $token', 'Content-Type': 'application/json'},
        body: jsonEncode({'hidden': !restore}),
      ).timeout(const Duration(seconds: 30));
      final decoded = _decodeResponse(response.body);
      if (response.statusCode != 200 || decoded is! Map || decoded['success'] != true) {
        throw Exception(decoded is Map ? decoded['message'] ?? 'Unable to update history.' : 'Unable to update history.');
      }
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(decoded['message'].toString())));
      await loadTransactions(showRefreshLoader: true);
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('History could not be updated. Please try again.')));
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final List<Map<String, dynamic>> visible = filteredTransactions;

    return Scaffold(
      backgroundColor: ServicePayColors.canvas,
      appBar: AppBar(
        backgroundColor: ServicePayColors.brand,
        foregroundColor: Colors.white,
        elevation: 0,
        title: Text(
          _showHidden ? 'Hidden transactions' : 'Transactions',
          style: const TextStyle(
            fontWeight: FontWeight.w700,
          ),
        ),
        actions: [
          IconButton(
            tooltip: _showHidden ? 'Show transaction history' : 'View hidden transactions',
            icon: Icon(_showHidden ? Icons.visibility : Icons.visibility_off_outlined),
            onPressed: isLoading || isRefreshing || isLoadingMore ? null : () {
              setState(() => _showHidden = !_showHidden);
              loadTransactions(showRefreshLoader: true);
            },
          ),
          IconButton(
            tooltip: 'Account statement',
            onPressed: isPreparingStatement ? null : _openStatement,
            icon: isPreparingStatement
                ? const SizedBox(
                    width: 20,
                    height: 20,
                    child: CircularProgressIndicator(
                      color: Colors.white,
                      strokeWidth: 2,
                    ),
                  )
                : const Icon(Icons.description_outlined),
          ),
          IconButton(
            tooltip: 'Refresh',
            onPressed: isRefreshing
                ? null
                : () {
                    loadTransactions(
                      showRefreshLoader: true,
                    );
                  },
            icon: isRefreshing
                ? const SizedBox(
                    width: 21,
                    height: 21,
                    child: CircularProgressIndicator(
                      color: Colors.white,
                      strokeWidth: 2.3,
                    ),
                  )
                : const Icon(
                    Icons.refresh_rounded,
                  ),
          ),
        ],
      ),
      body: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 900),
          child: isLoading
              ? const Center(
                  child: CircularProgressIndicator(
                    color: ServicePayColors.accent,
                  ),
                )
              : RefreshIndicator(
                  color: primaryGreen,
                  onRefresh: () {
                    return loadTransactions(
                      showRefreshLoader: true,
                    );
                  },
                  child: ListView(
                    controller: scrollController,
                    physics: const AlwaysScrollableScrollPhysics(),
                    padding: const EdgeInsets.fromLTRB(
                      14,
                      14,
                      14,
                      30,
                    ),
                    children: [
                      BillPurchaseRecovery(
                        showHidden: _showHidden,
                        isActive: widget.isActive,
                        dataIntent: widget.dataIntent,
                        airtimeIntent: widget.airtimeIntent,
                        dataStatusQuery: widget.dataStatusQuery,
                        dataRetireRequest: widget.dataRetireRequest,
                        airtimeStatusQuery: widget.airtimeStatusQuery,
                        onTerminalStatusConfirmed:
                            _refreshAfterBillVerification,
                      ),
                      TextField(
                        controller: searchController,
                        onChanged: (value) {
                          setState(() {
                            searchQuery = value;
                          });
                        },
                        decoration: InputDecoration(
                          hintText: 'Search transactions...',
                          prefixIcon: const Icon(
                            Icons.search_rounded,
                            color: ServicePayColors.accent,
                          ),
                          suffixIcon: searchQuery.isEmpty
                              ? null
                              : IconButton(
                                  onPressed: () {
                                    searchController.clear();

                                    setState(() {
                                      searchQuery = '';
                                    });
                                  },
                                  icon: const Icon(
                                    Icons.close_rounded,
                                  ),
                                ),
                          filled: true,
                          fillColor: ServicePayColors.surface,
                          enabledBorder: OutlineInputBorder(
                            borderRadius: BorderRadius.circular(16),
                            borderSide: BorderSide(
                              color: ServicePayColors.border,
                            ),
                          ),
                          focusedBorder: OutlineInputBorder(
                            borderRadius: BorderRadius.circular(16),
                            borderSide: const BorderSide(
                              color: primaryGreen,
                              width: 1.4,
                            ),
                          ),
                        ),
                      ),
                      const SizedBox(height: 12),
                      SizedBox(
                        height: 48,
                        child: ListView.separated(
                          scrollDirection: Axis.horizontal,
                          itemCount: filters.length,
                          separatorBuilder: (_, __) => const SizedBox(width: 8),
                          itemBuilder: (context, index) {
                            final String filter = filters[index];

                            final bool selected = selectedFilter == filter;

                            return ChoiceChip(
                              label: Text(
                                _formatTitle(filter),
                              ),
                              selected: selected,
                              selectedColor: ServicePayColors.brandSoft,
                              backgroundColor: ServicePayColors.surface,
                              labelStyle: TextStyle(
                                color: selected
                                    ? ServicePayColors.accent
                                    : ServicePayColors.ink,
                                fontWeight: FontWeight.w700,
                              ),
                              side: BorderSide(
                                color: selected
                                    ? primaryGreen
                                    : ServicePayColors.border,
                              ),
                              onSelected: (_) {
                                setState(() {
                                  selectedFilter = filter;
                                });
                              },
                            );
                          },
                        ),
                      ),
                      const SizedBox(height: 10),
                      Row(
                        children: [
                          Expanded(
                            child: _FilterMenu(
                              label: 'Type',
                              value: selectedType,
                              items: _types,
                              format: _formatTitle,
                              onChanged: (value) {
                                setState(() => selectedType = value);
                              },
                            ),
                          ),
                          const SizedBox(width: 10),
                          Expanded(
                            child: _FilterMenu(
                              label: 'Date',
                              value: selectedDateRange,
                              items: const [
                                'ALL_TIME',
                                'TODAY',
                                'LAST_7_DAYS',
                                'LAST_30_DAYS',
                                'CUSTOM',
                              ],
                              format: (value) {
                                switch (value) {
                                  case 'ALL_TIME':
                                    return 'All time';
                                  case 'LAST_7_DAYS':
                                    return 'Last 7 days';
                                  case 'LAST_30_DAYS':
                                    return 'Last 30 days';
                                  case 'CUSTOM':
                                    return customDateRange == null
                                        ? 'Custom range'
                                        : '${customDateRange!.start.day}/'
                                            '${customDateRange!.start.month} – '
                                            '${customDateRange!.end.day}/'
                                            '${customDateRange!.end.month}';
                                  default:
                                    return 'Today';
                                }
                              },
                              onChanged: (value) {
                                _selectHistoryDateRange(value);
                              },
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 18),
                      if (errorMessage.isNotEmpty)
                        _ErrorState(
                          message: errorMessage,
                          onRetry: () {
                            loadTransactions(
                              reset: true,
                            );
                          },
                        )
                      else if (visible.isEmpty)
                        const _EmptyState()
                      else ...[
                        Text(
                          '${visible.length} transaction${visible.length == 1 ? '' : 's'}',
                          style: const TextStyle(
                            color: ServicePayColors.muted,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                        const SizedBox(height: 10),
                        for (final transaction in visible)
                          Padding(
                            padding: const EdgeInsets.only(
                              bottom: 10,
                            ),
                            child: CustomerTransactionCard(
                              balanceBefore: TransactionPresentation(transaction).balanceBefore,
                              balanceAfter: TransactionPresentation(transaction).balanceAfter,
                              reference: _transactionReference(transaction),
                              title: _transactionTitle(
                                transaction,
                              ),
                              description: _transactionDescription(
                                transaction,
                              ),
                              amount: _transactionAmount(
                                transaction,
                              ),
                              direction: _transactionDirection(
                                transaction,
                              ),
                              status: TransactionPresentation(transaction)
                                  .statusLabel,
                              date: _formatDate(
                                _transactionDate(
                                  transaction,
                                ),
                              ),
                              icon: _transactionIcon(
                                _transactionTitle(
                                  transaction,
                                ),
                              ),
                              statusColor: _statusColor(
                                _transactionStatus(
                                  transaction,
                                ),
                              ),
                              directionColor: _directionColor(
                                _transactionDirection(
                                  transaction,
                                ),
                              ),
                              onTap: () {
                                _showTransactionDetails(
                                  transaction,
                                );
                              },
                            ),
                          ),
                      ],
                        if (hasMore)
                          Padding(
                            padding: const EdgeInsets.only(
                              top: 6,
                              bottom: 8,
                            ),
                            child: Center(
                              child: isLoadingMore
                                  ? const SizedBox(
                                      width: 26,
                                      height: 26,
                                      child: CircularProgressIndicator(
                                        color: ServicePayColors.accent,
                                        strokeWidth: 2.4,
                                      ),
                                    )
                                  : TextButton.icon(
                                      onPressed: loadMoreTransactions,
                                      icon: const Icon(
                                        Icons.expand_more_rounded,
                                      ),
                                      label: const Text(
                                        'Load more transactions',
                                      ),
                                    ),
                            ),
                          ),
                    ],
                  ),
                ),
        ),
      ),
    );
  }
}

class CustomerTransactionCard extends StatelessWidget {
  final double? balanceBefore;
  final double? balanceAfter;
  final String? reference;
  final String title;
  final String description;
  final double amount;
  final String direction;
  final String status;
  final String date;
  final IconData icon;
  final Color statusColor;
  final Color directionColor;
  final VoidCallback onTap;

  const CustomerTransactionCard({
    super.key,
    this.balanceBefore,
    this.balanceAfter,
    this.reference,
    required this.title,
    required this.description,
    required this.amount,
    required this.direction,
    required this.status,
    required this.date,
    required this.icon,
    required this.statusColor,
    required this.directionColor,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return Semantics(
      button: true,
      label:
          '$title, ${direction == 'CREDIT' ? 'credit' : 'debit'} ${status.toLowerCase()}',
      child: Material(
        color: ServicePayColors.surface,
        borderRadius: BorderRadius.circular(17),
        child: InkWell(
          onTap: onTap,
          borderRadius: BorderRadius.circular(17),
          child: Container(
            padding: const EdgeInsets.all(14),
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(17),
              border: Border.all(
                color: ServicePayColors.border,
              ),
            ),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Container(
                  width: 48,
                  height: 48,
                  decoration: BoxDecoration(
                    color: ServicePayColors.brandSoft,
                    borderRadius: BorderRadius.circular(15),
                  ),
                  child: Icon(
                    icon,
                    color: ServicePayColors.accent,
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        title,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                          color: Colors.white,
                          fontSize: 16,
                          height: 1.25,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                      if (description.isNotEmpty) ...[
                        const SizedBox(height: 4),
                        Text(
                          description,
                          maxLines: 3,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(
                            color: Colors.white,
                            fontSize: 15,
                            height: 1.3,
                            fontWeight: FontWeight.w500,
                          ),
                        ),
                      ],
                      const SizedBox(height: 4),
                      Text(
                        date,
                        style: const TextStyle(
                          color: ServicePayColors.muted,
                          fontSize: 14,
                          fontWeight: FontWeight.w500,
                        ),
                      ),
                      const SizedBox(height: 10),
                      if (reference != null) ...[
                        Text('Reference: $reference',
                            style: const TextStyle(color: ServicePayColors.muted, fontSize: 14)),
                        const SizedBox(height: 8),
                        Text(
                          'Balance Before: ${balanceBefore == null ? 'Not Available' : '₦${balanceBefore!.toStringAsFixed(2)}'}',
                          style: const TextStyle(color: Colors.white, fontSize: 14, fontWeight: FontWeight.w500),
                        ),
                        const SizedBox(height: 4),
                        Text(
                          'Balance After: ${balanceAfter == null ? 'Not Available' : '₦${balanceAfter!.toStringAsFixed(2)}'}',
                          style: const TextStyle(color: Colors.white, fontSize: 14, fontWeight: FontWeight.w500),
                        ),
                        const SizedBox(height: 10),
                      ],
                      Wrap(
                        spacing: 10,
                        runSpacing: 8,
                        crossAxisAlignment: WrapCrossAlignment.center,
                        alignment: WrapAlignment.spaceBetween,
                        children: [
                          Text(
                            '${direction == 'CREDIT' ? '+' : '-'}₦${amount.toStringAsFixed(2)}',
                            key: const Key('transaction-card-amount'),
                            style: TextStyle(
                              color: directionColor,
                              fontSize: 19,
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                          CustomerTransactionStatusBadge(
                            label: status,
                            color: statusColor,
                          ),
                        ],
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _FilterMenu extends StatelessWidget {
  final String label;
  final String value;
  final List<String> items;
  final String Function(String) format;
  final ValueChanged<String> onChanged;

  const _FilterMenu({
    required this.label,
    required this.value,
    required this.items,
    required this.format,
    required this.onChanged,
  });

  @override
  Widget build(BuildContext context) {
    return DropdownButtonFormField<String>(
      value: value,
      isExpanded: true,
      decoration: InputDecoration(
        labelText: label,
        isDense: true,
        contentPadding:
            const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      ),
      items: items
          .map((item) =>
              DropdownMenuItem(value: item, child: Text(format(item))))
          .toList(),
      onChanged: (next) {
        if (next != null) onChanged(next);
      },
    );
  }
}

class _TransactionIssueInput {
  const _TransactionIssueInput({
    required this.description,
    required this.priority,
  });

  final String description;
  final String priority;
}

class _TransactionIssueDialog extends StatefulWidget {
  const _TransactionIssueDialog({
    required this.transactionTitle,
    required this.reference,
  });

  final String transactionTitle;
  final String reference;

  @override
  State<_TransactionIssueDialog> createState() =>
      _TransactionIssueDialogState();
}

class _TransactionIssueDialogState extends State<_TransactionIssueDialog> {
  static const Map<String, String> _reasons = {
    'SERVICE_NOT_RECEIVED': 'Paid but service was not received',
    'RECIPIENT_NOT_CREDITED': 'Recipient was not credited',
    'PENDING_TOO_LONG': 'Transaction has been pending too long',
    'WRONG_STATUS': 'The displayed status is incorrect',
    'OTHER': 'Other issue',
  };

  final TextEditingController _detailsController = TextEditingController();
  String _reason = 'SERVICE_NOT_RECEIVED';

  @override
  void dispose() {
    _detailsController.dispose();
    super.dispose();
  }

  void _submit() {
    final String details = _detailsController.text.trim();
    if (_reason == 'OTHER' && details.isEmpty) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Please describe the issue.')),
      );
      return;
    }
    final String reason = _reasons[_reason]!;
    Navigator.of(context).pop(
      _TransactionIssueInput(
        description: details.isEmpty ? reason : '$reason\n\n$details',
        priority: _reason == 'PENDING_TOO_LONG' ? 'HIGH' : 'NORMAL',
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final String reference =
        widget.reference.isEmpty ? 'Reference unavailable' : widget.reference;
    return AlertDialog(
      title: const Text('Report an issue'),
      content: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              '${widget.transactionTitle}\n$reference',
              style: const TextStyle(
                color: ServicePayColors.muted,
                fontSize: 15,
              ),
            ),
            const SizedBox(height: 16),
            DropdownButtonFormField<String>(
              value: _reason,
              isExpanded: true,
              decoration: const InputDecoration(
                labelText: 'What went wrong?',
                border: OutlineInputBorder(),
              ),
              items: _reasons.entries
                  .map(
                    (entry) => DropdownMenuItem<String>(
                      value: entry.key,
                      child: Text(
                        entry.value,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                  )
                  .toList(),
              onChanged: (value) {
                if (value != null) setState(() => _reason = value);
              },
            ),
            const SizedBox(height: 14),
            TextField(
              controller: _detailsController,
              minLines: 3,
              maxLines: 5,
              maxLength: 1000,
              decoration: InputDecoration(
                labelText: _reason == 'OTHER'
                    ? 'Describe the issue'
                    : 'Additional details (optional)',
                alignLabelWithHint: true,
                border: const OutlineInputBorder(),
              ),
            ),
          ],
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('Cancel'),
        ),
        FilledButton(
          onPressed: _submit,
          child: const Text('Submit'),
        ),
      ],
    );
  }
}

class _TransactionTimeline extends StatelessWidget {
  final Map<String, dynamic> transaction;
  final String status;

  const _TransactionTimeline({
    required this.transaction,
    required this.status,
  });

  DateTime? _readDate(String key) {
    final value = transaction[key];
    return value == null
        ? null
        : DateTime.tryParse(value.toString())?.toLocal();
  }

  String _format(DateTime date) {
    final day = date.day.toString().padLeft(2, '0');
    final month = date.month.toString().padLeft(2, '0');
    final hour = date.hour.toString().padLeft(2, '0');
    final minute = date.minute.toString().padLeft(2, '0');
    return '$day/$month/${date.year} • $hour:$minute';
  }

  @override
  Widget build(BuildContext context) {
    final created = _readDate('createdAt');
    final updated = _readDate('updatedAt');
    final completed = _readDate('completedAt');
    final failed = _readDate('failedAt');
    final reversed = _readDate('refundedAt');
    final events = <MapEntry<String, DateTime>>[
      if (created != null) MapEntry('Initiated', created),
      if (completed != null) MapEntry('Completed', completed),
      if (failed != null) MapEntry('Failed', failed),
      if (reversed != null) MapEntry('Reversed', reversed),
      if (updated != null &&
          updated != created &&
          completed == null &&
          failed == null &&
          reversed == null)
        MapEntry('Last updated', updated),
    ];
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: ServicePayColors.surface,
        borderRadius: BorderRadius.circular(14),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Text('Status timeline',
              style: TextStyle(fontWeight: FontWeight.w700)),
          const SizedBox(height: 8),
          if (events.isEmpty)
            Text(
              'Current status: $status. No event timestamps were provided.',
              style: const TextStyle(color: ServicePayColors.muted),
            )
          else
            for (final event in events)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 3),
                child: Text(
                  '${event.key} • ${_format(event.value)}',
                  style: const TextStyle(color: ServicePayColors.muted),
                ),
              ),
        ],
      ),
    );
  }
}

class _ErrorState extends StatelessWidget {
  final String message;
  final VoidCallback onRetry;

  const _ErrorState({
    required this.message,
    required this.onRetry,
  });

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.all(24),
      decoration: BoxDecoration(
        color: ServicePayColors.surface,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(
          color: const Color(0xFFAB2B2B),
        ),
      ),
      child: Column(
        children: [
          const Icon(
            Icons.error_outline_rounded,
            color: Color(0xFFEE9696),
            size: 48,
          ),
          const SizedBox(height: 12),
          Text(
            message,
            textAlign: TextAlign.center,
            style: const TextStyle(
              color: ServicePayColors.muted,
              height: 1.4,
            ),
          ),
          const SizedBox(height: 16),
          ElevatedButton.icon(
            onPressed: onRetry,
            icon: const Icon(
              Icons.refresh_rounded,
            ),
            label: const Text('Try Again'),
          ),
        ],
      ),
    );
  }
}

class _EmptyState extends StatelessWidget {
  const _EmptyState();

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(
        vertical: 42,
        horizontal: 22,
      ),
      decoration: BoxDecoration(
        color: ServicePayColors.surface,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(
          color: ServicePayColors.border,
        ),
      ),
      child: const Column(
        children: [
          Icon(
            Icons.receipt_long_outlined,
            size: 58,
            color: ServicePayColors.muted,
          ),
          SizedBox(height: 13),
          Text(
            'No transactions found',
            style: TextStyle(
              fontSize: 18,
              fontWeight: FontWeight.w700,
            ),
          ),
          SizedBox(height: 6),
          Text(
            'Transactions matching your filters will appear here.',
            textAlign: TextAlign.center,
            style: TextStyle(
              color: ServicePayColors.muted,
            ),
          ),
        ],
      ),
    );
  }
}

class _DetailRow extends StatelessWidget {
  final String label;
  final String value;

  const _DetailRow({
    required this.label,
    required this.value,
  });

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.symmetric(
        vertical: 12,
      ),
      decoration: const BoxDecoration(
        border: Border(
          bottom: BorderSide(
            color: ServicePayColors.border,
          ),
        ),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 95,
            child: Text(
              label,
              style: const TextStyle(
                color: ServicePayColors.muted,
                fontWeight: FontWeight.w600,
              ),
            ),
          ),
          Expanded(
            child: SelectableText(
              value,
              textAlign: TextAlign.right,
              style: const TextStyle(
                color: ServicePayColors.ink,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
        ],
      ),
    );
  }
}


/// Readable uppercase status label for customer transaction rows.
///
/// The label text is the truthful status label from the presentation layer;
/// only its casing and styling change here.
class CustomerTransactionStatusBadge extends StatelessWidget {
  const CustomerTransactionStatusBadge({
    super.key,
    required this.label,
    required this.color,
  });

  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return Container(
      key: const Key('transaction-status-badge'),
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
      decoration: BoxDecoration(
        color: ServicePayColors.canvas,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: color, width: 1.4),
      ),
      child: Text(
        label.replaceAll('_', ' ').trim().toUpperCase(),
        style: TextStyle(
          color: color,
          fontSize: 14,
          fontWeight: FontWeight.w700,
          letterSpacing: 0.3,
        ),
      ),
    );
  }
}
