import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import '../../../core/theme/aera_colors.dart';
import '../../../core/theme/aera_radii.dart';
import '../../../core/theme/aera_typography.dart';
import '../../../core/widgets/aera_card.dart';
import '../../../core/widgets/aera_metric_card.dart';
import '../data/dashboard_repository.dart';
import '../providers/dashboard_provider.dart';

/// Period chips: label shown -> days sent to the API (the API's allowlist).
const ownerPeriodOptions = <(String, int)>[
  ('1d', 1),
  ('3d', 3),
  ('7d', 7),
  ('30d', 30),
  ('60d', 60),
  ('90d', 90),
  ('6m', 180),
  ('1y', 365),
];

const _noValue = '—';

/// Same output as the other screens' private `_formatMoney` ("USD 142.50").
/// Null or unreadable input shows "—", never a made-up zero.
String formatOwnerMoney(String? minor, String currency) {
  final value = int.tryParse(minor ?? '');
  if (value == null) return _noValue;
  return '$currency ${(value / 100).toStringAsFixed(2)}';
}

/// 0.05 -> "5%", 0.0333 -> "3.3%". Null -> "—".
String ownerCallbackRateText(double? rate) {
  if (rate == null) return _noValue;
  final text = (rate * 100).toStringAsFixed(1);
  return '${text.endsWith('.0') ? text.substring(0, text.length - 2) : text}%';
}

String ownerPeriodLabel(int days) => switch (days) {
  1 => 'Today so far',
  180 => 'Last 6 months',
  365 => 'Last year',
  _ => 'Last $days days',
};

String _plural(int n, String one, String many) => n == 1 ? one : many;

