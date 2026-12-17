import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../core/theme/aera_colors.dart';
import '../../core/theme/aera_typography.dart';
import '../../core/widgets/aera_card.dart';
import '../../core/widgets/aera_status_chip.dart';
import 'booking_proposals.dart';
import 'customer_home_screen.dart';
import 'data/portal_repository.dart';
import 'portal_wording.dart';
import 'providers/portal_provider.dart';
import 'request_intake.dart';

/// Smallest size for every button in the quote, invoice and receipt sheets,
/// so each stays easy to hit one-handed (48dp tall).
const _minButtonSize = Size(64, 48);

class PortalWorkspaceHomeScreen extends ConsumerStatefulWidget {
  const PortalWorkspaceHomeScreen({super.key});

  @override
  ConsumerState<PortalWorkspaceHomeScreen> createState() =>
      _PortalWorkspaceHomeScreenState();
}

class _PortalWorkspaceHomeScreenState
    extends ConsumerState<PortalWorkspaceHomeScreen> {
  late Future<_WorkspaceData?> _future;

  @override
  void initState() {
    super.initState();
    _future = _load();
  }

  Future<_WorkspaceData?> _load() async {
    final repository = ref.read(portalRepositoryProvider);
    final me = await repository.workspace();
    if (me is! PortalSessionActive || me.workspace == null) return null;
    final results = await Future.wait([
      repository.workspaceResource('requests'),
      repository.workspaceResource('quotes'),
      repository.workspaceResource('jobs'),
      repository.workspaceResource('invoices'),
    ]);
    if (results.any((result) => result is! PortalSessionActive)) {
      throw StateError('Could not load workspace');
    }
    return _WorkspaceData(
      me.workspace!,
      (results[0] as PortalSessionActive).workspace!,
      (results[1] as PortalSessionActive).workspace!,
      (results[2] as PortalSessionActive).workspace!,
      (results[3] as PortalSessionActive).workspace!,
    );
  }

  void _retry() {
    setState(() {
      _future = _load();
    });
  }

  @override
  Widget build(BuildContext context) => FutureBuilder<_WorkspaceData?>(
    future: _future,
    builder: (context, snapshot) {
      if (snapshot.connectionState == ConnectionState.waiting) {
        return const Scaffold(
          backgroundColor: AeraColors.canvas,
          body: Center(
            child: Padding(
              padding: EdgeInsets.all(24),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  CircularProgressIndicator(),
                  SizedBox(height: 16),
                  Text(portalLoadingMessage, textAlign: TextAlign.center),
                ],
              ),
            ),
          ),
        );
      }
      if (snapshot.hasError) {
        return _ErrorView(onRetry: _retry);
      }
      final workspace = snapshot.data;
      if (workspace == null) return const CustomerHomeScreen();
      return _WorkspaceBody(workspace: workspace);
    },
  );
}

