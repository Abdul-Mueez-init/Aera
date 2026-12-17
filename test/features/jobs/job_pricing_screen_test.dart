import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/network/api_response.dart';
import 'package:aera/core/router/route_guard.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/jobs/data/jobs_repository.dart';
import 'package:aera/features/jobs/job_detail_screen.dart';
import 'package:aera/features/jobs/job_pricing_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

Map<String, dynamic> _part(String id, String name, {String? price}) => {
  'id': id,
  'name': name,
  'quantity': '2',
  'currency': 'USD',
  'unitPriceMinor': price,
};

Map<String, dynamic> _change(String id, String reason, {String? status}) => {
  'id': id,
  'reason': reason,
  'description': 'More work',
  'currency': 'USD',
  'status': status ?? 'OPEN',
  'estimatedPriceMinor': null,
};

class _FakeJobsRepository extends JobsRepository {
  _FakeJobsRepository({
    this.parts = const [],
    this.changes = const [],
    this.invoiced = false,
  }) : super(ApiClient(baseUrl: 'http://test.local'));

  final List<Map<String, dynamic>> parts;
  final List<Map<String, dynamic>> changes;
  final bool invoiced;
  Object? saveError;
  bool loadFails = false;
  final List<(String, int)> saved = [];

  @override
  Future<Job> getJob(String jobId) async {
    if (loadFails) {
      throw const ApiException(statusCode: 500, code: 'X', message: 'x');
    }
    return JobsRepository.parseJob({
      'id': 'job-1',
      'jobNumber': 101,
      'serviceType': 'AC repair',
      'problemDescription': 'No cooling',
      'status': 'COMPLETED',
      'type': 'REPAIR',
      'customer': {'id': 'c-1', 'firstName': 'Jim', 'lastName': 'Halpert'},
      'serviceAddress': {'id': 'addr-1'},
      'parts': parts,
      'invoices': [
        if (invoiced) {'id': 'inv-1', 'invoiceNumber': 'INV-1'},
      ],
    });
  }

  @override
  Future<List<JobChangeRequest>> listChangeRequests(String jobId) async =>
      changes.map(JobChangeRequest.fromJson).toList();

  @override
  Future<List<JobFinding>> listFindings(String jobId) async => const [];

  @override
  Future<PortalAccessStatus?> getPortalAccess(String jobId) async => null;

  @override
  Future<void> priceJobPart(String jobId, String partId, int minor) async {
    final error = saveError;
    if (error != null) throw error;
    saved.add((partId, minor));
    parts.firstWhere((p) => p['id'] == partId)['unitPriceMinor'] = '$minor';
  }

  @override
  Future<void> priceChangeRequest(String jobId, String id, int minor) async {
    final error = saveError;
    if (error != null) throw error;
    saved.add((id, minor));
    changes.firstWhere((c) => c['id'] == id)['estimatedPriceMinor'] = '$minor';
  }
}

Future<void> _pump(
  WidgetTester tester,
  _FakeJobsRepository repo, {
  Widget screen = const JobPricingScreen(jobId: 'job-1'),
  String role = 'OWNER',
}) async {
  tester.view.physicalSize = const Size(800, 2600);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        jobsRepositoryProvider.overrideWithValue(repo),
        currentRoleProvider.overrideWithValue(role),
        currentUserProvider.overrideWithValue(null),
        currentCompanyProvider.overrideWithValue(null),
      ],
      child: MaterialApp(home: screen),
    ),
  );
  await tester.pumpAndSettle();
}

Future<void> _enterAndSave(WidgetTester tester, String price) async {
  await tester.enterText(find.byType(TextField), price);
  await tester.tap(find.text('Save'));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 500));
}

