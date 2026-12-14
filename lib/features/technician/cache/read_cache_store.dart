import 'package:flutter_secure_storage/flutter_secure_storage.dart';

/// Where cached technician reads live on this device: a tiny string
/// key/value interface, like `OutboxStore`, so the cache never knows which
/// storage is used and tests can swap in an in-memory version.
abstract class ReadCacheStore {
  /// The saved text for [key], or null when there is none or it cannot be
  /// read. Never throws.
  Future<String?> read(String key);

  Future<void> write(String key, String value);

  Future<void> delete(String key);

  /// Every saved key that starts with [prefix]. Never throws: unreadable
  /// storage yields an empty list.
  Future<List<String>> keysWithPrefix(String prefix);
}

/// Keeps cached reads in the platform keystore, the same place as the login
/// session and the outbox, because job details hold customer names, phone
/// numbers and addresses.
class SecureReadCacheStore implements ReadCacheStore {
  SecureReadCacheStore({FlutterSecureStorage? storage})
    : _storage = storage ?? const FlutterSecureStorage();

  final FlutterSecureStorage _storage;

  @override
  Future<String?> read(String key) async {
    try {
      return await _storage.read(key: key);
    } catch (_) {
      // Cannot be decrypted (for example restored onto a different phone).
      return null;
    }
  }

  @override
  Future<void> write(String key, String value) =>
      _storage.write(key: key, value: value);

  @override
  Future<void> delete(String key) => _storage.delete(key: key);

  /// Uses `readAll`, which decrypts every value in the app's secure storage
  /// (session and outbox included) into memory for a moment. It is only used
  /// when the whole cache is cleared on sign-out, never on a normal read.
  @override
  Future<List<String>> keysWithPrefix(String prefix) async {
    try {
      final all = await _storage.readAll();
      return [
        for (final key in all.keys)
          if (key.startsWith(prefix)) key,
      ];
    } catch (_) {
      return const [];
    }
  }
}
