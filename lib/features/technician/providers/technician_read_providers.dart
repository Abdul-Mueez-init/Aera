import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../auth/providers/auth_provider.dart';
import '../../jobs/data/jobs_repository.dart';
import '../cache/cached_read.dart';
import '../cache/read_cache_store.dart';
import '../cache/technician_read_cache.dart';

/// Task 1.13c-2a — the technician screens' reads, through the on-device cache.
///
/// Office screens keep their own providers in `jobs_provider.dart`; those
/// never read from or write to this cache.

final readCacheStoreProvider = Provider<ReadCacheStore>(
  (ref) => SecureReadCacheStore(),
);

/// The signed-in account's cache, or null while signed out. Scoped by user +
/// company (like the outbox), so another account on the same phone never
/// reads these entries.
final technicianReadCacheProvider = Provider<TechnicianReadCache?>((ref) {
  // Ids only: a refreshed profile for the same account must not rebuild the
  // cache and refetch every screen.
  final userId = ref.watch(currentUserProvider.select((user) => user?.id));
  final companyId = ref.watch(
    currentCompanyProvider.select((company) => company?.id),
  );
  if (userId == null || companyId == null) return null;
  return TechnicianReadCache(
    store: ref.watch(readCacheStoreProvider),
    scope: '${userId}_$companyId',
  );
});

/// [readThrough] when there is a signed-in account, a plain fetch otherwise.
Future<CachedRead<T>> readTechnicianData<T>(
  TechnicianReadCache? cache, {
  required CacheKey key,
  required Future<Object?> Function() fetch,
  required T Function(Object? raw) parse,
}) async {
  if (cache == null) return CachedRead<T>.live(parse(await fetch()));
  return readThrough<T>(cache: cache, key: key, fetch: fetch, parse: parse);
}

// All auto-disposed: a saved copy must not stay in memory after the screen is
// closed, so that coming back tries the server again.

final technicianJobProvider = FutureProvider.autoDispose
    .family<CachedRead<Job>, String>((ref, jobId) {
      final repo = ref.watch(jobsRepositoryProvider);
      return readTechnicianData(
        ref.watch(technicianReadCacheProvider),
        key: CacheKey.jobDetail(jobId),
        fetch: () => repo.getJobJson(jobId),
        parse: JobsRepository.parseJob,
      );
    });

final technicianFindingsProvider = FutureProvider.autoDispose
    .family<CachedRead<List<JobFinding>>, String>((ref, jobId) {
      final repo = ref.watch(jobsRepositoryProvider);
      return readTechnicianData(
        ref.watch(technicianReadCacheProvider),
        key: CacheKey.jobFindings(jobId),
        fetch: () => repo.listFindingsJson(jobId),
        parse: JobsRepository.parseFindings,
      );
    });

final technicianChangeRequestsProvider = FutureProvider.autoDispose
    .family<CachedRead<List<JobChangeRequest>>, String>((ref, jobId) {
      final repo = ref.watch(jobsRepositoryProvider);
      return readTechnicianData(
        ref.watch(technicianReadCacheProvider),
        key: CacheKey.jobChangeRequests(jobId),
        fetch: () => repo.listChangeRequestsJson(jobId),
        parse: JobsRepository.parseChangeRequests,
      );
    });
