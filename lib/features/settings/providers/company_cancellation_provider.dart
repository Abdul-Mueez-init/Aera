import 'package:flutter/foundation.dart' show debugPrint;
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/network/api_client.dart';
import '../../../core/network/api_response.dart';
import '../../auth/providers/auth_provider.dart';
import '../../support/support_copy.dart';

/// Every word the person sees about a cancelled (read-only) account, in one
/// place. Server messages are never shown: errors are mapped by code to the
/// fixed sentences below.
class CancellationCopy {
  const CancellationCopy._();

  static const String bannerTitle = 'This account is cancelled';
  static const String bannerBody =
      'You can look at everything and export your data. '
      'Changes are turned off.';
  static String reopenUntil(String date) =>
      'You can reopen it yourself until $date.';
  static const String reopenButton = 'Reopen account';
  static const String windowEnded =
      'The 30 days to reopen this account on your own have passed. '
      'Email ${SupportCopy.email} and we will reopen it. '
      'Your data is kept. ${SupportCopy.whereToFind}';
  static const String reopenFailed =
      "We couldn't reopen your account. "
      'Check your connection, then try again.';

  /// The plain sentence for a failed reopen, chosen by the server's code.
  static String reopenMessageFor(Object error) {
    if (error is ApiException && error.code == 'REACTIVATION_WINDOW_ENDED') {
      return windowEnded;
    }
    return reopenFailed;
  }

  // --- Cancel account (Task 2.2 C2) ---

  static const String cancelTileTitle = 'Cancel account';
  static const String cancelTileSubtitle =
      'Turn off changes. Your data is kept.';
  static const String cancelScreenTitle = 'Cancel account';
  static const String cancelIntro =
      'Please read this first. You can undo it yourself within 30 days.';
  static const String stopsHeading = 'What stops';
  static const List<String> stops = [
    'No new jobs and no edits. Your whole team can only look.',
    'Customer links stop working.',
  ];
  static const String staysHeading = 'What stays';
  static const List<String> stays = [
    'All your data is kept. Nothing is deleted.',
    'You and your team can still sign in, look at everything and export.',
    'You can reopen the account yourself within 30 days.',
    'After 30 days, email ${SupportCopy.email} and we can reopen it '
        'for you.',
  ];
  static const String exportReminder =
      'Want a copy of your data? Export it before you cancel.';
  static const String exportLink = 'Go to Export my data';
  static const String passwordLabel = 'Your password';
  static const String passwordHint = 'Enter your password to confirm';
  static const String cancelButton = 'Cancel account';
  static const String keepButton = 'Keep my account';
  static const String alreadyCancelled =
      'This account is already cancelled. You can reopen it from the banner '
      'at the top.';

  static const String passwordMissing = 'Enter your password to confirm.';
  static const String passwordWrong =
      "That password isn't right. Check it and try again.";
  static const String cancelRateLimited =
      'Too many wrong passwords. Wait a few minutes, then try again.';
  static const String cancelStateChanged =
      'Your account was just changed. Try again.';
  static const String cancelFailed =
      "We couldn't cancel your account. Check your connection, then try again.";

  /// The plain sentence for a failed cancel, chosen by the server's code or
  /// status. The server's own words are never shown.
  static String cancelMessageFor(Object error) {
    if (error is ApiException) {
      if (error.code == 'PASSWORD_INCORRECT') return passwordWrong;
      if (error.statusCode == 429 || error.code == 'RATE_LIMITED') {
        return cancelRateLimited;
      }
      if (error.code == 'COMPANY_STATE_CHANGED') return cancelStateChanged;
    }
    // Everything else, including a dropped connection or a timeout.
    return cancelFailed;
  }
}

final companyCancellationRepositoryProvider =
    Provider<CompanyCancellationRepository>((ref) {
      return CompanyCancellationRepository(ref.watch(apiClientProvider));
    });

/// The server's answer to a cancel: when the company was cancelled and until
/// when the owner can reopen it alone.
class CancelOutcome {
  const CancelOutcome({
    required this.cancelledAt,
    required this.reactivateUntil,
  });

  final DateTime cancelledAt;
  final DateTime reactivateUntil;
}

/// The window the server gives the owner to reopen alone.
const Duration kReactivationWindow = Duration(days: 30);

/// Task 2.2c — the owner's calls for a cancelled company
/// (`POST /api/v1/companies/current/cancel` and `.../reactivate`).
class CompanyCancellationRepository {
  CompanyCancellationRepository(this._api);

  final ApiClient _api;

  /// Cancels the company after the server has checked [password]. Returns
  /// the server's dates. Throws the API's `ApiException` (403
  /// `PASSWORD_INCORRECT`, 429 `RATE_LIMITED`, ...) or a transport error.
  ///
  /// The server already cancelled the company when this returns, so an
  /// unreadable date must not turn into a failure: it is replaced by "now"
  /// and 30 days after it, which only affects what this phone shows until
  /// the next start asks the server again.
  Future<CancelOutcome> cancel(String password) async {
    final data = await _api.post(
      '/api/v1/companies/current/cancel',
      body: {'password': password},
    );
    final json = data is Map ? data : const <String, dynamic>{};
    final cancelledAt = _instant(json['cancelledAt']) ?? DateTime.now().toUtc();
    return CancelOutcome(
      cancelledAt: cancelledAt,
      reactivateUntil:
          _instant(json['reactivateUntil']) ??
          cancelledAt.add(kReactivationWindow),
    );
  }

  static DateTime? _instant(Object? value) =>
      value is String ? DateTime.tryParse(value)?.toUtc() : null;

