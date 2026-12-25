import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:intl/intl.dart';
import '../../core/network/api_response.dart';
import '../../core/theme/aera_colors.dart';
import '../../core/theme/aera_typography.dart';
import '../../core/widgets/aera_app_bar.dart';
import '../../core/widgets/aera_button.dart';
import '../../core/widgets/aera_card.dart';
import '../../core/widgets/aera_status_chip.dart';
import '../jobs/providers/jobs_provider.dart';
import 'data/quotes_repository.dart';
import 'providers/quotes_provider.dart';
import 'widgets/quote_follow_up_history_card.dart';
import 'widgets/quote_send_dialogs.dart';

AeraStatusType _quoteStatusType(String status) {
  switch (status) {
    case 'APPROVED':
      return AeraStatusType.success;
    case 'DECLINED':
      return AeraStatusType.danger;
    case 'SENT':
      return AeraStatusType.info;
    case 'EXPIRED':
      return AeraStatusType.warning;
    case 'DRAFT':
    default:
      return AeraStatusType.neutral;
  }
}

String _formatMoney(int minor, String currency) =>
    '$currency ${(minor / 100).toStringAsFixed(2)}';

class QuoteDetailScreen extends ConsumerStatefulWidget {
  const QuoteDetailScreen({super.key, required this.quoteId});

  final String quoteId;

  @override
  ConsumerState<QuoteDetailScreen> createState() => _QuoteDetailScreenState();
}

class _QuoteDetailScreenState extends ConsumerState<QuoteDetailScreen> {
  bool _sending = false;
  bool _responding = false;
  bool _revising = false;
  bool _creatingJob = false;

