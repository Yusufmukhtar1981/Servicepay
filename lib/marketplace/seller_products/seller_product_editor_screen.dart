import 'package:flutter/material.dart';
import 'package:image_picker/image_picker.dart';

import '../../servicepay_theme.dart';
import 'seller_photo_manager.dart';
import 'seller_product_api.dart';
import 'seller_review_feedback.dart';

typedef SellerImagePicker = Future<List<XFile>> Function();

Future<List<XFile>> defaultSellerImagePicker() => ImagePicker().pickMultiImage(
      imageQuality: 88,
      maxWidth: 2000,
      maxHeight: 2000,
    );

/// Create a product, or correct and resubmit an existing one for review.
/// Pops `true` after the server confirms a save.
class SellerProductEditorScreen extends StatefulWidget {
  const SellerProductEditorScreen({
    super.key,
    this.product,
    this.api,
    this.pickImages,
  });

  /// Null for a new product.
  final Map<String, dynamic>? product;
  final SellerProductApi? api;
  final SellerImagePicker? pickImages;

  @override
  State<SellerProductEditorScreen> createState() =>
      _SellerProductEditorScreenState();
}

class _SellerProductEditorScreenState extends State<SellerProductEditorScreen> {
  late final SellerProductApi _api = widget.api ?? SellerProductApi();
  late final SellerImagePicker _pick =
      widget.pickImages ?? defaultSellerImagePicker;

  final _title = TextEditingController();
  final _description = TextEditingController();
  final _category = TextEditingController();
  final _price = TextEditingController();
  final _stock = TextEditingController();

  final List<SellerPhoto> _photos = [];
  int _localCounter = 0;
  bool _saving = false;
  String? _error;

  bool get _isEdit => widget.product != null;
  String get _status =>
      '${widget.product?['status'] ?? 'PENDING'}'.toUpperCase();

  @override
  void initState() {
    super.initState();
    final p = widget.product;
    if (p != null) {
      _title.text = '${p['title'] ?? ''}';
      _description.text = '${p['description'] ?? ''}';
      _category.text = '${p['category'] ?? ''}';
      _price.text = '${p['price'] ?? ''}';
      _stock.text = '${p['stock'] ?? 0}';
      _photos.addAll(productImageUrls(p).map(SellerPhoto.existing));
    }
  }

  @override
  void dispose() {
    for (final c in [_title, _description, _category, _price, _stock]) {
      c.dispose();
    }
    super.dispose();
  }

