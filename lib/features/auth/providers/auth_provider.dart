import 'package:flutter/foundation.dart' show debugPrint;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:sentry_flutter/sentry_flutter.dart';
import '../data/auth_repository.dart';
import '../../../core/config/app_config.dart';
import '../../../core/network/api_client.dart';
import '../../jobs/providers/jobs_provider.dart';
import '../../technician/providers/technician_provider.dart';
import '../../technician/cache/read_cache_store.dart';
import '../../technician/cache/technician_read_cache.dart';
import '../../technician/providers/technician_read_providers.dart'
    show readCacheStoreProvider;
import '../../customers/providers/customers_provider.dart';
import '../../invoices/providers/invoices_provider.dart';
import '../../quotes/providers/quotes_provider.dart';
import '../../calendar/providers/calendar_provider.dart';
import '../../team/providers/team_provider.dart';
import '../../settings/providers/company_provider.dart';
import '../../settings/providers/notifications_provider.dart';
import '../../ai/providers/ai_provider.dart';
import '../../requests/providers/requests_provider.dart';
import '../../onboarding/providers/onboarding_wizard_provider.dart';

final authNotifierProvider =
    StateNotifierProvider<AuthNotifier, AsyncValue<AuthSession?>>((ref) {
      final repo = ref.watch(authRepositoryProvider);
      final client = ref.watch(apiClientProvider);
      final notifier = AuthNotifier(repo, ref);
      client.setSessionExpiredCallback(notifier.handleSessionExpired);
      ref.onDispose(() => client.setSessionExpiredCallback(null));
      return notifier;
    });

final currentUserProvider = Provider<AuthUser?>((ref) {
  final session = ref.watch(authNotifierProvider).valueOrNull;
  return session?.user;
});

final currentCompanyProvider = Provider<AuthCompany?>((ref) {
  final session = ref.watch(authNotifierProvider).valueOrNull;
  return session?.company;
});

final currentRoleProvider = Provider<String?>((ref) {
  final session = ref.watch(authNotifierProvider).valueOrNull;
  return session?.role;
});

/// True while the signed-in company is cancelled (read-only). Only changes
/// when the cancelled state itself changes.
final companyCancelledProvider = Provider<bool>((ref) {
  return ref.watch(
    currentCompanyProvider.select((company) => company?.isCancelled ?? false),
  );
});

/// Until when the owner can reopen the cancelled company alone, or null.
final companyReactivateUntilProvider = Provider<DateTime?>((ref) {
  return ref.watch(
    currentCompanyProvider.select((company) => company?.reactivateUntil),
  );
});

class AuthNotifier extends StateNotifier<AsyncValue<AuthSession?>> {
  AuthNotifier(this._repo, this._ref) : super(const AsyncValue.data(null)) {
    restoreSession();
  }

  final AuthRepository _repo;
  final Ref _ref;

  Future<void> restoreSession() async {
    state = const AsyncValue.loading();
    try {
      final session = await _repo.restoreSession();
      state = AsyncValue.data(session);

      // Attach user context to Sentry for restored session
      if (AppConfig.isSentryEnabled && session != null) {
        await Sentry.configureScope((scope) {
          scope.setUser(SentryUser(id: session.user.id));
          scope.setTag('company_id', session.company.id);
          scope.setTag('role', session.role);
        });
      }
    } catch (e, st) {
      // A SessionExpiredException lands here too: it is kept as the error so
      // the router can tell "session died" (-> Login) from "never signed in".
      state = AsyncValue.error(e, st);
    }
  }

  Future<AuthSession> login(String email, String password) async {
    state = const AsyncValue.loading();
    try {
      final session = await _repo.login(email, password);
      state = AsyncValue.data(session);

      // Attach user context to Sentry for this session
      if (AppConfig.isSentryEnabled) {
        await Sentry.configureScope((scope) {
          scope.setUser(SentryUser(id: session.user.id));
          scope.setTag('company_id', session.company.id);
          scope.setTag('role', session.role);
        });
      }

      return session;
    } catch (e, st) {
      state = AsyncValue.error(e, st);
      rethrow;
    }
  }

  Future<AuthSession> register({
    required String email,
    required String password,
    required String firstName,
    required String lastName,
    required String companyName,
  }) async {
    state = const AsyncValue.loading();
    try {
      final session = await _repo.register(
        email: email,
        password: password,
        firstName: firstName,
        lastName: lastName,
        companyName: companyName,
      );
      // Set this before publishing the session: the router may refresh as
      // soon as auth state changes and must already know this is first run.
      state = AsyncValue.data(session);
      return session;
    } catch (e, st) {
      state = AsyncValue.error(e, st);
      rethrow;
    }
  }

  Future<AuthSession> acceptInvitation({
    required String token,
    required String password,
    required String email,
  }) async {
    state = const AsyncValue.loading();
    try {
      final session = await _repo.acceptInvitation(
        token: token,
        password: password,
        email: email,
      );
      state = AsyncValue.data(session);

      if (AppConfig.isSentryEnabled) {
        await Sentry.configureScope((scope) {
          scope.setUser(SentryUser(id: session.user.id));
          scope.setTag('company_id', session.company.id);
          scope.setTag('role', session.role);
        });
      }

      return session;
    } catch (e, st) {
      state = AsyncValue.error(e, st);
      rethrow;
    }
  }

