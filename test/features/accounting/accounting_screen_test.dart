import 'dart:async';

import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/network/api_response.dart';
import 'package:aera/core/widgets/aera_button.dart';
import 'package:aera/features/accounting/accounting_copy.dart';
import 'package:aera/features/accounting/accounting_screen.dart';
import 'package:aera/features/accounting/data/accounting_repository.dart';
import 'package:aera/features/accounting/providers/accounting_provider.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/more/more_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

/// A fixed "now" so "today 9:41 PM" never depends on when the test runs.
final DateTime _now = DateTime(2026, 12, 14, 22, 0);
final DateTime _ninePm41 = DateTime(2026, 12, 14, 21, 41);

class _FakeAccountingRepository extends AccountingRepository {
  _FakeAccountingRepository({
    List<AccountingConnection> connections = const [],
    List<SyncRun> runs = const [],
  }) : connections = List.of(connections),
       runs = List.of(runs),
       super(ApiClient(baseUrl: 'http://test.local'));

  List<AccountingConnection> connections;
  List<SyncRun> runs;

  Object? listError;
  Object? connectError;
  Object? syncError;
  Completer<SyncRun>? syncCompleter;
  SyncRun? syncResult;
  String connectUrl = 'https://appcenter.example.com/connect?state=abc';

  int listCalls = 0;
  int connectCalls = 0;
  int syncCalls = 0;
  int disconnectCalls = 0;

  @override
  Future<List<AccountingConnection>> listConnections() async {
    listCalls++;
    final error = listError;
    if (error != null) throw error;
    return List.of(connections);
  }

  @override
  Future<List<SyncRun>> listRecentRuns() async => List.of(runs);

  @override
  Future<String> startConnect(AccountingProvider provider) async {
    connectCalls++;
    final error = connectError;
    if (error != null) throw error;
    return connectUrl;
  }

  @override
  Future<SyncRun> syncNow(AccountingProvider provider) async {
    syncCalls++;
    final error = syncError;
    if (error != null) throw error;
    final completer = syncCompleter;
    if (completer != null) return completer.future;
    return syncResult!;
  }

  @override
  Future<void> disconnect(AccountingProvider provider) async {
    disconnectCalls++;
    connections = connections.where((c) => c.provider != provider).toList();
  }
}

AccountingConnection _connected(
  AccountingProvider provider, {
  AccountingConnectionStatus status = AccountingConnectionStatus.connected,
}) => AccountingConnection(
  provider: provider,
  status: status,
  lastSyncAt: _ninePm41,
);

SyncRun _run({
  AccountingProvider provider = AccountingProvider.quickbooks,
  SyncRunStatus status = SyncRunStatus.succeeded,
  int created = 0,
  int updated = 0,
  int failed = 0,
  DateTime? finishedAt,
}) => SyncRun(
  provider: provider,
  status: status,
  createdCount: created,
  updatedCount: updated,
  failedCount: failed,
  finishedAt: finishedAt ?? _ninePm41,
);

Future<void> _pump(
  WidgetTester tester,
  _FakeAccountingRepository repo, {
  ExternalUrlOpener? opener,
  bool settle = true,
}) async {
  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        accountingRepositoryProvider.overrideWithValue(repo),
        accountingClockProvider.overrideWithValue(() => _now),
        externalUrlOpenerProvider.overrideWithValue(
          opener ?? (uri) async => true,
        ),
      ],
      child: const MaterialApp(home: AccountingScreen()),
    ),
  );
  if (settle) await tester.pumpAndSettle();
}

/// The "Sync now" button's tap handler: null means it is disabled.
VoidCallback? _syncButtonAction(WidgetTester tester) => tester
    .widget<AeraButton>(find.widgetWithText(AeraButton, 'Sync now'))
    .onPressed;

