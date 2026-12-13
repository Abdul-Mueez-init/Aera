import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../../core/network/api_client.dart';
import '../../auth/providers/auth_provider.dart';
import 'job_outbox.dart';
import 'outbox_store.dart';

final outboxStoreProvider = Provider<OutboxStore>((ref) => SecureOutboxStore());

/// The signed-in person's outbox. Its saved queue is keyed by user + company,
/// so a different account on the same phone gets its own (empty) queue and
/// never replays someone else's writes. While signed out the outbox is
/// disabled: it holds nothing and refuses new writes.
///
/// Task 1.13b1 only adds this provider; nothing calls it yet (see 1.13b2).
final jobOutboxProvider = StateNotifierProvider<JobOutbox, OutboxState>((ref) {
  final user = ref.watch(currentUserProvider);
  final company = ref.watch(currentCompanyProvider);
  final client = ref.watch(apiClientProvider);
  final store = ref.watch(outboxStoreProvider);
  final userId = user?.id;
  final companyId = company?.id;

  return JobOutbox(
    store: store,
    scope: userId != null && companyId != null
        ? '${userId}_$companyId'
        : 'signed-out',
    enabled: userId != null && companyId != null,
    send: (item) {
      // Covered job-execution writes are all POSTs; refuse anything else
      // rather than silently send it with the wrong verb.
      if (item.method != 'POST') {
        throw UnsupportedError('Outbox only replays POST writes');
      }
      return client.post(
        item.path,
        body: item.body,
        headers: {'Idempotency-Key': item.key},
      );
    },
  );
});
