import 'dart:io';

import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/widgets/aera_button.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/equipment/data/equipment_repository.dart';
import 'package:aera/features/jobs/data/jobs_repository.dart';
import 'package:aera/features/technician/complete_job_screen.dart';
import 'package:aera/features/technician/en_route_screen.dart';
import 'package:aera/features/technician/job_brief_screen.dart';
import 'package:aera/features/technician/outbox/job_outbox.dart';
import 'package:aera/features/technician/outbox/job_outbox_provider.dart';
import 'package:aera/features/technician/outbox/outbox_item.dart';
import 'package:aera/features/technician/outbox/outbox_store.dart';
import 'package:aera/features/technician/providers/technician_read_providers.dart';
import 'package:aera/features/technician/work_in_progress_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';

// UX clean-up pass: next action per status, big targets, no pricing, plain
// words, and queued status changes reflected on screen.

const _scope = 'user1_co1';

class _MemoryStore implements OutboxStore {
  _MemoryStore(this.items);

  List<OutboxItem> items;

  @override
  Future<List<OutboxItem>> load(String scope) async => List.of(items);

  @override
  Future<void> save(String scope, List<OutboxItem> next) async {
    items = List.of(next);
  }
}

class _FakeJobsRepository extends JobsRepository {
  _FakeJobsRepository(this.job, this.changeRequests)
    : super(ApiClient(baseUrl: 'http://test.local'));

  final Map<String, dynamic> job;
  final List<dynamic> changeRequests;

  @override
  Future<Object?> getJobJson(String jobId) async => job;

  @override
  Future<Object?> listFindingsJson(String jobId) async => const <dynamic>[];

  @override
  Future<Object?> listChangeRequestsJson(String jobId) async => changeRequests;
}

class _NoEquipmentRepository extends EquipmentRepository {
  _NoEquipmentRepository() : super(ApiClient(baseUrl: 'http://test.local'));

  @override
  Future<Object?> listForJobJson(String jobId) async => const {
    'items': <dynamic>[],
  };
}

Map<String, dynamic> _jobJson(
  String status, {
  List<dynamic> parts = const [],
  List<dynamic> photos = const [],
}) => {
  'id': 'job-1',
  'jobNumber': 101,
  'serviceType': 'AC repair',
  'problemDescription': 'No cooling',
  'status': status,
  'priority': 'HIGH',
  'type': 'REPAIR',
  'customer': {'id': 'c-1', 'firstName': 'Jim', 'lastName': 'Halpert'},
  'serviceAddress': {'id': 'addr-1'},
  'parts': parts,
  'photos': photos,
};

OutboxItem _statusItem(
  String status, {
  String jobId = 'job-1',
  OutboxItemStatus itemStatus = OutboxItemStatus.pending,
}) => OutboxItem(
  key: '$jobId-$status',
  jobId: jobId,
  jobLabel: '#101',
  kind: 'status',
  summary: 'Status change',
  method: 'POST',
  path: '/api/v1/jobs/$jobId/status',
  body: {'status': status},
  queuedAt: DateTime.now(),
  status: itemStatus,
  failureReason: itemStatus == OutboxItemStatus.failed
      ? OutboxFailureReason.rejected
      : null,
);

OutboxItem _completeItem() => OutboxItem(
  key: 'complete',
  jobId: 'job-1',
  jobLabel: '#101',
  kind: 'complete',
  summary: 'Job completed',
  method: 'POST',
  path: '/api/v1/jobs/job-1/complete',
  body: const {'summary': 'done', 'autoInvoice': false},
  queuedAt: DateTime.now(),
);

Future<void> _pump(
  WidgetTester tester,
  Widget screen, {
  required Map<String, dynamic> job,
  List<OutboxItem> queued = const [],
  List<dynamic> changeRequests = const [],
}) async {
  tester.view.physicalSize = const Size(800, 2600);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  final router = GoRouter(
    routes: [
      GoRoute(path: '/', builder: (_, _) => screen),
      GoRoute(
        path: '/technician/jobs/:jobId/en-route',
        builder: (_, _) => const Scaffold(body: Text('En route route')),
      ),
      GoRoute(
        path: '/technician/jobs/:jobId/work',
        builder: (_, _) => const Scaffold(body: Text('Work route')),
      ),
    ],
  );
  addTearDown(router.dispose);
  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        currentRoleProvider.overrideWithValue('TECHNICIAN'),
        jobsRepositoryProvider.overrideWithValue(
          _FakeJobsRepository(job, changeRequests),
        ),
        technicianReadCacheProvider.overrideWithValue(null),
        equipmentRepositoryProvider.overrideWithValue(_NoEquipmentRepository()),
        jobOutboxProvider.overrideWith(
          (ref) => JobOutbox(
            store: _MemoryStore(List.of(queued)),
            scope: _scope,
            send: (_) async => throw const SocketException('offline'),
          ),
        ),
      ],
      child: MaterialApp.router(routerConfig: router),
    ),
  );
  await tester.pumpAndSettle();
}

