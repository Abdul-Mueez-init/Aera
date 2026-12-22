import 'dart:convert';
import 'dart:typed_data';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/foundation.dart' show debugPrint;
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../dashboard/providers/get_started_provider.dart';
import '../data/customer_import_repository.dart';
import 'customers_provider.dart';

/// The server accepts up to 1,000,000 characters. A character is at least one
/// byte, so a file of up to 1,000,000 bytes always fits.
const int maxImportBytes = 1000000;

/// Every word the person sees on the import screen, in one place.
class ImportCopy {
  const ImportCopy._();

  static const String title = 'Import customers';
  static const String intro =
      'Bring your customers over from QuickBooks or a spreadsheet. Save them '
      'as a CSV file (a spreadsheet file that ends in .csv), then choose it '
      'here.';
  static const String needs =
      'Each customer needs a name and at least one of: an email, a phone '
      'number or a street address. The address itself is optional.';
  static const String safe =
      'Nothing is added until you tap Import. Customers already in Aera are '
      'skipped, never changed.';
  static const String choose = 'Choose a CSV file';
  static const String chooseAnother = 'Choose a different file';
  static const String checking = 'Checking your file…';
  static const String nothingYet =
      'Nothing has been imported yet. This is only a check of your file.';
  static const String nothingToImport =
      'There are no new customers to import in this file.';
  static const String importing = 'Importing…';
  static const String finished = 'Import finished';
  static const String done = 'Done';
  static const String rowsHeading = 'Rows that will be skipped';
  static const String rowsHeadingAfter = 'Rows that were skipped';
  static const String rowsHelp =
      'Row numbers match your file, where row 1 holds the column titles.';
  static const String tooBig =
      'That file is too big. Please choose a file under 1 MB.';
  static const String unreadable =
      "We couldn't read that file. Please save it again as a CSV (UTF-8) "
      'file and choose it again.';
  static const String emptyFile = 'That file is empty.';
  static const String cannotOpen =
      "We couldn't open that file. Please try again.";

  static String customers(int count) =>
      count == 1 ? '1 customer' : '$count customers';
}

/// A file the person chose. [length] is null when the system did not say.
class PickedImportFile {
  const PickedImportFile({
    required this.name,
    required this.readBytes,
    this.length,
  });

  final String name;
  final int? length;
  final Future<Uint8List> Function() readBytes;
}

/// Opens the system file chooser. A seam so tests never open a real one.
/// Returns null when the person backs out.
typedef ImportFilePicker = Future<PickedImportFile?> Function();

Future<PickedImportFile?> pickCsvFile() async {
  // file_picker pinned ^11: v13 needs win32 ^6, which conflicts with
  // share_plus ^12 (win32 ^5). v11 API below.
  final result = await FilePicker.pickFiles(
    type: FileType.custom,
    allowedExtensions: const ['csv'],
    withData: true,
  );
  if (result == null || result.files.isEmpty) return null;
  final file = result.files.single;
  return PickedImportFile(
    name: file.name,
    length: file.size,
    readBytes: () async => file.bytes ?? Uint8List(0),
  );
}

final importFilePickerProvider = Provider<ImportFilePicker>(
  (ref) => pickCsvFile,
);

enum ImportPhase { idle, reading, previewing, ready, committing, done }

class ImportState {
  const ImportState({
    this.phase = ImportPhase.idle,
    this.fileName,
    this.report,
    this.message,
  });

  final ImportPhase phase;
  final String? fileName;

  /// The check result while [phase] is ready/committing; the import result
  /// once it is done.
  final ImportReport? report;

  /// A plain sentence about what went wrong, if anything.
  final String? message;

  bool get busy =>
      phase == ImportPhase.reading ||
      phase == ImportPhase.previewing ||
      phase == ImportPhase.committing;
}

/// Runs one import at a time: choose, check, then add.
class CustomerImportController extends StateNotifier<ImportState> {
  CustomerImportController(this._repository, this._pick, this._onImported)
    : super(const ImportState());

  final CustomerImportRepository _repository;
  final ImportFilePicker _pick;
  final void Function() _onImported;

  /// The text that was checked; the import sends exactly this.
  String? _csv;

