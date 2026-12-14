import 'package:aera/features/technician/cache/read_cache_store.dart';

/// In-memory [ReadCacheStore] for tests, with switches to make storage fail.
class MemoryReadCacheStore implements ReadCacheStore {
  final Map<String, String> data = {};
  bool failWrites = false;
  bool failReads = false;

  @override
  Future<String?> read(String key) async {
    if (failReads) return null;
    return data[key];
  }

  @override
  Future<void> write(String key, String value) async {
    if (failWrites) throw Exception('disk full');
    data[key] = value;
  }

  @override
  Future<void> delete(String key) async {
    data.remove(key);
  }

  @override
  Future<List<String>> keysWithPrefix(String prefix) async => [
    for (final key in data.keys)
      if (key.startsWith(prefix)) key,
  ];
}
