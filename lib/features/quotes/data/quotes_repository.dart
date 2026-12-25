import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../../core/network/api_client.dart';

final quotesRepositoryProvider = Provider<QuotesRepository>((ref) {
  final client = ref.watch(apiClientProvider);
  return QuotesRepository(client);
});

class QuoteCustomer {
  const QuoteCustomer({
    required this.id,
    required this.firstName,
    required this.lastName,
    this.email,
  });

  final String id;
  final String firstName;
  final String lastName;
  final String? email;

  String get fullName => '$firstName $lastName'.trim();

  factory QuoteCustomer.fromJson(Map<String, dynamic> json) => QuoteCustomer(
    id: json['id'] as String,
    firstName: json['firstName'] as String? ?? '',
    lastName: json['lastName'] as String? ?? '',
    email: json['email'] as String?,
  );
}

/// The narrow `{id, jobNumber, status}` shape `quoteSelect()` actually
/// returns for the attached job — deliberately not the full `Job` model
/// from `jobs_repository.dart`, same "too narrow to reuse" call made for
/// `/schedule` in Phase 5.
class QuoteJobRef {
  const QuoteJobRef({
    required this.id,
    required this.jobNumber,
    required this.status,
  });

  final String id;
  final int jobNumber;
  final String status;

  factory QuoteJobRef.fromJson(Map<String, dynamic> json) => QuoteJobRef(
    id: json['id'] as String,
    jobNumber: json['jobNumber'] as int? ?? 0,
    status: json['status'] as String? ?? '',
  );
}

class QuoteItem {
  const QuoteItem({
    required this.id,
    required this.description,
    required this.quantity,
    required this.unitPriceMinor,
    required this.totalMinor,
    required this.sortOrder,
  });

  final String id;
  final String description;
  final double quantity;
  final int unitPriceMinor;
  final int totalMinor;
  final int sortOrder;

  factory QuoteItem.fromJson(Map<String, dynamic> json) => QuoteItem(
    id: json['id'] as String,
    description: json['description'] as String? ?? '',
    // quantity is a Postgres Decimal, serialized by the backend as a
    // JSON string (see quote.service.ts `jsonSafe`) — never parse as num.
    quantity: double.tryParse(json['quantity']?.toString() ?? '') ?? 0,
    // unitPriceMinor/totalMinor are Postgres BigInt, serialized as strings.
    unitPriceMinor: int.tryParse(json['unitPriceMinor']?.toString() ?? '') ?? 0,
    totalMinor: int.tryParse(json['totalMinor']?.toString() ?? '') ?? 0,
    sortOrder: json['sortOrder'] as int? ?? 0,
  );
}

class QuoteApprovalEvent {
  const QuoteApprovalEvent({
    required this.id,
    required this.action,
    required this.source,
    required this.createdAt,
    this.actorName,
  });

  final String id;
  final String action;
  final String source;
  final DateTime createdAt;
  final String? actorName;

  factory QuoteApprovalEvent.fromJson(Map<String, dynamic> json) {
    final actor = json['actor'] as Map<String, dynamic>?;
    final name = actor != null
        ? '${actor['firstName'] ?? ''} ${actor['lastName'] ?? ''}'.trim()
        : null;
    return QuoteApprovalEvent(
      id: json['id'] as String,
      action: json['action'] as String? ?? '',
      source: json['source'] as String? ?? '',
      createdAt:
          (DateTime.tryParse(json['createdAt'] as String? ?? '') ??
                  DateTime.now())
              .toLocal(),
      actorName: (name == null || name.isEmpty) ? null : name,
    );
  }
}

/// One recorded follow-up call on a quote. Sent by the quote detail call only.
class QuoteFollowUpAttempt {
  const QuoteFollowUpAttempt({
    required this.outcome,
    required this.recordedAt,
    this.note,
  });

  final String outcome;

  /// When Aera recorded the call, which may be later than when it was made.
  final DateTime recordedAt;
  final String? note;

  factory QuoteFollowUpAttempt.fromJson(Map<String, dynamic> json) {
    final note = (json['note'] as String?)?.trim();
    return QuoteFollowUpAttempt(
      outcome: json['outcome'] as String? ?? '',
      recordedAt: DateTime.parse(json['createdAt'] as String).toLocal(),
      note: (note == null || note.isEmpty) ? null : note,
    );
  }
}

class Quote {
  const Quote({
    required this.id,
    required this.customerId,
    this.jobId,
    this.serviceRequestId,
    this.kind = 'GENERAL',
    this.assumptions,
    this.exclusions,
    required this.status,
    required this.subtotalMinor,
    required this.discountMinor,
    required this.taxMinor,
    required this.taxRateBps,
    required this.totalMinor,
    required this.currency,
    this.expiresAt,
    this.sentAt,
    this.approvedAt,
    this.declinedAt,
    required this.createdAt,
    required this.updatedAt,
    required this.customer,
    this.job,
    this.items = const [],
    this.approvalEvents = const [],
    this.followUpAttempts = const [],
    this.depositType = 'NONE',
    this.depositValue = 0,
    this.depositMinor,
  });

