import 'dart:convert';
import 'dart:typed_data';

import 'package:aera/features/auth/data/auth_repository.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/customers/create_customer_screen.dart';
import 'package:aera/features/customers/customer_import_screen.dart';
import 'package:aera/features/customers/data/customer_import_repository.dart';
import 'package:aera/features/customers/data/customers_repository.dart';
import 'package:aera/features/customers/providers/customer_import_provider.dart';
import 'package:aera/features/dashboard/providers/get_started_provider.dart';
import 'package:aera/features/dashboard/widgets/get_started_checklist.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';

class _FakeCustomers extends Fake implements CustomersRepository {
  int total = 0;

  @override
  Future<PaginatedCustomers> listCustomers({
    int page = 1,
    int pageSize = 20,
    String? search,
  }) async => PaginatedCustomers(
    items: const [],
    meta: PageMeta(
      page: page,
      pageSize: pageSize,
      total: total,
      pageCount: total,
    ),
  );

  @override
  Future<Customer> createCustomer(CreateCustomerInput input) async {
    total++;
    return Customer(
      id: 'c$total',
      firstName: input.firstName,
      lastName: input.lastName,
      status: 'ACTIVE',
    );
  }
}

class _FakeImport extends Fake implements CustomerImportRepository {
  _FakeImport(this.customers);

  final _FakeCustomers customers;

  ImportReport _report({int ok = 0, int created = 0}) => ImportReport(
    summary: ImportSummary(
      total: 1,
      ok: ok,
      created: created,
      duplicate: 0,
      error: 0,
    ),
    ignoredColumns: const [],
    rows: const [],
  );

  @override
  Future<ImportReport> preview(String csv) async => _report(ok: 1);

  @override
  Future<ImportReport> commit(String csv) async {
    customers.total++;
    return _report(created: 1);
  }
}

/// Bounded pumps only: lets fake futures resolve and transitions finish.
Future<void> _flush(WidgetTester tester) async {
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 100));
  await tester.pump(const Duration(milliseconds: 400));
}

/// The app's shape: a tab shell that keeps Home alive while the user works on
/// the Customers tab.
Future<GoRouter> _pump(WidgetTester tester) async {
  tester.view.physicalSize = const Size(400, 700);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);

  final customers = _FakeCustomers();
  final router = GoRouter(
    initialLocation: '/home',
    routes: [
      StatefulShellRoute.indexedStack(
        builder: (context, state, shell) => shell,
        branches: [
          StatefulShellBranch(
            routes: [
              GoRoute(
                path: '/home',
                // No Scaffold in the branches: indexedStack keeps both alive,
                // and a Scaffold in each makes ScaffoldMessenger show the
                // create screen's SnackBar (and its Hero) more than once.
                builder: (context, state) =>
                    ListView(children: const [GetStartedChecklist()]),
              ),
            ],
          ),
          StatefulShellBranch(
            routes: [
              GoRoute(
                path: '/customers',
                builder: (context, state) => const SizedBox.expand(),
              ),
            ],
          ),
        ],
      ),
      GoRoute(
        path: '/create-customer',
        builder: (context, state) => const CreateCustomerScreen(),
      ),
      GoRoute(
        path: '/import',
        builder: (context, state) => const CustomerImportScreen(),
      ),
    ],
  );
  addTearDown(router.dispose);

  await tester.pumpWidget(
    ProviderScope(
      overrides: [
        currentRoleProvider.overrideWithValue('OWNER'),
        currentCompanyProvider.overrideWithValue(
          const AuthCompany(id: 'c1', name: 'Apex', slug: 'apex'),
        ),
        customersRepositoryProvider.overrideWithValue(customers),
        customerImportRepositoryProvider.overrideWithValue(
          _FakeImport(customers),
        ),
        importFilePickerProvider.overrideWithValue(
          () async => PickedImportFile(
            name: 'customers.csv',
            readBytes: () async =>
                Uint8List.fromList(utf8.encode('Name,Email\nA,a@b.co\n')),
          ),
        ),
        // Only the customer probe matters here.
        getStartedProvider.overrideWith((ref) async {
          final page = await ref
              .watch(customersRepositoryProvider)
              .listCustomers(pageSize: 1);
          return GetStartedProgress(
            hasCustomer: page.meta.total > 0,
            hasJob: false,
            hasTechnician: false,
          );
        }),
      ],
      child: MaterialApp.router(routerConfig: router),
    ),
  );
  await _flush(tester);
  expect(find.text('0 of 3'), findsOneWidget);
  router.go('/customers');
  await _flush(tester);
  return router;
}

void main() {
  testWidgets('adding a customer from the Customers tab ticks the step', (
    tester,
  ) async {
    final router = await _pump(tester);
    router.push('/create-customer');
    await _flush(tester);

    final fields = find.byType(EditableText);
    await tester.enterText(fields.at(0), 'Sarah');
    await tester.enterText(fields.at(1), 'Khan');
    final save = find.text('Save Customer');
    await tester.scrollUntilVisible(
      save,
      200,
      scrollable: find
          .descendant(
            of: find.byType(CreateCustomerScreen),
            matching: find.byType(Scrollable),
          )
          .first,
    );
    await tester.tap(save);
    await _flush(tester);
    await tester.pump(const Duration(seconds: 5));
    await _flush(tester);

    router.go('/home');
    await _flush(tester);
    expect(find.text('1 of 3'), findsOneWidget);
  });

  testWidgets('a successful import ticks the step', (tester) async {
    final router = await _pump(tester);
    router.push('/import');
    await _flush(tester);

    await tester.tap(find.text(ImportCopy.choose));
    await _flush(tester);
    await tester.tap(find.text('Import ${ImportCopy.customers(1)}'));
    await _flush(tester);
    expect(find.text(ImportCopy.finished), findsOneWidget);

    router.go('/home');
    await _flush(tester);
    expect(find.text('1 of 3'), findsOneWidget);
  });
}
