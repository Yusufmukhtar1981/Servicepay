import 'dart:async';
import 'dart:convert';

import 'package:flutter/widgets.dart';

import '../airtime_screen.dart' show AirtimePurchaseIntent;
import '../services/api_service.dart';
import '../services/data_purchase_intent.dart';
import 'purchase_processing.dart';

/// Nonvisual status coordination for History. Saved request identities are
/// recovery custody, not additional transaction rows or customer notices.
///
/// Only existing status lookups run here. No purchase, retirement, cancellation,
/// refund, visibility preference or financial-record mutation is available.
class BillPurchaseReconciler extends StatefulWidget {
  const BillPurchaseReconciler({
    super.key,
    required this.isActive,
    this.child = const SizedBox.shrink(),
    this.dataIntent,
    this.airtimeIntent,
    this.dataStatusQuery,
    this.airtimeStatusQuery,
    this.onTerminalStatusConfirmed,
  });

  final bool isActive;
  final Widget child;
  final DataPurchaseIntent? dataIntent;
  final AirtimePurchaseIntent? airtimeIntent;
  final Future<Map<String, dynamic>> Function(String reference)?
      dataStatusQuery;
  final Future<Map<String, dynamic>> Function(String key)? airtimeStatusQuery;
  final VoidCallback? onTerminalStatusConfirmed;

  @override
  State<BillPurchaseReconciler> createState() => _BillPurchaseReconcilerState();
}

class _BillPurchaseReconcilerState extends State<BillPurchaseReconciler>
    with WidgetsBindingObserver {
  late final DataPurchaseIntent _dataIntent;
  late final AirtimePurchaseIntent _airtimeIntent;
  final Set<String> _checking = {};
  Timer? _timer;
  bool _loading = false;
  int _retainedCursor = 0;

  bool get _isVisible =>
      mounted &&
      widget.isActive &&
      WidgetsBinding.instance.lifecycleState == AppLifecycleState.resumed &&
      (ModalRoute.of(context)?.isCurrent ?? true);

  @override
  void initState() {
    super.initState();
    _dataIntent = widget.dataIntent ?? DataPurchaseIntent();
    _airtimeIntent = widget.airtimeIntent ?? AirtimePurchaseIntent();
    WidgetsBinding.instance.addObserver(this);
    WidgetsBinding.instance.addPostFrameCallback((_) => unawaited(_refresh()));
    _timer = Timer.periodic(
      const Duration(seconds: 30),
      (_) => unawaited(_refresh()),
    );
  }

  @override
  void didUpdateWidget(covariant BillPurchaseReconciler oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.isActive && !oldWidget.isActive) unawaited(_refresh());
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) unawaited(_refresh());
  }

  @override
  void dispose() {
    _timer?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  Future<void> _refresh() async {
    if (!_isVisible || _loading) return;
    _loading = true;
    try {
      final activeData = await _dataIntent.pending();
      if (!_isVisible) return;
      final retainedData = await _dataIntent.retained();
      if (!_isVisible) return;
      final activeAirtime = await _airtimeIntent.pendingKey();
      if (!_isVisible) return;
      final airtimeKeys = await _airtimeIntent.retainedKeys();
      if (!_isVisible) return;

      if (activeData != null) {
        await _checkData(activeData, retained: false);
      }
      if (activeAirtime != null) await _checkAirtime(activeAirtime);
      if (!_isVisible) return;

      // Deduplicate within the batch without editing any stored identities.
      final retainedByKey = <String, Map<String, dynamic>>{
        for (final request in retainedData)
          if (_key(request).isNotEmpty && _key(request) != activeData?['key'])
            _key(request): request,
      };
      final checks = <Future<void> Function()>[
        for (final request in retainedByKey.values)
          () => _checkData(request, retained: true),
        for (final key in airtimeKeys.toSet())
          if (key != activeAirtime) () => _checkAirtime(key),
      ];
      if (checks.isNotEmpty) {
        final count = checks.length < 2 ? checks.length : 2;
        final pending = <Future<void>>[];
        for (var i = 0; i < count; i++) {
          pending.add(checks[(_retainedCursor + i) % checks.length]());
        }
        _retainedCursor = (_retainedCursor + count) % checks.length;
        await Future.wait(pending);
      }
    } catch (_) {
      // A local read/lookup failure is not a financial outcome. Retain keys,
      // leave normal history untouched and retry only on the bounded schedule.
    } finally {
      _loading = false;
    }
  }

  String _key(Map<String, dynamic> request) => request['key']?.toString() ?? '';

  bool _lookupConfirmed(Map<String, dynamic> result) {
    final status =
        result['httpStatus'] is int ? result['httpStatus'] as int : 0;
    return result['authenticationRequired'] != true &&
        (status == 0 || (status >= 200 && status < 300));
  }

  Future<void> _checkData(
    Map<String, dynamic> request, {
    required bool retained,
  }) async {
    final key = _key(request);
    if (!_isVisible || key.isEmpty || !_checking.add('DATA:$key')) return;
    try {
      final fingerprint = jsonDecode(request['fingerprint'] as String);
      if (fingerprint is! List || fingerprint.length < 4) return;
      final result =
          await (widget.dataStatusQuery ?? ApiService.dataPurchaseStatus)(
        request['statusReference']?.toString() ?? key,
      ).timeout(const Duration(seconds: 20));
      if (!_isVisible || !_lookupConfirmed(result)) return;
      final outcome = purchaseOutcome(result);
      if (outcome != PurchasePhase.success && outcome != PurchasePhase.failed) {
        return;
      }
      // Clear only the device's recovery identity after authoritative terminal
      // evidence. No transaction, wallet or audit record is deleted or rewritten.
      if (retained) {
        await _dataIntent.finishRetained(key);
      } else {
        await _dataIntent.finish(key);
      }
      if (_isVisible) widget.onTerminalStatusConfirmed?.call();
    } catch (_) {
      // Timeout, expired session and ambiguous responses keep the original key.
    } finally {
      _checking.remove('DATA:$key');
    }
  }

  Future<void> _checkAirtime(String key) async {
    if (!_isVisible || key.isEmpty || !_checking.add('AIRTIME:$key')) return;
    try {
      final result = await (widget.airtimeStatusQuery ??
              (requestKey) =>
                  ApiService.requeryAirtime(idempotencyKey: requestKey))(key)
          .timeout(const Duration(seconds: 12));
      if (!_isVisible ||
          !_lookupConfirmed(result) ||
          !_airtimeIntent.isTerminalResult(result)) {
        return;
      }
      await _airtimeIntent.finish(key);
      if (_isVisible) widget.onTerminalStatusConfirmed?.call();
    } catch (_) {
      // Status refresh never authorizes a new purchase or a refund.
    } finally {
      _checking.remove('AIRTIME:$key');
    }
  }

  @override
  Widget build(BuildContext context) => widget.child;
}