  final String id;
  final String customerId;
  final String? jobId;
  final String? serviceRequestId;
  final String kind;
  final String? assumptions;
  final String? exclusions;
  final String status;
  final int subtotalMinor;
  final int discountMinor;
  final int taxMinor;
  final int taxRateBps;
  final int totalMinor;
  final String currency;
  final String depositType;
  final int depositValue;
  final int? depositMinor;
  final DateTime? expiresAt;
  final DateTime? sentAt;
  final DateTime? approvedAt;
  final DateTime? declinedAt;
  final DateTime createdAt;
  final DateTime updatedAt;
  final QuoteCustomer customer;
  final QuoteJobRef? job;
  final List<QuoteItem> items;
  final List<QuoteApprovalEvent> approvalEvents;

  /// Newest first. Empty on every response except the quote detail call, so
  /// empty never proves that nobody was called.
  final List<QuoteFollowUpAttempt> followUpAttempts;

  factory Quote.fromJson(Map<String, dynamic> json) => Quote(
    id: json['id'] as String,
    customerId: json['customerId'] as String? ?? '',
    jobId: json['jobId'] as String?,
    serviceRequestId: json['serviceRequestId'] as String?,
    kind: json['kind'] as String? ?? 'GENERAL',
    assumptions: json['assumptions'] as String?,
    exclusions: json['exclusions'] as String?,
    status: json['status'] as String? ?? 'DRAFT',
    // subtotalMinor/discountMinor/taxMinor/totalMinor are Postgres BigInt,
    // serialized as JSON strings.
    subtotalMinor: int.tryParse(json['subtotalMinor']?.toString() ?? '') ?? 0,
    discountMinor: int.tryParse(json['discountMinor']?.toString() ?? '') ?? 0,
    taxMinor: int.tryParse(json['taxMinor']?.toString() ?? '') ?? 0,
    taxRateBps: json['taxRateBps'] as int? ?? 0,
    totalMinor: int.tryParse(json['totalMinor']?.toString() ?? '') ?? 0,
    currency: json['currency'] as String? ?? 'USD',
    depositType: json['depositType'] as String? ?? 'NONE',
    depositValue: int.tryParse(json['depositValue']?.toString() ?? '') ?? 0,
    depositMinor: json['depositMinor'] != null
        ? int.tryParse(json['depositMinor'].toString())
        : null,
    expiresAt: json['expiresAt'] != null
        ? DateTime.tryParse(json['expiresAt'] as String)?.toLocal()
        : null,
    sentAt: json['sentAt'] != null
        ? DateTime.tryParse(json['sentAt'] as String)?.toLocal()
        : null,
    approvedAt: json['approvedAt'] != null
        ? DateTime.tryParse(json['approvedAt'] as String)?.toLocal()
        : null,
    declinedAt: json['declinedAt'] != null
        ? DateTime.tryParse(json['declinedAt'] as String)?.toLocal()
        : null,
    createdAt:
        (DateTime.tryParse(json['createdAt'] as String? ?? '') ??
                DateTime.now())
            .toLocal(),
    updatedAt:
        (DateTime.tryParse(json['updatedAt'] as String? ?? '') ??
                DateTime.now())
            .toLocal(),
    customer: QuoteCustomer.fromJson(
      json['customer'] as Map<String, dynamic>? ?? const {},
    ),
    job: json['job'] != null
        ? QuoteJobRef.fromJson(json['job'] as Map<String, dynamic>)
        : null,
    items:
        (json['items'] as List<dynamic>?)
            ?.map((i) => QuoteItem.fromJson(i as Map<String, dynamic>))
            .toList() ??
        const [],
    approvalEvents:
        (json['approvalEvents'] as List<dynamic>?)
            ?.map((e) => QuoteApprovalEvent.fromJson(e as Map<String, dynamic>))
            .toList() ??
        const [],
    followUpAttempts:
        (json['followUpAttempts'] as List<dynamic>?)
            ?.map(
              (a) => QuoteFollowUpAttempt.fromJson(a as Map<String, dynamic>),
            )
            .toList() ??
        const [],
  );
}

class CreateQuoteItemInput {
  const CreateQuoteItemInput({
    required this.description,
    required this.quantity,
    required this.unitPriceMinor,
  });

  final String description;
  final double quantity;
  final int unitPriceMinor;

  Map<String, dynamic> toJson() => {
    'description': description.trim(),
    'quantity': quantity.toString(),
    'unitPriceMinor': unitPriceMinor.toInt(),
  };
}

