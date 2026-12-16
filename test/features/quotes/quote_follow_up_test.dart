import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/network/api_response.dart';
import 'package:aera/core/router/route_guard.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/dashboard/data/dashboard_repository.dart';
import 'package:aera/features/dashboard/widgets/owner_numbers_section.dart';
import 'package:aera/features/more/more_screen.dart';
import 'package:aera/features/quotes/data/quote_follow_up_repository.dart';
import 'package:aera/features/quotes/quote_follow_up_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';

/// The server's real shape: buckets sit directly beside `summary`.
FollowUpQueue _queue({
  List<Map<String, dynamic>> waiting = const [],
  List<Map<String, dynamic>> approved = const [],
  List<Map<String, dynamic>> waitingTotals = const [],
  int page = 1,
  int waitingPages = 1,
}) {
  Map<String, dynamic> bucket(List<Map<String, dynamic>> items, int pages) => {
    'items': items,
    'meta': {
      'page': page,
      'pageSize': 20,
      'total': items.length,
      'pageCount': pages,
    },
  };
  return FollowUpQueue.fromJson({
    'summary': {
      'waiting': {'count': waiting.length, 'byCurrency': waitingTotals},
      'approvedUninvoiced': {'count': approved.length, 'byCurrency': []},
    },
    'waiting': bucket(waiting, waitingPages),
    'approvedUninvoiced': bucket(approved, 1),
  });
}

Map<String, dynamic> _row(
  String id, {
  String name = 'Dana Cole',
  int days = 6,
  String? jobId,
  int? jobNumber,
  String? expiresAt,
  String currency = 'USD',
  String totalMinor = '14250',
}) => {
  'quoteId': id,
  'customerName': name,
  'totalMinor': totalMinor,
  'currency': currency,
  'daysWaiting': days,
  'jobId': jobId,
  'jobNumber': jobNumber,
  'requestNumber': null,
  'expiresAt': expiresAt,
};

class _FakeRepo extends QuoteFollowUpRepository {
  _FakeRepo(this.respond) : super(ApiClient(baseUrl: 'http://test.local'));

  final FollowUpQueue Function(int call, int page) respond;
  final pages = <int>[];

  @override
  Future<FollowUpQueue> getQueue({int page = 1}) async {
    pages.add(page);
    return respond(pages.length, page);
  }
}

class _FakeDashboard extends DashboardRepository {
  _FakeDashboard() : super(ApiClient(baseUrl: 'http://test.local'));

  @override
  Future<OwnerSummary> getOwnerSummary({int days = 30}) async =>
      const OwnerSummary(
        days: 30,
        currency: 'USD',
        technicians: [],
        unassigned: OwnerRevenueRow(
          name: 'Not tied to a technician',
          collectedMinor: '0',
          jobsCompleted: 0,
          callbacksAttributed: 0,
        ),
        callbackRate: null,
        callbacks: 0,
        completedJobs: 0,
        renewalsDue: 0,
        averageTicketMinor: null,
        collectedMinor: '0',
        unsoldQuotesCount: 1,
        unsoldQuotesValueMinor: '14250',
        excludedOtherCurrencyCount: 0,
      );
}

Future<void> _pump(
  WidgetTester tester, {
  required Widget home,
  String role = 'OWNER',
  List<Override> overrides = const [],
}) async {
  tester.view.physicalSize = const Size(1080, 4800);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(() {
    tester.view.resetPhysicalSize();
    tester.view.resetDevicePixelRatio();
  });
  GoRoute stub(String path, String Function(GoRouterState) label) => GoRoute(
    path: path,
    builder: (_, state) => Scaffold(body: Text(label(state))),
  );
  final router = GoRouter(
    routes: [
      GoRoute(path: '/', builder: (_, _) => home),
      stub('/quotes/:id', (s) => 'quote ${s.pathParameters['id']}'),
      stub('/jobs/:id', (s) => 'job ${s.pathParameters['id']}'),
      stub('/quote-follow-ups', (_) => 'follow up list'),
    ],
  );
  addTearDown(router.dispose);
  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        currentRoleProvider.overrideWithValue(role),
        currentUserProvider.overrideWithValue(null),
        currentCompanyProvider.overrideWithValue(null),
        ...overrides,
      ],
      child: MaterialApp.router(routerConfig: router),
    ),
  );
  await tester.pumpAndSettle();
}

Future<void> _pumpScreen(
  WidgetTester tester,
  _FakeRepo repo, {
  String role = 'OWNER',
}) => _pump(
  tester,
  home: const QuoteFollowUpScreen(),
  role: role,
  overrides: [quoteFollowUpRepositoryProvider.overrideWithValue(repo)],
);

