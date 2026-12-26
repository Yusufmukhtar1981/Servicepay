import 'dart:math';

import 'package:flutter/material.dart';

import '../servicepay_theme.dart';
import '../widgets/delivery_document_dialog.dart';
import '../widgets/prohibited_items_compliance.dart';
import 'rider_auth_session.dart';
import '../printing/print_client.dart';
import '../printing/print_sheet.dart';
import 'rider_operations_api.dart';

class RiderCreateOrderScreen extends StatefulWidget {
  const RiderCreateOrderScreen({super.key, this.onOrderCreated});

  final VoidCallback? onOrderCreated;

  @override
  State<RiderCreateOrderScreen> createState() => _RiderCreateOrderScreenState();
}

class _RiderCreateOrderScreenState extends State<RiderCreateOrderScreen> {
  final _formKey = GlobalKey<FormState>();
  final _senderName = TextEditingController();
  final _senderPhone = TextEditingController();
  final _receiverName = TextEditingController();
  final _receiverPhone = TextEditingController();
  final _pickupAddress = TextEditingController();
  final _deliveryAddress = TextEditingController();
  final _pickupState = TextEditingController();
  final _deliveryState = TextEditingController();
  final _packageDesc = TextEditingController();
  final _weight = TextEditingController(text: '1');
  final _instructions = TextEditingController();
  // Negotiated offline fee; blank means the official tariff.
  final _agreedFee = TextEditingController();
  bool _canNegotiate = false;
  bool _independent = false;
  double _minFee = 0;
  double _maxFee = 0;

  String _scope = 'INTRASTATE';
  String _category = 'GENERAL';
  String _paymentMethod = 'CASH';
  bool _cashCollectedByRider = false;
  bool _assignToSelf = false;
  bool _prohibitedAccepted = false;

  bool _loadingPricing = true;
  bool _submitting = false;
  String? _pricingError;
  double _localPrice = 0;
  bool _allowSelfAssign = false;
  String _officeName = '';
  List<Map<String, dynamic>> _interstateRoutes = <Map<String, dynamic>>[];
  String _idempotencyKey = '';

  @override
  void initState() {
    super.initState();
    _idempotencyKey = _generateKey();
    _loadPricing();
  }

  String _generateKey() {
    final r = Random.secure();
    final rand = List<int>.generate(8, (_) => r.nextInt(16))
        .map((v) => v.toRadixString(16))
        .join();
    return 'rider-${DateTime.now().millisecondsSinceEpoch}-$rand';
  }

  @override
  void dispose() {
    _senderName.dispose();
    _senderPhone.dispose();
    _receiverName.dispose();
    _receiverPhone.dispose();
    _pickupAddress.dispose();
    _deliveryAddress.dispose();
    _pickupState.dispose();
    _deliveryState.dispose();
    _packageDesc.dispose();
    _weight.dispose();
    _instructions.dispose();
    _agreedFee.dispose();
    super.dispose();
  }

  Future<void> _loadPricing() async {
    setState(() {
      _loadingPricing = true;
      _pricingError = null;
    });
    try {
      final data = await RiderOperationsApi.getDeliveryPricing();
      if (!mounted) return;
      setState(() {
        _localPrice = (data['localStandardPrice'] as num?)?.toDouble() ?? 0;
        _allowSelfAssign = data['allowRiderSelfAssign'] == true;
        _officeName = data['officeName']?.toString() ?? '';
        _canNegotiate = data['canOverridePrice'] == true;
        _independent = data['independent'] == true;
        _minFee = (data['offlineMinFee'] as num?)?.toDouble() ?? 0;
        _maxFee = (data['offlineMaxFee'] as num?)?.toDouble() ?? 0;
        if (_independent) _assignToSelf = true;
        final officeState = data['officeState']?.toString() ?? '';
        if (_pickupState.text.isEmpty && officeState.isNotEmpty) {
          _pickupState.text = officeState;
          _deliveryState.text = officeState;
        }
        final rawRoutes = data['interstateRoutes'];
        _interstateRoutes = rawRoutes is List
            ? rawRoutes.whereType<Map>().map((e) => Map<String, dynamic>.from(e)).toList()
            : <Map<String, dynamic>>[];
      });
    } catch (e) {
      if (!mounted) return;
      setState(() => _pricingError = RiderOperationsApi.friendlyError(e));
    } finally {
      if (mounted) setState(() => _loadingPricing = false);
    }
  }

