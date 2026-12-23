import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:servicepay_app/widgets/prohibited_items_compliance.dart';

void main() {
  testWidgets('ProhibitedItemsDeclarationCheckbox starts unchecked and displays exact English and Hausa text',
      (WidgetTester tester) async {
    bool accepted = false;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: StatefulBuilder(
            builder: (context, setState) => ProhibitedItemsDeclarationCheckbox(
              value: accepted,
              onChanged: (v) => setState(() => accepted = v),
            ),
          ),
        ),
      ),
    );

    final Checkbox box = tester.widget<Checkbox>(
      find.byKey(const Key('prohibited-items-declaration-checkbox')),
    );
    expect(box.value, isFalse);
    expect(
      find.textContaining('I confirm that my package does not contain any illegal or prohibited items'),
      findsOneWidget,
    );
    expect(
      find.textContaining('Na tabbatar cewa kayana ba su ƙunshi wani abu da doka ta hana ba'),
      findsOneWidget,
    );

    await tester.tap(find.byKey(const Key('prohibited-items-declaration-checkbox')));
    await tester.pumpAndSettle();
    expect(accepted, isTrue);
  });

  testWidgets('ProhibitedItemsReceiptDisclaimer renders bold red heading and both languages with Hausa characters',
      (WidgetTester tester) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: Scaffold(
          body: ProhibitedItemsReceiptDisclaimer(),
        ),
      ),
    );

    expect(find.byKey(const Key('prohibited-items-receipt-disclaimer')), findsOneWidget);
    final Text heading = tester.widget<Text>(
      find.text('IMPORTANT NOTICE / MUHIMMIYAR SANARWA'),
    );
    expect(heading.style?.color, const Color(0xFFB91C1C));
    expect(heading.style?.fontWeight, FontWeight.w800);
    expect(
      find.textContaining('ServicePay strictly prohibits the transportation of illegal'),
      findsOneWidget,
    );
    expect(
      find.textContaining('ServicePay ba ta ɗaukar kayan haram'),
      findsOneWidget,
    );
    expect(
      find.textContaining('ƙunshi irin waɗannan kayan za a ƙi ɗaukarsa'),
      findsOneWidget,
    );
  });
}
