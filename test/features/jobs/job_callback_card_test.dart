import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/network/api_response.dart';
import 'package:aera/features/customers/data/customers_repository.dart';
import 'package:aera/features/jobs/data/jobs_repository.dart';
import 'package:aera/features/jobs/providers/jobs_provider.dart';
import 'package:aera/features/jobs/widgets/callback_job_picker.dart';
import 'package:aera/features/jobs/widgets/job_callback_card.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

Job _job(String id, int number, {String status = 'NEW', String? callbackOf}) =>
    Job(
      id: id,
      jobNumber: number,
      status: status,
      priority: 'NORMAL',
      serviceType: 'AC Repair',
      problemDescription: 'problem',
      callbackOfJobId: callbackOf,
      customer: const JobCustomer(
        id: 'cust-1',
        firstName: 'Alice',
        lastName: 'Smith',
      ),
      serviceAddress: const ServiceAddress(
        id: 'addr-1',
        label: 'Home',
        line1: '1 Main St',
        city: 'Austin',
        countryCode: 'US',
      ),
      createdAt: DateTime(2026, 1, 1),
      updatedAt: DateTime(2026, 1, 1),
    );

class _FakeJobsRepository extends JobsRepository {
  _FakeJobsRepository({this.error}) : super(ApiClient());

  final ApiException? error;
  final calls = <(String, String?)>[];

  @override
  Future<Job> updateJobCallback(String jobId, String? callbackOfJobId) async {
    calls.add((jobId, callbackOfJobId));
    if (error != null) throw error!;
    return _job(jobId, 1, callbackOf: callbackOfJobId);
  }
}

class _FakeCustomersRepository extends CustomersRepository {
  _FakeCustomersRepository() : super(ApiClient());

  @override
  Future<PaginatedCustomerJobs> getCustomerJobs(
    String customerId, {
    int page = 1,
    int pageSize = 20,
  }) async => PaginatedCustomerJobs(
    items: [
      CustomerJob(
        id: 'job-old',
        jobNumber: 42,
        serviceType: 'AC Repair',
        problemDescription: 'p',
        priority: 'NORMAL',
        status: 'COMPLETED',
        completedAt: DateTime(2026, 3, 3),
        createdAt: DateTime(2026, 1, 1),
      ),
      CustomerJob(
        id: 'job-open',
        jobNumber: 50,
        serviceType: 'Tune-up',
        problemDescription: 'p',
        priority: 'NORMAL',
        status: 'IN_PROGRESS',
        createdAt: DateTime(2026, 2, 1),
      ),
    ],
    meta: const PageMeta(page: 1, pageSize: 50, total: 2, pageCount: 1),
  );
}

class _CapturingClient extends ApiClient {
  String? path;
  Object? body;

  @override
  Future<dynamic> patch(
    String path, {
    dynamic body,
    Map<String, String>? headers,
    Duration? timeout,
  }) async {
    this.path = path;
    this.body = body;
    return {
      'id': 'job-cur',
      'jobNumber': 1,
      'createdAt': '2026-01-01T00:00:00.000Z',
      'updatedAt': '2026-01-01T00:00:00.000Z',
      'customer': {'id': 'cust-1', 'firstName': 'A', 'lastName': 'B'},
      'serviceAddress': {'id': 'addr-1'},
    };
  }
}

