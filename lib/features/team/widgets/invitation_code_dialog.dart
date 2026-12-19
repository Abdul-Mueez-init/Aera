import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:url_launcher/url_launcher.dart';
import '../../../core/theme/aera_colors.dart';
import '../../../core/theme/aera_typography.dart';

/// The text a team member receives with their one-time invitation code.
///
/// Shared by the Team screen dialog and the onboarding complete screen so the
/// wording never drifts. [roleLabel] is the human label, e.g. "Technician".
String buildInvitationMessage({
  required String companyName,
  required String roleLabel,
  required String token,
}) =>
    "You've been invited to join $companyName on Aera as $roleLabel.\n\n"
    '1. Open the Aera app\n'
    '2. Tap "I have an invitation"\n'
    '3. Enter this code and choose a password:\n\n'
    '$token\n\n'
    'The code works once and expires in 7 days.';

/// Opens WhatsApp with [message] ready to send. Shows a plain snackbar if
/// WhatsApp cannot be opened.
Future<void> shareInvitationOnWhatsApp(
  BuildContext context,
  String message,
) async {
  final uri = Uri.parse('https://wa.me/?text=${Uri.encodeComponent(message)}');
  var opened = false;
  try {
    opened = await launchUrl(uri, mode: LaunchMode.externalApplication);
  } catch (_) {
    opened = false;
  }
  if (!opened && context.mounted) {
    ScaffoldMessenger.of(
      context,
    ).showSnackBar(const SnackBar(content: Text('Could not open WhatsApp')));
  }
}

/// Shows the one-time invitation code. The server only stores a hash of it,
/// so it cannot be shown again after this dialog is closed.
///
/// Callers pass plain strings so the dialog does not depend on the team or
/// onboarding data models: [memberName] is who the code is for (a name, or an
/// email when there is no name) and [roleLabel] is e.g. "Technician".
class InvitationCodeDialog extends StatefulWidget {
  const InvitationCodeDialog({
    super.key,
    required this.memberName,
    required this.roleLabel,
    required this.token,
    required this.companyName,
  });

  final String memberName;
  final String roleLabel;
  final String token;
  final String companyName;

  @override
  State<InvitationCodeDialog> createState() => _InvitationCodeDialogState();
}

class _InvitationCodeDialogState extends State<InvitationCodeDialog> {
  bool _copied = false;

  String get _message => buildInvitationMessage(
    companyName: widget.companyName,
    roleLabel: widget.roleLabel,
    token: widget.token,
  );

  Future<void> _copy() async {
    await Clipboard.setData(ClipboardData(text: widget.token));
    if (mounted) setState(() => _copied = true);
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: const Text('Invitation created'),
      content: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              'Send this code to ${widget.memberName}. '
              "It is shown only once, so copy or share it now.",
              style: AeraTypography.bodySm,
            ),
            const SizedBox(height: 12),
            Container(
              width: double.infinity,
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: AeraColors.surfaceSubtle,
                borderRadius: BorderRadius.circular(10),
                border: Border.all(color: AeraColors.line),
              ),
              child: SelectableText(
                widget.token,
                style: AeraTypography.bodySm.copyWith(
                  fontFamily: 'monospace',
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
          ],
        ),
      ),
      actions: [
        TextButton.icon(
          onPressed: _copy,
          icon: Icon(_copied ? Icons.check : Icons.copy, size: 18),
          label: Text(_copied ? 'Copied' : 'Copy'),
        ),
        TextButton.icon(
          onPressed: () => shareInvitationOnWhatsApp(context, _message),
          icon: const Icon(Icons.send, size: 18),
          label: const Text('WhatsApp'),
        ),
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('Done'),
        ),
      ],
    );
  }
}
