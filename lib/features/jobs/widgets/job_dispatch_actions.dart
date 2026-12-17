import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../core/network/api_response.dart';
import '../../../core/theme/aera_colors.dart';
import '../../../core/theme/aera_radii.dart';
import '../../../core/theme/aera_typography.dart';
import '../../auth/providers/auth_provider.dart';
import '../../calendar/providers/calendar_provider.dart';
import '../../customers/providers/customers_provider.dart';
import '../data/jobs_repository.dart';
import '../providers/jobs_provider.dart';

String doubleBookingMessage(String technicianName) =>
    'Heads up: $technicianName already has a job at this time.';

/// Office-only "Reassign" and "Reschedule" for a SCHEDULED job, shared by
/// the dispatch board and job detail. Renders nothing for technicians or for
/// any other status. The server still enforces both rules.
class JobDispatchActions extends ConsumerStatefulWidget {
  const JobDispatchActions({
    super.key,
    required this.jobId,
    required this.status,
    this.currentTechnicianId,
  });

  final String jobId;
  final String status;
  final String? currentTechnicianId;

  @override
  ConsumerState<JobDispatchActions> createState() => _JobDispatchActionsState();
}

class _JobDispatchActionsState extends ConsumerState<JobDispatchActions> {
  bool _busy = false;

  Future<void> _reassign() async {
    final picked = await showDialog<Technician>(
      context: context,
      builder: (_) =>
          _TechnicianPickerDialog(currentId: widget.currentTechnicianId),
    );
    if (!mounted || picked == null) return;
    if (picked.id == widget.currentTechnicianId) return;

    // Captured before the await: the card can move to another lane (and this
    // State be disposed) while the request is in flight.
    final container = ProviderScope.containerOf(context, listen: false);
    final messenger = ScaffoldMessenger.of(context);
    final jobId = widget.jobId;

    setState(() => _busy = true);
    String message;
    try {
      // Assign endpoint only: the scheduled time is never sent.
      final result = await container
          .read(jobsRepositoryProvider)
          .assignTechnician(jobId, picked.id);
      container.invalidate(dayScheduleProvider);
      container.invalidate(workloadProvider);
      container.invalidate(jobDetailProvider(jobId));
      container.invalidate(jobsListProvider);
      container.invalidate(customerJobsProvider);
      message = result.warnings.isEmpty
          ? 'Reassigned to ${picked.fullName}'
          : doubleBookingMessage(picked.fullName);
    } on ApiException catch (e) {
      message = 'Could not reassign this job. ${e.message}';
    } catch (_) {
      message =
          'Could not reassign this job. Check your connection and try again.';
    }
    messenger.showSnackBar(SnackBar(content: Text(message)));
    if (mounted) setState(() => _busy = false);
  }

  void _reschedule() {
    // Never prefill from a stale cached copy of the job.
    ref.invalidate(jobDetailProvider(widget.jobId));
    context.push('/schedule-job/${widget.jobId}');
  }

  @override
  Widget build(BuildContext context) {
    final role = ref.watch(currentRoleProvider);
    final isOffice = role == 'OWNER' || role == 'DISPATCHER';
    if (!isOffice || widget.status != 'SCHEDULED') {
      return const SizedBox.shrink();
    }

    final style = TextButton.styleFrom(
      minimumSize: const Size(48, 48),
      tapTargetSize: MaterialTapTargetSize.padded,
      foregroundColor: AeraColors.accent,
      textStyle: AeraTypography.label,
    );
    return Wrap(
      spacing: 8,
      children: [
        TextButton.icon(
          style: style,
          onPressed: _busy ? null : _reassign,
          icon: const Icon(Icons.swap_horiz, size: 18),
          label: const Text('Reassign'),
        ),
        TextButton.icon(
          style: style,
          onPressed: _busy ? null : _reschedule,
          icon: const Icon(Icons.edit_calendar, size: 18),
          label: const Text('Reschedule'),
        ),
      ],
    );
  }
}

class _TechnicianPickerDialog extends ConsumerWidget {
  const _TechnicianPickerDialog({required this.currentId});

  final String? currentId;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final technicians = ref.watch(techniciansProvider);

    return AlertDialog(
      backgroundColor: AeraColors.surface,
      shape: RoundedRectangleBorder(borderRadius: AeraRadii.borderLg),
      title: Text(
        'Reassign technician',
        style: AeraTypography.h3.copyWith(fontSize: 17),
      ),
      content: technicians.when(
        loading: () => const Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            CircularProgressIndicator(),
            SizedBox(height: 16),
            Text('Loading technicians...'),
          ],
        ),
        error: (_, _) => Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const Text('Could not load technicians'),
            TextButton(
              onPressed: () => ref.invalidate(techniciansProvider),
              child: const Text('Retry'),
            ),
          ],
        ),
        data: (list) => list.isEmpty
            ? const Text('No active technicians available')
            : SingleChildScrollView(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    for (final tech in list)
                      ListTile(
                        title: Text(tech.fullName),
                        subtitle: tech.id == currentId
                            ? const Text('Current')
                            : null,
                        trailing: tech.id == currentId
                            ? const Icon(Icons.check, color: AeraColors.accent)
                            : null,
                        onTap: () => Navigator.of(context).pop(tech),
                      ),
                  ],
                ),
              ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('Cancel'),
        ),
      ],
    );
  }
}
