import 'dart:async';
import 'dart:io';

import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/network/api_response.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/more/more_screen.dart';
import 'package:aera/features/settings/data/export_repository.dart';
import 'package:aera/features/settings/providers/export_provider.dart';
import 'package:aera/features/settings/widgets/export_data_tile.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

const String _subtitle =
    'Download everything — customers, jobs, invoices. Your data is yours.';
const String _failedSentence =
    "We couldn't download your data. Check your connection, then try again.";
const String _alreadyRunningSentence =
    'An export is already running. Wait for it to finish, then try again.';
const String _fakePath = '/fake/aera-export.json';

class _FakeExportRepository extends ExportRepository {
  _FakeExportRepository() : super(ApiClient(baseUrl: 'http://test.local'));

  int calls = 0;
  Object? error;
  Completer<File>? hold;
  final List<String> discarded = [];

  @override
  Future<File> downloadCompanyData() async {
    calls++;
    final failure = error;
    if (failure != null) throw failure;
    final pending = hold;
    if (pending != null) return pending.future;
    return File(_fakePath);
  }

  @override
  Future<void> discard(File file) async {
    discarded.add(file.path);
  }
}

class _ShareLog {
  final List<String> shared = [];
  Object? error;
}

ExportSharer _sharer(_ShareLog log) => (path, {origin}) async {
  final failure = log.error;
  if (failure != null) throw failure;
  log.shared.add(path);
};

Future<ProviderContainer> _pumpTile(
  WidgetTester tester,
  _FakeExportRepository repo,
  _ShareLog log,
) async {
  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        exportRepositoryProvider.overrideWithValue(repo),
        exportSharerProvider.overrideWithValue(_sharer(log)),
        currentUserProvider.overrideWithValue(null),
      ],
      child: const MaterialApp(
        home: Scaffold(
          body: Padding(padding: EdgeInsets.all(16), child: ExportDataTile()),
        ),
      ),
    ),
  );
  return ProviderScope.containerOf(tester.element(find.byType(ExportDataTile)));
}

/// Bounded pumps: the running state shows a spinner, so never pumpAndSettle.
Future<void> _flush(WidgetTester tester) async {
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 50));
}

