import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../jobs/data/jobs_repository.dart' show Job;
import '../cache/cached_read.dart';
import '../cache/technician_read_cache.dart';
import '../data/technician_repository.dart';
import 'technician_read_providers.dart';

DateTime _dateOnly(DateTime d) => DateTime(d.year, d.month, d.day);

final selectedTechDateProvider = StateProvider<DateTime>(
  (ref) => _dateOnly(DateTime.now()),
);

/// Task 1.13c-2b: read through the on-device cache, like the other technician
/// reads. Auto-disposed (it was not before) so a saved copy never stays in
/// memory after the screen is closed: coming back tries the server again.
/// Mutating a job's status still invalidates this explicitly.
final technicianTodayProvider =
    FutureProvider.autoDispose<CachedRead<List<Job>>>((ref) {
      final date = ref.watch(selectedTechDateProvider);
      final repo = ref.watch(technicianRepositoryProvider);
      return readTechnicianData(
        ref.watch(technicianReadCacheProvider),
        key: CacheKey.todayJobs(TechnicianRepository.formatTodayDate(date)),
        fetch: () => repo.getTodayJson(date),
        parse: TechnicianRepository.parseToday,
      );
    });