  Future<void> _respondQuote(bool approve) async {
    // Phase 4.7: staff accept-on-behalf requires an audit reason — the
    // backend records it on the QuoteApprovalEvent.
    String? reason;
    if (approve) {
      reason = await _askApprovalReason();
      if (reason == null || !mounted) return;
    }
    // Approving a job-linked quote advances the job server-side
    // (QUOTING → SCHEDULED/NEW), so the job detail cache must go too.
    final jobId = ref
        .read(quoteDetailProvider(widget.quoteId))
        .valueOrNull
        ?.jobId;
    setState(() => _responding = true);
    try {
      await ref
          .read(quotesRepositoryProvider)
          .respondToQuote(widget.quoteId, approve: approve, reason: reason);
      ref.invalidate(quoteDetailProvider(widget.quoteId));
      ref.invalidate(quotesListProvider);
      if (jobId != null) ref.invalidate(jobDetailProvider(jobId));
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              approve ? 'Quote marked as approved' : 'Quote marked as declined',
            ),
          ),
        );
      }
    } catch (e) {
      if (mounted) {
        final message = e is ApiException
            ? e.message
            : 'Could not record quote response. Please try again.';
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(message)));
      }
    } finally {
      if (mounted) setState(() => _responding = false);
    }
  }

  Future<String?> _askApprovalReason() {
    final controller = TextEditingController();
    return showDialog<String>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('Record customer approval'),
        content: TextField(
          controller: controller,
          autofocus: true,
          maxLines: 2,
          decoration: const InputDecoration(
            labelText: 'Audit reason',
            hintText: 'e.g. Customer approved by phone',
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(),
            child: const Text('Cancel'),
          ),
          FilledButton(
            onPressed: () {
              final value = controller.text.trim();
              if (value.isEmpty) return;
              Navigator.of(dialogContext).pop(value);
            },
            child: const Text('Confirm'),
          ),
        ],
      ),
    );
  }

  Future<void> _sendQuote({bool allowZeroAmount = false}) async {
    setState(() => _sending = true);
    try {
      await ref
          .read(quotesRepositoryProvider)
          .sendQuote(widget.quoteId, allowZeroAmount: allowZeroAmount);
      ref.invalidate(quoteDetailProvider(widget.quoteId));
      ref.invalidate(quotesListProvider);
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(const SnackBar(content: Text('Quote sent to customer')));
      }
    } catch (e) {
      if (e is ApiException && e.code == 'QUOTE_UNPRICED_ITEMS') {
        await _handleUnpricedQuote(
          e.details,
          alreadyConfirmed: allowZeroAmount,
        );
      } else if (mounted) {
        final message = e is ApiException
            ? (e.code == 'QUOTE_REQUIRES_JOB'
                  ? 'Connect this quote to a job first'
                  : e.message)
            : 'Could not send quote. Please try again.';
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(message)));
      }
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  /// A $0 line stopped the send. All-$0: ask the office to confirm a
  /// courtesy quote, then resend with the flag. Mixed (or unknown): blocked
  /// message only, with no confirm option. [alreadyConfirmed] stops a
  /// confirmed resend from re-asking if the server still answers all-$0.
  Future<void> _handleUnpricedQuote(
    Object? details, {
    required bool alreadyConfirmed,
  }) async {
    if (!mounted) return;
    final parsed = UnpricedQuoteDetails.fromDetails(details);
    if (!parsed.allZero || alreadyConfirmed) {
      await showUnpricedQuoteDialog(context, names: parsed.names);
      return;
    }
    final confirmed = await showCourtesyQuoteDialog(context);
    if (confirmed && mounted) {
      await _sendQuote(allowZeroAmount: true);
    }
  }

  Future<void> _reviseQuote() async {
    setState(() => _revising = true);
    try {
      final revised = await ref
          .read(quotesRepositoryProvider)
          .reviseQuote(widget.quoteId);
      ref.invalidate(quotesListProvider);
      if (mounted) {
        context.pushReplacement('/quotes/${revised.id}');
      }
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              error is ApiException ? error.message : 'Could not revise quote',
            ),
          ),
        );
      }
    } finally {
      if (mounted) setState(() => _revising = false);
    }
  }

  Future<void> _createJob() async {
    setState(() => _creatingJob = true);
    try {
      final jobId = await ref
          .read(quotesRepositoryProvider)
          .createJob(widget.quoteId);
      ref.invalidate(quoteDetailProvider(widget.quoteId));
      ref.invalidate(quotesListProvider);
      ref.invalidate(jobsListProvider);
      if (mounted) context.push('/jobs/$jobId');
    } catch (e) {
      if (mounted) {
        final message = e is ApiException
            ? e.message
            : 'Could not create the job. Please try again.';
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(message)));
      }
    } finally {
      if (mounted) setState(() => _creatingJob = false);
    }
  }

  /// Follow-up calls are recorded by the phone agent, not from this screen, so
  /// the cached quote needs a way to reload.
  Future<void> _refresh() async {
    try {
      final _ = await ref.refresh(quoteDetailProvider(widget.quoteId).future);
    } catch (_) {
      // The quote already on screen stays; say that it may be out of date.
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Could not refresh this quote.')),
        );
      }
    }
  }

  // The old share-token link row is gone: the backend no longer mints a
  // shareToken on send. Customers reach this quote through the job's
  // portal link (job detail screen → Portal access card), where they
  // can approve or decline it.

  @override
  Widget build(BuildContext context) {
    final quoteAsync = ref.watch(quoteDetailProvider(widget.quoteId));

    return Scaffold(
      backgroundColor: AeraColors.canvas,
      appBar: const AeraAppBar(title: 'Quote Detail', subtitle: 'Estimate'),
      body: SafeArea(
        child: quoteAsync.when(
          // A failed refresh keeps the quote instead of replacing it.
          skipError: true,
          loading: () => const Center(child: CircularProgressIndicator()),
          error: (error, _) => Center(
            child: Text(
              error is ApiException ? error.message : 'Could not load quote',
            ),
          ),
          data: (quote) => RefreshIndicator(
            onRefresh: _refresh,
            child: ListView(
              physics: const AlwaysScrollableScrollPhysics(),
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
              children: [
                // Status row
                AeraCard(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        'STATUS',
                        style: AeraTypography.labelUpper.copyWith(
                          color: AeraColors.inkSoft,
                        ),
                      ),
                      const SizedBox(height: 4),
                      AeraStatusChip(
                        label: quote.status,
                        type: _quoteStatusType(quote.status),
                        showDot: true,
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 12),

                // Customer + job card
                AeraCard(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Container(
                            width: 40,
                            height: 40,
                            decoration: BoxDecoration(
                              color: AeraColors.surfaceSubtle,
                              borderRadius: BorderRadius.circular(10),
                            ),
                            child: const Icon(
                              Icons.person_pin,
                              color: AeraColors.accent,
                            ),
                          ),
                          const SizedBox(width: 12),
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  quote.customer.fullName,
                                  style: AeraTypography.h3.copyWith(
                                    fontSize: 16,
                                  ),
                                ),
                                if (quote.customer.email != null)
                                  Text(
                                    quote.customer.email!,
                                    style: AeraTypography.bodySm,
                                  ),
                              ],
                            ),
                          ),
                        ],
                      ),
                      if (quote.job != null) ...[
                        const SizedBox(height: 10),
                        const Divider(color: AeraColors.line, height: 1),
                        const SizedBox(height: 10),
                        Row(
                          children: [
                            const Icon(
                              Icons.hvac,
                              size: 16,
                              color: AeraColors.accent,
                            ),
                            const SizedBox(width: 6),
                            Text(
                              'Job #${quote.job!.jobNumber} · ${quote.job!.status.replaceAll('_', ' ')}',
                              style: AeraTypography.bodySm,
                            ),
                          ],
                        ),
                      ],
                      if (quote.expiresAt != null) ...[
                        const SizedBox(height: 6),
                        Row(
                          children: [
                            const Icon(
                              Icons.event_busy,
                              size: 16,
                              color: AeraColors.inkSoft,
                            ),
                            const SizedBox(width: 6),
                            Text(
                              'Expires ${DateFormat('MMM d, yyyy').format(quote.expiresAt!)}',
                              style: AeraTypography.bodySm,
                            ),
                          ],
                        ),
                      ],
                    ],
                  ),
                ),
                const SizedBox(height: 12),

                // Line items + totals
                AeraCard(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        'Line Items (${quote.items.length})',
                        style: AeraTypography.h3.copyWith(fontSize: 15),
                      ),
                      const SizedBox(height: 12),
                      for (final item in quote.items) ...[
                        _lineItem(item, quote.currency),
                        if (item != quote.items.last)
                          const Divider(color: AeraColors.line, height: 20),
                      ],
                      const SizedBox(height: 16),
                      Container(
                        padding: const EdgeInsets.all(12),
                        decoration: BoxDecoration(
                          color: AeraColors.surfaceSubtle,
                          borderRadius: BorderRadius.circular(10),
                        ),
                        child: Column(
                          children: [
                            _calcRow(
                              'Subtotal',
                              _formatMoney(quote.subtotalMinor, quote.currency),
                            ),
                            if (quote.discountMinor > 0) ...[
                              const SizedBox(height: 4),
                              _calcRow(
                                'Discount',
                                '-${_formatMoney(quote.discountMinor, quote.currency)}',
                              ),
                            ],
                            const SizedBox(height: 4),
                            _calcRow(
                              'Tax (${(quote.taxRateBps / 100).toStringAsFixed(2)}%)',
                              _formatMoney(quote.taxMinor, quote.currency),
                            ),
                            const Divider(color: AeraColors.line, height: 16),
                            Row(
                              mainAxisAlignment: MainAxisAlignment.spaceBetween,
                              children: [
                                Text(
                                  'Total',
                                  style: AeraTypography.body.copyWith(
                                    fontWeight: FontWeight.w700,
                                  ),
                                ),
                                Text(
                                  _formatMoney(
                                    quote.totalMinor,
                                    quote.currency,
                                  ),
                                  style: AeraTypography.h3.copyWith(
                                    fontWeight: FontWeight.w700,
                                    color: AeraColors.accent,
                                  ),
                                ),
                              ],
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 12),

                // Approval timeline
                if (quote.approvalEvents.isNotEmpty)
                  AeraCard(
                    padding: const EdgeInsets.all(16),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          'Approval History',
                          style: AeraTypography.h3.copyWith(fontSize: 15),
                        ),
                        const SizedBox(height: 10),
                        for (final event in quote.approvalEvents)
                          Padding(
                            padding: const EdgeInsets.only(bottom: 8),
                            child: Row(
                              children: [
                                Icon(
                                  event.action == 'APPROVED'
                                      ? Icons.check_circle
                                      : Icons.cancel,
                                  size: 16,
                                  color: event.action == 'APPROVED'
                                      ? AeraColors.success
                                      : AeraColors.danger,
                                ),
                                const SizedBox(width: 8),
                                Expanded(
                                  child: Text(
                                    '${event.action} by ${event.actorName ?? event.source}',
                                    style: AeraTypography.bodySm,
                                  ),
                                ),
                                Text(
                                  DateFormat(
                                    'MMM d, h:mm a',
                                  ).format(event.createdAt),
                                  style: AeraTypography.label.copyWith(
                                    color: AeraColors.outline,
                                  ),
                                ),
                              ],
                            ),
                          ),
                      ],
                    ),
                  ),
                if (quote.followUpAttempts.isNotEmpty) ...[
                  // Line items already leave a gap below themselves.
                  if (quote.approvalEvents.isNotEmpty)
                    const SizedBox(height: 12),
                  QuoteFollowUpHistoryCard(attempts: quote.followUpAttempts),
                ],
                const SizedBox(height: 20),

                if (quote.status == 'DRAFT' || quote.status == 'DECLINED')
                  AeraButton(
                    text: quote.status == 'DECLINED'
                        ? 'Resend Quote'
                        : 'Send Quote to Customer',
                    icon: const Icon(
                      Icons.send_rounded,
                      size: 18,
                      color: Colors.white,
                    ),
                    isLoading: _sending,
                    onPressed: _sending ? null : _sendQuote,
                  ),
                if (quote.status == 'SENT') ...[
                  AeraButton(
                    text: 'Record Customer Approval',
                    icon: const Icon(
                      Icons.check_circle_outline_rounded,
                      size: 18,
                      color: Colors.white,
                    ),
                    isLoading: _responding,
                    onPressed: (_sending || _responding)
                        ? null
                        : () => _respondQuote(true),
                  ),
                  const SizedBox(height: 10),
                  AeraButton(
                    text: 'Record Customer Decline',
                    variant: AeraButtonVariant.danger,
                    icon: const Icon(
                      Icons.cancel_outlined,
                      size: 18,
                      color: AeraColors.danger,
                    ),
                    isLoading: _responding,
                    onPressed: (_sending || _responding)
                        ? null
                        : () => _respondQuote(false),
                  ),
                ],
                // Without a service request there is no address for a job,
                // and a change order belongs to a job that already exists.
                if (quote.status == 'APPROVED' &&
                    quote.jobId == null &&
                    quote.job == null &&
                    quote.serviceRequestId != null &&
                    quote.kind != 'CHANGE_ORDER') ...[
                  AeraButton(
                    text: 'Create Job',
                    icon: const Icon(
                      Icons.hvac,
                      size: 18,
                      color: Colors.white,
                    ),
                    isLoading: _creatingJob,
                    onPressed: (_creatingJob || _revising) ? null : _createJob,
                  ),
                ],
                if (quote.status == 'SENT' ||
                    quote.status == 'APPROVED' ||
                    quote.status == 'DECLINED' ||
                    quote.status == 'EXPIRED') ...[
                  const SizedBox(height: 10),
                  AeraButton(
                    text: 'Create Revision',
                    icon: const Icon(Icons.copy_outlined, size: 18),
                    isLoading: _revising,
                    onPressed: (_revising ||
                            _sending ||
                            _responding ||
                            _creatingJob)
                        ? null
                        : _reviseQuote,
                  ),
                ],
                const SizedBox(height: 20),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _lineItem(QuoteItem item, String currency) {
    final qtyLabel = item.quantity == item.quantity.roundToDouble()
        ? item.quantity.toStringAsFixed(0)
        : item.quantity.toStringAsFixed(2);
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  item.description,
                  style: AeraTypography.bodyMedium.copyWith(
                    fontWeight: FontWeight.w600,
                  ),
                ),
                const SizedBox(height: 2),
                Text(
                  'Qty $qtyLabel × ${_formatMoney(item.unitPriceMinor, currency)}',
                  style: AeraTypography.label.copyWith(
                    color: AeraColors.outline,
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(width: 8),
          Text(
            _formatMoney(item.totalMinor, currency),
            style: AeraTypography.body.copyWith(fontWeight: FontWeight.w700),
          ),
        ],
      ),
    );
  }

  Widget _calcRow(String label, String value) {
    return Row(
      mainAxisAlignment: MainAxisAlignment.spaceBetween,
      children: [
        Text(
          label,
          style: AeraTypography.bodySm.copyWith(color: AeraColors.inkSoft),
        ),
        Text(
          value,
          style: AeraTypography.bodyMedium.copyWith(
            fontWeight: FontWeight.w600,
          ),
        ),
      ],
    );
  }
}
