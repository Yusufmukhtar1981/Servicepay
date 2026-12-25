import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'widgets/servicepay_brand_logo.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:image_picker/image_picker.dart';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';
import 'package:url_launcher/url_launcher.dart';

import 'airtime_screen.dart';
import 'ai_support_screen.dart';
import 'amana_screen.dart';
import 'data_screen.dart';
import 'electricity_screen.dart';
import 'widgets/flight_booking_unavailable_screen.dart';
import 'id_verification_screen.dart';
import 'logistics_screen.dart';
import 'delivery_history_screen.dart';
import 'notifications_screen.dart';
import 'transactions_screen.dart';
import 'wallet_screen.dart';
import 'customer_experience_screen.dart';
import 'magic/magic_home_screen.dart';
import 'magic/magic_intent.dart';
import 'magic/magic_assistant.dart';
import 'magic/magic_conversation.dart';
import 'magic/magic_router.dart';
import 'services/magic_api.dart';
import 'services/api_service.dart';

import 'community_agent_locator_screen.dart';
import 'help_support_screen.dart';
import 'profile_screen.dart';

import 'referral_screen.dart';
import 'referral_presentation_policy.dart';

import 'empowerment_screen.dart';
import 'program_sponsor_screen.dart';
import 'kyc_screen.dart';
import 'cards_screen.dart';

import 'partner_application_screen.dart';

import 'mini_apps_screen.dart';
import 'keke_order_screen.dart';
import 'solar_screen.dart';
import 'phone_financing/phone_financing_screen.dart';

import 'marketplace/marketplace_screen.dart';
import 'marketplace/marketplace_my_orders_screen.dart';
import 'properties/properties_marketplace_screen.dart';
import 'cash_gift/cash_gift_screen.dart';
import 'trust/trust_dashboard_entry.dart';
import 'trust/trust_search_screen.dart';
import 'customer_champions_dashboard_entry.dart';
import 'services/customer_service_visibility.dart';
import 'organizations/organizations_screen.dart';
import 'servicepay_theme.dart';
import 'services/customer_feature_config_service.dart';
import 'services/announcement_service.dart';
import 'services/reward_progress_service.dart';
import 'services/session_store.dart';
import 'widgets/announcement_widgets.dart';
import 'edupay/edupay_screen.dart';
import 'school_portal_handoff_client.dart';
import 'business_network/business_hub_screen.dart';
import 'widgets/customer_dashboard_visuals.dart';
import 'services/customer_notification_settings.dart';
import 'services/customer_alert_media.dart';
import 'services/customer_wallet_alert_poller.dart';
import 'services/customer_settings_events.dart';
import 'widgets/customer_wallet_credit_notice.dart';
import 'widgets/customer_dashboard_visibility.dart';
import 'widgets/customer_transaction_insights.dart';

List<ServicePayAnnouncement> mergeAnnouncementSessionState({
  required List<ServicePayAnnouncement> loaded,
  required List<ServicePayAnnouncement> current,
  required Map<String, ServicePayAnnouncement> popupCompletedBanners,
  required Set<String> hiddenBannerIds,
  bool authoritative = false,
}) {
  final now = DateTime.now();
  bool scheduled(ServicePayAnnouncement item) =>
      (item.startsAt == null || !now.isBefore(item.startsAt!)) &&
      (item.endsAt == null || now.isBefore(item.endsAt!));
  final List<ServicePayAnnouncement> visibleLoaded =
      loaded.where((item) =>
          scheduled(item) && !hiddenBannerIds.contains(item.id)).toList();
  if (authoritative) return visibleLoaded;
  final Set<String> loadedIds = visibleLoaded.map((item) => item.id).toSet();
  final Map<String, ServicePayAnnouncement> retained =
      <String, ServicePayAnnouncement>{
    for (final item in current)
      if (item.isBanner &&
          item.visibility == 'every_login' &&
          !hiddenBannerIds.contains(item.id) &&
          !loadedIds.contains(item.id))
        item.id: item,
    for (final item in popupCompletedBanners.values)
      if (!hiddenBannerIds.contains(item.id) && !loadedIds.contains(item.id))
        item.id: item,
  };
  return <ServicePayAnnouncement>[
    ...visibleLoaded,
    ...retained.values.where(scheduled),
  ];
}

class DashboardScreen extends StatefulWidget {
  const DashboardScreen({
    super.key,
    this.client,
    this.schoolPortalSupported,
    this.electricityScreenBuilder,
  });

  final http.Client? client;
  final bool? schoolPortalSupported;
  final Widget Function()? electricityScreenBuilder;

  @override
  State<DashboardScreen> createState() => _DashboardScreenState();
}

