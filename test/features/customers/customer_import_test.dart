import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/network/api_response.dart';
import 'package:aera/core/widgets/aera_button.dart';
import 'package:aera/features/auth/data/auth_repository.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/customers/customer_import_screen.dart';
import 'package:aera/features/customers/customers_screen.dart';
import 'package:aera/features/customers/data/customer_import_repository.dart';
import 'package:aera/features/customers/data/customers_repository.dart';
import 'package:aera/features/customers/providers/customer_import_provider.dart';
import 'package:aera/features/customers/providers/customers_provider.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const String _rawServerText = 'RAW SERVER TEXT should never be shown';
const String _csv = 'Name,Email\nAnn Lee,ann@example.com\n';

Map<String, dynamic> _previewJson({
  int ok = 2,
  int duplicate = 2,
  int error = 1,
  List<String> ignored = const ['Balance', 'Terms'],
  List<Map<String, dynamic>>? rows,
}) => {
  'summary': {
    'total': ok + duplicate + error,
    'ok': ok,
    'duplicate': duplicate,
    'error': error,
  },
  'ignoredColumns': ignored,
  'rows':
      rows ??
      [
        {'row': 2, 'status': 'ok', 'name': 'Ann Lee'},
        {'row': 3, 'status': 'ok', 'name': 'Bo Chen'},
        {
          'row': 4,
          'status': 'duplicate',
          'name': 'Jane Doe',
          'reason':
              'Already in Aera: a customer with this email address exists.',
        },
        {
          'row': 5,
          'status': 'duplicate',
          'name': 'Sam Roe',
          'reason': 'Same email address as row 2 in this file.',
        },
        {'row': 6, 'status': 'error', 'reason': 'This row needs a name.'},
      ],
};

Map<String, dynamic> _commitJson({int created = 2}) => {
  'summary': {'total': 5, 'created': created, 'duplicate': 2, 'error': 1},
  'ignoredColumns': ['Balance', 'Terms'],
  'rows': [
    {'row': 2, 'status': 'created', 'name': 'Ann Lee', 'customerId': 'c-1'},
    {'row': 3, 'status': 'created', 'name': 'Bo Chen', 'customerId': 'c-2'},
    {
      'row': 4,
      'status': 'duplicate',
      'name': 'Jane Doe',
      'reason': 'Already in Aera: a customer with this email address exists.',
    },
    {
      'row': 5,
      'status': 'duplicate',
      'name': 'Sam Roe',
      'reason': 'Same email address as row 2 in this file.',
    },
    {'row': 6, 'status': 'error', 'reason': 'This row needs a name.'},
  ],
};

class _FakeRepo extends CustomerImportRepository {
  _FakeRepo() : super(ApiClient(baseUrl: 'http://test.local'));

  ImportReport previewReport = ImportReport.fromJson(_previewJson());
  ImportReport commitReport = ImportReport.fromJson(_commitJson());
  Object? previewError;
  Object? commitError;
  Completer<ImportReport>? commitHold;
  final previewed = <String>[];
  final committed = <String>[];

  int get previewCalls => previewed.length;
  int get commitCalls => committed.length;

  @override
  Future<ImportReport> preview(String csv) async {
    previewed.add(csv);
    final error = previewError;
    if (error != null) throw error;
    return previewReport;
  }

  @override
  Future<ImportReport> commit(String csv) {
    committed.add(csv);
    final error = commitError;
    if (error != null) return Future<ImportReport>.error(error);
    final hold = commitHold;
    if (hold != null) return hold.future;
    return Future<ImportReport>.value(commitReport);
  }
}

PickedImportFile _fileOf(
  List<int> bytes, {
  int? length,
  bool unknownLength = false,
}) => PickedImportFile(
  name: 'customers.csv',
  length: unknownLength ? null : (length ?? bytes.length),
  readBytes: () async => Uint8List.fromList(bytes),
);

PickedImportFile _textFile(String text) => _fileOf(utf8.encode(text));

/// A file whose bytes must never be read (its size is already too big).
PickedImportFile _unreadableBigFile() => PickedImportFile(
  name: 'huge.csv',
  length: maxImportBytes + 1,
  readBytes: () async => throw StateError('must not be read'),
);

class _Picker {
  _Picker(this.file);

  PickedImportFile? file;
  Object? error;
  Completer<PickedImportFile?>? hold;
  int calls = 0;

