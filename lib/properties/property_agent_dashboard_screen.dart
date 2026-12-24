import '../widgets/secret_visibility.dart';
import 'dart:typed_data';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:image_picker/image_picker.dart';

import 'properties_api.dart';
import 'property_details_screen.dart';
import 'property_theme.dart';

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
  static const Color _forestDark = PropertyColors.forestDark;
  static const Color _forestMid = PropertyColors.forestMid;
  static const Color _emerald = PropertyColors.emerald;
  static const Color _surface = PropertyColors.surface;
  static const Color _ink = PropertyColors.ink;
  static const Color _muted = PropertyColors.muted;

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
  Map<String, dynamic> _subscription = <String, dynamic>{};
  num _walletBalance = 0;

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
        _subscription = data['subscription'] is Map
            ? Map<String, dynamic>.from(data['subscription'] as Map)
            : <String, dynamic>{};
        _walletBalance = (data['walletBalance'] as num?) ?? 0;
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
    final String? successMessage = await showDialog<String>(
      context: context,
      barrierDismissible: false,
      builder: (BuildContext ctx) => _PropertyEditorDialog(
        api: _api,
        existing: existing,
        forestDark: _forestDark,
        forestMid: _forestMid,
        emerald: _emerald,
        surface: _surface,
        ink: _ink,
      ),
    );
    if (successMessage != null && mounted) {
      _snack(successMessage);
      await _loadDashboard();
    }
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
        return Theme(
          data: PropertyTheme.data(ctx),
          child: StatefulBuilder(
            builder: (BuildContext ctx, StateSetter setLocal) {
              return AlertDialog(
                title: Text('Confirm $label'),
                content: SingleChildScrollView(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        'Fee: ${formatPropertyNgn(fee)} (debited from your ServicePay Wallet)',
                        style: const TextStyle(color: _ink, fontWeight: FontWeight.w600),
                      ),
                      const SizedBox(height: 10),
                      SecretVisibility(builder: (hidden, secretToggle) => TextField(
                        controller: pinCtrl,
                        obscureText: hidden,
                        maxLength: 4,
                        keyboardType: TextInputType.number,
                        scrollPadding: const EdgeInsets.only(bottom: 120),
                        style: const TextStyle(color: _ink),
                        decoration: (const InputDecoration(
                          labelText: '4-Digit Transaction PIN',
                        )).copyWith(suffixIcon: secretToggle),
                      )),
                    ],
                  ),
                ),
                actions: [
                  TextButton(
                    onPressed: busy ? null : () => Navigator.of(ctx).pop(),
                    child: const Text('Cancel'),
                  ),
                  FilledButton(
                    style: FilledButton.styleFrom(
                      backgroundColor: _forestMid,
                      foregroundColor: Colors.white,
                    ),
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
          ),
        );
      },
    );
    pinCtrl.dispose();
  }

  void _snack(String msg, {bool error = false}) {
    ScaffoldMessenger.of(context).showSnackBar(
      PropertyTheme.snackBar(msg, error: error),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Theme(
      data: PropertyTheme.data(context),
      child: Scaffold(
        backgroundColor: _surface,
        resizeToAvoidBottomInset: true,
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
                  unselectedLabelColor: PropertyColors.onDarkMuted,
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
                          Text(
                            _error!,
                            textAlign: TextAlign.center,
                            style: const TextStyle(color: _ink, fontSize: 14),
                          ),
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
                        keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
                        padding: const EdgeInsets.fromLTRB(16, 16, 16, 40),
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
                            keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
                            padding: const EdgeInsets.fromLTRB(16, 16, 16, 88),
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
                label: const Text(
                  'Add Property',
                  style: TextStyle(color: Colors.white, fontWeight: FontWeight.w800),
                ),
              )
            : null,
      ),
    );
  }

  Widget _buildListingsTab() {
    final bool verified = _agent?['verificationBadge'] == true;
    final bool paidEnabled = _pricing['paidListingsEnabled'] == true;
    final num basicFee = (_pricing['basicListingFee'] as num?) ?? 500;
    final num featuredFee = (_pricing['featuredListingFee'] as num?) ?? 1000;
    final int featuredDays = (_pricing['featuredListingDurationDays'] as num?)?.toInt() ?? 14;
    final bool isPremiumActive = _subscription['isActive'] == true && _agent?['accountType'] == 'AGENT';

    return ListView(
      padding: const EdgeInsets.fromLTRB(16, 16, 16, 88),
      children: [
        Container(
          padding: const EdgeInsets.all(14),
          decoration: BoxDecoration(
            color: verified ? PropertyColors.successSoft : PropertyColors.warningSoft,
            borderRadius: BorderRadius.circular(12),
            border: Border.all(
              color: verified ? PropertyColors.successBorder : PropertyColors.warningBorder,
            ),
          ),
          child: Row(
            children: [
              Icon(
                verified ? Icons.verified_rounded : Icons.pending_actions_rounded,
                color: verified ? PropertyColors.successText : PropertyColors.warningText,
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  verified
                      ? 'Verified Property Agent badge is active on your listings.'
                      : 'Verification status: ${_agent?['kycStatus'] ?? 'PENDING'}. Head Office approval is required for the Verified Agent badge.',
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w700,
                    color: verified ? PropertyColors.successText : PropertyColors.warningText,
                  ),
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
                style: TextStyle(color: _muted, fontSize: 14),
              ),
            ),
          )
        else
          ..._listings.map((Map<String, dynamic> p) {
            final String id = p['id'].toString();
            final String status = p['status']?.toString() ?? '';
            return Card(
              color: PropertyColors.card,
              margin: const EdgeInsets.only(bottom: 12),
              child: Padding(
                padding: const EdgeInsets.all(14),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Expanded(
                          child: Text(
                            p['title']?.toString() ?? '',
                            style: const TextStyle(
                              fontWeight: FontWeight.w800,
                              fontSize: 15.5,
                              color: _ink,
                            ),
                          ),
                        ),
                        const SizedBox(width: 8),
                        PropertyTheme.statusBadge(status),
                      ],
                    ),
                    const SizedBox(height: 4),
                    Text(
                      formatPropertyNgn((p['price'] as num?) ?? 0),
                      style: const TextStyle(
                        fontSize: 15,
                        fontWeight: FontWeight.w900,
                        color: _forestMid,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      '${p['city']}, ${p['state']} • Views: ${p['viewsCount'] ?? 0}',
                      style: const TextStyle(fontSize: 12.5, color: _muted),
                    ),
                    if ((p['rejectionReason']?.toString() ?? '').isNotEmpty)
                      Container(
                        margin: const EdgeInsets.only(top: 8),
                        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
                        decoration: BoxDecoration(
                          color: PropertyColors.dangerSoft,
                          borderRadius: BorderRadius.circular(8),
                          border: Border.all(color: PropertyColors.dangerBorder),
                        ),
                        child: Text(
                          'Rejection reason: ${p['rejectionReason']}',
                          style: const TextStyle(
                            fontSize: 12.5,
                            color: PropertyColors.danger,
                            fontWeight: FontWeight.w600,
                          ),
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
                              try {
                                await _api.updateListing(id, {'availabilityStatus': 'RENTED'});
                                if (mounted) _snack('Marked as Rented.');
                                await _loadDashboard();
                              } catch (e) {
                                if (mounted) _snack(_formatModalError(e), error: true);
                              }
                            },
                            child: const Text('Mark Rented'),
                          ),
                          OutlinedButton(
                            onPressed: () async {
                              try {
                                await _api.updateListing(id, {'availabilityStatus': 'SOLD'});
                                if (mounted) _snack('Marked as Sold.');
                                await _loadDashboard();
                              } catch (e) {
                                if (mounted) _snack(_formatModalError(e), error: true);
                              }
                            },
                            child: const Text('Mark Sold'),
                          ),
                        ],
                        if (paidEnabled &&
                            basicFee > 0 &&
                            !isPremiumActive &&
                            p['basicListingPaid'] != true &&
                            p['basicFeeWaivedByPremium'] != true)
                          FilledButton(
                            style: FilledButton.styleFrom(
                              backgroundColor: _forestMid,
                              foregroundColor: Colors.white,
                            ),
                            onPressed: () => _payService(
                              paymentType: 'BASIC_LISTING',
                              label: 'Basic Listing (${formatPropertyNgn(basicFee)})',
                              fee: basicFee,
                              propertyId: id,
                            ),
                            child: Text('Pay Basic (${formatPropertyNgn(basicFee)})'),
                          ),
                        if (p['featuredPendingApproval'] == true)
                          PropertyTheme.statusBadge('PENDING_FEATURED')
                        else if (p['isFeatured'] == true)
                          PropertyTheme.statusBadge(
                            'FEATURED UNTIL ${formatPropertyDate(p['featuredUntil']?.toString())}',
                          )
                        else if (paidEnabled && featuredFee > 0)
                          FilledButton(
                            style: FilledButton.styleFrom(
                              backgroundColor: PropertyColors.warningSolid,
                              foregroundColor: Colors.white,
                            ),
                            onPressed: () => _payService(
                              paymentType: 'FEATURED_LISTING',
                              label: 'Featured Listing ($featuredDays days)',
                              fee: featuredFee,
                              propertyId: id,
                            ),
                            child: Text('Feature (${formatPropertyNgn(featuredFee)} • ${featuredDays}d)'),
                          ),
                        TextButton(
                          style: TextButton.styleFrom(foregroundColor: PropertyColors.danger),
                          onPressed: () async {
                            try {
                              await _api.deleteListing(id);
                              _snack('Listing deleted.');
                              _loadDashboard();
                            } catch (e) {
                              _snack(e.toString(), error: true);
                            }
                          },
                          child: const Text(
                            'Delete',
                            style: TextStyle(color: PropertyColors.danger, fontWeight: FontWeight.w700),
                          ),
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
        child: Text('No customer inquiries yet.', style: TextStyle(color: _muted, fontSize: 14)),
      );
    }
    return ListView.builder(
      padding: const EdgeInsets.fromLTRB(16, 16, 16, 88),
      itemCount: _inquiries.length,
      itemBuilder: (_, int idx) {
        final Map<String, dynamic> inq = _inquiries[idx];
        final Map<String, dynamic>? prop = inq['property'] is Map
            ? Map<String, dynamic>.from(inq['property'] as Map)
            : null;
        return Card(
          color: PropertyColors.card,
          margin: const EdgeInsets.only(bottom: 10),
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  prop?['title']?.toString() ?? 'Property Inquiry',
                  style: const TextStyle(
                    fontWeight: FontWeight.w800,
                    fontSize: 15,
                    color: _ink,
                  ),
                ),
                const SizedBox(height: 4),
                Text(
                  'From: ${inq['senderDisplayName'] ?? 'Customer'}${(inq['senderContactPhone']?.toString() ?? '').isNotEmpty ? ' • ${inq['senderContactPhone']}' : ''}',
                  style: const TextStyle(fontSize: 12.5, color: _muted),
                ),
                const SizedBox(height: 8),
                Text(
                  inq['message']?.toString() ?? '',
                  style: const TextStyle(fontSize: 14, color: _ink, height: 1.4),
                ),
                if ((inq['agentReply']?.toString() ?? '').isNotEmpty) ...[
                  const SizedBox(height: 8),
                  Container(
                    width: double.infinity,
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
                    decoration: BoxDecoration(
                      color: PropertyColors.successSoft,
                      borderRadius: BorderRadius.circular(8),
                      border: Border.all(color: PropertyColors.successBorder),
                    ),
                    child: Text(
                      'Your reply: ${inq['agentReply']}',
                      style: const TextStyle(
                        fontSize: 12.5,
                        color: PropertyColors.successText,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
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
                        builder: (BuildContext ctx) => Theme(
                          data: PropertyTheme.data(ctx),
                          child: AlertDialog(
                            title: const Text('Reply to Customer'),
                            content: SingleChildScrollView(
                              child: TextField(
                                controller: replyCtrl,
                                maxLines: 3,
                                minLines: 2,
                                textAlignVertical: TextAlignVertical.top,
                                scrollPadding: const EdgeInsets.only(bottom: 140),
                                style: const TextStyle(color: _ink),
                                decoration: const InputDecoration(
                                  hintText: 'Enter your response...',
                                ),
                              ),
                            ),
                            actions: [
                              TextButton(
                                onPressed: () => Navigator.of(ctx).pop(),
                                child: const Text('Cancel'),
                              ),
                              FilledButton(
                                style: FilledButton.styleFrom(
                                  backgroundColor: _forestMid,
                                  foregroundColor: Colors.white,
                                ),
                                onPressed: () => Navigator.of(ctx).pop(replyCtrl.text.trim()),
                                child: const Text('Send Reply'),
                              ),
                            ],
                          ),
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
    final bool enabled = _pricing['paidListingsEnabled'] != false;
    final num basicFee = (_pricing['basicListingFee'] as num?) ?? 500;
    final num featuredFee = (_pricing['featuredListingFee'] as num?) ?? 1000;
    final int featuredDays = (_pricing['featuredListingDurationDays'] as num?)?.toInt() ?? 14;
    final num subFee = (_pricing['premiumSubscriptionFee'] as num?) ?? 5000;
    final int subDays = (_pricing['premiumSubscriptionDurationDays'] as num?)?.toInt() ?? 30;
    final bool isAgentAccount = (_agent?['accountType']?.toString().toUpperCase() ?? 'AGENT') == 'AGENT';
    final bool isPremiumActive = isAgentAccount && _subscription['isActive'] == true;
    final String subStatus = _subscription['status']?.toString() ?? 'NONE';
    final int remainingDays = (_subscription['remainingDays'] as num?)?.toInt() ?? 0;
    final String? expiresAt = _subscription['expiresAt']?.toString();

    return ListView(
      padding: const EdgeInsets.fromLTRB(16, 16, 16, 88),
      children: [
        // Official ServicePay Wallet balance card
        Container(
          padding: const EdgeInsets.all(14),
          decoration: BoxDecoration(
            color: PropertyColors.forestDark,
            borderRadius: BorderRadius.circular(14),
          ),
          child: Row(
            children: [
              const Icon(Icons.account_balance_wallet_rounded, color: PropertyColors.emerald, size: 28),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Text(
                      'ServicePay Wallet Balance',
                      style: TextStyle(color: Colors.white70, fontSize: 12.5, fontWeight: FontWeight.w600),
                    ),
                    Text(
                      formatPropertyNgn(_walletBalance),
                      style: const TextStyle(color: Colors.white, fontSize: 20, fontWeight: FontWeight.w900),
                    ),
                  ],
                ),
              ),
              IconButton(
                onPressed: _loadDashboard,
                icon: const Icon(Icons.refresh_rounded, color: Colors.white),
                tooltip: 'Refresh balance',
              ),
            ],
          ),
        ),
        const SizedBox(height: 12),
        if (isAgentAccount)
          Card(
            color: PropertyColors.card,
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      const Expanded(
                        child: Text(
                          'Premium Agent Subscription',
                          style: TextStyle(fontWeight: FontWeight.w800, fontSize: 16, color: _ink),
                        ),
                      ),
                      PropertyTheme.statusBadge(
                        subStatus == 'NONE' ? 'INACTIVE' : subStatus,
                      ),
                    ],
                  ),
                  const SizedBox(height: 8),
                  if (isPremiumActive) ...[
                    Text(
                      'Active • $remainingDays day${remainingDays == 1 ? '' : 's'} remaining (Expires ${formatPropertyDate(expiresAt)})',
                      style: const TextStyle(color: PropertyColors.successText, fontWeight: FontWeight.w700, fontSize: 13.5),
                    ),
                    const SizedBox(height: 6),
                    const Text(
                      'Unlimited listings, zero ₦500 Basic Listing fees, Priority search visibility, and Premium Agent badge active. Renewing before expiry adds 30 days to your existing expiry date.',
                      style: TextStyle(color: _muted, fontSize: 13),
                    ),
                  ] else ...[
                    Text(
                      '${formatPropertyNgn(subFee)} for $subDays days — Unlimited property listings, zero Basic Listing fees, Priority search placement, and Premium Agent badge. Manual PIN authorization only (no automatic wallet deductions).',
                      style: const TextStyle(color: _muted, fontSize: 13),
                    ),
                  ],
                  if (enabled && subFee > 0) ...[
                    const SizedBox(height: 12),
                    FilledButton(
                      style: FilledButton.styleFrom(
                        backgroundColor: _forestMid,
                        foregroundColor: Colors.white,
                      ),
                      onPressed: () => _payService(
                        paymentType: 'AGENT_SUBSCRIPTION',
                        label: isPremiumActive
                            ? 'Renew Premium Agent (+$subDays days)'
                            : 'Premium Agent Subscription ($subDays days)',
                        fee: subFee,
                      ),
                      child: Text(
                        isPremiumActive
                            ? 'Renew Premium (${formatPropertyNgn(subFee)} • +${subDays}d)'
                            : 'Subscribe Premium (${formatPropertyNgn(subFee)} • ${subDays}d)',
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ),
        const SizedBox(height: 10),
        Card(
          color: PropertyColors.card,
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text(
                  'Official Listing Plans',
                  style: TextStyle(fontWeight: FontWeight.w800, fontSize: 16, color: _ink),
                ),
                const SizedBox(height: 8),
                Text(
                  '• Basic Listing: ${formatPropertyNgn(basicFee)} per property (one-time; free for active Premium Agents)',
                  style: const TextStyle(color: _ink, fontWeight: FontWeight.w600, fontSize: 13.5),
                ),
                const SizedBox(height: 4),
                Text(
                  '• Featured Listing: ${formatPropertyNgn(featuredFee)} for $featuredDays days (priority placement; $featuredDays-day clock starts upon Admin approval)',
                  style: const TextStyle(color: _ink, fontWeight: FontWeight.w600, fontSize: 13.5),
                ),
                const SizedBox(height: 4),
                Text(
                  isAgentAccount
                      ? '• Premium Agent: ${formatPropertyNgn(subFee)} for $subDays days (unlimited listings + priority search + Premium badge)'
                      : '• Note: Premium Agent Subscription is for Agent accounts. Property Owners can use Basic Listing and Featured Listing.',
                  style: const TextStyle(color: _muted, fontSize: 13),
                ),
              ],
            ),
          ),
        ),
        const SizedBox(height: 14),
        const Text(
          'Payment History',
          style: TextStyle(fontWeight: FontWeight.w800, fontSize: 15.5, color: _ink),
        ),
        const SizedBox(height: 8),
        if (_payments.isEmpty)
          const Text(
            'No property payments recorded yet.',
            style: TextStyle(color: _muted, fontSize: 13.5),
          )
        else
          ..._payments.map(
            (Map<String, dynamic> pay) {
              final String subSt = pay['subscriptionStatus']?.toString() ?? '';
              final String exp = pay['expiresAt']?.toString() ?? '';
              return Card(
                color: PropertyColors.card,
                margin: const EdgeInsets.only(bottom: 8),
                child: ListTile(
                  title: Text(
                    pay['paymentType']?.toString().replaceAll('_', ' ') ?? '',
                    style: const TextStyle(color: _ink, fontWeight: FontWeight.w700),
                  ),
                  subtitle: Text(
                    '${pay['reference'] ?? ''} • ${formatPropertyDate(pay['createdAt']?.toString())}'
                    '${subSt.isNotEmpty ? ' • ${subSt.replaceAll('_', ' ')}' : ''}'
                    '${exp.isNotEmpty ? ' • Exp ${formatPropertyDate(exp)}' : ''}',
                    style: const TextStyle(color: _muted, fontSize: 12.5),
                  ),
                  trailing: Text(
                    formatPropertyNgn((pay['amount'] as num?) ?? 0),
                    style: const TextStyle(
                      fontWeight: FontWeight.w800,
                      fontSize: 14.5,
                      color: _forestMid,
                    ),
                  ),
                ),
              );
            },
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
      color: PropertyColors.card,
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
              const SizedBox(height: 8),
              Wrap(
                spacing: 8,
                runSpacing: 6,
                children: [
                  Container(
                    padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
                    decoration: BoxDecoration(
                      color: PropertyColors.successSoft,
                      borderRadius: BorderRadius.circular(20),
                      border: Border.all(color: PropertyColors.successBorder),
                    ),
                    child: Text(
                      '${isOwner ? 'Owner ID' : 'Agent ID'}: $agentCode',
                      style: const TextStyle(
                        color: PropertyColors.successText,
                        fontSize: 12,
                        fontWeight: FontWeight.w800,
                      ),
                    ),
                  ),
                  PropertyTheme.statusBadge(kycStatus),
                ],
              ),
            ],
            if (!isRegistration && rejectionReason.isNotEmpty) ...[
              const SizedBox(height: 8),
              Text(
                'Rejection reason: $rejectionReason',
                style: const TextStyle(
                  fontSize: 12.5,
                  color: PropertyColors.danger,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ],
            const SizedBox(height: 8),
            Text(
              isOwner
                  ? 'Register as a Property Owner to list and manage your own properties directly on ServicePay Properties.'
                  : 'Register as a Property Agent to list houses, land, commercial spaces, and short-lets. Head Office reviews your KYC before enabling public listings and the Verified Agent badge.',
              style: const TextStyle(fontSize: 13.5, color: _muted),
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
              scrollPadding: const EdgeInsets.only(bottom: 120),
              style: const TextStyle(color: _ink),
              decoration: const InputDecoration(
                labelText: 'Full Name *',
              ),
            ),
            const SizedBox(height: 10),
            TextField(
              controller: _businessCtrl,
              scrollPadding: const EdgeInsets.only(bottom: 120),
              style: const TextStyle(color: _ink),
              decoration: InputDecoration(
                labelText: isOwner
                    ? 'Business / Agency Name (Optional)'
                    : 'Business / Agency Name',
              ),
            ),
            const SizedBox(height: 10),
            TextField(
              controller: _phoneCtrl,
              keyboardType: TextInputType.phone,
              scrollPadding: const EdgeInsets.only(bottom: 120),
              style: const TextStyle(color: _ink),
              decoration: const InputDecoration(
                labelText: 'Public Phone Number *',
              ),
            ),
            const SizedBox(height: 10),
            TextField(
              controller: _whatsappCtrl,
              keyboardType: TextInputType.phone,
              scrollPadding: const EdgeInsets.only(bottom: 120),
              style: const TextStyle(color: _ink),
              decoration: const InputDecoration(
                labelText: 'WhatsApp Number',
              ),
            ),
            const SizedBox(height: 10),
            TextField(
              controller: _emailCtrl,
              keyboardType: TextInputType.emailAddress,
              scrollPadding: const EdgeInsets.only(bottom: 120),
              style: const TextStyle(color: _ink),
              decoration: const InputDecoration(
                labelText: 'Business Email',
              ),
            ),
            const SizedBox(height: 10),
            TextField(
              controller: _officeCtrl,
              scrollPadding: const EdgeInsets.only(bottom: 120),
              style: const TextStyle(color: _ink),
              decoration: const InputDecoration(
                labelText: 'Office Address',
              ),
            ),
            const SizedBox(height: 10),
            DropdownButtonFormField<String>(
              value: _kycIdType,
              dropdownColor: PropertyColors.card,
              style: const TextStyle(color: _ink, fontSize: 14.5),
              decoration: const InputDecoration(
                labelText: 'ID Document Type *',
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
              scrollPadding: const EdgeInsets.only(bottom: 120),
              style: const TextStyle(color: _ink),
              decoration: InputDecoration(
                labelText: '$_kycIdType ID Number *',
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
                foregroundColor: Colors.white,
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

  String _formatModalError(Object e) {
    if (e is PropertiesApiException) {
      return e.detailedMessage;
    }
    return e.toString();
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

class _PropertyEditorDialog extends StatefulWidget {
  const _PropertyEditorDialog({
    required this.api,
    required this.forestDark,
    required this.forestMid,
    required this.emerald,
    required this.surface,
    required this.ink,
    this.existing,
  });

  final PropertiesApi api;
  final Map<String, dynamic>? existing;
  final Color forestDark;
  final Color forestMid;
  final Color emerald;
  final Color surface;
  final Color ink;

  @override
  State<_PropertyEditorDialog> createState() => _PropertyEditorDialogState();
}

class _PropertyEditorDialogState extends State<_PropertyEditorDialog> {
  static const EdgeInsets _fieldScrollPadding =
      EdgeInsets.fromLTRB(16, 24, 16, 150);

  late final ScrollController _scrollCtrl;
  late final TextEditingController _titleCtrl;
  late final TextEditingController _descCtrl;
  late final TextEditingController _stateCtrl;
  late final TextEditingController _cityCtrl;
  late final TextEditingController _lgaCtrl;
  late final TextEditingController _hoodCtrl;
  late final TextEditingController _addrCtrl;
  late final TextEditingController _priceCtrl;
  late final TextEditingController _bedsCtrl;
  late final TextEditingController _bathsCtrl;
  late final TextEditingController _featuresCtrl;

  final FocusNode _titleFocus = FocusNode();
  final FocusNode _priceFocus = FocusNode();
  final FocusNode _stateFocus = FocusNode();
  final FocusNode _cityFocus = FocusNode();
  final FocusNode _lgaFocus = FocusNode();
  final FocusNode _hoodFocus = FocusNode();
  final FocusNode _addrFocus = FocusNode();
  final FocusNode _bedsFocus = FocusNode();
  final FocusNode _bathsFocus = FocusNode();
  final FocusNode _featuresFocus = FocusNode();
  final FocusNode _descFocus = FocusNode();

  final GlobalKey _titleKey = GlobalKey();
  final GlobalKey _priceKey = GlobalKey();
  final GlobalKey _stateKey = GlobalKey();
  final GlobalKey _cityKey = GlobalKey();
  final GlobalKey _lgaKey = GlobalKey();
  final GlobalKey _hoodKey = GlobalKey();
  final GlobalKey _addrKey = GlobalKey();
  final GlobalKey _bedsKey = GlobalKey();
  final GlobalKey _bathsKey = GlobalKey();
  final GlobalKey _featuresKey = GlobalKey();
  final GlobalKey _descKey = GlobalKey();

  late String _category;
  late String _txType;
  late String _paymentTerms;
  late String _furnishing;
  late List<Map<String, dynamic>> _images;
  late String _videoUrl;
  late String _videoPublicId;

  bool _busy = false;
  bool _uploadingPhoto = false;
  bool _uploadingVideo = false;
  String? _formError;
  int _lastDescLineCount = 1;

  bool get _isEdit => widget.existing != null;
  bool get _canResubmitForApproval {
    final String status =
        widget.existing?['status']?.toString().toUpperCase() ?? '';
    return _isEdit && (status == 'DRAFT' || status == 'REJECTED');
  }

  void _attachAutoScroll(FocusNode node, GlobalKey key, {double alignment = 0.22}) {
    node.addListener(() {
      if (node.hasFocus) {
        _ensureFieldVisible(key, alignment: alignment);
      }
    });
  }

  void _ensureFieldVisible(GlobalKey key, {double alignment = 0.22}) {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      final BuildContext? targetCtx = key.currentContext;
      if (targetCtx == null) return;
      Scrollable.ensureVisible(
        targetCtx,
        alignment: alignment,
        duration: const Duration(milliseconds: 220),
        curve: Curves.easeOut,
      );
    });
  }

  void _handleDescriptionChanged() {
    if (!_descFocus.hasFocus) return;
    final int lineCount = '\n'.allMatches(_descCtrl.text).length + 1;
    if (lineCount != _lastDescLineCount) {
      _lastDescLineCount = lineCount;
      _ensureFieldVisible(_descKey, alignment: 0.15);
    }
  }

  @override
  void initState() {
    super.initState();
    final Map<String, dynamic>? e = widget.existing;
    _scrollCtrl = ScrollController();
    _titleCtrl = TextEditingController(text: e?['title']?.toString() ?? '');
    _descCtrl = TextEditingController(text: e?['description']?.toString() ?? '');
    _stateCtrl = TextEditingController(text: e?['state']?.toString() ?? '');
    _cityCtrl = TextEditingController(text: e?['city']?.toString() ?? '');
    _lgaCtrl = TextEditingController(text: e?['lga']?.toString() ?? '');
    _hoodCtrl = TextEditingController(text: e?['neighborhood']?.toString() ?? '');
    _addrCtrl = TextEditingController(text: e?['address']?.toString() ?? '');
    final num? existingPrice = e?['price'] is num
        ? e!['price'] as num
        : double.tryParse(e?['price']?.toString() ?? '');
    _priceCtrl = TextEditingController(
      text: existingPrice != null && existingPrice > 0
          ? (existingPrice == existingPrice.roundToDouble()
              ? existingPrice.round().toString()
              : existingPrice.toString())
          : '',
    );
    _bedsCtrl = TextEditingController(text: (e?['bedrooms'] ?? 0).toString());
    _bathsCtrl = TextEditingController(text: (e?['bathrooms'] ?? 0).toString());
    _featuresCtrl = TextEditingController(
      text: (e?['features'] is List) ? (e!['features'] as List).join(', ') : '',
    );
    _category = e?['category']?.toString() ?? 'RENT_HOUSE';
    _txType = e?['transactionType']?.toString() ?? 'RENT';
    _paymentTerms = e?['paymentTerms']?.toString() ?? 'ANNUAL';
    _furnishing = e?['furnishingStatus']?.toString() ?? 'UNFURNISHED';
    _images = e?['images'] is List
        ? (e!['images'] as List)
            .whereType<Map>()
            .map((m) => Map<String, dynamic>.from(m))
            .toList()
        : <Map<String, dynamic>>[];
    _videoUrl = e?['videoUrl']?.toString() ?? '';
    _videoPublicId = e?['videoPublicId']?.toString() ?? '';
    _lastDescLineCount = '\n'.allMatches(_descCtrl.text).length + 1;

    _attachAutoScroll(_titleFocus, _titleKey);
    _attachAutoScroll(_priceFocus, _priceKey);
    _attachAutoScroll(_stateFocus, _stateKey);
    _attachAutoScroll(_cityFocus, _cityKey);
    _attachAutoScroll(_lgaFocus, _lgaKey);
    _attachAutoScroll(_hoodFocus, _hoodKey);
    _attachAutoScroll(_addrFocus, _addrKey);
    _attachAutoScroll(_bedsFocus, _bedsKey);
    _attachAutoScroll(_bathsFocus, _bathsKey);
    _attachAutoScroll(_featuresFocus, _featuresKey);
    _attachAutoScroll(_descFocus, _descKey, alignment: 0.12);
    _descCtrl.addListener(_handleDescriptionChanged);
  }

  @override
  void dispose() {
    _descCtrl.removeListener(_handleDescriptionChanged);
    _titleFocus.dispose();
    _priceFocus.dispose();
    _stateFocus.dispose();
    _cityFocus.dispose();
    _lgaFocus.dispose();
    _hoodFocus.dispose();
    _addrFocus.dispose();
    _bedsFocus.dispose();
    _bathsFocus.dispose();
    _featuresFocus.dispose();
    _descFocus.dispose();
    _scrollCtrl.dispose();
    _titleCtrl.dispose();
    _descCtrl.dispose();
    _stateCtrl.dispose();
    _cityCtrl.dispose();
    _lgaCtrl.dispose();
    _hoodCtrl.dispose();
    _addrCtrl.dispose();
    _priceCtrl.dispose();
    _bedsCtrl.dispose();
    _bathsCtrl.dispose();
    _featuresCtrl.dispose();
    super.dispose();
  }

  double? _parsePriceInput(String raw) {
    final String cleaned = raw
        .replaceAll(RegExp(r'[₦,\s]'), '')
        .replaceFirst(RegExp(r'^NGN', caseSensitive: false), '')
        .trim();
    if (cleaned.isEmpty) return null;
    return double.tryParse(cleaned);
  }

  String _formatError(Object e) {
    if (e is PropertiesApiException) return e.detailedMessage;
    return e.toString();
  }

  void _scrollToTop() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && _scrollCtrl.hasClients) {
        _scrollCtrl.animateTo(
          0,
          duration: const Duration(milliseconds: 220),
          curve: Curves.easeOut,
        );
      }
    });
  }

  Future<void> _showErrorDialog({
    required String title,
    required String message,
  }) async {
    if (!mounted) return;
    await showDialog<void>(
      context: context,
      builder: (BuildContext errCtx) => Theme(
        data: PropertyTheme.data(errCtx),
        child: AlertDialog(
          title: Row(
            children: [
              const Icon(Icons.error_outline_rounded, color: PropertyColors.danger),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  title,
                  style: const TextStyle(
                    color: PropertyColors.danger,
                    fontWeight: FontWeight.w800,
                    fontSize: 16,
                  ),
                ),
              ),
            ],
          ),
          content: SingleChildScrollView(
            child: SelectableText(
              message,
              style: TextStyle(fontSize: 13.5, color: widget.ink, height: 1.4),
            ),
          ),
          actions: [
            FilledButton(
              style: FilledButton.styleFrom(
                backgroundColor: widget.forestMid,
                foregroundColor: Colors.white,
              ),
              onPressed: () => Navigator.of(errCtx).pop(),
              child: const Text('OK'),
            ),
          ],
        ),
      ),
    );
  }

  void _showInlineError(
    String message, {
    bool alsoDialog = false,
    String dialogTitle = 'Property Submission Error',
  }) {
    debugPrint('[PropertyForm] Error: $message');
    if (!mounted) return;
    setState(() => _formError = message);
    _scrollToTop();
    if (alsoDialog) {
      _showErrorDialog(title: dialogTitle, message: message);
    }
  }

  Future<void> _addImage() async {
    if (_images.length >= 10) {
      _showInlineError(
        'Maximum of 10 property photos reached. Remove an existing photo to add another.',
        alsoDialog: true,
        dialogTitle: 'Photo Limit Reached',
      );
      return;
    }
    try {
      final XFile? f = await ImagePicker().pickImage(
        source: ImageSource.gallery,
        imageQuality: 85,
      );
      if (f == null) return;
      final Uint8List bytes = await f.readAsBytes();
      if (bytes.isEmpty) {
        _showInlineError(
          'Selected photo is empty. Please choose a valid JPEG, PNG, or WEBP image.',
          alsoDialog: true,
          dialogTitle: 'Invalid Photo',
        );
        return;
      }
      if (bytes.length > 5 * 1024 * 1024) {
        _showInlineError(
          'Photo "${f.name}" is larger than 5 MB. Please choose a smaller JPEG, PNG, or WEBP photo.',
          alsoDialog: true,
          dialogTitle: 'Photo Too Large',
        );
        return;
      }
      if (!mounted) return;
      setState(() {
        _uploadingPhoto = true;
        _formError = null;
      });
      final String lower = f.name.toLowerCase();
      final String mime = lower.endsWith('.png')
          ? 'image/png'
          : lower.endsWith('.webp')
              ? 'image/webp'
              : 'image/jpeg';
      final Map<String, dynamic> up = await widget.api.uploadImageBytes(
        bytes: bytes,
        filename: f.name,
        mimeType: mime,
      );
      final String url = up['url']?.toString().trim() ?? '';
      if (!url.startsWith('https://')) {
        throw const PropertiesApiException(
          'Image upload did not return a valid HTTPS URL. Please try again.',
          code: 'INVALID_UPLOAD_RESPONSE',
        );
      }
      if (!mounted) return;
      setState(() {
        _images.add(up);
        _uploadingPhoto = false;
      });
    } catch (e) {
      if (mounted) setState(() => _uploadingPhoto = false);
      _showInlineError(
        _formatError(e),
        alsoDialog: true,
        dialogTitle: 'Photo Upload Failed',
      );
    }
  }

  Future<void> _addVideo() async {
    try {
      final FilePickerResult? picked = await FilePicker.platform.pickFiles(
        type: FileType.video,
        withData: true,
      );
      if (picked == null || picked.files.isEmpty) return;
      final PlatformFile pf = picked.files.first;
      if (pf.bytes == null || pf.bytes!.isEmpty) {
        _showInlineError(
          'Unable to read selected video bytes. Please choose an MP4, MOV, or WEBM video under 30 MB.',
          alsoDialog: true,
          dialogTitle: 'Invalid Video',
        );
        return;
      }
      if (pf.bytes!.length > 30 * 1024 * 1024) {
        _showInlineError(
          'Video tour exceeds the 30 MB maximum size.',
          alsoDialog: true,
          dialogTitle: 'Video Too Large',
        );
        return;
      }
      if (!mounted) return;
      setState(() {
        _uploadingVideo = true;
        _formError = null;
      });
      final Map<String, dynamic> up = await widget.api.uploadVideoBytes(
        bytes: pf.bytes!,
        filename: pf.name,
      );
      if (!mounted) return;
      setState(() {
        _videoUrl = up['url']?.toString() ?? '';
        _videoPublicId = up['publicId']?.toString() ?? '';
        _uploadingVideo = false;
      });
    } catch (e) {
      if (mounted) setState(() => _uploadingVideo = false);
      _showInlineError(
        _formatError(e),
        alsoDialog: true,
        dialogTitle: 'Video Upload Failed',
      );
    }
  }

  List<String> _validateClientFields() {
    final List<String> errors = <String>[];
    if (_titleCtrl.text.trim().length < 5) {
      errors.add('Property Title must be at least 5 characters.');
    }
    final double? parsedPrice = _parsePriceInput(_priceCtrl.text);
    if (parsedPrice == null || parsedPrice <= 0) {
      errors.add('Enter a valid Price greater than 0 (e.g. 1,500,000).');
    }
    if (_stateCtrl.text.trim().isEmpty) {
      errors.add('State is required.');
    }
    if (_cityCtrl.text.trim().isEmpty) {
      errors.add('City is required.');
    }
    if (_addrCtrl.text.trim().length < 4) {
      errors.add('Street / Estate Address must be at least 4 characters.');
    }
    if (_descCtrl.text.trim().length < 15) {
      errors.add('Full Property Description must be at least 15 characters.');
    }
    final int? beds = int.tryParse(_bedsCtrl.text.trim());
    if (_bedsCtrl.text.trim().isNotEmpty && (beds == null || beds < 0 || beds > 50)) {
      errors.add('Bedrooms must be a whole number between 0 and 50.');
    }
    final int? baths = int.tryParse(_bathsCtrl.text.trim());
    if (_bathsCtrl.text.trim().isNotEmpty && (baths == null || baths < 0 || baths > 50)) {
      errors.add('Bathrooms must be a whole number between 0 and 50.');
    }
    if (_images.length > 10) {
      errors.add('A property can have at most 10 photos.');
    }
    return errors;
  }

  Future<void> _submit({
    bool draft = false,
    bool resubmitForApproval = false,
  }) async {
    final List<String> clientErrors = _validateClientFields();
    if (clientErrors.isNotEmpty) {
      _showInlineError(
        'Please fix the following before continuing:\n\n• ${clientErrors.join('\n• ')}',
      );
      return;
    }
    final double parsedPrice = _parsePriceInput(_priceCtrl.text)!;
    setState(() {
      _busy = true;
      _formError = null;
    });
    try {
      final Map<String, dynamic> payload = <String, dynamic>{
        'title': _titleCtrl.text.trim(),
        'description': _descCtrl.text.trim(),
        'category': _category,
        'transactionType': _txType,
        'state': _stateCtrl.text.trim(),
        'city': _cityCtrl.text.trim(),
        'lga': _lgaCtrl.text.trim(),
        'neighborhood': _hoodCtrl.text.trim(),
        'address': _addrCtrl.text.trim(),
        'price': parsedPrice,
        'paymentTerms': _paymentTerms,
        'bedrooms': int.tryParse(_bedsCtrl.text.trim()) ?? 0,
        'bathrooms': int.tryParse(_bathsCtrl.text.trim()) ?? 0,
        'furnishingStatus': _furnishing,
        'features': _featuresCtrl.text
            .split(',')
            .map((e) => e.trim())
            .where((e) => e.isNotEmpty)
            .toList(),
        'images': _images,
        'videoUrl': _videoUrl,
        if (_videoPublicId.isNotEmpty) 'videoPublicId': _videoPublicId,
        if (draft) 'saveAsDraft': true,
        if (resubmitForApproval) 'submitForApproval': true,
      };
      if (_isEdit) {
        await widget.api.updateListing(widget.existing!['id'].toString(), payload);
      } else {
        await widget.api.createListing(payload);
      }
      if (!mounted) return;
      final String msg = resubmitForApproval
          ? 'Submitted for Head Office approval.'
          : _isEdit
              ? 'Property updated.'
              : draft
                  ? 'Saved as Draft.'
                  : 'Submitted for Head Office approval.';
      Navigator.of(context).pop(msg);
    } catch (e) {
      if (mounted) setState(() => _busy = false);
      _showInlineError(
        _formatError(e),
        alsoDialog: true,
        dialogTitle: _isEdit
            ? 'Could Not Update Property'
            : draft
                ? 'Could Not Save Draft'
                : 'Property Submission Failed',
      );
    }
  }

  Widget _responsivePair(bool wide, Widget left, Widget right) {
    if (!wide) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          left,
          const SizedBox(height: 10),
          right,
        ],
      );
    }
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Expanded(child: left),
        const SizedBox(width: 10),
        Expanded(child: right),
      ],
    );
  }

  Widget _buildHeader(bool anyBusy) {
    return Container(
      color: widget.forestDark,
      padding: const EdgeInsets.fromLTRB(16, 12, 8, 12),
      child: Row(
        children: [
          const Icon(
            Icons.home_work_outlined,
            color: Colors.white,
            size: 20,
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Text(
              _isEdit ? 'Edit Property Listing' : 'Add New Property',
              style: const TextStyle(
                color: Colors.white,
                fontSize: 16.5,
                fontWeight: FontWeight.w800,
              ),
            ),
          ),
          IconButton(
            tooltip: 'Close',
            onPressed: anyBusy ? null : () => Navigator.of(context).pop(),
            icon: const Icon(Icons.close_rounded, color: Colors.white),
          ),
        ],
      ),
    );
  }

  Widget _buildActionBar(bool anyBusy) {
    return Container(
      decoration: BoxDecoration(
        color: widget.surface,
        border: const Border(top: BorderSide(color: PropertyColors.borderSubtle)),
      ),
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
      child: Wrap(
        alignment: WrapAlignment.end,
        spacing: 8,
        runSpacing: 8,
        children: [
          TextButton(
            style: TextButton.styleFrom(foregroundColor: widget.forestDark),
            onPressed: anyBusy ? null : () => Navigator.of(context).pop(),
            child: const Text('Cancel'),
          ),
          if (!_isEdit)
            OutlinedButton(
              style: OutlinedButton.styleFrom(
                foregroundColor: widget.forestMid,
                side: BorderSide(color: widget.forestMid),
              ),
              onPressed: anyBusy ? null : () => _submit(draft: true),
              child: const Text('Save Draft'),
            ),
          if (_canResubmitForApproval)
            OutlinedButton(
              style: OutlinedButton.styleFrom(
                foregroundColor: widget.forestMid,
                side: BorderSide(color: widget.forestMid),
              ),
              onPressed: anyBusy ? null : () => _submit(),
              child: const Text('Save Changes'),
            ),
          FilledButton(
            style: FilledButton.styleFrom(
              backgroundColor: PropertyColors.emeraldBright,
              foregroundColor: Colors.white,
            ),
            onPressed: anyBusy
                ? null
                : () => _submit(
                      draft: false,
                      resubmitForApproval: _canResubmitForApproval,
                    ),
            child: _busy
                ? const SizedBox(
                    width: 16,
                    height: 16,
                    child: CircularProgressIndicator(
                      strokeWidth: 2,
                      color: Colors.white,
                    ),
                  )
                : Text(
                    (!_isEdit || _canResubmitForApproval)
                        ? 'Submit for Approval'
                        : 'Save Changes',
                  ),
          ),
        ],
      ),
    );
  }

  Widget _buildFormBody(bool anyBusy, {bool includeActionBar = false}) {
    const TextStyle inputStyle = TextStyle(
      color: PropertyColors.ink,
      fontSize: 15,
      fontWeight: FontWeight.w500,
    );
    const TextStyle dropdownStyle = TextStyle(
      color: PropertyColors.ink,
      fontSize: 14.5,
      fontWeight: FontWeight.w500,
    );

    return LayoutBuilder(
      builder: (BuildContext bodyCtx, BoxConstraints box) {
        final bool wide = box.maxWidth >= 460;
        return SingleChildScrollView(
          controller: _scrollCtrl,
          keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
          padding: EdgeInsets.fromLTRB(16, 16, 16, includeActionBar ? 20 : 36),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (_formError != null) ...[
                Container(
                  key: const Key('property_form_error_banner'),
                  padding: const EdgeInsets.all(12),
                  decoration: BoxDecoration(
                    color: PropertyColors.dangerSoft,
                    borderRadius: BorderRadius.circular(10),
                    border: Border.all(
                      color: PropertyColors.dangerBorder,
                      width: 1.2,
                    ),
                  ),
                  child: Row(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      const Icon(
                        Icons.error_outline_rounded,
                        color: PropertyColors.danger,
                        size: 20,
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: SelectableText(
                          _formError!,
                          style: const TextStyle(
                            color: Color(0xFF7F1D1D),
                            fontSize: 12.5,
                            fontWeight: FontWeight.w600,
                            height: 1.35,
                          ),
                        ),
                      ),
                      IconButton(
                        padding: EdgeInsets.zero,
                        constraints: const BoxConstraints(),
                        icon: const Icon(
                          Icons.close,
                          size: 18,
                          color: PropertyColors.danger,
                        ),
                        onPressed: () => setState(() => _formError = null),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 12),
              ],
              KeyedSubtree(
                key: _titleKey,
                child: TextField(
                  controller: _titleCtrl,
                  focusNode: _titleFocus,
                  scrollPadding: _fieldScrollPadding,
                  textInputAction: TextInputAction.next,
                  style: inputStyle,
                  cursorColor: widget.forestDark,
                  decoration: const InputDecoration(
                    labelText: 'Property Title *',
                    hintText: 'e.g. 3 Bedroom Flat in Wuse II',
                    helperText: 'At least 5 characters',
                  ),
                ),
              ),
              const SizedBox(height: 10),
              _responsivePair(
                wide,
                DropdownButtonFormField<String>(
                  value: _category,
                  isExpanded: true,
                  dropdownColor: PropertyColors.card,
                  style: dropdownStyle,
                  decoration: const InputDecoration(
                    labelText: 'Category',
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
                    setState(() {
                      _category = next;
                      _txType = (next == 'BUY_HOUSE' || next == 'BUY_LAND')
                          ? 'SALE'
                          : 'RENT';
                    });
                  },
                ),
                DropdownButtonFormField<String>(
                  value: _txType,
                  isExpanded: true,
                  dropdownColor: PropertyColors.card,
                  style: dropdownStyle,
                  decoration: const InputDecoration(
                    labelText: 'Rent / Sale',
                  ),
                  items: const [
                    DropdownMenuItem(value: 'RENT', child: Text('Rent')),
                    DropdownMenuItem(value: 'SALE', child: Text('Sale')),
                  ],
                  onChanged: (v) => setState(() => _txType = v ?? 'RENT'),
                ),
              ),
              const SizedBox(height: 10),
              _responsivePair(
                wide,
                KeyedSubtree(
                  key: _priceKey,
                  child: TextField(
                    controller: _priceCtrl,
                    focusNode: _priceFocus,
                    scrollPadding: _fieldScrollPadding,
                    textInputAction: TextInputAction.next,
                    keyboardType: const TextInputType.numberWithOptions(decimal: true),
                    style: inputStyle,
                    cursorColor: widget.forestDark,
                    decoration: const InputDecoration(
                      labelText: 'Price (₦) *',
                      hintText: 'e.g. 1,500,000',
                    ),
                  ),
                ),
                DropdownButtonFormField<String>(
                  value: _paymentTerms,
                  isExpanded: true,
                  dropdownColor: PropertyColors.card,
                  style: dropdownStyle,
                  decoration: const InputDecoration(
                    labelText: 'Payment Terms',
                  ),
                  items: const [
                    DropdownMenuItem(value: 'ANNUAL', child: Text('Annual')),
                    DropdownMenuItem(value: 'MONTHLY', child: Text('Monthly')),
                    DropdownMenuItem(value: 'DAILY', child: Text('Daily / Short-let')),
                    DropdownMenuItem(value: 'OUTRIGHT', child: Text('Outright Sale')),
                    DropdownMenuItem(value: 'INSTALLMENT', child: Text('Installment')),
                    DropdownMenuItem(value: 'NEGOTIABLE', child: Text('Negotiable')),
                  ],
                  onChanged: (v) => setState(() => _paymentTerms = v ?? 'ANNUAL'),
                ),
              ),
              const SizedBox(height: 10),
              _responsivePair(
                wide,
                KeyedSubtree(
                  key: _stateKey,
                  child: TextField(
                    controller: _stateCtrl,
                    focusNode: _stateFocus,
                    scrollPadding: _fieldScrollPadding,
                    textInputAction: TextInputAction.next,
                    style: inputStyle,
                    cursorColor: widget.forestDark,
                    decoration: const InputDecoration(
                      labelText: 'State *',
                    ),
                  ),
                ),
                KeyedSubtree(
                  key: _cityKey,
                  child: TextField(
                    controller: _cityCtrl,
                    focusNode: _cityFocus,
                    scrollPadding: _fieldScrollPadding,
                    textInputAction: TextInputAction.next,
                    style: inputStyle,
                    cursorColor: widget.forestDark,
                    decoration: const InputDecoration(
                      labelText: 'City *',
                    ),
                  ),
                ),
              ),
              const SizedBox(height: 10),
              _responsivePair(
                wide,
                KeyedSubtree(
                  key: _lgaKey,
                  child: TextField(
                    controller: _lgaCtrl,
                    focusNode: _lgaFocus,
                    scrollPadding: _fieldScrollPadding,
                    textInputAction: TextInputAction.next,
                    style: inputStyle,
                    cursorColor: widget.forestDark,
                    decoration: const InputDecoration(
                      labelText: 'Local Govt Area (LGA)',
                    ),
                  ),
                ),
                KeyedSubtree(
                  key: _hoodKey,
                  child: TextField(
                    controller: _hoodCtrl,
                    focusNode: _hoodFocus,
                    scrollPadding: _fieldScrollPadding,
                    textInputAction: TextInputAction.next,
                    style: inputStyle,
                    cursorColor: widget.forestDark,
                    decoration: const InputDecoration(
                      labelText: 'Neighborhood',
                    ),
                  ),
                ),
              ),
              const SizedBox(height: 10),
              KeyedSubtree(
                key: _addrKey,
                child: TextField(
                  controller: _addrCtrl,
                  focusNode: _addrFocus,
                  scrollPadding: _fieldScrollPadding,
                  textInputAction: TextInputAction.next,
                  style: inputStyle,
                  cursorColor: widget.forestDark,
                  decoration: const InputDecoration(
                    labelText: 'Street / Estate Address *',
                    helperText: 'At least 4 characters',
                  ),
                ),
              ),
              const SizedBox(height: 10),
              _responsivePair(
                wide,
                KeyedSubtree(
                  key: _bedsKey,
                  child: TextField(
                    controller: _bedsCtrl,
                    focusNode: _bedsFocus,
                    scrollPadding: _fieldScrollPadding,
                    textInputAction: TextInputAction.next,
                    keyboardType: TextInputType.number,
                    style: inputStyle,
                    cursorColor: widget.forestDark,
                    decoration: const InputDecoration(
                      labelText: 'Bedrooms',
                    ),
                  ),
                ),
                KeyedSubtree(
                  key: _bathsKey,
                  child: TextField(
                    controller: _bathsCtrl,
                    focusNode: _bathsFocus,
                    scrollPadding: _fieldScrollPadding,
                    textInputAction: TextInputAction.next,
                    keyboardType: TextInputType.number,
                    style: inputStyle,
                    cursorColor: widget.forestDark,
                    decoration: const InputDecoration(
                      labelText: 'Bathrooms',
                    ),
                  ),
                ),
              ),
              const SizedBox(height: 10),
              DropdownButtonFormField<String>(
                value: _furnishing,
                isExpanded: true,
                dropdownColor: PropertyColors.card,
                style: dropdownStyle,
                decoration: const InputDecoration(
                  labelText: 'Furnishing',
                ),
                items: const [
                  DropdownMenuItem(value: 'UNFURNISHED', child: Text('Unfurnished')),
                  DropdownMenuItem(value: 'SEMI_FURNISHED', child: Text('Semi-Furnished')),
                  DropdownMenuItem(value: 'FURNISHED', child: Text('Furnished')),
                  DropdownMenuItem(value: 'NOT_APPLICABLE', child: Text('N/A')),
                ],
                onChanged: (v) => setState(() => _furnishing = v ?? 'UNFURNISHED'),
              ),
              const SizedBox(height: 10),
              KeyedSubtree(
                key: _featuresKey,
                child: TextField(
                  controller: _featuresCtrl,
                  focusNode: _featuresFocus,
                  scrollPadding: _fieldScrollPadding,
                  textInputAction: TextInputAction.next,
                  style: inputStyle,
                  cursorColor: widget.forestDark,
                  decoration: const InputDecoration(
                    labelText: 'Features (comma-separated)',
                    hintText: '24/7 Power, Borehole, Security',
                  ),
                ),
              ),
              const SizedBox(height: 10),
              KeyedSubtree(
                key: _descKey,
                child: TextField(
                  controller: _descCtrl,
                  focusNode: _descFocus,
                  scrollPadding: _fieldScrollPadding,
                  keyboardType: TextInputType.multiline,
                  textInputAction: TextInputAction.newline,
                  textAlignVertical: TextAlignVertical.top,
                  minLines: 4,
                  maxLines: 7,
                  style: inputStyle,
                  cursorColor: widget.forestDark,
                  onTap: () => _ensureFieldVisible(_descKey, alignment: 0.12),
                  decoration: const InputDecoration(
                    labelText: 'Full Property Description *',
                    alignLabelWithHint: true,
                    hintText: 'Describe rooms, finishing, access road, power, water, and surroundings...',
                    helperText: 'At least 15 characters',
                  ),
                ),
              ),
              const SizedBox(height: 12),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  OutlinedButton.icon(
                    style: OutlinedButton.styleFrom(
                      foregroundColor: widget.forestMid,
                      side: BorderSide(color: widget.emerald),
                    ),
                    onPressed: (anyBusy || _images.length >= 10)
                        ? null
                        : _addImage,
                    icon: _uploadingPhoto
                        ? const SizedBox(
                            width: 16,
                            height: 16,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Icon(Icons.add_photo_alternate_outlined, size: 18),
                    label: Text(
                      _uploadingPhoto
                          ? 'Uploading Photo...'
                          : 'Upload Photos (${_images.length}/10)',
                    ),
                  ),
                  OutlinedButton.icon(
                    style: OutlinedButton.styleFrom(
                      foregroundColor: widget.forestMid,
                      side: BorderSide(color: widget.emerald),
                    ),
                    onPressed: anyBusy ? null : _addVideo,
                    icon: _uploadingVideo
                        ? const SizedBox(
                            width: 16,
                            height: 16,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Icon(Icons.videocam_outlined, size: 18),
                    label: Text(
                      _uploadingVideo
                          ? 'Uploading Video...'
                          : _videoUrl.isEmpty
                              ? 'Upload Video Tour'
                              : 'Video Added ✓',
                    ),
                  ),
                ],
              ),
              if (_images.isNotEmpty) ...[
                const SizedBox(height: 8),
                Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  children: List<Widget>.generate(_images.length, (int idx) {
                    return Chip(
                      backgroundColor: PropertyColors.successSoft,
                      side: const BorderSide(color: PropertyColors.successBorder),
                      deleteIconColor: PropertyColors.successText,
                      label: Text(
                        'Photo ${idx + 1}',
                        style: const TextStyle(
                          color: PropertyColors.successText,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                      onDeleted: anyBusy
                          ? null
                          : () => setState(() => _images.removeAt(idx)),
                    );
                  }),
                ),
              ],
              if (_videoUrl.isNotEmpty) ...[
                const SizedBox(height: 6),
                Align(
                  alignment: Alignment.centerLeft,
                  child: Chip(
                    backgroundColor: PropertyColors.successSoft,
                    side: const BorderSide(color: PropertyColors.successBorder),
                    deleteIconColor: PropertyColors.successText,
                    avatar: Icon(
                      Icons.videocam_rounded,
                      size: 16,
                      color: widget.forestMid,
                    ),
                    label: const Text(
                      'Video Tour Attached',
                      style: TextStyle(
                        color: PropertyColors.successText,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    onDeleted: anyBusy
                        ? null
                        : () => setState(() {
                              _videoUrl = '';
                              _videoPublicId = '';
                            }),
                  ),
                ),
              ],
              if (includeActionBar) ...[
                const SizedBox(height: 16),
                _buildActionBar(anyBusy),
              ],
            ],
          ),
        );
      },
    );
  }

  @override
  Widget build(BuildContext context) {
    final bool anyBusy = _busy || _uploadingPhoto || _uploadingVideo;
    final MediaQueryData mq = MediaQuery.of(context);
    final bool compactPhone = mq.size.width < 600;
    final bool keyboardOpen = mq.viewInsets.bottom > 0;

    if (compactPhone) {
      return Theme(
        data: PropertyTheme.data(context),
        child: Dialog.fullscreen(
          backgroundColor: PropertyColors.card,
          child: Scaffold(
            backgroundColor: PropertyColors.card,
            resizeToAvoidBottomInset: true,
            body: SafeArea(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  _buildHeader(anyBusy),
                  Expanded(
                    child: _buildFormBody(
                      anyBusy,
                      includeActionBar: keyboardOpen,
                    ),
                  ),
                  if (!keyboardOpen) _buildActionBar(anyBusy),
                ],
              ),
            ),
          ),
        ),
      );
    }

    final double availableHeight =
        (mq.size.height - mq.padding.vertical - mq.viewInsets.bottom - 48)
            .clamp(300.0, 860.0);
    final double modalWidth = (mq.size.width - 32).clamp(320.0, 620.0);

    return Theme(
      data: PropertyTheme.data(context),
      child: Dialog(
        backgroundColor: PropertyColors.card,
        insetPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 16),
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(16),
        ),
        clipBehavior: Clip.antiAlias,
        child: ConstrainedBox(
          constraints: BoxConstraints(
            maxWidth: modalWidth,
            maxHeight: availableHeight,
          ),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              _buildHeader(anyBusy),
              Flexible(child: _buildFormBody(anyBusy)),
              _buildActionBar(anyBusy),
            ],
          ),
        ),
      ),
    );
  }
}
