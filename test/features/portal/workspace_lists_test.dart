import 'dart:async';

import 'package:aera/features/portal/data/portal_repository.dart';
import 'package:aera/features/portal/data/portal_session_store.dart';
import 'package:aera/features/portal/portal_wording.dart';
import 'package:aera/features/portal/workspace_home_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;

class _FakeStore extends PortalSessionStore {
  @override
  Future<String?> read() async => null;
  @override
  Future<void> write(String sessionToken) async {}
  @override
  Future<void> clear() async {}
}

/// Every transport method the workspace screen uses here is overridden, so
/// the http client and store are never touched.
class _FakePortalRepository extends PortalRepository {
  _FakePortalRepository()
    : super(
        baseUrl: 'http://test',
        client: http.Client(),
        store: _FakeStore(),
        forceWebTransport: true,
      );

  Map<String, dynamic> requests = {'items': <dynamic>[]};
  Map<String, dynamic> quotes = {'items': <dynamic>[]};
  Map<String, dynamic> jobs = {'items': <dynamic>[]};
  Map<String, dynamic> invoices = {'items': <dynamic>[]};
  Map<String, dynamic> jobDetail = _jobDetail();

  /// While true, every list call fails with a message the customer must
  /// never see.
  bool failLists = false;

  PortalResult rescheduleResult = const PortalSessionActive();
  PortalResult reviewResult = const PortalSessionActive();
  PortalResult trackingResult = const PortalSessionActive(
    workspace: {'etaMinutes': 12},
  );

  /// When set, `tracking()` waits for it, so the loading state can be seen.
  Completer<PortalResult>? trackingGate;

  int trackingCalls = 0;
  List<({DateTime start, DateTime end})>? lastWindows;
  String? lastReviewJobId;
  int? lastRating;

  @override
  Future<PortalResult> workspace() async => const PortalSessionActive(
    workspace: {
      'customer': {
        'firstName': 'Sam',
        'lastName': 'Lee',
        'email': 'sam@example.com',
        'serviceAddresses': [],
      },
      'company': {'name': 'Acme HVAC'},
    },
  );

  @override
  Future<PortalResult> workspaceResource(String path) async {
    if (failLists) return const PortalFailure('boom: internal error 500');
    switch (path) {
      case 'requests':
        return PortalSessionActive(workspace: requests);
      case 'quotes':
        return PortalSessionActive(workspace: quotes);
      case 'jobs':
        return PortalSessionActive(workspace: jobs);
      case 'invoices':
        return PortalSessionActive(workspace: invoices);
      case 'jobs/job-1':
        return PortalSessionActive(workspace: jobDetail);
    }
    return const PortalFailure('unexpected path');
  }

  @override
  Future<PortalResult> requestJobReschedule(
    String jobId,
    List<({DateTime start, DateTime end})> windows,
  ) async {
    lastWindows = windows;
    return rescheduleResult;
  }

  @override
  Future<PortalResult> submitWorkspaceReview(
    String jobId,
    int rating,
    String? comment,
  ) async {
    lastReviewJobId = jobId;
    lastRating = rating;
    return reviewResult;
  }

  @override
  Future<PortalResult> tracking(String jobId) async {
    trackingCalls++;
    final gate = trackingGate;
    if (gate != null) return gate.future;
    return trackingResult;
  }
}

Map<String, dynamic> _jobDetail({
  String status = 'SCHEDULED',
  Object? scheduledStart = '2027-01-05T09:00:00',
  Object? scheduledEnd = '2027-01-05T11:00:00',
  String problem = 'No cooling',
  List<Map<String, dynamic>> reviews = const [],
  List<Map<String, dynamic>> findings = const [],
  String? reviewState,
}) => {
  'id': 'job-1',
  'status': status,
  'problemDescription': problem,
  'scheduledStart': scheduledStart,
  'scheduledEnd': scheduledEnd,
  'reviews': reviews,
  'findings': findings,
  'reviewState': reviewState,
  'appointmentProposals': const [],
};

