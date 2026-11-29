import 'dart:convert';
import 'dart:typed_data';

import 'package:http/http.dart' as http;
import 'package:http_parser/http_parser.dart';

import '../../services/session_store.dart';

const int maxProductPhotos = 6;
const int maxProductPhotoBytes = 5 * 1024 * 1024;

typedef SellerTokenReader = Future<String?> Function();

/// Detects JPEG, PNG or WebP from the file signature, ignoring the name.
/// Returns the MIME subtype or null for anything else.
String? detectProductPhotoFormat(Uint8List bytes) {
  if (bytes.length >= 3 &&
      bytes[0] == 0xFF &&
      bytes[1] == 0xD8 &&
      bytes[2] == 0xFF) {
    return 'jpeg';
  }
  if (bytes.length >= 8 &&
      bytes[0] == 0x89 &&
      bytes[1] == 0x50 &&
      bytes[2] == 0x4E &&
      bytes[3] == 0x47 &&
      bytes[4] == 0x0D &&
      bytes[5] == 0x0A &&
      bytes[6] == 0x1A &&
      bytes[7] == 0x0A) {
    return 'png';
  }
  if (bytes.length >= 12 &&
      bytes[0] == 0x52 &&
      bytes[1] == 0x49 &&
      bytes[2] == 0x46 &&
      bytes[3] == 0x46 &&
      bytes[8] == 0x57 &&
      bytes[9] == 0x45 &&
      bytes[10] == 0x42 &&
      bytes[11] == 0x50) {
    return 'webp';
  }
  return null;
}

/// Device-side checks. The server repeats them; passing here never means a
/// photo is approved.
String? validateProductPhoto(Uint8List bytes, String filename) {
  final label = filename.isEmpty ? 'This photo' : '"$filename"';
  if (bytes.isEmpty) return '$label is empty.';
  if (bytes.length > maxProductPhotoBytes) {
    return '$label is larger than 5 MB.';
  }
  if (detectProductPhotoFormat(bytes) == null) {
    return '$label is not a JPEG, PNG or WebP image.';
  }
  return null;
}

class ProductPhotoUpload {
  const ProductPhotoUpload({
    required this.imageUrl,
    required this.uploadToken,
    this.width,
    this.height,
    this.bytes,
    this.format,
  });

  final String imageUrl;
  final String uploadToken;
  final int? width;
  final int? height;
  final int? bytes;
  final String? format;
}

/// One entry in the merchant's ordered photo list. Either an image already
/// stored on the product, or a local file that is (or will be) uploaded.
/// A successful upload result is cached here so retries never re-upload.
class SellerPhoto {
  SellerPhoto.existing(String url)
      : id = 'existing:$url',
        existingUrl = url,
        bytes = null,
        filename = '';

  SellerPhoto.local({
    required this.id,
    required Uint8List this.bytes,
    required this.filename,
  }) : existingUrl = null;

  final String id;
  final String? existingUrl;
  final Uint8List? bytes;
  final String filename;
  ProductPhotoUpload? uploaded;
  bool uploading = false;
  String? error;

  bool get isExisting => existingUrl != null;
  bool get needsUpload => !isExisting && uploaded == null;
  String? get finalUrl => existingUrl ?? uploaded?.imageUrl;
}

class SellerApiException implements Exception {
  SellerApiException(this.message, {this.statusCode});
  final String message;
  final int? statusCode;
  bool get isConflict => statusCode == 409;
  @override
  String toString() => message;
}

class SellerProductApi {
  SellerProductApi({
    http.Client? client,
    SellerTokenReader? tokenReader,
    this.baseUrl = 'https://api.servicepay.ng/api/marketplace',
  })  : _client = client ?? http.Client(),
        _tokenReader = tokenReader ?? SessionStore.readToken;

  final http.Client _client;
  final SellerTokenReader _tokenReader;
  final String baseUrl;

  Future<String> _token() async {
    final token = (await _tokenReader())?.trim() ?? '';
    if (token.isEmpty) {
      throw SellerApiException(
          'Your login session has expired. Please sign in again.');
    }
    return token;
  }

