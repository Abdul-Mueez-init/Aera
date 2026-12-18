import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../../core/theme/aera_colors.dart';
import '../../../core/theme/aera_typography.dart';
import '../../../core/widgets/aera_card.dart';
import '../data/portal_repository.dart';

/// One tappable line the customer can call or email.
class _ContactEntry {
  const _ContactEntry({
    required this.icon,
    required this.title,
    required this.subtitle,
    required this.uri,
  });

  final IconData icon;
  final String title;
  final String subtitle;
  final Uri uri;
}

/// Every contact line [contact] has: the company phone, then a phone line
/// and an email line for each owner/dispatcher that has one. The single
/// source for both the tiles and [portalHasContactTiles], so the two can
/// never disagree.
List<_ContactEntry> _contactEntries(CompanyContactInfo contact) {
  final entries = <_ContactEntry>[];

  final companyPhone = contact.companyPhone;
  if (companyPhone != null && companyPhone.isNotEmpty) {
    entries.add(
      _ContactEntry(
        icon: Icons.business_outlined,
        title: contact.companyName,
        subtitle: companyPhone,
        uri: Uri(scheme: 'tel', path: companyPhone),
      ),
    );
  }

  for (final person in contact.contacts) {
    final roleLabel = person.role == 'DISPATCHER' ? 'Dispatcher' : 'Owner';
    // A contact with no name still shows who they are.
    final title = person.name.isEmpty ? roleLabel : person.name;
    final phone = person.phone;
    if (phone != null && phone.isNotEmpty) {
      entries.add(
        _ContactEntry(
          icon: Icons.call_outlined,
          title: title,
          subtitle: '$roleLabel • $phone',
          uri: Uri(scheme: 'tel', path: phone),
        ),
      );
    }
    final email = person.email;
    if (email != null && email.isNotEmpty) {
      entries.add(
        _ContactEntry(
          icon: Icons.mail_outlined,
          title: title,
          subtitle: '$roleLabel • $email',
          uri: Uri(scheme: 'mailto', path: email),
        ),
      );
    }
  }

  return entries;
}

/// Whether [PortalContactTiles] shows at least one tile for [contact].
/// Screens use this so a "Contact …" heading is never left with nothing
/// under it.
bool portalHasContactTiles(CompanyContactInfo contact) =>
    _contactEntries(contact).isNotEmpty;

/// Tap-to-call / tap-to-email tiles for the closed portal screen
/// (handoff 6.3): even though access has ended, the customer can always
/// reach the business — the company phone plus each owner/dispatcher
/// contact the backend included in the 410 payload.
class PortalContactTiles extends StatelessWidget {
  const PortalContactTiles({super.key, required this.contact});

  final CompanyContactInfo contact;

  Future<void> _open(Uri uri) async {
    await launchUrl(uri, mode: LaunchMode.externalApplication);
  }

  @override
  Widget build(BuildContext context) {
    final entries = _contactEntries(contact);
    if (entries.isEmpty) return const SizedBox.shrink();

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        for (var i = 0; i < entries.length; i++) ...[
          if (i > 0) const SizedBox(height: 8),
          _ContactTile(
            icon: entries[i].icon,
            title: entries[i].title,
            subtitle: entries[i].subtitle,
            onTap: () => _open(entries[i].uri),
          ),
        ],
      ],
    );
  }
}

class _ContactTile extends StatelessWidget {
  const _ContactTile({
    required this.icon,
    required this.title,
    required this.subtitle,
    required this.onTap,
  });

  final IconData icon;
  final String title;
  final String subtitle;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return AeraCard(
      padding: const EdgeInsets.all(14),
      onTap: onTap,
      child: ConstrainedBox(
        // Never shorter than a comfortable fingertip target.
        constraints: const BoxConstraints(minHeight: 48),
        child: Row(
          children: [
            Container(
              width: 40,
              height: 40,
              decoration: const BoxDecoration(
                color: AeraColors.accentSoft,
                shape: BoxShape.circle,
              ),
              child: Icon(icon, color: AeraColors.accent, size: 20),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  // A long name is cut short; the phone number or email
                  // below it always wraps in full so it can be read.
                  Text(
                    title,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: AeraTypography.body.copyWith(
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                  Text(
                    subtitle,
                    style: AeraTypography.bodySm.copyWith(
                      color: AeraColors.inkSoft,
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(width: 8),
            const Icon(Icons.chevron_right, color: AeraColors.outline),
          ],
        ),
      ),
    );
  }
}
