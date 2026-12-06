import 'package:flutter/material.dart';

import '../servicepay_theme.dart';
import 'magic_assistant.dart';
import 'magic_conversation.dart';
import '../services/magic_api.dart';

/// Conversation thread, live service list and the review/confirmation guard.
class MagicAssistantPanel extends StatelessWidget {
  const MagicAssistantPanel({super.key, required this.controller});
  final MagicAssistantController controller;

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: controller,
      builder: (BuildContext context, _) => _body(context),
    );
  }

  Widget _body(BuildContext context) {
    final MagicAssistantController c = controller;
    final TextTheme tt = Theme.of(context).textTheme;
    final List<Widget> children = <Widget>[];

    if (c.loadingCatalogue) {
      children.add(Semantics(
        label: c.t('Loading services', 'Ana loda sabis'),
        child: const Padding(
          padding: EdgeInsets.only(top: 16),
          child: LinearProgressIndicator(minHeight: 3),
        ),
      ));
    } else if (c.catalogue == null) {
      children.add(_Card(children: <Widget>[
        Text(
          c.catalogueError ??
              c.t('Magic services are not loaded.', 'Ba a loda sabis ba.'),
          key: const Key('magic-catalogue-error'),
          style: const TextStyle(color: ServicePayColors.danger),
        ),
        const SizedBox(height: 6),
        Text(
            c.t('No service is shown as available until ServicePay confirms it.',
                'Ba a nuna sabis a matsayin mai aiki har sai ServicePay ya tabbatar.'),
            style: tt.bodyMedium),
        const SizedBox(height: 10),
        OutlinedButton.icon(
          key: const Key('magic-catalogue-retry'),
          onPressed: c.loadCatalogue,
          icon: const Icon(Icons.refresh_rounded),
          label: Text(c.t('Try again', 'Sake gwadawa')),
        ),
      ]));
    }

    if (c.messages.isNotEmpty) {
      children.add(Padding(
        padding: const EdgeInsets.only(top: 16),
        child: Semantics(
          liveRegion: true,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: <Widget>[
              for (final MagicMessage m in c.messages)
                _Bubble(
                  message: m,
                  speakLabel: c.t('Read aloud', 'Karanta da murya'),
                  onSpeak: m.fromCustomer ||
                          c.speech == null ||
                          !c.speech!.supported
                      ? null
                      : () => c.speakMessage(m),
                ),
            ],
          ),
        ),
      ));
    }

    if (c.planChoices.isNotEmpty) {
      children.add(_Card(children: <Widget>[
        Text(c.t('Live plans', 'Tsare-tsare na yanzu'), style: tt.titleMedium),
        const SizedBox(height: 8),
        Wrap(spacing: 8, runSpacing: 8, children: <Widget>[
          for (final Map<String, dynamic> p in c.planChoices)
            ActionChip(
              key: Key('magic-plan-${magicPlanCode(p)}'),
              label: Text(
                  '${magicPlanName(p)}  NGN ${_money(magicPrice(p['price']))}'),
              onPressed: c.busy ? null : () => c.choosePlan(p),
            ),
        ]),
      ]));
    }

    if (c.readyForReview && c.service != null) {
      children.add(_review(context, c, tt));
    }

    if (c.catalogue != null && c.conversation.handler == null) {
      children.add(_services(c, tt));
    }

    if (c.messages.isNotEmpty) {
      children.add(Align(
        alignment: Alignment.centerLeft,
        child: TextButton.icon(
          key: const Key('magic-restart'),
          onPressed: c.busy ? null : c.restart,
          icon: const Icon(Icons.restart_alt_rounded),
          label: Text(c.t('Start over', 'Fara sabo')),
        ),
      ));
    }

    return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch, children: children);
  }

  Widget _services(MagicAssistantController c, TextTheme tt) {
    final List<MagicService> on = c.availableServices;
    final List<MagicService> off = c.unavailableServices;
    return _Card(children: <Widget>[
      Text(c.t('Available now', 'Akwai yanzu'), style: tt.titleMedium),
      const SizedBox(height: 8),
      if (on.isEmpty)
        Text(c.t('No Magic services are available right now.',
            'Babu sabis na Magic yanzu.'), style: tt.bodyMedium)
      else
        Wrap(spacing: 8, runSpacing: 8, children: <Widget>[
          for (final MagicService s in on)
            ActionChip(
              key: Key('magic-service-${s.id}'),
              label: Text(s.label(c.hausa)),
              onPressed: c.busy ? null : () => c.selectService(s),
            ),
        ]),
      if (off.isNotEmpty) ...<Widget>[
        const SizedBox(height: 12),
        Text(c.t('Not available', 'Ba ya aiki'), style: tt.labelMedium),
        const SizedBox(height: 6),
        for (final MagicService s in off)
          Padding(
            padding: const EdgeInsets.only(bottom: 4),
            child: Text(
              '${s.label(c.hausa)}${s.reason.isEmpty ? '' : ' - ${s.reason}'}',
              key: Key('magic-unavailable-${s.id}'),
              style: const TextStyle(color: ServicePayColors.disabled),
            ),
          ),
      ],
    ]);
  }

  Widget _review(
      BuildContext context, MagicAssistantController c, TextTheme tt) {
    final MagicHandler h = c.conversation.handler!;
    final Map<String, String> s = c.conversation.slots;
    final bool financial = magicFinancialHandlers.contains(h);
    final List<MapEntry<String, String>> rows = <MapEntry<String, String>>[
      MapEntry<String, String>(c.t('Service', 'Sabis'), c.service!.label(c.hausa)),
      if (s['network'] != null) MapEntry<String, String>(c.t('Network', 'Network'), s['network']!),
      if (s['phone'] != null) MapEntry<String, String>(c.t('Recipient', 'Mai karba'), s['phone']!),
      if (c.matchedPlan != null) ...<MapEntry<String, String>>[
        MapEntry<String, String>(c.t('Plan', 'Tsari'), magicPlanName(c.matchedPlan!)),
        MapEntry<String, String>(c.t('Catalogue price', 'Farashi'),
            'NGN ${_money(magicPrice(c.matchedPlan!['price']))}'),
      ],
      if (h == MagicHandler.airtime && s['amount'] != null)
        MapEntry<String, String>(c.t('Amount', 'Kudi'), 'NGN ${s['amount']}'),
      if (h == MagicHandler.delivery) ...<MapEntry<String, String>>[
        MapEntry<String, String>(c.t('Pickup', 'Dauka'), s['pickupAddress'] ?? ''),
        MapEntry<String, String>(c.t('Deliver to', 'Kai zuwa'), s['deliveryAddress'] ?? ''),
        MapEntry<String, String>(c.t('Recipient', 'Mai karba'),
            '${s['receiverName'] ?? ''}, ${s['receiverPhone'] ?? ''}'),
        MapEntry<String, String>(c.t('Package', 'Kaya'), s['packageDescription'] ?? ''),
      ],
      if (h == MagicHandler.marketplace && s['query'] != null)
        MapEntry<String, String>(c.t('Search', 'Nema'), s['query']!),
    ];
    return _Card(children: <Widget>[
      Text(c.t('Review', 'Dubawa'), style: tt.titleMedium),
      const SizedBox(height: 8),
      for (final MapEntry<String, String> r in rows)
        Padding(
          padding: const EdgeInsets.only(bottom: 6),
          child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: <Widget>[
            SizedBox(
                width: 120,
                child: Text(r.key, style: tt.labelMedium)),
            Expanded(child: Text(r.value, style: tt.bodyLarge)),
          ]),
        ),
      if (financial) ...<Widget>[
        const SizedBox(height: 4),
        Text(
            c.t('The final total, transaction PIN and result are handled by the secure ServicePay screen. Nothing is paid until you confirm there.',
                'Jimillar karshe, PIN da sakamako ana yin su a shafin ServicePay mai tsaro. Ba a biya komai har sai ka tabbatar a can.'),
            style: tt.bodyMedium),
        Material(
          type: MaterialType.transparency,
          child: CheckboxListTile(
            key: const Key('magic-review-confirm'),
            contentPadding: EdgeInsets.zero,
            controlAffinity: ListTileControlAffinity.leading,
            value: c.reviewed,
            onChanged: c.busy ? null : (bool? v) => c.setReviewed(v ?? false),
            title: Text(c.t('These details are correct', 'Bayanan nan daidai ne'),
                style: tt.bodyLarge),
          ),
        ),
      ],
      const SizedBox(height: 8),
      FilledButton.icon(
        key: const Key('magic-launch'),
        onPressed: c.canLaunch ? c.launch : null,
        icon: Icon(financial ? Icons.lock_outline_rounded : Icons.arrow_forward_rounded),
        label: Text(financial
            ? c.t('Continue to secure confirmation', 'Ci gaba zuwa tabbatarwa mai tsaro')
            : c.t('Open', 'Bude')),
      ),
    ]);
  }

  static String _money(double v) =>
      v == v.roundToDouble() ? v.toStringAsFixed(0) : v.toStringAsFixed(2);
}

