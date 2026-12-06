import 'dart:async';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:google_mlkit_text_recognition/google_mlkit_text_recognition.dart';
import 'package:image_picker/image_picker.dart';
import 'package:speech_to_text/speech_to_text.dart';

import 'magic_input.dart';

MagicInput createInput() => _MobileInput();

class _MobileInput implements MagicInput, MagicMultilingualInput {
  bool _lastHausa = false;
  final SpeechToText _speech = SpeechToText();
  final ImagePicker _picker = ImagePicker();
  Completer<String?>? _recognition;
  String _transcript = '';
  bool _speechFailed = false;
  bool _listening = false;
  bool _disposed = false;
  bool _scanning = false;

  bool get _supported => Platform.isAndroid;

  void _finish([String? value]) {
    final pending = _recognition;
    _recognition = null;
    if (pending != null && !pending.isCompleted) pending.complete(value);
  }

  @override
  Future<String?> listenEnglish() => _listen(preferHausa: false);

  @override
  Future<MagicHeard?> listen({required bool preferHausa}) async {
    final String? text = await _listen(preferHausa: preferHausa);
    return text == null ? null : MagicHeard(text, hausaLocale: _lastHausa);
  }

  Future<String?> _listen({required bool preferHausa}) async {
    _lastHausa = false;
    if (!_supported) {
      throw const MagicInputException(
          'Voice input is currently supported on Android only. Please type your request.');
    }
    if (_disposed || _listening) return null;
    _listening = true;
    final result = Completer<String?>();
    _recognition = result;
    _transcript = '';
    _speechFailed = false;
    try {
      final available = await _speech
          .initialize(
            debugLogging: false,
            onError: (_) {
              _speechFailed = true;
              _finish();
            },
            onStatus: (status) {
              if (status == 'done' || status == 'notListening') {
                _finish(_transcript.isEmpty ? null : _transcript);
              }
            },
          )
          .timeout(const Duration(seconds: 10));
      if (_disposed || _recognition != result) return null;
      if (!available) {
        _finish();
        throw const MagicInputException(
            'Microphone or speech recognition is unavailable. Please type your request.');
      }
      final locales =
          await _speech.locales().timeout(const Duration(seconds: 5));
      if (_disposed || _recognition != result) return null;
      final english = locales
          .where((locale) => locale.localeId.toLowerCase().startsWith('en'));
      // Hausa only if the device speech service reports it (e.g. ha_NG).
      // Availability varies by device and has not been verified on hardware.
      final hausa = preferHausa
          ? locales.where((locale) {
              final id = locale.localeId.toLowerCase();
              return id == 'ha' || id.startsWith('ha_') || id.startsWith('ha-');
            })
          : const <LocaleName>[];
      if (hausa.isEmpty && english.isEmpty) {
        _finish();
        throw const MagicInputException(
            'Install an English speech language on your device, or type your request.');
      }
      _lastHausa = hausa.isNotEmpty;
      await _speech.listen(
        listenOptions: SpeechListenOptions(
          localeId: hausa.isNotEmpty
              ? hausa.first.localeId
              : english.first.localeId,
          listenFor: const Duration(seconds: 12),
          pauseFor: const Duration(seconds: 3),
          partialResults: true,
          cancelOnError: true,
          listenMode: ListenMode.confirmation,
        ),
        onResult: (recognized) {
          _transcript = recognized.recognizedWords;
          if (recognized.finalResult) _finish(_transcript);
        },
      );
      final value = await result.future.timeout(const Duration(seconds: 16),
          onTimeout: () {
        _finish();
        return null;
      });
      if (_speechFailed) {
        throw const MagicInputException(
            'Speech recognition was unavailable. Please type your request.');
      }
      return value;
    } on MagicInputException {
      rethrow;
    } on PlatformException {
      throw const MagicInputException(
          'Voice input is unavailable. Check microphone permission or type your request.');
    } finally {
      _finish();
      try {
        await _speech.cancel();
      } catch (_) {
        // Cleanup must not mask the original input result or strand the lock.
      } finally {
        _listening = false;
      }
    }
  }

  @override
  Future<String?> scanBill() async {
    if (!_supported) {
      throw const MagicInputException(
          'Bill scanning is currently supported on Android only. Please type your request.');
    }
    if (_disposed || _scanning) return null;
    _scanning = true;
    XFile? photo;
    TextRecognizer? recognizer;
    try {
      photo = await _picker.pickImage(
        source: ImageSource.camera,
        maxWidth: 2400,
        maxHeight: 3200,
        imageQuality: 90,
        requestFullMetadata: false,
      );
      if (_disposed || photo == null) return null;
      recognizer = TextRecognizer(script: TextRecognitionScript.latin);
      final text =
          await recognizer.processImage(InputImage.fromFilePath(photo.path));
      if (_disposed) return null;
      if (text.text.trim().isEmpty) {
        throw const MagicInputException(
            'No readable bill text found. Try a clearer photo or enter the details manually.');
      }
      return text.text;
    } on PlatformException {
      throw const MagicInputException(
          'Unable to scan this bill. Check camera permission and try again, or enter details manually.');
    } finally {
      try {
        await recognizer?.close();
      } on PlatformException {
        // Still remove our temporary capture if the platform has closed OCR.
      }
      // ImagePicker stores the temporary capture in this app's cache.
      // Remove only that capture; never touch a customer's gallery files.
      if (photo != null) {
        try {
          await File(photo.path).delete();
        } on FileSystemException {
          /* OS cache cleanup may already have removed it. */
        }
      }
      _scanning = false;
    }
  }

  @override
  Future<void> stop() async {
    _finish();
    await _speech.cancel();
  }

  @override
  void dispose() {
    _disposed = true;
    _finish();
    unawaited(_speech.cancel());
  }
}
