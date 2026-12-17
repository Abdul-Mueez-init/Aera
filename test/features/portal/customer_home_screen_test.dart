import 'package:aera/features/portal/customer_home_screen.dart';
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

/// Every transport method used by the home screen is overridden, so the
/// http client and store are never touched.
class _FakePortalRepository extends PortalRepository {
  _FakePortalRepository()
    : super(
        baseUrl: 'http://test',
        client: http.Client(),
        store: _FakeStore(),
        forceWebTransport: true,
      );

  PortalResult jobResult = const PortalFailure('no job');
  PortalResult respondResult = const PortalSessionActive();
  String? lastQuoteAction;

  @override
  Future<PortalResult> session() async => const PortalSessionActive();

  @override
  Future<PortalResult> workspace() async => const PortalFailure('no workspace');

  @override
  Future<PortalResult> job() async => jobResult;

  @override
  Future<PortalResult> respondToQuote(String quoteId, String action) async {
    lastQuoteAction = action;
    return respondResult;
  }
}

PortalSnapshot _snapshot({
  String jobStatus = 'SCHEDULED',
  List<PortalQuote> quotes = const [],
  List<PortalInvoice> invoices = const [],
  PortalReview? review,
  PortalHandshake? handshake,
  String companyName = 'Acme HVAC',
  String serviceType = 'AC repair',
  String address = '12 Main Street',
}) {
  return PortalSnapshot(
    job: PortalJob(
      jobNumber: 42,
      serviceType: serviceType,
      problemDescription: 'The air conditioner is not cooling.',
      status: jobStatus,
      scheduledStart: DateTime(2027, 1, 5, 9),
      scheduledEnd: DateTime(2027, 1, 5, 11),
      address: PortalJobAddress(line1: address, city: 'Austin', region: 'TX'),
      technician: const PortalTechnicianRef(firstName: 'Mike', lastInitial: 'R'),
      handshake: handshake,
    ),
    company: PortalCompany(name: companyName),
    quotes: quotes,
    invoices: invoices,
    review: review,
  );
}

PortalQuote _quote({
  String status = 'SENT',
  String itemDescription = 'Replace capacitor',
}) {
  return PortalQuote(
    id: 'quote-1',
    status: status,
    subtotalMinor: 125050,
    discountMinor: 0,
    taxMinor: 0,
    taxRateBps: 0,
    totalMinor: 125050,
    currency: 'USD',
    expiresAt: DateTime(2027, 1, 20),
    items: [
      PortalLineItem(
        id: 'item-1',
        description: itemDescription,
        quantity: 1,
        unitPriceMinor: 125050,
        totalMinor: 125050,
      ),
    ],
  );
}

PortalInvoice _invoice({
  String status = 'ISSUED',
  int total = 8000,
  int paid = 0,
  int balance = 8000,
}) {
  return PortalInvoice(
    id: 'inv-1',
    invoiceNumber: 'INV-0007',
    status: status,
    totalMinor: total,
    amountPaidMinor: paid,
    balanceDueMinor: balance,
    currency: 'USD',
    dueAt: DateTime(2027, 1, 5),
  );
}

/// Bounded pumps only — the loading spinner animates forever, so
/// pumpAndSettle must never be used on this screen.
Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 6; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

Future<_FakePortalRepository> _pumpHome(
  WidgetTester tester,
  PortalResult jobResult, {
  Size size = const Size(360, 3000),
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);

  final repository = _FakePortalRepository()..jobResult = jobResult;
  await tester.pumpWidget(
    ProviderScope(
      overrides: [portalRepositoryProvider.overrideWithValue(repository)],
      child: const MaterialApp(home: CustomerHomeScreen()),
    ),
  );
  await _settle(tester);
  return repository;
}

PortalResult _active(PortalSnapshot snapshot) =>
    PortalSessionActive(snapshot: snapshot);