Map<String, dynamic> _oneJob({String status = 'SCHEDULED'}) => {
  'items': [
    {'id': 'job-1', 'serviceType': 'AC repair', 'status': status},
  ],
};

/// Bounded pumps only — never pumpAndSettle on a screen with a spinner or a
/// polling timer.
Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 20; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

Future<_FakePortalRepository> _pumpWorkspace(
  WidgetTester tester, {
  Size size = const Size(360, 1800),
  void Function(_FakePortalRepository repository)? configure,
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);

  final repository = _FakePortalRepository();
  configure?.call(repository);
  await tester.pumpWidget(
    ProviderScope(
      overrides: [portalRepositoryProvider.overrideWithValue(repository)],
      child: const MaterialApp(home: PortalWorkspaceHomeScreen()),
    ),
  );
  await _settle(tester);
  return repository;
}

Future<void> _openTab(WidgetTester tester, String label) async {
  await tester.ensureVisible(find.text(label));
  await _settle(tester);
  await tester.tap(find.text(label));
  await _settle(tester);
}

Future<void> _openJobSheet(WidgetTester tester) async {
  await _openTab(tester, 'Jobs');
  await tester.tap(find.text('AC repair'));
  await _settle(tester);
}

Finder _inSheet(Finder finder) =>
    find.descendant(of: find.byType(BottomSheet), matching: finder);

Finder _inDialog(Finder finder) =>
    find.descendant(of: find.byType(AlertDialog), matching: finder);

double _buttonHeight(WidgetTester tester, String label) =>
    tester.getSize(find.widgetWithText(InkWell, label)).height;

/// Picks tomorrow at 9:00 with the standard pickers, then taps
/// "Done" in the "Preferred time 1" dialog.
Future<void> _pickOneWindow(WidgetTester tester) async {
  await tester.tap(find.text('Request different time'));
  await _settle(tester);
  await tester.tap(find.text('OK')); // date picker, tomorrow preselected
  await _settle(tester);
  await tester.tap(find.text('OK')); // time picker, 9:00 AM preselected
  await _settle(tester);
  await tester.tap(find.text('Done'));
  await _settle(tester);
}

