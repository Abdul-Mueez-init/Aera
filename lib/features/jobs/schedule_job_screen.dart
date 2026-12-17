import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart';
import '../../core/network/api_response.dart';
import '../../core/theme/aera_colors.dart';
import '../../core/theme/aera_radii.dart';
import '../../core/theme/aera_typography.dart';
import '../../core/widgets/aera_app_bar.dart';
import '../../core/widgets/aera_button.dart';
import '../../core/widgets/aera_card.dart';
import '../calendar/providers/calendar_provider.dart';
import '../customers/providers/customers_provider.dart';
import 'data/jobs_repository.dart';
import 'providers/jobs_provider.dart';
import 'widgets/job_dispatch_actions.dart';

class _TimeSlot {
  const _TimeSlot(
    this.label,
    this.startHour,
    this.startMinute,
    this.endHour,
    this.endMinute,
  );
  final String label;
  final int startHour;
  final int startMinute;
  final int endHour;
  final int endMinute;
}

const _slots = <_TimeSlot>[
  _TimeSlot('09:00 - 11:00', 9, 0, 11, 0),
  _TimeSlot('14:00 - 16:00', 14, 0, 16, 0),
  _TimeSlot('16:30 - 18:30', 16, 30, 18, 30),
];

class ScheduleJobScreen extends ConsumerStatefulWidget {
  const ScheduleJobScreen({super.key, required this.jobId});

  final String jobId;

  @override
  ConsumerState<ScheduleJobScreen> createState() => _ScheduleJobScreenState();
}

class _ScheduleJobScreenState extends ConsumerState<ScheduleJobScreen> {
  int _selectedDay = 0;
  int _selectedSlot = 1;
  String? _selectedTechnicianId;
  bool _initializedFromJob = false;
  bool _submitting = false;

  late final List<DateTime> _days = List.generate(5, (i) {
    final now = DateTime.now();
    return DateTime(now.year, now.month, now.day + i);
  });

  // Reschedule prefill. The time only moves if the user picks a different
  // day or taps an arrival window.
  int _initialDay = 0;
  bool _slotPicked = false;

  void _initializeFrom(Job job) {
    _selectedTechnicianId = job.assignedTechnician?.id;
    _initializedFromJob = true;

    final start = job.scheduledStart?.toLocal();
    if (job.status != 'SCHEDULED' || start == null) return;

    final day = DateTime(start.year, start.month, start.day);
    if (!_days.contains(day)) {
      // Overdue or further out than the five chips: show the real day too.
      _days
        ..add(day)
        ..sort();
    }
    _initialDay = _days.indexOf(day);
    _selectedDay = _initialDay;

    final minutes = start.hour * 60 + start.minute;
    int distance(_TimeSlot s) =>
        (s.startHour * 60 + s.startMinute - minutes).abs();
    final nearest = _slots.reduce((a, b) => distance(b) < distance(a) ? b : a);
    _selectedSlot = _slots.indexOf(nearest);
  }

  (DateTime, DateTime) _selectedWindow() {
    final day = _days[_selectedDay];
    final slot = _slots[_selectedSlot];
    return (
      DateTime(day.year, day.month, day.day, slot.startHour, slot.startMinute),
      DateTime(day.year, day.month, day.day, slot.endHour, slot.endMinute),
    );
  }

  bool _movesTime(Job job) {
    final start = job.scheduledStart;
    final end = job.scheduledEnd;
    if (start == null || end == null) return true;
    if (_selectedDay == _initialDay && !_slotPicked) return false;
    final (newStart, newEnd) = _selectedWindow();
    return !newStart.isAtSameMomentAs(start) || !newEnd.isAtSameMomentAs(end);
  }

  String _windowText(DateTime start, DateTime end) =>
      '${DateFormat('EEE d MMM, h:mm a').format(start.toLocal())} - '
      '${DateFormat('h:mm a').format(end.toLocal())}';

  String _technicianName(String id) {
    final list = ref.read(techniciansProvider).valueOrNull ?? const [];
    for (final tech in list) {
      if (tech.id == id) return tech.fullName;
    }
    return 'this technician';
  }

  void _leaveReschedule() {
    if (context.canPop()) {
      context.pop();
    } else {
      context.go('/dashboard');
    }
  }

