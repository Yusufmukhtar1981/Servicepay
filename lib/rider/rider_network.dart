import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:http/http.dart' as http;
import 'package:http_parser/http_parser.dart';
import 'package:image_picker/image_picker.dart';

import '../data/nigeria_state_lgas.dart';

const Color _brand = Color(0xFF0B6E4F);

/// Rider sign-up, open orders and cash remittance.
class RiderNetworkApi {
  RiderNetworkApi({
    required this.tokenLoader,
    http.Client? client,
    this.base = 'https://api.servicepay.ng/api/rider-network',
  }) : client = client ?? http.Client();

  final Future<String?> Function() tokenLoader;
  final http.Client client;
  final String base;

  static Map<String, dynamic> parse(http.Response response) {
    Map<String, dynamic> body = <String, dynamic>{};
    try {
      final dynamic decoded = jsonDecode(response.body);
      if (decoded is Map) body = Map<String, dynamic>.from(decoded);
    } catch (_) {}
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw StateError('${body['message'] ?? 'Request failed (${response.statusCode}).'}');
    }
    final dynamic data = body['data'];
    return data is Map ? Map<String, dynamic>.from(data) : body;
  }

  static String message(Object error) => error is StateError
      ? error.message
      : 'Unable to reach ServicePay. Check your connection and try again.';

  Future<Map<String, String>> _headers() async => <String, String>{
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ${await tokenLoader() ?? ''}',
      };

  Future<Map<String, dynamic>> get(String path) async => parse(await client
      .get(Uri.parse('$base$path'), headers: await _headers())
      .timeout(const Duration(seconds: 30)));

  Future<Map<String, dynamic>> post(String path, Map<String, dynamic> body) async => parse(await client
      .post(Uri.parse('$base$path'), headers: await _headers(), body: jsonEncode(body))
      .timeout(const Duration(seconds: 30)));
}

List<Map<String, dynamic>> _rows(dynamic value) => value is List
    ? value.whereType<Map>().map((Map m) => Map<String, dynamic>.from(m)).toList()
    : <Map<String, dynamic>>[];

/// Paid online orders waiting for a rider. Only areas are shown until accepted.
class OpenOrdersScreen extends StatefulWidget {
  const OpenOrdersScreen({super.key, required this.api, this.manager = false});

  final RiderNetworkApi api;
  final bool manager;

  @override
  State<OpenOrdersScreen> createState() => _OpenOrdersScreenState();
}

class _OpenOrdersScreenState extends State<OpenOrdersScreen> {
  List<Map<String, dynamic>> _orders = <Map<String, dynamic>>[];
  List<Map<String, dynamic>> _riders = <Map<String, dynamic>>[];
  bool _online = true;
  bool _loading = true;
  String? _error;
  String? _accepting;
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    _load();
    _timer = Timer.periodic(const Duration(seconds: 20), (_) {
      if (mounted && _accepting == null && ModalRoute.of(context)?.isCurrent == true) _load();
    });
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final Map<String, dynamic> data = await widget.api.get('/marketplace');
      if (!mounted) return;
      setState(() {
        _orders = _rows(data['orders']);
        _riders = _rows(data['riders']);
        _online = data['online'] != false;
        _error = null;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = RiderNetworkApi.message(e);
        _loading = false;
      });
    }
  }

  Future<void> _accept(Map<String, dynamic> order) async {
    String? riderId;
    if (widget.manager) {
      final String? choice = await showDialog<String>(
        context: context,
        builder: (BuildContext context) => SimpleDialog(
          title: const Text('Take order for your office'),
          children: <Widget>[
            SimpleDialogOption(onPressed: () => Navigator.pop(context, ''), child: const Text('Assign a rider later')),
            for (final Map<String, dynamic> rider in _riders)
              SimpleDialogOption(
                onPressed: () => Navigator.pop(context, '${rider['_id']}'),
                child: Text('${rider['fullName'] ?? rider['riderId']} (online)'),
              ),
          ],
        ),
      );
      if (choice == null) return;
      riderId = choice.isEmpty ? null : choice;
    }
    setState(() => _accepting = '${order['_id']}');
    String result = 'Order accepted.';
    try {
      await widget.api.post('/marketplace/${order['_id']}/accept', <String, dynamic>{if (riderId != null) 'riderId': riderId});
    } catch (e) {
      result = RiderNetworkApi.message(e);
    }
    if (!mounted) return;
    setState(() => _accepting = null);
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(result)));
    await _load();
  }

  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(title: const Text('Available Orders'), actions: <Widget>[
          IconButton(tooltip: 'Refresh', onPressed: _load, icon: const Icon(Icons.refresh)),
        ]),
        body: _loading
            ? const Center(child: CircularProgressIndicator())
            : ListView(padding: const EdgeInsets.all(12), children: <Widget>[
                if (_error != null) Card(child: ListTile(title: Text(_error!))),
                if (_error == null && !_online) const Card(child: ListTile(title: Text('You are offline. Go online to see available orders.'))),
                if (_error == null && _online && _orders.isEmpty)
                  const Card(child: ListTile(title: Text('No orders are waiting in your area right now.'))),
                for (final Map<String, dynamic> order in _orders)
                  Card(
                    child: Padding(
                      padding: const EdgeInsets.all(14),
                      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: <Widget>[
                        Text('${order['pickupArea']}  →  ${order['destinationArea']}', style: const TextStyle(fontWeight: FontWeight.w800)),
                        const SizedBox(height: 6),
                        Text('${order['packageCategory']}'.replaceAll('_', ' ')),
                        Text('Fee: ₦${order['deliveryFee']}', style: const TextStyle(color: _brand, fontWeight: FontWeight.w800)),
                        const Text('Distance: not available'),
                        Text('Created: ${(DateTime.tryParse('${order['createdAt']}')?.toLocal().toString() ?? '').split('.').first}'),
                        const SizedBox(height: 8),
                        SizedBox(
                          width: double.infinity,
                          child: FilledButton(
                            onPressed: _accepting != null ? null : () => _accept(order),
                            child: Text(_accepting == '${order['_id']}' ? 'Please wait…' : 'Accept Order'),
                          ),
                        ),
                      ]),
                    ),
                  ),
              ]),
      );
}

