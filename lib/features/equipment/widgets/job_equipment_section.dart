import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../../core/network/api_response.dart';
import '../../../core/theme/aera_colors.dart';
import '../../../core/theme/aera_typography.dart';
import '../../../core/widgets/aera_button.dart';
import '../../../core/widgets/aera_card.dart';
import '../data/equipment_repository.dart';
import '../providers/equipment_provider.dart';
import 'add_equipment_sheet.dart';

/// "Equipment at this address" card for a job screen: the units on file for
/// the job's service address, plus (when [canAdd]) a photo-first "Add unit"
/// action. All data comes from the job-scoped endpoints, so access follows
/// the server's rules (technicians only reach their assigned jobs).
class JobEquipmentSection extends ConsumerStatefulWidget {
  const JobEquipmentSection({
    super.key,
    required this.jobId,
    this.canAdd = true,
  });

  final String jobId;
  final bool canAdd;

  @override
  ConsumerState<JobEquipmentSection> createState() =>
      _JobEquipmentSectionState();
}

class _JobEquipmentSectionState extends ConsumerState<JobEquipmentSection> {
  /// Units created from this section. Shown straight away, then reconciled
  /// with the server list (deduplicated by id) once the refetch lands.
  final List<Equipment> _added = [];

  Future<void> _addUnit() async {
    final unit = await showModalBottomSheet<Equipment>(
      context: context,
      isScrollControlled: true,
      // Accidental swipes/taps must not discard half-entered details; the
      // sheet has explicit Cancel buttons.
      isDismissible: false,
      enableDrag: false,
      backgroundColor: Colors.transparent,
      builder: (_) => AddEquipmentSheet(jobId: widget.jobId),
    );
    if (unit == null || !mounted) return;
    setState(() => _added.add(unit));
    ref.invalidate(jobEquipmentProvider(widget.jobId));
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(const SnackBar(content: Text('Unit added')));
  }

  List<Equipment> _merged(List<Equipment> fromServer) => [
    ...fromServer,
    ..._added.where((a) => !fromServer.any((s) => s.id == a.id)),
  ];

  @override
  Widget build(BuildContext context) {
    final units = ref.watch(jobEquipmentProvider(widget.jobId));
    final count = units.valueOrNull == null
        ? null
        : _merged(units.valueOrNull!).length;

    return AeraCard(
      padding: const EdgeInsets.all(16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            count == null
                ? 'Equipment at this address'
                : 'Equipment at this address ($count)',
            style: AeraTypography.h3.copyWith(fontSize: 15),
          ),
          const SizedBox(height: 10),
          units.when(
            skipLoadingOnReload: true,
            loading: () => const Padding(
              padding: EdgeInsets.symmetric(vertical: 12),
              child: Center(child: CircularProgressIndicator()),
            ),
            error: (error, _) => Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  error is ApiException
                      ? error.message
                      : 'Could not load equipment. Check your connection and '
                            'try again.',
                  style: AeraTypography.bodySm.copyWith(
                    color: AeraColors.danger,
                  ),
                ),
                const SizedBox(height: 8),
                AeraButton(
                  text: 'Try again',
                  height: 48,
                  variant: AeraButtonVariant.outline,
                  onPressed: () =>
                      ref.invalidate(jobEquipmentProvider(widget.jobId)),
                ),
                if (_added.isNotEmpty) ...[
                  const SizedBox(height: 12),
                  for (final unit in _added) _UnitRow(unit: unit),
                ],
              ],
            ),
            data: (items) {
              final all = _merged(items);
              if (all.isEmpty) {
                return Text(
                  widget.canAdd
                      ? 'No units on file for this address yet. Add the one '
                            'you are working on — start with a photo of its '
                            'nameplate.'
                      : 'No units on file for this address yet.',
                  style: AeraTypography.bodySm,
                );
              }
              return Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [for (final unit in all) _UnitRow(unit: unit)],
              );
            },
          ),
          if (widget.canAdd) ...[
            const SizedBox(height: 12),
            AeraButton(
              text: 'Add unit',
              height: 56,
              variant: AeraButtonVariant.outline,
              icon: const Icon(Icons.add, size: 20, color: AeraColors.ink),
              onPressed: _addUnit,
            ),
          ],
        ],
      ),
    );
  }
}

class _UnitRow extends StatelessWidget {
  const _UnitRow({required this.unit});

  final Equipment unit;

  @override
  Widget build(BuildContext context) {
    final year = unit.installYear;
    final details = [
      unit.type,
      if (year != null) 'Installed $year',
    ].join(' · ');
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            '${unit.make} ${unit.model}'.trim(),
            style: AeraTypography.bodyMedium.copyWith(
              fontWeight: FontWeight.w600,
              color: AeraColors.ink,
            ),
          ),
          if (details.isNotEmpty) ...[
            const SizedBox(height: 2),
            Text(details, style: AeraTypography.bodySm),
          ],
          if (unit.serialNumber != null) ...[
            const SizedBox(height: 2),
            Text('Serial: ${unit.serialNumber}', style: AeraTypography.bodySm),
          ],
        ],
      ),
    );
  }
}