/// The owner's five numbers plus money by technician. Watches only the
/// owner-summary providers, so it must be built for OWNER only.
class OwnerNumbersSection extends ConsumerWidget {
  const OwnerNumbersSection({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final days = ref.watch(ownerSummaryDaysProvider);
    final summaryAsync = ref.watch(ownerSummaryProvider(days));

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          'YOUR NUMBERS',
          style: AeraTypography.labelUpper.copyWith(fontSize: 10),
        ),
        const SizedBox(height: 2),
        Text(
          ownerPeriodLabel(days),
          style: AeraTypography.h3.copyWith(fontSize: 16),
        ),
        const SizedBox(height: 10),
        SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          child: Row(
            children: [
              for (final (label, value) in ownerPeriodOptions)
                Padding(
                  padding: const EdgeInsets.only(right: 8),
                  child: _periodChip(ref, label, value, days == value),
                ),
            ],
          ),
        ),
        const SizedBox(height: 12),
        summaryAsync.when(
          loading: () => const Padding(
            padding: EdgeInsets.symmetric(vertical: 24),
            child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
          ),
          error: (_, _) => AeraCard(
            padding: const EdgeInsets.all(12),
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    'Could not load your numbers.',
                    style: AeraTypography.bodySm.copyWith(
                      color: AeraColors.danger,
                    ),
                  ),
                ),
                TextButton(
                  onPressed: () => ref.invalidate(ownerSummaryProvider(days)),
                  child: const Text('Retry'),
                ),
              ],
            ),
          ),
          data: (summary) => _numbers(context, summary),
        ),
        const SizedBox(height: 20),
      ],
    );
  }

  Widget _periodChip(WidgetRef ref, String label, int value, bool selected) {
    return ChoiceChip(
      label: Text(label),
      selected: selected,
      onSelected: (_) =>
          ref.read(ownerSummaryDaysProvider.notifier).state = value,
      selectedColor: AeraColors.accentSoft,
      backgroundColor: AeraColors.surface,
      labelStyle: AeraTypography.label.copyWith(
        color: selected ? AeraColors.accent : AeraColors.ink,
        fontWeight: selected ? FontWeight.w700 : FontWeight.w500,
      ),
      side: BorderSide(color: selected ? AeraColors.accent : AeraColors.line),
      shape: RoundedRectangleBorder(borderRadius: AeraRadii.borderFull),
    );
  }

  Widget _numbers(BuildContext context, OwnerSummary s) {
    final jobs = s.completedJobs;
    const noJobsText = 'No jobs finished';
    final techRows = [
      ...s.technicians,
      if (s.unassigned.collectedMinor != '0' ||
          s.unassigned.jobsCompleted > 0 ||
          s.unassigned.callbacksAttributed > 0)
        s.unassigned,
    ];

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        // Money-valued cards get the full width so long amounts fit.
        AeraMetricCard(
          label: 'Money collected',
          value: formatOwnerMoney(s.collectedMinor, s.currency),
          sublabel: 'after refunds',
          icon: Icons.payments_outlined,
        ),
        const SizedBox(height: 10),
        AeraMetricCard(
          label: 'Average job',
          value: formatOwnerMoney(s.averageTicketMinor, s.currency),
          sublabel: s.averageTicketMinor == null
              ? 'No jobs finished in this period'
              : '$jobs ${_plural(jobs, 'job', 'jobs')} finished',
          icon: Icons.receipt_long_outlined,
        ),
        const SizedBox(height: 10),
        Row(
          children: [
            Expanded(
              child: AeraMetricCard(
                label: 'Callbacks',
                value: ownerCallbackRateText(s.callbackRate),
                sublabel: s.callbackRate == null
                    ? noJobsText
                    : '${s.callbacks} of $jobs ${_plural(jobs, 'job', 'jobs')}',
                icon: Icons.replay_outlined,
              ),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: AeraMetricCard(
                label: 'Agreements renewing',
                value: s.renewalsDue.toString(),
                sublabel: 'next 30 days',
                icon: Icons.event_repeat_outlined,
              ),
            ),
          ],
        ),
        const SizedBox(height: 10),
        AeraMetricCard(
          label: 'Quotes waiting',
          value: s.unsoldQuotesCount.toString(),
          sublabel: s.unsoldQuotesCount == 0
              ? 'Nothing waiting right now'
              : '${formatOwnerMoney(s.unsoldQuotesValueMinor, s.currency)} waiting now',
          icon: Icons.request_quote_outlined,
          onTap: () => context.push('/quote-follow-ups'),
        ),
        if (s.excludedOtherCurrencyCount > 0) ...[
          const SizedBox(height: 8),
          Text(
            'Not counted: ${s.excludedOtherCurrencyCount} '
            '${_plural(s.excludedOtherCurrencyCount, 'item', 'items')} '
            'in another currency.',
            style: AeraTypography.bodySm.copyWith(fontSize: 12),
          ),
        ],
        const SizedBox(height: 16),
        Text(
          'Money collected by technician',
          style: AeraTypography.h3.copyWith(fontSize: 15),
        ),
        const SizedBox(height: 8),
        if (techRows.isEmpty)
          Text('Nothing collected in this period', style: AeraTypography.bodySm)
        else
          AeraCard(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 6),
            child: Column(
              children: [
                for (var i = 0; i < techRows.length; i++) ...[
                  if (i > 0) const Divider(height: 1, color: AeraColors.line),
                  _techRow(techRows[i], s.currency),
                ],
              ],
            ),
          ),
      ],
    );
  }

  Widget _techRow(OwnerRevenueRow row, String currency) {
    final n = row.callbacksAttributed;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 10),
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  row.name,
                  style: AeraTypography.bodyMedium.copyWith(
                    color: AeraColors.ink,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                const SizedBox(height: 2),
                Text(
                  '${row.jobsCompleted} ${_plural(row.jobsCompleted, 'job', 'jobs')}'
                  ' · $n ${_plural(n, 'callback', 'callbacks')}',
                  style: AeraTypography.bodySm.copyWith(fontSize: 12),
                ),
              ],
            ),
          ),
          Text(
            formatOwnerMoney(row.collectedMinor, currency),
            style: AeraTypography.bodyMedium.copyWith(
              color: AeraColors.ink,
              fontWeight: FontWeight.w700,
            ),
          ),
        ],
      ),
    );
  }
}
