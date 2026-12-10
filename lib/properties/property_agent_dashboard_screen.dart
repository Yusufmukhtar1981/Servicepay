import 'dart:typed_data';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:image_picker/image_picker.dart';

import 'properties_api.dart';
import 'property_details_screen.dart';

class PropertyAgentDashboardScreen extends StatefulWidget {
  const PropertyAgentDashboardScreen({super.key, this.api});

  final PropertiesApi? api;

  @override
  State<PropertyAgentDashboardScreen> createState() =>
      _PropertyAgentDashboardScreenState();
}

class _PropertyAgentDashboardScreenState
    extends State<PropertyAgentDashboardScreen>
    with SingleTickerProviderStateMixin {
  static const Color _forestDark = Color(0xFF0B3D24);
  static const Color _forestMid = Color(0xFF14532D);
  static const Color _emerald = Color(0xFF16A34A);
  static const Color _surface = Color(0xFFF4F7F5);
  static const Color _ink = Color(0xFF0F172A);
  static const Color _muted = Color(0xFF64748B);

  late final PropertiesApi _api;
  late final TabController _tabController;

  bool _loading = true;
  String? _error;
  bool _registered = false;
  Map<String, dynamic>? _agent;
  Map<String, dynamic> _stats = <String, dynamic>{};
  List<Map<String, dynamic>> _listings = <Map<String, dynamic>>[];
  List<Map<String, dynamic>> _inquiries = <Map<String, dynamic>>[];
  List<Map<String, dynamic>> _payments = <Map<String, dynamic>>[];
  Map<String, dynamic> _pricing = <String, dynamic>{};

  static const List<String> _kycIdTypes = <String>[
    'NIN',
    'CAC',
    'Voter Card',
    "Driver's License",
    'International Passport',
  ];

  // Registration / Profile controllers
  String _accountType = 'AGENT';
  final TextEditingController _fullNameCtrl = TextEditingController();
  final TextEditingController _businessCtrl = TextEditingController();
  final TextEditingController _phoneCtrl = TextEditingController();
  final TextEditingController _whatsappCtrl = TextEditingController();
  final TextEditingController _emailCtrl = TextEditingController();
  final TextEditingController _officeCtrl = TextEditingController();
  String _kycIdType = 'NIN';
  final TextEditingController _kycIdNumberCtrl = TextEditingController();
  String _profilePhotoUrl = '';
  String _kycDocUrl = '';
  bool _uploadingProfilePhoto = false;
  bool _uploadingKycDoc = false;
  bool _savingProfile = false;

  @override
  void initState() {
    super.initState();
    _api = widget.api ?? PropertiesApi();
    _tabController = TabController(length: 4, vsync: this);
    _loadDashboard();
  }

  @override
  void dispose() {
    _tabController.dispose();
    _fullNameCtrl.dispose();
    _businessCtrl.dispose();
    _phoneCtrl.dispose();
    _whatsappCtrl.dispose();
    _emailCtrl.dispose();
    _officeCtrl.dispose();
    _kycIdNumberCtrl.dispose();
    super.dispose();
  }

  Future<void> _loadDashboard() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final Map<String, dynamic> data = await _api.getAgentDashboard();
      if (!mounted) return;
      final Map<String, dynamic>? agent = data['agent'] is Map
          ? Map<String, dynamic>.from(data['agent'] as Map)
          : null;
      setState(() {
        _registered = data['registered'] == true;
        _agent = agent;
        _stats = data['stats'] is Map
            ? Map<String, dynamic>.from(data['stats'] as Map)
            : <String, dynamic>{};
        _listings = _mapList(data['listings']);
        _inquiries = _mapList(data['inquiries']);
        _payments = _mapList(data['payments']);
        _pricing = data['pricing'] is Map
            ? Map<String, dynamic>.from(data['pricing'] as Map)
            : <String, dynamic>{};
        if (agent != null) {
          _accountType = agent['accountType']?.toString() ?? 'AGENT';
          _fullNameCtrl.text = agent['fullName']?.toString() ?? '';
          _businessCtrl.text = agent['businessName']?.toString() ?? '';
          _phoneCtrl.text = agent['phone']?.toString() ?? '';
          _whatsappCtrl.text = agent['whatsappNumber']?.toString() ?? '';
          _emailCtrl.text = agent['email']?.toString() ?? '';
          _officeCtrl.text = agent['officeAddress']?.toString() ?? '';
          final String savedIdType = agent['kycIdType']?.toString() ?? '';
          _kycIdType = _kycIdTypes.contains(savedIdType) ? savedIdType : 'NIN';
          _kycIdNumberCtrl.text = agent['kycIdNumber']?.toString() ?? '';
          _profilePhotoUrl = agent['profilePhotoUrl']?.toString() ?? '';
          _kycDocUrl = agent['kycDocumentUrl']?.toString() ?? '';
        }
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.toString();
        _loading = false;
      });
    }
  }

  List<Map<String, dynamic>> _mapList(dynamic raw) {
    if (raw is! List) return <Map<String, dynamic>>[];
    return raw.whereType<Map>().map((m) => Map<String, dynamic>.from(m)).toList();
  }

  Future<void> _uploadProfileImage(String purpose) async {
    final bool isKyc = purpose == 'kyc';
    if (isKyc ? _uploadingKycDoc : _uploadingProfilePhoto) return;
    try {
      final XFile? picked = await ImagePicker().pickImage(
        source: ImageSource.gallery,
        imageQuality: 85,
      );
      if (picked == null) return;
      final Uint8List bytes = await picked.readAsBytes();
      if (bytes.length > 5 * 1024 * 1024) {
        _snack('Image is too large. Choose a JPEG, PNG, or WEBP photo under 5 MB.', error: true);
        return;
      }
      if (mounted) {
        setState(() {
          if (isKyc) {
            _uploadingKycDoc = true;
          } else {
            _uploadingProfilePhoto = true;
          }
        });
      }
      final String name = picked.name;
      final String mime = name.toLowerCase().endsWith('.png')
          ? 'image/png'
          : name.toLowerCase().endsWith('.webp')
              ? 'image/webp'
              : 'image/jpeg';
      final Map<String, dynamic> res = await _api.uploadImageBytes(
        bytes: bytes,
        filename: name,
        mimeType: mime,
        purpose: purpose,
      );
      final String uploadedUrl = res['url']?.toString().trim() ?? '';
      if (!uploadedUrl.startsWith('https://')) {
        throw const PropertiesApiException(
          'Upload did not return a valid secure image URL. Please try again.',
        );
      }
      if (!mounted) return;
      setState(() {
        if (isKyc) {
          _kycDocUrl = uploadedUrl;
        } else {
          _profilePhotoUrl = uploadedUrl;
        }
      });
      _snack(isKyc ? 'KYC document uploaded successfully.' : 'Profile photo uploaded successfully.');
    } catch (e) {
      if (mounted) _snack(e.toString(), error: true);
    } finally {
      if (mounted) {
        setState(() {
          if (isKyc) {
            _uploadingKycDoc = false;
          } else {
            _uploadingProfilePhoto = false;
          }
        });
      }
    }
  }

  Future<void> _saveAgentProfile() async {
    final String fullName = _fullNameCtrl.text.trim();
    final String phone = _phoneCtrl.text.trim();
    final String email = _emailCtrl.text.trim();
    final String idNumber = _kycIdNumberCtrl.text.trim();

    if (fullName.length < 2) {
      _snack('Enter your full name (at least 2 characters).', error: true);
      return;
    }
    if (phone.length < 7) {
      _snack('Enter a valid public phone number.', error: true);
      return;
    }
    if (email.isNotEmpty && !RegExp(r'^[^\s@]+@[^\s@]+\.[^\s@]+$').hasMatch(email)) {
      _snack('Enter a valid business email address.', error: true);
      return;
    }
    if (idNumber.length < 4) {
      _snack('Enter your $_kycIdType ID number.', error: true);
      return;
    }
    if (!_registered) {
      if (_profilePhotoUrl.isEmpty) {
        _snack('Please upload your profile photo before submitting.', error: true);
        return;
      }
      if (_kycDocUrl.isEmpty) {
        _snack('Please upload your KYC verification document before submitting.', error: true);
        return;
      }
    }

    setState(() => _savingProfile = true);
    try {
      final Map<String, dynamic> saved = await _api.registerOrUpdateAgent(<String, dynamic>{
        'accountType': _accountType,
        'fullName': fullName,
        'businessName': _businessCtrl.text.trim(),
        'phone': phone,
        'whatsappNumber': _whatsappCtrl.text.trim().isEmpty
            ? phone
            : _whatsappCtrl.text.trim(),
        'email': email,
        'officeAddress': _officeCtrl.text.trim(),
        'kycIdType': _kycIdType,
        'kycIdNumber': idNumber,
        if (_profilePhotoUrl.isNotEmpty) 'profilePhotoUrl': _profilePhotoUrl,
        if (_kycDocUrl.isNotEmpty) 'kycDocumentUrl': _kycDocUrl,
      });
      if (!mounted) return;
      final String code = saved['agentCode']?.toString() ?? '';
      final String roleLabel = _accountType == 'OWNER' ? 'Property Owner' : 'Property Agent';
      _snack(
        _registered
            ? '$roleLabel profile updated.'
            : '$roleLabel registered${code.isNotEmpty ? ' ($code)' : ''}! Status: Pending Head Office verification.',
      );
      await _loadDashboard();
    } catch (e) {
      if (mounted) _snack(e.toString(), error: true);
    } finally {
      if (mounted) setState(() => _savingProfile = false);
    }
  }

  Future<void> _openListingEditor({Map<String, dynamic>? existing}) async {
    final bool isEdit = existing != null;
    final TextEditingController titleCtrl =
        TextEditingController(text: existing?['title']?.toString() ?? '');
    final TextEditingController descCtrl =
        TextEditingController(text: existing?['description']?.toString() ?? '');
    final TextEditingController stateCtrl =
        TextEditingController(text: existing?['state']?.toString() ?? '');
    final TextEditingController cityCtrl =
        TextEditingController(text: existing?['city']?.toString() ?? '');
    final TextEditingController lgaCtrl =
        TextEditingController(text: existing?['lga']?.toString() ?? '');
    final TextEditingController hoodCtrl =
        TextEditingController(text: existing?['neighborhood']?.toString() ?? '');
    final TextEditingController addrCtrl =
        TextEditingController(text: existing?['address']?.toString() ?? '');
    final TextEditingController priceCtrl = TextEditingController(
      text: existing?['price'] != null ? existing!['price'].toString() : '',
    );
    final TextEditingController bedsCtrl = TextEditingController(
      text: (existing?['bedrooms'] ?? 0).toString(),
    );
    final TextEditingController bathsCtrl = TextEditingController(
      text: (existing?['bathrooms'] ?? 0).toString(),
    );
    final TextEditingController featuresCtrl = TextEditingController(
      text: (existing?['features'] is List)
          ? (existing!['features'] as List).join(', ')
          : '',
    );

    String category = existing?['category']?.toString() ?? 'RENT_HOUSE';
    String txType = existing?['transactionType']?.toString() ?? 'RENT';
    String paymentTerms = existing?['paymentTerms']?.toString() ?? 'ANNUAL';
    String furnishing = existing?['furnishingStatus']?.toString() ?? 'UNFURNISHED';
    List<Map<String, dynamic>> images = existing?['images'] is List
        ? (existing!['images'] as List)
            .whereType<Map>()
            .map((m) => Map<String, dynamic>.from(m))
            .toList()
        : <Map<String, dynamic>>[];
    String videoUrl = existing?['videoUrl']?.toString() ?? '';
    bool busy = false;

    await showDialog<void>(
      context: context,
      barrierDismissible: false,
      builder: (BuildContext ctx) {
        return StatefulBuilder(
          builder: (BuildContext ctx, StateSetter setLocal) {
            Future<void> addImage() async {
              try {
                final XFile? f = await ImagePicker().pickImage(
                  source: ImageSource.gallery,
                  imageQuality: 85,
                );
                if (f == null) return;
                setLocal(() => busy = true);
                final Uint8List bytes = await f.readAsBytes();
                final String mime = f.name.toLowerCase().endsWith('.png')
                    ? 'image/png'
                    : f.name.toLowerCase().endsWith('.webp')
                        ? 'image/webp'
                        : 'image/jpeg';
                final Map<String, dynamic> up = await _api.uploadImageBytes(
                  bytes: bytes,
                  filename: f.name,
                  mimeType: mime,
                );
                setLocal(() {
                  images.add(up);
                  busy = false;
                });
              } catch (e) {
                setLocal(() => busy = false);
                if (mounted) _snack(e.toString(), error: true);
              }
            }

            Future<void> addVideo() async {
              try {
                final FilePickerResult? picked = await FilePicker.platform.pickFiles(
                  type: FileType.video,
                  withData: true,
                );
                if (picked == null || picked.files.isEmpty) return;
                final PlatformFile pf = picked.files.first;
                if (pf.bytes == null) {
                  _snack('Unable to read selected video bytes.', error: true);
                  return;
                }
                setLocal(() => busy = true);
                final Map<String, dynamic> up = await _api.uploadVideoBytes(
                  bytes: pf.bytes!,
                  filename: pf.name,
                );
                setLocal(() {
                  videoUrl = up['url']?.toString() ?? '';
                  busy = false;
                });
              } catch (e) {
                setLocal(() => busy = false);
                if (mounted) _snack(e.toString(), error: true);
              }
            }

            Future<void> submit({bool draft = false}) async {
              setLocal(() => busy = true);
              try {
                final Map<String, dynamic> payload = <String, dynamic>{
                  'title': titleCtrl.text.trim(),
                  'description': descCtrl.text.trim(),
                  'category': category,
                  'transactionType': txType,
                  'state': stateCtrl.text.trim(),
                  'city': cityCtrl.text.trim(),
                  'lga': lgaCtrl.text.trim(),
                  'neighborhood': hoodCtrl.text.trim(),
                  'address': addrCtrl.text.trim(),
                  'price': double.tryParse(priceCtrl.text.trim()) ?? 0,
                  'paymentTerms': paymentTerms,
                  'bedrooms': int.tryParse(bedsCtrl.text.trim()) ?? 0,
                  'bathrooms': int.tryParse(bathsCtrl.text.trim()) ?? 0,
                  'furnishingStatus': furnishing,
                  'features': featuresCtrl.text
                      .split(',')
                      .map((e) => e.trim())
                      .where((e) => e.isNotEmpty)
                      .toList(),
                  'images': images,
                  'videoUrl': videoUrl,
                  if (draft) 'saveAsDraft': true,
                };
                if (isEdit) {
                  await _api.updateListing(existing['id'].toString(), payload);
                } else {
                  await _api.createListing(payload);
                }
                if (ctx.mounted) Navigator.of(ctx).pop();
                if (mounted) {
                  _snack(
                    isEdit
                        ? 'Property updated.'
                        : draft
                            ? 'Saved as Draft.'
                            : 'Submitted for Head Office approval.',
                  );
                }
                await _loadDashboard();
              } catch (e) {
                setLocal(() => busy = false);
                if (mounted) _snack(e.toString(), error: true);
              }
            }

            return AlertDialog(
              title: Text(isEdit ? 'Edit Property Listing' : 'Add New Property'),
              content: SizedBox(
                width: 560,
                child: SingleChildScrollView(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      TextField(
                        controller: titleCtrl,
                        decoration: const InputDecoration(
                          labelText: 'Property Title *',
                          border: OutlineInputBorder(),
                        ),
                      ),
                      const SizedBox(height: 10),
                      Row(
                        children: [
                          Expanded(
                            child: DropdownButtonFormField<String>(
                              value: category,
                              decoration: const InputDecoration(
                                labelText: 'Category',
                                border: OutlineInputBorder(),
                              ),
                              items: const [
                                DropdownMenuItem(value: 'RENT_HOUSE', child: Text('Rent a House')),
                                DropdownMenuItem(value: 'BUY_HOUSE', child: Text('Buy a House')),
                                DropdownMenuItem(value: 'BUY_LAND', child: Text('Buy Land')),
                                DropdownMenuItem(value: 'COMMERCIAL', child: Text('Commercial')),
                                DropdownMenuItem(value: 'SHORT_LET', child: Text('Short-let')),
                              ],
                              onChanged: (v) {
                                final String next = v ?? 'RENT_HOUSE';
                                setLocal(() {
                                  category = next;
                                  txType = (next == 'BUY_HOUSE' || next == 'BUY_LAND')
                                      ? 'SALE'
                                      : 'RENT';
                                });
                              },
                            ),
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            child: DropdownButtonFormField<String>(
                              value: txType,
                              decoration: const InputDecoration(
                                labelText: 'Rent / Sale',
                                border: OutlineInputBorder(),
                              ),
                              items: const [
                                DropdownMenuItem(value: 'RENT', child: Text('Rent')),
                                DropdownMenuItem(value: 'SALE', child: Text('Sale')),
                              ],
                              onChanged: (v) => setLocal(() => txType = v ?? 'RENT'),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 10),
                      Row(
                        children: [
                          Expanded(
                            child: TextField(
                              controller: priceCtrl,
                              keyboardType: TextInputType.number,
                              decoration: const InputDecoration(
                                labelText: 'Price (₦) *',
                                border: OutlineInputBorder(),
                              ),
                            ),
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            child: DropdownButtonFormField<String>(
                              value: paymentTerms,
                              decoration: const InputDecoration(
                                labelText: 'Payment Terms',
                                border: OutlineInputBorder(),
                              ),
                              items: const [
                                DropdownMenuItem(value: 'ANNUAL', child: Text('Annual')),
                                DropdownMenuItem(value: 'MONTHLY', child: Text('Monthly')),
                                DropdownMenuItem(value: 'DAILY', child: Text('Daily / Short-let')),
                                DropdownMenuItem(value: 'OUTRIGHT', child: Text('Outright Sale')),
                                DropdownMenuItem(value: 'INSTALLMENT', child: Text('Installment')),
                                DropdownMenuItem(value: 'NEGOTIABLE', child: Text('Negotiable')),
                              ],
                              onChanged: (v) => setLocal(() => paymentTerms = v ?? 'ANNUAL'),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 10),
                      Row(
                        children: [
                          Expanded(
                            child: TextField(
                              controller: stateCtrl,
                              decoration: const InputDecoration(
                                labelText: 'State *',
                                border: OutlineInputBorder(),
                              ),
                            ),
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            child: TextField(
                              controller: cityCtrl,
                              decoration: const InputDecoration(
                                labelText: 'City *',
                                border: OutlineInputBorder(),
                              ),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 10),
                      Row(
                        children: [
                          Expanded(
                            child: TextField(
                              controller: lgaCtrl,
                              decoration: const InputDecoration(
                                labelText: 'Local Govt Area (LGA)',
                                border: OutlineInputBorder(),
                              ),
                            ),
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            child: TextField(
                              controller: hoodCtrl,
                              decoration: const InputDecoration(
                                labelText: 'Neighborhood',
                                border: OutlineInputBorder(),
                              ),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 10),
                      TextField(
                        controller: addrCtrl,
                        decoration: const InputDecoration(
                          labelText: 'Street / Estate Address *',
                          border: OutlineInputBorder(),
                        ),
                      ),
                      const SizedBox(height: 10),
                      Row(
                        children: [
                          Expanded(
                            child: TextField(
                              controller: bedsCtrl,
                              keyboardType: TextInputType.number,
                              decoration: const InputDecoration(
                                labelText: 'Bedrooms',
                                border: OutlineInputBorder(),
                              ),
                            ),
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            child: TextField(
                              controller: bathsCtrl,
                              keyboardType: TextInputType.number,
                              decoration: const InputDecoration(
                                labelText: 'Bathrooms',
                                border: OutlineInputBorder(),
                              ),
                            ),
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            child: DropdownButtonFormField<String>(
                              value: furnishing,
                              decoration: const InputDecoration(
                                labelText: 'Furnishing',
                                border: OutlineInputBorder(),
                              ),
                              items: const [
                                DropdownMenuItem(value: 'UNFURNISHED', child: Text('Unfurnished')),
                                DropdownMenuItem(value: 'SEMI_FURNISHED', child: Text('Semi-Furnished')),
                                DropdownMenuItem(value: 'FURNISHED', child: Text('Furnished')),
                                DropdownMenuItem(value: 'NOT_APPLICABLE', child: Text('N/A')),
                              ],
                              onChanged: (v) => setLocal(() => furnishing = v ?? 'UNFURNISHED'),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 10),
                      TextField(
                        controller: featuresCtrl,
                        decoration: const InputDecoration(
                          labelText: 'Features (comma-separated: 24/7 Power, Borehole, Security)',
                          border: OutlineInputBorder(),
                        ),
                      ),
                      const SizedBox(height: 10),
                      TextField(
                        controller: descCtrl,
                        maxLines: 4,
                        decoration: const InputDecoration(
                          labelText: 'Full Property Description *',
                          border: OutlineInputBorder(),
                        ),
                      ),
                      const SizedBox(height: 12),
                      Wrap(
                        spacing: 8,
                        runSpacing: 8,
                        children: [
                          OutlinedButton.icon(
                            onPressed: busy ? null : addImage,
                            icon: const Icon(Icons.add_photo_alternate_outlined, size: 18),
                            label: Text('Upload Photos (${images.length}/10)'),
                          ),
                          OutlinedButton.icon(
                            onPressed: busy ? null : addVideo,
                            icon: const Icon(Icons.videocam_outlined, size: 18),
                            label: Text(videoUrl.isEmpty ? 'Upload Video Tour' : 'Video Added ✓'),
                          ),
                        ],
                      ),
                      if (images.isNotEmpty) ...[
                        const SizedBox(height: 8),
                        Wrap(
                          spacing: 6,
                          runSpacing: 6,
                          children: List<Widget>.generate(images.length, (int idx) {
                            return Chip(
                              label: Text('Photo ${idx + 1}'),
                              onDeleted: () => setLocal(() => images.removeAt(idx)),
                            );
                          }),
                        ),
                      ],
                    ],
                  ),
                ),
              ),
              actions: [
                TextButton(
                  onPressed: busy ? null : () => Navigator.of(ctx).pop(),
                  child: const Text('Cancel'),
                ),
                if (!isEdit)
                  OutlinedButton(
                    onPressed: busy ? null : () => submit(draft: true),
                    child: const Text('Save Draft'),
                  ),
                FilledButton(
                  style: FilledButton.styleFrom(backgroundColor: _forestMid),
                  onPressed: busy ? null : () => submit(draft: false),
                  child: busy
                      ? const SizedBox(
                          width: 16,
                          height: 16,
                          child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                        )
                      : Text(isEdit ? 'Save Changes' : 'Submit for Approval'),
                ),
              ],
            );
          },
        );
      },
    );

    titleCtrl.dispose();
    descCtrl.dispose();
    stateCtrl.dispose();
    cityCtrl.dispose();
    lgaCtrl.dispose();
    hoodCtrl.dispose();
    addrCtrl.dispose();
    priceCtrl.dispose();
    bedsCtrl.dispose();
    bathsCtrl.dispose();
    featuresCtrl.dispose();
  }

  Future<void> _payService({
    required String paymentType,
    required String label,
    required num fee,
    String? propertyId,
  }) async {
    final TextEditingController pinCtrl = TextEditingController();
    bool busy = false;
    final String idempKey =
        'prop-${paymentType.toLowerCase()}-${propertyId ?? 'sub'}-${DateTime.now().millisecondsSinceEpoch}';

    await showDialog<void>(
      context: context,
      builder: (BuildContext ctx) {
        return StatefulBuilder(
          builder: (BuildContext ctx, StateSetter setLocal) {
            return AlertDialog(
              title: Text('Confirm $label'),
              content: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text('Fee: ${formatPropertyNgn(fee)} (debited from your ServicePay Wallet)'),
                  const SizedBox(height: 10),
                  TextField(
                    controller: pinCtrl,
                    obscureText: true,
                    maxLength: 4,
                    keyboardType: TextInputType.number,
                    decoration: const InputDecoration(
                      labelText: '4-Digit Transaction PIN',
                      border: OutlineInputBorder(),
                    ),
                  ),
                ],
              ),
              actions: [
                TextButton(
                  onPressed: busy ? null : () => Navigator.of(ctx).pop(),
                  child: const Text('Cancel'),
                ),
                FilledButton(
                  style: FilledButton.styleFrom(backgroundColor: _forestMid),
                  onPressed: busy
                      ? null
                      : () async {
                          final String pin = pinCtrl.text.trim();
                          if (pin.length != 4) {
                            _snack('Enter your 4-digit Transaction PIN.', error: true);
                            return;
                          }
                          setLocal(() => busy = true);
                          try {
                            await _api.payForListingService(
                              paymentType: paymentType,
                              transactionPin: pin,
                              idempotencyKey: idempKey,
                              propertyId: propertyId,
                            );
                            if (ctx.mounted) Navigator.of(ctx).pop();
                            if (mounted) _snack('$label activated successfully.');
                            await _loadDashboard();
                          } catch (e) {
                            setLocal(() => busy = false);
                            if (mounted) _snack(e.toString(), error: true);
                          }
                        },
                  child: const Text('Authorize & Pay'),
                ),
              ],
            );
          },
        );
      },
    );
    pinCtrl.dispose();
  }

  void _snack(String msg, {bool error = false}) {
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(msg),
        backgroundColor: error ? Colors.red.shade700 : _forestMid,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: _surface,
      appBar: AppBar(
        backgroundColor: _forestDark,
        foregroundColor: Colors.white,
        title: const Text('Agent & Owner Dashboard'),
        actions: [
          if (_registered)
            IconButton(
              tooltip: 'Add new property',
              icon: const Icon(Icons.add_home_work_outlined),
              onPressed: () => _openListingEditor(),
            ),
          IconButton(
            tooltip: 'Refresh',
            icon: const Icon(Icons.refresh_rounded),
            onPressed: _loadDashboard,
          ),
        ],
        bottom: _registered
            ? TabBar(
                controller: _tabController,
                indicatorColor: Colors.white,
                labelColor: Colors.white,
                unselectedLabelColor: Colors.white70,
                isScrollable: true,
                tabs: [
                  Tab(text: 'Listings (${_listings.length})'),
                  Tab(text: 'Inquiries (${_inquiries.length})'),
                  const Tab(text: 'Plans & Payments'),
                  const Tab(text: 'Agent Profile'),
                ],
              )
            : null,
      ),
      body: _loading
          ? const Center(child: CircularProgressIndicator())
          : _error != null
              ? Center(
                  child: Padding(
                    padding: const EdgeInsets.all(24),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Text(_error!, textAlign: TextAlign.center),
                        const SizedBox(height: 12),
                        FilledButton(
                          onPressed: _loadDashboard,
                          child: const Text('Retry'),
                        ),
                      ],
                    ),
                  ),
                )
              : !_registered
                  ? SingleChildScrollView(
                      padding: const EdgeInsets.all(16),
                      child: Center(
                        child: ConstrainedBox(
                          constraints: const BoxConstraints(maxWidth: 640),
                          child: _buildProfileForm(isRegistration: true),
                        ),
                      ),
                    )
                  : TabBarView(
                      controller: _tabController,
                      children: [
                        _buildListingsTab(),
                        _buildInquiriesTab(),
                        _buildPaymentsTab(),
                        SingleChildScrollView(
                          padding: const EdgeInsets.all(16),
                          child: Center(
                            child: ConstrainedBox(
                              constraints: const BoxConstraints(maxWidth: 640),
                              child: _buildProfileForm(isRegistration: false),
                            ),
                          ),
                        ),
                      ],
                    ),
      floatingActionButton: _registered
          ? FloatingActionButton.extended(
              backgroundColor: _forestMid,
              foregroundColor: Colors.white,
              onPressed: () => _openListingEditor(),
              icon: const Icon(Icons.add_rounded),
              label: const Text('Add Property'),
            )
          : null,
    );
  }

  Widget _buildListingsTab() {
    final bool verified = _agent?['verificationBadge'] == true;
    final bool paidEnabled = _pricing['paidListingsEnabled'] == true;
    final num featuredFee = (_pricing['featuredListingFee'] as num?) ?? 0;

    return ListView(
      padding: const EdgeInsets.all(16),
      children: [
        Container(
          padding: const EdgeInsets.all(14),
          decoration: BoxDecoration(
            color: verified ? const Color(0xFFECFDF5) : const Color(0xFFFFFBEB),
            borderRadius: BorderRadius.circular(12),
            border: Border.all(
              color: verified ? const Color(0xFFA7F3D0) : const Color(0xFFFDE68A),
            ),
          ),
          child: Row(
            children: [
              Icon(
                verified ? Icons.verified_rounded : Icons.pending_actions_rounded,
                color: verified ? _emerald : Colors.amber.shade800,
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  verified
                      ? 'Verified Property Agent badge is active on your listings.'
                      : 'Verification status: ${_agent?['kycStatus'] ?? 'PENDING'}. Head Office approval is required for the Verified Agent badge.',
                  style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600),
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: 12),
        Wrap(
          spacing: 10,
          runSpacing: 10,
          children: [
            _kpiChip('Active', '${_stats['activeListings'] ?? 0}'),
            _kpiChip('Pending', '${_stats['pendingListings'] ?? 0}'),
            _kpiChip('Rented', '${_stats['rentedListings'] ?? 0}'),
            _kpiChip('Sold', '${_stats['soldListings'] ?? 0}'),
            _kpiChip('Views', '${_stats['totalViews'] ?? 0}'),
            _kpiChip('Inquiries', '${_stats['totalInquiries'] ?? 0}'),
          ],
        ),
        const SizedBox(height: 16),
        if (_listings.isEmpty)
          const Center(
            child: Padding(
              padding: EdgeInsets.all(32),
              child: Text(
                'You have not added any properties yet. Tap "Add Property" to list a house, land, commercial property, or short-let.',
                textAlign: TextAlign.center,
                style: TextStyle(color: _muted),
              ),
            ),
          )
        else
          ..._listings.map((Map<String, dynamic> p) {
            final String id = p['id'].toString();
            final String status = p['status']?.toString() ?? '';
            return Card(
              margin: const EdgeInsets.only(bottom: 12),
              child: Padding(
                padding: const EdgeInsets.all(14),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Expanded(
                          child: Text(
                            p['title']?.toString() ?? '',
                            style: const TextStyle(
                              fontWeight: FontWeight.w800,
                              fontSize: 15,
                              color: _ink,
                            ),
                          ),
                        ),
                        Chip(
                          label: Text(status, style: const TextStyle(fontSize: 11)),
                          visualDensity: VisualDensity.compact,
                        ),
                      ],
                    ),
                    Text(
                      '${formatPropertyNgn((p['price'] as num?) ?? 0)} • ${p['city']}, ${p['state']} • Views: ${p['viewsCount'] ?? 0}',
                      style: const TextStyle(fontSize: 12, color: _muted),
                    ),
                    if ((p['rejectionReason']?.toString() ?? '').isNotEmpty)
                      Padding(
                        padding: const EdgeInsets.only(top: 6),
                        child: Text(
                          'Rejection reason: ${p['rejectionReason']}',
                          style: TextStyle(fontSize: 12, color: Colors.red.shade700),
                        ),
                      ),
                    const SizedBox(height: 10),
                    Wrap(
                      spacing: 8,
                      runSpacing: 6,
                      children: [
                        OutlinedButton(
                          onPressed: () => Navigator.of(context).push(
                            MaterialPageRoute<void>(
                              builder: (_) => PropertyDetailsScreen(
                                propertyId: id,
                                initialData: p,
                                api: _api,
                              ),
                            ),
                          ),
                          child: const Text('View'),
                        ),
                        OutlinedButton(
                          onPressed: () => _openListingEditor(existing: p),
                          child: const Text('Edit'),
                        ),
                        if (status == 'AVAILABLE' || status == 'APPROVED') ...[
                          OutlinedButton(
                            onPressed: () async {
                              await _api.updateListing(id, {'availabilityStatus': 'RENTED'});
                              _snack('Marked as Rented.');
                              _loadDashboard();
                            },
                            child: const Text('Mark Rented'),
                          ),
                          OutlinedButton(
                            onPressed: () async {
                              await _api.updateListing(id, {'availabilityStatus': 'SOLD'});
                              _snack('Marked as Sold.');
                              _loadDashboard();
                            },
                            child: const Text('Mark Sold'),
                          ),
                        ],
                        if (paidEnabled && featuredFee > 0 && p['isFeatured'] != true)
                          FilledButton(
                            style: FilledButton.styleFrom(backgroundColor: Colors.amber.shade800),
                            onPressed: () => _payService(
                              paymentType: 'FEATURED_LISTING',
                              label: 'Featured Listing',
                              fee: featuredFee,
                              propertyId: id,
                            ),
                            child: Text('Feature (${formatPropertyNgn(featuredFee)})'),
                          ),
                        TextButton(
                          onPressed: () async {
                            try {
                              await _api.deleteListing(id);
                              _snack('Listing deleted.');
                              _loadDashboard();
                            } catch (e) {
                              _snack(e.toString(), error: true);
                            }
                          },
                          child: Text('Delete', style: TextStyle(color: Colors.red.shade700)),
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

  Widget _buildInquiriesTab() {
    if (_inquiries.isEmpty) {
      return const Center(
        child: Text('No customer inquiries yet.', style: TextStyle(color: _muted)),
      );
    }
    return ListView.builder(
      padding: const EdgeInsets.all(16),
      itemCount: _inquiries.length,
      itemBuilder: (_, int idx) {
        final Map<String, dynamic> inq = _inquiries[idx];
        final Map<String, dynamic>? prop = inq['property'] is Map
            ? Map<String, dynamic>.from(inq['property'] as Map)
            : null;
        return Card(
          margin: const EdgeInsets.only(bottom: 10),
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  prop?['title']?.toString() ?? 'Property Inquiry',
                  style: const TextStyle(fontWeight: FontWeight.w800),
                ),
                const SizedBox(height: 4),
                Text(
                  'From: ${inq['senderDisplayName'] ?? 'Customer'}${(inq['senderContactPhone']?.toString() ?? '').isNotEmpty ? ' • ${inq['senderContactPhone']}' : ''}',
                  style: const TextStyle(fontSize: 12, color: _muted),
                ),
                const SizedBox(height: 8),
                Text(inq['message']?.toString() ?? ''),
                if ((inq['agentReply']?.toString() ?? '').isNotEmpty) ...[
                  const SizedBox(height: 8),
                  Text(
                    'Your reply: ${inq['agentReply']}',
                    style: const TextStyle(fontSize: 12, color: _forestMid),
                  ),
                ],
                const SizedBox(height: 8),
                Align(
                  alignment: Alignment.centerRight,
                  child: OutlinedButton(
                    onPressed: () async {
                      final TextEditingController replyCtrl = TextEditingController();
                      final String? text = await showDialog<String>(
                        context: context,
                        builder: (BuildContext ctx) => AlertDialog(
                          title: const Text('Reply to Customer'),
                          content: TextField(
                            controller: replyCtrl,
                            maxLines: 3,
                            decoration: const InputDecoration(
                              hintText: 'Enter your response...',
                              border: OutlineInputBorder(),
                            ),
                          ),
                          actions: [
                            TextButton(
                              onPressed: () => Navigator.of(ctx).pop(),
                              child: const Text('Cancel'),
                            ),
                            FilledButton(
                              onPressed: () => Navigator.of(ctx).pop(replyCtrl.text.trim()),
                              child: const Text('Send Reply'),
                            ),
                          ],
                        ),
                      );
                      replyCtrl.dispose();
                      if (text != null && text.length >= 2) {
                        await _api.replyInquiry(inq['_id'].toString(), text);
                        _snack('Reply sent.');
                        _loadDashboard();
                      }
                    },
                    child: const Text('Reply'),
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }

  Widget _buildPaymentsTab() {
    final bool enabled = _pricing['paidListingsEnabled'] == true;
    final num subFee = (_pricing['premiumSubscriptionFee'] as num?) ?? 0;

    return ListView(
      padding: const EdgeInsets.all(16),
      children: [
        Card(
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text(
                  'Listing & Subscription Plans',
                  style: TextStyle(fontWeight: FontWeight.w800, fontSize: 16),
                ),
                const SizedBox(height: 8),
                Text(
                  enabled
                      ? 'Paid boosts and subscriptions are configured by Head Office and authorized securely with your Transaction PIN.'
                      : 'Paid listings are currently disabled by Head Office. Standard property listings are free.',
                  style: const TextStyle(fontSize: 13, color: _muted),
                ),
                if (enabled) ...[
                  const SizedBox(height: 12),
                  Text('Basic Listing: ${formatPropertyNgn((_pricing['basicListingFee'] as num?) ?? 0)}'),
                  Text('Featured Listing: ${formatPropertyNgn((_pricing['featuredListingFee'] as num?) ?? 0)}'),
                  Text('Promotional Listing: ${formatPropertyNgn((_pricing['promotionalListingFee'] as num?) ?? 0)}'),
                  Text('Premium Agent Plan: ${formatPropertyNgn(subFee)}'),
                  if (subFee > 0) ...[
                    const SizedBox(height: 12),
                    FilledButton(
                      style: FilledButton.styleFrom(backgroundColor: _forestMid),
                      onPressed: () => _payService(
                        paymentType: 'AGENT_SUBSCRIPTION',
                        label: 'Premium Agent Subscription',
                        fee: subFee,
                      ),
                      child: Text('Subscribe (${formatPropertyNgn(subFee)})'),
                    ),
                  ],
                ],
              ],
            ),
          ),
        ),
        const SizedBox(height: 14),
        const Text(
          'Payment History',
          style: TextStyle(fontWeight: FontWeight.w800, fontSize: 15),
        ),
        const SizedBox(height: 8),
        if (_payments.isEmpty)
          const Text('No property payments recorded yet.', style: TextStyle(color: _muted))
        else
          ..._payments.map(
            (Map<String, dynamic> pay) => Card(
              child: ListTile(
                title: Text(pay['paymentType']?.toString().replaceAll('_', ' ') ?? ''),
                subtitle: Text(
                  '${pay['reference'] ?? ''} • ${formatPropertyDate(pay['createdAt']?.toString())}',
                ),
                trailing: Text(
                  formatPropertyNgn((pay['amount'] as num?) ?? 0),
                  style: const TextStyle(fontWeight: FontWeight.w800, color: _forestMid),
                ),
              ),
            ),
          ),
      ],
    );
  }

  Widget _buildProfileForm({required bool isRegistration}) {
    final bool isOwner = _accountType == 'OWNER';
    final String agentCode = _agent?['agentCode']?.toString() ?? '';
    final String kycStatus = _agent?['kycStatus']?.toString() ?? 'PENDING';
    final String rejectionReason = _agent?['rejectionReason']?.toString() ?? '';

    return Card(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              isRegistration
                  ? 'Register as Property Agent or Owner'
                  : (isOwner ? 'Property Owner Profile' : 'Property Agent Profile'),
              style: const TextStyle(
                fontSize: 18,
                fontWeight: FontWeight.w800,
                color: _ink,
              ),
            ),
            if (!isRegistration && agentCode.isNotEmpty) ...[
              const SizedBox(height: 6),
              Wrap(
                spacing: 8,
                runSpacing: 6,
                children: [
                  Chip(
                    label: Text('${isOwner ? 'Owner ID' : 'Agent ID'}: $agentCode'),
                    backgroundColor: const Color(0xFFECFDF5),
                  ),
                  Chip(
                    label: Text('Verification: $kycStatus'),
                    backgroundColor: kycStatus == 'VERIFIED'
                        ? const Color(0xFFDCFCE7)
                        : kycStatus == 'REJECTED'
                            ? const Color(0xFFFEE2E2)
                            : const Color(0xFFFEF3C7),
                  ),
                ],
              ),
            ],
            if (!isRegistration && rejectionReason.isNotEmpty) ...[
              const SizedBox(height: 6),
              Text(
                'Rejection reason: $rejectionReason',
                style: TextStyle(fontSize: 12, color: Colors.red.shade700, fontWeight: FontWeight.w600),
              ),
            ],
            const SizedBox(height: 6),
            Text(
              isOwner
                  ? 'Register as a Property Owner to list and manage your own properties directly on ServicePay Properties.'
                  : 'Register as a Property Agent to list houses, land, commercial spaces, and short-lets. Head Office reviews your KYC before enabling public listings and the Verified Agent badge.',
              style: const TextStyle(fontSize: 13, color: _muted),
            ),
            const SizedBox(height: 14),
            SegmentedButton<String>(
              segments: const [
                ButtonSegment(value: 'AGENT', label: Text('Property Agent')),
                ButtonSegment(value: 'OWNER', label: Text('Property Owner')),
              ],
              selected: <String>{_accountType},
              onSelectionChanged: (s) => setState(() => _accountType = s.first),
            ),
            const SizedBox(height: 12),
            TextField(
              controller: _fullNameCtrl,
              decoration: const InputDecoration(
                labelText: 'Full Name *',
                border: OutlineInputBorder(),
              ),
            ),
            const SizedBox(height: 10),
            TextField(
              controller: _businessCtrl,
              decoration: InputDecoration(
                labelText: isOwner
                    ? 'Business / Agency Name (Optional)'
                    : 'Business / Agency Name',
                border: const OutlineInputBorder(),
              ),
            ),
            const SizedBox(height: 10),
            TextField(
              controller: _phoneCtrl,
              keyboardType: TextInputType.phone,
              decoration: const InputDecoration(
                labelText: 'Public Phone Number *',
                border: OutlineInputBorder(),
              ),
            ),
            const SizedBox(height: 10),
            TextField(
              controller: _whatsappCtrl,
              keyboardType: TextInputType.phone,
              decoration: const InputDecoration(
                labelText: 'WhatsApp Number',
                border: OutlineInputBorder(),
              ),
            ),
            const SizedBox(height: 10),
            TextField(
              controller: _emailCtrl,
              keyboardType: TextInputType.emailAddress,
              decoration: const InputDecoration(
                labelText: 'Business Email',
                border: OutlineInputBorder(),
              ),
            ),
            const SizedBox(height: 10),
            TextField(
              controller: _officeCtrl,
              decoration: const InputDecoration(
                labelText: 'Office Address',
                border: OutlineInputBorder(),
              ),
            ),
            const SizedBox(height: 10),
            DropdownButtonFormField<String>(
              value: _kycIdType,
              decoration: const InputDecoration(
                labelText: 'ID Document Type *',
                border: OutlineInputBorder(),
              ),
              items: _kycIdTypes
                  .map(
                    (String type) => DropdownMenuItem<String>(
                      value: type,
                      child: Text(type),
                    ),
                  )
                  .toList(),
              onChanged: (String? v) {
                if (v != null) setState(() => _kycIdType = v);
              },
            ),
            const SizedBox(height: 10),
            TextField(
              controller: _kycIdNumberCtrl,
              decoration: InputDecoration(
                labelText: '$_kycIdType ID Number *',
                border: const OutlineInputBorder(),
              ),
            ),
            const SizedBox(height: 12),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: [
                OutlinedButton.icon(
                  onPressed: _uploadingProfilePhoto ? null : () => _uploadProfileImage('profile'),
                  icon: _uploadingProfilePhoto
                      ? const SizedBox(
                          width: 16,
                          height: 16,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        )
                      : const Icon(Icons.person_pin_outlined, size: 18),
                  label: Text(
                    _uploadingProfilePhoto
                        ? 'Uploading Photo...'
                        : _profilePhotoUrl.isEmpty
                            ? 'Upload Profile Photo *'
                            : 'Profile Photo Uploaded ✓',
                  ),
                ),
                OutlinedButton.icon(
                  onPressed: _uploadingKycDoc ? null : () => _uploadProfileImage('kyc'),
                  icon: _uploadingKycDoc
                      ? const SizedBox(
                          width: 16,
                          height: 16,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        )
                      : const Icon(Icons.badge_outlined, size: 18),
                  label: Text(
                    _uploadingKycDoc
                        ? 'Uploading KYC...'
                        : _kycDocUrl.isEmpty
                            ? 'Upload KYC Document *'
                            : 'KYC Document Uploaded ✓',
                  ),
                ),
              ],
            ),
            const SizedBox(height: 16),
            FilledButton(
              style: FilledButton.styleFrom(
                backgroundColor: _forestMid,
                padding: const EdgeInsets.symmetric(vertical: 14),
              ),
              onPressed: (_savingProfile || _uploadingProfilePhoto || _uploadingKycDoc)
                  ? null
                  : _saveAgentProfile,
              child: _savingProfile
                  ? const SizedBox(
                      width: 18,
                      height: 18,
                      child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                    )
                  : Text(isRegistration ? 'Complete Registration' : 'Save Profile'),
            ),
          ],
        ),
      ),
    );
  }

  Widget _kpiChip(String label, String val) => Container(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        decoration: BoxDecoration(
          color: Colors.white,
          borderRadius: BorderRadius.circular(10),
          border: Border.all(color: const Color(0xFFE2E8F0)),
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(val, style: const TextStyle(fontWeight: FontWeight.w800, fontSize: 16, color: _forestMid)),
            Text(label, style: const TextStyle(fontSize: 11, color: _muted)),
          ],
        ),
      );
}
