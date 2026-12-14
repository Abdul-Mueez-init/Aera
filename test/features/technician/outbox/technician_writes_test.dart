import 'dart:convert';
import 'dart:io';

import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/network/api_response.dart';
import 'package:aera/features/equipment/data/equipment_repository.dart';
import 'package:aera/features/jobs/data/jobs_repository.dart';
import 'package:aera/features/technician/data/technician_repository.dart';
import 'package:aera/features/technician/outbox/job_outbox.dart';
import 'package:aera/features/technician/outbox/outbox_item.dart';
import 'package:aera/features/technician/outbox/outbox_store.dart';
import 'package:aera/features/technician/outbox/technician_writes.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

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
  final List<OutboxItem> accepted = [];
  Object? Function(OutboxItem item)? fail;

  Future<dynamic> call(OutboxItem item) async {
    attempts.add(item);
    final error = fail?.call(item);
    if (error != null) throw error;
    accepted.add(item);
    return {'ok': true};
  }
}

Object _offline(OutboxItem _) => const SocketException('offline');

/// What the existing online repositories POST for the same action. They are
/// pointed at a server that always answers 400, so the request is captured
/// and the call ends with an ApiException that is ignored here.
Future<({String path, Object? body})> _onlineRequest(
  Future<void> Function(
    JobsRepository jobs,
    TechnicianRepository tech,
    EquipmentRepository equipment,
  )
  call,
) async {
  late http.Request captured;
  final client = ApiClient(
    baseUrl: 'http://test.local',
    client: MockClient((request) async {
      captured = request;
      return http.Response(
        jsonEncode({
          'error': {'code': 'STOP', 'message': 'stop'},
        }),
        400,
      );
    }),
  );
  try {
    await call(
      JobsRepository(client),
      TechnicianRepository(client),
      EquipmentRepository(client),
    );
  } on ApiException {
    // Expected: only the captured request matters.
  }
  return (path: captured.url.path, body: jsonDecode(captured.body));
}