/// Offline cash a rider still has to pay ServicePay.
class RemittanceScreen extends StatefulWidget {
  const RemittanceScreen({super.key, required this.api});

  final RiderNetworkApi api;

  @override
  State<RemittanceScreen> createState() => _RemittanceScreenState();
}

class _RemittanceScreenState extends State<RemittanceScreen> {
  List<Map<String, dynamic>> _orders = <Map<String, dynamic>>[];
  bool _loading = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    try {
      final Map<String, dynamic> data = await widget.api.get('/remittances');
      if (!mounted) return;
      setState(() {
        _orders = _rows(data['orders']);
        _error = null;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = RiderNetworkApi.message(e);
        _loading = false;
      });
    }
  }

  Future<void> _declare(Map<String, dynamic> order) async {
    final TextEditingController reference = TextEditingController();
    String method = 'BANK_TRANSFER';
    final bool? send = await showDialog<bool>(
      context: context,
      builder: (BuildContext context) => StatefulBuilder(
        builder: (BuildContext context, StateSetter update) => AlertDialog(
          title: Text('Remit ₦${order['deliveryFee']}'),
          content: Column(mainAxisSize: MainAxisSize.min, children: <Widget>[
            DropdownButtonFormField<String>(
              value: method,
              isExpanded: true,
              decoration: const InputDecoration(labelText: 'How you paid ServicePay'),
              items: const <DropdownMenuItem<String>>[
                DropdownMenuItem<String>(value: 'BANK_TRANSFER', child: Text('Bank transfer')),
                DropdownMenuItem<String>(value: 'POS', child: Text('POS')),
                DropdownMenuItem<String>(value: 'CASH', child: Text('Cash to office')),
              ],
              onChanged: (String? v) => update(() => method = v ?? method),
            ),
            TextField(controller: reference, decoration: const InputDecoration(labelText: 'Payment reference')),
            const Padding(
              padding: EdgeInsets.only(top: 10),
              child: Text('The order stays unpaid until ServicePay verifies the money.', style: TextStyle(fontSize: 12)),
            ),
          ]),
          actions: <Widget>[
            TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('Cancel')),
            FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('Submit')),
          ],
        ),
      ),
    );
    final String ref = reference.text.trim();
    if (send != true) return;
    String result = 'Submitted for verification.';
    try {
      await widget.api.post('/deliveries/${order['_id']}/remittance', <String, dynamic>{'method': method, 'reference': ref});
    } catch (e) {
      result = RiderNetworkApi.message(e);
    }
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(result)));
    await _load();
  }

  @override
  Widget build(BuildContext context) => Scaffold(
        appBar: AppBar(title: const Text('Cash Remittance')),
        body: _loading
            ? const Center(child: CircularProgressIndicator())
            : ListView(padding: const EdgeInsets.all(12), children: <Widget>[
                if (_error != null) Card(child: ListTile(title: Text(_error!), trailing: TextButton(onPressed: _load, child: const Text('Retry')))),
                if (_error == null && _orders.isEmpty) const Card(child: ListTile(title: Text('No offline orders yet.'))),
                for (final Map<String, dynamic> order in _orders) _tile(order),
              ]),
      );

  Widget _tile(Map<String, dynamic> order) {
    final Map cash = order['cashCollection'] is Map ? order['cashCollection'] as Map : <String, dynamic>{};
    final String state = order['paymentStatus'] == 'PAID'
        ? 'Verified and paid'
        : cash['verificationStatus'] == 'PENDING_VERIFICATION'
            ? 'Waiting for verification'
            : cash['verificationStatus'] == 'REJECTED'
                ? 'Rejected: ${cash['rejectionReason'] ?? ''}'
                : 'Not remitted';
    final bool canDeclare = order['paymentStatus'] == 'UNPAID' && cash['verificationStatus'] != 'PENDING_VERIFICATION';
    return Card(
      child: ListTile(
        title: Text('${order['trackingNumber']}  •  ₦${order['deliveryFee']}'),
        subtitle: Text(state),
        trailing: canDeclare ? FilledButton(onPressed: () => _declare(order), child: const Text('Remit')) : null,
      ),
    );
  }
}

