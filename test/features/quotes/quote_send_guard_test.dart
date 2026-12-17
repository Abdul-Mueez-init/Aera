import 'dart:convert';

import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/network/api_response.dart';
import 'package:aera/features/quotes/data/quotes_repository.dart';
import 'package:aera/features/quotes/quote_detail_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

/// B4b: a quote with a \$0 line never reaches a customer by accident.
/// - mixed priced + \$0 (422, allZero false): blocked message only, no way to
///   send from the dialog;
/// - all-\$0 (422, allZero true): courtesy-quote confirm, then a resend with
///   allowZeroAmount: true;
/// - the app never shows the raw error code or the server's wording.

Map<String, dynamic> _quote() => {
  'id': 'q-1',
  'customerId': 'c-1',
  'jobId': 'job-1',
  'status': 'DRAFT',
  'subtotalMinor': '0',
  'discountMinor': '0',
  'taxMinor': '0',
  'taxRateBps': 0,
  'totalMinor': '0',
  'currency': 'USD',
  'createdAt': '2026-12-01T10:00:00.000Z',
  'updatedAt': '2026-12-01T10:00:00.000Z',
  'customer': {'id': 'c-1', 'firstName': 'Jim', 'lastName': 'Halpert'},
  'items': [
    {
      'id': 'i-1',
      'description': 'Duct repair',
      'quantity': '1',
      'unitPriceMinor': '0',
      'totalMinor': '0',
      'sortOrder': 0,
    },
  ],
};

class _FakeQuotesRepository extends QuotesRepository {
  _FakeQuotesRepository(this._responses)
    : super(ApiClient(baseUrl: 'http://test.local'));

  /// One entry per sendQuote call, in order: an [ApiException] to throw, or
  /// anything else to succeed.
  final List<Object> _responses;
  final List<bool> calls = [];

  @override
  Future<Quote> getQuote(String quoteId) async => Quote.fromJson(_quote());

  @override
  Future<Quote> sendQuote(
    String quoteId, {
    bool allowZeroAmount = false,
  }) async {
    calls.add(allowZeroAmount);
    final response = _responses[calls.length - 1];
    if (response is ApiException) throw response;
    return Quote.fromJson(_quote());
  }
}

const _mixed = ApiException(
  statusCode: 422,
  code: 'QUOTE_UNPRICED_ITEMS',
  message: 'server wording',
  details: {
    'itemIds': ['i-1'],
    'items': [
      {'id': 'i-1', 'name': 'Duct repair'},
    ],
    'allZero': false,
  },
);

const _allZero = ApiException(
  statusCode: 422,
  code: 'QUOTE_UNPRICED_ITEMS',
  message: 'server wording',
  details: {
    'itemIds': ['i-1', 'i-2'],
    'items': [
      {'id': 'i-1', 'name': 'Duct repair'},
      {'id': 'i-2', 'name': 'Fan motor'},
    ],
    'allZero': true,
  },
);

Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 20; i++) {
    await tester.pump(const Duration(milliseconds: 50));
  }
}

Future<void> _pump(WidgetTester tester, _FakeQuotesRepository repo) async {
  tester.view.physicalSize = const Size(800, 2600);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  final router = GoRouter(
    routes: [
      GoRoute(
        path: '/',
        builder: (_, _) => const QuoteDetailScreen(quoteId: 'q-1'),
      ),
    ],
  );
  addTearDown(router.dispose);
  await tester.pumpWidget(
    ProviderScope(
      overrides: [quotesRepositoryProvider.overrideWithValue(repo)],
      child: MaterialApp.router(routerConfig: router),
    ),
  );
  await _settle(tester);
}

Future<void> _tapText(WidgetTester tester, String text) async {
  await tester.tap(find.text(text).last);
  await _settle(tester);
}

