import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/network/api_response.dart';
import 'package:aera/features/equipment/data/equipment_repository.dart';
import 'package:aera/features/equipment/widgets/add_equipment_sheet.dart';
import 'package:aera/features/equipment/widgets/job_equipment_section.dart';
import 'package:aera/features/jobs/data/jobs_repository.dart';
import 'package:aera/features/technician/outbox/job_outbox.dart';
import 'package:aera/features/technician/outbox/job_outbox_provider.dart';
import 'package:aera/features/technician/outbox/outbox_item.dart';
import 'package:aera/features/technician/outbox/outbox_store.dart';
import 'package:aera/features/technician/providers/technician_read_providers.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const _unitJson = {
  'id': 'eq-1',
  'customerId': 'cust-1',
  'serviceAddressId': 'addr-1',
  'type': 'AC unit',
  'make': 'Carrier',
  'model': '24ACC636A003',
  'serialNumber': 'SN-123',
  'installDate': '2019-06-14',
  'nameplatePhotoKey': 'co/job-1/photo.jpg',
  'notes': null,
};

/// Records what the UI asks for and fails on demand, without any network.
class _FakeEquipmentRepository extends EquipmentRepository {
  _FakeEquipmentRepository({this.units = const [], this.listError})
    : super(ApiClient(baseUrl: 'http://test.local'));

  /// Units as the server sends them.
  final List<Map<String, dynamic>> units;
  final Object? listError;

  /// Errors thrown by successive `createForJob` calls; then calls succeed.
  final List<Object> createErrors = [];
  final List<Map<String, Object?>> created = [];

  @override
  Future<Object?> listForJobJson(String jobId) async {
    if (listError != null) throw listError!;
    return {'items': units};
  }

