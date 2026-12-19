import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import '../../core/theme/aera_colors.dart';
import '../../core/theme/aera_radii.dart';
import '../../core/theme/aera_typography.dart';
import '../../core/widgets/aera_button.dart';
import '../../core/widgets/aera_card.dart';
import '../auth/providers/auth_provider.dart';
import '../team/widgets/invitation_code_dialog.dart';
import 'providers/onboarding_wizard_provider.dart';

class OnboardingCompleteScreen extends ConsumerWidget {
  const OnboardingCompleteScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final wizard = ref.watch(onboardingWizardProvider);
    return Scaffold(
      backgroundColor: AeraColors.canvas,
      body: SafeArea(
        child: _CompletionContent(wizard: wizard, ref: ref),
      ),
    );
  }
}

class _CompletionContent extends StatelessWidget {
  const _CompletionContent({required this.wizard, required this.ref});
  final OnboardingWizardState wizard;
  final WidgetRef ref;

  @override
  Widget build(BuildContext context) {
    final selectedZones = [
      ...wizard.zoneObjects.map((z) => z.name),
      ...wizard.customZoneNames,
    ].join(', ');
    final selectedServices = wizard.selectedServices
        .map((s) => s.name)
        .join(', ');
    final areaCount =
        wizard.selectedZoneIds.length + wizard.customZoneNames.length;
    final areaWord = areaCount == 1 ? 'area' : 'areas';
    return ListView(
      padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 18),
      children: [
        const SizedBox(height: 20),
        AeraCard(
          padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 24),
          child: Column(
            children: [
              const Icon(Icons.task_alt, color: AeraColors.success, size: 56),
              const SizedBox(height: 16),
              Text(
                "You're set up",
                textAlign: TextAlign.center,
                style: AeraTypography.display.copyWith(fontSize: 24),
              ),
              const SizedBox(height: 8),
              Text(
                wizard.name.trim().isEmpty
                    ? 'Your company details, service area and services are '
                          'saved.'
                    : '${wizard.name} is ready. Your company details, '
                          'service area and services are saved.',
                textAlign: TextAlign.center,
                style: AeraTypography.bodySm.copyWith(
                  color: AeraColors.inkSoft,
                  height: 1.4,
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: 16),
        AeraCard(
          padding: const EdgeInsets.all(16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                'What we saved',
                style: AeraTypography.labelUpper.copyWith(
                  fontSize: 10,
                  color: AeraColors.inkSoft,
                ),
              ),
              const SizedBox(height: 12),
              _manifestRow(Icons.corporate_fare, 'Company', wizard.name),
              const SizedBox(height: 10),
              _manifestRow(
                Icons.phone_outlined,
                'Phone number',
                wizard.phone.isEmpty ? 'Not set' : wizard.phone,
              ),
              const SizedBox(height: 10),
              _manifestRow(
                Icons.share_location,
                'Business address',
                wizard.resolvedAddress ?? 'Not set',
              ),
              const SizedBox(height: 10),
              _manifestRow(
                Icons.radar,
                'Service area',
                '${wizard.radiusKm} km • $areaCount $areaWord',
              ),
              if (selectedZones.isNotEmpty) ...[
                const SizedBox(height: 6),
                Padding(
                  padding: const EdgeInsets.only(left: 44),
                  child: Text(
                    selectedZones,
                    style: AeraTypography.label.copyWith(
                      color: AeraColors.inkSoft,
                    ),
                  ),
                ),
              ],
              const SizedBox(height: 10),
              _manifestRow(
                Icons.home_repair_service_outlined,
                'Services',
                '${wizard.selectedServices.length} selected',
              ),
              if (selectedServices.isNotEmpty) ...[
                const SizedBox(height: 6),
                Padding(
                  padding: const EdgeInsets.only(left: 44),
                  child: Text(
                    selectedServices,
                    style: AeraTypography.label.copyWith(
                      color: AeraColors.inkSoft,
                    ),
                  ),
                ),
              ],
              const SizedBox(height: 10),
              _manifestRow(
                Icons.payments_outlined,
                'Currency',
                wizard.currency,
              ),
            ],
          ),
        ),
        if (wizard.invitationCodes.isNotEmpty) ...[
          const SizedBox(height: 16),
          _InvitationCodesCard(
            entries: wizard.invitationCodes,
            companyName: wizard.name.trim().isEmpty
                ? 'your company'
                : wizard.name.trim(),
          ),
        ],
        const SizedBox(height: 24),
        AeraButton(
          text: "Go to today's jobs",
          icon: const Icon(
            Icons.dashboard_outlined,
            size: 18,
            color: Colors.white,
          ),
          onPressed: () async {
            await ref
                .read(authNotifierProvider.notifier)
                .refreshServerIdentity();
            ref.read(onboardingWizardProvider.notifier).reset();
            if (context.mounted) {
              context.go('/dashboard');
            }
          },
        ),
        const SizedBox(height: 20),
      ],
    );
  }

