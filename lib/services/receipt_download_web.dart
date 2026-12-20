// ignore_for_file: avoid_web_libraries_in_flutter

// ignore: deprecated_member_use
import 'dart:async';
// ignore: deprecated_member_use
import 'dart:html' as html;
import 'dart:typed_data';

Future<String> downloadReceiptBytes(Uint8List bytes, String fileName,
    {String mimeType = 'image/png'}) {
  final blob = html.Blob(
    <Object>[bytes],
    mimeType,
  );

  final url = html.Url.createObjectUrlFromBlob(blob);

  final anchor = html.AnchorElement(
    href: url,
  )
    ..setAttribute(
      'download',
      fileName,
    )
    ..style.display = 'none';

  html.document.body?.children.add(anchor);

  anchor.click();
  anchor.remove();

  // Delay revocation so Safari, Chrome, and mobile browsers finish reading the Blob.
  Timer(const Duration(seconds: 12), () {
    try {
      html.Url.revokeObjectUrl(url);
    } catch (_) {}
  });
  return Future<String>.value('Receipt downloaded successfully.');
}
