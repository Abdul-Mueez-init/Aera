import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:aera/features/technician/data/technician_repository.dart';
import 'package:aera/features/technician/outbox/job_outbox.dart';
import 'package:aera/features/technician/outbox/outbox_item.dart';
import 'package:aera/features/technician/outbox/outbox_photos.dart';
import 'package:aera/features/technician/outbox/outbox_store.dart';
import 'package:aera/features/technician/outbox/technician_writes.dart';
import 'package:flutter_test/flutter_test.dart';

class _MemoryStore implements OutboxStore {
  final Map<String, List<OutboxItem>> data = {};

  @override
  Future<List<OutboxItem>> load(String scope) async =>
      List.of(data[scope] ?? const []);

  @override
  Future<void> save(String scope, List<OutboxItem> items) async {
    data[scope] = List.of(items);
  }
}

/// Phone storage in memory. `saved` lists the source paths that were copied.
class _MemoryFiles implements OutboxFiles {
  final Map<String, Uint8List> files = {};
  final List<String> saved = [];
  int _next = 0;

  @override
  Future<String> save(String sourcePath, {required String extension}) async {
    saved.add(sourcePath);
    final name = 'copy${_next++}.$extension';
    files[name] = Uint8List.fromList([1, 2, 3]);
    return name;
  }

  @override
  Future<Uint8List?> read(String fileName) async => files[fileName];

  @override
  Future<void> delete(String fileName) async {
    files.remove(fileName);
  }
}

/// Records the order of the three server steps and can fail any of them.
class _FakePhotoSender implements OutboxPhotoSender {
  final List<String> calls = [];
  final List<String> confirmKeys = [];
  final List<String> confirmObjectKeys = [];
  Object? presignError;
  Object? uploadError;
  Object? confirmError;
  int _presigns = 0;

  @override
  Future<PresignedPhotoUpload> presign(String jobId, String mimeType) async {
    calls.add('presign');
    final error = presignError;
    if (error != null) throw error;
    _presigns++;
    return PresignedPhotoUpload(
      objectKey: 'tenant/$jobId/photo-$_presigns.jpg',
      uploadUrl: 'https://upload.test/$_presigns',
      expiresAt: DateTime.utc(2030),
    );
  }

  @override
  Future<void> upload({
    required String uploadUrl,
    required Uint8List bytes,
    required String mimeType,
  }) async {
    calls.add('upload');
    final error = uploadError;
    if (error != null) throw error;
  }

  @override
  Future<void> confirm(OutboxItem item, {required String objectKey}) async {
    calls.add('confirm');
    confirmKeys.add(item.key);
    confirmObjectKeys.add(objectKey);
    final error = confirmError;
    if (error != null) throw error;
  }
}

