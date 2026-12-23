import 'package:flutter/material.dart';

/// Official ServicePay Delivery & Logistics bilingual prohibited-items compliance constants.
class ProhibitedItemsCompliance {
  static const String declarationVersion = '2026-12-prohibited-items-v1';

  static const String disclaimerHeading =
      'IMPORTANT NOTICE / MUHIMMIYAR SANARWA';

  static const String disclaimerEnglish =
      'ServicePay strictly prohibits the transportation of illegal, prohibited or unlawful items. Any delivery order containing such items will be rejected. Customers are solely responsible for the contents of their packages and any legal consequences arising from false declarations or illegal shipments, subject to applicable law.';

  static const String disclaimerHausa =
      'ServicePay ba ta ɗaukar kayan haram ko duk wani kaya da doka ta hana. Duk wani odar da ya ƙunshi irin waɗannan kayan za a ƙi ɗaukarsa. Abokin ciniki ne ke da alhakin kayan da ya bayar da kuma duk wata matsalar shari\'a da ta taso sakamakon bayar da bayanan ƙarya ko aika kayan da doka ta hana, bisa tanadin doka.';

  static const String declarationEnglish =
      'I confirm that my package does not contain any illegal or prohibited items, and I accept responsibility for its contents.';

  static const String declarationHausa =
      'Na tabbatar cewa kayana ba su ƙunshi wani abu da doka ta hana ba, kuma na amince da ɗaukar alhakin abubuwan da ke cikinsu.';

  static const String requiredErrorMessage =
      'Please accept the prohibited-items declaration before submitting your delivery order.';
}

/// Mandatory unchecked bilingual prohibited-items acceptance checkbox.
class ProhibitedItemsDeclarationCheckbox extends StatelessWidget {
  const ProhibitedItemsDeclarationCheckbox({
    super.key,
    required this.value,
    required this.onChanged,
    this.isStaffOrder = false,
  });

  final bool value;
  final ValueChanged<bool> onChanged;
  final bool isStaffOrder;

  @override
  Widget build(BuildContext context) {
    return Container(
      key: const Key('prohibited-items-declaration-box'),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: const Color(0xFFFEF2F2),
        borderRadius: BorderRadius.circular(12),
        border: Border.all(
          color: value ? const Color(0xFF0B6E4F) : const Color(0xFFDC2626),
          width: 1.2,
        ),
      ),
      child: InkWell(
        onTap: () => onChanged(!value),
        borderRadius: BorderRadius.circular(8),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Checkbox(
              key: const Key('prohibited-items-declaration-checkbox'),
              value: value,
              activeColor: const Color(0xFF0B6E4F),
              onChanged: (checked) => onChanged(checked == true),
            ),
            const SizedBox(width: 4),
            Expanded(
              child: Padding(
                padding: const EdgeInsets.only(top: 6),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      isStaffOrder
                          ? 'CUSTOMER PROHIBITED-ITEMS DECLARATION (Confirm customer acceptance)'
                          : ProhibitedItemsCompliance.disclaimerHeading,
                      style: const TextStyle(
                        color: Color(0xFFB91C1C),
                        fontSize: 12,
                        fontWeight: FontWeight.w800,
                        letterSpacing: 0.25,
                      ),
                    ),
                    const SizedBox(height: 6),
                    const Text.rich(
                      TextSpan(
                        style: TextStyle(
                          color: Color(0xFF1F2937),
                          fontSize: 12.5,
                          height: 1.4,
                        ),
                        children: [
                          TextSpan(
                            text: 'English: ',
                            style: TextStyle(fontWeight: FontWeight.w700),
                          ),
                          TextSpan(
                            text: ProhibitedItemsCompliance.declarationEnglish,
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(height: 4),
                    const Text.rich(
                      TextSpan(
                        style: TextStyle(
                          color: Color(0xFF1F2937),
                          fontSize: 12.5,
                          height: 1.4,
                        ),
                        children: [
                          TextSpan(
                            text: 'Hausa: ',
                            style: TextStyle(fontWeight: FontWeight.w700),
                          ),
                          TextSpan(
                            text: ProhibitedItemsCompliance.declarationHausa,
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Bold-red-heading bilingual disclaimer displayed at the bottom of every Delivery & Logistics receipt.
class ProhibitedItemsReceiptDisclaimer extends StatelessWidget {
  const ProhibitedItemsReceiptDisclaimer({super.key, this.compact = false});

  final bool compact;

  @override
  Widget build(BuildContext context) {
    final double headingSize = compact ? 10.5 : 11.5;
    final double bodySize = compact ? 9.8 : 10.8;
    return Container(
      key: const Key('prohibited-items-receipt-disclaimer'),
      width: double.infinity,
      margin: EdgeInsets.only(top: compact ? 10 : 14),
      padding: EdgeInsets.all(compact ? 8 : 10),
      decoration: BoxDecoration(
        color: const Color(0xFFFEF2F2),
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: const Color(0xFFDC2626), width: 1),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            ProhibitedItemsCompliance.disclaimerHeading,
            style: TextStyle(
              color: const Color(0xFFB91C1C),
              fontSize: headingSize,
              fontWeight: FontWeight.w800,
              letterSpacing: 0.3,
            ),
          ),
          const SizedBox(height: 4),
          Text.rich(
            TextSpan(
              style: TextStyle(
                color: const Color(0xFF1F2937),
                fontSize: bodySize,
                height: 1.38,
              ),
              children: const [
                TextSpan(
                  text: 'English: ',
                  style: TextStyle(fontWeight: FontWeight.w700),
                ),
                TextSpan(text: ProhibitedItemsCompliance.disclaimerEnglish),
              ],
            ),
          ),
          const SizedBox(height: 4),
          Text.rich(
            TextSpan(
              style: TextStyle(
                color: const Color(0xFF1F2937),
                fontSize: bodySize,
                height: 1.38,
              ),
              children: const [
                TextSpan(
                  text: 'Hausa: ',
                  style: TextStyle(fontWeight: FontWeight.w700),
                ),
                TextSpan(text: ProhibitedItemsCompliance.disclaimerHausa),
              ],
            ),
          ),
        ],
      ),
    );
  }
}