  /// Reopens the company. Returns normally both when this call reopened it
  /// and when it was already open. Throws the API's `ApiException`
  /// (403 `REACTIVATION_WINDOW_ENDED`, ...) or a transport error.
  Future<void> reactivate() async {
    await _api.post('/api/v1/companies/current/reactivate');
  }
}

enum ReopenPhase { idle, running, failed }

class ReopenState {
  const ReopenState._(this.phase, this.message);

  const ReopenState.idle() : this._(ReopenPhase.idle, null);
  const ReopenState.running() : this._(ReopenPhase.running, null);
  const ReopenState.failed(String message)
    : this._(ReopenPhase.failed, message);

  final ReopenPhase phase;

  /// A plain sentence, set only when [phase] is [ReopenPhase.failed].
  final String? message;

  bool get isRunning => phase == ReopenPhase.running;
}

/// Runs one "Reopen account" at a time.
class ReopenController extends StateNotifier<ReopenState> {
  ReopenController(this._repository, this._onReopened)
    : super(const ReopenState.idle());

  final CompanyCancellationRepository _repository;

  /// Called once the server has reopened the company: flips the app's state.
  final Future<void> Function() _onReopened;

  /// Reopens the account. Does nothing while a reopen is already running;
  /// the state flips to running before the first `await`, so a double tap
  /// can never send two requests.
  Future<void> reopen() async {
    if (state.isRunning) return;
    state = const ReopenState.running();
    try {
      await _repository.reactivate();
      // Someone else signed in on this phone meanwhile: nothing here is
      // theirs to update (their own sign-in asks the server again).
      if (!mounted) return;
      await _onReopened();
      if (mounted) state = const ReopenState.idle();
    } on ApiException catch (error) {
      // Code only: it is a fixed server code, never company data.
      debugPrint('Reopening the account failed: ${error.code}');
      if (mounted) {
        state = ReopenState.failed(CancellationCopy.reopenMessageFor(error));
      }
    } catch (error) {
      debugPrint('Reopening the account failed: ${error.runtimeType}');
      if (mounted) {
        state = const ReopenState.failed(CancellationCopy.reopenFailed);
      }
    }
  }
}

/// Not auto-disposed, so leaving a screen does not abandon a running reopen.
/// Watching the signed-in user's id gives a different person on the same
/// phone a fresh controller, and the old one's late result is dropped.
final reopenControllerProvider =
    StateNotifierProvider<ReopenController, ReopenState>((ref) {
      ref.watch(currentUserProvider.select((user) => user?.id));
      return ReopenController(
        ref.watch(companyCancellationRepositoryProvider),
        // Both dates null: the company is open again.
        () => ref.read(authNotifierProvider.notifier).applyCompanyLifecycle(),
      );
    });

enum CancelPhase { idle, running, failed }

class CancelState {
  const CancelState._(this.phase, this.message);

  const CancelState.idle() : this._(CancelPhase.idle, null);
  const CancelState.running() : this._(CancelPhase.running, null);
  const CancelState.failed(String message)
    : this._(CancelPhase.failed, message);

  final CancelPhase phase;

  /// A plain sentence, set only when [phase] is [CancelPhase.failed].
  final String? message;

  bool get isRunning => phase == CancelPhase.running;
}

/// Runs one "Cancel account" at a time. The password is only ever passed
/// through to the server: it is never kept in state or logged.
class CancelController extends StateNotifier<CancelState> {
  CancelController(this._repository, this._onCancelled)
    : super(const CancelState.idle());

  final CompanyCancellationRepository _repository;

  /// Called once the server has cancelled the company: flips the app's state.
  final Future<void> Function(CancelOutcome outcome) _onCancelled;

  /// Cancels the account. Does nothing while a cancel is already running; the
  /// state flips to running before the first `await`, so a double tap can
  /// never send two requests. An empty password sends nothing.
  Future<void> cancel(String password) async {
    if (state.isRunning) return;
    if (password.isEmpty) {
      state = const CancelState.failed(CancellationCopy.passwordMissing);
      return;
    }
    state = const CancelState.running();
    try {
      final outcome = await _repository.cancel(password);
      // Someone else signed in on this phone meanwhile: nothing here is
      // theirs to update (their own sign-in asks the server again).
      if (!mounted) return;
      await _onCancelled(outcome);
      if (mounted) state = const CancelState.idle();
    } catch (error) {
      // Code or type only: never the message, and never the password.
      debugPrint(
        'Cancelling the account failed: '
        '${error is ApiException ? error.code : error.runtimeType}',
      );
      if (mounted) {
        state = CancelState.failed(CancellationCopy.cancelMessageFor(error));
      }
    }
  }

  /// Clears an old failure when the screen is opened again. Never interrupts
  /// a running cancel.
  void reset() {
    if (state.phase == CancelPhase.failed) state = const CancelState.idle();
  }
}

/// Not auto-disposed, so leaving the screen does not abandon a running
/// cancel (the server may already have cancelled). Watching the signed-in
/// user's id gives a different person on the same phone a fresh controller,
/// and the old one's late result is dropped.
final cancelControllerProvider =
    StateNotifierProvider<CancelController, CancelState>((ref) {
      ref.watch(currentUserProvider.select((user) => user?.id));
      return CancelController(
        ref.watch(companyCancellationRepositoryProvider),
        (outcome) => ref
            .read(authNotifierProvider.notifier)
            .applyCompanyLifecycle(
              cancelledAt: outcome.cancelledAt,
              reactivateUntil: outcome.reactivateUntil,
            ),
      );
    });
