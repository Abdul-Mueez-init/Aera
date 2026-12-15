import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../customers/data/customers_repository.dart';
import '../data/jobs_repository.dart';

class JobsQuery {
  const JobsQuery({
    this.page = 1,
    this.pageSize = 20,
    this.status,
    this.priority,
  });

  final int page;
  final int pageSize;
  final String? status;
  final String? priority;

  @override
  bool operator ==(Object other) =>
      identical(this, other) ||
      other is JobsQuery &&
          page == other.page &&
          pageSize == other.pageSize &&
          status == other.status &&
          priority == other.priority;

  @override
  int get hashCode => Object.hash(page, pageSize, status, priority);
}

final jobsQueryProvider = StateProvider<JobsQuery>((ref) => const JobsQuery());

/// Not autoDispose: keeps the last-fetched page cached, same rationale as
/// `customersListProvider`. Mutations explicitly `ref.invalidate` this.
final jobsListProvider = FutureProvider<PaginatedJobs>((ref) async {
  final query = ref.watch(jobsQueryProvider);
  final repo = ref.watch(jobsRepositoryProvider);
  return repo.listJobs(
    page: query.page,
    pageSize: query.pageSize,
    status: query.status,
    priority: query.priority,
  );
});

/// Not autoDispose: a job viewed once stays cached for the rest of the
/// session, bounded by the number of distinct jobs visited. Also backs
/// `ScheduleJobScreen`, which reads a job by id from the route param
/// rather than a shared draft — mirrors `customerDetailProvider`.
final jobDetailProvider = FutureProvider.family<Job, String>((
  ref,
  jobId,
) async {
  final repo = ref.watch(jobsRepositoryProvider);
  return repo.getJob(jobId);
});

/// Phase 6.3 findings for a job. Auto-disposed: findings are added during
/// active field work and must refresh when the technician returns.
final jobFindingsProvider = FutureProvider.autoDispose
    .family<List<JobFinding>, String>((ref, jobId) async {
      final repo = ref.watch(jobsRepositoryProvider);
      return repo.listFindings(jobId);
    });

/// Phase 6.5 change requests for a job. Auto-disposed for the same reason.
final jobChangeRequestsProvider = FutureProvider.autoDispose
    .family<List<JobChangeRequest>, String>((ref, jobId) async {
      final repo = ref.watch(jobsRepositoryProvider);
      return repo.listChangeRequests(jobId);
    });

/// Active technicians for the assign list.
///
/// Auto-disposed on purpose: the roster changes outside this screen (an
/// invited technician accepts on their own phone, the owner suspends or
/// removes someone), so the list must be fetched fresh every time the
/// schedule screen opens instead of being cached for the whole session.
final techniciansProvider = FutureProvider.autoDispose<List<Technician>>((
  ref,
) async {
  final repo = ref.watch(jobsRepositoryProvider);
  return repo.listTechnicians();
});

/// How many earlier jobs the callback picker offers.
const callbackCandidateLimit = 10;

/// The newest [callbackCandidateLimit] COMPLETED jobs, newest first.
/// Pure so it can be tested without a repository.
List<CustomerJob> selectCallbackCandidates(
  List<CustomerJob> jobs, {
  int limit = callbackCandidateLimit,
}) {
  final completed = jobs.where((j) => j.status == 'COMPLETED').toList()
    ..sort(
      (a, b) => (b.completedAt ?? b.createdAt).compareTo(
        a.completedAt ?? a.createdAt,
      ),
    );
  return completed.take(limit).toList();
}

/// Earlier jobs a new job could be a callback for (office create form).
///
/// Reads `GET /customers/:id/jobs` (newest-created first, no status filter),
/// so it fetches a wider page and filters to COMPLETED here. The server
/// re-validates the choice (JOB_CALLBACK_*), so this list is a convenience,
/// not the rule. Auto-disposed so a job completed elsewhere shows up on the
/// next visit. Deliberately watches only the customers repository — nothing
/// auth-related.
final callbackCandidatesProvider = FutureProvider.autoDispose
    .family<List<CustomerJob>, String>((ref, customerId) async {
      final repo = ref.watch(customersRepositoryProvider);
      final page = await repo.getCustomerJobs(customerId, pageSize: 50);
      return selectCallbackCandidates(page.items);
    });