class _WorkspaceBody extends ConsumerWidget {
  const _WorkspaceBody({required this.workspace});
  final _WorkspaceData workspace;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final customer = workspace.me['customer'] as Map<String, dynamic>? ?? {};
    final company = workspace.me['company'] as Map<String, dynamic>? ?? {};
    final name = customer['firstName']?.toString() ?? 'there';
    return DefaultTabController(
      length: 4,
      child: Scaffold(
        backgroundColor: AeraColors.canvas,
        appBar: AppBar(
          title: Text(company['name']?.toString() ?? 'Service workspace'),
          bottom: const TabBar(
            isScrollable: true,
            tabs: [
              Tab(text: 'Requests'),
              Tab(text: 'Quotes'),
              Tab(text: 'Jobs'),
              Tab(text: 'Invoices'),
            ],
          ),
          actions: [
            IconButton(
              tooltip: 'Profile',
              onPressed: () => _showProfile(context, customer),
              icon: const Icon(Icons.person_outline),
            ),
            IconButton(
              tooltip: 'Log out',
              onPressed: () async {
                await ref
                    .read(portalSessionControllerProvider.notifier)
                    .logout();
                if (context.mounted) context.go('/');
              },
              icon: const Icon(Icons.logout),
            ),
          ],
        ),
        body: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 16, 16, 4),
              child: Text('Welcome, $name', style: AeraTypography.h2),
            ),
            const Padding(
              padding: EdgeInsets.symmetric(horizontal: 16),
              child: Text('Everything for your service in one place.'),
            ),
            Expanded(
              child: TabBarView(
                children: [
                  _WorkspaceRequestsList(
                    data: workspace.requests,
                    customer: customer,
                  ),
                  _ResourceList(data: workspace.quotes, title: 'Quotes'),
                  _ResourceList(data: workspace.jobs, title: 'Jobs'),
                  _ResourceList(data: workspace.invoices, title: 'Invoices'),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  void _showProfile(BuildContext context, Map<String, dynamic> customer) {
    showModalBottomSheet<void>(
      context: context,
      builder: (context) => Padding(
        padding: const EdgeInsets.all(24),
        child: ListTile(
          title: Text(
            '${customer['firstName'] ?? ''} ${customer['lastName'] ?? ''}',
            style: AeraTypography.h3,
          ),
          subtitle: Text(customer['email']?.toString() ?? 'No email on file'),
        ),
      ),
    );
  }
}

class _WorkspaceRequestsList extends ConsumerWidget {
  const _WorkspaceRequestsList({required this.data, required this.customer});
  final Map<String, dynamic> data;
  final Map<String, dynamic> customer;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final items = data['items'] as List<dynamic>? ?? const [];
    final addresses =
        customer['serviceAddresses'] as List<dynamic>? ?? const [];
    return ListView(
      padding: const EdgeInsets.all(16),
      children: [
        Align(
          alignment: Alignment.centerRight,
          child: FilledButton.icon(
            style: FilledButton.styleFrom(minimumSize: _minButtonSize),
            onPressed: () =>
                RequestIntakeSheet.show(context, addresses: addresses),
            icon: const Icon(Icons.add),
            label: const Text('New request'),
          ),
        ),
        const SizedBox(height: 12),
        if (items.isEmpty)
          const _EmptyState(message: portalNoRequestsYet)
        else
          ...items.map((raw) {
            final item = raw as Map<String, dynamic>;
            final status = portalRequestStatusWords(
              item['status']?.toString() ?? '',
            );
            return Padding(
              padding: const EdgeInsets.only(bottom: 10),
              child: AeraCard(
                child: ListTile(
                  contentPadding: EdgeInsets.zero,
                  title: Text(item['title']?.toString() ?? 'Service request'),
                  subtitle: _StatusLine(label: status),
                  onTap: item['id'] == null
                      ? null
                      : () => RequestThreadSheet.show(
                          context,
                          item['id'].toString(),
                        ),
                ),
              ),
            );
          }),
      ],
    );
  }
}

class _ResourceList extends ConsumerWidget {
  const _ResourceList({required this.data, required this.title});
  final Map<String, dynamic> data;
  final String title;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final items = data['items'] as List<dynamic>? ?? const [];
    if (items.isEmpty) {
      return _EmptyState(message: _emptyMessage);
    }
    return ListView.separated(
      padding: const EdgeInsets.all(16),
      itemCount: items.length,
      separatorBuilder: (context, _) => const SizedBox(height: 10),
      itemBuilder: (context, index) {
        final item = items[index] as Map<String, dynamic>;
        final heading =
            item['title'] ??
            item['invoiceNumber'] ??
            item['serviceType'] ??
            _fallbackHeading(item);
        final rawStatus = item['status']?.toString() ?? '';
        final isEnRoute = title == 'Jobs' && rawStatus == 'EN_ROUTE';
        return AeraCard(
          child: Column(
            children: [
              ListTile(
                contentPadding: EdgeInsets.zero,
                title: Text(heading.toString()),
                subtitle: rawStatus.isEmpty
                    ? null
                    : _StatusLine(label: _statusWords(rawStatus)),
                onTap: () => _showResource(context, ref, item),
              ),
              if (isEnRoute && item['id'] != null)
                _TrackingStatus(jobId: item['id'].toString()),
            ],
          ),
        );
      },
    );
  }

  /// What this tab says when it has nothing to show.
  String get _emptyMessage {
    switch (title) {
      case 'Quotes':
        return portalNoQuotesYet;
      case 'Jobs':
        return portalNoJobsYet;
      default:
        return portalNoInvoicesYet;
    }
  }

  /// The status in homeowner words, never the raw API value.
  String _statusWords(String status) {
    switch (title) {
      case 'Quotes':
        return portalQuoteStatusWords(status);
      case 'Jobs':
        return portalJobStatusWords(status);
      default:
        return portalInvoiceStatusWords(status);
    }
  }

  /// Heading for an item that has no title, number or service type.
  String _fallbackHeading(Map<String, dynamic> item) {
    final singular = title.substring(0, title.length - 1);
    final number = item['requestNumber'] ?? item['jobNumber'];
    return number == null ? singular : '$singular #$number';
  }

  Future<void> _showResource(
    BuildContext context,
    WidgetRef ref,
    Map<String, dynamic> item,
  ) async {
    if (title == 'Quotes' && item['id'] != null) {
      final result = await ref
          .read(portalRepositoryProvider)
          .workspaceResource('quotes/${item['id']}');
      if (context.mounted && result is PortalSessionActive) {
        final detail = result.workspace;
        if (detail != null) {
          await _showQuote(context, ref, {...item, ...detail});
        }
      }
      return;
    }
    if (title == 'Jobs' && item['id'] != null) {
      final result = await ref
          .read(portalRepositoryProvider)
          .workspaceResource('jobs/${item['id']}');
      if (context.mounted && result is PortalSessionActive) {
        final detail = result.workspace;
        if (detail != null) {
          await _showJob(context, ref, detail);
        }
      }
      return;
    }
    if (title == 'Invoices' && item['id'] != null) {
      final result = await ref
          .read(portalRepositoryProvider)
          .workspaceResource('invoices/${item['id']}');
      if (context.mounted && result is PortalSessionActive) {
        final detail = result.workspace;
        if (detail != null) {
          await _showInvoice(context, ref, detail);
        }
      }
    }
  }

  Future<void> _showJob(
    BuildContext context,
    WidgetRef ref,
    Map<String, dynamic> job,
  ) async {
    final proposals = job['appointmentProposals'] as List<dynamic>? ?? const [];
    final review = job['reviews'] as List<dynamic>? ?? const [];
    final findings = job['findings'] as List<dynamic>? ?? const [];
    final reviewState = job['reviewState']?.toString();
    final appointmentStart = portalParseDate(job['scheduledStart']);
    await showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      isScrollControlled: true,
      builder: (context) => SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(24),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text('Service details', style: AeraTypography.h2),
              const SizedBox(height: 8),
              Text(job['problemDescription']?.toString() ?? ''),
              // Phase 6 — completion summary and customer-visible findings
              // recorded by the technician.
              if (job['completionSummary'] != null) ...[
                const SizedBox(height: 12),
                Text(
                  'Completion notes',
                  style: AeraTypography.label.copyWith(
                    fontWeight: FontWeight.w700,
                  ),
                ),
                const SizedBox(height: 4),
                Text(job['completionSummary'].toString()),
              ],
              if (findings.isNotEmpty) ...[
                const SizedBox(height: 12),
                Text(
                  'Findings',
                  style: AeraTypography.label.copyWith(
                    fontWeight: FontWeight.w700,
                  ),
                ),
                const SizedBox(height: 4),
                ...findings.map(
                  (finding) => Padding(
                    padding: const EdgeInsets.only(bottom: 6),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          finding['summary']?.toString() ?? '',
                          style: AeraTypography.bodySm.copyWith(
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                        if (finding['recommendedWork'] != null)
                          Text(
                            'Recommended: ${finding['recommendedWork']}',
                            style: AeraTypography.bodySm.copyWith(
                              color: Colors.grey.shade600,
                              fontSize: 12,
                            ),
                          ),
                      ],
                    ),
                  ),
                ),
              ],
              if (reviewState == 'CHANGES_REQUESTED') ...[
                const SizedBox(height: 8),
                Text(
                  'The team is reviewing this job and may follow up with you.',
                  style: AeraTypography.bodySm.copyWith(
                    color: Colors.orange.shade800,
                  ),
                ),
              ],
              if (job['scheduledStart'] != null) ...[
                const SizedBox(height: 12),
                Text(
                  appointmentStart == null
                      ? portalAppointmentUnknown
                      : 'Appointment: ${portalAppointment(appointmentStart, portalParseDate(job['scheduledEnd']))}',
                ),
                const SizedBox(height: 8),
                OutlinedButton.icon(
                  style: OutlinedButton.styleFrom(
                    minimumSize: _minButtonSize,
                  ),
                  onPressed: () => _requestReschedule(context, ref, job),
                  icon: const Icon(Icons.event_repeat, size: 18),
                  label: const Text('Request different time'),
                ),
              ],
              if (proposals.isNotEmpty) ...[
                const SizedBox(height: 12),
                BookingProposals(
                  proposals: proposals,
                  fallbackRequestId:
                      job['serviceRequestId']?.toString() ??
                      job['id']?.toString(),
                ),
              ],
              const SizedBox(height: 16),
              if (job['status'] == 'COMPLETED' && review.isEmpty)
                FilledButton(
                  style: FilledButton.styleFrom(minimumSize: _minButtonSize),
                  onPressed: () async {
                    final result = await _showReviewDialog(
                      context,
                      ref,
                      job['id'].toString(),
                    );
                    if (result == true && context.mounted) {
                      Navigator.pop(context);
                    }
                  },
                  child: const Text('Leave a review'),
                )
              else if (review.isNotEmpty)
                Text(portalReviewSubmittedWords(review.first['rating'])),
            ],
          ),
        ),
      ),
    );
  }

  Future<void> _requestReschedule(
    BuildContext context,
    WidgetRef ref,
    Map<String, dynamic> job,
  ) async {
    final windows = <({DateTime start, DateTime end})>[];
    var addAnother = true;
    while (windows.length < 3 && addAnother) {
      final picked = await _pickWindow(context, windows.length + 1);
      if (picked == null) break;
      windows.add((start: picked.start, end: picked.end));
      addAnother = picked.addAnother;
    }
    if (windows.isEmpty || !context.mounted) return;
    final result = await ref
        .read(portalRepositoryProvider)
        .requestJobReschedule(job['id'].toString(), windows);
    if (!context.mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(
          result is PortalSessionActive
              ? portalRescheduleSent
              : portalRescheduleSendFailed,
        ),
      ),
    );
  }

  Future<({DateTime start, DateTime end, bool addAnother})?> _pickWindow(
    BuildContext context,
    int index,
  ) async {
    final now = DateTime.now();
    final date = await showDatePicker(
      context: context,
      initialDate: now.add(const Duration(days: 1)),
      firstDate: now,
      lastDate: now.add(const Duration(days: 60)),
    );
    if (date == null || !context.mounted) return null;
    final startTime = await showTimePicker(
      context: context,
      initialTime: const TimeOfDay(hour: 9, minute: 0),
    );
    if (startTime == null || !context.mounted) return null;
    final start = DateTime(
      date.year,
      date.month,
      date.day,
      startTime.hour,
      startTime.minute,
    );
    final end = start.add(const Duration(hours: 2));
    // Let the customer add another window or finish.
    if (!context.mounted) return null;
    final addAnother = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text('Preferred time $index'),
        content: Text(
          '${portalAppointment(start, end)}\n\nAdd another preferred time?',
        ),
        actions: [
          TextButton(
            style: TextButton.styleFrom(minimumSize: _minButtonSize),
            onPressed: () => Navigator.pop(dialogContext, false),
            child: const Text('Done'),
          ),
          FilledButton(
            style: FilledButton.styleFrom(minimumSize: _minButtonSize),
            onPressed: () => Navigator.pop(dialogContext, true),
            child: const Text('Add another'),
          ),
        ],
      ),
    );
    return (start: start, end: end, addAnother: addAnother ?? false);
  }

  Future<bool?> _showReviewDialog(
    BuildContext context,
    WidgetRef ref,
    String jobId,
  ) async {
    var rating = 5;
    final comment = TextEditingController();
    return showDialog<bool>(
      context: context,
      builder: (context) => StatefulBuilder(
        builder: (context, setState) => AlertDialog(
          title: const Text('Leave a review'),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                DropdownButtonFormField<int>(
                  initialValue: rating,
                  isExpanded: true,
                  decoration: const InputDecoration(labelText: 'Your rating'),
                  items: [1, 2, 3, 4, 5]
                      .map(
                        (value) => DropdownMenuItem(
                          value: value,
                          child: Text('$value out of 5'),
                        ),
                      )
                      .toList(),
                  onChanged: (value) =>
                      setState(() => rating = value ?? rating),
                ),
                const SizedBox(height: 12),
                TextField(
                  controller: comment,
                  maxLines: 3,
                  decoration: const InputDecoration(
                    labelText: 'Tell us more (optional)',
                  ),
                ),
              ],
            ),
          ),
          actions: [
            TextButton(
              style: TextButton.styleFrom(minimumSize: _minButtonSize),
              onPressed: () => Navigator.pop(context, false),
              child: const Text('Cancel'),
            ),
            FilledButton(
              style: FilledButton.styleFrom(minimumSize: _minButtonSize),
              onPressed: () async {
                final result = await ref
                    .read(portalRepositoryProvider)
                    .submitWorkspaceReview(jobId, rating, comment.text);
                if (!context.mounted) return;
                final sent = result is PortalSessionActive;
                if (!sent) {
                  // The messenger lives above the dialog, so the fixed
                  // sentence stays on screen after the dialog closes.
                  ScaffoldMessenger.of(context).showSnackBar(
                    const SnackBar(content: Text(portalReviewSendFailed)),
                  );
                }
                Navigator.pop(context, sent);
              },
              child: const Text('Send review'),
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _showInvoice(
    BuildContext context,
    WidgetRef ref,
    Map<String, dynamic> invoice,
  ) {
    return showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      isScrollControlled: true,
      builder: (context) => _InvoiceSheet(invoice: invoice),
    );
  }

  Future<String?> _askQuoteQuestion(BuildContext context) {
    final controller = TextEditingController();
    return showDialog<String>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('Ask a question'),
        content: TextField(
          controller: controller,
          autofocus: true,
          maxLines: 3,
          decoration: const InputDecoration(
            hintText: 'Type your question about this quote…',
          ),
        ),
        actions: [
          TextButton(
            style: TextButton.styleFrom(minimumSize: _minButtonSize),
            onPressed: () => Navigator.of(dialogContext).pop(),
            child: const Text('Cancel'),
          ),
          FilledButton(
            style: FilledButton.styleFrom(minimumSize: _minButtonSize),
            onPressed: () {
              final value = controller.text.trim();
              if (value.isEmpty) return;
              Navigator.of(dialogContext).pop(value);
            },
            child: const Text('Send question'),
          ),
        ],
      ),
    );
  }

  /// Asks the homeowner to confirm approving or declining a quote. Returns
  /// true only when they tap the confirm button.
  Future<bool> _confirmQuoteAnswer(
    BuildContext context, {
    required String title,
    required String body,
    required String confirmLabel,
  }) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text(title),
        content: Text(body),
        actions: [
          TextButton(
            style: TextButton.styleFrom(minimumSize: _minButtonSize),
            onPressed: () => Navigator.pop(dialogContext, false),
            child: const Text('Go back'),
          ),
          FilledButton(
            style: FilledButton.styleFrom(minimumSize: _minButtonSize),
            onPressed: () => Navigator.pop(dialogContext, true),
            child: Text(confirmLabel),
          ),
        ],
      ),
    );
    return confirmed == true;
  }

  /// One quote line: what it is (with a quantity when it is not 1) and,
  /// when the server sent one, what it costs.
  Widget _quoteLineRow(Map<String, dynamic> line, String currency) {
    final description = line['description']?.toString().trim() ?? '';
    final quantity = portalQuantity(line['quantity']);
    final name = description.isEmpty ? 'Item' : description;
    final label = quantity == '1' ? name : '$name × $quantity';
    final hasAmount = line['totalMinor'] != null;
    return Padding(
      padding: const EdgeInsets.only(bottom: 4),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Expanded(child: Text(label, style: AeraTypography.bodySm)),
          if (hasAmount) ...[
            const SizedBox(width: 12),
            Text(
              portalMoney(portalMinorAmount(line['totalMinor']), currency),
              style: AeraTypography.bodySm.copyWith(
                fontWeight: FontWeight.w600,
              ),
            ),
          ],
        ],
      ),
    );
  }

  Future<void> _showQuote(
    BuildContext context,
    WidgetRef ref,
    Map<String, dynamic> item,
  ) async {
    final quoteId = item['id']?.toString();
    if (quoteId == null || quoteId.isEmpty) return;
    final currency = item['currency']?.toString() ?? '';
    final total = portalMoney(portalMinorAmount(item['totalMinor']), currency);
    final expiresAt = portalParseDate(item['expiresAt']);
    final lineItems = (item['items'] as List<dynamic>?) ?? const [];
    final assumptions = item['assumptions']?.toString() ?? '';
    final exclusions = item['exclusions']?.toString() ?? '';
    final action = await showModalBottomSheet<String>(
      context: context,
      showDragHandle: true,
      isScrollControlled: true,
      builder: (sheetContext) => SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(24),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text('Your quote', style: AeraTypography.h2),
              const SizedBox(height: 12),
              if (lineItems.isNotEmpty) ...[
                Text("WHAT'S INCLUDED", style: AeraTypography.labelUpper),
                const SizedBox(height: 6),
                for (final raw in lineItems)
                  _quoteLineRow(raw as Map<String, dynamic>, currency),
                const Divider(height: 20),
              ],
              Row(
                children: [
                  Expanded(
                    child: Text(
                      'Total',
                      style: AeraTypography.body.copyWith(
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                  ),
                  const SizedBox(width: 12),
                  Text(
                    total,
                    style: AeraTypography.body.copyWith(
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ],
              ),
              if (expiresAt != null) ...[
                const SizedBox(height: 6),
                Text(
                  item['status'] == 'EXPIRED'
                      ? 'This quote expired on ${portalDate(expiresAt)}.'
                      : 'Valid until ${portalDate(expiresAt)}',
                  style: AeraTypography.label.copyWith(
                    color: AeraColors.inkSoft,
                  ),
                ),
              ],
              if (assumptions.isNotEmpty) ...[
                const SizedBox(height: 14),
                Text('WHAT THIS QUOTE ASSUMES', style: AeraTypography.labelUpper),
                const SizedBox(height: 4),
                Text(assumptions),
              ],
              if (exclusions.isNotEmpty) ...[
                const SizedBox(height: 14),
                Text('WHAT IS NOT INCLUDED', style: AeraTypography.labelUpper),
                const SizedBox(height: 4),
                Text(exclusions),
              ],
              const SizedBox(height: 20),
              FilledButton.icon(
                style: FilledButton.styleFrom(minimumSize: _minButtonSize),
                onPressed: () async {
                  final confirmed = await _confirmQuoteAnswer(
                    sheetContext,
                    title: 'Approve this quote?',
                    body:
                        'Approving gives your service provider the go-ahead '
                        'to do the work.',
                    confirmLabel: 'Yes, approve quote',
                  );
                  if (confirmed && sheetContext.mounted) {
                    Navigator.pop(sheetContext, 'APPROVED');
                  }
                },
                icon: const Icon(Icons.check),
                label: const Text('Approve quote'),
              ),
              const SizedBox(height: 8),
              OutlinedButton.icon(
                style: OutlinedButton.styleFrom(minimumSize: _minButtonSize),
                onPressed: () async {
                  final confirmed = await _confirmQuoteAnswer(
                    sheetContext,
                    title: 'Decline this quote?',
                    body:
                        'You can ask your service provider for a revised '
                        'quote.',
                    confirmLabel: 'Yes, decline quote',
                  );
                  if (confirmed && sheetContext.mounted) {
                    Navigator.pop(sheetContext, 'DECLINED');
                  }
                },
                icon: const Icon(Icons.close),
                label: const Text('Decline quote'),
              ),
              const SizedBox(height: 8),
              OutlinedButton.icon(
                style: OutlinedButton.styleFrom(minimumSize: _minButtonSize),
                onPressed: () async {
                  final question = await _askQuoteQuestion(sheetContext);
                  if (question == null ||
                      question.isEmpty ||
                      !sheetContext.mounted) {
                    return;
                  }
                  final result = await ref
                      .read(portalRepositoryProvider)
                      .askQuoteQuestion(quoteId, question);
                  if (!sheetContext.mounted) return;
                  final messenger = ScaffoldMessenger.of(sheetContext);
                  if (result is PortalSessionActive) {
                    messenger.showSnackBar(
                      const SnackBar(content: Text(portalQuestionSent)),
                    );
                  } else if (result is PortalFailure) {
                    messenger.showSnackBar(
                      const SnackBar(content: Text(portalQuestionSendFailed)),
                    );
                  }
                },
                icon: const Icon(Icons.help_outline),
                label: const Text('Ask a question'),
              ),
            ],
          ),
        ),
      ),
    );
    if (action == null || !context.mounted) return;
    final result = await ref
        .read(portalRepositoryProvider)
        .respondToQuote(quoteId, action);
    if (!context.mounted) return;
    final messenger = ScaffoldMessenger.of(context);
    if (result is PortalSessionActive) {
      messenger.showSnackBar(
        SnackBar(
          content: Text(
            action == 'APPROVED' ? portalQuoteApproved : portalQuoteDeclined,
          ),
        ),
      );
    } else if (result is PortalFailure) {
      messenger.showSnackBar(
        const SnackBar(content: Text(portalQuoteSaveFailed)),
      );
    }
  }
}

