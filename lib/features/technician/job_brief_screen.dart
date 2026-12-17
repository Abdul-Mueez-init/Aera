import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart';
import '../../core/network/api_response.dart';
import '../../core/theme/aera_colors.dart';
import '../../core/theme/aera_typography.dart';
import '../../core/utils/dialer.dart';
import '../../core/utils/map_links.dart';
import '../../core/widgets/aera_app_bar.dart';
import '../../core/widgets/aera_button.dart';
import '../../core/widgets/aera_card.dart';
import '../../core/widgets/aera_status_chip.dart';
import '../equipment/providers/equipment_provider.dart';
import '../equipment/widgets/job_equipment_section.dart';
import '../jobs/providers/jobs_provider.dart';
import 'outbox/job_outbox.dart';
import 'outbox/job_outbox_provider.dart';
import 'outbox/technician_writes.dart';
import 'providers/technician_provider.dart';
import 'providers/technician_read_providers.dart';
import 'technician_job_display.dart';
import 'widgets/pending_updates_banner.dart';

class JobBriefScreen extends ConsumerStatefulWidget {
  const JobBriefScreen({super.key, required this.jobId});

  final String jobId;

  @override
  ConsumerState<JobBriefScreen> createState() => _JobBriefScreenState();
}

class _JobBriefScreenState extends ConsumerState<JobBriefScreen> {
  bool _busy = false;

  void _refreshEverywhere() {
    ref.invalidate(jobDetailProvider(widget.jobId));
    ref.invalidate(technicianJobProvider(widget.jobId));
    ref.invalidate(jobsListProvider);
    ref.invalidate(technicianTodayProvider);
  }

  void _showError(Object error) {
    if (!mounted) return;
    final message = error is ApiException
        ? error.message
        : 'Something went wrong. Please try again.';
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(SnackBar(content: Text(message)));
  }

