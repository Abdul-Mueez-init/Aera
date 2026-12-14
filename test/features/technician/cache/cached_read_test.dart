import 'dart:async';
import 'dart:io';

import 'package:aera/core/network/api_response.dart';
import 'package:aera/features/technician/cache/cached_read.dart';
import 'package:aera/features/technician/cache/technician_read_cache.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;

import 'memory_read_cache_store.dart';

const _scopeA = 'user1_co1';
const _scopeB = 'user2_co1';
const _key = CacheKey.jobDetail('job-1');

class _Clock {
  DateTime now = DateTime.utc(2026, 12, 15, 9);
  DateTime call() => now;
}

ApiException _api(int status, {String code = 'ERROR'}) => ApiException(
  statusCode: status,
  code: code,
  message: 'server said $status',
);

/// Stands in for `Job.fromJson`: needs an `id` and says what it was given.
String _parse(Object? raw) {
  final map = raw as Map<String, dynamic>;
  return 'job ${map['id']} ${map['status']}';
}

void main() {
  late MemoryReadCacheStore store;
  late _Clock clock;
  late TechnicianReadCache cache;

  setUp(() {
    store = MemoryReadCacheStore();
    clock = _Clock();
    cache = TechnicianReadCache(store: store, scope: _scopeA, now: clock.call);
  });

  Future<CachedRead<String>> read(Future<Object?> Function() fetch) =>
      readThrough<String>(cache: cache, key: _key, fetch: fetch, parse: _parse);

  Future<void> seed({String status = 'SCHEDULED'}) async {
    await read(() async => {'id': 'job-1', 'status': status});
  }

  group('a successful fetch', () {
    test('returns live data and writes the cache', () async {
      final result = await read(
        () async => {'id': 'job-1', 'status': 'SCHEDULED'},
      );

      expect(result.value, 'job job-1 SCHEDULED');
      expect(result.isStale, isFalse);
      expect(result.savedAt, isNull);
      final saved = await cache.load(_key);
      expect(saved!.data, {'id': 'job-1', 'status': 'SCHEDULED'});
      expect(saved.savedAt, clock.now);
    });

    test('replaces the older saved copy', () async {
      await seed(status: 'SCHEDULED');
      clock.now = clock.now.add(const Duration(hours: 3));

      final result = await read(
        () async => {'id': 'job-1', 'status': 'IN_PROGRESS'},
      );

      expect(result.value, 'job job-1 IN_PROGRESS');
      final saved = await cache.load(_key);
      expect(saved!.data, {'id': 'job-1', 'status': 'IN_PROGRESS'});
      expect(saved.savedAt, clock.now);
    });

    test('an answer that does not parse is not saved', () async {
      await expectLater(
        readThrough<String>(
          cache: cache,
          key: _key,
          fetch: () async => 'not a map',
          parse: _parse,
        ),
        throwsA(isA<TypeError>()),
      );
      expect(await cache.load(_key), isNull);
    });
  });

  group('offline', () {
    for (final error in <Object>[
      const SocketException('no route'),
      TimeoutException('GET request timed out'),
      http.ClientException('connection closed'),
    ]) {
      test('${error.runtimeType} serves the saved copy as offline', () async {
        await seed();
        clock.now = clock.now.add(const Duration(hours: 1));

        final result = await read(() async => throw error);

        expect(result.value, 'job job-1 SCHEDULED');
        expect(result.isStale, isTrue);
        expect(result.staleReason, StaleReason.offline);
        expect(result.savedAt, DateTime.utc(2026, 12, 15, 9));
      });
    }

    test('with nothing saved the original error is rethrown', () async {
      const error = SocketException('no route');
      await expectLater(read(() async => throw error), throwsA(same(error)));
    });

    test('a failed refetch leaves the saved copy and its time alone', () async {
      await seed();
      final savedAt = clock.now;
      clock.now = clock.now.add(const Duration(hours: 5));

      await read(() async => throw const SocketException('no route'));

      final saved = await cache.load(_key);
      expect(saved!.savedAt, savedAt);
    });

    test(
      'a login page instead of JSON (captive Wi-Fi) counts as offline',
      () async {
        await seed();
        final result = await read(
          () async => throw _api(200, code: 'INVALID_JSON_RESPONSE'),
        );
        expect(result.staleReason, StaleReason.offline);
      },
    );

    test(
      'a saved copy this version cannot parse is dropped and the error rethrown',
      () async {
        // Saved in a shape _parse cannot read, like data from an older app.
        await cache.save(_key, 'not a map');
        const error = SocketException('no route');

        await expectLater(read(() async => throw error), throwsA(same(error)));
        expect(await cache.load(_key), isNull);
      },
    );

    test('an entry older than 14 days is not served', () async {
      await seed();
      clock.now = clock.now.add(const Duration(days: 15));
      await expectLater(
        read(() async => throw const SocketException('no route')),
        throwsA(isA<SocketException>()),
      );
    });
  });

  group('server answers', () {
    for (final status in [408, 429, 500, 502, 503]) {
      test('$status serves the saved copy as server trouble', () async {
        await seed();
        final result = await read(() async => throw _api(status));
        expect(result.staleReason, StaleReason.serverTrouble);
        expect(result.value, 'job job-1 SCHEDULED');
      });
    }

    test('503 with nothing saved rethrows the server error', () async {
      final error = _api(503);
      await expectLater(read(() async => throw error), throwsA(same(error)));
    });

    for (final status in [403, 404]) {
      test(
        '$status is never served and deletes everything for that job',
        () async {
          await seed();
          await cache.save(const CacheKey.jobFindings('job-1'), [1]);
          await cache.save(const CacheKey.jobEquipment('job-1'), {'items': []});
          await cache.save(const CacheKey.jobDetail('job-2'), {'id': 'job-2'});
          final error = _api(status);

          await expectLater(
            read(() async => throw error),
            throwsA(same(error)),
          );

          expect(await cache.load(_key), isNull);
          expect(await cache.load(const CacheKey.jobFindings('job-1')), isNull);
          expect(
            await cache.load(const CacheKey.jobEquipment('job-1')),
            isNull,
          );
          expect(
            await cache.load(const CacheKey.jobDetail('job-2')),
            isNotNull,
          );
        },
      );
    }

    for (final status in [400, 401, 409, 422]) {
      test(
        '$status is shown, not served, and the saved copy is kept',
        () async {
          await seed();
          final error = _api(status);

          await expectLater(
            read(() async => throw error),
            throwsA(same(error)),
          );

          expect(await cache.load(_key), isNotNull);
        },
      );
    }

    test('an unknown error is shown, not served', () async {
      await seed();
      final error = StateError('bug');
      await expectLater(read(() async => throw error), throwsA(same(error)));
    });

    test('a 404 on a day list removes just that list', () async {
      const list = CacheKey.todayJobs('2026-12-15');
      await cache.save(list, {'jobs': []});
      await cache.save(_key, {'id': 'job-1', 'status': 'NEW'});

      await expectLater(
        readThrough<String>(
          cache: cache,
          key: list,
          fetch: () async => throw _api(404),
          parse: (_) => 'x',
        ),
        throwsA(isA<ApiException>()),
      );

      expect(await cache.load(list), isNull);
      expect(await cache.load(_key), isNotNull);
    });
  });

  group('account isolation', () {
    test(
      'a second account offline never gets the first account\'s copy',
      () async {
        await seed();
        final other = TechnicianReadCache(
          store: store,
          scope: _scopeB,
          now: clock.call,
        );
        const error = SocketException('no route');

        await expectLater(
          readThrough<String>(
            cache: other,
            key: _key,
            fetch: () async => throw error,
            parse: _parse,
          ),
          throwsA(same(error)),
        );
      },
    );
  });

  group('classifyReadFailure', () {
    test('maps each kind of failure', () {
      expect(
        classifyReadFailure(const SocketException('x')),
        ReadFailureKind.offline,
      );
      expect(classifyReadFailure(_api(500)), ReadFailureKind.serverTrouble);
      expect(classifyReadFailure(_api(404)), ReadFailureKind.noLongerAllowed);
      expect(classifyReadFailure(_api(422)), ReadFailureKind.other);
      expect(classifyReadFailure(StateError('x')), ReadFailureKind.other);
    });
  });

  group('CachedRead.map', () {
    test('keeps the stale information', () {
      final saved = DateTime.utc(2026, 12, 14);
      final stale = CachedRead<int>.stale(
        2,
        staleReason: StaleReason.offline,
        savedAt: saved,
      ).map((v) => v * 10);
      expect(stale.value, 20);
      expect(stale.staleReason, StaleReason.offline);
      expect(stale.savedAt, saved);
      expect(const CachedRead<int>.live(1).map((v) => v + 1).isStale, isFalse);
    });
  });

  group('staleBannerText', () {
    final saved = DateTime(2026, 12, 14, 9);

    test('offline under 24 hours', () {
      expect(
        staleBannerText(
          StaleReason.offline,
          savedAt: saved,
          now: saved.add(const Duration(hours: 23, minutes: 59)),
        ),
        "Showing saved job details — you're offline.",
      );
    });

    test('offline at 24 hours or more names the day', () {
      expect(
        staleBannerText(
          StaleReason.offline,
          savedAt: saved,
          now: saved.add(const Duration(hours: 24)),
        ),
        "Showing job details saved Mon 14 Dec. They may be out of date — you're offline.",
      );
    });

    test('server trouble under 24 hours', () {
      expect(
        staleBannerText(
          StaleReason.serverTrouble,
          savedAt: saved,
          now: saved.add(const Duration(hours: 1)),
        ),
        "We couldn't reach the server — showing saved job details.",
      );
    });

    test('server trouble at 24 hours or more names the day', () {
      expect(
        staleBannerText(
          StaleReason.serverTrouble,
          savedAt: saved,
          now: saved.add(const Duration(days: 3)),
        ),
        "We couldn't reach the server — showing job details saved Mon 14 Dec. They may be out of date.",
      );
    });
  });
}
