import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../../core/network/api_client.dart';

final dashboardRepositoryProvider = Provider<DashboardRepository>((ref) {
  final client = ref.watch(apiClientProvider);
  return DashboardRepository(client);
});

class DashboardSummary {
  const DashboardSummary({
    required this.date,
    required this.timezone,
    required this.jobsToday,
    required this.jobsByStatus,
    required this.unassignedJobs,
    this.openServiceRequests = 0,
    this.needsInfoServiceRequests = 0,
    this.newServiceRequests = 0,
    this.agingServiceRequests = 0,
    this.waitingOnCustomerServiceRequests = 0,
    required this.outstandingInvoices,
    required this.revenueThisMonth,
  });

  final String date;
  final String timezone;
  final int jobsToday;
  final List<JobStatusCount> jobsByStatus;
  final int unassignedJobs;
  final int openServiceRequests;
  final int needsInfoServiceRequests;
  final int newServiceRequests;
  final int agingServiceRequests;
  final int waitingOnCustomerServiceRequests;
  final OutstandingInvoices outstandingInvoices;
  final RevenueThisMonth revenueThisMonth;

  factory DashboardSummary.fromJson(Map<String, dynamic> json) =>
      DashboardSummary(
        date: json['date'] as String? ?? '',
        timezone: json['timezone'] as String? ?? 'UTC',
        jobsToday: json['jobsToday'] as int? ?? 0,
        jobsByStatus:
            (json['jobsByStatus'] as List<dynamic>?)
                ?.map((j) => JobStatusCount.fromJson(j as Map<String, dynamic>))
                .toList() ??
            [],
        unassignedJobs: json['unassignedJobs'] as int? ?? 0,
        openServiceRequests: json['openServiceRequests'] as int? ?? 0,
        needsInfoServiceRequests: json['needsInfoServiceRequests'] as int? ?? 0,
        newServiceRequests: json['newServiceRequests'] as int? ?? 0,
        agingServiceRequests: json['agingServiceRequests'] as int? ?? 0,
        waitingOnCustomerServiceRequests:
            json['waitingOnCustomerServiceRequests'] as int? ?? 0,
        outstandingInvoices: OutstandingInvoices.fromJson(
          json['outstandingInvoices'] as Map<String, dynamic>? ?? {},
        ),
        revenueThisMonth: RevenueThisMonth.fromJson(
          json['revenueThisMonth'] as Map<String, dynamic>? ?? {},
        ),
      );
}

class JobStatusCount {
  const JobStatusCount({required this.status, required this.count});

  final String status;
  final int count;

  factory JobStatusCount.fromJson(Map<String, dynamic> json) => JobStatusCount(
    status: json['status'] as String? ?? '',
    count: json['count'] as int? ?? 0,
  );
}

class OutstandingInvoices {
  const OutstandingInvoices({
    required this.count,
    required this.balanceDueByCurrency,
  });

  final int count;
  final List<CurrencyAmount> balanceDueByCurrency;

  factory OutstandingInvoices.fromJson(Map<String, dynamic> json) =>
      OutstandingInvoices(
        count: json['count'] as int? ?? 0,
        balanceDueByCurrency:
            (json['balanceDueByCurrency'] as List<dynamic>?)
                ?.map((c) => CurrencyAmount.fromJson(c as Map<String, dynamic>))
                .toList() ??
            [],
      );
}

class RevenueThisMonth {
  const RevenueThisMonth({
    required this.periodStart,
    required this.periodEnd,
    required this.collectedByCurrency,
  });

  final String periodStart;
  final String periodEnd;
  final List<CurrencyAmount> collectedByCurrency;

  factory RevenueThisMonth.fromJson(Map<String, dynamic> json) =>
      RevenueThisMonth(
        periodStart: json['periodStart'] as String? ?? '',
        periodEnd: json['periodEnd'] as String? ?? '',
        collectedByCurrency:
            (json['collectedByCurrency'] as List<dynamic>?)
                ?.map((c) => CurrencyAmount.fromJson(c as Map<String, dynamic>))
                .toList() ??
            [],
      );
}

