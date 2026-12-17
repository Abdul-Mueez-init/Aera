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

/// Every transport method the workspace screen uses is overridden, so the
/// http client and store are never touched.
class _FakePortalRepository extends PortalRepository {
  _FakePortalRepository()
    : super(
        baseUrl: 'http://test',
        client: http.Client(),
        store: _FakeStore(),
        forceWebTransport: true,
      );

  Map<String, dynamic> quote = _quoteDetail();
  Map<String, dynamic> invoice = _invoiceDetail();
  PortalResult receiptResult = PortalSessionActive(workspace: _receiptDetail());
  PortalResult respondResult = const PortalSessionActive();
  PortalResult questionResult = const PortalSessionActive();
  PortalResult actionResult = const PortalSessionActive();

  String? lastQuoteAction;
  String? lastQuestion;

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
    switch (path) {
      case 'requests':
      case 'jobs':
        return const PortalSessionActive(workspace: {'items': []});
      case 'quotes':
        return PortalSessionActive(
          workspace: {
            'items': [
              {
                'id': 'quote-1',
                'title': 'AC repair quote',
                'status': 'SENT',
                'totalMinor': quote['totalMinor'],
                'currency': 'USD',
              },
            ],
          },
        );
      case 'invoices':
        return PortalSessionActive(
          workspace: {
            'items': [
              {
                'id': 'inv-1',
                'invoiceNumber': invoice['invoiceNumber'],
                'status': invoice['status'],
              },
            ],
          },
        );
      case 'quotes/quote-1':
        return PortalSessionActive(workspace: quote);
      case 'invoices/inv-1':
        return PortalSessionActive(workspace: invoice);
      case 'payments/pay-1/receipt':
        return receiptResult;
    }
    return const PortalFailure('unexpected path');
  }

  @override
  Future<PortalResult> workspaceAction(
    String path, {
    Map<String, dynamic> body = const {},
  }) async => actionResult;

  @override
  Future<PortalResult> respondToQuote(String quoteId, String action) async {
    lastQuoteAction = action;
    return respondResult;
  }

  @override
  Future<PortalResult> askQuoteQuestion(String quoteId, String body) async {
    lastQuestion = body;
    return questionResult;
  }
}

Map<String, dynamic> _quoteDetail({
  String assumptions = '',
  String exclusions = '',
  List<Map<String, dynamic>>? items,
}) => {
  'id': 'quote-1',
  'status': 'SENT',
  'totalMinor': '125050',
  'currency': 'USD',
  'expiresAt': '2027-01-20T12:00:00',
  'assumptions': assumptions,
  'exclusions': exclusions,
  'items':
      items ??
      [
        {
          'description': 'Replace capacitor',
          'quantity': '1.00',
          'totalMinor': '25050',
        },
        {'description': 'Service call', 'quantity': '2.00', 'totalMinor': '100000'},
      ],
};

Map<String, dynamic> _invoiceDetail({
  String status = 'ISSUED',
  String balance = '8000',
  List<Map<String, dynamic>> payments = const [],
  List<Map<String, dynamic>> disputes = const [],
  List<Map<String, dynamic>> sessions = const [],
}) => {
  'id': 'inv-1',
  'invoiceNumber': 'INV-0007',
  'status': status,
  'kind': 'STANDARD',
  'currency': 'USD',
  'totalMinor': '8000',
  'balanceDueMinor': balance,
  'dueAt': '2027-01-05T12:00:00',
  'payments': payments,
  'disputes': disputes,
  'paymentSessions': sessions,
};

Map<String, dynamic> _payment() => {
  'id': 'pay-1',
  'amountMinor': '8000',
  'method': 'CARD',
  'receivedAt': '2027-01-03T12:00:00',
};

Map<String, dynamic> _receiptDetail({
  String company = 'Acme HVAC',
  String reference = 'ref_123',
}) => {
  'currency': 'USD',
  'amountMinor': '8000',
  'method': 'CARD',
  'receivedAt': '2027-01-03T12:00:00',
  'providerPaymentId': reference,
  'invoice': {
    'invoiceNumber': 'INV-0007',
    'company': {'name': company},
  },
};

