import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'widgets/servicepay_brand_logo.dart';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';
import 'package:url_launcher/url_launcher.dart';

import 'forgot_password_screen.dart';
import 'login_routing.dart';
import 'email_security_code_dialog.dart';
import 'register_screen.dart';
import 'servicepay_theme.dart';
import 'services/biometric_auth_service.dart';
import 'services/api_service.dart';
import 'services/session_store.dart';
import 'services/login_identifier.dart';
import 'services/transaction_authorization_service.dart';
import 'services/progressive_login_validation.dart';

class LoginScreen extends StatefulWidget {
  const LoginScreen({
    super.key,
    this.biometricService,
    this.returnToCaller = false,
    this.expectedCustomerId,
    this.progressiveLoginResponse,
    this.externalUrlLauncher,
  });
  final BiometricAuthService? biometricService;
  final bool returnToCaller;
  final String? expectedCustomerId;
  final String? progressiveLoginResponse;
  final Future<bool> Function(Uri uri)? externalUrlLauncher;

  static final Uri becomeLogisticsPartnerUri =
      Uri.parse('https://servicepay.ng/become-a-logistics-partner');
  static final Uri partnerLoginUri =
      Uri.parse('https://servicepay.ng/partners');
  static final Uri trackDeliveryUri =
      Uri.parse('https://servicepay.ng/track');

  @override
  State<LoginScreen> createState() => _LoginScreenState();
}

class _LoginScreenState extends State<LoginScreen> {
  static const String baseUrl = 'https://api.servicepay.ng/api';

  static const Color primaryColor = ServicePayColors.brand;

  final TextEditingController emailController = TextEditingController();

  final TextEditingController passwordController = TextEditingController();

  bool hidePassword = true;
  bool isLoading = false;
  bool biometricAvailable = false;
  bool get _allowsBiometricSignIn => !widget.returnToCaller;
  late final BiometricAuthService _biometrics =
      widget.biometricService ?? BiometricAuthService();

  @override
  void dispose() {
    emailController.dispose();
    passwordController.dispose();
    super.dispose();
  }

