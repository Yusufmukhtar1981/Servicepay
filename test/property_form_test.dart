import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

import 'package:servicepay_app/properties/properties_api.dart';
import 'package:servicepay_app/properties/properties_marketplace_screen.dart';
import 'package:servicepay_app/properties/property_agent_dashboard_screen.dart';
import 'package:servicepay_app/properties/property_details_screen.dart';
import 'package:servicepay_app/properties/property_theme.dart';
import 'package:servicepay_app/servicepay_theme.dart';

PropertiesApi _buildMockApi({
  required String accountType,
  required List<Map<String, dynamic>> submittedPayloads,
  int createStatusCode = 201,
  Map<String, dynamic>? createErrorBody,
}) {
  final MockClient client = MockClient((http.Request req) async {
    if (req.method == 'GET' && req.url.path.endsWith('/properties/agent/dashboard')) {
      return http.Response(
        jsonEncode(<String, dynamic>{
          'success': true,
          'data': <String, dynamic>{
            'registered': true,
            'agent': <String, dynamic>{
              'id': 'agent-1',
              'agentCode': accountType == 'OWNER' ? 'SPO-260001' : 'SPA-260001',
              'accountType': accountType,
              'fullName': accountType == 'OWNER' ? 'Owner Yusuf' : 'Agent Musa',
              'phone': '08031234567',
              'kycStatus': 'VERIFIED',
              'verificationBadge': accountType == 'AGENT',
              'publicListingEnabled': true,
            },
            'stats': <String, dynamic>{
              'activeListings': 0,
              'pendingListings': submittedPayloads.length,
              'rentedListings': 0,
              'soldListings': 0,
              'totalViews': 0,
              'totalInquiries': 0,
            },
            'listings': <Map<String, dynamic>>[],
            'inquiries': <Map<String, dynamic>>[],
            'payments': <Map<String, dynamic>>[],
            'pricing': <String, dynamic>{'paidListingsEnabled': false},
          },
        }),
        200,
        headers: <String, String>{'content-type': 'application/json'},
      );
    }

    if (req.method == 'POST' && req.url.path.endsWith('/properties')) {
      final Map<String, dynamic> body =
          Map<String, dynamic>.from(jsonDecode(req.body) as Map);
      submittedPayloads.add(body);
      if (createStatusCode >= 400) {
        return http.Response(
          jsonEncode(createErrorBody ??
              <String, dynamic>{
                'success': false,
                'code': 'SERVER_ERROR',
                'message': 'Database unavailable',
              }),
          createStatusCode,
          headers: <String, String>{'content-type': 'application/json'},
        );
      }
      return http.Response(
        jsonEncode(<String, dynamic>{
          'success': true,
          'data': <String, dynamic>{
            'id': 'prop-new-1',
            'status': body['saveAsDraft'] == true ? 'DRAFT' : 'PENDING_APPROVAL',
            ...body,
          },
        }),
        201,
        headers: <String, String>{'content-type': 'application/json'},
      );
    }

    return http.Response('{"success":false,"message":"Not found"}', 404);
  });

  return PropertiesApi(
    client: client,
    baseUrl: 'https://api.servicepay.ng/api',
    tokenLoader: () async => 'test-jwt-token',
  );
}

Future<void> _fillValidPropertyForm(WidgetTester tester) async {
  await tester.enterText(
    find.widgetWithText(TextField, 'Property Title *'),
    '3 Bedroom Flat in Wuse II',
  );
  await tester.enterText(
    find.widgetWithText(TextField, 'Price (₦) *'),
    '1,500,000',
  );
  await tester.enterText(
    find.widgetWithText(TextField, 'State *'),
    'FCT Abuja',
  );
  await tester.enterText(
    find.widgetWithText(TextField, 'City *'),
    'Abuja',
  );
  await tester.enterText(
    find.widgetWithText(TextField, 'Street / Estate Address *'),
    '14 Aminu Kano Crescent',
  );
  await tester.enterText(
    find.widgetWithText(TextField, 'Full Property Description *'),
    'Newly renovated 3 bedroom flat with 24/7 power, borehole, and security.',
  );
}

