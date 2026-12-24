import '../widgets/secret_visibility.dart';
import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';

import 'delivery_manager_api.dart';

const Color _spGreen = Color(0xFF0B6E4F);
const Color _spDarkGreen = Color(0xFF074734);

const List<String> _vehicleTypes = <String>[
  'MOTORCYCLE',
  'TRICYCLE',
  'BICYCLE',
  'CAR',
  'VAN',
  'TRUCK',
  'OTHER',
];

const List<String> _docTypes = <String>[
  'NIN_SLIP',
  'DRIVERS_LICENSE',
  'VEHICLE_REGISTRATION',
  'UTILITY_BILL',
  'PASSPORT_PHOTO',
  'GUARANTOR_FORM',
  'NATIONAL_ID',
  'OTHER',
];

String _fmtNaira(dynamic v) {
  final double n = double.tryParse('${v ?? 0}') ?? 0;
  return '₦${n.toStringAsFixed(2)}';
}

class DeliveryManagerRidersTab extends StatefulWidget {
  const DeliveryManagerRidersTab({
    super.key,
    required this.api,
    required this.riders,
    required this.assignedOffice,
    required this.period,
    required this.onPeriodChanged,
    required this.onRefresh,
    required this.onMessage,
  });

  final DeliveryManagerApi api;
  final List<Map<String, dynamic>> riders;
  final Map<String, dynamic>? assignedOffice;
  final String period;
  final ValueChanged<String> onPeriodChanged;
  final Future<void> Function() onRefresh;
  final void Function(String msg, {bool error}) onMessage;

  @override
  State<DeliveryManagerRidersTab> createState() => _DeliveryManagerRidersTabState();
}

class _DeliveryManagerRidersTabState extends State<DeliveryManagerRidersTab> {
  final TextEditingController _searchCtrl = TextEditingController();
  Timer? _debounce;
  String _search = '';
  bool _searching = false;
  List<Map<String, dynamic>>? _serverSearchResults;
  DateTimeRange? _customRange;

