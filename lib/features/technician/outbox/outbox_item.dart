import 'dart:math';

/// Where a queued write stands. `pending` items are still going to be sent;
/// `failed` items will never be sent again and wait for the technician to
/// discard them.
enum OutboxItemStatus { pending, failed }

/// Why an item is `failed`. Deliberately coarse: the technician only ever
/// sees plain words, never the server's error text.
enum OutboxFailureReason {
  /// The server judged the write itself (validation, forbidden, job state...).
  /// Sending it again would give the same answer.
  rejected,

  /// Older than the server's idempotency window, so a replay could no longer
  /// be matched to an earlier attempt and might run twice.
  expired,

  /// A queued photo's copy is gone from the phone, so there is nothing left
  /// to upload. Only the technician can retake it.
  fileMissing,

  /// The nameplate photo this write depends on could not be sent, so the
  /// write itself was never sent (the server would reject it without the
  /// photo, and sending it without the photo would lose the link).
  dependencyFailed,
}

/// The photo part of a queued photo write. Holds the intent only: where the
/// phone's own copy lives and what to confirm with, never a presigned URL
/// (those expire; a fresh one is asked for at sync time).
class OutboxPhoto {
  const OutboxPhoto({
    required this.fileName,
    required this.mimeType,
    required this.kind,
    required this.sizeBytes,
    this.caption,
    this.objectKey,
  });

  /// Name of the copy inside the app's own photo folder (not a full path:
  /// the app's storage location can change between app updates).
  final String fileName;
  final String mimeType;

  /// `BEFORE` / `AFTER` / `OTHER`, as the confirm call sends it.
  final String kind;
  final int sizeBytes;
  final String? caption;

  /// Storage key of the bytes once they are uploaded. From then on the
  /// confirm call is retried with exactly this key, so the replay body never
  /// changes under its idempotency key.
  final String? objectKey;

  OutboxPhoto copyWith({String? objectKey}) => OutboxPhoto(
    fileName: fileName,
    mimeType: mimeType,
    kind: kind,
    sizeBytes: sizeBytes,
    caption: caption,
    objectKey: objectKey ?? this.objectKey,
  );

  /// The body of `POST /jobs/:jobId/photos` (same shape as
  /// `TechnicianRepository.confirmPhoto`).
  Map<String, dynamic> confirmBody(String objectKey) => {
    'objectKey': objectKey,
    'mimeType': mimeType,
    'sizeBytes': sizeBytes,
    'kind': kind,
    if (caption != null && caption!.trim().isNotEmpty)
      'caption': caption!.trim(),
  };

  Map<String, dynamic> toJson() => {
    'fileName': fileName,
    'mimeType': mimeType,
    'kind': kind,
    'sizeBytes': sizeBytes,
    'caption': caption,
    'objectKey': objectKey,
  };

  static OutboxPhoto? tryParse(Object? json) {
    if (json is! Map<String, dynamic>) return null;
    final fileName = json['fileName'];
    final mimeType = json['mimeType'];
    final kind = json['kind'];
    final sizeBytes = json['sizeBytes'];
    if (fileName is! String ||
        fileName.isEmpty ||
        mimeType is! String ||
        kind is! String ||
        sizeBytes is! int) {
      return null;
    }
    return OutboxPhoto(
      fileName: fileName,
      mimeType: mimeType,
      kind: kind,
      sizeBytes: sizeBytes,
      caption: json['caption'] as String?,
      objectKey: json['objectKey'] as String?,
    );
  }
}

/// One job-execution write waiting to reach the server.
///
/// The [key] is created once, before the first attempt, and is never
/// regenerated: it is what lets the server recognise a replay of a write whose
/// answer the phone never saw.
class OutboxItem {
  const OutboxItem({
    required this.key,
    required this.jobId,
    required this.jobLabel,
    required this.kind,
    required this.summary,
    required this.method,
    required this.path,
    required this.body,
    required this.queuedAt,
    this.status = OutboxItemStatus.pending,
    this.attempts = 0,
    this.nextAttemptAt,
    this.failureReason,
    this.failureCode,
    this.photo,
    this.nameplatePhotoItemKey,
  });

  /// The `Idempotency-Key` header value (a UUID). Stable for the item's life.
  final String key;
  final String jobId;

  /// Plain-words job context for the pending list, e.g. `#101 · Jim Halpert`.
  final String jobLabel;

  /// What this write is (`note`, `part`, `finding`, `status`, `complete`, ...).
  /// A free string so a newer app version's items never break an older reader.
  final String kind;

  /// Plain-words description for the pending list, e.g. `Field note`.
  final String summary;
  final String method;
  final String path;
  final Map<String, dynamic> body;
  final DateTime queuedAt;
  final OutboxItemStatus status;

  /// Replay attempts that ended without a verdict (offline, 409, 5xx...).
  final int attempts;

  /// Earliest time the next replay may run (set after a 409/5xx back-off).
  final DateTime? nextAttemptAt;
  final OutboxFailureReason? failureReason;

