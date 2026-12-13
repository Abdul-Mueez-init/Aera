import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:url_launcher/url_launcher.dart';

import '../data/accounting_repository.dart';

/// What the Accounting screen shows: each app's connection plus the result
/// of its latest finished sync run.
class AccountingOverview {
  const AccountingOverview({
    this.connections = const {},
    this.latestRuns = const {},
  });

  /// A provider with no entry has never been connected.
  final Map<AccountingProvider, AccountingConnection> connections;

  /// A provider with no entry has no finished run on record.
  final Map<AccountingProvider, SyncRun> latestRuns;
}

/// Connections (required) plus recent runs (best effort).
///
/// If the run history cannot be loaded the screen still works: it falls back
/// to the connection's own last-synced time. Auto-disposed so another person
/// signing in on the same phone never sees the previous company's data.
final accountingOverviewProvider =
    FutureProvider.autoDispose<AccountingOverview>((ref) async {
      final repo = ref.watch(accountingRepositoryProvider);
      final connectionsFuture = repo.listConnections();
      final runsFuture = repo.listRecentRuns().then<List<SyncRun>>(
        (runs) => runs,
        onError: (Object _) => const <SyncRun>[],
      );

      final connections = await connectionsFuture;
      final runs = await runsFuture;

      final latestRuns = <AccountingProvider, SyncRun>{};
      // Runs arrive newest first: keep the first finished one per provider.
      for (final run in runs) {
        if (run.status == SyncRunStatus.running || run.finishedAt == null) {
          continue;
        }
        latestRuns.putIfAbsent(run.provider, () => run);
      }
      return AccountingOverview(
        connections: {for (final c in connections) c.provider: c},
        latestRuns: latestRuns,
      );
    });

/// Opens a link in the device browser. A provider so tests can observe the
/// link without a platform channel.
typedef ExternalUrlOpener = Future<bool> Function(Uri uri);

final externalUrlOpenerProvider = Provider<ExternalUrlOpener>((ref) {
  return (uri) => launchUrl(uri, mode: LaunchMode.externalApplication);
});

/// "Now", for wording such as "today 9:41 PM". A provider so tests can fix it.
final accountingClockProvider = Provider<DateTime Function()>((ref) {
  return DateTime.now;
});