class _Bubble extends StatelessWidget {
  const _Bubble({required this.message, this.onSpeak, this.speakLabel = ''});
  final MagicMessage message;
  final VoidCallback? onSpeak;
  final String speakLabel;

  @override
  Widget build(BuildContext context) {
    final bool me = message.fromCustomer;
    return Align(
      alignment: me ? Alignment.centerRight : Alignment.centerLeft,
      child: Container(
        constraints: const BoxConstraints(maxWidth: 420),
        margin: const EdgeInsets.only(bottom: 8),
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
        decoration: BoxDecoration(
          color: me ? ServicePayColors.brand : ServicePayColors.surface,
          borderRadius: BorderRadius.only(
            topLeft: const Radius.circular(16),
            topRight: const Radius.circular(16),
            bottomLeft: Radius.circular(me ? 16 : 4),
            bottomRight: Radius.circular(me ? 4 : 16),
          ),
          border: Border.all(
              color: me ? ServicePayColors.brand : ServicePayColors.border),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Flexible(
              child: Text(message.text,
                  style: const TextStyle(
                      color: ServicePayColors.ink, height: 1.35)),
            ),
            if (onSpeak != null)
              IconButton(
                key: const Key('magic-speak'),
                tooltip: speakLabel,
                visualDensity: VisualDensity.compact,
                onPressed: onSpeak,
                icon: const Icon(Icons.volume_up_rounded, size: 20),
              ),
          ],
        ),
      ),
    );
  }
}

class _Card extends StatelessWidget {
  const _Card({required this.children});
  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    return Container(
      margin: const EdgeInsets.only(top: 16),
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: ServicePayColors.surface,
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: ServicePayColors.border),
      ),
      child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch, children: children),
    );
  }
}