  void _toast(String m) {
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(m)));
  }

  Future<void> _addPhotos() async {
    if (_saving) return;
    final room = maxProductPhotos - _photos.length;
    if (room <= 0) {
      _toast('You can add up to $maxProductPhotos photos.');
      return;
    }
    List<XFile> picked;
    try {
      picked = await _pick();
    } catch (_) {
      _toast('Unable to open your photos. Check photo permissions.');
      return;
    }
    if (picked.isEmpty) return;
    final problems = <String>[];
    var added = 0;
    for (final file in picked) {
      if (added >= room) {
        problems.add('Only $maxProductPhotos photos are allowed; '
            '${picked.length - picked.indexOf(file)} were not added.');
        break;
      }
      final bytes = await file.readAsBytes();
      final name = file.name.trim();
      final problem = validateProductPhoto(bytes, name);
      if (problem != null) {
        problems.add(problem);
        continue;
      }
      _photos.add(SellerPhoto.local(
        id: 'local:${_localCounter++}',
        bytes: bytes,
        filename: name,
      ));
      added++;
    }
    if (!mounted) return;
    setState(() {});
    if (problems.isNotEmpty) _toast(problems.join(' '));
  }

  void _remove(SellerPhoto photo) => setState(() => _photos.remove(photo));

  void _makePrimary(SellerPhoto photo) => setState(() {
        _photos
          ..remove(photo)
          ..insert(0, photo);
      });

  int get _cachedUploads =>
      _photos.where((p) => !p.isExisting && p.uploaded != null).length;

  Future<void> _submit() async {
    if (_saving) return;
    final title = _title.text.trim();
    final price = double.tryParse(_price.text.trim().replaceAll(',', ''));
    if (title.isEmpty || price == null || price <= 0) {
      setState(() => _error = 'Enter a product name and a valid price.');
      return;
    }
    if (_photos.isEmpty) {
      setState(() => _error = 'Add at least one product photo.');
      return;
    }
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      await _api.uploadPending(_photos, onProgress: () {
        if (mounted) setState(() {});
      });
      final imageUrls = _photos.map((p) => p.finalUrl!).toList();
      final imageUploads = _photos
          .where((p) => !p.isExisting && p.uploaded != null)
          .map((p) => {
                'imageUrl': p.uploaded!.imageUrl,
                'uploadToken': p.uploaded!.uploadToken,
              })
          .toList();
      final fields = <String, dynamic>{
        'title': title,
        'description': _description.text.trim(),
        'category': _category.text.trim(),
        'price': price,
        'imageUrl': imageUrls.first,
        'imageUrls': imageUrls,
        'imageUploads': imageUploads,
      };
      if (_isEdit) {
        final id = '${widget.product!['_id'] ?? widget.product!['id'] ?? ''}';
        await _api.updateProduct(id, {
          ...fields,
          'expectedRevision':
              int.tryParse('${widget.product!['reviewRevision'] ?? 0}') ?? 0,
          'resubmit': true,
        });
      } else {
        await _api.createProduct({
          ...fields,
          'stock': int.tryParse(_stock.text.trim()) ?? 0,
        });
      }
      if (!mounted) return;
      Navigator.of(context).pop(true);
    } on SellerApiException catch (e) {
      setState(() => _error = e.isConflict
          ? 'This product changed since you opened it, possibly after a new '
              'review. Go back, refresh and check the latest feedback.'
          : e.message);
    } catch (_) {
      setState(() =>
          _error = 'Unable to save. Check your connection and try again.');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  InputDecoration _decoration(String label, {String? helper}) =>
      InputDecoration(
        labelText: label,
        helperText: helper,
        helperMaxLines: 2,
        border: OutlineInputBorder(borderRadius: BorderRadius.circular(14)),
      );

  @override
  Widget build(BuildContext context) {
    final cached = _cachedUploads;
    final pendingUploads = _photos.where((p) => p.needsUpload).length;
    final String buttonLabel;
    if (_saving) {
      buttonLabel = _photos.any((p) => p.uploading)
          ? 'Uploading photos...'
          : 'Saving...';
    } else if (_error != null && cached > 0) {
      buttonLabel = 'Retry ($cached already uploaded)';
    } else {
      buttonLabel = _isEdit ? 'Save and resubmit for review' : 'Submit for review';
    }

    return Scaffold(
      backgroundColor: ServicePayColors.canvas,
      appBar: AppBar(
        title: Text(_isEdit ? 'Correct product' : 'Add product'),
        backgroundColor: ServicePayColors.canvas,
        foregroundColor: ServicePayColors.accent,
        elevation: 0,
      ),
      body: ListView(
        padding: const EdgeInsets.fromLTRB(16, 8, 16, 32),
        children: [
          if (_isEdit) ...[
            SellerReviewFeedback(product: widget.product!),
            const SizedBox(height: 12),
            Text(
              _status == 'SUSPENDED'
                  ? 'This product is suspended. Your changes are saved for '
                      'review but it stays suspended until ServicePay lifts it.'
                  : 'Saving sends the product back for review. It will show '
                      'as pending until staff inspect it again.',
              key: const Key('seller-resubmit-note'),
              style: const TextStyle(
                  color: ServicePayColors.muted, height: 1.35),
            ),
            const SizedBox(height: 18),
          ],
          SellerPhotoManager(
            photos: _photos,
            enabled: !_saving,
            onAdd: _addPhotos,
            onRemove: _remove,
            onMakePrimary: _makePrimary,
          ),
          const SizedBox(height: 22),
          TextField(
            key: const Key('seller-title'),
            controller: _title,
            enabled: !_saving,
            decoration: _decoration('Product Name *'),
          ),
          const SizedBox(height: 12),
          TextField(
            controller: _description,
            enabled: !_saving,
            minLines: 2,
            maxLines: 5,
            decoration: _decoration('Product Description'),
          ),
          const SizedBox(height: 12),
          TextField(
            controller: _category,
            enabled: !_saving,
            decoration: _decoration('Category'),
          ),
          const SizedBox(height: 12),
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Expanded(
                child: TextField(
                  key: const Key('seller-price'),
                  controller: _price,
                  enabled: !_saving,
                  keyboardType:
                      const TextInputType.numberWithOptions(decimal: true),
                  decoration: _decoration('Price (\u20A6) *'),
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: TextField(
                  key: const Key('seller-stock'),
                  controller: _stock,
                  enabled: !_isEdit && !_saving,
                  keyboardType: TextInputType.number,
                  decoration: _decoration('Stock',
                      helper: _isEdit
                          ? 'Stock is not changed by corrections.'
                          : null),
                ),
              ),
            ],
          ),
          if (_error != null) ...[
            const SizedBox(height: 16),
            Container(
              key: const Key('seller-editor-error'),
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: ServicePayColors.danger.withValues(alpha: 0.12),
                borderRadius: BorderRadius.circular(12),
              ),
              child: Text(
                cached > 0 && pendingUploads > 0
                    ? '$_error $cached photo(s) are already uploaded and will '
                        'not be sent again.'
                    : _error!,
                style: const TextStyle(color: ServicePayColors.danger),
              ),
            ),
          ],
          const SizedBox(height: 18),
          SizedBox(
            height: 52,
            child: FilledButton.icon(
              key: const Key('seller-submit'),
              onPressed: _saving ? null : _submit,
              icon: _saving
                  ? const SizedBox(
                      width: 18,
                      height: 18,
                      child: CircularProgressIndicator(strokeWidth: 2))
                  : const Icon(Icons.send_rounded),
              label: Text(buttonLabel),
            ),
          ),
          const SizedBox(height: 10),
          const Text(
            'Photo checks on this device only confirm file type and size. '
            'ServicePay staff review every product before it goes live.',
            style: TextStyle(color: ServicePayColors.muted, fontSize: 12.5),
          ),
        ],
      ),
    );
  }
}
