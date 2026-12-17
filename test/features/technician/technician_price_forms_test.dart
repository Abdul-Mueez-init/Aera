import 'dart:io';

import 'package:aera/core/network/api_client.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/equipment/data/equipment_repository.dart';
import 'package:aera/features/jobs/data/jobs_repository.dart';
import 'package:aera/features/technician/outbox/job_outbox.dart';
import 'package:aera/features/technician/outbox/job_outbox_provider.dart';
import 'package:aera/features/technician/outbox/outbox_item.dart';
import 'package:aera/features/technician/outbox/outbox_store.dart';
import 'package:aera/features/technician/providers/technician_read_providers.dart';
import 'package:aera/features/technician/work_in_progress_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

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
  _FakeJobsRepository() : super(ApiClient(baseUrl: 'http://test.local'));

  /// The price passed to each change request, null when none was sent.
  final List<int?> changeRequestPrices = [];

  @override
  Future<Object?> getJobJson(String jobId) async => const {
    'id': 'job-1',
    'jobNumber': 101,
    'serviceType': 'AC repair',
    'problemDescription': 'No cooling',
    'status': 'IN_PROGRESS',
    'type': 'REPAIR',
    'customer': {'id': 'c-1', 'firstName': 'Jim', 'lastName': 'Halpert'},
    'serviceAddress': {'id': 'addr-1'},
  };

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
  }) async {
    changeRequestPrices.add(estimatedPriceMinor);
    // Ending in an error keeps the screen from reloading everything.
    throw const SocketException('offline');
  }
}

class _NoEquipmentRepository extends EquipmentRepository {
  _NoEquipmentRepository() : super(ApiClient(baseUrl: 'http://test.local'));

  @override
  Future<Object?> listForJobJson(String jobId) async => const {
    'items': <dynamic>[],
  };
}

class _Env {
  _Env({List<OutboxItem> seeded = const []})
    : store = _MemoryStore(List.of(seeded));

  final _MemoryStore store;
  final repo = _FakeJobsRepository();
  final List<OutboxItem> sent = [];
  bool online = false;

  Future<dynamic> send(OutboxItem item) async {
    if (!online) throw const SocketException('offline');
    sent.add(item);
    return {'ok': true};
  }
}

Future<void> _pumpWork(WidgetTester tester, _Env env, String? role) async {
  tester.view.physicalSize = const Size(800, 2600);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        currentRoleProvider.overrideWithValue(role),
        jobsRepositoryProvider.overrideWithValue(env.repo),
        technicianReadCacheProvider.overrideWithValue(null),
        equipmentRepositoryProvider.overrideWithValue(_NoEquipmentRepository()),
        jobOutboxProvider.overrideWith(
          (ref) => JobOutbox(store: env.store, scope: _scope, send: env.send),
        ),
      ],
      child: const MaterialApp(home: WorkInProgressScreen(jobId: 'job-1')),
    ),
  );
  await tester.pumpAndSettle();
}

Finder get _dialogFields => find.descendant(
  of: find.byType(AlertDialog),
  matching: find.byType(TextField),
);

Future<void> _open(WidgetTester tester, String button) async {
  await tester.tap(find.text(button));
  await tester.pumpAndSettle();
}

Future<void> _confirm(WidgetTester tester, String button) async {
  await tester.tap(find.text(button));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 500));
}

void main() {
  for (final role in ['TECHNICIAN', null]) {
    testWidgets('role $role: part form has no price field', (tester) async {
      await _pumpWork(tester, _Env(), role);
      await _open(tester, 'Log Part');

      expect(_dialogFields, findsNWidgets(2));
      expect(find.textContaining('price'), findsNothing);
    });

    testWidgets('role $role: change form has no price field', (tester) async {
      await _pumpWork(tester, _Env(), role);
      await _open(tester, 'Request Change');

      expect(_dialogFields, findsNWidgets(2));
      expect(find.textContaining('price'), findsNothing);
    });
  }

  for (final role in ['OWNER', 'DISPATCHER']) {
    testWidgets('$role keeps both price fields', (tester) async {
      await _pumpWork(tester, _Env(), role);

      await _open(tester, 'Log Part');
      expect(_dialogFields, findsNWidgets(3));
      await _open(tester, 'Cancel');

      await _open(tester, 'Request Change');
      expect(_dialogFields, findsNWidgets(3));
    });
  }

  testWidgets('technician part is queued without a price', (tester) async {
    final env = _Env();
    await _pumpWork(tester, env, 'TECHNICIAN');
    await _open(tester, 'Log Part');
    await tester.enterText(_dialogFields.at(0), 'Fuse');
    await _confirm(tester, 'Add');

    final body = env.store.items.single.body;
    expect(body['name'], 'Fuse');
    expect(body.containsKey('unitPriceMinor'), isFalse);
  });

  testWidgets('office part is queued with its price', (tester) async {
    final env = _Env();
    await _pumpWork(tester, env, 'OWNER');
    await _open(tester, 'Log Part');
    await tester.enterText(_dialogFields.at(0), 'Fuse');
    await tester.enterText(_dialogFields.at(2), '25.00');
    await _confirm(tester, 'Add');

    expect(env.store.items.single.body['unitPriceMinor'], 2500);
  });

  testWidgets('technician change request sends no price', (tester) async {
    final env = _Env();
    await _pumpWork(tester, env, 'TECHNICIAN');
    await _open(tester, 'Request Change');
    await tester.enterText(_dialogFields.at(0), 'Extra damage');
    await tester.enterText(_dialogFields.at(1), 'Replace the coil');
    await _confirm(tester, 'Submit');

    expect(env.repo.changeRequestPrices, [null]);
  });

  testWidgets('a part queued earlier with a price still sends', (tester) async {
    final env = _Env(
      seeded: [
        OutboxItem(
          key: 'old-part',
          jobId: 'job-1',
          jobLabel: '#101',
          kind: 'part',
          summary: 'Part: Fuse',
          method: 'POST',
          path: '/api/v1/jobs/job-1/parts',
          body: const {
            'name': 'Fuse',
            'quantity': 1,
            'unitPriceMinor': 100,
            'currency': 'USD',
          },
          queuedAt: DateTime.utc(2026, 12, 14),
        ),
      ],
    );
    env.online = true;
    await _pumpWork(tester, env, 'TECHNICIAN');
    final outbox = ProviderScope.containerOf(
      tester.element(find.byType(Scaffold).first),
    ).read(jobOutboxProvider.notifier);
    await outbox.drain();
    await tester.pumpAndSettle();

    expect(env.sent.single.body['unitPriceMinor'], 100);
    expect(env.store.items, isEmpty);
  });
}
