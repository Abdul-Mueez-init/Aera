import 'dart:convert';

import 'package:aera/core/network/api_client.dart';
import 'package:aera/features/quotes/data/quotes_repository.dart';
import 'package:aera/features/quotes/quote_detail_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

Map<String, dynamic> _quote({
  String status = 'APPROVED',
  String? jobId,
  String? serviceRequestId = 'r-1',
  String kind = 'REPAIR',
}) => {
  'id': 'q-1',
  'customerId': 'c-1',
  'jobId': jobId,
  'serviceRequestId': serviceRequestId,
  'kind': kind,
  'status': status,
  'subtotalMinor': '12500',
  'discountMinor': '0',
  'taxMinor': '0',
  'taxRateBps': 0,
  'totalMinor': '12500',
  'currency': 'USD',
  'createdAt': '2026-12-01T10:00:00.000Z',
  'updatedAt': '2026-12-01T10:00:00.000Z',
  'customer': {'id': 'c-1', 'firstName': 'Jim', 'lastName': 'Halpert'},
  'items': <dynamic>[],
};

Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 20; i++) {
    await tester.pump(const Duration(milliseconds: 50));
  }
}

/// Runs the real repository against a fake server. Returns the POSTed paths.
Future<List<String>> _pump(
  WidgetTester tester,
  Map<String, dynamic> quote, {
  http.Response? createResponse,
}) async {
  tester.view.physicalSize = const Size(800, 2600);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  final posts = <String>[];
  final repo = QuotesRepository(
    ApiClient(
      baseUrl: 'http://test.local',
      client: MockClient((request) async {
        if (request.method == 'POST') {
          posts.add(request.url.path);
          return createResponse!;
        }
        return http.Response(jsonEncode({'data': quote}), 200);
      }),
    ),
  );
  final router = GoRouter(
    routes: [
      GoRoute(
        path: '/',
        builder: (_, _) => const QuoteDetailScreen(quoteId: 'q-1'),
      ),
      GoRoute(
        path: '/jobs/:jobId',
        builder: (_, state) =>
            Scaffold(body: Text('Job page ${state.pathParameters['jobId']}')),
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
  return posts;
}

void main() {
  testWidgets('creates the job and opens it', (tester) async {
    final posts = await _pump(
      tester,
      _quote(),
      createResponse: http.Response(
        jsonEncode({
          'data': {
            'created': true,
            'job': {'id': 'job-9', 'jobNumber': 9, 'status': 'NEW'},
          },
        }),
        201,
      ),
    );

    await tester.tap(find.text('Create Job'));
    await _settle(tester);

    expect(posts, ['/api/v1/quotes/q-1/job']);
    expect(find.text('Job page job-9'), findsOneWidget);
  });

  testWidgets('shows why the job was refused and stays', (tester) async {
    await _pump(
      tester,
      _quote(),
      createResponse: http.Response(
        jsonEncode({
          'error': {
            'code': 'QUOTE_DEPOSIT_UNPAID',
            'message': 'The deposit for this quote has not been paid yet',
          },
        }),
        409,
      ),
    );

    await tester.tap(find.text('Create Job'));
    await _settle(tester);

    expect(
      find.text('The deposit for this quote has not been paid yet'),
      findsOneWidget,
    );
    expect(find.text('Create Job'), findsOneWidget);
  });

  final hidden = <String, Map<String, dynamic>>{
    'not approved': _quote(status: 'SENT'),
    'already has a job': _quote(jobId: 'job-1'),
    'no service request': _quote(serviceRequestId: null),
    'change order': _quote(kind: 'CHANGE_ORDER'),
  };
  for (final entry in hidden.entries) {
    testWidgets('no button when ${entry.key}', (tester) async {
      await _pump(tester, entry.value);

      expect(find.text('Quote Detail'), findsOneWidget);
      expect(find.text('Create Job'), findsNothing);
    });
  }
}