class _TrackingStatus extends ConsumerStatefulWidget {
  const _TrackingStatus({required this.jobId});
  final String jobId;

  @override
  ConsumerState<_TrackingStatus> createState() => _TrackingStatusState();
}

class _TrackingStatusState extends ConsumerState<_TrackingStatus> {
  late Future<PortalResult> _future;
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    _refresh();
    _timer = Timer.periodic(const Duration(seconds: 15), (_) => _refresh());
  }

  void _refresh() {
    final future = ref.read(portalRepositoryProvider).tracking(widget.jobId);
    if (mounted) {
      setState(() {
        _future = future;
      });
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => FutureBuilder<PortalResult>(
    future: _future,
    builder: (context, snapshot) {
      final result = snapshot.data;
      if (result == null && snapshot.connectionState != ConnectionState.done) {
        return _line(portalTrackingLoading);
      }
      if (result is! PortalSessionActive || result.workspace == null) {
        return _line(portalTrackingUnavailable);
      }
      final state = result.workspace!;
      if (state['stale'] == true) {
        return _line(portalTrackingStale);
      }
      return _line(portalArrivalWords(state['etaMinutes']));
    },
  );

  Widget _line(String text) => Align(
    alignment: Alignment.centerLeft,
    child: Padding(padding: const EdgeInsets.only(bottom: 8), child: Text(text)),
  );
}

/// Phase 7.7 — customer invoice sheet: balance, online checkout, payment
/// states, receipts and disputes. Slice 1.20/2a: wording only — every status,
/// date, amount and failure the homeowner sees is plain language.
class _InvoiceSheet extends ConsumerStatefulWidget {
  const _InvoiceSheet({required this.invoice});
  final Map<String, dynamic> invoice;

  @override
  ConsumerState<_InvoiceSheet> createState() => _InvoiceSheetState();
}

class _InvoiceSheetState extends ConsumerState<_InvoiceSheet> {
  bool _paying = false;
  bool _disputing = false;
  String? _message;
  String _payKey = '';

  Map<String, dynamic> get invoice => widget.invoice;

  String get _currency => invoice['currency']?.toString() ?? '';

  String _money(dynamic minor) =>
      portalMoney(portalMinorAmount(minor), _currency);

  bool get _payable {
    final status = invoice['status']?.toString() ?? '';
    final balance =
        int.tryParse(invoice['balanceDueMinor']?.toString() ?? '') ?? 0;
    return balance > 0 &&
        const {'ISSUED', 'PARTIALLY_PAID', 'OVERDUE'}.contains(status);
  }

  String? get _latestSessionStatus {
    final sessions = invoice['paymentSessions'] as List<dynamic>? ?? const [];
    if (sessions.isEmpty) return null;
    return sessions.first['status']?.toString();
  }

  Future<void> _pay() async {
    final id = invoice['id']?.toString();
    if (id == null || _paying) return;
    if (_payKey.isEmpty) {
      _payKey =
          'portal-pay-${DateTime.now().microsecondsSinceEpoch}-${UniqueKey().hashCode}';
    }
    setState(() {
      _paying = true;
      _message = null;
    });
    final result = await ref
        .read(portalRepositoryProvider)
        .workspaceAction('invoices/$id/pay', body: {'idempotencyKey': _payKey});
    if (!mounted) return;
    if (result is PortalSessionActive && result.workspace != null) {
      final url = result.workspace!['checkoutUrl']?.toString();
      if (url != null && url.isNotEmpty) {
        final uri = Uri.tryParse(url);
        if (uri != null) {
          await launchUrl(uri, mode: LaunchMode.externalApplication);
        }
        _payKey = '';
      } else {
        setState(() => _message = portalCheckoutFailed);
      }
    } else {
      setState(() => _message = portalCheckoutFailed);
    }
    if (mounted) setState(() => _paying = false);
  }

  Future<void> _showReceipt(Map<String, dynamic> payment) async {
    final id = payment['id']?.toString();
    if (id == null) return;
    final result = await ref
        .read(portalRepositoryProvider)
        .workspaceResource('payments/$id/receipt');
    if (!mounted) return;
    if (result is! PortalSessionActive || result.workspace == null) {
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(const SnackBar(content: Text(portalReceiptLoadFailed)));
      return;
    }
    final receipt = result.workspace!;
    final invoiceRef = receipt['invoice'] as Map<String, dynamic>? ?? const {};
    final company = invoiceRef['company'] as Map<String, dynamic>? ?? const {};
    final number = invoiceRef['invoiceNumber']?.toString() ?? '';
    final companyName = company['name']?.toString() ?? '';
    final method = receipt['method']?.toString() ?? '';
    final paidOn = portalParseDate(receipt['receivedAt']);
    final reference = receipt['providerPaymentId']?.toString() ?? '';
    final amount = portalMoney(
      portalMinorAmount(receipt['amountMinor']),
      (receipt['currency'] ?? invoice['currency'])?.toString() ?? '',
    );
    await showDialog<void>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text(number.isEmpty ? 'Receipt' : 'Receipt for invoice #$number'),
        content: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (companyName.isNotEmpty)
                Text(
                  companyName,
                  style: AeraTypography.body.copyWith(
                    fontWeight: FontWeight.w700,
                  ),
                ),
              Text('Amount paid: $amount'),
              if (method.isNotEmpty)
                Text('Paid by: ${portalPaymentMethodWords(method)}'),
              if (paidOn != null) Text('Paid on ${portalDate(paidOn)}'),
              if (reference.isNotEmpty) Text('Payment reference: $reference'),
            ],
          ),
        ),
        actions: [
          TextButton(
            style: TextButton.styleFrom(minimumSize: _minButtonSize),
            onPressed: () => Navigator.of(dialogContext).pop(),
            child: const Text('Close'),
          ),
        ],
      ),
    );
  }

  Future<void> _dispute() async {
    final id = invoice['id']?.toString();
    if (id == null || _disputing) return;
    // The keys are the values the API expects; only their labels are
    // customer wording.
    const reasons = [
      'INCORRECT_AMOUNT',
      'DUPLICATE_CHARGE',
      'SERVICE_NOT_RENDERED',
      'GOODS_NOT_RECEIVED',
      'OTHER',
    ];
    String reason = reasons.first;
    final messageController = TextEditingController();
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => StatefulBuilder(
        builder: (dialogContext, setDialogState) => AlertDialog(
          title: const Text('Report a problem'),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                DropdownButtonFormField<String>(
                  initialValue: reason,
                  isExpanded: true,
                  decoration: const InputDecoration(
                    labelText: 'What is the problem?',
                  ),
                  items: reasons
                      .map(
                        (key) => DropdownMenuItem(
                          value: key,
                          child: Text(portalDisputeReasonWords(key)),
                        ),
                      )
                      .toList(),
                  onChanged: (v) => setDialogState(() => reason = v ?? reason),
                ),
                const SizedBox(height: 12),
                TextField(
                  controller: messageController,
                  maxLines: 3,
                  decoration: const InputDecoration(
                    hintText: 'Tell us what went wrong…',
                  ),
                ),
              ],
            ),
          ),
          actions: [
            TextButton(
              style: TextButton.styleFrom(minimumSize: _minButtonSize),
              onPressed: () => Navigator.of(dialogContext).pop(false),
              child: const Text('Cancel'),
            ),
            FilledButton(
              style: FilledButton.styleFrom(minimumSize: _minButtonSize),
              onPressed: () => Navigator.of(dialogContext).pop(true),
              child: const Text('Send report'),
            ),
          ],
        ),
      ),
    );
    final message = messageController.text.trim();
    // Dispose after the dialog exit animation finishes rebuilding.
    Future<void>.delayed(const Duration(milliseconds: 500), messageController.dispose);
    if (confirmed != true || message.isEmpty || !mounted) return;
    setState(() {
      _disputing = true;
      _message = null;
    });
    final result = await ref
        .read(portalRepositoryProvider)
        .workspaceAction(
          'invoices/$id/disputes',
          body: {'reason': reason, 'message': message},
        );
    if (!mounted) return;
    setState(() {
      _message = result is PortalSessionActive
          ? portalDisputeSent
          : portalDisputeSendFailed;
      _disputing = false;
    });
  }

  Widget _amountRow(String label, dynamic minor) {
    final style = AeraTypography.body.copyWith(fontWeight: FontWeight.w700);
    return Padding(
      padding: const EdgeInsets.only(top: 2),
      child: Row(
        children: [
          Expanded(child: Text(label, style: style)),
          const SizedBox(width: 12),
          Text(_money(minor), style: style),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final status = invoice['status']?.toString() ?? '';
    final number = invoice['invoiceNumber']?.toString() ?? '';
    final payments = invoice['payments'] as List<dynamic>? ?? const [];
    final disputes = invoice['disputes'] as List<dynamic>? ?? const [];
    final openDispute = disputes.any(
      (d) => const {
        'OPEN',
        'UNDER_REVIEW',
      }.contains((d as Map)['status']?.toString()),
    );
    final sessionStatus = _latestSessionStatus;
    final dueAt = portalParseDate(invoice['dueAt']);
    final softLabel = AeraTypography.label.copyWith(color: AeraColors.inkSoft);

    return Padding(
      padding: EdgeInsets.only(
        left: 24,
        right: 24,
        top: 8,
        bottom: MediaQuery.of(context).viewInsets.bottom + 24,
      ),
      child: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    number.isEmpty ? 'Your invoice' : 'Invoice #$number',
                    style: AeraTypography.h2,
                  ),
                ),
                const SizedBox(width: 8),
                AeraStatusChip(
                  label: portalInvoiceStatusWords(status),
                  type: _invoiceChipType(status),
                  showDot: true,
                ),
              ],
            ),
            const SizedBox(height: 8),
            if (invoice['kind'] == 'DEPOSIT')
              const Padding(
                padding: EdgeInsets.only(bottom: 4),
                child: Text('This is a deposit invoice.'),
              ),
            _amountRow('Total', invoice['totalMinor']),
            _amountRow('Amount due', invoice['balanceDueMinor']),
            if (_payable && dueAt != null) ...[
              const SizedBox(height: 6),
              Text(
                status == 'OVERDUE'
                    ? 'This invoice was due on ${portalDate(dueAt)}.'
                    : 'Due by ${portalDate(dueAt)}.',
                style: softLabel,
              ),
            ],
            if (status == 'PAID') ...[
              const SizedBox(height: 6),
              Text('Paid in full. Thank you!', style: softLabel),
            ] else if (status == 'VOID') ...[
              const SizedBox(height: 6),
              Text('This invoice was cancelled.', style: softLabel),
            ],
            if (sessionStatus == 'OPEN')
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Text(
                  portalInvoicePaymentPending,
                  style: AeraTypography.bodySm.copyWith(
                    color: AeraColors.warning,
                  ),
                ),
              )
            else if (sessionStatus == 'EXPIRED' || sessionStatus == 'FAILED')
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Text(
                  sessionStatus == 'EXPIRED'
                      ? portalInvoiceCheckoutExpired
                      : portalInvoicePaymentFailed,
                  style: AeraTypography.bodySm.copyWith(
                    color: AeraColors.danger,
                  ),
                ),
              ),
            if (_message != null)
              Padding(
                padding: const EdgeInsets.only(top: 8),
                child: Text(_message!),
              ),
            if (_payable) ...[
              const SizedBox(height: 16),
              FilledButton.icon(
                style: FilledButton.styleFrom(minimumSize: _minButtonSize),
                onPressed: _paying ? null : _pay,
                icon: _paying
                    ? const SizedBox(
                        width: 18,
                        height: 18,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : const Icon(Icons.payment),
                label: Text(
                  _paying
                      ? 'Starting checkout…'
                      : 'Pay ${_money(invoice['balanceDueMinor'])}',
                ),
              ),
            ],
            if (payments.isNotEmpty) ...[
              const SizedBox(height: 16),
              Text('Payments received', style: AeraTypography.h3),
              ...payments.map((raw) {
                final p = raw as Map<String, dynamic>;
                final method = p['method']?.toString() ?? '';
                final paidOn = portalParseDate(p['receivedAt']);
                final detail = [
                  if (method.isNotEmpty) portalPaymentMethodWords(method),
                  if (paidOn != null) portalDate(paidOn),
                ].join(' · ');
                return ListTile(
                  contentPadding: EdgeInsets.zero,
                  title: Text(_money(p['amountMinor'])),
                  subtitle: detail.isEmpty ? null : Text(detail),
                  trailing: Text(
                    'View receipt',
                    style: AeraTypography.label.copyWith(
                      color: AeraColors.accent,
                    ),
                  ),
                  onTap: () => _showReceipt(p),
                );
              }),
            ],
            if (disputes.isNotEmpty) ...[
              const SizedBox(height: 16),
              Text('Problems you reported', style: AeraTypography.h3),
              ...disputes.map((raw) {
                final d = raw as Map<String, dynamic>;
                final resolution = portalDisputeResolutionWords(
                  d['resolution']?.toString(),
                );
                return ListTile(
                  contentPadding: EdgeInsets.zero,
                  title: Text(
                    portalDisputeReasonWords(d['reason']?.toString()),
                  ),
                  subtitle: Text(
                    resolution == null
                        ? portalDisputeStatusWords(d['status']?.toString())
                        : '${portalDisputeStatusWords(d['status']?.toString())}'
                              '. $resolution',
                  ),
                );
              }),
            ],
            if (!openDispute && status != 'PAID' && status != 'VOID') ...[
              const SizedBox(height: 8),
              TextButton.icon(
                style: TextButton.styleFrom(minimumSize: _minButtonSize),
                onPressed: _disputing ? null : _dispute,
                icon: const Icon(Icons.flag_outlined),
                label: Text(
                  _disputing
                      ? 'Sending…'
                      : 'Report a problem with this invoice',
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }
}

/// Chip colour for an invoice status; the words come from
/// [portalInvoiceStatusWords].
AeraStatusType _invoiceChipType(String status) {
  switch (status) {
    case 'PAID':
      return AeraStatusType.completed;
    case 'OVERDUE':
      return AeraStatusType.danger;
    case 'VOID':
      return AeraStatusType.neutral;
    case 'PARTIALLY_PAID':
    case 'ISSUED':
    default:
      return AeraStatusType.warning;
  }
}

class _WorkspaceData {
  const _WorkspaceData(
    this.me,
    this.requests,
    this.quotes,
    this.jobs,
    this.invoices,
  );
  final Map<String, dynamic> me;
  final Map<String, dynamic> requests;
  final Map<String, dynamic> quotes;
  final Map<String, dynamic> jobs;
  final Map<String, dynamic> invoices;
}

class _ErrorView extends StatelessWidget {
  const _ErrorView({required this.onRetry});
  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) => Scaffold(
    backgroundColor: AeraColors.canvas,
    body: Center(
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(
              portalLoadFailedTitle,
              style: AeraTypography.h3,
              textAlign: TextAlign.center,
            ),
            const SizedBox(height: 8),
            const Text(portalLoadFailedBody, textAlign: TextAlign.center),
            const SizedBox(height: 16),
            FilledButton(
              style: FilledButton.styleFrom(minimumSize: _minButtonSize),
              onPressed: onRetry,
              child: const Text('Try again'),
            ),
          ],
        ),
      ),
    ),
  );
}

/// What an empty tab says, centred and wrapped so it fits a 360dp screen.
class _EmptyState extends StatelessWidget {
  const _EmptyState({required this.message});
  final String message;

  @override
  Widget build(BuildContext context) => Center(
    child: Padding(
      padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 56),
      child: Text(message, textAlign: TextAlign.center),
    ),
  );
}

/// A status shown once, under the item heading, in homeowner words.
class _StatusLine extends StatelessWidget {
  const _StatusLine({required this.label});
  final String label;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(top: 6),
    child: Align(
      alignment: Alignment.centerLeft,
      child: AeraStatusChip(label: label, type: AeraStatusType.info),
    ),
  );
}
