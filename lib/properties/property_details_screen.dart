import 'package:flutter/material.dart';
import 'package:share_plus/share_plus.dart';
import 'package:url_launcher/url_launcher.dart';

import 'properties_api.dart';
import 'property_theme.dart';

class PropertyDetailsScreen extends StatefulWidget {
  const PropertyDetailsScreen({
    super.key,
    required this.propertyId,
    this.initialData,
    this.api,
  });

  final String propertyId;
  final Map<String, dynamic>? initialData;
  final PropertiesApi? api;

  @override
  State<PropertyDetailsScreen> createState() => _PropertyDetailsScreenState();
}

class _PropertyDetailsScreenState extends State<PropertyDetailsScreen> {
  static const Color _forestDark = PropertyColors.forestDark;
  static const Color _forestMid = PropertyColors.forestMid;
  static const Color _emerald = PropertyColors.emerald;
  static const Color _surface = PropertyColors.surface;
  static const Color _ink = PropertyColors.ink;
  static const Color _muted = PropertyColors.muted;

  late final PropertiesApi _api;
  final PageController _pageController = PageController();
  Map<String, dynamic>? _property;
  bool _loading = true;
  String? _error;
  int _activeImage = 0;
  bool _favoriteBusy = false;

  @override
  void initState() {
    super.initState();
    _api = widget.api ?? PropertiesApi();
    _property = widget.initialData;
    _loadDetails();
  }

  @override
  void dispose() {
    _pageController.dispose();
    super.dispose();
  }