  @override
  void initState() {
    super.initState();
    if (widget.progressiveLoginResponse != null) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) unawaited(login(progressiveResponse: widget.progressiveLoginResponse));
      });
    }
    // Presentation only: the sign-in surface always uses the customer theme.
    ServicePayThemeSelection.select(ServicePayThemeAudience.customer);
    () async {
      if (!_allowsBiometricSignIn) return;
      if (!await BiometricAuthService.hasEnrollmentMarker()) return;
      final available =
          await _biometrics.isSupported() && await _biometrics.isEnrolled();
      if (mounted) setState(() => biometricAvailable = available);
    }();
  }

  Future<void> _biometricLogin() async {
    if (isLoading || !_allowsBiometricSignIn) return;
    setState(() => isLoading = true);
    try {
      final result = await _biometrics.login();
      if (result == null) {
        showMessage(_biometrics.lastErrorMessage ??
            'Biometric sign-in was cancelled or is unavailable. '
                'Try again or use your password.');
        return;
      }
      // Keep profile/session state identical to a password login. In
      // particular, role routing alone must never leave stale customer data
      // in local storage after a biometric account switch.
      await saveLoginData(result.token, result.user,
          refreshToken: result.refreshToken);
      // Hydrate transaction biometric state in the background so enabled
      // transaction approvals are ready immediately after restart.
      unawaited(TransactionAuthorizationService.hydrateForSession(result.token));
      final role = loginRoleFromResponse(result.user, result.user);
      if (mounted) {
        Navigator.pushAndRemoveUntil(
          context,
          MaterialPageRoute(
            builder: (_) => authenticatedHomeForLogin(role,
                mustChangePassword: result.user['mustChangePassword'] == true,
                user: result.user,
                onRelogin: _reloginAction()),
          ),
          (_) => false,
        );
      }
    } catch (error) {
      showMessage(
        error.toString().replaceFirst('Exception: ', ''),
      );
    } finally {
      if (mounted) setState(() => isLoading = false);
    }
  }

  void showMessage(
    String message, {
    bool isError = true,
  }) {
    if (!mounted) {
      return;
    }

    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(message),
          behavior: SnackBarBehavior.floating,
          duration: const Duration(
            seconds: 4,
          ),
          backgroundColor: isError ? Colors.red.shade700 : primaryColor,
        ),
      );
  }

  VoidCallback _reloginAction() {
    final NavigatorState navigator = Navigator.of(context);
    return () => unawaited(_restartLogin(navigator));
  }

  Future<void> _restartLogin(NavigatorState navigator) async {
    try {
      await SessionStore.clear();
      final SharedPreferences preferences =
          await SharedPreferences.getInstance();
      for (final String key in const <String>[
        'must_change_password',
        'forced_password_user_context',
        'login_routing_context',
        'user_id',
        'user_name',
        'user_phone',
        'user_email',
        'user_role',
        'user_status',
      ]) {
        await preferences.remove(key);
      }
    } catch (_) {
      // Continue to a safe sign-in screen even if local cleanup fails.
    }
    if (!navigator.mounted) return;
    navigator.pushAndRemoveUntil(
      MaterialPageRoute<void>(builder: (_) => const LoginScreen()),
      (Route<dynamic> route) => false,
    );
  }

  bool validateFields() {
    final String email = emailController.text.trim();

    final String password = passwordController.text;

    if (email.isEmpty || password.isEmpty) {
      showMessage(
        'Please enter your email address or phone number and password.',
      );
      return false;
    }

    if (normalizePasswordLoginIdentifier(email) == null) {
      showMessage(
        'Enter a valid email or Nigerian phone number, such as 08012345678 or +2348012345678.',
      );
      return false;
    }

    if (password.length < 6) {
      showMessage(
        'Password must be at least 6 characters.',
      );
      return false;
    }

    return true;
  }

  Map<String, dynamic> mapFromDynamic(
    dynamic value,
  ) {
    if (value is Map) {
      return Map<String, dynamic>.from(
        value,
      );
    }

    return <String, dynamic>{};
  }

  String extractToken(
    Map<String, dynamic> result,
  ) {
    final Map<String, dynamic> data = mapFromDynamic(result['data']);
    final Map<String, dynamic> dataAuthentication =
        mapFromDynamic(data['authentication']);
    final Map<String, dynamic> dataAuth = mapFromDynamic(data['auth']);

    final Map<String, dynamic> authentication = mapFromDynamic(
      result['authentication'],
    );

    final Map<String, dynamic> auth = mapFromDynamic(result['auth']);

    final dynamic tokenValue = result['token'] ??
        result['accessToken'] ??
        result['access_token'] ??
        result['jwt'] ??
        data['token'] ??
        data['accessToken'] ??
        data['access_token'] ??
        data['jwt'] ??
        authentication['token'] ??
        authentication['accessToken'] ??
        authentication['access_token'] ??
        auth['token'] ??
        auth['accessToken'] ??
        auth['access_token'] ??
        dataAuthentication['token'] ??
        dataAuthentication['accessToken'] ??
        dataAuthentication['access_token'] ??
        dataAuth['token'] ??
        dataAuth['accessToken'] ??
        dataAuth['access_token'];

    String token = tokenValue?.toString().trim() ?? '';

    if (token.toLowerCase().startsWith(
          'bearer ',
        )) {
      token = token.substring(7).trim();
    }

    return token;
  }

  Map<String, dynamic> extractUser(
    Map<String, dynamic> result,
  ) {
    final Map<String, dynamic> directUser = mapFromDynamic(result['user']);

    if (directUser.isNotEmpty) {
      return directUser;
    }

    final Map<String, dynamic> data = mapFromDynamic(result['data']);

    final Map<String, dynamic> nestedUser = mapFromDynamic(data['user']);

    if (nestedUser.isNotEmpty) {
      return nestedUser;
    }

    final bool dataLooksLikeUser = data.containsKey('_id') ||
        data.containsKey('id') ||
        data.containsKey('email') ||
        data.containsKey('phone') ||
        data.containsKey('fullName');

    if (dataLooksLikeUser) {
      return data;
    }

    return <String, dynamic>{};
  }

  Future<void> clearOldLoginData(
    SharedPreferences prefs,
  ) async {
    const List<String> oldTokenKeys = [
      'auth_token',
      'token',
      'access_token',
      'accessToken',
      'jwt_token',
      'jwt',
      'must_change_password',
      'forced_password_user_context',
      'login_routing_context',
    ];

    for (final String key in oldTokenKeys) {
      await prefs.remove(key);
    }
  }

  Future<void> saveLoginData(
    String token,
    Map<String, dynamic> user, {
    String? refreshToken,
  }) async {
    if (token.trim().isEmpty) {
      throw Exception(
        'Login token was not received.',
      );
    }

    final SharedPreferences prefs = await SharedPreferences.getInstance();

    await clearOldLoginData(prefs);

    await SessionStore.writeSession(token, refreshToken: refreshToken);

    await prefs.setString(
      'user_id',
      user['_id']?.toString() ?? user['id']?.toString() ?? '',
    );

    await prefs.setString(
      'user_name',
      user['fullName']?.toString() ??
          user['full_name']?.toString() ??
          user['name']?.toString() ??
          '',
    );

    await prefs.setString(
      'user_phone',
      user['phone']?.toString() ?? user['phoneNumber']?.toString() ?? '',
    );

    await prefs.setString(
      'user_email',
      user['email']?.toString() ?? '',
    );

    await prefs.setString(
      'user_role',
      user['role']?.toString() ?? 'CUSTOMER',
    );

    await prefs.setString(
      'user_status',
      user['status']?.toString() ?? 'ACTIVE',
    );

    const List<String> routingKeys = <String>[
      '_id',
      'id',
      'role',
      'effectiveRole',
      'isStaff',
      'status',
      'jobTitle',
      'staffRoleId',
      'staffRole',
      'permissions',
      'branchStaffPermissions',
      'branchManagerPermissions',
      'branchId',
      'branch_id',
      'branch',
      'accessScope',
      'scopeType',
      'businessPartnerId',
      'riderId',
      'rider_id',
      'riderVerificationStatus',
      'verificationStatus',
    ];
    final Map<String, dynamic> routingContext = <String, dynamic>{
      for (final String key in routingKeys)
        if (user.containsKey(key)) key: user[key],
    };
    final String encodedRoutingContext = jsonEncode(routingContext);
    await prefs.setString('login_routing_context', encodedRoutingContext);
    final bool mustChangePassword = user['mustChangePassword'] == true;
    if (mustChangePassword) {
      final bool contextSaved = await prefs.setString(
        'forced_password_user_context',
        encodedRoutingContext,
      );
      final bool flagSaved = await prefs.setBool('must_change_password', true);
      if (!contextSaved ||
          !flagSaved ||
          prefs.getBool('must_change_password') != true ||
          prefs.getString('forced_password_user_context') == null) {
        await SessionStore.clear();
        await prefs.remove('must_change_password');
        await prefs.remove('forced_password_user_context');
        throw Exception(
            'The required password-change session could not be saved. Please sign in again.');
      }
    } else {
      await prefs.remove('forced_password_user_context');
      await prefs.setBool('must_change_password', false);
    }

    await prefs.setString(
      'rider_id',
      user['riderId']?.toString() ?? user['rider_id']?.toString() ?? '',
    );

    await prefs.setString(
      'rider_verification_status',
      user['riderVerificationStatus']?.toString().trim().toUpperCase() ??
          'PENDING',
    );

    await prefs.setString(
      'rider_availability_status',
      user['availabilityStatus']?.toString().trim().toUpperCase() ?? 'OFFLINE',
    );

    await prefs.setString(
      'rider_vehicle_type',
      user['vehicleType']?.toString() ?? '',
    );

    await prefs.setString(
      'rider_plate_number',
      user['plateNumber']?.toString() ?? '',
    );

    await prefs.setString(
      'rider_state',
      user['riderState']?.toString() ?? user['state']?.toString() ?? '',
    );

    await prefs.setString(
      'rider_lga',
      user['riderLga']?.toString() ?? user['lga']?.toString() ?? '',
    );

    final String riderAvailability =
        user['availabilityStatus']?.toString().trim().toUpperCase() ??
            'OFFLINE';

    await prefs.setBool(
      'rider_is_online',
      riderAvailability == 'ONLINE',
    );

    final dynamic balanceValue =
        user['walletBalance'] ?? user['wallet_balance'] ?? user['balance'];

    final double walletBalance = double.tryParse(
          balanceValue?.toString() ?? '0',
        ) ??
        0.0;

    await prefs.setDouble(
      'wallet_balance',
      walletBalance,
    );

    final String? savedToken = (await SessionStore.readToken());

    if (savedToken == null || savedToken.trim().isEmpty) {
      throw Exception(
        'The login session could not be saved.',
      );
    }

    debugPrint(
      'Authentication token saved successfully.',
    );
  }

  Future<void> login({String? progressiveResponse}) async {
    if (isLoading) return;
    if (progressiveResponse == null && !validateFields()) {
      return;
    }

    FocusScope.of(context).unfocus();

    setState(() {
      isLoading = true;
    });

    try {
      final Uri endpoint = Uri.parse('$baseUrl/auth/login');

      final handoff = progressiveResponse == null
          ? null
          : jsonDecode(progressiveResponse) as Map<String, dynamic>;
      final http.Response response = handoff != null
          ? http.Response(handoff['body'] as String, handoff['status'] as int)
          : await http
          .post(
            endpoint,
            headers: const {
              'Content-Type': 'application/json',
              'Accept': 'application/json',
            },
            body: jsonEncode({
              'identifier': normalizePasswordLoginIdentifier(emailController.text),
              'password': passwordController.text,
            }),
          )
          .timeout(
            const Duration(
              seconds: 30,
            ),
          );

      debugPrint(
        'Login status: ${response.statusCode}',
      );

      final String responseBody = response.body.trim();

      if (responseBody.isEmpty) {
        showMessage(
          'The server returned an empty response. Please try again.',
        );
        return;
      }

      final dynamic decodedResponse = jsonDecode(responseBody);

      if (decodedResponse is! Map) {
        showMessage(
          'The server returned an invalid response.',
        );
        return;
      }

      var result = Map<String, dynamic>.from(
        decodedResponse,
      );

      if (response.statusCode == 428 &&
          result['code'] == 'LOGIN_EMAIL_OTP_REQUIRED' &&
          result['challenge'] is String) {
        if (!mounted) return;
        final challenge = result['challenge'] as String;
        passwordController.clear();
        final verified = await showEmailSecurityCodeDialog(context, verify: (code) async {
          final reply = await http.post(
            Uri.parse('$baseUrl/auth/login/email-code'),
            headers: const {'Content-Type': 'application/json', 'Accept': 'application/json'},
            body: jsonEncode({'challenge': challenge, 'code': code}),
          ).timeout(const Duration(seconds: 20));
          return Map<String, dynamic>.from(jsonDecode(reply.body) as Map);
        });
        if (verified == null || !mounted) return;
        result = verified;
      } else if (response.statusCode < 200 || response.statusCode >= 300) {
        final String serverMessage = result['message']?.toString().trim() ?? '';

        showMessage(
          serverMessage.isNotEmpty
              ? serverMessage
              : 'Incorrect email, phone number or password.',
        );
        return;
      }

      final bool successValue =
          result['success'] == true || result['success'] == null;

      if (!successValue) {
        showMessage(
          result['message']?.toString() ?? 'Login was not successful.',
        );
        return;
      }

      final String token = extractToken(result);

      if (token.isEmpty) {
        showMessage(
          'Login was successful, but the server did not return an authentication token.',
        );

        debugPrint(
          'No token found in login response.',
        );
        return;
      }

      final Map<String, dynamic> user = extractUser(result);

      if (user.isEmpty) {
        showMessage(
          'User information was not received.',
        );
        return;
      }

      final String role = loginRoleFromResponse(
        result,
        user,
      );

      final String status =
          user['status']?.toString().trim().toUpperCase() ?? 'ACTIVE';

      const Set<String> adminRoles = {
        'ADMIN',
        'SUPER_ADMIN',
        'HEAD_OFFICE',
        'HEAD_OFFICE_ADMIN',
      };

      if (adminRoles.contains(role)) {
        showMessage(
          'Admin accounts must sign in through admin.servicepay.ng.',
        );
        return;
      }

      if (status != 'ACTIVE') {
        showMessage(
          'This account has been suspended. Please contact ServicePay support.',
        );
        return;
      }

      if (widget.returnToCaller &&
          (user['role'] != 'CUSTOMER' ||
              (widget.expectedCustomerId != null &&
                  (user['_id'] ?? user['id']).toString() !=
                      widget.expectedCustomerId))) {
        throw Exception('Sign in with the same customer account to continue.');
      }
      if (progressiveResponse != null) {
        await validateProgressiveLogin(token: token, user: user);
        if (!mounted) return;
        final persisted = await SessionStore.writeSessionVerified(token,
            refreshToken: result['refreshToken'] is String
                ? result['refreshToken'] as String
                : null);
        if (!persisted) {
          await SessionStore.clear();
          throw Exception('Secure sign-in storage is unavailable. Please try signing in again.');
        }
      }
      await saveLoginData(
        token,
        user,
        refreshToken:
            result['refreshToken'] is String ? result['refreshToken'] : null,
      );
      unawaited(TransactionAuthorizationService.hydrateForSession(token));

      if (!mounted) {
        return;
      }

      showMessage(
        'Login successful.',
        isError: false,
      );

      if (widget.returnToCaller && user['mustChangePassword'] != true) {
        Navigator.of(context).pop(true);
        return;
      }
      Navigator.pushAndRemoveUntil(
        context,
        MaterialPageRoute(
          builder: (
            BuildContext context,
          ) {
            return authenticatedHomeForLogin(role,
                mustChangePassword: user['mustChangePassword'] == true,
                user: user,
                onRelogin: _reloginAction());
          },
        ),
        (
          Route<dynamic> route,
        ) =>
            false,
      );
    } on TimeoutException catch (error) {
      showMessage(ApiService.formatNetworkError(error));
    } on FormatException catch (error) {
      showMessage(ApiService.formatNetworkError(error));
    } on http.ClientException catch (error) {
      showMessage(ApiService.formatNetworkError(error));
    } catch (error) {
      debugPrint(
        'Login error: $error',
      );

      showMessage(ApiService.formatNetworkError(error));
    } finally {
      if (mounted) {
        setState(() {
          isLoading = false;
        });
      }
    }
  }

  void openForgotPasswordScreen() {
    Navigator.push(
      context,
      MaterialPageRoute(
        builder: (
          BuildContext context,
        ) =>
            const ForgotPasswordScreen(),
      ),
    );
  }

  void openRegisterScreen() {
    Navigator.push(
      context,
      MaterialPageRoute(
        builder: (
          BuildContext context,
        ) =>
            const RegisterScreen(),
      ),
    );
  }

  Widget buildServicePayLogo() => const Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          ServicePayBrandLogo(size: 80, decorative: true),
          SizedBox(height: 8),
          Text(
            'ServicePay',
            textAlign: TextAlign.center,
            style: TextStyle(
              fontSize: 25,
              fontWeight: FontWeight.w800,
              color: ServicePayColors.ink,
            ),
          ),
        ],
      );

  InputDecoration inputDecoration({
    required String label,
    required String hint,
    required IconData icon,
    Widget? suffixIcon,
  }) {
    return InputDecoration(
      labelText: label,
      hintText: hint,
      prefixIcon: Icon(icon),
      suffixIcon: suffixIcon,
    );
  }

  Future<void> _openLogisticsNetworkUrl(Uri uri, String label) async {
    try {
      if (widget.externalUrlLauncher != null) {
        final bool opened = await widget.externalUrlLauncher!(uri);
        if (!opened && mounted) {
          showMessage('Unable to open $label right now. Please try again.');
        }
        return;
      }
      bool opened = false;
      if (kIsWeb) {
        opened = await launchUrl(
          uri,
          webOnlyWindowName: '_self',
        );
        if (!opened) {
          opened = await launchUrl(uri, mode: LaunchMode.platformDefault);
        }
      } else {
        // Android / mobile: prefer secure in-app browser (Chrome Custom Tabs)
        // so the hardware/system back button returns directly to LoginScreen.
        opened = await launchUrl(
          uri,
          mode: LaunchMode.inAppBrowserView,
        );
        if (!opened) {
          opened = await launchUrl(
            uri,
            mode: LaunchMode.externalApplication,
          );
        }
      }
      if (!opened && mounted) {
        showMessage('Unable to open $label right now. Please try again.');
      }
    } catch (_) {
      if (mounted) {
        showMessage('Unable to open $label right now. Please try again.');
      }
    }
  }

  Widget _buildLogisticsNetworkSection() {
    return Container(
      key: const Key('servicepay-logistics-network-section'),
      padding: const EdgeInsets.fromLTRB(14, 14, 14, 14),
      decoration: BoxDecoration(
        color: ServicePayColors.brandSoft.withValues(alpha: 0.65),
        borderRadius: BorderRadius.circular(16),
        border: Border.all(
          color: ServicePayColors.border,
          width: 1,
        ),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: const [
              Icon(
                Icons.hub_rounded,
                size: 16,
                color: ServicePayColors.brand,
              ),
              SizedBox(width: 6),
              Flexible(
                child: Text(
                  'ServicePay Logistics Network',
                  textAlign: TextAlign.center,
                  style: TextStyle(
                    fontSize: 13.5,
                    fontWeight: FontWeight.w800,
                    color: ServicePayColors.ink,
                    letterSpacing: 0.1,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 11),
          SizedBox(
            height: 46,
            child: ElevatedButton.icon(
              key: const Key('logistics-become-partner-btn'),
              onPressed: () => _openLogisticsNetworkUrl(
                LoginScreen.becomeLogisticsPartnerUri,
                'Become a Logistics Partner',
              ),
              style: ElevatedButton.styleFrom(
                backgroundColor: ServicePayColors.brand,
                foregroundColor: Colors.white,
                elevation: 0,
                padding: const EdgeInsets.symmetric(horizontal: 14),
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(12),
                ),
              ),
              icon: const Icon(Icons.handshake_rounded, size: 19),
              label: const FittedBox(
                fit: BoxFit.scaleDown,
                child: Text(
                  'Become a Logistics Partner',
                  style: TextStyle(
                    fontSize: 14,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
            ),
          ),
          const SizedBox(height: 9),
          Row(
            children: [
              Expanded(
                child: SizedBox(
                  height: 42,
                  child: OutlinedButton.icon(
                    key: const Key('logistics-partner-login-btn'),
                    onPressed: () => _openLogisticsNetworkUrl(
                      LoginScreen.partnerLoginUri,
                      'Partner Login',
                    ),
                    style: OutlinedButton.styleFrom(
                      foregroundColor: ServicePayColors.brand,
                      backgroundColor: ServicePayColors.surface,
                      side: const BorderSide(
                        color: ServicePayColors.brand,
                        width: 1.25,
                      ),
                      padding: const EdgeInsets.symmetric(horizontal: 8),
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(11),
                      ),
                    ),
                    icon: const Icon(Icons.business_center_rounded, size: 17),
                    label: const FittedBox(
                      fit: BoxFit.scaleDown,
                      child: Text(
                        'Partner Login',
                        style: TextStyle(
                          fontSize: 12.5,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
              const SizedBox(width: 9),
              Expanded(
                child: SizedBox(
                  height: 42,
                  child: OutlinedButton.icon(
                    key: const Key('logistics-track-delivery-btn'),
                    onPressed: () => _openLogisticsNetworkUrl(
                      LoginScreen.trackDeliveryUri,
                      'Track Delivery',
                    ),
                    style: OutlinedButton.styleFrom(
                      foregroundColor: ServicePayColors.brand,
                      backgroundColor: ServicePayColors.surface,
                      side: const BorderSide(
                        color: ServicePayColors.brand,
                        width: 1.25,
                      ),
                      padding: const EdgeInsets.symmetric(horizontal: 8),
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(11),
                      ),
                    ),
                    icon: const Icon(Icons.local_shipping_rounded, size: 17),
                    label: const FittedBox(
                      fit: BoxFit.scaleDown,
                      child: Text(
                        'Track Delivery',
                        style: TextStyle(
                          fontSize: 12.5,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }

  @override
  Widget build(
    BuildContext context,
  ) {
    return Scaffold(
      backgroundColor: ServicePayColors.canvas,
      resizeToAvoidBottomInset: true,
      body: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
            physics: const ClampingScrollPhysics(),
            padding: const EdgeInsets.all(
              22,
            ),
            child: ConstrainedBox(
              constraints: const BoxConstraints(
                maxWidth: 460,
              ),
              child: Container(
                decoration: BoxDecoration(
                  color: ServicePayColors.surface,
                  borderRadius: BorderRadius.circular(
                    26,
                  ),
                  border: Border.all(
                    color: ServicePayColors.border,
                  ),
                  boxShadow: [
                    BoxShadow(
                      color: Colors.black.withValues(
                        alpha: 0.07,
                      ),
                      blurRadius: 24,
                      offset: const Offset(
                        0,
                        10,
                      ),
                    ),
                  ],
                ),
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(
                    28,
                    24,
                    28,
                    30,
                  ),
                  child: AutofillGroup(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Center(
                          child: buildServicePayLogo(),
                        ),
                        const SizedBox(
                          height: 4,
                        ),
                        const Text(
                          'Welcome back',
                          textAlign: TextAlign.center,
                          style: TextStyle(
                            fontSize: 23,
                            fontWeight: FontWeight.w800,
                            color: ServicePayColors.ink,
                          ),
                        ),
                        const SizedBox(
                          height: 7,
                        ),
                        Text(
                          'Sign in to continue to your ServicePay account.',
                          textAlign: TextAlign.center,
                          style: TextStyle(
                            fontSize: 14,
                            height: 1.45,
                            color: ServicePayColors.muted,
                          ),
                        ),
                        const SizedBox(
                          height: 28,
                        ),
                        TextField(
                          controller: emailController,
                          keyboardType: TextInputType.text,
                          autocorrect: false,
                          enableSuggestions: false,
                          textInputAction: TextInputAction.next,
                          autofillHints: const [
                            AutofillHints.username,
                          ],
                          enabled: !isLoading,
                          decoration: inputDecoration(
                            label: 'Email address or phone number',
                            hint: 'Email or 08012345678',
                            icon: Icons.person_outline,
                          ),
                        ),
                        const SizedBox(
                          height: 18,
                        ),
                        TextField(
                          controller: passwordController,
                          obscureText: hidePassword,
                          textInputAction: TextInputAction.done,
                          autofillHints: const [
                            AutofillHints.password,
                          ],
                          enabled: !isLoading,
                          onSubmitted: (_) {
                            if (!isLoading) {
                              login();
                            }
                          },
                          decoration: inputDecoration(
                            label: 'Password',
                            hint: 'Enter your password',
                            icon: Icons.lock_outline_rounded,
                            suffixIcon: IconButton(
                              tooltip: hidePassword
                                  ? 'Show password'
                                  : 'Hide password',
                              onPressed: isLoading
                                  ? null
                                  : () {
                                      setState(() {
                                        hidePassword = !hidePassword;
                                      });
                                    },
                              icon: Icon(
                                hidePassword
                                    ? Icons.visibility_off_outlined
                                    : Icons.visibility_outlined,
                              ),
                            ),
                          ),
                        ),
                        const SizedBox(
                          height: 7,
                        ),
                        Align(
                          alignment: Alignment.centerRight,
                          child: TextButton(
                            onPressed:
                                isLoading ? null : openForgotPasswordScreen,
                            child: const Text(
                              'Forgot Password?',
                              style: TextStyle(
                                color: ServicePayColors.accent,
                                fontWeight: FontWeight.w800,
                              ),
                            ),
                          ),
                        ),
                        const SizedBox(
                          height: 8,
                        ),
                        SizedBox(
                          height: 54,
                          child: ElevatedButton(
                            onPressed: isLoading ? null : login,
                            style: ElevatedButton.styleFrom(
                              backgroundColor: primaryColor,
                              foregroundColor: Colors.white,
                              disabledBackgroundColor: primaryColor.withValues(
                                alpha: 0.45,
                              ),
                              elevation: 0,
                              shape: RoundedRectangleBorder(
                                borderRadius: BorderRadius.circular(
                                  14,
                                ),
                              ),
                            ),
                            child: isLoading
                                ? const SizedBox(
                                    width: 24,
                                    height: 24,
                                    child: CircularProgressIndicator(
                                      strokeWidth: 2.5,
                                      color: Colors.white,
                                    ),
                                  )
                                : const Text(
                                    'Sign in',
                                    style: TextStyle(
                                      fontSize: 17,
                                      fontWeight: FontWeight.bold,
                                    ),
                                  ),
                          ),
                        ),
                        if (biometricAvailable)
                          Padding(
                            padding: const EdgeInsets.only(top: 10),
                            child: SizedBox(
                              height: 52,
                              child: OutlinedButton.icon(
                                onPressed: isLoading ? null : _biometricLogin,
                                icon: const Icon(Icons.fingerprint),
                                label: const Text(
                                  'Login with Fingerprint / Biometrics',
                                ),
                              ),
                            ),
                          ),
                        const SizedBox(
                          height: 17,
                        ),
                        Row(
                          children: [
                            Expanded(
                              child: Divider(
                                color: ServicePayColors.border,
                              ),
                            ),
                            Padding(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 12,
                              ),
                              child: Text(
                                'or',
                                style: TextStyle(
                                  color: ServicePayColors.muted,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            ),
                            Expanded(
                              child: Divider(
                                color: ServicePayColors.border,
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(
                          height: 17,
                        ),
                        SizedBox(
                          height: 52,
                          child: OutlinedButton.icon(
                            onPressed: isLoading ? null : openRegisterScreen,
                            style: OutlinedButton.styleFrom(
                              foregroundColor: ServicePayColors.accent,
                              side: const BorderSide(
                                color: ServicePayColors.brand,
                                width: 1.4,
                              ),
                              shape: RoundedRectangleBorder(
                                borderRadius: BorderRadius.circular(
                                  14,
                                ),
                              ),
                            ),
                            icon: const Icon(
                              Icons.person_add_alt_1_rounded,
                            ),
                            label: const Text(
                              'Create account',
                              style: TextStyle(
                                fontSize: 16,
                                fontWeight: FontWeight.bold,
                              ),
                            ),
                          ),
                        ),
                        const SizedBox(
                          height: 20,
                        ),
                        Container(
                          padding: const EdgeInsets.all(
                            13,
                          ),
                          decoration: BoxDecoration(
                            color: ServicePayColors.brandSoft,
                            borderRadius: BorderRadius.circular(
                              13,
                            ),
                          ),
                          child: const Row(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Icon(
                                Icons.security_rounded,
                                color: ServicePayColors.accent,
                                size: 20,
                              ),
                              SizedBox(
                                width: 9,
                              ),
                              Expanded(
                                child: Text(
                                  'Fast, secure and reliable access to everyday services.',
                                  style: TextStyle(
                                    fontSize: 12,
                                    height: 1.45,
                                    color: ServicePayColors.ink,
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                              ),
                            ],
                          ),
                        ),
                        const SizedBox(
                          height: 15,
                        ),
                        Text(
                          'One Platform, Many Solutions.',
                          textAlign: TextAlign.center,
                          style: TextStyle(
                            fontSize: 12,
                            color: ServicePayColors.muted,
                            fontWeight: FontWeight.w700,
                          ),
                        ),
                        const SizedBox(
                          height: 16,
                        ),
                        _buildLogisticsNetworkSection(),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
