import 'dart:io';

import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/network/api_response.dart';
import 'package:aera/features/auth/data/auth_repository.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/equipment/data/equipment_repository.dart';
import 'package:aera/features/jobs/data/jobs_repository.dart';
import 'package:aera/features/technician/complete_job_screen.dart';
import 'package:aera/features/technician/en_route_screen.dart';
import 'package:aera/features/technician/job_brief_screen.dart';
import 'package:aera/features/technician/job_evidence_screen.dart';
import 'package:aera/features/technician/outbox/job_outbox.dart';
import 'package:aera/features/technician/outbox/job_outbox_provider.dart';
import 'package:aera/features/technician/outbox/outbox_item.dart';
import 'package:aera/features/technician/outbox/outbox_store.dart';
import 'package:aera/features/technician/providers/technician_read_providers.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import 'cache/memory_read_cache_store.dart';

// Task 1.13c-2b — brief, en-route, complete and evidence read the job through
// the on-device cache and say when it is a saved copy.

const _offlineBanner = "Showing saved job details — you're offline.";
const _troubleBanner =
    "We couldn't reach the server — showing saved job details.";

/// One server for every job read. When [error] is set, every read throws it.
class _Server {
  Object? error;
  String problem = 'No cooling';
  int jobCalls = 0;
}

class _FakeJobsRepository extends JobsRepository {
  _FakeJobsRepository(this.server)
    : super(ApiClient(baseUrl: 'http://test.local'));

  final _Server server;

  // Overriding the raw read covers the parsed one too: it calls this.
  @override
  Future<Object?> getJobJson(String jobId) async {
    server.jobCalls++;
    final failure = server.error;
    if (failure != null) throw failure;
    return {
      'id': jobId,
      'jobNumber': 101,
      'serviceType': 'AC repair',
      'problemDescription': server.problem,
      'status': 'EN_ROUTE',
      'type': 'REPAIR',
      'priority': 'NORMAL',
      'customer': {'id': 'c-1', 'firstName': 'Jim', 'lastName': 'Halpert'},
      'serviceAddress': {'id': 'addr-1'},
    };
  }
}

class _NoEquipmentRepository extends EquipmentRepository {
  _NoEquipmentRepository() : super(ApiClient(baseUrl: 'http://test.local'));

  @override
  Future<Object?> listForJobJson(String jobId) async => const {
    'items': <dynamic>[],
  };
}

class _MemoryOutboxStore implements OutboxStore {
  final Map<String, List<OutboxItem>> data = {};

  @override
  Future<List<OutboxItem>> load(String scope) async =>
      List.of(data[scope] ?? const []);

  @override
  Future<void> save(String scope, List<OutboxItem> items) async {
    data[scope] = List.of(items);
  }
}

/// One phone: [store] outlives each app start.
class _Phone {
  final store = MemoryReadCacheStore();
  final server = _Server();
  final outboxStore = _MemoryOutboxStore();

  List<Override> overrides({String userId = 'user1'}) => [
    currentUserProvider.overrideWithValue(
      AuthUser(id: userId, email: 'a@b.co', firstName: 'A', lastName: 'B'),
    ),
    currentCompanyProvider.overrideWithValue(
      const AuthCompany(id: 'co1', name: 'Co', slug: 'co'),
    ),
    readCacheStoreProvider.overrideWithValue(store),
    jobsRepositoryProvider.overrideWithValue(_FakeJobsRepository(server)),
    equipmentRepositoryProvider.overrideWithValue(_NoEquipmentRepository()),
    jobOutboxProvider.overrideWith(
      (ref) => JobOutbox(
        store: outboxStore,
        scope: '${userId}_co1',
        send: (_) async => {'ok': true},
      ),
    ),
  ];
}

/// Starts the app from scratch on [phone], showing [screen].
Future<void> _startApp(
  WidgetTester tester,
  _Phone phone,
  Widget screen, {
  String userId = 'user1',
}) async {
  tester.view.physicalSize = const Size(800, 2600);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  // Drop the previous ProviderScope, so nothing survives in memory.
  await tester.pumpWidget(const SizedBox());
  await tester.pumpWidget(
    ProviderScope(
      overrides: phone.overrides(userId: userId),
      child: MaterialApp(home: screen),
    ),
  );
  await tester.pumpAndSettle();
}

const _offline = SocketException('offline');

/// Online first start (saves the job), then an offline restart.
Future<void> _onlineThenOffline(
  WidgetTester tester,
  _Phone phone,
  Widget screen,
) async {
  await _startApp(tester, phone, screen);
  expect(find.text(_offlineBanner), findsNothing);
  phone.server.error = _offline;
  await _startApp(tester, phone, screen);
}

