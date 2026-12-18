import 'dart:io';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:path_provider/path_provider.dart';

import '../../../core/network/api_client.dart';

final exportRepositoryProvider = Provider<ExportRepository>((ref) {
  return ExportRepository(ref.watch(apiClientProvider));
});

/// The download ended without the closing brace of the export document.
///
/// The server cuts the connection when an export fails half way, so a
/// truncated file is never a finished one. This is the second line of
/// defence: even if a cut ever went unnoticed, a file that does not end like
/// a complete JSON document is thrown away instead of being shared.
class ExportIncompleteException implements Exception {
  const ExportIncompleteException();

  @override
  String toString() => 'ExportIncompleteException: the download was cut short';
}

/// Task 2.2a slice 2 — downloads the owner's full company data export
/// (`GET /api/v1/exports/company-data`) to a file on the phone.
///
/// The body is written to disk as it arrives; it is never held in memory.
/// It goes to `<name>.part` first and only gets its real name once the whole
/// document has arrived, so a half-written file can never be mistaken for an
/// export.
class ExportRepository {
  ExportRepository(this._api, {Future<Directory> Function()? baseDirectory})
    : _baseDirectory = baseDirectory ?? getTemporaryDirectory;

  /// Sub-folder of the temp directory that holds the one current export.
  static const String folderName = 'aera_export';

  /// Used when the server's file name is missing or not plainly safe.
  static const String fallbackFileName = 'aera-export.json';

  static const String _path = '/api/v1/exports/company-data';
  static const int _closingBrace = 0x7D; // }

  static final RegExp _safeName = RegExp(
    r'^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.json$',
  );
  static final RegExp _dispositionName = RegExp(
    r'filename="?([^";]+)"?',
    caseSensitive: false,
  );

  final ApiClient _api;
  final Future<Directory> Function() _baseDirectory;

  /// The file name from a `Content-Disposition` header, or [fallbackFileName]
  /// when it is absent or anything but letters, digits, `.`, `_`, `-` ending
  /// in `.json` (so a header can never point outside the export folder).
  static String fileNameFrom(String? contentDisposition) {
    final match = contentDisposition == null
        ? null
        : _dispositionName.firstMatch(contentDisposition);
    final candidate = match?.group(1)?.trim();
    return candidate != null && _safeName.hasMatch(candidate)
        ? candidate
        : fallbackFileName;
  }

  /// Downloads the export and returns the finished file.
  ///
  /// Throws the API's `ApiException` (403 not the owner, 429
  /// `EXPORT_IN_PROGRESS`, ...), `TimeoutException`, a transport error when
  /// the connection drops, or [ExportIncompleteException]. Nothing is left
  /// on disk after a failure. Any earlier export is removed first, so at most
  /// one copy of the company's data sits in the phone's temp folder.
  Future<File> downloadCompanyData() async {
    final folder = await _freshFolder();
    final download = await _api.getStream(_path);

    final name = fileNameFrom(download.headers['content-disposition']);
    final finalFile = File('${folder.path}${Platform.pathSeparator}$name');
    final partFile = File('${finalFile.path}.part');

    var totalBytes = 0;
    int? lastByte; // last byte that is not whitespace
    final sink = partFile.openWrite();
    try {
      await sink.addStream(
        download.body.map((chunk) {
          totalBytes += chunk.length;
          for (var i = chunk.length - 1; i >= 0; i--) {
            if (!_isWhitespace(chunk[i])) {
              lastByte = chunk[i];
              break;
            }
          }
          return chunk;
        }),
      );
      await sink.close();
    } catch (_) {
      try {
        await sink.close();
      } catch (_) {
        // Already failed once; the original error is the one that matters.
      }
      await _deleteQuietly(partFile);
      rethrow;
    }

    if (totalBytes == 0 || lastByte != _closingBrace) {
      await _deleteQuietly(partFile);
      throw const ExportIncompleteException();
    }

    await partFile.rename(finalFile.path);
    return finalFile;
  }

  /// Removes a finished export from the phone. Never throws.
  Future<void> discard(File file) => _deleteQuietly(file);

  Future<Directory> _freshFolder() async {
    final base = await _baseDirectory();
    final folder = Directory(
      '${base.path}${Platform.pathSeparator}$folderName',
    );
    if (await folder.exists()) {
      await folder.delete(recursive: true);
    }
    await folder.create(recursive: true);
    return folder;
  }

  static bool _isWhitespace(int byte) =>
      byte == 0x20 || byte == 0x0A || byte == 0x0D || byte == 0x09;

  static Future<void> _deleteQuietly(File file) async {
    try {
      if (await file.exists()) {
        await file.delete();
      }
    } on FileSystemException {
      // Nothing more can be done; the OS clears its temp folder eventually.
    }
  }
}
