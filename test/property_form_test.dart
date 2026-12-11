import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

import 'package:servicepay_app/properties/properties_api.dart';
import 'package:servicepay_app/properties/property_agent_dashboard_screen.dart';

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

      // Fill valid fields with comma-formatted price -> submits numeric 1500000
      await _fillValidPropertyForm(tester);
      await tester.tap(find.text('Submit for Approval'));
      await tester.pumpAndSettle();

      expect(payloads.length, 1);
      expect(payloads.first['price'], 1500000.0);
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
}