  /// Picks a file, checks its size and text locally (no network call if
  /// either is wrong), then asks the server what an import would do.
  Future<void> chooseFile() async {
    if (state.busy) return;
    final before = state;
    // Flips before the first await, so a double tap cannot open two pickers.
    state = const ImportState(phase: ImportPhase.reading);

    PickedImportFile? picked;
    try {
      picked = await _pick();
    } catch (error) {
      debugPrint('Import file pick failed: ${error.runtimeType}');
      if (!mounted) return;
      _csv = null;
      state = const ImportState(message: ImportCopy.cannotOpen);
      return;
    }
    if (!mounted) return;
    if (picked == null) {
      state = before; // backed out: leave things as they were
      return;
    }

    final read = await _readCsv(picked);
    if (!mounted) return;
    final csv = read.csv;
    if (csv == null) {
      _csv = null;
      state = ImportState(message: read.problem);
      return;
    }

    state = ImportState(phase: ImportPhase.previewing, fileName: picked.name);
    try {
      final report = await _repository.preview(csv);
      if (!mounted) return;
      _csv = csv;
      state = ImportState(
        phase: ImportPhase.ready,
        fileName: picked.name,
        report: report,
      );
    } catch (error) {
      debugPrint('Import check failed: ${error.runtimeType}');
      if (!mounted) return;
      _csv = null;
      state = ImportState(
        message: CustomerImportRepository.messageFor(error, committing: false),
      );
    }
  }

  Future<({String? csv, String? problem})> _readCsv(
    PickedImportFile file,
  ) async {
    final length = file.length;
    if (length != null && length > maxImportBytes) {
      return (csv: null, problem: ImportCopy.tooBig);
    }
    final Uint8List bytes;
    try {
      bytes = await file.readBytes();
    } catch (_) {
      return (csv: null, problem: ImportCopy.cannotOpen);
    }
    if (bytes.length > maxImportBytes) {
      return (csv: null, problem: ImportCopy.tooBig);
    }
    final hasBom =
        bytes.length >= 3 &&
        bytes[0] == 0xEF &&
        bytes[1] == 0xBB &&
        bytes[2] == 0xBF;
    String text;
    try {
      text = utf8.decode(hasBom ? Uint8List.sublistView(bytes, 3) : bytes);
    } on FormatException {
      return (csv: null, problem: ImportCopy.unreadable);
    }
    if (text.startsWith('\uFEFF')) text = text.substring(1);
    if (text.trim().isEmpty) {
      return (csv: null, problem: ImportCopy.emptyFile);
    }
    return (csv: text, problem: null);
  }

  /// Adds the customers from the file that was just checked. Does nothing
  /// unless something is ready to add, and never runs twice at once.
  Future<void> startImport() async {
    final csv = _csv;
    final report = state.report;
    if (state.phase != ImportPhase.ready ||
        csv == null ||
        report == null ||
        report.summary.ok <= 0) {
      return;
    }
    final fileName = state.fileName;
    // Flips before the first await: a second tap finds phase == committing.
    state = ImportState(
      phase: ImportPhase.committing,
      fileName: fileName,
      report: report,
    );
    try {
      final result = await _repository.commit(csv);
      if (!mounted) return;
      _csv = null;
      state = ImportState(
        phase: ImportPhase.done,
        fileName: fileName,
        report: result,
      );
      _onImported();
    } catch (error) {
      debugPrint('Import failed: ${error.runtimeType}');
      if (!mounted) return;
      state = ImportState(
        phase: ImportPhase.ready,
        fileName: fileName,
        report: report,
        message: CustomerImportRepository.messageFor(error, committing: true),
      );
    }
  }
}

/// Auto-disposed: every visit to the screen starts fresh.
final customerImportControllerProvider =
    StateNotifierProvider.autoDispose<CustomerImportController, ImportState>((
      ref,
    ) {
      return CustomerImportController(
        ref.watch(customerImportRepositoryProvider),
        ref.watch(importFilePickerProvider),
        () {
          ref.invalidate(customersListProvider);
          // The dashboard tab stays alive, so re-check its checklist.
          ref.invalidate(getStartedProvider);
        },
      );
    });
