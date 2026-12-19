import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import '../../core/network/api_response.dart';
import '../../core/theme/aera_colors.dart';
import '../../core/theme/aera_radii.dart';
import '../../core/theme/aera_typography.dart';
import '../../core/widgets/aera_app_bar.dart';
import '../../core/widgets/aera_button.dart';
import '../../core/widgets/aera_card.dart';
import '../settings/data/members_repository.dart';
import 'data/onboarding_repository.dart';
import 'providers/onboarding_wizard_provider.dart';

/// The server's exact answer for "this company is already onboarded".
const _onboardingAlreadyCompletedCode = 'ONBOARDING_ALREADY_COMPLETED';

/// True only for that exact error code. Any other 409, or any other error,
/// is a real failure and must not be treated as "already onboarded".
@visibleForTesting
bool isOnboardingAlreadyCompleted(Object error) =>
    error is ApiException && error.code == _onboardingAlreadyCompletedCode;

String _finishErrorText(Object error) {
  if (error is ApiException) return error.message;
  if (error is Exception) {
    return error.toString().replaceFirst('Exception: ', '');
  }
  return 'Could not finish setup. Please try again.';
}

class TeamSetupScreen extends ConsumerStatefulWidget {
  const TeamSetupScreen({super.key});

  @override
  ConsumerState<TeamSetupScreen> createState() => _TeamSetupScreenState();
}

