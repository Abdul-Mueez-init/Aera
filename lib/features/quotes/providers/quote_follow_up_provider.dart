import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../data/quote_follow_up_repository.dart';

/// autoDispose: the queue is re-read every time the screen is opened.
final quoteFollowUpProvider =
    AsyncNotifierProvider.autoDispose<QuoteFollowUpNotifier, FollowUpQueue>(
      QuoteFollowUpNotifier.new,
    );

class QuoteFollowUpNotifier extends AutoDisposeAsyncNotifier<FollowUpQueue> {
  bool _disposed = false;

  @override
  Future<FollowUpQueue> build() {
    _disposed = false;
    ref.onDispose(() => _disposed = true);
    return ref.watch(quoteFollowUpRepositoryProvider).getQueue();
  }

  /// Appends the next page to one bucket only. Errors reach the caller and
  /// leave the rows already on screen untouched.
  Future<void> loadMore(FollowUpKind kind) async {
    final before = state.valueOrNull?.bucket(kind);
    if (before == null || !before.hasMore) return;

    final response = await ref
        .read(quoteFollowUpRepositoryProvider)
        .getQueue(page: before.page + 1);

    // Drop the result if the screen closed or this bucket was reloaded.
    if (_disposed) return;
    final latest = state.valueOrNull;
    if (latest == null || !identical(latest.bucket(kind), before)) return;

    final next = response.bucket(kind);
    final seen = before.items.map((row) => row.quoteId).toSet();
    state = AsyncData(
      latest.withBucket(
        kind,
        FollowUpBucket(
          items: [
            ...before.items,
            ...next.items.where((row) => !seen.contains(row.quoteId)),
          ],
          page: next.page,
          pageCount: next.pageCount,
          count: next.count,
          totals: next.totals,
        ),
      ),
    );
  }
}
