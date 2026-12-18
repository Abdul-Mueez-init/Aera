import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/theme/aera_colors.dart';
import '../../core/theme/aera_typography.dart';
import 'data/portal_repository.dart';
import 'providers/portal_provider.dart';
import 'widgets/portal_contact_tiles.dart';

/// The closed portal screen (`/p/closed`, handoff 6.3 / G6).
///
/// Shown when the link or session is dead: deactivated after the job
/// ended, already opened on another device, expired, or invalid. Whatever
/// happened, the message tells the customer to ask their service provider
/// for a new link. When the backend's 410 payload has a phone number or
/// email to call, the contact tiles follow; when it has none, there is no
/// "contact" heading either.
class PortalClosedScreen extends ConsumerWidget {
  const PortalClosedScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final closed = ref.watch(portalClosedProvider);
    final variant = closed?.variant ?? PortalClosedVariant.invalid;
    final contact = closed?.contact;
    final companyName = contact?.companyName ?? 'your service provider';

    final (icon, title, message) = switch (variant) {
      PortalClosedVariant.alreadyUsed => (
        Icons.devices_outlined,
        'This link was already used',
        'It was already opened on another device. '
            'Ask $companyName to send you a new link.',
      ),
      PortalClosedVariant.expired => (
        Icons.schedule_outlined,
        'This link has expired',
        'It is too old to open. Ask $companyName to send you a new link.',
      ),
      PortalClosedVariant.invalid => (
        Icons.link_off_outlined,
        "This link doesn't work",
        'Check that you opened the whole link $companyName sent you. '
            "If it still doesn't work, ask them to send you a new link.",
      ),
      _ => (
        Icons.lock_outline,
        'This link is no longer active',
        "Your service details can't be opened with it anymore. "
            'If you still need them, ask $companyName to send you a new link.',
      ),
    };

    // The heading only appears when there is something under it.
    final contactToShow = contact != null && portalHasContactTiles(contact)
        ? contact
        : null;

    return Scaffold(
      backgroundColor: AeraColors.canvas,
      body: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(24),
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 480),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Center(
                    child: Container(
                      width: 72,
                      height: 72,
                      decoration: const BoxDecoration(
                        color: AeraColors.accentSoft,
                        shape: BoxShape.circle,
                      ),
                      child: Icon(icon, size: 32, color: AeraColors.accent),
                    ),
                  ),
                  const SizedBox(height: 20),
                  Text(
                    title,
                    textAlign: TextAlign.center,
                    style: AeraTypography.h2.copyWith(
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                  const SizedBox(height: 8),
                  Text(
                    message,
                    textAlign: TextAlign.center,
                    style: AeraTypography.body.copyWith(
                      color: AeraColors.inkSoft,
                    ),
                  ),
                  if (contactToShow != null) ...[
                    const SizedBox(height: 24),
                    Text(
                      'CONTACT ${contactToShow.companyName.toUpperCase()}',
                      textAlign: TextAlign.center,
                      style: AeraTypography.labelUpper.copyWith(
                        color: AeraColors.inkSoft,
                      ),
                    ),
                    const SizedBox(height: 12),
                    PortalContactTiles(contact: contactToShow),
                  ],
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
