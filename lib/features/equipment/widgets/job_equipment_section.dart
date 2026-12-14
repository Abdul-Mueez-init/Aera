import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../../core/network/api_response.dart';
import '../../../core/theme/aera_colors.dart';
import '../../../core/theme/aera_typography.dart';
import '../../../core/widgets/aera_button.dart';
import '../../../core/widgets/aera_card.dart';
import '../../technician/outbox/job_outbox.dart';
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

  /// Units saved on the phone offline (task 1.13b3b), by plain-words label.
  /// Shown as waiting so the technician does not add the same unit twice;
  /// hidden once a unit with that label is on the server list.
  final List<String> _queuedLabels = [];

  Future<void> _addUnit() async {
    final result = await showModalBottomSheet<AddEquipmentResult>(
      context: context,
      isScrollControlled: true,
      // Accidental swipes/taps must not discard half-entered details; the
      // sheet has explicit Cancel buttons.
      isDismissible: false,
      enableDrag: false,
      backgroundColor: Colors.transparent,
      builder: (_) => AddEquipmentSheet(jobId: widget.jobId),
    );
    if (result == null || !mounted) return;
    if (result.queued) {
      // Saved only: refreshing now would fail without a connection. The
      // pending-updates banner on the work screen carries the count.
      setState(() => _queuedLabels.add(result.label));
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(const SnackBar(content: Text(kSavedOnPhoneMessage)));
      return;
    }
    final unit = result.unit;
    if (unit != null) setState(() => _added.add(unit));
    ref.invalidate(jobEquipmentProvider(widget.jobId));
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(const SnackBar(content: Text('Unit added')));
  }

  List<String> _waitingLabels(List<Equipment> fromServer) => [
    for (final label in _queuedLabels)
      if (!fromServer.any(
        (unit) => '${unit.make} ${unit.model}'.trim() == label,
      ))
        label,
  ];

  List<Equipment> _merged(List<Equipment> fromServer) => [
    ...fromServer,
    ..._added.where((a) => !fromServer.any((s) => s.id == a.id)),
  ];

  @override
  Widget build(BuildContext context) {
    final units = ref.watch(jobEquipmentProvider(widget.jobId));
    final loaded = units.valueOrNull?.value;
    final count = loaded == null
        ? null
        : _merged(loaded).length + _waitingLabels(loaded).length;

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
                if (_added.isNotEmpty || _queuedLabels.isNotEmpty) ...[
                  const SizedBox(height: 12),
                  for (final unit in _added) _UnitRow(unit: unit),
                  for (final label in _queuedLabels)
                    _WaitingUnitRow(label: label),
                ],
              ],
            ),
            data: (read) {
              final items = read.value;
              final all = _merged(items);
              final waiting = _waitingLabels(items);
              if (all.isEmpty && waiting.isEmpty) {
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
                children: [
                  for (final unit in all) _UnitRow(unit: unit),
                  for (final label in waiting) _WaitingUnitRow(label: label),
                ],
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

/// A unit saved on the phone that has not reached the server yet.
class _WaitingUnitRow extends StatelessWidget {
  const _WaitingUnitRow({required this.label});

  final String label;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            label,
            style: AeraTypography.bodyMedium.copyWith(
              fontWeight: FontWeight.w600,
              color: AeraColors.ink,
            ),
          ),
          const SizedBox(height: 2),
          Text('Waiting to send', style: AeraTypography.bodySm),
        ],
      ),
    );
  }
}
