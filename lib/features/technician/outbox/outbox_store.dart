import 'dart:convert';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'outbox_item.dart';

/// Where the queued writes live on this device, one list per [scope]
/// (signed-in user + company), so one person's queue is never read, replayed
/// or overwritten by another person using the same phone.
///
/// A tiny interface, like `SessionStore`, so the outbox never knows which
/// storage is used and tests can swap in an in-memory version.
abstract class OutboxStore {
  /// All items saved for [scope], oldest first. Never throws: unreadable
  /// storage or a damaged entry yields fewer items, not a crash at startup.
  Future<List<OutboxItem>> load(String scope);

  /// Replaces everything saved for [scope] with [items].
  Future<void> save(String scope, List<OutboxItem> items);
}

/// Keeps the queue in the platform keystore (same place as the login
/// session) because queued notes can hold customer details. Text only:
/// photo bytes are never put in here.
class SecureOutboxStore implements OutboxStore {
  SecureOutboxStore({FlutterSecureStorage? storage})
    : _storage = storage ?? const FlutterSecureStorage();

  static const String keyPrefix = 'aera_job_outbox_';
  static const int _formatVersion = 1;

  final FlutterSecureStorage _storage;

  String _storageKey(String scope) => '$keyPrefix$scope';

  @override
  Future<List<OutboxItem>> load(String scope) async {
    final String? raw;
    try {
      raw = await _storage.read(key: _storageKey(scope));
    } catch (_) {
      // Cannot be decrypted (for example restored onto a different phone).
      return const [];
    }
    if (raw == null || raw.isEmpty) return const [];
    try {
      final decoded = jsonDecode(raw);
      if (decoded is! Map<String, dynamic>) return const [];
      final list = decoded['items'];
      if (list is! List<dynamic>) return const [];
      return [
        for (final entry in list) ?OutboxItem.tryParse(entry),
      ];
    } catch (_) {
      return const [];
    }
  }

  @override
  Future<void> save(String scope, List<OutboxItem> items) async {
    final key = _storageKey(scope);
    if (items.isEmpty) {
      await _storage.delete(key: key);
      return;
    }
    await _storage.write(
      key: key,
      value: jsonEncode({
        'v': _formatVersion,
        'items': items.map((i) => i.toJson()).toList(),
      }),
    );
  }
}
