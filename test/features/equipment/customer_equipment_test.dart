import 'dart:async';
import 'dart:convert';

import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/widgets/aera_text_field.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/customers/data/customers_repository.dart';
import 'package:aera/features/equipment/data/equipment_repository.dart';
import 'package:aera/features/equipment/widgets/customer_equipment_section.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

final _today = DateTime(2026, 12, 10);

const _home = ServiceAddress(
  id: 'addr-1',
  label: 'Home',
  line1: '1 Main St',
  city: 'Austin',
  countryCode: 'US',
);

Equipment _unit({
  String id = 'eq-1',
  String make = 'Carrier',
  String? installDate,
  String? addressId = 'addr-1',
  String? label = 'Home',
}) => Equipment(
  id: id,
  type: 'AC unit',
  make: make,
  model: 'X1',
  serialNumber: 'SN-$id',
  installDate: installDate,
  serviceAddressId: addressId,
  serviceAddressLabel: label,
);

class _FakeEquipmentRepository extends EquipmentRepository {
  _FakeEquipmentRepository({this.units = const [], this.error})
    : super(ApiClient(baseUrl: 'http://test.local'));

  final List<Equipment> units;
  final Object? error;

  @override
  Future<CustomerEquipment> listForCustomer(String customerId) async {
    if (error != null) throw error!;
    return CustomerEquipment(units: units, total: units.length);
  }
}

const _rental = ServiceAddress(
  id: 'addr-2',
  label: 'Rental',
  line1: '2 Oak Ave',
  city: 'Austin',
  countryCode: 'US',
);

