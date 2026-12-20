import 'dart:async';

import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/network/api_response.dart';
import 'package:aera/core/widgets/aera_metric_card.dart';
import 'package:aera/features/auth/data/auth_repository.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/dashboard/agent_proof_screen.dart';
import 'package:aera/features/dashboard/data/dashboard_repository.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

AgentProof _proof({
  int days = 30,
  bool everTaken = true,
  int taken = 7,
  AgentProofTriage triage = const AgentProofTriage(
    safety: 1,
    urgent: 2,
    normal: 4,
    notRecorded: 0,
  ),
  int converted = 3,
  int completed = 2,
  String collectedMinor = '10500',
  int payments = 2,
  int excluded = 0,
}) => AgentProof(
  days: days,
  currency: 'USD',
  hasEverTakenRequest: everTaken,
  requestsTakenByAi: taken,
  byTriage: triage,
  requestsConverted: converted,
  jobsCompleted: completed,
  collectedMinor: collectedMinor,
  paymentsCount: payments,
  excludedOtherCurrencyCount: excluded,
);

class _FakeRepository extends DashboardRepository {
  _FakeRepository({this.failFirstCall = false, this.hold}) : super(ApiClient());

  final bool failFirstCall;

  /// When set, every call waits on it (to hold the screen in "loading").
  final Completer<AgentProof>? hold;
  final calls = <int>[];
  Map<int, AgentProof> byDays = {};

  @override
  Future<AgentProof> getAgentProof({int days = 30}) async {
    calls.add(days);
    if (hold != null) return hold!.future;
    if (failFirstCall && calls.length == 1) {
      throw const ApiException(
        statusCode: 500,
        code: 'INTERNAL',
        message: 'boom',
      );
    }
    return byDays[days] ?? _proof(days: days);
  }
}

/// Bounded pumps only: a loading spinner animates forever, so
/// pumpAndSettle would never return there.
Future<void> _settle(WidgetTester tester) async {
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 100));
}

Future<void> _pump(WidgetTester tester, _FakeRepository repo) async {
  tester.view.physicalSize = const Size(800, 900);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(() {
    tester.view.resetPhysicalSize();
    tester.view.resetDevicePixelRatio();
  });
  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        dashboardRepositoryProvider.overrideWithValue(repo),
        currentRoleProvider.overrideWithValue('OWNER'),
        currentCompanyProvider.overrideWithValue(
          const AuthCompany(id: 'c1', name: 'Apex', slug: 'apex'),
        ),
      ],
      child: const MaterialApp(home: AgentProofScreen()),
    ),
  );
  await _settle(tester);
}

Future<void> _scrollTo(WidgetTester tester, Finder finder) async {
  await tester.scrollUntilVisible(
    finder,
    200,
    scrollable: find.byType(Scrollable).first,
  );
}

Finder _card(String label) => find.widgetWithText(AeraMetricCard, label);
Finder _inCard(String label, String text) =>
    find.descendant(of: _card(label), matching: find.text(text));

