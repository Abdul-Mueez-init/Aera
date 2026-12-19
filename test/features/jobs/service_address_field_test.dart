import 'package:aera/core/network/api_response.dart';
import 'package:aera/features/customers/data/customers_repository.dart';
import 'package:aera/features/jobs/widgets/service_address_field.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:google_fonts/google_fonts.dart';

/// In-memory stand-in for the customers API. Only the two calls the address
/// flow makes are implemented; anything else would throw (Fake).
class _FakeCustomersRepository extends Fake implements CustomersRepository {
  _FakeCustomersRepository({this.status = 'ACTIVE', this.addError});

  final String status;
  final Object? addError;
  final List<ServiceAddress> addresses = [];
  final List<CreateAddressInput> added = [];
  int getCalls = 0;
  bool failNextGet = false;

  @override
  Future<Customer> getCustomer(String customerId) async {
    getCalls++;
    if (failNextGet) {
      failNextGet = false;
      throw const ApiException(
        statusCode: 500,
        code: 'INTERNAL',
        message: 'Could not load that customer',
      );
    }
    return Customer(
      id: customerId,
      firstName: 'Ana',
      lastName: 'Reyes',
      status: status,
      serviceAddresses: List.of(addresses),
    );
  }

  @override
  Future<ServiceAddress> addServiceAddress(
    String customerId,
    CreateAddressInput input,
  ) async {
    if (addError != null) throw addError!;
    added.add(input);
    final address = ServiceAddress(
      id: 'addr-1',
      label: input.label,
      line1: input.line1,
      city: input.city,
      countryCode: input.countryCode,
    );
    addresses.add(address);
    return address;
  }
}

/// Holds the selected address like the Create Job screen does.
class _Host extends StatefulWidget {
  const _Host({required this.changes});
  final List<String?> changes;

  @override
  State<_Host> createState() => _HostState();
}

class _HostState extends State<_Host> {
  String? _selected;

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: SingleChildScrollView(
        padding: const EdgeInsets.all(16),
        child: ServiceAddressField(
          customerId: 'cust-1',
          selectedAddressId: _selected,
          onChanged: (value) {
            widget.changes.add(value);
            setState(() => _selected = value);
          },
        ),
      ),
    );
  }
}

