import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../data/equipment_repository.dart';

/// Units at a job's service address. Auto-disposed so it is fetched fresh
/// whenever the technician returns to the job (same rationale as
/// `jobFindingsProvider`); creating a unit invalidates it explicitly.
final jobEquipmentProvider = FutureProvider.autoDispose
    .family<List<Equipment>, String>((ref, jobId) async {
      final repo = ref.watch(equipmentRepositoryProvider);
      return repo.listForJob(jobId);
    });