/// Bounded pumps only — never pumpAndSettle on a screen with a spinner.
Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 6; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

Future<_FakePortalRepository> _pumpWorkspace(
  WidgetTester tester, {
  Size size = const Size(360, 900),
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

Future<void> _openQuoteSheet(WidgetTester tester) async {
  await tester.tap(find.text('Quotes'));
  await _settle(tester);
  await tester.tap(find.text('AC repair quote'));
  await _settle(tester);
}

Future<void> _openInvoiceSheet(WidgetTester tester) async {
  await tester.ensureVisible(find.text('Invoices'));
  await _settle(tester);
  await tester.tap(find.text('Invoices'));
  await _settle(tester);
  await tester.tap(find.text('INV-0007'));
  await _settle(tester);
}

Finder _inSheet(Finder finder) =>
    find.descendant(of: find.byType(BottomSheet), matching: finder);

Finder _inDialog(Finder finder) =>
    find.descendant(of: find.byType(AlertDialog), matching: finder);

Future<void> _scrollSheetTo(WidgetTester tester, Finder target) =>
    tester.scrollUntilVisible(
      target,
      200,
      scrollable: find
          .descendant(of: find.byType(BottomSheet), matching: find.byType(Scrollable))
          .first,
    );

double _buttonHeight(WidgetTester tester, String label) =>
    tester.getSize(find.widgetWithText(InkWell, label)).height;

void main() {
  group('workspace quote sheet', () {
    testWidgets('uses plain labels, dollars and a plain date', (tester) async {
      await _pumpWorkspace(tester);
      await _openQuoteSheet(tester);

      expect(_inSheet(find.text('Your quote')), findsOneWidget);
      expect(_inSheet(find.text("WHAT'S INCLUDED")), findsOneWidget);
      expect(_inSheet(find.text('Replace capacitor')), findsOneWidget);
      expect(_inSheet(find.text('Service call × 2')), findsOneWidget);
      expect(_inSheet(find.text('\$250.50')), findsOneWidget);
      expect(_inSheet(find.text('\$1,000.00')), findsOneWidget);
      expect(_inSheet(find.text('\$1,250.50')), findsOneWidget); // total
      expect(_inSheet(find.textContaining('USD')), findsNothing);
      expect(_inSheet(find.text('Valid until Jan 20, 2027')), findsOneWidget);
      expect(_inSheet(find.textContaining('2027-01-20')), findsNothing);
      expect(_inSheet(find.text('Approve quote')), findsOneWidget);
      expect(_inSheet(find.text('Decline quote')), findsOneWidget);
      expect(_inSheet(find.text('Ask a question')), findsOneWidget);
      expect(_inSheet(find.text('Accept quote')), findsNothing);
    });

    testWidgets('every quote button is at least 48dp tall', (tester) async {
      await _pumpWorkspace(tester);
      await _openQuoteSheet(tester);

      for (final label in ['Approve quote', 'Decline quote', 'Ask a question']) {
        expect(_buttonHeight(tester, label), greaterThanOrEqualTo(48), reason: label);
      }
    });

    testWidgets('long quote fits 360dp without overflow and stays reachable', (
      tester,
    ) async {
      final longText = List.filled(40, 'The existing wiring is sound.').join(' ');
      await _pumpWorkspace(
        tester,
        size: const Size(360, 640),
        configure: (repository) => repository.quote = _quoteDetail(
          assumptions: longText,
          exclusions: longText,
          items: [
            for (var i = 1; i <= 8; i++)
              {
                'description':
                    'Replace the outdoor condenser fan motor and mounting bracket $i',
                'quantity': '1.00',
                'totalMinor': '12345',
              },
          ],
        ),
      );
      await _openQuoteSheet(tester);

      expect(tester.takeException(), isNull);
      await _scrollSheetTo(tester, find.text('Ask a question'));
      expect(tester.takeException(), isNull);
    });

    testWidgets('approving asks first, then confirms in plain words', (
      tester,
    ) async {
      final repository = await _pumpWorkspace(tester);
      await _openQuoteSheet(tester);

      await tester.tap(find.text('Approve quote'));
      await _settle(tester);
      expect(find.text('Approve this quote?'), findsOneWidget);
      expect(find.text('Go back'), findsOneWidget);
      expect(_buttonHeight(tester, 'Go back'), greaterThanOrEqualTo(48));
      expect(
        _buttonHeight(tester, 'Yes, approve quote'),
        greaterThanOrEqualTo(48),
      );

      await tester.tap(find.text('Yes, approve quote'));
      await _settle(tester);

      expect(repository.lastQuoteAction, 'APPROVED');
      expect(find.text(portalQuoteApproved), findsOneWidget);
    });

    testWidgets('a failed answer never shows the server message', (
      tester,
    ) async {
      final repository = await _pumpWorkspace(
        tester,
        configure: (repository) => repository.respondResult =
            const PortalFailure('Quote is not in SENT status'),
      );
      await _openQuoteSheet(tester);

      await tester.tap(find.text('Decline quote'));
      await _settle(tester);
      expect(find.text('Decline this quote?'), findsOneWidget);
      await tester.tap(find.text('Yes, decline quote'));
      await _settle(tester);

      expect(repository.lastQuoteAction, 'DECLINED');
      expect(find.text(portalQuoteSaveFailed), findsOneWidget);
      expect(find.textContaining('SENT status'), findsNothing);
    });

    testWidgets('a failed question never shows the server message', (
      tester,
    ) async {
      final repository = await _pumpWorkspace(
        tester,
        configure: (repository) =>
            repository.questionResult = const PortalFailure('P2002 duplicate key'),
      );
      await _openQuoteSheet(tester);

      await tester.tap(find.text('Ask a question'));
      await _settle(tester);
      await tester.enterText(find.byType(TextField), 'Is labour included?');
      await tester.tap(find.text('Send question'));
      await _settle(tester);

      expect(repository.lastQuestion, 'Is labour included?');
      expect(find.text(portalQuestionSendFailed), findsOneWidget);
      expect(find.textContaining('P2002'), findsNothing);
    });

    testWidgets('a sent question is confirmed plainly', (tester) async {
      await _pumpWorkspace(tester);
      await _openQuoteSheet(tester);

      await tester.tap(find.text('Ask a question'));
      await _settle(tester);
      await tester.enterText(find.byType(TextField), 'Is labour included?');
      await tester.tap(find.text('Send question'));
      await _settle(tester);

      expect(find.text(portalQuestionSent), findsOneWidget);
    });
  });

  group('workspace invoice sheet', () {
    testWidgets('uses plain status, dollars and a plain due date', (
      tester,
    ) async {
      await _pumpWorkspace(tester);
      await _openInvoiceSheet(tester);

      expect(_inSheet(find.text('Invoice #INV-0007')), findsOneWidget);
      // Status chips upper-case their label.
      expect(_inSheet(find.text('PAYMENT DUE')), findsOneWidget);
      expect(_inSheet(find.text('\$80.00')), findsNWidgets(2)); // total + due
      expect(_inSheet(find.text('Amount due')), findsOneWidget);
      expect(_inSheet(find.text('Due by Jan 5, 2027.')), findsOneWidget);
      expect(_inSheet(find.text('Pay \$80.00')), findsOneWidget);
      expect(
        _inSheet(find.text('Report a problem with this invoice')),
        findsOneWidget,
      );
      for (final raw in ['ISSUED', 'USD', '2027-01-05', 'Status:', 'Balance due']) {
        expect(_inSheet(find.textContaining(raw)), findsNothing, reason: raw);
      }
      expect(find.text('Dispute this invoice'), findsNothing);
    });

    testWidgets('pay and report buttons are at least 48dp tall', (
      tester,
    ) async {
      await _pumpWorkspace(tester);
      await _openInvoiceSheet(tester);

      for (final label in ['Pay \$80.00', 'Report a problem with this invoice']) {
        expect(_buttonHeight(tester, label), greaterThanOrEqualTo(48), reason: label);
      }
    });

    testWidgets('a paid invoice shows plain payments and no pay button', (
      tester,
    ) async {
      await _pumpWorkspace(
        tester,
        configure: (repository) => repository.invoice = _invoiceDetail(
          status: 'PAID',
          balance: '0',
          payments: [_payment()],
        ),
      );
      await _openInvoiceSheet(tester);

      expect(_inSheet(find.text('PAID')), findsOneWidget);
      expect(_inSheet(find.text('Paid in full. Thank you!')), findsOneWidget);
      expect(_inSheet(find.text('Payments received')), findsOneWidget);
      expect(_inSheet(find.text('Card · Jan 3, 2027')), findsOneWidget);
      expect(_inSheet(find.text('View receipt')), findsOneWidget);
      expect(_inSheet(find.textContaining('Pay \$')), findsNothing);
      expect(
        _inSheet(find.text('Report a problem with this invoice')),
        findsNothing,
      );
      expect(_inSheet(find.textContaining('CARD')), findsNothing);
    });

    for (final (status, sentence) in [
      ('OPEN', portalInvoicePaymentPending),
      ('EXPIRED', portalInvoiceCheckoutExpired),
      ('FAILED', portalInvoicePaymentFailed),
    ]) {
      testWidgets('a $status checkout shows a plain sentence', (tester) async {
        await _pumpWorkspace(
          tester,
          configure: (repository) => repository.invoice = _invoiceDetail(
            sessions: [
              {'status': status},
            ],
          ),
        );
        await _openInvoiceSheet(tester);

        expect(_inSheet(find.text(sentence)), findsOneWidget);
        expect(_inSheet(find.text(status)), findsNothing);
      });
    }

    testWidgets('reported problems use plain words, not raw codes', (
      tester,
    ) async {
      await _pumpWorkspace(
        tester,
        configure: (repository) => repository.invoice = _invoiceDetail(
          disputes: [
            {'reason': 'INCORRECT_AMOUNT', 'status': 'UNDER_REVIEW'},
            {
              'reason': 'DUPLICATE_CHARGE',
              'status': 'RESOLVED',
              'resolution': 'REFUNDED',
            },
          ],
        ),
      );
      await _openInvoiceSheet(tester);

      expect(_inSheet(find.text('Problems you reported')), findsOneWidget);
      expect(_inSheet(find.text('The amount is wrong')), findsOneWidget);
      expect(_inSheet(find.text('Being reviewed')), findsOneWidget);
      expect(_inSheet(find.text('I was charged twice')), findsOneWidget);
      expect(_inSheet(find.text('Resolved. You were refunded')), findsOneWidget);
      for (final raw in ['INCORRECT_AMOUNT', 'UNDER_REVIEW', 'REFUNDED', 'RESOLVED']) {
        expect(_inSheet(find.textContaining(raw)), findsNothing, reason: raw);
      }
      // An open report hides the report button.
      expect(
        _inSheet(find.text('Report a problem with this invoice')),
        findsNothing,
      );
    });

    testWidgets('a failed payment never shows the server message', (
      tester,
    ) async {
      await _pumpWorkspace(
        tester,
        configure: (repository) => repository.actionResult =
            const PortalFailure('stripe_error: card_declined_xyz'),
      );
      await _openInvoiceSheet(tester);

      await tester.tap(find.text('Pay \$80.00'));
      await _settle(tester);

      expect(_inSheet(find.text(portalCheckoutFailed)), findsOneWidget);
      expect(find.textContaining('stripe_error'), findsNothing);
    });

    testWidgets('reporting a problem uses plain words and fixed failures', (
      tester,
    ) async {
      await _pumpWorkspace(
        tester,
        configure: (repository) => repository.actionResult =
            const PortalFailure('prisma error P2002'),
      );
      await _openInvoiceSheet(tester);

      await tester.tap(find.text('Report a problem with this invoice'));
      await _settle(tester);

      expect(find.text('Report a problem'), findsOneWidget);
      expect(find.text('What is the problem?'), findsOneWidget);
      expect(find.text('The amount is wrong'), findsWidgets);
      expect(_buttonHeight(tester, 'Cancel'), greaterThanOrEqualTo(48));
      expect(_buttonHeight(tester, 'Send report'), greaterThanOrEqualTo(48));
      expect(find.textContaining('INCORRECT_AMOUNT'), findsNothing);

      await tester.enterText(find.byType(TextField), 'I was billed twice.');
      await tester.tap(find.text('Send report'));
      await _settle(tester);

      expect(_inSheet(find.text(portalDisputeSendFailed)), findsOneWidget);
      expect(find.textContaining('P2002'), findsNothing);
    });

    testWidgets('a busy invoice fits 360dp without overflow', (tester) async {
      await _pumpWorkspace(
        tester,
        size: const Size(360, 640),
        configure: (repository) => repository.invoice = _invoiceDetail(
          payments: [for (var i = 0; i < 6; i++) _payment()],
          disputes: [
            for (final reason in [
              'GOODS_NOT_RECEIVED',
              'SERVICE_NOT_RENDERED',
              'OTHER',
            ])
              {
                'reason': reason,
                'status': 'RESOLVED',
                'resolution': 'ADJUSTED',
              },
          ],
        ),
      );
      await _openInvoiceSheet(tester);

      expect(tester.takeException(), isNull);
      await _scrollSheetTo(
        tester,
        find.text('Report a problem with this invoice'),
      );
      expect(tester.takeException(), isNull);
    });
  });

  group('workspace receipt', () {
    Future<void> openReceipt(WidgetTester tester) async {
      await _openInvoiceSheet(tester);
      await tester.tap(find.text('View receipt'));
      await _settle(tester);
    }

    void withPayment(_FakePortalRepository repository) =>
        repository.invoice = _invoiceDetail(
          status: 'PAID',
          balance: '0',
          payments: [_payment()],
        );

    testWidgets('uses plain wording, dollars and a plain date', (tester) async {
      await _pumpWorkspace(tester, configure: withPayment);
      await openReceipt(tester);

      expect(_inDialog(find.text('Receipt for invoice #INV-0007')), findsOneWidget);
      expect(_inDialog(find.text('Acme HVAC')), findsOneWidget);
      expect(_inDialog(find.text('Amount paid: \$80.00')), findsOneWidget);
      expect(_inDialog(find.text('Paid by: Card')), findsOneWidget);
      expect(_inDialog(find.text('Paid on Jan 3, 2027')), findsOneWidget);
      expect(_inDialog(find.text('Payment reference: ref_123')), findsOneWidget);
      for (final raw in ['USD', 'CARD', '2027-01-03', 'Method:', 'Ref:']) {
        expect(_inDialog(find.textContaining(raw)), findsNothing, reason: raw);
      }
    });

    testWidgets('a receipt that cannot load shows a fixed sentence', (
      tester,
    ) async {
      await _pumpWorkspace(
        tester,
        configure: (repository) {
          withPayment(repository);
          repository.receiptResult = const PortalFailure('db connection lost');
        },
      );
      await openReceipt(tester);

      expect(find.text(portalReceiptLoadFailed), findsOneWidget);
      expect(find.textContaining('db connection'), findsNothing);
      expect(find.byType(AlertDialog), findsNothing);
    });

    testWidgets('a long receipt fits 360dp and Close is at least 48dp', (
      tester,
    ) async {
      await _pumpWorkspace(
        tester,
        size: const Size(360, 640),
        configure: (repository) {
          withPayment(repository);
          repository.receiptResult = PortalSessionActive(
            workspace: _receiptDetail(
              company: 'Northern Lights Heating, Cooling and Refrigeration Services',
              reference: 'ref_${'0123456789' * 8}',
            ),
          );
        },
      );
      await openReceipt(tester);

      expect(tester.takeException(), isNull);
      expect(_buttonHeight(tester, 'Close'), greaterThanOrEqualTo(48));
    });
  });
}
