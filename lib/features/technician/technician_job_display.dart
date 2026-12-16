import '../jobs/data/jobs_repository.dart' show Job;
import 'outbox/job_outbox.dart';

/// The status the technician's screens should act on: the server's (or the
/// saved copy's) status, moved on by any status change or completion that is
/// still waiting on the phone for this job. Failed items do not count.
String technicianJobStatus(Job job, OutboxState queue) {
  var status = job.status;
  for (final item in queue.pendingForJob(job.id)) {
    if (item.kind == 'status') {
      status = item.body['status'] as String? ?? status;
    } else if (item.kind == 'complete') {
      status = 'COMPLETED';
    }
  }
  return status;
}

/// A job status in plain words.
String jobStatusLabel(String status) => switch (status) {
  'WAITING_PARTS' => 'Waiting on parts',
  _ => _sentenceCase(status),
};

/// A job priority or photo kind in plain words, e.g. `HIGH` -> `High`.
String plainLabel(String value) => _sentenceCase(value);

String _sentenceCase(String value) {
  final words = value.replaceAll('_', ' ').toLowerCase();
  if (words.isEmpty) return words;
  return '${words[0].toUpperCase()}${words.substring(1)}';
}
