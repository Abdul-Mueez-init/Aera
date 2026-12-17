import 'package:aera/core/network/api_client.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/jobs/data/jobs_repository.dart';
import 'package:aera/features/jobs/job_detail_screen.dart';
import 'package:aera/features/jobs/job_price_label.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

/// [price] is left out of the map entirely when `withKey` is false, which is
/// how technician responses arrive.
Map<String, dynamic> _part({Object? price, bool withKey = true}) => {
  'id': 'p-1',
  'name': 'Capacitor',
  'quantity': '2',
  'currency': 'USD',
  if (withKey) 'unitPriceMinor': price,
};

Map<String, dynamic> _changeRequest({Object? price, bool withKey = true}) => {
  'id': 'cr-1',
  'reason': 'Coil damage',
  'description': 'Replace the coil',
  'currency': 'USD',
  'status': 'OPEN',
  if (withKey) 'estimatedPriceMinor': price,
};

class _FakeJobsRepository extends JobsRepository {
  _FakeJobsRepository() : super(ApiClient(baseUrl: 'http://test.local'));

  @override
  Future<Job> getJob(String jobId) async => JobsRepository.parseJob({
    'id': 'job-1',
    'jobNumber': 101,
    'serviceType': 'AC repair',
    'problemDescription': 'No cooling',
    'status': 'COMPLETED',
    'type': 'REPAIR',
    'customer': {'id': 'c-1', 'firstName': 'Jim', 'lastName': 'Halpert'},
    'serviceAddress': {'id': 'addr-1'},
  });

  @override
  Future<List<JobFinding>> listFindings(String jobId) async => const [];

  @override
  Future<List<JobChangeRequest>> listChangeRequests(String jobId) async => [
    JobChangeRequest.fromJson(_changeRequest(withKey: false)),
  ];

  @override
  Future<PortalAccessStatus?> getPortalAccess(String jobId) async => null;
}

Future<void> _pumpDetail(WidgetTester tester, String role) async {
  tester.view.physicalSize = const Size(800, 2600);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        jobsRepositoryProvider.overrideWithValue(_FakeJobsRepository()),
        currentRoleProvider.overrideWithValue(role),
        currentUserProvider.overrideWithValue(null),
        currentCompanyProvider.overrideWithValue(null),
      ],
      child: const MaterialApp(home: JobDetailScreen(jobId: 'job-1')),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  group('JobPart price parsing', () {
    test('missing key stays null, with no total', () {
      final part = JobPart.fromJson(_part(withKey: false));

      expect(part.unitPriceMinor, isNull);
      expect(part.totalMinor, isNull);
    });

    test('explicit null stays null', () {
      expect(JobPart.fromJson(_part()).unitPriceMinor, isNull);
    });

    test('a real zero stays zero', () {
      final part = JobPart.fromJson(_part(price: '0'));

      expect(part.unitPriceMinor, 0);
      expect(part.totalMinor, 0);
    });

    test('a price is multiplied by quantity', () {
      expect(JobPart.fromJson(_part(price: '2500')).totalMinor, 5000);
    });
  });

  group('JobChangeRequest price parsing', () {
    test('missing key stays null', () {
      final cr = JobChangeRequest.fromJson(_changeRequest(withKey: false));

      expect(cr.estimatedPriceMinor, isNull);
    });

    test('explicit null stays null', () {
      final cr = JobChangeRequest.fromJson(_changeRequest());

      expect(cr.estimatedPriceMinor, isNull);
    });

    test('a price parses', () {
      final cr = JobChangeRequest.fromJson(_changeRequest(price: '15000'));

      expect(cr.estimatedPriceMinor, 15000);
    });
  });

  test('JobScopeItem without price keys stays null', () {
    final item = JobScopeItem.fromJson({
      'description': 'Replace capacitor',
      'quantity': '1',
    });

    expect(item.unitPriceMinor, isNull);
    expect(item.totalMinor, isNull);
  });

  test('jobPriceLabel separates unpriced from zero', () {
    expect(jobPriceLabel(null, 'USD'), 'Not priced yet');
    expect(jobPriceLabel(0, 'USD'), 'USD 0.00');
    expect(jobPriceLabel(15000, 'USD'), 'USD 150.00');
  });

  group('job detail with an unpriced change request', () {
    for (final role in ['OWNER', 'DISPATCHER']) {
      testWidgets('$role sees Not priced yet, never 0.00', (tester) async {
        await _pumpDetail(tester, role);

        expect(find.text('Coil damage — Not priced yet'), findsOneWidget);
        expect(find.textContaining('0.00'), findsNothing);
      });
    }

    testWidgets('technician sees no price text', (tester) async {
      await _pumpDetail(tester, 'TECHNICIAN');

      expect(find.text('Coil damage'), findsOneWidget);
      expect(find.textContaining('Not priced'), findsNothing);
      expect(find.textContaining('USD'), findsNothing);
    });
  });
}
