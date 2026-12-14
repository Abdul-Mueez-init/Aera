import 'dart:io';
import 'dart:typed_data';

import 'package:path_provider/path_provider.dart';

import '../data/technician_repository.dart' show PresignedPhotoUpload;
import 'outbox_item.dart';

/// Task 1.13b3a — what a queued photo needs from the phone and the server.
///
/// Both are small interfaces, like `OutboxStore`, so the outbox never knows
/// which filesystem or HTTP code is behind them and tests can swap in fakes.

/// Banner text for a photo whose copy is gone from the phone.
const String kPhotoMissingMessage = 'The photo is no longer on this phone.';

/// Thrown while sending when the photo's copy cannot be found any more.
class OutboxFileMissing implements Exception {
  const OutboxFileMissing();
}

/// `jpg` / `png` / `webp` for an image MIME type (anything else: `jpg`).
String photoExtensionForMime(String mimeType) => switch (mimeType) {
  'image/png' => 'png',
  'image/webp' => 'webp',
  _ => 'jpg',
};

/// The phone-side copies of queued photos. Files are addressed by name only.
abstract class OutboxFiles {
  /// Copies [sourcePath] into app storage and returns the new file's name.
  /// Throws when the source cannot be copied (the caller shows the error).
  Future<String> save(String sourcePath, {required String extension});

  /// The bytes of a saved copy, or null when it is not there any more.
  Future<Uint8List?> read(String fileName);

  /// Removes a saved copy. Never throws; a missing file is already done.
  Future<void> delete(String fileName);
}

/// Keeps copies in the app's documents folder (`path_provider`), which the
/// OS does not purge the way it purges the picker's cache.
class DeviceOutboxFiles implements OutboxFiles {
  DeviceOutboxFiles({Future<Directory> Function()? baseDirectory})
    : _baseDirectory = baseDirectory ?? getApplicationDocumentsDirectory;

  static const String folderName = 'aera_outbox_photos';

  final Future<Directory> Function() _baseDirectory;

  Future<Directory> _folder() async {
    final base = await _baseDirectory();
    return Directory('${base.path}${Platform.pathSeparator}$folderName');
  }

  /// Only names this class made are accepted, so a damaged queue entry can
  /// never point outside the photo folder.
  bool _isSafe(String name) =>
      name.isNotEmpty &&
      !name.contains('/') &&
      !name.contains(r'\') &&
      !name.contains('..');

  @override
  Future<String> save(String sourcePath, {required String extension}) async {
    final folder = await _folder();
    await folder.create(recursive: true);
    final name = '${generateIdempotencyKey()}.$extension';
    await File(sourcePath).copy('${folder.path}${Platform.pathSeparator}$name');
    return name;
  }

  @override
  Future<Uint8List?> read(String fileName) async {
    if (!_isSafe(fileName)) return null;
    try {
      final folder = await _folder();
      final file = File('${folder.path}${Platform.pathSeparator}$fileName');
      if (!await file.exists()) return null;
      return await file.readAsBytes();
    } on FileSystemException {
      return null;
    }
  }

  @override
  Future<void> delete(String fileName) async {
    if (!_isSafe(fileName)) return;
    try {
      final folder = await _folder();
      final file = File('${folder.path}${Platform.pathSeparator}$fileName');
      if (await file.exists()) await file.delete();
    } on FileSystemException {
      // Best effort: a leftover copy is harmless.
    }
  }
}

/// The three server steps of a photo. Throws exactly what `ApiClient` /
/// `http` throw, so the outbox can classify the failure.
abstract class OutboxPhotoSender {
  /// Asks for a fresh signed upload URL. NOT idempotent and never stored:
  /// the URL expires.
  Future<PresignedPhotoUpload> presign(String jobId, String mimeType);

  /// PUTs the bytes straight to storage.
  Future<void> upload({
    required String uploadUrl,
    required Uint8List bytes,
    required String mimeType,
  });

  /// Records the photo on the job. Sent with the item's own `Idempotency-Key`.
  Future<void> confirm(OutboxItem item, {required String objectKey});
}
