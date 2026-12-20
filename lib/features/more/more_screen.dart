import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import '../auth/data/auth_repository.dart';
import '../auth/providers/auth_provider.dart';
import '../accounting/accounting_copy.dart';
import '../settings/providers/company_cancellation_provider.dart';
import '../settings/widgets/export_data_tile.dart';
import '../support/support_copy.dart';
import '../../core/theme/aera_colors.dart';
import '../../core/theme/aera_typography.dart';
import '../../core/widgets/aera_card.dart';

class MoreScreen extends ConsumerWidget {
  const MoreScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final user = ref.watch(currentUserProvider);
    final company = ref.watch(currentCompanyProvider);
    final role = ref.watch(currentRoleProvider);
    final cancelled = ref.watch(companyCancelledProvider);

    return Scaffold(
      backgroundColor: AeraColors.canvas,
      appBar: AppBar(title: const Text('Operations Hub')),
      body: ListView(
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
        children: [
          // Operator Banner
          InkWell(
            onTap: () => context.push('/profile-settings'),
            borderRadius: BorderRadius.circular(12),
            child: AeraCard(
              padding: const EdgeInsets.all(14),
              child: Row(
                children: [
                  Container(
                    width: 48,
                    height: 48,
                    decoration: BoxDecoration(
                      color: AeraColors.accentSoft,
                      borderRadius: BorderRadius.circular(12),
                    ),
                    child: Center(
                      child: Text(
                        user?.initials ?? '?',
                        style: AeraTypography.h3.copyWith(
                          color: AeraColors.accent,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          children: [
                            Flexible(
                              child: Text(
                                user?.fullName ?? 'Your account',
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: AeraTypography.bodySm.copyWith(
                                  fontWeight: FontWeight.w700,
                                ),
                              ),
                            ),
                            const SizedBox(width: 6),
                            Container(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 6,
                                vertical: 1,
                              ),
                              decoration: BoxDecoration(
                                color: AeraColors.accentSoft,
                                borderRadius: BorderRadius.circular(4),
                              ),
                              child: Text(
                                roleLabel(role),
                                style: AeraTypography.label.copyWith(
                                  color: AeraColors.accent,
                                  fontSize: 10,
                                ),
                              ),
                            ),
                          ],
                        ),
                        Text(
                          company?.name ?? '',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: AeraTypography.label.copyWith(
                            color: AeraColors.outline,
                          ),
                        ),
                      ],
                    ),
                  ),
                  const Icon(
                    Icons.arrow_forward_ios,
                    size: 14,
                    color: AeraColors.outline,
                  ),
                ],
              ),
            ),
          ),
          const SizedBox(height: 14),

          // Section 1: Commercial Workflows
          _sectionHeader('COMMERCIAL & REVENUE'),
          _navItem(
            context,
            icon: Icons.assignment_outlined,
            title: 'Service Requests',
            subtitle: 'Triage new work before dispatch',
            route: '/service-requests',
          ),
          _navItem(
            context,
            icon: Icons.request_quote,
            title: 'Quotes & Proposals',
            subtitle: 'Create, send and track customer quotes',
            route: '/quotes',
          ),
          if (role == 'OWNER' || role == 'DISPATCHER')
            _navItem(
              context,
              icon: Icons.follow_the_signs_outlined,
              title: 'Quotes to follow up',
              subtitle: 'Unanswered or not yet invoiced',
              route: '/quote-follow-ups',
            ),
          _navItem(
            context,
            icon: Icons.receipt_long,
            title: 'Invoices & Receivables',
            subtitle: 'Issue invoices and record payments',
            route: '/invoices',
          ),
          // Technicians never see pricing.
          if (role == 'OWNER' || role == 'DISPATCHER')
            _navItem(
              context,
              icon: Icons.sell_outlined,
              title: 'Pricebook',
              subtitle: 'Your services and prices',
              route: '/pricebook',
            ),
          const SizedBox(height: 14),

          // Section 2: AI
          _sectionHeader('INTELLIGENCE'),
          // Owner only: it shows money collected, and the server answers 403 to
          // every other role. Kept while the company is cancelled (read-only).
          if (role == 'OWNER')
            _navItem(
              context,
              icon: Icons.phone_in_talk_outlined,
              title: 'What your AI took',
              subtitle: 'Requests your AI wrote down, and what came of them',
              route: '/agent-proof',
            ),
          _navItem(
            context,
            icon: Icons.auto_awesome,
            title: 'Aera AI Operations Assistant',
            subtitle: 'Ask about today\'s jobs, workload and risks',
            route: '/ai-assistant',
          ),
          const SizedBox(height: 14),

          // Section 3: Settings & Administration
          _sectionHeader('SETTINGS & MANAGEMENT'),
          _navItem(
            context,
            icon: Icons.notifications,
            title: 'Notification Center',
            subtitle: 'Updates on dispatch and billing',
            route: '/notifications',
          ),
          _navItem(
            context,
            icon: Icons.groups,
            title: 'Team',
            subtitle: 'View team members and invite technicians or dispatchers',
            route: '/team',
          ),
          _navItem(
            context,
            icon: Icons.domain,
            title: 'Company Settings',
            subtitle: 'Company name, timezone and currency',
            route: '/company-settings',
          ),
          // Owner only: every accounting endpoint is OWNER-only on the
          // server, and the route guard turns other roles away.
          if (role == 'OWNER')
            _navItem(
              context,
              icon: Icons.account_balance_outlined,
              title: AccountingCopy.screenTitle,
              subtitle: AccountingCopy.moreTileSubtitle,
              route: '/accounting',
            ),
          // Owner only: it is the whole company's data, and the server
          // answers 403 to every other role.
          if (role == 'OWNER') const ExportDataTile(),
          // Owner only, and gone once the company is cancelled (the banner's
          // Reopen account button takes over). The route guard and the server
          // enforce OWNER too.
          if (role == 'OWNER' && !cancelled)
            _navItem(
              context,
              icon: Icons.cancel_outlined,
              title: CancellationCopy.cancelTileTitle,
              subtitle: CancellationCopy.cancelTileSubtitle,
              route: '/cancel-account',
            ),
          // Every role, and kept while the company is cancelled: a cancelled
          // owner needs it to ask for the account to be reopened.
          _navItem(
            context,
            icon: Icons.support_agent,
            title: SupportCopy.screenTitle,
            subtitle: SupportCopy.tileSubtitle,
            route: '/support',
          ),
          _navItem(
            context,
            icon: Icons.person,
            title: 'Profile & Account',
            subtitle: 'Your details and sign out',
            route: '/profile-settings',
          ),
          const SizedBox(height: 24),
        ],
      ),
    );
  }

  Widget _sectionHeader(String title) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 6, left: 2),
      child: Text(
        title,
        style: AeraTypography.labelUpper.copyWith(
          color: AeraColors.inkSoft,
          fontWeight: FontWeight.w700,
        ),
      ),
    );
  }

  Widget _navItem(
    BuildContext context, {
    required IconData icon,
    required String title,
    required String subtitle,
    required String route,
  }) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: InkWell(
        onTap: () => context.push(route),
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
                child: Icon(icon, color: AeraColors.accent, size: 20),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      title,
                      style: AeraTypography.bodySm.copyWith(
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    Text(
                      subtitle,
                      style: AeraTypography.label.copyWith(
                        color: AeraColors.outline,
                      ),
                    ),
                  ],
                ),
              ),
              const Icon(
                Icons.arrow_forward_ios,
                size: 12,
                color: AeraColors.outline,
              ),
            ],
          ),
        ),
      ),
    );
  }
}
