import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../equipment/providers/equipment_provider.dart';
import 'technician_provider.dart';
import 'technician_read_providers.dart';

/// Task 1.13c-2b — marks every technician read as out of date, so each one
/// that is on screen fetches again (and a screen showing a saved copy gets
/// the live answer, or keeps the copy if the server is still unreachable).
///
/// Pass `ref.invalidate` from a `Ref` or a `WidgetRef`. Invalidating a family
/// refreshes every job's entry in it. Office providers are not touched.
void invalidateTechnicianReads(
  void Function(ProviderOrFamily provider) invalidate,
) {
  invalidate(technicianTodayProvider);
  invalidate(technicianJobProvider);
  invalidate(technicianFindingsProvider);
  invalidate(technicianChangeRequestsProvider);
  invalidate(jobEquipmentProvider);
}
