import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../data/pricebook_repository.dart';

/// Auto-disposed so prices are fetched fresh each time, and one account never
/// sees another's. Only OWNER/DISPATCHER screens may watch it.
final pricebookProvider = FutureProvider.autoDispose<List<PricebookItem>>((
  ref,
) {
  return ref.watch(pricebookRepositoryProvider).listItems();
});
