import 'dart:convert';

import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/network/api_response.dart';
import 'package:aera/core/router/route_guard.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/customers/data/customers_repository.dart';
import 'package:aera/features/more/more_screen.dart';
import 'package:aera/features/pricebook/data/pricebook_repository.dart';
import 'package:aera/features/pricebook/pricebook_screen.dart';
import 'package:aera/features/quotes/create_quote_screen.dart';
import 'package:aera/features/quotes/data/quotes_repository.dart';
import 'package:aera/features/settings/data/company_repository.dart';
import 'package:aera/features/settings/providers/company_provider.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

ApiClient _offlineClient() => ApiClient(baseUrl: 'http://test.local');

const _refused = ApiException(statusCode: 500, code: 'X', message: 'refused');

/// Two seeded starter items, as the server would send them.
const _seeded = [
  PricebookItem(
    id: 'p1',
    name: 'Diagnostic visit',
    category: 'Service calls',
    unitPriceMinor: 8900,
    currency: 'USD',
  ),
  PricebookItem(
    id: 'p2',
    name: 'Capacitor replacement',
    category: 'Repairs',
    unitPriceMinor: 22599,
    currency: 'USD',
  ),
];

class _FakePricebook extends PricebookRepository {
  _FakePricebook(this.items) : super(_offlineClient());

  final List<PricebookItem> items;

  @override
  Future<List<PricebookItem>> listItems() async => items;
}

class _FakeCustomers extends CustomersRepository {
  _FakeCustomers() : super(_offlineClient());

  @override
  Future<PaginatedCustomers> listCustomers({
    int page = 1,
    int pageSize = 20,
    String? search,
  }) async => throw _refused;

  @override
  Future<PaginatedCustomerJobs> getCustomerJobs(
    String customerId, {
    int page = 1,
    int pageSize = 20,
  }) async => throw _refused;
}

/// Records what would be sent, then fails so no navigation is needed.
class _FakeQuotes extends QuotesRepository {
  _FakeQuotes() : super(_offlineClient());

  CreateQuoteInput? sent;

  @override
  Future<Quote> createQuote(CreateQuoteInput input) async {
    sent = input;
    throw _refused;
  }
}

