import 'dart:typed_data';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../../core/network/api_client.dart';
import '../../auth/providers/auth_provider.dart';
import '../data/technician_repository.dart';
import 'job_outbox.dart';
import 'outbox_item.dart';
import 'outbox_photos.dart';
import 'outbox_store.dart';

final outboxStoreProvider = Provider<OutboxStore>((ref) => SecureOutboxStore());

/// Where queued photos are copied to (task 1.13b3a).
final outboxFilesProvider = Provider<OutboxFiles>((ref) => DeviceOutboxFiles());

/// Presign / upload / confirm for queued photos, through the same
/// repository and client the online photo flow uses.
final outboxPhotoSenderProvider = Provider<OutboxPhotoSender>((ref) {
  return _ApiOutboxPhotoSender(
    ref.watch(technicianRepositoryProvider),
    ref.watch(apiClientProvider),
  );
});

class _ApiOutboxPhotoSender implements OutboxPhotoSender {
  _ApiOutboxPhotoSender(this._repo, this._client);

  final TechnicianRepository _repo;
  final ApiClient _client;

  @override
  Future<PresignedPhotoUpload> presign(String jobId, String mimeType) =>
      _repo.presignPhoto(jobId, mimeType);

  @override
  Future<void> upload({
    required String uploadUrl,
    required Uint8List bytes,
    required String mimeType,
  }) => _repo.uploadPhotoBytes(
    uploadUrl: uploadUrl,
    bytes: bytes,
    mimeType: mimeType,
  );

  @override
  Future<void> confirm(OutboxItem item, {required String objectKey}) async {
    await _client.post(
      item.path,
      body: item.photo!.confirmBody(objectKey),
      headers: {'Idempotency-Key': item.key},
    );
  }
}

/// The signed-in person's outbox. Its saved queue is keyed by user + company,
/// so a different account on the same phone gets its own (empty) queue and
/// never replays someone else's writes. While signed out the outbox is
/// disabled: it holds nothing and refuses new writes.
///
final jobOutboxProvider = StateNotifierProvider<JobOutbox, OutboxState>((ref) {
  // Ids only: the queue's scope depends on nothing else, and a change to
  // the company's cancelled state must not rebuild (and so restart) it.
  final userId = ref.watch(currentUserProvider.select((user) => user?.id));
  final companyId = ref.watch(
    currentCompanyProvider.select((company) => company?.id),
  );
  final client = ref.watch(apiClientProvider);
  final store = ref.watch(outboxStoreProvider);
  final files = ref.watch(outboxFilesProvider);
  final photoSender = ref.watch(outboxPhotoSenderProvider);

  return JobOutbox(
    store: store,
    scope: userId != null && companyId != null
        ? '${userId}_$companyId'
        : 'signed-out',
    enabled: userId != null && companyId != null,
    files: files,
    photoSender: photoSender,
    send: (item) {
      // Covered job-execution writes are all POSTs; refuse anything else
      // rather than silently send it with the wrong verb.
      if (item.method != 'POST') {
        throw UnsupportedError('Outbox only replays POST writes');
      }
      return client.post(
        item.path,
        body: item.body,
        headers: {'Idempotency-Key': item.key},
      );
    },
  );
});
