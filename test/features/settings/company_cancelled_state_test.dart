import 'dart:async';

import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/network/api_response.dart';
import 'package:aera/core/widgets/aera_button.dart';
import 'package:aera/features/auth/data/auth_repository.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/settings/providers/company_cancellation_provider.dart';
import 'package:aera/features/settings/widgets/read_only_banner.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:intl/intl.dart';

const String _title = 'This account is cancelled';
const String _body =
    'You can look at everything and export your data. Changes are turned off.';
const String _reopenButton = 'Reopen account';
const String _windowEndedSentence =
    'The 30 days to reopen this account on your own have passed. '
    'Email abdulmueez454@gmail.com and we will reopen it. '
    'Your data is kept. You can also find this under More, then Support.';
const String _reopenFailedSentence =
    "We couldn't reopen your account. Check your connection, then try again.";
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

AuthCompany _cancelled() => AuthCompany(
  id: 'company-1',
  name: 'Test HVAC Co',
  slug: 'test-hvac-co',
  cancelledAt: _cancelledAt,
  reactivateUntil: _until,
);

String _untilSentence() =>
    'You can reopen it yourself until '
    '${DateFormat('d MMM yyyy').format(_until.toLocal())}.';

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

/// The real [AuthNotifier] logic, started signed in (or signed out) without
/// touching secure storage or the network.
class _TestAuthNotifier extends AuthNotifier {
  _TestAuthNotifier(AuthSession? session, AuthRepository repo)
    : super(repo, _FakeRef()) {
    state = AsyncValue.data(session);
  }

  @override
  Future<void> restoreSession() async {}
}

AuthSession _session(AuthCompany company, {String role = 'OWNER'}) =>
    AuthSession(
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
  Object? error;
  Completer<void>? hold;

  @override
  Future<void> reactivate() async {
    calls++;
    final failure = error;
    if (failure != null) throw failure;
    final pending = hold;
    if (pending != null) return pending.future;
  }
}

/// A child with its own state, to prove the banner flipping never rebuilds
/// the screens below it from scratch.
class _Probe extends StatefulWidget {
  const _Probe();

  static int created = 0;

  @override
  State<_Probe> createState() => _ProbeState();
}

class _ProbeState extends State<_Probe> {
  @override
  void initState() {
    super.initState();
    _Probe.created++;
  }

  @override
  Widget build(BuildContext context) => const Text('Home body');
}

class _Harness {
  _Harness(this.container, this.auth, this.authRepo, this.cancellationRepo);

  final ProviderContainer container;
  final _TestAuthNotifier auth;
  final _RecordingAuthRepo authRepo;
  final _FakeCancellationRepository cancellationRepo;
}

Future<_Harness> _pump(
  WidgetTester tester, {
  required AuthCompany company,
  String role = 'OWNER',
  Size size = const Size(360, 640),
  double textScale = 1.0,
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);

  final authRepo = _RecordingAuthRepo();
  final auth = _TestAuthNotifier(_session(company, role: role), authRepo);
  final cancellationRepo = _FakeCancellationRepository();

  await tester.pumpWidget(
    ProviderScope(
      // A fresh scope per call, so a second pump in one test never reuses
      // the first one's notifier.
      key: UniqueKey(),
      overrides: [
        authNotifierProvider.overrideWith((ref) => auth),
        companyCancellationRepositoryProvider.overrideWithValue(
          cancellationRepo,
        ),
      ],
      child: MaterialApp(
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(
            context,
          ).copyWith(textScaler: TextScaler.linear(textScale)),
          child: ReadOnlyBannerHost(child: child!),
        ),
        home: const Scaffold(body: Center(child: _Probe())),
      ),
    ),
  );
  final container = ProviderScope.containerOf(
    tester.element(find.byType(ReadOnlyBannerHost)),
  );
  return _Harness(container, auth, authRepo, cancellationRepo);
}

/// Bounded pumps: the running state shows a spinner, so never pumpAndSettle.
Future<void> _flush(WidgetTester tester) async {
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 50));
}

