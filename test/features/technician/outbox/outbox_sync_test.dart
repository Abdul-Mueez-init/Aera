import 'dart:io';

import 'package:aera/features/jobs/data/jobs_repository.dart';
import 'package:aera/features/technician/cache/cached_read.dart';
import 'package:aera/features/technician/outbox/job_outbox.dart';
import 'package:aera/features/technician/outbox/job_outbox_provider.dart';
import 'package:aera/features/technician/outbox/outbox_item.dart';
import 'package:aera/features/technician/outbox/outbox_store.dart';
import 'package:aera/features/technician/outbox/outbox_sync.dart';
import 'package:aera/features/technician/providers/technician_provider.dart';
import 'package:aera/features/technician/providers/technician_read_providers.dart';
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

  // Task 1.13c-2b — the technician reads are refreshed on resume and after a
  // drain that empties the queue. Two probes count how often a read is
  // (re)fetched: the day list and one family member.
  group('technician reads refresh', () {
    OutboxItem item() => OutboxItem(
      key: 'k1',
      jobId: 'job-1',
      jobLabel: '#101',
      kind: 'note',
      summary: 'Field note',
      method: 'POST',
      path: '/api/v1/jobs/job-1/notes',
      body: const {'body': 'hi'},
      queuedAt: DateTime.now(),
    );

    Future<void> pumpApp(
      WidgetTester tester, {
      required _MemoryStore store,
      required bool Function() online,
      required void Function() onToday,
      required void Function() onFindings,
    }) async {
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            jobOutboxProvider.overrideWith(
              (ref) => JobOutbox(
                store: store,
                scope: 's',
                send: (item) async {
                  if (!online()) throw const SocketException('offline');
                  return {'ok': true};
                },
              ),
            ),
            technicianTodayProvider.overrideWith((ref) async {
              onToday();
              return CachedRead<List<Job>>.live(<Job>[]);
            }),
            technicianFindingsProvider.overrideWith((ref, jobId) async {
              onFindings();
              return CachedRead<List<JobFinding>>.live(<JobFinding>[]);
            }),
          ],
          child: MaterialApp(
            builder: _withSync,
            home: Scaffold(
              body: Consumer(
                builder: (context, ref, _) {
                  ref.watch(technicianTodayProvider);
                  ref.watch(technicianFindingsProvider('job-1'));
                  return const SizedBox();
                },
              ),
            ),
          ),
        ),
      );
      await tester.pump();
      await tester.pump();
    }

    testWidgets('app resume refetches every technician read', (tester) async {
      var today = 0;
      var findings = 0;
      await pumpApp(
        tester,
        store: _MemoryStore(),
        online: () => true,
        onToday: () => today++,
        onFindings: () => findings++,
      );
      expect((today, findings), (1, 1), reason: 'first load');

      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pump();
      await tester.pump();

      expect((today, findings), (2, 2));
    });

    testWidgets(
      'a drain that empties the queue refetches; one that does not, does not',
      (tester) async {
        var today = 0;
        var online = false;
        final store = _MemoryStore()..data['s'] = [item()];
        await pumpApp(
          tester,
          store: store,
          online: () => online,
          onToday: () => today++,
          onFindings: () {},
        );
        expect(today, 1, reason: 'first load; the start drain failed offline');

        await tester.pump(kOutboxSyncInterval + const Duration(seconds: 1));
        await tester.pump();
        expect(today, 1, reason: 'still waiting, nothing replayed');

        online = true;
        await tester.pump(kOutboxSyncInterval + const Duration(seconds: 1));
        await tester.pump();
        await tester.pump();
        expect(store.data['s'], isEmpty, reason: 'replayed');
        expect(today, 2, reason: 'refetched after the replay');

        await tester.pump(kOutboxSyncInterval * 3);
        expect(today, 2, reason: 'nothing waiting, no more refetches');
      },
    );

    testWidgets('an empty queue at start does not refetch', (tester) async {
      var today = 0;
      await pumpApp(
        tester,
        store: _MemoryStore(),
        online: () => true,
        onToday: () => today++,
        onFindings: () {},
      );
      await tester.pump(kOutboxSyncInterval * 2);
      expect(today, 1);
    });
  });
}

Widget _withSync(BuildContext context, Widget? child) =>
    OutboxSync(child: child ?? const SizedBox.shrink());
