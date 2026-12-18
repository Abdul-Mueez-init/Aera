import 'package:flutter/foundation.dart' show debugPrint;
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/network/api_client.dart';
import '../../../core/network/api_response.dart';
import '../../auth/providers/auth_provider.dart';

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
      'Contact Aera support and we will reopen it. Your data is kept.';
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
}

final companyCancellationRepositoryProvider =
    Provider<CompanyCancellationRepository>((ref) {
      return CompanyCancellationRepository(ref.watch(apiClientProvider));
    });

/// Task 2.2c — the owner's calls for a cancelled company
/// (`POST /api/v1/companies/current/reactivate`).
class CompanyCancellationRepository {
  CompanyCancellationRepository(this._api);

  final ApiClient _api;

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