  double get _computedFee {
    if (_scope == 'INTRASTATE') return _localPrice;
    final pState = _pickupState.text.trim().toLowerCase();
    final dState = _deliveryState.text.trim().toLowerCase();
    final w = double.tryParse(_weight.text.trim()) ?? 1;
    for (final r in _interstateRoutes) {
      if ((r['originState']?.toString().toLowerCase() ?? '') == pState &&
          (r['destinationState']?.toString().toLowerCase() ?? '') == dState) {
        final base = (r['basePrice'] as num?)?.toDouble() ?? 0;
        final perKg = (r['pricePerKg'] as num?)?.toDouble() ?? 0;
        return base + perKg * (w < 1 ? 1 : w);
      }
    }
    return 0;
  }

  Map<String, dynamic> _buildPayload() => <String, dynamic>{
        'senderName': _senderName.text.trim(),
        'senderPhone': _senderPhone.text.trim(),
        'receiverName': _receiverName.text.trim(),
        'receiverPhone': _receiverPhone.text.trim(),
        'pickupAddress': _pickupAddress.text.trim(),
        'deliveryAddress': _deliveryAddress.text.trim(),
        'pickupState': _pickupState.text.trim(),
        'deliveryState': _deliveryState.text.trim(),
        'deliveryScope': _scope,
        'packageDescription': _packageDesc.text.trim(),
        'packageCategory': _category,
        'packageWeight': double.tryParse(_weight.text.trim()) ?? 1,
        'deliveryFee': _canNegotiate && _agreedFee.text.trim().isNotEmpty
            ? double.tryParse(_agreedFee.text.trim())
            : (_computedFee > 0 ? _computedFee : null),
        'paymentMethod': _paymentMethod,
        'paymentStatus': 'UNPAID',
        'cashCollectedByRider': _paymentMethod == 'CASH' && _cashCollectedByRider,
        'assignToSelf': _allowSelfAssign && _assignToSelf,
        'specialInstructions': _instructions.text.trim(),
        'orderSource': 'RIDER_WALK_IN',
        'prohibitedItemsDeclarationAccepted': _prohibitedAccepted,
        'prohibitedItemsDeclaration': <String, dynamic>{
          'accepted': _prohibitedAccepted,
          'version': ProhibitedItemsCompliance.declarationVersion,
          'channel': 'RIDER_DASHBOARD',
        },
      };

  Future<void> _submit() async {
    if (!(_formKey.currentState?.validate() ?? false)) return;
    if (!_prohibitedAccepted) {
      _snack(ProhibitedItemsCompliance.requiredErrorMessage, error: true);
      return;
    }
    setState(() => _submitting = true);
    final payload = _buildPayload();
    try {
      final result = await RiderOperationsApi.createDeliveryOrder(
        payload,
        idempotencyKey: _idempotencyKey,
      );
      widget.onOrderCreated?.call();
      if (!mounted) return;
      final order = Map<String, dynamic>.from((result['order'] ?? <String, dynamic>{}) as Map);
      final trk = result['trackingNumber']?.toString() ?? order['trackingNumber']?.toString() ?? '';
      _snack('Order created! Tracking #: $trk');
      final token = await RiderAuthSession.token();
      if (!mounted) return;
      await autoPrintIfEnabled(
        context,
        client: PrintClient(scope: 'rider', tokenLoader: RiderAuthSession.token),
        deliveryId: order['_id']?.toString() ?? '',
        tracking: trk,
      );
      if (!mounted) return;
      await showDialog<void>(
        context: context,
        builder: (_) => DeliveryDocumentDialog(
          delivery: order,
          apiPathPrefix: '/riders/deliveries',
          authTokenOverride: token,
        ),
      );
      if (mounted) Navigator.of(context).pop(true);
    } catch (e) {
      final msg = RiderOperationsApi.friendlyError(e);
      if (msg.toLowerCase().contains('no internet') || msg.toLowerCase().contains('timed out')) {
        await RiderOfflineDraftStore.saveDraft(<String, dynamic>{
          'idempotencyKey': _idempotencyKey,
          'savedAt': DateTime.now().toIso8601String(),
          'senderName': _senderName.text.trim(),
          'receiverName': _receiverName.text.trim(),
          'payload': payload,
        });
        if (mounted) {
          _snack('Offline draft saved securely. Sync from the Rider Dashboard when back online.');
          Navigator.of(context).pop(true);
        }
      } else if (mounted) {
        _snack(msg, error: true);
      }
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }

  void _snack(String msg, {bool error = false}) {
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(
      content: Text(msg),
      backgroundColor: error ? const Color(0xFFB91C1C) : ServicePayColors.brand,
      behavior: SnackBarBehavior.floating,
    ));
  }