/// Public sign-up for Independent Riders. Head Office approves every account.
class RiderApplicationScreen extends StatefulWidget {
  const RiderApplicationScreen({super.key, this.client, this.picker});

  final http.Client? client;
  final Future<XFile?> Function()? picker;

  @override
  State<RiderApplicationScreen> createState() => _RiderApplicationScreenState();
}

class _RiderApplicationScreenState extends State<RiderApplicationScreen> {
  static const Map<String, String> _documents = <String, String>{
    'profilePhoto': 'Profile photograph',
    'identityDocument': 'Identity document (NIN slip, voter card or passport)',
    'drivingLicence': 'Driving licence',
    'vehicleDocument': 'Vehicle registration papers',
  };

  final GlobalKey<FormState> _form = GlobalKey<FormState>();
  final Map<String, TextEditingController> _fields = <String, TextEditingController>{
    for (final String key in <String>['fullName', 'phone', 'email', 'address', 'plateNumber', 'passcode', 'confirm']) key: TextEditingController(),
  };
  final Map<String, XFile> _files = <String, XFile>{};
  String? _state;
  String? _lga;
  String _vehicle = 'MOTORCYCLE';
  bool _sending = false;
  String? _error;
  String? _riderId;

  bool get _motorised => _vehicle != 'BICYCLE' && _vehicle != 'OTHER';

  @override
  void dispose() {
    for (final TextEditingController c in _fields.values) {
      c.dispose();
    }
    super.dispose();
  }

  Future<void> _pick(String key) async {
    final XFile? file = widget.picker != null
        ? await widget.picker!()
        : await ImagePicker().pickImage(source: ImageSource.gallery, maxWidth: 1800, imageQuality: 85);
    if (file != null && mounted) setState(() => _files[key] = file);
  }

