import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'aggregator/onboarding_api.dart';
import 'aggregator/onboarding_widgets.dart';
import 'data/nigeria_state_lgas.dart';

/// Aggregator onboarding form. It collects contact details only: the customer
/// verifies their phone and creates their own passcode and PIN.
class CreateCustomerScreen extends StatefulWidget {
  const CreateCustomerScreen({super.key, this.api});
  final OnboardingApi? api;

  @override
  State<CreateCustomerScreen> createState() => _CreateCustomerScreenState();
}

class _CreateCustomerScreenState extends State<CreateCustomerScreen> {
  late final OnboardingApi api = widget.api ?? OnboardingApi();
  final GlobalKey<FormState> formKey = GlobalKey<FormState>();
  final TextEditingController firstName = TextEditingController();
  final TextEditingController lastName = TextEditingController();
  final TextEditingController phone = TextEditingController();
  final TextEditingController email = TextEditingController();
  String? state;
  String? lga;
  bool saving = false;
  String? activationUrl;

  @override
  void dispose() {
    firstName.dispose();
    lastName.dispose();
    phone.dispose();
    email.dispose();
    super.dispose();
  }

  Future<void> submit() async {
    // Every field is validated, including ones scrolled off screen.
    if (saving || !formKey.currentState!.validate()) return;
    FocusScope.of(context).unfocus();
    setState(() => saving = true);
    try {
      final Map<String, dynamic> result =
          await api.post('invitations', <String, dynamic>{
        'firstName': firstName.text.trim(),
        'lastName': lastName.text.trim(),
        'phone': phone.text.trim(),
        'email': email.text.trim(),
        'state': state,
        'lga': lga,
      });
      if (mounted) {
        setState(() => activationUrl = result['activationUrl']?.toString());
      }
    } catch (failure) {
      if (mounted) onboardingMessage(context, failure.toString());
    } finally {
      if (mounted) setState(() => saving = false);
    }
  }

  String? required(String? value, String label) =>
      value == null || value.trim().isEmpty ? '$label is required.' : null;

  InputDecoration decoration(String label) => InputDecoration(
        labelText: label,
        filled: true,
        fillColor: Colors.white,
        border: const OutlineInputBorder(),
        focusedBorder: const OutlineInputBorder(
            borderSide: BorderSide(color: onboardingGreen, width: 1.7)),
      );

  Widget field(TextEditingController controller, String label,
          {TextInputType? keyboard,
          List<TextInputFormatter>? formatters,
          String? Function(String?)? validator}) =>
      Padding(
        padding: const EdgeInsets.only(bottom: 14),
        child: TextFormField(
          controller: controller,
          keyboardType: keyboard,
          inputFormatters: formatters,
          textCapitalization: keyboard == null
              ? TextCapitalization.words
              : TextCapitalization.none,
          decoration: decoration(label),
          validator: validator ?? (String? v) => required(v, label),
        ),
      );

  Widget done(String url) => Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          const Icon(Icons.mark_email_read_rounded,
              color: onboardingGreen, size: 56),
          const SizedBox(height: 12),
          const Text('Invitation saved',
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 20, fontWeight: FontWeight.w900)),
          const SizedBox(height: 10),
          Text(
              'Ask ${firstName.text.trim()} to open the activation page on their phone. They enter the SMS code and create their own passcode and PIN. Never ask for them.',
              textAlign: TextAlign.center),
          const SizedBox(height: 14),
          SelectableText(url, textAlign: TextAlign.center),
          const SizedBox(height: 14),
          FilledButton(
              style:
                  FilledButton.styleFrom(backgroundColor: onboardingGreen),
              onPressed: () =>
                  shareActivation(context, phone.text.trim(), url),
              child: const Text('Send link on WhatsApp')),
          OutlinedButton(
              onPressed: () =>
                  copyText(context, url, 'Activation link copied.'),
              child: const Text('Copy link')),
          TextButton(
              onPressed: () => Navigator.of(context).pop(true),
              child: const Text('Done')),
        ],
      );

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: const Color(0xFFF7F9FB),
      appBar: AppBar(
        title: const Text('Onboard New Customer'),
        backgroundColor: onboardingDarkGreen,
        foregroundColor: Colors.white,
      ),
      body: SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(18),
          child: activationUrl != null
              ? done(activationUrl!)
              : Form(
                  key: formKey,
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: <Widget>[
                      Image.asset('assets/image/servicepay_logo.png',
                          height: 56, semanticLabel: 'ServicePay logo'),
                      const SizedBox(height: 16),
                      field(firstName, 'First Name'),
                      field(lastName, 'Last Name'),
                      field(
                        phone,
                        'Phone Number',
                        keyboard: TextInputType.phone,
                        formatters: <TextInputFormatter>[
                          FilteringTextInputFormatter.digitsOnly,
                          LengthLimitingTextInputFormatter(11),
                        ],
                        validator: (String? v) =>
                            RegExp(r'^0[789]\d{9}$').hasMatch(v ?? '')
                                ? null
                                : 'Enter a valid 11-digit phone number.',
                      ),
                      field(
                        email,
                        'Email Address (optional)',
                        keyboard: TextInputType.emailAddress,
                        validator: (String? v) => (v ?? '').trim().isEmpty ||
                                RegExp(r'^[^@\s]+@[^@\s]+\.[^@\s]+$')
                                    .hasMatch(v!.trim())
                            ? null
                            : 'Enter a valid email address.',
                      ),
                      DropdownButtonFormField<String>(
                        isExpanded: true,
                        value: state,
                        decoration: decoration('State'),
                        items: <DropdownMenuItem<String>>[
                          for (final String name in nigeriaStateLgaData.keys)
                            DropdownMenuItem<String>(
                                value: name, child: Text(name)),
                        ],
                        onChanged: (String? value) => setState(() {
                          state = value;
                          lga = null;
                        }),
                        validator: (String? v) => required(v, 'State'),
                      ),
                      const SizedBox(height: 14),
                      DropdownButtonFormField<String>(
                        key: ValueKey<String?>(state),
                        isExpanded: true,
                        value: lga,
                        decoration: decoration('Local Government Area'),
                        items: <DropdownMenuItem<String>>[
                          for (final String name
                              in nigeriaStateLgaData[state] ?? const <String>[])
                            DropdownMenuItem<String>(
                                value: name, child: Text(name)),
                        ],
                        onChanged: (String? value) =>
                            setState(() => lga = value),
                        validator: (String? v) =>
                            required(v, 'Local Government Area'),
                      ),
                      const SizedBox(height: 20),
                      FilledButton(
                        style: FilledButton.styleFrom(
                            backgroundColor: onboardingGreen,
                            minimumSize: const Size.fromHeight(52)),
                        onPressed: saving ? null : submit,
                        child: Text(saving ? 'Saving…' : 'Send invitation'),
                      ),
                    ],
                  ),
                ),
        ),
      ),
    );
  }
}
