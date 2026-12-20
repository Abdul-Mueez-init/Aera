import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../core/theme/aera_colors.dart';
import '../../core/theme/aera_radii.dart';
import '../../core/theme/aera_typography.dart';
import '../../core/widgets/aera_button.dart';
import '../../core/widgets/aera_card.dart';
import '../../core/widgets/aera_metric_card.dart';
import '../../core/widgets/aera_status_chip.dart';
import 'data/dashboard_repository.dart';
import 'providers/dashboard_provider.dart';
import 'widgets/owner_numbers_section.dart';

String _plural(int n, String one, String many) => n == 1 ? one : many;

/// OWNER only: what the AI phone agent did for this shop. Every number comes
/// from the shop's own Aera records. There is no call log, so this never
/// shows "calls answered": it shows the requests the AI wrote down.
class AgentProofScreen extends ConsumerWidget {
  const AgentProofScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final days = ref.watch(agentProofDaysProvider);
    final proofAsync = ref.watch(agentProofProvider(days));

    return Scaffold(
      backgroundColor: AeraColors.canvas,
      appBar: AppBar(title: const Text('What your AI took')),
      body: ListView(
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
        children: [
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
          proofAsync.when(
            loading: () => const Padding(
              padding: EdgeInsets.symmetric(vertical: 24),
              child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
            ),
            error: (_, _) => AeraCard(
              padding: const EdgeInsets.all(12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    'Could not load these numbers.',
                    style: AeraTypography.bodySm.copyWith(
                      color: AeraColors.danger,
                    ),
                  ),
                  const SizedBox(height: 10),
                  AeraButton(
                    text: 'Try again',
                    variant: AeraButtonVariant.outline,
                    onPressed: () => ref.invalidate(agentProofProvider(days)),
                  ),
                ],
              ),
            ),
            data: (proof) => _content(proof),
          ),
        ],
      ),
    );
  }

  Widget _periodChip(WidgetRef ref, String label, int value, bool selected) {
    return ChoiceChip(
      label: Text(label),
      selected: selected,
      onSelected: (_) =>
          ref.read(agentProofDaysProvider.notifier).state = value,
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

  Widget _content(AgentProof p) {
    if (p.requestsTakenByAi == 0) {
      return _emptyState(p);
    }
    final converted = p.requestsConverted;
    final paid = p.paymentsCount;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        AeraMetricCard(
          label: 'Requests your AI took',
          value: p.requestsTakenByAi.toString(),
          sublabel: 'Written down by your AI after a call',
          icon: Icons.phone_in_talk_outlined,
        ),
        const SizedBox(height: 10),
        _triageCard(p.byTriage),
        const SizedBox(height: 10),
        AeraMetricCard(
          label: 'Became jobs',
          value: converted.toString(),
          sublabel: converted == 0
              ? 'No job made from these requests yet'
              : '${p.jobsCompleted} ${_plural(p.jobsCompleted, 'job', 'jobs')} '
                    'finished',
          icon: Icons.assignment_turned_in_outlined,
        ),
        const SizedBox(height: 10),
        AeraMetricCard(
          label: 'Money collected so far',
          value: formatOwnerMoney(p.collectedMinor, p.currency),
          sublabel: paid == 0
              ? 'Nothing paid yet on these requests'
              : 'From $paid ${_plural(paid, 'payment', 'payments')}, '
                    'after refunds',
          icon: Icons.payments_outlined,
        ),
        if (p.excludedOtherCurrencyCount > 0) ...[
          const SizedBox(height: 8),
          Text(
            'Not counted: ${p.excludedOtherCurrencyCount} '
            '${_plural(p.excludedOtherCurrencyCount, 'item', 'items')} '
            'in another currency.',
            style: AeraTypography.bodySm.copyWith(fontSize: 12),
          ),
        ],
        const SizedBox(height: 16),
        Text(
          'These numbers come only from your own Aera records. Aera does not '
          'count every call, only the requests your AI wrote down. Money is '
          'what has been paid so far on jobs from these requests.',
          style: AeraTypography.bodySm.copyWith(fontSize: 12),
        ),
        const SizedBox(height: 24),
      ],
    );
  }

  Widget _emptyState(AgentProof p) {
    final text = p.hasEverTakenRequest
        ? 'Your AI did not take any requests in this period. '
              'Try a longer period.'
        : 'Your AI has not taken any requests yet. When it answers a call and '
              'writes down a request, you will see it here.';
    return AeraCard(
      padding: const EdgeInsets.all(16),
      child: Text(text, style: AeraTypography.bodySm),
    );
  }

  Widget _triageCard(AgentProofTriage t) {
    final rows = <(String, AeraStatusType, int)>[
      ('Safety', AeraStatusType.danger, t.safety),
      ('Urgent', AeraStatusType.warning, t.urgent),
      ('Normal', AeraStatusType.neutral, t.normal),
      if (t.notRecorded > 0)
        ('Not recorded', AeraStatusType.neutral, t.notRecorded),
    ];
    return AeraCard(
      padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            'How urgent the calls were',
            style: AeraTypography.h3.copyWith(fontSize: 15),
          ),
          const SizedBox(height: 8),
          for (final (label, type, count) in rows)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 4),
              child: Row(
                children: [
                  AeraStatusChip(label: label, type: type),
                  const Spacer(),
                  Text(
                    count.toString(),
                    style: AeraTypography.bodyMedium.copyWith(
                      color: AeraColors.ink,
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}
