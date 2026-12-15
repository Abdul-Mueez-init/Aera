import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../../core/network/api_response.dart';
import '../../../core/theme/aera_colors.dart';
import '../../../core/theme/aera_typography.dart';
import '../../../core/widgets/aera_card.dart';
import '../data/jobs_repository.dart';
import '../providers/jobs_provider.dart';
import 'callback_job_picker.dart';

/// Who may see/edit the callback link and when. Office roles only, and never
/// on completed/cancelled jobs (the API answers JOB_IMMUTABLE for those).
bool canEditJobCallback({required String? role, required String status}) =>
    (role == 'OWNER' || role == 'DISPATCHER') &&
    status != 'COMPLETED' &&
    status != 'CANCELLED';

/// "Callback of #42" with Change / Clear, or "Not a callback" with a link
/// action. Saves immediately on choice; the server re-validates (JOB_CALLBACK_*).
class JobCallbackCard extends ConsumerStatefulWidget {
  const JobCallbackCard({super.key, required this.job});

  final Job job;

  @override
  ConsumerState<JobCallbackCard> createState() => _JobCallbackCardState();
}

class _JobCallbackCardState extends ConsumerState<JobCallbackCard> {
  bool _editing = false;
  bool _saving = false;

  void _toast(String message) {
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(SnackBar(content: Text(message)));
  }

  Future<void> _save(String? callbackOfJobId) async {
    if (_saving) return;
    final job = widget.job;
    if (callbackOfJobId == job.callbackOfJobId) {
      setState(() => _editing = false);
      return;
    }
    setState(() => _saving = true);
    try {
      await ref
          .read(jobsRepositoryProvider)
          .updateJobCallback(job.id, callbackOfJobId);
      ref.invalidate(jobDetailProvider(job.id));
      if (!mounted) return;
      setState(() => _editing = false);
      _toast(
        callbackOfJobId == null
            ? 'Callback link removed'
            : 'Callback link saved',
      );
    } on ApiException catch (e) {
      if (!mounted) return;
      if (isJobCallbackLinkError(e.code)) {
        ref.invalidate(callbackCandidatesProvider(job.customer.id));
      }
      if (e.statusCode == 409) {
        // e.g. the job was completed/changed elsewhere: show fresh state.
        ref.invalidate(jobDetailProvider(job.id));
      }
      _toast(jobCallbackErrorMessage(e.code) ?? e.message);
    } catch (_) {
      if (mounted) _toast('Could not update callback');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  Widget _current(String originalId) {
    final original = ref.watch(jobDetailProvider(originalId));
    final text = original.when(
      data: (j) => 'Callback of #${j.jobNumber}',
      loading: () => 'Callback of an earlier job…',
      error: (_, _) => 'Callback of an earlier job',
    );
    return Text(
      text,
      style: AeraTypography.bodyMedium.copyWith(
        color: AeraColors.ink,
        fontWeight: FontWeight.w600,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final job = widget.job;
    final linkedId = job.callbackOfJobId;

    return AeraCard(
      padding: const EdgeInsets.all(16),
      child: _editing
          ? Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                CallbackJobPicker(
                  customerId: job.customer.id,
                  selectedJobId: linkedId,
                  onChanged: _saving ? (_) {} : _save,
                ),
                Align(
                  alignment: Alignment.centerRight,
                  child: TextButton(
                    onPressed: _saving
                        ? null
                        : () => setState(() => _editing = false),
                    child: const Text('Cancel'),
                  ),
                ),
              ],
            )
          : Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  'Callback',
                  style: AeraTypography.h3.copyWith(fontSize: 15),
                ),
                const SizedBox(height: 8),
                if (linkedId != null)
                  _current(linkedId)
                else
                  Text('Not a callback', style: AeraTypography.bodySm),
                const SizedBox(height: 4),
                Row(
                  children: [
                    TextButton(
                      onPressed: _saving
                          ? null
                          : () => setState(() => _editing = true),
                      child: Text(
                        linkedId == null ? 'Link an earlier job' : 'Change',
                      ),
                    ),
                    if (linkedId != null)
                      TextButton(
                        onPressed: _saving ? null : () => _save(null),
                        child: const Text('Clear'),
                      ),
                  ],
                ),
              ],
            ),
    );
  }
}
