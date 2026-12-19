import 'package:aera/features/auth/data/auth_repository.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/dashboard/providers/get_started_provider.dart';
import 'package:aera/features/dashboard/widgets/get_started_checklist.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';

const _open = AuthCompany(id: 'c1', name: 'Apex', slug: 'apex');

final _cancelled = AuthCompany(
  id: 'c1',
  name: 'Apex',
  slug: 'apex',
  cancelledAt: DateTime.utc(2026, 12, 1),
);

const _nothingDone = GetStartedProgress(
  hasCustomer: false,
  hasJob: false,
  hasTechnician: false,
);

const _allDone = GetStartedProgress(
  hasCustomer: true,
  hasJob: true,
  hasTechnician: true,
);

const _customerTitle = 'Add or import your customers';
const _pricesTitle = 'Check your prices';
const _accountingTitle = 'Connect QuickBooks or Xero (optional)';

/// A stand-in destination so a tap can be proven by what appears.
GoRoute _stub(String path) => GoRoute(
  path: path,
  builder: (context, state) => Scaffold(body: Center(child: Text('at:$path'))),
);

/// Mounts only the card (not the whole dashboard) inside a real router, with
/// stub destinations for every place the card can send the user.
Future<void> _pump(
  WidgetTester tester, {
  String role = 'OWNER',
  AuthCompany company = _open,
  GetStartedProgress progress = _nothingDone,
  Future<GetStartedProgress> Function()? load,
  Size size = const Size(360, 2400),
  double textScale = 1.0,
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);

  final router = GoRouter(
    initialLocation: '/home',
    routes: [
      GoRoute(
        path: '/home',
        builder: (context, state) => Scaffold(
          body: ListView(
            padding: const EdgeInsets.all(16),
            children: const [GetStartedChecklist()],
          ),
        ),
      ),
      _stub('/customers'),
      _stub('/create-job'),
      _stub('/team'),
      _stub('/pricebook'),
      _stub('/accounting'),
    ],
  );
  addTearDown(router.dispose);

  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        currentRoleProvider.overrideWithValue(role),
        currentCompanyProvider.overrideWithValue(company),
        getStartedProvider.overrideWith(
          (ref) => load != null ? load() : Future.value(progress),
        ),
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

/// Bounded pumps (no pumpAndSettle): lets the provider future resolve and a
/// route transition finish.
Future<void> _flush(WidgetTester tester) async {
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 100));
  await tester.pump(const Duration(milliseconds: 400));
}

Future<void> _tap(WidgetTester tester, String title) async {
  await tester.ensureVisible(find.text(title));
  await _flush(tester);
  await tester.tap(find.text(title));
  await _flush(tester);
}

Finder _rowFor(String title) =>
    find.ancestor(of: find.text(title), matching: find.byType(InkWell)).first;

