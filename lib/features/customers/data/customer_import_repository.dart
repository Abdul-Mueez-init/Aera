import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/network/api_client.dart';
import '../../../core/network/api_response.dart';

final customerImportRepositoryProvider = Provider<CustomerImportRepository>((
  ref,
) {
  return CustomerImportRepository(ref.watch(apiClientProvider));
});

/// Plain sentences for everything that can go wrong with an import. Nothing
/// the server sent is ever shown as-is, only the sentence for its code.
class ImportMessages {
  const ImportMessages._();

  static const String empty = 'That file has no customers in it.';
  static const String badFile =
      "We couldn't read that file. Please save it again as a CSV file and "
      'choose it again.';
  static const String noNameColumn =
      "We couldn't find a name column. Add First Name and Last Name "
      'columns, or one Name column.';
  static const String tooManyRows =
      'That file has more than 1,000 customers. Please split it and import '
      'up to 1,000 at a time.';
  static const String tooBig =
      'That file is too big. Please choose a file under 1 MB.';
  static const String rateLimited =
      "You've tried too many imports. Please wait a few minutes and try "
      'again.';
  static const String cancelled =
      'Your account is cancelled, so nothing can be imported right now.';
  static const String notAllowed =
      "You don't have permission to import customers.";
  static const String serverTrouble =
      'Something went wrong on our side. Please try again in a moment.';
  static const String offlinePreview =
      "We couldn't reach Aera. Check your connection and try again.";
  static const String offlineCommit =
      "We couldn't confirm the import. Check your customers list before you "
      'try again. Customers already added are skipped, never added twice.';
}

class ImportSummary {
  const ImportSummary({
    required this.total,
    required this.ok,
    required this.created,
    required this.duplicate,
    required this.error,
  });

  /// Rows in the file. `ok` is filled by a check, `created` by an import.
  final int total;
  final int ok;
  final int created;
  final int duplicate;
  final int error;

  factory ImportSummary.fromJson(Map<String, dynamic> json) {
    int read(String key) => (json[key] as num?)?.toInt() ?? 0;
    return ImportSummary(
      total: read('total'),
      ok: read('ok'),
      created: read('created'),
      duplicate: read('duplicate'),
      error: read('error'),
    );
  }
}

class ImportRow {
  const ImportRow({
    required this.row,
    required this.status,
    this.name,
    this.reason,
    this.customerId,
  });

  /// Row in the file; row 1 is the column titles.
  final int row;

  /// `ok`, `created`, `duplicate` or `error`.
  final String status;
  final String? name;
  final String? reason;
  final String? customerId;

  bool get isProblem => status == 'duplicate' || status == 'error';

  factory ImportRow.fromJson(Map<String, dynamic> json) => ImportRow(
    row: (json['row'] as num?)?.toInt() ?? 0,
    status: json['status'] as String? ?? 'error',
    name: json['name'] as String?,
    reason: json['reason'] as String?,
    customerId: json['customerId'] as String?,
  );
}

/// What the check (`/import/preview`) or the import (`/import/commit`) says.
class ImportReport {
  const ImportReport({
    required this.summary,
    required this.ignoredColumns,
    required this.rows,
  });

  final ImportSummary summary;
  final List<String> ignoredColumns;
  final List<ImportRow> rows;

  /// Rows that will be, or were, skipped: already in Aera, or with a problem.
  List<ImportRow> get problemRows =>
      rows.where((row) => row.isProblem).toList(growable: false);

  factory ImportReport.fromJson(Map<String, dynamic> json) {
    final summary = json['summary'];
    if (summary is! Map<String, dynamic>) {
      throw const FormatException('Import response has no summary');
    }
    return ImportReport(
      summary: ImportSummary.fromJson(summary),
      ignoredColumns: [
        for (final column in (json['ignoredColumns'] as List<dynamic>? ?? []))
          column.toString(),
      ],
      rows: [
        for (final row in (json['rows'] as List<dynamic>? ?? []))
          ImportRow.fromJson(row as Map<String, dynamic>),
      ],
    );
  }
}

class CustomerImportRepository {
  CustomerImportRepository(this._client);

  final ApiClient _client;

  /// Reads only: says what an import would do. Changes nothing.
  Future<ImportReport> preview(String csv) => _send(
    '/api/v1/customers/import/preview',
    csv,
    const Duration(seconds: 60),
  );

  /// Adds the customers. The server re-checks the file itself.
  Future<ImportReport> commit(String csv) => _send(
    '/api/v1/customers/import/commit',
    csv,
    const Duration(seconds: 90),
  );

  Future<ImportReport> _send(String path, String csv, Duration timeout) async {
    final res = await _client.post(path, body: {'csv': csv}, timeout: timeout);
    if (res is! Map<String, dynamic>) {
      throw const FormatException('Import response is not an object');
    }
    return ImportReport.fromJson(res);
  }

  /// The sentence to show for [error]. [committing] matters only when the
  /// answer never arrived: an import may then have gone through.
  static String messageFor(Object error, {required bool committing}) {
    if (error is ApiException) {
      switch (error.code) {
        case 'IMPORT_EMPTY':
          return ImportMessages.empty;
        case 'IMPORT_BAD_FILE':
          return ImportMessages.badFile;
        case 'IMPORT_NO_NAME_COLUMN':
          return ImportMessages.noNameColumn;
        case 'IMPORT_TOO_MANY_ROWS':
          return ImportMessages.tooManyRows;
        case 'VALIDATION_FAILED':
          return ImportMessages.tooBig;
        case 'RATE_LIMITED':
          return ImportMessages.rateLimited;
        case 'COMPANY_CANCELLED':
          return ImportMessages.cancelled;
      }
      if (error.statusCode == 429) return ImportMessages.rateLimited;
      if (error.statusCode == 401 || error.statusCode == 403) {
        return ImportMessages.notAllowed;
      }
      return ImportMessages.serverTrouble;
    }
    if (error is FormatException) return ImportMessages.serverTrouble;
    return committing
        ? ImportMessages.offlineCommit
        : ImportMessages.offlinePreview;
  }
}