  Future<PickedImportFile?> call() {
    calls++;
    final failure = error;
    if (failure != null) return Future<PickedImportFile?>.error(failure);
    final pending = hold;
    if (pending != null) return pending.future;
    return Future<PickedImportFile?>.value(file);
  }
}

List<Override> _overrides(_FakeRepo repo, _Picker picker) => [
  customerImportRepositoryProvider.overrideWithValue(repo),
  importFilePickerProvider.overrideWithValue(picker.call),
];

/// Bounded pumps only: the spinner never lets pumpAndSettle finish.
Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 6; i++) {
    await tester.pump(const Duration(milliseconds: 50));
  }
}

Future<void> _pumpScreen(
  WidgetTester tester,
  _FakeRepo repo,
  _Picker picker, {
  List<Override> extra = const [],
  double textScale = 1.0,
  Size size = const Size(800, 1600),
}) async {
  // Tall enough that every listed row is built (the list is lazy).
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    ProviderScope(
      overrides: [..._overrides(repo, picker), ...extra],
      child: MaterialApp(
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(
            context,
          ).copyWith(textScaler: TextScaler.linear(textScale)),
          child: child!,
        ),
        home: const CustomerImportScreen(),
      ),
    ),
  );
  await tester.pump();
}

Future<void> _chooseAndCheck(WidgetTester tester) async {
  await tester.scrollUntilVisible(
    find.text(ImportCopy.choose),
    200,
    scrollable: find.byType(Scrollable).first,
  );
  await tester.tap(find.text(ImportCopy.choose));
  await _settle(tester);
}

AeraButton _button(WidgetTester tester, int index) =>
    tester.widget<AeraButton>(find.byType(AeraButton).at(index));

class _FakeRef implements Ref {
  @override
  dynamic noSuchMethod(Invocation invocation) => null;
}

class _TestAuthNotifier extends AuthNotifier {
  _TestAuthNotifier(AuthSession? session)
    : super(
        AuthRepository(ApiClient(baseUrl: 'http://test.local')),
        _FakeRef(),
      ) {
    state = AsyncValue.data(session);
  }

  @override
  Future<void> restoreSession() async {}
}

AuthSession _session(String role, {bool cancelled = false}) => AuthSession(
  accessToken: 'access',
  refreshToken: 'refresh',
  user: const AuthUser(
    id: 'user-1',
    email: 'owner@example.com',
    firstName: 'Sam',
    lastName: 'Owner',
  ),
  company: AuthCompany(
    id: 'company-1',
    name: 'Test HVAC Co',
    slug: 'test-hvac-co',
    cancelledAt: cancelled ? DateTime.utc(2099, 1, 1) : null,
  ),
  role: role,
);

