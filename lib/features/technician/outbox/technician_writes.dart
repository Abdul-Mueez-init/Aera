import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/network/api_response.dart';
import '../../jobs/data/jobs_repository.dart' show Job;
import 'job_outbox.dart';
import 'job_outbox_provider.dart';

/// Task 1.13b2 — the technician screens' door into [JobOutbox].
///
/// Each method builds exactly the path and body the matching online
/// repository call sends today (`JobsRepository` / `TechnicianRepository`),
/// then hands the write to [JobOutbox.submit]. A test compares the two, so
/// the copies cannot drift apart unnoticed.

/// Shown when a write that must not be queued is tried without a connection.
const String kNeedsConnectionMessage =
    "This needs a connection. Try again when you're back online.";

/// Banner text for an update the server turned down.
const String kFailedUpdateMessage = "This update couldn't be sent.";

/// Banner text for a unit whose nameplate photo could not be sent.
const String kDependencyFailedMessage =
    "This unit couldn't be sent because its nameplate photo couldn't be sent.";

/// Banner text for an update older than the server's 7-day key window.
const String kExpiredUpdateMessage =
    'This update is too old to send safely. Please check it and re-enter it if needed.';

/// Plain-words job context stored with a queued write, e.g. `#101 · Jim Halpert`.
String outboxJobLabel(Job? job) =>
    job == null ? 'Job' : '#${job.jobNumber} · ${job.customer.fullName}';

/// True when the request may not have reached the server (no signal, timeout).
bool isOfflineError(Object error) =>
    classifyOutboxError(error) == OutboxErrorKind.network;

/// What to tell the technician about a write that threw. A server answer keeps
/// its own text, as before; a lost connection gets the plain-words message.
String writeErrorMessage(Object error, {required String fallback}) {
  if (error is ApiException) return error.message;
  if (isOfflineError(error)) return kNeedsConnectionMessage;
  return fallback;
}

final technicianWritesProvider = Provider<TechnicianWrites>((ref) {
  // `.notifier` is read once: the queue's changes are watched by the widgets
  // that show them, not by every screen that only submits.
  return TechnicianWrites(ref.watch(jobOutboxProvider.notifier));
});

class TechnicianWrites {
  const TechnicianWrites(this._outbox);

  final JobOutbox _outbox;

  Future<OutboxSubmitResult> addNote({
    required String jobId,
    required String jobLabel,
    required String body,
  }) => _submit(
    jobId: jobId,
    jobLabel: jobLabel,
    kind: 'note',
    summary: 'Field note',
    path: '/api/v1/jobs/$jobId/notes',
    body: {'body': body.trim(), 'visibility': 'INTERNAL'},
  );

  Future<OutboxSubmitResult> addPart({
    required String jobId,
    required String jobLabel,
    required String name,
    required double quantity,
    required int unitPriceMinor,
    required String currency,
  }) => _submit(
    jobId: jobId,
    jobLabel: jobLabel,
    kind: 'part',
    summary: 'Part: ${name.trim()}',
    path: '/api/v1/jobs/$jobId/parts',
    body: {
      'name': name.trim(),
      'quantity': quantity,
      'unitPriceMinor': unitPriceMinor,
      'currency': currency.toUpperCase(),
    },
  );

  Future<OutboxSubmitResult> addFinding({
    required String jobId,
    required String jobLabel,
    required String summary,
    String? recommendedWork,
    int? estimatedLaborMinutes,
    bool customerVisible = false,
  }) => _submit(
    jobId: jobId,
    jobLabel: jobLabel,
    kind: 'finding',
    summary: 'Finding',
    path: '/api/v1/jobs/$jobId/findings',
    body: {
      'summary': summary.trim(),
      if (recommendedWork != null && recommendedWork.trim().isNotEmpty)
        'recommendedWork': recommendedWork.trim(),
      'estimatedLaborMinutes': ?estimatedLaborMinutes,
      'customerVisible': customerVisible,
    },
  );

