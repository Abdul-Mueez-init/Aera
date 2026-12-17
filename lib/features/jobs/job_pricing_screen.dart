import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/network/api_response.dart';
import '../../core/theme/aera_colors.dart';
import '../../core/theme/aera_spacing.dart';
import '../../core/theme/aera_typography.dart';
import '../../core/widgets/aera_app_bar.dart';
import '../../core/widgets/aera_button.dart';
import '../../core/widgets/aera_card.dart';
import '../../core/widgets/aera_text_field.dart';
import '../pricebook/data/pricebook_repository.dart' show parsePriceToMinor;
import 'data/jobs_repository.dart';
import 'job_price_label.dart';
import 'providers/jobs_provider.dart';

const _kAlreadyInvoiced = 'This job already has an invoice.';

/// What the office reads when a price cannot be saved. Never the error code
/// or the server's own wording.
String _saveErrorMessage(Object error) =>
    switch (error is ApiException ? error.code : null) {
      'JOB_ALREADY_INVOICED' => _kAlreadyInvoiced,
      'CHANGE_REQUEST_NOT_OPEN' => 'This request is no longer open.',
      _ => "Couldn't save the price. Try again.",
    };

/// Office pricing of what technicians logged without a price (OWNER and
/// DISPATCHER; the route guard keeps technicians out, the server enforces it).
class JobPricingScreen extends ConsumerStatefulWidget {
  const JobPricingScreen({super.key, required this.jobId});

  final String jobId;

  @override
  ConsumerState<JobPricingScreen> createState() => _JobPricingScreenState();
}

class _JobPricingScreenState extends ConsumerState<JobPricingScreen> {
  @override
  void initState() {
    super.initState();
    // The job may be cached from before the technician added to it.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _reload();
    });
  }

  void _reload() {
    ref.invalidate(jobDetailProvider(widget.jobId));
    ref.invalidate(jobChangeRequestsProvider(widget.jobId));
  }

  Future<void> _save(Future<void> Function(JobsRepository) write) async {
    String message;
    try {
      await write(ref.read(jobsRepositoryProvider));
      message = 'Price saved.';
    } catch (error) {
      message = _saveErrorMessage(error);
    }
    if (!mounted) return;
    // Also after a failure: a 409 means what is on screen is out of date.
    _reload();
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(SnackBar(content: Text(message)));
  }

  @override
  Widget build(BuildContext context) {
    final job = ref.watch(jobDetailProvider(widget.jobId));
    final requests = ref.watch(jobChangeRequestsProvider(widget.jobId));

    return Scaffold(
      backgroundColor: AeraColors.canvas,
      appBar: const AeraAppBar(title: 'Pricing'),
      body: SafeArea(child: _body(job, requests)),
    );
  }

  Widget _body(
    AsyncValue<Job> jobAsync,
    AsyncValue<List<JobChangeRequest>> requestsAsync,
  ) {
    final job = jobAsync.valueOrNull;
    final requests = requestsAsync.valueOrNull;
    if (job == null || requests == null) {
      if (jobAsync.hasError || requestsAsync.hasError) {
        return Center(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              const Text("Couldn't load prices."),
              TextButton(onPressed: _reload, child: const Text('Try again')),
            ],
          ),
        );
      }
      return const Center(child: CircularProgressIndicator());
    }

    final open = requests.where((r) => r.isOpen).toList();
    if (job.parts.isEmpty && open.isEmpty) {
      return const Center(child: Text('Nothing to price.'));
    }
    // The server refuses to re-price parts once any invoice exists.
    final invoiced = job.invoices.isNotEmpty;

    return ListView(
      padding: const EdgeInsets.all(AeraSpacing.s4),
      children: [
        if (job.parts.isNotEmpty) ...[
          Text('Parts', style: AeraTypography.h3),
          const SizedBox(height: AeraSpacing.s2),
          if (invoiced) ...[
            Text(_kAlreadyInvoiced, style: AeraTypography.bodySm),
            const SizedBox(height: AeraSpacing.s2),
          ],
          for (final part in job.parts)
            _PriceRow(
              key: ValueKey('part-${part.id}'),
              title:
                  '${part.name} × ${part.quantity.toStringAsFixed(part.quantity == part.quantity.roundToDouble() ? 0 : 2)}',
              fieldLabel: 'Price per unit',
              priceMinor: part.unitPriceMinor,
              currency: part.currency,
              editable: !invoiced,
              onSave: (minor) => _save(
                (repo) => repo.priceJobPart(widget.jobId, part.id, minor),
              ),
            ),
          const SizedBox(height: AeraSpacing.s4),
        ],
        if (open.isNotEmpty) ...[
          Text('Change requests', style: AeraTypography.h3),
          const SizedBox(height: AeraSpacing.s2),
          for (final request in open)
            _PriceRow(
              key: ValueKey('change-${request.id}'),
              title: request.reason,
              detail: request.description,
              fieldLabel: 'Estimated price',
              priceMinor: request.estimatedPriceMinor,
              currency: request.currency,
              editable: true,
              onSave: (minor) => _save(
                (repo) =>
                    repo.priceChangeRequest(widget.jobId, request.id, minor),
              ),
            ),
        ],
      ],
    );
  }
}

/// One item: its price when it has one, otherwise a field to set it.
class _PriceRow extends StatefulWidget {
  const _PriceRow({
    super.key,
    required this.title,
    required this.fieldLabel,
    required this.priceMinor,
    required this.currency,
    required this.editable,
    required this.onSave,
    this.detail,
  });

  final String title;
  final String? detail;
  final String fieldLabel;
  final int? priceMinor;
  final String currency;
  final bool editable;
  final Future<void> Function(int minor) onSave;

  @override
  State<_PriceRow> createState() => _PriceRowState();
}

class _PriceRowState extends State<_PriceRow> {
  final _controller = TextEditingController();
  bool _saving = false;

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    final minor = parsePriceToMinor(_controller.text);
    if (minor == null) {
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(const SnackBar(content: Text('Enter a valid price.')));
      return;
    }
    setState(() => _saving = true);
    await widget.onSave(minor);
    if (mounted) setState(() => _saving = false);
  }

  @override
  Widget build(BuildContext context) {
    final detail = widget.detail;
    return Padding(
      padding: const EdgeInsets.only(bottom: AeraSpacing.s3),
      child: AeraCard(
        padding: const EdgeInsets.all(AeraSpacing.s4),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(widget.title, style: AeraTypography.bodyMedium),
            if (detail != null && detail.isNotEmpty)
              Text(detail, style: AeraTypography.bodySm),
            const SizedBox(height: AeraSpacing.s2),
            if (widget.priceMinor != null || !widget.editable)
              Text(
                jobPriceLabel(widget.priceMinor, widget.currency),
                style: AeraTypography.bodySm,
              )
            else ...[
              AeraTextField(
                label: '${widget.fieldLabel} (${widget.currency})',
                hintText: '0.00',
                controller: _controller,
                keyboardType: const TextInputType.numberWithOptions(
                  decimal: true,
                ),
              ),
              const SizedBox(height: AeraSpacing.s2),
              AeraButton(
                text: 'Save',
                isLoading: _saving,
                onPressed: _saving ? null : _submit,
              ),
            ],
          ],
        ),
      ),
    );
  }
}
