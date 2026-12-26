import 'package:flutter/material.dart';

/// One entry of the delivery Actions menu.
class DeliveryAction {
  const DeliveryAction(this.label, this.icon, this.onSelected);
  final String label;
  final IconData icon;
  final VoidCallback onSelected;
}

/// A single always-visible button that holds every action for a delivery.
class DeliveryActionsMenu extends StatelessWidget {
  const DeliveryActionsMenu({super.key, required this.actions});
  final List<DeliveryAction> actions;

  @override
  Widget build(BuildContext context) => PopupMenuButton<DeliveryAction>(
        tooltip: 'Delivery actions',
        onSelected: (DeliveryAction action) => action.onSelected(),
        itemBuilder: (_) => <PopupMenuEntry<DeliveryAction>>[
          for (final DeliveryAction action in actions)
            PopupMenuItem<DeliveryAction>(
              value: action,
              child: Row(children: <Widget>[
                Icon(action.icon, size: 18, color: const Color(0xFF0B6E4F)),
                const SizedBox(width: 10),
                Flexible(child: Text(action.label)),
              ]),
            ),
        ],
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
          decoration: BoxDecoration(
            color: const Color(0xFF0B6E4F),
            borderRadius: BorderRadius.circular(9),
          ),
          child: const Row(mainAxisSize: MainAxisSize.min, children: <Widget>[
            Text('Actions', style: TextStyle(color: Colors.white, fontWeight: FontWeight.w800)),
            Icon(Icons.arrow_drop_down, color: Colors.white, size: 20),
          ]),
        ),
      );
}

/// Lays delivery cards out in as many columns as fit; never scrolls sideways.
class DeliveryCardGrid extends StatelessWidget {
  const DeliveryCardGrid({super.key, required this.children});
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => LayoutBuilder(builder: (BuildContext context, BoxConstraints box) {
        const double gap = 10;
        final int columns = (box.maxWidth / 380).floor().clamp(1, 4);
        final double width = (box.maxWidth - gap * (columns - 1)) / columns;
        return Wrap(spacing: gap, runSpacing: gap, children: <Widget>[
          for (final Widget child in children) SizedBox(width: width, child: child),
        ]);
      });
}

Future<void> showDeliveryDetails(BuildContext context, Map<String, dynamic> order) {
  String join(List<Object?> values) => values.map((Object? v) => '${v ?? ''}'.trim()).where((String v) => v.isNotEmpty).join(' • ');
  final Map<String, String> rows = <String, String>{
    'Status': join(<Object?>[order['status']]).replaceAll('_', ' '),
    'Payment': join(<Object?>[order['paymentStatus'], order['paymentMethod']]),
    'Sender': join(<Object?>[order['senderName'], order['senderPhone']]),
    'Pickup': join(<Object?>[order['pickupAddress'], order['pickupLga'], order['pickupState']]),
    'Receiver': join(<Object?>[order['receiverName'], order['receiverPhone']]),
    'Destination': join(<Object?>[order['deliveryAddress'], order['deliveryLga'], order['deliveryState']]),
    'Parcel': join(<Object?>[order['packageName'], order['packageDescription']]),
    'Rider': join(<Object?>[order['riderName'], order['riderPhone']]),
    'Fee': order['deliveryFee'] == null ? '' : '₦${order['deliveryFee']}',
  };
  return showDialog<void>(
    context: context,
    builder: (BuildContext context) => AlertDialog(
      title: Text('${order['trackingNumber'] ?? 'Delivery'}'),
      content: SizedBox(
        width: 420,
        child: SingleChildScrollView(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: <Widget>[
            for (final MapEntry<String, String> row in rows.entries)
              if (row.value.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.only(bottom: 10),
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: <Widget>[
                    Text(row.key, style: const TextStyle(fontSize: 11.5, color: Color(0xFF64748B))),
                    SelectableText(row.value),
                  ]),
                ),
          ]),
        ),
      ),
      actions: <Widget>[TextButton(onPressed: () => Navigator.pop(context), child: const Text('Close'))],
    ),
  );
}
