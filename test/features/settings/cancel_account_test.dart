import 'dart:async';
import 'dart:io';

import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/network/api_response.dart';
import 'package:aera/core/widgets/aera_button.dart';
import 'package:aera/features/auth/data/auth_repository.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/more/more_screen.dart';
import 'package:aera/features/settings/cancel_account_screen.dart';
import 'package:aera/features/settings/data/export_repository.dart';
import 'package:aera/features/settings/providers/company_cancellation_provider.dart';
import 'package:aera/features/settings/widgets/read_only_banner.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';

const String _entry = 'Cancel account';
const String _entrySubtitle = 'Turn off changes. Your data is kept.';
const String _stopsHeading = 'What stops';
const String _staysHeading = 'What stays';
const String _exportReminder =
    'Want a copy of your data? Export it before you cancel.';
const String _exportLink = 'Go to Export my data';
const String _passwordMissing = 'Enter your password to confirm.';
const String _passwordWrong =
    "That password isn't right. Check it and try again.";
const String _rateLimited =
    'Too many wrong passwords. Wait a few minutes, then try again.';
const String _stateChanged = 'Your account was just changed. Try again.';
const String _failed =
    "We couldn't cancel your account. Check your connection, then try again.";
const String _bannerTitle = 'This account is cancelled';
const String _rawServerText = 'RAW SERVER TEXT should never be shown';

final DateTime _cancelledAt = DateTime.utc(2099, 1, 1, 12);
final DateTime _until = DateTime.utc(2099, 1, 31, 12);

const AuthUser _user = AuthUser(
  id: 'user-1',
  email: 'owner@example.com',
  firstName: 'Sam',
  lastName: 'Owner',
);

const AuthCompany _open = AuthCompany(
  id: 'company-1',
  name: 'Test HVAC Co',
  slug: 'test-hvac-co',
);

AuthCompany _cancelledCompany() => AuthCompany(
  id: 'company-1',
  name: 'Test HVAC Co',
  slug: 'test-hvac-co',
  cancelledAt: _cancelledAt,
  reactivateUntil: _until,
);

class _FakeRef implements Ref {
  @override
  dynamic noSuchMethod(Invocation invocation) => null;
}

/// Saves nothing to disk; remembers what it was asked to save.
class _RecordingAuthRepo extends AuthRepository {
  _RecordingAuthRepo() : super(ApiClient(baseUrl: 'http://test.local'));

  final List<AuthCompany> saved = [];

  @override
  Future<void> saveCompany(AuthCompany company) async {
    saved.add(company);
  }
}

/// The real [AuthNotifier] logic, started signed in without touching secure
/// storage or the network.
class _TestAuthNotifier extends AuthNotifier {
  _TestAuthNotifier(AuthSession session, AuthRepository repo)
    : super(repo, _FakeRef()) {
    state = AsyncValue.data(session);
  }

  @override
  Future<void> restoreSession() async {}
}

AuthSession _session(AuthCompany company, String role) => AuthSession(
  accessToken: 'access',
  refreshToken: 'refresh',
  user: _user,
  company: company,
  role: role,
);

class _FakeCancellationRepository extends CompanyCancellationRepository {
  _FakeCancellationRepository()
    : super(ApiClient(baseUrl: 'http://test.local'));

  int calls = 0;
  final List<String> passwords = [];
  Object? error;
  Completer<CancelOutcome>? hold;

  @override
  Future<CancelOutcome> cancel(String password) async {
    calls++;
    passwords.add(password);
    final failure = error;
    if (failure != null) throw failure;
    final pending = hold;
    if (pending != null) return pending.future;
    return CancelOutcome(cancelledAt: _cancelledAt, reactivateUntil: _until);
  }
}

class _FakeExportRepository extends ExportRepository {
  _FakeExportRepository() : super(ApiClient(baseUrl: 'http://test.local'));
}

class _Harness {
  _Harness(this.container, this.auth, this.authRepo, this.repo);

  final ProviderContainer container;
  final _TestAuthNotifier auth;
  final _RecordingAuthRepo authRepo;
  final _FakeCancellationRepository repo;
}

