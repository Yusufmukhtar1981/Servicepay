import 'package:flutter/material.dart';

import 'properties_api.dart';
import 'property_agent_dashboard_screen.dart';
import 'property_details_screen.dart';
import 'property_theme.dart';

class ServicePayPropertiesScreen extends StatefulWidget {
  const ServicePayPropertiesScreen({super.key, this.api});

  final PropertiesApi? api;

  @override
  State<ServicePayPropertiesScreen> createState() =>
      _ServicePayPropertiesScreenState();
}

class _ServicePayPropertiesScreenState
    extends State<ServicePayPropertiesScreen> {
  static const Color _forestDark = PropertyColors.forestDark;
  static const Color _forestMid = PropertyColors.forestMid;
  static const Color _emerald = PropertyColors.emerald;
  static const Color _surface = PropertyColors.surface;
  static const Color _ink = PropertyColors.ink;
  static const Color _muted = PropertyColors.muted;

  static const List<MapEntry<String, String>> _categories =
      <MapEntry<String, String>>[
    MapEntry('ALL', 'All'),
    MapEntry('RENT_HOUSE', 'Rent a House'),
    MapEntry('BUY_HOUSE', 'Buy a House'),
    MapEntry('BUY_LAND', 'Buy Land'),
    MapEntry('COMMERCIAL', 'Commercial Properties'),
    MapEntry('SHORT_LET', 'Short-let Apartments'),
  ];

  late final PropertiesApi _api;
  final TextEditingController _searchCtrl = TextEditingController();
  final TextEditingController _stateCtrl = TextEditingController();
  final TextEditingController _cityCtrl = TextEditingController();
  final TextEditingController _lgaCtrl = TextEditingController();
  final TextEditingController _hoodCtrl = TextEditingController();
  final TextEditingController _minPriceCtrl = TextEditingController();
  final TextEditingController _maxPriceCtrl = TextEditingController();

  String _category = 'ALL';
  String _bedrooms = 'ALL';
  String _bathrooms = 'ALL';
  String _furnishing = 'ALL';
  String _sortBy = 'featured';
  bool _favoritesOnly = false;
  int _page = 1;
  int _pages = 1;
  int _total = 0;

  bool _loading = true;
  String? _error;
  List<Map<String, dynamic>> _items = <Map<String, dynamic>>[];

  @override
  void initState() {
    super.initState();
    _api = widget.api ?? PropertiesApi();
    _loadProperties();
  }

  @override
  void dispose() {
    _searchCtrl.dispose();
    _stateCtrl.dispose();
    _cityCtrl.dispose();
    _lgaCtrl.dispose();
    _hoodCtrl.dispose();
    _minPriceCtrl.dispose();
    _maxPriceCtrl.dispose();
    super.dispose();
  }

  Future<void> _loadProperties({int? page}) async {
    final int targetPage = page ?? _page;
    setState(() {
      _loading = true;
      _error = null;
      _page = targetPage;
    });
    try {
      if (_favoritesOnly) {
        final List<Map<String, dynamic>> favs = await _api.listFavorites();
        if (!mounted) return;
        setState(() {
          _items = favs;
          _total = favs.length;
          _pages = 1;
          _loading = false;
        });
        return;
      }

      final Map<String, dynamic> data = await _api.searchProperties(<String, String>{
        'page': '$targetPage',
        'limit': '20',
        'sortBy': _sortBy,
        if (_category != 'ALL') 'category': _category,
        if (_searchCtrl.text.trim().isNotEmpty) 'search': _searchCtrl.text.trim(),
        if (_stateCtrl.text.trim().isNotEmpty) 'state': _stateCtrl.text.trim(),
        if (_cityCtrl.text.trim().isNotEmpty) 'city': _cityCtrl.text.trim(),
        if (_lgaCtrl.text.trim().isNotEmpty) 'lga': _lgaCtrl.text.trim(),
        if (_hoodCtrl.text.trim().isNotEmpty) 'neighborhood': _hoodCtrl.text.trim(),
        if (_minPriceCtrl.text.trim().isNotEmpty) 'minPrice': _minPriceCtrl.text.trim(),
        if (_maxPriceCtrl.text.trim().isNotEmpty) 'maxPrice': _maxPriceCtrl.text.trim(),
        if (_bedrooms != 'ALL') 'bedrooms': _bedrooms,
        if (_bathrooms != 'ALL') 'bathrooms': _bathrooms,
        if (_furnishing != 'ALL') 'furnishingStatus': _furnishing,
      });

      if (!mounted) return;
      final List<Map<String, dynamic>> list = (data['items'] is List)
          ? (data['items'] as List)
              .whereType<Map>()
              .map((m) => Map<String, dynamic>.from(m))
              .toList()
          : <Map<String, dynamic>>[];

      setState(() {
        _items = list;
        _total = (data['total'] as int?) ?? list.length;
        _pages = ((data['pages'] as int?) ?? 1).clamp(1, 99999);
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.toString();
        _loading = false;
      });
    }
  }

  Future<void> _openFilterSheet() async {
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: PropertyColors.card,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(20)),
      ),
      builder: (BuildContext ctx) {
        return Theme(
          data: PropertyTheme.data(ctx),
          child: StatefulBuilder(
            builder: (BuildContext ctx, StateSetter setSheet) {
              return SafeArea(
                top: false,
                child: Padding(
                  padding: EdgeInsets.only(
                    left: 16,
                    right: 16,
                    top: 16,
                    bottom: MediaQuery.of(ctx).viewInsets.bottom + 20,
                  ),
                  child: SingleChildScrollView(
                    keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Row(
                          mainAxisAlignment: MainAxisAlignment.spaceBetween,
                          children: [
                            const Text(
                              'Filter Properties',
                              style: TextStyle(
                                fontSize: 18,
                                fontWeight: FontWeight.w800,
                                color: _ink,
                              ),
                            ),
                            TextButton(
                              onPressed: () {
                                _stateCtrl.clear();
                                _cityCtrl.clear();
                                _lgaCtrl.clear();
                                _hoodCtrl.clear();
                                _minPriceCtrl.clear();
                                _maxPriceCtrl.clear();
                                setSheet(() {
                                  _bedrooms = 'ALL';
                                  _bathrooms = 'ALL';
                                  _furnishing = 'ALL';
                                  _sortBy = 'featured';
                                });
                              },
                              child: const Text('Reset'),
                            ),
                          ],
                        ),
                        const SizedBox(height: 10),
                        Row(
                          children: [
                            Expanded(
                              child: TextField(
                                controller: _stateCtrl,
                                scrollPadding: const EdgeInsets.only(bottom: 120),
                                style: const TextStyle(color: _ink),
                                decoration: const InputDecoration(
                                  labelText: 'State (e.g., Lagos, Kano, Abuja)',
                                ),
                              ),
                            ),
                            const SizedBox(width: 8),
                            Expanded(
                              child: TextField(
                                controller: _cityCtrl,
                                scrollPadding: const EdgeInsets.only(bottom: 120),
                                style: const TextStyle(color: _ink),
                                decoration: const InputDecoration(
                                  labelText: 'City',
                                ),
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 10),
                        Row(
                          children: [
                            Expanded(
                              child: TextField(
                                controller: _lgaCtrl,
                                scrollPadding: const EdgeInsets.only(bottom: 120),
                                style: const TextStyle(color: _ink),
                                decoration: const InputDecoration(
                                  labelText: 'LGA',
                                ),
                              ),
                            ),
                            const SizedBox(width: 8),
                            Expanded(
                              child: TextField(
                                controller: _hoodCtrl,
                                scrollPadding: const EdgeInsets.only(bottom: 120),
                                style: const TextStyle(color: _ink),
                                decoration: const InputDecoration(
                                  labelText: 'Neighborhood',
                                ),
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 10),
                        Row(
                          children: [
                            Expanded(
                              child: TextField(
                                controller: _minPriceCtrl,
                                keyboardType: TextInputType.number,
                                scrollPadding: const EdgeInsets.only(bottom: 120),
                                style: const TextStyle(color: _ink),
                                decoration: const InputDecoration(
                                  labelText: 'Min Price (₦)',
                                ),
                              ),
                            ),
                            const SizedBox(width: 8),
                            Expanded(
                              child: TextField(
                                controller: _maxPriceCtrl,
                                keyboardType: TextInputType.number,
                                scrollPadding: const EdgeInsets.only(bottom: 120),
                                style: const TextStyle(color: _ink),
                                decoration: const InputDecoration(
                                  labelText: 'Max Price (₦)',
                                ),
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 10),
                        Row(
                          children: [
                            Expanded(
                              child: DropdownButtonFormField<String>(
                                value: _bedrooms,
                                dropdownColor: PropertyColors.card,
                                style: const TextStyle(color: _ink, fontSize: 14),
                                decoration: const InputDecoration(
                                  labelText: 'Min Bedrooms',
                                ),
                                items: const [
                                  DropdownMenuItem(value: 'ALL', child: Text('Any')),
                                  DropdownMenuItem(value: '1', child: Text('1+')),
                                  DropdownMenuItem(value: '2', child: Text('2+')),
                                  DropdownMenuItem(value: '3', child: Text('3+')),
                                  DropdownMenuItem(value: '4', child: Text('4+')),
                                  DropdownMenuItem(value: '5', child: Text('5+')),
                                ],
                                onChanged: (v) => setSheet(() => _bedrooms = v ?? 'ALL'),
                              ),
                            ),
                            const SizedBox(width: 8),
                            Expanded(
                              child: DropdownButtonFormField<String>(
                                value: _bathrooms,
                                dropdownColor: PropertyColors.card,
                                style: const TextStyle(color: _ink, fontSize: 14),
                                decoration: const InputDecoration(
                                  labelText: 'Min Bathrooms',
                                ),
                                items: const [
                                  DropdownMenuItem(value: 'ALL', child: Text('Any')),
                                  DropdownMenuItem(value: '1', child: Text('1+')),
                                  DropdownMenuItem(value: '2', child: Text('2+')),
                                  DropdownMenuItem(value: '3', child: Text('3+')),
                                  DropdownMenuItem(value: '4', child: Text('4+')),
                                ],
                                onChanged: (v) => setSheet(() => _bathrooms = v ?? 'ALL'),
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 10),
                        Row(
                          children: [
                            Expanded(
                              child: DropdownButtonFormField<String>(
                                value: _furnishing,
                                dropdownColor: PropertyColors.card,
                                style: const TextStyle(color: _ink, fontSize: 14),
                                decoration: const InputDecoration(
                                  labelText: 'Furnishing',
                                ),
                                items: const [
                                  DropdownMenuItem(value: 'ALL', child: Text('Any')),
                                  DropdownMenuItem(value: 'FURNISHED', child: Text('Furnished')),
                                  DropdownMenuItem(value: 'SEMI_FURNISHED', child: Text('Semi-Furnished')),
                                  DropdownMenuItem(value: 'UNFURNISHED', child: Text('Unfurnished')),
                                ],
                                onChanged: (v) => setSheet(() => _furnishing = v ?? 'ALL'),
                              ),
                            ),
                            const SizedBox(width: 8),
                            Expanded(
                              child: DropdownButtonFormField<String>(
                                value: _sortBy,
                                dropdownColor: PropertyColors.card,
                                style: const TextStyle(color: _ink, fontSize: 14),
                                decoration: const InputDecoration(
                                  labelText: 'Sort By',
                                ),
                                items: const [
                                  DropdownMenuItem(value: 'featured', child: Text('Featured First')),
                                  DropdownMenuItem(value: 'newest', child: Text('Newest')),
                                  DropdownMenuItem(value: 'price_asc', child: Text('Lowest Price')),
                                  DropdownMenuItem(value: 'price_desc', child: Text('Highest Price')),
                                  DropdownMenuItem(value: 'most_viewed', child: Text('Most Viewed')),
                                ],
                                onChanged: (v) => setSheet(() => _sortBy = v ?? 'featured'),
                              ),
                            ),
                          ],
                        ),
                        const SizedBox(height: 16),
                        FilledButton(
                          style: FilledButton.styleFrom(
                            backgroundColor: _forestMid,
                            foregroundColor: Colors.white,
                            padding: const EdgeInsets.symmetric(vertical: 14),
                          ),
                          onPressed: () {
                            Navigator.of(ctx).pop();
                            setState(() => _favoritesOnly = false);
                            _loadProperties(page: 1);
                          },
                          child: const Text('Apply Filters'),
                        ),
                      ],
                    ),
                  ),
                ),
              );
            },
          ),
        );
      },
    );
  }

  Future<void> _toggleFav(Map<String, dynamic> prop) async {
    try {
      final bool next = await _api.toggleFavorite(prop['id'].toString());
      if (!mounted) return;
      setState(() => prop['isFavorite'] = next);
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          PropertyTheme.snackBar(e.toString(), error: true),
        );
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final double width = MediaQuery.of(context).size.width;
    final int crossAxisCount = width >= 1100 ? 3 : (width >= 700 ? 2 : 1);

    return Theme(
      data: PropertyTheme.data(context),
      child: Scaffold(
        backgroundColor: _surface,
        appBar: AppBar(
          backgroundColor: _forestDark,
          foregroundColor: Colors.white,
          title: const Text('ServicePay Properties'),
          actions: [
            IconButton(
              key: const Key('properties_favorites_toggle'),
              tooltip: 'Saved Favorites',
              icon: Icon(
                _favoritesOnly ? Icons.favorite_rounded : Icons.favorite_border_rounded,
                color: _favoritesOnly ? Colors.redAccent.shade100 : Colors.white,
              ),
              onPressed: () {
                setState(() => _favoritesOnly = !_favoritesOnly);
                _loadProperties(page: 1);
              },
            ),
            TextButton.icon(
              key: const Key('properties_agent_portal_btn'),
              style: TextButton.styleFrom(foregroundColor: Colors.white),
              onPressed: () => Navigator.of(context).push(
                MaterialPageRoute<void>(
                  builder: (_) => PropertyAgentDashboardScreen(api: _api),
                ),
              ),
              icon: const Icon(Icons.add_business_outlined, color: Colors.white, size: 18),
              label: const Text(
                'List Property',
                style: TextStyle(color: Colors.white, fontWeight: FontWeight.w700),
              ),
            ),
          ],
        ),
        body: Column(
          children: [
            Container(
              color: _forestDark,
              padding: const EdgeInsets.fromLTRB(16, 4, 16, 14),
              child: Column(
                children: [
                  Row(
                    children: [
                      Expanded(
                        child: TextField(
                          controller: _searchCtrl,
                          style: const TextStyle(color: _ink, fontSize: 14.5),
                          cursorColor: _forestDark,
                          onSubmitted: (_) {
                            setState(() => _favoritesOnly = false);
                            _loadProperties(page: 1);
                          },
                          decoration: InputDecoration(
                            hintText: 'Search Lagos, Kano, Abuja, 3 bedroom, land...',
                            hintStyle: const TextStyle(color: PropertyColors.hint),
                            filled: true,
                            fillColor: Colors.white,
                            prefixIcon: const Icon(Icons.search_rounded, color: _muted),
                            contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 12),
                            border: OutlineInputBorder(
                              borderRadius: BorderRadius.circular(12),
                              borderSide: BorderSide.none,
                            ),
                            enabledBorder: OutlineInputBorder(
                              borderRadius: BorderRadius.circular(12),
                              borderSide: BorderSide.none,
                            ),
                            focusedBorder: OutlineInputBorder(
                              borderRadius: BorderRadius.circular(12),
                              borderSide: const BorderSide(color: PropertyColors.emeraldBright, width: 1.8),
                            ),
                          ),
                        ),
                      ),
                      const SizedBox(width: 8),
                      FilledButton.icon(
                        key: const Key('properties_filter_btn'),
                        style: FilledButton.styleFrom(
                          backgroundColor: PropertyColors.emeraldBright,
                          foregroundColor: Colors.white,
                          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 14),
                        ),
                        onPressed: _openFilterSheet,
                        icon: const Icon(Icons.tune_rounded, size: 18),
                        label: const Text('Filters'),
                      ),
                    ],
                  ),
                  const SizedBox(height: 10),
                  SizedBox(
                    height: 36,
                    child: ListView.separated(
                      scrollDirection: Axis.horizontal,
                      itemCount: _categories.length,
                      separatorBuilder: (_, __) => const SizedBox(width: 8),
                      itemBuilder: (_, int i) {
                        final MapEntry<String, String> c = _categories[i];
                        final bool active = !_favoritesOnly && _category == c.key;
                        return ChoiceChip(
                          key: Key('properties_cat_${c.key}'),
                          label: Text(
                            c.value,
                            style: TextStyle(
                              fontSize: 12,
                              fontWeight: FontWeight.w700,
                              color: active ? _forestDark : Colors.white,
                            ),
                          ),
                          selected: active,
                          showCheckmark: false,
                          selectedColor: Colors.white,
                          backgroundColor: _forestMid,
                          side: BorderSide(
                            color: active ? Colors.white : const Color(0xFF2D8E6E),
                          ),
                          onSelected: (_) {
                            setState(() {
                              _favoritesOnly = false;
                              _category = c.key;
                            });
                            _loadProperties(page: 1);
                          },
                        );
                      },
                    ),
                  ),
                ],
              ),
            ),
            Expanded(
              child: _loading
                  ? const Center(child: CircularProgressIndicator())
                  : _error != null
                      ? Center(
                          child: Padding(
                            padding: const EdgeInsets.all(24),
                            child: Column(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Text(
                                  _error!,
                                  textAlign: TextAlign.center,
                                  style: const TextStyle(color: _ink, fontSize: 14),
                                ),
                                const SizedBox(height: 12),
                                FilledButton(
                                  onPressed: () => _loadProperties(),
                                  child: const Text('Retry'),
                                ),
                              ],
                            ),
                          ),
                        )
                      : _items.isEmpty
                          ? Center(
                              child: Padding(
                                padding: const EdgeInsets.all(32),
                                child: Column(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    const Icon(Icons.home_work_outlined,
                                        size: 56, color: _muted),
                                    const SizedBox(height: 10),
                                    Text(
                                      _favoritesOnly
                                          ? 'No saved properties yet.'
                                          : 'No approved properties match your filters yet.',
                                      style: const TextStyle(
                                        fontSize: 15,
                                        fontWeight: FontWeight.w700,
                                        color: _ink,
                                      ),
                                    ),
                                    const SizedBox(height: 6),
                                    const Text(
                                      'Try adjusting your filters or list your own property via the Agent Portal.',
                                      textAlign: TextAlign.center,
                                      style: TextStyle(color: _muted, fontSize: 13),
                                    ),
                                  ],
                                ),
                              ),
                            )
                          : RefreshIndicator(
                              onRefresh: () => _loadProperties(page: 1),
                              child: ListView(
                                padding: const EdgeInsets.all(16),
                                children: [
                                  Padding(
                                    padding: const EdgeInsets.only(bottom: 12),
                                    child: Text(
                                      _favoritesOnly
                                          ? 'Saved Favorites ($_total)'
                                          : '$_total Available Properties',
                                      style: const TextStyle(
                                        fontWeight: FontWeight.w800,
                                        color: _ink,
                                      ),
                                    ),
                                  ),
                                  GridView.builder(
                                    shrinkWrap: true,
                                    physics: const NeverScrollableScrollPhysics(),
                                    gridDelegate:
                                        SliverGridDelegateWithFixedCrossAxisCount(
                                      crossAxisCount: crossAxisCount,
                                      crossAxisSpacing: 14,
                                      mainAxisSpacing: 14,
                                      mainAxisExtent: 348,
                                    ),
                                    itemCount: _items.length,
                                    itemBuilder: (_, int index) =>
                                        _buildPropertyCard(_items[index]),
                                  ),
                                  if (!_favoritesOnly && _pages > 1)
                                    Padding(
                                      padding: const EdgeInsets.only(top: 16),
                                      child: Row(
                                        mainAxisAlignment: MainAxisAlignment.center,
                                        children: [
                                          OutlinedButton(
                                            onPressed: _page > 1
                                                ? () => _loadProperties(page: _page - 1)
                                                : null,
                                            child: const Text('Previous'),
                                          ),
                                          Padding(
                                            padding: const EdgeInsets.symmetric(horizontal: 14),
                                            child: Text(
                                              'Page $_page of $_pages',
                                              style: const TextStyle(
                                                color: _ink,
                                                fontWeight: FontWeight.w700,
                                              ),
                                            ),
                                          ),
                                          OutlinedButton(
                                            onPressed: _page < _pages
                                                ? () => _loadProperties(page: _page + 1)
                                                : null,
                                            child: const Text('Next'),
                                          ),
                                        ],
                                      ),
                                    ),
                                ],
                              ),
                            ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildPropertyCard(Map<String, dynamic> p) {
    final List<dynamic> imgs = (p['images'] is List) ? p['images'] as List : const [];
    final String firstImg = imgs.isNotEmpty
        ? (imgs.first is Map ? (imgs.first['url']?.toString() ?? '') : imgs.first.toString())
        : '';
    final Map<String, dynamic>? agent =
        p['agent'] is Map ? Map<String, dynamic>.from(p['agent'] as Map) : null;
    final bool verified = agent?['verificationBadge'] == true;
    final bool isFav = p['isFavorite'] == true;
    final int beds = (p['bedrooms'] as num?)?.toInt() ?? 0;
    final int baths = (p['bathrooms'] as num?)?.toInt() ?? 0;

    return Card(
      color: PropertyColors.card,
      clipBehavior: Clip.antiAlias,
      elevation: 1,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(14),
        side: const BorderSide(color: PropertyColors.borderSubtle),
      ),
      child: InkWell(
        onTap: () => Navigator.of(context).push(
          MaterialPageRoute<void>(
            builder: (_) => PropertyDetailsScreen(
              propertyId: p['id'].toString(),
              initialData: p,
              api: _api,
            ),
          ),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            SizedBox(
              height: 155,
              child: Stack(
                fit: StackFit.expand,
                children: [
                  if (firstImg.isNotEmpty)
                    Image.network(
                      firstImg,
                      fit: BoxFit.cover,
                      errorBuilder: (_, __, ___) => _imagePlaceholder(),
                    )
                  else
                    _imagePlaceholder(),
                  Positioned(
                    top: 8,
                    left: 8,
                    child: Wrap(
                      spacing: 6,
                      runSpacing: 4,
                      children: [
                        Container(
                          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                          decoration: BoxDecoration(
                            color: _forestDark.withValues(alpha: 0.88),
                            borderRadius: BorderRadius.circular(8),
                          ),
                          child: Text(
                            propertyCategoryLabel(p['category']?.toString()),
                            style: const TextStyle(
                              color: Colors.white,
                              fontSize: 11,
                              fontWeight: FontWeight.w700,
                            ),
                          ),
                        ),
                        if (p['isFeatured'] == true)
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                            decoration: BoxDecoration(
                              color: PropertyColors.warningSolid,
                              borderRadius: BorderRadius.circular(8),
                            ),
                            child: const Text(
                              'Featured',
                              style: TextStyle(
                                color: Colors.white,
                                fontSize: 11,
                                fontWeight: FontWeight.w800,
                              ),
                            ),
                          ),
                        if ((p['agent'] is Map && (p['agent'] as Map)['isPremiumAgent'] == true) ||
                            p['isPremiumAgentListing'] == true)
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                            decoration: BoxDecoration(
                              color: PropertyColors.emerald,
                              borderRadius: BorderRadius.circular(8),
                            ),
                            child: const Text(
                              'Premium Agent',
                              style: TextStyle(
                                color: PropertyColors.forestDark,
                                fontSize: 11,
                                fontWeight: FontWeight.w800,
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                  Positioned(
                    top: 6,
                    right: 6,
                    child: Material(
                      color: Colors.white.withValues(alpha: 0.9),
                      shape: const CircleBorder(),
                      child: IconButton(
                        visualDensity: VisualDensity.compact,
                        icon: Icon(
                          isFav ? Icons.favorite_rounded : Icons.favorite_border_rounded,
                          size: 18,
                          color: isFav ? Colors.red.shade600 : _ink,
                        ),
                        onPressed: () => _toggleFav(p),
                      ),
                    ),
                  ),
                ],
              ),
            ),
            Expanded(
              child: Padding(
                padding: const EdgeInsets.all(12),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '${formatPropertyNgn((p['price'] as num?) ?? 0)} ${propertyPaymentTermsLabel(p['paymentTerms']?.toString())}',
                      style: const TextStyle(
                        fontSize: 16,
                        fontWeight: FontWeight.w900,
                        color: _forestMid,
                      ),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      p['title']?.toString() ?? '',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(
                        fontSize: 14,
                        fontWeight: FontWeight.w800,
                        color: _ink,
                      ),
                    ),
                    const SizedBox(height: 3),
                    Text(
                      [p['neighborhood'], p['city'], p['state']]
                          .where((e) => e != null && e.toString().trim().isNotEmpty)
                          .join(', '),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: const TextStyle(fontSize: 12, color: _muted),
                    ),
                    const SizedBox(height: 8),
                    Row(
                      children: [
                        if (beds > 0) ...[
                          const Icon(Icons.bed_outlined, size: 14, color: _muted),
                          const SizedBox(width: 3),
                          Text('$beds', style: const TextStyle(fontSize: 12, color: _muted)),
                          const SizedBox(width: 10),
                        ],
                        if (baths > 0) ...[
                          const Icon(Icons.bathtub_outlined, size: 14, color: _muted),
                          const SizedBox(width: 3),
                          Text('$baths', style: const TextStyle(fontSize: 12, color: _muted)),
                          const SizedBox(width: 10),
                        ],
                        if (verified)
                          const Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Icon(Icons.verified_rounded, size: 14, color: _emerald),
                              SizedBox(width: 3),
                              Text(
                                'Verified Agent',
                                style: TextStyle(
                                  fontSize: 11,
                                  fontWeight: FontWeight.w700,
                                  color: _emerald,
                                ),
                              ),
                            ],
                          ),
                      ],
                    ),
                    const Spacer(),
                    Row(
                      mainAxisAlignment: MainAxisAlignment.spaceBetween,
                      children: [
                        Text(
                          formatPropertyDate(p['createdAt']?.toString()),
                          style: const TextStyle(fontSize: 11, color: _muted),
                        ),
                        Text(
                          'View Details →',
                          style: TextStyle(
                            fontSize: 12,
                            fontWeight: FontWeight.w800,
                            color: _forestMid,
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _imagePlaceholder() => Container(
        color: const Color(0xFFE2E8F0),
        child: const Center(
          child: Icon(Icons.home_work_outlined, size: 44, color: _muted),
        ),
      );
}