void main() {
  late _MemoryStore store;
  late _FakeServer server;
  late JobOutbox outbox;
  late TechnicianWrites writes;

  setUp(() async {
    store = _MemoryStore();
    server = _FakeServer();
    outbox = JobOutbox(store: store, scope: 's', send: server.call);
    await outbox.ready;
    writes = TechnicianWrites(outbox);
  });

  tearDown(() {
    if (outbox.mounted) outbox.dispose();
  });

  group('same request as the online repositories', () {
    Future<void> expectSameRequest({
      required String kind,
      required Future<void> Function(
        JobsRepository,
        TechnicianRepository,
        EquipmentRepository,
      )
      online,
      required Future<OutboxSubmitResult> Function() queued,
    }) async {
      final expected = await _onlineRequest(online);
      await queued();
      final item = server.accepted.single;
      expect(item.kind, kind);
      expect(item.method, 'POST');
      expect(item.path, expected.path);
      expect(jsonDecode(jsonEncode(item.body)), expected.body);
    }

    test('note', () {
      return expectSameRequest(
        kind: 'note',
        online: (jobs, tech, _) =>
            tech.addNote('job-1', body: '  Filter changed '),
        queued: () => writes.addNote(
          jobId: 'job-1',
          jobLabel: '#101',
          body: '  Filter changed ',
        ),
      );
    });

    test('part', () {
      return expectSameRequest(
        kind: 'part',
        online: (jobs, tech, _) => tech.addPart(
          'job-1',
          name: ' Capacitor ',
          quantity: 1.5,
          unitPriceMinor: 2500,
          currency: 'usd',
        ),
        queued: () => writes.addPart(
          jobId: 'job-1',
          jobLabel: '#101',
          name: ' Capacitor ',
          quantity: 1.5,
          unitPriceMinor: 2500,
          currency: 'usd',
        ),
      );
    });

    test('finding with every field', () {
      return expectSameRequest(
        kind: 'finding',
        online: (jobs, tech, _) => jobs.addFinding(
          'job-1',
          summary: ' Seized ',
          recommendedWork: ' Replace ',
          estimatedLaborMinutes: 90,
          customerVisible: true,
        ),
        queued: () => writes.addFinding(
          jobId: 'job-1',
          jobLabel: '#101',
          summary: ' Seized ',
          recommendedWork: ' Replace ',
          estimatedLaborMinutes: 90,
          customerVisible: true,
        ),
      );
    });

    test('finding with only a summary', () {
      return expectSameRequest(
        kind: 'finding',
        online: (jobs, tech, _) =>
            jobs.addFinding('job-1', summary: 'Low refrigerant'),
        queued: () => writes.addFinding(
          jobId: 'job-1',
          jobLabel: '#101',
          summary: 'Low refrigerant',
          recommendedWork: '   ',
        ),
      );
    });

    test('status change', () {
      return expectSameRequest(
        kind: 'status',
        online: (jobs, tech, _) =>
            jobs.transitionStatus('job-1', 'WAITING_PARTS'),
        queued: () => writes.transitionStatus(
          jobId: 'job-1',
          jobLabel: '#101',
          status: 'WAITING_PARTS',
        ),
      );
    });

    test('EN_ROUTE status change', () {
      return expectSameRequest(
        kind: 'status',
        online: (jobs, tech, _) => jobs.transitionStatus('job-1', 'EN_ROUTE'),
        queued: () => writes.transitionStatus(
          jobId: 'job-1',
          jobLabel: '#101',
          status: 'EN_ROUTE',
        ),
      );
    });

    test('equipment with a confirmed nameplate photo', () {
      return expectSameRequest(
        kind: 'equipment',
        online: (jobs, tech, equipment) => equipment.createForJob(
          'job-1',
          type: ' AC unit ',
          make: ' Carrier ',
          model: ' 24ACC ',
          serialNumber: ' SN-1 ',
          nameplatePhotoKey: 'tenant/job-1/photo-1.jpg',
        ),
        queued: () => writes.addEquipment(
          jobId: 'job-1',
          jobLabel: '#101',
          type: ' AC unit ',
          make: ' Carrier ',
          model: ' 24ACC ',
          serialNumber: ' SN-1 ',
          nameplatePhotoKey: 'tenant/job-1/photo-1.jpg',
        ),
      );
    });

    test('equipment with only the required fields', () {
      return expectSameRequest(
        kind: 'equipment',
        online: (jobs, tech, equipment) => equipment.createForJob(
          'job-1',
          type: 'Furnace',
          make: 'Trane',
          model: 'XR80',
          serialNumber: '   ',
        ),
        queued: () => writes.addEquipment(
          jobId: 'job-1',
          jobLabel: '#101',
          type: 'Furnace',
          make: 'Trane',
          model: 'XR80',
          serialNumber: '   ',
        ),
      );
    });

    test('complete, with the invoice-draft flag', () {
      return expectSameRequest(
        kind: 'complete',
        online: (jobs, tech, _) =>
            jobs.completeJob('job-1', ' Done ', autoInvoice: true),
        queued: () => writes.completeJob(
          jobId: 'job-1',
          jobLabel: '#101',
          summary: ' Done ',
          autoInvoice: true,
        ),
      );
    });
  });

  group('queueing and draining', () {
    test('offline: every kind of write is saved on the phone', () async {
      server.fail = _offline;

      final results = [
        await writes.addNote(jobId: 'job-1', jobLabel: '#101', body: 'n'),
        await writes.addPart(
          jobId: 'job-1',
          jobLabel: '#101',
          name: 'Fuse',
          quantity: 1,
          unitPriceMinor: 100,
          currency: 'USD',
        ),
        await writes.addFinding(jobId: 'job-1', jobLabel: '#101', summary: 'f'),
        await writes.transitionStatus(
          jobId: 'job-1',
          jobLabel: '#101',
          status: 'IN_PROGRESS',
        ),
        await writes.completeJob(
          jobId: 'job-1',
          jobLabel: '#101',
          summary: 'd',
          autoInvoice: false,
        ),
        await writes.transitionStatus(
          jobId: 'job-1',
          jobLabel: '#101',
          status: 'EN_ROUTE',
        ),
        await writes.addEquipment(
          jobId: 'job-1',
          jobLabel: '#101',
          type: 'AC unit',
          make: 'Carrier',
          model: '24ACC',
        ),
      ];

      expect(results, everyElement(isA<OutboxQueued>()));
      expect(outbox.state.pendingCount, 7);
      expect(
        [for (final i in outbox.state.pending) i.kind],
        [
          'note',
          'part',
          'finding',
          'status',
          'complete',
          'status',
          'equipment',
        ],
      );
      expect(outbox.state.pending[5].summary, 'On the way');
      expect(outbox.state.pending[6].summary, 'Unit: Carrier 24ACC');
      expect(outbox.state.pending[6].path, '/api/v1/jobs/job-1/equipment');
    });

    test('a direct send that finishes also sends what is waiting', () async {
      server.fail = _offline;
      await writes.addNote(jobId: 'job-2', jobLabel: '#102', body: 'waiting');
      expect(outbox.state.pendingCount, 1);

      server.fail = null; // back online
      final result = await writes.addNote(
        jobId: 'job-1',
        jobLabel: '#101',
        body: 'now',
      );
      await outbox.drain(); // joins the run the write started

      expect(result, isA<OutboxSent>());
      expect([for (final i in server.accepted) i.jobId], ['job-1', 'job-2']);
      expect(outbox.state.items, isEmpty);
    });

    test(
      'a server answer on the first attempt also sends what is waiting',
      () async {
        server.fail = _offline;
        await writes.addNote(jobId: 'job-2', jobLabel: '#102', body: 'waiting');

        server.fail = (i) => i.jobId == 'job-1'
            ? const ApiException(
                statusCode: 422,
                code: 'VALIDATION_FAILED',
                message: 'bad',
              )
            : null;
        await expectLater(
          writes.addNote(jobId: 'job-1', jobLabel: '#101', body: 'bad'),
          throwsA(isA<ApiException>()),
        );
        await outbox.drain();

        expect([for (final i in server.accepted) i.jobId], ['job-2']);
      },
    );

    test('a write that only queued does not trigger another send', () async {
      server.fail = _offline;
      await writes.addNote(jobId: 'job-2', jobLabel: '#102', body: 'a');
      final before = server.attempts.length;

      await writes.addNote(jobId: 'job-1', jobLabel: '#101', body: 'b');
      await outbox.drain();

      // job-1's own first attempt, plus the first waiting item that the
      // explicit drain() above tries. Nothing else sent in between.
      expect(server.attempts.length, before + 2);
    });
  });

  group('plain-words errors', () {
    test('a lost connection says it needs a connection', () {
      expect(
        writeErrorMessage(const SocketException('x'), fallback: 'f'),
        kNeedsConnectionMessage,
      );
      expect(
        kNeedsConnectionMessage,
        "This needs a connection. Try again when you're back online.",
      );
    });

    test(
      'a server answer keeps its own text; anything else uses the fallback',
      () {
        expect(
          writeErrorMessage(
            const ApiException(
              statusCode: 422,
              code: 'X',
              message: 'Server says',
            ),
            fallback: 'f',
          ),
          'Server says',
        );
        expect(writeErrorMessage(StateError('x'), fallback: 'f'), 'f');
      },
    );

    test('banner wording', () {
      expect(kFailedUpdateMessage, "This update couldn't be sent.");
      expect(
        kExpiredUpdateMessage,
        'This update is too old to send safely. Please check it and re-enter it if needed.',
      );
      expect(
        kDependencyFailedMessage,
        "This unit couldn't be sent because its nameplate photo couldn't be sent.",
      );
    });
  });
}