  @override
  Future<Equipment> createForJob(
    String jobId, {
    required String type,
    required String make,
    required String model,
    String? serialNumber,
    String? nameplatePhotoKey,
  }) async {
    created.add({
      'jobId': jobId,
      'type': type,
      'make': make,
      'model': model,
      'serialNumber': serialNumber,
      'nameplatePhotoKey': nameplatePhotoKey,
    });
    if (createErrors.isNotEmpty) throw createErrors.removeAt(0);
    return Equipment(
      id: 'new-1',
      type: type.trim(),
      make: make.trim(),
      model: model.trim(),
      serialNumber: serialNumber,
    );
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

/// The outbox's server for the add-unit sheet (task 1.13b3b: the sheet
/// saves through the outbox, not the equipment repository). Records the
/// writes it accepted; queued errors are thrown first, in order.
class _FakeOutboxServer {
  final List<OutboxItem> accepted = [];
  final List<Object> errors = [];

  Future<dynamic> call(OutboxItem item) async {
    if (errors.isNotEmpty) throw errors.removeAt(0);
    accepted.add(item);
    return {
      'id': 'new-1',
      'type': item.body['type'],
      'make': item.body['make'],
      'model': item.body['model'],
      'serialNumber': item.body['serialNumber'],
      'nameplatePhotoKey': item.body['nameplatePhotoKey'],
    };
  }
}

class _FakeJobsRepository extends JobsRepository {
  _FakeJobsRepository() : super(ApiClient(baseUrl: 'http://test.local'));

  @override
  Future<Object?> getJobJson(String jobId) async => {
    'id': jobId,
    'jobNumber': 101,
    'serviceType': 'AC repair',
    'problemDescription': 'No cooling',
    'status': 'IN_PROGRESS',
    'type': 'REPAIR',
    'customer': {'id': 'c-1', 'firstName': 'Jim', 'lastName': 'Halpert'},
    'serviceAddress': {'id': 'addr-1'},
  };
}

Widget _host(_FakeEquipmentRepository repo, Widget child) => ProviderScope(
  overrides: [
    equipmentRepositoryProvider.overrideWithValue(repo),
    technicianReadCacheProvider.overrideWithValue(null),
  ],
  child: MaterialApp(
    home: Scaffold(body: SingleChildScrollView(child: child)),
  ),
);

void main() {
  group('Equipment model', () {
    test('parses a unit and exposes the install year', () {
      final unit = Equipment.fromJson(_unitJson);
      expect(unit.id, 'eq-1');
      expect(unit.type, 'AC unit');
      expect(unit.make, 'Carrier');
      expect(unit.model, '24ACC636A003');
      expect(unit.serialNumber, 'SN-123');
      expect(unit.installYear, 2019);
      expect(unit.nameplatePhotoKey, 'co/job-1/photo.jpg');
      expect(unit.notes, isNull);
    });

    test('treats blank optional fields as missing and tolerates bad dates', () {
      final unit = Equipment.fromJson({
        ..._unitJson,
        'serialNumber': '  ',
        'installDate': 'n/a',
      });
      expect(unit.serialNumber, isNull);
      expect(unit.installYear, isNull);
      expect(
        Equipment.fromJson({..._unitJson, 'installDate': null}).installYear,
        isNull,
      );
    });
  });

  group('EquipmentRepository', () {
    test('listForJob reads data.items from the job-scoped endpoint', () async {
      late http.Request captured;
      final mock = MockClient((request) async {
        captured = request;
        return http.Response(
          jsonEncode({
            'data': {
              'items': [_unitJson],
              'page': 1,
              'pageSize': 100,
              'total': 1,
            },
          }),
          200,
          headers: {'content-type': 'application/json'},
        );
      });
      final repo = EquipmentRepository(
        ApiClient(baseUrl: 'http://test.local', client: mock),
      );

      final units = await repo.listForJob('job-1');

      expect(captured.method, 'GET');
      expect(captured.url.path, '/api/v1/jobs/job-1/equipment');
      expect(units, hasLength(1));
      expect(units.single.serialNumber, 'SN-123');
    });

    test('createForJob sends ONLY the job-scoped fields, trimmed', () async {
      late http.Request captured;
      final mock = MockClient((request) async {
        captured = request;
        return http.Response(
          jsonEncode({'data': _unitJson}),
          201,
          headers: {'content-type': 'application/json'},
        );
      });
      final repo = EquipmentRepository(
        ApiClient(baseUrl: 'http://test.local', client: mock),
      );

      final unit = await repo.createForJob(
        'job-1',
        type: ' AC unit ',
        make: 'Carrier',
        model: ' 24ACC636A003 ',
        serialNumber: '   ',
        nameplatePhotoKey: 'co/job-1/photo.jpg',
      );

      expect(captured.method, 'POST');
      expect(captured.url.path, '/api/v1/jobs/job-1/equipment');
      final body = jsonDecode(captured.body) as Map<String, dynamic>;
      expect(body, {
        'type': 'AC unit',
        'make': 'Carrier',
        'model': '24ACC636A003',
        'nameplatePhotoKey': 'co/job-1/photo.jpg',
      });
      // The server rejects these with 422; they must never be sent.
      expect(body.containsKey('customerId'), isFalse);
      expect(body.containsKey('serviceAddressId'), isFalse);
      expect(unit.id, 'eq-1');
    });

    test('createForJob omits the photo key when there is no photo', () async {
      late http.Request captured;
      final mock = MockClient((request) async {
        captured = request;
        return http.Response(
          jsonEncode({'data': _unitJson}),
          201,
          headers: {'content-type': 'application/json'},
        );
      });
      final repo = EquipmentRepository(
        ApiClient(baseUrl: 'http://test.local', client: mock),
      );

      await repo.createForJob(
        'job-1',
        type: 'Furnace',
        make: 'Trane',
        model: 'S9V2',
        serialNumber: 'ABC',
      );

      final body = jsonDecode(captured.body) as Map<String, dynamic>;
      expect(body.containsKey('nameplatePhotoKey'), isFalse);
      expect(body['serialNumber'], 'ABC');
    });
  });

  group('JobEquipmentSection', () {
    testWidgets('lists units with type, make, model, serial and install year', (
      tester,
    ) async {
      final repo = _FakeEquipmentRepository(units: [_unitJson]);
      await tester.pumpWidget(
        _host(repo, const JobEquipmentSection(jobId: 'job-1')),
      );
      await tester.pumpAndSettle();

      expect(find.text('Equipment at this address (1)'), findsOneWidget);
      expect(find.text('Carrier 24ACC636A003'), findsOneWidget);
      expect(find.text('AC unit · Installed 2019'), findsOneWidget);
      expect(find.text('Serial: SN-123'), findsOneWidget);
      expect(find.text('Add unit'), findsOneWidget);
    });

    testWidgets('empty state invites the technician to start with a photo', (
      tester,
    ) async {
      await tester.pumpWidget(
        _host(
          _FakeEquipmentRepository(),
          const JobEquipmentSection(jobId: 'job-1'),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.textContaining('No units on file'), findsOneWidget);
      expect(find.textContaining('photo of its nameplate'), findsOneWidget);
    });

    testWidgets('read-only mode hides the Add unit button', (tester) async {
      await tester.pumpWidget(
        _host(
          _FakeEquipmentRepository(units: [_unitJson]),
          const JobEquipmentSection(jobId: 'job-1', canAdd: false),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('Carrier 24ACC636A003'), findsOneWidget);
      expect(find.text('Add unit'), findsNothing);
    });

    testWidgets('shows a retry when the list cannot be loaded', (tester) async {
      await tester.pumpWidget(
        _host(
          _FakeEquipmentRepository(listError: TimeoutException('slow')),
          const JobEquipmentSection(jobId: 'job-1'),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.textContaining('Could not load equipment'), findsOneWidget);
      expect(find.text('Try again'), findsOneWidget);
    });
  });

  group('AddEquipmentSheet', () {
    late _FakeOutboxServer server;
    late _MemoryOutboxStore store;

    Future<void> openSheet(
      WidgetTester tester,
      _FakeEquipmentRepository repo,
      void Function(AddEquipmentResult?) onResult,
    ) async {
      server = _FakeOutboxServer();
      store = _MemoryOutboxStore();
      tester.view.physicalSize = const Size(800, 2400);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            equipmentRepositoryProvider.overrideWithValue(repo),
            jobsRepositoryProvider.overrideWithValue(_FakeJobsRepository()),
            technicianReadCacheProvider.overrideWithValue(null),
            jobOutboxProvider.overrideWith(
              (ref) => JobOutbox(store: store, scope: 's', send: server.call),
            ),
          ],
          child: MaterialApp(
            home: Builder(
              builder: (context) => Scaffold(
                body: Center(
                  child: ElevatedButton(
                    onPressed: () async {
                      final unit =
                          await showModalBottomSheet<AddEquipmentResult>(
                            context: context,
                            isScrollControlled: true,
                            builder: (_) =>
                                const AddEquipmentSheet(jobId: 'job-1'),
                          );
                      onResult(unit);
                    },
                    child: const Text('open'),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('open'));
      await tester.pumpAndSettle();
    }

    Future<void> goToDetailsAndFill(WidgetTester tester) async {
      // Step 1 is the photo; the image picker is a platform plugin, so these
      // tests take the "no nameplate photo" path to reach step 2.
      expect(find.text('Photo of the nameplate'), findsOneWidget);
      await tester.tap(find.text('No nameplate photo — enter details'));
      await tester.pumpAndSettle();
      expect(find.text('Confirm the unit'), findsOneWidget);

      await tester.tap(find.text('AC unit').first); // quick type chip
      await tester.pump();
      final fields = find.byType(TextFormField);
      await tester.enterText(fields.at(1), 'Carrier');
      await tester.enterText(fields.at(2), '24ACC636A003');
      await tester.enterText(fields.at(3), 'SN-123');
    }

    testWidgets('requires type, make and model before saving', (tester) async {
      final repo = _FakeEquipmentRepository();
      await openSheet(tester, repo, (_) {});
      await tester.tap(find.text('No nameplate photo — enter details'));
      await tester.pumpAndSettle();

      await tester.tap(find.text('Save unit'));
      await tester.pumpAndSettle();

      expect(find.text('Type, make and model are required.'), findsOneWidget);
      expect(server.accepted, isEmpty);
    });

    testWidgets('saves the unit and closes with the created unit', (
      tester,
    ) async {
      final repo = _FakeEquipmentRepository();
      AddEquipmentResult? result;
      await openSheet(tester, repo, (unit) => result = unit);
      await goToDetailsAndFill(tester);

      await tester.tap(find.text('Save unit'));
      await tester.pumpAndSettle();

      expect(server.accepted, hasLength(1));
      final sent = server.accepted.single;
      expect(sent.kind, 'equipment');
      expect(sent.path, '/api/v1/jobs/job-1/equipment');
      expect(sent.body['type'], 'AC unit');
      expect(sent.body['make'], 'Carrier');
      expect(sent.body['model'], '24ACC636A003');
      expect(sent.body['serialNumber'], 'SN-123');
      expect(sent.body.containsKey('nameplatePhotoKey'), isFalse);
      expect(result?.queued, isFalse);
      expect(result?.unit?.id, 'new-1');
      expect(find.text('Confirm the unit'), findsNothing);
    });

    testWidgets(
      'no connection: unit saved on the phone, sheet closes as queued',
      (tester) async {
        final repo = _FakeEquipmentRepository();
        AddEquipmentResult? result;
        await openSheet(tester, repo, (unit) => result = unit);
        server.errors.add(const SocketException('offline'));
        await goToDetailsAndFill(tester);

        await tester.tap(find.text('Save unit'));
        await tester.pumpAndSettle();

        expect(find.text('Confirm the unit'), findsNothing);
        expect(result?.queued, isTrue);
        expect(result?.label, 'Carrier 24ACC636A003');
        expect(server.accepted, isEmpty);
        final queued = store.data['s']!.single;
        expect(queued.kind, 'equipment');
        expect(queued.isPending, isTrue);
        expect(queued.body['make'], 'Carrier');
      },
    );

    testWidgets('shows the server message when the API rejects the save', (
      tester,
    ) async {
      final repo = _FakeEquipmentRepository();
      await openSheet(tester, repo, (_) {});
      server.errors.add(
        const ApiException(
          statusCode: 422,
          code: 'EQUIPMENT_INVALID_PHOTO',
          message: 'Nameplate photo must be a photo uploaded to this job',
        ),
      );
      await goToDetailsAndFill(tester);

      await tester.tap(find.text('Save unit'));
      await tester.pumpAndSettle();

      expect(
        find.text('Nameplate photo must be a photo uploaded to this job'),
        findsOneWidget,
      );
    });
  });
}
