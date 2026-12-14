import 'dart:convert';

import 'package:aera/features/technician/cache/technician_read_cache.dart';
import 'package:flutter_test/flutter_test.dart';

import 'memory_read_cache_store.dart';

class _Clock {
  DateTime now = DateTime.utc(2026, 12, 15, 9);
  DateTime call() => now;
}

const _scopeA = 'user1_co1';
const _scopeB = 'user2_co1';

TechnicianReadCache _cache(
  MemoryReadCacheStore store,
  _Clock clock, {
  String scope = _scopeA,
}) => TechnicianReadCache(store: store, scope: scope, now: clock.call);

void main() {
  late MemoryReadCacheStore store;
  late _Clock clock;

  setUp(() {
    store = MemoryReadCacheStore();
    clock = _Clock();
  });

  test('saves and loads an answer exactly as the server sent it', () async {
    final cache = _cache(store, clock);
    const key = CacheKey.jobDetail('job-1');
    await cache.save(key, {
      'id': 'job-1',
      'parts': [
        {'name': 'Capacitor', 'quantity': 2},
      ],
    });

    final entry = await cache.load(key);
    expect(entry, isNotNull);
    expect(entry!.data, {
      'id': 'job-1',
      'parts': [
        {'name': 'Capacitor', 'quantity': 2},
      ],
    });
    expect(entry.savedAt, clock.now);
  });

  test('loading something never saved returns null', () async {
    expect(
      await _cache(store, clock).load(const CacheKey.jobDetail('x')),
      isNull,
    );
  });

  test('a new save replaces the old answer and its time', () async {
    final cache = _cache(store, clock);
    const key = CacheKey.jobDetail('job-1');
    await cache.save(key, {'status': 'SCHEDULED'});
    clock.now = clock.now.add(const Duration(hours: 2));
    await cache.save(key, {'status': 'EN_ROUTE'});

    final entry = await cache.load(key);
    expect(entry!.data, {'status': 'EN_ROUTE'});
    expect(entry.savedAt, clock.now);
  });

  test('different kinds for one job do not overwrite each other', () async {
    final cache = _cache(store, clock);
    await cache.save(const CacheKey.jobDetail('j'), {'a': 1});
    await cache.save(const CacheKey.jobFindings('j'), [1, 2]);
    await cache.save(const CacheKey.jobChangeRequests('j'), [3]);
    await cache.save(const CacheKey.jobEquipment('j'), {'items': []});

    expect((await cache.load(const CacheKey.jobDetail('j')))!.data, {'a': 1});
    expect((await cache.load(const CacheKey.jobFindings('j')))!.data, [1, 2]);
    expect((await cache.load(const CacheKey.jobChangeRequests('j')))!.data, [
      3,
    ]);
    expect((await cache.load(const CacheKey.jobEquipment('j')))!.data, {
      'items': [],
    });
  });

  group('account isolation', () {
    test(
      'another account on the same phone never sees these entries',
      () async {
        final a = _cache(store, clock);
        final b = _cache(store, clock, scope: _scopeB);
        await a.save(const CacheKey.jobDetail('job-1'), {'customer': 'Jim'});

        expect(await b.load(const CacheKey.jobDetail('job-1')), isNull);
        expect(await a.load(const CacheKey.jobDetail('job-1')), isNotNull);
      },
    );

    test('saving as one account leaves the other account untouched', () async {
      final a = _cache(store, clock);
      final b = _cache(store, clock, scope: _scopeB);
      await a.save(const CacheKey.jobDetail('job-1'), {'who': 'a'});
      await b.save(const CacheKey.jobDetail('job-1'), {'who': 'b'});

      expect((await a.load(const CacheKey.jobDetail('job-1')))!.data, {
        'who': 'a',
      });
      expect((await b.load(const CacheKey.jobDetail('job-1')))!.data, {
        'who': 'b',
      });
    });

    test(
      'clearAll removes only this account, including lost-index entries',
      () async {
        final a = _cache(store, clock);
        final b = _cache(store, clock, scope: _scopeB);
        await a.save(const CacheKey.jobDetail('job-1'), {'who': 'a'});
        await a.save(const CacheKey.todayJobs('2026-12-15'), {'jobs': []});
        await b.save(const CacheKey.jobDetail('job-1'), {'who': 'b'});
        // The index is lost; the entries must still be found and removed.
        store.data.removeWhere((key, _) => key.endsWith('_index'));

        await a.clearAll();

        expect(await a.load(const CacheKey.jobDetail('job-1')), isNull);
        expect(await a.load(const CacheKey.todayJobs('2026-12-15')), isNull);
        expect((await b.load(const CacheKey.jobDetail('job-1')))!.data, {
          'who': 'b',
        });
        expect(store.data.keys.where((k) => k.contains('.$_scopeA.')), isEmpty);
      },
    );

    test('an id that could reach another key is not saved', () async {
      final a = _cache(store, clock);
      await a.save(const CacheKey.jobDetail('../x.user2_co1.y'), {'x': 1});
      expect(store.data, isEmpty);
    });
  });

  group('expiry', () {
    test('an entry just inside 14 days is served', () async {
      final cache = _cache(store, clock);
      const key = CacheKey.jobDetail('job-1');
      await cache.save(key, {'a': 1});
      clock.now = clock.now.add(const Duration(days: 14));
      expect(await cache.load(key), isNotNull);
    });

    test('an entry older than 14 days is deleted, not served', () async {
      final cache = _cache(store, clock);
      const key = CacheKey.jobDetail('job-1');
      await cache.save(key, {'a': 1});
      clock.now = clock.now.add(const Duration(days: 14, seconds: 1));

      expect(await cache.load(key), isNull);
      expect(
        store.data.keys.where((k) => k.contains('jobDetail_job-1')),
        isEmpty,
      );
    });
  });

  group('damaged data', () {
    test('a corrupt entry reads as nothing and is deleted', () async {
      final cache = _cache(store, clock);
      const key = CacheKey.jobDetail('job-1');
      await cache.save(key, {'a': 1});
      final entryKey = store.data.keys.firstWhere(
        (k) => k.contains('jobDetail_'),
      );
      store.data[entryKey] = '{not json';

      expect(await cache.load(key), isNull);
      expect(store.data.containsKey(entryKey), isFalse);
    });

    test('an entry in an unknown format version reads as nothing', () async {
      final cache = _cache(store, clock);
      const key = CacheKey.jobDetail('job-1');
      await cache.save(key, {'a': 1});
      final entryKey = store.data.keys.firstWhere(
        (k) => k.contains('jobDetail_'),
      );
      store.data[entryKey] =
          '{"v":99,"t":"2026-12-15T09:00:00.000Z","data":{}}';

      expect(await cache.load(key), isNull);
    });

    test('a corrupt index does not stop saving or loading', () async {
      final cache = _cache(store, clock);
      await cache.save(const CacheKey.jobDetail('job-1'), {'a': 1});
      final indexKey = store.data.keys.firstWhere((k) => k.endsWith('_index'));
      store.data[indexKey] = 'garbage';

      await cache.save(const CacheKey.jobDetail('job-2'), {'b': 2});
      expect((await cache.load(const CacheKey.jobDetail('job-1')))!.data, {
        'a': 1,
      });
      expect((await cache.load(const CacheKey.jobDetail('job-2')))!.data, {
        'b': 2,
      });
    });

    test('a storage that fails never throws out of the cache', () async {
      final cache = _cache(store, clock);
      store.failWrites = true;
      await cache.save(const CacheKey.jobDetail('job-1'), {'a': 1});
      store.failReads = true;
      expect(await cache.load(const CacheKey.jobDetail('job-1')), isNull);
      await cache.remove(const CacheKey.jobDetail('job-1'));
      await cache.removeJob('job-1');
      await cache.clearAll();
    });

    test('data that cannot be encoded is skipped without throwing', () async {
      final cache = _cache(store, clock);
      await cache.save(const CacheKey.jobDetail('job-1'), Object());
      expect(await cache.load(const CacheKey.jobDetail('job-1')), isNull);
    });
  });

  group('limits', () {
    test('keeps the 25 most recently saved jobs, all kinds together', () async {
      final cache = _cache(store, clock);
      for (var i = 0; i < TechnicianReadCache.maxJobs + 1; i++) {
        await cache.save(CacheKey.jobDetail('job-$i'), {'i': i});
        await cache.save(CacheKey.jobFindings('job-$i'), [i]);
      }

      // job-0 was the least recently saved: both its kinds are gone.
      expect(await cache.load(const CacheKey.jobDetail('job-0')), isNull);
      expect(await cache.load(const CacheKey.jobFindings('job-0')), isNull);
      // The newest and the second oldest are still there, with their findings.
      expect(await cache.load(const CacheKey.jobDetail('job-1')), isNotNull);
      expect(await cache.load(const CacheKey.jobFindings('job-1')), isNotNull);
      expect(await cache.load(const CacheKey.jobDetail('job-25')), isNotNull);
    });

    test('saving an older job again makes it recent', () async {
      final cache = _cache(store, clock);
      for (var i = 0; i < TechnicianReadCache.maxJobs; i++) {
        await cache.save(CacheKey.jobDetail('job-$i'), {'i': i});
      }
      await cache.save(const CacheKey.jobDetail('job-0'), {'i': 'again'});
      await cache.save(const CacheKey.jobDetail('job-new'), {'i': 'new'});

      expect(await cache.load(const CacheKey.jobDetail('job-0')), isNotNull);
      expect(await cache.load(const CacheKey.jobDetail('job-1')), isNull);
    });

    test(
      'keeps the 7 most recent day lists and never evicts a job for them',
      () async {
        final cache = _cache(store, clock);
        await cache.save(const CacheKey.jobDetail('job-1'), {'a': 1});
        for (var day = 1; day <= TechnicianReadCache.maxTodayLists + 1; day++) {
          await cache.save(CacheKey.todayJobs('2026-12-0$day'), {'day': day});
        }

        expect(
          await cache.load(const CacheKey.todayJobs('2026-12-01')),
          isNull,
        );
        expect(
          await cache.load(const CacheKey.todayJobs('2026-12-02')),
          isNotNull,
        );
        expect(
          await cache.load(const CacheKey.todayJobs('2026-12-08')),
          isNotNull,
        );
        expect(await cache.load(const CacheKey.jobDetail('job-1')), isNotNull);
      },
    );
  });

  group('removing', () {
    test('removeJob deletes every kind for that job only', () async {
      final cache = _cache(store, clock);
      for (final id in ['j1', 'j2']) {
        await cache.save(CacheKey.jobDetail(id), {'id': id});
        await cache.save(CacheKey.jobFindings(id), [id]);
        await cache.save(CacheKey.jobChangeRequests(id), [id]);
        await cache.save(CacheKey.jobEquipment(id), {'id': id});
      }
      await cache.save(const CacheKey.todayJobs('2026-12-15'), {'jobs': []});

      await cache.removeJob('j1');

      for (final key in [
        CacheKey.jobDetail('j1'),
        CacheKey.jobFindings('j1'),
        CacheKey.jobChangeRequests('j1'),
        CacheKey.jobEquipment('j1'),
      ]) {
        expect(await cache.load(key), isNull, reason: '$key');
      }
      expect(await cache.load(const CacheKey.jobDetail('j2')), isNotNull);
      expect(await cache.load(const CacheKey.jobEquipment('j2')), isNotNull);
      expect(
        await cache.load(const CacheKey.todayJobs('2026-12-15')),
        isNotNull,
      );
    });

    test('remove deletes one entry only', () async {
      final cache = _cache(store, clock);
      await cache.save(const CacheKey.jobDetail('j'), {'a': 1});
      await cache.save(const CacheKey.jobFindings('j'), [1]);
      await cache.remove(const CacheKey.jobDetail('j'));
      expect(await cache.load(const CacheKey.jobDetail('j')), isNull);
      expect(await cache.load(const CacheKey.jobFindings('j')), isNotNull);
    });
  });

  test('saves made at the same moment keep the index consistent', () async {
    final cache = _cache(store, clock);
    await Future.wait([
      cache.save(const CacheKey.jobDetail('j'), {'a': 1}),
      cache.save(const CacheKey.jobFindings('j'), [1]),
      cache.save(const CacheKey.jobChangeRequests('j'), [2]),
      cache.save(const CacheKey.jobEquipment('j'), {'e': 1}),
    ]);

    final indexKey = store.data.keys.singleWhere((k) => k.endsWith('_index'));
    final rows = (jsonDecode(store.data[indexKey]!) as Map)['rows'] as List;
    expect(rows, hasLength(4));
  });
}