  @override
  void didUpdateWidget(covariant DeliveryManagerRidersTab oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.riders != widget.riders && _search.isEmpty && _customRange == null) {
      _serverSearchResults = null;
    }
  }

  @override
  void dispose() {
    _debounce?.cancel();
    _searchCtrl.dispose();
    super.dispose();
  }

  Future<void> _runServerSearch() async {
    if (!mounted) return;
    setState(() => _searching = true);
    try {
      final String? startStr = _customRange?.start.toIso8601String().substring(0, 10);
      final String? endStr = _customRange?.end.toIso8601String().substring(0, 10);
      final List<Map<String, dynamic>> rows = await widget.api.getRiders(
        period: _customRange != null ? 'custom' : widget.period,
        search: _search,
        startDate: startStr,
        endDate: endStr,
      );
      if (mounted) {
        setState(() => _serverSearchResults = rows);
      }
    } catch (e) {
      widget.onMessage(e.toString(), error: true);
    } finally {
      if (mounted) setState(() => _searching = false);
    }
  }

  void _onSearchChanged(String raw) {
    final String trimmed = raw.trim();
    setState(() => _search = trimmed);
    _debounce?.cancel();
    if (trimmed.isEmpty && _customRange == null) {
      setState(() => _serverSearchResults = null);
      return;
    }
    _debounce = Timer(const Duration(milliseconds: 350), _runServerSearch);
  }

  void _clearSearch() {
    _debounce?.cancel();
    _searchCtrl.clear();
    setState(() {
      _search = '';
      if (_customRange == null) _serverSearchResults = null;
    });
    if (_customRange != null) _runServerSearch();
  }

  Future<void> _pickCustomRange() async {
    final DateTime now = DateTime.now();
    final DateTimeRange? picked = await showDateRangePicker(
      context: context,
      firstDate: DateTime(now.year - 3),
      lastDate: now,
      initialDateRange: _customRange ?? DateTimeRange(start: now.subtract(const Duration(days: 14)), end: now),
    );
    if (picked != null) {
      setState(() => _customRange = picked);
      await _runServerSearch();
    }
  }

  bool get _hasOffice => widget.assignedOffice != null && widget.assignedOffice!.isNotEmpty;

  Future<void> _launchContact(String scheme, String phone) async {
    final String cleaned = phone.replaceAll(RegExp(r'\s+'), '');
    if (cleaned.isEmpty) {
      widget.onMessage('Rider phone number is unavailable.', error: true);
      return;
    }
    final Uri uri = Uri(scheme: scheme, path: cleaned);
    try {
      final bool launched = await launchUrl(uri);
      if (!launched) {
        widget.onMessage('Unable to open $scheme for $cleaned on this device.', error: true);
      }
    } catch (_) {
      widget.onMessage('Unable to open $scheme for $cleaned.', error: true);
    }
  }

  Future<void> _openCreateRiderDialog() async {
    if (!_hasOffice) {
      widget.onMessage(
        'Head Office must assign a Delivery Office to your account before you can create riders.',
        error: true,
      );
      return;
    }

    final TextEditingController nameCtrl = TextEditingController();
    final TextEditingController phoneCtrl = TextEditingController();
    final TextEditingController emailCtrl = TextEditingController();
    final TextEditingController addressCtrl = TextEditingController();
    final TextEditingController ninCtrl = TextEditingController();
    final TextEditingController licenseCtrl = TextEditingController();
    final TextEditingController plateCtrl = TextEditingController();
    final TextEditingController modelCtrl = TextEditingController();
    final TextEditingController emgNameCtrl = TextEditingController();
    final TextEditingController emgPhoneCtrl = TextEditingController();
    final TextEditingController opLocCtrl = TextEditingController(
      text: '${widget.assignedOffice?['lga'] ?? ''}, ${widget.assignedOffice?['state'] ?? ''}'.replaceAll(RegExp(r'^,\s*|,\s*$'), ''),
    );
    final TextEditingController passcodeCtrl = TextEditingController();
    String vehicleType = 'MOTORCYCLE';
    bool activateNow = true;
    bool mustChangePassword = false;
    String photoDataUrl = '';
    String photoFileName = '';
    bool submitting = false;

    final bool? created = await showDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (BuildContext ctx) => StatefulBuilder(
        builder: (BuildContext ctx, StateSetter setDlg) => AlertDialog(
          title: const Row(
            children: <Widget>[
              Icon(Icons.person_add_alt_1, color: _spGreen),
              SizedBox(width: 8),
              Expanded(child: Text('Create New Delivery Rider')),
            ],
          ),
          content: SizedBox(
            width: 520,
            child: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Container(
                    width: double.infinity,
                    padding: const EdgeInsets.all(10),
                    decoration: BoxDecoration(
                      color: const Color(0xFFEBF7F1),
                      borderRadius: BorderRadius.circular(8),
                    ),
                    child: Text(
                      'Assigned Office: ${widget.assignedOffice?['name'] ?? ''} (${widget.assignedOffice?['officeCode'] ?? ''})',
                      style: const TextStyle(fontWeight: FontWeight.w600, color: _spDarkGreen, fontSize: 12.5),
                    ),
                  ),
                  const SizedBox(height: 10),
                  TextField(controller: nameCtrl, decoration: const InputDecoration(labelText: 'Full Name *')),
                  TextField(controller: phoneCtrl, keyboardType: TextInputType.phone, decoration: const InputDecoration(labelText: 'Phone Number *')),
                  TextField(controller: emailCtrl, keyboardType: TextInputType.emailAddress, decoration: const InputDecoration(labelText: 'Email Address (optional)')),
                  TextField(controller: addressCtrl, decoration: const InputDecoration(labelText: 'Residential Address *')),
                  const SizedBox(height: 10),
                  Row(
                    children: <Widget>[
                      OutlinedButton.icon(
                        onPressed: () async {
                          final FilePickerResult? picked = await FilePicker.platform.pickFiles(
                            type: FileType.image,
                            withData: true,
                          );
                          final PlatformFile? file = picked?.files.firstOrNull;
                          final Uint8List? bytes = file?.bytes;
                          if (file != null && bytes != null) {
                            if (bytes.length > 350000) {
                              widget.onMessage('Please pick a profile photo under 350KB.', error: true);
                              return;
                            }
                            final String ext = (file.extension ?? 'jpeg').toLowerCase();
                            final String mime = ext == 'png' ? 'image/png' : (ext == 'webp' ? 'image/webp' : 'image/jpeg');
                            setDlg(() {
                              photoDataUrl = 'data:$mime;base64,${base64Encode(bytes)}';
                              photoFileName = file.name;
                            });
                          }
                        },
                        icon: const Icon(Icons.camera_alt_outlined, size: 18),
                        label: Text(photoFileName.isEmpty ? 'Upload Profile Photo' : 'Photo: $photoFileName'),
                      ),
                      if (photoDataUrl.isNotEmpty)
                        IconButton(
                          tooltip: 'Remove photo',
                          icon: const Icon(Icons.close, size: 18),
                          onPressed: () => setDlg(() {
                            photoDataUrl = '';
                            photoFileName = '';
                          }),
                        ),
                    ],
                  ),
                  TextField(
                    controller: ninCtrl,
                    keyboardType: TextInputType.number,
                    maxLength: 11,
                    decoration: const InputDecoration(labelText: 'NIN (11 digits — stored masked & protected)'),
                  ),
                  TextField(controller: licenseCtrl, decoration: const InputDecoration(labelText: 'Driver\'s License / ID Reference')),
                  const SizedBox(height: 6),
                  DropdownButtonFormField<String>(
                    // ignore: deprecated_member_use
                    value: vehicleType,
                    decoration: const InputDecoration(labelText: 'Motorcycle / Vehicle Type *'),
                    items: _vehicleTypes.map((v) => DropdownMenuItem<String>(value: v, child: Text(v))).toList(),
                    onChanged: (v) => setDlg(() => vehicleType = v ?? vehicleType),
                  ),
                  TextField(controller: plateCtrl, decoration: const InputDecoration(labelText: 'Vehicle Registration / Plate Number *')),
                  TextField(controller: modelCtrl, decoration: const InputDecoration(labelText: 'Vehicle Model / Color (optional)')),
                  TextField(controller: emgNameCtrl, decoration: const InputDecoration(labelText: 'Emergency Contact Name *')),
                  TextField(controller: emgPhoneCtrl, keyboardType: TextInputType.phone, decoration: const InputDecoration(labelText: 'Emergency Contact Phone *')),
                  TextField(controller: opLocCtrl, decoration: const InputDecoration(labelText: 'Operational Location (Area / LGA / State) *')),
                  SecretVisibility(builder: (hidden, secretToggle) => TextField(
                    controller: passcodeCtrl,
                    obscureText: hidden,
                    decoration: (const InputDecoration(labelText: 'Secure Login Passcode / Password (min 6 chars) *')).copyWith(suffixIcon: secretToggle),
                  )),
                  const SizedBox(height: 6),
                  SwitchListTile(
                    contentPadding: EdgeInsets.zero,
                    title: const Text('Activate rider account immediately'),
                    value: activateNow,
                    // ignore: deprecated_member_use
                    activeColor: _spGreen,
                    onChanged: (v) => setDlg(() => activateNow = v),
                  ),
                  SwitchListTile(
                    contentPadding: EdgeInsets.zero,
                    title: const Text('Require passcode change on first login'),
                    value: mustChangePassword,
                    // ignore: deprecated_member_use
                    activeColor: _spGreen,
                    onChanged: (v) => setDlg(() => mustChangePassword = v),
                  ),
                ],
              ),
            ),
          ),
          actions: <Widget>[
            TextButton(onPressed: submitting ? null : () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            ElevatedButton(
              style: ElevatedButton.styleFrom(backgroundColor: _spGreen, foregroundColor: Colors.white),
              onPressed: submitting
                  ? null
                  : () async {
                      setDlg(() => submitting = true);
                      final Map<String, dynamic> payload = <String, dynamic>{
                        'fullName': nameCtrl.text.trim(),
                        'phone': phoneCtrl.text.trim(),
                        'email': emailCtrl.text.trim(),
                        'riderAddress': addressCtrl.text.trim(),
                        'nin': ninCtrl.text.trim(),
                        'licenseNumber': licenseCtrl.text.trim(),
                        'vehicleType': vehicleType,
                        'plateNumber': plateCtrl.text.trim(),
                        'motorcycleModel': modelCtrl.text.trim(),
                        'riderEmergencyContactName': emgNameCtrl.text.trim(),
                        'riderEmergencyContactPhone': emgPhoneCtrl.text.trim(),
                        'operationalLocation': opLocCtrl.text.trim(),
                        'passcode': passcodeCtrl.text.trim(),
                        'activateAccount': activateNow,
                        'mustChangePassword': mustChangePassword,
                        if (photoDataUrl.isNotEmpty) 'profilePhotoUrl': photoDataUrl,
                      };
                      try {
                        final Map<String, dynamic> r = await widget.api.createRider(payload);
                        if (ctx.mounted) Navigator.pop(ctx, true);
                        widget.onMessage('Rider ${r['fullName']} created (ID: ${r['riderId']}).');
                      } on DeliveryManagerApiException catch (e) {
                        setDlg(() => submitting = false);
                        if (e.code == 'ACCOUNT_EXISTS_LINKABLE' && e.existingAccount != null && ctx.mounted) {
                          Navigator.pop(ctx, false);
                          await _openLinkAccountDialog(
                            prefillPhone: phoneCtrl.text.trim(),
                            prefillEmail: emailCtrl.text.trim(),
                            existingAccount: e.existingAccount!,
                            prefillPayload: payload,
                          );
                        } else {
                          widget.onMessage(e.message, error: true);
                        }
                      } catch (e) {
                        setDlg(() => submitting = false);
                        widget.onMessage(e.toString(), error: true);
                      }
                    },
              child: Text(submitting ? 'Creating...' : 'Create Rider'),
            ),
          ],
        ),
      ),
    );
    if (created == true) await widget.onRefresh();
  }

  Future<void> _openLinkAccountDialog({
    String prefillPhone = '',
    String prefillEmail = '',
    Map<String, dynamic>? existingAccount,
    Map<String, dynamic>? prefillPayload,
  }) async {
    if (!_hasOffice) {
      widget.onMessage(
        'Head Office must assign a Delivery Office to your account before you can link riders.',
        error: true,
      );
      return;
    }

    final TextEditingController phoneCtrl = TextEditingController(text: prefillPhone);
    final TextEditingController emailCtrl = TextEditingController(text: prefillEmail);
    final TextEditingController addressCtrl = TextEditingController(text: '${prefillPayload?['riderAddress'] ?? ''}');
    final TextEditingController plateCtrl = TextEditingController(text: '${prefillPayload?['plateNumber'] ?? ''}');
    final TextEditingController emgNameCtrl = TextEditingController(text: '${prefillPayload?['riderEmergencyContactName'] ?? ''}');
    final TextEditingController emgPhoneCtrl = TextEditingController(text: '${prefillPayload?['riderEmergencyContactPhone'] ?? ''}');
    final TextEditingController ninCtrl = TextEditingController(text: '${prefillPayload?['nin'] ?? ''}');
    String vehicleType = '${prefillPayload?['vehicleType'] ?? 'MOTORCYCLE'}';
    bool confirmed = false;

    final bool? linked = await showDialog<bool>(
      context: context,
      builder: (BuildContext ctx) => StatefulBuilder(
        builder: (BuildContext ctx, StateSetter setDlg) => AlertDialog(
          title: const Text('Link Existing ServicePay Account as Rider'),
          content: SizedBox(
            width: 460,
            child: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  if (existingAccount != null)
                    Container(
                      width: double.infinity,
                      padding: const EdgeInsets.all(10),
                      margin: const EdgeInsets.only(bottom: 10),
                      decoration: BoxDecoration(
                        color: const Color(0xFFFFF8E1),
                        borderRadius: BorderRadius.circular(8),
                        border: Border.all(color: Colors.amber.shade400),
                      ),
                      child: Text(
                        'Existing account found: ${existingAccount['maskedName']} (${existingAccount['maskedPhone']}) — Role: ${existingAccount['role']}.\n'
                        'Linking preserves their existing wallet & history and assigns DELIVERY_RIDER + your office.',
                        style: const TextStyle(fontSize: 12.5),
                      ),
                    ),
                  TextField(controller: phoneCtrl, keyboardType: TextInputType.phone, decoration: const InputDecoration(labelText: 'Existing Account Phone *')),
                  TextField(controller: emailCtrl, keyboardType: TextInputType.emailAddress, decoration: const InputDecoration(labelText: 'Existing Account Email (optional)')),
                  DropdownButtonFormField<String>(
                    // ignore: deprecated_member_use
                    value: _vehicleTypes.contains(vehicleType) ? vehicleType : 'MOTORCYCLE',
                    decoration: const InputDecoration(labelText: 'Vehicle Type'),
                    items: _vehicleTypes.map((v) => DropdownMenuItem<String>(value: v, child: Text(v))).toList(),
                    onChanged: (v) => setDlg(() => vehicleType = v ?? vehicleType),
                  ),
                  TextField(controller: plateCtrl, decoration: const InputDecoration(labelText: 'Vehicle Plate / Registration Number')),
                  TextField(controller: addressCtrl, decoration: const InputDecoration(labelText: 'Residential Address')),
                  TextField(controller: emgNameCtrl, decoration: const InputDecoration(labelText: 'Emergency Contact Name')),
                  TextField(controller: emgPhoneCtrl, keyboardType: TextInputType.phone, decoration: const InputDecoration(labelText: 'Emergency Contact Phone')),
                  TextField(controller: ninCtrl, keyboardType: TextInputType.number, maxLength: 11, decoration: const InputDecoration(labelText: 'NIN (11 digits, optional)')),
                  CheckboxListTile(
                    contentPadding: EdgeInsets.zero,
                    value: confirmed,
                    activeColor: _spGreen,
                    onChanged: (v) => setDlg(() => confirmed = v == true),
                    title: const Text('I confirm the account holder consented to be linked as a Delivery Rider for this office.', style: TextStyle(fontSize: 12.5)),
                  ),
                ],
              ),
            ),
          ),
          actions: <Widget>[
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            ElevatedButton(
              style: ElevatedButton.styleFrom(backgroundColor: _spGreen, foregroundColor: Colors.white),
              onPressed: !confirmed
                  ? null
                  : () async {
                      try {
                        final Map<String, dynamic> r = await widget.api.linkExistingAccountAsRider(<String, dynamic>{
                          'phone': phoneCtrl.text.trim(),
                          'email': emailCtrl.text.trim(),
                          'confirmLink': true,
                          'vehicleType': vehicleType,
                          'plateNumber': plateCtrl.text.trim(),
                          'riderAddress': addressCtrl.text.trim(),
                          'riderEmergencyContactName': emgNameCtrl.text.trim(),
                          'riderEmergencyContactPhone': emgPhoneCtrl.text.trim(),
                          if (ninCtrl.text.trim().isNotEmpty) 'nin': ninCtrl.text.trim(),
                        });
                        if (ctx.mounted) Navigator.pop(ctx, true);
                        widget.onMessage('Account linked as Delivery Rider (${r['riderId']}).');
                      } catch (e) {
                        widget.onMessage(e.toString(), error: true);
                      }
                    },
              child: const Text('Link Account'),
            ),
          ],
        ),
      ),
    );
    if (linked == true) await widget.onRefresh();
  }

  Future<void> _openEditRiderDialog(Map<String, dynamic> r) async {
    final Map<String, dynamic> emg = Map<String, dynamic>.from(r['emergencyContact'] as Map? ?? const <String, dynamic>{});
    final TextEditingController nameCtrl = TextEditingController(text: '${r['fullName'] ?? ''}');
    final TextEditingController emailCtrl = TextEditingController(text: '${r['email'] ?? ''}');
    final TextEditingController addressCtrl = TextEditingController(text: '${r['riderAddress'] ?? ''}');
    final TextEditingController plateCtrl = TextEditingController(text: '${r['plateNumber'] ?? ''}');
    final TextEditingController opLocCtrl = TextEditingController(text: '${r['operationalLocation'] ?? ''}');
    final TextEditingController emgNameCtrl = TextEditingController(text: '${emg['name'] ?? ''}');
    final TextEditingController emgPhoneCtrl = TextEditingController(text: '${emg['phone'] ?? ''}');
    String vehicleType = '${r['vehicleType'] ?? 'MOTORCYCLE'}';
    if (!_vehicleTypes.contains(vehicleType)) vehicleType = 'MOTORCYCLE';

    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (BuildContext ctx) => StatefulBuilder(
        builder: (BuildContext ctx, StateSetter setDlg) => AlertDialog(
          title: Text('Edit Rider — ${r['riderId'] ?? ''}'),
          content: SizedBox(
            width: 460,
            child: SingleChildScrollView(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  TextField(controller: nameCtrl, decoration: const InputDecoration(labelText: 'Full Name')),
                  TextField(controller: emailCtrl, decoration: const InputDecoration(labelText: 'Email')),
                  TextField(controller: addressCtrl, decoration: const InputDecoration(labelText: 'Residential Address')),
                  DropdownButtonFormField<String>(
                    // ignore: deprecated_member_use
                    value: vehicleType,
                    decoration: const InputDecoration(labelText: 'Vehicle Type'),
                    items: _vehicleTypes.map((v) => DropdownMenuItem<String>(value: v, child: Text(v))).toList(),
                    onChanged: (v) => setDlg(() => vehicleType = v ?? vehicleType),
                  ),
                  TextField(controller: plateCtrl, decoration: const InputDecoration(labelText: 'Vehicle Plate Number')),
                  TextField(controller: opLocCtrl, decoration: const InputDecoration(labelText: 'Operational Location')),
                  TextField(controller: emgNameCtrl, decoration: const InputDecoration(labelText: 'Emergency Contact Name')),
                  TextField(controller: emgPhoneCtrl, decoration: const InputDecoration(labelText: 'Emergency Contact Phone')),
                ],
              ),
            ),
          ),
          actions: <Widget>[
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            ElevatedButton(
              style: ElevatedButton.styleFrom(backgroundColor: _spGreen, foregroundColor: Colors.white),
              onPressed: () async {
                try {
                  await widget.api.updateRider(r['_id'].toString(), <String, dynamic>{
                    'fullName': nameCtrl.text.trim(),
                    'email': emailCtrl.text.trim(),
                    'riderAddress': addressCtrl.text.trim(),
                    'vehicleType': vehicleType,
                    'plateNumber': plateCtrl.text.trim(),
                    'operationalLocation': opLocCtrl.text.trim(),
                    'riderEmergencyContactName': emgNameCtrl.text.trim(),
                    'riderEmergencyContactPhone': emgPhoneCtrl.text.trim(),
                  });
                  if (ctx.mounted) Navigator.pop(ctx, true);
                  widget.onMessage('Rider profile updated.');
                } catch (e) {
                  widget.onMessage(e.toString(), error: true);
                }
              },
              child: const Text('Save Changes'),
            ),
          ],
        ),
      ),
    );
    if (ok == true) await widget.onRefresh();
  }

  Future<void> _openSubmitDocumentDialog(Map<String, dynamic> r) async {
    String docType = 'NIN_SLIP';
    final TextEditingController labelCtrl = TextEditingController();
    final TextEditingController refCtrl = TextEditingController();
    final bool? ok = await showDialog<bool>(
      context: context,
      builder: (BuildContext ctx) => StatefulBuilder(
        builder: (BuildContext ctx, StateSetter setDlg) => AlertDialog(
          title: Text('Submit Verification Document — ${r['fullName']}'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              DropdownButtonFormField<String>(
                // ignore: deprecated_member_use
                value: docType,
                decoration: const InputDecoration(labelText: 'Document Type'),
                items: _docTypes.map((d) => DropdownMenuItem<String>(value: d, child: Text(d))).toList(),
                onChanged: (v) => setDlg(() => docType = v ?? docType),
              ),
              TextField(controller: labelCtrl, decoration: const InputDecoration(labelText: 'Document Title / Description')),
              TextField(controller: refCtrl, decoration: const InputDecoration(labelText: 'Document Number / Reference')),
            ],
          ),
          actions: <Widget>[
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: const Text('Cancel')),
            ElevatedButton(
              style: ElevatedButton.styleFrom(backgroundColor: _spGreen, foregroundColor: Colors.white),
              onPressed: () async {
                try {
                  await widget.api.submitRiderDocuments(r['_id'].toString(), <String, dynamic>{
                    'docType': docType,
                    'label': labelCtrl.text.trim().isEmpty ? docType : labelCtrl.text.trim(),
                    'reference': refCtrl.text.trim(),
                  });
                  if (ctx.mounted) Navigator.pop(ctx, true);
                  widget.onMessage('Verification document submitted for Head Office review.');
                } catch (e) {
                  widget.onMessage(e.toString(), error: true);
                }
              },
              child: const Text('Submit Document'),
            ),
          ],
        ),
      ),
    );
    if (ok == true) await widget.onRefresh();
  }

  @override
  Widget build(BuildContext context) {
    final List<Map<String, dynamic>> sourceList = _serverSearchResults ?? widget.riders;
    final List<Map<String, dynamic>> filtered = _serverSearchResults != null || _search.isEmpty
        ? sourceList
        : sourceList.where((r) {
            final Map<String, dynamic> profile = Map<String, dynamic>.from(r['riderProfile'] as Map? ?? const <String, dynamic>{});
            final String hay = '${r['fullName']} ${r['name']} ${r['phone']} ${r['email']} ${r['riderId']} ${r['plateNumber']} ${profile['motorcyclePlate']} ${r['operationalLocation']}'.toLowerCase();
            return hay.contains(_search.toLowerCase());
          }).toList();

    return ListView(
      padding: const EdgeInsets.all(14),
      children: <Widget>[
        if (!_hasOffice)
          Container(
            width: double.infinity,
            padding: const EdgeInsets.all(14),
            margin: const EdgeInsets.only(bottom: 12),
            decoration: BoxDecoration(
              color: const Color(0xFFFFF8E1),
              borderRadius: BorderRadius.circular(12),
              border: Border.all(color: Colors.amber.shade600),
            ),
            child: const Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Icon(Icons.warning_amber_rounded, color: Colors.orange),
                SizedBox(width: 10),
                Expanded(
                  child: Text(
                    'No Delivery Office assigned yet. Head Office must assign a Delivery Office to your account before rider creation and management are available.',
                    style: TextStyle(fontWeight: FontWeight.w600, fontSize: 13),
                  ),
                ),
              ],
            ),
          ),
        Wrap(
          spacing: 10,
          runSpacing: 8,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: <Widget>[
            ElevatedButton.icon(
              style: ElevatedButton.styleFrom(
                backgroundColor: _spGreen,
                foregroundColor: Colors.white,
                padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
              ),
              onPressed: _hasOffice ? _openCreateRiderDialog : null,
              icon: const Icon(Icons.add),
              label: const Text('+ Create New Rider'),
            ),
            OutlinedButton.icon(
              onPressed: _hasOffice ? () => _openLinkAccountDialog() : null,
              icon: const Icon(Icons.link),
              label: const Text('Link Existing Account'),
            ),
            SizedBox(
              width: 175,
              child: DropdownButtonFormField<String>(
                // ignore: deprecated_member_use
                value: _customRange != null ? 'custom' : widget.period,
                isDense: true,
                isExpanded: true,
                decoration: const InputDecoration(labelText: 'Performance', border: OutlineInputBorder()),
                items: const <DropdownMenuItem<String>>[
                  DropdownMenuItem(value: 'daily', child: Text('Daily')),
                  DropdownMenuItem(value: 'weekly', child: Text('Weekly')),
                  DropdownMenuItem(value: 'monthly', child: Text('Monthly')),
                  DropdownMenuItem(value: 'yearly', child: Text('Yearly')),
                  DropdownMenuItem(value: 'custom', child: Text('Custom Range...')),
                ],
                onChanged: (v) async {
                  if (v == 'custom') {
                    await _pickCustomRange();
                  } else if (v != null) {
                    setState(() => _customRange = null);
                    widget.onPeriodChanged(v);
                    if (_search.isNotEmpty) {
                      await _runServerSearch();
                    }
                  }
                },
              ),
            ),
            SizedBox(
              width: 280,
              child: TextField(
                controller: _searchCtrl,
                decoration: InputDecoration(
                  isDense: true,
                  prefixIcon: _searching
                      ? const Padding(
                          padding: EdgeInsets.all(10),
                          child: SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2, color: _spGreen)),
                        )
                      : const Icon(Icons.search, size: 18),
                  suffixIcon: _search.isNotEmpty
                      ? IconButton(
                          tooltip: 'Clear search',
                          icon: const Icon(Icons.close, size: 18),
                          onPressed: _clearSearch,
                        )
                      : null,
                  hintText: 'Search name, phone, email, ID, plate...',
                  border: const OutlineInputBorder(),
                ),
                onChanged: _onSearchChanged,
                onSubmitted: (_) => _runServerSearch(),
              ),
            ),
          ],
        ),
        if (_customRange != null)
          Padding(
            padding: const EdgeInsets.only(top: 8),
            child: Wrap(
              spacing: 8,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: <Widget>[
                Chip(
                  label: Text(
                    'Custom: ${_customRange!.start.toIso8601String().substring(0, 10)} to ${_customRange!.end.toIso8601String().substring(0, 10)}',
                    style: const TextStyle(fontSize: 12),
                  ),
                  onDeleted: () {
                    setState(() {
                      _customRange = null;
                      if (_search.isEmpty) _serverSearchResults = null;
                    });
                    if (_search.isNotEmpty) _runServerSearch();
                  },
                ),
              ],
            ),
          ),
        const SizedBox(height: 14),
        if (filtered.isEmpty)
          Card(
            child: Padding(
              padding: const EdgeInsets.all(24),
              child: Column(
                children: <Widget>[
                  Icon(_search.isNotEmpty ? Icons.search_off : Icons.two_wheeler, size: 42, color: _spGreen),
                  const SizedBox(height: 8),
                  Text(
                    _search.isNotEmpty
                        ? 'No riders in your office matched "$_search".'
                        : (_hasOffice
                            ? 'No delivery riders assigned to your office yet. Tap "+ Create New Rider" above to register your first rider.'
                            : 'Head Office must assign a Delivery Office before riders can be registered.'),
                    textAlign: TextAlign.center,
                  ),
                  if (_search.isNotEmpty) ...<Widget>[
                    const SizedBox(height: 10),
                    OutlinedButton.icon(
                      onPressed: _clearSearch,
                      icon: const Icon(Icons.clear, size: 16),
                      label: const Text('Clear Search'),
                    ),
                  ],
                ],
              ),
            ),
          )
        else
          ...filtered.map((Map<String, dynamic> r) {
            final Map<String, dynamic> perf = Map<String, dynamic>.from(r['performance'] as Map? ?? const <String, dynamic>{});
            final Map<String, dynamic> wins = Map<String, dynamic>.from(perf['windows'] as Map? ?? const <String, dynamic>{});
            final Map<String, dynamic> earn = Map<String, dynamic>.from(r['earnings'] as Map? ?? const <String, dynamic>{});
            final Map<String, dynamic> gps = Map<String, dynamic>.from(r['gps'] as Map? ?? const <String, dynamic>{});
            final Map<String, dynamic> profile = Map<String, dynamic>.from(r['riderProfile'] as Map? ?? const <String, dynamic>{});
            final List<dynamic> docs = profile['documents'] as List? ?? const <dynamic>[];
            final bool isActive = '${r['status']}'.toUpperCase() == 'ACTIVE';
            final String verStatus = '${r['riderVerificationStatus'] ?? profile['verificationStatus'] ?? 'PENDING'}'.toUpperCase();
            final String avail = '${r['availabilityStatus'] ?? (r['isAvailable'] == true ? 'ONLINE' : 'OFFLINE')}'.toUpperCase();

            return Card(
              margin: const EdgeInsets.only(bottom: 10),
              child: Padding(
                padding: const EdgeInsets.all(14),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Row(
                      children: <Widget>[
                        CircleAvatar(
                          backgroundColor: isActive ? _spGreen : Colors.grey,
                          child: const Icon(Icons.two_wheeler, color: Colors.white),
                        ),
                        const SizedBox(width: 10),
                        Expanded(
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: <Widget>[
                              Text(
                                '${r['fullName'] ?? ''} (${r['riderId'] ?? ''})',
                                style: const TextStyle(fontWeight: FontWeight.bold, fontSize: 15),
                              ),
                              Text(
                                '${r['phone'] ?? ''}${r['email'] != null && '${r['email']}'.isNotEmpty ? ' • ${r['email']}' : ''}',
                                style: const TextStyle(fontSize: 12.5, color: Colors.black54),
                              ),
                            ],
                          ),
                        ),
                        Wrap(
                          spacing: 6,
                          children: <Widget>[
                            Chip(
                              label: Text(isActive ? 'ACTIVE' : 'SUSPENDED', style: const TextStyle(fontSize: 11, color: Colors.white)),
                              backgroundColor: isActive ? _spGreen : Colors.red.shade700,
                              visualDensity: VisualDensity.compact,
                            ),
                            Chip(
                              label: Text(verStatus, style: const TextStyle(fontSize: 11)),
                              backgroundColor: verStatus == 'VERIFIED' ? const Color(0xFFE6F7EF) : const Color(0xFFFFF8E1),
                              visualDensity: VisualDensity.compact,
                            ),
                            Chip(
                              label: Text(avail, style: const TextStyle(fontSize: 11)),
                              visualDensity: VisualDensity.compact,
                            ),
                          ],
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    Text(
                      'Vehicle: ${r['vehicleType'] ?? 'MOTORCYCLE'} • Plate: ${r['plateNumber'] ?? 'N/A'} • Location: ${r['operationalLocation'] ?? r['state'] ?? '-'}\n'
                      'NIN: ${r['ninMasked'] != null && '${r['ninMasked']}'.isNotEmpty ? r['ninMasked'] : 'Not submitted'} • Docs: ${docs.length} • '
                      'GPS: ${gps['status'] == 'LIVE_CONSENTED' ? 'Live (${gps['latitude']}, ${gps['longitude']})' : 'Location awaits rider GPS consent'}',
                      style: const TextStyle(fontSize: 12.5, height: 1.4),
                    ),
                    const SizedBox(height: 8),
                    Wrap(
                      spacing: 12,
                      runSpacing: 6,
                      children: <Widget>[
                        Text('Completed: ${perf['delivered'] ?? perf['completed'] ?? 0}/${perf['totalAssigned'] ?? 0} (${perf['completionRate'] ?? 0}%)', style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600)),
                        Text('Active: ${perf['inProgress'] ?? 0}', style: const TextStyle(fontSize: 12)),
                        Text('Earned: ${_fmtNaira(earn['totalEarned'])}', style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: _spDarkGreen)),
                        Text('Outstanding: ${_fmtNaira(earn['outstandingBalance'])}', style: const TextStyle(fontSize: 12)),
                      ],
                    ),
                    const SizedBox(height: 4),
                    Text(
                      'D: ${(wins['daily'] as Map?)?['delivered'] ?? 0} • W: ${(wins['weekly'] as Map?)?['delivered'] ?? 0} • M: ${(wins['monthly'] as Map?)?['delivered'] ?? 0} • Y: ${(wins['yearly'] as Map?)?['delivered'] ?? 0} deliveries',
                      style: const TextStyle(fontSize: 11.5, color: Colors.black54),
                    ),
                    const SizedBox(height: 10),
                    Wrap(
                      spacing: 8,
                      runSpacing: 6,
                      children: <Widget>[
                        OutlinedButton.icon(
                          onPressed: () => _openEditRiderDialog(r),
                          icon: const Icon(Icons.edit, size: 16),
                          label: const Text('Edit'),
                        ),
                        OutlinedButton.icon(
                          onPressed: () => _openSubmitDocumentDialog(r),
                          icon: const Icon(Icons.upload_file, size: 16),
                          label: const Text('Submit Docs'),
                        ),
                        OutlinedButton.icon(
                          onPressed: () async {
                            try {
                              final String next = isActive ? 'SUSPENDED' : 'ACTIVE';
                              await widget.api.updateRider(r['_id'].toString(), <String, dynamic>{'status': next});
                              widget.onMessage('Rider status changed to $next.');
                              await widget.onRefresh();
                            } catch (e) {
                              widget.onMessage(e.toString(), error: true);
                            }
                          },
                          icon: Icon(isActive ? Icons.pause_circle_outline : Icons.check_circle_outline, size: 16),
                          label: Text(isActive ? 'Suspend' : 'Activate'),
                        ),
                        TextButton.icon(
                          onPressed: () => _launchContact('tel', '${r['phone'] ?? ''}'),
                          icon: const Icon(Icons.call, size: 16),
                          label: const Text('Call'),
                        ),
                        TextButton.icon(
                          onPressed: () => _launchContact('sms', '${r['phone'] ?? ''}'),
                          icon: const Icon(Icons.sms_outlined, size: 16),
                          label: const Text('SMS'),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            );
          }),
      ],
    );
  }
}