void main() {
  testWidgets('unpriced items get a field, priced ones are read-only', (
    tester,
  ) async {
    await _pump(
      tester,
      _FakeJobsRepository(
        parts: [_part('p1', 'Fuse'), _part('p2', 'Coil', price: '4500')],
        changes: [
          _change('c1', 'Duct damage'),
          _change('c2', 'Old request', status: 'DECLINED'),
        ],
      ),
    );

    expect(find.byType(TextField), findsNWidgets(2));
    expect(find.text('USD 45.00'), findsOneWidget);
    expect(find.text('Duct damage'), findsOneWidget);
    expect(find.text('Old request'), findsNothing);
  });

  testWidgets('saving a part price sends cents and locks the row', (
    tester,
  ) async {
    final repo = _FakeJobsRepository(parts: [_part('p1', 'Fuse')]);
    await _pump(tester, repo);

    await _enterAndSave(tester, '25.50');

    expect(repo.saved, [('p1', 2550)]);
    expect(find.text('Price saved.'), findsOneWidget);
    expect(find.text('USD 25.50'), findsOneWidget);
    expect(find.byType(TextField), findsNothing);
  });

  testWidgets('saving a change request price sends cents', (tester) async {
    final repo = _FakeJobsRepository(changes: [_change('c1', 'Duct damage')]);
    await _pump(tester, repo);

    await _enterAndSave(tester, '150');

    expect(repo.saved, [('c1', 15000)]);
    expect(find.text('USD 150.00'), findsOneWidget);
  });

  testWidgets('an empty price is not sent', (tester) async {
    final repo = _FakeJobsRepository(parts: [_part('p1', 'Fuse')]);
    await _pump(tester, repo);

    await _enterAndSave(tester, '');

    expect(repo.saved, isEmpty);
    expect(find.text('Enter a valid price.'), findsOneWidget);
  });

  const failures = {
    'JOB_ALREADY_INVOICED': 'This job already has an invoice.',
    'CHANGE_REQUEST_NOT_OPEN': 'This request is no longer open.',
    'SOMETHING_ELSE': "Couldn't save the price. Try again.",
  };
  for (final failure in failures.entries) {
    testWidgets('${failure.key} reads as plain words', (tester) async {
      final repo = _FakeJobsRepository(parts: [_part('p1', 'Fuse')])
        ..saveError = ApiException(
          statusCode: 409,
          code: failure.key,
          message: 'server wording',
        );
      await _pump(tester, repo);

      await _enterAndSave(tester, '10');

      expect(find.text(failure.value), findsOneWidget);
      expect(find.textContaining(failure.key), findsNothing);
      expect(find.text('server wording'), findsNothing);
    });
  }

  testWidgets('an invoiced job shows parts read-only', (tester) async {
    await _pump(
      tester,
      _FakeJobsRepository(parts: [_part('p1', 'Fuse')], invoiced: true),
    );

    expect(find.byType(TextField), findsNothing);
    expect(find.text('Not priced yet'), findsOneWidget);
    expect(find.text('This job already has an invoice.'), findsOneWidget);
  });

  testWidgets('no items: nothing to price', (tester) async {
    await _pump(tester, _FakeJobsRepository());

    expect(find.text('Nothing to price.'), findsOneWidget);
  });

  testWidgets('a failed load can be retried', (tester) async {
    final repo = _FakeJobsRepository()..loadFails = true;
    await _pump(tester, repo);
    expect(find.text("Couldn't load prices."), findsOneWidget);

    repo.loadFails = false;
    await tester.tap(find.text('Try again'));
    await tester.pumpAndSettle();

    expect(find.text('Nothing to price.'), findsOneWidget);
  });

  for (final role in ['OWNER', 'DISPATCHER', 'TECHNICIAN']) {
    testWidgets('job detail Price items button: $role', (tester) async {
      await _pump(
        tester,
        _FakeJobsRepository(),
        screen: const JobDetailScreen(jobId: 'job-1'),
        role: role,
      );

      expect(
        find.text('Price items'),
        role == 'TECHNICIAN' ? findsNothing : findsOneWidget,
      );
    });
  }

  test('a technician may not open the pricing route', () {
    expect(isTechnicianAllowedPath('/job-pricing/job-1'), isFalse);
  });
}
