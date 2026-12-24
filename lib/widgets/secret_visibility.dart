import 'package:flutter/material.dart';

/// Adds a show/hide eye to a password, passcode or PIN field. Hidden by default.
class SecretVisibility extends StatefulWidget {
  const SecretVisibility({super.key, required this.builder});

  final Widget Function(bool hidden, Widget toggle) builder;

  @override
  State<SecretVisibility> createState() => _SecretVisibilityState();
}

class _SecretVisibilityState extends State<SecretVisibility> {
  bool _hidden = true;

  @override
  Widget build(BuildContext context) => widget.builder(
        _hidden,
        IconButton(
          tooltip: _hidden ? 'Show' : 'Hide',
          onPressed: () => setState(() => _hidden = !_hidden),
          icon: Icon(_hidden ? Icons.visibility_off : Icons.visibility),
        ),
      );
}
