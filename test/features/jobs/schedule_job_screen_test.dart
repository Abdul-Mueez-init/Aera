import 'package:aera/core/network/api_client.dart';
import 'package:aera/features/customers/data/customers_repository.dart';
import 'package:aera/features/jobs/data/jobs_repository.dart';
import 'package:aera/features/jobs/providers/jobs_provider.dart';
import 'package:aera/features/jobs/schedule_job_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';

class _MockJobsRepository extends JobsRepository {
  _MockJobsRepository({required this.job, required this.technicians})
    : super(ApiClient());

  final Job job;
  final List<Technician> technicians;

  bool assignCalled = false;
  String? assignedTechId;
  bool scheduleCalled = false;
  DateTime? scheduledStart;
  bool? wasReschedule;

  @override
  Future<Job> getJob(String id) async => job;

  @override
  Future<List<Technician>> listTechnicians() async => technicians;

  @override
  Future<JobMutationResult> assignTechnician(
    String jobId,
    String? technicianId,
  ) async {
    assignCalled = true;
    assignedTechId = technicianId;
    return JobMutationResult(job: job, warnings: const []);
  }

  @override
  Future<JobMutationResult> scheduleJob(
    String jobId, {
    required DateTime scheduledStart,
    required DateTime scheduledEnd,
    bool reschedule = false,
  }) async {
    scheduleCalled = true;
    this.scheduledStart = scheduledStart;
    wasReschedule = reschedule;
    return JobMutationResult(job: job, warnings: const []);
  }
}

Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 6; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

const _currentTech = Technician(
  id: 'tech-1',
  firstName: 'Ann',
  lastName: 'Lee',
);
const _otherTech = Technician(id: 'tech-2', firstName: 'Cal', lastName: 'Roe');

/// SCHEDULED ten days out at 10:30, which matches no arrival window and is
/// outside the five default day chips.
Job _scheduledJob() {
  final now = DateTime.now();
  return Job(
    id: 'job-123',
    jobNumber: 42,
    status: 'SCHEDULED',
    priority: 'NORMAL',
    serviceType: 'AC Repair',
    problemDescription: 'No cooling',
    scheduledStart: DateTime(now.year, now.month, now.day + 10, 10, 30),
    scheduledEnd: DateTime(now.year, now.month, now.day + 10, 12),
    assignedTechnician: _currentTech,
    customer: const JobCustomer(
      id: 'cust-1',
      firstName: 'Alice',
      lastName: 'Smith',
    ),
    serviceAddress: const ServiceAddress(
      id: 'addr-1',
      label: 'Home',
      line1: '100 Main St',
      city: 'Austin',
      region: 'TX',
      postalCode: '78701',
      countryCode: 'US',
    ),
    createdAt: now,
    updatedAt: now,
  );
}

Future<_MockJobsRepository> _pumpReschedule(WidgetTester tester) async {
  tester.view.physicalSize = const Size(800, 2400);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);

  final repo = _MockJobsRepository(
    job: _scheduledJob(),
    technicians: [_currentTech, _otherTech],
  );
  final router = GoRouter(
    routes: [
      GoRoute(
        path: '/',
        builder: (_, _) => const Scaffold(body: Text('BOARD')),
      ),
      GoRoute(
        path: '/schedule-job',
        builder: (_, _) => const ScheduleJobScreen(jobId: 'job-123'),
      ),
    ],
  );
  addTearDown(router.dispose);

  await tester.pumpWidget(
    ProviderScope(
      overrides: [jobsRepositoryProvider.overrideWithValue(repo)],
      child: MaterialApp.router(routerConfig: router),
    ),
  );
  router.push('/schedule-job');
  await _settle(tester);
  return repo;
}