void main() {
  group('AgentProof.fromJson', () {
    test('reads the API shape', () {
      final p = AgentProof.fromJson({
        'period': {'days': 7},
        'currency': 'USD',
        'hasEverTakenRequest': true,
        'requestsTakenByAi': 6,
        'byTriage': {'safety': 1, 'urgent': 2, 'normal': 1, 'notRecorded': 2},
        'requestsConverted': 2,
        'jobsCompleted': 1,
        'collected': {
          'amountMinor': '10500',
          'paymentsCount': 2,
          'excludedOtherCurrencyCount': 1,
        },
      });
      expect(p.days, 7);
      expect(p.requestsTakenByAi, 6);
      expect(p.byTriage.notRecorded, 2);
      expect(p.requestsConverted, 2);
      expect(p.collectedMinor, '10500');
      expect(p.paymentsCount, 2);
      expect(p.excludedOtherCurrencyCount, 1);
    });

    test('missing parts become zeros, never invented numbers', () {
      final p = AgentProof.fromJson(const {});
      expect(p.hasEverTakenRequest, isFalse);
      expect(p.requestsTakenByAi, 0);
      expect(p.collectedMinor, '0');
      expect(p.paymentsCount, 0);
    });
  });

  group('AgentProofScreen', () {
    testWidgets('shows a spinner while loading', (tester) async {
      final repo = _FakeRepository(hold: Completer<AgentProof>());
      await _pump(tester, repo);
      expect(find.byType(CircularProgressIndicator), findsOneWidget);
      expect(_card('Requests your AI took'), findsNothing);
    });

    testWidgets('shows the numbers in plain words', (tester) async {
      final repo = _FakeRepository();
      await _pump(tester, repo);

      expect(repo.calls, [30]);
      expect(find.text('Last 30 days'), findsOneWidget);
      expect(_inCard('Requests your AI took', '7'), findsOneWidget);
      // Status chips draw their label in upper case.
      expect(find.text('SAFETY'), findsOneWidget);
      expect(find.text('URGENT'), findsOneWidget);
      expect(find.text('NORMAL'), findsOneWidget);
      expect(find.text('NOT RECORDED'), findsNothing);

      await _scrollTo(tester, _card('Money collected so far'));
      expect(_inCard('Became jobs', '3'), findsOneWidget);
      expect(find.text('2 jobs finished'), findsOneWidget);
      expect(_inCard('Money collected so far', 'USD 105.00'), findsOneWidget);
      expect(find.text('From 2 payments, after refunds'), findsOneWidget);
    });

    testWidgets('never claims total calls or a made-up value', (tester) async {
      await _pump(tester, _FakeRepository());
      await _scrollTo(tester, _card('Money collected so far'));
      expect(find.textContaining('Calls answered'), findsNothing);
      expect(find.textContaining('calls answered'), findsNothing);
      expect(find.textContaining('%'), findsNothing);
      expect(find.textContaining('Missed'), findsNothing);
    });

    testWidgets('shows "Not recorded" only when there are some', (
      tester,
    ) async {
      final repo = _FakeRepository()
        ..byDays = {
          30: _proof(
            taken: 5,
            triage: const AgentProofTriage(
              safety: 0,
              urgent: 1,
              normal: 2,
              notRecorded: 2,
            ),
          ),
        };
      await _pump(tester, repo);
      expect(find.text('NOT RECORDED'), findsOneWidget);
    });

    testWidgets('says nothing is paid yet instead of showing a guess', (
      tester,
    ) async {
      final repo = _FakeRepository()
        ..byDays = {
          30: _proof(
            converted: 0,
            completed: 0,
            collectedMinor: '0',
            payments: 0,
          ),
        };
      await _pump(tester, repo);
      await _scrollTo(tester, _card('Money collected so far'));
      expect(find.text('Nothing paid yet on these requests'), findsOneWidget);
      expect(
        find.text('No job made from these requests yet'),
        findsOneWidget,
      );
    });

    testWidgets('mentions money left out for another currency', (tester) async {
      final repo = _FakeRepository()..byDays = {30: _proof(excluded: 2)};
      await _pump(tester, repo);
      final note = find.text('Not counted: 2 items in another currency.');
      await _scrollTo(tester, note);
      expect(note, findsOneWidget);
    });

    testWidgets('explains an AI that has never taken a request', (
      tester,
    ) async {
      final repo = _FakeRepository()
        ..byDays = {30: _proof(everTaken: false, taken: 0)};
      await _pump(tester, repo);
      expect(
        find.textContaining('has not taken any requests yet'),
        findsOneWidget,
      );
      expect(_card('Requests your AI took'), findsNothing);
      expect(find.byType(AeraMetricCard), findsNothing);
    });

    testWidgets('tells a quiet period apart from never used', (tester) async {
      final repo = _FakeRepository()
        ..byDays = {30: _proof(everTaken: true, taken: 0)};
      await _pump(tester, repo);
      expect(
        find.textContaining('did not take any requests in this period'),
        findsOneWidget,
      );
      expect(
        find.textContaining('has not taken any requests yet'),
        findsNothing,
      );
    });

    testWidgets('shows an error and recovers on Try again', (tester) async {
      final repo = _FakeRepository(failFirstCall: true);
      await _pump(tester, repo);
      expect(find.text('Could not load these numbers.'), findsOneWidget);

      await tester.tap(find.text('Try again'));
      await _settle(tester);

      expect(find.text('Could not load these numbers.'), findsNothing);
      expect(_inCard('Requests your AI took', '7'), findsOneWidget);
      expect(repo.calls, [30, 30]);
    });

    testWidgets('picking a period asks the server for that period', (
      tester,
    ) async {
      final repo = _FakeRepository()
        ..byDays = {7: _proof(days: 7, taken: 2, converted: 1)};
      await _pump(tester, repo);

      await tester.tap(find.widgetWithText(ChoiceChip, '7d'));
      await _settle(tester);

      expect(repo.calls, [30, 7]);
      expect(find.text('Last 7 days'), findsOneWidget);
      expect(_inCard('Requests your AI took', '2'), findsOneWidget);
    });
  });
}
