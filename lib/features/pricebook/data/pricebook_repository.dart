import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../../core/network/api_client.dart';

final pricebookRepositoryProvider = Provider<PricebookRepository>((ref) {
  final client = ref.watch(apiClientProvider);
  return PricebookRepository(client);
});

/// $1,000,000.00, the same ceiling the server enforces for one item.
const int maxPriceMinor = 100000000;

/// Turns typed dollars-and-cents into whole cents, or null when the text is
/// not a price. Integer arithmetic only, so no cent is ever lost to rounding.
///
/// Commas are accepted only as thousands separators ("1,250.00"): "12,50"
/// is rejected rather than read as 1250.
int? parsePriceToMinor(String input) {
  final match = RegExp(
    r'^(\d*|[1-9]\d{0,2}(?:,\d{3})+)(?:\.(\d{0,2}))?$',
  ).firstMatch(input.trim());
  if (match == null) return null;
  final whole = match.group(1)!.replaceAll(',', '');
  final cents = match.group(2) ?? '';
  if (whole.isEmpty && cents.isEmpty) return null;
  if (whole.length > 7) return null;
  final minor =
      int.parse(whole.isEmpty ? '0' : whole) * 100 +
      int.parse(cents.padRight(2, '0'));
  return minor <= maxPriceMinor ? minor : null;
}

/// Whole cents as "225.00".
String formatMinorAmount(int minor) =>
    '${minor ~/ 100}.${(minor % 100).toString().padLeft(2, '0')}';

/// Whole cents as "USD 225.00", the way the invoice screens show money.
String formatPrice(int minor, String currency) =>
    '$currency ${formatMinorAmount(minor)}';

class PricebookItem {
  const PricebookItem({
    required this.id,
    required this.name,
    required this.unitPriceMinor,
    required this.currency,
    this.description,
    this.category,
    this.isActive = true,
    this.sortOrder = 0,
  });

  final String id;
  final String name;
  final String? description;
  final int unitPriceMinor;
  final String currency;
  final String? category;
  final bool isActive;
  final int sortOrder;

  /// Throws [FormatException] on a price that is not a plain digit string:
  /// showing a wrong price is worse than showing an error.
  factory PricebookItem.fromJson(Map<String, dynamic> json) {
    final price = json['unitPriceMinor'];
    if (price is! String || !RegExp(r'^\d{1,15}$').hasMatch(price)) {
      throw const FormatException('Unreadable pricebook price');
    }
    return PricebookItem(
      id: json['id'] as String,
      name: json['name'] as String,
      description: json['description'] as String?,
      unitPriceMinor: int.parse(price),
      currency: json['currency'] as String,
      category: json['category'] as String?,
      isActive: json['isActive'] as bool? ?? true,
      sortOrder: json['sortOrder'] as int? ?? 0,
    );
  }
}

class PricebookRepository {
  PricebookRepository(this._client);

  final ApiClient _client;

  static const int _pageSize = 100;

  /// Every item, in the server's order (active first).
  Future<List<PricebookItem>> listItems() async {
    final items = <PricebookItem>[];
    var page = 1;
    int pageCount;
    do {
      final res =
          await _client.get(
                '/api/v1/pricebook',
                queryParameters: {'page': '$page', 'pageSize': '$_pageSize'},
              )
              as Map<String, dynamic>;
      items.addAll(
        (res['items'] as List<dynamic>).map(
          (item) => PricebookItem.fromJson(item as Map<String, dynamic>),
        ),
      );
      pageCount = (res['meta'] as Map<String, dynamic>)['pageCount'] as int;
      page++;
    } while (page <= pageCount);
    return items;
  }

  /// OWNER only. The server places a new item last.
  Future<void> createItem({
    required String name,
    required int unitPriceMinor,
    String? description,
    String? category,
  }) async {
    await _client.post(
      '/api/v1/pricebook',
      body: {
        'name': name,
        'unitPriceMinor': '$unitPriceMinor',
        'description': ?description,
        'category': ?category,
      },
    );
  }

  /// OWNER only. A null [description] or [category] clears it.
  Future<void> updateItem(
    String id, {
    required String name,
    required int unitPriceMinor,
    required String? description,
    required String? category,
  }) async {
    await _client.patch(
      '/api/v1/pricebook/$id',
      body: {
        'name': name,
        'unitPriceMinor': '$unitPriceMinor',
        'description': description,
        'category': category,
      },
    );
  }

  /// OWNER only.
  Future<void> setActive(String id, bool isActive) async {
    await _client.patch('/api/v1/pricebook/$id', body: {'isActive': isActive});
  }
}