class CurrencyAmount {
  const CurrencyAmount({required this.currency, required this.totalMinor});

  final String currency;
  final String totalMinor;

  factory CurrencyAmount.fromJson(Map<String, dynamic> json) => CurrencyAmount(
    currency: json['currency'] as String? ?? '',
    totalMinor: json['totalMinor'] as String? ?? '0',
  );
}

class DashboardToday {
  const DashboardToday({required this.date, required this.jobs});

  final String date;
  final List<TodayJob> jobs;

  factory DashboardToday.fromJson(Map<String, dynamic> json) => DashboardToday(
    date: json['date'] as String? ?? '',
    jobs:
        (json['jobs'] as List<dynamic>?)
            ?.map((j) => TodayJob.fromJson(j as Map<String, dynamic>))
            .toList() ??
        [],
  );
}

class TodayJob {
  const TodayJob({
    required this.id,
    required this.jobNumber,
    required this.customerName,
    required this.serviceType,
    required this.addressLine,
    required this.technicianName,
    required this.status,
    required this.windowStart,
    required this.windowEnd,
  });

  final String id;
  final String jobNumber;
  final String customerName;
  final String serviceType;
  final String addressLine;
  final String? technicianName;
  final String status;
  final String windowStart;
  final String windowEnd;

  factory TodayJob.fromJson(Map<String, dynamic> json) => TodayJob(
    id: json['id'] as String? ?? '',
    jobNumber: json['jobNumber'] as String? ?? '',
    customerName: json['customerName'] as String? ?? '',
    serviceType: json['serviceType'] as String? ?? '',
    addressLine: json['addressLine'] as String? ?? '',
    technicianName: json['technicianName'] as String?,
    status: json['status'] as String? ?? '',
    windowStart: json['windowStart'] as String? ?? '',
    windowEnd: json['windowEnd'] as String? ?? '',
  );
}

class DashboardAlerts {
  const DashboardAlerts({
    required this.date,
    required this.timezone,
    required this.alerts,
  });

  final String date;
  final String timezone;
  final List<Alert> alerts;

  factory DashboardAlerts.fromJson(Map<String, dynamic> json) =>
      DashboardAlerts(
        date: json['date'] as String? ?? '',
        timezone: json['timezone'] as String? ?? 'UTC',
        alerts:
            (json['alerts'] as List<dynamic>?)
                ?.map((a) => Alert.fromJson(a as Map<String, dynamic>))
                .toList() ??
            [],
      );
}

class Alert {
  const Alert({
    required this.type,
    this.jobId,
    this.jobNumber,
    this.invoiceId,
    this.invoiceNumber,
    this.customerName,
    this.technicianName,
    required this.message,
    required this.severity,
  });

  final String type;
  final String? jobId;
  final String? jobNumber;
  final String? invoiceId;
  final String? invoiceNumber;
  final String? customerName;
  final String? technicianName;
  final String message;
  final String severity;

  factory Alert.fromJson(Map<String, dynamic> json) => Alert(
    type: json['type'] as String? ?? '',
    jobId: json['jobId'] as String?,
    jobNumber: json['jobNumber'] as String?,
    invoiceId: json['invoiceId'] as String?,
    invoiceNumber: json['invoiceNumber'] as String?,
    customerName: json['customerName'] as String?,
    technicianName: json['technicianName'] as String?,
    message: json['message'] as String? ?? '',
    severity: json['severity'] as String? ?? 'warning',
  );
}

/// One technician's (or the unassigned bucket's) line in the owner report.
class OwnerRevenueRow {
  const OwnerRevenueRow({
    this.technicianId,
    required this.name,
    required this.collectedMinor,
    required this.jobsCompleted,
    required this.callbacksAttributed,
  });

  final String? technicianId;
  final String name;

  /// Net of refunds, minor units as a string (may be negative).
  final String collectedMinor;
  final int jobsCompleted;

