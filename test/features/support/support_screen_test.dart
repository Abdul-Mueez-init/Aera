import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/router/route_guard.dart';
import 'package:aera/core/widgets/aera_button.dart';
import 'package:aera/features/accounting/providers/accounting_provider.dart';
import 'package:aera/features/auth/data/auth_repository.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/more/more_screen.dart';
import 'package:aera/features/settings/data/export_repository.dart';
import 'package:aera/features/settings/profile_settings_screen.dart';
import 'package:aera/features/support/support_copy.dart';
import 'package:aera/features/support/support_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';

const _email = 'abdulmueez454@gmail.com';

const _promise =
    'Email us at abdulmueez454@gmail.com. We reply within 4 working hours, '
    "Monday to Friday. If it's urgent, put URGENT in the subject and we "
    'reply to you first.';

const _user = AuthUser(
  id: 'u1',
  email: 'o@test.com',
  firstName: 'Marcus',
  lastName: 'Aurelius',
);
const _open = AuthCompany(id: 'c1', name: 'Apex', slug: 'apex');
final _cancelled = AuthCompany(
  id: 'c1',
  name: 'Apex',
  slug: 'apex',
  cancelledAt: DateTime.utc(2026, 12, 1),
  reactivateUntil: DateTime.utc(2026, 12, 31),
);

class _FakeExportRepository extends ExportRepository {
  _FakeExportRepository() : super(ApiClient(baseUrl: 'http://test.local'));
}

/// What the screen did with the outside world.
class _World {
  final opened = <Uri>[];
  final copied = <String>[];

  /// What the email-app launcher answers, or throws.
  bool openResult = true;
  bool openThrows = false;

  /// Make the clipboard fail.
  bool clipboardThrows = false;

  Future<bool> open(Uri uri) async {
    opened.add(uri);
    if (openThrows) throw Exception('no handler');
    return openResult;
  }
}

/// Replaces the platform clipboard so a copy can be seen (and can fail).
void _mockClipboard(WidgetTester tester, _World world) {
  tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
    SystemChannels.platform,
    (call) async {
      if (call.method == 'Clipboard.setData') {
        if (world.clipboardThrows) {
          throw PlatformException(code: 'unavailable');
        }
        world.copied.add((call.arguments as Map)['text'] as String);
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
}

void _size(WidgetTester tester, Size size) {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}

/// Bounded pumps (no pumpAndSettle): lets taps, futures and route
/// transitions finish.
Future<void> _flush(WidgetTester tester) async {
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 100));
  await tester.pump(const Duration(milliseconds: 400));
}

Future<void> _pump(
  WidgetTester tester,
  Widget home, {
  required _World world,
  String role = 'OWNER',
  AuthCompany company = _open,
  Size size = const Size(360, 2400),
  double textScale = 1.0,
  List<GoRoute> extraRoutes = const [],
}) async {
  _size(tester, size);
  _mockClipboard(tester, world);

  final router = GoRouter(
    initialLocation: '/home',
    routes: [
      GoRoute(path: '/home', builder: (context, state) => home),
      GoRoute(
        path: '/support',
        builder: (context, state) => const SupportScreen(),
      ),
      ...extraRoutes,
    ],
  );
  addTearDown(router.dispose);

  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        currentRoleProvider.overrideWithValue(role),
        currentUserProvider.overrideWithValue(_user),
        currentCompanyProvider.overrideWithValue(company),
        externalUrlOpenerProvider.overrideWithValue(world.open),
        exportRepositoryProvider.overrideWithValue(_FakeExportRepository()),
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
  await _flush(tester);
}

Future<void> _pumpScreen(
  WidgetTester tester,
  _World world, {
  Size size = const Size(360, 2400),
  double textScale = 1.0,
}) => _pump(
  tester,
  const SupportScreen(),
  world: world,
  size: size,
  textScale: textScale,
);

Future<void> _tap(WidgetTester tester, Finder finder) async {
  await tester.tap(finder);
  await _flush(tester);
}

