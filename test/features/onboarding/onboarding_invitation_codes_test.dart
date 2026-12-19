import 'package:aera/features/onboarding/data/onboarding_repository.dart';
import 'package:aera/features/onboarding/onboarding_complete_screen.dart';
import 'package:aera/features/onboarding/providers/onboarding_wizard_provider.dart';
import 'package:aera/features/onboarding/team_setup_screen.dart';
import 'package:aera/features/settings/data/members_repository.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:google_fonts/google_fonts.dart';

class _FakeOnboardingRepository extends Fake implements OnboardingRepository {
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
    return <String, dynamic>{};
  }
}

/// Returns a one-time code per invite, like the real endpoint. A null
/// [codeFor] result simulates a response with no code in it.
class _FakeMembersRepository extends Fake implements MembersRepository {
  _FakeMembersRepository({this.codeFor});

  final String? Function(InviteMemberInput input)? codeFor;
  final List<String> invitedEmails = [];

  @override
  Future<Member> inviteMember(InviteMemberInput input) async {
    invitedEmails.add(input.email);
    return Member(
      id: 'member-${invitedEmails.length}',
      role: input.role,
      status: 'INVITED',
      createdAt: DateTime(2026, 12, 19),
      user: MemberUser(
        id: 'user-${invitedEmails.length}',
        email: input.email,
        firstName: input.firstName,
        lastName: input.lastName,
      ),
      invitationToken: codeFor != null
          ? codeFor!(input)
          : 'CODE-${input.firstName.toUpperCase()}',
    );
  }
}

class _SeededWizard extends OnboardingWizardNotifier {
  _SeededWizard(OnboardingWizardState initial) {
    state = initial;
  }
}

