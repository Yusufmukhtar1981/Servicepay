import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:servicepay_app/properties/properties_api.dart';
import 'package:servicepay_app/properties/properties_marketplace_screen.dart';

http.Response _json(int status, Map<String, Object?> body) =>
    http.Response(jsonEncode(body), status);

void main() {
  testWidgets(
      'ServicePayPropertiesScreen renders categories, listings, details, favorites, and inquiries',
      (WidgetTester tester) async {
    final List<String> paths = <String>[];
    final MockClient client = MockClient((http.Request req) async {
      paths.add('${req.method} ${req.url.path}?${req.url.query}');
      if (req.method == 'GET' && req.url.path.endsWith('/properties')) {
        return _json(200, <String, Object?>{
          'success': true,
          'data': <String, Object?>{
            'items': <Map<String, Object?>>[
              <String, Object?>{
                'id': '65f1a2b3c4d5e6f7a8b9c001',
                'propertyCode': 'SPP-26ABC1',
                'title': '3 Bedroom Luxury Flat in Nassarawa GRA',
                'description': 'Spacious 3 bedroom flat with 24/7 power and gated security.',
                'category': 'RENT_HOUSE',
                'transactionType': 'RENT',
                'state': 'Kano',
                'city': 'Kano',
                'lga': 'Nassarawa',
                'neighborhood': 'Nassarawa GRA',
                'address': '14 Lodge Road',
                'price': 2500000,
                'paymentTerms': 'ANNUAL',
                'bedrooms': 3,
                'bathrooms': 3,
                'furnishingStatus': 'SEMI_FURNISHED',
                'features': <String>['24/7 Power', 'Borehole'],
                'images': const <Map<String, Object?>>[],
                'status': 'AVAILABLE',
                'availabilityStatus': 'AVAILABLE',
                'verificationStatus': 'APPROVED',
                'viewsCount': 42,
                'isFavorite': false,
                'createdAt': '2026-12-10T10:00:00.000Z',
                'agent': <String, Object?>{
                  'id': 'a1',
                  'fullName': 'Ibrahim Sani',
                  'businessName': 'Arewa Homes',
                  'phone': '08031234567',
                  'whatsappNumber': '08031234567',
                  'verificationBadge': true,
                },
              },
            ],
            'page': 1,
            'limit': 20,
            'total': 1,
            'pages': 1,
          },
        });
      }
      if (req.method == 'GET' && req.url.path.endsWith('/properties/65f1a2b3c4d5e6f7a8b9c001')) {
        return _json(200, <String, Object?>{
          'success': true,
          'data': <String, Object?>{
            'id': '65f1a2b3c4d5e6f7a8b9c001',
            'propertyCode': 'SPP-26ABC1',
            'title': '3 Bedroom Luxury Flat in Nassarawa GRA',
            'description': 'Spacious 3 bedroom flat with 24/7 power and gated security.',
            'category': 'RENT_HOUSE',
            'transactionType': 'RENT',
            'state': 'Kano',
            'city': 'Kano',
            'address': '14 Lodge Road',
            'price': 2500000,
            'paymentTerms': 'ANNUAL',
            'bedrooms': 3,
            'bathrooms': 3,
            'features': <String>['24/7 Power', 'Borehole'],
            'images': const <Map<String, Object?>>[],
            'viewsCount': 43,
            'isFavorite': false,
            'agent': <String, Object?>{
              'id': 'a1',
              'fullName': 'Ibrahim Sani',
              'businessName': 'Arewa Homes',
              'phone': '08031234567',
              'verificationBadge': true,
            },
          },
        });
      }
      if (req.method == 'POST' && req.url.path.endsWith('/favorite')) {
        return _json(200, <String, Object?>{
          'success': true,
          'data': <String, Object?>{'isFavorite': true},
        });
      }
      return _json(404, <String, Object?>{'success': false});
    });

    final PropertiesApi api = PropertiesApi(
      client: client,
      tokenLoader: () async => 'test-customer-jwt',
    );

    await tester.binding.setSurfaceSize(const Size(1280, 900));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    addTearDown(client.close);

    await tester.pumpWidget(MaterialApp(home: ServicePayPropertiesScreen(api: api)));
    await tester.pumpAndSettle();

    expect(find.text('ServicePay Properties'), findsOneWidget);
    expect(find.text('3 Bedroom Luxury Flat in Nassarawa GRA'), findsOneWidget);
    expect(find.text('Verified Agent'), findsOneWidget);

    // Filter by Rent a House category
    await tester.tap(find.byKey(const Key('properties_cat_RENT_HOUSE')));
    await tester.pumpAndSettle();
    expect(paths.any((p) => p.contains('category=RENT_HOUSE')), isTrue);

    // Open Property Details
    await tester.tap(find.text('3 Bedroom Luxury Flat in Nassarawa GRA'));
    await tester.pumpAndSettle();
    expect(find.text('Property Description'), findsOneWidget);
    expect(find.text('Send Inquiry'), findsOneWidget);
    expect(find.text('WhatsApp'), findsOneWidget);
    expect(find.text('Call Agent'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}
