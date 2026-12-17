import 'dart:io';

import 'package:aera/core/network/api_client.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/equipment/data/equipment_repository.dart';
import 'package:aera/features/jobs/data/jobs_repository.dart';
import 'package:aera/features/technician/complete_job_screen.dart';
import 'package:aera/features/technician/job_brief_screen.dart';
import 'package:aera/features/technician/outbox/job_outbox.dart';
import 'package:aera/features/technician/outbox/job_outbox_provider.dart';
import 'package:aera/features/technician/outbox/outbox_item.dart';
import 'package:aera/features/technician/outbox/outbox_photos.dart';
import 'package:aera/features/technician/outbox/outbox_store.dart';
import 'package:aera/features/technician/outbox/technician_writes.dart';
import 'package:aera/features/technician/providers/technician_read_providers.dart';
import 'package:aera/features/technician/work_in_progress_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';

const _scope = 'user1_co1';

class _MemoryStore implements OutboxStore {
  final Map<String, List<OutboxItem>> data = {};

  @override
  Future<List<OutboxItem>> load(String scope) async =>
      List.of(data[scope] ?? const []);

  @override
  Future<void> save(String scope, List<OutboxItem> items) async {
    data[scope] = List.of(items);
  }
}

class _FakeServer {
  final List<OutboxItem> attempts = [];
  bool online = false;

  Future<dynamic> call(OutboxItem item) async {
    attempts.add(item);
    if (!online) throw const SocketException('offline');
    return {'ok': true};
  }
}

/// Serves the screen's reads from memory and counts job reloads, so a test can
/// see whether a write refreshed the job.
class _FakeJobsRepository extends JobsRepository {
  _FakeJobsRepository(this.job)
    : super(ApiClient(baseUrl: 'http://test.local'));

  final Map<String, dynamic> job;
  int getJobCalls = 0;
  Object changeRequestError = const SocketException('offline');

  // Overriding the raw reads covers the parsed ones too: they call these.
  @override
  Future<Object?> getJobJson(String jobId) async {
    getJobCalls++;
    return job;
  }

  @override
  Future<Object?> listFindingsJson(String jobId) async => const <dynamic>[];

  @override
  Future<Object?> listChangeRequestsJson(String jobId) async =>
      const <dynamic>[];

  @override
  Future<JobChangeRequest> createChangeRequest(
    String jobId, {
    required String reason,
    required String description,
    int? estimatedPriceMinor,
    required String currency,
  }) async => throw changeRequestError;
}

class _NoEquipmentRepository extends EquipmentRepository {
  _NoEquipmentRepository() : super(ApiClient(baseUrl: 'http://test.local'));

  @override
  Future<Object?> listForJobJson(String jobId) async => const {
    'items': <dynamic>[],
  };
}

Map<String, dynamic> _jobJson() => {
  'id': 'job-1',
  'jobNumber': 101,
  'serviceType': 'AC repair',
  'problemDescription': 'No cooling',
  'status': 'IN_PROGRESS',
  'type': 'REPAIR',
  'customer': {'id': 'c-1', 'firstName': 'Jim', 'lastName': 'Halpert'},
  'serviceAddress': {'id': 'addr-1'},
};

OutboxItem _item(
  String key, {
  String jobId = 'job-1',
  OutboxItemStatus status = OutboxItemStatus.pending,
  OutboxFailureReason? reason,
}) => OutboxItem(
  key: key,
  jobId: jobId,
  jobLabel: '#101 · Jim Halpert',
  kind: 'note',
  summary: 'Field note',
  method: 'POST',
  path: '/api/v1/jobs/$jobId/notes',
  body: const {'body': 'x', 'visibility': 'INTERNAL'},
  queuedAt: DateTime.utc(2026, 12, 14),
  status: status,
  failureReason: reason,
);

class _Env {
  _Env({List<OutboxItem> seeded = const []}) {
    store.data[_scope] = List.of(seeded);
  }

  final store = _MemoryStore();
  final server = _FakeServer();
  final repo = _FakeJobsRepository(_jobJson());

  List<Override> get overrides => [
    currentRoleProvider.overrideWithValue('TECHNICIAN'),
    jobsRepositoryProvider.overrideWithValue(repo),
    // These tests are about writes, so nothing is cached.
    technicianReadCacheProvider.overrideWithValue(null),
    equipmentRepositoryProvider.overrideWithValue(_NoEquipmentRepository()),
    jobOutboxProvider.overrideWith(
      (ref) => JobOutbox(store: store, scope: _scope, send: server.call),
    ),
  ];
}

Future<void> _tallScreen(WidgetTester tester) async {
  tester.view.physicalSize = const Size(800, 2600);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
}

Future<void> _pumpWork(WidgetTester tester, _Env env) async {
  await _tallScreen(tester);
  await tester.pumpWidget(
    ProviderScope(
      overrides: env.overrides,
      child: const MaterialApp(home: WorkInProgressScreen(jobId: 'job-1')),
    ),
  );
  await tester.pumpAndSettle();
}