void main() {
  group('the promise wording', () {
    test('is exactly the agreed sentence, with one email constant', () {
      expect(SupportCopy.email, _email);
      expect(SupportCopy.promise, _promise);
    });

    test('never mentions chat, phone, WhatsApp, weekends or 24/7', () {
      final everyString = [
        SupportCopy.screenTitle,
        SupportCopy.tileSubtitle,
        SupportCopy.heading,
        SupportCopy.promise,
        SupportCopy.emailButton,
        SupportCopy.copyButton,
        SupportCopy.copied,
        SupportCopy.noEmailApp,
        SupportCopy.copyFailed,
        SupportCopy.whereToFind,
      ];
      final banned = RegExp(
        r'chat|phone|whatsapp|weekend|saturday|sunday|24/7|24x7',
        caseSensitive: false,
      );
      for (final text in everyString) {
        expect(banned.hasMatch(text), isFalse, reason: text);
      }
    });
  });

  group('Support screen', () {
    testWidgets('shows the email address and the promise', (tester) async {
      await _pumpScreen(tester, _World());

      expect(find.text('Support'), findsOneWidget);
      expect(find.text(_promise), findsOneWidget);
      expect(find.text(_email), findsOneWidget);
    });

    testWidgets('tapping the address opens a mailto link', (tester) async {
      final world = _World();
      await _pumpScreen(tester, world);

      await _tap(tester, find.text(_email));

      expect(world.opened.map((u) => u.toString()), ['mailto:$_email']);
      expect(world.copied, isEmpty);
    });

    testWidgets('the Email us button opens the same mailto link', (
      tester,
    ) async {
      final world = _World();
      await _pumpScreen(tester, world);

      await _tap(tester, find.text(SupportCopy.emailButton));

      expect(world.opened.map((u) => u.toString()), ['mailto:$_email']);
      expect(find.text(SupportCopy.noEmailApp), findsNothing);
    });

    testWidgets('no email app: the address is copied and we say so', (
      tester,
    ) async {
      final world = _World()..openResult = false;
      await _pumpScreen(tester, world);

      await _tap(tester, find.text(SupportCopy.emailButton));

      expect(world.copied, [_email]);
      expect(find.text(SupportCopy.noEmailApp), findsOneWidget);
    });

    testWidgets('a launcher that throws also falls back to copying', (
      tester,
    ) async {
      final world = _World()..openThrows = true;
      await _pumpScreen(tester, world);

      await _tap(tester, find.text(_email));

      expect(world.copied, [_email]);
      expect(find.text(SupportCopy.noEmailApp), findsOneWidget);
    });

    testWidgets('Copy email address copies it and confirms in plain words', (
      tester,
    ) async {
      final world = _World();
      await _pumpScreen(tester, world);

      await _tap(tester, find.text(SupportCopy.copyButton));

      expect(world.copied, [_email]);
      expect(world.opened, isEmpty);
      expect(find.text(SupportCopy.copied), findsOneWidget);
    });

    testWidgets('a failed copy never claims success', (tester) async {
      final world = _World()
        ..openResult = false
        ..clipboardThrows = true;
      await _pumpScreen(tester, world);

      await _tap(tester, find.text(SupportCopy.copyButton));

      expect(world.copied, isEmpty);
      expect(find.text(SupportCopy.copyFailed), findsOneWidget);
      expect(find.text(SupportCopy.copied), findsNothing);
    });

    testWidgets('every target is at least 48dp tall', (tester) async {
      await _pumpScreen(tester, _World());

      final row = find
          .ancestor(of: find.text(_email), matching: find.byType(InkWell))
          .first;
      expect(tester.getSize(row).height, greaterThanOrEqualTo(48));
      for (final button in tester.widgetList<AeraButton>(
        find.byType(AeraButton),
      )) {
        final size = tester.getSize(find.byWidget(button));
        expect(size.height, greaterThanOrEqualTo(48));
      }
    });

    testWidgets('360dp wide at 2x text: no overflow, buttons reachable', (
      tester,
    ) async {
      final world = _World();
      await _pumpScreen(
        tester,
        world,
        size: const Size(360, 640),
        textScale: 2.0,
      );
      expect(tester.takeException(), isNull);

      await tester.scrollUntilVisible(
        find.text(SupportCopy.copyButton),
        200,
        scrollable: find.byType(Scrollable).first,
      );
      expect(tester.takeException(), isNull);

      await _tap(tester, find.text(SupportCopy.copyButton));
      expect(world.copied, [_email]);
      expect(tester.takeException(), isNull);
    });
  });

  group('the Support entry', () {
    for (final role in ['OWNER', 'DISPATCHER']) {
      testWidgets('$role sees Support in More and it opens the screen', (
        tester,
      ) async {
        await _pump(
          tester,
          const MoreScreen(),
          world: _World(),
          role: role,
        );

        expect(find.text('Support'), findsOneWidget);
        expect(find.text(SupportCopy.tileSubtitle), findsOneWidget);

        await _tap(tester, find.text('Support'));

        expect(find.byType(SupportScreen), findsOneWidget);
        expect(find.text(_promise), findsOneWidget);
      });
    }

    testWidgets('a cancelled owner still has Support, though not Cancel', (
      tester,
    ) async {
      await _pump(
        tester,
        const MoreScreen(),
        world: _World(),
        company: _cancelled,
      );

      expect(find.text('Support'), findsOneWidget);
      expect(find.text('Cancel account'), findsNothing);

      await _tap(tester, find.text('Support'));

      expect(find.byType(SupportScreen), findsOneWidget);
      expect(find.text(_email), findsOneWidget);
    });

    testWidgets('a cancelled dispatcher still has Support', (tester) async {
      await _pump(
        tester,
        const MoreScreen(),
        world: _World(),
        role: 'DISPATCHER',
        company: _cancelled,
      );

      expect(find.text('Support'), findsOneWidget);
    });

    testWidgets('a technician (no More tab) finds it in Profile', (
      tester,
    ) async {
      await _pump(
        tester,
        const ProfileSettingsScreen(),
        world: _World(),
        role: 'TECHNICIAN',
      );

      expect(find.text('Support'), findsOneWidget);

      await _tap(tester, find.text('Support'));

      expect(find.byType(SupportScreen), findsOneWidget);
    });

    testWidgets('a cancelled technician still finds it in Profile', (
      tester,
    ) async {
      await _pump(
        tester,
        const ProfileSettingsScreen(),
        world: _World(),
        role: 'TECHNICIAN',
        company: _cancelled,
      );

      expect(find.text('Support'), findsOneWidget);
    });

    testWidgets('Profile does not repeat Support for an owner', (
      tester,
    ) async {
      await _pump(tester, const ProfileSettingsScreen(), world: _World());

      expect(find.text('Support'), findsNothing);
    });
  });

  group('route guard', () {
    for (final role in ['OWNER', 'DISPATCHER', 'TECHNICIAN']) {
      test('$role may open /support', () {
        expect(
          resolveRedirect(
            gate: AuthGate.signedIn,
            role: role,
            path: '/support',
          ),
          isNull,
        );
      });
    }

    test('signed-out visitors are still sent to Welcome', () {
      expect(
        resolveRedirect(
          gate: AuthGate.signedOut,
          role: null,
          path: '/support',
        ),
        kWelcomePath,
      );
    });
  });
}