  Future<void> _confirm(Job job) async {
    if (_selectedTechnicianId == null) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Select a technician before dispatching')),
      );
      return;
    }

    final isReschedule = job.status == 'SCHEDULED';
    final technicianId = _selectedTechnicianId!;
    final techChanged = technicianId != job.assignedTechnician?.id;
    final movesTime = !isReschedule || _movesTime(job);

    if (!techChanged && !movesTime) {
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(const SnackBar(content: Text('Nothing changed')));
      _leaveReschedule();
      return;
    }

    final (scheduledStart, scheduledEnd) = _selectedWindow();
    var technicianSaved = false;

    setState(() => _submitting = true);
    try {
      final repo = ref.read(jobsRepositoryProvider);
      var warnings = <JobScheduleWarning>[];

      // The server refuses to schedule a job that has no technician, so the
      // assignment has to be saved BEFORE the schedule call.
      if (techChanged) {
        final assigned = await repo.assignTechnician(job.id, technicianId);
        warnings = assigned.warnings;
        technicianSaved = true;
      }

      if (movesTime) {
        final result = await repo.scheduleJob(
          job.id,
          scheduledStart: scheduledStart,
          scheduledEnd: scheduledEnd,
          reschedule: isReschedule,
        );
        // Checked against the new time, so it replaces the assign warnings.
        warnings = result.warnings;
      }

      if (mounted) {
        final String message;
        if (isReschedule) {
          final done = movesTime
              ? 'Job rescheduled'
              : 'Technician changed. Time not moved.';
          message = warnings.isEmpty
              ? done
              : doubleBookingMessage(_technicianName(technicianId));
        } else {
          final warningText = warnings.isNotEmpty
              ? ' — heads up: technician has ${warnings.length} overlapping job(s)'
              : '';
          message = 'Job dispatched$warningText';
        }
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(message)));
        if (isReschedule) {
          _leaveReschedule();
        } else {
          context.go('/dashboard');
        }
      }
    } on ApiException catch (e) {
      if (mounted) {
        final message = isReschedule && technicianSaved
            ? 'Technician changed, but the time was not moved. ${e.message}'
            : e.message;
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(message)));
      }
    } catch (_) {
      if (mounted) {
        final message = isReschedule && technicianSaved
            ? 'Technician changed, but the time was not moved.'
            : 'Could not schedule job';
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(message)));
      }
    } finally {
      // The assignment may have been saved even if scheduling failed.
      ref.invalidate(jobsListProvider);
      ref.invalidate(jobDetailProvider(job.id));
      ref.invalidate(dayScheduleProvider);
      ref.invalidate(workloadProvider);
      ref.invalidate(customerJobsProvider);
      if (mounted) setState(() => _submitting = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final jobAsync = ref.watch(jobDetailProvider(widget.jobId));
    final techniciansAsync = ref.watch(techniciansProvider);

    return Scaffold(
      backgroundColor: AeraColors.canvas,
      appBar: AeraAppBar(
        title: jobAsync.valueOrNull?.status == 'SCHEDULED'
            ? 'Reschedule Job'
            : 'Schedule Dispatch',
        subtitle: jobAsync.maybeWhen(
          data: (job) => 'Order #${job.jobNumber}',
          orElse: () => null,
        ),
        showBrand: true,
      ),
      body: SafeArea(
        child: jobAsync.when(
          loading: () => const Center(child: CircularProgressIndicator()),
          error: (error, _) => Center(
            child: Padding(
              padding: const EdgeInsets.all(24),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  const Icon(
                    Icons.error_outline,
                    size: 48,
                    color: AeraColors.warning,
                  ),
                  const SizedBox(height: 12),
                  Text(
                    error is ApiException
                        ? error.message
                        : 'Could not load this job',
                    textAlign: TextAlign.center,
                  ),
                  const SizedBox(height: 16),
                  FilledButton(
                    onPressed: () =>
                        ref.invalidate(jobDetailProvider(widget.jobId)),
                    child: const Text('Retry'),
                  ),
                ],
              ),
            ),
          ),
          data: (job) {
            if (!_initializedFromJob) {
              // A refresh still shows the old cached job: wait for the
              // fresh one before prefilling from it.
              if (jobAsync.isLoading) {
                return const Center(child: CircularProgressIndicator());
              }
              _initializeFrom(job);
            }
            final isReschedule = job.status == 'SCHEDULED';
            final currentStart = job.scheduledStart;
            final currentEnd = job.scheduledEnd;

            return ListView(
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
              children: [
                // Job Context Banner
                AeraCard(
                  padding: const EdgeInsets.all(16),
                  child: Row(
                    mainAxisAlignment: MainAxisAlignment.spaceBetween,
                    children: [
                      Expanded(
                        child: Row(
                          children: [
                            Container(
                              width: 40,
                              height: 40,
                              decoration: BoxDecoration(
                                color: AeraColors.accentSoft,
                                borderRadius: BorderRadius.circular(8),
                              ),
                              child: const Icon(
                                Icons.hvac,
                                color: AeraColors.accent,
                                size: 22,
                              ),
                            ),
                            const SizedBox(width: 12),
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    job.customer.fullName,
                                    style: AeraTypography.h3.copyWith(
                                      fontSize: 15,
                                    ),
                                  ),
                                  Text(
                                    '${job.serviceAddress.city} · ${job.serviceType}',
                                    style: AeraTypography.bodySm.copyWith(
                                      fontSize: 11,
                                    ),
                                    overflow: TextOverflow.ellipsis,
                                  ),
                                ],
                              ),
                            ),
                          ],
                        ),
                      ),
                      Container(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 8,
                          vertical: 4,
                        ),
                        decoration: BoxDecoration(
                          color: AeraColors.warningSoft,
                          borderRadius: AeraRadii.borderFull,
                        ),
                        child: Text(
                          job.priority,
                          style: AeraTypography.label.copyWith(
                            color: AeraColors.warning,
                            fontSize: 10,
                            fontWeight: FontWeight.w700,
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 16),

                // Step 1: Date
                Row(
                  children: [
                    _stepBadge('1'),
                    const SizedBox(width: 8),
                    Text(
                      'Select Service Date',
                      style: AeraTypography.h3.copyWith(fontSize: 15),
                    ),
                  ],
                ),
                const SizedBox(height: 10),
                Row(
                  children: List.generate(_days.length, (index) {
                    final day = _days[index];
                    return Expanded(
                      child: Padding(
                        padding: EdgeInsets.only(
                          right: index == _days.length - 1 ? 0 : 8,
                        ),
                        child: _dayChip(day, index),
                      ),
                    );
                  }),
                ),
                const SizedBox(height: 20),

                // Step 2: Time slot
                Row(
                  children: [
                    _stepBadge('2'),
                    const SizedBox(width: 8),
                    Text(
                      'Arrival Window',
                      style: AeraTypography.h3.copyWith(fontSize: 15),
                    ),
                  ],
                ),
                const SizedBox(height: 10),
                ...List.generate(_slots.length, (index) {
                  final slot = _slots[index];
                  final isSelected = _selectedSlot == index;
                  return Padding(
                    padding: const EdgeInsets.only(bottom: 8),
                    child: AeraCard(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 14,
                        vertical: 12,
                      ),
                      backgroundColor: isSelected
                          ? AeraColors.accentSoft
                          : AeraColors.surface,
                      borderColor: isSelected
                          ? AeraColors.accent
                          : AeraColors.line,
                      onTap: () => setState(() {
                        _selectedSlot = index;
                        _slotPicked = true;
                      }),
                      child: Row(
                        children: [
                          Icon(
                            Icons.schedule,
                            size: 18,
                            color: isSelected
                                ? AeraColors.accent
                                : AeraColors.inkSoft,
                          ),
                          const SizedBox(width: 10),
                          Text(
                            slot.label,
                            style: AeraTypography.bodyMedium.copyWith(
                              fontWeight: FontWeight.w700,
                              color: isSelected
                                  ? AeraColors.accent
                                  : AeraColors.ink,
                            ),
                          ),
                        ],
                      ),
                    ),
                  );
                }),
                const SizedBox(height: 20),

                // Step 3: Technician
                Row(
                  children: [
                    _stepBadge('3'),
                    const SizedBox(width: 8),
                    Text(
                      'Assign Lead Technician',
                      style: AeraTypography.h3.copyWith(fontSize: 15),
                    ),
                  ],
                ),
                const SizedBox(height: 10),
                techniciansAsync.when(
                  loading: () => const Padding(
                    padding: EdgeInsets.symmetric(vertical: 12),
                    child: Center(
                      child: CircularProgressIndicator(strokeWidth: 2),
                    ),
                  ),
                  error: (error, _) => Row(
                    children: [
                      Expanded(
                        child: Text(
                          error is ApiException
                              ? error.message
                              : 'Could not load technicians',
                          style: AeraTypography.bodySm.copyWith(
                            color: AeraColors.danger,
                          ),
                        ),
                      ),
                      TextButton(
                        onPressed: () => ref.invalidate(techniciansProvider),
                        child: const Text('Retry'),
                      ),
                    ],
                  ),
                  data: (technicians) {
                    if (technicians.isEmpty) {
                      return Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            'No active technicians yet. A technician shows '
                            'up here once they have accepted their '
                            'invitation.',
                            style: AeraTypography.bodySm,
                          ),
                          const SizedBox(height: 8),
                          TextButton.icon(
                            onPressed: () async {
                              await context.push('/team');
                              // The roster may have changed while away.
                              if (!mounted) return;
                              ref.invalidate(techniciansProvider);
                            },
                            icon: const Icon(Icons.group_outlined, size: 18),
                            label: const Text('Open Team'),
                          ),
                        ],
                      );
                    }
                    return Column(
                      children: technicians
                          .map(
                            (tech) => Padding(
                              padding: const EdgeInsets.only(bottom: 8),
                              child: _techOption(tech),
                            ),
                          )
                          .toList(),
                    );
                  },
                ),
                const SizedBox(height: 24),

                if (isReschedule &&
                    currentStart != null &&
                    currentEnd != null) ...[
                  Text(
                    'Currently: ${_windowText(currentStart, currentEnd)}',
                    style: AeraTypography.bodySm,
                  ),
                  Text(
                    _movesTime(job)
                        ? 'New time: ${_windowText(_selectedWindow().$1, _selectedWindow().$2)}'
                        : 'Time stays the same',
                    style: AeraTypography.bodyMedium,
                  ),
                  const SizedBox(height: 12),
                ],

                AeraButton(
                  text: _submitting
                      ? (isReschedule ? 'Saving...' : 'Dispatching...')
                      : (isReschedule
                            ? 'Confirm Reschedule'
                            : 'Confirm Dispatch & Alert Crew'),
                  icon: _submitting
                      ? null
                      : const Icon(
                          Icons.send_rounded,
                          size: 18,
                          color: Colors.white,
                        ),
                  isLoading: _submitting,
                  onPressed: _submitting ? null : () => _confirm(job),
                ),
                const SizedBox(height: 20),
              ],
            );
          },
        ),
      ),
    );
  }

  Widget _stepBadge(String number) {
    return Container(
      width: 20,
      height: 20,
      decoration: const BoxDecoration(
        color: AeraColors.primary,
        shape: BoxShape.circle,
      ),
      child: Center(
        child: Text(
          number,
          style: const TextStyle(
            color: Colors.white,
            fontSize: 11,
            fontWeight: FontWeight.bold,
          ),
        ),
      ),
    );
  }

  Widget _dayChip(DateTime day, int index) {
    final isSelected = _selectedDay == index;
    return InkWell(
      onTap: () => setState(() => _selectedDay = index),
      borderRadius: AeraRadii.borderMd,
      child: Container(
        padding: const EdgeInsets.symmetric(vertical: 8),
        decoration: BoxDecoration(
          color: isSelected ? AeraColors.primary : AeraColors.surface,
          borderRadius: AeraRadii.borderMd,
          border: Border.all(
            color: isSelected ? Colors.transparent : AeraColors.line,
          ),
        ),
        child: Column(
          children: [
            Text(
              DateFormat('EEE').format(day).toUpperCase(),
              style: AeraTypography.label.copyWith(
                fontSize: 10,
                color: isSelected ? Colors.white70 : AeraColors.inkSoft,
              ),
            ),
            const SizedBox(height: 2),
            Text(
              '${day.day}',
              style: AeraTypography.bodyMedium.copyWith(
                fontWeight: FontWeight.w700,
                color: isSelected ? Colors.white : AeraColors.ink,
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _techOption(Technician tech) {
    final isSelected = _selectedTechnicianId == tech.id;
    return AeraCard(
      padding: const EdgeInsets.all(12),
      backgroundColor: isSelected ? AeraColors.accentSoft : AeraColors.surface,
      borderColor: isSelected ? AeraColors.accent : AeraColors.line,
      onTap: () => setState(() => _selectedTechnicianId = tech.id),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          Row(
            children: [
              CircleAvatar(
                radius: 18,
                backgroundColor: isSelected
                    ? AeraColors.accent
                    : AeraColors.surfaceSubtle,
                child: Text(
                  tech.initials,
                  style: TextStyle(
                    color: isSelected ? Colors.white : AeraColors.ink,
                    fontSize: 12,
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
              const SizedBox(width: 10),
              Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    tech.fullName,
                    style: AeraTypography.bodyMedium.copyWith(
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                  if (tech.email != null)
                    Text(
                      tech.email!,
                      style: AeraTypography.label.copyWith(
                        color: AeraColors.inkSoft,
                        fontSize: 10,
                      ),
                    ),
                ],
              ),
            ],
          ),
          Radio<String>(
            value: tech.id,
            groupValue: _selectedTechnicianId,
            activeColor: AeraColors.accent,
            onChanged: (val) => setState(() => _selectedTechnicianId = val),
          ),
        ],
      ),
    );
  }
}
