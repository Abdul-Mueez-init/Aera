import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/network/api_client.dart';

final accountingRepositoryProvider = Provider<AccountingRepository>((ref) {
  final client = ref.watch(apiClientProvider);
  return AccountingRepository(client);
});

/// How long "Sync now" waits for the server. The backend runs the whole sync
/// inside the request (a small shop takes seconds), so the client's usual
/// 30-second limit is too tight for a first sync with many records.
const Duration accountingSyncTimeout = Duration(minutes: 2);

/// Most recent sync runs loaded to work out each app's last result.
const int accountingRecentRunsPageSize = 50;

/// The accounting apps Aera can copy records into.
enum AccountingProvider {
  quickbooks('QUICKBOOKS_ONLINE', 'QuickBooks', 'quickbooks'),
  xero('XERO', 'Xero', 'xero');

  const AccountingProvider(this.apiValue, this.label, this.pathSegment);

  /// The value the API uses (`QUICKBOOKS_ONLINE`, `XERO`). Never shown to
  /// the owner.
  final String apiValue;

  /// The name the owner knows it by.
  final String label;

  /// Path segment of the connect/disconnect endpoints.
  final String pathSegment;

  static AccountingProvider? fromApi(Object? value) {
    for (final provider in values) {
      if (provider.apiValue == value) return provider;
    }
    return null;
  }
}

enum AccountingConnectionStatus { connected, disconnected, error }

/// One row of `GET /accounting/connections`.
///
/// Mirrors only the fields a screen needs. The API never sends token
/// columns, and nothing technical (`lastError`, external company ID) is
/// modelled because nothing may show it to the owner.
class AccountingConnection {
  const AccountingConnection({
    required this.provider,
    required this.status,
    this.lastSyncAt,
  });

  final AccountingProvider provider;
  final AccountingConnectionStatus status;
  final DateTime? lastSyncAt;

  /// Null for a provider this app version does not know about.
  static AccountingConnection? tryFromJson(Map<String, dynamic> json) {
    final provider = AccountingProvider.fromApi(json['provider']);
    if (provider == null) return null;
    final status = switch (json['status']) {
      'CONNECTED' => AccountingConnectionStatus.connected,
      'ERROR' => AccountingConnectionStatus.error,
      _ => AccountingConnectionStatus.disconnected,
    };
    return AccountingConnection(
      provider: provider,
      status: status,
      lastSyncAt: _parseTime(json['lastSyncAt']),
    );
  }
}

enum SyncRunStatus { running, succeeded, partial, failed }

/// One sync run (`POST /accounting/sync`, `GET /accounting/sync-runs`).
/// Run IDs and error text are deliberately not modelled.
class SyncRun {
  const SyncRun({
    required this.provider,
    required this.status,
    this.createdCount = 0,
    this.updatedCount = 0,
    this.skippedCount = 0,
    this.failedCount = 0,
    this.finishedAt,
  });

  final AccountingProvider provider;
  final SyncRunStatus status;
  final int createdCount;
  final int updatedCount;
  final int skippedCount;
  final int failedCount;
  final DateTime? finishedAt;

  /// Null for a provider or status this app version does not know about.
  static SyncRun? tryFromJson(Map<String, dynamic> json) {
    final provider = AccountingProvider.fromApi(json['provider']);
    final status = switch (json['status']) {
      'RUNNING' => SyncRunStatus.running,
      'SUCCEEDED' => SyncRunStatus.succeeded,
      'PARTIAL' => SyncRunStatus.partial,
      'FAILED' => SyncRunStatus.failed,
      _ => null,
    };
    if (provider == null || status == null) return null;
    return SyncRun(
      provider: provider,
      status: status,
      createdCount: _count(json['createdCount']),
      updatedCount: _count(json['updatedCount']),
      skippedCount: _count(json['skippedCount']),
      failedCount: _count(json['failedCount']),
      finishedAt: _parseTime(json['finishedAt']),
    );
  }
}

DateTime? _parseTime(Object? value) =>
    value is String ? DateTime.tryParse(value)?.toLocal() : null;

int _count(Object? value) => value is num ? value.toInt() : 0;

class AccountingRepository {
  AccountingRepository(this._client);

  final ApiClient _client;

  /// `GET /accounting/connections` (OWNER only). Providers that were never
  /// connected simply have no row.
  Future<List<AccountingConnection>> listConnections() async {
    final res = await _client.get('/api/v1/accounting/connections');
    return (res as List<dynamic>)
        .whereType<Map<String, dynamic>>()
        .map(AccountingConnection.tryFromJson)
        .whereType<AccountingConnection>()
        .toList();
  }

  /// `GET /accounting/sync-runs`, newest first.
  Future<List<SyncRun>> listRecentRuns() async {
    final res = await _client.get(
      '/api/v1/accounting/sync-runs',
      queryParameters: {
        'page': '1',
        'pageSize': '$accountingRecentRunsPageSize',
      },
    );
    final items = (res as Map<String, dynamic>)['items'] as List<dynamic>;
    return items
        .whereType<Map<String, dynamic>>()
        .map(SyncRun.tryFromJson)
        .whereType<SyncRun>()
        .toList();
  }

  /// `POST /accounting/{quickbooks|xero}/connect` — returns the page the
  /// owner must open in a browser to approve the connection. The server
  /// answers 503 `ACCOUNTING_NOT_CONFIGURED` when the provider is not set up.
  Future<String> startConnect(AccountingProvider provider) async {
    final res = await _client.post(
      '/api/v1/accounting/${provider.pathSegment}/connect',
    );
    final url = (res as Map<String, dynamic>)['authorizeUrl'];
    if (url is! String || url.isEmpty) {
      throw const FormatException('Connect response had no authorizeUrl');
    }
    return url;
  }

  /// `POST /accounting/{quickbooks|xero}/disconnect`. The response body is
  /// not used; callers refresh the connection list instead.
  Future<void> disconnect(AccountingProvider provider) async {
    await _client.post('/api/v1/accounting/${provider.pathSegment}/disconnect');
  }

  /// `POST /accounting/sync` — runs one manual sync and returns the finished
  /// run. A partial or failed run is still a normal 200 answer; its own
  /// status says how it went.
  Future<SyncRun> syncNow(AccountingProvider provider) async {
    final res = await _client.post(
      '/api/v1/accounting/sync',
      body: {'provider': provider.apiValue},
      timeout: accountingSyncTimeout,
    );
    final run = SyncRun.tryFromJson(res as Map<String, dynamic>);
    if (run == null) {
      throw const FormatException('Sync response was not a readable run');
    }
    return run;
  }
}