  /// Server error code of a rejection, kept for debugging. Never shown.
  final String? failureCode;

  /// Set only on photo items (kind `photo`). Items saved by earlier app
  /// versions have none and are sent as plain POSTs, as before.
  final OutboxPhoto? photo;

  /// Task 1.13b3b — on an equipment write whose nameplate photo is itself
  /// still queued: the queue key of that photo item. The equipment body has
  /// no `nameplatePhotoKey` yet (the storage key only exists once the photo
  /// is confirmed); the outbox fills it in when the photo sends, and never
  /// sends the equipment write before that. Null once resolved, and on
  /// every other kind of write.
  final String? nameplatePhotoItemKey;

  bool get isPending => status == OutboxItemStatus.pending;
  bool get isFailed => status == OutboxItemStatus.failed;

  OutboxItem copyWith({
    OutboxItemStatus? status,
    int? attempts,
    DateTime? nextAttemptAt,
    bool clearNextAttempt = false,
    OutboxFailureReason? failureReason,
    String? failureCode,
    OutboxPhoto? photo,
    Map<String, dynamic>? body,
    bool clearNameplatePhotoItemKey = false,
  }) {
    return OutboxItem(
      key: key,
      jobId: jobId,
      jobLabel: jobLabel,
      kind: kind,
      summary: summary,
      method: method,
      path: path,
      body: body ?? this.body,
      queuedAt: queuedAt,
      status: status ?? this.status,
      attempts: attempts ?? this.attempts,
      nextAttemptAt: clearNextAttempt
          ? null
          : (nextAttemptAt ?? this.nextAttemptAt),
      failureReason: failureReason ?? this.failureReason,
      failureCode: failureCode ?? this.failureCode,
      photo: photo ?? this.photo,
      nameplatePhotoItemKey: clearNameplatePhotoItemKey
          ? null
          : nameplatePhotoItemKey,
    );
  }

  Map<String, dynamic> toJson() => {
    'key': key,
    'jobId': jobId,
    'jobLabel': jobLabel,
    'kind': kind,
    'summary': summary,
    'method': method,
    'path': path,
    'body': body,
    'queuedAt': queuedAt.toUtc().toIso8601String(),
    'status': status.name,
    'attempts': attempts,
    'nextAttemptAt': nextAttemptAt?.toUtc().toIso8601String(),
    'failureReason': failureReason?.name,
    'failureCode': failureCode,
    if (photo != null) 'photo': photo!.toJson(),
    if (nameplatePhotoItemKey != null)
      'nameplatePhotoItemKey': nameplatePhotoItemKey,
  };

  /// Returns null for anything that is not a complete, well-formed item, so
  /// one damaged entry never takes the rest of the queue down with it.
  static OutboxItem? tryParse(Object? json) {
    if (json is! Map<String, dynamic>) return null;
    final key = json['key'];
    final jobId = json['jobId'];
    final kind = json['kind'];
    final method = json['method'];
    final path = json['path'];
    final body = json['body'];
    final queuedAt = DateTime.tryParse('${json['queuedAt']}');
    if (key is! String ||
        jobId is! String ||
        kind is! String ||
        method is! String ||
        path is! String ||
        body is! Map<String, dynamic> ||
        queuedAt == null) {
      return null;
    }
    final status = OutboxItemStatus.values.asNameMap()[json['status']];
    if (status == null) return null;
    // No `photo` key = an item saved before photos could be queued. A key
    // that is present but unreadable drops the item: sending it as a plain
    // POST would be wrong.
    final rawPhoto = json['photo'];
    final photo = rawPhoto == null ? null : OutboxPhoto.tryParse(rawPhoto);
    if (rawPhoto != null && photo == null) return null;
    return OutboxItem(
      key: key,
      jobId: jobId,
      jobLabel: json['jobLabel'] as String? ?? '',
      kind: kind,
      summary: json['summary'] as String? ?? '',
      method: method,
      path: path,
      body: body,
      queuedAt: queuedAt,
      status: status,
      attempts: json['attempts'] as int? ?? 0,
      nextAttemptAt: DateTime.tryParse('${json['nextAttemptAt']}'),
      failureReason: OutboxFailureReason.values
          .asNameMap()[json['failureReason']],
      failureCode: json['failureCode'] as String?,
      photo: photo,
      // Absent on items saved before equipment could queue behind a photo.
      nameplatePhotoItemKey: json['nameplatePhotoItemKey'] as String?,
    );
  }
}

/// A random (version 4) UUID, the format the backend's `Idempotency-Key`
/// check requires. No uuid package is in the project, so it is built here.
String generateIdempotencyKey([Random? random]) {
  final source = random ?? Random.secure();
  final bytes = List<int>.generate(16, (_) => source.nextInt(256));
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  String hex(int from, int to) => bytes
      .sublist(from, to)
      .map((b) => b.toRadixString(16).padLeft(2, '0'))
      .join();
  return '${hex(0, 4)}-${hex(4, 6)}-${hex(6, 8)}-${hex(8, 10)}-${hex(10, 16)}';
}
