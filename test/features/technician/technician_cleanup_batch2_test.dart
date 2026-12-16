import 'dart:io';

import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/widgets/aera_button.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/jobs/data/jobs_repository.dart';
import 'package:aera/features/jobs/job_detail_screen.dart';
import 'package:aera/features/technician/cache/cached_read.dart';
import 'package:aera/features/technician/job_evidence_screen.dart';
import 'package:aera/features/technician/outbox/job_outbox.dart';
import 'package:aera/features/technician/outbox/job_outbox_provider.dart';
import 'package:aera/features/technician/outbox/outbox_item.dart';
import 'package:aera/features/technician/outbox/outbox_store.dart';
import 'package:aera/features/technician/outbox/technician_writes.dart';
import 'package:aera/features/technician/providers/technician_provider.dart';
import 'package:aera/features/technician/providers/technician_read_providers.dart';
import 'package:aera/features/technician/technician_home_screen.dart';
import 'package:aera/features/technician/widgets/handshake_code_sheet.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

// UX clean-up pass, batch 2: sync state on technician home, remaining big
// targets, and no pricing or office actions for technicians on job detail.

class _MemoryStore implements OutboxStore {
  _MemoryStore(this.items);

  List<OutboxItem> items;

  @override
  Future<List<OutboxItem>> load(String scope) async => List.of(items);

  @override
  Future<void> save(String scope, List<OutboxItem> next) async {
    items = List.of(next);
  }
}

class _FakeJobsRepository extends JobsRepository {
  _FakeJobsRepository() : super(ApiClient(baseUrl: 'http://test.local'));

  @override
  Future<Object?> getJobJson(String jobId) async => _jobJson('IN_PROGRESS');

  @override
  Future<Job> getJob(String jobId) async =>
      JobsRepository.parseJob(_jobJson('COMPLETED'));

  @override
  Future<List<JobFinding>> listFindings(String jobId) async => const [];

  @override
  Future<List<JobChangeRequest>> listChangeRequests(String jobId) async => [
    JobChangeRequest.fromJson(const {
      'id': 'cr-1',
      'reason': 'Coil damage',
      'description': 'Replace the coil',
      'estimatedPriceMinor': '15000',
      'currency': 'USD',
      'status': 'OPEN',
    }),
  ];

  @override
  Future<PortalAccessStatus?> getPortalAccess(String jobId) async => null;
}

Map<String, dynamic> _jobJson(String status) => {
  'id': 'job-1',
  'jobNumber': 101,
  'serviceType': 'AC repair',
  'problemDescription': 'No cooling',
  'status': status,
  'type': 'REPAIR',
  'customer': {'id': 'c-1', 'firstName': 'Jim', 'lastName': 'Halpert'},
  'serviceAddress': {'id': 'addr-1'},
};

OutboxItem _item(
  String key, {
  String jobId = 'job-1',
  String kind = 'note',
  Map<String, dynamic> body = const {'body': 'x'},
  OutboxItemStatus status = OutboxItemStatus.pending,
}) => OutboxItem(
  key: key,
  jobId: jobId,
  jobLabel: '#101',
  kind: kind,
  summary: 'Field note',
  method: 'POST',
  path: '/api/v1/jobs/$jobId/notes',
  body: body,
  queuedAt: DateTime.now(),
  status: status,
  failureReason: status == OutboxItemStatus.failed
      ? OutboxFailureReason.rejected
      : null,
);

Override _outbox(List<OutboxItem> queued) => jobOutboxProvider.overrideWith(
  (ref) => JobOutbox(
    store: _MemoryStore(List.of(queued)),
    scope: 'user1_co1',
    send: (_) async => throw const SocketException('offline'),
  ),
);

void _tallScreen(WidgetTester tester) {
  tester.view.physicalSize = const Size(800, 2600);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
}

Future<void> _pumpHome(
  WidgetTester tester, {
  List<OutboxItem> queued = const [],
  bool listFails = false,
}) async {
  _tallScreen(tester);
  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        _outbox(queued),
        technicianTodayProvider.overrideWith((ref) async {
          if (listFails) throw const SocketException('offline');
          return CachedRead<List<Job>>.live([
            JobsRepository.parseJob(_jobJson('IN_PROGRESS')),
          ]);
        }),
      ],
      child: const MaterialApp(home: TechnicianHomeScreen()),
    ),
  );
  await tester.pumpAndSettle();
}

Future<void> _pumpEvidence(
  WidgetTester tester, {
  List<OutboxItem> queued = const [],
}) async {
  _tallScreen(tester);
  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        _outbox(queued),
        jobsRepositoryProvider.overrideWithValue(_FakeJobsRepository()),
        technicianReadCacheProvider.overrideWithValue(null),
      ],
      child: const MaterialApp(home: JobEvidenceScreen(jobId: 'job-1')),
    ),
  );
  await tester.pumpAndSettle();
}

