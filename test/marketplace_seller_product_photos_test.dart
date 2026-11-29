import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:image_picker/image_picker.dart';
import 'package:servicepay_app/marketplace/seller_products/seller_product_api.dart';
import 'package:servicepay_app/marketplace/seller_products/seller_product_editor_screen.dart';
import 'package:servicepay_app/marketplace/seller_products/seller_review_feedback.dart';

// Fixtures only: minimal byte headers, not real photos.
Uint8List _png() => Uint8List.fromList(
    [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0]);
Uint8List _jpeg() => Uint8List.fromList([0xFF, 0xD8, 0xFF, 0xE0, 0, 0]);
Uint8List _webp() => Uint8List.fromList(
    [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);

XFile _file(String name, Uint8List bytes) =>
    XFile.fromData(bytes, name: name);

class _Server {
  int uploads = 0;
  final failUploadAt = <int>{};
  int saveFailures = 0;
  final saves = <http.Request>[];
  int saveStatus = 200;

  SellerProductApi api() => SellerProductApi(
        baseUrl: 'http://preview/api/marketplace',
        tokenReader: () async => 'session-token',
        client: MockClient((req) async {
          expect(req.headers['Authorization'], 'Bearer session-token');
          if (req.url.path.endsWith('/products/image')) {
            uploads++;
            if (failUploadAt.remove(uploads)) {
              return http.Response(
                  jsonEncode({'success': false, 'message': 'Storage busy'}),
                  503);
            }
            return http.Response(
                jsonEncode({
                  'success': true,
                  'imageUrl': 'https://res.cloudinary.com/sp/image/upload/u$uploads.jpg',
                  'assetId': 'a$uploads',
                  'uploadToken': 'tok$uploads',
                  'width': 1200,
                  'height': 900,
                  'bytes': 200000,
                  'format': 'jpg',
                }),
                200);
          }
          saves.add(req);
          if (saveFailures > 0) {
            saveFailures--;
            return http.Response(
                jsonEncode({'success': false, 'message': 'Database busy'}),
                500);
          }
          if (saveStatus == 409) {
            return http.Response(
                jsonEncode({'success': false, 'message': 'Stale'}), 409);
          }
          return http.Response(
              jsonEncode({'success': true, 'product': {}}), 200);
        }),
      );
}

Future<void> _open(WidgetTester tester, Widget editor) async {
  tester.view.physicalSize = const Size(390, 1600);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(MaterialApp(
    home: Builder(
      builder: (context) => Scaffold(
        body: Center(
          child: TextButton(
            onPressed: () => Navigator.of(context)
                .push(MaterialPageRoute<bool>(builder: (_) => editor)),
            child: const Text('open'),
          ),
        ),
      ),
    ),
  ));
  await tester.tap(find.text('open'));
  await tester.pumpAndSettle();
}

Future<void> _tapSubmit(WidgetTester tester) async {
  await tester.ensureVisible(find.byKey(const Key('seller-submit')));
  await tester.tap(find.byKey(const Key('seller-submit')));
  await tester.pumpAndSettle();
}

void main() {
  group('photo validation', () {
    test('signatures are checked, not filenames', () {
      expect(detectProductPhotoFormat(_png()), 'png');
      expect(detectProductPhotoFormat(_jpeg()), 'jpeg');
      expect(detectProductPhotoFormat(_webp()), 'webp');
      expect(validateProductPhoto(Uint8List.fromList([1, 2, 3, 4]), 'x.jpg'),
          contains('not a JPEG'));
      expect(validateProductPhoto(Uint8List(0), 'a.png'), contains('empty'));
      final big = Uint8List(maxProductPhotoBytes + 1)
        ..setAll(0, _jpeg());
      expect(validateProductPhoto(big, 'big.jpg'), contains('5 MB'));
    });
  });

  group('review feedback state', () {
    test('resubmitted is distinguished from current feedback', () {
      final resub = SellerReviewState.of({
        'status': 'PENDING',
        'reviewRevision': 3,
        'review': {
          'decision': 'REQUEST_BETTER_IMAGE',
          'reason': 'Too dark',
          'reviewedRevision': 2
        },
      });
      expect(resub.kind, SellerFeedbackKind.resubmitted);
      final current = SellerReviewState.of({
        'status': 'PENDING',
        'reviewRevision': 2,
        'review': {
          'decision': 'REQUEST_BETTER_IMAGE',
          'reason': 'Too dark',
          'reviewedRevision': 2
        },
      });
      expect(current.kind, SellerFeedbackKind.current);
      expect(current.needsAction, isTrue);
      expect(SellerReviewState.of({'status': 'PENDING', 'reviewRevision': 0})
          .kind, SellerFeedbackKind.awaitingFirstReview);
    });
  });

  testWidgets('feedback panel shows decision, reason and date',
      (tester) async {
    await tester.pumpWidget(const MaterialApp(
      home: Scaffold(
        body: SellerReviewFeedback(product: {
          'status': 'REJECTED',
          'reviewRevision': 1,
          'review': {
            'decision': 'REJECT_PRODUCT',
            'reason': 'Photo shows a different product.',
            'reviewedAt': '2025-04-11T09:30:00Z',
            'reviewedRevision': 1,
          },
        }),
      ),
    ));
    expect(find.textContaining('Rejected on'), findsOneWidget);
    expect(find.textContaining('2025'), findsOneWidget);
    expect(find.text('Photo shows a different product.'), findsOneWidget);
  });

  testWidgets('multi-select caps at six, rejects invalid, reorders primary',
      (tester) async {
    final server = _Server();
    await _open(
      tester,
      SellerProductEditorScreen(
        api: server.api(),
        pickImages: () async => [
          for (var i = 0; i < 6; i++) _file('p$i.jpg', _jpeg()),
          _file('fake.jpg', Uint8List.fromList([1, 2, 3])),
          _file('extra.png', _png()),
        ],
      ),
    );
    await tester.tap(find.byKey(const Key('seller-add-photos')));
    await tester.pumpAndSettle();
    expect(find.text('6 of 6'), findsOneWidget);
    expect(find.byKey(const Key('seller-add-photos')), findsNothing);
    expect(find.textContaining('Only 6 photos are allowed'), findsOneWidget);

    await tester.tap(find.byKey(const Key('seller-remove-photo-5')));
    await tester.pumpAndSettle();
    expect(find.text('5 of 6'), findsOneWidget);
    await tester.tap(find.byKey(const Key('seller-primary-photo-2')));
    await tester.pumpAndSettle();
    expect(find.text('Primary'), findsOneWidget);
  });

  testWidgets('create uploads sequentially and caches successes across retry',
      (tester) async {
    final server = _Server()
      ..failUploadAt.add(2)
      ..saveFailures = 1;
    await _open(
      tester,
      SellerProductEditorScreen(
        api: server.api(),
        pickImages: () async => [
          _file('a.jpg', _jpeg()),
          _file('b.png', _png()),
          _file('c.webp', _webp()),
        ],
      ),
    );
    await tester.tap(find.byKey(const Key('seller-add-photos')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('seller-title')), 'Shea Butter 500g');
    await tester.enterText(find.byKey(const Key('seller-price')), '4750');
    await tester.enterText(find.byKey(const Key('seller-stock')), '22');

    await _tapSubmit(tester); // upload 2 fails
    expect(server.uploads, 2);
    expect(find.textContaining('Storage busy'), findsOneWidget);
    expect(server.saves, isEmpty);

    await _tapSubmit(tester); // b retried, c uploaded, save fails
    expect(server.uploads, 4);
    expect(server.saves.length, 1);
    expect(find.textContaining('Database busy'), findsOneWidget);

    await _tapSubmit(tester); // no re-upload, save succeeds
    expect(server.uploads, 4);
    expect(server.saves.length, 2);
    final body = jsonDecode(server.saves.last.body) as Map;
    expect(server.saves.last.method, 'POST');
    expect(body['stock'], 22);
    expect((body['imageUrls'] as List).length, 3);
    expect(body['imageUrls'][0], endsWith('u1.jpg'));
    expect(body['imageUploads'], [
      {'imageUrl': 'https://res.cloudinary.com/sp/image/upload/u1.jpg', 'uploadToken': 'tok1'},
      {'imageUrl': 'https://res.cloudinary.com/sp/image/upload/u3.jpg', 'uploadToken': 'tok3'},
      {'imageUrl': 'https://res.cloudinary.com/sp/image/upload/u4.jpg', 'uploadToken': 'tok4'},
    ]);
    expect(find.byType(SellerProductEditorScreen), findsNothing);
  });

  testWidgets('resubmission PATCHes revision, keeps existing photos, '
      'sends only new uploads and never stock', (tester) async {
    final server = _Server();
    const existing = 'https://res.cloudinary.com/sp/image/upload/old.jpg';
    await _open(
      tester,
      SellerProductEditorScreen(
        api: server.api(),
        product: const {
          '_id': 'prod9',
          'title': 'Kampala Shirt',
          'price': 9000,
          'stock': 5,
          'status': 'PENDING',
          'reviewRevision': 2,
          'imageUrl': existing,
          'imageUrls': [existing],
          'review': {
            'decision': 'REQUEST_BETTER_IMAGE',
            'reason': 'Show the collar clearly please.',
            'reviewedAt': '2025-05-01T12:00:00Z',
            'reviewedRevision': 2,
          },
        },
        pickImages: () async => [_file('collar.jpg', _jpeg())],
      ),
    );
    expect(find.text('Show the collar clearly please.'), findsOneWidget);
    expect(find.text('1 of 6'), findsOneWidget);
    final stock = tester.widget<TextField>(find.byKey(const Key('seller-stock')));
    expect(stock.enabled, isFalse);

    await tester.tap(find.byKey(const Key('seller-add-photos')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('seller-primary-photo-1')));
    await tester.pumpAndSettle();
    await _tapSubmit(tester);

    final req = server.saves.single;
    expect(req.method, 'PATCH');
    expect(req.url.path, '/api/marketplace/products/prod9');
    final body = jsonDecode(req.body) as Map;
    expect(body['expectedRevision'], 2);
    expect(body['resubmit'], true);
    expect(body.containsKey('stock'), isFalse);
    expect(body['imageUrls'],
        ['https://res.cloudinary.com/sp/image/upload/u1.jpg', existing]);
    expect(body['imageUploads'], [
      {'imageUrl': 'https://res.cloudinary.com/sp/image/upload/u1.jpg', 'uploadToken': 'tok1'}
    ]);
  });

  testWidgets('resubmission conflict explains refresh instead of retrying',
      (tester) async {
    final server = _Server()..saveStatus = 409;
    await _open(
      tester,
      SellerProductEditorScreen(
        api: server.api(),
        product: const {
          '_id': 'prod9',
          'title': 'Kampala Shirt',
          'price': 9000,
          'status': 'SUSPENDED',
          'reviewRevision': 2,
          'imageUrl': 'https://res.cloudinary.com/sp/image/upload/old.jpg',
        },
      ),
    );
    expect(find.textContaining('stays suspended'), findsOneWidget);
    await _tapSubmit(tester);
    expect(server.saves.length, 1);
    expect(find.textContaining('changed since you opened it'), findsOneWidget);
  });
}