  Future<void> _submit() async {
    if (!(_form.currentState?.validate() ?? false)) return;
    final List<String> missing = <String>[
      for (final MapEntry<String, String> doc in _documents.entries)
        if (!_files.containsKey(doc.key) && (_motorised || doc.key == 'profilePhoto' || doc.key == 'identityDocument')) doc.value,
    ];
    if (missing.isNotEmpty) {
      setState(() => _error = 'Please add: ${missing.join(', ')}.');
      return;
    }
    setState(() {
      _sending = true;
      _error = null;
    });
    try {
      final http.MultipartRequest request = http.MultipartRequest('POST', Uri.parse('https://api.servicepay.ng/api/rider-network/apply'));
      for (final String key in <String>['fullName', 'phone', 'email', 'address', 'plateNumber', 'passcode']) {
        request.fields[key] = _fields[key]!.text.trim();
      }
      request.fields.addAll(<String, String>{'state': _state!, 'lga': _lga!, 'vehicleType': _vehicle});
      for (final MapEntry<String, XFile> entry in _files.entries) {
        final Uint8List bytes = await entry.value.readAsBytes();
        final bool png = bytes.length > 4 && bytes[0] == 0x89 && bytes[1] == 0x50;
        request.files.add(http.MultipartFile.fromBytes(entry.key, bytes,
            filename: '${entry.key}.${png ? 'png' : 'jpg'}', contentType: MediaType('image', png ? 'png' : 'jpeg')));
      }
      final http.Client client = widget.client ?? http.Client();
      final http.Response response = await http.Response.fromStream(await client.send(request).timeout(const Duration(seconds: 120)));
      final Map<String, dynamic> data = RiderNetworkApi.parse(response);
      if (mounted) setState(() => _riderId = '${data['riderId']}');
    } catch (e) {
      if (mounted) setState(() => _error = RiderNetworkApi.message(e));
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  Widget _text(String key, String label, {TextInputType? keyboard, bool hidden = false, String? Function(String)? check}) => Padding(
        padding: const EdgeInsets.only(bottom: 12),
        child: TextFormField(
          controller: _fields[key],
          keyboardType: keyboard,
          obscureText: hidden,
          decoration: InputDecoration(labelText: label, border: const OutlineInputBorder()),
          validator: (String? v) {
            final String value = (v ?? '').trim();
            if (value.isEmpty) return '$label is required.';
            return check?.call(value);
          },
        ),
      );

  Widget _choice(String label, String? value, List<String> items, ValueChanged<String?> onChanged) => Padding(
        padding: const EdgeInsets.only(bottom: 12),
        child: DropdownButtonFormField<String>(
          key: ValueKey<String>('$label-$value'),
          value: value,
          isExpanded: true,
          decoration: InputDecoration(labelText: label, border: const OutlineInputBorder()),
          items: items.map((String i) => DropdownMenuItem<String>(value: i, child: Text(i))).toList(),
          validator: (String? v) => v == null ? '$label is required.' : null,
          onChanged: onChanged,
        ),
      );

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Become a Delivery Rider')),
      body: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 560),
          child: _riderId != null
              ? Padding(
                  padding: const EdgeInsets.all(24),
                  child: Column(mainAxisSize: MainAxisSize.min, children: <Widget>[
                    const Icon(Icons.hourglass_top, size: 56, color: _brand),
                    const SizedBox(height: 12),
                    Text('Application received. Your Rider ID is $_riderId.', textAlign: TextAlign.center),
                    const SizedBox(height: 8),
                    const Text('Head Office will check your documents. You can sign in with your phone number and passcode, '
                        'but you cannot take deliveries until you are approved.', textAlign: TextAlign.center),
                    const SizedBox(height: 16),
                    FilledButton(onPressed: () => Navigator.of(context).pop(), child: const Text('Done')),
                  ]),
                )
              : SingleChildScrollView(
                  padding: const EdgeInsets.all(16),
                  child: Form(
                    key: _form,
                    child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: <Widget>[
                      const Text('Deliver with ServicePay as an Independent Rider. Every application is verified before activation.'),
                      const SizedBox(height: 14),
                      _text('fullName', 'Full name'),
                      _text('phone', 'Phone number', keyboard: TextInputType.phone),
                      _text('email', 'Email', keyboard: TextInputType.emailAddress),
                      _choice('State', _state, nigeriaStateLgaData.keys.toList(), (String? v) => setState(() {
                            _state = v;
                            _lga = null;
                          })),
                      _choice('LGA', _lga, nigeriaStateLgaData[_state] ?? const <String>[], (String? v) => setState(() => _lga = v)),
                      _text('address', 'Residential address'),
                      _choice('Vehicle type', _vehicle, const <String>['MOTORCYCLE', 'TRICYCLE', 'BICYCLE', 'CAR', 'VAN', 'TRUCK', 'OTHER'],
                          (String? v) => setState(() => _vehicle = v ?? _vehicle)),
                      if (_motorised) _text('plateNumber', 'Vehicle registration number'),
                      _text('passcode', 'Passcode (at least 6 characters)', hidden: true,
                          check: (String v) => v.length < 6 ? 'Use at least 6 characters.' : null),
                      _text('confirm', 'Confirm passcode', hidden: true,
                          check: (String v) => v != _fields['passcode']!.text.trim() ? 'Passcodes do not match.' : null),
                      for (final MapEntry<String, String> doc in _documents.entries)
                        if (_motorised || doc.key == 'profilePhoto' || doc.key == 'identityDocument')
                          Card(
                            child: ListTile(
                              leading: Icon(_files.containsKey(doc.key) ? Icons.check_circle : Icons.upload_file, color: _brand),
                              title: Text(doc.value),
                              subtitle: Text(_files[doc.key]?.name ?? 'Tap to choose a photo'),
                              onTap: _sending ? null : () => _pick(doc.key),
                            ),
                          ),
                      if (_error != null)
                        Padding(padding: const EdgeInsets.symmetric(vertical: 8), child: Text(_error!, style: TextStyle(color: Colors.red.shade800))),
                      const SizedBox(height: 8),
                      FilledButton(onPressed: _sending ? null : _submit, child: Text(_sending ? 'Sending…' : 'Submit Application')),
                    ]),
                  ),
                ),
        ),
      ),
    );
  }
}
