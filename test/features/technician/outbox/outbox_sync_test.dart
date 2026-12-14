import 'dart:io';

import 'package:aera/features/technician/outbox/job_outbox.dart';
import 'package:aera/features/technician/outbox/job_outbox_provider.dart';
import 'package:aera/features/technician/outbox/outbox_item.dart';
import 'package:aera/features/technician/outbox/outbox_store.dart';
import 'package:aera/features/technician/outbox/outbox_sync.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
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

void main() {
  testWidgets(
    'retries on start, on resume, and on a timer only while waiting',
    (tester) async {
      final store = _MemoryStore()
        ..data['s'] = [
          OutboxItem(
            key: 'k1',
            jobId: 'job-1',
            jobLabel: '#101',
            kind: 'note',
            summary: 'Field note',
            method: 'POST',
            path: '/api/v1/jobs/job-1/notes',
            body: const {'body': 'hi'},
            queuedAt: DateTime.now(),
          ),
        ];
      var attempts = 0;
      var online = false;

      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            jobOutboxProvider.overrideWith(
              (ref) => JobOutbox(
                store: store,
                scope: 's',
                send: (item) async {
                  attempts++;
                  if (!online) throw const SocketException('offline');
                  return {'ok': true};
                },
              ),
            ),
          ],
          child: const MaterialApp(
            builder: _withSync,
            home: Scaffold(body: SizedBox()),
          ),
        ),
      );
      await tester.pump();
      await tester.pump();
      expect(attempts, 1, reason: 'app start');

      // Go to the background first, so "resumed" is a real change of state.
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump();
      expect(attempts, 2, reason: 'app resume');

      await tester.pump(kOutboxSyncInterval + const Duration(seconds: 1));
      expect(attempts, 3, reason: 'timer while the queue is not empty');

      online = true;
      await tester.pump(kOutboxSyncInterval + const Duration(seconds: 1));
      expect(attempts, 4);
      expect(store.data['s'], isEmpty, reason: 'sent and removed');

      await tester.pump(kOutboxSyncInterval * 3);
      expect(attempts, 4, reason: 'no timer once the queue is empty');
    },
  );
}

Widget _withSync(BuildContext context, Widget? child) =>
    OutboxSync(child: child ?? const SizedBox.shrink());
