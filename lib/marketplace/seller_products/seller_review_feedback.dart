import 'package:flutter/material.dart';

import '../../servicepay_theme.dart';

enum SellerFeedbackKind { none, awaitingFirstReview, resubmitted, current }

/// Describes where a product sits in moderation, derived only from what the
/// server returned. Nothing is assumed approved.
class SellerReviewState {
  SellerReviewState._({
    required this.kind,
    required this.status,
    this.decision,
    this.reason,
    this.reviewedAt,
  });

  factory SellerReviewState.of(Map<String, dynamic> product) {
    final status = '${product['status'] ?? 'PENDING'}'.toUpperCase();
    final revision = int.tryParse('${product['reviewRevision'] ?? 0}') ?? 0;
    final review = product['review'];
    if (review is! Map || '${review['decision'] ?? ''}'.isEmpty) {
      return SellerReviewState._(
        kind: status == 'PENDING'
            ? SellerFeedbackKind.awaitingFirstReview
            : SellerFeedbackKind.none,
        status: status,
      );
    }
    final reviewed = int.tryParse('${review['reviewedRevision'] ?? ''}');
    final reason = review['reason']?.toString().trim();
    final resubmitted =
        status == 'PENDING' && reviewed != null && reviewed < revision;
    return SellerReviewState._(
      kind: resubmitted
          ? SellerFeedbackKind.resubmitted
          : SellerFeedbackKind.current,
      status: status,
      decision: '${review['decision']}',
      reason: reason == null || reason.isEmpty ? null : reason,
      reviewedAt: DateTime.tryParse('${review['reviewedAt'] ?? ''}'),
    );
  }

  final SellerFeedbackKind kind;
  final String status;
  final String? decision;
  final String? reason;
  final DateTime? reviewedAt;

  bool get needsAction =>
      kind == SellerFeedbackKind.current &&
      (decision == 'REJECT_PRODUCT' ||
          decision == 'REQUEST_BETTER_IMAGE' ||
          decision == 'REQUEST_PRODUCT_INFORMATION');

  String get decisionLabel => switch (decision) {
        'APPROVE_PRODUCT' => 'Approved',
        'REJECT_PRODUCT' => 'Rejected',
        'REQUEST_BETTER_IMAGE' => 'Better photo requested',
        'REQUEST_PRODUCT_INFORMATION' => 'More product information requested',
        'SUSPEND_PRODUCT' => 'Suspended by ServicePay',
        _ => decision ?? 'Reviewed',
      };
}

String sellerFormatDate(DateTime? d) {
  if (d == null) return 'date not recorded';
  const months = [
    'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
    'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'
  ];
  final l = d.toLocal();
  return '${l.day} ${months[l.month - 1]} ${l.year}';
}

/// Merchant-facing feedback panel for a single product.
class SellerReviewFeedback extends StatelessWidget {
  const SellerReviewFeedback({super.key, required this.product});
  final Map<String, dynamic> product;

  @override
  Widget build(BuildContext context) {
    final state = SellerReviewState.of(product);
    switch (state.kind) {
      case SellerFeedbackKind.none:
        return const SizedBox.shrink();
      case SellerFeedbackKind.awaitingFirstReview:
        return const _Panel(
          key: Key('seller-feedback-awaiting'),
          color: ServicePayColors.info,
          icon: Icons.hourglass_top_rounded,
          title: 'Awaiting review',
          body: 'ServicePay staff will inspect your photos and details. '
              'It is not visible to customers until approved.',
        );
      case SellerFeedbackKind.resubmitted:
        return _Panel(
          key: const Key('seller-feedback-resubmitted'),
          color: ServicePayColors.info,
          icon: Icons.published_with_changes_rounded,
          title: 'Resubmitted, awaiting review',
          body: 'Your changes were sent for a new review.',
          footnote: 'Previous feedback (${sellerFormatDate(state.reviewedAt)}): '
              '${state.decisionLabel}'
              '${state.reason == null ? '' : '. ${state.reason}'}',
        );
      case SellerFeedbackKind.current:
        final approved = state.decision == 'APPROVE_PRODUCT';
        return _Panel(
          key: const Key('seller-feedback-current'),
          color: approved
              ? ServicePayColors.success
              : state.decision == 'SUSPEND_PRODUCT' ||
                      state.decision == 'REJECT_PRODUCT'
                  ? ServicePayColors.danger
                  : ServicePayColors.warning,
          icon: approved
              ? Icons.verified_outlined
              : Icons.feedback_outlined,
          title: '${state.decisionLabel} on ${sellerFormatDate(state.reviewedAt)}',
          body: state.reason ??
              (approved ? 'Visible to customers.' : 'No reason was recorded.'),
          footnote: state.needsAction
              ? 'Edit the product and resubmit to request a new review.'
              : null,
        );
    }
  }
}

class _Panel extends StatelessWidget {
  const _Panel({
    super.key,
    required this.color,
    required this.icon,
    required this.title,
    required this.body,
    this.footnote,
  });

  final Color color;
  final IconData icon;
  final String title;
  final String body;
  final String? footnote;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: color.withValues(alpha: 0.10),
        borderRadius: BorderRadius.circular(14),
        border: Border(left: BorderSide(color: color, width: 3)),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(icon, color: color, size: 20),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(title,
                    style: TextStyle(
                        color: color, fontWeight: FontWeight.w800)),
                const SizedBox(height: 3),
                Text(body,
                    style: const TextStyle(
                        color: ServicePayColors.ink, height: 1.35)),
                if (footnote != null) ...[
                  const SizedBox(height: 6),
                  Text(footnote!,
                      style: const TextStyle(
                          color: ServicePayColors.muted,
                          fontSize: 12.5,
                          height: 1.35)),
                ],
              ],
            ),
          ),
        ],
      ),
    );
  }
}
