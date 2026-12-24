import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:http/http.dart' as http;

import '../services/session_store.dart';
import '../transaction_pin_screen.dart';

/// Guides a signed-in customer who has no transaction PIN to create one.
/// It only asks: nothing is created or changed without the customer.
class TransactionPinSetupPrompt {
  static const String _baseUrl = 'https://api.servicepay.ng/api';
  static String? _askedFor;

  static Future<void> maybeShow(BuildContext context, {http.Client? client}) async {
    final connection = client ?? http.Client();
    try {
      final token = await SessionStore.readToken();
      if (token == null || token.isEmpty || token == _askedFor) return;
      final response = await connection.get(
        Uri.parse('$_baseUrl/transaction-pin/status'),
        headers: {'Authorization': 'Bearer $token'},
      ).timeout(const Duration(seconds: 15));
      final status = jsonDecode(response.body);
      // Only a confirmed "not set" from the server shows the prompt.
      if (response.statusCode != 200 ||
          status is! Map ||
          status['success'] != true ||
          status['transactionPinSet'] != false) {
        return;
      }
      if (!context.mounted) return;
      _askedFor = token;
      final start = await showDialog<bool>(
        context: context,
        builder: (dialog) => AlertDialog(
          title: const Text('Set up your Transaction PIN'),
          content: const Text(
              'You need a 4-digit Transaction PIN to approve payments.'),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(dialog).pop(false),
              child: const Text('Later'),
            ),
            FilledButton(
              key: const Key('pin-setup-start'),
              onPressed: () => Navigator.of(dialog).pop(true),
              child: const Text('Set up PIN'),
            ),
          ],
        ),
      );
      if (start == true && context.mounted) {
        await Navigator.of(context).push<bool>(
          MaterialPageRoute(builder: (_) => const TransactionPinScreen()),
        );
      }
    } catch (_) {
      // Optional guidance must never block the home screen.
    } finally {
      if (client == null) connection.close();
    }
  }
}