class _TeamSetupScreenState extends ConsumerState<TeamSetupScreen> {
  final List<_TeamMember> _members = [];
  bool _isLoading = false;
  String? _errorMessage;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: AeraColors.canvas,
      appBar: const AeraAppBar(
        title: 'Team Setup',
        subtitle: 'Step 04 / 04',
        showBrand: true,
      ),
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 12),
          children: [
            // Progress Header
            Row(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: [
                Flexible(
                  child: FittedBox(
                    fit: BoxFit.scaleDown,
                    alignment: Alignment.centerLeft,
                    child: Row(
                      children: [
                        Container(
                          width: 6,
                          height: 6,
                          decoration: const BoxDecoration(
                            color: AeraColors.accent,
                            shape: BoxShape.circle,
                          ),
                        ),
                        const SizedBox(width: 6),
                        Text(
                          'STEP 04 / 04 • CREW & DISPATCH',
                          style: AeraTypography.labelUpper.copyWith(
                            color: AeraColors.accent,
                            fontSize: 10,
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
                Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 8,
                    vertical: 2,
                  ),
                  decoration: BoxDecoration(
                    color: AeraColors.surface,
                    borderRadius: AeraRadii.borderFull,
                    border: Border.all(color: AeraColors.line),
                  ),
                  child: Text(
                    'Final Step',
                    style: AeraTypography.label.copyWith(fontSize: 11),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 8),

            // 4 Progress Segments (100%)
            Row(
              children: [
                _progressSegment(true),
                const SizedBox(width: 6),
                _progressSegment(true),
                const SizedBox(width: 6),
                _progressSegment(true),
                const SizedBox(width: 6),
                _progressSegment(true),
              ],
            ),
            const SizedBox(height: 20),

            Text(
              'Invite your field & dispatch crew',
              style: AeraTypography.display.copyWith(fontSize: 26),
            ),
            const SizedBox(height: 4),
            Text(
              'Give your technicians mobile access to job briefs and dispatches. You can also skip this and invite them anytime from Company Settings.',
              style: AeraTypography.bodySm.copyWith(color: AeraColors.inkSoft),
            ),
            const SizedBox(height: 20),

            // Error message
            if (_errorMessage != null)
              Container(
                padding: const EdgeInsets.all(12),
                margin: const EdgeInsets.only(bottom: 16),
                decoration: BoxDecoration(
                  color: AeraColors.danger.withValues(alpha: 0.1),
                  borderRadius: AeraRadii.borderMd,
                  border: Border.all(color: AeraColors.danger),
                ),
                child: Row(
                  children: [
                    const Icon(
                      Icons.error_outline,
                      color: AeraColors.danger,
                      size: 20,
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        _errorMessage!,
                        style: AeraTypography.bodySm.copyWith(
                          color: AeraColors.danger,
                        ),
                      ),
                    ),
                  ],
                ),
              ),

            // Team Members List
            if (_members.isEmpty)
              Container(
                padding: const EdgeInsets.all(24),
                decoration: BoxDecoration(
                  color: AeraColors.surfaceSubtle,
                  borderRadius: AeraRadii.borderMd,
                  border: Border.all(color: AeraColors.line),
                ),
                child: Column(
                  children: [
                    Icon(Icons.group_add, size: 48, color: AeraColors.outline),
                    const SizedBox(height: 12),
                    Text(
                      'No team members added yet',
                      style: AeraTypography.bodyMedium.copyWith(
                        color: AeraColors.inkSoft,
                      ),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      'Add team members above or skip for now',
                      style: AeraTypography.bodySm.copyWith(
                        color: AeraColors.outline,
                      ),
                    ),
                  ],
                ),
              ),
            ..._members.map(
              (member) => Padding(
                padding: const EdgeInsets.only(bottom: 12),
                child: AeraCard(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                    children: [
                      Row(
                        mainAxisAlignment: MainAxisAlignment.spaceBetween,
                        children: [
                          Row(
                            children: [
                              CircleAvatar(
                                radius: 20,
                                backgroundColor: member.isInvited
                                    ? AeraColors.successSoft
                                    : AeraColors.surfaceContainerHigh,
                                child: Text(
                                  member.initials,
                                  style: AeraTypography.h3.copyWith(
                                    fontSize: 14,
                                    fontWeight: FontWeight.w700,
                                    color: member.isInvited
                                        ? AeraColors.success
                                        : AeraColors.primary,
                                  ),
                                ),
                              ),
                              const SizedBox(width: 12),
                              Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    member.name,
                                    style: AeraTypography.h3.copyWith(
                                      fontSize: 15,
                                      fontWeight: FontWeight.w700,
                                    ),
                                  ),
                                  Text(
                                    member.contact,
                                    style: AeraTypography.bodySm.copyWith(
                                      fontSize: 12,
                                    ),
                                  ),
                                ],
                              ),
                            ],
                          ),
                          if (!member.isInvited)
                            IconButton(
                              icon: const Icon(
                                Icons.close,
                                size: 18,
                                color: AeraColors.outline,
                              ),
                              onPressed: () {
                                setState(() => _members.remove(member));
                              },
                            ),
                        ],
                      ),
                      const SizedBox(height: 12),
                      const Divider(color: AeraColors.line),
                      const SizedBox(height: 10),
                      Row(
                        mainAxisAlignment: MainAxisAlignment.spaceBetween,
                        children: [
                          Container(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 10,
                              vertical: 4,
                            ),
                            decoration: BoxDecoration(
                              color: AeraColors.accentSoft,
                              borderRadius: AeraRadii.borderFull,
                            ),
                            child: Row(
                              children: [
                                Icon(
                                  member.role.contains('Technician')
                                      ? Icons.build
                                      : Icons.headset_mic,
                                  size: 13,
                                  color: AeraColors.accent,
                                ),
                                const SizedBox(width: 6),
                                Text(
                                  member.role,
                                  style: AeraTypography.label.copyWith(
                                    color: AeraColors.accent,
                                    fontWeight: FontWeight.w700,
                                  ),
                                ),
                              ],
                            ),
                          ),
                          Container(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 8,
                              vertical: 3,
                            ),
                            decoration: BoxDecoration(
                              color: member.isInvited
                                  ? AeraColors.successSoft
                                  : AeraColors.surfaceSubtle,
                              borderRadius: AeraRadii.borderFull,
                            ),
                            child: Row(
                              children: [
                                Container(
                                  width: 5,
                                  height: 5,
                                  decoration: BoxDecoration(
                                    color: member.isInvited
                                        ? AeraColors.success
                                        : AeraColors.outline,
                                    shape: BoxShape.circle,
                                  ),
                                ),
                                const SizedBox(width: 6),
                                Text(
                                  member.isInvited
                                      ? 'Invited'
                                      : 'Ready to invite',
                                  style: AeraTypography.label.copyWith(
                                    color: member.isInvited
                                        ? AeraColors.success
                                        : AeraColors.inkSoft,
                                    fontSize: 10,
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ],
                      ),
                      if (member.invitationError != null)
                        Padding(
                          padding: const EdgeInsets.only(top: 8),
                          child: Text(
                            member.invitationError!,
                            style: AeraTypography.bodySm.copyWith(
                              color: AeraColors.danger,
                              fontSize: 11,
                            ),
                          ),
                        ),
                    ],
                  ),
                ),
              ),
            ),

            // Add member button
            OutlinedButton.icon(
              onPressed: _showAddMemberDialog,
              style: OutlinedButton.styleFrom(
                side: const BorderSide(color: AeraColors.line),
                backgroundColor: AeraColors.surface,
                shape: RoundedRectangleBorder(borderRadius: AeraRadii.borderMd),
                padding: const EdgeInsets.symmetric(vertical: 14),
              ),
              icon: const Icon(Icons.add, color: AeraColors.accent, size: 18),
              label: Text(
                'Add Team Member',
                style: AeraTypography.bodyMedium.copyWith(
                  fontWeight: FontWeight.w600,
                  color: AeraColors.accent,
                ),
              ),
            ),
            const SizedBox(height: 24),

            // Complete Setup CTA
            AeraButton(
              text: _isLoading
                  ? 'Sending Invitations...'
                  : 'Finish Setup & Deploy Workspace',
              icon: _isLoading
                  ? const SizedBox(
                      width: 18,
                      height: 18,
                      child: CircularProgressIndicator(
                        strokeWidth: 2,
                        valueColor: AlwaysStoppedAnimation<Color>(Colors.white),
                      ),
                    )
                  : const Icon(
                      Icons.check_circle_outline,
                      size: 18,
                      color: Colors.white,
                    ),
              onPressed: _isLoading ? null : _handleFinishSetup,
            ),
            const SizedBox(height: 12),
            Center(
              child: TextButton(
                onPressed: _isLoading ? null : _skipInvitationsAndComplete,
                child: Text(
                  'Skip for now, I will invite crew later',
                  style: AeraTypography.bodySm.copyWith(
                    color: AeraColors.inkSoft,
                  ),
                ),
              ),
            ),
            const SizedBox(height: 20),
          ],
        ),
      ),
    );
  }

  Widget _progressSegment(bool isCompleted) {
    return Expanded(
      child: Container(
        height: 5,
        decoration: BoxDecoration(
          color: isCompleted
              ? AeraColors.accent
              : AeraColors.surfaceContainerHighest,
          borderRadius: AeraRadii.borderFull,
        ),
      ),
    );
  }

  void _showAddMemberDialog() {
    final nameController = TextEditingController();
    final emailController = TextEditingController();
    String selectedRole = 'TECHNICIAN';

    showDialog(
      context: context,
      builder: (context) => StatefulBuilder(
        builder: (context, setDialogState) => AlertDialog(
          title: const Text('Add Team Member'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              TextField(
                controller: nameController,
                decoration: const InputDecoration(
                  labelText: 'Full Name',
                  hintText: 'e.g. John Doe',
                ),
              ),
              const SizedBox(height: 12),
              TextField(
                controller: emailController,
                decoration: const InputDecoration(
                  labelText: 'Email',
                  hintText: 'e.g. john@example.com',
                ),
              ),
              const SizedBox(height: 12),
              const Text('Role'),
              const SizedBox(height: 8),
              RadioGroup<String>(
                groupValue: selectedRole,
                onChanged: (value) {
                  if (value != null) {
                    setDialogState(() => selectedRole = value);
                  }
                },
                child: Row(
                  children: [
                    Expanded(
                      child: RadioListTile<String>(
                        title: const Text('Technician'),
                        value: 'TECHNICIAN',
                        contentPadding: EdgeInsets.zero,
                      ),
                    ),
                    Expanded(
                      child: RadioListTile<String>(
                        title: const Text('Dispatcher'),
                        value: 'DISPATCHER',
                        contentPadding: EdgeInsets.zero,
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context),
              child: const Text('Cancel'),
            ),
            ElevatedButton(
              onPressed: () {
                final name = nameController.text.trim();
                final email = emailController.text.trim();
                if (name.isNotEmpty && email.isNotEmpty) {
                  final nameParts = name.split(' ');
                  final initials = nameParts.length >= 2
                      ? '${nameParts[0][0]}${nameParts[1][0]}'
                      : name[0];
                  setState(() {
                    _members.add(
                      _TeamMember(
                        name: name,
                        contact: email,
                        initials: initials.toUpperCase(),
                        role: selectedRole == 'TECHNICIAN'
                            ? 'Field Technician'
                            : 'Dispatcher',
                      ),
                    );
                  });
                  Navigator.pop(context);
                }
              },
              child: const Text('Add'),
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _handleFinishSetup() async {
    setState(() {
      _isLoading = true;
      _errorMessage = null;
    });
    try {
      // First complete onboarding with all wizard data
      await _ensureOnboardingCompleted();

      // Then send team invites as best-effort
      final membersRepo = ref.read(membersRepositoryProvider);
      final wizardNotifier = ref.read(onboardingWizardProvider.notifier);
      for (int i = 0; i < _members.length; i++) {
        final member = _members[i];
        if (member.isInvited) continue;

        try {
          final nameParts = member.name.trim().split(RegExp(r'\s+'));
          if (nameParts.length < 2) {
            throw const FormatException(
              'Enter both a first and last name for each invite.',
            );
          }
          final invited = await membersRepo.inviteMember(
            InviteMemberInput(
              email: member.contact,
              firstName: nameParts.first,
              lastName: nameParts.sublist(1).join(' '),
              role: member.role.contains('Technician')
                  ? 'TECHNICIAN'
                  : 'DISPATCHER',
            ),
          );
          // The code is shown once, on the final screen. Keep it in wizard
          // memory only; it is never stored or logged.
          final code = invited.invitationToken ?? '';
          final hasCode = code.isNotEmpty;
          if (hasCode) {
            wizardNotifier.addInvitationCode(
              InvitationCodeEntry(
                name: member.name,
                email: member.contact,
                roleLabel: member.role,
                token: code,
              ),
            );
          }
          if (mounted) {
            setState(() {
              _members[i] = _TeamMember(
                name: member.name,
                contact: member.contact,
                initials: member.initials,
                role: member.role,
                isInvited: true,
                invitationError: hasCode
                    ? null
                    : 'Invited, but no code came back. Open Team to get a '
                          'new code for this person.',
              );
            });
          }
        } catch (e) {
          if (mounted) {
            setState(() {
              _members[i] = _TeamMember(
                name: member.name,
                contact: member.contact,
                initials: member.initials,
                role: member.role,
                isInvited: false,
                invitationError: e is FormatException
                    ? e.message
                    : 'Failed to send invitation',
              );
            });
          }
        }
      }

      if (mounted) context.push('/onboarding/complete');
    } catch (e) {
      if (mounted) {
        setState(() => _errorMessage = _finishErrorText(e));
      }
    } finally {
      if (mounted) setState(() => _isLoading = false);
    }
  }

  Future<void> _skipInvitationsAndComplete() async {
    setState(() {
      _isLoading = true;
      _errorMessage = null;
    });
    try {
      await _ensureOnboardingCompleted();
      if (mounted) context.push('/onboarding/complete');
    } catch (e) {
      if (mounted) {
        setState(() => _errorMessage = _finishErrorText(e));
      }
    } finally {
      if (mounted) setState(() => _isLoading = false);
    }
  }

  /// Finishes onboarding, counting "already onboarded" as success so a retry
  /// (back button, or a dropped connection after the server saved everything)
  /// moves the owner forward instead of showing an error.
  Future<void> _ensureOnboardingCompleted() async {
    try {
      await _completeOnboarding();
    } on ApiException catch (e) {
      if (!isOnboardingAlreadyCompleted(e)) rethrow;
    }
  }

  Future<void> _completeOnboarding() async {
    final wizard = ref.read(onboardingWizardProvider);
    final repo = ref.read(onboardingRepositoryProvider);

    // Upload logo if present
    String? logoObjectKey;
    String? logoMimeType;
    int? logoSizeBytes;
    if (wizard.logoBytes != null && wizard.logoFileName != null) {
      final lower = wizard.logoFileName!.toLowerCase();
      logoMimeType = lower.endsWith('.png')
          ? 'image/png'
          : (lower.endsWith('.webp')
                ? 'image/webp'
                : (lower.endsWith('.jpg') || lower.endsWith('.jpeg')
                      ? 'image/jpeg'
                      : 'image/jpeg'));

      final presign = await repo.presignLogo(logoMimeType);
      await repo.uploadLogoToPresignedUrl(
        uploadUrl: presign['uploadUrl'],
        mimeType: logoMimeType,
        bytes: wizard.logoBytes!,
      );
      logoObjectKey = presign['objectKey'];
      logoSizeBytes = wizard.logoBytes!.length;
    }

    await repo.completeOnboarding(
      business: {
        'name': wizard.name,
        'phone': wizard.phone,
        'taxId': wizard.taxId,
        'defaultCurrency': wizard.currency,
      },
      area: {
        'latitude': wizard.latitude,
        'longitude': wizard.longitude,
        'radiusKm': wizard.radiusKm,
        'zonePlaceIds': wizard.selectedZoneIds,
        'customZones': wizard.customZoneNames,
      },
      services: {
        'services': wizard.selectedServices.map((s) => s.toJson()).toList(),
      },
      logoObjectKey: logoObjectKey,
      logoMimeType: logoMimeType,
      logoSizeBytes: logoSizeBytes,
    );
  }
}

class _TeamMember {
  _TeamMember({
    required this.name,
    required this.contact,
    required this.initials,
    required this.role,
    this.isInvited = false,
    this.invitationError,
  });
  final String name;
  final String contact;
  final String initials;
  final String role;
  final bool isInvited;
  final String? invitationError;
}