double _buttonHeight(WidgetTester tester, String text) => tester
    .getSize(
      find.ancestor(of: find.text(text), matching: find.byType(AeraButton)),
    )
    .height;

void main() {
  const brief = JobBriefScreen(jobId: 'job-1');
  const work = WorkInProgressScreen(jobId: 'job-1');
  const complete = CompleteJobScreen(jobId: 'job-1');

  group('job brief: next action', () {
    const expected = {
      'SCHEDULED': 'Start Job — En Route',
      'EN_ROUTE': 'Continue — En Route',
      'IN_PROGRESS': 'Continue Work',
      'WAITING_PARTS': 'Continue Work',
    };
    for (final entry in expected.entries) {
      testWidgets('${entry.key} offers "${entry.value}", 56dp', (tester) async {
        await _pump(tester, brief, job: _jobJson(entry.key));

        expect(find.text(entry.value), findsOneWidget);
        expect(_buttonHeight(tester, entry.value), 56);
      });
    }

    for (final status in ['COMPLETED', 'CANCELLED']) {
      testWidgets('$status offers no next action', (tester) async {
        await _pump(tester, brief, job: _jobJson(status));

        for (final label in expected.values) {
          expect(find.text(label), findsNothing);
        }
      });
    }

    testWidgets('Continue Work opens the work screen', (tester) async {
      await _pump(tester, brief, job: _jobJson('IN_PROGRESS'));

      await tester.tap(find.text('Continue Work'));
      await tester.pumpAndSettle();

      expect(find.text('Work route'), findsOneWidget);
    });

    testWidgets('Continue — En Route opens the en-route screen', (
      tester,
    ) async {
      await _pump(tester, brief, job: _jobJson('EN_ROUTE'));

      await tester.tap(find.text('Continue — En Route'));
      await tester.pumpAndSettle();

      expect(find.text('En route route'), findsOneWidget);
    });

    testWidgets('a queued EN_ROUTE is not offered a second time', (
      tester,
    ) async {
      await _pump(
        tester,
        brief,
        job: _jobJson('SCHEDULED'),
        queued: [_statusItem('EN_ROUTE')],
      );

      expect(find.text('Start Job — En Route'), findsNothing);
      expect(find.text('Continue — En Route'), findsOneWidget);
    });
  });

  group('work screen', () {
    testWidgets('every big action is on screen, Complete above the history', (
      tester,
    ) async {
      await _pump(tester, work, job: _jobJson('IN_PROGRESS'));

      for (final label in [
        'Add Evidence',
        'Log Part',
        'Add Note',
        'Add Finding',
        'Request Change',
        'Complete Job',
      ]) {
        expect(find.text(label), findsOneWidget);
      }
      final completeY = tester.getTopLeft(find.text('Complete Job')).dy;
      final historyY = tester
          .getTopLeft(find.textContaining('Equipment at this address'))
          .dy;
      expect(completeY, lessThan(historyY));
      expect(_buttonHeight(tester, 'Complete Job'), 56);
      expect(_buttonHeight(tester, 'Pause — Waiting on Parts'), 48);
    });

    testWidgets('Resume is a 56dp primary', (tester) async {
      await _pump(tester, work, job: _jobJson('WAITING_PARTS'));

      expect(_buttonHeight(tester, 'Resume Work'), 56);
      expect(find.text('WAITING ON PARTS'), findsOneWidget);
    });

    testWidgets('a queued pause shows Resume', (tester) async {
      await _pump(
        tester,
        work,
        job: _jobJson('IN_PROGRESS'),
        queued: [_statusItem('WAITING_PARTS')],
      );

      expect(find.text('Resume Work'), findsOneWidget);
      expect(find.text('Pause — Waiting on Parts'), findsNothing);
    });

    testWidgets('the last queued move wins', (tester) async {
      await _pump(
        tester,
        work,
        job: _jobJson('IN_PROGRESS'),
        queued: [_statusItem('WAITING_PARTS'), _statusItem('IN_PROGRESS')],
      );

      expect(find.text('Pause — Waiting on Parts'), findsOneWidget);
      expect(find.text('Resume Work'), findsNothing);
    });

    testWidgets('a failed move, or another job\'s move, changes nothing', (
      tester,
    ) async {
      await _pump(
        tester,
        work,
        job: _jobJson('IN_PROGRESS'),
        queued: [
          _statusItem('WAITING_PARTS', itemStatus: OutboxItemStatus.failed),
          _statusItem('WAITING_PARTS', jobId: 'job-2'),
        ],
      );

      expect(find.text('Pause — Waiting on Parts'), findsOneWidget);
      expect(find.text('Resume Work'), findsNothing);
    });

    testWidgets('a queued completion hides Complete Job', (tester) async {
      await _pump(
        tester,
        work,
        job: _jobJson('IN_PROGRESS'),
        queued: [_completeItem()],
      );

      expect(find.text('Complete Job'), findsNothing);
      expect(find.text('Pause — Waiting on Parts'), findsNothing);
    });

    testWidgets('no part or change-request prices', (tester) async {
      await _pump(
        tester,
        work,
        job: _jobJson(
          'IN_PROGRESS',
          parts: [
            {
              'id': 'p-1',
              'name': 'Capacitor',
              'quantity': '2',
              'unitPriceMinor': '4500',
              'currency': 'USD',
            },
          ],
        ),
        changeRequests: [
          {
            'id': 'cr-1',
            'reason': 'Coil damage',
            'description': 'Replace the coil',
            'estimatedPriceMinor': '15000',
            'currency': 'USD',
            'status': 'OPEN',
          },
        ],
      );

      expect(find.text('Capacitor × 2'), findsOneWidget);
      expect(find.text('Coil damage'), findsOneWidget);
      expect(find.textContaining('USD'), findsNothing);
      expect(find.textContaining('45.00'), findsNothing);
      expect(find.textContaining('90.00'), findsNothing);
      expect(find.textContaining('150.00'), findsNothing);
    });

    testWidgets('photo kind is in plain words', (tester) async {
      await _pump(
        tester,
        work,
        job: _jobJson(
          'IN_PROGRESS',
          photos: [
            {'id': 'ph-1', 'kind': 'BEFORE', 'caption': 'Burnt wire'},
          ],
        ),
      );

      expect(find.text('Before · Burnt wire'), findsOneWidget);
      expect(find.textContaining('BEFORE'), findsNothing);
    });

    testWidgets('an incomplete part says what is missing', (tester) async {
      await _pump(tester, work, job: _jobJson('IN_PROGRESS'));

      await tester.tap(find.text('Log Part'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Add'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));

      expect(
        find.text('Enter a valid part name and quantity'),
        findsOneWidget,
      );
      expect(
        find.text('Something went wrong. Please try again.'),
        findsNothing,
      );
    });
  });

  group('en route', () {
    testWidgets('Arrived is 56dp and priority is in plain words', (
      tester,
    ) async {
      await _pump(
        tester,
        const EnRouteScreen(jobId: 'job-1'),
        job: _jobJson('EN_ROUTE'),
      );

      expect(_buttonHeight(tester, 'Arrived — Start Work'), 56);
      expect(find.text('High'), findsOneWidget);
      expect(find.text('HIGH'), findsNothing);
    });
  });

  group('complete screen', () {
    testWidgets('shows what is still waiting to send', (tester) async {
      await _pump(
        tester,
        complete,
        job: _jobJson('IN_PROGRESS'),
        queued: [_statusItem('IN_PROGRESS')],
      );

      expect(find.text('1 update waiting to send'), findsOneWidget);
    });

    testWidgets('fully synced: no banner', (tester) async {
      await _pump(tester, complete, job: _jobJson('IN_PROGRESS'));

      expect(find.textContaining('waiting to send'), findsNothing);
      expect(find.textContaining('saved job details'), findsNothing);
      expect(find.text('Discard'), findsNothing);
    });

    testWidgets('Mark Job Complete is 56dp', (tester) async {
      await _pump(tester, complete, job: _jobJson('IN_PROGRESS'));

      expect(_buttonHeight(tester, 'Mark Job Complete'), 56);
    });
  });
}
