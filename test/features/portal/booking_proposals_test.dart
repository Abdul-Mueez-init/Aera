import 'package:aera/features/portal/booking_proposals.dart';
import 'package:aera/features/portal/data/portal_repository.dart';
import 'package:aera/features/portal/data/portal_session_store.dart';
import 'package:aera/features/portal/portal_wording.dart';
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

/// The hold always succeeds; [confirmResult] decides what confirming does.
class _FakePortalRepository extends PortalRepository {
  _FakePortalRepository(this.confirmResult)
    : super(
        baseUrl: 'http://test',
        client: http.Client(),
        store: _FakeStore(),
        forceWebTransport: true,
      );

  final PortalResult confirmResult;

  @override
  Future<PortalResult> createBookingHold({
    String? requestId,
    String? jobId,
    String? quoteId,
    required DateTime windowStart,
    required DateTime windowEnd,
  }) async => const PortalSessionActive(workspace: {'id': 'hold-1'});

  @override
  Future<PortalResult> confirmBookingHold(String holdId) async => confirmResult;
}

/// Bounded pumps only — never pumpAndSettle while a spinner can be on screen.
Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 10; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

Future<void> _confirm(WidgetTester tester, PortalResult result) async {
  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        portalRepositoryProvider.overrideWithValue(
          _FakePortalRepository(result),
        ),
      ],
      child: const MaterialApp(
        home: Scaffold(
          body: BookingProposals(
            proposals: [
              {
                'id': 'proposal-1',
                'quoteId': 'quote-1',
                'status': 'PICKED',
                'pickedWindow': {
                  'startsAt': '2027-01-05T09:00:00Z',
                  'endsAt': '2027-01-05T11:00:00Z',
                },
              },
            ],
          ),
        ),
      ),
    ),
  );
  await tester.tap(find.text('Confirm this appointment'));
  await _settle(tester);
}

void main() {
  testWidgets('an unpaid deposit tells the customer to pay it first', (
    tester,
  ) async {
    await _confirm(
      tester,
      const PortalFailure('server words', code: 'QUOTE_DEPOSIT_UNPAID'),
    );

    expect(find.text(portalProposalDepositUnpaid), findsOneWidget);
    expect(find.text(portalProposalConfirmFailed), findsNothing);
    expect(find.textContaining('server words'), findsNothing);
    // Still there, so the customer can confirm again after paying.
    expect(find.text('Confirm this appointment'), findsOneWidget);
  });

  testWidgets('any other failure keeps the try-again message', (tester) async {
    await _confirm(
      tester,
      const PortalFailure('server words', code: 'SLOT_UNAVAILABLE'),
    );

    expect(find.text(portalProposalConfirmFailed), findsOneWidget);
    expect(find.text(portalProposalDepositUnpaid), findsNothing);
    expect(find.textContaining('server words'), findsNothing);
  });

  testWidgets('a confirmed slot says so', (tester) async {
    await _confirm(tester, const PortalSessionActive());

    // Once in the card and once in the snack bar.
    expect(find.text('Your appointment is confirmed.'), findsNWidgets(2));
    expect(find.text('Confirm this appointment'), findsNothing);
  });
}
