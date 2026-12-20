import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/theme/aera_colors.dart';
import '../../core/theme/aera_typography.dart';
import '../../core/widgets/aera_button.dart';
import '../../core/widgets/aera_card.dart';
import '../accounting/providers/accounting_provider.dart'
    show externalUrlOpenerProvider;
import 'support_copy.dart';

/// "Support": how to reach us and how fast we reply. Read-only, so it works
/// for every role and also while the company is cancelled.
class SupportScreen extends ConsumerStatefulWidget {
  const SupportScreen({super.key});

  @override
  ConsumerState<SupportScreen> createState() => _SupportScreenState();
}

class _SupportScreenState extends ConsumerState<SupportScreen> {
  String? _notice;

  void _showNotice(String text) {
    if (!mounted) return;
    setState(() => _notice = text);
  }

  Future<bool> _copyAddress() async {
    try {
      await Clipboard.setData(const ClipboardData(text: SupportCopy.email));
      return true;
    } catch (_) {
      return false;
    }
  }

  Future<void> _openEmailApp() async {
    var opened = false;
    try {
      opened = await ref.read(externalUrlOpenerProvider)(
        Uri(scheme: 'mailto', path: SupportCopy.email),
      );
    } catch (_) {
      opened = false;
    }
    if (opened) return;
    // No email app on this phone: copy the address instead, and say so.
    final copied = await _copyAddress();
    _showNotice(copied ? SupportCopy.noEmailApp : SupportCopy.copyFailed);
  }

  Future<void> _copyOnly() async {
    final copied = await _copyAddress();
    _showNotice(copied ? SupportCopy.copied : SupportCopy.copyFailed);
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: AeraColors.canvas,
      appBar: AppBar(title: const Text(SupportCopy.screenTitle)),
      body: ListView(
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
        children: [
          AeraCard(
            padding: const EdgeInsets.all(16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  SupportCopy.heading,
                  style: AeraTypography.h3.copyWith(
                    fontWeight: FontWeight.w700,
                  ),
                ),
                const SizedBox(height: 8),
                Text(
                  SupportCopy.promise,
                  style: AeraTypography.body.copyWith(color: AeraColors.ink),
                ),
              ],
            ),
          ),
          const SizedBox(height: 12),
          // The address itself is the tappable row (opens the email app).
          AeraCard(
            padding: EdgeInsets.zero,
            child: InkWell(
              onTap: _openEmailApp,
              borderRadius: BorderRadius.circular(18),
              child: ConstrainedBox(
                constraints: const BoxConstraints(minHeight: 56),
                child: Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 16,
                    vertical: 8,
                  ),
                  child: Row(
                    children: [
                      const Icon(
                        Icons.mail_outline,
                        color: AeraColors.accent,
                        size: 22,
                      ),
                      const SizedBox(width: 12),
                      Expanded(
                        child: Text(
                          SupportCopy.email,
                          style: AeraTypography.bodySm.copyWith(
                            fontWeight: FontWeight.w700,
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
            ),
          ),
          const SizedBox(height: 12),
          AeraButton(
            text: SupportCopy.emailButton,
            icon: const Icon(
              Icons.send_outlined,
              size: 18,
              color: Colors.white,
            ),
            onPressed: _openEmailApp,
          ),
          const SizedBox(height: 8),
          AeraButton(
            text: SupportCopy.copyButton,
            variant: AeraButtonVariant.outline,
            icon: const Icon(Icons.copy_outlined, size: 18),
            onPressed: _copyOnly,
          ),
          if (_notice != null) ...[
            const SizedBox(height: 12),
            Semantics(
              liveRegion: true,
              child: Text(
                _notice!,
                style: AeraTypography.bodySm.copyWith(color: AeraColors.ink),
              ),
            ),
          ],
        ],
      ),
    );
  }
}