void main() {
  test('age wording', () {
    const w = FollowUpKind.waiting;
    const a = FollowUpKind.approvedUninvoiced;
    expect(followUpAgeText(w, 0), 'Sent today');
    expect(followUpAgeText(w, 1), 'Waiting 1 day');
    expect(followUpAgeText(w, 6), 'Waiting 6 days');
    expect(followUpAgeText(a, 0), 'Approved today');
    expect(followUpAgeText(a, 3), 'Approved 3 days ago');
  });

  test('expiry wording', () {
    final now = DateTime(2026, 12, 17, 10);
    String? text(DateTime? at) => followUpExpiryText(at, now);
    expect(text(null), isNull);
    expect(text(DateTime(2026, 12, 17, 9)), 'Expired');
    expect(text(DateTime(2026, 12, 17, 23)), 'Expires today');
    expect(text(DateTime(2026, 12, 18, 1)), 'Expires in 1 day');
    expect(text(DateTime(2026, 12, 24, 23)), 'Expires in 7 days');
    expect(text(DateTime(2026, 12, 25, 1)), isNull);
  });

  for (final role in ['OWNER', 'DISPATCHER']) {
    testWidgets('$role sees both sections', (tester) async {
      final repo = _FakeRepo(
        (_, _) => _queue(
          waiting: [_row('q1')],
          approved: [_row('q2', name: 'Sam Reyes', days: 3)],
        ),
      );
      await _pumpScreen(tester, repo, role: role);

      expect(find.text('Waiting for an answer'), findsOneWidget);
      expect(find.text('Approved — send the invoice'), findsOneWidget);
      expect(find.text('Dana Cole'), findsOneWidget);
      expect(find.text('Waiting 6 days'), findsOneWidget);
      expect(find.text('Approved 3 days ago'), findsOneWidget);
      expect(repo.pages, [1]);
    });
  }

  testWidgets('technician causes no request', (tester) async {
    final repo = _FakeRepo((_, _) => _queue());
    await _pumpScreen(tester, repo, role: 'TECHNICIAN');

    expect(repo.pages, isEmpty);
    expect(find.text('Retry'), findsNothing);
  });

  test('technician is redirected away from the route', () {
    expect(
      resolveRedirect(
        gate: AuthGate.signedIn,
        role: 'TECHNICIAN',
        path: '/quote-follow-ups',
      ),
      kTechnicianHomePath,
    );
  });

  for (final (role, matcher) in [
    ('OWNER', findsOneWidget),
    ('DISPATCHER', findsOneWidget),
    ('TECHNICIAN', findsNothing),
  ]) {
    testWidgets('More entry for $role', (tester) async {
      await _pump(tester, home: const MoreScreen(), role: role);
      expect(find.text('Quotes to follow up'), matcher);
    });
  }

  testWidgets('totals stay separate per currency', (tester) async {
    final repo = _FakeRepo(
      (_, _) => _queue(
        waiting: [
          _row('q1'),
          _row('q2', currency: 'PKR', totalMinor: '500000'),
        ],
        waitingTotals: [
          {'currency': 'PKR', 'totalValueMinor': '500000'},
          {'currency': 'USD', 'totalValueMinor': '14250'},
        ],
      ),
    );
    await _pumpScreen(tester, repo);

    expect(find.text('PKR 5000.00 total'), findsOneWidget);
    expect(find.text('USD 142.50 total'), findsOneWidget);
    expect(find.text('No approved quotes need an invoice.'), findsOneWidget);
  });

  testWidgets('nothing waiting', (tester) async {
    await _pumpScreen(tester, _FakeRepo((_, _) => _queue()));
    expect(
      find.text('No quotes need follow-up.'),
      findsOneWidget,
    );
  });

  testWidgets('waiting row opens the quote and reloads on return', (
    tester,
  ) async {
    final repo = _FakeRepo((_, _) => _queue(waiting: [_row('q1')]));
    await _pumpScreen(tester, repo);
    expect(
      find.text('No job yet, so there is no portal link to send from the app.'),
      findsOneWidget,
    );

    await tester.tap(find.text('Dana Cole'));
    await tester.pumpAndSettle();
    expect(find.text('quote q1'), findsOneWidget);

    GoRouter.of(tester.element(find.text('quote q1'))).pop();
    await tester.pumpAndSettle();
    expect(repo.pages, [1, 1]);
  });

  testWidgets('portal link action opens the job', (tester) async {
    final repo = _FakeRepo(
      (_, _) => _queue(waiting: [_row('q1', jobId: 'j1', jobNumber: 12)]),
    );
    await _pumpScreen(tester, repo);

    await tester.tap(find.text('Open job to send portal link'));
    await tester.pumpAndSettle();
    expect(find.text('job j1'), findsOneWidget);
  });

  testWidgets('approved row with a finished job opens the job', (tester) async {
    final repo = _FakeRepo(
      (_, _) => _queue(approved: [_row('q2', jobId: 'j2', jobNumber: 13)]),
    );
    await _pumpScreen(tester, repo);

    await tester.tap(find.text('Dana Cole'));
    await tester.pumpAndSettle();
    expect(find.text('job j2'), findsOneWidget);
  });

  testWidgets('show more appends the next page', (tester) async {
    final repo = _FakeRepo(
      (_, page) => _queue(
        waiting: [_row('q$page', name: 'Customer $page')],
        page: page,
        waitingPages: 2,
      ),
    );
    await _pumpScreen(tester, repo);

    await tester.tap(find.text('Show more'));
    await tester.pumpAndSettle();

    expect(find.text('Customer 1'), findsOneWidget);
    expect(find.text('Customer 2'), findsOneWidget);
    expect(find.text('Show more'), findsNothing);
    expect(repo.pages, [1, 2]);
  });

  testWidgets('error then Retry', (tester) async {
    final repo = _FakeRepo((call, _) {
      if (call == 1) {
        throw const ApiException(statusCode: 500, code: 'X', message: 'boom');
      }
      return _queue(waiting: [_row('q1')]);
    });
    await _pumpScreen(tester, repo);
    expect(
      find.text('Could not load your quotes to follow up.'),
      findsOneWidget,
    );

    await tester.tap(find.text('Retry'));
    await tester.pumpAndSettle();
    expect(find.text('Dana Cole'), findsOneWidget);
  });

  testWidgets('home Quotes waiting card opens the list', (tester) async {
    await _pump(
      tester,
      home: const Scaffold(
        body: SingleChildScrollView(child: OwnerNumbersSection()),
      ),
      overrides: [
        dashboardRepositoryProvider.overrideWithValue(_FakeDashboard()),
      ],
    );

    await tester.tap(find.text('Quotes waiting'));
    await tester.pumpAndSettle();
    expect(find.text('follow up list'), findsOneWidget);
  });
}