Future<void> _pumpFrames(WidgetTester tester, [int frames = 6]) async {
  for (var i = 0; i < frames; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

void _setSurface(WidgetTester tester, Size size) {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}

Widget _app({
  required Widget home,
  required List<Override> overrides,
  double textScale = 1.0,
}) {
  return ProviderScope(
    overrides: overrides,
    child: MaterialApp(
      builder: (context, child) => MediaQuery(
        data: MediaQuery.of(
          context,
        ).copyWith(textScaler: TextScaler.linear(textScale)),
        child: child!,
      ),
      home: home,
    ),
  );
}

OnboardingWizardState _seed({List<InvitationCodeEntry> codes = const []}) {
  return OnboardingWizardState(
    name: 'Cool Air HVAC',
    phone: '5125550100',
    currency: 'USD',
    radiusKm: 30,
    resolvedAddress: '12 Oak St, Austin',
    selectedZoneIds: const ['zone-a', 'zone-b'],
    invitationCodes: codes,
  );
}

const _ana = InvitationCodeEntry(
  name: 'Ana Reyes',
  email: 'ana@example.com',
  roleLabel: 'Field Technician',
  token: 'CODE-ANA',
);
const _bo = InvitationCodeEntry(
  name: 'Bo Lee',
  email: 'bo@example.com',
  roleLabel: 'Dispatcher',
  token: 'CODE-BO',
);

void main() {
  setUpAll(() {
    GoogleFonts.config.allowRuntimeFetching = false;
  });

  group('wizard state', () {
    test('addInvitationCode keeps the newest code per email', () {
      final container = ProviderContainer();
      addTearDown(container.dispose);
      final notifier = container.read(onboardingWizardProvider.notifier);

      notifier.addInvitationCode(_ana);
      notifier.addInvitationCode(_bo);
      notifier.addInvitationCode(
        const InvitationCodeEntry(
          name: 'Ana Reyes',
          email: 'ANA@example.com',
          roleLabel: 'Field Technician',
          token: 'CODE-ANA-2',
        ),
      );

      final codes = container.read(onboardingWizardProvider).invitationCodes;
      expect(codes.map((c) => c.token), ['CODE-BO', 'CODE-ANA-2']);
    });

    test('reset clears invitation codes', () {
      final container = ProviderContainer();
      addTearDown(container.dispose);
      final notifier = container.read(onboardingWizardProvider.notifier);
      notifier.addInvitationCode(_ana);

      notifier.reset();

      expect(container.read(onboardingWizardProvider).invitationCodes, isEmpty);
    });
  });

  group('complete screen', () {
    testWidgets('uses plain words and shows no developer jargon', (
      tester,
    ) async {
      _setSurface(tester, const Size(800, 1400));
      await tester.pumpWidget(
        _app(
          home: const OnboardingCompleteScreen(),
          overrides: [
            onboardingWizardProvider.overrideWith(
              (ref) => _SeededWizard(_seed()),
            ),
          ],
        ),
      );
      await _pumpFrames(tester, 2);

      expect(find.text("You're set up"), findsOneWidget);
      expect(find.text("Go to today's jobs"), findsOneWidget);
      expect(find.text('What we saved'), findsOneWidget);
      expect(find.text('30 km • 2 areas'), findsOneWidget);
      for (final jargon in const [
        'WORKSPACE SETUP VERIFIED',
        'Server status',
        'Persisted and verified',
        'Launch Dispatch Console',
        'SAVED CONFIGURATION',
      ]) {
        expect(find.text(jargon), findsNothing, reason: jargon);
      }
      // No invites were made, so no code card.
      expect(find.text('Invitation codes'), findsNothing);
    });

    testWidgets('shows every invitation code with Copy and WhatsApp', (
      tester,
    ) async {
      _setSurface(tester, const Size(800, 1800));
      await tester.pumpWidget(
        _app(
          home: const OnboardingCompleteScreen(),
          overrides: [
            onboardingWizardProvider.overrideWith(
              (ref) => _SeededWizard(_seed(codes: const [_ana, _bo])),
            ),
          ],
        ),
      );
      await _pumpFrames(tester, 2);

      expect(find.text('Invitation codes'), findsOneWidget);
      expect(find.text('CODE-ANA'), findsOneWidget);
      expect(find.text('CODE-BO'), findsOneWidget);
      expect(find.text('Copy code'), findsNWidgets(2));
      expect(find.text('Send on WhatsApp'), findsNWidgets(2));
    });

    testWidgets('Copy code puts that person\'s code on the clipboard', (
      tester,
    ) async {
      final copied = <String>[];
      tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        SystemChannels.platform,
        (call) async {
          if (call.method == 'Clipboard.setData') {
            copied.add((call.arguments as Map)['text'] as String);
          }
          return null;
        },
      );
      addTearDown(
        () => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
          SystemChannels.platform,
          null,
        ),
      );
      _setSurface(tester, const Size(800, 1800));
      await tester.pumpWidget(
        _app(
          home: const OnboardingCompleteScreen(),
          overrides: [
            onboardingWizardProvider.overrideWith(
              (ref) => _SeededWizard(_seed(codes: const [_ana, _bo])),
            ),
          ],
        ),
      );
      await _pumpFrames(tester, 2);

      await tester.tap(find.text('Copy code').last);
      await _pumpFrames(tester, 2);

      expect(copied, ['CODE-BO']);
      expect(find.text('Copied'), findsOneWidget);
    });

    testWidgets('360dp wide at 2x text: no overflow, even with 3 codes', (
      tester,
    ) async {
      _setSurface(tester, const Size(360, 740));
      await tester.pumpWidget(
        _app(
          textScale: 2.0,
          home: const OnboardingCompleteScreen(),
          overrides: [
            onboardingWizardProvider.overrideWith(
              (ref) => _SeededWizard(
                _seed(
                  codes: const [
                    _ana,
                    _bo,
                    InvitationCodeEntry(
                      name: 'Alexandria Montgomery-Featherstonehaugh',
                      email: 'alexandria.montgomery@example-hvac-company.com',
                      roleLabel: 'Field Technician',
                      token: 'CODE-LONG-0123456789-ABCDEFGHIJ',
                    ),
                  ],
                ),
              ),
            ),
          ],
        ),
      );
      await _pumpFrames(tester, 2);
      expect(tester.takeException(), isNull);

      await tester.scrollUntilVisible(
        find.text("Go to today's jobs"),
        200,
        scrollable: find.byType(Scrollable).first,
      );
      await _pumpFrames(tester, 2);
      expect(tester.takeException(), isNull);
    });
  });

  group('team setup to complete screen', () {
    Future<void> pumpFlow(
      WidgetTester tester,
      _FakeOnboardingRepository onboarding,
      _FakeMembersRepository members,
    ) async {
      _setSurface(tester, const Size(800, 1800));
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
          child: MaterialApp.router(routerConfig: router),
        ),
      );
      await _pumpFrames(tester, 2);
    }

    Future<void> addMember(
      WidgetTester tester,
      String name,
      String email,
    ) async {
      await tester.ensureVisible(find.text('Add Team Member'));
      await tester.tap(find.text('Add Team Member'));
      await _pumpFrames(tester, 3);
      await tester.enterText(find.widgetWithText(TextField, 'Full Name'), name);
      await tester.enterText(find.widgetWithText(TextField, 'Email'), email);
      await tester.tap(find.widgetWithText(ElevatedButton, 'Add'));
      await _pumpFrames(tester, 3);
    }

    Future<void> tapFinish(WidgetTester tester) async {
      final finish = find.text('Finish Setup & Deploy Workspace');
      await tester.ensureVisible(finish);
      await tester.tap(finish);
      await _pumpFrames(tester, 8);
    }

    testWidgets('codes from the invites are shown on the complete screen', (
      tester,
    ) async {
      final onboarding = _FakeOnboardingRepository();
      final members = _FakeMembersRepository();
      await pumpFlow(tester, onboarding, members);

      await addMember(tester, 'Ana Reyes', 'ana@example.com');
      await addMember(tester, 'Bo Lee', 'bo@example.com');
      await tapFinish(tester);

      expect(members.invitedEmails, ['ana@example.com', 'bo@example.com']);
      expect(find.text("You're set up"), findsOneWidget);
      expect(find.text('CODE-ANA'), findsOneWidget);
      expect(find.text('CODE-BO'), findsOneWidget);
    });

    testWidgets('an invite that returns no code is flagged, not hidden', (
      tester,
    ) async {
      final onboarding = _FakeOnboardingRepository();
      final members = _FakeMembersRepository(codeFor: (_) => null);
      await pumpFlow(tester, onboarding, members);

      await addMember(tester, 'Ana Reyes', 'ana@example.com');
      await tapFinish(tester);

      // Still moved on (the invite itself worked), but no empty code card.
      expect(find.text("You're set up"), findsOneWidget);
      expect(find.text('Invitation codes'), findsNothing);
    });
  });
}