  Map<String, dynamic> _decodeOrFail(http.Response response, String fallback) {
    dynamic body;
    try {
      body = response.body.isEmpty ? {} : jsonDecode(response.body);
    } catch (_) {
      body = null;
    }
    final ok = response.statusCode >= 200 &&
        response.statusCode < 300 &&
        body is Map &&
        body['success'] == true;
    if (!ok) {
      throw SellerApiException(
        body is Map ? '${body['message'] ?? fallback}' : fallback,
        statusCode: response.statusCode,
      );
    }
    return Map<String, dynamic>.from(body);
  }

  Future<ProductPhotoUpload> uploadPhoto(SellerPhoto photo) async {
    final bytes = photo.bytes;
    if (bytes == null) throw SellerApiException('No photo data to upload.');
    final format = detectProductPhotoFormat(bytes);
    if (format == null) {
      throw SellerApiException('Only JPEG, PNG or WebP photos can be used.');
    }
    final token = await _token();
    final request =
        http.MultipartRequest('POST', Uri.parse('$baseUrl/products/image'));
    request.headers['Authorization'] = 'Bearer $token';
    request.files.add(http.MultipartFile.fromBytes(
      'image',
      bytes,
      filename: photo.filename.isEmpty
          ? 'marketplace-product.$format'
          : photo.filename,
      contentType: MediaType('image', format),
    ));
    final streamed =
        await _client.send(request).timeout(const Duration(seconds: 60));
    final response = await http.Response.fromStream(streamed);
    final body =
        _decodeOrFail(response, 'Unable to upload the product photo.');
    final url = '${body['imageUrl'] ?? ''}'.trim();
    final uploadToken = '${body['uploadToken'] ?? ''}'.trim();
    if (url.isEmpty || uploadToken.isEmpty) {
      throw SellerApiException(
          'Photo storage did not confirm this upload. Try again.');
    }
    int? n(dynamic v) => v == null ? null : int.tryParse('$v');
    return ProductPhotoUpload(
      imageUrl: url,
      uploadToken: uploadToken,
      width: n(body['width']),
      height: n(body['height']),
      bytes: n(body['bytes']),
      format: body['format']?.toString(),
    );
  }

  /// Uploads pending photos one at a time, caching each success on the photo.
  /// Stops at the first failure; already-uploaded photos are skipped later.
  Future<void> uploadPending(
    List<SellerPhoto> photos, {
    void Function()? onProgress,
  }) async {
    for (final photo in photos) {
      if (!photo.needsUpload) continue;
      photo
        ..uploading = true
        ..error = null;
      onProgress?.call();
      try {
        photo.uploaded = await uploadPhoto(photo);
      } catch (error) {
        photo.error = error is SellerApiException
            ? error.message
            : 'Upload failed. Check your connection and retry.';
        rethrow;
      } finally {
        photo.uploading = false;
        onProgress?.call();
      }
    }
  }

  Future<Map<String, dynamic>> createProduct(Map<String, dynamic> body) async {
    final token = await _token();
    final response = await _client.post(
      Uri.parse('$baseUrl/products'),
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer $token',
      },
      body: jsonEncode(body),
    );
    return _decodeOrFail(response, 'Unable to add product.');
  }

  Future<Map<String, dynamic>> updateProduct(
      String productId, Map<String, dynamic> body) async {
    final token = await _token();
    final response = await _client.patch(
      Uri.parse('$baseUrl/products/$productId'),
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer $token',
      },
      body: jsonEncode(body),
    );
    return _decodeOrFail(response, 'Unable to update product.');
  }
}

/// Ordered image URLs for the product, primary first.
List<String> productImageUrls(Map<String, dynamic> product) {
  final out = <String>[];
  void add(dynamic v) {
    final s = '${v ?? ''}'.trim();
    if (s.isNotEmpty && !out.contains(s)) out.add(s);
  }

  add(product['imageUrl']);
  final urls = product['imageUrls'];
  if (urls is List) urls.forEach(add);
  return out;
}

/// Small Cloudinary preview for list thumbnails; other URLs unchanged.
String sellerThumbnailUrl(String url, int width) {
  const marker = '/image/upload/';
  final uri = Uri.tryParse(url);
  if (uri == null ||
      uri.scheme != 'https' ||
      uri.host != 'res.cloudinary.com' ||
      !url.contains(marker)) {
    return url;
  }
  final i = url.indexOf(marker) + marker.length;
  return '${url.substring(0, i)}c_limit,w_$width,q_auto,f_auto/${url.substring(i)}';
}