void main() {
  group('workspace list tiles', () {
    testWidgets('request tiles show plain words once, never raw codes', (
      tester,
    ) async {
      await _pumpWorkspace(
        tester,
        configure: (r) => r.requests = {
          'items': [
            {'id': 'r1', 'title': 'No cooling', 'status': 'NEEDS_INFO'},
            {'id': 'r2', 'title': 'Tune-up', 'status': 'QUOTED'},
          ],
        },
      );

      expect(find.text('No cooling'), findsOneWidget);
      expect(find.text('MORE INFO NEEDED'), findsOneWidget);
      expect(find.text('QUOTE READY'), findsOneWidget);
      expect(find.textContaining('NEEDS'), findsNothing);
      expect(find.textContaining('QUOTED'), findsNothing);
      expect(find.textContaining('_'), findsNothing);
    });

    testWidgets('quote and invoice tiles show homeowner words', (tester) async {
      await _pumpWorkspace(
        tester,
        configure: (r) {
          r.quotes = {
            'items': [
              {'id': 'quote-1', 'title': 'AC repair quote', 'status': 'SENT'},
            ],
          };
          r.invoices = {
            'items': [
              {'id': 'inv-1', 'invoiceNumber': 'INV-0007', 'status': 'OVERDUE'},
            ],
          };
        },
      );

      await _openTab(tester, 'Quotes');
      expect(find.text('AC repair quote'), findsOneWidget);
      expect(find.text('NEEDS YOUR ANSWER'), findsOneWidget);
      expect(find.text('SENT'), findsNothing);

      await _openTab(tester, 'Invoices');
      expect(find.text('INV-0007'), findsOneWidget);
      expect(find.text('OVERDUE'), findsOneWidget);
      
    });

    testWidgets('job tiles say "Technician on the way", not "EN ROUTE"', (
      tester,
    ) async {
      await _pumpWorkspace(
        tester,
        configure: (r) => r.jobs = {
          'items': [
            {'id': 'job-1', 'serviceType': 'AC repair', 'status': 'EN_ROUTE'},
            {'id': 'job-2', 'serviceType': 'Furnace', 'status': 'WAITING_PARTS'},
          ],
        },
      );
      await _openTab(tester, 'Jobs');

      expect(find.text('TECHNICIAN ON THE WAY'), findsOneWidget);
      expect(find.text('WAITING FOR PARTS'), findsOneWidget);
      expect(find.textContaining('EN ROUTE'), findsNothing);
    });

    testWidgets('an item with no title still gets a plain heading', (
      tester,
    ) async {
      await _pumpWorkspace(
        tester,
        configure: (r) => r.jobs = {
          'items': [
            {'id': 'a', 'status': 'NEW'},
            {'id': 'b', 'jobNumber': 12, 'status': 'NEW'},
          ],
        },
      );
      await _openTab(tester, 'Jobs');

      expect(find.text('Job'), findsOneWidget);
      expect(find.text('Job #12'), findsOneWidget);
      expect(find.text('Job #'), findsNothing);
    });

    testWidgets('busy lists fit 360dp without overflow', (tester) async {
      const longTitle =
          'Replace the compressor and the condenser fan motor at the back of '
          'the house';
      await _pumpWorkspace(
        tester,
        configure: (r) {
          r.requests = {
            'items': [
              {'id': 'r1', 'title': longTitle, 'status': 'NEEDS_INFO'},
              {'id': 'r2', 'title': longTitle, 'status': 'QUOTING'},
            ],
          };
          r.quotes = {
            'items': [
              {'id': 'q1', 'title': longTitle, 'status': 'SENT'},
            ],
          };
          r.jobs = {
            'items': [
              {'id': 'j1', 'serviceType': longTitle, 'status': 'EN_ROUTE'},
              {'id': 'j2', 'serviceType': longTitle, 'status': 'WAITING_PARTS'},
            ],
          };
          r.invoices = {
            'items': [
              {'id': 'i1', 'invoiceNumber': longTitle, 'status': 'PARTIALLY_PAID'},
            ],
          };
        },
      );

      expect(tester.takeException(), isNull);
      for (final tab in ['Quotes', 'Jobs', 'Invoices']) {
        await _openTab(tester, tab);
        expect(tester.takeException(), isNull, reason: tab);
      }
    });
  });

  group('workspace empty states', () {
    testWidgets('each empty tab says a plain sentence and fits 360dp', (
      tester,
    ) async {
      await _pumpWorkspace(tester);
      expect(find.text(portalNoRequestsYet), findsOneWidget);

      await _openTab(tester, 'Quotes');
      expect(find.text(portalNoQuotesYet), findsOneWidget);
      await _openTab(tester, 'Jobs');
      expect(find.text(portalNoJobsYet), findsOneWidget);
      await _openTab(tester, 'Invoices');
      expect(find.text(portalNoInvoicesYet), findsOneWidget);

      expect(find.text('No requests yet'), findsNothing);
      expect(find.textContaining('No Quotes'), findsNothing);
      expect(find.textContaining('No Jobs'), findsNothing);
      expect(find.textContaining('No Invoices'), findsNothing);
      expect(tester.takeException(), isNull);
    });

    testWidgets('New request is at least 48dp tall', (tester) async {
      await _pumpWorkspace(tester);
      expect(_buttonHeight(tester, 'New request'), greaterThanOrEqualTo(48));
    });
  });

  group('workspace error view', () {
    testWidgets('shows plain sentences and "Try again", never the old words', (
      tester,
    ) async {
      await _pumpWorkspace(tester, configure: (r) => r.failLists = true);

      expect(find.text(portalLoadFailedTitle), findsOneWidget);
      expect(find.text(portalLoadFailedBody), findsOneWidget);
      expect(find.text('Try again'), findsOneWidget);
      expect(find.text('Retry'), findsNothing);
      expect(find.text('Could not load your workspace.'), findsNothing);
      expect(find.textContaining('boom'), findsNothing);
      expect(_buttonHeight(tester, 'Try again'), greaterThanOrEqualTo(48));
      expect(tester.takeException(), isNull);
    });

    testWidgets('"Try again" loads the workspace once it works', (
      tester,
    ) async {
      final repository = await _pumpWorkspace(
        tester,
        configure: (r) => r.failLists = true,
      );
      repository.failLists = false;

      await tester.tap(find.text('Try again'));
      await _settle(tester);

      expect(find.text('Welcome, Sam'), findsOneWidget);
      expect(find.text('Try again'), findsNothing);
    });
  });

  group('workspace job sheet', () {
    testWidgets('the appointment is a plain date and time, not ISO text', (
      tester,
    ) async {
      await _pumpWorkspace(tester, configure: (r) => r.jobs = _oneJob());
      await _openJobSheet(tester);

      expect(
        _inSheet(find.text('Appointment: Jan 5, 2027, 9:00 AM to 11:00 AM')),
        findsOneWidget,
      );
      expect(_inSheet(find.textContaining('2027-01-05')), findsNothing);
      expect(_inSheet(find.textContaining('T09:00')), findsNothing);
      expect(_inSheet(find.textContaining('Until')), findsNothing);
    });

    testWidgets('an unreadable appointment shows a fixed sentence', (
      tester,
    ) async {
      await _pumpWorkspace(
        tester,
        configure: (r) {
          r.jobs = _oneJob();
          r.jobDetail = _jobDetail(scheduledStart: 'garbage');
        },
      );
      await _openJobSheet(tester);

      expect(_inSheet(find.text(portalAppointmentUnknown)), findsOneWidget);
      expect(_inSheet(find.textContaining('garbage')), findsNothing);
    });

    testWidgets('a failed time request never shows the server message', (
      tester,
    ) async {
      final repository = await _pumpWorkspace(
        tester,
        configure: (r) {
          r.jobs = _oneJob();
          r.rescheduleResult = const PortalFailure('500 BAD_WINDOW');
        },
      );
      await _openJobSheet(tester);
      expect(
        _buttonHeight(tester, 'Request different time'),
        greaterThanOrEqualTo(48),
      );

      await tester.tap(find.text('Request different time'));
      await _settle(tester);
      await tester.tap(find.text('OK'));
      await _settle(tester);
      await tester.tap(find.text('OK'));
      await _settle(tester);

      expect(_inDialog(find.text('Preferred time 1')), findsOneWidget);
      expect(
        _inDialog(find.textContaining('Add another preferred time?')),
        findsOneWidget,
      );
      expect(_buttonHeight(tester, 'Done'), greaterThanOrEqualTo(48));
      expect(_buttonHeight(tester, 'Add another'), greaterThanOrEqualTo(48));
      expect(find.textContaining('Window 1'), findsNothing);

      await tester.tap(find.text('Done'));
      await _settle(tester);

      expect(repository.lastWindows, hasLength(1));
      expect(find.text(portalRescheduleSendFailed), findsOneWidget);
      expect(find.textContaining('BAD_WINDOW'), findsNothing);
    });

    testWidgets('a sent time request says so in a fixed sentence', (
      tester,
    ) async {
      final repository = await _pumpWorkspace(
        tester,
        configure: (r) => r.jobs = _oneJob(),
      );
      await _openJobSheet(tester);
      await _pickOneWindow(tester);

      expect(repository.lastWindows, hasLength(1));
      expect(find.text(portalRescheduleSent), findsOneWidget);
      expect(find.text('Reschedule request sent'), findsNothing);
    });

    testWidgets('the review button and dialog use plain words and 48dp', (
      tester,
    ) async {
      await _pumpWorkspace(
        tester,
        configure: (r) {
          r.jobs = _oneJob(status: 'COMPLETED');
          r.jobDetail = _jobDetail(
            status: 'COMPLETED',
            scheduledStart: null,
            scheduledEnd: null,
          );
        },
      );
      await _openJobSheet(tester);

      expect(_inSheet(find.text('Leave a review')), findsOneWidget);
      expect(find.text('Review service'), findsNothing);
      expect(_buttonHeight(tester, 'Leave a review'), greaterThanOrEqualTo(48));

      await tester.tap(find.text('Leave a review'));
      await _settle(tester);

      expect(_inDialog(find.text('Leave a review')), findsOneWidget);
      expect(_inDialog(find.text('Your rating')), findsOneWidget);
      expect(_inDialog(find.text('5 out of 5')), findsWidgets);
      expect(_inDialog(find.text('Tell us more (optional)')), findsOneWidget);
      expect(_inDialog(find.text('Send review')), findsOneWidget);
      expect(_inDialog(find.text('Submit')), findsNothing);
      expect(_inDialog(find.textContaining('/ 5')), findsNothing);
      expect(_buttonHeight(tester, 'Send review'), greaterThanOrEqualTo(48));
      expect(_buttonHeight(tester, 'Cancel'), greaterThanOrEqualTo(48));
      expect(tester.takeException(), isNull);
    });

    testWidgets('a failed review shows a fixed sentence, not the server one', (
      tester,
    ) async {
      final repository = await _pumpWorkspace(
        tester,
        configure: (r) {
          r.jobs = _oneJob(status: 'COMPLETED');
          r.jobDetail = _jobDetail(
            status: 'COMPLETED',
            scheduledStart: null,
            scheduledEnd: null,
          );
          r.reviewResult = const PortalFailure('db constraint violated');
        },
      );
      await _openJobSheet(tester);
      await tester.tap(find.text('Leave a review'));
      await _settle(tester);
      await tester.tap(find.text('Send review'));
      await _settle(tester);

      expect(repository.lastRating, 5);
      expect(find.text(portalReviewSendFailed), findsOneWidget);
      expect(find.textContaining('constraint'), findsNothing);
      expect(find.byType(AlertDialog), findsNothing);
    });

    testWidgets('a sent review is passed on and the sheet closes', (
      tester,
    ) async {
      final repository = await _pumpWorkspace(
        tester,
        configure: (r) {
          r.jobs = _oneJob(status: 'COMPLETED');
          r.jobDetail = _jobDetail(
            status: 'COMPLETED',
            scheduledStart: null,
            scheduledEnd: null,
          );
        },
      );
      await _openJobSheet(tester);
      await tester.tap(find.text('Leave a review'));
      await _settle(tester);
      await tester.tap(find.text('Send review'));
      await _settle(tester);

      expect(repository.lastReviewJobId, 'job-1');
      expect(repository.lastRating, 5);
      expect(find.text(portalReviewSendFailed), findsNothing);
      expect(find.text('Service details'), findsNothing);
    });

    testWidgets('a submitted review reads as a plain thank-you', (
      tester,
    ) async {
      await _pumpWorkspace(
        tester,
        configure: (r) {
          r.jobs = _oneJob(status: 'COMPLETED');
          r.jobDetail = _jobDetail(
            status: 'COMPLETED',
            scheduledStart: null,
            scheduledEnd: null,
            reviews: [
              {'rating': 4},
            ],
          );
        },
      );
      await _openJobSheet(tester);

      expect(
        _inSheet(find.text('Thanks — you rated this service 4 out of 5.')),
        findsOneWidget,
      );
      expect(_inSheet(find.textContaining('Review submitted')), findsNothing);
      expect(_inSheet(find.text('Leave a review')), findsNothing);
    });

    testWidgets('a long job sheet fits 360dp without overflow', (tester) async {
      const long =
          'The outdoor unit stopped cooling after the storm and the breaker '
          'keeps tripping every time the compressor tries to start up again';
      await _pumpWorkspace(
        tester,
        configure: (r) {
          r.jobs = _oneJob();
          r.jobDetail = _jobDetail(
            problem: long,
            scheduledStart: '2027-01-05T22:00:00',
            scheduledEnd: '2027-01-06T01:30:00',
            reviewState: 'CHANGES_REQUESTED',
            findings: [
              {'summary': long, 'recommendedWork': long},
            ],
          );
        },
      );
      await _openJobSheet(tester);

      expect(
        _inSheet(
          find.text('Appointment: Jan 5, 2027, 10:00 PM to Jan 6, 2027, 1:30 AM'),
        ),
        findsOneWidget,
      );
      expect(tester.takeException(), isNull);
      await tester.scrollUntilVisible(
        find.text('Request different time'),
        200,
        scrollable: find
            .descendant(
              of: find.byType(BottomSheet),
              matching: find.byType(Scrollable),
            )
            .first,
      );
      expect(
        _buttonHeight(tester, 'Request different time'),
        greaterThanOrEqualTo(48),
      );
      expect(tester.takeException(), isNull);
    });
  });

  group('workspace tracking status', () {
    Future<_FakePortalRepository> pumpEnRoute(
      WidgetTester tester, {
      void Function(_FakePortalRepository repository)? configure,
    }) async {
      final repository = await _pumpWorkspace(
        tester,
        configure: (r) {
          r.jobs = _oneJob(status: 'EN_ROUTE');
          configure?.call(r);
        },
      );
      await _openTab(tester, 'Jobs');
      return repository;
    }

    testWidgets('shows the arrival time in plain minutes', (tester) async {
      await pumpEnRoute(tester);

      expect(
        find.text('Your technician should arrive in about 12 minutes.'),
        findsOneWidget,
      );
      expect(find.textContaining('Approximate'), findsNothing);
      expect(tester.takeException(), isNull);
    });

    testWidgets('without an arrival time it says the technician is on the way', (
      tester,
    ) async {
      await pumpEnRoute(
        tester,
        configure: (r) => r.trackingResult = const PortalSessionActive(
          workspace: <String, dynamic>{},
        ),
      );

      expect(find.text('Your technician is on the way.'), findsOneWidget);
    });

    testWidgets('an old location says we are waiting, not "stale"', (
      tester,
    ) async {
      await pumpEnRoute(
        tester,
        configure: (r) => r.trackingResult = const PortalSessionActive(
          workspace: {'stale': true},
        ),
      );

      expect(find.text(portalTrackingStale), findsOneWidget);
      expect(find.textContaining('stale'), findsNothing);
    });

    testWidgets('a tracking failure shows a fixed sentence', (tester) async {
      await pumpEnRoute(
        tester,
        configure: (r) =>
            r.trackingResult = const PortalFailure('tracking 503 upstream'),
      );

      expect(find.text(portalTrackingUnavailable), findsOneWidget);
      expect(find.textContaining('503'), findsNothing);
      expect(find.textContaining('temporarily'), findsNothing);
    });

    testWidgets('shows a loading line until tracking answers', (tester) async {
      final gate = Completer<PortalResult>();
      await pumpEnRoute(tester, configure: (r) => r.trackingGate = gate);

      expect(find.text(portalTrackingLoading), findsOneWidget);
      expect(find.text(portalTrackingUnavailable), findsNothing);

      gate.complete(
        const PortalSessionActive(workspace: {'etaMinutes': 1}),
      );
      await _settle(tester);

      expect(find.text(portalTrackingLoading), findsNothing);
      expect(
        find.text('Your technician should arrive in about 1 minute.'),
        findsOneWidget,
      );
    });

    testWidgets('polling stops when the screen is removed', (tester) async {
      final repository = await pumpEnRoute(tester);
      expect(repository.trackingCalls, 1);

      await tester.pump(const Duration(seconds: 16));
      expect(repository.trackingCalls, 2);

      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump(const Duration(seconds: 31));
      expect(repository.trackingCalls, 2);
    });
  });
}