Future<void> _pump(
  WidgetTester tester,
  Widget home, {
  required String role,
  List<PricebookItem> items = _seeded,
  String companyCurrency = 'USD',
  QuotesRepository? quotes,
}) async {
  tester.view.physicalSize = const Size(800, 2400);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        currentRoleProvider.overrideWithValue(role),
        currentUserProvider.overrideWithValue(null),
        currentCompanyProvider.overrideWithValue(null),
        pricebookRepositoryProvider.overrideWithValue(_FakePricebook(items)),
        customersRepositoryProvider.overrideWithValue(_FakeCustomers()),
        if (quotes != null) quotesRepositoryProvider.overrideWithValue(quotes),
        companyDetailsProvider.overrideWith(
          (ref) async => Company(
            id: 'c',
            name: 'Cool Air',
            slug: 'cool-air',
            timezone: 'UTC',
            defaultCurrency: companyCurrency,
          ),
        ),
      ],
      child: MaterialApp(home: home),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  group('price parsing', () {
    const valid = {
      '0': 0,
      '0.00': 0,
      '0.01': 1,
      '.5': 50,
      '12.': 1200,
      '19.99': 1999,
      ' 225.5 ': 22550,
      '1,250.00': 125000,
      '1000000': 100000000,
    };
    valid.forEach((text, minor) {
      test('"$text" is $minor cents', () {
        expect(parsePriceToMinor(text), minor);
      });
    });

    for (final text in [
      '',
      '.',
      'abc',
      '-1',
      '+1',
      r'$5',
      '1.234',
      '12,50',
      '0,500',
      '1e3',
      '1000000.01',
      '99999999999999999999',
    ]) {
      test('"$text" is rejected', () {
        expect(parsePriceToMinor(text), isNull);
      });
    }

    test('formats cents without rounding', () {
      expect(formatMinorAmount(5), '0.05');
      expect(formatPrice(22599, 'USD'), 'USD 225.99');
    });
  });

  group('wire format', () {
    Map<String, dynamic> item(String id, Object price) => {
      'id': id,
      'name': id,
      'unitPriceMinor': price,
      'currency': 'USD',
    };

    test('reads every page and sends the price as a digit string', () async {
      Object? posted;
      final repo = PricebookRepository(
        ApiClient(
          baseUrl: 'http://test.local',
          client: MockClient((request) async {
            if (request.method == 'POST') {
              posted = jsonDecode(request.body);
              return http.Response(jsonEncode({'data': {}}), 201);
            }
            final page = request.url.queryParameters['page']!;
            return http.Response(
              jsonEncode({
                'data': {
                  'items': [item('item$page', '${page}00')],
                  'meta': {'pageCount': 2},
                },
              }),
              200,
            );
          }),
        ),
      );

      final items = await repo.listItems();
      expect(items.map((i) => i.unitPriceMinor), [100, 200]);

      await repo.createItem(name: 'Filter', unitPriceMinor: 4500);
      expect(posted, {'name': 'Filter', 'unitPriceMinor': '4500'});
    });

    test('refuses a price that is not a digit string', () {
      for (final bad in <Object>['12.5', '-1', '', 1200]) {
        expect(
          () => PricebookItem.fromJson(item('a', bad)),
          throwsFormatException,
        );
      }
    });
  });

  group('pricebook screen', () {
    testWidgets('owner sees items and edit controls', (tester) async {
      await _pump(tester, const PricebookScreen(), role: 'OWNER');

      expect(find.text('Diagnostic visit'), findsOneWidget);
      expect(find.text('USD 89.00'), findsOneWidget);
      expect(find.text('USD 225.99'), findsOneWidget);
      expect(find.text('Add item'), findsOneWidget);
      expect(find.byIcon(Icons.edit_outlined), findsNWidgets(2));

      await tester.tap(find.text('Diagnostic visit'));
      await tester.pumpAndSettle();
      expect(find.text('Turn off item'), findsOneWidget);
    });

    testWidgets('dispatcher sees items with no edit controls', (tester) async {
      await _pump(tester, const PricebookScreen(), role: 'DISPATCHER');

      expect(find.text('USD 89.00'), findsOneWidget);
      expect(find.text('Only the owner can change prices.'), findsOneWidget);
      expect(find.text('Add item'), findsNothing);
      expect(find.byIcon(Icons.edit_outlined), findsNothing);

      await tester.tap(find.text('Diagnostic visit'));
      await tester.pumpAndSettle();
      expect(find.text('Edit item'), findsNothing);
    });

    testWidgets('non-USD owner gets an honest empty state', (tester) async {
      await _pump(
        tester,
        const PricebookScreen(),
        role: 'OWNER',
        items: const [],
        companyCurrency: 'PKR',
      );

      expect(find.textContaining('Your company uses PKR'), findsOneWidget);
      expect(find.text('Add item'), findsOneWidget);
    });
  });

  group('technician', () {
    testWidgets('has no Pricebook entry on More', (tester) async {
      await _pump(tester, const MoreScreen(), role: 'TECHNICIAN');
      expect(find.text('Pricebook'), findsNothing);
    });

    testWidgets('owner and dispatcher do', (tester) async {
      for (final role in ['OWNER', 'DISPATCHER']) {
        await _pump(tester, const MoreScreen(), role: role);
        expect(find.text('Pricebook'), findsOneWidget);
      }
    });

    test('is sent home from /pricebook', () {
      expect(
        resolveRedirect(
          gate: AuthGate.signedIn,
          role: 'TECHNICIAN',
          path: '/pricebook',
        ),
        kTechnicianHomePath,
      );
    });
  });

  group('quote picker', () {
    testWidgets('adds a line with the exact price', (tester) async {
      final quotes = _FakeQuotes();
      await _pump(
        tester,
        const CreateQuoteScreen(initialCustomerId: 'c1'),
        role: 'DISPATCHER',
        quotes: quotes,
      );

      await tester.tap(find.text('Add from pricebook'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Capacitor replacement'));
      await tester.pumpAndSettle();

      expect(find.text('225.99'), findsOneWidget);
      // The untouched first line was filled, not left blank.
      expect(find.text('Line Items (1)'), findsOneWidget);

      await tester.tap(find.text('Save Draft Quote'));
      await tester.pumpAndSettle();

      final line = quotes.sent!.items.single;
      expect(line.description, 'Capacitor replacement');
      expect(line.unitPriceMinor, 22599);
      expect(line.quantity, 1);
    });

    testWidgets('will not copy a price into another currency', (tester) async {
      await _pump(
        tester,
        const CreateQuoteScreen(),
        role: 'OWNER',
        items: const [
          PricebookItem(
            id: 'p',
            name: 'Visit',
            unitPriceMinor: 500000,
            currency: 'PKR',
          ),
        ],
      );

      await tester.tap(find.text('Add from pricebook'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Visit'));
      await tester.pumpAndSettle();

      expect(find.textContaining('Your pricebook is in PKR'), findsOneWidget);
      expect(find.text('5000.00'), findsNothing);
    });
  });
}