Future<void> _pumpDetail(WidgetTester tester, String? role) async {
  _tallScreen(tester);
  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        jobsRepositoryProvider.overrideWithValue(_FakeJobsRepository()),
        currentRoleProvider.overrideWithValue(role),
        currentUserProvider.overrideWithValue(null),
        currentCompanyProvider.overrideWithValue(null),
      ],
      child: const MaterialApp(home: JobDetailScreen(jobId: 'job-1')),
    ),
  );
  await tester.pumpAndSettle();
}

double _buttonHeight(WidgetTester tester, String text) => tester
    .getSize(
      find.ancestor(of: find.text(text), matching: find.byType(AeraButton)),
    )
    .height;

void main() {
  group('technician home', () {
    testWidgets('fully synced: no banner', (tester) async {
      await _pumpHome(tester);

      expect(find.textContaining('waiting to send'), findsNothing);
      expect(find.text(kFailedUpdateMessage), findsNothing);
      expect(find.text('Discard'), findsNothing);
    });

    testWidgets('counts waiting updates across all jobs', (tester) async {
      await _pumpHome(
        tester,
        queued: [
          _item('a'),
          _item('b', jobId: 'job-not-listed'),
        ],
      );

      expect(find.text('2 updates waiting to send'), findsOneWidget);
    });

    testWidgets('a failed update shows and can be discarded', (tester) async {
      await _pumpHome(
        tester,
        queued: [_item('bad', status: OutboxItemStatus.failed)],
      );

      expect(find.text(kFailedUpdateMessage), findsOneWidget);
      await tester.tap(find.text('Discard'));
      await tester.pumpAndSettle();
      expect(find.text(kFailedUpdateMessage), findsNothing);
    });

    testWidgets('the banner still shows when the list cannot load', (
      tester,
    ) async {
      await _pumpHome(tester, queued: [_item('a')], listFails: true);

      expect(find.text('Retry'), findsOneWidget);
      expect(find.text('1 update waiting to send'), findsOneWidget);
    });

    testWidgets('the job chip follows a queued pause, in plain words', (
      tester,
    ) async {
      await _pumpHome(
        tester,
        queued: [
          _item('p', kind: 'status', body: const {'status': 'WAITING_PARTS'}),
        ],
      );

      expect(find.text('WAITING ON PARTS'), findsOneWidget);
      expect(find.text('IN PROGRESS'), findsNothing);
    });
  });

  group('evidence screen', () {
    testWidgets('Upload Photo is 56dp', (tester) async {
      await _pumpEvidence(tester);

      expect(_buttonHeight(tester, 'Upload Photo'), 56);
    });

    for (final label in ['Before', 'After', 'Other']) {
      testWidgets('the $label chip is at least 48dp each way', (tester) async {
        await _pumpEvidence(tester);

        final size = tester.getSize(
          find.ancestor(of: find.text(label), matching: find.byType(InkWell)),
        );
        expect(size.height, greaterThanOrEqualTo(48));
        expect(size.width, greaterThanOrEqualTo(48));
      });
    }

    testWidgets('shows what is waiting for this job', (tester) async {
      await _pumpEvidence(tester, queued: [_item('a')]);

      expect(find.text('1 update waiting to send'), findsOneWidget);
    });

    testWidgets('fully synced: no banner', (tester) async {
      await _pumpEvidence(tester);

      expect(find.textContaining('waiting to send'), findsNothing);
    });
  });

  group('handshake sheet', () {
    testWidgets('Start job is 56dp', (tester) async {
      await tester.pumpWidget(
        const ProviderScope(
          child: MaterialApp(
            home: Scaffold(body: HandshakeCodeSheet(jobId: 'job-1')),
          ),
        ),
      );

      expect(_buttonHeight(tester, 'Start job'), 56);
    });
  });

  group('job detail', () {
    testWidgets('technician: no change-request price', (tester) async {
      await _pumpDetail(tester, 'TECHNICIAN');

      expect(find.text('Coil damage'), findsOneWidget);
      expect(find.textContaining('150.00'), findsNothing);
      expect(find.textContaining('USD'), findsNothing);
    });

    testWidgets('technician: no Create Quote or Create Invoice', (
      tester,
    ) async {
      await _pumpDetail(tester, 'TECHNICIAN');

      expect(find.text('Create Quote'), findsNothing);
      expect(find.text('Create Invoice'), findsNothing);
    });

    testWidgets('unknown role is treated like a technician', (tester) async {
      await _pumpDetail(tester, null);

      expect(find.textContaining('150.00'), findsNothing);
      expect(find.text('Create Invoice'), findsNothing);
    });

    for (final role in ['OWNER', 'DISPATCHER']) {
      testWidgets('$role keeps the price and both buttons', (tester) async {
        await _pumpDetail(tester, role);

        expect(find.text('Coil damage — USD 150.00'), findsOneWidget);
        expect(find.text('Create Quote'), findsOneWidget);
        expect(find.text('Create Invoice'), findsOneWidget);
      });
    }
  });
}
