import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/theme/aera_colors.dart';
import '../../../core/theme/aera_radii.dart';
import '../../../core/theme/aera_typography.dart';
import '../cache/cached_read.dart';
import '../outbox/job_outbox.dart';
import '../outbox/job_outbox_provider.dart';
import '../outbox/outbox_item.dart';
import '../outbox/outbox_photos.dart';
import '../outbox/technician_writes.dart';

/// Task 1.13b2 — what is still waiting on the phone, for one job (the job's
/// own screens) or for every job ([PendingUpdatesBanner.allJobs], technician
/// home). Draws nothing when nothing is waiting.
///
/// Waiting items get a count. Items that will never be sent (the server
/// turned them down, or they are too old) say so in plain words and offer
/// Discard — the only way a failed item leaves the queue.
class PendingUpdatesBanner extends ConsumerWidget {
  const PendingUpdatesBanner({super.key, required String this.jobId});

  const PendingUpdatesBanner.allJobs({super.key}) : jobId = null;

  /// The job to report on, or null for every job in the queue.
  final String? jobId;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final queue = ref.watch(jobOutboxProvider);
    final id = jobId;
    final pending = id == null ? queue.pending : queue.pendingForJob(id);
    final pendingCount = pending.length;
    final failed = id == null ? queue.failed : queue.failedForJob(id);
    if (pendingCount == 0 && failed.isEmpty) return const SizedBox.shrink();

    final boxes = <Widget>[];
    void add(Widget box) {
      if (boxes.isNotEmpty) boxes.add(const SizedBox(height: 8));
      boxes.add(box);
    }

    if (pendingCount > 0) {
      add(
        _BannerBox(
          background: AeraColors.accentSoft,
          icon: Icons.cloud_upload_outlined,
          iconColor: AeraColors.accentDeep,
          message: pendingUpdatesLabel(pendingCount),
        ),
      );
    }
    for (final item in failed) {
      add(
        _BannerBox(
          background: AeraColors.warningSoft,
          icon: Icons.error_outline,
          iconColor: AeraColors.warning,
          message: switch (item.failureReason) {
            OutboxFailureReason.expired => kExpiredUpdateMessage,
            OutboxFailureReason.fileMissing => kPhotoMissingMessage,
            OutboxFailureReason.dependencyFailed => kDependencyFailedMessage,
            _ => kFailedUpdateMessage,
          },
          detail: item.summary.isEmpty
              ? null
              : '${item.summary} · ${item.jobLabel}',
          onDiscard: () =>
              ref.read(jobOutboxProvider.notifier).discard(item.key),
        ),
      );
    }

    return Padding(
      padding: const EdgeInsets.only(bottom: 14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: boxes,
      ),
    );
  }
}

/// Task 1.13c-2a — says that what is on screen is a saved copy. Draws nothing
/// when every read in [reads] is live (or not loaded yet). With several saved
/// copies it describes the oldest one, the most cautious wording.
class StaleDataBanner extends StatelessWidget {
  const StaleDataBanner({super.key, required this.reads});

  final List<CachedRead<Object?>?> reads;

  @override
  Widget build(BuildContext context) {
    StaleReason? reason;
    DateTime? savedAt;
    for (final read in reads) {
      final readSavedAt = read?.savedAt;
      if (readSavedAt == null) continue;
      if (savedAt == null || readSavedAt.isBefore(savedAt)) {
        reason = read?.staleReason;
        savedAt = readSavedAt;
      }
    }
    if (reason == null || savedAt == null) return const SizedBox.shrink();

    return Padding(
      padding: const EdgeInsets.only(bottom: 14),
      child: _BannerBox(
        background: AeraColors.warningSoft,
        icon: Icons.cloud_off_outlined,
        iconColor: AeraColors.warning,
        message: staleBannerText(reason, savedAt: savedAt, now: DateTime.now()),
      ),
    );
  }
}

class _BannerBox extends StatelessWidget {
  const _BannerBox({
    required this.background,
    required this.icon,
    required this.iconColor,
    required this.message,
    this.detail,
    this.onDiscard,
  });

  final Color background;
  final IconData icon;
  final Color iconColor;
  final String message;
  final String? detail;
  final VoidCallback? onDiscard;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
      decoration: BoxDecoration(
        color: background,
        borderRadius: AeraRadii.borderMd,
      ),
      child: Row(
        children: [
          Icon(icon, size: 20, color: iconColor),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  message,
                  style: AeraTypography.bodyMedium.copyWith(
                    color: AeraColors.ink,
                  ),
                ),
                if (detail != null) Text(detail!, style: AeraTypography.label),
              ],
            ),
          ),
          if (onDiscard != null)
            TextButton(
              onPressed: onDiscard,
              style: TextButton.styleFrom(minimumSize: const Size(64, 48)),
              child: Text(
                'Discard',
                style: AeraTypography.bodyMedium.copyWith(
                  color: AeraColors.danger,
                  fontWeight: FontWeight.w700,
                ),
              ),
            ),
        ],
      ),
    );
  }
}
