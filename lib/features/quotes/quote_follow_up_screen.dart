import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/theme/aera_colors.dart';
import '../../core/theme/aera_spacing.dart';
import '../../core/theme/aera_typography.dart';
import '../../core/widgets/aera_card.dart';
import '../auth/providers/auth_provider.dart';
import '../dashboard/widgets/owner_numbers_section.dart' show formatOwnerMoney;
import '../jobs/providers/jobs_provider.dart';
import 'data/quote_follow_up_repository.dart';
import 'providers/quote_follow_up_provider.dart';
import 'providers/quotes_provider.dart';

/// An expiry this many calendar days away (or closer) is worth showing.
const _expirySoonDays = 7;

String followUpAgeText(FollowUpKind kind, int days) {
  final unit = days == 1 ? 'day' : 'days';
  return switch (kind) {
    FollowUpKind.waiting => days == 0 ? 'Sent today' : 'Waiting $days $unit',
    FollowUpKind.approvedUninvoiced =>
      days == 0 ? 'Approved today' : 'Approved $days $unit ago',
  };
}

/// Null when there is no expiry or it is not close yet.
String? followUpExpiryText(DateTime? expiresAt, DateTime now) {
  if (expiresAt == null) return null;
  if (!expiresAt.isAfter(now)) return 'Expired';
  // Compare calendar dates in UTC so a clock change cannot lose a day.
  final days = DateTime.utc(
    expiresAt.year,
    expiresAt.month,
    expiresAt.day,
  ).difference(DateTime.utc(now.year, now.month, now.day)).inDays;
  if (days > _expirySoonDays) return null;
  if (days == 0) return 'Expires today';
  return 'Expires in $days ${days == 1 ? 'day' : 'days'}';
}

/// "Quotes to follow up". Read-only: nothing is sent or changed from here.
class QuoteFollowUpScreen extends ConsumerWidget {
  const QuoteFollowUpScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final role = ref.watch(currentRoleProvider);
    final canSee = role == 'OWNER' || role == 'DISPATCHER';

    return Scaffold(
      backgroundColor: AeraColors.canvas,
      appBar: AppBar(title: const Text('Quotes to follow up')),
      // The provider is only watched for managers, so nobody else causes a
      // request for pricing data.
      body: SafeArea(child: canSee ? const _Queue() : const SizedBox.shrink()),
    );
  }
}

class _Queue extends ConsumerWidget {
  const _Queue();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    return ref
        .watch(quoteFollowUpProvider)
        .when(
          loading: () => const Center(child: CircularProgressIndicator()),
          error: (_, _) => Center(
            child: Padding(
              padding: const EdgeInsets.all(AeraSpacing.s6),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  const Text(
                    'Could not load your quotes to follow up.',
                    textAlign: TextAlign.center,
                  ),
                  const SizedBox(height: AeraSpacing.s4),
                  FilledButton(
                    onPressed: () => ref.invalidate(quoteFollowUpProvider),
                    child: const Text('Retry'),
                  ),
                ],
              ),
            ),
          ),
          data: (queue) => RefreshIndicator(
            onRefresh: () => ref.refresh(quoteFollowUpProvider.future),
            child: ListView(
              physics: const AlwaysScrollableScrollPhysics(),
              padding: const EdgeInsets.all(AeraSpacing.s4),
              children: [
                if (queue.waiting.count == 0 &&
                    queue.approvedUninvoiced.count == 0)
                  Padding(
                    padding: const EdgeInsets.symmetric(
                      vertical: AeraSpacing.s12,
                    ),
                    child: Text(
                      'No quotes need follow-up.',
                      textAlign: TextAlign.center,
                      style: AeraTypography.bodyMedium,
                    ),
                  )
                else ...[
                  _Section(
                    kind: FollowUpKind.waiting,
                    bucket: queue.waiting,
                    title: 'Waiting for an answer',
                    emptyText: 'No quotes waiting for an answer.',
                  ),
                  const SizedBox(height: AeraSpacing.s6),
                  _Section(
                    kind: FollowUpKind.approvedUninvoiced,
                    bucket: queue.approvedUninvoiced,
                    title: 'Approved — send the invoice',
                    emptyText: 'No approved quotes need an invoice.',
                  ),
                ],
              ],
            ),
          ),
        );
  }
}

class _Section extends ConsumerStatefulWidget {
  const _Section({
    required this.kind,
    required this.bucket,
    required this.title,
    required this.emptyText,
  });

