import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/network/api_response.dart';
import 'package:aera/features/settings/data/export_repository.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

http.StreamedResponse _ok(List<String> chunks, {String? disposition}) =>
    http.StreamedResponse(
      Stream.fromIterable(chunks.map(utf8.encode)),
      200,
      headers: {if (disposition != null) 'content-disposition': disposition},
    );

http.StreamedResponse _error(int status, String code) => http.StreamedResponse(
  Stream.value(
    utf8.encode(
      jsonEncode({
        'error': {'code': code, 'message': 'server words'},
      }),
    ),
  ),
  status,
  headers: {'content-type': 'application/json'},
);

Future<Object?> _errorOf(Future<dynamic> action) async {
  try {
    await action;
    return null;
  } catch (error) {
    return error;
  }
}

void main() {
  late Directory base;

  setUp(() async {
    base = await Directory.systemTemp.createTemp('aera_export_test_');
  });

  tearDown(() async {
    if (await base.exists()) await base.delete(recursive: true);
  });

  ExportRepository repo(http.StreamedResponse Function() respond) {
    final mock = MockClient.streaming((request, _) async => respond());
    return ExportRepository(
      ApiClient(baseUrl: 'http://test.local', client: mock),
      baseDirectory: () async => base,
    );
  }

  /// File names left in the export folder (empty when it does not exist).
  List<String> filesLeft() {
    final folder = Directory(
      '${base.path}${Platform.pathSeparator}${ExportRepository.folderName}',
    );
    if (!folder.existsSync()) return const [];
    return folder
        .listSync()
        .map((entity) => entity.path.split(Platform.pathSeparator).last)
        .toList()
      ..sort();
  }

  group('ExportRepository.downloadCompanyData', () {
    test('saves the whole body under the name the server chose', () async {
      final result = await repo(
        () => _ok([
          '{"exportVersion":1,',
          '"counts":{}}',
        ], disposition: 'attachment; filename="aera-export-2026-12-19.json"'),
      ).downloadCompanyData();

      expect(
        result.path.split(Platform.pathSeparator).last,
        'aera-export-2026-12-19.json',
      );
      expect(await result.readAsString(), '{"exportVersion":1,"counts":{}}');
      expect(filesLeft(), ['aera-export-2026-12-19.json']);
    });

    test('whitespace after the closing brace is fine', () async {
      final result = await repo(() => _ok(['{"a":1}\n  ']))
          .downloadCompanyData();

      expect(await result.readAsString(), '{"a":1}\n  ');
    });

    test(
      'a body that stops before the closing brace is rejected and removed',
      () async {
        final error = await _errorOf(
          repo(() => _ok(['{"exportVersion":1,"customers":[{"id":"1"']))
              .downloadCompanyData(),
        );

        expect(error, isA<ExportIncompleteException>());
        expect(filesLeft(), isEmpty);
      },
    );

    test('an empty body is rejected', () async {
      final error = await _errorOf(
        repo(() => _ok(const [])).downloadCompanyData(),
      );

      expect(error, isA<ExportIncompleteException>());
      expect(filesLeft(), isEmpty);
    });

    test(
      'a connection that drops mid-download is rethrown and leaves nothing',
      () async {
        Stream<List<int>> dropping() async* {
          yield utf8.encode('{"exportVersion":1,');
          throw const SocketException('Connection closed while receiving data');
        }

        final error = await _errorOf(
          repo(() => http.StreamedResponse(dropping(), 200))
              .downloadCompanyData(),
        );

        expect(error, isA<SocketException>());
        expect(filesLeft(), isEmpty);
      },
    );

    test('429 and 403 surface as ApiException and create no file', () async {
      for (final entry in {
        429: 'EXPORT_IN_PROGRESS',
        403: 'FORBIDDEN',
      }.entries) {
        final error = await _errorOf(
          repo(() => _error(entry.key, entry.value)).downloadCompanyData(),
        );

        expect(
          error,
          isA<ApiException>()
              .having((e) => e.statusCode, 'statusCode', entry.key)
              .having((e) => e.code, 'code', entry.value),
        );
        expect(filesLeft(), isEmpty);
      }
    });

    test('removes the previous export before starting a new one', () async {
      final folder = Directory(
        '${base.path}${Platform.pathSeparator}${ExportRepository.folderName}',
      );
      await folder.create(recursive: true);
      await File('${folder.path}${Platform.pathSeparator}aera-export-old.json')
          .writeAsString('{"old":true}');

      await repo(
        () => _ok([
          '{"new":true}',
        ], disposition: 'attachment; filename="aera-export-new.json"'),
      ).downloadCompanyData();

      expect(filesLeft(), ['aera-export-new.json']);
    });
  });

  group('ExportRepository.fileNameFrom', () {
    test('keeps a plain .json name and falls back for anything else', () {
      expect(
        ExportRepository.fileNameFrom('attachment; filename="a-b_1.json"'),
        'a-b_1.json',
      );
      for (final unsafe in <String?>[
        null,
        '',
        'attachment',
        'attachment; filename="../../evil.json"',
        'attachment; filename="a/b.json"',
        r'attachment; filename="a\b.json"',
        'attachment; filename="notes.txt"',
        'attachment; filename=".hidden.json"',
      ]) {
        expect(
          ExportRepository.fileNameFrom(unsafe),
          ExportRepository.fallbackFileName,
          reason: 'for $unsafe',
        );
      }
    });
  });

  group('ExportRepository.discard', () {
    test('deletes the file and does not mind a missing one', () async {
      final file = File('${base.path}${Platform.pathSeparator}x.json');
      await file.writeAsString('{}');
      final exports = repo(() => _ok(const []));

      await exports.discard(file);
      expect(await file.exists(), isFalse);

      await exports.discard(file); // already gone: must not throw
    });
  });
}