Future<void> _pumpSection(
  WidgetTester tester,
  EquipmentRepository repo, {
  String role = 'OWNER',
  List<ServiceAddress> addresses = const [_home],
}) async {
  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        equipmentRepositoryProvider.overrideWithValue(repo),
        currentRoleProvider.overrideWithValue(role),
      ],
      child: MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(
            child: CustomerEquipmentSection(
              customerId: 'cust-1',
              addresses: addresses,
              today: _today,
            ),
          ),
        ),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  group('age wording', () {
    String describe(String? date) =>
        _unit(installDate: date).ageDescription(_today);

    test('counts completed years, turning over on the anniversary', () {
      expect(describe('2019-06-15'), 'Installed 2019 · 7 years old');
      expect(describe('2019-12-10'), 'Installed 2019 · 7 years old');
      expect(describe('2019-12-11'), 'Installed 2019 · 6 years old');
    });

    test('handles under one year and exactly one year', () {
      expect(describe('2026-01-01'), 'Installed 2026 · less than 1 year old');
      expect(describe('2025-12-10'), 'Installed 2025 · 1 year old');
    });

    test('never invents an age', () {
      expect(describe(null), 'Install date unknown');
      expect(describe('n/a'), 'Install date unknown');
      expect(describe('2027-03-01'), 'Installed 2027');
    });
  });

  group('replacement marker threshold', () {
    bool flagged(String? date) =>
        _unit(installDate: date).isReplacementCandidate(_today);

    test('starts on the 15th anniversary', () {
      expect(replacementCandidateAgeYears, 15);
      expect(flagged('2011-12-11'), isFalse);
      expect(flagged('2011-12-10'), isTrue);
      expect(flagged('1999-01-01'), isTrue);
      expect(flagged(null), isFalse);
    });
  });

  test(
    'listForCustomer filters by customer and reads items and total',
    () async {
      late http.Request captured;
      final mock = MockClient((request) async {
        captured = request;
        return http.Response(
          jsonEncode({
            'data': {
              'items': [
                {
                  'id': 'eq-1',
                  'serviceAddressId': 'addr-1',
                  'serviceAddressLabel': 'Home',
                  'type': 'AC unit',
                  'make': 'Carrier',
                  'model': 'X1',
                },
              ],
              'meta': {
                'page': 1,
                'pageSize': 100,
                'total': 101,
                'pageCount': 2,
              },
            },
          }),
          200,
          headers: {'content-type': 'application/json'},
        );
      });
      final repo = EquipmentRepository(
        ApiClient(baseUrl: 'http://test.local', client: mock),
      );

      final result = await repo.listForCustomer('cust-1');

      expect(captured.url.path, '/api/v1/equipment');
      expect(captured.url.queryParameters, {
        'customerId': 'cust-1',
        'pageSize': '100',
      });
      expect(result.total, 101);
      expect(result.units.single.serviceAddressLabel, 'Home');
      expect(result.units.single.serviceAddressId, 'addr-1');
    },
  );

  group('CustomerEquipmentSection', () {
    testWidgets('lists units under their address with age and marker', (
      tester,
    ) async {
      await _pumpSection(
        tester,
        _FakeEquipmentRepository(
          units: [
            _unit(installDate: '2019-06-14'),
            _unit(id: 'eq-2', make: 'Trane', installDate: '2008-01-01'),
          ],
        ),
      );

      expect(find.text('Equipment (2)'), findsOneWidget);
      expect(find.text('1 Main St, Austin'), findsOneWidget);
      expect(find.text('Carrier X1'), findsOneWidget);
      expect(find.text('AC unit · Home'), findsNWidgets(2));
      expect(find.text('Installed 2019 · 7 years old'), findsOneWidget);
      expect(find.text('Installed 2008 · 18 years old'), findsOneWidget);
      expect(find.text('Serial: SN-eq-1'), findsOneWidget);
      // AeraStatusChip upper-cases its label; only the old unit gets one.
      expect(find.text('REPLACEMENT CANDIDATE'), findsOneWidget);
    });

    testWidgets('still shows a unit whose address is not on the record', (
      tester,
    ) async {
      await _pumpSection(
        tester,
        _FakeEquipmentRepository(
          units: [_unit(addressId: 'addr-new', label: 'Cabin')],
        ),
      );

      expect(find.text('Other address'), findsOneWidget);
      expect(find.text('AC unit · Cabin'), findsOneWidget);
    });

    testWidgets('shows an empty state', (tester) async {
      await _pumpSection(tester, _FakeEquipmentRepository());

      expect(find.textContaining('No units on file'), findsOneWidget);
    });

    testWidgets('offers a retry when loading fails', (tester) async {
      await _pumpSection(
        tester,
        _FakeEquipmentRepository(error: TimeoutException('slow')),
      );

      expect(find.textContaining('Could not load equipment'), findsOneWidget);
      expect(find.text('Try again'), findsOneWidget);
    });
  });

  group('Add unit', () {
    void useTallView(WidgetTester tester) {
      tester.view.physicalSize = const Size(800, 2400);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
    }

    Finder field(String label) => find.descendant(
      of: find.widgetWithText(AeraTextField, label),
      matching: find.byType(TextFormField),
    );

    http.Response reply(Object data, int status) => http.Response(
      jsonEncode(data),
      status,
      headers: {'content-type': 'application/json'},
    );

    /// A tiny server: POSTs are recorded, and a successful one shows up in
    /// the next list.
    EquipmentRepository serverRepo(
      List<Map<String, dynamic>> posted, {
      String? rejectWith,
    }) {
      final units = <Map<String, dynamic>>[];
      final mock = MockClient((request) async {
        if (request.method == 'GET') {
          return reply({
            'data': {
              'items': units,
              'meta': {'total': units.length},
            },
          }, 200);
        }
        final body = jsonDecode(request.body) as Map<String, dynamic>;
        posted.add(body);
        if (rejectWith != null) {
          return reply({
            'error': {
              'code': 'EQUIPMENT_ADDRESS_CUSTOMER_MISMATCH',
              'message': rejectWith,
            },
          }, 422);
        }
        final unit = {...body, 'id': 'new-1', 'serviceAddressLabel': 'Rental'};
        units.add(unit);
        return reply({'data': unit}, 201);
      });
      return EquipmentRepository(
        ApiClient(baseUrl: 'http://test.local', client: mock),
      );
    }

    Future<void> fillRequired(WidgetTester tester) async {
      await tester.tap(find.text('Furnace')); // quick type chip
      await tester.pump();
      await tester.enterText(field('Make (required)'), 'Trane');
      await tester.enterText(field('Model (required)'), 'S9V2');
    }

    testWidgets('is offered to owners and dispatchers, not technicians', (
      tester,
    ) async {
      for (final (role, matcher) in [
        ('OWNER', findsOneWidget),
        ('DISPATCHER', findsOneWidget),
        ('TECHNICIAN', findsNothing),
      ]) {
        await tester.pumpWidget(const SizedBox()); // fresh ProviderScope
        await _pumpSection(tester, _FakeEquipmentRepository(), role: role);
        expect(find.text('Add unit'), matcher, reason: role);
      }
    });

    testWidgets('sends the chosen address and shows the new unit', (
      tester,
    ) async {
      useTallView(tester);
      final posted = <Map<String, dynamic>>[];
      await _pumpSection(
        tester,
        serverRepo(posted),
        addresses: const [_home, _rental],
      );
      await tester.tap(find.text('Add unit'));
      await tester.pumpAndSettle();
      await fillRequired(tester);

      // Two addresses, so nothing is preselected.
      await tester.tap(find.text('Save unit'));
      await tester.pumpAndSettle();
      expect(find.text('Choose a service address.'), findsOneWidget);
      expect(posted, isEmpty);

      await tester.tap(find.text('Choose an address'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Rental · 2 Oak Ave, Austin').last);
      await tester.pumpAndSettle();
      await tester.tap(find.text('Save unit'));
      await tester.pumpAndSettle();

      // Exact body: blank optionals and the photo key are never sent.
      expect(posted.single, {
        'customerId': 'cust-1',
        'serviceAddressId': 'addr-2',
        'type': 'Furnace',
        'make': 'Trane',
        'model': 'S9V2',
      });
      expect(find.text('Save unit'), findsNothing);
      expect(find.text('Equipment (1)'), findsOneWidget);
      expect(find.text('Trane S9V2'), findsOneWidget);
    });

    testWidgets('a 422 shows the server message and keeps the input', (
      tester,
    ) async {
      useTallView(tester);
      final posted = <Map<String, dynamic>>[];
      const message = 'Service address does not belong to this customer';
      await _pumpSection(tester, serverRepo(posted, rejectWith: message));
      await tester.tap(find.text('Add unit'));
      await tester.pumpAndSettle();
      await fillRequired(tester);
      await tester.enterText(field('Notes (optional)'), 'Attic');

      await tester.tap(find.text('Save unit'));
      await tester.pumpAndSettle();

      // The only address was preselected.
      expect(posted.single['serviceAddressId'], 'addr-1');
      expect(posted.single['notes'], 'Attic');
      expect(find.text(message), findsOneWidget);
      expect(find.text('Trane'), findsOneWidget);
      expect(find.text('Attic'), findsOneWidget);
    });
  });
}