void main() {
  group('core steps', () {
    testWidgets('shows the three core steps and counts only those', (
      tester,
    ) async {
      await _pump(
        tester,
        progress: const GetStartedProgress(
          hasCustomer: true,
          hasJob: false,
          hasTechnician: false,
        ),
      );

      expect(find.text('Get started'), findsOneWidget);
      expect(find.text(_customerTitle), findsOneWidget);
      expect(find.text('Create your first job'), findsOneWidget);
      expect(find.text('Invite a technician'), findsOneWidget);
      // Optional rows are not part of the count.
      expect(find.text('1 of 3'), findsOneWidget);
      // The old wording is gone.
      expect(find.text('Add your first customer'), findsNothing);
    });

    testWidgets('the customer step opens the Customers screen', (
      tester,
    ) async {
      await _pump(tester);

      await _tap(tester, _customerTitle);

      expect(find.text('at:/customers'), findsOneWidget);
    });

    testWidgets('a finished customer step does nothing when tapped', (
      tester,
    ) async {
      await _pump(
        tester,
        progress: const GetStartedProgress(
          hasCustomer: true,
          hasJob: false,
          hasTechnician: false,
        ),
      );

      await _tap(tester, _customerTitle);

      expect(find.text('at:/customers'), findsNothing);
      expect(find.text('Get started'), findsOneWidget);
    });

    testWidgets('the job step still opens Create job', (tester) async {
      await _pump(tester);

      await _tap(tester, 'Create your first job');

      expect(find.text('at:/create-job'), findsOneWidget);
    });

    testWidgets('the technician step still opens Team', (tester) async {
      await _pump(tester);

      await _tap(tester, 'Invite a technician');

      expect(find.text('at:/team'), findsOneWidget);
    });

    testWidgets('a dispatcher is not shown the technician step', (
      tester,
    ) async {
      await _pump(tester, role: 'DISPATCHER');

      expect(find.text('Invite a technician'), findsNothing);
      expect(find.text('0 of 2'), findsOneWidget);
    });
  });

  group('optional rows', () {
    testWidgets('are shown to the owner with no tick and no count', (
      tester,
    ) async {
      await _pump(tester);

      expect(find.text(_pricesTitle), findsOneWidget);
      expect(find.text(_accountingTitle), findsOneWidget);
      expect(find.text('0 of 3'), findsOneWidget);
      // Nothing is done, so no row anywhere carries a tick.
      expect(find.byIcon(Icons.check_circle), findsNothing);
    });

    testWidgets('"Check your prices" opens the pricebook', (tester) async {
      await _pump(tester);

      await _tap(tester, _pricesTitle);

      expect(find.text('at:/pricebook'), findsOneWidget);
    });

    testWidgets('the QuickBooks or Xero row opens accounting', (tester) async {
      await _pump(tester);

      await _tap(tester, _accountingTitle);

      expect(find.text('at:/accounting'), findsOneWidget);
    });

    testWidgets('a dispatcher gets prices but not accounting (owner only)', (
      tester,
    ) async {
      await _pump(tester, role: 'DISPATCHER');

      expect(find.text(_pricesTitle), findsOneWidget);
      expect(find.text(_accountingTitle), findsNothing);
    });

    testWidgets('stay unticked after the user visits them', (tester) async {
      await _pump(tester);

      await _tap(tester, _pricesTitle);
      expect(find.text('at:/pricebook'), findsOneWidget);
      // Back to the card: the row is still a plain shortcut.
      final router = GoRouter.of(tester.element(find.text('at:/pricebook')));
      router.pop();
      await _flush(tester);

      expect(find.text(_pricesTitle), findsOneWidget);
      expect(find.text('0 of 3'), findsOneWidget);
      expect(find.byIcon(Icons.check_circle), findsNothing);
    });
  });

  group('when the card hides', () {
    testWidgets('core steps done hides it, optional rows untouched', (
      tester,
    ) async {
      await _pump(tester, progress: _allDone);

      expect(find.text('Get started'), findsNothing);
      expect(find.text(_pricesTitle), findsNothing);
      expect(find.text(_accountingTitle), findsNothing);
    });

    testWidgets('a dispatcher with customer and job done hides it', (
      tester,
    ) async {
      await _pump(
        tester,
        role: 'DISPATCHER',
        progress: const GetStartedProgress(
          hasCustomer: true,
          hasJob: true,
          hasTechnician: false,
        ),
      );

      expect(find.text('Get started'), findsNothing);
      expect(find.text(_pricesTitle), findsNothing);
    });

    testWidgets('a cancelled company hides it', (tester) async {
      await _pump(tester, company: _cancelled);

      expect(find.text('Get started'), findsNothing);
      expect(find.text(_customerTitle), findsNothing);
      expect(find.text(_pricesTitle), findsNothing);
      expect(find.text(_accountingTitle), findsNothing);
    });

    testWidgets('a failed probe (unknown) hides it, optional rows too', (
      tester,
    ) async {
      await _pump(
        tester,
        progress: const GetStartedProgress(
          hasCustomer: null,
          hasJob: false,
          hasTechnician: false,
        ),
      );

      expect(find.text('Get started'), findsNothing);
      expect(find.text(_pricesTitle), findsNothing);
      expect(find.text(_accountingTitle), findsNothing);
    });

    testWidgets('a provider error hides it', (tester) async {
      await _pump(tester, load: () async => throw Exception('probe failed'));

      expect(find.text('Get started'), findsNothing);
      expect(find.text(_pricesTitle), findsNothing);
    });
  });

  group('layout', () {
    testWidgets('every row is at least 48dp tall', (tester) async {
      await _pump(tester);

      for (final title in [
        _customerTitle,
        'Create your first job',
        'Invite a technician',
        _pricesTitle,
        _accountingTitle,
      ]) {
        expect(
          tester.getSize(_rowFor(title)).height,
          greaterThanOrEqualTo(48),
          reason: title,
        );
      }
    });

    testWidgets('360dp wide at 2x text: no overflow, rows stay reachable', (
      tester,
    ) async {
      await _pump(tester, size: const Size(360, 640), textScale: 2.0);

      expect(tester.takeException(), isNull);

      // The last row may be below the fold at this size: scroll to it.
      await tester.scrollUntilVisible(
        find.text(_accountingTitle),
        200,
        scrollable: find.byType(Scrollable).first,
      );
      expect(tester.takeException(), isNull);
      expect(
        tester.getSize(_rowFor(_accountingTitle)).height,
        greaterThanOrEqualTo(48),
      );

      await _tap(tester, _accountingTitle);
      expect(find.text('at:/accounting'), findsOneWidget);
    });
  });
}
