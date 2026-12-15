import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/network/api_response.dart';
import 'package:aera/core/widgets/aera_metric_card.dart';
import 'package:aera/features/auth/data/auth_repository.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/dashboard/dashboard_screen.dart';
import 'package:aera/features/dashboard/data/dashboard_repository.dart';
import 'package:aera/features/dashboard/providers/get_started_provider.dart';
import 'package:aera/features/dashboard/widgets/owner_numbers_section.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

OwnerSummary _summary({
  int days = 30,
  String? averageTicketMinor = '14250',
  double? callbackRate = 0.05,
  int callbacks = 2,
  int completedJobs = 40,
  int excluded = 0,
  List<OwnerRevenueRow>? technicians,
}) => OwnerSummary(
  days: days,
  currency: 'USD',
  technicians:
      technicians ??
      const [
        OwnerRevenueRow(
          technicianId: 't1',
          name: 'Bob Vance',
          collectedMinor: '450000',
          jobsCompleted: 10,
          callbacksAttributed: 1,
        ),
        OwnerRevenueRow(
          technicianId: 't2',
          name: 'Alice Reed',
          collectedMinor: '120000',
          jobsCompleted: 1,
          callbacksAttributed: 0,
        ),
      ],
  unassigned: const OwnerRevenueRow(
    name: 'Not tied to a technician',
    collectedMinor: '0',
    jobsCompleted: 0,
    callbacksAttributed: 0,
  ),
  callbackRate: callbackRate,
  callbacks: callbacks,
  completedJobs: completedJobs,
  renewalsDue: 3,
  averageTicketMinor: averageTicketMinor,
  collectedMinor: '570000',
  unsoldQuotesCount: 2,
  unsoldQuotesValueMinor: '250000',
  excludedOtherCurrencyCount: excluded,
);

class _FakeDashboardRepository extends DashboardRepository {
  _FakeDashboardRepository({this.failFirstOwnerCall = false})
    : super(ApiClient());

  final bool failFirstOwnerCall;
  final ownerDays = <int>[];
  Map<int, OwnerSummary> byDays = {};

  @override
  Future<OwnerSummary> getOwnerSummary({int days = 30}) async {
    ownerDays.add(days);
    if (failFirstOwnerCall && ownerDays.length == 1) {
      throw const ApiException(
        statusCode: 500,
        code: 'INTERNAL',
        message: 'boom',
      );
    }
    return byDays[days] ?? _summary(days: days);
  }

  @override
  Future<DashboardSummary> getSummary() async => const DashboardSummary(
    date: '2026-12-16',
    timezone: 'UTC',
    jobsToday: 0,
    jobsByStatus: [],
    unassignedJobs: 0,
    outstandingInvoices: OutstandingInvoices(
      count: 0,
      balanceDueByCurrency: [],
    ),
    revenueThisMonth: RevenueThisMonth(
      periodStart: '2026-12-01T00:00:00.000Z',
      periodEnd: '2026-12-16T00:00:00.000Z',
      collectedByCurrency: [],
    ),
  );

  @override
  Future<DashboardToday> getToday({int limit = 50}) async =>
      const DashboardToday(date: '2026-12-16', jobs: []);

  @override
  Future<DashboardAlerts> getAlerts() async =>
      const DashboardAlerts(date: '2026-12-16', timezone: 'UTC', alerts: []);
}

Future<void> _pump(
  WidgetTester tester,
  _FakeDashboardRepository repo,
  String role,
) async {
  tester.view.physicalSize = const Size(1080, 4800);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(() {
    tester.view.resetPhysicalSize();
    tester.view.resetDevicePixelRatio();
  });
  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        dashboardRepositoryProvider.overrideWithValue(repo),
        currentRoleProvider.overrideWithValue(role),
        currentUserProvider.overrideWithValue(
          const AuthUser(
            id: 'u1',
            email: 'o@test.com',
            firstName: 'Marcus',
            lastName: 'A',
          ),
        ),
        currentCompanyProvider.overrideWithValue(
          const AuthCompany(id: 'c1', name: 'Apex', slug: 'apex'),
        ),
        getStartedProvider.overrideWith(
          (ref) => Future.value(
            const GetStartedProgress(
              hasCustomer: true,
              hasJob: true,
              hasTechnician: true,
            ),
          ),
        ),
      ],
      child: const MaterialApp(home: DashboardScreen()),
    ),
  );
  await tester.pumpAndSettle();
}

Finder _card(String label) => find.widgetWithText(AeraMetricCard, label);
Finder _inCard(String label, String text) =>
    find.descendant(of: _card(label), matching: find.text(text));

