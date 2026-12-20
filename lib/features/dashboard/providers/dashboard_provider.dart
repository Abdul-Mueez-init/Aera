import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../../core/network/api_client.dart';
import '../../auth/providers/auth_provider.dart';
import '../data/dashboard_repository.dart';

/// Auto-disposed so dashboard data is always fresh when opened.
final dashboardSummaryProvider = FutureProvider.autoDispose<DashboardSummary>((
  ref,
) async {
  final repo = ref.watch(dashboardRepositoryProvider);
  return repo.getSummary();
});

/// Auto-disposed with the limit as part of the key.
final dashboardTodayProvider = FutureProvider.autoDispose
    .family<DashboardToday, int>((ref, limit) async {
      final repo = ref.watch(dashboardRepositoryProvider);
      return repo.getToday(limit: limit);
    });

/// Auto-disposed so alerts are always fresh.
final dashboardAlertsProvider = FutureProvider.autoDispose<DashboardAlerts>((
  ref,
) async {
  final repo = ref.watch(dashboardRepositoryProvider);
  return repo.getAlerts();
});

/// Fetches the company logo URL from GET /api/v1/companies/current/logo
final companyLogoUrlProvider = FutureProvider.autoDispose<String?>((ref) async {
  final client = ref.watch(apiClientProvider);
  try {
    final res =
        await client.get('/api/v1/companies/current/logo')
            as Map<String, dynamic>;
    final data = res['data'] as Map<String, dynamic>?;
    return data?['logoUrl'] as String?;
  } catch (_) {
    return null;
  }
});

/// Period chosen on the owner home. Auto-disposed: it resets to 30 days
/// whenever the owner section leaves the screen.
final ownerSummaryDaysProvider = StateProvider.autoDispose<int>((ref) => 30);

/// OWNER only — only the owner section ever watches this, so other roles
/// never call the API. Auto-disposed and keyed by period; it also watches the
/// active company id so it refetches by itself after a session change.
/// Nothing in AuthNotifier may read or invalidate it (circular dependency).
final ownerSummaryProvider = FutureProvider.autoDispose
    .family<OwnerSummary, int>((ref, days) async {
      ref.watch(currentCompanyProvider.select((c) => c?.id));
      final repo = ref.watch(dashboardRepositoryProvider);
      return repo.getOwnerSummary(days: days);
    });

/// Period chosen on the AI proof screen. Auto-disposed: it resets to 30 days
/// whenever the screen is closed.
final agentProofDaysProvider = StateProvider.autoDispose<int>((ref) => 30);

/// OWNER only — only the proof screen watches this. Keyed by period, and it
/// watches the active company id so it refetches after a session change.
final agentProofProvider = FutureProvider.autoDispose.family<AgentProof, int>((
  ref,
  days,
) async {
  ref.watch(currentCompanyProvider.select((c) => c?.id));
  final repo = ref.watch(dashboardRepositoryProvider);
  return repo.getAgentProof(days: days);
});