  /// Callbacks on jobs this technician did originally. Its denominator is
  /// not [jobsCompleted] (different jobs, different period), so never divide.
  final int callbacksAttributed;

  factory OwnerRevenueRow.fromJson(
    Map<String, dynamic> json, {
    String? fallbackName,
  }) => OwnerRevenueRow(
    technicianId: json['technicianId'] as String?,
    name: json['technicianName'] as String? ?? fallbackName ?? '',
    collectedMinor: json['collectedMinor']?.toString() ?? '0',
    jobsCompleted: json['jobsCompleted'] as int? ?? 0,
    callbacksAttributed: json['callbacksAttributed'] as int? ?? 0,
  );
}

/// `GET /api/v1/reports/owner-summary` (OWNER only).
class OwnerSummary {
  const OwnerSummary({
    required this.days,
    required this.currency,
    required this.technicians,
    required this.unassigned,
    required this.callbackRate,
    required this.callbacks,
    required this.completedJobs,
    required this.renewalsDue,
    required this.averageTicketMinor,
    required this.collectedMinor,
    required this.unsoldQuotesCount,
    required this.unsoldQuotesValueMinor,
    required this.excludedOtherCurrencyCount,
  });

  final int days;
  final String currency;
  final List<OwnerRevenueRow> technicians;
  final OwnerRevenueRow unassigned;

  /// Fraction 0..1, or null when no job was completed in the period.
  final double? callbackRate;
  final int callbacks;
  final int completedJobs;

  /// Right-now number (next 30 days), not tied to the period.
  final int renewalsDue;

  /// Null when no job was completed in the period.
  final String? averageTicketMinor;

  /// Total collected in the period (the average ticket's numerator).
  final String collectedMinor;

  /// Right-now numbers (quotes waiting today), not tied to the period.
  final int unsoldQuotesCount;
  final String unsoldQuotesValueMinor;
  final int excludedOtherCurrencyCount;

  factory OwnerSummary.fromJson(Map<String, dynamic> json) {
    final period = json['period'] as Map<String, dynamic>? ?? const {};
    final perTech = json['revenuePerTech'] as Map<String, dynamic>? ?? const {};
    final counts = json['callbackCounts'] as Map<String, dynamic>? ?? const {};
    final basis =
        json['averageTicketBasis'] as Map<String, dynamic>? ?? const {};
    final quotes = json['unsoldQuotes'] as Map<String, dynamic>? ?? const {};
    return OwnerSummary(
      days: period['days'] as int? ?? 30,
      currency: json['currency'] as String? ?? '',
      technicians:
          (perTech['technicians'] as List<dynamic>?)
              ?.map((t) => OwnerRevenueRow.fromJson(t as Map<String, dynamic>))
              .toList() ??
          const [],
      unassigned: OwnerRevenueRow.fromJson(
        perTech['unassigned'] as Map<String, dynamic>? ?? const {},
        fallbackName: 'Not tied to a technician',
      ),
      callbackRate: (json['callbackRate'] as num?)?.toDouble(),
      callbacks: counts['callbacks'] as int? ?? 0,
      completedJobs: counts['completedJobs'] as int? ?? 0,
      renewalsDue: json['renewalsDue'] as int? ?? 0,
      averageTicketMinor: json['averageTicketMinor']?.toString(),
      collectedMinor: basis['collectedMinor']?.toString() ?? '0',
      unsoldQuotesCount: quotes['count'] as int? ?? 0,
      unsoldQuotesValueMinor: quotes['totalValueMinor']?.toString() ?? '0',
      excludedOtherCurrencyCount:
          json['excludedOtherCurrencyCount'] as int? ?? 0,
    );
  }
}

/// How many requests the AI took, split by the urgency level it reported.
class AgentProofTriage {
  const AgentProofTriage({
    required this.safety,
    required this.urgent,
    required this.normal,
    required this.notRecorded,
  });

  final int safety;
  final int urgent;
  final int normal;

  /// Requests taken before the urgency level was recorded. Never guessed.
  final int notRecorded;