  /// Resets every session-scoped provider so nothing from the previous
  /// account survives a sign-out or session expiry: the list providers,
  /// the non-autoDispose detail families (all instances), the active AI
  /// conversation selection, and the query/selection StateProviders.
  void _resetSessionScopedState() {
    _ref.invalidate(jobsListProvider);
    _ref.invalidate(requestsListProvider);
    _ref.invalidate(requestsQueryProvider);
    _ref.invalidate(customersListProvider);
    _ref.invalidate(invoicesListProvider);
    _ref.invalidate(quotesListProvider);
    _ref.invalidate(dayScheduleProvider);
    _ref.invalidate(workloadProvider);
    _ref.invalidate(teamMembersProvider);
    _ref.invalidate(companyDetailsProvider);
    _ref.invalidate(notificationsRepositoryProvider);
    _ref.invalidate(aiConversationsListProvider);
    _ref.invalidate(onboardingWizardProvider);
    // Detail families — invalidating the family clears every cached
    // instance, not just the ones currently on screen.
    _ref.invalidate(jobDetailProvider);
    _ref.invalidate(quoteDetailProvider);
    _ref.invalidate(invoiceDetailProvider);
    _ref.invalidate(customerDetailProvider);
    _ref.invalidate(customerJobsProvider);
    _ref.invalidate(aiConversationDetailProvider);
    // Session-local selections and list queries.
    _ref.invalidate(activeAiConversationIdProvider);
    _ref.invalidate(jobsQueryProvider);
    _ref.invalidate(customersQueryProvider);
    _ref.invalidate(invoicesQueryProvider);
    _ref.invalidate(quotesQueryProvider);
    _ref.invalidate(selectedScheduleDateProvider);
    _ref.invalidate(selectedTechDateProvider);
    _ref.invalidate(pickerCustomersSearchProvider);
  }

  /// Signs out and deletes this account's saved technician reads (customer
  /// names, phones and addresses) from the phone: the privacy gate for the
  /// read cache. Only an explicit sign-out clears it; an expired session does
  /// not (see [handleSessionExpired]), so the same person signing back in
  /// keeps their offline copies.
  Future<void> logout() async {
    // Built directly from the session ids, not via
    // technicianReadCacheProvider: that provider watches this notifier, so
    // reading it here is a Riverpod circular dependency.
    final session = state.valueOrNull;
    final cache = session == null
        ? null
        : TechnicianReadCache(
            store: _ref.read(readCacheStoreProvider),
            scope: '${session.user.id}_${session.company.id}',
          );
    try {
      await _repo.logout();
      await _clearSentryUser();
      state = const AsyncValue.data(null);

      _resetSessionScopedState();
    } finally {
      // Whatever went wrong above, the saved copies must not outlive the
      // sign-out. Never throws.
      await cache?.clearAll();
    }
  }

  /// Records that the signed-in company was cancelled (pass both dates) or
  /// reopened (pass neither), from the server's own answer, so the banner
  /// and the read-only state change without a restart.
  ///
  /// The in-memory state changes first; saving it for the next offline start
  /// is best effort, because the next start asks the server again anyway.
  /// Reads and invalidates no other provider (see the class rule above).
  Future<void> applyCompanyLifecycle({
    DateTime? cancelledAt,
    DateTime? reactivateUntil,
  }) async {
    final current = state.valueOrNull;
    if (current == null) return;
    final company = current.company.withLifecycle(
      cancelledAt: cancelledAt,
      reactivateUntil: reactivateUntil,
    );
    state = AsyncValue.data(current.withCompany(company));
    try {
      await _repo.saveCompany(company);
    } catch (error) {
      // Type only: never the message.
      debugPrint('Saving the company state failed: ${error.runtimeType}');
    }
  }

  Future<void> refreshServerIdentity() async {
    final session = await _repo.refreshServerIdentity();
    if (mounted && session != null) state = AsyncValue.data(session);
  }

  /// Called by [ApiClient] when the server has definitively rejected the
  /// saved session while the user was signed in. Clears the local session and
  /// moves to a signed-out state that remembers the session died, so the
  /// router can send the user to Login.
  Future<void> handleSessionExpired() async {
    // Only a signed-in session can expire. During startup validation the
    // repository reports the expiry itself; after a sign-out there is nothing
    // left to expire.
    if (!mounted || state.valueOrNull == null) return;

    await _repo.clearLocalSession();
    await _clearSentryUser();

    // The user may have signed out, or the notifier may have been disposed,
    // while the awaits above were running.
    if (!mounted || state.valueOrNull == null) return;
    _resetSessionScopedState();
    state = AsyncValue.error(
      const SessionExpiredException(),
      StackTrace.current,
    );
  }

  Future<void> _clearSentryUser() async {
    if (!AppConfig.isSentryEnabled) return;
    await Sentry.configureScope((scope) {
      scope.setUser(null);
      scope.removeTag('company_id');
      scope.removeTag('role');
    });
  }
}
