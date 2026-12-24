import 'package:flutter/material.dart';

import 'aggregator/onboarding_api.dart';
import 'aggregator/onboarding_widgets.dart';

/// An Aggregator's own customers and onboarding history.
class MyCustomersScreen extends StatefulWidget {
  const MyCustomersScreen({super.key, this.initialTab = 0, this.api});
  final int initialTab;
  final OnboardingApi? api;

  @override
  State<MyCustomersScreen> createState() => _MyCustomersScreenState();
}

class _MyCustomersScreenState extends State<MyCustomersScreen> {
  late final OnboardingApi api = widget.api ?? OnboardingApi();
  final TextEditingController search = TextEditingController();
  String activity = '';
  DateTimeRange? range;
  int page = 1;
  int total = 0;
  bool loading = true;
  String error = '';
  String activationUrl = '';
  List<Map<String, dynamic>> rows = <Map<String, dynamic>>[];
  late int tab = widget.initialTab;
  int _request = 0;

  @override
  void initState() {
    super.initState();
    load();
  }

  @override
  void dispose() {
    search.dispose();
    super.dispose();
  }

  String _day(DateTime value) => value.toIso8601String().substring(0, 10);

  Future<void> load({int to = 1}) async {
    final int request = ++_request;
    setState(() {
      loading = true;
      error = '';
      page = to;
    });
    try {
      final Map<String, dynamic> result =
          await api.get(tab == 0 ? 'customers' : 'history', <String, String>{
        'page': '$to',
        if (tab == 0 && search.text.trim().isNotEmpty)
          'search': search.text.trim(),
        if (tab == 0 && activity.isNotEmpty) 'activity': activity,
        if (range != null) 'from': _day(range!.start),
        if (range != null) 'to': _day(range!.end),
      });
      if (!mounted || request != _request) return;
      setState(() {
        rows = ((result[tab == 0 ? 'customers' : 'invitations'] as List?) ??
                <dynamic>[])
            .map((dynamic item) => Map<String, dynamic>.from(item as Map))
            .toList();
        total = (result['total'] as num?)?.toInt() ?? rows.length;
        activationUrl = result['activationUrl']?.toString() ?? activationUrl;
        loading = false;
      });
    } catch (failure) {
      if (!mounted || request != _request) return;
      setState(() {
        rows = <Map<String, dynamic>>[];
        total = 0;
        error = failure.toString();
        loading = false;
      });
    }
  }

  Future<void> pickRange() async {
    final DateTimeRange? picked = await showDateRangePicker(
      context: context,
      firstDate: DateTime(2024),
      lastDate: DateTime.now(),
      initialDateRange: range,
    );
    if (picked == null) return;
    range = picked;
    load();
  }

  Future<void> cancel(Map<String, dynamic> row) async {
    try {
      await api.post('invitations/${row['id']}/cancel');
      load(to: page);
    } catch (failure) {
      if (mounted) onboardingMessage(context, failure.toString());
    }
  }

  String _date(dynamic value) {
    final DateTime? parsed = DateTime.tryParse(value?.toString() ?? '');
    return parsed == null ? '' : _day(parsed.toLocal());
  }

  Widget customerTile(Map<String, dynamic> row) => Card(
        child: ListTile(
          title: Text(row['fullName']?.toString() ?? ''),
          subtitle: Text(
              '${row['phone'] ?? ''} · ${row['lga'] ?? ''}\nRegistered ${_date(row['createdAt'])} · ${row['successfulTransactions'] ?? 0} successful · ${naira(row['transactionVolume'])}'),
          isThreeLine: true,
          trailing: Text(
            row['activity'] == 'ACTIVE' ? 'Active' : 'Inactive',
            style: TextStyle(
              color: row['activity'] == 'ACTIVE'
                  ? onboardingGreen
                  : const Color(0xFF667085),
              fontWeight: FontWeight.w800,
            ),
          ),
        ),
      );

