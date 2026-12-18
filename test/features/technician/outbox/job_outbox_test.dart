import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:aera/core/network/api_response.dart';
import 'package:aera/features/technician/outbox/job_outbox.dart';
import 'package:aera/features/technician/outbox/outbox_item.dart';
import 'package:aera/features/technician/outbox/outbox_store.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;

final _uuidV4 = RegExp(
  r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
);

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

/// Stands in for the API: records every call, and fails the ones [fail]
/// picks. `fail` returns the error to throw, or null to let the call succeed.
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

  List<String> get acceptedSummaries => [for (final i in accepted) i.summary];
}

ApiException _api(int status, String code) =>
    ApiException(statusCode: status, code: code, message: 'server text');

Object _offline(OutboxItem _) => const SocketException('offline');

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late _MemoryStore store;
  late _FakeServer server;
  late DateTime now;
  final created = <JobOutbox>[];

  setUp(() {
    store = _MemoryStore();
    server = _FakeServer();
    now = DateTime.utc(2026, 12, 14, 9);
  });

  tearDown(() {
    for (final outbox in created) {
      if (outbox.mounted) outbox.dispose();
    }
    created.clear();
  });

  Future<JobOutbox> make({
    String scope = 'user1_co1',
    bool enabled = true,
  }) async {
    final outbox = JobOutbox(
      store: store,
      scope: scope,
      send: server.call,
      enabled: enabled,
      clock: () => now,
    );
    created.add(outbox);
    await outbox.ready;
    return outbox;
  }

  Future<OutboxSubmitResult> submit(
    JobOutbox outbox,
    String summary, {
    String jobId = 'job-1',
  }) => outbox.submit(
    jobId: jobId,
    jobLabel: '#101 · Jim Halpert',
    kind: 'note',
    summary: summary,
    path: '/api/v1/jobs/$jobId/notes',
    body: {'body': summary, 'visibility': 'INTERNAL'},
  );

  group('submit', () {
    test(
      'online: sends once with a UUID key and leaves nothing queued',
      () async {
        final outbox = await make();

        final result = await submit(outbox, 'A');

        expect(result, isA<OutboxSent>());
        expect(server.accepted, hasLength(1));
        expect(server.accepted.single.key, matches(_uuidV4));
        expect(server.accepted.single.method, 'POST');
        expect(outbox.state.items, isEmpty);
        expect(store.data['user1_co1'], isEmpty);
      },
    );

    test(
      'offline: queues, keeps the key, and persists before returning',
      () async {
        server.fail = _offline;
        final outbox = await make();

        final result = await submit(outbox, 'A');

        expect(result, isA<OutboxQueued>());
        final item = (result as OutboxQueued).item;
        expect(item.key, matches(_uuidV4));
        expect(item.jobLabel, '#101 · Jim Halpert');
        expect(item.queuedAt, now);
        expect(outbox.state.pendingCount, 1);
        expect(store.data['user1_co1']!.single.key, item.key);
      },
    );

    test('a timeout also queues (the server may have received it)', () async {
      server.fail = (_) => TimeoutException('POST request timed out');
      final outbox = await make();

      expect(await submit(outbox, 'A'), isA<OutboxQueued>());
      expect(outbox.state.pendingCount, 1);
    });

    test('a connection-level http error also queues', () async {
      server.fail = (_) => http.ClientException('connection closed');
      final outbox = await make();

      expect(await submit(outbox, 'A'), isA<OutboxQueued>());
    });

    test(
      'a server answer on the first attempt is rethrown and not queued',
      () async {
        server.fail = (_) => _api(422, 'VALIDATION_FAILED');
        final outbox = await make();

        await expectLater(submit(outbox, 'A'), throwsA(isA<ApiException>()));

        expect(outbox.state.items, isEmpty);
        expect(store.data['user1_co1'], isEmpty);
      },
    );

    test('a 5xx on the first attempt is rethrown and not queued', () async {
      server.fail = (_) => _api(503, 'HTTP_503');
      final outbox = await make();

      await expectLater(submit(outbox, 'A'), throwsA(isA<ApiException>()));
      expect(outbox.state.items, isEmpty);
    });

    test('refuses writes while signed out', () async {
      final outbox = await make(scope: 'signed-out', enabled: false);

      await expectLater(submit(outbox, 'A'), throwsStateError);
      expect(server.attempts, isEmpty);
    });
  });

  group('idempotency key stability', () {
    test('same key on every retry and after an app restart', () async {
      server.fail = _offline;
      final first = await make();
      final queued = (await submit(first, 'A') as OutboxQueued).item;

      await first.drain();
      await first.drain();

      // App restart: a new outbox over the same saved queue.
      first.dispose();
      final second = await make();
      expect(second.state.pending.single.key, queued.key);
      await second.drain();

      server.fail = null;
      await second.drain();

      expect(server.attempts.map((i) => i.key).toSet(), {queued.key});
      expect(server.attempts.length, greaterThanOrEqualTo(4));
      expect(server.accepted.single.key, queued.key);
      expect(second.state.items, isEmpty);
    });
  });

  group('ordered replay', () {
    test('replays in the original order across jobs', () async {
      server.fail = _offline;
      final outbox = await make();
      await submit(outbox, 'A', jobId: 'job-1');
      await submit(outbox, 'B', jobId: 'job-1');
      await submit(outbox, 'C', jobId: 'job-2');
      expect(outbox.state.pendingCount, 3);

      server.fail = null;
      await outbox.drain();

      expect(server.acceptedSummaries, ['A', 'B', 'C']);
      expect(outbox.state.items, isEmpty);
      expect(store.data['user1_co1'], isEmpty);
    });

    test('a new write queues behind waiting writes for the same job', () async {
      server.fail = _offline;
      final outbox = await make();
      await submit(outbox, 'A');

      server.fail = null; // back online
      final result = await submit(outbox, 'B');

      expect(server.acceptedSummaries, ['A', 'B']);
      expect(result, isA<OutboxSent>());
      expect(outbox.state.items, isEmpty);
    });

    test(
      'a network failure during replay stops and keeps everything',
      () async {
        server.fail = _offline;
        final outbox = await make();
        await submit(outbox, 'A', jobId: 'job-1');
        await submit(outbox, 'B', jobId: 'job-2');
        final callsBefore = server.attempts.length;

        await outbox.drain();

        // Only the first item was tried; the second was not even attempted.
        expect(server.attempts.length, callsBefore + 1);
        expect(server.attempts.last.summary, 'A');
        expect(outbox.state.pendingCount, 2);
        expect(outbox.state.failed, isEmpty);
      },
    );

    test('concurrent drains share one run and send each item once', () async {
      server.fail = _offline;
      final outbox = await make();
      await submit(outbox, 'A');
      await submit(outbox, 'B');

      server.fail = null;
      await Future.wait([outbox.drain(), outbox.drain(), outbox.drain()]);

      expect(server.acceptedSummaries, ['A', 'B']);
    });
  });

  group('409 in progress and temporary server trouble', () {
    test('409 keeps the item, backs off, and holds back later items', () async {
      server.fail = _offline;
      final outbox = await make();
      await submit(outbox, 'A', jobId: 'job-1');
      await submit(outbox, 'B', jobId: 'job-2');

      server.fail = (i) =>
          i.summary == 'A' ? _api(409, 'IDEMPOTENCY_KEY_IN_PROGRESS') : null;
      await outbox.drain();

      final a = outbox.state.pending.first;
      expect(a.summary, 'A');
      expect(outbox.state.pendingCount, 2);
      expect(outbox.state.failed, isEmpty);
      expect(server.accepted, isEmpty);
      expect(a.nextAttemptAt, now.add(outboxBackoff(a.attempts)));

      // Still inside the back-off window: nothing is sent at all.
      final callsInWindow = server.attempts.length;
      await outbox.drain();
      expect(server.attempts.length, callsInWindow);

      // Window over and the server is free: both go, in order.
      now = now.add(outboxBackoff(a.attempts) + const Duration(seconds: 1));
      server.fail = null;
      await outbox.drain();
      expect(server.acceptedSummaries, ['A', 'B']);
    });

    test('503 and 429 and 401 keep the item instead of failing it', () async {
      for (final status in [503, 429, 401]) {
        store = _MemoryStore();
        server = _FakeServer();
        server.fail = _offline;
        final outbox = await make();
        await submit(outbox, 'A');

        server.fail = (_) => _api(status, 'HTTP_$status');
        await outbox.drain();

        expect(outbox.state.pendingCount, 1, reason: 'status $status');
        expect(outbox.state.failed, isEmpty, reason: 'status $status');
        expect(outbox.state.pending.single.nextAttemptAt, isNotNull);
      }
    });

    test('403 COMPANY_CANCELLED keeps queued work, in order, and it goes out '
        'after the company is reopened', () async {
      server.fail = _offline;
      final outbox = await make();
      await submit(outbox, 'A', jobId: 'job-1');
      await submit(outbox, 'B', jobId: 'job-2');

      // The company is cancelled: every write is answered 403.
      server.fail = (_) => _api(403, 'COMPANY_CANCELLED');
      await outbox.drain();

      final a = outbox.state.pending.first;
      expect(a.summary, 'A');
      expect(outbox.state.pendingCount, 2);
      expect(outbox.state.failed, isEmpty);
      expect(server.accepted, isEmpty);
      expect(a.nextAttemptAt, now.add(outboxBackoff(a.attempts)));
      // The saved queue still holds both, so a restart loses nothing.
      expect(store.data['user1_co1'], hasLength(2));

      // Reopened: the same items go out, A before B.
      now = now.add(outboxBackoff(a.attempts) + const Duration(seconds: 1));
      server.fail = null;
      await outbox.drain();

      expect(server.acceptedSummaries, ['A', 'B']);
      expect(outbox.state.items, isEmpty);
    });

    test('a 403 with any other code is still a rejection', () async {
      server.fail = _offline;
      final outbox = await make();
      await submit(outbox, 'A');

      server.fail = (_) => _api(403, 'FORBIDDEN');
      await outbox.drain();

      expect(outbox.state.failed, hasLength(1));
      expect(outbox.state.pendingCount, 0);
    });

    test('a 2xx whose body could not be read counts as sent', () async {
      server.fail = _offline;
      final outbox = await make();
      await submit(outbox, 'A');

      server.fail = (_) => ApiException(
        statusCode: 201,
        code: 'INVALID_JSON_RESPONSE',
        message: 'x',
      );
      await outbox.drain();

      expect(outbox.state.items, isEmpty);
    });
  });

  group('deterministic rejections', () {
    test('key reuse is marked failed and the rest keeps syncing', () async {
      server.fail = _offline;
      final outbox = await make();
      await submit(outbox, 'A', jobId: 'job-1');
      await submit(outbox, 'B', jobId: 'job-2');

      server.fail = (i) =>
          i.summary == 'A' ? _api(422, 'IDEMPOTENCY_KEY_REUSED') : null;
      await outbox.drain();

      expect(server.acceptedSummaries, ['B']);
      final failed = outbox.state.failed.single;
      expect(failed.summary, 'A');
      expect(failed.failureReason, OutboxFailureReason.rejected);
      expect(failed.failureCode, 'IDEMPOTENCY_KEY_REUSED');
      expect(outbox.state.pendingCount, 0);

      // A failed item is never sent again.
      final calls = server.attempts.length;
      await outbox.drain();
      expect(server.attempts.length, calls);
    });

    test(
      'a stored VALIDATION_FAILED replay is a failure, not a success',
      () async {
        server.fail = _offline;
        final outbox = await make();
        await submit(outbox, 'A');

        server.fail = (_) => _api(422, 'VALIDATION_FAILED');
        await outbox.drain();

        expect(outbox.state.failed.single.summary, 'A');
        expect(outbox.state.failed.single.isFailed, isTrue);
      },
    );

    test('403 and 404 are failures too', () async {
      for (final status in [403, 404]) {
        store = _MemoryStore();
        server = _FakeServer();
        server.fail = _offline;
        final outbox = await make();
        await submit(outbox, 'A');

        server.fail = (_) => _api(status, 'HTTP_$status');
        await outbox.drain();

        expect(outbox.state.failed, hasLength(1), reason: 'status $status');
      }
    });

    test('only failed items can be discarded, and it is saved', () async {
      server.fail = _offline;
      final outbox = await make();
      await submit(outbox, 'A', jobId: 'job-1');
      await submit(outbox, 'B', jobId: 'job-2');
      final pendingKey = outbox.state.pending.last.key;
      server.fail = (i) => i.summary == 'A' ? _api(422, 'X') : _offline(i);
      await outbox.drain();
      final failedKey = outbox.state.failed.single.key;

      expect(await outbox.discard(pendingKey), isFalse);
      expect(await outbox.discard(failedKey), isTrue);

      expect(outbox.state.failed, isEmpty);
      expect(outbox.state.pendingCount, 1);
      expect(store.data['user1_co1']!.map((i) => i.key), [pendingKey]);
    });
  });

  group('7-day expiry', () {
    test('an item past the window is failed, never sent', () async {
      server.fail = _offline;
      final outbox = await make();
      await submit(outbox, 'A');
      final callsBefore = server.attempts.length;

      now = now.add(kOutboxMaxAge);
      server.fail = null;
      await outbox.drain();

      expect(server.attempts.length, callsBefore);
      final failed = outbox.state.failed.single;
      expect(failed.failureReason, OutboxFailureReason.expired);
    });

    test('an item just inside the window is still sent', () async {
      server.fail = _offline;
      final outbox = await make();
      await submit(outbox, 'A');

      now = now.add(kOutboxMaxAge - const Duration(minutes: 1));
      server.fail = null;
      await outbox.drain();

      expect(server.acceptedSummaries, ['A']);
    });

    test('the window leaves a safety margin below the server\'s 7 days', () {
      expect(kOutboxMaxAge, lessThan(const Duration(days: 7)));
    });
  });

  group('per-person queues', () {
    test(
      'another account on the same phone never sees or replays the queue',
      () async {
        server.fail = _offline;
        final mine = await make(scope: 'user1_co1');
        await submit(mine, 'A');

        server.fail = null;
        final theirs = await make(scope: 'user2_co1');
        await theirs.drain();

        expect(theirs.state.items, isEmpty);
        expect(server.accepted, isEmpty);
        expect(store.data['user1_co1'], hasLength(1));
      },
    );
  });

  group('wording and helpers', () {
    test('pending count wording', () {
      expect(pendingUpdatesLabel(0), '');
      expect(pendingUpdatesLabel(1), '1 update waiting to send');
      expect(pendingUpdatesLabel(3), '3 updates waiting to send');
    });

    test('saved-on-phone message is plain words', () {
      expect(
        kSavedOnPhoneMessage,
        "Saved on your phone — will send when you're back online.",
      );
    });

    test('back-off grows and is capped at five minutes', () {
      expect(outboxBackoff(1), const Duration(seconds: 5));
      expect(outboxBackoff(2), const Duration(seconds: 15));
      expect(outboxBackoff(3), const Duration(seconds: 45));
      expect(outboxBackoff(4), const Duration(seconds: 135));
      expect(outboxBackoff(5), const Duration(minutes: 5));
      expect(outboxBackoff(50), const Duration(minutes: 5));
    });

    test('classifyOutboxError', () {
      expect(
        classifyOutboxError(const SocketException('x')),
        OutboxErrorKind.network,
      );
      expect(
        classifyOutboxError(TimeoutException('x')),
        OutboxErrorKind.network,
      );
      expect(
        classifyOutboxError(_api(409, 'IDEMPOTENCY_KEY_IN_PROGRESS')),
        OutboxErrorKind.inProgress,
      );
      expect(
        classifyOutboxError(_api(409, 'HANDSHAKE_NOT_AVAILABLE')),
        OutboxErrorKind.rejected,
      );
      expect(classifyOutboxError(_api(500, 'E')), OutboxErrorKind.retryLater);
      expect(
        classifyOutboxError(_api(403, 'COMPANY_CANCELLED')),
        OutboxErrorKind.retryLater,
      );
      expect(
        classifyOutboxError(_api(403, 'FORBIDDEN')),
        OutboxErrorKind.rejected,
      );
      expect(classifyOutboxError(_api(422, 'E')), OutboxErrorKind.rejected);
      expect(classifyOutboxError(StateError('x')), OutboxErrorKind.retryLater);
    });
  });

  group('OutboxItem and key', () {
    test('generated keys are v4 UUIDs and differ', () {
      final keys = List.generate(50, (_) => generateIdempotencyKey());
      expect(keys, everyElement(matches(_uuidV4)));
      expect(keys.toSet(), hasLength(50));
    });

    test('json round trip, and damaged entries are rejected', () {
      final item = OutboxItem(
        key: generateIdempotencyKey(),
        jobId: 'job-1',
        jobLabel: '#101',
        kind: 'part',
        summary: 'Part: capacitor',
        method: 'POST',
        path: '/api/v1/jobs/job-1/parts',
        body: const {'name': 'Capacitor', 'quantity': 1},
        queuedAt: DateTime.utc(2026, 12, 14, 9),
        attempts: 2,
        nextAttemptAt: DateTime.utc(2026, 12, 14, 9, 1),
      );

      final back = OutboxItem.tryParse(item.toJson())!;
      expect(back.key, item.key);
      expect(back.body, item.body);
      expect(back.attempts, 2);
      expect(back.queuedAt.isAtSameMomentAs(item.queuedAt), isTrue);
      expect(back.nextAttemptAt!.isAtSameMomentAs(item.nextAttemptAt!), isTrue);

      expect(OutboxItem.tryParse(null), isNull);
      expect(OutboxItem.tryParse({'key': 'x'}), isNull);
      expect(OutboxItem.tryParse({...item.toJson(), 'status': 'nope'}), isNull);
    });
  });

  group('SecureOutboxStore', () {
    OutboxItem sample(String key) => OutboxItem(
      key: key,
      jobId: 'job-1',
      jobLabel: '#101',
      kind: 'note',
      summary: 'Field note',
      method: 'POST',
      path: '/api/v1/jobs/job-1/notes',
      body: const {'body': 'hi'},
      queuedAt: DateTime.utc(2026, 12, 14),
    );

    test('saves, loads in order, and clears when empty', () async {
      FlutterSecureStorage.setMockInitialValues({});
      final secure = SecureOutboxStore();
      final a = generateIdempotencyKey();
      final b = generateIdempotencyKey();

      await secure.save('u_c', [sample(a), sample(b)]);
      expect([for (final i in await secure.load('u_c')) i.key], [a, b]);
      expect(await secure.load('someone_else'), isEmpty);

      await secure.save('u_c', const []);
      expect(await secure.load('u_c'), isEmpty);
    });

    test('unreadable data and damaged entries never throw', () async {
      final good = sample(generateIdempotencyKey());
      FlutterSecureStorage.setMockInitialValues({
        '${SecureOutboxStore.keyPrefix}broken': '{not json',
        '${SecureOutboxStore.keyPrefix}mixed':
            '{"v":1,"items":[{"junk":true},${_encode(good)}]}',
      });
      final secure = SecureOutboxStore();

      expect(await secure.load('broken'), isEmpty);
      expect([for (final i in await secure.load('mixed')) i.key], [good.key]);
    });
  });
}

String _encode(OutboxItem item) => jsonEncode(item.toJson());
