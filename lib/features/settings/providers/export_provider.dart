import 'dart:io';
import 'dart:ui' show Rect;

import 'package:flutter/foundation.dart' show debugPrint;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:share_plus/share_plus.dart';

import '../../../core/network/api_response.dart';
import '../../auth/providers/auth_provider.dart';
import '../data/export_repository.dart';

/// Every word the person sees about the data export, in one place.
class ExportCopy {
  const ExportCopy._();

  static const String title = 'Export my data';
  static const String subtitle =
      'Download everything — customers, jobs, invoices. Your data is yours.';
  static const String preparing =
      'Preparing your download… This can take a minute. Keep the app open.';
  static const String alreadyRunning =
      'An export is already running. Wait for it to finish, then try again.';
  static const String failed =
      "We couldn't download your data. Check your connection, then try again.";
  static const String retry = 'Try again';
  static const String shareTitle = 'Aera data export';
}

/// Opens the system share sheet for the finished file. A seam so tests never
/// open a real sheet; [origin] is where an iPad anchors its popover.
typedef ExportSharer = Future<void> Function(String path, {Rect? origin});

Future<void> shareExportFile(String path, {Rect? origin}) async {
  await SharePlus.instance.share(
    ShareParams(
      files: [XFile(path, mimeType: 'application/json')],
      title: ExportCopy.shareTitle,
      sharePositionOrigin: origin,
    ),
  );
}

final exportSharerProvider = Provider<ExportSharer>((ref) => shareExportFile);

enum ExportPhase { idle, running, failed }

class ExportState {
  const ExportState._(this.phase, this.message);

  const ExportState.idle() : this._(ExportPhase.idle, null);
  const ExportState.running() : this._(ExportPhase.running, null);
  const ExportState.failed(String message)
    : this._(ExportPhase.failed, message);

  final ExportPhase phase;

  /// A plain sentence, set only when [phase] is [ExportPhase.failed].
  final String? message;

  bool get isRunning => phase == ExportPhase.running;
}

/// Runs one export at a time: download to a file, then open the share sheet.
class ExportController extends StateNotifier<ExportState> {
  ExportController(this._repository, this._share)
    : super(const ExportState.idle());

  final ExportRepository _repository;
  final ExportSharer _share;

  /// Starts an export. Does nothing while one is already running here; the
  /// state flips to running before the first `await`, so a double tap can
  /// never start two downloads.
  Future<void> start({Rect? shareOrigin}) async {
    if (state.isRunning) return;
    state = const ExportState.running();

    File? file;
    try {
      file = await _repository.downloadCompanyData();
      if (!mounted) {
        // Someone else signed in on this phone meanwhile: their data must
        // not pop up in a share sheet, and the copy must not stay behind.
        await _repository.discard(file);
        return;
      }
      await _share(file.path, origin: shareOrigin);
      // The file is deliberately kept: the app the person shares it to may
      // still be reading it. It is replaced by the next export.
      if (mounted) state = const ExportState.idle();
    } on ApiException catch (error) {
      await _fail(
        file,
        error.statusCode == 429 ? ExportCopy.alreadyRunning : ExportCopy.failed,
        error,
      );
    } catch (error) {
      await _fail(file, ExportCopy.failed, error);
    }
  }

  Future<void> _fail(File? file, String message, Object error) async {
    // Type only: never the message, which could carry company data.
    debugPrint('Data export failed: ${error.runtimeType}');
    if (file != null) await _repository.discard(file);
    if (mounted) state = ExportState.failed(message);
  }
}

/// Not auto-disposed, so leaving the More tab does not abandon a running
/// export. Watching the signed-in user's id gives a different person on the
/// same phone a fresh controller, and the old one's late result is dropped.
final exportControllerProvider =
    StateNotifierProvider<ExportController, ExportState>((ref) {
      ref.watch(currentUserProvider.select((user) => user?.id));
      return ExportController(
        ref.watch(exportRepositoryProvider),
        ref.watch(exportSharerProvider),
      );
    });
