import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'cash_gift_api.dart';
import 'cash_gift_details_screen.dart';

class ServicePayCashGiftScreen extends StatefulWidget {
  const ServicePayCashGiftScreen({super.key, this.api});

  final CashGiftApi? api;

  @override
  State<ServicePayCashGiftScreen> createState() =>
      _ServicePayCashGiftScreenState();
}

class _ServicePayCashGiftScreenState extends State<ServicePayCashGiftScreen>
    with SingleTickerProviderStateMixin {
  static const Color _forest = Color(0xFF0F3D2E);
  static const Color _emerald = Color(0xFF16A34A);
  static const Color _mintSoft = Color(0xFFECFDF5);
  static const Color _ink = Color(0xFF102A22);
  static const Color _muted = Color(0xFF4B6359);

  late final CashGiftApi _api = widget.api ?? CashGiftApi();
  late final TabController _tabs = TabController(length: 4, vsync: this);

  final TextEditingController _phoneCtrl = TextEditingController();
  final TextEditingController _amountCtrl = TextEditingController();
  final TextEditingController _messageCtrl = TextEditingController();

  bool _loadingConfig = true;
  bool _enabled = true;
  String _disabledMessage =
      'ServicePay Cash Gift is currently unavailable. Please try again later.';
  double _walletBalance = 0;
  double _minAmount = 100;
  double _maxAmount = 500000;
  String _senderName = '';
  List<String> _occasions = CashGiftApi.defaultOccasions;
  String _selectedOccasion = 'Birthday';

  bool _lookingUp = false;
  Map<String, dynamic>? _verifiedRecipient;
  String? _recipientError;
  String? _formError;

  bool _loadingLists = false;
  List<Map<String, dynamic>> _receivedGifts = <Map<String, dynamic>>[];
  List<Map<String, dynamic>> _sentGifts = <Map<String, dynamic>>[];
  List<Map<String, dynamic>> _historyGifts = <Map<String, dynamic>>[];

  @override
  void initState() {
    super.initState();
    _loadAll();
  }

  @override
  void dispose() {
    _tabs.dispose();
    _phoneCtrl.dispose();
    _amountCtrl.dispose();
    _messageCtrl.dispose();
    super.dispose();
  }

  Future<void> _loadAll() async {
    setState(() {
      _loadingConfig = true;
      _loadingLists = true;
    });
    try {
      final results = await Future.wait<dynamic>(<Future<dynamic>>[
        _api.getConfig(),
        _api.getGifts('received'),
        _api.getGifts('sent'),
        _api.getGifts('history'),
      ]);
      if (!mounted) return;
      final cfg = results[0] as Map<String, dynamic>;
      final rawOcc = cfg['occasions'];
      final occ = rawOcc is List && rawOcc.isNotEmpty
          ? rawOcc.map((e) => e.toString()).toList()
          : CashGiftApi.defaultOccasions;
      setState(() {
        _enabled = cfg['enabled'] != false;
        _disabledMessage = cfg['disabledMessage']?.toString() ?? _disabledMessage;
        _walletBalance = (cfg['walletBalance'] is num)
            ? (cfg['walletBalance'] as num).toDouble()
            : double.tryParse(cfg['walletBalance']?.toString() ?? '0') ?? 0;
        _minAmount = (cfg['minAmount'] is num)
            ? (cfg['minAmount'] as num).toDouble()
            : 100;
        _maxAmount = (cfg['maxAmount'] is num)
            ? (cfg['maxAmount'] as num).toDouble()
            : 500000;
        _senderName = cfg['senderName']?.toString() ?? '';
        _occasions = occ;
        if (!_occasions.contains(_selectedOccasion)) {
          _selectedOccasion = _occasions.first;
        }
        _receivedGifts = results[1] as List<Map<String, dynamic>>;
        _sentGifts = results[2] as List<Map<String, dynamic>>;
        _historyGifts = results[3] as List<Map<String, dynamic>>;
        _loadingConfig = false;
        _loadingLists = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _formError = e.toString();
        _loadingConfig = false;
        _loadingLists = false;
      });
    }
  }

  Future<void> _verifyRecipient() async {
    final phone = _phoneCtrl.text.trim();
    if (phone.length < 11) {
      setState(() {
        _verifiedRecipient = null;
        _recipientError = 'Enter a valid 11-digit recipient phone number.';
      });
      return;
    }
    setState(() {
      _lookingUp = true;
      _recipientError = null;
      _verifiedRecipient = null;
    });
    try {
      final rec = await _api.lookupRecipient(phone);
      if (!mounted) return;
      setState(() {
        _verifiedRecipient = rec;
        _lookingUp = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _recipientError = e.toString();
        _lookingUp = false;
      });
    }
  }

  double? _parseAmount() {
    final raw = _amountCtrl.text.replaceAll(',', '').trim();
    return double.tryParse(raw);
  }

  String _formatNgn(num amount) {
    final parts = amount.toStringAsFixed(2).split('.');
    final whole = parts[0].replaceAllMapped(
      RegExp(r'(\d{1,3})(?=(\d{3})+(?!\d))'),
      (m) => '${m[1]},',
    );
    return parts[1] == '00' ? '₦$whole' : '₦$whole.${parts[1]}';
  }

  Future<void> _openPreview() async {
    setState(() => _formError = null);

    if (!_enabled) {
      setState(() => _formError = _disabledMessage);
      return;
    }
    if (_verifiedRecipient == null) {
      await _verifyRecipient();
      if (_verifiedRecipient == null) return;
    }
    final amount = _parseAmount();
    if (amount == null || amount <= 0) {
      setState(() => _formError = 'Enter a valid gift amount in NGN.');
      return;
    }
    if (amount < _minAmount) {
      setState(() => _formError =
          'Minimum Cash Gift amount is ${_formatNgn(_minAmount)}.');
      return;
    }
    if (amount > _maxAmount) {
      setState(() => _formError =
          'Maximum Cash Gift amount is ${_formatNgn(_maxAmount)}.');
      return;
    }
    if (amount > _walletBalance) {
      setState(() => _formError =
          'Insufficient wallet balance. Available balance is ${_formatNgn(_walletBalance)}.');
      return;
    }

    if (!mounted) return;
    final idempotencyKey = CashGiftApi.generateIdempotencyKey();
    final sentGift = await Navigator.of(context).push<Map<String, dynamic>>(
      MaterialPageRoute<Map<String, dynamic>>(
        builder: (_) => _CashGiftPreviewScreen(
          api: _api,
          recipientName: _verifiedRecipient!['fullName']?.toString() ?? '',
          recipientPhone: _verifiedRecipient!['phone']?.toString() ?? '',
          senderName: _senderName,
          amount: amount,
          walletBalance: _walletBalance,
          occasion: _selectedOccasion,
          message: _messageCtrl.text.trim(),
          idempotencyKey: idempotencyKey,
        ),
      ),
    );

    if (sentGift != null && mounted) {
      _phoneCtrl.clear();
      _amountCtrl.clear();
      _messageCtrl.clear();
      setState(() {
        _verifiedRecipient = null;
        _recipientError = null;
      });
      await _loadAll();
      if (!mounted) return;
      await Navigator.of(context).push<void>(
        MaterialPageRoute<void>(
          builder: (_) => CashGiftDetailsScreen(gift: sentGift, api: _api),
        ),
      );
    }
  }

  IconData _occasionIcon(String occasion) {
    switch (occasion) {
      case 'Birthday':
        return Icons.cake_rounded;
      case 'Congratulations':
        return Icons.emoji_events_rounded;
      case 'Wedding':
        return Icons.favorite_rounded;
      case 'Thank You':
        return Icons.volunteer_activism_rounded;
      case 'Eid Mubarak':
        return Icons.nights_stay_rounded;
      default:
        return Icons.card_giftcard_rounded;
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: const Color(0xFFF3F8F5),
      appBar: AppBar(
        backgroundColor: _forest,
        foregroundColor: Colors.white,
        title: const Text(
          'Cash Gift',
          style: TextStyle(fontWeight: FontWeight.w800),
        ),
        actions: [
          IconButton(
            tooltip: 'Refresh',
            onPressed: _loadAll,
            icon: const Icon(Icons.refresh_rounded),
          ),
        ],
        bottom: TabBar(
          controller: _tabs,
          isScrollable: true,
          indicatorColor: const Color(0xFF4ADE80),
          labelColor: Colors.white,
          unselectedLabelColor: Colors.white70,
          labelStyle: const TextStyle(fontWeight: FontWeight.w700),
          tabs: const <Tab>[
            Tab(text: 'Send a Gift'),
            Tab(text: 'Received Gifts'),
            Tab(text: 'Sent Gifts'),
            Tab(text: 'Gift History'),
          ],
        ),
      ),
      body: TabBarView(
        controller: _tabs,
        children: <Widget>[
          _buildSendTab(),
          _buildGiftList(_receivedGifts, emptyLabel: 'No Cash Gifts received yet.'),
          _buildGiftList(_sentGifts, emptyLabel: 'You have not sent any Cash Gifts yet.'),
          _buildGiftList(_historyGifts, emptyLabel: 'No Cash Gift history yet.'),
        ],
      ),
    );
  }

  Widget _buildSendTab() {
    if (_loadingConfig) {
      return const Center(child: CircularProgressIndicator(color: _emerald));
    }

    return SingleChildScrollView(
      padding: EdgeInsets.fromLTRB(
        18,
        18,
        18,
        MediaQuery.of(context).viewInsets.bottom + 28,
      ),
      child: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 640),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              // Wallet Balance Banner
              Container(
                padding: const EdgeInsets.all(20),
                decoration: BoxDecoration(
                  gradient: const LinearGradient(
                    colors: <Color>[Color(0xFF0F3D2E), Color(0xFF15803D)],
                    begin: Alignment.topLeft,
                    end: Alignment.bottomRight,
                  ),
                  borderRadius: BorderRadius.circular(20),
                ),
                child: Row(
                  children: [
                    Container(
                      width: 48,
                      height: 48,
                      decoration: BoxDecoration(
                        color: Colors.white.withValues(alpha: 0.16),
                        borderRadius: BorderRadius.circular(14),
                      ),
                      child: const Icon(Icons.card_giftcard_rounded,
                          color: Color(0xFFA7F3D0), size: 26),
                    ),
                    const SizedBox(width: 14),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          const Text(
                            'ServicePay Wallet Balance',
                            style: TextStyle(
                              color: Color(0xFFD1FAE5),
                              fontSize: 12,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                          const SizedBox(height: 4),
                          Text(
                            _formatNgn(_walletBalance),
                            style: const TextStyle(
                              color: Colors.white,
                              fontSize: 24,
                              fontWeight: FontWeight.w800,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
              if (!_enabled) ...[
                const SizedBox(height: 14),
                Container(
                  padding: const EdgeInsets.all(14),
                  decoration: BoxDecoration(
                    color: const Color(0xFFFEF2F2),
                    borderRadius: BorderRadius.circular(14),
                    border: Border.all(color: const Color(0xFFFECACA)),
                  ),
                  child: Text(
                    _disabledMessage,
                    style: const TextStyle(
                      color: Color(0xFF991B1B),
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
              ],
              if (_formError != null) ...[
                const SizedBox(height: 14),
                Container(
                  padding: const EdgeInsets.all(14),
                  decoration: BoxDecoration(
                    color: const Color(0xFFFEF2F2),
                    borderRadius: BorderRadius.circular(14),
                    border: Border.all(color: const Color(0xFFFECACA)),
                  ),
                  child: Text(
                    _formError!,
                    style: const TextStyle(
                      color: Color(0xFF991B1B),
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
              ],
              const SizedBox(height: 18),
              // Form Card
              Container(
                padding: const EdgeInsets.all(20),
                decoration: BoxDecoration(
                  color: Colors.white,
                  borderRadius: BorderRadius.circular(20),
                  border: Border.all(color: const Color(0xFFD1E7DD)),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Text(
                      'Recipient Phone Number',
                      style: TextStyle(
                        color: _ink,
                        fontWeight: FontWeight.w700,
                        fontSize: 14,
                      ),
                    ),
                    const SizedBox(height: 8),
                    Row(
                      children: [
                        Expanded(
                          child: TextField(
                            key: const Key('cash_gift_phone_field'),
                            controller: _phoneCtrl,
                            keyboardType: TextInputType.phone,
                            inputFormatters: <TextInputFormatter>[
                              FilteringTextInputFormatter.digitsOnly,
                              LengthLimitingTextInputFormatter(11),
                            ],
                            style: const TextStyle(color: _ink),
                            decoration: InputDecoration(
                              hintText: '08012345678',
                              hintStyle: const TextStyle(color: _muted),
                              filled: true,
                              fillColor: const Color(0xFFF8FBF9),
                              border: OutlineInputBorder(
                                borderRadius: BorderRadius.circular(12),
                              ),
                            ),
                            onChanged: (v) {
                              if (_verifiedRecipient != null) {
                                setState(() => _verifiedRecipient = null);
                              }
                              if (v.trim().length == 11) {
                                _verifyRecipient();
                              }
                            },
                          ),
                        ),
                        const SizedBox(width: 10),
                        ElevatedButton(
                          key: const Key('cash_gift_verify_recipient_btn'),
                          style: ElevatedButton.styleFrom(
                            backgroundColor: _forest,
                            foregroundColor: Colors.white,
                            padding: const EdgeInsets.symmetric(
                                horizontal: 16, vertical: 16),
                            shape: RoundedRectangleBorder(
                              borderRadius: BorderRadius.circular(12),
                            ),
                          ),
                          onPressed: _lookingUp ? null : _verifyRecipient,
                          child: _lookingUp
                              ? const SizedBox(
                                  width: 18,
                                  height: 18,
                                  child: CircularProgressIndicator(
                                    strokeWidth: 2,
                                    color: Colors.white,
                                  ),
                                )
                              : const Text('Verify'),
                        ),
                      ],
                    ),
                    if (_verifiedRecipient != null) ...[
                      const SizedBox(height: 10),
                      Container(
                        padding: const EdgeInsets.all(12),
                        decoration: BoxDecoration(
                          color: _mintSoft,
                          borderRadius: BorderRadius.circular(12),
                          border: Border.all(color: const Color(0xFF86EFAC)),
                        ),
                        child: Row(
                          children: [
                            const Icon(Icons.verified_rounded,
                                color: _emerald, size: 20),
                            const SizedBox(width: 8),
                            Expanded(
                              child: Text(
                                _verifiedRecipient!['fullName']?.toString() ?? '',
                                style: const TextStyle(
                                  color: _forest,
                                  fontWeight: FontWeight.w800,
                                  fontSize: 14,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ],
                    if (_recipientError != null) ...[
                      const SizedBox(height: 8),
                      Text(
                        _recipientError!,
                        style: const TextStyle(
                          color: Color(0xFFDC2626),
                          fontSize: 13,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ],
                    const SizedBox(height: 18),
                    const Text(
                      'Gift Amount (NGN)',
                      style: TextStyle(
                        color: _ink,
                        fontWeight: FontWeight.w700,
                        fontSize: 14,
                      ),
                    ),
                    const SizedBox(height: 8),
                    TextField(
                      key: const Key('cash_gift_amount_field'),
                      controller: _amountCtrl,
                      keyboardType:
                          const TextInputType.numberWithOptions(decimal: true),
                      style: const TextStyle(
                        color: _ink,
                        fontWeight: FontWeight.w700,
                        fontSize: 16,
                      ),
                      decoration: InputDecoration(
                        prefixText: '₦ ',
                        prefixStyle: const TextStyle(
                          color: _forest,
                          fontWeight: FontWeight.w800,
                          fontSize: 16,
                        ),
                        hintText: '5,000',
                        hintStyle: const TextStyle(color: _muted),
                        filled: true,
                        fillColor: const Color(0xFFF8FBF9),
                        border: OutlineInputBorder(
                          borderRadius: BorderRadius.circular(12),
                        ),
                      ),
                    ),
                    const SizedBox(height: 10),
                    Wrap(
                      spacing: 8,
                      runSpacing: 8,
                      children: <int>[1000, 2500, 5000, 10000, 25000]
                          .map(
                            (preset) => ActionChip(
                              backgroundColor: _mintSoft,
                              label: Text(
                                _formatNgn(preset),
                                style: const TextStyle(
                                  color: _forest,
                                  fontWeight: FontWeight.w700,
                                ),
                              ),
                              onPressed: () {
                                _amountCtrl.text = preset.toString();
                              },
                            ),
                          )
                          .toList(),
                    ),
                    const SizedBox(height: 18),
                    const Text(
                      'Select Gift Occasion',
                      style: TextStyle(
                        color: _ink,
                        fontWeight: FontWeight.w700,
                        fontSize: 14,
                      ),
                    ),
                    const SizedBox(height: 10),
                    Wrap(
                      spacing: 8,
                      runSpacing: 8,
                      children: _occasions.map((occ) {
                        final selected = occ == _selectedOccasion;
                        return ChoiceChip(
                          avatar: Icon(
                            _occasionIcon(occ),
                            size: 16,
                            color: selected ? Colors.white : _forest,
                          ),
                          label: Text(
                            occ,
                            style: TextStyle(
                              color: selected ? Colors.white : _ink,
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                          selected: selected,
                          selectedColor: _emerald,
                          backgroundColor: const Color(0xFFF3F8F5),
                          onSelected: (_) =>
                              setState(() => _selectedOccasion = occ),
                        );
                      }).toList(),
                    ),
                    const SizedBox(height: 18),
                    const Text(
                      'Personal Message (Optional)',
                      style: TextStyle(
                        color: _ink,
                        fontWeight: FontWeight.w700,
                        fontSize: 14,
                      ),
                    ),
                    const SizedBox(height: 8),
                    TextField(
                      key: const Key('cash_gift_message_field'),
                      controller: _messageCtrl,
                      maxLines: 3,
                      maxLength: 300,
                      style: const TextStyle(color: _ink),
                      decoration: InputDecoration(
                        hintText: 'Write a warm note to accompany your Cash Gift...',
                        hintStyle: const TextStyle(color: _muted),
                        filled: true,
                        fillColor: const Color(0xFFF8FBF9),
                        border: OutlineInputBorder(
                          borderRadius: BorderRadius.circular(12),
                        ),
                      ),
                    ),
                    const SizedBox(height: 18),
                    SizedBox(
                      width: double.infinity,
                      child: ElevatedButton.icon(
                        key: const Key('cash_gift_preview_btn'),
                        style: ElevatedButton.styleFrom(
                          backgroundColor: _emerald,
                          foregroundColor: Colors.white,
                          padding: const EdgeInsets.symmetric(vertical: 16),
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(14),
                          ),
                        ),
                        onPressed: _enabled ? _openPreview : null,
                        icon: const Icon(Icons.visibility_rounded),
                        label: const Text(
                          'Preview Cash Gift',
                          style: TextStyle(
                            fontSize: 16,
                            fontWeight: FontWeight.w800,
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildGiftList(
    List<Map<String, dynamic>> gifts, {
    required String emptyLabel,
  }) {
    if (_loadingLists) {
      return const Center(child: CircularProgressIndicator(color: _emerald));
    }
    if (gifts.isEmpty) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(24),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              const Icon(Icons.card_giftcard_outlined,
                  size: 56, color: _muted),
              const SizedBox(height: 12),
              Text(
                emptyLabel,
                style: const TextStyle(
                  color: _muted,
                  fontSize: 15,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ],
          ),
        ),
      );
    }

    return RefreshIndicator(
      color: _emerald,
      onRefresh: _loadAll,
      child: ListView.separated(
        padding: const EdgeInsets.all(16),
        itemCount: gifts.length,
        separatorBuilder: (_, __) => const SizedBox(height: 10),
        itemBuilder: (context, index) {
          final gift = gifts[index];
          final direction = gift['direction']?.toString() ?? 'SENT';
          final isReceived = direction == 'RECEIVED';
          final amount = (gift['amount'] is num)
              ? gift['amount'] as num
              : num.tryParse(gift['amount']?.toString() ?? '0') ?? 0;
          final occasion = gift['occasion']?.toString() ?? 'Just Because';
          final counterparty = isReceived
              ? (gift['senderName']?.toString() ?? 'Sender')
              : (gift['recipientName']?.toString() ?? 'Recipient');
          final status = (gift['status']?.toString() ?? 'SUCCESS').toUpperCase();

          return Material(
            color: Colors.white,
            borderRadius: BorderRadius.circular(16),
            child: InkWell(
              borderRadius: BorderRadius.circular(16),
              onTap: () {
                Navigator.of(context).push<void>(
                  MaterialPageRoute<void>(
                    builder: (_) => CashGiftDetailsScreen(gift: gift, api: _api),
                  ),
                );
              },
              child: Container(
                padding: const EdgeInsets.all(16),
                decoration: BoxDecoration(
                  borderRadius: BorderRadius.circular(16),
                  border: Border.all(color: const Color(0xFFD1E7DD)),
                ),
                child: Row(
                  children: [
                    Container(
                      width: 44,
                      height: 44,
                      decoration: BoxDecoration(
                        color: _mintSoft,
                        borderRadius: BorderRadius.circular(12),
                      ),
                      child: Icon(
                        _occasionIcon(occasion),
                        color: _forest,
                      ),
                    ),
                    const SizedBox(width: 12),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            '${isReceived ? "From" : "To"} $counterparty',
                            style: const TextStyle(
                              color: _ink,
                              fontWeight: FontWeight.w800,
                              fontSize: 15,
                            ),
                          ),
                          const SizedBox(height: 4),
                          Text(
                            '$occasion • $status',
                            style: const TextStyle(
                              color: _muted,
                              fontSize: 12,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ],
                      ),
                    ),
                    Text(
                      '${isReceived ? "+" : "-"}${_formatNgn(amount)}',
                      style: TextStyle(
                        color: isReceived ? _emerald : _forest,
                        fontWeight: FontWeight.w800,
                        fontSize: 15,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          );
        },
      ),
    );
  }
}

class _CashGiftPreviewScreen extends StatefulWidget {
  const _CashGiftPreviewScreen({
    required this.api,
    required this.recipientName,
    required this.recipientPhone,
    required this.senderName,
    required this.amount,
    required this.walletBalance,
    required this.occasion,
    required this.message,
    required this.idempotencyKey,
  });

  final CashGiftApi api;
  final String recipientName;
  final String recipientPhone;
  final String senderName;
  final double amount;
  final double walletBalance;
  final String occasion;
  final String message;
  final String idempotencyKey;

  @override
  State<_CashGiftPreviewScreen> createState() => _CashGiftPreviewScreenState();
}

class _CashGiftPreviewScreenState extends State<_CashGiftPreviewScreen> {
  static const Color _forest = Color(0xFF0F3D2E);
  static const Color _emerald = Color(0xFF16A34A);
  static const Color _ink = Color(0xFF102A22);

  bool _submitting = false;
  String? _error;

  String _formatNgn(num amount) {
    final parts = amount.toStringAsFixed(2).split('.');
    final whole = parts[0].replaceAllMapped(
      RegExp(r'(\d{1,3})(?=(\d{3})+(?!\d))'),
      (m) => '${m[1]},',
    );
    return parts[1] == '00' ? '₦$whole' : '₦$whole.${parts[1]}';
  }

  Future<void> _confirmWithPin() async {
    final pin = await showDialog<String>(
      context: context,
      barrierDismissible: false,
      builder: (_) => _CashGiftPinDialog(
        amountLabel: _formatNgn(widget.amount),
        recipientName: widget.recipientName,
      ),
    );

    if (pin == null || pin.length != 4 || !mounted) return;

    setState(() {
      _submitting = true;
      _error = null;
    });

    try {
      final res = await widget.api.sendGift(
        recipientPhone: widget.recipientPhone,
        amount: widget.amount,
        occasion: widget.occasion,
        message: widget.message,
        pin: pin,
        idempotencyKey: widget.idempotencyKey,
      );
      if (!mounted) return;
      final data = res['data'] is Map
          ? Map<String, dynamic>.from(res['data'] as Map)
          : <String, dynamic>{};
      final gift = data['gift'] is Map
          ? Map<String, dynamic>.from(data['gift'] as Map)
          : <String, dynamic>{};
      Navigator.of(context).pop(gift);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.toString();
        _submitting = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: const Color(0xFFF3F8F5),
      appBar: AppBar(
        backgroundColor: _forest,
        foregroundColor: Colors.white,
        title: const Text(
          'Gift Preview',
          style: TextStyle(fontWeight: FontWeight.w800),
        ),
      ),
      body: SingleChildScrollView(
        padding: const EdgeInsets.all(20),
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 600),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Container(
                  padding: const EdgeInsets.all(24),
                  decoration: BoxDecoration(
                    gradient: const LinearGradient(
                      colors: <Color>[Color(0xFF0F3D2E), Color(0xFF15803D)],
                      begin: Alignment.topLeft,
                      end: Alignment.bottomRight,
                    ),
                    borderRadius: BorderRadius.circular(24),
                  ),
                  child: Column(
                    children: [
                      Text(
                        widget.occasion.toUpperCase(),
                        style: const TextStyle(
                          color: Color(0xFFA7F3D0),
                          fontWeight: FontWeight.w800,
                          letterSpacing: 1.2,
                          fontSize: 12,
                        ),
                      ),
                      const SizedBox(height: 12),
                      Text(
                        _formatNgn(widget.amount),
                        style: const TextStyle(
                          color: Colors.white,
                          fontSize: 38,
                          fontWeight: FontWeight.w800,
                        ),
                      ),
                      const SizedBox(height: 10),
                      Text(
                        'For ${widget.recipientName}',
                        style: const TextStyle(
                          color: Colors.white,
                          fontSize: 17,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                      Text(
                        widget.recipientPhone,
                        style: const TextStyle(
                          color: Color(0xFFD1FAE5),
                          fontSize: 13,
                        ),
                      ),
                      if (widget.message.isNotEmpty) ...[
                        const SizedBox(height: 16),
                        Container(
                          width: double.infinity,
                          padding: const EdgeInsets.all(14),
                          decoration: BoxDecoration(
                            color: Colors.white.withValues(alpha: 0.14),
                            borderRadius: BorderRadius.circular(14),
                          ),
                          child: Text(
                            '"${widget.message}"',
                            textAlign: TextAlign.center,
                            style: const TextStyle(
                              color: Colors.white,
                              fontStyle: FontStyle.italic,
                              fontSize: 14,
                            ),
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
                if (_error != null) ...[
                  const SizedBox(height: 14),
                  Container(
                    padding: const EdgeInsets.all(14),
                    decoration: BoxDecoration(
                      color: const Color(0xFFFEF2F2),
                      borderRadius: BorderRadius.circular(14),
                      border: Border.all(color: const Color(0xFFFECACA)),
                    ),
                    child: Text(
                      _error!,
                      style: const TextStyle(
                        color: Color(0xFF991B1B),
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                ],
                const SizedBox(height: 18),
                Container(
                  padding: const EdgeInsets.all(18),
                  decoration: BoxDecoration(
                    color: Colors.white,
                    borderRadius: BorderRadius.circular(18),
                    border: Border.all(color: const Color(0xFFD1E7DD)),
                  ),
                  child: Column(
                    children: [
                      _summaryRow('Recipient', widget.recipientName),
                      _summaryRow('Phone', widget.recipientPhone),
                      _summaryRow('Occasion', widget.occasion),
                      _summaryRow('Amount', _formatNgn(widget.amount)),
                      _summaryRow(
                          'Wallet Balance', _formatNgn(widget.walletBalance)),
                      _summaryRow('Fee', '₦0'),
                    ],
                  ),
                ),
                const SizedBox(height: 20),
                ElevatedButton.icon(
                  key: const Key('cash_gift_confirm_send_btn'),
                  style: ElevatedButton.styleFrom(
                    backgroundColor: _emerald,
                    foregroundColor: Colors.white,
                    padding: const EdgeInsets.symmetric(vertical: 16),
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(14),
                    ),
                  ),
                  onPressed: _submitting ? null : _confirmWithPin,
                  icon: _submitting
                      ? const SizedBox(
                          width: 18,
                          height: 18,
                          child: CircularProgressIndicator(
                            strokeWidth: 2,
                            color: Colors.white,
                          ),
                        )
                      : const Icon(Icons.lock_rounded),
                  label: Text(
                    _submitting ? 'Sending Cash Gift...' : 'Confirm & Enter PIN',
                    style: const TextStyle(
                      fontSize: 16,
                      fontWeight: FontWeight.w800,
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

  Widget _summaryRow(String label, String value) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 6),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          Text(label,
              style: const TextStyle(color: Color(0xFF4B6359), fontSize: 13)),
          Text(value,
              style: const TextStyle(
                  color: _ink, fontWeight: FontWeight.w700, fontSize: 14)),
        ],
      ),
    );
  }
}

class _CashGiftPinDialog extends StatefulWidget {
  const _CashGiftPinDialog({
    required this.amountLabel,
    required this.recipientName,
  });

  final String amountLabel;
  final String recipientName;

  @override
  State<_CashGiftPinDialog> createState() => _CashGiftPinDialogState();
}

class _CashGiftPinDialogState extends State<_CashGiftPinDialog> {
  final TextEditingController _pinCtrl = TextEditingController();

  @override
  void dispose() {
    _pinCtrl.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: const Text('Enter Transaction PIN'),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            'Authorize Cash Gift of ${widget.amountLabel} to ${widget.recipientName}.',
            style: const TextStyle(fontSize: 13),
          ),
          const SizedBox(height: 12),
          TextField(
            key: const Key('cash_gift_pin_field'),
            controller: _pinCtrl,
            obscureText: true,
            keyboardType: TextInputType.number,
            maxLength: 4,
            inputFormatters: <TextInputFormatter>[
              FilteringTextInputFormatter.digitsOnly,
              LengthLimitingTextInputFormatter(4),
            ],
            decoration: const InputDecoration(
              labelText: '4-Digit Transaction PIN',
              border: OutlineInputBorder(),
            ),
          ),
        ],
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('Cancel'),
        ),
        ElevatedButton(
          key: const Key('cash_gift_confirm_pin_btn'),
          style: ElevatedButton.styleFrom(
            backgroundColor: const Color(0xFF16A34A),
            foregroundColor: Colors.white,
          ),
          onPressed: () {
            final value = _pinCtrl.text.trim();
            if (value.length == 4) {
              Navigator.of(context).pop(value);
            }
          },
          child: const Text('Send Gift'),
        ),
      ],
    );
  }
}
