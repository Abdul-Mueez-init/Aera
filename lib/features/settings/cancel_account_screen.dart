import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../core/theme/aera_colors.dart';
import '../../core/theme/aera_typography.dart';
import '../../core/widgets/aera_button.dart';
import '../../core/widgets/aera_card.dart';
import '../../core/widgets/aera_text_field.dart';
import '../auth/providers/auth_provider.dart';
import 'providers/company_cancellation_provider.dart';

/// Where "Cancel account" and "Go to Export my data" lead back to: the More
/// screen, which holds both the entry and the export row.
const String _moreRoute = '/more';

/// Task 2.2 C2 — the owner's cancel confirmation, in plain words.
///
/// Reached only from the OWNER's More screen (the route guard and the server
/// both enforce OWNER too). A wrong password stays on this screen with a
/// sentence; success flips the app to read-only (banner included) and leaves
/// the screen. The server's words and codes are never shown.
class CancelAccountScreen extends ConsumerStatefulWidget {
  const CancelAccountScreen({super.key});

  @override
  ConsumerState<CancelAccountScreen> createState() =>
      _CancelAccountScreenState();
}

class _CancelAccountScreenState extends ConsumerState<CancelAccountScreen> {
  final TextEditingController _password = TextEditingController();

  @override
  void initState() {
    super.initState();
    // An old failure from an earlier visit must not greet the person. Done
    // after the first frame: a provider may not change while widgets build.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) ref.read(cancelControllerProvider.notifier).reset();
    });
  }

  @override
  void dispose() {
    _password.dispose();
    super.dispose();
  }

  void _leave() {
    if (context.canPop()) {
      context.pop();
    } else {
      context.go(_moreRoute);
    }
  }

  void _submit() {
    // Not trimmed: a password may begin or end with a space.
    final controller = ref.read(cancelControllerProvider.notifier);
    unawaited(controller.cancel(_password.text));
  }

  @override
  Widget build(BuildContext context) {
    final cancelled = ref.watch(companyCancelledProvider);
    final state = ref.watch(cancelControllerProvider);

    // The cancel just went through: the banner is already showing, so go back.
    ref.listen<bool>(companyCancelledProvider, (previous, next) {
      if (next && previous == false && mounted) _leave();
    });

    return Scaffold(
      backgroundColor: AeraColors.canvas,
      appBar: AppBar(title: const Text(CancellationCopy.cancelScreenTitle)),
      body: SafeArea(
        // A ListView: large text on a 360dp phone, or the keyboard, scrolls
        // instead of overflowing.
        child: ListView(
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
          children: cancelled ? _alreadyCancelled() : _confirmation(state),
        ),
      ),
    );
  }

  List<Widget> _alreadyCancelled() => [
    Text(
      CancellationCopy.alreadyCancelled,
      style: AeraTypography.body.copyWith(color: AeraColors.ink),
    ),
    const SizedBox(height: 16),
    AeraButton(
      text: CancellationCopy.keepButton,
      variant: AeraButtonVariant.outline,
      onPressed: _leave,
    ),
  ];

  List<Widget> _confirmation(CancelState state) {
    final running = state.isRunning;
    final failedMessage = state.phase == CancelPhase.failed
        ? state.message
        : null;

    return [
      Text(
        CancellationCopy.cancelIntro,
        style: AeraTypography.body.copyWith(color: AeraColors.ink),
      ),
      const SizedBox(height: 16),
      _ListCard(
        heading: CancellationCopy.stopsHeading,
        items: CancellationCopy.stops,
      ),
      const SizedBox(height: 12),
      _ListCard(
        heading: CancellationCopy.staysHeading,
        items: CancellationCopy.stays,
      ),
      const SizedBox(height: 12),
      AeraCard(
        padding: const EdgeInsets.all(14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              CancellationCopy.exportReminder,
              style: AeraTypography.bodySm.copyWith(color: AeraColors.ink),
            ),
            const SizedBox(height: 4),
            // Text, not a fixed-width button: it wraps at large text sizes.
            TextButton(
              style: TextButton.styleFrom(
                minimumSize: const Size(48, 48),
                padding: EdgeInsets.zero,
                alignment: Alignment.centerLeft,
                foregroundColor: AeraColors.accent,
              ),
              onPressed: running ? null : _leave,
              child: const Text(CancellationCopy.exportLink),
            ),
          ],
        ),
      ),
      const SizedBox(height: 20),
      AeraTextField(
        label: CancellationCopy.passwordLabel,
        hintText: CancellationCopy.passwordHint,
        controller: _password,
        obscureText: true,
        keyboardType: TextInputType.visiblePassword,
        readOnly: running,
      ),
      if (failedMessage != null)
        Padding(
          padding: const EdgeInsets.only(top: 8),
          // Read out when it appears, so a screen reader hears the problem.
          child: Semantics(
            liveRegion: true,
            child: Text(
              failedMessage,
              style: AeraTypography.bodySm.copyWith(color: AeraColors.danger),
            ),
          ),
        ),
      const SizedBox(height: 20),
      AeraButton(
        text: CancellationCopy.cancelButton,
        variant: AeraButtonVariant.danger,
        isLoading: running,
        onPressed: _submit,
      ),
      const SizedBox(height: 12),
      AeraButton(
        text: CancellationCopy.keepButton,
        variant: AeraButtonVariant.outline,
        onPressed: running ? null : _leave,
      ),
    ];
  }
}

/// A heading with plain bullet lines, inside a card.
class _ListCard extends StatelessWidget {
  const _ListCard({required this.heading, required this.items});

  final String heading;
  final List<String> items;

  @override
  Widget build(BuildContext context) {
    return AeraCard(
      padding: const EdgeInsets.all(14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            heading,
            style: AeraTypography.h3.copyWith(color: AeraColors.ink),
          ),
          const SizedBox(height: 8),
          for (final item in items)
            Padding(
              padding: const EdgeInsets.only(bottom: 6),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Padding(
                    padding: EdgeInsets.only(top: 7, right: 10),
                    child: Icon(Icons.circle, size: 6, color: AeraColors.ink),
                  ),
                  Expanded(
                    child: Text(
                      item,
                      style: AeraTypography.bodySm.copyWith(
                        color: AeraColors.ink,
                      ),
                    ),
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}
