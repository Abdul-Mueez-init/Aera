import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/network/api_client.dart';

final quoteFollowUpRepositoryProvider = Provider<QuoteFollowUpRepository>(
  (ref) => QuoteFollowUpRepository(ref.watch(apiClientProvider)),
);

enum FollowUpKind { waiting, approvedUninvoiced }

/// One quote in the queue. There is no quote number: the server sends the
/// job and request numbers where they exist.
class FollowUpRow {
  const FollowUpRow({
    required this.quoteId,
    required this.customerName,
    required this.totalMinor,
    required this.currency,
    required this.daysWaiting,
    this.jobId,
    this.jobNumber,
    this.requestNumber,
    this.expiresAt,
  });

  final String quoteId;
  final String customerName;

  /// Minor units as sent by the server (BigInt serialized as a string).
  final String totalMinor;
  final String currency;
  final int daysWaiting;
  final String? jobId;
  final int? jobNumber;
  final int? requestNumber;
  final DateTime? expiresAt;

  factory FollowUpRow.fromJson(Map<String, dynamic> json) => FollowUpRow(
    quoteId: json['quoteId'] as String,
    customerName: json['customerName'] as String? ?? '',
    totalMinor: json['totalMinor'] as String,
    currency: json['currency'] as String,
    daysWaiting: (json['daysWaiting'] as num).toInt(),
    jobId: json['jobId'] as String?,
    jobNumber: (json['jobNumber'] as num?)?.toInt(),
    requestNumber: (json['requestNumber'] as num?)?.toInt(),
    expiresAt: DateTime.tryParse(json['expiresAt'] as String? ?? '')?.toLocal(),
  );
}

class CurrencyTotal {
  const CurrencyTotal({required this.currency, required this.totalValueMinor});

  final String currency;
  final String totalValueMinor;

  factory CurrencyTotal.fromJson(Map<String, dynamic> json) => CurrencyTotal(
    currency: json['currency'] as String,
    totalValueMinor: json['totalValueMinor'] as String,
  );
}

class FollowUpBucket {
  const FollowUpBucket({
    required this.items,
    required this.page,
    required this.pageCount,
    required this.count,
    required this.totals,
  });

  final List<FollowUpRow> items;
  final int page;
  final int pageCount;

  /// Count and per-currency totals cover every page, not only [items].
  final int count;
  final List<CurrencyTotal> totals;

  bool get hasMore => page < pageCount;

  factory FollowUpBucket.fromJson(
    Map<String, dynamic> bucket,
    Map<String, dynamic> summary,
  ) {
    final meta = bucket['meta'] as Map<String, dynamic>;
    return FollowUpBucket(
      items: (bucket['items'] as List<dynamic>)
          .map((row) => FollowUpRow.fromJson(row as Map<String, dynamic>))
          .toList(),
      page: (meta['page'] as num).toInt(),
      pageCount: (meta['pageCount'] as num).toInt(),
      count: (summary['count'] as num).toInt(),
      totals: (summary['byCurrency'] as List<dynamic>)
          .map((row) => CurrencyTotal.fromJson(row as Map<String, dynamic>))
          .toList(),
    );
  }
}

class FollowUpQueue {
  const FollowUpQueue({
    required this.waiting,
    required this.approvedUninvoiced,
  });

  final FollowUpBucket waiting;
  final FollowUpBucket approvedUninvoiced;

  FollowUpBucket bucket(FollowUpKind kind) => switch (kind) {
    FollowUpKind.waiting => waiting,
    FollowUpKind.approvedUninvoiced => approvedUninvoiced,
  };

  FollowUpQueue withBucket(FollowUpKind kind, FollowUpBucket value) =>
      FollowUpQueue(
        waiting: kind == FollowUpKind.waiting ? value : waiting,
        approvedUninvoiced: kind == FollowUpKind.approvedUninvoiced
            ? value
            : approvedUninvoiced,
      );

  factory FollowUpQueue.fromJson(Map<String, dynamic> json) {
    final summary = json['summary'] as Map<String, dynamic>;
    FollowUpBucket read(String key) => FollowUpBucket.fromJson(
      json[key] as Map<String, dynamic>,
      summary[key] as Map<String, dynamic>,
    );
    return FollowUpQueue(
      waiting: read('waiting'),
      approvedUninvoiced: read('approvedUninvoiced'),
    );
  }
}

class QuoteFollowUpRepository {
  QuoteFollowUpRepository(this._client);

  final ApiClient _client;

  /// OWNER/DISPATCHER only. [page] applies to both buckets on the server.
  Future<FollowUpQueue> getQueue({int page = 1}) async {
    final res = await _client.get(
      '/api/v1/quotes/follow-up-queue',
      queryParameters: {'page': page.toString(), 'pageSize': '20'},
    );
    return FollowUpQueue.fromJson(res as Map<String, dynamic>);
  }
}
