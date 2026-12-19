import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import '../../../core/theme/aera_colors.dart';
import '../../../core/theme/aera_typography.dart';
import '../../../core/widgets/aera_card.dart';
import '../../auth/providers/auth_provider.dart';
import '../providers/get_started_provider.dart';

/// "Get started" card for a new company. Shows only real progress and
/// disappears once every core step is done. It is silent while loading and on
/// error: it is a nicety, never a reason to show an error on the dashboard.
///
/// Below the core steps sit optional shortcuts (prices, accounting). They have
/// no done state, are not counted, and never keep the card on screen.
class GetStartedChecklist extends ConsumerWidget {
  const GetStartedChecklist({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final role = ref.watch(currentRoleProvider);
    final isOwner = role == 'OWNER';
    final isDispatcher = role == 'DISPATCHER';
    final cancelled = ref.watch(companyCancelledProvider);
    final progress = ref.watch(getStartedProvider).valueOrNull;

    // Hide while loading, once complete, when a probe failed (unknown:
    // never present a failed check as "not started"), and for a cancelled
    // (read-only) company, which cannot add anything.
    if (cancelled ||
        progress == null ||
        progress.isUnknown ||
        progress.isComplete(needsTechnician: isOwner)) {
      return const SizedBox.shrink();
    }

    Future<void> open(String path) async {
      await context.push<void>(path);
      // Coming back: re-check what the user just did.
      if (!context.mounted) return;
      ref.invalidate(getStartedProvider);
    }

    final steps = <_Step>[
      _Step(
        title: 'Add or import your customers',
        done: progress.hasCustomer ?? false,
        // The Customers tab has the Add button and the Import button.
        onTap: () => context.go('/customers'),
      ),
      _Step(
        title: 'Create your first job',
        done: progress.hasJob ?? false,
        onTap: () => open('/create-job'),
      ),
      if (isOwner)
        _Step(
          title: 'Invite a technician',
          done: progress.hasTechnician ?? false,
          onTap: () => open('/team'),
        ),
    ];
    final doneCount = steps.where((s) => s.done).length;

    // Optional shortcuts, shown only to roles that may open the screen:
    // the pricebook is owner/dispatcher, accounting is OWNER-only (the route
    // guard would turn anyone else away).
    final optionalRows = <_OptionalRow>[
      if (isOwner || isDispatcher)
        _OptionalRow(
          title: 'Check your prices',
          icon: Icons.sell_outlined,
          onTap: () => context.push<void>('/pricebook'),
        ),
      if (isOwner)
        _OptionalRow(
          title: 'Connect QuickBooks or Xero (optional)',
          icon: Icons.sync_alt,
          onTap: () => context.push<void>('/accounting'),
        ),
    ];

    return Padding(
      padding: const EdgeInsets.only(bottom: 16),
      child: AeraCard(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    'Get started',
                    style: AeraTypography.h3.copyWith(
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
                Text(
                  '$doneCount of ${steps.length}',
                  style: AeraTypography.label.copyWith(
                    color: AeraColors.outline,
                  ),
                ),
              ],
            ),
            const SizedBox(height: 4),
            Text(
              'A few steps to get your company running in Aera.',
              style: AeraTypography.bodySm.copyWith(color: AeraColors.inkSoft),
            ),
            const SizedBox(height: 8),
            for (final step in steps) _StepRow(step: step),
            if (optionalRows.isNotEmpty) ...[
              const Divider(height: 16, color: AeraColors.line),
              for (final row in optionalRows) _OptionalRowTile(row: row),
            ],
          ],
        ),
      ),
    );
  }
}

class _Step {
  const _Step({required this.title, required this.done, required this.onTap});

  final String title;
  final bool done;
  final VoidCallback onTap;
}

/// Smallest comfortable touch target (gloves, one hand).
const double _kMinRowHeight = 48;

class _OptionalRow {
  const _OptionalRow({
    required this.title,
    required this.icon,
    required this.onTap,
  });

  final String title;
  final IconData icon;
  final VoidCallback onTap;
}

class _StepRow extends StatelessWidget {
  const _StepRow({required this.step});

  final _Step step;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: step.done ? null : step.onTap,
      child: ConstrainedBox(
        constraints: const BoxConstraints(minHeight: _kMinRowHeight),
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 8),
          child: Row(
            children: [
              Icon(
                step.done ? Icons.check_circle : Icons.radio_button_unchecked,
                size: 22,
                color: step.done ? AeraColors.success : AeraColors.outline,
                semanticLabel: step.done ? 'Done' : 'Not done',
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Text(
                  step.title,
                  style: AeraTypography.bodySm.copyWith(
                    fontWeight: FontWeight.w600,
                    decoration: step.done ? TextDecoration.lineThrough : null,
                    color: step.done ? AeraColors.outline : AeraColors.ink,
                  ),
                ),
              ),
              if (!step.done)
                const Icon(
                  Icons.chevron_right,
                  size: 20,
                  color: AeraColors.outline,
                ),
            ],
          ),
        ),
      ),
    );
  }
}

/// An optional shortcut: always tappable, never ticked.
class _OptionalRowTile extends StatelessWidget {
  const _OptionalRowTile({required this.row});

  final _OptionalRow row;

  @override
  Widget build(BuildContext context) {
    return InkWell(
      onTap: row.onTap,
      child: ConstrainedBox(
        constraints: const BoxConstraints(minHeight: _kMinRowHeight),
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 8),
          child: Row(
            children: [
              Icon(row.icon, size: 22, color: AeraColors.accent),
              const SizedBox(width: 12),
              Expanded(
                child: Text(
                  row.title,
                  style: AeraTypography.bodySm.copyWith(
                    fontWeight: FontWeight.w600,
                    color: AeraColors.ink,
                  ),
                ),
              ),
              const Icon(
                Icons.chevron_right,
                size: 20,
                color: AeraColors.outline,
              ),
            ],
          ),
        ),
      ),
    );
  }
}
