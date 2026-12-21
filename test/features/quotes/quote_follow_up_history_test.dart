import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/network/api_response.dart';
import 'package:aera/features/quotes/data/quotes_repository.dart';
import 'package:aera/features/quotes/quote_detail_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

/// Phase 3.5: follow-up call history on the staff quote detail.

Map<String, dynamic> _quote(List<Map<String, dynamic>>? attempts) => {
  'id': 'q-1',
  'customerId': 'c-1',
  'status': 'SENT',
  'currency': 'USD',
  'customer': {'id': 'c-1', 'firstName': 'Jim', 'lastName': 'Halpert'},
  'items': <Map<String, dynamic>>[],
  'followUpAttempts': ?attempts,
};

Map<String, dynamic> _attempt(String outcome, {String? note}) => {
  'outcome': outcome,
  'note': note,
  'createdAt': '2026-12-20T15:00:00.000Z',
};

class _FakeQuotesRepository extends QuotesRepository {
  _FakeQuotesRepository(this.responses)
    : super(ApiClient(baseUrl: 'http://test.local'));

  /// One entry per getQuote call; the last one repeats. Null fails the call.
  final List<Map<String, dynamic>?> responses;
  int calls = 0;

  @override
  Future<Quote> getQuote(String quoteId) async {
    final index = calls < responses.length ? calls : responses.length - 1;
    calls += 1;
    final json = responses[index];
    if (json == null) {
      throw const ApiException(statusCode: 500, code: 'X', message: 'boom');
    }
    return Quote.fromJson(json);
  }
}

Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 30; i++) {
    await tester.pump(const Duration(milliseconds: 50));
  }
}

Future<void> _pump(WidgetTester tester, _FakeQuotesRepository repo) async {
  tester.view.physicalSize = const Size(800, 2600);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    ProviderScope(
      overrides: [quotesRepositoryProvider.overrideWithValue(repo)],
      child: const MaterialApp(home: QuoteDetailScreen(quoteId: 'q-1')),
    ),
  );
  await _settle(tester);
}

Future<void> _pullToRefresh(WidgetTester tester) async {
  await tester.fling(find.byType(ListView), const Offset(0, 800), 1000);
  await _settle(tester);
}

void main() {
  testWidgets('shows outcome, date and note in plain words', (tester) async {
    await _pump(
      tester,
      _FakeQuotesRepository([
        _quote([
          _attempt('DO_NOT_CALL', note: 'Please stop'),
          _attempt('NO_ANSWER'),
        ]),
      ]),
    );

    expect(find.text('Follow-up calls'), findsOneWidget);
    expect(find.text('Asked not to be called'), findsOneWidget);
    expect(find.text('No answer'), findsOneWidget);
    expect(find.text('Please stop'), findsOneWidget);
    expect(find.textContaining('Dec 20'), findsNWidgets(2));
    expect(find.textContaining('DO_NOT_CALL'), findsNothing);
  });

  testWidgets('shows no card when there are no calls', (tester) async {
    for (final attempts in [<Map<String, dynamic>>[], null]) {
      await _pump(tester, _FakeQuotesRepository([_quote(attempts)]));

      expect(find.text('Jim Halpert'), findsOneWidget);
      expect(find.text('Follow-up calls'), findsNothing);
      await tester.pumpWidget(const SizedBox());
    }
  });

  testWidgets('pull to refresh picks up a new call', (tester) async {
    final repo = _FakeQuotesRepository([
      _quote([]),
      _quote([_attempt('INTERESTED')]),
    ]);
    await _pump(tester, repo);

    await _pullToRefresh(tester);

    expect(repo.calls, 2);
    expect(find.text('Interested'), findsOneWidget);
  });

  testWidgets('a failed refresh keeps the quote on screen', (tester) async {
    await _pump(
      tester,
      _FakeQuotesRepository([
        _quote([_attempt('DECLINED')]),
        null,
      ]),
    );

    await _pullToRefresh(tester);

    expect(find.text('Said no'), findsOneWidget);
    expect(find.text('Could not refresh this quote.'), findsOneWidget);
  });
}