  @override
  Widget build(BuildContext context) {
    final fee = _computedFee;
    return Scaffold(
      appBar: AppBar(
        title: const Text('Create New Delivery Order'),
        backgroundColor: ServicePayColors.brand,
        foregroundColor: Colors.white,
      ),
      body: Form(
        key: _formKey,
        child: ListView(
          padding: const EdgeInsets.all(16),
          children: <Widget>[
            if (_officeName.isNotEmpty)
              Container(
                padding: const EdgeInsets.all(12),
                margin: const EdgeInsets.only(bottom: 14),
                decoration: BoxDecoration(
                  color: const Color(0xFFEAF7F0),
                  borderRadius: BorderRadius.circular(12),
                  border: Border.all(color: const Color(0xFFBFE3D0)),
                ),
                child: Row(
                  children: <Widget>[
                    const Icon(Icons.storefront_rounded, color: ServicePayColors.brand),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Text(
                        'Assigned Office: $_officeName (Orders sync immediately with Delivery Manager & Head Office)',
                        style: const TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: Color(0xFF073B2A)),
                      ),
                    ),
                  ],
                ),
              ),
            if (_pricingError != null)
              Card(
                color: Colors.red.shade50,
                child: ListTile(
                  title: Text(_pricingError!, style: TextStyle(color: Colors.red.shade900, fontSize: 13)),
                  trailing: TextButton(onPressed: _loadPricing, child: const Text('Retry')),
                ),
              ),
            _sectionTitle('Delivery Type'),
            SegmentedButton<String>(
              segments: const <ButtonSegment<String>>[
                ButtonSegment<String>(value: 'INTRASTATE', label: Text('Local'), icon: Icon(Icons.location_city_outlined)),
                ButtonSegment<String>(value: 'INTERSTATE', label: Text('Interstate'), icon: Icon(Icons.route_outlined)),
              ],
              selected: <String>{_scope},
              onSelectionChanged: (s) => setState(() => _scope = s.first),
            ),
            const SizedBox(height: 16),
            _sectionTitle('Sender Details'),
            _field(_senderName, 'Sender Full Name', required: true),
            _field(_senderPhone, 'Sender Phone Number', required: true, keyboard: TextInputType.phone),
            _field(_pickupAddress, 'Pickup Address', required: true, lines: 2),
            _field(_pickupState, 'Pickup State', required: true, onChanged: (_) => setState(() {})),
            const SizedBox(height: 12),
            _sectionTitle('Receiver Details'),
            _field(_receiverName, 'Receiver Full Name', required: true),
            _field(_receiverPhone, 'Receiver Phone Number', required: true, keyboard: TextInputType.phone),
            _field(_deliveryAddress, 'Delivery Destination Address', required: true, lines: 2),
            _field(_deliveryState, 'Destination State', required: true, onChanged: (_) => setState(() {})),
            const SizedBox(height: 12),
            _sectionTitle('Package Details'),
            DropdownButtonFormField<String>(
              value: _category,
              decoration: const InputDecoration(labelText: 'Package Category', border: OutlineInputBorder()),
              items: const <String>[
                'GENERAL', 'DOCUMENTS', 'ELECTRONICS', 'FASHION', 'FOOD', 'PHARMACEUTICALS', 'SPARE_PARTS', 'FRAGILE',
              ].map((c) => DropdownMenuItem<String>(value: c, child: Text(c.replaceAll('_', ' ')))).toList(),
              onChanged: (v) => setState(() => _category = v ?? 'GENERAL'),
            ),
            const SizedBox(height: 10),
            _field(_packageDesc, 'Package Description', required: true, lines: 2),
            _field(_weight, 'Weight (kg)', keyboard: const TextInputType.numberWithOptions(decimal: true), onChanged: (_) => setState(() {})),
            _field(_instructions, 'Additional Instructions (optional)', lines: 2),
            const SizedBox(height: 12),
            _sectionTitle('Official Delivery Fee & Payment'),
            Card(
              color: const Color(0xFFF3FAF6),
              child: ListTile(
                leading: const Icon(Icons.payments_outlined, color: ServicePayColors.brand),
                title: const Text('Official Delivery Fee (Configured by Head Office)', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w700)),
                subtitle: Text(
                  _loadingPricing
                      ? 'Loading official tariff...'
                      : fee > 0
                          ? '₦${fee.toStringAsFixed(2)} — ${_canNegotiate ? 'Standard tariff' : 'Fixed official tariff'}'
                          : 'Enter valid origin & destination states for interstate pricing',
                  style: const TextStyle(color: ServicePayColors.brand, fontWeight: FontWeight.w800),
                ),
              ),
            ),
            if (_canNegotiate)
              Padding(
                padding: const EdgeInsets.only(top: 10),
                child: TextFormField(
                  key: const Key('agreedDeliveryFee'),
                  controller: _agreedFee,
                  keyboardType: const TextInputType.numberWithOptions(decimal: true),
                  decoration: InputDecoration(
                    labelText: 'Agreed Delivery Fee (₦)',
                    helperText: 'Leave blank for the standard tariff. Allowed: ₦${_minFee.toStringAsFixed(0)} to ₦${_maxFee.toStringAsFixed(0)}.',
                    border: const OutlineInputBorder(),
                  ),
                  validator: (String? v) {
                    final String value = (v ?? '').trim();
                    if (value.isEmpty) return null;
                    final double? amount = double.tryParse(value);
                    if (amount == null || amount < _minFee || amount > _maxFee) return 'Enter a fee within the allowed range.';
                    return null;
                  },
                ),
              ),
            const SizedBox(height: 10),
            DropdownButtonFormField<String>(
              value: _paymentMethod,
              decoration: const InputDecoration(labelText: 'Approved Payment Method', border: OutlineInputBorder()),
              items: const <String>['CASH', 'POS', 'BANK_TRANSFER', 'WALLET']
                  .map((m) => DropdownMenuItem<String>(value: m, child: Text(m.replaceAll('_', ' '))))
                  .toList(),
              onChanged: (v) => setState(() => _paymentMethod = v ?? 'CASH'),
            ),
            if (_paymentMethod == 'CASH')
              CheckboxListTile(
                contentPadding: EdgeInsets.zero,
                value: _cashCollectedByRider,
                onChanged: (v) => setState(() => _cashCollectedByRider = v ?? false),
                title: const Text('Cash collected by rider (pending remittance to company)', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600)),
                subtitle: const Text('Order stays UNPAID until office verifies cash remittance.', style: TextStyle(fontSize: 11.5)),
              ),
            if (_allowSelfAssign)
              SwitchListTile(
                contentPadding: EdgeInsets.zero,
                value: _assignToSelf,
                onChanged: (v) => setState(() => _assignToSelf = v),
                title: const Text('Accept & assign this order to myself'),
                subtitle: Text(_independent ? 'Independent rider order.' : 'Enabled by your assigned office policy.'),
              ),
            const SizedBox(height: 12),
            ProhibitedItemsDeclarationCheckbox(
              value: _prohibitedAccepted,
              isStaffOrder: true,
              onChanged: (v) => setState(() => _prohibitedAccepted = v),
            ),
            const SizedBox(height: 18),
            SizedBox(
              height: 52,
              child: FilledButton.icon(
                style: FilledButton.styleFrom(backgroundColor: ServicePayColors.brand),
                onPressed: _submitting || !_prohibitedAccepted ? null : _submit,
                icon: _submitting
                    ? const SizedBox(width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white))
                    : const Icon(Icons.check_circle_outline_rounded),
                label: Text(_submitting ? 'Creating Order...' : 'Create Order & Generate Receipt'),
              ),
            ),
            const SizedBox(height: 24),
          ],
        ),
      ),
    );
  }

  Widget _sectionTitle(String text) => Padding(
        padding: const EdgeInsets.only(bottom: 8),
        child: Text(text, style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w800, color: Color(0xFF073B2A))),
      );

  Widget _field(
    TextEditingController ctrl,
    String label, {
    bool required = false,
    TextInputType? keyboard,
    int lines = 1,
    ValueChanged<String>? onChanged,
  }) =>
      Padding(
        padding: const EdgeInsets.only(bottom: 10),
        child: TextFormField(
          controller: ctrl,
          keyboardType: keyboard,
          maxLines: lines,
          onChanged: onChanged,
          decoration: InputDecoration(labelText: required ? '$label *' : label, border: const OutlineInputBorder()),
          validator: required ? (v) => (v == null || v.trim().isEmpty) ? 'Required' : null : null,
        ),
      );
}
