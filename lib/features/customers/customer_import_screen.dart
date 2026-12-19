import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/theme/aera_colors.dart';
import '../../core/theme/aera_spacing.dart';
import '../../core/theme/aera_typography.dart';
import '../../core/widgets/aera_app_bar.dart';
import '../../core/widgets/aera_button.dart';
import '../../core/widgets/aera_card.dart';
import 'data/customer_import_repository.dart';
import 'providers/customer_import_provider.dart';

/// The most skipped rows listed on screen; the counts above them are exact.
const int _maxRowsShown = 200;

/// Choose a CSV file, see what would happen, then add the customers.
/// Owners and dispatchers only: the Customers screen hides the way in for
/// everyone else, and the server refuses everyone else anyway.
class CustomerImportScreen extends ConsumerWidget {
  const CustomerImportScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final state = ref.watch(customerImportControllerProvider);
    final controller = ref.read(customerImportControllerProvider.notifier);

    return PopScope(
      // Leaving mid-import would hide whether it worked.
      canPop: !state.busy,
      child: Scaffold(
        backgroundColor: AeraColors.canvas,
        appBar: const AeraAppBar(title: ImportCopy.title),
        body: SafeArea(child: _body(state, controller)),
        bottomNavigationBar: _actions(context, state, controller),
      ),
    );
  }

  Widget _body(ImportState state, CustomerImportController controller) {
    switch (state.phase) {
      case ImportPhase.idle:
        return _StartView(
          message: state.message,
          onChoose: controller.chooseFile,
        );
      case ImportPhase.reading:
      case ImportPhase.previewing:
        return const _Working(text: ImportCopy.checking);
      case ImportPhase.ready:
      case ImportPhase.committing:
      case ImportPhase.done:
        return _ReportView(state: state);
    }
  }

  Widget? _actions(
    BuildContext context,
    ImportState state,
    CustomerImportController controller,
  ) {
    switch (state.phase) {
      case ImportPhase.idle:
      case ImportPhase.reading:
      case ImportPhase.previewing:
        return null;
      case ImportPhase.ready:
      case ImportPhase.committing:
        final committing = state.phase == ImportPhase.committing;
        final ok = state.report?.summary.ok ?? 0;
        return _ActionBar(
          children: [
            AeraButton(
              text: committing
                  ? ImportCopy.importing
                  : ok > 0
                  ? 'Import ${ImportCopy.customers(ok)}'
                  : 'Nothing to import',
              isLoading: committing,
              onPressed: (!committing && ok > 0)
                  ? controller.startImport
                  : null,
            ),
            const SizedBox(height: AeraSpacing.s2),
            AeraButton(
              text: ImportCopy.chooseAnother,
              variant: AeraButtonVariant.outline,
              onPressed: committing ? null : controller.chooseFile,
            ),
          ],
        );
      case ImportPhase.done:
        return _ActionBar(
          children: [
            AeraButton(
              text: ImportCopy.done,
              onPressed: () => Navigator.of(context).maybePop(),
            ),
          ],
        );
    }
  }
}

class _ActionBar extends StatelessWidget {
  const _ActionBar({required this.children});

  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    return Container(
      decoration: const BoxDecoration(
        color: AeraColors.surface,
        border: Border(top: BorderSide(color: AeraColors.line)),
      ),
      child: SafeArea(
        top: false,
        child: Padding(
          padding: const EdgeInsets.all(AeraSpacing.s4),
          child: Column(mainAxisSize: MainAxisSize.min, children: children),
        ),
      ),
    );
  }
}

class _Working extends StatelessWidget {
  const _Working({required this.text});

  final String text;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(AeraSpacing.s6),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const CircularProgressIndicator(),
            const SizedBox(height: AeraSpacing.s4),
            Text(text, textAlign: TextAlign.center, style: AeraTypography.body),
          ],
        ),
      ),
    );
  }
}

class _StartView extends StatelessWidget {
  const _StartView({required this.message, required this.onChoose});

  final String? message;
  final VoidCallback onChoose;

  @override
  Widget build(BuildContext context) {
    return ListView(
      padding: const EdgeInsets.all(AeraSpacing.s4),
      children: [
        if (message != null) ...[
          _Notice(text: message!),
          const SizedBox(height: AeraSpacing.s3),
        ],
        AeraCard(
          padding: const EdgeInsets.all(AeraSpacing.s4),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(ImportCopy.intro, style: AeraTypography.body),
              const SizedBox(height: AeraSpacing.s3),
              Text(ImportCopy.needs, style: AeraTypography.bodySm),
              const SizedBox(height: AeraSpacing.s3),
              Text(ImportCopy.safe, style: AeraTypography.bodySm),
            ],
          ),
        ),
        const SizedBox(height: AeraSpacing.s4),
        AeraButton(
          text: ImportCopy.choose,
          icon: const Icon(
            Icons.upload_file,
            size: 18,
            color: AeraColors.surface,
          ),
          onPressed: onChoose,
        ),
      ],
    );
  }
}

/// A warning in plain words, with room to wrap at large text sizes.
class _Notice extends StatelessWidget {
  const _Notice({required this.text});

  final String text;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.all(AeraSpacing.s3),
      decoration: BoxDecoration(
        color: AeraColors.warningSoft,
        borderRadius: BorderRadius.circular(10),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Icon(Icons.info_outline, size: 20, color: AeraColors.warning),
          const SizedBox(width: AeraSpacing.s2),
          Expanded(child: Text(text, style: AeraTypography.bodySm)),
        ],
      ),
    );
  }
}