void main() {
  group('repository', () {
    test('sendQuote sends no body by default', () async {
      http.Request? seen;
      final repo = QuotesRepository(
        ApiClient(
          baseUrl: 'http://test.local',
          client: MockClient((request) async {
            seen = request;
            return http.Response(jsonEncode({'data': _quote()}), 200);
          }),
        ),
      );

      await repo.sendQuote('q-1');

      expect(seen!.url.path, '/api/v1/quotes/q-1/send');
      expect(seen!.body, isEmpty);
    });

    test('sendQuote sends allowZeroAmount only when confirmed', () async {
      http.Request? seen;
      final repo = QuotesRepository(
        ApiClient(
          baseUrl: 'http://test.local',
          client: MockClient((request) async {
            seen = request;
            return http.Response(jsonEncode({'data': _quote()}), 200);
          }),
        ),
      );

      await repo.sendQuote('q-1', allowZeroAmount: true);

      expect(jsonDecode(seen!.body), {'allowZeroAmount': true});
    });
  });

  group('quote detail send', () {
    testWidgets('mixed: lists the \$0 lines and offers no way to send', (
      tester,
    ) async {
      final repo = _FakeQuotesRepository([_mixed]);
      await _pump(tester, repo);

      await _tapText(tester, 'Send Quote to Customer');

      expect(find.text('Not priced yet'), findsOneWidget);
      expect(find.text('• Duct repair'), findsOneWidget);
      expect(
        find.text('Price these first, then send the quote.'),
        findsOneWidget,
      );
      expect(find.textContaining('Courtesy'), findsNothing);
      expect(find.textContaining('courtesy'), findsNothing);
      expect(find.textContaining('QUOTE_'), findsNothing);
      expect(find.text('server wording'), findsNothing);

      await _tapText(tester, 'OK');

      expect(find.byType(AlertDialog), findsNothing);
      expect(repo.calls, [false]);
    });

    testWidgets('all-\$0: confirm resends with allowZeroAmount', (
      tester,
    ) async {
      final repo = _FakeQuotesRepository([_allZero, 'sent']);
      await _pump(tester, repo);

      await _tapText(tester, 'Send Quote to Customer');

      expect(find.text('Courtesy quote'), findsOneWidget);
      expect(
        find.text('This quote totals \$0. Send it as a courtesy quote?'),
        findsOneWidget,
      );
      expect(find.textContaining('QUOTE_'), findsNothing);
      expect(find.text('server wording'), findsNothing);

      await _tapText(tester, 'Send courtesy quote');

      expect(repo.calls, [false, true]);
      expect(find.text('Quote sent to customer'), findsOneWidget);
      expect(find.byType(AlertDialog), findsNothing);
    });

    testWidgets('all-\$0: Cancel sends nothing more', (tester) async {
      final repo = _FakeQuotesRepository([_allZero]);
      await _pump(tester, repo);

      await _tapText(tester, 'Send Quote to Customer');
      await _tapText(tester, 'Cancel');

      expect(find.byType(AlertDialog), findsNothing);
      expect(find.text('Quote sent to customer'), findsNothing);
      expect(repo.calls, [false]);
    });

    testWidgets('confirmed resend that turns out mixed is blocked, not re-asked', (
      tester,
    ) async {
      // Lines edited elsewhere between the first try and the confirmed one.
      final repo = _FakeQuotesRepository([_allZero, _mixed]);
      await _pump(tester, repo);

      await _tapText(tester, 'Send Quote to Customer');
      await _tapText(tester, 'Send courtesy quote');

      expect(find.text('Not priced yet'), findsOneWidget);
      expect(find.text('Courtesy quote'), findsNothing);
      expect(repo.calls, [false, true]);
    });

    testWidgets('a payload without allZero is treated as blocked', (
      tester,
    ) async {
      const unknown = ApiException(
        statusCode: 422,
        code: 'QUOTE_UNPRICED_ITEMS',
        message: 'server wording',
      );
      final repo = _FakeQuotesRepository([unknown]);
      await _pump(tester, repo);

      await _tapText(tester, 'Send Quote to Customer');

      expect(find.text('Not priced yet'), findsOneWidget);
      expect(find.text('Courtesy quote'), findsNothing);
      expect(repo.calls, [false]);
    });

    testWidgets('other send errors keep their existing message', (
      tester,
    ) async {
      const noJob = ApiException(
        statusCode: 422,
        code: 'QUOTE_REQUIRES_JOB',
        message: 'server wording',
      );
      final repo = _FakeQuotesRepository([noJob]);
      await _pump(tester, repo);

      await _tapText(tester, 'Send Quote to Customer');

      expect(find.text('Connect this quote to a job first'), findsOneWidget);
      expect(find.byType(AlertDialog), findsNothing);
    });
  });
}
