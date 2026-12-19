import 'package:aera/core/network/api_response.dart';
import 'package:aera/features/onboarding/data/onboarding_repository.dart';
import 'package:aera/features/onboarding/onboarding_complete_screen.dart';
import 'package:aera/features/onboarding/team_setup_screen.dart';
import 'package:aera/features/settings/data/members_repository.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:google_fonts/google_fonts.dart';

const _alreadyDone = ApiException(
  statusCode: 409,
  code: 'ONBOARDING_ALREADY_COMPLETED',
  message: 'Onboarding has already been completed for this company',
);

class _FakeOnboardingRepository extends Fake implements OnboardingRepository {
  /// Thrown by every completeOnboarding call while set.
  Object? error;
  int completeCalls = 0;

  @override
  Future<Map<String, dynamic>> completeOnboarding({
    required Map<String, dynamic> business,
    required Map<String, dynamic> area,
    required Map<String, dynamic> services,
    String? logoObjectKey,
    String? logoMimeType,
    int? logoSizeBytes,
  }) async {
    completeCalls++;
    if (error != null) throw error!;
    return <String, dynamic>{};
  }
}

class _FakeMembersRepository extends Fake implements MembersRepository {
  /// Emails whose invite fails while they are in this set.
  final Set<String> failing = {};

  /// Every invite attempt, including failed ones.
  final List<String> attempts = [];

  @override
  Future<Member> inviteMember(InviteMemberInput input) async {
    attempts.add(input.email);
    if (failing.contains(input.email)) {
      throw const ApiException(
        statusCode: 500,
        code: 'INTERNAL',
        message: 'Something went wrong',
      );
    }
    return Member(
      id: 'member-${attempts.length}',
      role: input.role,
      status: 'INVITED',
      createdAt: DateTime(2026, 12, 19),
      user: MemberUser(
        id: 'user-${attempts.length}',
        email: input.email,
        firstName: input.firstName,
        lastName: input.lastName,
      ),
      invitationToken: 'CODE-${input.firstName.toUpperCase()}',
    );
  }
}

Future<void> _pumpFrames(WidgetTester tester, [int frames = 6]) async {
  for (var i = 0; i < frames; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

Future<GoRouter> _pumpFlow(
  WidgetTester tester,
  _FakeOnboardingRepository onboarding,
  _FakeMembersRepository members, {
  double textScale = 1.0,
  Size size = const Size(800, 1800),
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  final router = GoRouter(
    initialLocation: '/team',
    routes: [
      GoRoute(
        path: '/team',
        builder: (context, state) => const TeamSetupScreen(),
      ),
      GoRoute(
        path: '/onboarding/complete',
        builder: (context, state) => const OnboardingCompleteScreen(),
      ),
    ],
  );
  addTearDown(router.dispose);
  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        onboardingRepositoryProvider.overrideWithValue(onboarding),
        membersRepositoryProvider.overrideWithValue(members),
      ],
      child: MaterialApp.router(
        routerConfig: router,
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(
            context,
          ).copyWith(textScaler: TextScaler.linear(textScale)),
          child: child!,
        ),
      ),
    ),
  );
  await _pumpFrames(tester, 2);
  return router;
}

Future<void> _addMember(WidgetTester tester, String name, String email) async {
  await tester.ensureVisible(find.text('Add Team Member'));
  await tester.tap(find.text('Add Team Member'));
  await _pumpFrames(tester, 3);
  await tester.enterText(find.widgetWithText(TextField, 'Full Name'), name);
  await tester.enterText(find.widgetWithText(TextField, 'Email'), email);
  await tester.tap(find.widgetWithText(ElevatedButton, 'Add'));
  await _pumpFrames(tester, 3);
}

const _finishLabel = 'Finish Setup & Deploy Workspace';
const _skipLabel = 'Skip for now, I will invite crew later';

Future<void> _tap(WidgetTester tester, String label) async {
  final target = find.text(label);
  await tester.scrollUntilVisible(
    target,
    200,
    scrollable: find.byType(Scrollable).first,
  );
  await tester.tap(target);
  await _pumpFrames(tester, 8);
}