  Future<void> _loadDetails() async {
    setState(() {
      _loading = _property == null;
      _error = null;
    });
    try {
      final Map<String, dynamic> data = await _api.getPropertyDetails(widget.propertyId);
      if (!mounted) return;
      setState(() {
        _property = data;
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

  Future<void> _toggleFavorite() async {
    if (_favoriteBusy || _property == null) return;
    setState(() => _favoriteBusy = true);
    try {
      final bool isFav = await _api.toggleFavorite(widget.propertyId);
      if (!mounted) return;
      setState(() => _property!['isFavorite'] = isFav);
      _snack(isFav ? 'Saved to your favorites.' : 'Removed from favorites.');
    } catch (e) {
      if (mounted) _snack(e.toString(), error: true);
    } finally {
      if (mounted) setState(() => _favoriteBusy = false);
    }
  }

  Future<void> _launchExternal(Uri uri, String fallbackMsg) async {
    try {
      final bool ok = await launchUrl(uri, mode: LaunchMode.externalApplication);
      if (!ok && mounted) _snack(fallbackMsg, error: true);
    } catch (_) {
      if (mounted) _snack(fallbackMsg, error: true);
    }
  }

  Future<void> _openWhatsApp() async {
    final Map<String, dynamic>? agent = _agent();
    final String raw = (agent?['whatsappNumber'] ?? agent?['phone'] ?? '').toString();
    final String digits = raw.replaceAll(RegExp(r'[^0-9]'), '');
    if (digits.isEmpty) {
      _snack('Agent WhatsApp number is not available.', error: true);
      return;
    }
    final String formatted = digits.startsWith('0') ? '234${digits.substring(1)}' : digits;
    final String title = _property?['title']?.toString() ?? 'a property';
    final String code = _property?['propertyCode']?.toString() ?? '';
    final String msg = Uri.encodeComponent(
      'Hello, I saw "$title" ($code) on ServicePay Properties and would like more details.',
    );
    await _launchExternal(
      Uri.parse('https://wa.me/$formatted?text=$msg'),
      'Unable to open WhatsApp on this device.',
    );
  }

  Future<void> _callAgent() async {
    final Map<String, dynamic>? agent = _agent();
    final String phone = (agent?['phone'] ?? '').toString().trim();
    if (phone.isEmpty) {
      _snack('Agent phone number is not available.', error: true);
      return;
    }
    await _launchExternal(
      Uri(scheme: 'tel', path: phone),
      'Unable to start phone call.',
    );
  }

  Future<void> _openMaps() async {
    final dynamic gps = _property?['gps'];
    Uri uri;
    if (gps is Map && gps['lat'] is num && gps['lng'] is num) {
      uri = Uri.parse(
        'https://www.google.com/maps/search/?api=1&query=${gps['lat']},${gps['lng']}',
      );
    } else {
      final String q = Uri.encodeComponent(
        '${_property?['address'] ?? ''}, ${_property?['neighborhood'] ?? ''}, ${_property?['city'] ?? ''}, ${_property?['state'] ?? ''}, Nigeria',
      );
      uri = Uri.parse('https://www.google.com/maps/search/?api=1&query=$q');
    }
    await _launchExternal(uri, 'Unable to open Google Maps.');
  }

  Future<void> _shareProperty() async {
    if (_property == null) return;
    final String title = _property!['title']?.toString() ?? 'ServicePay Property';
    final String price = formatPropertyNgn((_property!['price'] as num?) ?? 0);
    final String loc =
        '${_property!['city'] ?? ''}, ${_property!['state'] ?? ''}';
    final String code = _property!['propertyCode']?.toString() ?? '';
    await Share.share(
      '$title ($code)\nPrice: $price\nLocation: $loc\nView on ServicePay Properties: https://servicepay.ng',
      subject: title,
    );
  }

  Future<void> _openInquiryDialog() async {
    final TextEditingController msgCtrl = TextEditingController();
    final TextEditingController phoneCtrl = TextEditingController();
    bool sending = false;

    await showDialog<void>(
      context: context,
      builder: (BuildContext ctx) {
        return Theme(
          data: PropertyTheme.data(ctx),
          child: StatefulBuilder(
            builder: (BuildContext ctx, StateSetter setLocal) {
              return AlertDialog(
                title: const Text('Send Property Inquiry'),
                content: SizedBox(
                  width: 420,
                  child: SingleChildScrollView(
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        const Text(
                          'Your inquiry is sent directly to the listing agent. Private ServicePay account details are never shared.',
                          style: TextStyle(fontSize: 12.5, color: _muted),
                        ),
                        const SizedBox(height: 12),
                        TextField(
                          controller: phoneCtrl,
                          keyboardType: TextInputType.phone,
                          scrollPadding: const EdgeInsets.only(bottom: 120),
                          style: const TextStyle(color: _ink),
                          decoration: const InputDecoration(
                            labelText: 'Preferred Contact Phone (optional)',
                          ),
                        ),
                        const SizedBox(height: 10),
                        TextField(
                          controller: msgCtrl,
                          maxLines: 4,
                          minLines: 3,
                          textAlignVertical: TextAlignVertical.top,
                          scrollPadding: const EdgeInsets.only(bottom: 140),
                          style: const TextStyle(color: _ink),
                          decoration: const InputDecoration(
                            labelText: 'Your Message',
                            alignLabelWithHint: true,
                            hintText: 'Ask about inspection time, terms, or availability...',
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
                actions: [
                  TextButton(
                    onPressed: sending ? null : () => Navigator.of(ctx).pop(),
                    child: const Text('Cancel'),
                  ),
                  FilledButton(
                    style: FilledButton.styleFrom(
                      backgroundColor: _forestMid,
                      foregroundColor: Colors.white,
                    ),
                    onPressed: sending
                        ? null
                        : () async {
                            final String text = msgCtrl.text.trim();
                            if (text.length < 5) {
                              _snack('Enter at least 5 characters.', error: true);
                              return;
                            }
                            setLocal(() => sending = true);
                            try {
                              await _api.submitInquiry(
                                widget.propertyId,
                                message: text,
                                senderContactPhone: phoneCtrl.text.trim(),
                              );
                              if (ctx.mounted) Navigator.of(ctx).pop();
                              if (mounted) _snack('Inquiry sent to the agent.');
                            } catch (e) {
                              if (mounted) _snack(e.toString(), error: true);
                              setLocal(() => sending = false);
                            }
                          },
                    child: sending
                        ? const SizedBox(
                            width: 16,
                            height: 16,
                            child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white),
                          )
                        : const Text('Send Inquiry'),
                  ),
                ],
              );
            },
          ),
        );
      },
    );
    msgCtrl.dispose();
    phoneCtrl.dispose();
  }

  Future<void> _openReportDialog() async {
    String reason = 'FRAUD_SCAM';
    final TextEditingController detailsCtrl = TextEditingController();
    bool sending = false;

    await showDialog<void>(
      context: context,
      builder: (BuildContext ctx) {
        return Theme(
          data: PropertyTheme.data(ctx),
          child: StatefulBuilder(
            builder: (BuildContext ctx, StateSetter setLocal) {
              return AlertDialog(
                title: const Text('Report Listing'),
                content: SizedBox(
                  width: 420,
                  child: SingleChildScrollView(
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        DropdownButtonFormField<String>(
                          value: reason,
                          dropdownColor: PropertyColors.card,
                          style: const TextStyle(color: _ink, fontSize: 14),
                          decoration: const InputDecoration(
                            labelText: 'Reason',
                          ),
                          items: const [
                            DropdownMenuItem(value: 'FRAUD_SCAM', child: Text('Suspected Fraud / Scam')),
                            DropdownMenuItem(value: 'FAKE_PHOTOS', child: Text('Fake or Misleading Photos')),
                            DropdownMenuItem(value: 'WRONG_PRICE', child: Text('Incorrect Price')),
                            DropdownMenuItem(value: 'UNAVAILABLE', child: Text('Property Already Rented / Sold')),
                            DropdownMenuItem(value: 'DUPLICATE', child: Text('Duplicate Listing')),
                            DropdownMenuItem(value: 'OTHER', child: Text('Other Issue')),
                          ],
                          onChanged: (v) => setLocal(() => reason = v ?? 'FRAUD_SCAM'),
                        ),
                        const SizedBox(height: 10),
                        TextField(
                          controller: detailsCtrl,
                          maxLines: 3,
                          minLines: 2,
                          textAlignVertical: TextAlignVertical.top,
                          scrollPadding: const EdgeInsets.only(bottom: 140),
                          style: const TextStyle(color: _ink),
                          decoration: const InputDecoration(
                            labelText: 'Additional details (optional)',
                            alignLabelWithHint: true,
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
                actions: [
                  TextButton(
                    onPressed: sending ? null : () => Navigator.of(ctx).pop(),
                    child: const Text('Cancel'),
                  ),
                  FilledButton(
                    style: FilledButton.styleFrom(
                      backgroundColor: PropertyColors.danger,
                      foregroundColor: Colors.white,
                    ),
                    onPressed: sending
                        ? null
                        : () async {
                            setLocal(() => sending = true);
                            try {
                              await _api.reportProperty(
                                widget.propertyId,
                                reason: reason,
                                details: detailsCtrl.text.trim(),
                              );
                              if (ctx.mounted) Navigator.of(ctx).pop();
                              if (mounted) {
                                _snack('Report submitted to ServicePay Head Office for review.');
                              }
                            } catch (e) {
                              if (mounted) _snack(e.toString(), error: true);
                              setLocal(() => sending = false);
                            }
                          },
                    child: const Text('Submit Report'),
                  ),
                ],
              );
            },
          ),
        );
      },
    );
    detailsCtrl.dispose();
  }

  Map<String, dynamic>? _agent() {
    final dynamic a = _property?['agent'];
    return a is Map ? Map<String, dynamic>.from(a) : null;
  }

  void _snack(String msg, {bool error = false}) {
    ScaffoldMessenger.of(context).showSnackBar(
      PropertyTheme.snackBar(msg, error: error),
    );
  }

  @override
  Widget build(BuildContext context) {
    final Map<String, dynamic>? p = _property;
    final bool isFav = p?['isFavorite'] == true;
    final List<String> images = (p?['images'] is List)
        ? (p!['images'] as List)
            .map((e) => e is Map ? (e['url']?.toString() ?? '') : e.toString())
            .where((u) => u.isNotEmpty)
            .toList()
        : <String>[];
    final String videoUrl = p?['videoUrl']?.toString().trim() ?? '';
    final Map<String, dynamic>? agent = _agent();
    final List<String> features = (p?['features'] is List)
        ? (p!['features'] as List).map((e) => e.toString()).where((e) => e.isNotEmpty).toList()
        : <String>[];

    return Theme(
      data: PropertyTheme.data(context),
      child: Scaffold(
        backgroundColor: _surface,
        appBar: AppBar(
          backgroundColor: _forestDark,
          foregroundColor: Colors.white,
          title: Text(p?['propertyCode']?.toString() ?? 'Property Details'),
          actions: [
            IconButton(
              tooltip: 'Save to favorites',
              icon: Icon(isFav ? Icons.favorite_rounded : Icons.favorite_border_rounded),
              color: isFav ? Colors.redAccent.shade100 : Colors.white,
              onPressed: _toggleFavorite,
            ),
            IconButton(
              tooltip: 'Share property',
              icon: const Icon(Icons.share_rounded),
              onPressed: _shareProperty,
            ),
            IconButton(
              tooltip: 'Report listing',
              icon: const Icon(Icons.flag_outlined),
              onPressed: _openReportDialog,
            ),
          ],
        ),
        body: _loading
            ? const Center(child: CircularProgressIndicator())
            : _error != null && p == null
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
                            onPressed: _loadDetails,
                            child: const Text('Retry'),
                          ),
                        ],
                      ),
                    ),
                  )
                : SingleChildScrollView(
                  padding: const EdgeInsets.only(bottom: 32),
                  child: Center(
                    child: ConstrainedBox(
                      constraints: const BoxConstraints(maxWidth: 920),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          _buildGallery(images, videoUrl),
                          Padding(
                            padding: const EdgeInsets.all(16),
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Wrap(
                                  spacing: 8,
                                  runSpacing: 6,
                                  children: [
                                    _badge(
                                      propertyCategoryLabel(p?['category']?.toString()),
                                      _forestMid,
                                    ),
                                    if (p?['isFeatured'] == true)
                                      _badge('Featured', Colors.amber.shade800),
                                    if (p?['furnishingStatus'] != null &&
                                        p!['furnishingStatus'] != 'NOT_APPLICABLE')
                                      _badge(
                                        propertyFurnishingLabel(
                                          p['furnishingStatus']?.toString(),
                                        ),
                                        Colors.teal.shade700,
                                      ),
                                  ],
                                ),
                                const SizedBox(height: 10),
                                Text(
                                  p?['title']?.toString() ?? '',
                                  style: const TextStyle(
                                    fontSize: 22,
                                    fontWeight: FontWeight.w800,
                                    color: _ink,
                                  ),
                                ),
                                const SizedBox(height: 6),
                                Row(
                                  crossAxisAlignment: CrossAxisAlignment.baseline,
                                  textBaseline: TextBaseline.alphabetic,
                                  children: [
                                    Text(
                                      formatPropertyNgn((p?['price'] as num?) ?? 0),
                                      style: const TextStyle(
                                        fontSize: 24,
                                        fontWeight: FontWeight.w900,
                                        color: _forestMid,
                                      ),
                                    ),
                                    const SizedBox(width: 6),
                                    Text(
                                      propertyPaymentTermsLabel(
                                        p?['paymentTerms']?.toString(),
                                      ),
                                      style: const TextStyle(
                                        fontSize: 13,
                                        color: _muted,
                                        fontWeight: FontWeight.w600,
                                      ),
                                    ),
                                  ],
                                ),
                                const SizedBox(height: 10),
                                Row(
                                  children: [
                                    const Icon(Icons.location_on_outlined,
                                        size: 18, color: _muted),
                                    const SizedBox(width: 4),
                                    Expanded(
                                      child: Text(
                                        [
                                          p?['address'],
                                          p?['neighborhood'],
                                          p?['lga'],
                                          p?['city'],
                                          p?['state'],
                                        ]
                                            .where((e) =>
                                                e != null && e.toString().trim().isNotEmpty)
                                            .join(', '),
                                        style: const TextStyle(color: _muted, fontSize: 13),
                                      ),
                                    ),
                                    TextButton.icon(
                                      onPressed: _openMaps,
                                      icon: const Icon(Icons.map_outlined, size: 16),
                                      label: const Text('Maps'),
                                    ),
                                  ],
                                ),
                                const SizedBox(height: 10),
                                Wrap(
                                  spacing: 12,
                                  runSpacing: 8,
                                  children: [
                                    if (((p?['bedrooms'] as num?) ?? 0) > 0)
                                      _statChip(Icons.bed_outlined, '${p!['bedrooms']} Bedrooms'),
                                    if (((p?['bathrooms'] as num?) ?? 0) > 0)
                                      _statChip(
                                        Icons.bathtub_outlined,
                                        '${p!['bathrooms']} Bathrooms',
                                      ),
                                    _statChip(
                                      Icons.visibility_outlined,
                                      '${p?['viewsCount'] ?? 0} Views',
                                    ),
                                    _statChip(
                                      Icons.calendar_today_outlined,
                                      'Listed ${formatPropertyDate(p?['createdAt']?.toString())}',
                                    ),
                                  ],
                                ),
                                const SizedBox(height: 18),
                                _sectionCard(
                                  title: 'Property Description',
                                  child: Text(
                                    p?['description']?.toString() ?? '',
                                    style: const TextStyle(
                                      fontSize: 14,
                                      height: 1.5,
                                      color: _ink,
                                    ),
                                  ),
                                ),
                                if (features.isNotEmpty) ...[
                                  const SizedBox(height: 14),
                                  _sectionCard(
                                    title: 'Features & Facilities',
                                    child: Wrap(
                                      spacing: 8,
                                      runSpacing: 8,
                                      children: features
                                          .map(
                                            (f) => Chip(
                                              avatar: const Icon(
                                                Icons.check_circle_outline,
                                                size: 16,
                                                color: _emerald,
                                              ),
                                              label: Text(
                                                f,
                                                style: const TextStyle(
                                                  color: PropertyColors.successText,
                                                  fontSize: 12.5,
                                                  fontWeight: FontWeight.w700,
                                                ),
                                              ),
                                              backgroundColor: PropertyColors.successSoft,
                                              side: const BorderSide(
                                                color: PropertyColors.successBorder,
                                              ),
                                            ),
                                          )
                                          .toList(),
                                    ),
                                  ),
                                ],
                                const SizedBox(height: 14),
                                _buildAgentCard(agent),
                              ],
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ),
      ),
    );
  }

  Widget _buildGallery(List<String> images, String videoUrl) {
    return Container(
      height: 280,
      color: const Color(0xFFE2E8F0),
      child: Stack(
        fit: StackFit.expand,
        children: [
          if (images.isEmpty)
            const Center(
              child: Icon(Icons.home_work_outlined, size: 72, color: _muted),
            )
          else
            PageView.builder(
              controller: _pageController,
              itemCount: images.length,
              onPageChanged: (i) => setState(() => _activeImage = i),
              itemBuilder: (_, int index) => Image.network(
                images[index],
                fit: BoxFit.cover,
                errorBuilder: (_, __, ___) => const Center(
                  child: Icon(Icons.broken_image_outlined, size: 48, color: _muted),
                ),
              ),
            ),
          if (images.length > 1)
            Positioned(
              bottom: 12,
              right: 12,
              child: Container(
                padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                decoration: BoxDecoration(
                  color: Colors.black.withValues(alpha: 0.65),
                  borderRadius: BorderRadius.circular(20),
                ),
                child: Text(
                  '${_activeImage + 1} / ${images.length}',
                  style: const TextStyle(
                    color: Colors.white,
                    fontSize: 12,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
            ),
          if (videoUrl.isNotEmpty)
            Positioned(
              bottom: 12,
              left: 12,
              child: FilledButton.icon(
                style: FilledButton.styleFrom(
                  backgroundColor: _forestDark,
                  foregroundColor: Colors.white,
                ),
                onPressed: () => _launchExternal(
                  Uri.parse(videoUrl),
                  'Unable to open property video tour.',
                ),
                icon: const Icon(Icons.play_circle_outline, size: 18),
                label: const Text('Watch Video Tour'),
              ),
            ),
        ],
      ),
    );
  }

  Widget _buildAgentCard(Map<String, dynamic>? agent) {
    final bool verified = agent?['verificationBadge'] == true;
    final String name = agent?['fullName']?.toString() ?? 'ServicePay Agent';
    final String business = agent?['businessName']?.toString() ?? '';
    final String office = agent?['officeAddress']?.toString() ?? '';

    return _sectionCard(
      title: 'Listing Agent / Owner',
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              CircleAvatar(
                radius: 24,
                backgroundColor: const Color(0xFFDCFCE7),
                backgroundImage: (agent?['profilePhotoUrl']?.toString().isNotEmpty == true)
                    ? NetworkImage(agent!['profilePhotoUrl'].toString())
                    : null,
                child: (agent?['profilePhotoUrl']?.toString().isNotEmpty == true)
                    ? null
                    : const Icon(Icons.person_outline, color: _forestMid),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Flexible(
                          child: Text(
                            name,
                            style: const TextStyle(
                              fontSize: 15,
                              fontWeight: FontWeight.w800,
                              color: _ink,
                            ),
                          ),
                        ),
                        if (verified) ...[
                          const SizedBox(width: 6),
                          const Icon(Icons.verified_rounded, size: 18, color: _emerald),
                        ],
                      ],
                    ),
                    if (business.isNotEmpty)
                      Text(business, style: const TextStyle(fontSize: 13, color: _muted)),
                    if (office.isNotEmpty)
                      Text(office, style: const TextStyle(fontSize: 12, color: _muted)),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: 14),
          Wrap(
            spacing: 10,
            runSpacing: 8,
            children: [
              FilledButton.icon(
                style: FilledButton.styleFrom(
                  backgroundColor: _forestMid,
                  foregroundColor: Colors.white,
                ),
                onPressed: _openInquiryDialog,
                icon: const Icon(Icons.mail_outline_rounded, size: 18),
                label: const Text('Send Inquiry'),
              ),
              FilledButton.icon(
                style: FilledButton.styleFrom(
                  backgroundColor: PropertyColors.emeraldBright,
                  foregroundColor: Colors.white,
                ),
                onPressed: _openWhatsApp,
                icon: const Icon(Icons.chat_rounded, size: 18),
                label: const Text('WhatsApp'),
              ),
              OutlinedButton.icon(
                style: OutlinedButton.styleFrom(
                  foregroundColor: _forestDark,
                  side: const BorderSide(color: _forestMid),
                ),
                onPressed: _callAgent,
                icon: const Icon(Icons.call_outlined, size: 18),
                label: const Text('Call Agent'),
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _badge(String text, Color color) => Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
        decoration: BoxDecoration(
          color: color.withValues(alpha: 0.12),
          borderRadius: BorderRadius.circular(20),
        ),
        child: Text(
          text,
          style: TextStyle(color: color, fontSize: 12, fontWeight: FontWeight.w700),
        ),
      );

  Widget _statChip(IconData icon, String label) => Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
        decoration: BoxDecoration(
          color: Colors.white,
          borderRadius: BorderRadius.circular(10),
          border: Border.all(color: PropertyColors.borderSubtle),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 15, color: _forestMid),
            const SizedBox(width: 5),
            Text(
              label,
              style: const TextStyle(
                fontSize: 12.5,
                fontWeight: FontWeight.w700,
                color: _ink,
              ),
            ),
          ],
        ),
      );

  Widget _sectionCard({required String title, required Widget child}) => Container(
        width: double.infinity,
        padding: const EdgeInsets.all(16),
        decoration: BoxDecoration(
          color: Colors.white,
          borderRadius: BorderRadius.circular(14),
          border: Border.all(color: const Color(0xFFE2E8F0)),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              title,
              style: const TextStyle(
                fontSize: 15,
                fontWeight: FontWeight.w800,
                color: _ink,
              ),
            ),
            const SizedBox(height: 10),
            child,
          ],
        ),
      );
}