void main() {
  testWidgets('reschedule: confirming unchanged moves nothing', (tester) async {
    final repo = await _pumpReschedule(tester);

    expect(find.text('Reschedule Job'), findsOneWidget);
    expect(find.text('Time stays the same'), findsOneWidget);
    await tester.tap(find.text('Confirm Reschedule'));
    await _settle(tester);

    expect(repo.assignCalled, isFalse);
    expect(repo.scheduleCalled, isFalse);
    expect(find.text('BOARD'), findsOneWidget);
  });

  testWidgets('reschedule: a tapped window is sent as the new time', (
    tester,
  ) async {
    final repo = await _pumpReschedule(tester);

    await tester.tap(find.text('14:00 - 16:00'));
    await tester.pump();
    await tester.tap(find.text('Confirm Reschedule'));
    await _settle(tester);

    expect(repo.scheduleCalled, isTrue);
    expect(repo.wasReschedule, isTrue);
    expect(repo.scheduledStart!.hour, 14);
    expect(repo.scheduledStart!.day, _scheduledJob().scheduledStart!.day);
    expect(repo.assignCalled, isFalse);
  });

  testWidgets('reschedule: changing only the technician keeps the time', (
    tester,
  ) async {
    final repo = await _pumpReschedule(tester);

    await tester.tap(find.text('Cal Roe'));
    await tester.pump();
    await tester.tap(find.text('Confirm Reschedule'));
    await _settle(tester);

    expect(repo.assignedTechId, 'tech-2');
    expect(repo.scheduleCalled, isFalse);
  });

  final testJob = Job(
    id: 'job-123',
    jobNumber: 42,
    status: 'NEW',
    priority: 'HIGH',
    serviceType: 'AC Repair',
    problemDescription: 'AC blowing warm air',
    customer: const JobCustomer(
      id: 'cust-1',
      firstName: 'Alice',
      lastName: 'Smith',
    ),
    serviceAddress: const ServiceAddress(
      id: 'addr-1',
      label: 'Home',
      line1: '100 Main St',
      city: 'Austin',
      region: 'TX',
      postalCode: '78701',
      countryCode: 'US',
    ),
    createdAt: DateTime.now(),
    updatedAt: DateTime.now(),
  );

  const testTech = Technician(
    id: 'tech-99',
    firstName: 'Bob',
    lastName: 'Vance',
  );

  testWidgets(
    'Area L #3: scheduling without selecting technician shows clear error',
    (tester) async {
      tester.view.physicalSize = const Size(1080, 2400);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(() {
        tester.view.resetPhysicalSize();
        tester.view.resetDevicePixelRatio();
      });

      final mockRepo = _MockJobsRepository(
        job: testJob,
        technicians: [testTech],
      );

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            jobsRepositoryProvider.overrideWithValue(mockRepo),
            jobDetailProvider(
              'job-123',
            ).overrideWith((ref) => Future.value(testJob)),
            techniciansProvider.overrideWith((ref) => Future.value([testTech])),
          ],
          child: const MaterialApp(home: ScheduleJobScreen(jobId: 'job-123')),
        ),
      );

      await tester.pumpAndSettle();

      // Verify screen rendered
      expect(find.text('Schedule Dispatch'), findsOneWidget);
      final buttonFinder = find.text('Confirm Dispatch & Alert Crew');
      expect(buttonFinder, findsOneWidget);

      // Tap confirm without selecting technician
      await tester.tap(buttonFinder);
      await tester.pumpAndSettle();

      // Clear snackbar message shown
      expect(
        find.text('Select a technician before dispatching'),
        findsOneWidget,
      );
      expect(mockRepo.assignCalled, isFalse);
      expect(mockRepo.scheduleCalled, isFalse);
    },
  );

  testWidgets(
    'Area L #3: selecting technician assigns AND schedules without error',
    (tester) async {
      tester.view.physicalSize = const Size(1080, 2400);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(() {
        tester.view.resetPhysicalSize();
        tester.view.resetDevicePixelRatio();
      });

      final mockRepo = _MockJobsRepository(
        job: testJob,
        technicians: [testTech],
      );

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            jobsRepositoryProvider.overrideWithValue(mockRepo),
            jobDetailProvider(
              'job-123',
            ).overrideWith((ref) => Future.value(testJob)),
            techniciansProvider.overrideWith((ref) => Future.value([testTech])),
          ],
          child: const MaterialApp(home: ScheduleJobScreen(jobId: 'job-123')),
        ),
      );

      await tester.pumpAndSettle();

      // Select the technician
      final techFinder = find.text('Bob Vance');
      expect(techFinder, findsOneWidget);
      await tester.tap(techFinder);
      await tester.pumpAndSettle();

      // Tap Confirm
      final buttonFinder = find.text('Confirm Dispatch & Alert Crew');
      await tester.tap(buttonFinder);
      await tester.pumpAndSettle();

      // Both assign and schedule were called in order
      expect(mockRepo.assignCalled, isTrue);
      expect(mockRepo.assignedTechId, 'tech-99');
      expect(mockRepo.scheduleCalled, isTrue);
    },
  );
}