void main() {
  setUpAll(() {
    GoogleFonts.config.allowRuntimeFetching = false;
  });

  group('isOnboardingAlreadyCompleted', () {
    test('matches only the exact ONBOARDING_ALREADY_COMPLETED code', () {
      expect(isOnboardingAlreadyCompleted(_alreadyDone), isTrue);
    });

    test('any other 409 is not "already onboarded"', () {
      const otherConflict = ApiException(
        statusCode: 409,
        code: 'SLUG_TAKEN',
        message: 'That name is taken',
      );
      expect(isOnboardingAlreadyCompleted(otherConflict), isFalse);
    });

    test('other errors and near-miss codes are not matched', () {
      expect(
        isOnboardingAlreadyCompleted(
          const ApiException(
            statusCode: 409,
            code: 'onboarding_already_completed',
            message: 'wrong case',
          ),
        ),
        isFalse,
      );
      expect(
        isOnboardingAlreadyCompleted(
          const ApiException(
            statusCode: 503,
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'try later',
          ),
        ),
        isFalse,
      );
      expect(isOnboardingAlreadyCompleted(Exception('boom')), isFalse);
    });
  });

  testWidgets('already onboarded: Finish moves forward and still invites', (
    tester,
  ) async {
    final onboarding = _FakeOnboardingRepository()..error = _alreadyDone;
    final members = _FakeMembersRepository();
    await _pumpFlow(tester, onboarding, members);

    await _addMember(tester, 'Ana Reyes', 'ana@example.com');
    await _tap(tester, _finishLabel);

    expect(onboarding.completeCalls, 1);
    expect(members.attempts, ['ana@example.com']);
    expect(find.text("You're set up"), findsOneWidget);
    expect(find.text('CODE-ANA'), findsOneWidget);
  });

  testWidgets('already onboarded: Skip also moves forward', (tester) async {
    final onboarding = _FakeOnboardingRepository()..error = _alreadyDone;
    final members = _FakeMembersRepository();
    await _pumpFlow(tester, onboarding, members);

    await _tap(tester, _skipLabel);

    expect(find.text("You're set up"), findsOneWidget);
    expect(members.attempts, isEmpty);
  });

  testWidgets('a different 409 stays a failure: message shown, no invites', (
    tester,
  ) async {
    final onboarding = _FakeOnboardingRepository()
      ..error = const ApiException(
        statusCode: 409,
        code: 'SLUG_TAKEN',
        message: 'That company name is already in use',
      );
    final members = _FakeMembersRepository();
    await _pumpFlow(tester, onboarding, members);

    await _addMember(tester, 'Ana Reyes', 'ana@example.com');
    await _tap(tester, _finishLabel);

    expect(find.text('That company name is already in use'), findsOneWidget);
    expect(find.text("You're set up"), findsNothing);
    expect(members.attempts, isEmpty);
    // Still on the team step, so the owner can retry.
    expect(find.text(_finishLabel), findsOneWidget);
  });

  testWidgets('a server error stays a failure and is not shown as raw text', (
    tester,
  ) async {
    final onboarding = _FakeOnboardingRepository()
      ..error = const ApiException(
        statusCode: 503,
        code: 'UPSTREAM_UNAVAILABLE',
        message: 'Geocoding service temporarily unavailable.',
      );
    final members = _FakeMembersRepository();
    await _pumpFlow(tester, onboarding, members);

    await _tap(tester, _skipLabel);

    expect(
      find.text('Geocoding service temporarily unavailable.'),
      findsOneWidget,
    );
    expect(find.textContaining('ApiException('), findsNothing);
    expect(find.text("You're set up"), findsNothing);
  });

  testWidgets('retry after a partly-failed invite skips people already '
      'invited and keeps their codes', (tester) async {
    final onboarding = _FakeOnboardingRepository();
    final members = _FakeMembersRepository()..failing.add('bo@example.com');
    final router = await _pumpFlow(tester, onboarding, members);

    await _addMember(tester, 'Ana Reyes', 'ana@example.com');
    await _addMember(tester, 'Bo Lee', 'bo@example.com');
    await _tap(tester, _finishLabel);

    // First pass: onboarding saved, Ana invited, Bo's invite failed.
    expect(members.attempts, ['ana@example.com', 'bo@example.com']);
    expect(find.text("You're set up"), findsOneWidget);
    expect(find.text('CODE-ANA'), findsOneWidget);
    expect(find.text('CODE-BO'), findsNothing);

    // Owner goes back and tries again. The server now says it is already
    // onboarded, and Bo's invite works this time.
    router.pop();
    await _pumpFrames(tester, 6);
    onboarding.error = _alreadyDone;
    members.failing.clear();
    await _tap(tester, _finishLabel);

    expect(onboarding.completeCalls, 2);
    expect(
      members.attempts,
      ['ana@example.com', 'bo@example.com', 'bo@example.com'],
      reason: 'Ana was already invited and must not be invited twice',
    );
    expect(find.text("You're set up"), findsOneWidget);
    expect(find.text('CODE-ANA'), findsOneWidget);
    expect(find.text('CODE-BO'), findsOneWidget);
  });

  testWidgets('360dp wide at 2x text: error message does not overflow', (
    tester,
  ) async {
    final onboarding = _FakeOnboardingRepository()
      ..error = const ApiException(
        statusCode: 409,
        code: 'SLUG_TAKEN',
        message:
            'That company name is already in use by another business. '
            'Please go back and choose a different name for your company.',
      );
    final members = _FakeMembersRepository();
    await _pumpFlow(
      tester,
      onboarding,
      members,
      textScale: 2.0,
      size: const Size(360, 740),
    );

    await _tap(tester, _skipLabel);

    expect(
      find.textContaining('already in use by another business'),
      findsOneWidget,
    );
    expect(tester.takeException(), isNull);
  });
}
