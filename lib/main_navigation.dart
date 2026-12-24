import 'dart:async';
import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'dashboard_screen.dart';
import 'widgets/customer_dashboard_visibility.dart';
import 'keke_driver_screen.dart';
import 'profile_screen.dart';
import 'transactions_screen.dart';
import 'wallet_screen.dart';
import 'servicepay_theme.dart';
import 'edupay/edupay_screen.dart';
import 'widgets/customer_dashboard_visuals.dart';
import 'widgets/transaction_pin_setup_prompt.dart';

class MainNavigation extends StatefulWidget {
  const MainNavigation({super.key, this.electricityScreenBuilder});
  final Widget Function()? electricityScreenBuilder;

  @override
  State<MainNavigation> createState() => _MainNavigationState();
}

class _MainNavigationState extends State<MainNavigation> {
  static const Color primaryGreen = Color(0xFF087A45);

  int currentIndex = 0;
  final Set<int> _visitedPages = {0};

  bool isLoadingRole = false;

  String userRole = 'CUSTOMER';

  List<Widget> pages = <Widget>[];

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) unawaited(TransactionPinSetupPrompt.maybeShow(context));
    });

    // Show customer dashboard immediately.
    // Role loading can continue in the background.
    pages = _buildPages('CUSTOMER');

    _loadUserRole();
  }

  Future<void> _loadUserRole() async {
    try {
      final SharedPreferences preferences =
          await SharedPreferences.getInstance();

      String role = preferences.getString('user_role') ??
          preferences.getString('role') ??
          'CUSTOMER';

      role = role.trim().toUpperCase();

      if (role.isEmpty) {
        role = 'CUSTOMER';
      }

      if (!mounted) {
        return;
      }

      ServicePayThemeSelection.selectForRole(role);
      setState(() {
        userRole = role;

        pages = _buildPages(role);

        currentIndex = 0;

        isLoadingRole = false;
      });
    } catch (_) {
      if (!mounted) {
        return;
      }

      setState(() {
        userRole = 'CUSTOMER';

        pages = _buildPages('CUSTOMER');

        currentIndex = 0;

        isLoadingRole = false;
      });
    }
  }

  List<Widget> _buildPages(String role) {
    /*
     * =====================================================
     * DELIVERY RIDER
     * =====================================================
     *
     * Delivery riders use ServicePay Keke Driver
     * as their main/home screen.
     */
    if (role == 'DELIVERY_RIDER') {
      return const <Widget>[
        KekeDriverScreen(),
        TransactionsScreen(),
        WalletScreen(),
        ProfileScreen(),
      ];
    }

    if (role == 'CUSTOMER') {
      return <Widget>[
        DashboardScreen(
            electricityScreenBuilder: widget.electricityScreenBuilder),
        TransactionsScreen(isActive: currentIndex == 1),
        const WalletScreen(),
        const ProfileScreen(),
      ];
    }

    /*
     * =====================================================
     * NORMAL SERVICEPAY USERS
     * =====================================================
     *
     * CUSTOMER
     * AGENT / AGGREGATOR
     * STATE_MANAGER
     * ZONAL_MANAGER
     * etc.
     */
    return <Widget>[
      DashboardScreen(
          electricityScreenBuilder: widget.electricityScreenBuilder),
      const TransactionsScreen(),
      const WalletScreen(),
      const ProfileScreen(),
      const EduPayScreen(),
    ];
  }

  String get firstNavigationLabel {
    if (userRole == 'DELIVERY_RIDER') {
      return 'Keke';
    }

    return 'Home';
  }

  IconData get firstNavigationIcon {
    if (userRole == 'DELIVERY_RIDER') {
      return Icons.electric_rickshaw_outlined;
    }

    return Icons.home_outlined;
  }

  IconData get firstNavigationActiveIcon {
    if (userRole == 'DELIVERY_RIDER') {
      return Icons.electric_rickshaw_rounded;
    }

    return Icons.home_rounded;
  }

  @override
  Widget build(BuildContext context) {
    if (isLoadingRole) {
      return Scaffold(
        backgroundColor: userRole == 'CUSTOMER'
            ? CustomerDashboardPalette.canvas
            : const Color(0xFFF7F9FB),
        body: Center(
          child: CircularProgressIndicator(
            color: userRole == 'CUSTOMER'
                ? ServicePayColors.accent
                : primaryGreen,
          ),
        ),
      );
    }

    return Scaffold(
      backgroundColor: userRole == 'CUSTOMER'
          ? CustomerDashboardPalette.canvas
          : null,
      extendBody: false,
      body: IndexedStack(index: currentIndex, children: [
        for (int i = 0; i < pages.length; i++)
          CustomerDashboardVisibility(
            visible: currentIndex == i,
            child: _visitedPages.contains(i) ? pages[i] : const SizedBox.shrink(),
          ),
      ]),
      bottomNavigationBar: SafeArea(
        top: false,
        minimum: const EdgeInsets.fromLTRB(10, 0, 10, 8),
        child: Container(
          height: userRole == 'DELIVERY_RIDER'
              ? 78
              : userRole == 'CUSTOMER'
                  // Customer nav sizes to its content so larger system text
                  // grows the bar instead of clipping labels.
                  ? null
                  : 82,
          constraints: userRole == 'CUSTOMER'
              ? const BoxConstraints(minHeight: 72)
              : null,
          padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 6),
          decoration: BoxDecoration(
            color: userRole == 'CUSTOMER'
                ? CustomerDashboardPalette.nav
                : Colors.white,
            borderRadius: BorderRadius.circular(userRole == 'CUSTOMER' ? 20 : 22),
            border: Border.all(
              color: userRole == 'CUSTOMER'
                  ? CustomerDashboardPalette.border
                  : const Color(0xFFB9CEC1),
            ),
            boxShadow: userRole == 'CUSTOMER'
                ? const <BoxShadow>[
                    BoxShadow(
                      color: Color(0x66020C0A),
                      blurRadius: 20,
                      offset: Offset(0, 8),
                    ),
                  ]
                : const <BoxShadow>[
                    BoxShadow(
                      color: Color(0x24101828),
                      blurRadius: 24,
                      offset: Offset(0, 10),
                    ),
                  ],
          ),
          child: userRole == 'CUSTOMER'
              ? IntrinsicHeight(child: Row(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: userRole == 'DELIVERY_RIDER'
                ? _riderNavigationItems()
                : _customerNavigationItems(),
          ))
              : Row(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: userRole == 'DELIVERY_RIDER'
                ? _riderNavigationItems()
                : _customerNavigationItems(),
          ),
        ),
      ),
    );
  }

  List<Widget> _riderNavigationItems() {
    return <Widget>[
      buildNavigationItem(
        index: 0,
        icon: firstNavigationIcon,
        activeIcon: firstNavigationActiveIcon,
        label: firstNavigationLabel,
      ),
      buildNavigationItem(
        index: 1,
        icon: Icons.receipt_long_outlined,
        activeIcon: Icons.receipt_long_rounded,
        label: 'Transactions',
      ),
      buildNavigationItem(
        index: 2,
        icon: Icons.account_balance_wallet_outlined,
        activeIcon: Icons.account_balance_wallet_rounded,
        label: 'Wallet',
      ),
      buildNavigationItem(
        index: 3,
        icon: Icons.person_outline_rounded,
        activeIcon: Icons.person_rounded,
        label: 'Profile',
      ),
    ];
  }

  List<Widget> _customerNavigationItems() {
    if (userRole == 'CUSTOMER') {
      return <Widget>[
        buildNavigationItem(
          index: 0,
          icon: Icons.home_outlined,
          activeIcon: Icons.home_rounded,
          label: 'Home',
        ),
        buildNavigationItem(
          index: 1,
          icon: Icons.receipt_long_outlined,
          activeIcon: Icons.receipt_long_rounded,
          label: 'History',
        ),
        buildNavigationItem(
          index: 2,
          icon: Icons.account_balance_wallet_outlined,
          activeIcon: Icons.account_balance_wallet_rounded,
          label: 'Wallet',
        ),
        buildNavigationItem(
          index: 3,
          icon: Icons.person_outline_rounded,
          activeIcon: Icons.person_rounded,
          label: 'Profile',
        ),
      ];
    }

    return <Widget>[
      buildNavigationItem(
        index: 0,
        icon: Icons.home_outlined,
        activeIcon: Icons.home_rounded,
        label: 'Home',
      ),
      buildNavigationItem(
        index: 1,
        icon: Icons.receipt_long_outlined,
        activeIcon: Icons.receipt_long_rounded,
        label: 'Transactions',
      ),
      buildNavigationItem(
        index: 2,
        icon: Icons.account_balance_wallet_outlined,
        activeIcon: Icons.account_balance_wallet_rounded,
        label: 'Wallet',
      ),
      buildNavigationItem(
        index: 3,
        icon: Icons.person_outline_rounded,
        activeIcon: Icons.person_rounded,
        label: 'Profile',
      ),
      buildNavigationItem(
        index: 4,
        icon: Icons.school_outlined,
        activeIcon: Icons.school_rounded,
        label: 'EduPay',
      ),
    ];
  }

  Widget buildNavigationItem({
    required int index,
    required IconData icon,
    required IconData activeIcon,
    required String label,
  }) {
    final bool selected = currentIndex == index;
    final Duration transitionDuration = MediaQuery.disableAnimationsOf(context)
        ? Duration.zero
        : const Duration(milliseconds: 220);
    final bool customerNavigation = userRole == 'CUSTOMER';
    final Color activeColor =
        customerNavigation ? CustomerDashboardPalette.serviceCyan : primaryGreen;
    final Color selectedSurface = customerNavigation
        ? CustomerDashboardPalette.paleBlue
        : const Color(0xFFE8F5EC);

    return Expanded(
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 2),
        child: Material(
          color: Colors.transparent,
          child: InkWell(
            onTap: () {
              setState(() {
                currentIndex = index;
                pages = _buildPages(userRole);
                _visitedPages.add(index);
              });
            },
            borderRadius: BorderRadius.circular(18),
            child: AnimatedContainer(
              duration: transitionDuration,
              curve: Curves.easeOut,
              padding: const EdgeInsets.symmetric(horizontal: 2, vertical: 5),
              decoration: BoxDecoration(
                color: selected ? selectedSurface : Colors.transparent,
                borderRadius: BorderRadius.circular(18),
              ),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                mainAxisAlignment: MainAxisAlignment.center,
                children: <Widget>[
                  AnimatedContainer(
                    duration: transitionDuration,
                    width: selected ? 31 : 27,
                    height: selected ? 31 : 27,
                    decoration: BoxDecoration(
                      color: selected ? activeColor : Colors.transparent,
                      shape: BoxShape.circle,
                    ),
                    alignment: Alignment.center,
                    child: Icon(
                      selected ? activeIcon : icon,
                      color: selected
                          ? customerNavigation
                              ? const Color(0xFF06271D)
                              : Colors.white
                          : customerNavigation
                              ? CustomerDashboardPalette.text
                               : const Color(0xFF4B6257),
                      size: selected ? 19 : 21,
                    ),
                  ),
                  const SizedBox(height: 3),
                  SizedBox(
                    width: double.infinity,
                    child: Text(
                      label,
                      key: customerNavigation
                          ? Key('customer-navigation-label-$index')
                          : null,
                      maxLines: customerNavigation ? null : 1,
                      textAlign: TextAlign.center,
                      overflow: customerNavigation
                          ? TextOverflow.visible
                          : TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: customerNavigation
                            ? 14
                            : (label == 'Transactions' ? 9 : 10),
                        height: customerNavigation ? 1.15 : 1,
                        fontWeight: customerNavigation
                            ? (selected ? FontWeight.w700 : FontWeight.w600)
                            : (selected ? FontWeight.w800 : FontWeight.w600),
                        color: selected
                            ? activeColor
                            : customerNavigation
                                ? CustomerDashboardPalette.text
                                 : const Color(0xFF4B6257),
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