  Widget _manifestRow(IconData icon, String title, String subtitle) {
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Icon(icon, size: 20, color: AeraColors.accent),
        const SizedBox(width: 12),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                title,
                style: AeraTypography.labelUpper.copyWith(
                  fontSize: 10,
                  color: AeraColors.inkSoft,
                ),
              ),
              Text(
                subtitle,
                style: AeraTypography.bodySm.copyWith(
                  fontWeight: FontWeight.w600,
                  color: AeraColors.ink,
                ),
              ),
            ],
          ),
        ),
        const Icon(Icons.check_circle, size: 16, color: AeraColors.success),
      ],
    );
  }
}

/// Shows each invitation code the wizard collected. These are the only place
/// the owner ever sees them, so each one can be copied or sent right here.
class _InvitationCodesCard extends StatelessWidget {
  const _InvitationCodesCard({
    required this.entries,
    required this.companyName,
  });

  final List<InvitationCodeEntry> entries;
  final String companyName;

  @override
  Widget build(BuildContext context) {
    return AeraCard(
      padding: const EdgeInsets.all(16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            'Invitation codes',
            style: AeraTypography.h3.copyWith(fontSize: 15),
          ),
          const SizedBox(height: 4),
          Text(
            "Send each person their code now. It's shown only here, once. "
            'They open Aera, tap "I have an invitation" and enter it. '
            'Lost one? Open Team to get a new code.',
            style: AeraTypography.bodySm.copyWith(color: AeraColors.inkSoft),
          ),
          const SizedBox(height: 12),
          for (final entry in entries)
            _InvitationCodeRow(entry: entry, companyName: companyName),
          Text(
            'Copy or send every code before you leave this screen.',
            style: AeraTypography.label.copyWith(color: AeraColors.inkSoft),
          ),
        ],
      ),
    );
  }
}

class _InvitationCodeRow extends StatefulWidget {
  const _InvitationCodeRow({required this.entry, required this.companyName});

  final InvitationCodeEntry entry;
  final String companyName;

  @override
  State<_InvitationCodeRow> createState() => _InvitationCodeRowState();
}

class _InvitationCodeRowState extends State<_InvitationCodeRow> {
  bool _copied = false;

  Future<void> _copy() async {
    await Clipboard.setData(ClipboardData(text: widget.entry.token));
    if (mounted) setState(() => _copied = true);
  }

  @override
  Widget build(BuildContext context) {
    final entry = widget.entry;
    return Padding(
      padding: const EdgeInsets.only(bottom: 14),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(
            entry.name,
            style: AeraTypography.bodyMedium.copyWith(
              fontWeight: FontWeight.w700,
              color: AeraColors.ink,
            ),
          ),
          Text(
            '${entry.roleLabel} • ${entry.email}',
            style: AeraTypography.label.copyWith(color: AeraColors.inkSoft),
          ),
          const SizedBox(height: 8),
          Container(
            width: double.infinity,
            padding: const EdgeInsets.all(12),
            decoration: BoxDecoration(
              color: AeraColors.surfaceSubtle,
              borderRadius: AeraRadii.borderMd,
              border: Border.all(color: AeraColors.line),
            ),
            child: SelectableText(
              entry.token,
              style: AeraTypography.bodySm.copyWith(
                fontFamily: 'monospace',
                fontWeight: FontWeight.w600,
              ),
            ),
          ),
          const SizedBox(height: 4),
          Wrap(
            spacing: 8,
            children: [
              TextButton.icon(
                onPressed: _copy,
                icon: Icon(_copied ? Icons.check : Icons.copy, size: 18),
                label: Text(_copied ? 'Copied' : 'Copy code'),
              ),
              TextButton.icon(
                onPressed: () => shareInvitationOnWhatsApp(
                  context,
                  buildInvitationMessage(
                    companyName: widget.companyName,
                    roleLabel: entry.roleLabel,
                    token: entry.token,
                  ),
                ),
                icon: const Icon(Icons.send, size: 18),
                label: const Text('Send on WhatsApp'),
              ),
            ],
          ),
        ],
      ),
    );
  }
}
