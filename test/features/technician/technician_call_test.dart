import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/utils/dialer.dart';
import 'package:aera/core/widgets/aera_button.dart';
import 'package:aera/features/equipment/data/equipment_repository.dart';
import 'package:aera/features/jobs/data/jobs_repository.dart';
import 'package:aera/features/technician/job_brief_screen.dart';
import 'package:aera/features/technician/outbox/job_outbox.dart';
import 'package:aera/features/technician/outbox/job_outbox_provider.dart';
import 'package:aera/features/technician/outbox/outbox_item.dart';
import 'package:aera/features/technician/outbox/outbox_store.dart';
import 'package:aera/features/technician/providers/technician_read_providers.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

class _MemoryStore implements OutboxStore {
  @override
  Future<List<OutboxItem>> load(String scope) async => [];

  @override
  Future<void> save(String scope, List<OutboxItem> items) async {}
}

class _FakeJobsRepository extends JobsRepository {
  _FakeJobsRepository(this.phone)
    : super(ApiClient(baseUrl: 'http://test.local'));

  final String? phone;

  @override
  Future<Object?> getJobJson(String jobId) async => {
    'id': 'job-1',
    'jobNumber': 101,
    'serviceType': 'AC repair',
    'problemDescription': 'No cooling',
    'status': 'SCHEDULED',
    'type': 'REPAIR',
    'customer': {
      'id': 'c-1',
      'firstName': 'Jim',
      'lastName': 'Halpert',
      'phone': phone,
      // The server strips this; a stale saved copy could still hold it.
      'email': 'jim@example.com',
    },
    'serviceAddress': {'id': 'addr-1'},
  };

  @override
  Future<Object?> listFindingsJson(String jobId) async => const <dynamic>[];

  @override
  Future<Object?> listChangeRequestsJson(String jobId) async =>
      const <dynamic>[];
}

class _NoEquipmentRepository extends EquipmentRepository {
  _NoEquipmentRepository() : super(ApiClient(baseUrl: 'http://test.local'));

  @override
  Future<Object?> listForJobJson(String jobId) async => const {
    'items': <dynamic>[],
  };
}

Future<void> _pumpBrief(
  WidgetTester tester, {
  required String? phone,
  List<String>? dialled,
  bool opens = true,
}) async {
  tester.view.physicalSize = const Size(800, 2600);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        jobsRepositoryProvider.overrideWithValue(_FakeJobsRepository(phone)),
        technicianReadCacheProvider.overrideWithValue(null),
        equipmentRepositoryProvider.overrideWithValue(_NoEquipmentRepository()),
        jobOutboxProvider.overrideWith(
          (ref) => JobOutbox(
            store: _MemoryStore(),
            scope: 'user1_co1',
            send: (_) async => const {},
          ),
        ),
        dialerProvider.overrideWithValue((number) async {
          dialled?.add(number);
          return opens;
        }),
      ],
      child: const MaterialApp(home: JobBriefScreen(jobId: 'job-1')),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('a phone number shows a 56dp Call button that dials it', (
    tester,
  ) async {
    final dialled = <String>[];
    await _pumpBrief(tester, phone: '+1 555 0100', dialled: dialled);

    final button = find.ancestor(
      of: find.text('Call'),
      matching: find.byType(AeraButton),
    );
    expect(tester.getSize(button).height, 56);

    await tester.tap(find.text('Call'));
    await tester.pumpAndSettle();

    expect(dialled, ['+1 555 0100']);
  });

  for (final phone in [null, '', '   ']) {
    testWidgets('phone "$phone": no Call button', (tester) async {
      await _pumpBrief(tester, phone: phone);

      expect(find.text('Call'), findsNothing);
    });
  }

  testWidgets('email is never shown', (tester) async {
    await _pumpBrief(tester, phone: '555 0100');

    expect(find.textContaining('jim@example.com'), findsNothing);
  });

  testWidgets('a dialler that will not open says so', (tester) async {
    await _pumpBrief(tester, phone: '555 0100', opens: false);

    await tester.tap(find.text('Call'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 500));

    expect(
      find.text('Could not open phone dialer for 555 0100'),
      findsOneWidget,
    );
  });
}
