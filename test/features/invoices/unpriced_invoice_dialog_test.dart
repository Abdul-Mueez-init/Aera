import 'dart:convert';

import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/network/api_response.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/customers/data/customers_repository.dart'
    show PageMeta;
import 'package:aera/features/invoices/create_invoice_screen.dart';
import 'package:aera/features/invoices/data/invoices_repository.dart';
import 'package:aera/features/jobs/data/jobs_repository.dart';
import 'package:aera/features/jobs/job_detail_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

Map<String, dynamic> _job() => {
  'id': 'job-1',
  'jobNumber': 101,
  'serviceType': 'AC repair',
  'problemDescription': 'No cooling',
  'status': 'COMPLETED',
  'type': 'REPAIR',
  'customer': {'id': 'c-1', 'firstName': 'Jim', 'lastName': 'Halpert'},
  'serviceAddress': {'id': 'addr-1'},
  'parts': <Map<String, dynamic>>[],
  'invoices': <Map<String, dynamic>>[],
};

class _FakeJobsRepository extends JobsRepository {
  _FakeJobsRepository() : super(ApiClient(baseUrl: 'http://test.local'));

  @override
  Future<Job> getJob(String jobId) async => JobsRepository.parseJob(_job());

  @override
  Future<PaginatedJobs> listJobs({
    int page = 1,
    int pageSize = 20,
    String? status,
    String? priority,
  }) async => PaginatedJobs(
    items: [JobsRepository.parseJob(_job())],
    meta: const PageMeta(page: 1, pageSize: 100, total: 1, pageCount: 1),
  );

  @override
  Future<List<JobChangeRequest>> listChangeRequests(String jobId) async =>
      const [];

  @override
  Future<List<JobFinding>> listFindings(String jobId) async => const [];

  @override
  Future<PortalAccessStatus?> getPortalAccess(String jobId) async => null;
}

class _FakeInvoicesRepository extends InvoicesRepository {
  _FakeInvoicesRepository(this.error)
    : super(ApiClient(baseUrl: 'http://test.local'));

  final ApiException error;
  final List<bool?> calls = [];

  @override
  Future<Invoice> generateFromJob(String jobId, {bool? allowZeroAmount}) async {
    calls.add(allowZeroAmount);
    throw error;
  }
}

const _unpriced = ApiException(
  statusCode: 422,
  code: 'INVOICE_UNPRICED_ITEMS',
  message: 'server wording',
  details: {
    'items': [
      {'id': 'p1', 'kind': 'JOB_PART', 'name': 'Fuse'},
      {'id': 'c1', 'kind': 'AUTHORIZATION', 'name': 'Duct damage'},
    ],
  },
);

const _zero = ApiException(
  statusCode: 422,
  code: 'INVOICE_ZERO_AMOUNT',
  message: 'server wording',
);

Future<void> _pump(
  WidgetTester tester,
  _FakeInvoicesRepository invoices,
  Widget screen, {
  String role = 'OWNER',
}) async {
  tester.view.physicalSize = const Size(800, 2600);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  final router = GoRouter(
    routes: [
      GoRoute(path: '/', builder: (_, _) => screen),
      GoRoute(
        path: '/job-pricing/:jobId',
        builder: (_, state) =>
            Scaffold(body: Text('pricing ${state.pathParameters['jobId']}')),
      ),
    ],
  );
  addTearDown(router.dispose);
  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        jobsRepositoryProvider.overrideWithValue(_FakeJobsRepository()),
        invoicesRepositoryProvider.overrideWithValue(invoices),
        currentRoleProvider.overrideWithValue(role),
        currentUserProvider.overrideWithValue(null),
        currentCompanyProvider.overrideWithValue(null),
      ],
      child: MaterialApp.router(routerConfig: router),
    ),
  );
  for (var i = 0; i < 20; i++) {
    await tester.pump(const Duration(milliseconds: 50));
  }
}

Future<void> _tapText(WidgetTester tester, String text) async {
  await tester.tap(find.text(text).last);
  for (var i = 0; i < 20; i++) {
    await tester.pump(const Duration(milliseconds: 50));
  }
}

void main() {
  test('a 422 carries the server payload into ApiException.details', () async {
    final client = ApiClient(
      baseUrl: 'http://test.local',
      client: MockClient(
        (_) async => http.Response(
          jsonEncode({
            'error': {'code': 'INVOICE_UNPRICED_ITEMS', 'message': 'm'},
            'data': _unpriced.details,
          }),
          422,
        ),
      ),
    );

    await expectLater(
      client.post('/api/v1/invoices/from-job/job-1'),
      throwsA(
        isA<ApiException>().having(
          (e) => e.details,
          'details',
          _unpriced.details,
        ),
      ),
    );
  });

  const entryPoints = <String, Widget>{
    'job detail': JobDetailScreen(jobId: 'job-1'),
    'create invoice': CreateInvoiceScreen(initialJobId: 'job-1'),
  };

  for (final entry in entryPoints.entries) {
    group(entry.key, () {
      testWidgets('lists unpriced names; Price items opens pricing', (
        tester,
      ) async {
        final invoices = _FakeInvoicesRepository(_unpriced);
        await _pump(tester, invoices, entry.value);

        await _tapText(tester, 'Generate Invoice');

        expect(find.text('Not priced yet'), findsOneWidget);
        expect(find.text('• Fuse'), findsOneWidget);
        expect(find.text('• Duct damage'), findsOneWidget);
        expect(
          find.text('Price these first, then generate the invoice.'),
          findsOneWidget,
        );
        expect(find.textContaining('INVOICE_'), findsNothing);
        expect(find.text('server wording'), findsNothing);

        await _tapText(tester, 'Price items');

        expect(find.text('pricing job-1'), findsOneWidget);
        expect(invoices.calls.length, 1);
      });

      testWidgets('Cancel does nothing', (tester) async {
        final invoices = _FakeInvoicesRepository(_unpriced);
        await _pump(tester, invoices, entry.value);

        await _tapText(tester, 'Generate Invoice');
        await _tapText(tester, 'Cancel');

        expect(find.byType(AlertDialog), findsNothing);
        expect(find.text('pricing job-1'), findsNothing);
        expect(invoices.calls.length, 1);
      });
    });
  }

  testWidgets('zero-amount flow is unchanged', (tester) async {
    final invoices = _FakeInvoicesRepository(_zero);
    await _pump(tester, invoices, const JobDetailScreen(jobId: 'job-1'));

    await _tapText(tester, 'Generate Invoice');

    expect(find.text('Zero-Cost Invoice Confirmation'), findsOneWidget);
    expect(find.text('Not priced yet'), findsNothing);
  });

  testWidgets('a technician has no Generate Invoice button', (tester) async {
    await _pump(
      tester,
      _FakeInvoicesRepository(_unpriced),
      const JobDetailScreen(jobId: 'job-1'),
      role: 'TECHNICIAN',
    );

    expect(find.text('Generate Invoice'), findsNothing);
  });
}
