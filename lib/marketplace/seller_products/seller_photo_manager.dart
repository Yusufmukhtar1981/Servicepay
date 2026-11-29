import 'package:flutter/material.dart';

import '../../servicepay_theme.dart';
import 'seller_product_api.dart';

/// Ordered photo grid: first photo is the primary. Explicit add, remove and
/// make-primary controls; upload state is shown per photo.
class SellerPhotoManager extends StatelessWidget {
  const SellerPhotoManager({
    super.key,
    required this.photos,
    required this.onAdd,
    required this.onRemove,
    required this.onMakePrimary,
    this.enabled = true,
  });

  final List<SellerPhoto> photos;
  final VoidCallback onAdd;
  final void Function(SellerPhoto) onRemove;
  final void Function(SellerPhoto) onMakePrimary;
  final bool enabled;

  @override
  Widget build(BuildContext context) {
    final canAdd = enabled && photos.length < maxProductPhotos;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            const Expanded(
              child: Text('Product photos',
                  style: TextStyle(
                      fontSize: 16,
                      fontWeight: FontWeight.w800,
                      color: ServicePayColors.ink)),
            ),
            Text('${photos.length} of $maxProductPhotos',
                key: const Key('seller-photo-count'),
                style: const TextStyle(color: ServicePayColors.muted)),
          ],
        ),
        const SizedBox(height: 4),
        const Text(
          'JPEG, PNG or WebP, up to 5 MB each. The first photo is shown to '
          'customers. Use clear, well-lit photos of the actual item.',
          style: TextStyle(color: ServicePayColors.muted, height: 1.35),
        ),
        const SizedBox(height: 12),
        LayoutBuilder(builder: (context, c) {
          final columns = c.maxWidth >= 560 ? 4 : 3;
          const gap = 10.0;
          final size = (c.maxWidth - gap * (columns - 1)) / columns;
          return Wrap(
            spacing: gap,
            runSpacing: gap,
            children: [
              for (var i = 0; i < photos.length; i++)
                SizedBox(
                  width: size,
                  height: size,
                  child: _PhotoTile(
                    photo: photos[i],
                    index: i,
                    enabled: enabled,
                    onRemove: () => onRemove(photos[i]),
                    onMakePrimary: () => onMakePrimary(photos[i]),
                  ),
                ),
              if (canAdd)
                SizedBox(
                  width: size,
                  height: size,
                  child: _AddTile(onTap: onAdd),
                ),
            ],
          );
        }),
      ],
    );
  }
}

class _AddTile extends StatelessWidget {
  const _AddTile({required this.onTap});
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Material(
      color: ServicePayColors.surfaceRaised,
      borderRadius: BorderRadius.circular(14),
      child: InkWell(
        key: const Key('seller-add-photos'),
        borderRadius: BorderRadius.circular(14),
        onTap: onTap,
        child: Container(
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: ServicePayColors.border),
          ),
          child: const Column(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              Icon(Icons.add_photo_alternate_outlined,
                  color: ServicePayColors.accent),
              SizedBox(height: 6),
              Text('Add photos',
                  style: TextStyle(
                      color: ServicePayColors.accent,
                      fontWeight: FontWeight.w700)),
            ],
          ),
        ),
      ),
    );
  }
}

class _PhotoTile extends StatelessWidget {
  const _PhotoTile({
    required this.photo,
    required this.index,
    required this.enabled,
    required this.onRemove,
    required this.onMakePrimary,
  });

  final SellerPhoto photo;
  final int index;
  final bool enabled;
  final VoidCallback onRemove;
  final VoidCallback onMakePrimary;

  @override
  Widget build(BuildContext context) {
    final broken = Container(
      color: ServicePayColors.surfaceRaised,
      alignment: Alignment.center,
      child: const Icon(Icons.broken_image_outlined,
          color: ServicePayColors.danger),
    );
    final image = photo.bytes != null
        ? Image.memory(photo.bytes!,
            fit: BoxFit.cover, errorBuilder: (_, __, ___) => broken)
        : Image.network(sellerThumbnailUrl(photo.existingUrl!, 300),
            fit: BoxFit.cover, errorBuilder: (_, __, ___) => broken);

    final String? badge = photo.uploading
        ? 'Uploading'
        : photo.error != null
            ? 'Upload failed'
            : photo.isExisting
                ? null
                : photo.uploaded != null
                    ? 'Uploaded'
                    : 'Not uploaded yet';

    return ClipRRect(
      key: Key('seller-photo-$index'),
      borderRadius: BorderRadius.circular(14),
      child: Stack(
        fit: StackFit.expand,
        children: [
          image,
          if (photo.uploading)
            const ColoredBox(
              color: Color(0x99062A22),
              child: Center(
                child: SizedBox(
                    width: 22,
                    height: 22,
                    child: CircularProgressIndicator(strokeWidth: 2.4)),
              ),
            ),
          Positioned(
            left: 6,
            top: 6,
            child: index == 0
                ? const _Chip('Primary', ServicePayColors.accent,
                    ServicePayColors.onAccent)
                : const SizedBox.shrink(),
          ),
          Positioned(
            right: 2,
            top: 2,
            child: _IconAction(
              key: Key('seller-remove-photo-$index'),
              tooltip: 'Remove photo',
              icon: Icons.close_rounded,
              onTap: enabled ? onRemove : null,
            ),
          ),
          Positioned(
            left: 4,
            right: 4,
            bottom: 4,
            child: Row(
              children: [
                if (badge != null)
                  Flexible(
                    child: _Chip(
                      badge,
                      photo.error != null
                          ? ServicePayColors.danger
                          : const Color(0xCC062A22),
                      photo.error != null
                          ? ServicePayColors.onAccent
                          : ServicePayColors.ink,
                    ),
                  ),
                const Spacer(),
                if (index != 0)
                  _IconAction(
                    key: Key('seller-primary-photo-$index'),
                    tooltip: 'Make primary photo',
                    icon: Icons.star_outline_rounded,
                    onTap: enabled ? onMakePrimary : null,
                  ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _Chip extends StatelessWidget {
  const _Chip(this.text, this.bg, this.fg);
  final String text;
  final Color bg;
  final Color fg;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
      decoration:
          BoxDecoration(color: bg, borderRadius: BorderRadius.circular(20)),
      child: Text(text,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: TextStyle(
              color: fg, fontSize: 10.5, fontWeight: FontWeight.w700)),
    );
  }
}

class _IconAction extends StatelessWidget {
  const _IconAction({
    super.key,
    required this.tooltip,
    required this.icon,
    required this.onTap,
  });

  final String tooltip;
  final IconData icon;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    return Tooltip(
      message: tooltip,
      child: Material(
        color: const Color(0xCC062A22),
        shape: const CircleBorder(),
        child: InkWell(
          customBorder: const CircleBorder(),
          onTap: onTap,
          child: Padding(
            padding: const EdgeInsets.all(5),
            child: Icon(icon, size: 17, color: ServicePayColors.ink),
          ),
        ),
      ),
    );
  }
}