class _DashboardScreenState extends State<DashboardScreen>
    with TickerProviderStateMixin, WidgetsBindingObserver {
  final ImagePicker _profileImagePicker = ImagePicker();
  late final AnimationController _motionController;
  late final AnimationController _refreshController;
  late final http.Client _client;
  late final bool _ownsClient;
  late final CustomerNotificationSettingsApi _customerSettingsApi;
  final CustomerAlertMediaService _alertMedia =
      CustomerAlertMediaService.shared;
  CustomerWalletAlertPoller? _walletAlertPoller;
  String? _walletAlertSessionToken;

  String profilePhotoUrl = '';
  bool isUploadingProfilePhoto = false;

  static const String baseUrl = 'https://api.servicepay.ng/api';

  static const Color primaryGreen = ServicePayColors.brand;

  static const Color softGreen = ServicePayColors.brandSoft;

  final TextEditingController searchController = TextEditingController();

  String userName = 'Customer';
  double walletBalance = 0;
  bool walletBalanceAvailable = false;
  bool walletBalanceRefreshFailed = false;
  String fundingAccountNumber = '';
  String fundingAccountName = '';
  String fundingAccountBank = '';
  String _paystackAccountNumber = '';
  String _paystackAccountName = '';
  String _paystackAccountBank = '';
  String _paystackAccountStatus = 'NOT_CREATED';
  String _securewaveAccountNumber = '';
  String _securewaveAccountName = '';
  String _securewaveAccountBank = '';
  String _securewaveAccountStatus = 'NOT_CREATED';
  bool _dualAccountsLoaded = false;
  Timer? _dualAccountPollTimer;
  int _dualAccountPollCount = 0;
  int _fundingAccountReadRevision = 0;

  int unreadNotifications = 0;

  bool isLoading = true;
  bool isRefreshing = false;
  bool hideBalance = false;
  CustomerNotificationSettings _customerSettings =
      const CustomerNotificationSettings();
  WalletCreditAlert? _activeWalletAlert;
  int _customerSettingsGeneration = 0;
  int _walletAlertSettingsAtClaim = 0;
  WalletCreditAlert? _pendingAlertMediaAlert;
  CustomerNotificationSettings? _pendingAlertMediaSettings;
  bool isLoadingRecentActivity = true;
  bool isLoadingServiceStatuses = false;
  int _championsRefreshVersion = 0;
  final GlobalKey<CustomerChampionsDashboardEntryState> _championsEntryKey =
      GlobalKey<CustomerChampionsDashboardEntryState>();

  String searchQuery = '';
  String recentActivityError = '';
  List<Map<String, dynamic>> recentTransactions = <Map<String, dynamic>>[];
  List<_DashboardServiceStatus> activeServiceStatuses =
      <_DashboardServiceStatus>[];
  List<Map<String, dynamic>> schoolPortalMemberships = <Map<String, dynamic>>[];
  bool isOpeningSchoolPortal = false;
  bool _checkingAppUpdate = false;
  bool get _schoolPortalSupported => widget.schoolPortalSupported ?? kIsWeb;
  CustomerFeatureConfiguration featureConfiguration =
      CustomerFeatureConfigurationService.defaults();
  List<ServicePayAnnouncement> announcements = <ServicePayAnnouncement>[];
  ReferralPresentationPolicy? _referralPresentationPolicy;
  int _referralLoadGeneration = 0;
  AnnouncementService? _announcementService;
  bool _announcementsLoading = true;
  bool _announcementResponseEmpty = false;
  String? _announcementsError;
  Timer? _announcementRefreshTimer;
  Timer? _announcementExpiryTimer;
  bool _announcementsRequestInFlight = false;
  RewardProgressService? _rewardProgressService;
  final Map<String, ServicePayAnnouncement> _sessionPopupCompletedBanners =
      <String, ServicePayAnnouncement>{};
  final Set<String> _sessionHiddenBannerIds = <String>{};

  Map<String, bool> serviceAvailability = <String, bool>{
    'kekeNapep': true,
    'amana': true,
    'airtime': true,
    'data': true,
    'electricity': true,
    'cableTv': true,
    'examPin': true,
    'ninVerification': true,
    'delivery': true,
    'flightBooking': true,
    'bankTransfer': true,
    'servicepayTransfer': true,
  };

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _ownsClient = widget.client == null;
    _client = widget.client ?? http.Client();
    _customerSettingsApi = CustomerNotificationSettingsApi(
      client: _client,
      baseUrl: baseUrl,
    );
    CustomerSettingsEvents.changes.addListener(_applyCustomerSettingsEvent);
    _motionController = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 3600),
    )..repeat(reverse: true);
    _refreshController = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 850),
    );
    _loadSavedProfilePhoto();
    loadDashboard();
    _announcementRefreshTimer = Timer.periodic(
      const Duration(seconds: 30), (_) => unawaited(_refreshPromotions()),
    );
    unawaited(_checkAppUpdate());
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final wasVisible = _dashboardTabVisible;
    _dashboardTabVisible = CustomerDashboardVisibility.of(context);
    if (!wasVisible && _dashboardTabVisible) {
      unawaited(_refreshPromotions());
      unawaited(_refreshFundingAccount());
    }
    if (!_walletAlertsVisible) unawaited(_alertMedia.stopAll());
    if (MediaQuery.disableAnimationsOf(context)) {
      _motionController.stop();
    } else if (!_motionController.isAnimating) {
      _motionController.repeat(reverse: true);
    }
  }

  bool _dashboardTabVisible = true;

  bool get _walletAlertsVisible =>
      mounted &&
      _dashboardTabVisible &&
      (ModalRoute.of(context)?.isCurrent ?? true) &&
      WidgetsBinding.instance.lifecycleState == AppLifecycleState.resumed;

  @override
  void dispose() {
    _dualAccountPollTimer?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    _motionController.dispose();
    _refreshController.dispose();
    _walletAlertPoller?.dispose();
    _announcementRefreshTimer?.cancel();
    _announcementExpiryTimer?.cancel();
    unawaited(_alertMedia.stopAll());
    CustomerSettingsEvents.changes.removeListener(_applyCustomerSettingsEvent);
    searchController.dispose();
    if (_ownsClient) {
      _client.close();
    }
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed && mounted) {
      _loadServiceAvailability();
      unawaited(_checkAppUpdate());
      unawaited(_refreshPromotions());
    } else {
      unawaited(_alertMedia.stopAll());
    }
  }

  Future<void> _checkAppUpdate() async {
    if (_checkingAppUpdate ||
        !mounted ||
        kIsWeb ||
        defaultTargetPlatform != TargetPlatform.android) {
      return;
    }
    _checkingAppUpdate = true;
    try {
      final preferences = await SharedPreferences.getInstance();
      final token = await getSavedAuthToken(preferences);
      if (token == null || token.isEmpty || !mounted) return;
      final api = CustomerExperienceApi(client: _client);
      await checkCustomerAppUpdate(
        context: context,
        isWeb: kIsWeb,
        platform: defaultTargetPlatform,
        api: api,
      );
    } catch (_) {
      // Update checks are best-effort; offline customers remain in the app.
    } finally {
      _checkingAppUpdate = false;
    }
  }

  Future<String?> getSavedAuthToken(
    SharedPreferences preferences,
  ) async {
    final String? secureSessionToken = await SessionStore.readToken();
    if (secureSessionToken != null && secureSessionToken.trim().isNotEmpty) {
      String token = secureSessionToken.trim();
      if (token.toLowerCase().startsWith('bearer ')) {
        token = token.substring(7).trim();
      }
      if (token.isNotEmpty) return token;
    }

    const List<String> tokenKeys = <String>[
      'auth_token',
      'token',
      'access_token',
      'accessToken',
      'jwt_token',
      'jwt',
    ];

    for (final String key in tokenKeys) {
      final String? value = preferences.getString(key);

      if (value == null || value.trim().isEmpty) {
        continue;
      }

      String token = value.trim();

      if (token.toLowerCase().startsWith('bearer ')) {
        token = token.substring(7).trim();
      }

      if (token.isNotEmpty) {
        return token;
      }
    }

    return null;
  }

  Future<bool> loadDashboard({
    bool refreshing = false,
  }) async {
    if (refreshing && isRefreshing) {
      return false;
    }

    bool receivedFreshWalletBalance = false;

    if (mounted) {
      setState(() {
        if (refreshing) {
          isRefreshing = true;
        } else {
          isLoading = true;
        }
      });
    }

    try {
      final SharedPreferences preferences =
          await SharedPreferences.getInstance();

      final String savedName = preferences.getString('user_name') ??
          preferences.getString('full_name') ??
          preferences.getString('name') ??
          'Customer';

      final double savedBalance = preferences.getDouble('wallet_balance') ?? 0;

      if (mounted) {
        setState(() {
          userName = savedName.trim().isEmpty ? 'Customer' : savedName.trim();
          walletBalance = savedBalance;
          walletBalanceAvailable = preferences.containsKey('wallet_balance');
        });
      }

      unawaited(_loadServiceAvailability());

      final String? token = await getSavedAuthToken(preferences);

      if (token == null || token.isEmpty) {
        _walletAlertPoller?.stop();
        if (mounted) {
          setState(() {
            _referralLoadGeneration++;
            _referralPresentationPolicy = null;
            isLoadingRecentActivity = false;
            recentActivityError =
                'Your login session has expired. Please log in again.';
            _announcementsLoading = false;
            _announcementsError =
                'Your login session has expired. Please log in again.';
          });
        }
        return false;
      }

      unawaited(_loadCustomerNotificationSettings(token));
      _startWalletAlertPolling(token);
      // Secondary services have their own state and cannot delay the dashboard.
      unawaited(_loadRecentTransactions(token));
      unawaited(_loadNotificationSummary(token));
      unawaited(_loadSchoolPortalMemberships(token));
      unawaited(_loadFundingAccount(token));
      // Referral presentation is independently fetched and never gates the
      // wallet or Admin campaign delivery.
      unawaited(_loadReferralPresentation(token));
      // Announcements are deliberately non-blocking: dashboard data remains
      // usable if the campaign service is slow or unavailable.
      unawaited(_loadAnnouncements(token));
      receivedFreshWalletBalance = await _loadWalletBalance(token, preferences);
    } catch (_) {
      // Keep locally saved dashboard values.
    } finally {
      if (mounted) {
        setState(() {
          isLoading = false;
          isRefreshing = false;
          walletBalanceRefreshFailed = !receivedFreshWalletBalance;
        });
      }
    }

    return receivedFreshWalletBalance;
  }

  Future<void> _loadCustomerNotificationSettings(String sessionToken) async {
    final generation = _customerSettingsGeneration;
    try {
      final settings = await _customerSettingsApi.load();
      if (await SessionStore.readToken() != sessionToken) return;
      if (!mounted || generation != _customerSettingsGeneration) return;
      setState(() {
        _customerSettings = settings;
        _customerSettingsGeneration++;
      });
    } catch (_) {
      // Preference failure does not block wallet access; safe defaults remain.
    }
  }

  void _applyCustomerSettingsEvent() {
    final event = CustomerSettingsEvents.changes.value;
    if (!mounted ||
        event == null ||
        event.sessionToken != _walletAlertSessionToken) {
      return;
    }
    if (_customerSettings.soundNotifications &&
        !event.settings.soundNotifications) {
      unawaited(_alertMedia.stopSound());
    }
    if (_customerSettings.voiceAnnouncements &&
        !event.settings.voiceAnnouncements) {
      unawaited(_alertMedia.stopSpeech());
    }
    if (_pendingAlertMediaSettings != null) {
      _pendingAlertMediaSettings = event.settings;
    }
    setState(() {
      _customerSettings = event.settings;
      _customerSettingsGeneration++;
    });
  }

  Future<bool> _isAlertSessionValid(String sessionToken) async {
    final valid = await SessionStore.readToken() == sessionToken;
    if (!valid) {
      unawaited(_alertMedia.stopAll());
      if (mounted &&
          (_activeWalletAlert != null || _pendingAlertMediaAlert != null)) {
        setState(() {
          _activeWalletAlert = null;
          _pendingAlertMediaAlert = null;
          _pendingAlertMediaSettings = null;
        });
      }
    }
    return valid;
  }

  void _toggleWalletBalanceVisibility() {
    final hideNow = !hideBalance;
    setState(() => hideBalance = hideNow);
    if (hideNow) unawaited(_alertMedia.stopSpeech());
  }

  Future<void> _playPendingAlertMedia(String sessionToken) async {
    final alert = _pendingAlertMediaAlert;
    final settings = _pendingAlertMediaSettings;
    if (!mounted ||
        alert == null ||
        settings == null ||
        !_walletAlertsVisible) {
      return;
    }
    final messenger = ScaffoldMessenger.of(context);
    if (!await _isAlertSessionValid(sessionToken) || !_walletAlertsVisible) return;
    _pendingAlertMediaAlert = null;
    _pendingAlertMediaSettings = null;
    final result = await _alertMedia.playIncomingAlert(
      alert,
      settings,
      walletBalanceHidden: hideBalance,
    );
    if (!mounted || !await _isAlertSessionValid(sessionToken)) return;
    if (settings.soundNotifications && result.soundAvailable == false) {
      messenger.showSnackBar(
        const SnackBar(
          content: Text(
              'Sound is blocked or unavailable. The visual wallet notice is shown.'),
        ),
      );
    }
    if (settings.voiceAnnouncements &&
        !hideBalance &&
        result.voiceAvailable == false) {
      messenger.showSnackBar(
        const SnackBar(
          content: Text(
              'No English device voice is available or playback was blocked. The visual wallet notice is shown.'),
        ),
      );
    }
  }

  void _startWalletAlertPolling(String sessionToken) {
    if (_walletAlertSessionToken != null &&
        _walletAlertSessionToken != sessionToken) {
      _walletAlertPoller?.dispose();
      _walletAlertPoller = null;
    }
    _walletAlertSessionToken = sessionToken;
    _walletAlertPoller ??= CustomerWalletAlertPoller(
      api: _customerSettingsApi,
      isSessionValid: () => _isAlertSessionValid(sessionToken),
      isRouteVisible: () => _walletAlertsVisible,
      onRouteVisible: () async {
        await _playPendingAlertMedia(sessionToken);
        _walletAlertSettingsAtClaim = _customerSettingsGeneration;
      },
      onAlert: (alert, settings) async {
        if (!mounted || !await _isAlertSessionValid(sessionToken)) return;
        final effectiveSettings = settingsForWalletAlert(
          requestGeneration: _walletAlertSettingsAtClaim,
          currentGeneration: _customerSettingsGeneration,
          received: settings,
          current: _customerSettings,
        );
        _pendingAlertMediaAlert = alert;
        _pendingAlertMediaSettings = effectiveSettings;
        setState(() {
          _activeWalletAlert = alert;
          _customerSettings = effectiveSettings;
          _customerSettingsGeneration++;
          walletBalance = alert.balance;
          walletBalanceAvailable = true;
          walletBalanceRefreshFailed = false;
        });
        await _playPendingAlertMedia(sessionToken);
      },
    );
    _walletAlertPoller!.start();
  }

  Future<void> _loadReferralPresentation(String token) async {
    final int generation = ++_referralLoadGeneration;
    if (mounted) setState(() => _referralPresentationPolicy = null);
    try {
      final http.Response response = await _client.get(
        Uri.parse('$baseUrl/auth/referral').replace(
          queryParameters: const <String, String>{
            'historyPage': '1',
            'historyLimit': '1',
          },
        ),
        headers: <String, String>{
          'Authorization': 'Bearer $token',
          'Accept': 'application/json',
        },
      ).timeout(const Duration(seconds: 20));
      if (response.statusCode < 200 || response.statusCode >= 300) return;
      final ReferralPresentationPolicy? policy =
          ReferralPresentationPolicy.parse(
        _decodeDashboardResponse(response.body),
      );
      if (mounted && generation == _referralLoadGeneration) {
        setState(() => _referralPresentationPolicy = policy);
      }
    } catch (_) {
      // No referral campaign is advertised when authoritative policy is
      // unavailable. Other dashboard data and Admin promotions remain usable.
    }
  }

  Future<void> _loadSchoolPortalMemberships(String token) async {
    if (!_schoolPortalSupported) return;
    try {
      final response = await _client.get(
        Uri.parse('$baseUrl/edupay/school/handoff/options'),
        headers: <String, String>{
          'Accept': 'application/json',
          'Authorization': 'Bearer $token',
        },
      );
      final decoded = _decodeDashboardResponse(response.body);
      final schools = decoded is Map ? decoded['schools'] : null;
      if (!mounted || response.statusCode != 200 || schools is! List) return;
      setState(() {
        schoolPortalMemberships = schools
            .whereType<Map>()
            .map((row) => Map<String, dynamic>.from(row))
            .toList();
      });
    } catch (_) {
      // School Portal eligibility is optional and must not block the dashboard.
    }
  }

  Future<void> _openSchoolPortal() async {
    if (isOpeningSchoolPortal || schoolPortalMemberships.isEmpty) return;
    Map<String, dynamic>? selected = schoolPortalMemberships.length == 1
        ? schoolPortalMemberships.first
        : null;
    if (selected == null) {
      selected = await showModalBottomSheet<Map<String, dynamic>>(
        context: context,
        showDragHandle: true,
        builder: (context) => SafeArea(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(20, 4, 20, 24),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text(
                  'Select a school',
                  style: TextStyle(fontSize: 20, fontWeight: FontWeight.w800),
                ),
                const SizedBox(height: 12),
                ...schoolPortalMemberships.map(
                  (school) => ListTile(
                    leading: const Icon(
                      Icons.school_rounded,
                      color: ServicePayColors.accent,
                    ),
                    title: Text(school['schoolName']?.toString() ?? 'School'),
                    subtitle: Text(school['role']?.toString() ?? ''),
                    onTap: () => Navigator.of(context).pop(school),
                  ),
                ),
              ],
            ),
          ),
        ),
      );
    }
    if (selected == null || !mounted) return;
    setState(() => isOpeningSchoolPortal = true);
    final client = createSchoolPortalHandoffClient();
    try {
      final prefs = await SharedPreferences.getInstance();
      final token = await getSavedAuthToken(prefs);
      if (token == null) throw Exception('Please sign in again.');
      final response = await client.post(
        Uri.parse('$baseUrl/edupay/school/handoff'),
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
          'Authorization': 'Bearer $token',
        },
        body: jsonEncode({'schoolId': selected['schoolId']}),
      );
      final decoded = _decodeDashboardResponse(response.body);
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw Exception(_dashboardResponseMessage(
          decoded,
          fallback: 'Unable to open School Portal.',
        ));
      }
      final portalUrl =
          decoded is Map ? decoded['portalUrl']?.toString() : null;
      final opened = await launchUrl(
        Uri.parse(portalUrl ?? 'https://admin.servicepay.ng/school/'),
        webOnlyWindowName: '_self',
      );
      if (!opened) throw Exception('Unable to open School Portal.');
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(SnackBar(
          content: Text(error.toString().replaceFirst('Exception: ', '')),
        ));
      }
    } finally {
      client.close();
      if (mounted) setState(() => isOpeningSchoolPortal = false);
    }
  }

  Widget buildSchoolPortalCard() {
    if (!_schoolPortalSupported || schoolPortalMemberships.isEmpty) {
      return const SizedBox.shrink();
    }
    return InkWell(
      key: const Key('customer-school-portal-card'),
      borderRadius: BorderRadius.circular(20),
      onTap: isOpeningSchoolPortal ? null : _openSchoolPortal,
      child: Ink(
        padding: const EdgeInsets.all(18),
        decoration: BoxDecoration(
          gradient: const LinearGradient(
            colors: [
              CustomerDashboardPalette.navy,
              ServicePayColors.brand,
            ],
          ),
          borderRadius: BorderRadius.circular(20),
        ),
        child: Row(children: [
          const Icon(Icons.school_rounded, color: Colors.white, size: 34),
          const SizedBox(width: 14),
          const Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  'SCHOOL PORTAL',
                  style: TextStyle(
                    color: Colors.white,
                    fontSize: 20,
                    fontWeight: FontWeight.w700,
                  ),
                ),
                SizedBox(height: 4),
                Text(
                  'Manage your school',
                  style: TextStyle(
                    color: Color(0xFFDCE8F8),
                    fontSize: 14,
                  ),
                ),
              ],
            ),
          ),
          if (isOpeningSchoolPortal)
            const SizedBox(
              width: 20,
              height: 20,
              child: CircularProgressIndicator(
                strokeWidth: 2,
                color: Colors.white,
              ),
            )
          else
            const Icon(Icons.arrow_forward_rounded, color: Colors.white),
        ]),
      ),
    );
  }

  Future<void> _refreshPromotions() async {
    if (!_walletAlertsVisible || _announcementsRequestInFlight) return;
    try {
      final preferences = await SharedPreferences.getInstance();
      final token = await getSavedAuthToken(preferences);
      if (token != null && token.isNotEmpty && mounted) {
        await _loadAnnouncements(token, silent: true);
      }
    } catch (_) {
      // The existing refresh control remains available; never interrupt Home.
    }
  }

  void _schedulePromotionExpiry() {
    _announcementExpiryTimer?.cancel();
    final now = DateTime.now();
    final ends = announcements
        .map((item) => item.endsAt)
        .whereType<DateTime>()
        .where((end) => end.isAfter(now))
        .toList()..sort();
    if (ends.isEmpty) return;
    _announcementExpiryTimer = Timer(
        ends.first.difference(now) + const Duration(milliseconds: 1), () {
      if (!mounted) return;
      final current = DateTime.now();
      setState(() {
        announcements = announcements.where((item) =>
            item.endsAt == null || current.isBefore(item.endsAt!)).toList();
        _announcementResponseEmpty = announcements.isEmpty;
      });
      _schedulePromotionExpiry();
    });
  }

  Future<void> _loadAnnouncements(String token, {bool silent = false}) async {
    if (_announcementsRequestInFlight) return;
    _announcementsRequestInFlight = true;
    final AnnouncementService service = AnnouncementService(
      client: _client,
      token: token,
      baseUrl: baseUrl,
    );
    _announcementService = service;
    _rewardProgressService = RewardProgressService(
      client: _client,
      token: token,
      baseUrl: baseUrl,
    );
    try {
      if (mounted) {
        setState(() {
          if (!silent) _announcementsLoading = true;
          _announcementsError = null;
        });
      }
      final List<ServicePayAnnouncement> loaded = await service.fetchActive(
        retainedBannerIds: _sessionPopupCompletedBanners.keys,
      );
      if (mounted) {
        final List<ServicePayAnnouncement> visible =
            mergeAnnouncementSessionState(
          loaded: loaded,
          current: announcements,
          popupCompletedBanners: _sessionPopupCompletedBanners,
          hiddenBannerIds: _sessionHiddenBannerIds,
          authoritative: service.authoritativeDashboardFeed,
        )
                .where((item) => !promotesHiddenCustomerService(
                    '${item.title} ${item.message} ${item.cta ?? ''}'))
                .toList();
        setState(() {
          // The backend intentionally returns EVERY_LOGIN announcements once
          // per login token. Popup-completed BOTH banners are also retained
          // independently, unless the customer explicitly removed the banner.
          announcements = visible;
          _announcementResponseEmpty = visible.isEmpty;
          _announcementsLoading = false;
          _announcementsError = null;
        });
        _schedulePromotionExpiry();
      }
    } catch (_) {
      if (mounted) {
        setState(() {
          _announcementsLoading = false;
          _announcementResponseEmpty = false;
          _announcementsError = 'Updates could not be loaded.';
        });
      }
      // Campaign delivery must never interrupt dashboard usage.
    } finally {
      _announcementsRequestInFlight = false;
    }
  }

  Future<bool> _loadWalletBalance(
    String token,
    SharedPreferences preferences,
  ) async {
    try {
      final http.Response response = await _client.get(
        Uri.parse('$baseUrl/wallet'),
        headers: <String, String>{
          'Accept': 'application/json',
          'Authorization': 'Bearer $token',
        },
      ).timeout(
        const Duration(seconds: 30),
      );

      if (response.statusCode != 200) {
        return false;
      }

      final dynamic decoded = _decodeDashboardResponse(response.body);

      if (decoded is! Map) {
        return false;
      }

      final Map<String, dynamic> data = Map<String, dynamic>.from(decoded);
      dynamic rawBalance = data['walletBalance'] ?? data['balance'];

      if (data['data'] is Map) {
        final Map<String, dynamic> nested = Map<String, dynamic>.from(
          data['data'] as Map,
        );
        rawBalance ??= nested['walletBalance'] ?? nested['balance'];
      }

      final double? freshBalance = rawBalance is num
          ? rawBalance.toDouble()
          : double.tryParse(rawBalance?.toString() ?? '');

      if (freshBalance == null) {
        return false;
      }

      await preferences.setDouble('wallet_balance', freshBalance);

      if (mounted) {
        setState(() {
          walletBalance = freshBalance;
          walletBalanceAvailable = true;
        });
      }

      return true;
    } catch (_) {
      return false;
    }
  }

  Future<void> _refreshFundingAccount() async {
    final token = await SessionStore.readToken();
    if (!mounted || token == null || token.isEmpty) return;
    await _loadFundingAccount(token);
  }

  Future<void> _refreshWalletAfterData() async {
    if (!mounted) return;
    try {
      final preferences = await SharedPreferences.getInstance();
      final token = await getSavedAuthToken(preferences);
      if (!mounted || token == null || token.isEmpty) return;
      // Read the authoritative balance after success, refund or uncertainty.
      // Never subtract the form amount locally or infer a refund from timeout.
      final refreshed = await _loadWalletBalance(token, preferences);
      if (mounted) {
        setState(() => walletBalanceRefreshFailed = !refreshed);
      }
    } catch (_) {
      if (mounted) setState(() => walletBalanceRefreshFailed = true);
    }
  }

  Future<void> _loadFundingAccount(String token) async {
    final revision = ++_fundingAccountReadRevision;
    try {
      final http.Response response = await _client.get(
        Uri.parse('$baseUrl/securewave/virtual-account'),
        headers: <String, String>{
          'Accept': 'application/json',
          'Authorization': 'Bearer $token',
        },
      ).timeout(const Duration(seconds: 20));
      if (response.statusCode < 200 || response.statusCode >= 300) return;
      final dynamic decoded = _decodeDashboardResponse(response.body);
      if (decoded is! Map || decoded['success'] == false) return;
      final dynamic data = decoded['data'];
      if (data is! Map) return;
      final dynamic byProvider = data['accountsByProvider'];
      final dynamic legacyAccount =
          data['virtualAccount'] ?? data['virtual_account'] ?? data;

      Map<String, dynamic> extractMap(dynamic raw) =>
          raw is Map ? Map<String, dynamic>.from(raw) : <String, dynamic>{};

      final Map<String, dynamic> psMap = byProvider is Map && byProvider['PAYSTACK'] is Map
          ? extractMap(byProvider['PAYSTACK'])
          : <String, dynamic>{};
      final Map<String, dynamic> swMap = byProvider is Map && byProvider['SECUREWAVENG'] is Map
          ? extractMap(byProvider['SECUREWAVENG'])
          : extractMap(legacyAccount);

      String readStr(Map<String, dynamic> m, List<String> keys) {
        for (final k in keys) {
          final v = (m[k] ?? '').toString().trim();
          if (v.isNotEmpty) return v;
        }
        return '';
      }

      final String psStatus = readStr(psMap, const ['status']).toUpperCase();
      final String psNum = readStr(psMap, const ['accountNumber', 'account_number']);
      final String psName = readStr(psMap, const ['accountName', 'account_name']);
      final String psBank = readStr(psMap, const ['bankName', 'bank_name', 'bank']);

      final String swStatus = readStr(swMap, const ['status']).toUpperCase();
      final String swNum = readStr(swMap, const ['accountNumber', 'account_number']);
      final String swName = readStr(swMap, const ['accountName', 'account_name']);
      final String swBank = readStr(swMap, const ['bankName', 'bank_name', 'bank']);

      if (!mounted || revision != _fundingAccountReadRevision) return;
      setState(() {
        _dualAccountsLoaded = true;
        _paystackAccountStatus = psStatus.isEmpty
            ? (psNum.isNotEmpty ? 'ACTIVE' : 'NOT_CREATED')
            : psStatus;
        _paystackAccountNumber = _paystackAccountStatus == 'ACTIVE' ? psNum : '';
        _paystackAccountName = _paystackAccountStatus == 'ACTIVE' ? psName : '';
        _paystackAccountBank = _paystackAccountStatus == 'ACTIVE'
            ? (psBank.isNotEmpty ? psBank : 'Wema Bank')
            : 'Wema Bank';

        _securewaveAccountStatus = swStatus.isEmpty
            ? (swNum.isNotEmpty ? 'ACTIVE' : 'NOT_CREATED')
            : swStatus;
        _securewaveAccountNumber = _securewaveAccountStatus == 'ACTIVE' ? swNum : '';
        _securewaveAccountName = _securewaveAccountStatus == 'ACTIVE' ? swName : '';
        _securewaveAccountBank = _securewaveAccountStatus == 'ACTIVE' ? swBank : '';

        // Keep legacy single-account fields populated for any existing helpers
        if (_securewaveAccountNumber.isNotEmpty) {
          fundingAccountNumber = _securewaveAccountNumber;
          fundingAccountName = _securewaveAccountName;
          fundingAccountBank = _securewaveAccountBank;
        } else if (_paystackAccountNumber.isNotEmpty) {
          fundingAccountNumber = _paystackAccountNumber;
          fundingAccountName = _paystackAccountName;
          fundingAccountBank = _paystackAccountBank;
        } else {
          fundingAccountNumber = '';
          fundingAccountName = '';
          fundingAccountBank = '';
        }
      });

      final bool psPending = _paystackAccountNumber.isEmpty &&
          (_paystackAccountStatus == 'PENDING' || _paystackAccountStatus == 'NOT_CREATED');
      final bool swPending = _securewaveAccountNumber.isEmpty &&
          (_securewaveAccountStatus == 'PENDING' || _securewaveAccountStatus == 'NOT_CREATED');
      if ((psPending || swPending) && _dualAccountPollCount < 10) {
        _dualAccountPollTimer?.cancel();
        _dualAccountPollTimer = Timer(const Duration(seconds: 12), () {
          if (!mounted) return;
          _dualAccountPollCount += 1;
          unawaited(_loadFundingAccount(token));
        });
      } else {
        _dualAccountPollTimer?.cancel();
      }
    } catch (_) {
      // Optional funding information; wallet stays usable.
    }
  }

  Future<void> _copySpecificAccountNumber(String accountNumber) async {
    final String clean = accountNumber.trim();
    if (clean.isEmpty) return;
    await Clipboard.setData(ClipboardData(text: clean));
    if (!mounted) return;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        const SnackBar(content: Text('Account Number Copied')),
      );
  }

  Future<void> _copyFundingAccount() => _copySpecificAccountNumber(fundingAccountNumber);

  Future<void> _loadRecentTransactions(String token) async {
    if (mounted) {
      setState(() {
        isLoadingRecentActivity = true;
        recentActivityError = '';
      });
    }

    try {
      final http.Response response = await _client.get(
        Uri.parse('$baseUrl/transactions').replace(
          queryParameters: const <String, String>{
            'limit': '5',
          },
        ),
        headers: <String, String>{
          'Accept': 'application/json',
          'Authorization': 'Bearer $token',
        },
      ).timeout(
        const Duration(seconds: 30),
      );

      final dynamic decoded = _decodeDashboardResponse(response.body);

      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw StateError(
          _dashboardResponseMessage(
            decoded,
            fallback: 'Unable to load recent activity.',
          ),
        );
      }

      final List<Map<String, dynamic>>? loaded =
          _extractRecentTransactions(decoded);

      if (loaded == null) {
        throw StateError('Recent activity returned an invalid response.');
      }

      loaded.sort((Map<String, dynamic> left, Map<String, dynamic> right) {
        final DateTime? leftDate = _recentTransactionDate(left);
        final DateTime? rightDate = _recentTransactionDate(right);

        return (rightDate?.millisecondsSinceEpoch ?? 0).compareTo(
          leftDate?.millisecondsSinceEpoch ?? 0,
        );
      });

      if (!mounted) {
        return;
      }

      setState(() {
        recentTransactions = loaded.take(5).toList();
        recentActivityError = '';
      });
    } catch (error) {
      if (!mounted) {
        return;
      }

      setState(() {
        recentTransactions = <Map<String, dynamic>>[];
        recentActivityError = error
            .toString()
            .replaceFirst('Bad state: ', '')
            .replaceFirst('Exception: ', '');
      });
    } finally {
      if (mounted) {
        setState(() {
          isLoadingRecentActivity = false;
        });
      }
    }
  }

  Future<void> _loadNotificationSummary(String token) async {
    try {
      final http.Response response = await _client.get(
        Uri.parse('$baseUrl/notifications'),
        headers: <String, String>{
          'Accept': 'application/json',
          'Authorization': 'Bearer $token',
        },
      ).timeout(
        const Duration(seconds: 20),
      );

      final dynamic decoded = _decodeDashboardResponse(response.body);

      if (response.statusCode < 200 ||
          response.statusCode >= 300 ||
          decoded is! Map ||
          decoded['success'] != true) {
        return;
      }

      final dynamic rawCount = decoded['unreadCount'];
      final int? count = rawCount is num
          ? rawCount.toInt()
          : int.tryParse(rawCount?.toString() ?? '');

      if (!mounted || count == null) {
        return;
      }

      setState(() {
        unreadNotifications = count < 0 ? 0 : count;
      });
    } catch (_) {
      // Keep the last known notification count without showing fake unread data.
    }
  }

  Future<void> _loadActiveServiceStatuses(String token) async {
    if (mounted) {
      setState(() {
        isLoadingServiceStatuses = true;
      });
    }

    try {
      final List<List<Map<String, dynamic>>> results =
          await Future.wait<List<Map<String, dynamic>>>(
        <Future<List<Map<String, dynamic>>>>[
          _loadDashboardList(token, '/delivery/my', <String>['deliveries']),
          _loadDashboardList(
            token,
            '/marketplace/orders/mine',
            <String>['orders'],
          ),
          _loadDashboardList(
            token,
            '/solar/my-finance',
            <String>['finances', 'finance'],
          ),
          _loadDashboardList(
            token,
            '/phone-financing/my-finance',
            <String>['finances', 'finance'],
          ),
          _loadDashboardList(
            token,
            '/empowerment/my-applications',
            <String>['applications'],
          ),
        ],
      );

      final List<_DashboardServiceStatus> statuses =
          <_DashboardServiceStatus>[];

      void addLatest({
        required List<Map<String, dynamic>> records,
        required String service,
        required String statusKey,
        required Set<String> terminalStatuses,
        required IconData icon,
        required String Function(Map<String, dynamic>) detail,
      }) {
        final List<Map<String, dynamic>> active = records.where(
          (Map<String, dynamic> record) {
            final String status =
                record[statusKey]?.toString().trim().toUpperCase() ?? '';
            return status.isNotEmpty && !terminalStatuses.contains(status);
          },
        ).toList()
          ..sort(
            (Map<String, dynamic> left, Map<String, dynamic> right) =>
                (_recentTransactionDate(right)?.millisecondsSinceEpoch ?? 0)
                    .compareTo(
              _recentTransactionDate(left)?.millisecondsSinceEpoch ?? 0,
            ),
          );

        if (active.isEmpty) {
          return;
        }

        final Map<String, dynamic> record = active.first;
        final String status =
            record[statusKey]!.toString().trim().replaceAll('_', ' ');
        statuses.add(
          _DashboardServiceStatus(
            service: service,
            status: status,
            detail: detail(record),
            icon: icon,
          ),
        );
      }

      addLatest(
        records: results[0],
        service: 'Delivery',
        statusKey: 'status',
        terminalStatuses: const <String>{
          'DELIVERED',
          'CANCELLED',
          'FAILED',
        },
        icon: Icons.local_shipping_rounded,
        detail: (Map<String, dynamic> item) {
          return (item['packageName'] ??
                  item['trackingNumber'] ??
                  'Delivery in progress')
              .toString();
        },
      );
      addLatest(
        records: results[1],
        service: 'Marketplace',
        statusKey: 'orderStatus',
        terminalStatuses: const <String>{
          'DELIVERED',
          'CANCELLED',
          'REFUNDED',
          'FAILED',
        },
        icon: Icons.storefront_rounded,
        detail: (Map<String, dynamic> item) {
          final String id = (item['_id'] ?? item['id'] ?? '').toString();
          return id.isEmpty ? 'Marketplace order' : 'Order ${_shortId(id)}';
        },
      );
      addLatest(
        records: results[2],
        service: 'Solar',
        statusKey: 'status',
        terminalStatuses: const <String>{
          'COMPLETED',
          'CANCELLED',
          'REJECTED',
          'FAILED',
        },
        icon: Icons.solar_power_rounded,
        detail: _financeStatusDetail,
      );
      addLatest(
        records: results[3],
        service: 'Phone Financing',
        statusKey: 'status',
        terminalStatuses: const <String>{
          'COMPLETED',
          'CANCELLED',
          'REJECTED',
          'FAILED',
        },
        icon: Icons.phone_android_rounded,
        detail: _financeStatusDetail,
      );
      addLatest(
        records: results[4],
        service: 'Empowerment',
        statusKey: 'applicationStatus',
        terminalStatuses: const <String>{
          'COMPLETED',
          'CANCELLED',
          'REJECTED',
          'FAILED',
        },
        icon: Icons.volunteer_activism_rounded,
        detail: (Map<String, dynamic> item) {
          final dynamic program = item['program'];
          if (program is Map) {
            final String name =
                (program['name'] ?? program['title'] ?? '').toString().trim();
            if (name.isNotEmpty) return name;
          }
          return (item['verificationStatus'] ?? 'Application update')
              .toString();
        },
      );

      if (mounted) {
        setState(() {
          activeServiceStatuses = statuses;
        });
      }
    } finally {
      if (mounted) {
        setState(() {
          isLoadingServiceStatuses = false;
        });
      }
    }
  }

  Future<List<Map<String, dynamic>>> _loadDashboardList(
    String token,
    String path,
    List<String> keys,
  ) async {
    try {
      final http.Response response = await _client.get(
        Uri.parse('$baseUrl$path'),
        headers: <String, String>{
          'Accept': 'application/json',
          'Authorization': 'Bearer $token',
        },
      ).timeout(const Duration(seconds: 20));
      final dynamic decoded = _decodeDashboardResponse(response.body);
      if (response.statusCode < 200 || response.statusCode >= 300) {
        return <Map<String, dynamic>>[];
      }

      dynamic value = decoded;
      if (decoded is Map) {
        for (final String key in keys) {
          if (decoded[key] is List) {
            value = decoded[key];
            break;
          }
          if (decoded['data'] is Map && decoded['data'][key] is List) {
            value = decoded['data'][key];
            break;
          }
        }
      }

      if (value is Map) {
        value = <dynamic>[value];
      }
      if (value is! List) {
        return <Map<String, dynamic>>[];
      }
      return value
          .whereType<Map>()
          .map((Map item) => Map<String, dynamic>.from(item))
          .toList();
    } catch (_) {
      return <Map<String, dynamic>>[];
    }
  }

  String _shortId(String value) =>
      value.length <= 8 ? value : value.substring(value.length - 8);

  String _financeStatusDetail(Map<String, dynamic> finance) {
    final dynamic schedule = finance['paymentSchedule'] ?? finance['schedule'];
    if (schedule is List) {
      for (final dynamic entry in schedule) {
        if (entry is! Map) continue;
        final String status =
            entry['status']?.toString().trim().toUpperCase() ?? '';
        final String due = entry['dueDate']?.toString().trim() ?? '';
        if (status == 'PENDING' && due.isNotEmpty) {
          final DateTime? date = DateTime.tryParse(due)?.toLocal();
          if (date != null) {
            return 'Next payment ${date.day}/${date.month}/${date.year}';
          }
        }
      }
    }
    final String reference = (finance['reference'] ?? '').toString().trim();
    return reference.isEmpty ? 'Finance plan active' : reference;
  }

  dynamic _decodeDashboardResponse(String body) {
    if (body.trim().isEmpty) {
      return null;
    }

    try {
      return jsonDecode(body);
    } catch (_) {
      return null;
    }
  }

  String _dashboardResponseMessage(
    dynamic decoded, {
    required String fallback,
  }) {
    if (decoded is Map) {
      final dynamic message =
          decoded['message'] ?? decoded['error'] ?? decoded['detail'];

      if (message != null && message.toString().trim().isNotEmpty) {
        return message.toString();
      }
    }

    return fallback;
  }

  List<Map<String, dynamic>>? _extractRecentTransactions(dynamic decoded) {
    dynamic list;

    if (decoded is List) {
      list = decoded;
    } else if (decoded is Map) {
      list = decoded['transactions'];

      if (list == null && decoded['data'] is Map) {
        list = decoded['data']['transactions'];
      }

      if (list == null && decoded['data'] is List) {
        list = decoded['data'];
      }

      if (list == null && decoded['wallet'] is Map) {
        list = decoded['wallet']['transactions'];
      }
    }

    if (list is! List) {
      return null;
    }

    final List<Map<String, dynamic>> transactions = list
        .whereType<Map>()
        .map(
          (Map item) => Map<String, dynamic>.from(item),
        )
        .toList();

    if (list.isNotEmpty && transactions.isEmpty) {
      return null;
    }

    return transactions;
  }

  String _recentTransactionTitle(Map<String, dynamic> transaction) {
    final dynamic value = transaction['serviceType'] ??
        transaction['type'] ??
        transaction['transactionType'] ??
        transaction['category'] ??
        'Transaction';
    final String cleaned =
        value.toString().replaceAll('_', ' ').replaceAll('-', ' ').trim();

    if (cleaned.isEmpty) {
      return 'Transaction';
    }

    return cleaned
        .split(RegExp(r'\s+'))
        .where((String word) => word.isNotEmpty)
        .map(
          (String word) =>
              '${word[0].toUpperCase()}${word.substring(1).toLowerCase()}',
        )
        .join(' ');
  }

  String _recentTransactionDescription(Map<String, dynamic> transaction) {
    final dynamic value = transaction['description'] ??
        transaction['narration'] ??
        transaction['message'] ??
        transaction['counterparty'] ??
        transaction['recipientPhone'] ??
        transaction['phone'];
    final String text = value?.toString().trim() ?? '';

    return text.isEmpty ? 'Details unavailable' : text;
  }

  String _recentTransactionStatus(Map<String, dynamic> transaction) {
    final dynamic rawStatus =
        transaction['status'] ?? transaction['paymentStatus'];
    final String status = rawStatus?.toString().trim().toUpperCase() ?? '';

    if (status.isEmpty) {
      return 'STATUS UNAVAILABLE';
    }

    if (status == 'SUCCESS' || status == 'COMPLETED' || status == 'PAID') {
      return 'SUCCESSFUL';
    }

    if (status == 'FAIL' ||
        status == 'FAILED' ||
        status == 'DECLINED' ||
        status == 'CANCELLED') {
      return 'FAILED';
    }

    return status;
  }

  double? _recentTransactionAmount(Map<String, dynamic> transaction) {
    final dynamic value = transaction['amount'] ??
        transaction['totalAmount'] ??
        transaction['value'];

    if (value == null) {
      return null;
    }

    if (value is num) {
      return value.toDouble();
    }

    return double.tryParse(value.toString().replaceAll(',', '').trim());
  }

  String? _recentTransactionDirection(Map<String, dynamic> transaction) {
    final String direction =
        (transaction['direction'] ?? '').toString().trim().toUpperCase();

    if (direction == 'CREDIT' || direction == 'DEBIT') {
      return direction;
    }

    return null;
  }

  DateTime? _recentTransactionDate(Map<String, dynamic> transaction) {
    final dynamic value = transaction['createdAt'] ??
        transaction['date'] ??
        transaction['transactionDate'] ??
        transaction['updatedAt'];

    return value == null
        ? null
        : DateTime.tryParse(value.toString())?.toLocal();
  }

  String _recentTransactionDateLabel(Map<String, dynamic> transaction) {
    final DateTime? date = _recentTransactionDate(transaction);

    if (date == null) {
      return 'Date unavailable';
    }

    final String day = date.day.toString().padLeft(2, '0');
    final String month = date.month.toString().padLeft(2, '0');
    final String hour = date.hour.toString().padLeft(2, '0');
    final String minute = date.minute.toString().padLeft(2, '0');

    return '$day/$month/${date.year} • $hour:$minute';
  }

  IconData _recentTransactionIcon(String title) {
    final String value = title.toLowerCase();

    if (value.contains('airtime')) return Icons.phone_android_rounded;
    if (value.contains('data')) return Icons.wifi_rounded;
    if (value.contains('transfer')) return Icons.send_rounded;
    if (value.contains('fund') || value.contains('wallet')) {
      return Icons.account_balance_wallet_rounded;
    }
    if (value.contains('delivery') || value.contains('logistic')) {
      return Icons.local_shipping_rounded;
    }
    if (value.contains('electric')) return Icons.lightbulb_rounded;
    if (value.contains('cable')) return Icons.live_tv_rounded;

    return Icons.receipt_long_rounded;
  }

  Future<void> _refreshDashboard() async {
    if (isRefreshing || isLoading) {
      return;
    }

    setState(() => _championsRefreshVersion++);
    _refreshController.repeat();
    final bool refreshed = await loadDashboard(refreshing: true);
    _refreshController.stop();
    _refreshController.reset();

    if (!mounted) {
      return;
    }

    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(
            refreshed
                ? 'Dashboard updated'
                : 'Saved dashboard data is still showing',
          ),
          behavior: SnackBarBehavior.floating,
          duration: Duration(seconds: 2),
          backgroundColor: refreshed ? primaryGreen : const Color(0xFF5F6C64),
        ),
      );
  }

  Future<void> _loadServiceAvailability() async {
    try {
      final CustomerFeatureConfiguration loaded =
          await CustomerFeatureConfigurationService(client: _client).load();
      final Map<String, bool> fresh = <String, bool>{
        for (final MapEntry<String, CustomerFeatureConfig> entry
            in loaded.features.entries)
          entry.key: entry.value.effectiveEnabled,
      };
      final Map<String, bool> legacyAvailability = <String, bool>{
        for (final MapEntry<String, bool> entry in serviceAvailability.entries)
          entry.key: _featureForKey(entry.key).effectiveEnabled,
      };
      legacyAvailability.addAll(fresh);

      if (!mounted) {
        return;
      }

      setState(() {
        featureConfiguration = loaded;
        serviceAvailability = legacyAvailability;
      });
    } catch (_) {
      // CustomerFeatureConfigurationService already retains the last known
      // safe state. Keep the old service map as a second safety net.
    }
  }

  CustomerFeatureConfig _featureForKey(String key) {
    return featureConfiguration.forKey(
      CustomerFeatureConfigurationService.normalizeKey(key),
    );
  }

  CustomerFeatureConfig _featureForTitle(String title) {
    return _featureForKey(_canonicalFeatureKeyForTitle(title));
  }

  String _canonicalFeatureKeyForTitle(String title) {
    const Map<String, String> map = <String, String>{
      'Keke Napep': 'KEKE_NAPEP',
      'Keke NAPEP': 'KEKE_NAPEP',
      'Transport': 'TRANSPORT',
      'ServicePay Amana': 'AMANA',
      'Airtime': 'AIRTIME',
      'Data': 'DATA',
      'EduPay': 'EDUPAY',
      'Electricity': 'ELECTRICITY',
      'Cable TV': 'CABLE_TV',
      'Exam PIN': 'EXAM_PIN',
      'NIN Verification': 'NIN_VERIFICATION',
      'Delivery': 'DELIVERY',
      'Flight Booking': 'FLIGHT_BOOKING',
      'Withdrawal': 'WITHDRAWAL',
      'Bank Transfer': 'BANK_TRANSFER',
      'Wallet': 'WALLET',
      'Wallet Funding': 'WALLET_FUNDING',
      'ServicePay Transfer': 'SERVICEPAY_TRANSFER',
      'ServicePay Solar': 'SOLAR',
      'Solar': 'SOLAR',
      'Empowerment': 'EMPOWERMENT',
      'Marketplace': 'MARKETPLACE',
      'Properties': 'PROPERTIES',
      'Cash Gift': 'CASH_GIFT',
      'Organizations': 'ORGANIZATIONS',
      'Organization Withdrawals': 'ORGANIZATION_WITHDRAWALS',
      'Phone Financing': 'PHONE_FINANCING',
      'ServicePay Call': 'SERVICEPAY_CALL',
      'Cards': 'CARDS',
      'Mini Apps': 'MINI_APPS',
      'QR Pay': 'QR_PAY',
      'Pay-by-Link': 'PAY_BY_LINK',
      'Request Money': 'REQUEST_MONEY',
      'AI Support': 'AI_SUPPORT',
      'Referral': 'REFERRAL',
      'KYC': 'KYC',
      'Biometrics': 'BIOMETRICS',
      'Transaction PIN': 'TRANSACTION_PIN',
      'Notifications': 'NOTIFICATIONS',
      'Group Wallet / Ajo': 'GROUP_WALLET',
      'Program Sponsor': 'PROGRAM_SPONSOR',
      'Airtime to Cash': 'AIRTIME_TO_CASH',
      'Partner API': 'PARTNER_API',
      'Agent Locator': 'AGENT_LOCATOR',
    };
    return map[title] ?? title;
  }

  bool _isFeatureBlocked(String title) => _featureForTitle(title).isBlocked;

  VoidCallback _guardFeatureTap(String title, VoidCallback onTap) {
    return () {
      final CustomerFeatureConfig feature = _featureForTitle(title);
      if (feature.isBlocked || !feature.visible) {
        if (!feature.visible && !feature.isBlocked) {
          ScaffoldMessenger.of(context).showSnackBar(
            const SnackBar(content: Text('This service is unavailable.')),
          );
          return;
        }
        _handleServiceTap(
          _DashboardService(
            title: title,
            icon: Icons.block_rounded,
            iconColor: ServicePayColors.accent,
            backgroundColor: softGreen,
            keywords: '',
            onTap: onTap,
          ),
        );
        return;
      }
      onTap();
    };
  }

  void _handleServiceTap(_DashboardService service) {
    final CustomerFeatureConfig feature = _featureForTitle(service.title);
    if (feature.isBlocked || !feature.visible) {
      final String message =
          feature.maintenanceMode && feature.message.trim().isNotEmpty
              ? feature.message.trim()
              : 'Temporarily unavailable';
      ScaffoldMessenger.of(context)
        ..hideCurrentSnackBar()
        ..showSnackBar(
          SnackBar(
            content: Text(message),
            behavior: SnackBarBehavior.floating,
          ),
        );
      return;
    }
    service.onTap();
  }

  String? _serviceKeyForTitle(
    String title,
  ) {
    return _canonicalFeatureKeyForTitle(title);
  }

  bool _isServiceVisible(
    String title,
  ) {
    if (isHiddenCustomerService(title)) return false;
    final String? key = _serviceKeyForTitle(title);

    if (key == null) {
      return true;
    }

    return _featureForKey(key).visible;
  }

  String firstName() {
    final String trimmed = userName.trim();

    if (trimmed.isEmpty) {
      return 'Customer';
    }

    return trimmed
        .split(
          RegExp(r'\s+'),
        )
        .first;
  }

  String formatMoney(double amount) {
    final String value = amount.toStringAsFixed(2);

    final List<String> parts = value.split('.');

    final String whole = parts.first;

    final StringBuffer formatted = StringBuffer();

    for (int index = 0; index < whole.length; index++) {
      final int remaining = whole.length - index;

      formatted.write(
        whole[index],
      );

      if (remaining > 1 && remaining % 3 == 1) {
        formatted.write(',');
      }
    }

    return '₦${formatted.toString()}.${parts.last}';
  }

  void openScreen(
    Widget screen, {
    String? routeName,
  }) {
    final route = Navigator.of(context).push(
      MaterialPageRoute<void>(
        settings: RouteSettings(name: routeName),
        builder: (_) => screen,
      ),
    );
    if (screen is WalletScreen) {
      unawaited(route.then((_) => _refreshFundingAccount()));
    } else if (screen is DataScreen) {
      unawaited(route.then((_) => _refreshWalletAfterData()));
    } else if (screen is ProfileScreen) {
      route.whenComplete(() {
        if (mounted) {
          _championsEntryKey.currentState?.refreshReport();
        }
      });
    }
  }

  Future<void> _openMagicService(MagicIntent intent) async {
    if (!mounted) return;
    if (intent == MagicIntent.cable || intent == MagicIntent.unknown) {
      ScaffoldMessenger.of(context).showSnackBar(const SnackBar(
        content: Text('This service is not available through Magic. Please choose an available service.'),
      ));
      return;
    }
    final title = switch (intent) {
      MagicIntent.airtime => 'Airtime',
      MagicIntent.data => 'Data',
      MagicIntent.electricity => 'Electricity',
      MagicIntent.wallet => 'Wallet',
      MagicIntent.history => 'Transactions',
      _ => '',
    };
    final feature = _featureForTitle(title);
    if (feature.isBlocked || !feature.visible) {
      // Reuse the Dashboard's existing availability handling.
      _guardFeatureTap(title, () {})();
      return;
    }
    final Widget destination = switch (intent) {
      MagicIntent.airtime => const AirtimeScreen(),
      MagicIntent.data => const DataScreen(),
      MagicIntent.electricity =>
        widget.electricityScreenBuilder?.call() ?? const ElectricityScreen(),
      MagicIntent.wallet => const WalletScreen(),
      MagicIntent.history => const TransactionsScreen(),
      _ => throw StateError('Unsupported Magic destination'),
    };
    // No extracted data is payment authority. Existing forms retain recipient,
    // catalogue/quote, review, PIN, idempotency and reconciliation controls.
    await Navigator.of(context).push<void>(MaterialPageRoute<void>(
      builder: (_) => destination,
    ));
    if (!mounted) return;
    if (intent == MagicIntent.data) {
      await _refreshWalletAfterData();
    } else if (intent == MagicIntent.wallet) {
      await _refreshFundingAccount();
    }
  }

  /// Reviewed Magic hand-off into the existing secure workflow. Server Magic
  /// availability AND the ordinary feature gate must both allow it.
  Future<void> _openMagicLaunch(MagicLaunch launch) async {
    if (!mounted || !launch.service.available) return;
    final feature = _featureForKey(magicGateKey(launch));
    if (feature.isBlocked) {
      ScaffoldMessenger.of(context).showSnackBar(const SnackBar(
        content: Text('This service is temporarily unavailable.'),
      ));
      return;
    }
    await Navigator.of(context).push<void>(MaterialPageRoute<void>(
      builder: (_) => magicDestination(launch,
          electricity: widget.electricityScreenBuilder),
    ));
    if (!mounted) return;
    if (launch.handler == MagicHandler.data) await _refreshWalletAfterData();
  }

  List<_DashboardService> popularServices() {
    return <_DashboardService>[
      _DashboardService(
        title: 'Keke Napep',
        icon: Icons.electric_rickshaw_rounded,
        iconColor: ServicePayColors.accent,
        backgroundColor: softGreen,
        keywords:
            'keke napep ride transport tricycle taxi driver trip movement',
        onTap: () {
          openScreen(
            const KekeOrderScreen(),
            routeName: '/transport',
          );
        },
      ),
      _DashboardService(
        title: 'ServicePay Amana',
        icon: Icons.volunteer_activism_rounded,
        iconColor: ServicePayColors.accent,
        backgroundColor: softGreen,
        keywords: 'amana family support food school fees medical assistance',
        onTap: () {
          openScreen(
            const AmanaScreen(),
          );
        },
      ),
      _DashboardService(
        title: 'Airtime',
        icon: Icons.phone_android_rounded,
        iconColor: ServicePayColors.accent,
        backgroundColor: softGreen,
        keywords: 'airtime recharge phone',
        onTap: () {
          openScreen(
            const AirtimeScreen(),
          );
        },
      ),
      _DashboardService(
        title: 'Data',
        icon: Icons.signal_cellular_alt_rounded,
        iconColor: ServicePayColors.accent,
        backgroundColor: softGreen,
        keywords: 'data internet bundle',
        onTap: () {
          openScreen(
            const DataScreen(),
          );
        },
      ),
      _DashboardService(
        title: 'Electricity',
        icon: Icons.lightbulb_rounded,
        iconColor: ServicePayColors.accent,
        backgroundColor: softGreen,
        keywords: 'electricity power light bill',
        onTap: () {
          openScreen(
            widget.electricityScreenBuilder?.call() ??
                const ElectricityScreen(),
          );
        },
      ),
    ];
  }

  List<_DashboardService> moreServices() {
    return <_DashboardService>[
      _DashboardService(
        title: 'ServicePay Solar',
        subtitle: 'Solar power & finance',
        icon: Icons.solar_power_rounded,
        iconColor: ServicePayColors.accent,
        backgroundColor: softGreen,
        keywords:
            'solar power energy inverter battery panel electricity finance installment',
        onTap: () {
          openScreen(
            const SolarScreen(),
            routeName: '/solar',
          );
        },
      ),
      _DashboardService(
        title: 'Phone Financing',
        subtitle: 'Own an Android phone weekly',
        icon: Icons.phone_android_rounded,
        iconColor: ServicePayColors.accent,
        backgroundColor: softGreen,
        keywords: 'phone financing android smartphone weekly payment device',
        onTap: () {
          openScreen(
            const PhoneFinancingScreen(),
            routeName: '/phone-financing',
          );
        },
      ),
      _DashboardService(
        title: 'AI Support',
        subtitle: 'AI Smart Support and secure human replies',
        icon: Icons.support_agent_rounded,
        iconColor: ServicePayColors.accent,
        backgroundColor: softGreen,
        keywords:
            'ai support ask servicepay help customer care chat transaction issue',
        onTap: () {
          openScreen(
            const AiSupportScreen(),
          );
        },
      ),
      _DashboardService(
        title: 'Cards',
        icon: Icons.credit_card_rounded,
        iconColor: ServicePayColors.accent,
        backgroundColor: softGreen,
        keywords:
            'card cards atm physical virtual debit payment servicepay card',
        onTap: () {
          openScreen(
            const CardsScreen(),
          );
        },
      ),
      _DashboardService(
        title: 'Mini Apps',
        icon: Icons.credit_card_rounded,
        iconColor: ServicePayColors.accent,
        backgroundColor: softGreen,
        keywords:
            'card cards atm physical virtual debit payment servicepay card',
        onTap: () {
          openScreen(
            const MiniAppsScreen(),
          );
        },
      ),
      _DashboardService(
        title: 'Empowerment',
        icon: Icons.volunteer_activism_rounded,
        iconColor: ServicePayColors.accent,
        backgroundColor: softGreen,
        keywords: 'empowerment program grant support beneficiary',
        onTap: () {
          openScreen(
            const EmpowermentScreen(),
          );
        },
      ),
      _DashboardService(
        title: 'Program Sponsor',
        icon: Icons.corporate_fare_rounded,
        iconColor: ServicePayColors.accent,
        backgroundColor: softGreen,
        keywords:
            'program sponsor organization ngo cooperative foundation government grant initiative',
        onTap: () {
          openScreen(
            const ProgramSponsorScreen(),
          );
        },
      ),
      _DashboardService(
        title: 'NIN Verification',
        icon: Icons.fingerprint_rounded,
        iconColor: ServicePayColors.accent,
        backgroundColor: softGreen,
        keywords: 'nin verification identity',
        onTap: () {
          openScreen(
            const IdVerificationScreen(),
          );
        },
      ),
      _DashboardService(
        title: 'Delivery',
        icon: Icons.local_shipping_rounded,
        iconColor: ServicePayColors.accent,
        backgroundColor: softGreen,
        keywords: 'delivery logistics courier',
        onTap: () {
          openScreen(
            const LogisticsScreen(),
          );
        },
      ),
      _DashboardService(
        title: 'Partner API',
        icon: Icons.api_rounded,
        iconColor: ServicePayColors.accent,
        backgroundColor: softGreen,
        keywords: 'partner api developer integration merchant business',
        onTap: () {
          openScreen(
            const PartnerApplicationScreen(),
          );
        },
      ),
      _DashboardService(
        title: 'Agent Locator',
        icon: Icons.location_on_rounded,
        iconColor: ServicePayColors.accent,
        backgroundColor: softGreen,
        keywords: 'agent locator aggregator nearby',
        onTap: () {
          openScreen(
            const CommunityAgentLocatorScreen(),
          );
        },
      ),
      _DashboardService(
        title: 'Flight Booking',
        icon: Icons.flight_takeoff_rounded,
        iconColor: ServicePayColors.accent,
        backgroundColor: softGreen,
        keywords: 'flight booking airline travel',
        onTap: () {
          openScreen(
            const FlightBookingUnavailableScreen(),
            routeName: '/flight-booking',
          );
        },
      ),
      _DashboardService(
        title: 'Marketplace',
        icon: Icons.storefront_rounded,
        iconColor: ServicePayColors.accent,
        backgroundColor: softGreen,
        keywords: 'marketplace shopping merchant store shop mini apps',
        onTap: () {
          openScreen(
            const MarketplaceScreen(),
          );
        },
      ),
      _DashboardService(
        title: 'Properties',
        icon: Icons.home_work_rounded,
        iconColor: ServicePayColors.accent,
        backgroundColor: softGreen,
        keywords: 'properties real estate rent buy house land commercial shortlet apartment agent',
        onTap: () {
          openScreen(
            const ServicePayPropertiesScreen(),
            routeName: '/properties',
          );
        },
      ),
      _DashboardService(
        title: 'Cash Gift',
        icon: Icons.card_giftcard_rounded,
        iconColor: ServicePayColors.accent,
        backgroundColor: softGreen,
        keywords: 'cash gift send gift money birthday wedding eid mubarak congratulations thank you',
        onTap: () {
          openScreen(
            const ServicePayCashGiftScreen(),
            routeName: '/cash-gift',
          );
        },
      ),
      _DashboardService(
        title: 'Organizations',
        icon: Icons.groups_rounded,
        iconColor: ServicePayColors.accent,
        backgroundColor: ServicePayColors.brandSoft,
        keywords: 'organizations communities membership dues',
        onTap: () {
          openScreen(const OrganizationsScreen());
        },
      ),
      _DashboardService(
        title: 'Transport',
        icon: Icons.directions_car_rounded,
        iconColor: ServicePayColors.accent,
        backgroundColor: softGreen,
        keywords: 'transport mobility car ride travel mini apps',
        onTap: () {
          openScreen(
            const KekeOrderScreen(),
            routeName: '/transport',
          );
        },
      ),
    ];
  }

  List<_DashboardService> filtered(
    List<_DashboardService> services,
  ) {
    final List<_DashboardService> visible = services
        .where(
          (_DashboardService service) => _isServiceVisible(
            service.title,
          ),
        )
        .toList();

    // Keep disabled-but-visible services discoverable, but route their tap
    // through the customer gate so no protected flow can be opened.
    final List<_DashboardService> guarded = visible
        .map(
          (_DashboardService service) => service.copyWith(
            onTap: () => _handleServiceTap(service),
            unavailable: _isFeatureBlocked(service.title),
          ),
        )
        .toList();

    final String query = searchQuery.trim().toLowerCase();

    if (query.isEmpty) {
      return guarded;
    }

    return guarded.where(
      (_DashboardService service) {
        final String searchable =
            '${service.title} ${service.keywords}'.toLowerCase();

        return searchable.contains(
          query,
        );
      },
    ).toList();
  }

  Widget buildHeader() {
    return buildPremiumHeader();
  }

  Widget buildDashboardHeader() {
    final String customerFirstName = firstName();
    final String initial = customerFirstName.isEmpty
        ? 'S'
        : customerFirstName.substring(0, 1).toUpperCase();
    final int hour = DateTime.now().hour;
    final String greeting = hour < 12
        ? 'Good morning,'
        : hour < 17
            ? 'Good afternoon,'
            : 'Good evening,';

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Row(
          children: <Widget>[
            Container(
              width: 48,
              height: 48,
              padding: const EdgeInsets.all(6),
              decoration: BoxDecoration(
                color: CustomerDashboardPalette.paleBlue,
                borderRadius: BorderRadius.circular(16),
                border: Border.all(color: CustomerDashboardPalette.border),
              ),
              child: Image.asset(
                'assets/image/servicepay_logo.png',
                fit: BoxFit.contain,
                errorBuilder: (_, __, ___) => const Icon(
                  Icons.account_balance_wallet_rounded,
                  color: ServicePayColors.accent,
                  size: 27,
                ),
              ),
            ),
            const SizedBox(width: 10),
            const Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    'ServicePay',
                    style: TextStyle(
                      color: CustomerDashboardPalette.text,
                      fontSize: 19,
                      fontWeight: FontWeight.w700,
                      letterSpacing: -0.55,
                    ),
                  ),
                  SizedBox(height: 1),
                  Text(
                    'Simple. Secure. Instant.',
                    style: TextStyle(
                      color: CustomerDashboardPalette.muted,
                      fontSize: 14,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ],
              ),
            ),
            _headerIconButton(
              tooltip: 'Refresh dashboard',
              icon: Icons.refresh_rounded,
              onTap: _refreshDashboard,
            ),
            const SizedBox(width: 8),
            _headerIconButton(
              tooltip: 'Notifications',
              icon: Icons.notifications_none_rounded,
              onTap: () async {
                final int? unread = await Navigator.of(context).push<int>(
                  MaterialPageRoute<int>(
                    builder: (_) => const NotificationsScreen(),
                  ),
                );
                if (mounted && unread != null) {
                  setState(() {
                    unreadNotifications = unread < 0 ? 0 : unread;
                  });
                }
              },
              showDot: unreadNotifications > 0,
            ),
            const SizedBox(width: 8),
            Semantics(
              button: true,
              label: 'Change profile photo',
              child: GestureDetector(
                onTap: isUploadingProfilePhoto
                    ? null
                    : _showProfilePhotoSourceSheet,
                child: Container(
                  width: 44,
                  height: 44,
                  clipBehavior: Clip.antiAlias,
                  alignment: Alignment.center,
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    color: CustomerDashboardPalette.paleBlue,
                    border: Border.all(
                        color: CustomerDashboardPalette.border, width: 2),
                    boxShadow: const <BoxShadow>[
                      BoxShadow(
                        color: Color(0x1A087A45),
                        blurRadius: 12,
                        offset: Offset(0, 5),
                      ),
                    ],
                  ),
                  child: isUploadingProfilePhoto
                      ? const Padding(
                          padding: EdgeInsets.all(12),
                          child: CircularProgressIndicator(
                            color: ServicePayColors.accent,
                            strokeWidth: 2,
                          ),
                        )
                      : profilePhotoUrl.trim().isNotEmpty
                          ? Image.network(
                              profilePhotoUrl,
                              fit: BoxFit.cover,
                              errorBuilder: (_, __, ___) => Text(
                                initial,
                                style: const TextStyle(
                                  color: CustomerDashboardPalette.text,
                                  fontSize: 17,
                                  fontWeight: FontWeight.w700,
                                ),
                              ),
                            )
                          : Text(
                              initial,
                              style: const TextStyle(
                                color: CustomerDashboardPalette.text,
                                fontSize: 17,
                                fontWeight: FontWeight.w700,
                              ),
                            ),
                ),
              ),
            ),
          ],
        ),
        const SizedBox(height: 23),
        Text(
          greeting,
          style: const TextStyle(
            color: CustomerDashboardPalette.muted,
            fontSize: 15,
            fontWeight: FontWeight.w700,
          ),
        ),
        const SizedBox(height: 2),
        Text(
          customerFirstName,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: const TextStyle(
            color: CustomerDashboardPalette.text,
            fontSize: 27,
            fontWeight: FontWeight.w700,
            letterSpacing: -1,
          ),
        ),
      ],
    );
  }

  Widget _headerIconButton({
    required String tooltip,
    required IconData icon,
    required VoidCallback onTap,
    Key? key,
    bool showDot = false,
  }) {
    return Tooltip(
      message: tooltip,
      child: InkWell(
        key: key,
        onTap: onTap,
        borderRadius: BorderRadius.circular(12),
        child: Stack(
          clipBehavior: Clip.none,
          children: <Widget>[
            Container(
              width: 42,
              height: 42,
              alignment: Alignment.center,
              decoration: BoxDecoration(
                color: CustomerDashboardPalette.section,
                borderRadius: BorderRadius.circular(12),
                border: Border.all(color: CustomerDashboardPalette.border),
              ),
              child: Icon(
                icon,
                size: 22,
                color: CustomerDashboardPalette.royalBlue,
              ),
            ),
            if (showDot)
              Positioned(
                right: 4,
                top: 3,
                child: Container(
                  key: const Key('dashboard-unread-badge'),
                  constraints: const BoxConstraints(
                    minWidth: 18,
                    minHeight: 18,
                  ),
                  padding: const EdgeInsets.symmetric(horizontal: 4),
                  alignment: Alignment.center,
                  decoration: const BoxDecoration(
                    color: CustomerDashboardPalette.error,
                    borderRadius: BorderRadius.all(Radius.circular(9)),
                  ),
                  child: Text(
                    unreadNotifications > 9
                        ? '9+'
                        : unreadNotifications.toString(),
                    style: const TextStyle(
                      color: Color(0xFF3A0A05),
                      fontSize: 12,
                      height: 1.2,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }

  Widget buildTopQuickTools() {
    final List<_DashboardTool> tools = <_DashboardTool>[
      _DashboardTool(
        label: 'Refresh',
        icon: Icons.refresh_rounded,
        onTap: _refreshDashboard,
        key: const Key('dashboard-refresh-tool'),
      ),
      _DashboardTool(
        label: 'History',
        icon: Icons.receipt_long_outlined,
        onTap: () => openScreen(const TransactionsScreen()),
        key: const Key('dashboard-history-tool'),
      ),
      _DashboardTool(
        label: 'Help',
        icon: Icons.headset_mic_outlined,
        onTap: () => openScreen(const HelpSupportScreen()),
        key: const Key('dashboard-help-tool'),
      ),
      _DashboardTool(
        label: 'Settings',
        icon: Icons.tune_rounded,
        onTap: () => openScreen(const ProfileScreen()),
        key: const Key('dashboard-settings-tool'),
      ),
    ];

    return Container(
      padding: const EdgeInsets.all(6),
      decoration: BoxDecoration(
        color: ServicePayColors.surface,
        borderRadius: BorderRadius.circular(19),
        border: Border.all(color: ServicePayColors.border),
        boxShadow: const <BoxShadow>[
          BoxShadow(
            color: Color(0x0F0B3B20),
            blurRadius: 16,
            offset: Offset(0, 7),
          ),
        ],
      ),
      child: Row(
        children: tools
            .map(
              (_DashboardTool tool) => Expanded(
                child: _dashboardToolCard(tool),
              ),
            )
            .toList(),
      ),
    );
  }

  Widget _dashboardToolCard(_DashboardTool tool) {
    final Widget icon = tool.label == 'Refresh'
        ? RotationTransition(
            turns: _refreshController,
            child: Icon(tool.icon, size: 20, color: ServicePayColors.accent),
          )
        : Icon(tool.icon, size: 20, color: ServicePayColors.accent);

    return Semantics(
      button: true,
      label: tool.label,
      child: Material(
        color: Colors.transparent,
        child: InkWell(
          key: tool.key,
          onTap: isRefreshing && tool.label == 'Refresh' ? null : tool.onTap,
          borderRadius: BorderRadius.circular(14),
          child: Padding(
            padding: const EdgeInsets.symmetric(vertical: 8, horizontal: 3),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                Container(
                  width: 35,
                  height: 35,
                  alignment: Alignment.center,
                  decoration: const BoxDecoration(
                    color: softGreen,
                    shape: BoxShape.circle,
                  ),
                  child: icon,
                ),
                const SizedBox(height: 5),
                Text(
                  tool.label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                    color: ServicePayColors.muted,
                    fontSize: 10.5,
                    fontWeight: FontWeight.w800,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget buildPremiumBalanceCard() {
    return Container(
      key: const Key('servicepay-wallet-card'),
      width: double.infinity,
      clipBehavior: Clip.antiAlias,
      decoration: BoxDecoration(
        gradient: const LinearGradient(
          colors: <Color>[
            CustomerDashboardPalette.walletStart,
            CustomerDashboardPalette.walletEnd,
          ],
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
        ),
        borderRadius: BorderRadius.circular(20),
        border: Border.all(
          color: CustomerDashboardPalette.text.withValues(alpha: .12),
        ),
        boxShadow: const <BoxShadow>[
          BoxShadow(
            color: Color(0x47020C0A),
            blurRadius: 18,
            offset: Offset(0, 8),
          ),
        ],
      ),
      // Forest scrim keeps the exact emerald gradient visible while giving
      // small white labels a darker, steadier backdrop than the raw stops.
      child: DecoratedBox(
        decoration: const BoxDecoration(
          gradient: LinearGradient(
            begin: Alignment.topRight,
            end: Alignment.bottomLeft,
            colors: <Color>[
              Color(0x3C061F1A),
              CustomerDashboardPalette.walletScrim,
            ],
          ),
        ),
        child: Padding(
        padding: const EdgeInsets.fromLTRB(20, 16, 12, 16),
        child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              const Expanded(
                child: Text(
                  'Available Balance',
                  style: TextStyle(
                    color: CustomerDashboardPalette.onWallet,
                    fontSize: 14,
                    letterSpacing: .3,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
              IconButton(
                key: const Key('customer-support-action'),
                tooltip: 'Help & support',
                onPressed: () => openScreen(const HelpSupportScreen()),
                visualDensity: VisualDensity.compact,
                icon: const Icon(
                  Icons.support_agent_rounded,
                  color: CustomerDashboardPalette.onWallet,
                  size: 21,
                ),
              ),
              IconButton(
                key: const Key('dashboard-balance-visibility'),
                tooltip: hideBalance ? 'Show balance' : 'Hide balance',
                onPressed: _toggleWalletBalanceVisibility,
                visualDensity: VisualDensity.compact,
                icon: Icon(
                  hideBalance
                      ? Icons.visibility_off_outlined
                      : Icons.visibility_outlined,
                  color: CustomerDashboardPalette.onWallet,
                  size: 21,
                ),
              ),
            ],
          ),
          const SizedBox(height: 2),
          Text(
            hideBalance
                ? '₦ ••••••••'
                : walletBalanceAvailable
                    ? formatMoney(walletBalance)
                    : 'Balance unavailable',
            key: const Key('dashboard-balance-value'),
            softWrap: true,
            style: TextStyle(
              color: CustomerDashboardPalette.onWallet,
              fontSize: walletBalanceAvailable || hideBalance ? 38 : 20,
              height: 1.12,
              letterSpacing: -0.8,
              fontWeight: FontWeight.w700,
            ),
          ),
          if (walletBalanceRefreshFailed && !isLoading) ...<Widget>[
            const SizedBox(height: 4),
            Text(
              walletBalanceAvailable
                  ? 'Showing your last saved balance'
                  : 'Unable to load your balance right now',
              style: const TextStyle(
                color: CustomerDashboardPalette.onWallet,
                fontSize: 14,
                fontWeight: FontWeight.w600,
              ),
            ),
          ],
          const SizedBox(height: 12),
          const Divider(color: Color(0x38FFFFFF), height: 1, thickness: 1),
          const SizedBox(height: 10),
          _buildSideBySideVirtualAccounts(),
          const SizedBox(height: 14),
          Padding(
            padding: const EdgeInsets.only(right: 8),
            child: Row(
            children: <Widget>[
              Expanded(
                child: _balanceActionButton(
                  label: 'Add Money',
                  icon: Icons.add_rounded,
                  filled: true,
                  key: const Key('dashboard-add-money-action'),
                  onTap: _guardFeatureTap(
                    'Wallet Funding',
                    () => openScreen(const WalletScreen()),
                  ),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: _balanceActionButton(
                  label: 'History',
                  icon: Icons.receipt_long_rounded,
                  filled: false,
                  key: const Key('dashboard-wallet-history-action'),
                  onTap: () => openScreen(const TransactionsScreen()),
                ),
              ),
            ],
          ),
          ),
        ],
      ),
      ),
      ),
    );
  }

  Widget _buildSideBySideVirtualAccounts() {
    return Padding(
      padding: const EdgeInsets.only(right: 8),
      child: IntrinsicHeight(
        child: Row(
          key: const Key('dashboard-dual-virtual-accounts'),
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: <Widget>[
            Expanded(
              child: _buildDualAccountColumn(
                columnKey: const Key('dashboard-paystack-account-column'),
                copyButtonKey: const Key('copy-paystack-account'),
                providerTitle: 'PAYSTACK',
                bankName: _paystackAccountBank.isNotEmpty
                    ? _paystackAccountBank
                    : 'Wema Bank',
                accountNumber: _paystackAccountNumber,
                accountName: _paystackAccountName,
                status: _paystackAccountStatus,
                onCopy: () => _copySpecificAccountNumber(_paystackAccountNumber),
              ),
            ),
            Container(
              width: 1,
              margin: const EdgeInsets.symmetric(horizontal: 10, vertical: 2),
              color: const Color(0x38FFFFFF),
            ),
            Expanded(
              child: _buildDualAccountColumn(
                columnKey: const Key('dashboard-securewave-account-column'),
                copyButtonKey: const Key('copy-securewave-account'),
                providerTitle: 'SECUREWAVENG',
                bankName: _securewaveAccountBank.isNotEmpty
                    ? _securewaveAccountBank
                    : 'SecureWaveNG',
                accountNumber: _securewaveAccountNumber,
                accountName: _securewaveAccountName,
                status: _securewaveAccountStatus,
                onCopy: () => _copySpecificAccountNumber(_securewaveAccountNumber),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildDualAccountColumn({
    required Key columnKey,
    required Key copyButtonKey,
    required String providerTitle,
    required String bankName,
    required String accountNumber,
    required String accountName,
    required String status,
    required VoidCallback onCopy,
  }) {
    final bool hasActive = status == 'ACTIVE' && accountNumber.isNotEmpty;
    String statusLabel;
    bool actionable = false;
    if (!_dualAccountsLoaded) {
      statusLabel = 'Creating Account';
    } else if (status == 'PENDING' || status == 'NOT_CREATED') {
      statusLabel = 'Creating Account';
    } else if (status == 'KYC_REQUIRED') {
      statusLabel = 'Verification Required';
      actionable = true;
    } else if (status == 'FAILED') {
      statusLabel = 'Retry Account Setup';
      actionable = true;
    } else {
      statusLabel = 'Temporarily Unavailable';
    }

    return Column(
      key: columnKey,
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        Text(
          hasActive ? bankName : providerTitle,
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
          style: const TextStyle(
            color: Color(0xD9FFFFFF),
            fontSize: 11,
            fontWeight: FontWeight.w700,
            letterSpacing: 0.2,
          ),
        ),
        const SizedBox(height: 3),
        if (hasActive) ...<Widget>[
          Row(
            children: <Widget>[
              Expanded(
                child: FittedBox(
                  fit: BoxFit.scaleDown,
                  alignment: Alignment.centerLeft,
                  child: Text(
                    accountNumber,
                    maxLines: 1,
                    style: const TextStyle(
                      color: CustomerDashboardPalette.onWallet,
                      fontSize: 15.5,
                      fontWeight: FontWeight.w800,
                      letterSpacing: 0.6,
                      fontFeatures: <FontFeature>[FontFeature.tabularFigures()],
                    ),
                  ),
                ),
              ),
              const SizedBox(width: 4),
              InkWell(
                key: copyButtonKey,
                borderRadius: BorderRadius.circular(6),
                onTap: onCopy,
                child: const Padding(
                  padding: EdgeInsets.all(4),
                  child: Icon(
                    Icons.copy_rounded,
                    color: CustomerDashboardPalette.onWallet,
                    size: 16,
                  ),
                ),
              ),
            ],
          ),
          if (accountName.isNotEmpty) ...<Widget>[
            const SizedBox(height: 2),
            Text(
              accountName,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(
                color: Color(0xCCFFFFFF),
                fontSize: 11,
                fontWeight: FontWeight.w500,
              ),
            ),
          ],
        ] else ...<Widget>[
          InkWell(
            borderRadius: BorderRadius.circular(6),
            onTap: actionable
                ? () => openScreen(const WalletScreen())
                : null,
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 2),
              child: Text(
                statusLabel,
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  color: actionable
                      ? const Color(0xFFFFE59A)
                      : const Color(0xCCFFFFFF),
                  fontSize: 12,
                  fontWeight: FontWeight.w700,
                  decoration: actionable
                      ? TextDecoration.underline
                      : TextDecoration.none,
                  decorationColor: const Color(0xFFFFE59A),
                ),
              ),
            ),
          ),
        ],
      ],
    );
  }

  Widget _balanceActionButton({
    required String label,
    required IconData icon,
    required bool filled,
    Key? key,
    required VoidCallback onTap,
  }) {
    return Material(
      key: key,
      color: filled
          ? CustomerDashboardPalette.walletAction
          : CustomerDashboardPalette.walletInset,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(14),
        side: BorderSide(
          color: CustomerDashboardPalette.text
              .withValues(alpha: filled ? 0 : 0.28),
        ),
      ),
      elevation: filled ? 2 : 0,
      shadowColor: const Color(0x55020C0A),
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(14),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 11),
          child: Wrap(
            alignment: WrapAlignment.center,
            crossAxisAlignment: WrapCrossAlignment.center,
            spacing: 6,
            runSpacing: 2,
            children: <Widget>[
              Icon(
                icon,
                size: 20,
                color: filled
                    ? CustomerDashboardPalette.canvas
                    : CustomerDashboardPalette.onWallet,
              ),
              Text(
                label,
                textAlign: TextAlign.center,
                softWrap: true,
                style: TextStyle(
                  color: filled
                    ? CustomerDashboardPalette.canvas
                    : CustomerDashboardPalette.onWallet,
                  fontSize: 14,
                  fontWeight: FontWeight.w700,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget buildPremiumActionRow() {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 7),
      decoration: BoxDecoration(
        color: ServicePayColors.surface,
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: ServicePayColors.border),
        boxShadow: const <BoxShadow>[
          BoxShadow(
            color: Color(0x0C102A1B),
            blurRadius: 15,
            offset: Offset(0, 7),
          ),
        ],
      ),
      child: Row(
        children: <Widget>[
          Expanded(
            child: _premiumWalletAction(
              icon: Icons.add_rounded,
              label: 'Add Money',
              detail: 'Fund wallet',
              key: const Key('dashboard-add-money-action'),
              onTap: () => openScreen(const WalletScreen()),
            ),
          ),
        ],
      ),
    );
  }

  Widget _premiumWalletAction({
    required IconData icon,
    required String label,
    required String detail,
    Key? key,
    required VoidCallback onTap,
  }) {
    return Material(
      color: Colors.transparent,
      child: InkWell(
        key: key,
        onTap: onTap,
        borderRadius: BorderRadius.circular(16),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 3, vertical: 7),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Container(
                width: 35,
                height: 35,
                alignment: Alignment.center,
                decoration: const BoxDecoration(
                  color: softGreen,
                  shape: BoxShape.circle,
                ),
                child: Icon(icon, color: ServicePayColors.accent, size: 20),
              ),
              const SizedBox(height: 5),
              Text(
                label,
                maxLines: 2,
                textAlign: TextAlign.center,
                overflow: TextOverflow.visible,
                style: const TextStyle(
                  color: CustomerDashboardPalette.text,
                  fontSize: 10.8,
                  fontWeight: FontWeight.w800,
                ),
              ),
              LayoutBuilder(
                builder: (BuildContext context, BoxConstraints constraints) {
                  if (constraints.maxWidth < 96) {
                    return const SizedBox(height: 2);
                  }
                  return Text(
                    detail,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      color: CustomerDashboardPalette.muted,
                      fontSize: 8.8,
                      fontWeight: FontWeight.w600,
                    ),
                  );
                },
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget buildActiveServiceStatuses({bool showHeading = true}) {
    if (!isLoadingServiceStatuses && activeServiceStatuses.isEmpty) {
      return const SizedBox.shrink();
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        if (showHeading) const Text(
          'Active Services',
          style: TextStyle(
            color: CustomerDashboardPalette.text,
            fontSize: 20,
            fontWeight: FontWeight.w700,
          ),
        ),
        if (showHeading) const SizedBox(height: 10),
        if (isLoadingServiceStatuses && activeServiceStatuses.isEmpty)
          Container(
            key: const Key('dashboard-service-status-loading'),
            width: double.infinity,
            padding: const EdgeInsets.all(16),
            decoration: BoxDecoration(
              color: CustomerDashboardPalette.card,
              borderRadius: BorderRadius.circular(18),
              border: Border.all(color: CustomerDashboardPalette.border),
            ),
            child: const Row(
              children: <Widget>[
                _DashboardLoadingBar(width: 42, height: 42),
                SizedBox(width: 12),
                Expanded(child: _DashboardLoadingBar(width: 170)),
              ],
            ),
          )
        else
          for (int index = 0; index < activeServiceStatuses.length; index++)
            Padding(
              padding: EdgeInsets.only(
                bottom: index == activeServiceStatuses.length - 1 ? 0 : 9,
              ),
              child: _buildActiveServiceStatusCard(
                activeServiceStatuses[index],
              ),
            ),
      ],
    );
  }

  void _openActiveServices() {
    Future<void> refresh() async {
      final preferences = await SharedPreferences.getInstance();
      final token = await getSavedAuthToken(preferences);
      if (token == null || token.isEmpty) {
        throw StateError('Sign in again to view active service updates.');
      }
      await _loadActiveServiceStatuses(token);
    }

    Future<void> beginRefresh() {
      final pending = refresh();
      // Observe errors immediately, before the pushed route's first frame.
      // FutureBuilder still receives the original future and shows its error.
      pending.ignore();
      return pending;
    }

    Future<void> loading = beginRefresh();
    openScreen(StatefulBuilder(builder: (context, updatePage) {
      return Scaffold(
        backgroundColor: CustomerDashboardPalette.canvas,
        appBar: AppBar(
          title: const Text('Active Services'),
          backgroundColor: CustomerDashboardPalette.header,
          foregroundColor: CustomerDashboardPalette.text,
          actions: [
            IconButton(
              tooltip: 'Refresh active services',
              onPressed: () => updatePage(() => loading = beginRefresh()),
              icon: const Icon(Icons.refresh_rounded),
            ),
          ],
        ),
        body: FutureBuilder<void>(
          future: loading,
          builder: (context, snapshot) => ListView(
            padding: const EdgeInsets.all(16),
            children: [
              if (snapshot.connectionState != ConnectionState.done)
                const Center(child: CircularProgressIndicator())
              else if (snapshot.hasError)
                const Text(
                  'Service updates could not be loaded. Tap refresh to retry.',
                  style: TextStyle(color: CustomerDashboardPalette.softText),
                )
              else if (activeServiceStatuses.isEmpty)
                const Text(
                  'No active service updates to display.',
                  style: TextStyle(color: CustomerDashboardPalette.softText),
                )
              else
                buildActiveServiceStatuses(showHeading: false),
            ],
          ),
        ),
      );
    }));
  }

  Widget _buildActiveServiceStatusCard(_DashboardServiceStatus item) {
    return Material(
      color: CustomerDashboardPalette.card,
      borderRadius: BorderRadius.circular(18),
      child: InkWell(
        key: Key(
          'dashboard-service-status-${item.service.toLowerCase().replaceAll(' ', '-')}',
        ),
        onTap: () => _openServiceStatus(item.service),
        borderRadius: BorderRadius.circular(18),
        child: Container(
          padding: const EdgeInsets.all(13),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(18),
            border: Border.all(color: CustomerDashboardPalette.border),
          ),
          child: Row(
            children: <Widget>[
              Container(
                width: 42,
                height: 42,
                alignment: Alignment.center,
                child: CustomerServiceGlyph(
                  icon: item.icon,
                  backgroundColor: CustomerDashboardPalette.paleBlue,
                  iconColor: CustomerDashboardPalette.royalBlue,
                  size: 42,
                  iconSize: 21,
                  radius: 14,
                ),
              ),
              const SizedBox(width: 11),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      item.service,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        color: CustomerDashboardPalette.text,
                        fontSize: 14,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    const SizedBox(height: 3),
                    Text(
                      item.detail,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        color: CustomerDashboardPalette.muted,
                        fontSize: 14,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 92),
                child: Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 7,
                    vertical: 4,
                  ),
                  decoration: BoxDecoration(
                    color: CustomerDashboardPalette.success
                        .withValues(alpha: 0.09),
                    borderRadius: BorderRadius.circular(10),
                  ),
                  child: Text(
                    item.status,
                    maxLines: 2,
                    textAlign: TextAlign.center,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      color: CustomerDashboardPalette.success,
                      fontSize: 14,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
              ),
              const Icon(
                Icons.chevron_right_rounded,
                color: Color(0xFF91A096),
                size: 19,
              ),
            ],
          ),
        ),
      ),
    );
  }

  void _openServiceStatus(String service) {
    switch (service) {
      case 'Delivery':
        openScreen(const DeliveryHistoryScreen());
        return;
      case 'Marketplace':
        openScreen(const MarketplaceMyOrdersScreen());
        return;
      case 'Solar':
        openScreen(const SolarScreen());
        return;
      case 'Phone Financing':
        openScreen(const PhoneFinancingScreen());
        return;
      case 'Empowerment':
        openScreen(const EmpowermentScreen());
        return;
    }
  }

  Widget buildPremiumServices() {
    final List<_DashboardService> all = <_DashboardService>[
      ...filtered(popularServices()),
      ...filtered(moreServices()),
    ];
    final Map<String, _DashboardService> unique = <String, _DashboardService>{
      for (final _DashboardService service in all)
        service.title.toLowerCase(): service,
    };

    _DashboardService? findByName(String name) {
      return unique.values.cast<_DashboardService?>().firstWhere(
            (_DashboardService? service) =>
                service?.title.toLowerCase().contains(name.toLowerCase()) ??
                false,
            orElse: () => null,
          );
    }

    final List<_DashboardService> selected = <_DashboardService>[
      for (final String title in <String>[
        'Delivery',
        'ServicePay Solar',
        'Empowerment',
        'Marketplace',
        'ServicePay Amana',
        'NIN Verification',
        'Data',
        'Airtime',
        'Electricity',
      ])
        if (findByName(title) case final _DashboardService service) service,
    ];

    if (selected.isEmpty) {
      return const SizedBox.shrink();
    }

    return Container(
      padding: const EdgeInsets.fromLTRB(12, 16, 12, 13),
      decoration: BoxDecoration(
        color: ServicePayColors.brandSoft,
        borderRadius: BorderRadius.circular(24),
        border: Border.all(color: ServicePayColors.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              const Expanded(
                child: Text(
                  'Services',
                  style: TextStyle(
                    color: CustomerDashboardPalette.text,
                    fontSize: 18,
                    fontWeight: FontWeight.w900,
                  ),
                ),
              ),
              TextButton(
                onPressed: () {
                  Navigator.of(context).push(
                    MaterialPageRoute<void>(
                      builder: (_) => _ServicePayAllServicesScreen(
                        services: unique.values.toList(),
                      ),
                    ),
                  );
                },
                style: TextButton.styleFrom(foregroundColor: CustomerDashboardPalette.text),
                child: const Row(
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    Text(
                      'All Services',
                      style: TextStyle(
                        fontSize: 11.5,
                        fontWeight: FontWeight.w800,
                      ),
                    ),
                    Icon(Icons.chevron_right_rounded, size: 18),
                  ],
                ),
              ),
            ],
          ),
          const SizedBox(height: 9),
          LayoutBuilder(
            builder: (BuildContext context, BoxConstraints constraints) {
              return GridView.builder(
                shrinkWrap: true,
                physics: const NeverScrollableScrollPhysics(),
                itemCount: selected.length,
                gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
                  crossAxisCount: 3,
                  mainAxisSpacing: 9,
                  crossAxisSpacing: 9,
                  mainAxisExtent: 104,
                ),
                itemBuilder: (BuildContext context, int index) {
                  return _premiumServiceItem(
                    selected[index],
                    index: index,
                  );
                },
              );
            },
          ),
        ],
      ),
    );
  }

  Widget _premiumServiceItem(
    _DashboardService service, {
    required int index,
  }) {
    return _floating(
      index: index + 3,
      child: Material(
        color: ServicePayColors.surface,
        borderRadius: BorderRadius.circular(18),
        child: InkWell(
          onTap: service.onTap,
          borderRadius: BorderRadius.circular(18),
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 9),
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(18),
              border: Border.all(color: ServicePayColors.border),
              boxShadow: const <BoxShadow>[
                BoxShadow(
                  color: Color(0x110B3B20),
                  blurRadius: 10,
                  offset: Offset(0, 5),
                ),
              ],
            ),
            child: Column(
              mainAxisAlignment: MainAxisAlignment.center,
              children: <Widget>[
                Container(
                  width: 42,
                  height: 42,
                  alignment: Alignment.center,
                  decoration: BoxDecoration(
                    color: service.backgroundColor.withValues(alpha: 0.72),
                    shape: BoxShape.circle,
                  ),
                  child: Icon(
                    service.icon,
                    color: ServicePayColors.accent,
                    size: 22,
                  ),
                ),
                const SizedBox(height: 7),
                Text(
                  service.title,
                  maxLines: 2,
                  textAlign: TextAlign.center,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                    color: ServicePayColors.muted,
                    fontSize: 10.2,
                    height: 1.1,
                    fontWeight: FontWeight.w800,
                  ),
                ),
                if (service.subtitle.isNotEmpty)
                  Text(
                    service.subtitle,
                    maxLines: 1,
                    textAlign: TextAlign.center,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      color: ServicePayColors.muted,
                      fontSize: 8,
                      height: 1.1,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                if (service.unavailable)
                  const Text(
                    'Temporarily unavailable',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      color: Color(0xFFF9BA8B),
                      fontSize: 8.5,
                      fontWeight: FontWeight.w800,
                    ),
                  ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _customerQuickServiceItem(
    _DashboardService service, {
    required int index,
  }) {
    final Color accent = CustomerServiceColors.iconFor(service.title);
    final Color accentSurface = CustomerServiceColors.tintFor(service.title);
    return _floating(
      index: index + 3,
      child: Material(
        color: CustomerDashboardPalette.serviceCard,
        borderRadius: BorderRadius.circular(14),
        child: InkWell(
          key: Key('customer-quick-service-${service.title.toLowerCase()}'),
          onTap: service.onTap,
          borderRadius: BorderRadius.circular(14),
          child: Container(
            padding: EdgeInsets.symmetric(
              horizontal: MediaQuery.sizeOf(context).width < 360 ? 1 : 4,
              vertical: 5,
            ),
            decoration: BoxDecoration(
              borderRadius: BorderRadius.circular(14),
              border: Border.all(
                color: CustomerDashboardPalette.border.withValues(alpha: .75),
              ),
            ),
            child: Column(
              mainAxisAlignment: MainAxisAlignment.center,
              children: <Widget>[
                Container(
                  width: 36,
                  height: 36,
                  alignment: Alignment.center,
                  child: CustomerServiceGlyph(
                    icon: service.icon,
                    backgroundColor: accentSurface,
                    iconColor: accent,
                    size: 38,
                    iconSize: 21,
                    radius: 12,
                  ),
                ),
                const SizedBox(height: 4),
                Text(
                  service.title,
                  textAlign: TextAlign.center,
                  softWrap: true,
                  style: const TextStyle(
                    color: CustomerDashboardPalette.text,
                    fontSize: 14,
                    height: 1.15,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget buildCustomerQuickServices() {
    final List<_DashboardService> catalog = <_DashboardService>[
      ...filtered(popularServices()),
      ...filtered(moreServices()),
      if (_isServiceVisible('EduPay'))
        _DashboardService(
          title: 'EduPay',
          icon: Icons.school_rounded,
          iconColor: ServicePayColors.accent,
          backgroundColor: ServicePayColors.brandSoft,
          keywords: 'edupay school fees education',
          onTap: _guardFeatureTap(
            'EduPay',
            () => openScreen(const EduPayScreen()),
          ),
          unavailable: _isFeatureBlocked('EduPay'),
        ),
    ];
    final Map<String, _DashboardService> byTitle = <String, _DashboardService>{
      for (final _DashboardService item in catalog)
        item.title.toLowerCase(): item,
    };

      final List<_DashboardService> all = <_DashboardService>[
        ...byTitle.values,
        _customerServiceEntry(
          'Active Services',
          Icons.assignment_outlined,
          _openActiveServices,
          subtitle: 'Your ongoing services and updates',
        ),
        _customerServiceEntry(
          'Cashback',
          Icons.savings_outlined,
          () => openScreen(const CashbackScreen()),
          subtitle: 'Your ServicePay cashback',
        ),
        if (_isServiceVisible('Referral'))
          _customerServiceEntry(
            'Referral',
            Icons.card_giftcard_rounded,
            () => openScreen(const ReferralScreen()),
          ),
        if (_isServiceVisible('KYC'))
          _customerServiceEntry(
            'KYC',
            Icons.verified_user_rounded,
            () => openScreen(const KycScreen()),
          ),
        if (_isServiceVisible('Organizations'))
          _customerServiceEntry(
            'Organizations',
            Icons.groups_rounded,
            () => openScreen(const OrganizationsScreen()),
          ),
        if (_isServiceVisible('Biometrics'))
          _customerServiceEntry(
            'Biometrics',
            Icons.fingerprint_rounded,
            () => openScreen(const ProfileScreen()),
            subtitle: 'Security settings',
          ),
        if (_isServiceVisible('Transaction PIN'))
          _customerServiceEntry(
            'Transaction PIN',
            Icons.password_rounded,
            () => openScreen(const ProfileScreen()),
            subtitle: 'Security settings',
          ),
      ];
      final Map<String, _DashboardService> unique = <String, _DashboardService>{
        for (final _DashboardService item in all)
          item.title.toLowerCase(): item,
      };
    // Home and All Services share the same existing, permission-filtered
    // entries and callbacks. Properties sits alongside Flight Booking.
    const preferred = <String>[
      'data', 'airtime', 'delivery', 'nin verification', 'marketplace',
      'electricity', 'edupay', 'keke napep', 'flight booking', 'properties', 'cash gift',
    ];
    final quick = <_DashboardService>[
      for (final title in preferred)
        if (unique[title] != null) unique[title]!,
    ];
    final CustomerFeatureConfig allServicesGate =
        _featureForKey('ALL_SERVICES');

    void openAllServices() {
      if (allServicesGate.isBlocked) {
        _showFeatureUnavailable(allServicesGate);
        return;
      }
      openScreen(_ServicePayAllServicesScreen(
        services: unique.values.toList(),
        businessHubBuilder: (_) => _buildBusinessHubEntry(),
      ));
    }

    return Container(
      key: const Key('customer-quick-services'),
      padding: EdgeInsets.fromLTRB(
        MediaQuery.sizeOf(context).width < 360 ? 8 : 14,
        15,
        MediaQuery.sizeOf(context).width < 360 ? 8 : 14,
        14,
      ),
      decoration: BoxDecoration(
        color: CustomerDashboardPalette.section,
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: CustomerDashboardPalette.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          CustomerServicesSectionHeader(
            showAllServices: allServicesGate.visible,
            allServicesUnavailable: allServicesGate.isBlocked,
            onAllServices: openAllServices,
          ),
          const SizedBox(height: 8),
          LayoutBuilder(
            builder: (BuildContext context, BoxConstraints constraints) {
              final double gridSpacing = constraints.maxWidth < 340 ? 6 : 8;
              final double labelWidth =
                  (constraints.maxWidth - 2 * gridSpacing) / 3 -
                      (MediaQuery.sizeOf(context).width < 360 ? 4 : 10);
              double labelHeight = 0;
              for (final _DashboardService service in quick) {
                final TextPainter painter = TextPainter(
                  text: TextSpan(
                    text: service.title,
                    style: Theme.of(context).textTheme.bodyMedium!.merge(
                          const TextStyle(
                            fontSize: 14,
                            height: 1.15,
                            fontWeight: FontWeight.w700,
                          ),
                        ),
                  ),
                  textDirection: Directionality.of(context),
                  textScaler: MediaQuery.textScalerOf(context),
                  locale: Localizations.localeOf(context),
                )..layout(maxWidth: math.max(1, labelWidth));
                labelHeight = math.max(labelHeight, painter.height);
                painter.dispose();
              }
              final double rowExtent =
                  math.max(104, 56 + labelHeight.ceilToDouble());
              return GridView.builder(
                key: const Key('customer-services-grid'),
                shrinkWrap: true,
                physics: const NeverScrollableScrollPhysics(),
                itemCount: quick.length,
                gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
                  crossAxisCount: 3,
                  mainAxisExtent: rowExtent,
                  crossAxisSpacing: gridSpacing,
                  mainAxisSpacing: gridSpacing,
                ),
                itemBuilder: (BuildContext context, int index) {
                  final _DashboardService service = quick[index];
                  return _customerQuickServiceItem(service, index: index);
                },
              );
            },
          ),
        ],
      ),
    );
  }

  _DashboardService _customerServiceEntry(
    String title,
    IconData icon,
    VoidCallback onTap, {
    String subtitle = '',
  }) {
    final CustomerFeatureConfig state = _featureForTitle(title);
    return _DashboardService(
      title: title,
      subtitle: subtitle,
      icon: icon,
      iconColor: ServicePayColors.accent,
      backgroundColor: softGreen,
      keywords: title.toLowerCase(),
      onTap: () {
        if (state.isBlocked) {
          _showFeatureUnavailable(state);
        } else {
          onTap();
        }
      },
      unavailable: state.isBlocked,
    );
  }

  void _showFeatureUnavailable(CustomerFeatureConfig feature) {
    final String message =
        feature.maintenanceMode && feature.message.trim().isNotEmpty
            ? feature.message.trim()
            : 'Temporarily unavailable';
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(message)));
  }

  Widget buildFundingAccountCard() {
    if (fundingAccountNumber.isEmpty) return const SizedBox.shrink();
    return Container(
      key: const Key('customer-funding-account'),
      padding: const EdgeInsets.fromLTRB(14, 12, 10, 12),
      decoration: BoxDecoration(
        color: CustomerDashboardPalette.accountCard,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: CustomerDashboardPalette.border),
        boxShadow: const <BoxShadow>[
          BoxShadow(
            color: Color(0x33020C0A),
            blurRadius: 12,
            offset: Offset(0, 4),
          ),
        ],
      ),
      child: Row(
        children: <Widget>[
          const CustomerServiceGlyph(
            icon: Icons.account_balance_rounded,
            backgroundColor: CustomerDashboardPalette.paleBlue,
            iconColor: CustomerDashboardPalette.primaryAccent,
            size: 38,
            iconSize: 20,
            radius: 12,
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                const Text(
                  'SERVICEPAY · ACCOUNT NUMBER',
                  maxLines: 2,
                  style: TextStyle(
                    color: CustomerDashboardPalette.softText,
                    fontSize: 12,
                    fontWeight: FontWeight.w700,
                    letterSpacing: .9,
                  ),
                ),
                const SizedBox(height: 4),
                FittedBox(
                  fit: BoxFit.scaleDown,
                  alignment: Alignment.centerLeft,
                  child: Text(
                    fundingAccountNumber,
                    style: const TextStyle(
                      color: CustomerDashboardPalette.text,
                      fontSize: 22,
                      fontWeight: FontWeight.w800,
                      letterSpacing: 1.4,
                    ),
                  ),
                ),
                if (fundingAccountName.isNotEmpty) ...<Widget>[
                  const SizedBox(height: 2),
                  Tooltip(
                    message: fundingAccountName,
                    child: Text(
                      fundingAccountName,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        color: CustomerDashboardPalette.text,
                        fontSize: 14,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                ],
                if (fundingAccountBank.isNotEmpty)
                  Text(
                    fundingAccountBank,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      color: CustomerDashboardPalette.muted,
                      fontSize: 14,
                    ),
                  ),
              ],
            ),
          ),
          IconButton(
            key: const Key('customer-copy-account'),
            tooltip: 'Copy account number',
            onPressed: _copyFundingAccount,
            style: IconButton.styleFrom(
              backgroundColor: CustomerDashboardPalette.paleBlue,
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(12),
                side: const BorderSide(color: CustomerDashboardPalette.border),
              ),
            ),
            icon: const Icon(Icons.copy_rounded,
                color: CustomerDashboardPalette.primaryAccent, size: 18),
          ),
        ],
      ),
    );
  }

  Widget buildPremiumInviteBanner() {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.fromLTRB(18, 17, 16, 17),
      decoration: BoxDecoration(
        gradient: const LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: <Color>[
            ServicePayColors.brandDeep,
            ServicePayColors.brand,
          ],
        ),
        borderRadius: BorderRadius.circular(25),
        boxShadow: const <BoxShadow>[
          BoxShadow(
            color: Color(0x38004326),
            blurRadius: 20,
            offset: Offset(0, 10),
          ),
        ],
      ),
      child: Row(
        children: <Widget>[
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                const Text(
                  'Invite & Earn',
                  style: TextStyle(
                    color: Colors.white,
                    fontSize: 19,
                    fontWeight: FontWeight.w900,
                  ),
                ),
                const SizedBox(height: 4),
                const Text(
                  'Share ServicePay with friends and earn rewards together.',
                  style: TextStyle(
                    color: Color(0xFFD4F5DD),
                    fontSize: 11.5,
                    height: 1.35,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                const SizedBox(height: 13),
                Material(
                  color: ServicePayColors.surface,
                  borderRadius: BorderRadius.circular(17),
                  child: InkWell(
                    onTap: () => openScreen(const ReferralScreen()),
                    borderRadius: BorderRadius.circular(17),
                    child: const Padding(
                      padding:
                          EdgeInsets.symmetric(horizontal: 13, vertical: 8),
                      child: Text(
                        'Invite Now',
                        style: TextStyle(
                          color: CustomerDashboardPalette.text,
                          fontSize: 11,
                          fontWeight: FontWeight.w900,
                        ),
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(width: 10),
          _floating(
            index: 12,
            child: Container(
              width: 72,
              height: 72,
              alignment: Alignment.center,
              decoration: BoxDecoration(
                color: Colors.white.withValues(alpha: 0.14),
                shape: BoxShape.circle,
                border: Border.all(
                  color: Colors.white.withValues(alpha: 0.20),
                ),
              ),
              child: const Icon(
                Icons.card_giftcard_rounded,
                color: Color(0xFFE0FFE8),
                size: 37,
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _floating({required int index, required Widget child}) {
    // Premium finish: no continuous float. The motion controller and its
    // lifecycle are untouched; cards simply render at rest.
    return child;
  }

  Widget buildWalletCard() {
    return Center(
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 560),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16),
          child: Column(
            children: [
              Container(
                width: double.infinity,
                padding: const EdgeInsets.fromLTRB(20, 18, 20, 18),
                decoration: BoxDecoration(
                  color: ServicePayColors.brand,
                  borderRadius: BorderRadius.circular(22),
                  boxShadow: const <BoxShadow>[
                    BoxShadow(
                      color: Color(0x2208783E),
                      blurRadius: 18,
                      offset: Offset(0, 8),
                    ),
                  ],
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        const Icon(
                          Icons.shield_outlined,
                          color: Colors.white70,
                          size: 18,
                        ),
                        const SizedBox(width: 7),
                        const Text(
                          'Available Balance',
                          style: TextStyle(
                            color: Colors.white,
                            fontSize: 13,
                            fontWeight: FontWeight.w700,
                          ),
                        ),
                        const SizedBox(width: 5),
                        InkWell(
                          borderRadius: BorderRadius.circular(20),
                          onTap: _toggleWalletBalanceVisibility,
                          child: Padding(
                            padding: const EdgeInsets.all(4),
                            child: Icon(
                              hideBalance
                                  ? Icons.visibility_off_rounded
                                  : Icons.visibility_rounded,
                              color: Colors.white70,
                              size: 18,
                            ),
                          ),
                        ),
                        const Spacer(),
                        InkWell(
                          borderRadius: BorderRadius.circular(14),
                          onTap: () {
                            openScreen(const WalletScreen());
                          },
                          child: const Padding(
                            padding: EdgeInsets.symmetric(
                              horizontal: 4,
                              vertical: 4,
                            ),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Text(
                                  'Wallet',
                                  style: TextStyle(
                                    color: Colors.white,
                                    fontSize: 12,
                                    fontWeight: FontWeight.w700,
                                  ),
                                ),
                                SizedBox(width: 2),
                                Icon(
                                  Icons.chevron_right_rounded,
                                  color: Colors.white,
                                  size: 18,
                                ),
                              ],
                            ),
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 11),
                    Text(
                      hideBalance ? '₦ ••••••••' : formatMoney(walletBalance),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        color: Colors.white,
                        fontSize: 30,
                        height: 1,
                        fontWeight: FontWeight.w900,
                        letterSpacing: -1.2,
                      ),
                    ),
                    const SizedBox(height: 19),
                    Row(
                      children: [
                        Container(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 10,
                            vertical: 7,
                          ),
                          decoration: BoxDecoration(
                            color: Colors.white.withValues(alpha: 0.14),
                            borderRadius: BorderRadius.circular(30),
                            border: Border.all(
                              color: Colors.white.withValues(alpha: 0.18),
                            ),
                          ),
                          child: const Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Icon(
                                Icons.lock_outline_rounded,
                                color: Colors.white70,
                                size: 15,
                              ),
                              SizedBox(width: 5),
                              Text(
                                'Secured & Protected',
                                style: TextStyle(
                                  color: Colors.white,
                                  fontSize: 10.5,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            ],
                          ),
                        ),
                        const Spacer(),
                        Material(
                          color: ServicePayColors.surface,
                          borderRadius: BorderRadius.circular(30),
                          child: InkWell(
                            borderRadius: BorderRadius.circular(30),
                            onTap: () {
                              openScreen(const WalletScreen());
                            },
                            child: const Padding(
                              padding: EdgeInsets.symmetric(
                                horizontal: 16,
                                vertical: 10,
                              ),
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  Icon(
                                    Icons.add_rounded,
                                    color: ServicePayColors.accent,
                                    size: 18,
                                  ),
                                  SizedBox(width: 4),
                                  Text(
                                    'Add Money',
                                    style: TextStyle(
                                      color: CustomerDashboardPalette.text,
                                      fontSize: 12,
                                      fontWeight: FontWeight.w800,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 12),
              Container(
                padding: const EdgeInsets.symmetric(
                  horizontal: 6,
                  vertical: 12,
                ),
                decoration: BoxDecoration(
                  color: ServicePayColors.surface,
                  borderRadius: BorderRadius.circular(18),
                  border: Border.all(
                    color: ServicePayColors.border,
                  ),
                ),
                child: Row(
                  children: [
                    Expanded(
                      child: _WalletAction(
                        icon: Icons.add_card_rounded,
                        label: 'Wallet',
                        onTap: () {
                          openScreen(const WalletScreen());
                        },
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget buildSearchBar() {
    return TextField(
      controller: searchController,
      onChanged: (String value) {
        setState(() {
          searchQuery = value;
        });
      },
      decoration: InputDecoration(
        hintText: 'Search services',
        hintStyle: const TextStyle(
          color: Color(0xFF98A2B3),
        ),
        prefixIcon: const Icon(
          Icons.search_rounded,
          color: ServicePayColors.accent,
        ),
        suffixIcon: searchQuery.isEmpty
            ? Container(
                margin: const EdgeInsets.all(7),
                decoration: BoxDecoration(
                  color: softGreen,
                  borderRadius: BorderRadius.circular(14),
                ),
                child: const Icon(
                  Icons.tune_rounded,
                  color: ServicePayColors.accent,
                ),
              )
            : IconButton(
                onPressed: () {
                  searchController.clear();

                  setState(() {
                    searchQuery = '';
                  });
                },
                icon: const Icon(
                  Icons.close_rounded,
                ),
              ),
        filled: true,
        fillColor: ServicePayColors.surface,
        border: OutlineInputBorder(
          borderRadius: BorderRadius.circular(20),
          borderSide: BorderSide(
            color: ServicePayColors.border,
          ),
        ),
        enabledBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(20),
          borderSide: BorderSide(
            color: ServicePayColors.border,
          ),
        ),
        focusedBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(20),
          borderSide: const BorderSide(
            color: primaryGreen,
            width: 1.5,
          ),
        ),
        contentPadding: const EdgeInsets.symmetric(
          vertical: 18,
        ),
      ),
    );
  }

  Widget buildQuickActions() {
    final List<Widget> items = <Widget>[];

    void addItem({
      required String feature,
      required IconData icon,
      required String label,
      required VoidCallback onTap,
    }) {
      final CustomerFeatureConfig state = _featureForKey(feature);
      if (!state.visible) {
        return;
      }

      if (items.isNotEmpty) {
        items.add(
          _quickDivider(),
        );
      }

      items.add(
        SizedBox(
          width: 82,
          child: _QuickAction(
            icon: icon,
            label: label,
            onTap: () {
              if (state.isBlocked) {
                _handleServiceTap(
                  _DashboardService(
                    title: label,
                    icon: icon,
                    iconColor: ServicePayColors.accent,
                    backgroundColor: softGreen,
                    keywords: '',
                    onTap: onTap,
                  ),
                );
                return;
              }
              onTap();
            },
          ),
        ),
      );
    }

    addItem(
      feature: 'walletFunding',
      icon: Icons.account_balance_wallet_rounded,
      label: 'Wallet',
      onTap: () {
        openScreen(
          const WalletScreen(),
        );
      },
    );

    addItem(
      feature: 'kyc',
      icon: Icons.verified_user_rounded,
      label: 'KYC',
      onTap: () {
        openScreen(
          const KycScreen(),
        );
      },
    );

    addItem(
      feature: 'trust',
      icon: Icons.shield_outlined,
      label: 'Trust',
      onTap: () {
        openScreen(const TrustSearchScreen());
      },
    );

    // Transactions is not a service switch.
    if (items.isNotEmpty) {
      items.add(
        _quickDivider(),
      );
    }

    items.add(
      SizedBox(
        width: 82,
        child: _QuickAction(
          icon: Icons.receipt_long_rounded,
          label: 'Transactions',
          onTap: () {
            openScreen(
              const TransactionsScreen(),
            );
          },
        ),
      ),
    );

    if (_featureForKey('NIN_VERIFICATION').visible) {
      items.add(
        _quickDivider(),
      );

      items.add(
        SizedBox(
          width: 82,
          child: _QuickAction(
            icon: Icons.badge_rounded,
            label: 'Verify ID',
            onTap: () {
              openScreen(
                const IdVerificationScreen(),
              );
            },
          ),
        ),
      );

      items.add(
        _quickDivider(),
      );

      items.add(
        SizedBox(
          width: 82,
          child: _QuickAction(
            icon: Icons.handshake_rounded,
            label: 'Partner API',
            onTap: () {
              openScreen(
                const PartnerApplicationScreen(),
              );
            },
          ),
        ),
      );

      if (items.isNotEmpty) {
        items.add(
          _quickDivider(),
        );
      }

      items.add(
        SizedBox(
          width: 82,
          child: _QuickAction(
            icon: Icons.volunteer_activism_rounded,
            label: 'Empowerment',
            onTap: () {
              openScreen(
                const EmpowermentScreen(),
              );
            },
          ),
        ),
      );
    }

    final preferredOrder = <String>[
      'KYC',
      'Empowerment',
      'Transfer',
    ];

    final visibleItems = <Widget>[];

    for (final wantedLabel in preferredOrder) {
      for (final item in items) {
        if (item is Expanded &&
            item.child is _QuickAction &&
            (item.child as _QuickAction).label == wantedLabel) {
          visibleItems.add(item);
          break;
        }
      }
    }

    return Container(
      padding: const EdgeInsets.symmetric(
        horizontal: 10,
        vertical: 17,
      ),
      decoration: BoxDecoration(
        color: ServicePayColors.surface,
        borderRadius: BorderRadius.circular(23),
        border: Border.all(
          color: ServicePayColors.border,
        ),
        boxShadow: const <BoxShadow>[
          BoxShadow(
            color: Color(0x0F101828),
            blurRadius: 16,
            offset: Offset(0, 6),
          ),
        ],
      ),
      child: Row(
        children: visibleItems,
      ),
    );
  }

  Widget _quickDivider() {
    return Container(
      width: 1,
      height: 55,
      color: ServicePayColors.surface,
    );
  }

  Future<void> _loadSavedProfilePhoto() async {
    final prefs = await SharedPreferences.getInstance();

    final saved = prefs.getString('profile_photo_url')?.trim() ?? '';

    if (!mounted) {
      return;
    }

    setState(() {
      profilePhotoUrl = saved;
    });
  }

  Future<String> _getProfilePhotoToken() async {
    final prefs = await SharedPreferences.getInstance();

    const keys = <String>[
      'auth_token',
      'token',
      'access_token',
      'accessToken',
      'jwt_token',
      'jwt',
    ];

    for (final key in keys) {
      final value = prefs.getString(key)?.trim() ?? '';

      if (value.isEmpty) {
        continue;
      }

      return value
          .replaceFirst(
            RegExp(
              r'^Bearer\s+',
              caseSensitive: false,
            ),
            '',
          )
          .trim();
    }

    return '';
  }

  Future<void> _showProfilePhotoSourceSheet() async {
    if (isUploadingProfilePhoto || !mounted) {
      return;
    }

    final source = await showModalBottomSheet<ImageSource>(
      context: context,
      showDragHandle: true,
      backgroundColor: ServicePayColors.surface,
      builder: (sheetContext) {
        return SafeArea(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(
              18,
              8,
              18,
              20,
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                const Text(
                  'Profile photo',
                  style: TextStyle(
                    fontSize: 20,
                    fontWeight: FontWeight.w900,
                    color: CustomerDashboardPalette.text,
                  ),
                ),
                const SizedBox(height: 5),
                const Text(
                  'Choose how you want to add your photo.',
                  style: TextStyle(
                    fontSize: 13,
                    color: ServicePayColors.muted,
                  ),
                ),
                const SizedBox(height: 14),
                ListTile(
                  leading: const Icon(
                    Icons.photo_library_rounded,
                    color: ServicePayColors.accent,
                  ),
                  title: const Text(
                    'Choose from gallery',
                    style: TextStyle(
                      fontWeight: FontWeight.w800,
                    ),
                  ),
                  onTap: () {
                    Navigator.pop(
                      sheetContext,
                      ImageSource.gallery,
                    );
                  },
                ),
                ListTile(
                  leading: const Icon(
                    Icons.camera_alt_rounded,
                    color: ServicePayColors.accent,
                  ),
                  title: const Text(
                    'Take a photo',
                    style: TextStyle(
                      fontWeight: FontWeight.w800,
                    ),
                  ),
                  onTap: () {
                    Navigator.pop(
                      sheetContext,
                      ImageSource.camera,
                    );
                  },
                ),
              ],
            ),
          ),
        );
      },
    );

    if (source == null || !mounted) {
      return;
    }

    await _pickAndUploadProfilePhoto(source);
  }

  Future<void> _pickAndUploadProfilePhoto(
    ImageSource source,
  ) async {
    try {
      final picked = await _profileImagePicker.pickImage(
        source: source,
        imageQuality: 82,
        maxWidth: 1200,
        maxHeight: 1200,
      );

      if (picked == null) {
        return;
      }

      final token = await _getProfilePhotoToken();

      if (token.isEmpty) {
        if (!mounted) {
          return;
        }

        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text(
              'Session expired. Please log in again.',
            ),
          ),
        );

        return;
      }

      if (!mounted) {
        return;
      }

      setState(() {
        isUploadingProfilePhoto = true;
      });

      final bytes = await picked.readAsBytes();

      final request = http.MultipartRequest(
        'PATCH',
        Uri.parse(
          '$baseUrl/auth/profile/photo',
        ),
      );

      request.headers['Authorization'] = 'Bearer $token';

      request.files.add(
        http.MultipartFile.fromBytes(
          'photo',
          bytes,
          filename: picked.name.isEmpty ? 'profile_photo.jpg' : picked.name,
        ),
      );

      final streamedResponse = await request.send().timeout(
            const Duration(seconds: 60),
          );

      final response = await http.Response.fromStream(
        streamedResponse,
      );

      Map<String, dynamic> data = <String, dynamic>{};

      try {
        final decoded = jsonDecode(response.body);

        if (decoded is Map) {
          data = Map<String, dynamic>.from(decoded);
        }
      } catch (_) {}

      final success = response.statusCode >= 200 &&
          response.statusCode < 300 &&
          data['success'] == true;

      if (!success) {
        if (!mounted) {
          return;
        }

        final message = data['message']?.toString().trim() ?? '';

        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              message.isNotEmpty ? message : 'Unable to update profile photo.',
            ),
          ),
        );

        return;
      }

      final newUrl = data['profilePhotoUrl']?.toString().trim() ?? '';

      if (newUrl.isEmpty) {
        throw Exception(
          'Profile photo URL missing from server.',
        );
      }

      final prefs = await SharedPreferences.getInstance();

      await prefs.setString(
        'profile_photo_url',
        newUrl,
      );

      if (!mounted) {
        return;
      }

      setState(() {
        profilePhotoUrl = newUrl;
      });

      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text(
            'Profile photo updated successfully.',
          ),
        ),
      );
    } catch (error) {
      if (!mounted) {
        return;
      }

      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text(
            'Unable to upload profile photo. Please try again.',
          ),
        ),
      );
    } finally {
      if (mounted) {
        setState(() {
          isUploadingProfilePhoto = false;
        });
      }
    }
  }

  Widget buildPremiumHeader() {
    final displayName =
        userName.trim().isEmpty ? 'ServicePay User' : userName.trim();

    final firstName = displayName.split(RegExp(r'\s+')).first.trim();

    final initial = firstName.isNotEmpty ? firstName[0].toUpperCase() : 'S';

    final String greeting = DateTime.now().hour < 12
        ? 'Good morning'
        : DateTime.now().hour < 17
            ? 'Good afternoon'
            : 'Good evening';

    return Container(
      key: const Key('customer-dashboard-header'),
      padding: EdgeInsets.fromLTRB(
        MediaQuery.sizeOf(context).width < 360 ? 12 : 18,
        12,
        MediaQuery.sizeOf(context).width < 360 ? 12 : 18,
        14,
      ),
      decoration: BoxDecoration(
        color: CustomerDashboardPalette.header,
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: CustomerDashboardPalette.border),
        boxShadow: const <BoxShadow>[
          BoxShadow(
            color: Color(0x33020C0A),
            blurRadius: 14,
            offset: Offset(0, 6),
          ),
        ],
      ),
      child: Column(
        children: <Widget>[
          Row(
            children: <Widget>[
              Container(
                width: 40,
                height: 40,
                padding: const EdgeInsets.all(6),
                decoration: BoxDecoration(
                  color: CustomerDashboardPalette.text,
                  borderRadius: BorderRadius.circular(12),
                ),
                child: const ServicePayBrandLogo(
                  key: Key('customer-dashboard-logo'),
                  size: 28,
                  decorative: true,
                ),
              ),
              const SizedBox(width: 11),
              Expanded(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    const Text(
                      'ServicePay',
                      style: TextStyle(
                        fontSize: 13,
                        height: 1.05,
                        fontWeight: FontWeight.w700,
                        color: CustomerDashboardPalette.text,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      '$greeting,',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        color: CustomerDashboardPalette.softText,
                        fontSize: 11,
                        height: 1.1,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    Text(
                      firstName,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 16,
                        height: 1.05,
                        fontWeight: FontWeight.w700,
                        letterSpacing: -0.3,
                        color: CustomerDashboardPalette.text,
                      ),
                    ),
                  ],
                ),
              ),
              _headerIconButton(
                tooltip: 'Refresh dashboard',
                icon: Icons.refresh_rounded,
                key: const Key('dashboard-header-refresh'),
                onTap: _refreshDashboard,
              ),
              const SizedBox(width: 7),
              _headerIconButton(
                tooltip: 'Notifications',
                icon: Icons.notifications_none_rounded,
                key: const Key('dashboard-header-notifications'),
                showDot: unreadNotifications > 0,
                onTap: () async {
                  final int? unread = await Navigator.of(context).push<int>(
                    MaterialPageRoute<int>(
                      builder: (_) => const NotificationsScreen(),
                    ),
                  );
                  if (mounted && unread != null) {
                    setState(
                        () => unreadNotifications = unread < 0 ? 0 : unread);
                  }
                },
              ),
              const SizedBox(width: 9),
              GestureDetector(
                key: const Key('customer-profile-photo'),
                onTap: isUploadingProfilePhoto
                    ? null
                    : _showProfilePhotoSourceSheet,
                child: Semantics(
                  button: true,
                  label: 'Change profile photo',
                  child: Stack(
                    clipBehavior: Clip.none,
                    children: <Widget>[
                      Container(
                        width: 44,
                        height: 44,
                        clipBehavior: Clip.antiAlias,
                        alignment: Alignment.center,
                        decoration: BoxDecoration(
                          shape: BoxShape.circle,
                          color: CustomerDashboardPalette.paleBlue,
                          border: Border.all(
                            color: CustomerDashboardPalette.border,
                            width: 2,
                          ),
                        ),
                        child: profilePhotoUrl.trim().isNotEmpty
                            ? Image.network(
                                profilePhotoUrl,
                                width: 44,
                                height: 44,
                                fit: BoxFit.cover,
                                errorBuilder: (context, error, stackTrace) {
                                  return Text(
                                    initial,
                                    key: const Key(
                                        'customer-header-avatar-initial'),
                                    style: const TextStyle(
                                      color: CustomerDashboardPalette.text,
                                      fontSize: 17,
                                      fontWeight: FontWeight.w900,
                                    ),
                                  );
                                },
                              )
                            : Text(
                                initial,
                                key:
                                    const Key('customer-header-avatar-initial'),
                                style: const TextStyle(
                                  color: CustomerDashboardPalette.text,
                                  fontSize: 17,
                                  fontWeight: FontWeight.w900,
                                ),
                              ),
                      ),
                      Positioned(
                        right: -2,
                        bottom: -2,
                        child: Container(
                          width: 19,
                          height: 19,
                          decoration: BoxDecoration(
                            color: CustomerDashboardPalette.royalBlue,
                            shape: BoxShape.circle,
                            border: Border.all(
                              color: CustomerDashboardPalette.card,
                              width: 2,
                            ),
                          ),
                          child: isUploadingProfilePhoto
                              ? const Padding(
                                  padding: EdgeInsets.all(4),
                                  child: CircularProgressIndicator(
                                    strokeWidth: 1.5,
                                    color: Colors.white,
                                  ),
                                )
                              : const Icon(
                                  Icons.camera_alt_rounded,
                                  color: Colors.white,
                                  size: 10,
                                ),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget buildPremiumServiceHub() {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Container(
          decoration: BoxDecoration(
            color: ServicePayColors.surface,
            borderRadius: BorderRadius.circular(18),
            border: Border.all(
              color: ServicePayColors.border,
            ),
          ),
          child: buildSearchBar(),
        ),
        const SizedBox(height: 15),
        Row(
          children: <Widget>[
            const Expanded(
              child: Text(
                'Quick Actions',
                style: TextStyle(
                  fontSize: 17,
                  fontWeight: FontWeight.w900,
                  letterSpacing: -0.25,
                  color: CustomerDashboardPalette.text,
                ),
              ),
            ),
            Text(
              'Everyday banking',
              style: TextStyle(
                fontSize: 10.5,
                fontWeight: FontWeight.w600,
                color: const Color(0xFF728078).withValues(alpha: 0.90),
              ),
            ),
          ],
        ),
        const SizedBox(height: 9),
        Container(
          padding: const EdgeInsets.symmetric(
            horizontal: 4,
            vertical: 8,
          ),
          decoration: BoxDecoration(
            color: ServicePayColors.surface,
            borderRadius: BorderRadius.circular(20),
            border: Border.all(
              color: ServicePayColors.border,
            ),
          ),
          child: buildQuickActions(),
        ),
        const SizedBox(height: 18),
        const Text(
          'All Services',
          style: TextStyle(
            fontSize: 19,
            fontWeight: FontWeight.w900,
            letterSpacing: -0.3,
            color: CustomerDashboardPalette.text,
          ),
        ),
        const SizedBox(height: 10),
        Container(
          padding: const EdgeInsets.fromLTRB(
            7,
            9,
            7,
            10,
          ),
          decoration: BoxDecoration(
            color: ServicePayColors.surface,
            borderRadius: BorderRadius.circular(22),
            border: Border.all(
              color: ServicePayColors.border,
            ),
          ),
          child: buildAllServicesCompact(),
        ),
        const SizedBox(height: 16),
        Container(
          width: double.infinity,
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(20),
            gradient: const LinearGradient(
              begin: Alignment.centerLeft,
              end: Alignment.centerRight,
              colors: <Color>[
                ServicePayColors.brandDeep,
                ServicePayColors.brand,
              ],
            ),
            boxShadow: const <BoxShadow>[
              BoxShadow(
                color: Color(0x1C087A45),
                blurRadius: 18,
                offset: Offset(0, 8),
              ),
            ],
          ),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(
              15,
              13,
              10,
              13,
            ),
            child: Row(
              children: <Widget>[
                Container(
                  width: 45,
                  height: 45,
                  decoration: BoxDecoration(
                    color: Colors.white.withValues(
                      alpha: 0.14,
                    ),
                    borderRadius: BorderRadius.circular(14),
                  ),
                  child: const Icon(
                    Icons.card_giftcard_rounded,
                    color: Colors.white,
                    size: 24,
                  ),
                ),
                const SizedBox(width: 12),
                const Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        'Invite friends to ServicePay',
                        style: TextStyle(
                          color: Colors.white,
                          fontSize: 14.5,
                          fontWeight: FontWeight.w900,
                        ),
                      ),
                      SizedBox(height: 3),
                      Text(
                        'Share your referral code and grow your ServicePay network.',
                        style: TextStyle(
                          color: Color(0xFFD9EFE5),
                          fontSize: 10.8,
                          height: 1.3,
                          fontWeight: FontWeight.w500,
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: 7),
                Material(
                  color: Colors.transparent,
                  child: InkWell(
                    borderRadius: BorderRadius.circular(22),
                    onTap: () {
                      openScreen(
                        const ReferralScreen(),
                      );
                    },
                    child: Container(
                      width: 42,
                      height: 42,
                      alignment: Alignment.center,
                      child: const Icon(
                        Icons.arrow_forward_ios_rounded,
                        color: Colors.white,
                        size: 18,
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
        const SizedBox(height: 12),
      ],
    );
  }

  Widget buildAllServicesCompact() {
    final List<_DashboardService> combined = <_DashboardService>[
      ...filtered(popularServices()),
      ...filtered(moreServices()),
    ];

    final Map<String, _DashboardService> unique = <String, _DashboardService>{};

    for (final service in combined) {
      unique[service.title] = service;
    }

    final services = unique.values.toList();

    if (services.isEmpty) {
      return const SizedBox.shrink();
    }

    return GridView.builder(
      shrinkWrap: true,
      physics: const NeverScrollableScrollPhysics(),
      padding: EdgeInsets.zero,
      itemCount: services.length,
      gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
        crossAxisCount: 4,
        crossAxisSpacing: 7,
        mainAxisSpacing: 8,
        childAspectRatio: 0.80,
      ),
      itemBuilder: (
        BuildContext context,
        int index,
      ) {
        final _DashboardService service = services[index];

        return Material(
          color: Colors.transparent,
          child: InkWell(
            onTap: service.onTap,
            borderRadius: BorderRadius.circular(17),
            child: Container(
              padding: const EdgeInsets.fromLTRB(
                4,
                9,
                4,
                6,
              ),
              decoration: BoxDecoration(
                color: service.backgroundColor,
                borderRadius: BorderRadius.circular(17),
                border: Border.all(
                  color: Colors.black.withValues(
                    alpha: 0.025,
                  ),
                ),
              ),
              child: Column(
                mainAxisAlignment: MainAxisAlignment.center,
                children: <Widget>[
                  Container(
                    width: 40,
                    height: 40,
                    alignment: Alignment.center,
                    decoration: BoxDecoration(
                      color: Colors.white.withValues(
                        alpha: 0.72,
                      ),
                      borderRadius: BorderRadius.circular(13),
                    ),
                    child: Icon(
                      service.icon,
                      color: service.iconColor,
                      size: 23,
                    ),
                  ),
                  const SizedBox(height: 6),
                  Expanded(
                    child: Column(
                      mainAxisAlignment: MainAxisAlignment.center,
                      children: <Widget>[
                        Text(
                          service.title,
                          maxLines: 2,
                          textAlign: TextAlign.center,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(
                            fontSize: 10.3,
                            height: 1.06,
                            fontWeight: FontWeight.w700,
                            color: ServicePayColors.muted,
                          ),
                        ),
                        if (service.unavailable)
                          const Text(
                            'Temporarily unavailable',
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: TextStyle(
                              color: Color(0xFFF9BA8B),
                              fontSize: 7.5,
                              fontWeight: FontWeight.w800,
                            ),
                          ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ),
        );
      },
    );
  }

  Widget buildPopularServices() {
    final List<_DashboardService> services = filtered(
      popularServices(),
    );

    if (services.isEmpty) {
      return const SizedBox.shrink();
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        const _SectionHeader(
          title: 'Popular Services',
        ),
        const SizedBox(height: 13),
        SizedBox(
          height: 128,
          child: ListView.separated(
            scrollDirection: Axis.horizontal,
            itemCount: services.length,
            padding: const EdgeInsets.only(
              right: 3,
            ),
            separatorBuilder: (_, __) => const SizedBox(width: 11),
            itemBuilder: (
              BuildContext context,
              int index,
            ) {
              return SizedBox(
                width: 88,
                child: _PopularServiceCard(
                  service: services[index],
                ),
              );
            },
          ),
        ),
      ],
    );
  }

  // ===== SERVICEPAY MODERN HOME SERVICES =====

  // ===== SERVICEPAY HOME BANNERS =====
  Widget buildHomeBanners() {
    return Center(
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 560),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 14, 16, 4),
          child: Column(
            children: [
              // Promo banner
              Container(
                width: double.infinity,
                padding: const EdgeInsets.all(18),
                decoration: BoxDecoration(
                  gradient: const LinearGradient(
                    begin: Alignment.centerLeft,
                    end: Alignment.centerRight,
                    colors: [
                      ServicePayColors.card,
                      ServicePayColors.brandDeep,
                    ],
                  ),
                  borderRadius: BorderRadius.circular(20),
                  border: Border.all(
                    color: ServicePayColors.border,
                  ),
                ),
                child: Row(
                  children: [
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          const Text(
                            'Promo Deals',
                            style: TextStyle(
                              color: Colors.white,
                              fontSize: 18,
                              fontWeight: FontWeight.w900,
                            ),
                          ),
                          const SizedBox(height: 5),
                          const Text(
                            'Enjoy amazing offers on your favorite ServicePay services.',
                            style: TextStyle(
                              color: ServicePayColors.muted,
                              fontSize: 12,
                              height: 1.35,
                              fontWeight: FontWeight.w500,
                            ),
                          ),
                          const SizedBox(height: 12),
                          GestureDetector(
                            behavior: HitTestBehavior.opaque,
                            onTap: () {
                              Navigator.of(context).push(
                                MaterialPageRoute(
                                  builder: (_) => _ServicePayAllServicesScreen(
                                    services: <_DashboardService>[
                                      ...filtered(popularServices()),
                                      ...filtered(moreServices()),
                                    ],
                                  ),
                                ),
                              );
                            },
                            child: Container(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 14,
                                vertical: 8,
                              ),
                              decoration: BoxDecoration(
                                color: primaryGreen,
                                borderRadius: BorderRadius.circular(30),
                              ),
                              child: const Text(
                                'View Deals',
                                style: TextStyle(
                                  color: Colors.white,
                                  fontSize: 11,
                                  fontWeight: FontWeight.w800,
                                ),
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(width: 12),
                    Container(
                      width: 82,
                      height: 82,
                      decoration: BoxDecoration(
                        color: Colors.white.withValues(alpha: 0.75),
                        borderRadius: BorderRadius.circular(22),
                      ),
                      alignment: Alignment.center,
                      child: const Icon(
                        Icons.card_giftcard_rounded,
                        size: 48,
                        color: Colors.white,
                      ),
                    ),
                  ],
                ),
              ),

              const SizedBox(height: 12),

              // Referral banner
              Container(
                width: double.infinity,
                padding: const EdgeInsets.all(18),
                decoration: BoxDecoration(
                  gradient: const LinearGradient(
                    begin: Alignment.centerLeft,
                    end: Alignment.centerRight,
                    colors: [
                      ServicePayColors.card,
                      ServicePayColors.brandDeep,
                    ],
                  ),
                  borderRadius: BorderRadius.circular(20),
                  border: Border.all(
                    color: ServicePayColors.border,
                  ),
                ),
                child: Row(
                  children: [
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          const Text(
                            'Refer & Earn',
                            style: TextStyle(
                              color: Colors.white,
                              fontSize: 18,
                              fontWeight: FontWeight.w900,
                            ),
                          ),
                          const SizedBox(height: 5),
                          const Text(
                            'Invite friends to ServicePay and enjoy referral rewards.',
                            style: TextStyle(
                              color: ServicePayColors.muted,
                              fontSize: 12,
                              height: 1.35,
                              fontWeight: FontWeight.w500,
                            ),
                          ),
                          const SizedBox(height: 12),
                          GestureDetector(
                            behavior: HitTestBehavior.opaque,
                            onTap: () {
                              Navigator.of(context).push(
                                MaterialPageRoute(
                                  builder: (_) => const ReferralScreen(),
                                ),
                              );
                            },
                            child: Container(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 14,
                                vertical: 8,
                              ),
                              decoration: BoxDecoration(
                                color: ServicePayColors.accent,
                                borderRadius: BorderRadius.circular(30),
                              ),
                              child: const Text(
                                'Refer Now',
                                style: TextStyle(
                                  color: ServicePayColors.onAccent,
                                  fontSize: 11,
                                  fontWeight: FontWeight.w800,
                                ),
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(width: 12),
                    Container(
                      width: 82,
                      height: 82,
                      decoration: BoxDecoration(
                        color: Colors.white.withValues(alpha: 0.78),
                        borderRadius: BorderRadius.circular(22),
                      ),
                      alignment: Alignment.center,
                      child: const Icon(
                        Icons.group_add_rounded,
                        size: 47,
                        color: Colors.white,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget buildModernHomeServices() {
    final all = <_DashboardService>[
      ...filtered(popularServices()),
      ...filtered(moreServices()),
    ];

    final unique = <String, _DashboardService>{};
    for (final service in all) {
      unique.putIfAbsent(service.title.toLowerCase(), () => service);
    }

    final services = unique.values.toList();

    _DashboardService? findService(List<String> names) {
      for (final name in names) {
        for (final service in services) {
          if (service.title.toLowerCase().contains(name.toLowerCase())) {
            return service;
          }
        }
      }
      return null;
    }

    final preferred = <_DashboardService?>[
      findService(['Airtime']),
      findService(['Data']),
      findService(['Electricity']),
      findService(['Cable']),
      findService(['Delivery']),
      findService(['NIN']),
      findService(['Empowerment']),
      findService(['Cards']),
    ];

    final selected = <_DashboardService>[];

    for (final service in preferred) {
      if (service != null &&
          !selected.any(
            (item) => item.title.toLowerCase() == service.title.toLowerCase(),
          )) {
        selected.add(service);
      }
    }

    for (final service in services) {
      if (selected.length >= 7) break;

      if (!selected.any(
        (item) => item.title.toLowerCase() == service.title.toLowerCase(),
      )) {
        selected.add(service);
      }
    }

    if (selected.isEmpty) {
      return const SizedBox.shrink();
    }

    return Center(
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 560),
        child: Container(
          margin: const EdgeInsets.symmetric(horizontal: 16),
          padding: const EdgeInsets.fromLTRB(14, 17, 14, 14),
          decoration: BoxDecoration(
            color: ServicePayColors.surface,
            borderRadius: BorderRadius.circular(20),
            border: Border.all(
              color: ServicePayColors.border,
            ),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  const Expanded(
                    child: Text(
                      'Services',
                      style: TextStyle(
                        fontSize: 17,
                        fontWeight: FontWeight.w800,
                        color: CustomerDashboardPalette.text,
                      ),
                    ),
                  ),
                  InkWell(
                    borderRadius: BorderRadius.circular(20),
                    onTap: () {
                      Navigator.of(context).push(
                        MaterialPageRoute(
                          builder: (_) => _ServicePayAllServicesScreen(
                            services: services,
                          ),
                        ),
                      );
                    },
                    child: const Padding(
                      padding: EdgeInsets.symmetric(
                        horizontal: 6,
                        vertical: 5,
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Text(
                            'All Services',
                            style: TextStyle(
                              fontSize: 12,
                              fontWeight: FontWeight.w700,
                              color: CustomerDashboardPalette.text,
                            ),
                          ),
                          SizedBox(width: 2),
                          Icon(
                            Icons.chevron_right_rounded,
                            size: 18,
                            color: ServicePayColors.accent,
                          ),
                        ],
                      ),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 18),
              GridView.builder(
                shrinkWrap: true,
                physics: const NeverScrollableScrollPhysics(),
                itemCount: selected.length + 1,
                gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
                  crossAxisCount: 4,
                  mainAxisExtent: 92,
                  crossAxisSpacing: 8,
                  mainAxisSpacing: 10,
                ),
                itemBuilder: (context, index) {
                  if (index == selected.length) {
                    return _modernHomeServiceItem(
                      icon: Icons.grid_view_rounded,
                      title: 'More',
                      onTap: () {
                        Navigator.of(context).push(
                          MaterialPageRoute(
                            builder: (_) => _ServicePayAllServicesScreen(
                              services: services,
                            ),
                          ),
                        );
                      },
                    );
                  }

                  final service = selected[index];

                  return _modernHomeServiceItem(
                    icon: service.icon,
                    title: service.title,
                    onTap: service.onTap,
                  );
                },
              ),
              const SizedBox(height: 14),
              const TrustDashboardEntry(),
            ],
          ),
        ),
      ),
    );
  }

  Widget _modernHomeServiceItem({
    required IconData icon,
    required String title,
    required VoidCallback onTap,
  }) {
    return InkWell(
      borderRadius: BorderRadius.circular(14),
      onTap: onTap,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 2),
        child: Column(
          children: [
            Container(
              width: 47,
              height: 47,
              decoration: BoxDecoration(
                color: softGreen,
                borderRadius: BorderRadius.circular(14),
              ),
              alignment: Alignment.center,
              child: Icon(
                icon,
                size: 24,
                color: ServicePayColors.accent,
              ),
            ),
            const SizedBox(height: 7),
            Expanded(
              child: Text(
                title,
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                textAlign: TextAlign.center,
                style: const TextStyle(
                  fontSize: 10.8,
                  height: 1.08,
                  fontWeight: FontWeight.w700,
                  color: ServicePayColors.muted,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget buildMoreServices() {
    final List<_DashboardService> services = filtered(
      moreServices(),
    );

    if (services.isEmpty) {
      return const SizedBox.shrink();
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        const _SectionHeader(
          title: 'More Services',
        ),
        const SizedBox(height: 12),
        SizedBox(
          height: 120,
          child: ListView.separated(
            scrollDirection: Axis.horizontal,
            itemCount: services.length,
            padding: const EdgeInsets.only(
              right: 3,
            ),
            separatorBuilder: (_, __) => const SizedBox(width: 11),
            itemBuilder: (
              BuildContext context,
              int index,
            ) {
              final _DashboardService service = services[index];

              return Material(
                color: ServicePayColors.surface,
                borderRadius: BorderRadius.circular(19),
                child: InkWell(
                  onTap: service.onTap,
                  borderRadius: BorderRadius.circular(19),
                  child: Container(
                    width: 145,
                    padding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 12,
                    ),
                    decoration: BoxDecoration(
                      borderRadius: BorderRadius.circular(19),
                      border: Border.all(
                        color: ServicePayColors.border,
                      ),
                      boxShadow: const <BoxShadow>[
                        BoxShadow(
                          color: Color(
                            0x0B101828,
                          ),
                          blurRadius: 12,
                          offset: Offset(0, 4),
                        ),
                      ],
                    ),
                    child: Column(
                      mainAxisAlignment: MainAxisAlignment.center,
                      children: <Widget>[
                        Container(
                          width: 43,
                          height: 43,
                          decoration: BoxDecoration(
                            color: service.backgroundColor,
                            borderRadius: BorderRadius.circular(
                              14,
                            ),
                          ),
                          child: Icon(
                            service.icon,
                            color: service.iconColor,
                            size: 24,
                          ),
                        ),
                        const SizedBox(height: 8),
                        Text(
                          service.title,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          textAlign: TextAlign.center,
                          style: const TextStyle(
                            color: Color(
                              0xFF1D2939,
                            ),
                            fontSize: 12,
                            fontWeight: FontWeight.w800,
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              );
            },
          ),
        ),
      ],
    );
  }

  Widget buildEmptySearch() {
    if (searchQuery.trim().isEmpty) {
      return const SizedBox.shrink();
    }

    final bool hasPopular = filtered(
      popularServices(),
    ).isNotEmpty;

    final bool hasMore = filtered(
      moreServices(),
    ).isNotEmpty;

    if (hasPopular || hasMore) {
      return const SizedBox.shrink();
    }

    return Container(
      padding: const EdgeInsets.all(28),
      decoration: BoxDecoration(
        color: ServicePayColors.surface,
        borderRadius: BorderRadius.circular(22),
        border: Border.all(
          color: ServicePayColors.border,
        ),
      ),
      child: Column(
        children: <Widget>[
          const Icon(
            Icons.search_off_rounded,
            size: 44,
            color: Color(0xFF98A2B3),
          ),
          const SizedBox(height: 10),
          Text(
            'No service found for “$searchQuery”',
            textAlign: TextAlign.center,
            style: const TextStyle(
              color: Color(0xFFA0BBE3),
              fontWeight: FontWeight.w700,
            ),
          ),
        ],
      ),
    );
  }

  Widget buildPromoBanner() {
    return Container(
      height: 144,
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(25),
        gradient: const LinearGradient(
          begin: Alignment.centerLeft,
          end: Alignment.centerRight,
          colors: <Color>[
            Color(0xFF003B29),
            Color(0xFF006A3C),
            Color(0xFF088149),
          ],
        ),
        boxShadow: const <BoxShadow>[
          BoxShadow(
            color: Color(0x33004E2C),
            blurRadius: 22,
            offset: Offset(0, 11),
          ),
        ],
      ),
      child: ClipRRect(
        borderRadius: BorderRadius.circular(25),
        child: Stack(
          children: <Widget>[
            Positioned(
              right: -35,
              top: -48,
              child: Container(
                width: 190,
                height: 190,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  border: Border.all(
                    color: Colors.white.withValues(
                      alpha: 0.07,
                    ),
                    width: 27,
                  ),
                ),
              ),
            ),
            Positioned(
              right: 15,
              bottom: 8,
              child: Transform.rotate(
                angle: -0.12,
                child: Container(
                  width: 73,
                  height: 109,
                  decoration: BoxDecoration(
                    gradient: const LinearGradient(
                      begin: Alignment.topLeft,
                      end: Alignment.bottomRight,
                      colors: <Color>[
                        Color(0xFF17C86B),
                        Color(0xFF006B3B),
                      ],
                    ),
                    borderRadius: BorderRadius.circular(18),
                    border: Border.all(
                      color: Colors.white.withValues(
                        alpha: 0.40,
                      ),
                      width: 2,
                    ),
                    boxShadow: const <BoxShadow>[
                      BoxShadow(
                        color: Color(
                          0x66000000,
                        ),
                        blurRadius: 16,
                        offset: Offset(0, 9),
                      ),
                    ],
                  ),
                  child: const Center(
                    child: Text(
                      'S',
                      style: TextStyle(
                        color: Colors.white,
                        fontSize: 39,
                        fontWeight: FontWeight.w900,
                        fontStyle: FontStyle.italic,
                      ),
                    ),
                  ),
                ),
              ),
            ),
            const Positioned(
              right: 94,
              top: 18,
              child: Icon(
                Icons.bolt_rounded,
                color: Color(0x66FFD54F),
                size: 29,
              ),
            ),
            const Positioned(
              right: 112,
              bottom: 21,
              child: Icon(
                Icons.monetization_on_rounded,
                color: Color(0xFFFFC94B),
                size: 28,
              ),
            ),
            const Positioned(
              right: 28,
              top: 15,
              child: Icon(
                Icons.wifi_rounded,
                color: Color(0x668EEA93),
                size: 27,
              ),
            ),
            const Positioned(
              left: 21,
              top: 20,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    'One Platform,',
                    style: TextStyle(
                      color: Colors.white,
                      fontSize: 21,
                      fontWeight: FontWeight.w900,
                    ),
                  ),
                  Text(
                    'Many Solutions',
                    style: TextStyle(
                      color: Color(
                        0xFF91EE96,
                      ),
                      fontSize: 22,
                      fontWeight: FontWeight.w900,
                    ),
                  ),
                  SizedBox(height: 10),
                  Text(
                    'Fast. Secure. Reliable.',
                    style: TextStyle(
                      color: Color(
                        0xFFD9F5E4,
                      ),
                      fontSize: 13,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ],
              ),
            ),
            const Positioned(
              right: 53,
              bottom: 9,
              child: Icon(
                Icons.shield_rounded,
                color: Color(0xFF9DE8B9),
                size: 31,
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget buildRecentActivity() {
    final Widget content;

    if (isLoadingRecentActivity) {
      content = Column(
        children: List<Widget>.generate(
          3,
          (int index) => Padding(
            padding: EdgeInsets.only(bottom: index == 2 ? 0 : 12),
            child: Row(
              children: <Widget>[
                Container(
                  width: 42,
                  height: 42,
                  decoration: const BoxDecoration(
                    color: ServicePayColors.surface,
                    shape: BoxShape.circle,
                  ),
                ),
                const SizedBox(width: 10),
                const Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      _DashboardLoadingBar(width: 118),
                      SizedBox(height: 7),
                      _DashboardLoadingBar(width: 82, height: 9),
                    ],
                  ),
                ),
                const SizedBox(width: 10),
                const _DashboardLoadingBar(width: 58),
              ],
            ),
          ),
        ),
      );
    } else if (recentActivityError.isNotEmpty && recentTransactions.isEmpty) {
      content = _DashboardEmptyState(
        icon: Icons.cloud_off_rounded,
        title: 'Activity unavailable',
        message: recentActivityError,
        actionLabel: 'Retry',
        actionKey: const Key('dashboard-recent-activity-retry'),
        onAction: () async {
          final SharedPreferences preferences =
              await SharedPreferences.getInstance();
          final String? token = await getSavedAuthToken(preferences);

          if (token == null || token.isEmpty) {
            if (mounted) {
              setState(() {
                recentActivityError =
                    'Your login session has expired. Please log in again.';
              });
            }
            return;
          }

          await _loadRecentTransactions(token);
        },
      );
    } else if (recentTransactions.isEmpty) {
      content = const _DashboardEmptyState(
        icon: Icons.receipt_long_rounded,
        title: 'No recent transactions',
        message: 'Your latest activity will appear here.',
      );
    } else {
      content = Column(
        children: <Widget>[
          for (int index = 0; index < recentTransactions.length; index++)
            _buildRecentTransactionRow(
              recentTransactions[index],
              isLast: index == recentTransactions.length - 1,
            ),
        ],
      );
    }

    return Container(
      padding: const EdgeInsets.fromLTRB(14, 8, 14, 14),
      decoration: BoxDecoration(
        color: CustomerDashboardPalette.section,
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: CustomerDashboardPalette.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          LayoutBuilder(
            builder: (BuildContext context, BoxConstraints constraints) {
              final double textScale =
                  MediaQuery.textScalerOf(context).scale(14) / 14;
              final bool compact =
                  constraints.maxWidth < 360 * math.max(1, textScale);
              return Row(
                children: <Widget>[
                  const Expanded(
                    child: Text(
                      'Recent Activity',
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        color: CustomerDashboardPalette.text,
                        fontSize: 19,
                        fontWeight: FontWeight.w800,
                      ),
                    ),
                  ),
                  TextButton(
                    key: const Key('dashboard-see-all-transactions'),
                    onPressed: () => openScreen(const TransactionsScreen()),
                    style: TextButton.styleFrom(
                      foregroundColor: CustomerDashboardPalette.primaryAccent,
                      padding: const EdgeInsets.symmetric(
                        horizontal: 8,
                        vertical: 8,
                      ),
                      minimumSize: const Size(48, 44),
                      textStyle: const TextStyle(
                        fontSize: 14,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        Flexible(
                          child: Text(
                            compact ? 'See All' : 'See All Transactions',
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                        const SizedBox(width: 2),
                        const Icon(Icons.chevron_right_rounded, size: 17),
                      ],
                    ),
                  ),
                ],
              );
            },
          ),
          const SizedBox(height: 6),
          content,
        ],
      ),
    );
  }

  Widget _buildRecentTransactionRow(
    Map<String, dynamic> transaction, {
    required bool isLast,
  }) {
    final String title = _recentTransactionTitle(transaction);
    final String description = _recentTransactionDescription(transaction);
    final String status = _recentTransactionStatus(transaction);
    final String? direction = _recentTransactionDirection(transaction);
    final double? amount = _recentTransactionAmount(transaction);
    final Color statusColor = status == 'SUCCESSFUL'
        ? CustomerDashboardPalette.success
        : status == 'FAILED'
            ? CustomerDashboardPalette.error
            : status == 'STATUS UNAVAILABLE'
                ? ServicePayColors.muted
                : status == 'REVERSED' || status == 'DECLINED'
                    ? CustomerDashboardPalette.error
                    : CustomerDashboardPalette.warning;
    final Color directionColor = direction == 'CREDIT'
        ? CustomerDashboardPalette.success
        : direction == 'DEBIT'
            ? CustomerDashboardPalette.error
            : ServicePayColors.muted;
    final String amountLabel = amount == null
        ? 'Amount unavailable'
        : '${direction == 'CREDIT' ? '+' : direction == 'DEBIT' ? '-' : ''}₦${amount.toStringAsFixed(2)}';

    return Padding(
      padding: EdgeInsets.only(bottom: isLast ? 0 : 12),
      child: Column(
        children: <Widget>[
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Container(
                width: 38,
                height: 38,
                alignment: Alignment.center,
                decoration: BoxDecoration(
                  color: Color.alphaBlend(
                    directionColor.withValues(alpha: .14),
                    CustomerDashboardPalette.section,
                  ),
                  borderRadius: BorderRadius.circular(12),
                ),
                child: Icon(
                  _recentTransactionIcon(title),
                  color: directionColor,
                  size: 19,
                ),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    LayoutBuilder(
                      builder: (context, constraints) {
                        final titleWidget = Text(
                          title,
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(
                            color: CustomerDashboardPalette.text,
                            fontSize: 16,
                            fontWeight: FontWeight.w700,
                            height: 1.2,
                          ),
                        );
                        final amountWidget = Text(
                          amountLabel,
                          key: const Key('recent-activity-amount-pill'),
                          style: TextStyle(
                            color: directionColor,
                            fontSize: 18,
                            fontWeight: FontWeight.w700,
                          ),
                        );
                        // Reflow instead of shrinking money or clipping large text.
                        if (constraints.maxWidth < 230 ||
                            MediaQuery.textScalerOf(context).scale(16) > 20) {
                          return Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: <Widget>[titleWidget, amountWidget],
                          );
                        }
                        return Row(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: <Widget>[
                            Expanded(child: titleWidget),
                            const SizedBox(width: 8),
                            Flexible(child: amountWidget),
                          ],
                        );
                      },
                    ),
                    const SizedBox(height: 2),
                    Text(
                      description,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        color: CustomerDashboardPalette.softText,
                        fontSize: 14,
                        fontWeight: FontWeight.w500,
                        height: 1.2,
                      ),
                    ),
                    const SizedBox(height: 3),
                    Wrap(
                      spacing: 10,
                      runSpacing: 3,
                      crossAxisAlignment: WrapCrossAlignment.center,
                      children: <Widget>[
                        Text(
                          _recentTransactionDateLabel(transaction),
                          style: const TextStyle(
                            color: CustomerDashboardPalette.softText,
                            fontSize: 14,
                            fontWeight: FontWeight.w500,
                          ),
                        ),
                        Container(
                          key: const Key('recent-activity-status-badge'),
                          padding: const EdgeInsets.symmetric(
                            horizontal: 8,
                            vertical: 2,
                          ),
                          decoration: BoxDecoration(
                            color: Color.alphaBlend(
                              statusColor.withValues(alpha: .12),
                              CustomerDashboardPalette.section,
                            ),
                            borderRadius: BorderRadius.circular(12),
                            border: Border.all(
                              color: statusColor.withValues(alpha: .55),
                            ),
                          ),
                          child: Text(
                            status,
                            style: TextStyle(
                              color: statusColor,
                              fontSize: 14,
                              fontWeight: FontWeight.w700,
                              letterSpacing: 0.3,
                            ),
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            ],
          ),
          if (!isLast)
            const Padding(
              padding: EdgeInsets.only(left: 42, top: 8),
              child: Divider(
                height: 1,
                thickness: 1,
                color: ServicePayColors.border,
              ),
            ),
        ],
      ),
    );
  }

  Widget _buildEduPayEntry() {
    return InkWell(
      borderRadius: BorderRadius.circular(22),
      onTap: () => Navigator.of(context).push(
        MaterialPageRoute(builder: (_) => const EduPayScreen()),
      ),
      child: Ink(
        padding: const EdgeInsets.all(18),
        decoration: BoxDecoration(
          color: ServicePayColors.brandSoft,
          borderRadius: BorderRadius.circular(22),
          border: Border.all(color: ServicePayColors.border),
        ),
        child: Row(
          children: [
            Container(
              width: 48,
              height: 48,
              decoration: BoxDecoration(
                color: const Color(0xff0c6b51),
                borderRadius: BorderRadius.circular(15),
              ),
              child: const Icon(Icons.school_rounded, color: Colors.white),
            ),
            const SizedBox(width: 14),
            const Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text('Servicepay EduPay',
                      style:
                          TextStyle(fontWeight: FontWeight.w700, fontSize: 16)),
                  SizedBox(height: 3),
                  Text(
                      'Save gradually. We settle the school. You complete the balance later.',
                      style: TextStyle(color: ServicePayColors.muted, fontSize: 12)),
                ],
              ),
            ),
            const Icon(Icons.chevron_right_rounded, color: ServicePayColors.accent),
          ],
        ),
      ),
    );
  }

  Widget _buildBusinessHubEntry() {
    return InkWell(
      key: const Key('customer-business-hub-entry'),
      borderRadius: BorderRadius.circular(18),
      onTap: () => Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => const BusinessHubScreen(),
        ),
      ),
      child: Ink(
        padding: const EdgeInsets.fromLTRB(14, 14, 12, 14),
        decoration: BoxDecoration(
          color: CustomerDashboardPalette.section,
          borderRadius: BorderRadius.circular(18),
          border: Border.all(color: CustomerDashboardPalette.border),
        ),
        child: const Row(
          children: [
            CustomerServiceGlyph(
              icon: Icons.hub_outlined,
              backgroundColor: CustomerDashboardPalette.paleBlue,
              iconColor: CustomerDashboardPalette.serviceCyan,
              size: 44,
              iconSize: 24,
              radius: 14,
            ),
            SizedBox(width: 13),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    'Business Hub',
                    style: TextStyle(
                      color: CustomerDashboardPalette.text,
                      fontSize: 16,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                  SizedBox(height: 3),
                  Text(
                    'Become an Agent or register your business',
                    style: TextStyle(
                      color: CustomerDashboardPalette.softText,
                      fontSize: 14,
                    ),
                  ),
                ],
              ),
            ),
            SizedBox(width: 8),
            DecoratedBox(
              decoration: BoxDecoration(
                color: CustomerDashboardPalette.paleBlue,
                shape: BoxShape.circle,
              ),
              child: Padding(
                padding: EdgeInsets.all(8),
                child: Icon(
                  Icons.arrow_forward_rounded,
                  size: 18,
                  color: CustomerDashboardPalette.primaryAccent,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(
    BuildContext context,
  ) {
    const Color dashboardBackground = CustomerDashboardPalette.canvas;
    return Scaffold(
      backgroundColor: dashboardBackground,
      body: Stack(
        children: <Widget>[
          SafeArea(
            child: RefreshIndicator(
              color: CustomerDashboardPalette.royalBlue,
              onRefresh: _refreshDashboard,
              child: Center(
                child: ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 700),
                  // Eagerly built so the announcement popup lifecycle runs
                  // once regardless of scroll position (no lazy rebuilds).
                  child: SingleChildScrollView(
                    physics: const AlwaysScrollableScrollPhysics(),
                    padding: const EdgeInsets.fromLTRB(16, 16, 16, 34),
                    child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: <Widget>[
                      buildHeader(),
                      const SizedBox(height: 14),
                      OutlinedButton.icon(
                        key: const Key('customer-magic-entry'),
                        onPressed: () => openScreen(
                          MagicHomeScreen(
                            onOpen: _openMagicService,
                            api: MagicApi(client: widget.client),
                            loadPlans: (String network) =>
                                ApiService.getDataPlans(network: network),
                            onLaunch: _openMagicLaunch,
                          ),
                          routeName: '/magic',
                        ),
                        icon: const Icon(Icons.auto_awesome_rounded),
                        label: const Text('ServicePay Magic'),
                      ),
                      const SizedBox(height: 14),
                      if (isLoading)
                        const LinearProgressIndicator(
                          color: CustomerDashboardPalette.royalBlue,
                          backgroundColor: CustomerDashboardPalette.paleBlue,
                          minHeight: 2,
                        ),
                      if (isLoading) const SizedBox(height: 10),
                      buildPremiumBalanceCard(),
                      const SizedBox(height: 14),
                      buildCustomerQuickServices(),
                      const SizedBox(height: 14),
                      // Admin announcements (and their popup lifecycle) stay in
                      // this single surface. Referral is presented separately
                      // further down so it never shifts announcement tracking.
                      if (_announcementsLoading ||
                          _announcementsError != null ||
                          announcements.isNotEmpty ||
                          _announcementResponseEmpty) ...[
                        const Text(
                          'Promotions',
                          style: TextStyle(
                            color: CustomerDashboardPalette.text,
                            fontSize: 19,
                            fontWeight: FontWeight.w700,
                          ),
                        ),
                        const SizedBox(height: 8),
                        CustomerCampaignFrame(
                          key: const Key('customer-announcement-surface'),
                          child: _announcementService != null &&
                                  announcements.isNotEmpty &&
                                  _announcementsError == null
                              ? AnnouncementSurface(
                                  announcements: announcements,
                                  service: _announcementService!,
                                  rewardProgressService: _rewardProgressService,
                                  onPopupCompleted: (item) {
                                    _sessionPopupCompletedBanners[item.id] =
                                        item;
                                  },
                                  onBannerRemoved: (item) {
                                    setState(() {
                                      _sessionHiddenBannerIds.add(item.id);
                                      _sessionPopupCompletedBanners
                                          .remove(item.id);
                                      announcements = announcements
                                          .where((value) => value.id != item.id)
                                          .toList();
                                      _announcementResponseEmpty =
                                          announcements.isEmpty;
                                    });
                                  },
                                )
                              : AnnouncementLoadPlaceholder(
                                  loading: _announcementsLoading,
                                  error: _announcementsError,
                                  onRetry: _refreshDashboard,
                                ),
                        ),
                        const SizedBox(height: 14),
                      ],
                      CustomerChampionsDashboardEntry(
                        key: _championsEntryKey,
                        refreshVersion: _championsRefreshVersion,
                      ),
                      const SizedBox(height: 12),
                      if (schoolPortalMemberships.isNotEmpty) ...[
                        const SizedBox(height: 14),
                        buildSchoolPortalCard(),
                      ],
                      CustomerTransactionInsightsSection(
                        client: _client,
                        refreshVersion: _championsRefreshVersion,
                        onOpenHistory: () =>
                            openScreen(const TransactionsScreen()),
                      ),
                      const SizedBox(height: 14),
                      KeyedSubtree(
                        key: const Key('customer-recent-activity'),
                        child: buildRecentActivity(),
                      ),
                      if (_referralPresentationPolicy != null) ...[
                        const SizedBox(height: 18),
                        CustomerCampaignFrame(
                          key: const Key('customer-referral-surface'),
                          child: AnnouncementPromotionCarousel(
                            announcements: const <ServicePayAnnouncement>[],
                            onDismiss: (_) {},
                            onAcknowledge: (_) {},
                            onAction: (_) {},
                            referralPolicy: _referralPresentationPolicy,
                            onReferralAction: () =>
                                openScreen(const ReferralScreen()),
                          ),
                        ),
                      ],
                      if (isRefreshing)
                        const Padding(
                          padding: EdgeInsets.only(top: 18),
                          child: Center(
                            child: Text(
                              'Refreshing dashboard…',
                              style: TextStyle(
                                color: ServicePayColors.muted,
                                fontSize: 14,
                                fontWeight: FontWeight.w700,
                              ),
                            ),
                          ),
                        ),
                      const SizedBox(height: 22),
                    ],
                    ),
                  ),
                ),
              ),
            ),
          ),
          if (_activeWalletAlert != null)
            Positioned(
              top: MediaQuery.paddingOf(context).top + 10,
              left: 16,
              right: 16,
              child: CustomerWalletCreditNotice(
                alert: _activeWalletAlert!,
                hideAmount: hideBalance,
                onDismiss: () => setState(() => _activeWalletAlert = null),
              ),
            ),
        ],
      ),
    );
  }
}

class _DashboardTool {
  final String label;
  final IconData icon;
  final VoidCallback onTap;
  final Key key;

  const _DashboardTool({
    required this.label,
    required this.icon,
    required this.onTap,
    required this.key,
  });
}

class _DashboardServiceStatus {
  final String service;
  final String status;
  final String detail;
  final IconData icon;

  const _DashboardServiceStatus({
    required this.service,
    required this.status,
    required this.detail,
    required this.icon,
  });
}

class _DashboardLoadingBar extends StatelessWidget {
  final double width;
  final double height;

  const _DashboardLoadingBar({
    required this.width,
    this.height = 12,
  });

  @override
  Widget build(BuildContext context) {
    return Container(
      width: width,
      height: height,
      decoration: BoxDecoration(
        color: ServicePayColors.surface,
        borderRadius: BorderRadius.circular(8),
      ),
    );
  }
}

class _DashboardEmptyState extends StatelessWidget {
  final IconData icon;
  final String title;
  final String message;
  final String? actionLabel;
  final Key? actionKey;
  final VoidCallback? onAction;

  const _DashboardEmptyState({
    required this.icon,
    required this.title,
    required this.message,
    this.actionLabel,
    this.actionKey,
    this.onAction,
  });

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.fromLTRB(14, 18, 14, 16),
      decoration: BoxDecoration(
        color: CustomerDashboardPalette.card,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(color: CustomerDashboardPalette.border),
      ),
      child: Column(
        children: <Widget>[
          Container(
            width: 42,
            height: 42,
            alignment: Alignment.center,
            decoration: const BoxDecoration(
              color: CustomerDashboardPalette.paleBlue,
              shape: BoxShape.circle,
            ),
            child: Icon(
              icon,
              color: _DashboardScreenState.primaryGreen,
              size: 21,
            ),
          ),
          const SizedBox(height: 9),
          Text(
            title,
            textAlign: TextAlign.center,
            style: const TextStyle(
              color: CustomerDashboardPalette.text,
              fontSize: 14,
              fontWeight: FontWeight.w700,
            ),
          ),
          const SizedBox(height: 4),
          Text(
            message,
            textAlign: TextAlign.center,
            style: const TextStyle(
              color: CustomerDashboardPalette.muted,
              fontSize: 14,
              height: 1.35,
              fontWeight: FontWeight.w600,
            ),
          ),
          if (actionLabel != null && onAction != null) ...<Widget>[
            const SizedBox(height: 10),
            TextButton(
              key: actionKey,
              onPressed: onAction,
              style: TextButton.styleFrom(
                foregroundColor: _DashboardScreenState.primaryGreen,
                textStyle: const TextStyle(
                  fontSize: 14,
                  fontWeight: FontWeight.w700,
                ),
              ),
              child: Text(actionLabel!),
            ),
          ],
        ],
      ),
    );
  }
}

class _DashboardService {
  final String title;
  final String subtitle;
  final IconData icon;
  final Color iconColor;
  final Color backgroundColor;
  final String keywords;
  final VoidCallback onTap;
  final bool unavailable;

  const _DashboardService({
    required this.title,
    this.subtitle = '',
    required this.icon,
    required this.iconColor,
    required this.backgroundColor,
    required this.keywords,
    required this.onTap,
    this.unavailable = false,
  });

  _DashboardService copyWith({
    String? title,
    String? subtitle,
    IconData? icon,
    Color? iconColor,
    Color? backgroundColor,
    String? keywords,
    VoidCallback? onTap,
    bool? unavailable,
  }) {
    return _DashboardService(
      title: title ?? this.title,
      subtitle: subtitle ?? this.subtitle,
      icon: icon ?? this.icon,
      iconColor: iconColor ?? this.iconColor,
      backgroundColor: backgroundColor ?? this.backgroundColor,
      keywords: keywords ?? this.keywords,
      onTap: onTap ?? this.onTap,
      unavailable: unavailable ?? this.unavailable,
    );
  }
}

/// Shared by the quick-services section and focused layout tests so the real
/// dashboard header remains a single, non-wrapping row at every width.
class CustomerServicesSectionHeader extends StatelessWidget {
  const CustomerServicesSectionHeader({
    super.key,
    required this.showAllServices,
    required this.allServicesUnavailable,
    required this.onAllServices,
  });

  final bool showAllServices;
  final bool allServicesUnavailable;
  final VoidCallback? onAllServices;

  @override
  Widget build(BuildContext context) {
    return Row(
      mainAxisAlignment: MainAxisAlignment.spaceBetween,
      crossAxisAlignment: CrossAxisAlignment.center,
      children: <Widget>[
        Flexible(
          child: Align(
            alignment: Alignment.centerLeft,
            child: const Text(
              'Services',
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                color: CustomerDashboardPalette.text,
                fontSize: 20,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
        ),
        if (showAllServices)
          Flexible(
            child: Align(
              alignment: Alignment.centerRight,
              child: TextButton(
                key: const Key('customer-all-services'),
                onPressed: allServicesUnavailable ? null : onAllServices,
                style: TextButton.styleFrom(
                  foregroundColor: CustomerDashboardPalette.text,
                  padding: const EdgeInsets.symmetric(horizontal: 6),
                  minimumSize: const Size(0, 44),
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  textStyle: const TextStyle(
                    fontSize: 15,
                    fontWeight: FontWeight.w700,
                  ),
                ),
                child: Text(
                  allServicesUnavailable
                      ? 'Services unavailable'
                      : 'All Services',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  softWrap: false,
                ),
              ),
            ),
          ),
      ],
    );
  }
}

class _WalletAction extends StatelessWidget {
  final IconData icon;
  final String label;
  final VoidCallback onTap;

  const _WalletAction({
    required this.icon,
    required this.label,
    required this.onTap,
  });

  @override
  Widget build(BuildContext context) {
    return Material(
      color: Colors.transparent,
      child: InkWell(
        borderRadius: BorderRadius.circular(16),
        onTap: onTap,
        child: SizedBox(
          height: 82,
          child: Column(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              Icon(
                icon,
                size: 27,
                color: ServicePayColors.accent,
              ),
              const SizedBox(height: 8),
              Text(
                label,
                maxLines: 1,
                textAlign: TextAlign.center,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(
                  fontSize: 12,
                  fontWeight: FontWeight.w800,
                  color: ServicePayColors.ink,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _QuickAction extends StatelessWidget {
  final IconData icon;
  final String label;
  final VoidCallback onTap;

  const _QuickAction({
    required this.icon,
    required this.label,
    required this.onTap,
  });

  @override
  Widget build(
    BuildContext context,
  ) {
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(15),
      child: Padding(
        padding: const EdgeInsets.symmetric(
          horizontal: 4,
        ),
        child: Column(
          children: <Widget>[
            Container(
              width: 45,
              height: 45,
              decoration: BoxDecoration(
                color: _DashboardScreenState.softGreen,
                borderRadius: BorderRadius.circular(
                  14,
                ),
              ),
              child: Icon(
                icon,
                color: _DashboardScreenState.primaryGreen,
                size: 24,
              ),
            ),
            const SizedBox(height: 8),
            Text(
              label,
              maxLines: 2,
              textAlign: TextAlign.center,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(
                color: Color(0xFFA0B9E3),
                fontSize: 11,
                fontWeight: FontWeight.w700,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _SectionHeader extends StatelessWidget {
  final String title;

  const _SectionHeader({
    required this.title,
  });

  @override
  Widget build(
    BuildContext context,
  ) {
    return Row(
      children: <Widget>[
        Expanded(
          child: Text(
            title,
            style: const TextStyle(
              fontSize: 19,
              color: Color(0xFFA0B7E3),
              fontWeight: FontWeight.w900,
            ),
          ),
        ),
        const Text(
          'View All',
          style: TextStyle(
            color: _DashboardScreenState.primaryGreen,
            fontWeight: FontWeight.w800,
          ),
        ),
        const SizedBox(width: 4),
        const Icon(
          Icons.chevron_right_rounded,
          color: _DashboardScreenState.primaryGreen,
        ),
      ],
    );
  }
}

class _PopularServiceCard extends StatelessWidget {
  final _DashboardService service;

  const _PopularServiceCard({
    required this.service,
  });

  @override
  Widget build(
    BuildContext context,
  ) {
    return Material(
      color: ServicePayColors.surface,
      borderRadius: BorderRadius.circular(20),
      child: InkWell(
        onTap: service.onTap,
        borderRadius: BorderRadius.circular(20),
        child: Container(
          padding: const EdgeInsets.symmetric(
            horizontal: 8,
            vertical: 9,
          ),
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(
              20,
            ),
            border: Border.all(
              color: ServicePayColors.border,
            ),
            boxShadow: const <BoxShadow>[
              BoxShadow(
                color: Color(
                  0x0D101828,
                ),
                blurRadius: 13,
                offset: Offset(0, 5),
              ),
            ],
          ),
          child: Column(
            mainAxisAlignment: MainAxisAlignment.center,
            children: <Widget>[
              Container(
                width: 44,
                height: 44,
                decoration: BoxDecoration(
                  color: service.backgroundColor,
                  borderRadius: BorderRadius.circular(
                    15,
                  ),
                ),
                child: Icon(
                  service.icon,
                  color: service.iconColor,
                  size: 27,
                ),
              ),
              const SizedBox(height: 7),
              Text(
                service.title,
                maxLines: 2,
                textAlign: TextAlign.center,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(
                  color: Color(
                    0xFF1D2939,
                  ),
                  fontSize: 11,
                  height: 1.15,
                  fontWeight: FontWeight.w700,
                ),
              ),
              if (service.unavailable)
                const Text(
                  'Temporarily unavailable',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    color: Color(0xFFF9BA8B),
                    fontSize: 7.5,
                    fontWeight: FontWeight.w800,
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

// ===== SERVICEPAY ALL SERVICES SCREEN =====
class _ServicePayAllServicesScreen extends StatefulWidget {
  final List<_DashboardService> services;
  final WidgetBuilder? businessHubBuilder;

  const _ServicePayAllServicesScreen({
    required this.services,
    this.businessHubBuilder,
  });

  @override
  State<_ServicePayAllServicesScreen> createState() =>
      _ServicePayAllServicesScreenState();
}

class _ServicePayAllServicesScreenState
    extends State<_ServicePayAllServicesScreen> {
  final TextEditingController _controller = TextEditingController();
  String query = '';
  bool get _showBusinessHub =>
      widget.businessHubBuilder != null &&
      (query.trim().isEmpty ||
          'business hub agent merchant register business'
              .contains(query.trim().toLowerCase()));

  static const Color _green = CustomerDashboardPalette.royalBlue;
  static const Color _softGreen = CustomerDashboardPalette.paleBlue;

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  String _categoryFor(String title) {
    if (title == 'Partner API') {
      return 'Business Services';
    }

    final t = title.toLowerCase();

    if (t.contains('airtime') ||
        t.contains('data') ||
        t.contains('electricity') ||
        t.contains('cable') ||
        t.contains('exam')) {
      return 'Bills & Utilities';
    }

    if (t.contains('nin') || t.contains('verification') || t.contains('kyc')) {
      return 'Identity & Verification';
    }

    if (t.contains('delivery') ||
        t.contains('rider') ||
        t.contains('logistic')) {
      return 'Delivery & Logistics';
    }

    if (t.contains('empower') ||
        t.contains('grant') ||
        t.contains('donation')) {
      return 'Empowerment & Grants';
    }

    if (t.contains('business') || t.contains('merchant')) {
      return 'Business Services';
    }

    if (t.contains('wallet') ||
        t.contains('withdraw') ||
        t.contains('transfer') ||
        t.contains('cash') ||
        t.contains('ajo') ||
        t.contains('group')) {
      return 'Wallet Services';
    }

    if (t.contains('flight') || t.contains('travel') || t.contains('hotel')) {
      return 'Travel';
    }

    return 'Other Services';
  }

  IconData _categoryIcon(String category) {
    switch (category) {
      case 'Bills & Utilities':
        return Icons.receipt_long_rounded;
      case 'Identity & Verification':
        return Icons.verified_user_rounded;
      case 'Delivery & Logistics':
        return Icons.local_shipping_rounded;
      case 'Empowerment & Grants':
        return Icons.volunteer_activism_rounded;
      case 'Business Services':
        return Icons.business_center_rounded;
      case 'Wallet Services':
        return Icons.account_balance_wallet_rounded;
      case 'Travel':
        return Icons.flight_takeoff_rounded;
      default:
        return Icons.apps_rounded;
    }
  }

  List<_DashboardService> get _filtered {
    final q = query.trim().toLowerCase();

    if (q.isEmpty) {
      return widget.services;
    }

    return widget.services
        .where((service) => service.title.toLowerCase().contains(q))
        .toList();
  }

  Map<String, List<_DashboardService>> get _groups {
    final result = <String, List<_DashboardService>>{};

    for (final service in _filtered) {
      final category = _categoryFor(service.title);
      result.putIfAbsent(category, () => <_DashboardService>[]);
      result[category]!.add(service);
    }

    const order = <String>[
      'Bills & Utilities',
      'Wallet Services',
      'Identity & Verification',
      'Delivery & Logistics',
      'Business Services',
      'Empowerment & Grants',
      'Travel',
      'Other Services',
    ];

    final sorted = <String, List<_DashboardService>>{};

    for (final category in order) {
      final items = result[category];
      if (items != null && items.isNotEmpty) {
        sorted[category] = items;
      }
    }

    return sorted;
  }

  @override
  Widget build(BuildContext context) {
    final groups = _groups;

    return Scaffold(
      backgroundColor: CustomerDashboardPalette.canvas,
      appBar: AppBar(
        elevation: 0,
        backgroundColor: CustomerDashboardPalette.card,
        foregroundColor: CustomerDashboardPalette.text,
        iconTheme: const IconThemeData(color: CustomerDashboardPalette.text),
        centerTitle: false,
        title: const Text(
          'All Services',
          style: TextStyle(
            color: CustomerDashboardPalette.text,
            fontSize: 20,
            fontWeight: FontWeight.w700,
          ),
        ),
      ),
      body: SafeArea(
        child: Column(
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(18, 12, 18, 8),
              child: TextField(
                controller: _controller,
                style: const TextStyle(color: CustomerDashboardPalette.text),
                onChanged: (value) {
                  setState(() => query = value);
                },
                decoration: InputDecoration(
                  hintText: 'Search ServicePay services',
                  hintStyle:
                      const TextStyle(color: CustomerDashboardPalette.muted),
                  prefixIcon: const Icon(Icons.search_rounded, color: _green),
                  suffixIcon: query.isEmpty
                      ? null
                      : IconButton(
                          icon: const Icon(Icons.close_rounded, color: _green),
                          onPressed: () {
                            _controller.clear();
                            setState(() => query = '');
                          },
                        ),
                  filled: true,
                  fillColor: CustomerDashboardPalette.card,
                  contentPadding: const EdgeInsets.symmetric(
                    horizontal: 16,
                    vertical: 15,
                  ),
                  enabledBorder: OutlineInputBorder(
                    borderRadius: BorderRadius.circular(16),
                    borderSide: const BorderSide(
                      color: CustomerDashboardPalette.border,
                    ),
                  ),
                  focusedBorder: OutlineInputBorder(
                    borderRadius: BorderRadius.circular(16),
                    borderSide: const BorderSide(
                      color: _green,
                      width: 1.4,
                    ),
                  ),
                ),
              ),
            ),
            Expanded(
              child: groups.isEmpty && !_showBusinessHub
                  ? const Center(
                      child: Text(
                        'No service found',
                        style: TextStyle(
                          fontSize: 15,
                          fontWeight: FontWeight.w700,
                          color: CustomerDashboardPalette.muted,
                        ),
                      ),
                    )
                  : ListView(
                      padding: const EdgeInsets.fromLTRB(18, 12, 18, 30),
                      children: [
                        if (_showBusinessHub) ...[
                          widget.businessHubBuilder!(context),
                          const SizedBox(height: 20),
                        ],
                        for (final entry in groups.entries) ...[
                          _buildSection(
                            entry.key,
                            entry.value,
                          ),
                          const SizedBox(height: 24),
                        ],
                      ],
                    ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildSection(
    String title,
    List<_DashboardService> services,
  ) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            Container(
              width: 36,
              height: 36,
              decoration: BoxDecoration(
                color: _softGreen,
                borderRadius: BorderRadius.circular(11),
              ),
              child: Icon(
                _categoryIcon(title),
                size: 20,
                color: _green,
              ),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Text(
                title,
                style: const TextStyle(
                  fontSize: 16,
                  fontWeight: FontWeight.w700,
                  color: CustomerDashboardPalette.text,
                ),
              ),
            ),
          ],
        ),
        const SizedBox(height: 16),
        GridView.builder(
          physics: const NeverScrollableScrollPhysics(),
          shrinkWrap: true,
          itemCount: services.length,
          gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
            crossAxisCount: 4,
            mainAxisExtent: 104 +
                math.max(0, MediaQuery.textScalerOf(context).scale(14) - 14) *
                    3,
            crossAxisSpacing: 8,
            mainAxisSpacing: 12,
          ),
          itemBuilder: (context, index) {
            final service = services[index];

            return Material(
              color: CustomerDashboardPalette.card,
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(14),
                side: const BorderSide(color: CustomerDashboardPalette.border),
              ),
              clipBehavior: Clip.antiAlias,
              child: InkWell(
                borderRadius: BorderRadius.circular(14),
                onTap: service.onTap,
                child: Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 2,
                    vertical: 4,
                  ),
                  child: Column(
                    children: [
                      Container(
                        width: 48,
                        height: 48,
                        decoration: BoxDecoration(
                          color: _softGreen,
                          borderRadius: BorderRadius.circular(15),
                        ),
                        child: Center(
                          child: Icon(
                            service.icon,
                            size: 24,
                            color: _green,
                          ),
                        ),
                      ),
                      const SizedBox(height: 7),
                      Expanded(
                        child: Column(
                          mainAxisAlignment: MainAxisAlignment.center,
                          children: <Widget>[
                            Text(
                              service.title,
                              maxLines: 2,
                              overflow: TextOverflow.ellipsis,
                              textAlign: TextAlign.center,
                              style: const TextStyle(
                                fontSize: 10.8,
                                height: 1.15,
                                fontWeight: FontWeight.w700,
                                color: CustomerDashboardPalette.text,
                              ),
                            ),
                            if (service.unavailable)
                              const Text(
                                'Temporarily unavailable',
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  color: CustomerDashboardPalette.warning,
                                  fontSize: 7.5,
                                  fontWeight: FontWeight.w700,
                                ),
                              ),
                          ],
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            );
          },
        ),
      ],
    );
  }
}

// Partner API customer dashboard deployment trigger
