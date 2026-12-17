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
import '../../core/widgets/aera_status_chip.dart';
import '../../core/widgets/aera_text_field.dart';
import '../../core/widgets/text_prompt_dialog.dart';
import '../auth/providers/auth_provider.dart';
import '../equipment/providers/equipment_provider.dart';
import '../equipment/widgets/job_equipment_section.dart';
import '../jobs/data/jobs_repository.dart';
import '../jobs/providers/jobs_provider.dart';
import 'outbox/job_outbox.dart';
import 'outbox/job_outbox_provider.dart';
import 'outbox/technician_writes.dart';
import 'providers/technician_provider.dart';
import 'providers/technician_read_providers.dart';
import 'technician_job_display.dart';
import 'widgets/pending_updates_banner.dart';

class WorkInProgressScreen extends ConsumerStatefulWidget {
  const WorkInProgressScreen({super.key, required this.jobId});

  final String jobId;

  @override
  ConsumerState<WorkInProgressScreen> createState() =>
      _WorkInProgressScreenState();
}

class _WorkInProgressScreenState extends ConsumerState<WorkInProgressScreen> {
  bool _busy = false;

  void _refreshEverywhere() {
    ref.invalidate(jobDetailProvider(widget.jobId));
    ref.invalidate(jobsListProvider);
    ref.invalidate(technicianTodayProvider);
    ref.invalidate(technicianJobProvider(widget.jobId));
    ref.invalidate(technicianFindingsProvider(widget.jobId));
    ref.invalidate(technicianChangeRequestsProvider(widget.jobId));
    ref.invalidate(jobEquipmentProvider(widget.jobId));
  }

  void _showError(Object error) {
    if (!mounted) return;
    _showMessage(
      writeErrorMessage(
        error,
        fallback: 'Something went wrong. Please try again.',
      ),
    );
  }

  void _showMessage(String message) {
    if (!mounted) return;
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(SnackBar(content: Text(message)));
  }

  String _jobLabel() => outboxJobLabel(
    ref.read(technicianJobProvider(widget.jobId)).valueOrNull?.value,
  );

  /// What the screen does once a write has been through the outbox. A write
  /// that was only queued must NOT refresh the job: offline, the refresh would
  /// fail and replace the whole screen with an error.
  void _afterWrite(OutboxSubmitResult result, {String? sentMessage}) {
    switch (result) {
      case OutboxSent():
        _refreshEverywhere();
        if (sentMessage != null) _showMessage(sentMessage);
      case OutboxQueued():
        _showMessage(kSavedOnPhoneMessage);
      case OutboxFailed():
        // Earlier waiting writes did get through on the way, so refresh.
        _refreshEverywhere();
        _showMessage(kFailedUpdateMessage);
    }
  }