  Widget invitationTile(Map<String, dynamic> row) {
    final bool pending = row['status'] == 'PENDING';
    final String status = <String, String>{
          'PENDING': 'Waiting for customer',
          'ACTIVATED': 'Activated',
          'CANCELLED': 'Cancelled',
          'EXPIRED': 'Expired',
        }[row['status']] ??
        '';
    return Card(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(4, 4, 4, 4),
        child: Column(children: <Widget>[
          ListTile(
            title: Text('${row['firstName']} ${row['lastName']}'),
            subtitle: Text(
                '${row['phone']} · ${row['lga']}\n$status · ${_date(row['createdAt'])}'),
            isThreeLine: true,
          ),
          if (pending)
            OverflowBar(alignment: MainAxisAlignment.end, children: <Widget>[
              TextButton(
                  onPressed: () => copyText(
                      context, activationUrl, 'Activation link copied.'),
                  child: const Text('Copy link')),
              TextButton(
                  onPressed: () => shareActivation(
                      context, row['phone'].toString(), activationUrl),
                  child: const Text('WhatsApp')),
              TextButton(
                  onPressed: () => cancel(row), child: const Text('Cancel')),
            ]),
        ]),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final int pages = total == 0 ? 1 : (total / 25).ceil();
    return Scaffold(
      backgroundColor: const Color(0xFFF7F9FB),
      appBar: AppBar(
        title: const Text('My Customers'),
        backgroundColor: onboardingDarkGreen,
        foregroundColor: Colors.white,
      ),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: <Widget>[
          OnboardNewCustomerButton(onDone: load),
          const SizedBox(height: 12),
          SegmentedButton<int>(
            segments: const <ButtonSegment<int>>[
              ButtonSegment<int>(value: 0, label: Text('Customers')),
              ButtonSegment<int>(value: 1, label: Text('Onboarding History')),
            ],
            selected: <int>{tab},
            onSelectionChanged: (Set<int> value) {
              tab = value.first;
              load();
            },
          ),
          const SizedBox(height: 12),
          if (tab == 0) ...<Widget>[
            TextField(
              controller: search,
              textInputAction: TextInputAction.search,
              onSubmitted: (_) => load(),
              decoration: InputDecoration(
                labelText: 'Search name or phone',
                border: const OutlineInputBorder(),
                suffixIcon: IconButton(
                    tooltip: 'Search',
                    onPressed: load,
                    icon: const Icon(Icons.search_rounded)),
              ),
            ),
            const SizedBox(height: 8),
          ],
          Wrap(spacing: 8, runSpacing: 6, children: <Widget>[
            if (tab == 0)
              for (final MapEntry<String, String> option
                  in const <String, String>{
                'All': '',
                'Active': 'ACTIVE',
                'Inactive': 'INACTIVE'
              }.entries)
                ChoiceChip(
                  label: Text(option.key),
                  selected: activity == option.value,
                  onSelected: (_) {
                    activity = option.value;
                    load();
                  },
                ),
            ActionChip(
              avatar: const Icon(Icons.date_range_rounded, size: 18),
              label: Text(range == null
                  ? 'Registration date'
                  : '${_day(range!.start)} to ${_day(range!.end)}'),
              onPressed: pickRange,
            ),
            if (range != null)
              ActionChip(
                  label: const Text('Clear date'),
                  onPressed: () {
                    range = null;
                    load();
                  }),
          ]),
          const SizedBox(height: 8),
          if (loading)
            const Padding(
                padding: EdgeInsets.all(24),
                child: Center(child: CircularProgressIndicator()))
          else if (error.isNotEmpty) ...<Widget>[
            Text(error, textAlign: TextAlign.center),
            TextButton(
                onPressed: () => load(to: page), child: const Text('Retry')),
          ] else if (rows.isEmpty)
            const Padding(
                padding: EdgeInsets.all(24),
                child: Text('Nothing to show yet.',
                    textAlign: TextAlign.center))
          else
            for (final Map<String, dynamic> row in rows)
              tab == 0 ? customerTile(row) : invitationTile(row),
          if (!loading && pages > 1)
            Row(
              mainAxisAlignment: MainAxisAlignment.center,
              children: <Widget>[
                IconButton(
                    tooltip: 'Previous page',
                    onPressed: page > 1 ? () => load(to: page - 1) : null,
                    icon: const Icon(Icons.chevron_left)),
                Text('Page $page of $pages'),
                IconButton(
                    tooltip: 'Next page',
                    onPressed: page < pages ? () => load(to: page + 1) : null,
                    icon: const Icon(Icons.chevron_right)),
              ],
            ),
        ],
      ),
    );
  }
}