  final FollowUpKind kind;
  final FollowUpBucket bucket;
  final String title;
  final String emptyText;

  @override
  ConsumerState<_Section> createState() => _SectionState();
}

class _SectionState extends ConsumerState<_Section> {
  bool _loadingMore = false;

  Future<void> _showMore() async {
    setState(() => _loadingMore = true);
    try {
      await ref.read(quoteFollowUpProvider.notifier).loadMore(widget.kind);
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Could not load more. Try again.')),
        );
      }
    } finally {
      if (mounted) setState(() => _loadingMore = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final bucket = widget.bucket;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text(widget.title, style: AeraTypography.h3),
        if (bucket.count > 0) ...[
          const SizedBox(height: AeraSpacing.s1),
          Text(
            '${bucket.count} ${bucket.count == 1 ? 'quote' : 'quotes'}',
            style: AeraTypography.bodySm,
          ),
          // One line per currency: different currencies are never added up.
          for (final total in bucket.totals)
            Text(
              '${formatOwnerMoney(total.totalValueMinor, total.currency)} total',
              style: AeraTypography.bodySm,
            ),
        ],
        const SizedBox(height: AeraSpacing.s3),
        if (bucket.count == 0)
          Text(widget.emptyText, style: AeraTypography.bodySm),
        for (final row in bucket.items)
          Padding(
            padding: const EdgeInsets.only(bottom: AeraSpacing.s3),
            child: _Row(kind: widget.kind, row: row),
          ),
        if (bucket.hasMore)
          TextButton(
            onPressed: _loadingMore ? null : _showMore,
            child: Text(_loadingMore ? 'Loading…' : 'Show more'),
          ),
      ],
    );
  }
}

class _Row extends ConsumerWidget {
  const _Row({required this.kind, required this.row});

  final FollowUpKind kind;
  final FollowUpRow row;

  /// Opens a detail screen with fresh data, then re-reads the queue on the
  /// way back because the quote may have been approved or invoiced.
  Future<void> _open(BuildContext context, WidgetRef ref, String path) async {
    ref.invalidate(quoteDetailProvider(row.quoteId));
    final jobId = row.jobId;
    if (jobId != null) ref.invalidate(jobDetailProvider(jobId));
    await context.push(path);
    if (context.mounted) ref.invalidate(quoteFollowUpProvider);
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final jobId = row.jobId;
    final isWaiting = kind == FollowUpKind.waiting;
    final expiry = isWaiting
        ? followUpExpiryText(row.expiresAt, DateTime.now())
        : null;
    final numbers = [
      if (row.jobNumber != null) 'Job #${row.jobNumber}',
      if (row.requestNumber != null) 'Request #${row.requestNumber}',
    ].join(' · ');
    final quotePath = '/quotes/${row.quoteId}';
    // An approved row with a job means that job is finished, and the job
    // screen is where its invoice is created.
    final tapPath = !isWaiting && jobId != null ? '/jobs/$jobId' : quotePath;

    return AeraCard(
      padding: const EdgeInsets.all(AeraSpacing.s4),
      onTap: () => _open(context, ref, tapPath),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(row.customerName, style: AeraTypography.h3),
          const SizedBox(height: AeraSpacing.s1),
          Text(
            formatOwnerMoney(row.totalMinor, row.currency),
            style: AeraTypography.body.copyWith(fontWeight: FontWeight.w700),
          ),
          const SizedBox(height: AeraSpacing.s2),
          Text(
            followUpAgeText(kind, row.daysWaiting),
            style: AeraTypography.bodySm,
          ),
          if (numbers.isNotEmpty) Text(numbers, style: AeraTypography.bodySm),
          if (expiry != null)
            Text(
              expiry,
              style: AeraTypography.bodySm.copyWith(color: AeraColors.warning),
            ),
          const SizedBox(height: AeraSpacing.s2),
          if (!isWaiting)
            Text(
              jobId != null
                  ? 'Job finished. Tap to open the job and create the invoice.'
                  : 'No job yet, so it cannot be invoiced. '
                        'Tap to open the quote.',
              style: AeraTypography.bodySm,
            )
          else if (jobId != null)
            // The portal link is sent from the job screen's existing card.
            TextButton(
              onPressed: () => _open(context, ref, '/jobs/$jobId'),
              child: const Text('Open job to send portal link'),
            )
          else
            Text(
              'No job yet, so there is no portal link to send from the app.',
              style: AeraTypography.bodySm,
            ),
        ],
      ),
    );
  }
}
