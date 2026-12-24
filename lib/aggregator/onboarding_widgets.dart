import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:url_launcher/url_launcher.dart';

import '../create_customer_screen.dart';
import '../my_customers_screen.dart';
import 'onboarding_api.dart';

const Color onboardingGreen = Color(0xFF08783E);
const Color onboardingDarkGreen = Color(0xFF004E2C);

void onboardingMessage(BuildContext context, String message) {
  ScaffoldMessenger.of(context)
    ..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(message)));
}

Future<void> copyText(BuildContext context, String value, String done) async {
  await Clipboard.setData(ClipboardData(text: value));
  if (context.mounted) onboardingMessage(context, done);
}

/// Opens WhatsApp to the customer with the activation page. The link carries
/// no secret: the customer still needs the SMS code sent to their own phone.
Future<void> shareActivation(
    BuildContext context, String phone, String url) async {
  final String international =
      phone.startsWith('0') ? '234${phone.substring(1)}' : phone;
  final Uri uri = Uri.parse('https://wa.me/$international').replace(
      queryParameters: <String, String>{
        'text':
            'Activate your ServicePay account here and create your own passcode and PIN: $url'
      });
  bool opened = false;
  try {
    opened = await launchUrl(uri, mode: LaunchMode.externalApplication);
  } catch (_) {}
  if (!opened && context.mounted) {
    await copyText(context, url, 'Activation link copied.');
  }
}

String naira(dynamic value) {
  final double amount = value is num ? value.toDouble() : 0;
  final List<String> parts = amount.toStringAsFixed(2).split('.');
  final String whole = parts.first
      .replaceAll(RegExp(r'\B(?=(\d{3})+(?!\d))'), ',');
  return '₦$whole.${parts.last}';
}

class OnboardNewCustomerButton extends StatelessWidget {
  const OnboardNewCustomerButton({super.key, this.onDone});
  final VoidCallback? onDone;

  @override
  Widget build(BuildContext context) => SizedBox(
        width: double.infinity,
        child: FilledButton.icon(
          style: FilledButton.styleFrom(
            backgroundColor: onboardingGreen,
            foregroundColor: Colors.white,
            minimumSize: const Size.fromHeight(56),
          ),
          onPressed: () async {
            await Navigator.of(context).push<bool>(MaterialPageRoute<bool>(
                builder: (_) => const CreateCustomerScreen()));
            onDone?.call();
          },
          icon: const Icon(Icons.person_add_alt_1_rounded),
          label: const Text('Onboard New Customer',
              style: TextStyle(fontSize: 16, fontWeight: FontWeight.w800)),
        ),
      );
}

/// Onboarding section of the Aggregator dashboard.
class AggregatorOnboardingPanel extends StatefulWidget {
  const AggregatorOnboardingPanel({super.key, this.api});
  final OnboardingApi? api;

  @override
  State<AggregatorOnboardingPanel> createState() =>
      _AggregatorOnboardingPanelState();
}

class _AggregatorOnboardingPanelState extends State<AggregatorOnboardingPanel> {
  late final OnboardingApi api = widget.api ?? OnboardingApi();
  Map<String, dynamic>? summary;
  String referralLink = '';
  String error = '';

  @override
  void initState() {
    super.initState();
    load();
  }

  Future<void> load() async {
    try {
      final Map<String, dynamic> result = await api.get('summary');
      final Map<String, dynamic> referral = await api.get('referral');
      if (!mounted) return;
      setState(() {
        summary = Map<String, dynamic>.from(result['summary'] as Map);
        referralLink = referral['referralLink']?.toString() ?? '';
        error = '';
      });
    } catch (failure) {
      if (mounted) setState(() => error = failure.toString());
    }
  }

  void open(int tab) {
    Navigator.of(context)
        .push<void>(MaterialPageRoute<void>(
            builder: (_) => MyCustomersScreen(initialTab: tab)))
        .then((_) => load());
  }

  Widget stat(String label, String key, {bool money = false}) {
    final dynamic value = summary?[key];
    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: const Color(0xFFD5E8DD)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(label,
              style: const TextStyle(color: Color(0xFF475467), fontSize: 12)),
          const SizedBox(height: 6),
          Text(
            value == null ? '—' : (money ? naira(value) : '$value'),
            style: const TextStyle(
                color: onboardingDarkGreen,
                fontSize: 19,
                fontWeight: FontWeight.w900),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Image.asset('assets/image/servicepay_logo.png',
            height: 56, semanticLabel: 'ServicePay logo'),
        const SizedBox(height: 12),
        OnboardNewCustomerButton(onDone: load),
        const SizedBox(height: 14),
        if (error.isNotEmpty)
          Row(children: <Widget>[
            Expanded(
                child: Text(error,
                    style: const TextStyle(color: Color(0xFFB42318)))),
            TextButton(onPressed: load, child: const Text('Retry')),
          ]),
        LayoutBuilder(builder: (BuildContext context, BoxConstraints box) {
          final double width = (box.maxWidth - 10) / 2;
          return Wrap(
            spacing: 10,
            runSpacing: 10,
            children: <Widget>[
              for (final Widget card in <Widget>[
                stat('Total Customers Onboarded', 'totalOnboarded'),
                stat("Today's Onboarding", 'onboardedToday'),
                stat('Active Customers', 'activeCustomers'),
                stat('Inactive Customers', 'inactiveCustomers'),
                stat('Customers with Successful Transactions',
                    'customersWithTransactions'),
                stat('Total Transaction Volume', 'transactionVolume',
                    money: true),
              ])
                SizedBox(width: width, child: card),
            ],
          );
        }),
        const SizedBox(height: 6),
        const Text('Active means a successful transaction in the last 30 days.',
            style: TextStyle(color: Color(0xFF667085), fontSize: 11)),
        const SizedBox(height: 10),
        Wrap(spacing: 10, runSpacing: 8, children: <Widget>[
          OutlinedButton.icon(
              onPressed: () => open(0),
              icon: const Icon(Icons.groups_rounded),
              label: const Text('View customers')),
          OutlinedButton.icon(
              onPressed: () => open(1),
              icon: const Icon(Icons.history_rounded),
              label: Text(
                  'Onboarding History${(summary?['pendingActivations'] ?? 0) == 0 ? '' : ' (${summary!['pendingActivations']} pending)'}')),
        ]),
        const SizedBox(height: 12),
        if (referralLink.isNotEmpty)
          Card(
            color: const Color(0xFFEAF8F0),
            child: ListTile(
              title: const Text('Unique Referral Link',
                  style: TextStyle(
                      color: onboardingDarkGreen, fontWeight: FontWeight.w800)),
              subtitle: SelectableText(referralLink,
                  style: const TextStyle(color: Color(0xFF344054))),
              trailing: IconButton(
                tooltip: 'Copy referral link',
                icon: const Icon(Icons.copy_rounded, color: onboardingGreen),
                onPressed: () =>
                    copyText(context, referralLink, 'Referral link copied.'),
              ),
            ),
          ),
      ],
    );
  }
}