const _offline = SocketException('offline');

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late _MemoryStore store;
  late _MemoryFiles files;
  late _FakePhotoSender sender;
  final created = <JobOutbox>[];

  setUp(() {
    store = _MemoryStore();
    files = _MemoryFiles();
    sender = _FakePhotoSender();
  });

  tearDown(() {
    for (final outbox in created) {
      if (outbox.mounted) outbox.dispose();
    }
    created.clear();
  });

  Future<JobOutbox> make({OutboxSend? send}) async {
    final outbox = JobOutbox(
      store: store,
      scope: 'user1_co1',
      send:
          send ??
          (item) async => throw StateError('no plain writes in these tests'),
      files: files,
      photoSender: sender,
      clock: () => DateTime.utc(2026, 12, 14, 9),
    );
    created.add(outbox);
    await outbox.ready;
    return outbox;
  }

  Future<OutboxSubmitResult> submitPhoto(JobOutbox outbox) =>
      outbox.submitPhoto(
        jobId: 'job-1',
        jobLabel: '#101 · Jim Halpert',
        sourcePath: '/cache/picked.jpg',
        mimeType: 'image/jpeg',
        kind: 'BEFORE',
        sizeBytes: 3,
        caption: 'Filter',
      );

  group('photo submit', () {
    test('online: presign, upload, confirm in order; copy removed', () async {
      final outbox = await make();

      final result = await submitPhoto(outbox);

      expect(result, isA<OutboxSent>());
      expect(sender.calls, ['presign', 'upload', 'confirm']);
      expect(outbox.state.items, isEmpty);
      expect(files.files, isEmpty);
      expect(files.saved, ['/cache/picked.jpg']);
    });

    test('offline: copied into app storage and queued, no URL kept', () async {
      sender.presignError = _offline;
      final outbox = await make();

      final result = await submitPhoto(outbox);

      expect(result, isA<OutboxQueued>());
      expect(files.files, hasLength(1));
      final item = outbox.state.items.single;
      expect(item.kind, 'photo');
      expect(item.path, '/api/v1/jobs/job-1/photos');
      expect(item.photo!.fileName, files.files.keys.single);
      expect(item.photo!.kind, 'BEFORE');
      expect(item.photo!.caption, 'Filter');
      expect(item.photo!.objectKey, isNull);
      expect(jsonEncode(item.toJson()), isNot(contains('upload.test')));
      // It was also written to disk before anything was sent.
      expect(store.data['user1_co1']!.single.key, item.key);
    });

    test('a server answer on a direct send is rethrown and the copy removed',
        () async {
      sender.presignError = StateError('rejected somehow');
      final outbox = await make();

      // An unknown error is "retry later": rethrown, nothing stays queued.
      await expectLater(submitPhoto(outbox), throwsStateError);

      expect(outbox.state.items, isEmpty);
      expect(files.files, isEmpty);
    });
  });

  group('photo sync', () {
    test('reconnect: presign, upload, confirm with the item key; copy deleted',
        () async {
      sender.presignError = _offline;
      final outbox = await make();
      await submitPhoto(outbox);
      final key = outbox.state.items.single.key;

      sender.presignError = null;
      await outbox.drain();

      expect(sender.calls, ['presign', 'presign', 'upload', 'confirm']);
      expect(sender.confirmKeys, [key]);
      expect(outbox.state.items, isEmpty);
      expect(files.files, isEmpty);
    });

    test(
      'confirm with no answer: replayed with the same key and the same '
      'object key, without uploading again',
      () async {
        sender.confirmError = _offline;
        final outbox = await make();

        final first = await submitPhoto(outbox);
        expect(first, isA<OutboxQueued>());
        final queued = outbox.state.items.single;
        expect(queued.photo!.objectKey, 'tenant/job-1/photo-1.jpg');
        expect(files.files, hasLength(1), reason: 'copy stays until confirmed');

        sender.confirmError = null;
        await outbox.drain();

        expect(sender.calls, ['presign', 'upload', 'confirm', 'confirm']);
        expect(sender.confirmKeys, [queued.key, queued.key]);
        expect(sender.confirmObjectKeys, [
          'tenant/job-1/photo-1.jpg',
          'tenant/job-1/photo-1.jpg',
        ]);
        expect(outbox.state.items, isEmpty);
        expect(files.files, isEmpty);
      },
    );

    test('copy gone at sync: marked failed, nothing sent, Discard clears it',
        () async {
      sender.presignError = _offline;
      final outbox = await make();
      await submitPhoto(outbox);
      files.files.clear();

      sender.presignError = null;
      await outbox.drain();

      final item = outbox.state.items.single;
      expect(item.isFailed, isTrue);
      expect(item.failureReason, OutboxFailureReason.fileMissing);
      // Only the first, offline attempt reached the server.
      expect(sender.calls, ['presign']);

      expect(await outbox.discard(item.key), isTrue);
      expect(outbox.state.items, isEmpty);
    });

    test('a photo queues behind earlier waiting writes for the same job',
        () async {
      sender.presignError = _offline;
      final outbox = await make();
      await submitPhoto(outbox);
      sender.calls.clear();

      // Second photo while the first still waits: it must not jump the queue.
      final second = await submitPhoto(outbox);

      expect(second, isA<OutboxQueued>());
      expect(outbox.state.pendingForJob('job-1'), hasLength(2));
      // The replay stopped at the first photo (still offline).
      expect(sender.calls, ['presign']);
    });
  });


  group('nameplate dependency (task 1.13b3b)', () {
    /// Plain writes the fake server accepted, in order.
    late List<OutboxItem> accepted;
    late bool serverOnline;

    Future<({JobOutbox outbox, TechnicianWrites writes})> makeWrites() async {
      accepted = [];
      serverOnline = false;
      final outbox = await make(
        send: (item) async {
          if (!serverOnline) throw _offline;
          accepted.add(item);
          return {'ok': true};
        },
      );
      return (outbox: outbox, writes: TechnicianWrites(outbox));
    }

    Future<OutboxSubmitResult> queueNameplate(TechnicianWrites writes) =>
        writes.addPhoto(
          jobId: 'job-1',
          jobLabel: '#101',
          sourcePath: '/cache/nameplate.jpg',
          mimeType: 'image/jpeg',
          kind: 'OTHER',
          sizeBytes: 3,
          caption: 'Equipment nameplate',
        );

    Future<OutboxSubmitResult> saveUnit(
      TechnicianWrites writes, {
      String? queuedPhotoKey,
    }) => writes.addEquipment(
      jobId: 'job-1',
      jobLabel: '#101',
      type: 'AC unit',
      make: 'Carrier',
      model: '24ACC',
      nameplatePhotoItemKey: queuedPhotoKey,
    );

    test(
      'offline photo then unit: both queue, unit sends after the photo '
      'confirms, with its storage key filled in',
      () async {
        sender.presignError = _offline;
        final (:outbox, :writes) = await makeWrites();

        final photo = await queueNameplate(writes);
        expect(photo, isA<OutboxQueued>());
        final photoKey = (photo as OutboxQueued).item.key;

        final unit = await saveUnit(writes, queuedPhotoKey: photoKey);
        expect(unit, isA<OutboxQueued>());
        expect(
          [for (final i in outbox.state.pending) i.kind],
          ['photo', 'equipment'],
        );
        final queuedUnit = outbox.state.pending.last;
        expect(queuedUnit.nameplatePhotoItemKey, photoKey);
        expect(queuedUnit.body.containsKey('nameplatePhotoKey'), isFalse);
        expect(accepted, isEmpty);

        // Signal returns: photo confirms first, then the unit goes out
        // carrying the confirmed storage key.
        sender.presignError = null;
        serverOnline = true;
        await outbox.drain();

        expect(sender.calls, contains('confirm'));
        expect(accepted, hasLength(1));
        expect(accepted.single.kind, 'equipment');
        expect(
          accepted.single.body['nameplatePhotoKey'],
          'tenant/job-1/photo-1.jpg',
        );
        expect(accepted.single.nameplatePhotoItemKey, isNull);
        expect(outbox.state.items, isEmpty);
      },
    );

    test(
      'photo copy gone at sync: unit is marked failed and never sent',
      () async {
        sender.presignError = _offline;
        final (:outbox, :writes) = await makeWrites();
        final photo = await queueNameplate(writes) as OutboxQueued;
        await saveUnit(writes, queuedPhotoKey: photo.item.key);
        files.files.clear();

        sender.presignError = null;
        serverOnline = true;
        await outbox.drain();

        expect(accepted, isEmpty, reason: 'unit must not send without photo');
        final failed = outbox.state.failed;
        expect(failed, hasLength(2));
        expect(failed.first.failureReason, OutboxFailureReason.fileMissing);
        expect(
          failed.last.failureReason,
          OutboxFailureReason.dependencyFailed,
        );
        expect(failed.last.kind, 'equipment');
      },
    );

    test(
      'photo sent while the form was open: unit save fills the key in',
      () async {
        sender.presignError = _offline;
        final (:outbox, :writes) = await makeWrites();
        final photo = await queueNameplate(writes) as OutboxQueued;

        // Signal returns and the photo syncs before the unit is saved.
        sender.presignError = null;
        serverOnline = true;
        await outbox.drain();
        expect(outbox.state.items, isEmpty);

        final unit = await saveUnit(writes, queuedPhotoKey: photo.item.key);
        expect(unit, isA<OutboxSent>());
        expect(
          accepted.single.body['nameplatePhotoKey'],
          'tenant/job-1/photo-1.jpg',
        );
      },
    );

    test(
      'photo already failed when the unit is saved: unit fails at once, '
      'nothing is sent',
      () async {
        sender.presignError = _offline;
        final (:outbox, :writes) = await makeWrites();
        final photo = await queueNameplate(writes) as OutboxQueued;
        files.files.clear();
        sender.presignError = null;
        serverOnline = true;
        await outbox.drain();
        expect(outbox.state.failed, hasLength(1));

        final unit = await saveUnit(writes, queuedPhotoKey: photo.item.key);

        expect(unit, isA<OutboxFailed>());
        expect(
          (unit as OutboxFailed).item.failureReason,
          OutboxFailureReason.dependencyFailed,
        );
        expect(accepted, isEmpty);
      },
    );

    test('online photo: the confirmed storage key comes back', () async {
      final (:outbox, :writes) = await makeWrites();
      serverOnline = true;

      final photo = await queueNameplate(writes);

      expect(photo, isA<OutboxSent>());
      expect(
        (photo as OutboxSent).response,
        'tenant/job-1/photo-1.jpg',
      );
      expect(outbox.state.items, isEmpty);
    });

    test('a dependent unit survives save and load', () {
      final original = OutboxItem(
        key: 'eq1',
        jobId: 'job-1',
        jobLabel: '#101',
        kind: 'equipment',
        summary: 'Unit: Carrier 24ACC',
        method: 'POST',
        path: '/api/v1/jobs/job-1/equipment',
        body: const {'type': 'AC unit', 'make': 'Carrier', 'model': '24ACC'},
        queuedAt: DateTime.utc(2026, 12, 14),
        nameplatePhotoItemKey: 'photo-key-1',
      );

      final loaded = OutboxItem.tryParse(
        jsonDecode(jsonEncode(original.toJson())),
      )!;

      expect(loaded.nameplatePhotoItemKey, 'photo-key-1');
      expect(loaded.body.containsKey('nameplatePhotoKey'), isFalse);
    });
  });

  group('stored items', () {
    Map<String, dynamic> oldFormat() => {
      'key': 'k1',
      'jobId': 'job-1',
      'jobLabel': '#101 · Jim Halpert',
      'kind': 'note',
      'summary': 'Field note',
      'method': 'POST',
      'path': '/api/v1/jobs/job-1/notes',
      'body': {'body': 'x', 'visibility': 'INTERNAL'},
      'queuedAt': '2026-12-14T09:00:00.000Z',
      'status': 'pending',
      'attempts': 0,
      'nextAttemptAt': null,
      'failureReason': null,
      'failureCode': null,
    };

    test('an item saved before photos existed still loads, as a plain write',
        () {
      final item = OutboxItem.tryParse(oldFormat());

      expect(item, isNotNull);
      expect(item!.photo, isNull);
      expect(item.kind, 'note');
    });

    test('a photo item survives save and load', () {
      final original = OutboxItem(
        key: 'k2',
        jobId: 'job-1',
        jobLabel: '#101',
        kind: 'photo',
        summary: 'Photo',
        method: 'POST',
        path: '/api/v1/jobs/job-1/photos',
        body: const {},
        queuedAt: DateTime.utc(2026, 12, 14),
        photo: const OutboxPhoto(
          fileName: 'a.jpg',
          mimeType: 'image/jpeg',
          kind: 'AFTER',
          sizeBytes: 10,
          caption: 'Done',
          objectKey: 'tenant/job-1/x.jpg',
        ),
      );

      final loaded = OutboxItem.tryParse(
        jsonDecode(jsonEncode(original.toJson())),
      )!;

      expect(loaded.photo!.fileName, 'a.jpg');
      expect(loaded.photo!.kind, 'AFTER');
      expect(loaded.photo!.sizeBytes, 10);
      expect(loaded.photo!.caption, 'Done');
      expect(loaded.photo!.objectKey, 'tenant/job-1/x.jpg');
    });

    test('an unreadable photo part drops the item instead of sending it plain',
        () {
      final json = oldFormat()..['photo'] = {'fileName': ''};

      expect(OutboxItem.tryParse(json), isNull);
    });

    test('the confirm body matches the online confirmPhoto call', () {
      const photo = OutboxPhoto(
        fileName: 'a.jpg',
        mimeType: 'image/png',
        kind: 'OTHER',
        sizeBytes: 7,
        caption: '  note  ',
      );

      expect(photo.confirmBody('key-1'), {
        'objectKey': 'key-1',
        'mimeType': 'image/png',
        'sizeBytes': 7,
        'kind': 'OTHER',
        'caption': 'note',
      });
    });
  });
}