  /// The moves a technician makes: EN_ROUTE from the job brief, and the two
  /// work-screen moves. COMPLETED is rejected by `/status` on the server;
  /// use [completeJob].
  Future<OutboxSubmitResult> transitionStatus({
    required String jobId,
    required String jobLabel,
    required String status,
  }) => _submit(
    jobId: jobId,
    jobLabel: jobLabel,
    kind: 'status',
    summary: switch (status) {
      'EN_ROUTE' => 'On the way',
      'WAITING_PARTS' => 'Waiting on parts',
      'IN_PROGRESS' => 'Back in progress',
      _ => 'Status change',
    },
    path: '/api/v1/jobs/$jobId/status',
    body: {'status': status},
  );

  Future<OutboxSubmitResult> completeJob({
    required String jobId,
    required String jobLabel,
    required String summary,
    required bool autoInvoice,
  }) => _submit(
    jobId: jobId,
    jobLabel: jobLabel,
    kind: 'complete',
    summary: 'Job completed',
    path: '/api/v1/jobs/$jobId/complete',
    body: {'summary': summary.trim(), 'autoInvoice': autoInvoice},
  );

  /// Task 1.13b3b — a unit added from the job (the technician flow only;
  /// office equipment screens keep their direct repository call). Same path
  /// and body as `EquipmentRepository.createForJob`.
  ///
  /// [nameplatePhotoKey] is the storage key of a nameplate photo already
  /// confirmed on this job. When that photo is itself still queued, pass
  /// its queue key as [nameplatePhotoItemKey] instead: the outbox sends
  /// this write only after the photo confirms and fills the key in then.
  Future<OutboxSubmitResult> addEquipment({
    required String jobId,
    required String jobLabel,
    required String type,
    required String make,
    required String model,
    String? serialNumber,
    String? nameplatePhotoKey,
    String? nameplatePhotoItemKey,
  }) {
    String? clean(String? value) {
      final trimmed = value?.trim();
      return (trimmed == null || trimmed.isEmpty) ? null : trimmed;
    }

    final serial = clean(serialNumber);
    final photoKey = clean(nameplatePhotoKey);
    return _submit(
      jobId: jobId,
      jobLabel: jobLabel,
      kind: 'equipment',
      summary: 'Unit: ${make.trim()} ${model.trim()}'.trim(),
      path: '/api/v1/jobs/$jobId/equipment',
      body: {
        'type': type.trim(),
        'make': make.trim(),
        'model': model.trim(),
        'serialNumber': ?serial,
        'nameplatePhotoKey': ?photoKey,
      },
      nameplatePhotoItemKey: photoKey == null ? nameplatePhotoItemKey : null,
    );
  }

  /// Task 1.13b3a — a job photo. [sourcePath] is the picker's file; the
  /// outbox copies it into app storage before anything is sent.
  Future<OutboxSubmitResult> addPhoto({
    required String jobId,
    required String jobLabel,
    required String sourcePath,
    required String mimeType,
    required String kind,
    required int sizeBytes,
    String? caption,
  }) => _track(
    () => _outbox.submitPhoto(
      jobId: jobId,
      jobLabel: jobLabel,
      sourcePath: sourcePath,
      mimeType: mimeType,
      kind: kind,
      sizeBytes: sizeBytes,
      caption: caption,
    ),
  );

  Future<OutboxSubmitResult> _submit({
    required String jobId,
    required String jobLabel,
    required String kind,
    required String summary,
    required String path,
    required Map<String, dynamic> body,
    String? nameplatePhotoItemKey,
  }) => _track(
    () => _outbox.submit(
      jobId: jobId,
      jobLabel: jobLabel,
      kind: kind,
      summary: summary,
      path: path,
      body: body,
      nameplatePhotoItemKey: nameplatePhotoItemKey,
    ),
  );

  Future<OutboxSubmitResult> _track(
    Future<OutboxSubmitResult> Function() write,
  ) async {
    final OutboxSubmitResult result;
    try {
      result = await write();
    } catch (_) {
      // The server answered, so the connection works: send what is waiting.
      _drainIfWaiting();
      rethrow;
    }
    // A direct send got through, so the connection works: send what is waiting.
    if (result is OutboxSent) _drainIfWaiting();
    return result;
  }

  void _drainIfWaiting() {
    if (_outbox.pendingCount > 0) unawaited(_outbox.drain());
  }
}