void main() {
  group('AuthCompany cancelled state', () {
    test('reads cancelledAt and reactivateUntil as instants', () {
      final company = AuthCompany.fromJson({
        'id': 'c1',
        'name': 'A',
        'slug': 'a',
        'onboardingComplete': true,
        'cancelledAt': '2099-01-01T12:00:00.000Z',
        'reactivateUntil': '2099-01-31T12:00:00.000Z',
      });

      expect(company.isCancelled, isTrue);
      expect(company.cancelledAt, _cancelledAt);
      expect(company.reactivateUntil, _until);
    });

    test('missing, null or unreadable dates mean an open company', () {
      for (final extra in <Map<String, dynamic>>[
        {},
        {'cancelledAt': null, 'reactivateUntil': null},
        {'cancelledAt': 'not a date'},
        {'cancelledAt': 5},
      ]) {
        final company = AuthCompany.fromJson({
          'id': 'c1',
          'name': 'A',
          'slug': 'a',
          ...extra,
        });
        expect(company.isCancelled, isFalse, reason: '$extra');
        expect(company.reactivateUntil, isNull, reason: '$extra');
      }
    });

    test('an open company saves no cancelled keys; a cancelled one keeps '
        'its dates', () {
      expect(_open.toJson().containsKey('cancelledAt'), isFalse);
      expect(_open.toJson().containsKey('reactivateUntil'), isFalse);

      final again = AuthCompany.fromJson(_cancelled().toJson());
      expect(again.cancelledAt, _cancelledAt);
      expect(again.reactivateUntil, _until);
    });
  });

  group('AuthNotifier.applyCompanyLifecycle', () {
    test('cancelling then reopening flips the state and saves it', () async {
      final repo = _RecordingAuthRepo();
      final auth = _TestAuthNotifier(_session(_open), repo);

      await auth.applyCompanyLifecycle(
        cancelledAt: _cancelledAt,
        reactivateUntil: _until,
      );
      expect(auth.state.valueOrNull!.company.isCancelled, isTrue);
      expect(auth.state.valueOrNull!.company.reactivateUntil, _until);
      expect(repo.saved.single.isCancelled, isTrue);

      await auth.applyCompanyLifecycle();
      expect(auth.state.valueOrNull!.company.isCancelled, isFalse);
      expect(auth.state.valueOrNull!.company.reactivateUntil, isNull);
      expect(repo.saved.last.isCancelled, isFalse);
      // Everything else about the session is untouched.
      expect(auth.state.valueOrNull!.accessToken, 'access');
      expect(auth.state.valueOrNull!.role, 'OWNER');
    });

    test('signed out: nothing changes and nothing is saved', () async {
      final repo = _RecordingAuthRepo();
      final auth = _TestAuthNotifier(null, repo);

      await auth.applyCompanyLifecycle(
        cancelledAt: _cancelledAt,
        reactivateUntil: _until,
      );

      expect(auth.state.valueOrNull, isNull);
      expect(repo.saved, isEmpty);
    });
  });

  group('ReadOnlyBanner', () {
    testWidgets('an open company shows no banner, for every role', (
      tester,
    ) async {
      for (final role in ['OWNER', 'DISPATCHER', 'TECHNICIAN']) {
        await _pump(tester, company: _open, role: role);

        expect(find.text(_title), findsNothing, reason: role);
        expect(find.text(_reopenButton), findsNothing, reason: role);
        expect(find.text('Home body'), findsOneWidget, reason: role);
      }
    });

    testWidgets('dispatcher and technician see what changed, nothing to '
        'reopen with', (tester) async {
      for (final role in ['DISPATCHER', 'TECHNICIAN']) {
        await _pump(tester, company: _cancelled(), role: role);

        expect(find.text(_title), findsOneWidget, reason: role);
        expect(find.text(_body), findsOneWidget, reason: role);
        expect(find.text(_reopenButton), findsNothing, reason: role);
        expect(find.text(_untilSentence()), findsNothing, reason: role);
      }
    });

    testWidgets('the owner sees the reopen deadline and a 48dp button', (
      tester,
    ) async {
      await _pump(tester, company: _cancelled());

      expect(find.text(_title), findsOneWidget);
      expect(find.text(_body), findsOneWidget);
      expect(find.text(_untilSentence()), findsOneWidget);
      expect(find.text(_reopenButton), findsOneWidget);
      expect(
        tester.getSize(find.byType(AeraButton)).height,
        greaterThanOrEqualTo(48),
      );
    });

    testWidgets('360dp wide, large text and a failed reopen: no overflow', (
      tester,
    ) async {
      final harness = await _pump(
        tester,
        company: _cancelled(),
        textScale: 1.6,
      );
      harness.cancellationRepo.error = const ApiException(
        statusCode: 403,
        code: 'REACTIVATION_WINDOW_ENDED',
        message: _rawServerText,
      );

      // At this text size the button may sit below the banner's own scroll
      // area, so bring it into view first.
      await tester.ensureVisible(find.text(_reopenButton));
      await tester.pump();
      await tester.tap(find.text(_reopenButton));
      await _flush(tester);

      expect(find.text(_windowEndedSentence), findsWidgets);
      expect(tester.takeException(), isNull);
      // The screen below is still on screen.
      expect(find.text('Home body'), findsOneWidget);
    });

    testWidgets('flipping the state never rebuilds the screen below', (
      tester,
    ) async {
      _Probe.created = 0;
      final harness = await _pump(tester, company: _open);
      expect(_Probe.created, 1);

      await harness.auth.applyCompanyLifecycle(
        cancelledAt: _cancelledAt,
        reactivateUntil: _until,
      );
      await _flush(tester);
      expect(find.text(_title), findsOneWidget);

      await harness.auth.applyCompanyLifecycle();
      await _flush(tester);
      expect(find.text(_title), findsNothing);
      expect(_Probe.created, 1);
    });
  });

  group('Reopen account', () {
    testWidgets('success clears the banner and the cancelled state', (
      tester,
    ) async {
      final harness = await _pump(tester, company: _cancelled());

      await tester.tap(find.text(_reopenButton));
      await _flush(tester);

      expect(harness.cancellationRepo.calls, 1);
      expect(find.text(_title), findsNothing);
      expect(find.text(_reopenButton), findsNothing);
      expect(harness.container.read(companyCancelledProvider), isFalse);
      expect(harness.container.read(companyReactivateUntilProvider), isNull);
      expect(harness.authRepo.saved.last.isCancelled, isFalse);
    });

    testWidgets('window ended: a plain support sentence, banner stays', (
      tester,
    ) async {
      final harness = await _pump(tester, company: _cancelled());
      harness.cancellationRepo.error = const ApiException(
        statusCode: 403,
        code: 'REACTIVATION_WINDOW_ENDED',
        message: _rawServerText,
      );

      await tester.tap(find.text(_reopenButton));
      await _flush(tester);

      expect(find.text(_windowEndedSentence), findsOneWidget);
      // It points somewhere real: the support address, and where to find it.
      expect(
        find.textContaining('abdulmueez454@gmail.com'),
        findsOneWidget,
      );
      expect(find.textContaining('then Support'), findsOneWidget);
      expect(find.textContaining('Contact Aera support'), findsNothing);
      expect(find.textContaining('REACTIVATION_WINDOW_ENDED'), findsNothing);
      expect(find.textContaining('RAW SERVER TEXT'), findsNothing);
      expect(find.text(_title), findsOneWidget);
      expect(harness.container.read(companyCancelledProvider), isTrue);
      expect(harness.authRepo.saved, isEmpty);
    });

    testWidgets('any other failure shows one plain sentence and can be '
        'retried', (tester) async {
      final harness = await _pump(tester, company: _cancelled());
      harness.cancellationRepo.error = const ApiException(
        statusCode: 500,
        code: 'INTERNAL_ERROR',
        message: _rawServerText,
      );

      await tester.tap(find.text(_reopenButton));
      await _flush(tester);

      expect(find.text(_reopenFailedSentence), findsOneWidget);
      expect(find.textContaining('INTERNAL_ERROR'), findsNothing);
      expect(find.textContaining('RAW SERVER TEXT'), findsNothing);

      harness.cancellationRepo.error = null;
      await tester.tap(find.text(_reopenButton));
      await _flush(tester);

      expect(harness.cancellationRepo.calls, 2);
      expect(find.text(_title), findsNothing);
    });

    testWidgets('a double tap sends one request', (tester) async {
      final harness = await _pump(tester, company: _cancelled());
      harness.cancellationRepo.hold = Completer<void>();

      await tester.tap(find.text(_reopenButton));
      await tester.pump();
      expect(find.byType(CircularProgressIndicator), findsOneWidget);

      // Another tap on the busy button, and a direct second call (two taps
      // inside one frame never reach the widget's own check).
      await tester.tap(find.byType(AeraButton));
      await tester.pump();
      await harness.container.read(reopenControllerProvider.notifier).reopen();

      expect(harness.cancellationRepo.calls, 1);

      harness.cancellationRepo.hold!.complete();
      await _flush(tester);

      expect(harness.cancellationRepo.calls, 1);
      expect(find.text(_title), findsNothing);
    });
  });
}