void main() {
  group('quote card', () {
    testWidgets('pending quote uses plain labels, dollars and clear buttons', (
      tester,
    ) async {
      await _pumpHome(tester, _active(_snapshot(quotes: [_quote()])));

      expect(find.text('YOUR QUOTE'), findsOneWidget);
      // Status chips upper-case their label.
      expect(find.text('NEEDS YOUR ANSWER'), findsOneWidget);
      expect(find.text('Replace capacitor'), findsOneWidget);
      expect(find.text('\$1,250.50'), findsNWidgets(2)); // line + total
      expect(find.textContaining('USD'), findsNothing);
      expect(find.text('Valid until Jan 20, 2027'), findsOneWidget);
      expect(find.text('Approve quote'), findsOneWidget);
      expect(find.text('Decline quote'), findsOneWidget);
    });

    testWidgets('both quote buttons are at least 48dp tall', (tester) async {
      await _pumpHome(tester, _active(_snapshot(quotes: [_quote()])));

      for (final label in ['Approve quote', 'Decline quote']) {
        final size = tester.getSize(find.widgetWithText(InkWell, label));
        expect(size.height, greaterThanOrEqualTo(48), reason: label);
      }
    });

    testWidgets('approving shows a friendly confirmation', (tester) async {
      final repository = await _pumpHome(
        tester,
        _active(_snapshot(quotes: [_quote()])),
      );

      await tester.tap(find.text('Approve quote'));
      await _settle(tester);

      expect(repository.lastQuoteAction, 'APPROVED');
      expect(find.text('Thanks — you approved this quote.'), findsOneWidget);
    });

    testWidgets('a failed answer never shows the server message', (
      tester,
    ) async {
      final repository = await _pumpHome(
        tester,
        _active(_snapshot(quotes: [_quote()])),
      );
      repository.respondResult = const PortalFailure(
        'Quote is not in SENT status',
      );

      await tester.tap(find.text('Decline quote'));
      await _settle(tester);

      expect(find.text(portalQuoteSaveFailed), findsOneWidget);
      expect(find.textContaining('SENT status'), findsNothing);
    });

    testWidgets('decided quotes show friendly status words', (tester) async {
      await _pumpHome(
        tester,
        _active(
          _snapshot(
            quotes: [
              _quote(status: 'APPROVED'),
              _quote(status: 'EXPIRED'),
            ],
          ),
        ),
      );

      expect(find.text('APPROVED'), findsOneWidget);
      expect(find.text('EXPIRED'), findsOneWidget);
      expect(find.text('Approve quote'), findsNothing);
      expect(find.text('This quote expired on Jan 20, 2027.'), findsOneWidget);
    });
  });

  group('invoice card', () {
    testWidgets('unpaid invoice says what is owed, by when and how to pay', (
      tester,
    ) async {
      await _pumpHome(tester, _active(_snapshot(invoices: [_invoice()])));

      expect(find.text('INVOICE #INV-0007'), findsOneWidget);
      expect(find.text('PAYMENT DUE'), findsOneWidget);
      expect(find.text('Amount due'), findsOneWidget);
      expect(find.text('Paid so far'), findsOneWidget);
      expect(find.text('\$80.00'), findsNWidgets(2)); // total + amount due
      expect(find.text('Due by Jan 5, 2027.'), findsOneWidget);
      expect(find.text('To pay, please contact Acme HVAC.'), findsOneWidget);
    });

    testWidgets('paid invoice says so and asks for nothing', (tester) async {
      await _pumpHome(
        tester,
        _active(
          _snapshot(
            invoices: [
              _invoice(status: 'PAID', paid: 8000, balance: 0),
            ],
          ),
        ),
      );

      expect(find.text('PAID'), findsOneWidget);
      expect(find.text('Paid in full. Thank you!'), findsOneWidget);
      expect(find.textContaining('To pay'), findsNothing);
      expect(find.textContaining('Due by'), findsNothing);
    });

    testWidgets('overdue and cancelled invoices use plain words', (
      tester,
    ) async {
      await _pumpHome(
        tester,
        _active(
          _snapshot(
            invoices: [
              _invoice(status: 'OVERDUE'),
              _invoice(status: 'VOID', balance: 0),
            ],
          ),
        ),
      );

      expect(find.text('This invoice was due on Jan 5, 2027.'), findsOneWidget);
      expect(find.text('CANCELLED'), findsOneWidget);
      expect(find.text('This invoice was cancelled.'), findsOneWidget);
      expect(find.text('VOID'), findsNothing);
    });
  });

  group('job status and next step', () {
    testWidgets('scheduled job shows an appointment line and next step', (
      tester,
    ) async {
      await _pumpHome(tester, _active(_snapshot()));

      expect(find.text('YOUR SERVICE DETAILS'), findsOneWidget);
      expect(find.text('SCHEDULED'), findsOneWidget);
      expect(
        find.text('Appointment: Tue, Jan 5 • 9:00 AM – 11:00 AM'),
        findsOneWidget,
      );
      expect(
        find.text(
          'Your technician will arrive during the appointment time above.',
        ),
        findsOneWidget,
      );
    });

    testWidgets('quoting job with no quote yet explains the wait', (
      tester,
    ) async {
      await _pumpHome(tester, _active(_snapshot(jobStatus: 'QUOTING')));

      expect(find.text('PREPARING YOUR QUOTE'), findsOneWidget);
      expect(
        find.text(
          'Your quote is being prepared. It will appear here as soon as it '
          'is ready.',
        ),
        findsOneWidget,
      );
    });

    testWidgets('quoting job with a quote waiting points at the quote', (
      tester,
    ) async {
      await _pumpHome(
        tester,
        _active(_snapshot(jobStatus: 'QUOTING', quotes: [_quote()])),
      );

      expect(
        find.text('Your quote is ready below. Please approve or decline it.'),
        findsOneWidget,
      );
    });

    testWidgets('en route job tells the customer to have the code ready', (
      tester,
    ) async {
      await _pumpHome(
        tester,
        _active(
          _snapshot(
            jobStatus: 'EN_ROUTE',
            handshake: const PortalHandshake(
              code: '483920',
              technicianName: 'Mike R.',
            ),
          ),
        ),
      );

      expect(find.text('TECHNICIAN ON THE WAY'), findsOneWidget);
      expect(
        find.text(
          'Your technician is on the way. Have your code below ready to '
          'give them when they arrive.',
        ),
        findsOneWidget,
      );
      expect(find.text('483920'), findsOneWidget);

      // The home screen polls while a technician is on the way; dispose it
      // so no timer outlives the test.
      await tester.pumpWidget(const SizedBox.shrink());
    });
  });

  group('review', () {
    testWidgets('invites a review with plain words and 48dp stars', (
      tester,
    ) async {
      await _pumpHome(tester, _active(_snapshot(jobStatus: 'COMPLETED')));

      expect(find.text('HOW WAS YOUR SERVICE?'), findsOneWidget);
      expect(
        find.text('Tap a star to rate your visit, then send your review.'),
        findsOneWidget,
      );
      expect(find.text('Send my review'), findsOneWidget);
      expect(find.text('Add a comment (optional)'), findsOneWidget);

      final stars = find.byType(IconButton);
      expect(stars, findsNWidgets(5));
      for (var i = 0; i < 5; i++) {
        final size = tester.getSize(stars.at(i));
        expect(size.width, greaterThanOrEqualTo(48));
        expect(size.height, greaterThanOrEqualTo(48));
      }
    });

    testWidgets('an existing review is thanked', (tester) async {
      await _pumpHome(
        tester,
        _active(
          _snapshot(
            jobStatus: 'COMPLETED',
            review: const PortalReview(
              id: 'rev-1',
              rating: 4,
              comment: 'Great job',
            ),
          ),
        ),
      );

      expect(find.text('YOUR REVIEW'), findsOneWidget);
      expect(find.text('Thank you for your feedback.'), findsOneWidget);
      expect(find.text('Great job'), findsOneWidget);
    });
  });

  group('loading and errors', () {
    testWidgets('a load failure never shows the server message', (
      tester,
    ) async {
      await _pumpHome(
        tester,
        const PortalFailure('ECONNRESET: upstream timed out (status 503)'),
      );

      expect(find.text(portalLoadFailedTitle), findsOneWidget);
      expect(find.text(portalLoadFailedBody), findsOneWidget);
      expect(find.text('Try again'), findsOneWidget);
      expect(find.textContaining('ECONNRESET'), findsNothing);
      expect(find.textContaining('503'), findsNothing);
      expect(find.text('Retry'), findsNothing);

      final size = tester.getSize(find.widgetWithText(InkWell, 'Try again'));
      expect(size.height, greaterThanOrEqualTo(48));
    });
  });

  group('360dp layout', () {
    testWidgets('a full home screen with long text does not overflow', (
      tester,
    ) async {
      await _pumpHome(
        tester,
        _active(
          _snapshot(
            jobStatus: 'EN_ROUTE',
            companyName: 'Northwest Heating, Cooling & Air Quality Specialists',
            serviceType: 'Annual air conditioner maintenance and inspection',
            address: '1234 Extraordinarily Long Boulevard, Unit 5678',
            handshake: const PortalHandshake(
              code: '483920',
              technicianName: 'Michael R.',
            ),
            quotes: [
              _quote(
                itemDescription:
                    'Replace the run capacitor and inspect the contactor',
              ),
              _quote(status: 'DECLINED'),
            ],
            invoices: [_invoice(status: 'PARTIALLY_PAID', paid: 3000)],
          ),
        ),
        size: const Size(360, 4000),
      );

      expect(tester.takeException(), isNull);
      expect(find.text('Approve quote'), findsOneWidget);

      await tester.pumpWidget(const SizedBox.shrink());
    });

    testWidgets('the error state does not overflow at 360dp', (tester) async {
      await _pumpHome(
        tester,
        const PortalFailure('x'),
        size: const Size(360, 640),
      );

      expect(tester.takeException(), isNull);
      expect(find.text('Try again'), findsOneWidget);
    });
  });
}
