import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/network/api_response.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/calendar/calendar_screen.dart';
import 'package:aera/features/calendar/data/calendar_repository.dart';
import 'package:aera/features/jobs/data/jobs_repository.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';

const _ann = Technician(id: 'tech-1', firstName: 'Ann', lastName: 'Lee');
const _bob = Technician(id: 'tech-2', firstName: 'Bob', lastName: 'Vance');
const _title = 'Cara Diaz · AC Repair';

/// Stands in for the server: the fake jobs repo writes `assigned`, the fake
/// calendar repo reads it back, so a board refresh shows the true state.
class _Server {
  Technician assigned = _ann;
  String status = 'SCHEDULED';
}

class _FakeCalendarRepository extends CalendarRepository {
  _FakeCalendarRepository(this.server) : super(ApiClient());

  final _Server server;

  @override
  Future<ScheduleDay> getDaySchedule(DateTime date) async => ScheduleDay(
    date: '',
    jobs: [
      ScheduledJob(
        id: 'job-1',
        jobNumber: 7,
        serviceType: 'AC Repair',
        problemDescription: 'No cooling',
        priority: 'NORMAL',
        status: server.status,
        scheduledStart: DateTime(date.year, date.month, date.day, 9),
        scheduledEnd: DateTime(date.year, date.month, date.day, 11),
        customer: const JobCustomer(
          id: 'c-1',
          firstName: 'Cara',
          lastName: 'Diaz',
        ),
        serviceAddress: const ScheduleAddress(line1: '1 Main St'),
        assignedTechnician: server.assigned,
      ),
    ],
  );

  @override
  Future<WorkloadDay> getWorkload(DateTime date) async => const WorkloadDay(
    date: '',
    entries: [
      WorkloadEntry(technician: _ann, jobCount: 0),
      WorkloadEntry(technician: _bob, jobCount: 0),
    ],
  );
}

class _FakeJobsRepository extends JobsRepository {
  _FakeJobsRepository(this.server, {this.error, this.doubleBooked = false})
    : super(ApiClient());

  final _Server server;
  final ApiException? error;
  final bool doubleBooked;
  int assignCalls = 0;

  @override
  Future<List<Technician>> listTechnicians() async => const [_ann, _bob];

  @override
  Future<JobMutationResult> assignTechnician(
    String jobId,
    String? technicianId,
  ) async {
    assignCalls++;
    if (error != null) throw error!;
    server.assigned = _bob;
    return JobMutationResult(
      job: JobsRepository.parseJob({
        'id': jobId,
        'customer': {'id': 'c-1'},
        'serviceAddress': {'id': 'addr-1'},
      }),
      warnings: doubleBooked
          ? const [JobScheduleWarning(jobId: 'job-2', jobNumber: 8)]
          : const [],
    );
  }
}

Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 6; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

Future<_FakeJobsRepository> _pumpBoard(
  WidgetTester tester, {
  String role = 'OWNER',
  String status = 'SCHEDULED',
  ApiException? error,
  bool doubleBooked = false,
}) async {
  tester.view.physicalSize = const Size(800, 2000);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);

  final server = _Server()..status = status;
  final repo = _FakeJobsRepository(
    server,
    error: error,
    doubleBooked: doubleBooked,
  );
  final router = GoRouter(
    routes: [
      GoRoute(path: '/', builder: (_, _) => const CalendarScreen()),
      GoRoute(
        path: '/jobs/:id',
        builder: (_, _) => const Scaffold(body: Text('DETAIL')),
      ),
      GoRoute(
        path: '/schedule-job/:id',
        builder: (_, _) => const Scaffold(body: Text('SCHEDULE')),
      ),
    ],
  );
  addTearDown(router.dispose);

  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        calendarRepositoryProvider.overrideWithValue(
          _FakeCalendarRepository(server),
        ),
        jobsRepositoryProvider.overrideWithValue(repo),
        currentRoleProvider.overrideWithValue(role),
      ],
      child: MaterialApp.router(routerConfig: router),
    ),
  );
  await _settle(tester);
  return repo;
}

