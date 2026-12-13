import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:share_plus/share_plus.dart';
import 'package:url_launcher/url_launcher.dart';

import 'cash_gift_api.dart';

class CashGiftDetailsScreen extends StatefulWidget {
  const CashGiftDetailsScreen({
    super.key,
    this.gift,
    this.giftId,
    this.reference,
    this.api,
  });

  final Map<String, dynamic>? gift;
  final String? giftId;
  final String? reference;
  final CashGiftApi? api;

  @override
  State<CashGiftDetailsScreen> createState() => _CashGiftDetailsScreenState();
}

class _CashGiftDetailsScreenState extends State<CashGiftDetailsScreen> {
  static const Color _forest = Color(0xFF0F3D2E);
  static const Color _emerald = Color(0xFF16A34A);
  static const Color _mintSoft = Color(0xFFECFDF5);
  static const Color _ink = Color(0xFF102A22);
  static const Color _muted = Color(0xFF4B6359);

  late final CashGiftApi _api = widget.api ?? CashGiftApi();
  Map<String, dynamic>? _gift;
  bool _loading = false;
  bool _cancelling = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    _gift = widget.gift;
    if (_gift == null) {
      _load();
    }
  }

  Future<void> _load() async {
    final key = (widget.giftId?.isNotEmpty == true)
        ? widget.giftId!
        : (widget.reference ?? '');
    if (key.isEmpty) {
      setState(() => _error = 'Gift reference was not provided.');
      return;
    }
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final fetched = await _api.getGiftDetails(key);
      if (!mounted) return;
      setState(() {
        _gift = fetched;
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

  String _formatNgn(num amount) {
    final parts = amount.toStringAsFixed(2).split('.');
    final whole = parts[0].replaceAllMapped(
      RegExp(r'(\d{1,3})(?=(\d{3})+(?!\d))'),
      (m) => '${m[1]},',
    );
    return parts[1] == '00' ? '₦$whole' : '₦$whole.${parts[1]}';
  }

  String _formatDate(String? raw) {
    if (raw == null || raw.isEmpty) return '—';
    final dt = DateTime.tryParse(raw)?.toLocal();
    if (dt == null) return raw;
    final y = dt.year.toString();
    final m = dt.month.toString().padLeft(2, '0');
    final d = dt.day.toString().padLeft(2, '0');
    final hh = dt.hour.toString().padLeft(2, '0');
    final mm = dt.minute.toString().padLeft(2, '0');
    return '$y-$m-$d • $hh:$mm';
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
          'Cash Gift Details',
          style: TextStyle(fontWeight: FontWeight.w700),
        ),
      ),
      body: _loading
          ? const Center(child: CircularProgressIndicator(color: _emerald))
          : _error != null
              ? Center(
                  child: Padding(
                    padding: const EdgeInsets.all(24),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        const Icon(Icons.error_outline_rounded,
                            size: 48, color: Colors.redAccent),
                        const SizedBox(height: 12),
                        Text(
                          _error!,
                          textAlign: TextAlign.center,
                          style: const TextStyle(color: _ink, fontSize: 15),
                        ),
                        const SizedBox(height: 16),
                        ElevatedButton.icon(
                          style: ElevatedButton.styleFrom(
                            backgroundColor: _emerald,
                            foregroundColor: Colors.white,
                          ),
                          onPressed: _load,
                          icon: const Icon(Icons.refresh_rounded),
                          label: const Text('Retry'),
                        ),
                      ],
                    ),
                  ),
                )
              : _buildDetails(_gift ?? const <String, dynamic>{}),
    );
  }

  Future<void> _shareExternal(String url, String shareText, String channel) async {
    try {
      if (channel == 'whatsapp') {
        final uri = Uri.parse(
            'https://wa.me/?text=${Uri.encodeComponent(shareText)}');
        await launchUrl(uri, mode: LaunchMode.externalApplication);
      } else if (channel == 'sms') {
        final uri = Uri.parse('sms:?body=${Uri.encodeComponent(shareText)}');
        await launchUrl(uri, mode: LaunchMode.externalApplication);
      } else {
        await SharePlus.instance.share(ShareParams(text: shareText));
      }
    } catch (_) {
      await Clipboard.setData(ClipboardData(text: url));
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Gift Link copied to clipboard.')),
      );
    }
  }

  Future<void> _confirmCancelGiftLink(String reference, num remainingBudget) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (_) => AlertDialog(
        title: const Text('Cancel Cash Gift Link?'),
        content: Text(
          'This Gift Link will be cancelled and the remaining unused balance of ${_formatNgn(remainingBudget)} will be refunded immediately to your ServicePay wallet. Already claimed gifts will not be affected.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(context).pop(false),
            child: const Text('Keep Active'),
          ),
          ElevatedButton(
            key: const Key('confirm_cancel_gift_link_btn'),
            style: ElevatedButton.styleFrom(
              backgroundColor: const Color(0xFFDC2626),
              foregroundColor: Colors.white,
            ),
            onPressed: () => Navigator.of(context).pop(true),
            child: const Text('Cancel & Refund'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    setState(() => _cancelling = true);
    try {
      final res = await _api.cancelGiftLink(reference);
      if (!mounted) return;
      final data = res['data'] is Map
          ? Map<String, dynamic>.from(res['data'] as Map)
          : <String, dynamic>{};
      final updated = data['gift'] is Map
          ? Map<String, dynamic>.from(data['gift'] as Map)
          : _gift;
      setState(() {
        _gift = updated;
        _cancelling = false;
      });
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            res['message']?.toString() ??
                'Gift Link cancelled and refunded to your wallet.',
          ),
        ),
      );
    } catch (e) {
      if (!mounted) return;
      setState(() => _cancelling = false);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(e.toString())),
      );
    }
  }

  num _numVal(dynamic raw, [num fallback = 0]) {
    if (raw is num) return raw;
    return num.tryParse(raw?.toString() ?? '') ?? fallback;
  }

  Widget _buildDetails(Map<String, dynamic> gift) {
    final amount = _numVal(gift['amount']);
    final maxRecipients = _numVal(gift['maxRecipients'], 1).toInt();
    final isCampaign = gift['isCampaign'] == true || maxRecipients > 1;
    final totalBudget = _numVal(gift['totalBudget'], amount);
    final amountPerPerson = _numVal(gift['amountPerPerson'], amount);
    final amountClaimed = _numVal(gift['amountClaimed']);
    final remainingBudget = _numVal(gift['remainingBudget']);
    final successfulClaimsCount =
        _numVal(gift['successfulClaimsCount']).toInt();
    final remainingRecipients = _numVal(gift['remainingRecipients']).toInt();
    final refundedAmount = _numVal(gift['refundedAmount']);
    final rawClaims = gift['claims'];
    final claims = rawClaims is List
        ? rawClaims
            .whereType<Map>()
            .map((e) => Map<String, dynamic>.from(e))
            .toList()
        : <Map<String, dynamic>>[];

    final occasion = gift['occasion']?.toString() ?? 'Just Because';
    final isLink =
        (gift['deliveryMode']?.toString() ?? 'DIRECT').toUpperCase() == 'LINK';
    final campaignStatus = (gift['campaignStatus']?.toString() ?? '').toUpperCase();
    final status = isLink
        ? (campaignStatus.isNotEmpty
                ? campaignStatus
                : (gift['giftStatus']?.toString() ??
                        gift['status']?.toString() ??
                        'ACTIVE')
                    .toUpperCase())
        : (gift['status']?.toString() ?? 'SUCCESS').toUpperCase();
    final senderName = gift['senderName']?.toString() ?? '—';
    final recipientName =
        (gift['recipientName']?.toString().trim().isNotEmpty == true)
            ? gift['recipientName'].toString()
            : (isCampaign
                ? '$successfulClaimsCount of $maxRecipients claimed'
                : (isLink ? 'Awaiting recipient claim' : '—'));
    final message = (gift['description']?.toString().trim().isNotEmpty == true)
        ? gift['description'].toString().trim()
        : (gift['message']?.toString().trim() ?? '');
    final reference = gift['reference']?.toString() ?? '—';
    final giftUrl = gift['giftUrl']?.toString().trim() ?? '';
    final shareText = (gift['shareText']?.toString().trim().isNotEmpty == true)
        ? gift['shareText'].toString()
        : 'Claim your ServicePay Cash Gift: $giftUrl';
    final canCancel = gift['canCancel'] == true;
    final createdAt = _formatDate(gift['createdAt']?.toString());
    final expiresAt = gift['expiresAt']?.toString();
    final claimedAt = gift['claimedAt']?.toString();
    final refundedAt = gift['refundedAt']?.toString();
    final isActiveLink =
        isLink && (status == 'ACTIVE' || status == 'PENDING');

    final Color statusColor = switch (status) {
      'SUCCESS' || 'CLAIMED' || 'COMPLETED' => _emerald,
      'ACTIVE' || 'PENDING' => const Color(0xFF2563EB),
      'REVERSED' || 'REFUNDED' || 'EXPIRED' => const Color(0xFFD97706),
      'FAILED' || 'CANCELLED' => const Color(0xFFDC2626),
      _ => const Color(0xFF2563EB),
    };

    return SingleChildScrollView(
      padding: const EdgeInsets.all(18),
      child: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 620),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              // Premium ServicePay Green Gift Card
              Container(
                padding: const EdgeInsets.all(24),
                decoration: BoxDecoration(
                  gradient: const LinearGradient(
                    colors: <Color>[Color(0xFF0F3D2E), Color(0xFF15803D)],
                    begin: Alignment.topLeft,
                    end: Alignment.bottomRight,
                  ),
                  borderRadius: BorderRadius.circular(24),
                  boxShadow: <BoxShadow>[
                    BoxShadow(
                      color: _forest.withValues(alpha: 0.22),
                      blurRadius: 18,
                      offset: const Offset(0, 8),
                    ),
                  ],
                ),
                child: Column(
                  children: [
                    Container(
                      padding: const EdgeInsets.symmetric(
                          horizontal: 14, vertical: 6),
                      decoration: BoxDecoration(
                        color: Colors.white.withValues(alpha: 0.16),
                        borderRadius: BorderRadius.circular(999),
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Icon(_occasionIcon(occasion),
                              color: const Color(0xFFA7F3D0), size: 18),
                          const SizedBox(width: 8),
                          Text(
                            occasion,
                            style: const TextStyle(
                              color: Colors.white,
                              fontWeight: FontWeight.w700,
                              fontSize: 13,
                            ),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(height: 18),
                    Text(
                      _formatNgn(amount),
                      style: const TextStyle(
                        color: Colors.white,
                        fontSize: 36,
                        fontWeight: FontWeight.w800,
                        letterSpacing: -0.5,
                      ),
                    ),
                    const SizedBox(height: 8),
                    Container(
                      padding: const EdgeInsets.symmetric(
                          horizontal: 12, vertical: 5),
                      decoration: BoxDecoration(
                        color: Colors.white,
                        borderRadius: BorderRadius.circular(999),
                      ),
                      child: Text(
                        status,
                        style: TextStyle(
                          color: statusColor,
                          fontWeight: FontWeight.w800,
                          fontSize: 12,
                        ),
                      ),
                    ),
                    if (message.isNotEmpty) ...[
                      const SizedBox(height: 18),
                      Container(
                        width: double.infinity,
                        padding: const EdgeInsets.all(14),
                        decoration: BoxDecoration(
                          color: Colors.white.withValues(alpha: 0.12),
                          borderRadius: BorderRadius.circular(14),
                        ),
                        child: Text(
                          '"$message"',
                          textAlign: TextAlign.center,
                          style: const TextStyle(
                            color: Colors.white,
                            fontSize: 14,
                            fontStyle: FontStyle.italic,
                            height: 1.45,
                          ),
                        ),
                      ),
                    ],
                  ],
                ),
              ),
              const SizedBox(height: 18),
              // Details Card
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
                    Text(
                      isCampaign ? 'Campaign Dashboard & Receipt' : 'Transaction Receipt',
                      style: const TextStyle(
                        color: _ink,
                        fontSize: 16,
                        fontWeight: FontWeight.w800,
                      ),
                    ),
                    const Divider(height: 24),
                    _row('Sender Name', senderName),
                    if (isCampaign) ...[
                      _row('Total Gift Budget', _formatNgn(totalBudget)),
                      _row('Amount Per Person', _formatNgn(amountPerPerson)),
                      _row('Total Amount Claimed', _formatNgn(amountClaimed),
                          valueColor: _emerald),
                      _row('Remaining Balance', _formatNgn(remainingBudget),
                          valueColor: _forest),
                      _row('Successful Claims',
                          '$successfulClaimsCount / $maxRecipients'),
                      _row('Remaining Recipients', '$remainingRecipients'),
                      if (refundedAmount > 0)
                        _row('Refunded Unused Balance',
                            _formatNgn(refundedAmount),
                            valueColor: const Color(0xFFD97706)),
                    ] else ...[
                      _row('Recipient Name', recipientName),
                      _row('Amount', _formatNgn(amount)),
                    ],
                    _row('Gift Occasion', occasion),
                    _row('Description / Message',
                        message.isEmpty ? 'No message attached' : message),
                    _row('Created Date', createdAt),
                    if (isLink)
                      _row(
                        'Expiry Date',
                        (expiresAt != null && expiresAt.isNotEmpty)
                            ? _formatDate(expiresAt)
                            : 'No Expiry',
                      ),
                    if (!isCampaign && claimedAt != null && claimedAt.isNotEmpty)
                      _row('Claimed At', _formatDate(claimedAt)),
                    if (isLink && refundedAt != null && refundedAt.isNotEmpty)
                      _row('Refunded At', _formatDate(refundedAt)),
                    _row(
                      isCampaign ? 'Campaign Status' : 'Transaction Status',
                      status,
                      valueColor: statusColor,
                    ),
                    if (isActiveLink && giftUrl.isNotEmpty) ...[
                      const SizedBox(height: 12),
                      Container(
                        key: const Key('gift_link_share_card'),
                        padding: const EdgeInsets.all(14),
                        decoration: BoxDecoration(
                          color: _mintSoft,
                          borderRadius: BorderRadius.circular(14),
                          border: Border.all(color: const Color(0xFF86EFAC)),
                        ),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            const Text(
                              'Shareable ServicePay Gift Link',
                              style: TextStyle(
                                color: _forest,
                                fontWeight: FontWeight.w800,
                                fontSize: 13,
                              ),
                            ),
                            const SizedBox(height: 6),
                            SelectableText(
                              giftUrl,
                              style: const TextStyle(
                                color: _ink,
                                fontSize: 12,
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                            const SizedBox(height: 10),
                            Wrap(
                              spacing: 8,
                              runSpacing: 8,
                              children: [
                                ElevatedButton.icon(
                                  key: const Key('gift_link_share_whatsapp_btn'),
                                  style: ElevatedButton.styleFrom(
                                    backgroundColor: _emerald,
                                    foregroundColor: Colors.white,
                                  ),
                                  onPressed: () => _shareExternal(
                                      giftUrl, shareText, 'whatsapp'),
                                  icon: const Icon(Icons.chat_rounded, size: 16),
                                  label: const Text('WhatsApp'),
                                ),
                                OutlinedButton.icon(
                                  key: const Key('gift_link_share_sms_btn'),
                                  onPressed: () =>
                                      _shareExternal(giftUrl, shareText, 'sms'),
                                  icon: const Icon(Icons.sms_outlined, size: 16),
                                  label: const Text('SMS'),
                                ),
                                OutlinedButton.icon(
                                  key: const Key('gift_link_share_more_btn'),
                                  onPressed: () => _shareExternal(
                                      giftUrl, shareText, 'more'),
                                  icon:
                                      const Icon(Icons.share_rounded, size: 16),
                                  label: const Text('Share'),
                                ),
                                OutlinedButton.icon(
                                  key: const Key('gift_link_copy_btn'),
                                  onPressed: () {
                                    Clipboard.setData(
                                        ClipboardData(text: giftUrl));
                                    ScaffoldMessenger.of(context).showSnackBar(
                                      const SnackBar(
                                        content: Text('Gift Link copied.'),
                                      ),
                                    );
                                  },
                                  icon:
                                      const Icon(Icons.copy_rounded, size: 16),
                                  label: const Text('Copy Link'),
                                ),
                              ],
                            ),
                          ],
                        ),
                      ),
                    ],
                    if (canCancel) ...[
                      const SizedBox(height: 12),
                      SizedBox(
                        width: double.infinity,
                        child: OutlinedButton.icon(
                          key: const Key('cancel_gift_link_btn'),
                          style: OutlinedButton.styleFrom(
                            foregroundColor: const Color(0xFFDC2626),
                            side: const BorderSide(color: Color(0xFFFCA5A5)),
                            padding: const EdgeInsets.symmetric(vertical: 12),
                          ),
                          onPressed: _cancelling
                              ? null
                              : () => _confirmCancelGiftLink(
                                    reference,
                                    remainingBudget > 0 ? remainingBudget : amount,
                                  ),
                          icon: const Icon(Icons.cancel_outlined, size: 18),
                          label: Text(
                            _cancelling
                                ? 'Cancelling & Refunding...'
                                : (isCampaign
                                    ? 'Cancel Campaign & Refund ${_formatNgn(remainingBudget)}'
                                    : 'Cancel Gift Link & Refund to Wallet'),
                            style: const TextStyle(fontWeight: FontWeight.w700),
                          ),
                        ),
                      ),
                    ],
                    if (isLink && claims.isNotEmpty) ...[
                      const SizedBox(height: 16),
                      const Divider(height: 1),
                      const SizedBox(height: 14),
                      Text(
                        'Claimed Recipients (${claims.length})',
                        key: const Key('claimed_recipients_section_title'),
                        style: const TextStyle(
                          color: _ink,
                          fontSize: 15,
                          fontWeight: FontWeight.w800,
                        ),
                      ),
                      const SizedBox(height: 10),
                      ...claims.map((claim) {
                        final recName =
                            claim['recipientName']?.toString().trim().isNotEmpty == true
                                ? claim['recipientName'].toString()
                                : 'ServicePay User';
                        final recAmt = _numVal(claim['amount'], amountPerPerson);
                        final recDate = _formatDate(claim['claimedAt']?.toString());
                        return Container(
                          margin: const EdgeInsets.only(bottom: 8),
                          padding: const EdgeInsets.all(12),
                          decoration: BoxDecoration(
                            color: const Color(0xFFF8FBF9),
                            borderRadius: BorderRadius.circular(12),
                            border: Border.all(color: const Color(0xFFD1E7DD)),
                          ),
                          child: Row(
                            children: [
                              const Icon(Icons.check_circle_rounded,
                                  color: _emerald, size: 20),
                              const SizedBox(width: 10),
                              Expanded(
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Text(
                                      recName,
                                      style: const TextStyle(
                                        color: _ink,
                                        fontWeight: FontWeight.w700,
                                        fontSize: 13,
                                      ),
                                    ),
                                    Text(
                                      recDate,
                                      style: const TextStyle(
                                        color: _muted,
                                        fontSize: 11,
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                              Text(
                                _formatNgn(recAmt),
                                style: const TextStyle(
                                  color: _emerald,
                                  fontWeight: FontWeight.w800,
                                  fontSize: 14,
                                ),
                              ),
                            ],
                          ),
                        );
                      }),
                    ],
                    const SizedBox(height: 8),
                    Container(
                      padding: const EdgeInsets.all(12),
                      decoration: BoxDecoration(
                        color: _mintSoft,
                        borderRadius: BorderRadius.circular(12),
                      ),
                      child: Row(
                        children: [
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                const Text(
                                  'Transaction Reference',
                                  style: TextStyle(
                                    color: _muted,
                                    fontSize: 12,
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                                const SizedBox(height: 4),
                                SelectableText(
                                  reference,
                                  style: const TextStyle(
                                    color: _ink,
                                    fontWeight: FontWeight.w800,
                                    fontSize: 13,
                                  ),
                                ),
                              ],
                            ),
                          ),
                          IconButton(
                            tooltip: 'Copy Reference',
                            icon: const Icon(Icons.copy_rounded, color: _forest),
                            onPressed: () {
                              Clipboard.setData(ClipboardData(text: reference));
                              ScaffoldMessenger.of(context).showSnackBar(
                                const SnackBar(
                                  content: Text('Transaction reference copied.'),
                                ),
                              );
                            },
                          ),
                        ],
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

  Widget _row(String label, String value, {Color? valueColor}) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SizedBox(
            width: 140,
            child: Text(
              label,
              style: const TextStyle(
                color: _muted,
                fontSize: 13,
                fontWeight: FontWeight.w600,
              ),
            ),
          ),
          Expanded(
            child: Text(
              value,
              textAlign: TextAlign.right,
              style: TextStyle(
                color: valueColor ?? _ink,
                fontSize: 14,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
        ],
      ),
    );
  }
}