  Future<void> _startJob() async {
    setState(() => _busy = true);
    try {
      // Task 1.13b3b: through the outbox, like the work-screen moves.
      final result = await ref
          .read(technicianWritesProvider)
          .transitionStatus(
            jobId: widget.jobId,
            jobLabel: outboxJobLabel(
              ref.read(technicianJobProvider(widget.jobId)).valueOrNull?.value,
            ),
            status: 'EN_ROUTE',
          );
      if (!mounted) return;
      switch (result) {
        case OutboxSent():
          _refreshEverywhere();
        case OutboxQueued():
          // Saved only: refreshing now would fail without a connection and
          // replace this screen with an error. The technician is heading
          // there either way, so still go to the en-route screen (it reads
          // the cached job and shows the waiting banner).
          ScaffoldMessenger.of(
            context,
          ).showSnackBar(const SnackBar(content: Text(kSavedOnPhoneMessage)));
        case OutboxFailed():
          _refreshEverywhere();
          ScaffoldMessenger.of(
            context,
          ).showSnackBar(const SnackBar(content: Text(kFailedUpdateMessage)));
          return;
      }
      if (mounted) {
        context.push('/technician/jobs/${widget.jobId}/en-route');
      }
    } catch (e) {
      _showError(e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _openMaps() async {
    final job = ref
        .read(technicianJobProvider(widget.jobId))
        .valueOrNull
        ?.value;
    if (job == null) return;

    final address = job.serviceAddress;
    final query =
        '${address.line1}, ${address.city} ${address.region} ${address.postalCode}';

    final opened = await openMapsForAddress(query);
    if (!opened && mounted) {
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(const SnackBar(content: Text('Could not open maps')));
    }
  }

  Future<void> _callCustomer(String phone) async {
    final opened = await ref.read(dialerProvider)(phone);
    if (opened || !mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text('Could not open phone dialer for $phone')),
    );
  }

  @override
  Widget build(BuildContext context) {
    final jobRead = ref.watch(technicianJobProvider(widget.jobId));
    final jobAsync = jobRead.whenData((read) => read.value);
    final queue = ref.watch(jobOutboxProvider);

    return Scaffold(
      backgroundColor: AeraColors.canvas,
      appBar: const AeraAppBar(
        title: 'Job Brief',
        subtitle: 'Before You Arrive',
      ),
      body: SafeArea(
        child: jobAsync.when(
          loading: () => const Center(child: CircularProgressIndicator()),
          error: (error, _) => Center(
            child: Text(
              error is ApiException ? error.message : 'Could not load job',
            ),
          ),
          data: (job) => ListView(
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
            children: [
              // Task 1.13c-2b: says when any of this is a saved copy.
              StaleDataBanner(
                reads: [
                  jobRead.valueOrNull,
                  ref.watch(jobEquipmentProvider(widget.jobId)).valueOrNull,
                ],
              ),
              PendingUpdatesBanner(jobId: widget.jobId),
              // Job header card
              AeraCard(
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      mainAxisAlignment: MainAxisAlignment.spaceBetween,
                      children: [
                        Text(
                          '#${job.jobNumber}',
                          style: AeraTypography.h3.copyWith(fontSize: 16),
                        ),
                        AeraStatusChip(
                          label: jobStatusLabel(
                            technicianJobStatus(job, queue),
                          ),
                          type: _jobStatusType(technicianJobStatus(job, queue)),
                          showDot: true,
                        ),
                      ],
                    ),
                    const SizedBox(height: 8),
                    Text(
                      job.serviceType,
                      style: AeraTypography.bodyMedium.copyWith(
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      job.problemDescription,
                      style: AeraTypography.bodySm.copyWith(
                        color: AeraColors.inkSoft,
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 14),

              // Phase 6.1 — the originating customer request gives the
              // technician the full scope context before starting work.
              if (job.serviceRequest != null) ...[
                AeraCard(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          const Icon(
                            Icons.assignment_outlined,
                            size: 18,
                            color: AeraColors.accent,
                          ),
                          const SizedBox(width: 8),
                          Text(
                            'Customer Request',
                            style: AeraTypography.label.copyWith(
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 10),
                      Text(
                        job.serviceRequest!.title,
                        style: AeraTypography.bodyMedium.copyWith(
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                      const SizedBox(height: 4),
                      Text(
                        job.serviceRequest!.description,
                        style: AeraTypography.bodySm.copyWith(
                          color: AeraColors.inkSoft,
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 14),
              ],

              // Phase 6.1 — approved quote scope: what the customer
              // approved and what will be invoiced.
              if (job.approvedScope.isNotEmpty) ...[
                AeraCard(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          const Icon(
                            Icons.playlist_add_check_outlined,
                            size: 18,
                            color: AeraColors.accent,
                          ),
                          const SizedBox(width: 8),
                          Text(
                            'Approved Scope',
                            style: AeraTypography.label.copyWith(
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 10),
                      ...job.approvedScope.map(
                        (item) => Padding(
                          padding: const EdgeInsets.only(bottom: 6),
                          child: Row(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Expanded(
                                child: Text(
                                  item.description,
                                  style: AeraTypography.bodySm.copyWith(
                                    fontSize: 12,
                                  ),
                                ),
                              ),
                              Text(
                                '×${item.quantity == item.quantity.roundToDouble() ? item.quantity.toStringAsFixed(0) : item.quantity.toStringAsFixed(2)}',
                                style: AeraTypography.label.copyWith(
                                  fontSize: 10,
                                  color: AeraColors.inkSoft,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 14),
              ],

              // Customer information
              AeraCard(
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        const Icon(
                          Icons.person_outline,
                          size: 18,
                          color: AeraColors.accent,
                        ),
                        const SizedBox(width: 8),
                        Text(
                          'Customer',
                          style: AeraTypography.label.copyWith(
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 12),
                    Text(
                      job.customer.fullName,
                      style: AeraTypography.h3.copyWith(fontSize: 16),
                    ),
                    if (job.customer.phone != null) ...[
                      const SizedBox(height: 4),
                      Row(
                        children: [
                          const Icon(
                            Icons.phone_outlined,
                            size: 15,
                            color: AeraColors.inkSoft,
                          ),
                          const SizedBox(width: 6),
                          Text(
                            job.customer.phone!,
                            style: AeraTypography.bodySm,
                          ),
                        ],
                      ),
                    ],
                    if (job.customer.phone?.trim().isNotEmpty ?? false) ...[
                      const SizedBox(height: 12),
                      AeraButton(
                        text: 'Call',
                        height: 56,
                        variant: AeraButtonVariant.secondary,
                        icon: const Icon(
                          Icons.phone,
                          size: 18,
                          color: AeraColors.ink,
                        ),
                        onPressed: () => _callCustomer(job.customer.phone!),
                      ),
                    ],
                  ],
                ),
              ),
              const SizedBox(height: 14),

              // Service address
              AeraCard(
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        const Icon(
                          Icons.location_on_outlined,
                          size: 18,
                          color: AeraColors.accent,
                        ),
                        const SizedBox(width: 8),
                        Text(
                          'Service Address',
                          style: AeraTypography.label.copyWith(
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 12),
                    Text(
                      job.serviceAddress.label,
                      style: AeraTypography.bodyMedium.copyWith(
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      job.serviceAddress.line1,
                      style: AeraTypography.bodyMedium,
                    ),
                    if (job.serviceAddress.line2 != null) ...[
                      const SizedBox(height: 2),
                      Text(
                        job.serviceAddress.line2!,
                        style: AeraTypography.bodyMedium,
                      ),
                    ],
                    const SizedBox(height: 2),
                    Text(
                      '${job.serviceAddress.city}, ${job.serviceAddress.region} ${job.serviceAddress.postalCode}',
                      style: AeraTypography.bodyMedium,
                    ),
                    const SizedBox(height: 12),
                    AeraButton(
                      text: 'Open in Maps',
                      variant: AeraButtonVariant.outline,
                      icon: const Icon(
                        Icons.map_outlined,
                        size: 18,
                        color: AeraColors.ink,
                      ),
                      onPressed: _openMaps,
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 14),

              // Task 1.3 — units already on file at this address (read-only here;
              // adding a unit happens on site, from the work screen).
              JobEquipmentSection(jobId: widget.jobId, canAdd: false),
              const SizedBox(height: 14),

              // Scheduled time
              if (job.scheduledStart != null)
                AeraCard(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          const Icon(
                            Icons.schedule,
                            size: 18,
                            color: AeraColors.accent,
                          ),
                          const SizedBox(width: 8),
                          Text(
                            'Scheduled Time',
                            style: AeraTypography.label.copyWith(
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 12),
                      Text(
                        DateFormat(
                          'EEEE, MMM d, yyyy',
                        ).format(job.scheduledStart!),
                        style: AeraTypography.bodyMedium,
                      ),
                      const SizedBox(height: 4),
                      Text(
                        '${DateFormat('h:mm a').format(job.scheduledStart!)} - ${job.scheduledEnd != null ? DateFormat('h:mm a').format(job.scheduledEnd!) : 'TBD'}',
                        style: AeraTypography.h3.copyWith(fontSize: 18),
                      ),
                    ],
                  ),
                ),
              const SizedBox(height: 14),

              // Priority indicator
              AeraCard(
                padding: const EdgeInsets.all(16),
                child: Row(
                  children: [
                    Icon(
                      _priorityIcon(job.priority),
                      size: 18,
                      color: _priorityColor(job.priority),
                    ),
                    const SizedBox(width: 12),
                    Text(
                      'Priority: ${plainLabel(job.priority)}',
                      style: AeraTypography.bodyMedium.copyWith(
                        fontWeight: FontWeight.w600,
                        color: _priorityColor(job.priority),
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 24),

              ..._primaryAction(technicianJobStatus(job, queue)),
              AeraButton(
                text: 'View Full Job Details',
                variant: AeraButtonVariant.outline,
                onPressed: () => context.push('/jobs/${widget.jobId}'),
              ),
              const SizedBox(height: 24),
            ],
          ),
        ),
      ),
    );
  }

  /// The one next step for a job in [status]. Only a SCHEDULED job can be set
  /// en route; a job already under way goes back to the screen it was on.
  List<Widget> _primaryAction(String status) {
    final (String, IconData, VoidCallback)? action = switch (status) {
      'SCHEDULED' => ('Start Job — En Route', Icons.directions_car, _startJob),
      'EN_ROUTE' => (
        'Continue — En Route',
        Icons.navigation,
        () => context.push('/technician/jobs/${widget.jobId}/en-route'),
      ),
      'IN_PROGRESS' || 'WAITING_PARTS' => (
        'Continue Work',
        Icons.engineering,
        () => context.push('/technician/jobs/${widget.jobId}/work'),
      ),
      _ => null,
    };
    if (action == null) return const [];
    final (text, icon, onPressed) = action;
    return [
      AeraButton(
        text: text,
        height: 56,
        icon: Icon(icon, size: 18, color: Colors.white),
        isLoading: _busy,
        onPressed: _busy ? null : onPressed,
      ),
      const SizedBox(height: 10),
    ];
  }

  AeraStatusType _jobStatusType(String status) {
    switch (status) {
      case 'COMPLETED':
        return AeraStatusType.completed;
      case 'CANCELLED':
        return AeraStatusType.danger;
      case 'IN_PROGRESS':
      case 'EN_ROUTE':
        return AeraStatusType.inProgress;
      case 'WAITING_PARTS':
        return AeraStatusType.warning;
      case 'SCHEDULED':
        return AeraStatusType.scheduled;
      default:
        return AeraStatusType.neutral;
    }
  }

  IconData _priorityIcon(String priority) {
    switch (priority) {
      case 'URGENT':
        return Icons.warning_amber_rounded;
      case 'HIGH':
        return Icons.trending_up;
      case 'LOW':
        return Icons.trending_down;
      default:
        return Icons.flag;
    }
  }

  Color _priorityColor(String priority) {
    switch (priority) {
      case 'URGENT':
        return AeraColors.danger;
      case 'HIGH':
        return AeraColors.warning;
      case 'LOW':
        return AeraColors.info;
      default:
        return AeraColors.inkSoft;
    }
  }
}
