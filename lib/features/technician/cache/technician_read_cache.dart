import 'dart:async';
import 'dart:convert';

import 'read_cache_store.dart';

/// What a cached read holds. Everything except [todayJobs] belongs to one job.
enum CacheKind {
  todayJobs,
  jobDetail,
  jobFindings,
  jobChangeRequests,
  jobEquipment,
}

/// One cached read: a [kind] plus the [id] it is for (a `YYYY-MM-DD` date for
/// [CacheKind.todayJobs], a job id for every other kind).
class CacheKey {
  const CacheKey(this.kind, this.id);

  const CacheKey.todayJobs(String date) : this(CacheKind.todayJobs, date);
  const CacheKey.jobDetail(String jobId) : this(CacheKind.jobDetail, jobId);
  const CacheKey.jobFindings(String jobId) : this(CacheKind.jobFindings, jobId);
  const CacheKey.jobChangeRequests(String jobId)
    : this(CacheKind.jobChangeRequests, jobId);
  const CacheKey.jobEquipment(String jobId)
    : this(CacheKind.jobEquipment, jobId);

  final CacheKind kind;
  final String id;

  /// The job this entry belongs to; null for a day's job list.
  String? get group => kind == CacheKind.todayJobs ? null : id;

  /// Storage name inside one account's cache.
  String get name => '${kind.name}_$id';

  /// Only letters, digits, `_` and `-` (what job ids and dates are made of),
  /// so an odd id can never reach another account's keys.
  bool get isSafe =>
      id.isNotEmpty && RegExp(r'^[A-Za-z0-9_\-]+$').hasMatch(name);

  @override
  bool operator ==(Object other) =>
      other is CacheKey && other.kind == kind && other.id == id;

  @override
  int get hashCode => Object.hash(kind, id);

  @override
  String toString() => 'CacheKey($name)';
}

/// What came back from the cache: the saved server answer (exactly as the
/// server sent it) and when this phone saved it.
class CachedEntry {
  const CachedEntry({required this.data, required this.savedAt});

  final Object data;
  final DateTime savedAt;
}

class _IndexRow {
  _IndexRow({required this.name, required this.group});

  final String name;
  final String? group;
}

/// Task 1.13c-1 — the technician's on-device copy of what the server last
/// said, for one signed-in account.
///
/// Rules (all covered by `technician_read_cache_test.dart`):
///  * One cache per [scope] (user + company, like the outbox). Keys carry the
///    scope, so another account on the same phone never reads, replaces or
///    clears this one's entries.
///  * The cache is best effort. No method throws: a storage problem means
///    "nothing cached", never a failed screen.
///  * A saved answer replaces the previous one under the same key.
///  * An entry older than [maxAge] is deleted instead of served.
///  * At most [maxJobs] jobs (all their kinds together) and [maxTodayLists]
///    day lists are kept; the least recently saved go first.
///  * Calls run one after another, so the small index that tracks recency is
///    never read and rewritten by two saves at once.
class TechnicianReadCache {
  TechnicianReadCache({
    required ReadCacheStore store,
    required String scope,
    DateTime Function()? now,
  }) : assert(scope.isNotEmpty && !scope.contains('.')),
       _store = store,
       _prefix = '$keyPrefix.$scope.',
       _now = now ?? DateTime.now;

  static const String keyPrefix = 'aera_tech_cache';
  static const int maxJobs = 25;
  static const int maxTodayLists = 7;
  static const Duration maxAge = Duration(days: 14);
  static const int _formatVersion = 1;
  static const String _indexName = '_index';

  final ReadCacheStore _store;
  final String _prefix;
  final DateTime Function() _now;

  Future<void> _tail = Future<void>.value();

  Future<T> _serial<T>(Future<T> Function() operation) {
    final result = _tail.then((_) => operation());
    _tail = result.then((_) {}, onError: (_) {});
    return result;
  }

  String _entryKey(CacheKey key) => '$_prefix${key.name}';
  String get _indexKey => '$_prefix$_indexName';

  /// The saved answer for [key], or null when there is none, it is older than
  /// [maxAge], or it cannot be read.
  Future<CachedEntry?> load(CacheKey key) => _serial(() async {
    if (!key.isSafe) return null;
    try {
      final raw = await _store.read(_entryKey(key));
      if (raw == null || raw.isEmpty) return null;
      final entry = _parse(raw);
      if (entry == null || _isExpired(entry.savedAt)) {
        await _dropLocked(key);
        return null;
      }
      return entry;
    } catch (_) {
      return null;
    }
  });

