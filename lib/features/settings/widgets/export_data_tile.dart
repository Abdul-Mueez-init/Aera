import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/theme/aera_colors.dart';
import '../../../core/theme/aera_typography.dart';
import '../../../core/widgets/aera_card.dart';
import '../providers/export_provider.dart';

/// "Export my data" row for the More screen. The caller shows it to the
/// OWNER only (the server enforces that too).
///
/// Idle, running (spinner, taps ignored) and failed (plain sentence, tap to
/// try again) all live in this one row; success hands over to the system
/// share sheet and the row goes back to idle.
class ExportDataTile extends ConsumerWidget {
  const ExportDataTile({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final state = ref.watch(exportControllerProvider);
    final running = state.isRunning;
    final failed = state.phase == ExportPhase.failed;

    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: InkWell(
        onTap: running ? null : () => _start(context, ref),
        borderRadius: BorderRadius.circular(12),
        child: AeraCard(
          padding: const EdgeInsets.all(12),
          child: Row(
            children: [
              Container(
                width: 40,
                height: 40,
                decoration: BoxDecoration(
                  color: AeraColors.surfaceSubtle,
                  borderRadius: BorderRadius.circular(10),
                ),
                child: const Icon(
                  Icons.file_download_outlined,
                  color: AeraColors.accent,
                  size: 20,
                ),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      ExportCopy.title,
                      style: AeraTypography.bodySm.copyWith(
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    Text(
                      running ? ExportCopy.preparing : ExportCopy.subtitle,
                      style: AeraTypography.label.copyWith(
                        color: AeraColors.outline,
                      ),
                    ),
                    if (failed)
                      Padding(
                        padding: const EdgeInsets.only(top: 6),
                        child: Text(
                          state.message ?? ExportCopy.failed,
                          style: AeraTypography.label.copyWith(
                            color: AeraColors.danger,
                          ),
                        ),
                      ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              if (running)
                const SizedBox(
                  width: 18,
                  height: 18,
                  child: CircularProgressIndicator(strokeWidth: 2),
                )
              else if (failed)
                Text(
                  ExportCopy.retry,
                  style: AeraTypography.label.copyWith(
                    color: AeraColors.accent,
                    fontWeight: FontWeight.w700,
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }

  void _start(BuildContext context, WidgetRef ref) {
    // iPad anchors its share popover to this row.
    final box = context.findRenderObject() as RenderBox?;
    final origin = box != null && box.hasSize
        ? box.localToGlobal(Offset.zero) & box.size
        : null;
    unawaited(
      ref.read(exportControllerProvider.notifier).start(shareOrigin: origin),
    );
  }
}