void main() {
  group('formatting', () {
    test('money matches the other screens; bad input is a dash, not zero', () {
      expect(formatOwnerMoney('14250', 'USD'), 'USD 142.50');
      expect(formatOwnerMoney('-500', 'USD'), 'USD -5.00');
      expect(formatOwnerMoney(null, 'USD'), '—');
      expect(formatOwnerMoney('abc', 'USD'), '—');
    });

    test('callback rate is a trimmed percentage', () {
      expect(ownerCallbackRateText(0.05), '5%');
      expect(ownerCallbackRateText(0.0333), '3.3%');
      expect(ownerCallbackRateText(0), '0%');
      expect(ownerCallbackRateText(null), '—');
    });

    test('OwnerSummary reads the API shape, including null averages', () {
      final s = OwnerSummary.fromJson({
        'period': {'days': 7},
        'currency': 'USD',
        'revenuePerTech': {
          'technicians': [
            {
              'technicianId': 't1',
              'technicianName': 'Bob Vance',
              'collectedMinor': '100',
              'jobsCompleted': 2,
              'callbacksAttributed': 1,
            },
          ],
          'unassigned': {
            'collectedMinor': '0',
            'jobsCompleted': 0,
            'callbacksAttributed': 0,
          },
        },
        'callbackRate': null,
        'callbackCounts': {'callbacks': 0, 'completedJobs': 0},
        'renewalsDue': 4,
        'averageTicketMinor': null,
        'averageTicketBasis': {'collectedMinor': '100', 'completedJobs': 0},
        'unsoldQuotes': {'count': 1, 'totalValueMinor': '900'},
        'excludedOtherCurrencyCount': 2,
      });
      expect(s.days, 7);
      expect(s.callbackRate, isNull);
      expect(s.averageTicketMinor, isNull);
      expect(s.technicians.single.name, 'Bob Vance');
      expect(s.technicians.single.callbacksAttributed, 1);
      expect(s.unsoldQuotesValueMinor, '900');
      expect(s.renewalsDue, 4);
      expect(s.excludedOtherCurrencyCount, 2);
    });
  });

  group('owner home', () {
    testWidgets('owner sees the five numbers and money by technician', (
      tester,
    ) async {
      final repo = _FakeDashboardRepository();
      await _pump(tester, repo, 'OWNER');

      expect(repo.ownerDays, [30]);
      expect(find.text('Last 30 days'), findsOneWidget);
      expect(_inCard('Money collected', 'USD 5700.00'), findsOneWidget);
      expect(_inCard('Money collected', 'after refunds'), findsOneWidget);
      expect(_inCard('Average job', 'USD 142.50'), findsOneWidget);
      expect(_inCard('Average job', '40 jobs finished'), findsOneWidget);
      expect(_inCard('Callbacks', '5%'), findsOneWidget);
      expect(_inCard('Callbacks', '2 of 40 jobs'), findsOneWidget);
      expect(_inCard('Agreements renewing', '3'), findsOneWidget);
      expect(_inCard('Agreements renewing', 'next 30 days'), findsOneWidget);
      expect(_inCard('Quotes waiting', '2'), findsOneWidget);
      expect(
        _inCard('Quotes waiting', 'USD 2500.00 waiting now'),
        findsOneWidget,
      );

      expect(find.text('Money collected by technician'), findsOneWidget);
      expect(find.text('Bob Vance'), findsOneWidget);
      expect(find.text('USD 4500.00'), findsOneWidget);
      expect(find.text('10 jobs · 1 callback'), findsOneWidget);
      expect(find.text('1 job · 0 callbacks'), findsOneWidget);
      // Unassigned bucket is empty, so it stays hidden.
      expect(find.text('Not tied to a technician'), findsNothing);
      expect(find.textContaining('another currency'), findsNothing);
    });

    testWidgets('tapping a period chip refetches with those days', (
      tester,
    ) async {
      final repo = _FakeDashboardRepository();
      await _pump(tester, repo, 'OWNER');

      await tester.tap(find.text('7d'));
      await tester.pumpAndSettle();
      expect(repo.ownerDays, [30, 7]);
      expect(find.text('Last 7 days'), findsOneWidget);

      await tester.tap(find.text('6m'));
      await tester.pumpAndSettle();
      expect(repo.ownerDays, [30, 7, 180]);
      expect(find.text('Last 6 months'), findsOneWidget);

      await tester.tap(find.text('1d'));
      await tester.pumpAndSettle();
      expect(repo.ownerDays.last, 1);
      expect(find.text('Today so far'), findsOneWidget);
    });

    testWidgets('no finished jobs shows dashes and plain subtext', (
      tester,
    ) async {
      final repo = _FakeDashboardRepository()
        ..byDays = {
          30: _summary(
            averageTicketMinor: null,
            callbackRate: null,
            callbacks: 0,
            completedJobs: 0,
            technicians: const [],
          ),
        };
      await _pump(tester, repo, 'OWNER');

      expect(_inCard('Average job', '—'), findsOneWidget);
      expect(
        _inCard('Average job', 'No jobs finished in this period'),
        findsOneWidget,
      );
      expect(_inCard('Callbacks', '—'), findsOneWidget);
      expect(_inCard('Callbacks', 'No jobs finished'), findsOneWidget);
      expect(find.text('Nothing collected in this period'), findsOneWidget);
    });

    testWidgets('other-currency items get an honest note', (tester) async {
      final repo = _FakeDashboardRepository()
        ..byDays = {30: _summary(excluded: 3)};
      await _pump(tester, repo, 'OWNER');
      expect(
        find.text('Not counted: 3 items in another currency.'),
        findsOneWidget,
      );
    });

    testWidgets('error shows plain words and Retry refetches', (tester) async {
      final repo = _FakeDashboardRepository(failFirstOwnerCall: true);
      await _pump(tester, repo, 'OWNER');

      expect(find.text('Could not load your numbers.'), findsOneWidget);
      expect(find.textContaining('boom'), findsNothing);

      await tester.tap(find.text('Retry'));
      await tester.pumpAndSettle();
      expect(repo.ownerDays, [30, 30]);
      expect(_inCard('Callbacks', '5%'), findsOneWidget);
    });

    for (final role in ['DISPATCHER', 'TECHNICIAN']) {
      testWidgets('$role sees no owner numbers and never calls the API', (
        tester,
      ) async {
        final repo = _FakeDashboardRepository();
        await _pump(tester, repo, role);

        expect(repo.ownerDays, isEmpty);
        expect(find.text('YOUR NUMBERS'), findsNothing);
        expect(find.text('Money collected'), findsNothing);
        expect(find.text('Could not load your numbers.'), findsNothing);
        // The rest of the home is unchanged.
        expect(find.text("Today's Dispatch Queue"), findsOneWidget);
      });
    }
  });
}