/// More screen at `/more` with the real routes it needs, wrapped in the same
/// banner host the app uses. Tall by default so every More row is built.
Future<_Harness> _pump(
  WidgetTester tester, {
  String role = 'OWNER',
  AuthCompany company = _open,
  Size size = const Size(360, 2400),
  double textScale = 1.0,
  String initialLocation = '/more',
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);

  final authRepo = _RecordingAuthRepo();
  final auth = _TestAuthNotifier(_session(company, role), authRepo);
  final repo = _FakeCancellationRepository();
  final router = GoRouter(
    initialLocation: initialLocation,
    routes: [
      GoRoute(path: '/more', builder: (context, state) => const MoreScreen()),
      GoRoute(
        path: '/cancel-account',
        builder: (context, state) => const CancelAccountScreen(),
      ),
    ],
  );
  addTearDown(router.dispose);

  await tester.pumpWidget(
    ProviderScope(
      // A fresh scope per call, so a second pump in one test never reuses
      // the first one's notifier.
      key: UniqueKey(),
      overrides: [
        authNotifierProvider.overrideWith((ref) => auth),
        companyCancellationRepositoryProvider.overrideWithValue(repo),
        exportRepositoryProvider.overrideWithValue(_FakeExportRepository()),
      ],
      child: MaterialApp.router(
        routerConfig: router,
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(
            context,
          ).copyWith(textScaler: TextScaler.linear(textScale)),
          child: ReadOnlyBannerHost(child: child!),
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
  final container = ProviderScope.containerOf(
    tester.element(find.byType(MaterialApp)),
  );
  return _Harness(container, auth, authRepo, repo);
}

/// Taps the More entry and waits for the screen to arrive. Safe with
/// pumpAndSettle: nothing is spinning yet.
Future<void> _openCancelScreen(WidgetTester tester) async {
  await tester.tap(find.text(_entry));
  await tester.pumpAndSettle();
  expect(find.byType(CancelAccountScreen), findsOneWidget);
}

/// Bounded pumps: the running state shows a spinner, so never pumpAndSettle.
Future<void> _flush(WidgetTester tester) async {
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 50));
}

Finder _cancelButton() => find.widgetWithText(AeraButton, _entry);
Finder _keepButton() => find.widgetWithText(AeraButton, 'Keep my account');

Future<void> _typeAndCancel(WidgetTester tester, String password) async {
  await tester.enterText(find.byType(TextFormField), password);
  await tester.tap(_cancelButton());
  await _flush(tester);
}

class _PostClient extends ApiClient {
  _PostClient(this.reply) : super(baseUrl: 'http://test.local');

  final dynamic reply;
  String? path;
  Object? body;

  @override
  Future<dynamic> post(
    String path, {
    dynamic body,
    Map<String, String>? headers,
    Map<String, String>? queryParameters,
    bool retryOnUnauthorized = true,
    Duration? timeout,
  }) async {
    this.path = path;
    this.body = body;
    return reply;
  }
}

void main() {
  group('More screen entry', () {
    testWidgets('OWNER of an open company sees Cancel account', (tester) async {
      await _pump(tester);

      expect(find.text(_entry), findsOneWidget);
      expect(find.text(_entrySubtitle), findsOneWidget);
      // Next to the export row, which is still there.
      expect(find.text('Export my data'), findsOneWidget);
    });

    for (final role in ['DISPATCHER', 'TECHNICIAN']) {
      testWidgets('$role sees nothing about cancelling', (tester) async {
        await _pump(tester, role: role);

        expect(find.text(_entry), findsNothing);
        expect(find.text(_entrySubtitle), findsNothing);
        // The rest of the screen still renders.
        expect(find.text('Company Settings'), findsOneWidget);
      });
    }

    testWidgets('hidden once the company is already cancelled', (tester) async {
      await _pump(tester, company: _cancelledCompany());

      expect(find.text(_entry), findsNothing);
      expect(find.text(_entrySubtitle), findsNothing);
      // The banner is what the owner sees instead.
      expect(find.text(_bannerTitle), findsOneWidget);
      expect(find.text('Export my data'), findsOneWidget);
    });
  });

  group('Cancel account screen', () {
    testWidgets('says plainly what stops, what stays, and links to export', (
      tester,
    ) async {
      await _pump(tester);
      await _openCancelScreen(tester);

      expect(find.text(_stopsHeading), findsOneWidget);
      expect(find.text(_staysHeading), findsOneWidget);
      expect(
        find.text('No new jobs and no edits. Your whole team can only look.'),
        findsOneWidget,
      );
      expect(find.text('Customer links stop working.'), findsOneWidget);
      expect(
        find.text('All your data is kept. Nothing is deleted.'),
        findsOneWidget,
      );
      expect(
        find.text('You can reopen the account yourself within 30 days.'),
        findsOneWidget,
      );
      expect(
        find.text(
          'After 30 days, email abdulmueez454@gmail.com and we can '
          'reopen it for you.',
        ),
        findsOneWidget,
      );
      expect(find.text(_exportReminder), findsOneWidget);
      expect(find.text(_exportLink), findsOneWidget);
      expect(find.byType(TextFormField), findsOneWidget);
      expect(_cancelButton(), findsOneWidget);
      expect(_keepButton(), findsOneWidget);
    });

    testWidgets('the export link goes back to More, where the export row is', (
      tester,
    ) async {
      await _pump(tester);
      await _openCancelScreen(tester);

      await tester.tap(find.text(_exportLink));
      await tester.pumpAndSettle();

      expect(find.byType(CancelAccountScreen), findsNothing);
      expect(find.byType(MoreScreen), findsOneWidget);
      expect(find.text('Export my data'), findsOneWidget);
    });

    testWidgets('a wrong password: one plain sentence, stays here, no sign-out', (
      tester,
    ) async {
      final harness = await _pump(tester);
      harness.repo.error = const ApiException(
        statusCode: 403,
        code: 'PASSWORD_INCORRECT',
        message: _rawServerText,
      );
      await _openCancelScreen(tester);

      await _typeAndCancel(tester, 'nope');

      expect(find.text(_passwordWrong), findsOneWidget);
      expect(find.textContaining('RAW SERVER'), findsNothing);
      expect(find.textContaining('PASSWORD_INCORRECT'), findsNothing);
      expect(find.textContaining('403'), findsNothing);
      // Still on the screen, still able to try again.
      expect(find.byType(CancelAccountScreen), findsOneWidget);
      expect(find.byType(CircularProgressIndicator), findsNothing);
      // Still signed in, and the company is untouched.
      final session = harness.auth.state.valueOrNull;
      expect(session, isNotNull);
      expect(session!.company.isCancelled, isFalse);
      expect(harness.authRepo.saved, isEmpty);

      // Trying again with the right password works.
      harness.repo.error = null;
      await tester.enterText(find.byType(TextFormField), 'right');
      await tester.tap(_cancelButton());
      await _flush(tester);
      await tester.pumpAndSettle();

      expect(harness.repo.passwords, ['nope', 'right']);
      expect(harness.auth.state.valueOrNull!.company.isCancelled, isTrue);
    });

    testWidgets('an empty password sends nothing and says what is missing', (
      tester,
    ) async {
      final harness = await _pump(tester);
      await _openCancelScreen(tester);

      await tester.tap(_cancelButton());
      await _flush(tester);

      expect(find.text(_passwordMissing), findsOneWidget);
      expect(harness.repo.calls, 0);
      expect(harness.auth.state.valueOrNull!.company.isCancelled, isFalse);
    });

    testWidgets('429, a changed account and a dropped connection each get a '
        'plain sentence', (tester) async {
      final harness = await _pump(tester);
      await _openCancelScreen(tester);

      final cases = <(Object, String)>[
        (
          const ApiException(
            statusCode: 429,
            code: 'RATE_LIMITED',
            message: _rawServerText,
          ),
          _rateLimited,
        ),
        (
          const ApiException(
            statusCode: 409,
            code: 'COMPANY_STATE_CHANGED',
            message: _rawServerText,
          ),
          _stateChanged,
        ),
        (const SocketException('Connection closed'), _failed),
        (TimeoutException('slow'), _failed),
        (
          const ApiException(
            statusCode: 500,
            code: 'INTERNAL_SERVER_ERROR',
            message: _rawServerText,
          ),
          _failed,
        ),
      ];
      for (final (error, sentence) in cases) {
        harness.repo.error = error;
        await _typeAndCancel(tester, 'secret');

        expect(find.text(sentence), findsOneWidget, reason: '$error');
        expect(find.textContaining('RAW SERVER'), findsNothing);
        expect(find.textContaining('RATE_LIMITED'), findsNothing);
        expect(find.textContaining('Socket'), findsNothing);
        expect(find.textContaining('Connection closed'), findsNothing);
        expect(find.byType(CancelAccountScreen), findsOneWidget);
      }
      expect(harness.auth.state.valueOrNull!.company.isCancelled, isFalse);
    });

    testWidgets('success flips the app to read-only without a restart', (
      tester,
    ) async {
      final harness = await _pump(tester);
      harness.repo.hold = Completer<CancelOutcome>();
      await _openCancelScreen(tester);

      await _typeAndCancel(tester, 'secret');

      // Running: a spinner, and the company is not cancelled yet.
      expect(find.byType(CircularProgressIndicator), findsOneWidget);
      expect(find.text(_bannerTitle), findsNothing);
      expect(harness.auth.state.valueOrNull!.company.isCancelled, isFalse);

      harness.repo.hold!.complete(
        CancelOutcome(cancelledAt: _cancelledAt, reactivateUntil: _until),
      );
      await _flush(tester);
      await tester.pumpAndSettle();

      expect(harness.repo.calls, 1);
      expect(harness.repo.passwords, ['secret']);
      final company = harness.auth.state.valueOrNull!.company;
      expect(company.isCancelled, isTrue);
      expect(company.cancelledAt, _cancelledAt);
      expect(company.reactivateUntil, _until);
      expect(harness.authRepo.saved.single.isCancelled, isTrue);
      // Same session, same app: still signed in as the owner.
      expect(harness.auth.state.valueOrNull!.role, 'OWNER');
      // The banner is up, the screen has gone back to More, and the entry is
      // gone because the account is cancelled.
      expect(find.text(_bannerTitle), findsOneWidget);
      expect(find.text('Reopen account'), findsOneWidget);
      expect(find.byType(CancelAccountScreen), findsNothing);
      expect(find.byType(MoreScreen), findsOneWidget);
      expect(find.text(_entry), findsNothing);
    });

    testWidgets('a double tap sends one request', (tester) async {
      final harness = await _pump(tester);
      harness.repo.hold = Completer<CancelOutcome>();
      await _openCancelScreen(tester);

      await tester.enterText(find.byType(TextFormField), 'secret');
      await tester.tap(_cancelButton());
      await tester.pump();
      // A second tap on the busy button, and a direct second call (a double
      // tap inside one frame never reaches the button's own check).
      await tester.tap(find.byType(AeraButton).first);
      await tester.pump();
      final container = ProviderScope.containerOf(
        tester.element(find.byType(CancelAccountScreen)),
      );
      await container.read(cancelControllerProvider.notifier).cancel('secret');

      expect(harness.repo.calls, 1);

      harness.repo.hold!.complete(
        CancelOutcome(cancelledAt: _cancelledAt, reactivateUntil: _until),
      );
      await _flush(tester);
      await tester.pumpAndSettle();

      expect(harness.repo.calls, 1);
      expect(harness.auth.state.valueOrNull!.company.isCancelled, isTrue);
    });

    testWidgets('an old failure is gone when the screen is opened again', (
      tester,
    ) async {
      final harness = await _pump(tester);
      harness.repo.error = const ApiException(
        statusCode: 403,
        code: 'PASSWORD_INCORRECT',
        message: _rawServerText,
      );
      await _openCancelScreen(tester);
      await _typeAndCancel(tester, 'nope');
      expect(find.text(_passwordWrong), findsOneWidget);

      await tester.tap(_keepButton());
      await tester.pumpAndSettle();
      await _openCancelScreen(tester);
      await tester.pump();

      expect(find.text(_passwordWrong), findsNothing);
    });

    for (final scale in [1.0, 2.0]) {
      testWidgets('fits a 360dp phone at text size $scale, with big targets', (
        tester,
      ) async {
        // Opened directly: this test is about this screen, not the More
        // screen's own layout.
        await _pump(
          tester,
          size: const Size(360, 640),
          textScale: scale,
          initialLocation: '/cancel-account',
        );
        expect(find.byType(CancelAccountScreen), findsOneWidget);

        // Top to bottom, so each scroll only ever goes down: every target is
        // reachable by scrolling, and no line of the screen overflows.
        for (final target in [
          find.byType(TextButton),
          _cancelButton(),
          _keepButton(),
        ]) {
          await tester.scrollUntilVisible(
            target,
            200,
            scrollable: find.byType(Scrollable).first,
          );
          await tester.pump();
          expect(
            tester.getSize(target).height,
            greaterThanOrEqualTo(48),
            reason: '$target',
          );
        }
        expect(tester.takeException(), isNull);
      });
    }
  });

  group('CompanyCancellationRepository.cancel', () {
    test('posts the password and reads the server dates', () async {
      final client = _PostClient({
        'cancelledAt': '2099-01-01T12:00:00.000Z',
        'reactivateUntil': '2099-01-31T12:00:00.000Z',
        'alreadyCancelled': false,
      });

      final outcome = await CompanyCancellationRepository(
        client,
      ).cancel('secret');

      expect(client.path, '/api/v1/companies/current/cancel');
      expect(client.body, {'password': 'secret'});
      expect(outcome.cancelledAt, _cancelledAt);
      expect(outcome.reactivateUntil, _until);
    });

    test('an unreadable reply still counts as cancelled, with the 30 day '
        'window', () async {
      final client = _PostClient('not a map');

      final outcome = await CompanyCancellationRepository(
        client,
      ).cancel('secret');

      expect(
        outcome.reactivateUntil.difference(outcome.cancelledAt),
        const Duration(days: 30),
      );
    });
  });
}
