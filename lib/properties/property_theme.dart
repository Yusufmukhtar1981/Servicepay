import 'package:flutter/material.dart';

/// High-contrast visual tokens and theme for the ServicePay Property Marketplace.
///
/// The Customer app shell uses a dark forest-green theme, whereas Property
/// Marketplace screens use crisp light cards paired with dark-green headers.
/// Wrapping Property screens, dialogs, and bottom sheets in [PropertyTheme.data]
/// prevents dark-theme text/surface inheritance from producing dark-on-dark or
/// white-on-white controls.
abstract final class PropertyColors {
  static const Color forestDark = Color(0xFF0B3D24);
  static const Color forestMid = Color(0xFF14532D);
  static const Color emerald = Color(0xFF15803D);
  static const Color emeraldBright = Color(0xFF16A34A);

  static const Color surface = Color(0xFFF4F7F5);
  static const Color card = Color(0xFFFFFFFF);
  static const Color border = Color(0xFFCBD5E1);
  static const Color borderSubtle = Color(0xFFE2E8F0);

  /// High-contrast primary ink on light surfaces (> 15:1 on white).
  static const Color ink = Color(0xFF0F172A);

  /// High-contrast secondary ink on light surfaces (> 7:1 on white).
  static const Color muted = Color(0xFF475569);

  /// Readable hint text on white inputs (> 4.5:1 on white).
  static const Color hint = Color(0xFF64748B);

  /// Bright primary ink on dark-green surfaces.
  static const Color onDark = Color(0xFFFFFFFF);

  /// Bright secondary ink on dark-green surfaces.
  static const Color onDarkMuted = Color(0xFFD1FAE5);

  static const Color danger = Color(0xFFB91C1C);
  static const Color dangerSoft = Color(0xFFFEF2F2);
  static const Color dangerBorder = Color(0xFFFCA5A5);

  static const Color successText = Color(0xFF065F46);
  static const Color successSoft = Color(0xFFECFDF5);
  static const Color successBorder = Color(0xFFA7F3D0);

  static const Color warningText = Color(0xFF92400E);
  static const Color warningSoft = Color(0xFFFFFBEB);
  static const Color warningBorder = Color(0xFFFDE68A);
  static const Color warningSolid = Color(0xFFB45309);

  static const Color infoText = Color(0xFF1E40AF);
  static const Color infoSoft = Color(0xFFEFF6FF);
  static const Color infoBorder = Color(0xFFBFDBFE);
}