void main() {
  testWidgets(
    'AGENT phone viewport (360x640 + keyboard) has no overflow, validates missing fields, and submits formatted price',
    (WidgetTester tester) async {
      tester.view.physicalSize = const Size(360, 640);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final List<Map<String, dynamic>> payloads = <Map<String, dynamic>>[];
      final PropertiesApi api = _buildMockApi(
        accountType: 'AGENT',
        submittedPayloads: payloads,
      );

      await tester.pumpWidget(
        MaterialApp(
          home: MediaQuery(
            data: const MediaQueryData(
              size: Size(360, 640),
              viewInsets: EdgeInsets.only(bottom: 180),
            ),
            child: PropertyAgentDashboardScreen(api: api),
          ),
        ),
      );
      await tester.pumpAndSettle();

      await tester.tap(find.text('Add Property'));
      await tester.pumpAndSettle();

      // Modal opens cleanly with all bottom actions visible
      expect(find.text('Add New Property'), findsOneWidget);
      expect(find.text('Cancel'), findsOneWidget);
      expect(find.text('Save Draft'), findsOneWidget);
      expect(find.text('Submit for Approval'), findsOneWidget);
      expect(tester.takeException(), isNull);

      // Submit empty form -> visible in-modal validation error banner
      await tester.tap(find.text('Submit for Approval'));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('property_form_error_banner')), findsOneWidget);
      expect(find.textContaining('Property Title must be at least 5 characters'), findsOneWidget);
      expect(payloads, isEmpty);

      // Fill valid fields with formatted Naira symbol + commas (₦28,000,000) -> submits numeric 28000000
      await _fillValidPropertyForm(tester);
      await tester.enterText(
        find.widgetWithText(TextField, 'Price (₦) *'),
        '0',
      );
      await tester.tap(find.text('Submit for Approval'));
      await tester.pumpAndSettle();
      expect(find.textContaining('Enter a valid Price greater than 0'), findsOneWidget);
      expect(payloads, isEmpty);

      await tester.enterText(
        find.widgetWithText(TextField, 'Price (₦) *'),
        '₦28,000,000',
      );
      await tester.tap(find.text('Submit for Approval'));
      await tester.pumpAndSettle();

      expect(payloads.length, 1);
      expect(payloads.first['price'], 28000000.0);
      expect(payloads.first['saveAsDraft'], isNull);
      expect(find.text('Add New Property'), findsNothing);
    },
  );

  testWidgets(
    'OWNER can Save Draft and sees API HTTP 500 error visibly above the modal',
    (WidgetTester tester) async {
      tester.view.physicalSize = const Size(1024, 768);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      // Part A: Save Draft succeeds
      final List<Map<String, dynamic>> draftPayloads = <Map<String, dynamic>>[];
      final PropertiesApi okApi = _buildMockApi(
        accountType: 'OWNER',
        submittedPayloads: draftPayloads,
      );
      await tester.pumpWidget(
        MaterialApp(home: PropertyAgentDashboardScreen(api: okApi)),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.text('Add Property'));
      await tester.pumpAndSettle();
      await _fillValidPropertyForm(tester);
      await tester.tap(find.text('Save Draft'));
      await tester.pumpAndSettle();
      expect(draftPayloads.length, 1);
      expect(draftPayloads.first['saveAsDraft'], true);

      // Part B: API HTTP 500 error is shown visibly above the modal + inside banner
      final List<Map<String, dynamic>> failPayloads = <Map<String, dynamic>>[];
      final PropertiesApi failApi = _buildMockApi(
        accountType: 'OWNER',
        submittedPayloads: failPayloads,
        createStatusCode: 500,
        createErrorBody: <String, dynamic>{
          'success': false,
          'code': 'INTERNAL_ERROR',
          'message': 'Database write failed during property creation.',
        },
      );
      await tester.pumpWidget(
        MaterialApp(
          home: PropertyAgentDashboardScreen(
            key: const ValueKey<String>('owner-fail'),
            api: failApi,
          ),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.text('Add Property'));
      await tester.pumpAndSettle();
      await _fillValidPropertyForm(tester);
      await tester.tap(find.text('Submit for Approval'));
      await tester.pumpAndSettle();

      expect(find.text('Property Submission Failed'), findsOneWidget);
      expect(find.textContaining('HTTP 500'), findsAtLeastNWidgets(1));
      expect(
        find.textContaining('Database write failed during property creation.'),
        findsAtLeastNWidgets(1),
      );
      expect(find.byKey(const Key('property_form_error_banner')), findsOneWidget);
    },
  );

  testWidgets(
    'Under dark-green ServicePayTheme.customer(), Property Marketplace, Details, Dashboard, and multiline Description above 260px Android keyboard remain readable and unclipped',
    (WidgetTester tester) async {
      tester.view.physicalSize = const Size(360, 640);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final Map<String, dynamic> sampleProperty = <String, dynamic>{
        'id': 'prop-101',
        'propertyCode': 'SP-PROP-101',
        'title': '4 Bedroom Duplex in Maitama',
        'description': 'Spacious duplex with 24/7 power, tarred road, and modern kitchen.',
        'category': 'RENT_HOUSE',
        'transactionType': 'RENT',
        'price': 8500000,
        'paymentTerms': 'ANNUAL',
        'state': 'FCT Abuja',
        'city': 'Abuja',
        'neighborhood': 'Maitama',
        'address': '12 Nile Street',
        'bedrooms': 4,
        'bathrooms': 5,
        'furnishingStatus': 'FURNISHED',
        'features': <String>['24/7 Power', 'Borehole', 'Security'],
        'viewsCount': 42,
        'status': 'AVAILABLE',
        'isFavorite': false,
        'images': <Map<String, dynamic>>[],
        'createdAt': '2026-12-01T10:00:00.000Z',
        'agent': <String, dynamic>{
          'fullName': 'Agent Musa',
          'businessName': 'Musa Homes',
          'phone': '08031234567',
          'verificationBadge': true,
        },
      };

      final MockClient client = MockClient((http.Request req) async {
        if (req.method == 'GET' && req.url.path.endsWith('/properties')) {
          return http.Response(
            jsonEncode(<String, dynamic>{
              'success': true,
              'data': <String, dynamic>{
                'items': <Map<String, dynamic>>[sampleProperty],
                'total': 1,
                'pages': 1,
              },
            }),
            200,
            headers: <String, String>{'content-type': 'application/json'},
          );
        }
        if (req.method == 'GET' && req.url.path.endsWith('/properties/prop-101')) {
          return http.Response(
            jsonEncode(<String, dynamic>{
              'success': true,
              'data': sampleProperty,
            }),
            200,
            headers: <String, String>{'content-type': 'application/json'},
          );
        }
        if (req.method == 'GET' && req.url.path.endsWith('/properties/agent/dashboard')) {
          return http.Response(
            jsonEncode(<String, dynamic>{
              'success': true,
              'data': <String, dynamic>{
                'registered': true,
                'agent': <String, dynamic>{
                  'id': 'agent-1',
                  'agentCode': 'SPA-260001',
                  'accountType': 'AGENT',
                  'fullName': 'Agent Musa',
                  'phone': '08031234567',
                  'kycStatus': 'VERIFIED',
                  'verificationBadge': true,
                },
                'stats': <String, dynamic>{
                  'activeListings': 1,
                  'pendingListings': 0,
                  'rentedListings': 0,
                  'soldListings': 0,
                  'totalViews': 42,
                  'totalInquiries': 1,
                },
                'listings': <Map<String, dynamic>>[sampleProperty],
                'inquiries': <Map<String, dynamic>>[
                  <String, dynamic>{
                    '_id': 'inq-1',
                    'property': <String, dynamic>{'title': '4 Bedroom Duplex in Maitama'},
                    'senderDisplayName': 'Amina Bello',
                    'senderContactPhone': '08090001111',
                    'message': 'Is inspection available tomorrow morning?',
                    'agentReply': 'Yes, 10am works.',
                  },
                ],
                'payments': <Map<String, dynamic>>[
                  <String, dynamic>{
                    'paymentType': 'FEATURED_LISTING',
                    'reference': 'PROP-REF-01',
                    'amount': 15000,
                    'createdAt': '2026-12-01T10:00:00.000Z',
                  },
                ],
                'pricing': <String, dynamic>{
                  'paidListingsEnabled': true,
                  'basicListingFee': 5000,
                  'featuredListingFee': 15000,
                  'promotionalListingFee': 25000,
                  'premiumSubscriptionFee': 50000,
                },
              },
            }),
            200,
            headers: <String, String>{'content-type': 'application/json'},
          );
        }
        return http.Response('{"success":false,"message":"Not found"}', 404);
      });

      final PropertiesApi api = PropertiesApi(
        client: client,
        baseUrl: 'https://api.servicepay.ng/api',
        tokenLoader: () async => 'test-jwt-token',
      );

      // 1. Customer Marketplace under real dark-green ServicePayTheme.customer()
      await tester.pumpWidget(
        MaterialApp(
          theme: ServicePayTheme.customer(),
          home: ServicePayPropertiesScreen(api: api),
        ),
      );
      await tester.pumpAndSettle();

      final Card marketCard = tester.widget<Card>(find.byType(Card).first);
      expect(marketCard.color, PropertyColors.card);
      final Text titleText = tester.widget<Text>(find.text('4 Bedroom Duplex in Maitama'));
      expect(titleText.style?.color, PropertyColors.ink);
      expect(tester.takeException(), isNull);

      // 2. Property Details screen under real dark-green ServicePayTheme.customer()
      await tester.pumpWidget(
        MaterialApp(
          theme: ServicePayTheme.customer(),
          home: PropertyDetailsScreen(
            propertyId: 'prop-101',
            initialData: sampleProperty,
            api: api,
          ),
        ),
      );
      await tester.pumpAndSettle();
      final Text featureChipText = tester.widget<Text>(find.text('24/7 Power'));
      expect(featureChipText.style?.color, PropertyColors.successText);
      final Text statText = tester.widget<Text>(find.text('4 Bedrooms'));
      expect(statText.style?.color, PropertyColors.ink);
      expect(tester.takeException(), isNull);

      // 3. Agent & Owner Dashboard + Property Form with 260px Android keyboard
      // Place MediaQuery in MaterialApp.builder so dialogs receive real Android viewInsets.
      await tester.pumpWidget(
        MaterialApp(
          theme: ServicePayTheme.customer(),
          builder: (BuildContext ctx, Widget? child) => MediaQuery(
            data: MediaQuery.of(ctx).copyWith(
              size: const Size(360, 640),
              viewInsets: const EdgeInsets.only(bottom: 260),
            ),
            child: child!,
          ),
          home: PropertyAgentDashboardScreen(api: api),
        ),
      );
      await tester.pumpAndSettle();

      // Verify Listings tab card uses crisp white background and dark ink
      final Card listingCard = tester.widget<Card>(find.byType(Card).first);
      expect(listingCard.color, PropertyColors.card);
      expect(find.text('4 Bedroom Duplex in Maitama'), findsOneWidget);

      // Open Property Submission Form
      await tester.tap(find.text('Add Property'));
      await tester.pumpAndSettle();
      expect(find.text('Add New Property'), findsOneWidget);

      // Scroll to Full Property Description, tap to focus, enter long multiline text
      final Finder descFinder =
          find.widgetWithText(TextField, 'Full Property Description *');
      await tester.ensureVisible(descFinder);
      await tester.pumpAndSettle();
      await tester.tap(descFinder);
      await tester.pumpAndSettle();
      await tester.enterText(
        descFinder,
        'Line 1: Newly built 4 bedroom duplex in Maitama.\n'
        'Line 2: 24/7 power with solar inverter backup.\n'
        'Line 3: Treated borehole water and paved compound.\n'
        'Line 4: Fitted kitchen with heat extractor and security gatehouse.',
      );
      await tester.pumpAndSettle();

      // Verify Description field sits strictly above the 260px keyboard (640 - 260 = 380)
      final Rect descRect = tester.getRect(descFinder);
      expect(descRect.top, greaterThanOrEqualTo(0));
      expect(descRect.bottom, lessThanOrEqualTo(380.0));

      // Verify Submit button remains accessible by scrolling while keyboard is open
      final Finder submitFinder = find.text('Submit for Approval');
      await tester.ensureVisible(submitFinder);
      await tester.pumpAndSettle();
      final Rect submitRect = tester.getRect(submitFinder);
      expect(submitRect.bottom, lessThanOrEqualTo(380.0));
      expect(tester.takeException(), isNull);
    },
  );
}