Future<void> _openLanes(WidgetTester tester) async {
  await tester.tap(find.text('Lanes'));
  await _settle(tester);
}

Future<void> _reassignToBob(WidgetTester tester) async {
  await tester.tap(find.text('Reassign'));
  await _settle(tester);
  await tester.tap(find.widgetWithText(ListTile, 'Bob Vance'));
  await _settle(tester);
}

Finder _inLane(String id) => find.descendant(
  of: find.byKey(ValueKey('lane-$id')),
  matching: find.text(_title),
);

void main() {
  testWidgets('owner reassigns in two taps and the card changes lane', (
    tester,
  ) async {
    final repo = await _pumpBoard(tester);
    await _openLanes(tester);
    expect(_inLane('tech-1'), findsOneWidget);

    await _reassignToBob(tester);

    expect(repo.assignCalls, 1);
    expect(_inLane('tech-2'), findsOneWidget);
    expect(_inLane('tech-1'), findsNothing);
    expect(find.text('Reassigned to Bob Vance'), findsOneWidget);
  });

  testWidgets('current technician is marked and picking them does nothing', (
    tester,
  ) async {
    final repo = await _pumpBoard(tester, role: 'DISPATCHER');

    await tester.tap(find.text('Reassign'));
    await _settle(tester);
    final current = find.widgetWithText(ListTile, 'Ann Lee');
    expect(
      find.descendant(of: current, matching: find.text('Current')),
      findsOneWidget,
    );
    await tester.tap(current);
    await _settle(tester);

    expect(repo.assignCalls, 0);
  });

  testWidgets('technician sees no quick actions in either view', (
    tester,
  ) async {
    await _pumpBoard(tester, role: 'TECHNICIAN');
    expect(find.text('Reassign'), findsNothing);
    expect(find.text('Reschedule'), findsNothing);

    await _openLanes(tester);
    expect(find.text('Reassign'), findsNothing);
    expect(find.text('Reschedule'), findsNothing);
  });

  testWidgets('no quick actions once the job is en route', (tester) async {
    await _pumpBoard(tester, status: 'EN_ROUTE');

    expect(find.text('Reassign'), findsNothing);
    expect(find.text('Reschedule'), findsNothing);
  });

  testWidgets('failed reassign leaves the board unchanged', (tester) async {
    await _pumpBoard(
      tester,
      error: const ApiException(
        statusCode: 422,
        code: 'JOB_INVALID_ASSIGNEE',
        message: 'Active technician not found',
      ),
    );
    await _openLanes(tester);

    await _reassignToBob(tester);

    expect(_inLane('tech-1'), findsOneWidget);
    expect(_inLane('tech-2'), findsNothing);
    expect(
      find.text('Could not reassign this job. Active technician not found'),
      findsOneWidget,
    );
  });

  testWidgets('double booking is shown in plain words', (tester) async {
    await _pumpBoard(tester, doubleBooked: true);

    await _reassignToBob(tester);

    expect(
      find.text('Heads up: Bob Vance already has a job at this time.'),
      findsOneWidget,
    );
  });

  testWidgets('reschedule is one 48dp tap and the card still opens detail', (
    tester,
  ) async {
    await _pumpBoard(tester);
    for (final label in ['Reassign', 'Reschedule']) {
      final button = find.ancestor(
        of: find.text(label),
        matching: find.bySubtype<TextButton>(),
      );
      expect(tester.getSize(button).height, greaterThanOrEqualTo(48));
    }

    await tester.tap(find.text('Reschedule'));
    await _settle(tester);
    expect(find.text('SCHEDULE'), findsOneWidget);

    GoRouter.of(tester.element(find.text('SCHEDULE'))).pop();
    await _settle(tester);
    await tester.tap(find.text(_title));
    await _settle(tester);
    expect(find.text('DETAIL'), findsOneWidget);
  });
}