/// Bounded pumps only: the loading spinner never settles.
Future<void> _pumpFrames(WidgetTester tester, [int frames = 6]) async {
  for (var i = 0; i < frames; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

Future<void> _pumpField(
  WidgetTester tester,
  _FakeCustomersRepository repo,
  List<String?> changes, {
  double textScale = 1.0,
  Size size = const Size(800, 1200),
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  await tester.pumpWidget(
    ProviderScope(
      overrides: [customersRepositoryProvider.overrideWithValue(repo)],
      child: MaterialApp(
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(
            context,
          ).copyWith(textScaler: TextScaler.linear(textScale)),
          child: child!,
        ),
        home: _Host(changes: changes),
      ),
    ),
  );
  await _pumpFrames(tester);
}

Future<void> _openDialog(WidgetTester tester) async {
  await tester.tap(find.text('Add an address'));
  await _pumpFrames(tester, 4);
}

void main() {
  setUpAll(() {
    GoogleFonts.config.allowRuntimeFetching = false;
  });

  testWidgets('customer with no address sees an Add an address step, '
      'not the old dead-end sentence', (tester) async {
    final repo = _FakeCustomersRepository();
    await _pumpField(tester, repo, []);

    expect(find.text('Add an address'), findsOneWidget);
    expect(find.textContaining('no address yet'), findsOneWidget);
    expect(find.textContaining('no address on file yet'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('saving an address refreshes the customer and selects it', (
    tester,
  ) async {
    final repo = _FakeCustomersRepository();
    final changes = <String?>[];
    await _pumpField(tester, repo, changes);
    expect(repo.getCalls, 1);

    await _openDialog(tester);
    final fields = find.byType(TextField);
    await tester.enterText(fields.at(0), '  12 Oak St ');
    await tester.enterText(fields.at(1), ' Austin ');
    await tester.tap(find.text('Save address'));
    await _pumpFrames(tester);

    expect(repo.added, hasLength(1));
    expect(repo.added.single.line1, '12 Oak St');
    expect(repo.added.single.city, 'Austin');
    expect(repo.added.single.label, 'Home');
    expect(repo.added.single.countryCode, 'US');

    // customerDetailProvider was refreshed (second fetch) ...
    expect(repo.getCalls, 2);
    // ... the new address was handed back so job creation continues ...
    expect(changes, ['addr-1']);
    // ... and the dropdown now shows it as the chosen address.
    expect(find.text('Home · 12 Oak St, Austin'), findsOneWidget);
    expect(find.text('Address added'), findsOneWidget);
    expect(find.text('Save address'), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('street and city are required: nothing is sent, dialog stays', (
    tester,
  ) async {
    final repo = _FakeCustomersRepository();
    final changes = <String?>[];
    await _pumpField(tester, repo, changes);

    await _openDialog(tester);
    await tester.tap(find.text('Save address'));
    await _pumpFrames(tester, 2);

    expect(
      find.text('Please enter the street address and the city.'),
      findsOneWidget,
    );
    expect(repo.added, isEmpty);
    expect(changes, isEmpty);
    expect(find.text('Save address'), findsOneWidget);
  });

  testWidgets('country must be 2 letters', (tester) async {
    final repo = _FakeCustomersRepository();
    await _pumpField(tester, repo, []);

    await _openDialog(tester);
    final fields = find.byType(TextField);
    await tester.enterText(fields.at(0), '12 Oak St');
    await tester.enterText(fields.at(1), 'Austin');
    await tester.enterText(fields.at(3), 'USA');
    await tester.tap(find.text('Save address'));
    await _pumpFrames(tester, 2);

    expect(find.text('Country should be 2 letters, like US.'), findsOneWidget);
    expect(repo.added, isEmpty);
  });

  testWidgets('a server error keeps the dialog open and shows its message', (
    tester,
  ) async {
    final repo = _FakeCustomersRepository(
      addError: const ApiException(
        statusCode: 422,
        code: 'VALIDATION_FAILED',
        message: 'That street address is too long',
      ),
    );
    final changes = <String?>[];
    await _pumpField(tester, repo, changes);

    await _openDialog(tester);
    final fields = find.byType(TextField);
    await tester.enterText(fields.at(0), '12 Oak St');
    await tester.enterText(fields.at(1), 'Austin');
    await tester.tap(find.text('Save address'));
    await _pumpFrames(tester, 3);

    expect(find.text('That street address is too long'), findsOneWidget);
    expect(find.text('Save address'), findsOneWidget);
    expect(changes, isEmpty);
    expect(repo.getCalls, 1, reason: 'no refresh when nothing was saved');
  });

  testWidgets('Cancel closes the dialog without changing anything', (
    tester,
  ) async {
    final repo = _FakeCustomersRepository();
    final changes = <String?>[];
    await _pumpField(tester, repo, changes);

    await _openDialog(tester);
    await tester.tap(find.text('Cancel'));
    await _pumpFrames(tester, 4);

    expect(find.text('Save address'), findsNothing);
    expect(repo.added, isEmpty);
    expect(changes, isEmpty);
  });

  testWidgets('archived customer gets a plain explanation, no add button', (
    tester,
  ) async {
    final repo = _FakeCustomersRepository(status: 'ARCHIVED');
    await _pumpField(tester, repo, []);

    expect(find.text('Add an address'), findsNothing);
    expect(find.textContaining('is archived'), findsOneWidget);
  });

  testWidgets('a failed customer load can be retried', (tester) async {
    final repo = _FakeCustomersRepository()..failNextGet = true;
    await _pumpField(tester, repo, []);

    expect(find.text('Could not load that customer'), findsOneWidget);
    await tester.tap(find.text('Try again'));
    await _pumpFrames(tester);

    expect(find.text('Add an address'), findsOneWidget);
    expect(repo.getCalls, 2);
  });

  testWidgets('360dp wide at 2x text: empty state and dialog do not overflow', (
    tester,
  ) async {
    final repo = _FakeCustomersRepository();
    await _pumpField(
      tester,
      repo,
      [],
      textScale: 2.0,
      size: const Size(360, 740),
    );
    expect(tester.takeException(), isNull);

    await _openDialog(tester);
    expect(tester.takeException(), isNull);

    // Show the error line too: it is the longest text in the dialog.
    await tester.ensureVisible(find.text('Save address'));
    await tester.tap(find.text('Save address'));
    await _pumpFrames(tester, 2);
    expect(
      find.text('Please enter the street address and the city.'),
      findsOneWidget,
    );
    expect(tester.takeException(), isNull);
  });
}
