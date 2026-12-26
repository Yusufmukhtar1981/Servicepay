import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:servicepay_app/widgets/delivery_actions.dart';

void main() {
  for (final Size size in const <Size>[Size(320, 640), Size(768, 1024), Size(1440, 900)]) {
    testWidgets('delivery cards fit ${size.width.toInt()}px and every action is reachable', (WidgetTester tester) async {
      tester.view.physicalSize = size;
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final List<String> chosen = <String>[];
      const List<String> labels = <String>['View Details', 'Assign Rider', 'Update Status', 'Print Receipt', 'Print Waybill', 'Print Parcel Label', 'Download PDF', 'Share Receipt', 'Share Tracking Link'];
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: DeliveryCardGrid(children: <Widget>[
              for (int i = 0; i < 4; i++)
                Card(
                  child: Column(children: <Widget>[
                    Text('SP-DELIVERY-WITH-A-VERY-LONG-TRACKING-NUMBER-$i'),
                    DeliveryActionsMenu(actions: <DeliveryAction>[for (final String label in labels) DeliveryAction(label, Icons.print, () => chosen.add(label))]),
                  ]),
                ),
            ]),
          ),
        ),
      ));
      expect(tester.takeException(), isNull);
      for (final Element e in find.byType(Card).evaluate()) {
        final Rect r = tester.getRect(find.byWidget(e.widget));
        expect(r.right, lessThanOrEqualTo(size.width));
      }
      await tester.tap(find.text('Actions').first);
      await tester.pumpAndSettle();
      for (final String label in labels) {
        expect(find.text(label), findsOneWidget);
      }
      await tester.ensureVisible(find.text('Share Tracking Link'));
      await tester.tap(find.text('Share Tracking Link'));
      await tester.pumpAndSettle();
      expect(chosen, <String>['Share Tracking Link']);
    });
  }
}