void main() {
  group('ExportDataTile', () {
    testWidgets('idle: shows the title and the plain subtitle', (tester) async {
      await _pumpTile(tester, _FakeExportRepository(), _ShareLog());

      expect(find.text('Export my data'), findsOneWidget);
      expect(find.text(_subtitle), findsOneWidget);
      expect(find.byType(CircularProgressIndicator), findsNothing);
    });

    testWidgets('success: shows progress, then opens the share sheet with the '
        'saved file', (tester) async {
      final repo = _FakeExportRepository()..hold = Completer<File>();
      final log = _ShareLog();
      await _pumpTile(tester, repo, log);

      await tester.tap(find.text('Export my data'));
      await tester.pump();

      expect(find.byType(CircularProgressIndicator), findsOneWidget);
      expect(
        find.text(
          'Preparing your download… This can take a minute. Keep the app open.',
        ),
        findsOneWidget,
      );
      expect(find.text(_subtitle), findsNothing);
      expect(log.shared, isEmpty);

      repo.hold!.complete(File(_fakePath));
      await _flush(tester);

      expect(log.shared, [_fakePath]);
      expect(find.byType(CircularProgressIndicator), findsNothing);
      expect(find.text(_subtitle), findsOneWidget);
      // A shared file stays on the phone: the receiving app may still read it.
      expect(repo.discarded, isEmpty);
    });

    testWidgets('a second start while one is running does nothing', (
      tester,
    ) async {
      final repo = _FakeExportRepository()..hold = Completer<File>();
      final log = _ShareLog();
      final container = await _pumpTile(tester, repo, log);

      await tester.tap(find.text('Export my data'));
      await tester.pump();
      // Another tap on the busy row, and a direct second start (a double tap
      // inside one frame never reaches the widget's own check).
      await tester.tap(find.text('Export my data'));
      await tester.pump();
      await container.read(exportControllerProvider.notifier).start();

      expect(repo.calls, 1);

      repo.hold!.complete(File(_fakePath));
      await _flush(tester);

      expect(repo.calls, 1);
      expect(log.shared, [_fakePath]);
    });

    testWidgets('failure: a plain sentence with no codes, and retry works', (
      tester,
    ) async {
      final repo = _FakeExportRepository()
        ..error = const ApiException(
          statusCode: 500,
          code: 'INTERNAL_SERVER_ERROR',
          message: 'An unexpected error occurred',
        );
      final log = _ShareLog();
      await _pumpTile(tester, repo, log);

      await tester.tap(find.text('Export my data'));
      await _flush(tester);

      expect(find.text(_failedSentence), findsOneWidget);
      expect(find.text('Try again'), findsOneWidget);
      expect(find.byType(CircularProgressIndicator), findsNothing);
      expect(find.textContaining('INTERNAL'), findsNothing);
      expect(find.textContaining('500'), findsNothing);
      expect(find.textContaining('unexpected'), findsNothing);
      expect(log.shared, isEmpty);

      repo.error = null;
      await tester.tap(find.text('Try again'));
      await _flush(tester);

      expect(repo.calls, 2);
      expect(log.shared, [_fakePath]);
      expect(find.text(_failedSentence), findsNothing);
      expect(find.text('Try again'), findsNothing);
    });

    testWidgets('429: shows the already-running sentence, never the server '
        'words or code', (tester) async {
      final repo = _FakeExportRepository()
        ..error = const ApiException(
          statusCode: 429,
          code: 'EXPORT_IN_PROGRESS',
          message: 'words that came from the server',
        );
      await _pumpTile(tester, repo, _ShareLog());

      await tester.tap(find.text('Export my data'));
      await _flush(tester);

      expect(find.text(_alreadyRunningSentence), findsOneWidget);
      expect(find.text('Try again'), findsOneWidget);
      expect(find.textContaining('server'), findsNothing);
      expect(find.textContaining('EXPORT_IN_PROGRESS'), findsNothing);
      expect(find.textContaining('429'), findsNothing);
    });

    testWidgets(
      'a dropped connection or timeout shows the same plain failure',
      (tester) async {
        final repo = _FakeExportRepository()..error = TimeoutException('slow');
        await _pumpTile(tester, repo, _ShareLog());

        await tester.tap(find.text('Export my data'));
        await _flush(tester);

        expect(find.text(_failedSentence), findsOneWidget);

        repo.error = const SocketException('Connection closed');
        await tester.tap(find.text('Try again'));
        await _flush(tester);

        expect(find.text(_failedSentence), findsOneWidget);
        expect(find.textContaining('Socket'), findsNothing);
        expect(find.textContaining('Connection closed'), findsNothing);
      },
    );

    testWidgets('if the share sheet cannot open: plain failure, file removed', (
      tester,
    ) async {
      final repo = _FakeExportRepository();
      final log = _ShareLog()..error = Exception('no share target');
      await _pumpTile(tester, repo, log);

      await tester.tap(find.text('Export my data'));
      await _flush(tester);

      expect(find.text(_failedSentence), findsOneWidget);
      expect(find.textContaining('no share target'), findsNothing);
      expect(repo.discarded, [_fakePath]);
    });
  });

  group('More screen visibility', () {
    Future<void> pumpMore(WidgetTester tester, String role) async {
      tester.view.physicalSize = const Size(800, 3000);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.reset);

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            currentRoleProvider.overrideWithValue(role),
            currentUserProvider.overrideWithValue(null),
            currentCompanyProvider.overrideWithValue(null),
            exportRepositoryProvider.overrideWithValue(_FakeExportRepository()),
            exportSharerProvider.overrideWithValue(_sharer(_ShareLog())),
          ],
          child: const MaterialApp(home: MoreScreen()),
        ),
      );
      await tester.pumpAndSettle();
    }

    testWidgets('OWNER sees Export my data', (tester) async {
      await pumpMore(tester, 'OWNER');

      expect(find.text('Export my data'), findsOneWidget);
      expect(find.text(_subtitle), findsOneWidget);
    });

    for (final role in ['DISPATCHER', 'TECHNICIAN']) {
      testWidgets('$role sees nothing about the export', (tester) async {
        await pumpMore(tester, role);

        expect(find.text('Export my data'), findsNothing);
        expect(find.text(_subtitle), findsNothing);
        // The rest of the screen still renders.
        expect(find.text('Company Settings'), findsOneWidget);
      });
    }
  });
}