void main() {
  group('CustomerImportRepository', () {
    late List<http.Request> calls;

    CustomerImportRepository repoReturning(int status, Object body) {
      calls = [];
      final client = MockClient((request) async {
        calls.add(request);
        return http.Response(
          jsonEncode(body),
          status,
          headers: {'content-type': 'application/json'},
        );
      });
      return CustomerImportRepository(
        ApiClient(baseUrl: 'http://test.local', client: client),
      );
    }

    test('preview posts the CSV text and parses the check result', () async {
      final repo = repoReturning(200, {'data': _previewJson()});

      final report = await repo.preview(_csv);

      expect(calls.single.method, 'POST');
      expect(calls.single.url.path, '/api/v1/customers/import/preview');
      expect(jsonDecode(calls.single.body), {'csv': _csv});
      expect(report.summary.total, 5);
      expect(report.summary.ok, 2);
      expect(report.summary.duplicate, 2);
      expect(report.summary.error, 1);
      expect(report.ignoredColumns, ['Balance', 'Terms']);
      expect(report.rows, hasLength(5));
      expect(report.problemRows.map((row) => row.row), [4, 5, 6]);
      expect(report.problemRows.first.name, 'Jane Doe');
      expect(report.problemRows.last.name, isNull);
    });

    test('commit posts to /import/commit and parses created rows', () async {
      final repo = repoReturning(200, {'data': _commitJson()});

      final report = await repo.commit(_csv);

      expect(calls.single.url.path, '/api/v1/customers/import/commit');
      expect(jsonDecode(calls.single.body), {'csv': _csv});
      expect(report.summary.created, 2);
      expect(report.summary.ok, 0);
      expect(report.rows.first.customerId, 'c-1');
      expect(report.problemRows, hasLength(3));
    });

    test('a reply without a summary is an error, not a crash', () async {
      final repo = repoReturning(200, {
        'data': {'rows': []},
      });

      await expectLater(repo.preview(_csv), throwsFormatException);
    });

    Future<Object> failWith(int status, String code) async {
      final repo = repoReturning(status, {
        'error': {'code': code, 'message': _rawServerText},
      });
      try {
        await repo.preview(_csv);
      } catch (error) {
        return error;
      }
      fail('expected an error');
    }

    test('error codes become plain sentences, never the server text', () async {
      final cases = <(int, String, String)>[
        (422, 'IMPORT_EMPTY', ImportMessages.empty),
        (422, 'IMPORT_BAD_FILE', ImportMessages.badFile),
        (422, 'IMPORT_NO_NAME_COLUMN', ImportMessages.noNameColumn),
        (422, 'IMPORT_TOO_MANY_ROWS', ImportMessages.tooManyRows),
        (422, 'VALIDATION_FAILED', ImportMessages.tooBig),
        (429, 'RATE_LIMITED', ImportMessages.rateLimited),
        (403, 'COMPANY_CANCELLED', ImportMessages.cancelled),
        (403, 'FORBIDDEN', ImportMessages.notAllowed),
        (401, 'UNAUTHORIZED', ImportMessages.notAllowed),
        (500, 'INTERNAL_ERROR', ImportMessages.serverTrouble),
      ];
      for (final (status, code, expected) in cases) {
        final error = await failWith(status, code);
        expect(error, isA<ApiException>(), reason: code);
        final message = CustomerImportRepository.messageFor(
          error,
          committing: false,
        );
        expect(message, expected, reason: code);
        expect(message, isNot(contains('RAW')), reason: code);
      }
    });

    test('an answer that never arrived depends on what was running', () {
      final dropped = TimeoutException('slow');
      expect(
        CustomerImportRepository.messageFor(dropped, committing: false),
        ImportMessages.offlinePreview,
      );
      expect(
        CustomerImportRepository.messageFor(dropped, committing: true),
        ImportMessages.offlineCommit,
      );
      expect(
        CustomerImportRepository.messageFor(
          const FormatException('x'),
          committing: true,
        ),
        ImportMessages.serverTrouble,
      );
    });
  });

  group('Import entry on the Customers screen', () {
    const emptyPage = PaginatedCustomers(
      items: [],
      meta: PageMeta(page: 1, pageSize: 20, total: 0, pageCount: 0),
    );
    const entryText = 'Import customers from a file';

    Future<void> pumpCustomers(
      WidgetTester tester,
      AuthSession? session,
    ) async {
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            authNotifierProvider.overrideWith(
              (ref) => _TestAuthNotifier(session),
            ),
            customersListProvider.overrideWith(
              (ref) => Future.value(emptyPage),
            ),
          ],
          child: const MaterialApp(home: CustomersScreen()),
        ),
      );
      await tester.pump();
      await tester.pump();
    }

    testWidgets('owner sees it', (tester) async {
      await pumpCustomers(tester, _session('OWNER'));
      expect(find.text(entryText), findsOneWidget);
    });

    testWidgets('dispatcher sees it', (tester) async {
      await pumpCustomers(tester, _session('DISPATCHER'));
      expect(find.text(entryText), findsOneWidget);
    });

    testWidgets('technician does not see it', (tester) async {
      await pumpCustomers(tester, _session('TECHNICIAN'));
      expect(find.text(entryText), findsNothing);
    });

    testWidgets('owner does not see it while cancelled', (tester) async {
      await pumpCustomers(tester, _session('OWNER', cancelled: true));
      expect(find.text(entryText), findsNothing);
    });

    testWidgets('dispatcher does not see it while cancelled', (tester) async {
      await pumpCustomers(tester, _session('DISPATCHER', cancelled: true));
      expect(find.text(entryText), findsNothing);
    });

    testWidgets('no signed-in role means no entry', (tester) async {
      await pumpCustomers(tester, null);
      expect(find.text(entryText), findsNothing);
    });
  });

  group('Import screen', () {
    testWidgets('starts with plain instructions and nothing sent', (
      tester,
    ) async {
      final repo = _FakeRepo();
      final picker = _Picker(_textFile(_csv));
      await _pumpScreen(tester, repo, picker);

      expect(find.text(ImportCopy.intro), findsOneWidget);
      expect(find.text(ImportCopy.safe), findsOneWidget);
      expect(find.text(ImportCopy.choose), findsOneWidget);
      expect(repo.previewCalls, 0);
      expect(repo.commitCalls, 0);
    });

    testWidgets('check shows the summary, ignored columns and problem rows', (
      tester,
    ) async {
      final repo = _FakeRepo();
      await _pumpScreen(tester, repo, _Picker(_textFile(_csv)));
      await _chooseAndCheck(tester);

      expect(repo.previewed, [_csv]);
      expect(repo.commitCalls, 0);
      expect(find.text(ImportCopy.nothingYet), findsOneWidget);
      expect(find.text('2 ready to import'), findsOneWidget);
      expect(find.text('2 already in Aera'), findsOneWidget);
      expect(find.text('1 with problems'), findsOneWidget);
      expect(
        find.text("We didn't use these columns: Balance, Terms."),
        findsOneWidget,
      );
      expect(find.text('Row 4: Jane Doe'), findsOneWidget);
      expect(
        find.text(
          'Already in Aera: a customer with this email address exists.',
        ),
        findsOneWidget,
      );
      expect(find.text('Row 5: Sam Roe'), findsOneWidget);
      expect(find.text('Row 6'), findsOneWidget);
      expect(find.text('This row needs a name.'), findsOneWidget);
      // Rows that are fine are not listed.
      expect(find.textContaining('Row 2'), findsNothing);
      expect(find.text('Import 2 customers'), findsOneWidget);
    });

    testWidgets('the Import button names the count and is on', (tester) async {
      final repo = _FakeRepo()
        ..previewReport = ImportReport.fromJson(
          _previewJson(ok: 1, duplicate: 0, error: 0, ignored: const []),
        );
      await _pumpScreen(tester, repo, _Picker(_textFile(_csv)));
      await _chooseAndCheck(tester);

      expect(find.text('Import 1 customer'), findsOneWidget);
      expect(_button(tester, 0).onPressed, isNotNull);
      expect(find.textContaining("We didn't use these columns"), findsNothing);
    });

    testWidgets('nothing new to import: no way to start an import', (
      tester,
    ) async {
      final repo = _FakeRepo()
        ..previewReport = ImportReport.fromJson(
          _previewJson(ok: 0, duplicate: 3, error: 0, rows: const []),
        );
      await _pumpScreen(tester, repo, _Picker(_textFile(_csv)));
      await _chooseAndCheck(tester);

      expect(find.text('Nothing to import'), findsOneWidget);
      expect(find.text(ImportCopy.nothingToImport), findsOneWidget);
      expect(_button(tester, 0).onPressed, isNull);
      await tester.tap(find.text('Nothing to import'), warnIfMissed: false);
      await _settle(tester);
      expect(repo.commitCalls, 0);
    });

    testWidgets('import sends the same file once, even on a double tap', (
      tester,
    ) async {
      final repo = _FakeRepo()..commitHold = Completer<ImportReport>();
      await _pumpScreen(tester, repo, _Picker(_textFile(_csv)));
      await _chooseAndCheck(tester);

      await tester.tap(find.byType(AeraButton).first);
      await tester.pump();
      await tester.tap(find.byType(AeraButton).first, warnIfMissed: false);
      await tester.pump(const Duration(milliseconds: 50));

      expect(repo.committed, [_csv]);
      expect(repo.committed.single, repo.previewed.single);
      expect(_button(tester, 0).isLoading, isTrue);
      expect(_button(tester, 0).onPressed, isNull);
      expect(_button(tester, 1).onPressed, isNull);

      repo.commitHold!.complete(repo.commitReport);
      await _settle(tester);

      expect(repo.commitCalls, 1);
      expect(find.text(ImportCopy.finished), findsOneWidget);
      expect(find.text('2 customers added'), findsOneWidget);
      expect(find.text('2 skipped, already in Aera'), findsOneWidget);
      expect(find.text('1 skipped, with problems'), findsOneWidget);
      expect(find.text('Row 4: Jane Doe'), findsOneWidget);
      expect(find.text(ImportCopy.done), findsOneWidget);
    });

    testWidgets('a finished import refreshes the customers list', (
      tester,
    ) async {
      var builds = 0;
      final repo = _FakeRepo();
      await _pumpScreen(
        tester,
        repo,
        _Picker(_textFile(_csv)),
        extra: [
          customersListProvider.overrideWith((ref) {
            builds++;
            return Future.value(
              const PaginatedCustomers(
                items: [],
                meta: PageMeta(page: 1, pageSize: 20, total: 0, pageCount: 0),
              ),
            );
          }),
        ],
      );
      final container = ProviderScope.containerOf(
        tester.element(find.byType(CustomerImportScreen)),
      );
      final keepAlive = container.listen(customersListProvider, (_, _) {});
      addTearDown(keepAlive.close);
      await tester.pump();
      expect(builds, 1);

      await _chooseAndCheck(tester);
      expect(builds, 1, reason: 'the check must not touch the list');
      await tester.tap(find.byType(AeraButton).first);
      await _settle(tester);

      expect(builds, 2);
    });

    testWidgets('a failed import says why in words and can be retried', (
      tester,
    ) async {
      final repo = _FakeRepo()
        ..commitError = const ApiException(
          statusCode: 403,
          code: 'COMPANY_CANCELLED',
          message: _rawServerText,
        );
      await _pumpScreen(tester, repo, _Picker(_textFile(_csv)));
      await _chooseAndCheck(tester);

      await tester.tap(find.byType(AeraButton).first);
      await _settle(tester);

      expect(find.text(ImportMessages.cancelled), findsOneWidget);
      expect(find.textContaining('RAW'), findsNothing);
      expect(find.text('Import 2 customers'), findsOneWidget);
      expect(_button(tester, 0).onPressed, isNotNull);
    });

    testWidgets('an import whose answer was lost says to check the list', (
      tester,
    ) async {
      final repo = _FakeRepo()..commitError = TimeoutException('slow');
      await _pumpScreen(tester, repo, _Picker(_textFile(_csv)));
      await _chooseAndCheck(tester);

      await tester.tap(find.byType(AeraButton).first);
      await _settle(tester);

      expect(find.text(ImportMessages.offlineCommit), findsOneWidget);
    });

    testWidgets(
      'a server problem with the file shows a sentence, not the code',
      (tester) async {
        final repo = _FakeRepo()
          ..previewError = const ApiException(
            statusCode: 422,
            code: 'IMPORT_NO_NAME_COLUMN',
            message: _rawServerText,
          );
        await _pumpScreen(tester, repo, _Picker(_textFile(_csv)));
        await _chooseAndCheck(tester);

        expect(find.text(ImportMessages.noNameColumn), findsOneWidget);
        expect(find.textContaining('RAW'), findsNothing);
        expect(find.text(ImportCopy.choose), findsOneWidget);
        expect(repo.commitCalls, 0);
      },
    );

    testWidgets('a file over 1 MB is refused before anything is read or sent', (
      tester,
    ) async {
      final repo = _FakeRepo();
      await _pumpScreen(tester, repo, _Picker(_unreadableBigFile()));
      await _chooseAndCheck(tester);

      expect(find.text(ImportCopy.tooBig), findsOneWidget);
      expect(repo.previewCalls, 0);
      expect(repo.commitCalls, 0);
    });

    testWidgets('a big file with no stated size is refused after reading', (
      tester,
    ) async {
      final repo = _FakeRepo();
      final big = List<int>.filled(maxImportBytes + 1, 0x61);
      await _pumpScreen(
        tester,
        repo,
        _Picker(_fileOf(big, unknownLength: true)),
      );
      await _chooseAndCheck(tester);

      expect(find.text(ImportCopy.tooBig), findsOneWidget);
      expect(repo.previewCalls, 0);
    });

    testWidgets('a file that is not valid UTF-8 is refused, nothing sent', (
      tester,
    ) async {
      final repo = _FakeRepo();
      await _pumpScreen(
        tester,
        repo,
        _Picker(_fileOf([0x4E, 0x61, 0x6D, 0x65, 0x0A, 0xE9, 0xFF])),
      );
      await _chooseAndCheck(tester);

      expect(find.text(ImportCopy.unreadable), findsOneWidget);
      expect(repo.previewCalls, 0);
    });

    testWidgets('an empty file is refused, nothing sent', (tester) async {
      final repo = _FakeRepo();
      await _pumpScreen(tester, repo, _Picker(_textFile('  \n \n')));
      await _chooseAndCheck(tester);

      expect(find.text(ImportCopy.emptyFile), findsOneWidget);
      expect(repo.previewCalls, 0);
    });

    testWidgets('a leading byte order mark is removed before checking', (
      tester,
    ) async {
      final repo = _FakeRepo();
      const text = 'Name,Email\nAnn Lee,ann@example.com\n';
      await _pumpScreen(
        tester,
        repo,
        _Picker(_fileOf([0xEF, 0xBB, 0xBF, ...utf8.encode(text)])),
      );
      await _chooseAndCheck(tester);

      expect(repo.previewed, [text]);
    });

    testWidgets('backing out of the chooser changes nothing', (tester) async {
      final repo = _FakeRepo();
      final picker = _Picker(null);
      await _pumpScreen(tester, repo, picker);
      await _chooseAndCheck(tester);

      expect(picker.calls, 1);
      expect(repo.previewCalls, 0);
      expect(find.text(ImportCopy.choose), findsOneWidget);
      expect(find.text(ImportCopy.cannotOpen), findsNothing);
    });

    testWidgets('a chooser that fails says so in words', (tester) async {
      final repo = _FakeRepo();
      final picker = _Picker(null)..error = StateError('boom');
      await _pumpScreen(tester, repo, picker);
      await _chooseAndCheck(tester);

      expect(find.text(ImportCopy.cannotOpen), findsOneWidget);
      expect(find.textContaining('boom'), findsNothing);
      expect(repo.previewCalls, 0);
    });

    testWidgets('fits 360dp wide at double text size without overflow', (
      tester,
    ) async {
      final repo = _FakeRepo()
        ..previewReport = ImportReport.fromJson(
          _previewJson(
            ignored: const [
              'A very long column title that keeps going and going',
              'Another long column title',
            ],
            rows: [
              {
                'row': 4,
                'status': 'duplicate',
                'name': 'Bartholomew Featherstonehaugh-Ravenscroft',
                'reason':
                    'Already in Aera: a customer with this email address exists.',
              },
            ],
          ),
        );
      await _pumpScreen(
        tester,
        repo,
        _Picker(_textFile(_csv)),
        textScale: 2.0,
        size: const Size(360, 800),
      );
      expect(tester.takeException(), isNull);
      await _chooseAndCheck(tester);

      expect(tester.takeException(), isNull);
      expect(find.byType(AeraButton), findsNWidgets(2));
      for (var i = 0; i < 2; i++) {
        expect(
          tester.getSize(find.byType(AeraButton).at(i)).height,
          greaterThanOrEqualTo(48),
        );
      }

      await tester.tap(find.byType(AeraButton).first);
      await _settle(tester);
      expect(tester.takeException(), isNull);
      expect(find.text(ImportCopy.finished), findsOneWidget);
    });
  });

  group('CustomerImportController', () {
    ProviderContainer containerFor(_FakeRepo repo, _Picker picker) {
      final container = ProviderContainer(overrides: _overrides(repo, picker));
      addTearDown(container.dispose);
      // Auto-disposed provider: keep it alive for the whole test.
      container.listen(customerImportControllerProvider, (_, _) {});
      return container;
    }

    test('two quick calls to start the import make one request', () async {
      final repo = _FakeRepo();
      final container = containerFor(repo, _Picker(_textFile(_csv)));
      final controller = container.read(
        customerImportControllerProvider.notifier,
      );
      await controller.chooseFile();

      final first = controller.startImport();
      final second = controller.startImport();
      await Future.wait([first, second]);

      expect(repo.commitCalls, 1);
      expect(
        container.read(customerImportControllerProvider).phase,
        ImportPhase.done,
      );
    });

    test('importing before a check, or after it, sends nothing', () async {
      final repo = _FakeRepo();
      final container = containerFor(repo, _Picker(_textFile(_csv)));
      final controller = container.read(
        customerImportControllerProvider.notifier,
      );

      await controller.startImport(); // nothing checked yet
      await controller.chooseFile();
      await controller.startImport();
      await controller.startImport(); // already done

      expect(repo.commitCalls, 1);
    });

    test('two quick taps on Choose open one chooser', () async {
      final repo = _FakeRepo();
      final picker = _Picker(_textFile(_csv))
        ..hold = Completer<PickedImportFile?>();
      final container = containerFor(repo, picker);
      final controller = container.read(
        customerImportControllerProvider.notifier,
      );

      final first = controller.chooseFile();
      final second = controller.chooseFile();
      picker.hold!.complete(_textFile(_csv));
      await Future.wait([first, second]);

      expect(picker.calls, 1);
      expect(repo.previewCalls, 1);
    });
  });
}
