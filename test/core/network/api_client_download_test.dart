import 'dart:async';
import 'dart:convert';

import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/network/api_response.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const String _path = '/api/v1/exports/company-data';

ApiClient _client(MockClient mock) =>
    ApiClient(baseUrl: 'http://test.local', client: mock);

http.StreamedResponse _streamed(
  int status,
  Stream<List<int>> body, {
  Map<String, String> headers = const {},
}) => http.StreamedResponse(body, status, headers: headers);

http.StreamedResponse _jsonError(int status, String code, String message) =>
    _streamed(
      status,
      Stream.value(
        utf8.encode(
          jsonEncode({
            'error': {'code': code, 'message': message},
          }),
        ),
      ),
      headers: {'content-type': 'application/json; charset=utf-8'},
    );

/// Runs [action] and returns the error it threw (or null if it succeeded).
Future<Object?> _errorOf(Future<dynamic> action) async {
  try {
    await action;
    return null;
  } catch (error) {
    return error;
  }
}

Matcher _apiError(int status, String code) => isA<ApiException>()
    .having((e) => e.statusCode, 'statusCode', status)
    .having((e) => e.code, 'code', code);

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('ApiClient.getStream', () {
    test('hands the body over as it arrives instead of buffering it', () async {
      final controller = StreamController<List<int>>();
      final mock = MockClient.streaming(
        (request, _) async => _streamed(200, controller.stream),
      );

      final download = await _client(mock).getStream(_path);
      final received = <String>[];
      final finished = download.body
          .listen((chunk) => received.add(utf8.decode(chunk)))
          .asFuture<void>();

      controller.add(utf8.encode('{"a":'));
      await Future<void>.delayed(const Duration(milliseconds: 20));
      // The first chunk is already here while the response is still open.
      expect(received, ['{"a":']);

      controller.add(utf8.encode('1}'));
      await controller.close();
      await finished;
      expect(received.join(), '{"a":1}');
    });

    test('sends a GET to the right URL with the bearer token', () async {
      http.BaseRequest? seen;
      final mock = MockClient.streaming((request, _) async {
        seen = request;
        return _streamed(200, Stream.value(utf8.encode('{}')));
      });
      final client = _client(mock)..setAccessToken('tok');

      final download = await client.getStream(_path);
      await download.body.drain<void>();

      expect(seen!.method, 'GET');
      expect(seen!.url.toString(), 'http://test.local$_path');
      expect(seen!.headers['Authorization'], 'Bearer tok');
    });

    test('exposes the response headers with lower-case names', () async {
      final mock = MockClient.streaming(
        (request, _) async => _streamed(
          200,
          Stream.value(utf8.encode('{}')),
          headers: {'Content-Disposition': 'attachment; filename="x.json"'},
        ),
      );

      final download = await _client(mock).getStream(_path);
      await download.body.drain<void>();

      expect(
        download.headers['content-disposition'],
        'attachment; filename="x.json"',
      );
    });

    test('429 throws the same ApiException as every other call', () async {
      final mock = MockClient.streaming(
        (request, _) async => _jsonError(
          429,
          'EXPORT_IN_PROGRESS',
          'An export is already running. Wait for it to finish, then try again.',
        ),
      );

      final error = await _errorOf(_client(mock).getStream(_path));

      expect(error, _apiError(429, 'EXPORT_IN_PROGRESS'));
    });

    test('403 throws an ApiException', () async {
      final mock = MockClient.streaming(
        (request, _) async => _jsonError(403, 'FORBIDDEN', 'Not allowed'),
      );

      final error = await _errorOf(_client(mock).getStream(_path));

      expect(error, _apiError(403, 'FORBIDDEN'));
    });

    test(
      'an error page that is not JSON still becomes an ApiException',
      () async {
        final mock = MockClient.streaming(
          (request, _) async => _streamed(
            502,
            Stream.value(utf8.encode('<html>Bad gateway</html>')),
          ),
        );

        final error = await _errorOf(_client(mock).getStream(_path));

        expect(error, _apiError(502, 'INVALID_JSON_RESPONSE'));
      },
    );

    test(
      'a 401 refreshes once, drains the rejected response and retries',
      () async {
        var refreshCalls = 0;
        var rejectedBodyDrained = false;
        final tokensSeen = <String?>[];

        Stream<List<int>> rejectedBody() async* {
          yield utf8.encode(
            jsonEncode({
              'error': {'code': 'AUTH_SESSION_EXPIRED', 'message': 'expired'},
            }),
          );
          rejectedBodyDrained = true;
        }

        final mock = MockClient.streaming((request, _) async {
          final token = request.headers['Authorization'];
          tokensSeen.add(token);
          return token == 'Bearer new'
              ? _streamed(200, Stream.value(utf8.encode('{"ok":true}')))
              : _streamed(401, rejectedBody());
        });
        final client = _client(mock)
          ..setAccessToken('old')
          ..setTokenRefreshCallback(() async {
            refreshCalls++;
            return 'new';
          });

        final download = await client.getStream(_path);
        final bytes = await download.body.expand((chunk) => chunk).toList();

        expect(utf8.decode(bytes), '{"ok":true}');
        expect(tokensSeen, ['Bearer old', 'Bearer new']);
        expect(refreshCalls, 1);
        expect(rejectedBodyDrained, isTrue);
        expect(client.accessToken, 'new');
      },
    );

    test('a 401 that cannot be refreshed is thrown, not retried', () async {
      var requests = 0;
      final mock = MockClient.streaming((request, _) async {
        requests++;
        return _jsonError(401, 'AUTH_SESSION_EXPIRED', 'expired');
      });
      final client = _client(mock)
        ..setAccessToken('old')
        ..setTokenRefreshCallback(() async => null);

      final error = await _errorOf(client.getStream(_path));

      expect(error, _apiError(401, 'AUTH_SESSION_EXPIRED'));
      expect(requests, 1);
    });

    test('a body that goes silent times out instead of hanging', () async {
      final silent = StreamController<List<int>>();
      addTearDown(silent.close);
      final mock = MockClient.streaming(
        (request, _) async => _streamed(200, silent.stream),
      );

      final download = await _client(mock)
          .getStream(_path, idleTimeout: const Duration(milliseconds: 50));

      await expectLater(
        download.body.drain<void>(),
        throwsA(isA<TimeoutException>()),
      );
    });

    test('no response headers in time is a timeout', () async {
      final never = Completer<http.StreamedResponse>();
      final mock = MockClient.streaming((request, _) => never.future);

      final error = await _errorOf(
        _client(mock)
            .getStream(_path, timeout: const Duration(milliseconds: 50)),
      );

      expect(error, isA<TimeoutException>());
    });
  });
}