OutboxState _queue(WidgetTester tester) => ProviderScope.containerOf(
  tester.element(find.byType(Scaffold).first),
).read(jobOutboxProvider);

Future<void> _addNote(WidgetTester tester) async {
  await tester.tap(find.text('Add Note'));
  await tester.pumpAndSettle();
  await tester.enterText(find.byType(TextField), 'Replaced the filter');
  // Let the dialog rebuild so Save enables (it listens to the controller).
  await tester.pump();
  await tester.tap(find.text('Save'));
  // Bounded pumps, not pumpAndSettle: settle advances fake time past the
  // SnackBar's display duration and dismisses the message under test.
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 500));
}

void main() {
  group('work screen: writes', () {
    testWidgets('offline note: saved message, queued, job NOT reloaded', (
      tester,
    ) async {
      final env = _Env();
      await _pumpWork(tester, env);
      final reloadsBefore = env.repo.getJobCalls;

      await _addNote(tester);

      expect(find.text(kSavedOnPhoneMessage), findsOneWidget);
      expect(find.text('1 update waiting to send'), findsOneWidget);
      expect(_queue(tester).pendingCount, 1);
      expect(env.repo.getJobCalls, reloadsBefore);
      // The screen is still showing the job, not an error.
      expect(find.text('Work In Progress'), findsOneWidget);
      expect(find.text('Add Note'), findsOneWidget);
    });

    testWidgets('online note: sent, confirmed, job reloaded as before', (
      tester,
    ) async {
      final env = _Env();
      env.server.online = true;
      await _pumpWork(tester, env);
      final reloadsBefore = env.repo.getJobCalls;

      await _addNote(tester);

      expect(find.text('Note added'), findsOneWidget);
      expect(find.text(kSavedOnPhoneMessage), findsNothing);
      expect(_queue(tester).items, isEmpty);
      expect(env.repo.getJobCalls, greaterThan(reloadsBefore));
    });

    testWidgets('change request offline: needs a connection, never queued', (
      tester,
    ) async {
      final env = _Env();
      await _pumpWork(tester, env);

      await tester.tap(find.text('Request Change'));
      await tester.pumpAndSettle();
      final fields = find.byType(TextField);
      await tester.enterText(fields.at(0), 'Extra damage');
      await tester.enterText(fields.at(1), 'Replace the coil');
      await tester.tap(find.text('Submit'));
      await tester.pumpAndSettle();

      expect(find.text(kNeedsConnectionMessage), findsOneWidget);
      expect(_queue(tester).items, isEmpty);
      expect(env.server.attempts, isEmpty);
    });
  });

  group('work screen: banner', () {
    testWidgets('counts waiting updates for this job only', (tester) async {
      final env = _Env(
        seeded: [
          _item('a'),
          _item('b'),
          _item('c', jobId: 'job-2'),
        ],
      );
      await _pumpWork(tester, env);

      expect(find.text('2 updates waiting to send'), findsOneWidget);
    });

    testWidgets('shows nothing when nothing is waiting', (tester) async {
      await _pumpWork(tester, _Env());

      expect(find.textContaining('waiting to send'), findsNothing);
      expect(find.text('Discard'), findsNothing);
    });

    testWidgets('failed and expired items say so and can be discarded', (
      tester,
    ) async {
      final env = _Env(
        seeded: [
          _item(
            'bad',
            status: OutboxItemStatus.failed,
            reason: OutboxFailureReason.rejected,
          ),
          _item(
            'old',
            status: OutboxItemStatus.failed,
            reason: OutboxFailureReason.expired,
          ),
          _item(
            'other-job',
            jobId: 'job-2',
            status: OutboxItemStatus.failed,
            reason: OutboxFailureReason.rejected,
          ),
        ],
      );
      await _pumpWork(tester, env);

      expect(find.text(kFailedUpdateMessage), findsOneWidget);
      expect(find.text(kExpiredUpdateMessage), findsOneWidget);
      expect(find.text('Discard'), findsNWidgets(2));

      await tester.tap(find.text('Discard').first);
      await tester.pumpAndSettle();

      expect(find.text('Discard'), findsOneWidget);
      expect(
        [for (final i in env.store.data[_scope]!) i.key],
        ['old', 'other-job'],
      );
    });
  });

  group('work screen: photo banner', () {
    testWidgets('a photo whose copy is gone says so and can be discarded', (
      tester,
    ) async {
      final env = _Env(
        seeded: [
          _item(
            'photo',
            status: OutboxItemStatus.failed,
            reason: OutboxFailureReason.fileMissing,
          ),
        ],
      );
      await _pumpWork(tester, env);

      expect(find.text(kPhotoMissingMessage), findsOneWidget);
      expect(find.text('Discard'), findsOneWidget);
    });
  });

  group('complete screen', () {
    Future<GoRouter> pumpComplete(WidgetTester tester, _Env env) async {
      await _tallScreen(tester);
      final router = GoRouter(
        initialLocation: '/complete',
        routes: [
          GoRoute(
            path: '/complete',
            builder: (_, _) => const CompleteJobScreen(jobId: 'job-1'),
          ),
          GoRoute(
            path: '/technician-home',
            builder: (_, _) =>
                const Scaffold(body: Center(child: Text('Technician home'))),
          ),
        ],
      );
      await tester.pumpWidget(
        ProviderScope(
          overrides: env.overrides,
          child: MaterialApp.router(routerConfig: router),
        ),
      );
      await tester.pumpAndSettle();
      return router;
    }

    Future<void> submitSummary(WidgetTester tester) async {
      await tester.enterText(find.byType(TextField), 'Replaced capacitor');
      await tester.tap(find.text('Mark Job Complete'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));
    }

    testWidgets('offline: saved, back at home, nothing reloaded', (
      tester,
    ) async {
      final env = _Env();
      await pumpComplete(tester, env);
      final reloadsBefore = env.repo.getJobCalls;

      await submitSummary(tester);

      expect(find.text('Technician home'), findsOneWidget);
      expect(find.text(kSavedOnPhoneMessage), findsOneWidget);
      expect(env.repo.getJobCalls, reloadsBefore);
      final queued = env.store.data[_scope]!.single;
      expect(queued.path, '/api/v1/jobs/job-1/complete');
      expect(queued.body, {
        'summary': 'Replaced capacitor',
        'autoInvoice': false,
      });
    });

    testWidgets('online: completed message and back at home', (tester) async {
      final env = _Env();
      env.server.online = true;
      await pumpComplete(tester, env);

      await submitSummary(tester);

      expect(find.text('Technician home'), findsOneWidget);
      expect(find.text('Job marked as completed'), findsOneWidget);
      expect(env.store.data[_scope], isEmpty);
    });

    testWidgets('summary is still required', (tester) async {
      final env = _Env();
      await pumpComplete(tester, env);

      await tester.tap(find.text('Mark Job Complete'));
      await tester.pumpAndSettle();

      expect(find.text('A completion summary is required'), findsOneWidget);
      expect(env.server.attempts, isEmpty);
    });
  });

  group('job brief: EN_ROUTE', () {
    Future<void> pumpBrief(WidgetTester tester, _Env env) async {
      // Only a scheduled job offers "Start Job — En Route".
      env.repo.job['status'] = 'SCHEDULED';
      await _tallScreen(tester);
      final router = GoRouter(
        initialLocation: '/brief',
        routes: [
          GoRoute(
            path: '/brief',
            builder: (_, _) => const JobBriefScreen(jobId: 'job-1'),
          ),
          GoRoute(
            path: '/technician/jobs/:jobId/en-route',
            builder: (_, _) =>
                const Scaffold(body: Center(child: Text('En route screen'))),
          ),
        ],
      );
      await tester.pumpWidget(
        ProviderScope(
          overrides: env.overrides,
          child: MaterialApp.router(routerConfig: router),
        ),
      );
      await tester.pumpAndSettle();
    }

    Future<void> startJob(WidgetTester tester) async {
      await tester.ensureVisible(find.text('Start Job — En Route'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Start Job — En Route'));
      // Bounded pumps so the SnackBar is still on screen to assert.
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));
    }

    testWidgets(
      'offline: queued, saved message, en-route screen, job NOT reloaded',
      (tester) async {
        final env = _Env();
        await pumpBrief(tester, env);
        final reloadsBefore = env.repo.getJobCalls;

        await startJob(tester);

        expect(find.text('En route screen'), findsOneWidget);
        expect(find.text(kSavedOnPhoneMessage), findsOneWidget);
        expect(env.repo.getJobCalls, reloadsBefore);
        final queued = env.store.data[_scope]!.single;
        expect(queued.kind, 'status');
        expect(queued.summary, 'On the way');
        expect(queued.path, '/api/v1/jobs/job-1/status');
        expect(queued.body, {'status': 'EN_ROUTE'});
      },
    );

    testWidgets('online: sent, en-route screen, job reloaded as before', (
      tester,
    ) async {
      final env = _Env();
      env.server.online = true;
      await pumpBrief(tester, env);
      final reloadsBefore = env.repo.getJobCalls;

      await startJob(tester);

      expect(find.text('En route screen'), findsOneWidget);
      expect(find.text(kSavedOnPhoneMessage), findsNothing);
      expect(env.store.data[_scope], isEmpty);
      expect(env.repo.getJobCalls, greaterThan(reloadsBefore));
      expect(env.server.attempts.single.body, {'status': 'EN_ROUTE'});
    });
  });
}
