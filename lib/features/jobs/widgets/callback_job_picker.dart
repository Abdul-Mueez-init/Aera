import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/intl.dart';
import '../../../core/network/api_response.dart';
import '../../../core/theme/aera_colors.dart';
import '../../../core/theme/aera_radii.dart';
import '../../../core/theme/aera_typography.dart';
import '../../customers/data/customers_repository.dart';
import '../providers/jobs_provider.dart';

const callbackPickerQuestion = 'Is this a callback for an earlier job?';
const callbackNoneLabel = 'No — this is a new job';

/// Plain-words text for the backend's callback/customer-lock error codes,
/// or null when [code] is not one of them (caller keeps its own handling).
String? jobCallbackErrorMessage(String code) => switch (code) {
  'JOB_CALLBACK_SELF' => "A job can't be a callback of itself.",
  'JOB_CALLBACK_NOT_FOUND' =>
    "We couldn't find that earlier job. Please pick it again.",
  'JOB_CALLBACK_CUSTOMER_MISMATCH' =>
    'That earlier job belongs to a different customer.',
  'JOB_CALLBACK_NOT_COMPLETED' =>
    'A callback can only be for a job that is already completed.',
  'JOB_CUSTOMER_LOCKED' =>
    "This job already has quotes, an invoice or customer link access, so its customer can't be changed.",
  _ => null,
};

/// True for the four codes that mean the chosen earlier job is not usable.
bool isJobCallbackLinkError(String code) =>
    code.startsWith('JOB_CALLBACK_') && jobCallbackErrorMessage(code) != null;

/// Optional "is this a callback?" field for the office job form.
///
/// Stateless: the form owns the selection and must set it to null whenever
/// the customer changes.
class CallbackJobPicker extends ConsumerWidget {
  const CallbackJobPicker({
    super.key,
    required this.customerId,
    required this.selectedJobId,
    required this.onChanged,
  });

  final String? customerId;
  final String? selectedJobId;
  final ValueChanged<String?> onChanged;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final id = customerId;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          callbackPickerQuestion,
          style: AeraTypography.h3.copyWith(fontSize: 15),
        ),
        const SizedBox(height: 10),
        if (id == null)
          Text(
            'Choose a customer first to link an earlier job',
            style: AeraTypography.bodySm,
          )
        else
          ref
              .watch(callbackCandidatesProvider(id))
              .when(
                loading: () => const Padding(
                  padding: EdgeInsets.symmetric(vertical: 8),
                  child: SizedBox(
                    height: 16,
                    width: 16,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  ),
                ),
                error: (error, _) => Text(
                  error is ApiException
                      ? error.message
                      : 'Could not load earlier jobs',
                  style: AeraTypography.bodySm.copyWith(
                    color: AeraColors.danger,
                  ),
                ),
                data: (jobs) {
                  if (jobs.isEmpty) {
                    return Text(
                      'No completed jobs for this customer yet',
                      style: AeraTypography.bodySm,
                    );
                  }
                  final current = jobs.any((j) => j.id == selectedJobId)
                      ? selectedJobId
                      : null;
                  return DropdownButtonFormField<String?>(
                    // Keyed by customer AND selection: the field keeps its own value after
                    // first build, so a programmatic reset must rebuild it.
                    key: ValueKey('callback-picker-$id-$current'),
                    initialValue: current,
                    isExpanded: true,
                    decoration: InputDecoration(
                      filled: true,
                      fillColor: AeraColors.surface,
                      contentPadding: const EdgeInsets.symmetric(
                        horizontal: 14,
                        vertical: 10,
                      ),
                      border: OutlineInputBorder(
                        borderRadius: AeraRadii.borderMd,
                        borderSide: const BorderSide(color: AeraColors.line),
                      ),
                    ),
                    items: [
                      const DropdownMenuItem<String?>(
                        value: null,
                        child: Text(callbackNoneLabel),
                      ),
                      ...jobs.map(
                        (j) => DropdownMenuItem<String?>(
                          value: j.id,
                          child: Text(
                            callbackJobLabel(j),
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                      ),
                    ],
                    onChanged: onChanged,
                  );
                },
              ),
      ],
    );
  }
}

/// "#42 · Mar 3, 2026 · AC Repair" — completion date, else created date.
String callbackJobLabel(CustomerJob job) {
  final date = DateFormat('MMM d, y').format(job.completedAt ?? job.createdAt);
  return '#${job.jobNumber} · $date · ${job.serviceType}';
}