  Future<void> _transition(String status) async {
    setState(() => _busy = true);
    try {
      final result = await ref
          .read(technicianWritesProvider)
          .transitionStatus(
            jobId: widget.jobId,
            jobLabel: _jobLabel(),
            status: status,
          );
      _afterWrite(result);
    } catch (e) {
      _showError(e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _addNote() async {
    final note = await showTextPromptDialog(
      context,
      title: 'Add Field Note',
      hintText: 'What did you observe or do?',
      confirmLabel: 'Save',
      autofocus: true,
    );
    if (note == null || note.isEmpty) return;

    setState(() => _busy = true);
    try {
      final result = await ref
          .read(technicianWritesProvider)
          .addNote(jobId: widget.jobId, jobLabel: _jobLabel(), body: note);
      _afterWrite(result, sentMessage: 'Note added');
    } catch (e) {
      _showError(e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  /// Only office roles type prices; anything else, including a role not yet
  /// known, is treated as a technician.
  bool _canEnterPrices() {
    final role = ref.read(currentRoleProvider);
    return role == 'OWNER' || role == 'DISPATCHER';
  }

  Future<void> _addPart() async {
    final canPrice = _canEnterPrices();
    final nameController = TextEditingController();
    final qtyController = TextEditingController(text: '1');
    final priceController = TextEditingController();

    final result = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        backgroundColor: AeraColors.surface,
        shape: RoundedRectangleBorder(borderRadius: AeraRadii.borderLg),
        title: Text(
          'Log Part Used',
          style: AeraTypography.h3.copyWith(fontSize: 17),
        ),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            AeraTextField(
              label: 'Part name',
              hintText: 'e.g. Capacitor 45/5 MFD',
              controller: nameController,
            ),
            const SizedBox(height: 12),
            AeraTextField(
              label: 'Quantity',
              controller: qtyController,
              keyboardType: const TextInputType.numberWithOptions(
                decimal: true,
              ),
            ),
            if (canPrice) ...[
              const SizedBox(height: 12),
              AeraTextField(
                label: 'Unit price (in whole currency units, e.g. 25.00)',
                hintText: '0.00',
                controller: priceController,
                keyboardType: const TextInputType.numberWithOptions(
                  decimal: true,
                ),
              ),
            ],
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: Text(
              'Cancel',
              style: AeraTypography.bodyMedium.copyWith(
                color: AeraColors.inkSoft,
              ),
            ),
          ),
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: Text(
              'Add',
              style: AeraTypography.bodyMedium.copyWith(
                color: AeraColors.accent,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
        ],
      ),
    );

    if (result != true) return;
    final name = nameController.text.trim();
    final quantity = double.tryParse(qtyController.text.trim());
    final unitPrice = double.tryParse(priceController.text.trim());
    if (name.isEmpty ||
        quantity == null ||
        quantity <= 0 ||
        (canPrice && (unitPrice == null || unitPrice < 0))) {
      _showMessage(
        canPrice
            ? 'Enter a valid part name, quantity, and price'
            : 'Enter a valid part name and quantity',
      );
      return;
    }

    setState(() => _busy = true);
    try {
      final result = await ref
          .read(technicianWritesProvider)
          .addPart(
            jobId: widget.jobId,
            jobLabel: _jobLabel(),
            name: name,
            quantity: quantity,
            unitPriceMinor: canPrice ? (unitPrice! * 100).round() : null,
            currency: 'USD',
          );
      _afterWrite(result, sentMessage: 'Part logged');
    } catch (e) {
      _showError(e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _addFinding() async {
    final summaryController = TextEditingController();
    final workController = TextEditingController();
    final minutesController = TextEditingController();
    var customerVisible = false;

    final result = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          backgroundColor: AeraColors.surface,
          shape: RoundedRectangleBorder(borderRadius: AeraRadii.borderLg),
          title: Text(
            'Add Finding',
            style: AeraTypography.h3.copyWith(fontSize: 17),
          ),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                AeraTextField(
                  label: 'What did you find? (required)',
                  hintText: 'e.g. Compressor seized, refrigerant low',
                  controller: summaryController,
                  maxLines: 3,
                ),
                const SizedBox(height: 12),
                AeraTextField(
                  label: 'Recommended work (optional)',
                  hintText: 'e.g. Replace compressor',
                  controller: workController,
                ),
                const SizedBox(height: 12),
                AeraTextField(
                  label: 'Est. labor minutes (optional)',
                  controller: minutesController,
                  keyboardType: TextInputType.number,
                ),
                CheckboxListTile(
                  value: customerVisible,
                  onChanged: (v) =>
                      setDialogState(() => customerVisible = v ?? false),
                  title: Text(
                    'Share with customer',
                    style: AeraTypography.bodySm,
                  ),
                  subtitle: Text(
                    'Customer-visible findings appear in their portal',
                    style: AeraTypography.label.copyWith(fontSize: 10),
                  ),
                  dense: true,
                  contentPadding: EdgeInsets.zero,
                ),
              ],
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(dialogContext).pop(false),
              child: Text(
                'Cancel',
                style: AeraTypography.bodyMedium.copyWith(
                  color: AeraColors.inkSoft,
                ),
              ),
            ),
            TextButton(
              onPressed: () => Navigator.of(dialogContext).pop(true),
              child: Text(
                'Save',
                style: AeraTypography.bodyMedium.copyWith(
                  color: AeraColors.accent,
                  fontWeight: FontWeight.w700,
                ),
              ),
            ),
          ],
        ),
      ),
    );

    final summary = summaryController.text.trim();
    if (result != true || summary.isEmpty) return;
    final minutes = int.tryParse(minutesController.text.trim());

    setState(() => _busy = true);
    try {
      final result = await ref
          .read(technicianWritesProvider)
          .addFinding(
            jobId: widget.jobId,
            jobLabel: _jobLabel(),
            summary: summary,
            recommendedWork: workController.text,
            estimatedLaborMinutes: minutes,
            customerVisible: customerVisible,
          );
      _afterWrite(result, sentMessage: 'Finding added');
    } catch (e) {
      _showError(e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _requestChange() async {
    final canPrice = _canEnterPrices();
    final reasonController = TextEditingController();
    final descriptionController = TextEditingController();
    final priceController = TextEditingController();

    final result = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        backgroundColor: AeraColors.surface,
        shape: RoundedRectangleBorder(borderRadius: AeraRadii.borderLg),
        title: Text(
          'Request Scope Change',
          style: AeraTypography.h3.copyWith(fontSize: 17),
        ),
        content: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              AeraTextField(
                label: 'Reason (required)',
                hintText: 'e.g. Additional damage found',
                controller: reasonController,
              ),
              const SizedBox(height: 12),
              AeraTextField(
                label: 'Description (required)',
                hintText: 'What extra work is needed?',
                controller: descriptionController,
                maxLines: 3,
              ),
              if (canPrice) ...[
                const SizedBox(height: 12),
                AeraTextField(
                  label: 'Estimated price (e.g. 150.00)',
                  controller: priceController,
                  keyboardType: const TextInputType.numberWithOptions(
                    decimal: true,
                  ),
                ),
              ],
            ],
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: Text(
              'Cancel',
              style: AeraTypography.bodyMedium.copyWith(
                color: AeraColors.inkSoft,
              ),
            ),
          ),
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: Text(
              'Submit',
              style: AeraTypography.bodyMedium.copyWith(
                color: AeraColors.accent,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
        ],
      ),
    );

    final reason = reasonController.text.trim();
    final description = descriptionController.text.trim();
    final price = double.tryParse(priceController.text.trim());
    if (result != true ||
        reason.isEmpty ||
        description.isEmpty ||
        (canPrice && (price == null || price < 0))) {
      if (result == true) {
        _showMessage(
          canPrice
              ? 'Enter a reason, description, and price'
              : 'Enter a reason and description',
        );
      }
      return;
    }

    setState(() => _busy = true);
    try {
      await ref
          .read(jobsRepositoryProvider)
          .createChangeRequest(
            widget.jobId,
            reason: reason,
            description: description,
            estimatedPriceMinor: canPrice ? (price! * 100).round() : null,
            currency: 'USD',
          );
      _refreshEverywhere();
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Change request sent for review')),
        );
      }
    } catch (e) {
      _showError(e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _withdrawChange(String changeRequestId) async {
    setState(() => _busy = true);
    try {
      await ref
          .read(jobsRepositoryProvider)
          .withdrawChangeRequest(widget.jobId, changeRequestId);
      _refreshEverywhere();
    } catch (e) {
      _showError(e);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final jobRead = ref.watch(technicianJobProvider(widget.jobId));
    final jobAsync = jobRead.whenData((read) => read.value);
    final queue = ref.watch(jobOutboxProvider);

    return Scaffold(
      backgroundColor: AeraColors.canvas,
      appBar: const AeraAppBar(
        title: 'Work In Progress',
        subtitle: 'Field Execution',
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
              // Task 1.13c-2a: says when any of this is a saved copy.
              StaleDataBanner(
                reads: [
                  jobRead.valueOrNull,
                  ref
                      .watch(technicianFindingsProvider(widget.jobId))
                      .valueOrNull,
                  ref
                      .watch(technicianChangeRequestsProvider(widget.jobId))
                      .valueOrNull,
                  ref.watch(jobEquipmentProvider(widget.jobId)).valueOrNull,
                ],
              ),
              // Task 1.13b2: writes saved on the phone / that could not be sent.
              PendingUpdatesBanner(jobId: widget.jobId),
              AeraCard(
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      mainAxisAlignment: MainAxisAlignment.spaceBetween,
                      children: [
                        Text(
                          '#${job.jobNumber} · ${job.customer.fullName}',
                          style: AeraTypography.h3.copyWith(fontSize: 16),
                        ),
                        AeraStatusChip(
                          label: jobStatusLabel(
                            technicianJobStatus(job, queue),
                          ),
                          type:
                              technicianJobStatus(job, queue) == 'WAITING_PARTS'
                              ? AeraStatusType.warning
                              : AeraStatusType.inProgress,
                          showDot: true,
                        ),
                      ],
                    ),
                    const SizedBox(height: 6),
                    Text(
                      job.serviceAddress.formatted,
                      style: AeraTypography.bodySm,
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

              // Status controls — same commands job_detail_screen.dart uses,
              // framed for the technician's step-by-step field workflow.
              if (technicianJobStatus(job, queue) == 'IN_PROGRESS')
                AeraButton(
                  text: 'Pause — Waiting on Parts',
                  variant: AeraButtonVariant.secondary,
                  icon: const Icon(
                    Icons.pause_circle_outline,
                    size: 18,
                    color: AeraColors.ink,
                  ),
                  isLoading: _busy,
                  onPressed: _busy ? null : () => _transition('WAITING_PARTS'),
                )
              else if (technicianJobStatus(job, queue) == 'WAITING_PARTS')
                AeraButton(
                  text: 'Resume Work',
                  height: 56,
                  icon: const Icon(
                    Icons.play_arrow,
                    size: 18,
                    color: Colors.white,
                  ),
                  isLoading: _busy,
                  onPressed: _busy ? null : () => _transition('IN_PROGRESS'),
                ),
              const SizedBox(height: 10),

              Row(
                children: [
                  Expanded(
                    child: AeraButton(
                      text: 'Add Evidence',
                      variant: AeraButtonVariant.outline,
                      icon: const Icon(
                        Icons.camera_alt_outlined,
                        size: 18,
                        color: AeraColors.ink,
                      ),
                      onPressed: () => context.push(
                        '/technician/jobs/${widget.jobId}/evidence',
                      ),
                    ),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: AeraButton(
                      text: 'Log Part',
                      variant: AeraButtonVariant.outline,
                      icon: const Icon(
                        Icons.inventory_2_outlined,
                        size: 18,
                        color: AeraColors.ink,
                      ),
                      onPressed: _busy ? null : _addPart,
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 10),
              AeraButton(
                text: 'Add Note',
                variant: AeraButtonVariant.outline,
                icon: const Icon(
                  Icons.note_add_outlined,
                  size: 18,
                  color: AeraColors.ink,
                ),
                onPressed: _busy ? null : _addNote,
              ),
              const SizedBox(height: 10),
              Row(
                children: [
                  Expanded(
                    child: AeraButton(
                      text: 'Add Finding',
                      variant: AeraButtonVariant.outline,
                      icon: const Icon(
                        Icons.fact_check_outlined,
                        size: 18,
                        color: AeraColors.ink,
                      ),
                      onPressed: _busy ? null : _addFinding,
                    ),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: AeraButton(
                      text: 'Request Change',
                      variant: AeraButtonVariant.outline,
                      icon: const Icon(
                        Icons.add_circle_outline,
                        size: 18,
                        color: AeraColors.ink,
                      ),
                      onPressed: _busy ? null : _requestChange,
                    ),
                  ),
                ],
              ),

              // Diagnostic jobs cannot be completed without a finding —
              // surface that requirement before the technician gets the
              // JOB_FINDING_REQUIRED error at completion time.
              if (job.type == 'DIAGNOSTIC')
                ref
                    .watch(technicianFindingsProvider(widget.jobId))
                    .whenData((read) => read.value)
                    .maybeWhen(
                      data: (findings) => findings.isEmpty
                          ? Padding(
                              padding: const EdgeInsets.only(top: 10),
                              child: Container(
                                padding: const EdgeInsets.all(12),
                                decoration: BoxDecoration(
                                  color: AeraColors.warningSoft,
                                  borderRadius: AeraRadii.borderMd,
                                ),
                                child: Text(
                                  'Diagnostic job: add at least one finding before completing.',
                                  style: AeraTypography.bodySm.copyWith(
                                    color: AeraColors.warning,
                                  ),
                                ),
                              ),
                            )
                          : const SizedBox.shrink(),
                      orElse: () => const SizedBox.shrink(),
                    ),

              // Above the history cards, so finishing never means scrolling
              // past everything already logged.
              if (const {
                'IN_PROGRESS',
                'WAITING_PARTS',
              }.contains(technicianJobStatus(job, queue))) ...[
                const SizedBox(height: 14),
                AeraButton(
                  text: 'Complete Job',
                  height: 56,
                  icon: const Icon(
                    Icons.check_circle,
                    size: 18,
                    color: Colors.white,
                  ),
                  onPressed: () =>
                      context.push('/technician/jobs/${widget.jobId}/complete'),
                ),
              ],

              const SizedBox(height: 20),

              // Task 1.3 — equipment at this address, with photo-first "Add unit".
              JobEquipmentSection(jobId: widget.jobId),
              const SizedBox(height: 14),

              // Evidence summary
              AeraCard(
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      'Evidence (${job.photos.length})',
                      style: AeraTypography.h3.copyWith(fontSize: 15),
                    ),
                    const SizedBox(height: 8),
                    if (job.photos.isEmpty)
                      Text('No photos yet', style: AeraTypography.bodySm)
                    else
                      ...job.photos
                          .take(5)
                          .map(
                            (photo) => Padding(
                              padding: const EdgeInsets.only(bottom: 6),
                              child: Row(
                                children: [
                                  Icon(
                                    photo.kind == 'BEFORE'
                                        ? Icons.looks_one_outlined
                                        : photo.kind == 'AFTER'
                                        ? Icons.looks_two_outlined
                                        : Icons.image_outlined,
                                    size: 16,
                                    color: AeraColors.accent,
                                  ),
                                  const SizedBox(width: 8),
                                  Expanded(
                                    child: Text(
                                      '${plainLabel(photo.kind)} · ${photo.caption ?? 'No caption'}',
                                      style: AeraTypography.bodySm.copyWith(
                                        fontSize: 12,
                                      ),
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                    ),
                                  ),
                                  Text(
                                    DateFormat(
                                      'h:mm a',
                                    ).format(photo.createdAt),
                                    style: AeraTypography.label.copyWith(
                                      fontSize: 10,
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

              // Parts summary
              AeraCard(
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      'Parts Used (${job.parts.length})',
                      style: AeraTypography.h3.copyWith(fontSize: 15),
                    ),
                    const SizedBox(height: 8),
                    if (job.parts.isEmpty)
                      Text('No parts logged yet', style: AeraTypography.bodySm)
                    else
                      ...job.parts.map(
                        // No price: technicians never see pricing.
                        (part) => Padding(
                          padding: const EdgeInsets.only(bottom: 6),
                          child: Text(
                            '${part.name} × ${part.quantity.toStringAsFixed(part.quantity == part.quantity.roundToDouble() ? 0 : 2)}',
                            style: AeraTypography.bodySm.copyWith(fontSize: 12),
                          ),
                        ),
                      ),
                  ],
                ),
              ),
              const SizedBox(height: 14),

              // Notes summary
              AeraCard(
                padding: const EdgeInsets.all(16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      'Field Notes (${job.notes.length})',
                      style: AeraTypography.h3.copyWith(fontSize: 15),
                    ),
                    const SizedBox(height: 8),
                    if (job.notes.isEmpty)
                      Text('No notes yet', style: AeraTypography.bodySm)
                    else
                      ...job.notes
                          .take(3)
                          .map(
                            (note) => Padding(
                              padding: const EdgeInsets.only(bottom: 8),
                              child: Container(
                                padding: const EdgeInsets.all(12),
                                decoration: BoxDecoration(
                                  color: AeraColors.surfaceContainerLow,
                                  borderRadius: AeraRadii.borderMd,
                                ),
                                child: Text(
                                  note.body,
                                  style: AeraTypography.bodySm.copyWith(
                                    fontSize: 12,
                                  ),
                                ),
                              ),
                            ),
                          ),
                  ],
                ),
              ),
              const SizedBox(height: 14),

              // Findings (Phase 6.3)
              ref
                  .watch(technicianFindingsProvider(widget.jobId))
                  .whenData((read) => read.value)
                  .when(
                    loading: () => const SizedBox.shrink(),
                    error: (_, _) => const SizedBox.shrink(),
                    data: (findings) => AeraCard(
                      padding: const EdgeInsets.all(16),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            'Findings (${findings.length})',
                            style: AeraTypography.h3.copyWith(fontSize: 15),
                          ),
                          const SizedBox(height: 8),
                          if (findings.isEmpty)
                            Text(
                              'No findings recorded',
                              style: AeraTypography.bodySm,
                            )
                          else
                            ...findings.map(
                              (finding) => Padding(
                                padding: const EdgeInsets.only(bottom: 8),
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Text(
                                      finding.summary,
                                      style: AeraTypography.bodySm.copyWith(
                                        fontSize: 12,
                                        fontWeight: FontWeight.w600,
                                      ),
                                    ),
                                    if (finding.recommendedWork != null)
                                      Text(
                                        '→ ${finding.recommendedWork}',
                                        style: AeraTypography.bodySm.copyWith(
                                          fontSize: 11,
                                          color: AeraColors.inkSoft,
                                        ),
                                      ),
                                    Text(
                                      '${finding.customerVisible ? 'Shared with customer' : 'Internal'} · ${DateFormat('MMM d, h:mm a').format(finding.createdAt)}',
                                      style: AeraTypography.label.copyWith(
                                        fontSize: 10,
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                            ),
                        ],
                      ),
                    ),
                  ),
              const SizedBox(height: 14),

              // Change requests (Phase 6.5)
              ref
                  .watch(technicianChangeRequestsProvider(widget.jobId))
                  .whenData((read) => read.value)
                  .when(
                    loading: () => const SizedBox.shrink(),
                    error: (_, _) => const SizedBox.shrink(),
                    data: (requests) => AeraCard(
                      padding: const EdgeInsets.all(16),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            'Change Requests (${requests.length})',
                            style: AeraTypography.h3.copyWith(fontSize: 15),
                          ),
                          const SizedBox(height: 8),
                          if (requests.isEmpty)
                            Text(
                              'No change requests',
                              style: AeraTypography.bodySm,
                            )
                          else
                            ...requests.map(
                              (cr) => Padding(
                                padding: const EdgeInsets.only(bottom: 8),
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Row(
                                      mainAxisAlignment:
                                          MainAxisAlignment.spaceBetween,
                                      children: [
                                        Expanded(
                                          child: Text(
                                            cr.reason,
                                            style: AeraTypography.bodySm
                                                .copyWith(
                                                  fontSize: 12,
                                                  fontWeight: FontWeight.w600,
                                                ),
                                          ),
                                        ),
                                        AeraStatusChip(
                                          label: cr.status,
                                          type: cr.status == 'OPEN'
                                              ? AeraStatusType.warning
                                              : cr.status == 'QUOTED' ||
                                                    cr.authorizedBy != null
                                              ? AeraStatusType.completed
                                              : AeraStatusType.inProgress,
                                        ),
                                      ],
                                    ),
                                    Text(
                                      cr.description,
                                      style: AeraTypography.bodySm.copyWith(
                                        fontSize: 11,
                                        color: AeraColors.inkSoft,
                                      ),
                                      maxLines: 2,
                                      overflow: TextOverflow.ellipsis,
                                    ),
                                    if (cr.isOpen)
                                      Align(
                                        alignment: Alignment.centerRight,
                                        child: TextButton(
                                          onPressed: _busy
                                              ? null
                                              : () => _withdrawChange(cr.id),
                                          child: Text(
                                            'Withdraw',
                                            style: AeraTypography.label
                                                .copyWith(
                                                  color: AeraColors.danger,
                                                ),
                                          ),
                                        ),
                                      ),
                                  ],
                                ),
                              ),
                            ),
                        ],
                      ),
                    ),
                  ),
              const SizedBox(height: 24),
            ],
          ),
        ),
      ),
    );
  }
}
