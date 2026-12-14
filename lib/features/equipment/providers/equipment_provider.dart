import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../technician/cache/cached_read.dart';
import '../../technician/cache/technician_read_cache.dart';
import '../../technician/providers/technician_read_providers.dart';
import '../data/equipment_repository.dart';

/// Units at a job's service address. Auto-disposed so it is fetched fresh
/// whenever the technician returns to the job (same rationale as
/// `jobFindingsProvider`); creating a unit invalidates it explicitly.
///
/// Only technician screens use this, so it reads through their cache.
final jobEquipmentProvider = FutureProvider.autoDispose
    .family<CachedRead<List<Equipment>>, String>((ref, jobId) {
      final repo = ref.watch(equipmentRepositoryProvider);
      return readTechnicianData(
        ref.watch(technicianReadCacheProvider),
        key: CacheKey.jobEquipment(jobId),
        fetch: () => repo.listForJobJson(jobId),
        parse: EquipmentRepository.parseJobEquipment,
      );
    });

/// A customer's units for the office view. Auto-disposed so units added in
/// the field show up the next time the customer is opened.
final customerEquipmentProvider = FutureProvider.autoDispose
    .family<CustomerEquipment, String>((ref, customerId) async {
      final repo = ref.watch(equipmentRepositoryProvider);
      return repo.listForCustomer(customerId);
    });