abstract final class PropertyTheme {
  static ThemeData data(BuildContext context) {
    final ColorScheme scheme = ColorScheme.fromSeed(
      seedColor: PropertyColors.forestMid,
      brightness: Brightness.light,
    ).copyWith(
      primary: PropertyColors.forestMid,
      onPrimary: Colors.white,
      primaryContainer: PropertyColors.successSoft,
      onPrimaryContainer: PropertyColors.forestDark,
      secondary: PropertyColors.emerald,
      onSecondary: Colors.white,
      surface: PropertyColors.card,
      onSurface: PropertyColors.ink,
      surfaceContainerLowest: PropertyColors.card,
      surfaceContainerLow: PropertyColors.surface,
      surfaceContainer: PropertyColors.surface,
      surfaceContainerHigh: const Color(0xFFE8EFEA),
      surfaceContainerHighest: const Color(0xFFDCE7E0),
      onSurfaceVariant: PropertyColors.muted,
      outline: PropertyColors.border,
      outlineVariant: PropertyColors.borderSubtle,
      error: PropertyColors.danger,
      onError: Colors.white,
    );

    final OutlineInputBorder enabledBorder = OutlineInputBorder(
      borderRadius: BorderRadius.circular(12),
      borderSide: const BorderSide(color: PropertyColors.border, width: 1.2),
    );
    final OutlineInputBorder focusedBorder = OutlineInputBorder(
      borderRadius: BorderRadius.circular(12),
      borderSide: const BorderSide(color: PropertyColors.forestDark, width: 2.0),
    );
    final OutlineInputBorder errorBorder = OutlineInputBorder(
      borderRadius: BorderRadius.circular(12),
      borderSide: const BorderSide(color: PropertyColors.danger, width: 1.4),
    );

    return ThemeData(
      useMaterial3: true,
      brightness: Brightness.light,
      colorScheme: scheme,
      scaffoldBackgroundColor: PropertyColors.surface,
      canvasColor: PropertyColors.card,
      dividerColor: PropertyColors.borderSubtle,
      disabledColor: const Color(0xFF94A3B8),
      textSelectionTheme: const TextSelectionThemeData(
        cursorColor: PropertyColors.forestDark,
        selectionColor: Color(0x4416A34A),
        selectionHandleColor: PropertyColors.forestDark,
      ),
      appBarTheme: const AppBarTheme(
        backgroundColor: PropertyColors.forestDark,
        foregroundColor: Colors.white,
        surfaceTintColor: Colors.transparent,
        elevation: 0,
        titleTextStyle: TextStyle(
          color: Colors.white,
          fontSize: 18,
          fontWeight: FontWeight.w800,
        ),
        iconTheme: IconThemeData(color: Colors.white, size: 22),
      ),
      textTheme: const TextTheme(
        headlineSmall: TextStyle(
          color: PropertyColors.ink,
          fontSize: 22,
          fontWeight: FontWeight.w800,
          height: 1.2,
        ),
        titleLarge: TextStyle(
          color: PropertyColors.ink,
          fontSize: 19,
          fontWeight: FontWeight.w800,
        ),
        titleMedium: TextStyle(
          color: PropertyColors.ink,
          fontSize: 16,
          fontWeight: FontWeight.w700,
        ),
        bodyLarge: TextStyle(
          color: PropertyColors.ink,
          fontSize: 15,
          fontWeight: FontWeight.w500,
          height: 1.45,
        ),
        bodyMedium: TextStyle(
          color: PropertyColors.ink,
          fontSize: 14,
          height: 1.45,
        ),
        bodySmall: TextStyle(
          color: PropertyColors.muted,
          fontSize: 12.5,
          height: 1.4,
        ),
        labelLarge: TextStyle(
          color: PropertyColors.ink,
          fontSize: 14,
          fontWeight: FontWeight.w700,
        ),
        labelMedium: TextStyle(
          color: PropertyColors.muted,
          fontSize: 12.5,
          fontWeight: FontWeight.w600,
        ),
      ),
      cardTheme: CardThemeData(
        color: PropertyColors.card,
        surfaceTintColor: Colors.transparent,
        elevation: 1,
        margin: EdgeInsets.zero,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(14),
          side: const BorderSide(color: PropertyColors.borderSubtle),
        ),
        shadowColor: const Color(0x140F172A),
      ),
      inputDecorationTheme: InputDecorationTheme(
        filled: true,
        fillColor: PropertyColors.card,
        contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 14),
        border: enabledBorder,
        enabledBorder: enabledBorder,
        focusedBorder: focusedBorder,
        errorBorder: errorBorder,
        focusedErrorBorder: errorBorder.copyWith(
          borderSide: const BorderSide(color: PropertyColors.danger, width: 2.0),
        ),
        labelStyle: const TextStyle(
          color: PropertyColors.muted,
          fontSize: 14,
          fontWeight: FontWeight.w600,
        ),
        floatingLabelStyle: const TextStyle(
          color: PropertyColors.forestDark,
          fontSize: 14,
          fontWeight: FontWeight.w700,
        ),
        hintStyle: const TextStyle(
          color: PropertyColors.hint,
          fontSize: 14,
        ),
        helperStyle: const TextStyle(
          color: PropertyColors.muted,
          fontSize: 12,
        ),
        prefixIconColor: PropertyColors.muted,
        suffixIconColor: PropertyColors.muted,
        errorStyle: const TextStyle(
          color: PropertyColors.danger,
          fontSize: 12,
          fontWeight: FontWeight.w600,
        ),
      ),
      filledButtonTheme: FilledButtonThemeData(
        style: FilledButton.styleFrom(
          minimumSize: const Size(64, 44),
          padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
          backgroundColor: PropertyColors.forestMid,
          foregroundColor: Colors.white,
          disabledBackgroundColor: const Color(0xFFE2E8F0),
          disabledForegroundColor: const Color(0xFF64748B),
          textStyle: const TextStyle(fontSize: 14, fontWeight: FontWeight.w700),
        ),
      ),
      outlinedButtonTheme: OutlinedButtonThemeData(
        style: OutlinedButton.styleFrom(
          minimumSize: const Size(56, 42),
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
          foregroundColor: PropertyColors.forestDark,
          side: const BorderSide(color: PropertyColors.forestMid, width: 1.2),
          disabledForegroundColor: const Color(0xFF94A3B8),
          textStyle: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w700),
        ),
      ),
      textButtonTheme: TextButtonThemeData(
        style: TextButton.styleFrom(
          minimumSize: const Size(48, 40),
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
          foregroundColor: PropertyColors.forestDark,
          disabledForegroundColor: const Color(0xFF94A3B8),
          textStyle: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w700),
        ),
      ),
      segmentedButtonTheme: SegmentedButtonThemeData(
        style: ButtonStyle(
          backgroundColor: WidgetStateProperty.resolveWith((Set<WidgetState> states) {
            if (states.contains(WidgetState.selected)) {
              return PropertyColors.forestMid;
            }
            return PropertyColors.card;
          }),
          foregroundColor: WidgetStateProperty.resolveWith((Set<WidgetState> states) {
            if (states.contains(WidgetState.selected)) {
              return Colors.white;
            }
            return PropertyColors.ink;
          }),
          side: const WidgetStatePropertyAll<BorderSide>(
            BorderSide(color: PropertyColors.border),
          ),
          textStyle: const WidgetStatePropertyAll<TextStyle>(
            TextStyle(fontSize: 13.5, fontWeight: FontWeight.w700),
          ),
        ),
      ),
      chipTheme: ChipThemeData(
        backgroundColor: PropertyColors.surface,
        selectedColor: PropertyColors.forestMid,
        checkmarkColor: Colors.white,
        side: const BorderSide(color: PropertyColors.borderSubtle),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10)),
        labelStyle: const TextStyle(
          color: PropertyColors.ink,
          fontSize: 12.5,
          fontWeight: FontWeight.w700,
        ),
        secondaryLabelStyle: const TextStyle(
          color: Colors.white,
          fontSize: 12.5,
          fontWeight: FontWeight.w700,
        ),
      ),
      dialogTheme: DialogThemeData(
        backgroundColor: PropertyColors.card,
        surfaceTintColor: Colors.transparent,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(18)),
        titleTextStyle: const TextStyle(
          color: PropertyColors.ink,
          fontSize: 18,
          fontWeight: FontWeight.w800,
        ),
        contentTextStyle: const TextStyle(
          color: PropertyColors.ink,
          fontSize: 14,
          height: 1.45,
        ),
      ),
      bottomSheetTheme: const BottomSheetThemeData(
        backgroundColor: PropertyColors.card,
        modalBackgroundColor: PropertyColors.card,
        surfaceTintColor: Colors.transparent,
        dragHandleColor: PropertyColors.border,
      ),
      dropdownMenuTheme: const DropdownMenuThemeData(
        menuStyle: MenuStyle(
          backgroundColor: WidgetStatePropertyAll<Color>(PropertyColors.card),
          surfaceTintColor: WidgetStatePropertyAll<Color>(Colors.transparent),
        ),
      ),
      listTileTheme: const ListTileThemeData(
        textColor: PropertyColors.ink,
        iconColor: PropertyColors.forestMid,
      ),
      iconTheme: const IconThemeData(color: PropertyColors.muted),
      progressIndicatorTheme: const ProgressIndicatorThemeData(
        color: PropertyColors.forestMid,
      ),
      tabBarTheme: const TabBarThemeData(
        labelColor: Colors.white,
        unselectedLabelColor: PropertyColors.onDarkMuted,
        indicatorColor: Colors.white,
        labelStyle: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w800),
        unselectedLabelStyle: TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600),
      ),
    );
  }

  /// High-contrast status badge widget for listing/KYC/report statuses.
  static Widget statusBadge(String status) {
    final String upper = status.trim().toUpperCase();
    final Color bg;
    final Color fg;
    final Color border;

    if (upper == 'AVAILABLE' ||
        upper == 'APPROVED' ||
        upper == 'VERIFIED' ||
        upper == 'ACTIVE' ||
        upper == 'RESOLVED') {
      bg = PropertyColors.successSoft;
      fg = PropertyColors.successText;
      border = PropertyColors.successBorder;
    } else if (upper.contains('PENDING') || upper == 'OPEN') {
      bg = PropertyColors.warningSoft;
      fg = PropertyColors.warningText;
      border = PropertyColors.warningBorder;
    } else if (upper == 'REJECTED' || upper == 'SUSPENDED') {
      bg = PropertyColors.dangerSoft;
      fg = PropertyColors.danger;
      border = PropertyColors.dangerBorder;
    } else if (upper == 'RENTED' || upper == 'SOLD') {
      bg = PropertyColors.infoSoft;
      fg = PropertyColors.infoText;
      border = PropertyColors.infoBorder;
    } else {
      bg = const Color(0xFFF1F5F9);
      fg = PropertyColors.ink;
      border = PropertyColors.border;
    }

    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
      decoration: BoxDecoration(
        color: bg,
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: border),
      ),
      child: Text(
        status.replaceAll('_', ' '),
        style: TextStyle(
          color: fg,
          fontSize: 11.5,
          fontWeight: FontWeight.w800,
        ),
      ),
    );
  }

  static SnackBar snackBar(String message, {bool error = false}) {
    return SnackBar(
      backgroundColor: error ? PropertyColors.danger : PropertyColors.forestMid,
      content: Text(
        message,
        style: const TextStyle(
          color: Colors.white,
          fontSize: 13.5,
          fontWeight: FontWeight.w600,
        ),
      ),
    );
  }
}
