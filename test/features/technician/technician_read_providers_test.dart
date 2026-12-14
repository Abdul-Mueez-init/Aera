import 'dart:io';

import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/network/api_response.dart';
import 'package:aera/features/auth/data/auth_repository.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/equipment/data/equipment_repository.dart';
import 'package:aera/features/jobs/data/jobs_repository.dart';
import 'package:aera/features/technician/cache/technician_read_cache.dart';
import 'package:aera/features/technician/outbox/job_outbox.dart';
import 'package:aera/features/technician/outbox/job_outbox_provider.dart';
import 'package:aera/features/technician/outbox/outbox_item.dart';
import 'package:aera/features/technician/outbox/outbox_store.dart';
import 'package:aera/features/technician/providers/technician_read_providers.dart';
import 'package:aera/features/technician/work_in_progress_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import 'cache/memory_read_cache_store.dart';

const _offlineBanner = "Showing saved job details — you're offline.";

/// One server for every job read. When [error] is set, every read throws it.
class _Server {
  Object? error;
  String problem = 'No cooling';

  void check() {
    final failure = error;
    if (failure != null) throw failure;
  }
}

class _FakeJobsRepository extends JobsRepository {
  _FakeJobsRepository(this.server)
    : super(ApiClient(baseUrl: 'http://test.local'));

  final _Server server;

  @override
  Future<Object?> getJobJson(String jobId) async {
    server.check();
    return {
      'id': jobId,
      'jobNumber': 101,
      'serviceType': 'AC repair',
      'problemDescription': server.problem,
      'status': 'IN_PROGRESS',
      'type': 'REPAIR',
      'customer': {'id': 'c-1', 'firstName': 'Jim', 'lastName': 'Halpert'},
      'serviceAddress': {'id': 'addr-1'},
    };
  }

  @override
  Future<Object?> listFindingsJson(String jobId) async {
    server.check();
    return const <dynamic>[];
  }

  @override
  Future<Object?> listChangeRequestsJson(String jobId) async {
    server.check();
    return const <dynamic>[];
  }
}

class _FakeEquipmentRepository extends EquipmentRepository {
  _FakeEquipmentRepository(this.server)
    : super(ApiClient(baseUrl: 'http://test.local'));

  final _Server server;

  @override
  Future<Object?> listForJobJson(String jobId) async {
    server.check();
    return {
      'items': [
        {'id': 'eq-1', 'type': 'AC unit', 'make': 'Carrier', 'model': '24ACC'},
      ],
    };
  }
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

/// One phone: [store] outlives each app start (each [overrides] call).
class _Phone {
  final store = MemoryReadCacheStore();
  final server = _Server();

  List<Override> overrides({String userId = 'user1'}) => [
    currentUserProvider.overrideWithValue(
      AuthUser(id: userId, email: 'a@b.co', firstName: 'A', lastName: 'B'),
    ),
    currentCompanyProvider.overrideWithValue(
      const AuthCompany(id: 'co1', name: 'Co', slug: 'co'),
    ),
    readCacheStoreProvider.overrideWithValue(store),
    jobsRepositoryProvider.overrideWithValue(_FakeJobsRepository(server)),
    equipmentRepositoryProvider.overrideWithValue(
      _FakeEquipmentRepository(server),
    ),
    jobOutboxProvider.overrideWith(
      (ref) => JobOutbox(
        store: _MemoryOutboxStore(),
        scope: '${userId}_co1',
        send: (_) async => {'ok': true},
      ),
    ),
  ];
}

/// Starts the app from scratch on [phone], showing the work screen.
Future<void> _startApp(WidgetTester tester, _Phone phone) async {
  tester.view.physicalSize = const Size(800, 2600);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  // Drop the previous ProviderScope, so nothing survives in memory.
  await tester.pumpWidget(const SizedBox());
  await tester.pumpWidget(
    ProviderScope(
      overrides: phone.overrides(),
      child: const MaterialApp(home: WorkInProgressScreen(jobId: 'job-1')),
    ),
  );
  await tester.pumpAndSettle();
}

/// Opens one account's app without a screen and keeps the job read alive.
ProviderContainer _container(_Phone phone, {String userId = 'user1'}) {
  final container = ProviderContainer(
    overrides: phone.overrides(userId: userId),
  );
  addTearDown(container.dispose);
  container.listen(technicianJobProvider('job-1'), (_, _) {});
  return container;
}

void main() {
  testWidgets('offline restart shows the saved job and says so', (
    tester,
  ) async {
    final phone = _Phone();
    await _startApp(tester, phone);
    expect(find.byIcon(Icons.cloud_off_outlined), findsNothing);

    phone.server.error = const SocketException('offline');
    await _startApp(tester, phone);

    expect(find.text(_offlineBanner), findsOneWidget);
    expect(find.text('No cooling'), findsOneWidget);
    expect(find.text('Carrier 24ACC'), findsOneWidget);
    expect(find.text('Findings (0)'), findsOneWidget);
    expect(find.text('Change Requests (0)'), findsOneWidget);
  });

  testWidgets(
    'back online, a refetch replaces the copy and clears the banner',
    (tester) async {
      final phone = _Phone();
      await _startApp(tester, phone);
      phone.server.error = const SocketException('offline');
      await _startApp(tester, phone);
      expect(find.text(_offlineBanner), findsOneWidget);

      phone.server
        ..error = null
        ..problem = 'Still warm';
      // A sent write is what refreshes the work screen.
      await tester.tap(find.text('Add Note'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), 'Replaced the filter');
      await tester.pump();
      await tester.tap(find.text('Save'));
      await tester.pumpAndSettle();

      expect(find.text(_offlineBanner), findsNothing);
      expect(find.text('Still warm'), findsOneWidget);

      // The newer answer is what a later offline start shows.
      phone.server.error = const SocketException('offline');
      await _startApp(tester, phone);
      expect(find.text('Still warm'), findsOneWidget);
    },
  );

  testWidgets('a job taken away (403) shows the error and is purged', (
    tester,
  ) async {
    final phone = _Phone();
    await _startApp(tester, phone);
    expect(phone.store.data, isNotEmpty);

    phone.server.error = const ApiException(
      statusCode: 403,
      code: 'FORBIDDEN',
      message: 'This job is not assigned to you',
    );
    await _startApp(tester, phone);

    expect(find.text('This job is not assigned to you'), findsOneWidget);
    expect(phone.store.data, isEmpty);
  });

  test('a removed job (404) is never served again', () async {
    final phone = _Phone();
    await _container(phone).read(technicianJobProvider('job-1').future);

    phone.server.error = const ApiException(
      statusCode: 404,
      code: 'NOT_FOUND',
      message: 'Job not found',
    );
    await expectLater(
      _container(phone).read(technicianJobProvider('job-1').future),
      throwsA(isA<ApiException>()),
    );

    phone.server.error = const SocketException('offline');
    await expectLater(
      _container(phone).read(technicianJobProvider('job-1').future),
      throwsA(isA<SocketException>()),
    );
  });

  test('another account on the same phone never gets the saved job', () async {
    final phone = _Phone();
    await _container(phone).read(technicianJobProvider('job-1').future);
    phone.server.error = const SocketException('offline');

    await expectLater(
      _container(
        phone,
        userId: 'user2',
      ).read(technicianJobProvider('job-1').future),
      throwsA(isA<SocketException>()),
    );

    final own = await _container(
      phone,
    ).read(technicianJobProvider('job-1').future);
    expect(own.isStale, isTrue);
    expect(
      phone.store.data.keys,
      everyElement(startsWith('${TechnicianReadCache.keyPrefix}.user1_co1.')),
    );
  });
}