class _ReportView extends StatelessWidget {
  const _ReportView({required this.state});

  final ImportState state;

  @override
  Widget build(BuildContext context) {
    final report = state.report!;
    final done = state.phase == ImportPhase.done;
    final problems = report.problemRows;
    final shown = math.min(problems.length, _maxRowsShown);
    final hidden = problems.length - shown;

    return ListView.builder(
      padding: const EdgeInsets.all(AeraSpacing.s4),
      itemCount: 1 + shown + (hidden > 0 ? 1 : 0),
      itemBuilder: (context, index) {
        if (index == 0) {
          return _Header(
            state: state,
            done: done,
            hasProblems: problems.isNotEmpty,
          );
        }
        if (index <= shown) {
          return _ProblemTile(row: problems[index - 1]);
        }
        return Padding(
          padding: const EdgeInsets.only(top: AeraSpacing.s2),
          child: Text(
            'And ${ImportCopy.customers(hidden)} more are not listed here.',
            style: AeraTypography.bodySm,
          ),
        );
      },
    );
  }
}

class _Header extends StatelessWidget {
  const _Header({
    required this.state,
    required this.done,
    required this.hasProblems,
  });

  final ImportState state;
  final bool done;
  final bool hasProblems;

  @override
  Widget build(BuildContext context) {
    final report = state.report!;
    final summary = report.summary;
    final ignored = report.ignoredColumns;
    final listed = ignored.take(10).join(', ');
    final more = ignored.length - 10;

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (state.message != null) ...[
          _Notice(text: state.message!),
          const SizedBox(height: AeraSpacing.s3),
        ],
        if (done)
          Text(ImportCopy.finished, style: AeraTypography.h2)
        else
          const _Notice(text: ImportCopy.nothingYet),
        if (state.fileName != null) ...[
          const SizedBox(height: AeraSpacing.s3),
          Text(
            state.fileName!,
            style: AeraTypography.bodyMedium,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
          ),
        ],
        const SizedBox(height: AeraSpacing.s3),
        AeraCard(
          padding: const EdgeInsets.all(AeraSpacing.s4),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (done) ...[
                _SummaryLine(
                  icon: Icons.check_circle_outline,
                  color: AeraColors.success,
                  text: summary.created == 0
                      ? 'No new customers were added'
                      : '${ImportCopy.customers(summary.created)} added',
                ),
                _SummaryLine(
                  icon: Icons.people_outline,
                  color: AeraColors.info,
                  text: '${summary.duplicate} skipped, already in Aera',
                ),
                _SummaryLine(
                  icon: Icons.error_outline,
                  color: AeraColors.warning,
                  text: '${summary.error} skipped, with problems',
                ),
              ] else ...[
                _SummaryLine(
                  icon: Icons.check_circle_outline,
                  color: AeraColors.success,
                  text: '${summary.ok} ready to import',
                ),
                _SummaryLine(
                  icon: Icons.people_outline,
                  color: AeraColors.info,
                  text: '${summary.duplicate} already in Aera',
                ),
                _SummaryLine(
                  icon: Icons.error_outline,
                  color: AeraColors.warning,
                  text: '${summary.error} with problems',
                ),
              ],
            ],
          ),
        ),
        if (!done && summary.ok == 0) ...[
          const SizedBox(height: AeraSpacing.s3),
          Text(ImportCopy.nothingToImport, style: AeraTypography.bodySm),
        ],
        if (ignored.isNotEmpty) ...[
          const SizedBox(height: AeraSpacing.s3),
          Text(
            more > 0
                ? "We didn't use these columns: $listed, and $more more."
                : "We didn't use these columns: $listed.",
            style: AeraTypography.bodySm,
          ),
        ],
        if (hasProblems) ...[
          const SizedBox(height: AeraSpacing.s5),
          Text(
            done ? ImportCopy.rowsHeadingAfter : ImportCopy.rowsHeading,
            style: AeraTypography.h3,
          ),
          const SizedBox(height: AeraSpacing.s1),
          Text(ImportCopy.rowsHelp, style: AeraTypography.bodySm),
          const SizedBox(height: AeraSpacing.s3),
        ],
      ],
    );
  }
}

class _SummaryLine extends StatelessWidget {
  const _SummaryLine({
    required this.icon,
    required this.color,
    required this.text,
  });

  final IconData icon;
  final Color color;
  final String text;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: AeraSpacing.s1),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(icon, size: 20, color: color),
          const SizedBox(width: AeraSpacing.s2),
          Expanded(child: Text(text, style: AeraTypography.body)),
        ],
      ),
    );
  }
}

class _ProblemTile extends StatelessWidget {
  const _ProblemTile({required this.row});

  final ImportRow row;

  @override
  Widget build(BuildContext context) {
    final name = row.name;
    final title = (name == null || name.isEmpty)
        ? 'Row ${row.row}'
        : 'Row ${row.row}: $name';
    return Padding(
      padding: const EdgeInsets.only(bottom: AeraSpacing.s2),
      child: AeraCard(
        padding: const EdgeInsets.all(AeraSpacing.s3),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(title, style: AeraTypography.bodyMedium),
            if (row.reason != null) ...[
              const SizedBox(height: AeraSpacing.s1),
              Text(row.reason!, style: AeraTypography.bodySm),
            ],
          ],
        ),
      ),
    );
  }
}