void main() {
  group('canEditJobCallback', () {
    test('office roles on open jobs only', () {
      expect(canEditJobCallback(role: 'OWNER', status: 'NEW'), isTrue);
      expect(
        canEditJobCallback(role: 'DISPATCHER', status: 'SCHEDULED'),
        isTrue,
      );
      expect(canEditJobCallback(role: 'TECHNICIAN', status: 'NEW'), isFalse);
      expect(canEditJobCallback(role: null, status: 'NEW'), isFalse);
      expect(canEditJobCallback(role: 'OWNER', status: 'COMPLETED'), isFalse);
      expect(canEditJobCallback(role: 'OWNER', status: 'CANCELLED'), isFalse);
    });
  });

  group('Job / repository', () {
    test('Job.fromJson reads callbackOfJobId; absent stays null', () {
      final base = {
        'id': 'j',
        'customer': {'id': 'c'},
        'serviceAddress': {'id': 'a'},
      };
      expect(
        Job.fromJson({...base, 'callbackOfJobId': 'x'}).callbackOfJobId,
        'x',
      );
      expect(Job.fromJson(base).callbackOfJobId, isNull);
    });

    test(
      'updateJobCallback PATCHes the key explicitly, null included',
      () async {
        final client = _CapturingClient();
        final repo = JobsRepository(client);
        await repo.updateJobCallback('job-cur', null);
        expect(client.path, '/api/v1/jobs/job-cur');
        expect(client.body, {'callbackOfJobId': null});
        await repo.updateJobCallback('job-cur', 'job-old');
        expect(client.body, {'callbackOfJobId': 'job-old'});
      },
    );
  });

  group('JobCallbackCard', () {
    Future<_FakeJobsRepository> pump(
      WidgetTester tester,
      Job job, {
      ApiException? error,
    }) async {
      tester.view.physicalSize = const Size(1080, 2400);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(() {
        tester.view.resetPhysicalSize();
        tester.view.resetDevicePixelRatio();
      });
      final repo = _FakeJobsRepository(error: error);
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            jobsRepositoryProvider.overrideWithValue(repo),
            customersRepositoryProvider.overrideWithValue(
              _FakeCustomersRepository(),
            ),
            jobDetailProvider(
              'job-old',
            ).overrideWith((ref) => Future.value(_job('job-old', 42))),
          ],
          child: MaterialApp(
            home: Scaffold(
              body: SingleChildScrollView(child: JobCallbackCard(job: job)),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      return repo;
    }

    testWidgets('not a callback: offers to link, no Clear', (tester) async {
      await pump(tester, _job('job-cur', 9));
      expect(find.text('Not a callback'), findsOneWidget);
      expect(find.text('Link an earlier job'), findsOneWidget);
      expect(find.text('Clear'), findsNothing);
    });

    testWidgets('linked: shows Callback of #N with Change and Clear', (
      tester,
    ) async {
      await pump(tester, _job('job-cur', 9, callbackOf: 'job-old'));
      expect(find.text('Callback of #42'), findsOneWidget);
      expect(find.text('Change'), findsOneWidget);
      expect(find.text('Clear'), findsOneWidget);
    });

    testWidgets('Clear sends null', (tester) async {
      final repo = await pump(
        tester,
        _job('job-cur', 9, callbackOf: 'job-old'),
      );
      await tester.tap(find.text('Clear'));
      await tester.pumpAndSettle();
      expect(repo.calls, [('job-cur', null)]);
      expect(find.text('Callback link removed'), findsOneWidget);
    });

    testWidgets('link: lists only completed jobs, choosing one sends its id', (
      tester,
    ) async {
      final repo = await pump(tester, _job('job-cur', 9));
      await tester.tap(find.text('Link an earlier job'));
      await tester.pumpAndSettle();
      await tester.tap(find.text(callbackNoneLabel));
      await tester.pumpAndSettle();
      expect(find.textContaining('#50'), findsNothing); // in progress
      await tester.tap(find.text('#42 · Mar 3, 2026 · AC Repair'));
      await tester.pumpAndSettle();
      expect(repo.calls, [('job-cur', 'job-old')]);
      expect(find.text('Callback link saved'), findsOneWidget);
    });

    testWidgets('change: picking "No" in the list clears the link', (
      tester,
    ) async {
      final repo = await pump(
        tester,
        _job('job-cur', 9, callbackOf: 'job-old'),
      );
      await tester.tap(find.text('Change'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('#42 · Mar 3, 2026 · AC Repair'));
      await tester.pumpAndSettle();
      await tester.tap(find.text(callbackNoneLabel).last);
      await tester.pumpAndSettle();
      expect(repo.calls, [('job-cur', null)]);
    });

    testWidgets('server error shows plain words and keeps the card usable', (
      tester,
    ) async {
      final repo = await pump(
        tester,
        _job('job-cur', 9, callbackOf: 'job-old'),
        error: const ApiException(
          statusCode: 422,
          code: 'JOB_CALLBACK_NOT_FOUND',
          message: 'The earlier job was not found',
        ),
      );
      await tester.tap(find.text('Clear'));
      await tester.pumpAndSettle();
      expect(repo.calls, hasLength(1));
      expect(
        find.text("We couldn't find that earlier job. Please pick it again."),
        findsOneWidget,
      );
      expect(find.text('Callback of #42'), findsOneWidget);
    });
  });
}