  factory AgentProofTriage.fromJson(Map<String, dynamic> json) =>
      AgentProofTriage(
        safety: json['safety'] as int? ?? 0,
        urgent: json['urgent'] as int? ?? 0,
        normal: json['normal'] as int? ?? 0,
        notRecorded: json['notRecorded'] as int? ?? 0,
      );
}

/// `GET /api/v1/reports/agent-proof` (OWNER only): what the AI voice agent
/// did for this shop, from the shop's own records only.
class AgentProof {
  const AgentProof({
    required this.days,
    required this.currency,
    required this.hasEverTakenRequest,
    required this.requestsTakenByAi,
    required this.byTriage,
    required this.requestsConverted,
    required this.jobsCompleted,
    required this.collectedMinor,
    required this.paymentsCount,
    required this.excludedOtherCurrencyCount,
  });

  final int days;
  final String currency;

  /// True once the AI has ever taken a request for this shop.
  final bool hasEverTakenRequest;

  /// Requests the AI wrote down. This is NOT a count of calls: Aera only
  /// records the calls that ended in a request.
  final int requestsTakenByAi;
  final AgentProofTriage byTriage;

  /// Of those requests, how many became a job that was not cancelled.
  final int requestsConverted;
  final int jobsCompleted;

  /// Net money collected so far on jobs from those requests.
  final String collectedMinor;
  final int paymentsCount;
  final int excludedOtherCurrencyCount;

  factory AgentProof.fromJson(Map<String, dynamic> json) {
    final period = json['period'] as Map<String, dynamic>? ?? const {};
    final collected = json['collected'] as Map<String, dynamic>? ?? const {};
    return AgentProof(
      days: period['days'] as int? ?? 30,
      currency: json['currency'] as String? ?? '',
      hasEverTakenRequest: json['hasEverTakenRequest'] as bool? ?? false,
      requestsTakenByAi: json['requestsTakenByAi'] as int? ?? 0,
      byTriage: AgentProofTriage.fromJson(
        json['byTriage'] as Map<String, dynamic>? ?? const {},
      ),
      requestsConverted: json['requestsConverted'] as int? ?? 0,
      jobsCompleted: json['jobsCompleted'] as int? ?? 0,
      collectedMinor: collected['amountMinor']?.toString() ?? '0',
      paymentsCount: collected['paymentsCount'] as int? ?? 0,
      excludedOtherCurrencyCount:
          collected['excludedOtherCurrencyCount'] as int? ?? 0,
    );
  }
}

class DashboardRepository {
  DashboardRepository(this._client);

  final ApiClient _client;

  Future<DashboardSummary> getSummary() async {
    final res = await _client.get('/api/v1/dashboard/summary');
    return DashboardSummary.fromJson(res as Map<String, dynamic>);
  }

  Future<DashboardToday> getToday({int limit = 50}) async {
    final res = await _client.get(
      '/api/v1/dashboard/today',
      queryParameters: {'limit': limit.toString()},
    );
    return DashboardToday.fromJson(res as Map<String, dynamic>);
  }

  Future<DashboardAlerts> getAlerts() async {
    final res = await _client.get('/api/v1/dashboard/alerts');
    return DashboardAlerts.fromJson(res as Map<String, dynamic>);
  }

  /// OWNER only — the backend rejects every other role, so callers must not
  /// request this for them. [days] must be one of 1, 3, 7, 30, 60, 90, 180, 365.
  Future<OwnerSummary> getOwnerSummary({int days = 30}) async {
    final res = await _client.get(
      '/api/v1/reports/owner-summary',
      queryParameters: {'days': days.toString()},
    );
    return OwnerSummary.fromJson(res as Map<String, dynamic>);
  }

  /// OWNER only, like [getOwnerSummary]; [days] must be on the same allowlist.
  Future<AgentProof> getAgentProof({int days = 30}) async {
    final res = await _client.get(
      '/api/v1/reports/agent-proof',
      queryParameters: {'days': days.toString()},
    );
    return AgentProof.fromJson(res as Map<String, dynamic>);
  }
}
