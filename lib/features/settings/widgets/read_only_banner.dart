import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:intl/intl.dart';

import '../../../core/theme/aera_colors.dart';
import '../../../core/theme/aera_typography.dart';
import '../../../core/widgets/aera_button.dart';
import '../../auth/providers/auth_provider.dart';
import '../providers/company_cancellation_provider.dart';

/// Puts [ReadOnlyBanner] above the whole app (use it in
/// `MaterialApp.builder`), so every screen of every role shows it.
///
/// The widget tree is the same whether the company is open or cancelled, so
/// the screens below (and their navigation stack) are never rebuilt from
/// scratch when the state flips.
class ReadOnlyBannerHost extends ConsumerWidget {
  const ReadOnlyBannerHost({super.key, required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final cancelled = ref.watch(companyCancelledProvider);
    return Column(
      children: [
        const ReadOnlyBanner(),
        Expanded(
          // The banner now sits under the status bar, so the screens below
          // must not add that space a second time.
          child: MediaQuery.removePadding(
            context: context,
            removeTop: cancelled,
            child: child,
          ),
        ),
      ],
    );
  }
}

/// "This account is cancelled" strip. Shows nothing while the company is
/// open. Everyone sees what changed; only the OWNER sees the reopen deadline
/// and the Reopen account button.
class ReadOnlyBanner extends ConsumerWidget {
  const ReadOnlyBanner({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    if (!ref.watch(companyCancelledProvider)) return const SizedBox.shrink();

    final isOwner = ref.watch(currentRoleProvider) == 'OWNER';
    final until = ref.watch(companyReactivateUntilProvider);
    final reopen = ref.watch(reopenControllerProvider);
    // Large text on a small phone must scroll inside the banner rather than
    // push the screen below it out of sight.
    final maxHeight = MediaQuery.sizeOf(context).height * 0.4;

    return Material(
      color: AeraColors.warningSoft,
      child: SafeArea(
        bottom: false,
        child: ConstrainedBox(
          constraints: BoxConstraints(maxHeight: maxHeight),
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(16, 10, 16, 10),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Padding(
                      padding: EdgeInsets.only(top: 2),
                      child: Icon(
                        Icons.lock_outline,
                        size: 18,
                        color: AeraColors.warning,
                      ),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        CancellationCopy.bannerTitle,
                        style: AeraTypography.bodySm.copyWith(
                          color: AeraColors.ink,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 4),
                Text(
                  CancellationCopy.bannerBody,
                  style: AeraTypography.bodySm.copyWith(color: AeraColors.ink),
                ),
                if (isOwner) ...[
                  if (until != null) ...[
                    const SizedBox(height: 4),
                    Text(
                      until.isAfter(DateTime.now())
                          ? CancellationCopy.reopenUntil(
                              DateFormat('d MMM yyyy').format(until.toLocal()),
                            )
                          : CancellationCopy.windowEnded,
                      style: AeraTypography.bodySm.copyWith(
                        color: AeraColors.ink,
                      ),
                    ),
                  ],
                  const SizedBox(height: 10),
                  // The button stays even when the phone's clock says the
                  // deadline has passed: the server decides, and its answer
                  // is shown as a plain sentence below.
                  FittedBox(
                    fit: BoxFit.scaleDown,
                    alignment: Alignment.centerLeft,
                    child: AeraButton(
                      isFullWidth: false,
                      text: CancellationCopy.reopenButton,
                      variant: AeraButtonVariant.outline,
                      isLoading: reopen.isRunning,
                      onPressed: () => unawaited(
                        ref.read(reopenControllerProvider.notifier).reopen(),
                      ),
                    ),
                  ),
                  if (reopen.phase == ReopenPhase.failed &&
                      reopen.message != null)
                    Padding(
                      padding: const EdgeInsets.only(top: 6),
                      child: Text(
                        reopen.message!,
                        style: AeraTypography.bodySm.copyWith(
                          color: AeraColors.danger,
                        ),
                      ),
                    ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}