void main() {
  group('connections fetch states', () {
    testWidgets('shows a loading indicator first', (tester) async {
      await _pump(tester, _FakeAccountingRepository(), settle: false);

      expect(find.byType(CircularProgressIndicator), findsOneWidget);
      await tester.pumpAndSettle();
    });

    testWidgets('nothing connected: both apps show as not connected', (
      tester,
    ) async {
      await _pump(tester, _FakeAccountingRepository());

      expect(find.text('Accounting'), findsOneWidget);
      expect(find.text('QuickBooks'), findsOneWidget);
      expect(find.text('Xero'), findsOneWidget);
      expect(find.text('NOT CONNECTED'), findsNWidgets(2));
      expect(find.text('Connect'), findsNWidgets(2));
      expect(find.text('Sync now'), findsNothing);
      expect(find.text('Disconnect'), findsNothing);
      expect(
        find.text(
          "We'll copy your customers, invoices and payments from Aera into "
          "QuickBooks. We never delete anything in QuickBooks.",
        ),
        findsOneWidget,
      );
    });

    testWidgets('shows a plain error and recovers on retry', (tester) async {
      final repo = _FakeAccountingRepository()
        ..listError = const ApiException(
          statusCode: 500,
          code: 'INTERNAL_SERVER_ERROR',
          message: 'An unexpected error occurred',
        );
      await _pump(tester, repo);

      expect(
        find.text("We couldn't load your accounting details."),
        findsOneWidget,
      );
      expect(find.text('Try again'), findsOneWidget);
      // Nothing technical leaks through.
      expect(find.textContaining('unexpected'), findsNothing);
      expect(find.textContaining('500'), findsNothing);
      expect(find.textContaining('INTERNAL'), findsNothing);

      repo.listError = null;
      await tester.tap(find.text('Try again'));
      await tester.pumpAndSettle();

      expect(find.text('NOT CONNECTED'), findsNWidgets(2));
      expect(repo.listCalls, 2);
    });
  });

  group('connected state', () {
    testWidgets('shows last synced time with the plain result', (tester) async {
      final repo = _FakeAccountingRepository(
        connections: [_connected(AccountingProvider.quickbooks)],
        runs: [_run(created: 3)],
      );
      await _pump(tester, repo);

      expect(find.text('CONNECTED'), findsOneWidget);
      expect(find.text('NOT CONNECTED'), findsOneWidget); // Xero
      expect(
        find.text('Last synced today 9:41 PM — Copied 3 new records'),
        findsOneWidget,
      );
      expect(find.text('Sync now'), findsOneWidget);
      expect(find.text('Disconnect'), findsOneWidget);
    });

    testWidgets('says everything is up to date when nothing changed', (
      tester,
    ) async {
      final repo = _FakeAccountingRepository(
        connections: [_connected(AccountingProvider.quickbooks)],
        runs: [_run()],
      );
      await _pump(tester, repo);

      expect(
        find.text(
          'Last synced today 9:41 PM — Everything is already up to date',
        ),
        findsOneWidget,
      );
    });

    testWidgets('falls back to the connection time without run history', (
      tester,
    ) async {
      final repo = _FakeAccountingRepository(
        connections: [_connected(AccountingProvider.xero)],
      );
      await _pump(tester, repo);

      expect(find.text('Last synced today 9:41 PM'), findsOneWidget);
    });

    testWidgets('never synced: invites the owner to sync', (tester) async {
      final repo = _FakeAccountingRepository(
        connections: [
          const AccountingConnection(
            provider: AccountingProvider.xero,
            status: AccountingConnectionStatus.connected,
          ),
        ],
      );
      await _pump(tester, repo);

      expect(find.text(AccountingCopy.notCopiedYet), findsOneWidget);
    });
  });

  group('Sync now', () {
    testWidgets('is disabled while running and shows progress wording', (
      tester,
    ) async {
      final completer = Completer<SyncRun>();
      final repo = _FakeAccountingRepository(
        connections: [_connected(AccountingProvider.quickbooks)],
        runs: [_run()],
      )..syncCompleter = completer;
      await _pump(tester, repo);

      expect(_syncButtonAction(tester), isNotNull);
      await tester.tap(find.text('Sync now'));
      await tester.pump();

      expect(find.text('Copying your records…'), findsOneWidget);
      expect(_syncButtonAction(tester), isNull);
      expect(repo.syncCalls, 1);

      completer.complete(
        _run(created: 2, finishedAt: DateTime(2026, 12, 14, 21, 45)),
      );
      await tester.pumpAndSettle();

      expect(find.text('Copying your records…'), findsNothing);
      expect(_syncButtonAction(tester), isNotNull);
      expect(
        find.text('Last synced today 9:45 PM — Copied 2 new records'),
        findsOneWidget,
      );
    });

    testWidgets('created = 0: everything is already up to date', (
      tester,
    ) async {
      final repo = _FakeAccountingRepository(
        connections: [_connected(AccountingProvider.quickbooks)],
      )..syncResult = _run(finishedAt: DateTime(2026, 12, 14, 21, 50));
      await _pump(tester, repo);

      await tester.tap(find.text('Sync now'));
      await tester.pumpAndSettle();

      expect(
        find.text(
          'Last synced today 9:50 PM — Everything is already up to date',
        ),
        findsOneWidget,
      );
    });

    testWidgets('partial run: says some records could not be copied', (
      tester,
    ) async {
      final repo =
          _FakeAccountingRepository(
              connections: [_connected(AccountingProvider.quickbooks)],
            )
            ..syncResult = _run(
              status: SyncRunStatus.partial,
              created: 4,
              failed: 3,
              finishedAt: DateTime(2026, 12, 14, 21, 55),
            );
      await _pump(tester, repo);

      await tester.tap(find.text('Sync now'));
      await tester.pumpAndSettle();

      expect(
        find.text(
          "Last synced today 9:55 PM — Some records couldn't be copied (3). "
          "We'll try again next time you tap “Sync now”.",
        ),
        findsOneWidget,
      );
      expect(find.textContaining('PARTIAL'), findsNothing);
      expect(find.textContaining('QUICKBOOKS_ONLINE'), findsNothing);
    });

    testWidgets('failed run: plain words and a retry promise', (tester) async {
      final repo =
          _FakeAccountingRepository(
              connections: [_connected(AccountingProvider.quickbooks)],
            )
            ..syncResult = _run(
              status: SyncRunStatus.failed,
              failed: 1,
              finishedAt: DateTime(2026, 12, 14, 21, 58),
            );
      await _pump(tester, repo);

      await tester.tap(find.text('Sync now'));
      await tester.pumpAndSettle();

      expect(
        find.textContaining("Some records couldn't be copied (1)."),
        findsOneWidget,
      );
      expect(find.textContaining('FAILED'), findsNothing);
    });

    testWidgets('a run already in progress is explained, not coded', (
      tester,
    ) async {
      final repo =
          _FakeAccountingRepository(
              connections: [_connected(AccountingProvider.quickbooks)],
            )
            ..syncError = const ApiException(
              statusCode: 409,
              code: 'ACCOUNTING_SYNC_RUN_IN_PROGRESS',
              message:
                  'Accounting connection abc already has a sync run in '
                  'progress (run-123)',
            );
      await _pump(tester, repo);

      await tester.tap(find.text('Sync now'));
      await tester.pumpAndSettle();

      expect(
        find.text(
          'Your records are already being copied. Check back in a minute.',
        ),
        findsOneWidget,
      );
      expect(find.textContaining('run-123'), findsNothing);
      expect(find.textContaining('409'), findsNothing);
    });
  });

  group('needs reconnecting', () {
    testWidgets('ERROR status shows plain words and a Reconnect button', (
      tester,
    ) async {
      final repo = _FakeAccountingRepository(
        connections: [
          _connected(
            AccountingProvider.quickbooks,
            status: AccountingConnectionStatus.error,
          ),
        ],
      );
      await _pump(tester, repo);

      expect(find.text('QuickBooks needs reconnecting'), findsOneWidget);
      expect(find.text('NEEDS RECONNECTING'), findsOneWidget);
      expect(find.text('Reconnect'), findsOneWidget);
      expect(find.text('Sync now'), findsNothing);
      expect(find.textContaining('ERROR'), findsNothing);

      await tester.tap(find.text('Reconnect'));
      await tester.pumpAndSettle();
      expect(repo.connectCalls, 1);
    });
  });

  group('Connect', () {
    testWidgets('opens the browser, then refreshes when the app resumes', (
      tester,
    ) async {
      final opened = <Uri>[];
      final repo = _FakeAccountingRepository();
      await _pump(
        tester,
        repo,
        opener: (uri) async {
          opened.add(uri);
          return true;
        },
      );

      await tester.tap(find.text('Connect').first);
      await tester.pumpAndSettle();

      expect(opened, [Uri.parse(repo.connectUrl)]);
      expect(find.text(AccountingCopy.finishInBrowser), findsOneWidget);

      // The owner approves in the browser: the server now has a connection.
      repo.connections = [_connected(AccountingProvider.quickbooks)];
      final callsBefore = repo.listCalls;

      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pumpAndSettle();

      expect(repo.listCalls, greaterThan(callsBefore));
      expect(find.text('CONNECTED'), findsOneWidget);
      expect(find.text(AccountingCopy.finishInBrowser), findsNothing);
    });

    testWidgets('503 shows a plain "not set up" message', (tester) async {
      final repo = _FakeAccountingRepository()
        ..connectError = const ApiException(
          statusCode: 503,
          code: 'ACCOUNTING_NOT_CONFIGURED',
          message:
              'QuickBooks connections are not available on this server right now',
        );
      await _pump(tester, repo);

      await tester.tap(find.text('Connect').first);
      await tester.pumpAndSettle();

      expect(
        find.text(
          "Connecting QuickBooks isn't set up for your account yet. "
          'Please email abdulmueez454@gmail.com.',
        ),
        findsOneWidget,
      );
      expect(find.textContaining('503'), findsNothing);
      expect(find.textContaining('this server'), findsNothing);
      expect(find.textContaining('ACCOUNTING_'), findsNothing);
    });

    testWidgets('503 with an unknown code is still the plain message', (
      tester,
    ) async {
      final repo = _FakeAccountingRepository()
        ..connectError = const ApiException(
          statusCode: 503,
          code: 'HTTP_503',
          message: 'Request failed with status 503',
        );
      await _pump(tester, repo);

      await tester.tap(find.text('Connect').last);
      await tester.pumpAndSettle();

      expect(
        find.textContaining("Connecting Xero isn't set up"),
        findsOneWidget,
      );
    });

    testWidgets('refuses a non-https connect link', (tester) async {
      final opened = <Uri>[];
      final repo = _FakeAccountingRepository()
        ..connectUrl = 'http://evil.example.com/connect';
      await _pump(
        tester,
        repo,
        opener: (uri) async {
          opened.add(uri);
          return true;
        },
      );

      await tester.tap(find.text('Connect').first);
      await tester.pumpAndSettle();

      expect(opened, isEmpty);
      expect(find.text(AccountingCopy.cannotOpenBrowser), findsOneWidget);
    });
  });

  group('Disconnect', () {
    testWidgets('asks first, and only disconnects when confirmed', (
      tester,
    ) async {
      final repo = _FakeAccountingRepository(
        connections: [_connected(AccountingProvider.quickbooks)],
      );
      await _pump(tester, repo);

      await tester.tap(find.text('Disconnect'));
      await tester.pumpAndSettle();

      expect(find.text('Disconnect QuickBooks?'), findsOneWidget);
      expect(
        find.textContaining('Everything already in QuickBooks stays as it is'),
        findsOneWidget,
      );

      await tester.tap(find.text('Cancel'));
      await tester.pumpAndSettle();
      expect(repo.disconnectCalls, 0);
      expect(find.text('CONNECTED'), findsOneWidget);

      await tester.tap(find.text('Disconnect'));
      await tester.pumpAndSettle();
      await tester.tap(find.widgetWithText(TextButton, 'Disconnect'));
      await tester.pumpAndSettle();

      expect(repo.disconnectCalls, 1);
      expect(find.text('NOT CONNECTED'), findsNWidgets(2));
      expect(find.text('QuickBooks is disconnected.'), findsOneWidget);
    });
  });

  group('plain-words copy', () {
    SyncRun run(SyncRunStatus status, {int c = 0, int u = 0, int f = 0}) =>
        SyncRun(
          provider: AccountingProvider.xero,
          status: status,
          createdCount: c,
          updatedCount: u,
          failedCount: f,
        );

    test('sync results', () {
      expect(
        AccountingCopy.syncResult(run(SyncRunStatus.succeeded, c: 1)),
        'Copied 1 new record',
      );
      expect(
        AccountingCopy.syncResult(run(SyncRunStatus.succeeded, c: 3, u: 2)),
        'Copied 3 new records and updated 2',
      );
      expect(
        AccountingCopy.syncResult(run(SyncRunStatus.succeeded, u: 1)),
        'Updated 1 record',
      );
      expect(
        AccountingCopy.syncResult(run(SyncRunStatus.succeeded)),
        'Everything is already up to date',
      );
      expect(
        AccountingCopy.syncResult(run(SyncRunStatus.failed)),
        "Your records couldn't be copied this time. "
        "We'll try again next time you tap “Sync now”.",
      );
    });

    test('times', () {
      final now = DateTime(2026, 12, 14, 22, 0);
      expect(
        AccountingCopy.when(DateTime(2026, 12, 14, 0, 5), now),
        'today 12:05 AM',
      );
      expect(
        AccountingCopy.when(DateTime(2026, 12, 14, 12, 30), now),
        'today 12:30 PM',
      );
      expect(
        AccountingCopy.when(DateTime(2026, 12, 13, 21, 41), now),
        'yesterday 9:41 PM',
      );
      expect(
        AccountingCopy.when(DateTime(2026, 12, 3, 9, 7), now),
        'Dec 3, 9:07 AM',
      );
      expect(
        AccountingCopy.when(DateTime(2025, 12, 31, 23, 59), now),
        'Dec 31, 2025, 11:59 PM',
      );
    });

    test('unknown errors stay plain', () {
      expect(
        AccountingCopy.errorMessage(
          StateError('boom'),
          provider: AccountingProvider.xero,
          action: AccountingAction.sync,
        ),
        'Something went wrong. Please try again.',
      );
      expect(
        AccountingCopy.errorMessage(
          TimeoutException('slow'),
          provider: AccountingProvider.xero,
          action: AccountingAction.sync,
        ),
        'This is taking longer than usual. Check back in a few minutes.',
      );
    });
  });

  group('entry point (More screen)', () {
    Future<void> pumpMore(WidgetTester tester, String role) async {
      tester.view.physicalSize = const Size(800, 2400);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            currentRoleProvider.overrideWithValue(role),
            currentUserProvider.overrideWithValue(null),
            currentCompanyProvider.overrideWithValue(null),
          ],
          child: const MaterialApp(home: MoreScreen()),
        ),
      );
      await tester.pumpAndSettle();
    }

    testWidgets('OWNER sees Accounting', (tester) async {
      await pumpMore(tester, 'OWNER');
      expect(find.text('Accounting'), findsOneWidget);
      expect(find.text('Connect QuickBooks or Xero'), findsOneWidget);
    });

    for (final role in ['DISPATCHER', 'TECHNICIAN']) {
      testWidgets('$role cannot see Accounting', (tester) async {
        await pumpMore(tester, role);
        expect(find.text('Accounting'), findsNothing);
        expect(find.text('Connect QuickBooks or Xero'), findsNothing);
        // The rest of the screen still renders.
        expect(find.text('Company Settings'), findsOneWidget);
      });
    }
  });
}