class CreateQuoteInput {
  const CreateQuoteInput({
    required this.customerId,
    this.jobId,
    this.serviceRequestId,
    this.basisJobId,
    this.kind = 'GENERAL',
    required this.currency,
    this.discountMinor = 0,
    this.taxRateBps = 0,
    this.depositType,
    this.depositValue,
    this.expiresAt,
    this.assumptions,
    this.exclusions,
    required this.items,
  });

  final String customerId;
  final String? jobId;
  final String? serviceRequestId;
  final String? basisJobId;
  final String kind;
  final String currency;
  final num discountMinor;
  final num taxRateBps;
  final String? depositType;
  final num? depositValue;
  final DateTime? expiresAt;
  final String? assumptions;
  final String? exclusions;
  final List<CreateQuoteItemInput> items;

  Map<String, dynamic> toJson() => {
    'customerId': customerId,
    if (jobId != null && jobId!.isNotEmpty) 'jobId': jobId,
    if (serviceRequestId != null && serviceRequestId!.isNotEmpty)
      'serviceRequestId': serviceRequestId,
    if (basisJobId != null && basisJobId!.isNotEmpty) 'basisJobId': basisJobId,
    'kind': kind,
    'currency': currency.toUpperCase(),
    'discountMinor': discountMinor,
    'taxRateBps': taxRateBps,
    if (depositType != null) 'depositType': depositType,
    if (depositValue != null) 'depositValue': depositValue,
    if (expiresAt != null) 'expiresAt': expiresAt!.toUtc().toIso8601String(),
    if (assumptions != null && assumptions!.trim().isNotEmpty)
      'assumptions': assumptions!.trim(),
    if (exclusions != null && exclusions!.trim().isNotEmpty)
      'exclusions': exclusions!.trim(),
    'items': items.map((i) => i.toJson()).toList(),
  };
}

class QuotesRepository {
  QuotesRepository(this._client);

  final ApiClient _client;

  /// The list endpoint is paginated ({ items, meta }); this walks every
  /// page so callers (and the totals they display) see the complete set,
  /// not just the first page.
  Future<List<Quote>> listQuotes({String? status}) async {
    final quotes = <Quote>[];
    var page = 1;
    while (true) {
      final res = await _client.get(
        '/api/v1/quotes',
        queryParameters: {
          'page': page.toString(),
          'pageSize': '100',
          if (status != null && status.isNotEmpty) 'status': status,
        },
      );
      final map = res as Map<String, dynamic>;
      quotes.addAll(
        (map['items'] as List<dynamic>).map(
          (q) => Quote.fromJson(q as Map<String, dynamic>),
        ),
      );
      final meta = map['meta'] as Map<String, dynamic>?;
      final pageCount = (meta?['pageCount'] as num?)?.toInt() ?? page;
      if (page >= pageCount) break;
      page += 1;
    }
    return quotes;
  }

  Future<Quote> getQuote(String quoteId) async {
    final res = await _client.get('/api/v1/quotes/$quoteId');
    return Quote.fromJson(res as Map<String, dynamic>);
  }

  /// Server computes all totals — the [input] carries raw items only.
  /// Never recompute a total client-side and treat it as truth.
  Future<Quote> createQuote(CreateQuoteInput input) async {
    final jsonBody = input.toJson();
    // SECURITY: Removed debug logging of quote payload to prevent exposure of
    // business data (descriptions, prices, customer/job IDs) in logs
    final res = await _client.post('/api/v1/quotes', body: jsonBody);
    return Quote.fromJson(res as Map<String, dynamic>);
  }

  /// [allowZeroAmount] is only ever sent as `true`, after the office
  /// confirmed a courtesy quote. The server still refuses a quote that mixes
  /// priced and $0 lines whatever this says.
  Future<Quote> sendQuote(
    String quoteId, {
    bool allowZeroAmount = false,
  }) async {
    final res = await _client.post(
      '/api/v1/quotes/$quoteId/send',
      body: allowZeroAmount ? {'allowZeroAmount': true} : null,
    );
    return Quote.fromJson(res as Map<String, dynamic>);
  }

  Future<Quote> reviseQuote(String quoteId) async {
    final res = await _client.post('/api/v1/quotes/$quoteId/revise');
    return Quote.fromJson(res as Map<String, dynamic>);
  }

  Future<Quote> respondToQuote(
    String quoteId, {
    required bool approve,
    String? reason,
  }) async {
    final res = await _client.post(
      '/api/v1/quotes/$quoteId/respond',
      body: {
        'action': approve ? 'APPROVED' : 'DECLINED',
        if (reason != null && reason.trim().isNotEmpty) 'reason': reason.trim(),
      },
    );
    return Quote.fromJson(res as Map<String, dynamic>);
  }

  /// Returns the job id. The server answers with the existing job when this
  /// quote already has one, so a repeat tap never makes a second job.
  Future<String> createJob(String quoteId) async {
    final res = await _client.post('/api/v1/quotes/$quoteId/job');
    final job = (res as Map<String, dynamic>)['job'] as Map<String, dynamic>;
    return job['id'] as String;
  }
}