  /// Saves [data] (the decoded server JSON) as the answer for [key].
  Future<void> save(CacheKey key, Object data) => _serial(() async {
    if (!key.isSafe) return;
    try {
      final payload = jsonEncode({
        'v': _formatVersion,
        't': _now().toUtc().toIso8601String(),
        'data': data,
      });
      await _store.write(_entryKey(key), payload);

      final rows = await _readIndex();
      rows.removeWhere((row) => row.name == key.name);
      rows.add(_IndexRow(name: key.name, group: key.group));
      final evicted = _evict(rows);
      await _writeIndex(rows);
      for (final name in evicted) {
        await _store.delete('$_prefix$name');
      }
    } catch (_) {
      // Best effort: the screen already has its answer.
    }
  });

  /// Forgets one entry.
  Future<void> remove(CacheKey key) => _serial(() async {
    try {
      await _dropLocked(key);
    } catch (_) {}
  });

  /// Forgets everything cached for [jobId] (detail, findings, change requests,
  /// equipment), used when the server says the job is no longer ours.
  Future<void> removeJob(String jobId) => _serial(() async {
    try {
      for (final kind in CacheKind.values) {
        if (kind == CacheKind.todayJobs) continue;
        final key = CacheKey(kind, jobId);
        if (key.isSafe) await _store.delete(_entryKey(key));
      }
      final rows = await _readIndex();
      rows.removeWhere((row) => row.group == jobId);
      await _writeIndex(rows);
    } catch (_) {}
  });

  /// Forgets everything this account has cached, including entries the index
  /// has lost track of (it asks the store for every key with this account's
  /// prefix).
  Future<void> clearAll() => _serial(() async {
    try {
      for (final key in await _store.keysWithPrefix(_prefix)) {
        try {
          await _store.delete(key);
        } catch (_) {}
      }
    } catch (_) {}
  });

  CachedEntry? _parse(String raw) {
    try {
      final decoded = jsonDecode(raw);
      if (decoded is! Map<String, dynamic>) return null;
      if (decoded['v'] != _formatVersion) return null;
      final savedAt = DateTime.tryParse(decoded['t'] as String? ?? '');
      final data = decoded['data'];
      if (savedAt == null || data == null) return null;
      return CachedEntry(data: data, savedAt: savedAt);
    } catch (_) {
      return null;
    }
  }

  bool _isExpired(DateTime savedAt) => _now().difference(savedAt) > maxAge;

  Future<void> _dropLocked(CacheKey key) async {
    await _store.delete(_entryKey(key));
    final rows = await _readIndex();
    rows.removeWhere((row) => row.name == key.name);
    await _writeIndex(rows);
  }

  /// Rows are ordered oldest save first, newest last. Walks newest to oldest,
  /// keeping the [maxJobs] most recently saved jobs (all of a kept job's rows)
  /// and the [maxTodayLists] most recent day lists. Removes everything else
  /// from [rows] and returns the dropped entry names.
  List<String> _evict(List<_IndexRow> rows) {
    final keptJobs = <String>{};
    var keptLists = 0;
    final dropped = <_IndexRow>[];
    for (final row in rows.reversed) {
      final job = row.group;
      if (job == null) {
        if (keptLists < maxTodayLists) {
          keptLists++;
        } else {
          dropped.add(row);
        }
      } else if (keptJobs.contains(job)) {
        continue;
      } else if (keptJobs.length < maxJobs) {
        keptJobs.add(job);
      } else {
        dropped.add(row);
      }
    }
    rows.removeWhere(dropped.contains);
    return [for (final row in dropped) row.name];
  }

  Future<List<_IndexRow>> _readIndex() async {
    try {
      final raw = await _store.read(_indexKey);
      if (raw == null || raw.isEmpty) return [];
      final decoded = jsonDecode(raw);
      if (decoded is! Map<String, dynamic>) return [];
      final list = decoded['rows'];
      if (list is! List<dynamic>) return [];
      return [
        for (final entry in list)
          if (entry is Map<String, dynamic> && entry['n'] is String)
            _IndexRow(name: entry['n'] as String, group: entry['g'] as String?),
      ];
    } catch (_) {
      return [];
    }
  }

  Future<void> _writeIndex(List<_IndexRow> rows) async {
    if (rows.isEmpty) {
      await _store.delete(_indexKey);
      return;
    }
    await _store.write(
      _indexKey,
      jsonEncode({
        'v': _formatVersion,
        'rows': [
          for (final row in rows)
            {'n': row.name, if (row.group != null) 'g': row.group},
        ],
      }),
    );
  }
}