void main() {
  group('job brief', () {
    const screen = JobBriefScreen(jobId: 'job-1');

    testWidgets('offline restart shows the saved job and says so', (
      tester,
    ) async {
      final phone = _Phone();
      await _onlineThenOffline(tester, phone, screen);

      expect(find.text(_offlineBanner), findsOneWidget);
      expect(find.text('No cooling'), findsOneWidget);
      expect(find.text('Jim Halpert'), findsOneWidget);
    });

    testWidgets('server trouble uses the server wording', (tester) async {
      final phone = _Phone();
      await _startApp(tester, phone, screen);
      phone.server.error = const ApiException(
        statusCode: 503,
        code: 'UNAVAILABLE',
        message: 'Try later',
      );
      await _startApp(tester, phone, screen);

      expect(find.text(_troubleBanner), findsOneWidget);
      expect(find.text('No cooling'), findsOneWidget);
    });

    testWidgets('the saved-copy banner sits above the waiting-updates banner', (
      tester,
    ) async {
      final phone = _Phone();
      phone.outboxStore.data['user1_co1'] = [
        OutboxItem(
          key: 'k1',
          jobId: 'job-1',
          jobLabel: '#101',
          kind: 'note',
          summary: 'Field note',
          method: 'POST',
          path: '/api/v1/jobs/job-1/notes',
          body: const {'body': 'hi'},
          queuedAt: DateTime.now(),
        ),
      ];
      await _onlineThenOffline(tester, phone, screen);

      final saved = tester.getTopLeft(find.text(_offlineBanner)).dy;
      final waiting = tester
          .getTopLeft(find.text('1 update waiting to send'))
          .dy;
      expect(saved, lessThan(waiting));
    });

    testWidgets('nothing saved: the error is shown, no banner', (tester) async {
      final phone = _Phone()..server.error = _offline;
      await _startApp(tester, phone, screen);

      expect(find.text('Could not load job'), findsOneWidget);
      expect(find.text(_offlineBanner), findsNothing);
    });

    testWidgets('another account on the same phone never sees the job', (
      tester,
    ) async {
      final phone = _Phone();
      await _startApp(tester, phone, screen);

      phone.server.error = _offline;
      await _startApp(tester, phone, screen, userId: 'user2');

      expect(find.text('No cooling'), findsNothing);
      expect(find.text('Jim Halpert'), findsNothing);
      expect(find.text('Could not load job'), findsOneWidget);
    });

    testWidgets('a job taken away (404) shows the error and is purged', (
      tester,
    ) async {
      final phone = _Phone();
      await _startApp(tester, phone, screen);
      expect(phone.store.data, isNotEmpty);

      phone.server.error = const ApiException(
        statusCode: 404,
        code: 'NOT_FOUND',
        message: 'Job not found',
      );
      await _startApp(tester, phone, screen);

      expect(find.text('Job not found'), findsOneWidget);
      expect(find.text('No cooling'), findsNothing);
      expect(
        phone.store.data.keys.where((k) => k.contains('.jobDetail_')),
        isEmpty,
      );
    });
  });

  group('en route', () {
    const screen = EnRouteScreen(jobId: 'job-1');

    testWidgets('offline restart shows the saved job and says so', (
      tester,
    ) async {
      final phone = _Phone();
      await _onlineThenOffline(tester, phone, screen);

      expect(find.text(_offlineBanner), findsOneWidget);
      expect(find.text('Jim Halpert'), findsOneWidget);
      expect(find.text('No cooling'), findsOneWidget);
    });

    testWidgets('another account never sees the saved job', (tester) async {
      final phone = _Phone();
      await _startApp(tester, phone, screen);

      phone.server.error = _offline;
      await _startApp(tester, phone, screen, userId: 'user2');

      expect(find.text('Jim Halpert'), findsNothing);
      expect(find.text('Could not load job'), findsOneWidget);
    });
  });

  group('complete job', () {
    const screen = CompleteJobScreen(jobId: 'job-1');

    testWidgets('offline restart shows the saved job and says so', (
      tester,
    ) async {
      final phone = _Phone();
      await _onlineThenOffline(tester, phone, screen);

      expect(find.text(_offlineBanner), findsOneWidget);
      expect(find.text('#101 · Jim Halpert'), findsOneWidget);
      expect(find.text('AC repair'), findsOneWidget);
      expect(find.text('Mark Job Complete'), findsOneWidget);
    });

    testWidgets('another account never sees the saved job', (tester) async {
      final phone = _Phone();
      await _startApp(tester, phone, screen);

      phone.server.error = _offline;
      await _startApp(tester, phone, screen, userId: 'user2');

      expect(find.text('#101 · Jim Halpert'), findsNothing);
      expect(find.text('Could not load job'), findsOneWidget);
    });
  });

  group('job evidence', () {
    const screen = JobEvidenceScreen(jobId: 'job-1');

    testWidgets('online: no banner', (tester) async {
      final phone = _Phone();
      await _startApp(tester, phone, screen);

      expect(find.text('Job Evidence'), findsOneWidget);
      expect(find.text(_offlineBanner), findsNothing);
    });

    testWidgets('offline with a saved job: banner, screen still works', (
      tester,
    ) async {
      final phone = _Phone();
      await _onlineThenOffline(tester, phone, screen);

      expect(find.text(_offlineBanner), findsOneWidget);
      expect(find.text('Upload Photo'), findsOneWidget);
    });

    testWidgets('offline with nothing saved: no banner, screen still works', (
      tester,
    ) async {
      final phone = _Phone()..server.error = _offline;
      await _startApp(tester, phone, screen);

      expect(find.text(_offlineBanner), findsNothing);
      expect(find.text('Upload Photo'), findsOneWidget);
    });
  });
}
