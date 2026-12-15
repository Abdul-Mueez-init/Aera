import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/network/api_response.dart';
import 'package:aera/features/customers/data/customers_repository.dart';
import 'package:aera/features/customers/providers/customers_provider.dart';
import 'package:aera/features/jobs/create_job_screen.dart';
import 'package:aera/features/jobs/data/jobs_repository.dart';
import 'package:aera/features/jobs/providers/jobs_provider.dart';
import 'package:aera/features/jobs/widgets/callback_job_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:go_router/go_router.dart';

CustomerJob _cj(
  String id,
  int number,
  String status, {
  DateTime? completedAt,
  String type = 'AC Repair',
}) => CustomerJob(
  id: id,
  jobNumber: number,
  serviceType: type,
  problemDescription: 'problem',
  priority: 'NORMAL',
  status: status,
  completedAt: completedAt,
  createdAt: DateTime(2026, 1, (number % 28) + 1),
);

const _meta = PageMeta(page: 1, pageSize: 50, total: 0, pageCount: 0);

class _FakeCustomersRepository extends CustomersRepository {
  _FakeCustomersRepository(this.jobsByCustomer) : super(ApiClient());

  final Map<String, List<CustomerJob>> jobsByCustomer;

  @override
  Future<PaginatedCustomerJobs> getCustomerJobs(
    String customerId, {
    int page = 1,
    int pageSize = 20,
  }) async => PaginatedCustomerJobs(
    items: jobsByCustomer[customerId] ?? const [],
    meta: _meta,
  );
}

class _FakeJobsRepository extends JobsRepository {
  _FakeJobsRepository({this.error}) : super(ApiClient());

  final ApiException? error;
  CreateJobInput? lastInput;

  @override
  Future<Job> createJob(CreateJobInput input) async {
    lastInput = input;
    if (error != null) throw error!;
    return Job(
      id: 'job-new',
      jobNumber: 99,
      status: 'NEW',
      priority: 'NORMAL',
      serviceType: input.serviceType,
      problemDescription: input.problemDescription,
      customer: const JobCustomer(id: 'c', firstName: 'A', lastName: 'B'),
      serviceAddress: const ServiceAddress(
        id: 'a',
        label: 'Home',
        line1: '1 St',
        city: 'Austin',
        countryCode: 'US',
      ),
      createdAt: DateTime(2026, 1, 1),
      updatedAt: DateTime(2026, 1, 1),
    );
  }
}

Customer _customer(String id, String first, String last, String addrId) =>
    Customer(
      id: id,
      firstName: first,
      lastName: last,
      status: 'ACTIVE',
      serviceAddresses: [
        ServiceAddress(
          id: addrId,
          label: 'Home',
          line1: '100 Main St',
          city: 'Austin',
          countryCode: 'US',
        ),
      ],
    );

void main() {
  group('selectCallbackCandidates', () {
    test('keeps only COMPLETED jobs, newest completion first', () {
      final result = selectCallbackCandidates([
        _cj('a', 1, 'NEW'),
        _cj('b', 2, 'COMPLETED', completedAt: DateTime(2026, 2, 1)),
        _cj('c', 3, 'CANCELLED'),
        _cj('d', 4, 'COMPLETED', completedAt: DateTime(2026, 3, 1)),
        _cj('e', 5, 'IN_PROGRESS'),
      ]);
      expect(result.map((j) => j.id), ['d', 'b']);
    });

    test('caps the list at 10', () {
      final jobs = List.generate(
        14,
        (i) => _cj(
          'j$i',
          i + 1,
          'COMPLETED',
          completedAt: DateTime(2026, 1, i + 1),
        ),
      );
      expect(selectCallbackCandidates(jobs), hasLength(10));
    });
  });

  group('error messages', () {
    test('maps the callback codes and the customer lock to plain words', () {
      for (final code in [
        'JOB_CALLBACK_SELF',
        'JOB_CALLBACK_NOT_FOUND',
        'JOB_CALLBACK_CUSTOMER_MISMATCH',
        'JOB_CALLBACK_NOT_COMPLETED',
        'JOB_CUSTOMER_LOCKED',
      ]) {
        final message = jobCallbackErrorMessage(code);
        expect(message, isNotNull, reason: code);
        expect(message, isNot(contains('JOB_')), reason: code);
      }
    });

    test('unknown codes fall through to existing handling', () {
      expect(jobCallbackErrorMessage('VALIDATION_FAILED'), isNull);
      expect(isJobCallbackLinkError('JOB_CUSTOMER_LOCKED'), isFalse);
      expect(isJobCallbackLinkError('JOB_CALLBACK_SELF'), isTrue);
    });
  });

  group('CreateJobInput', () {
    test('omits callbackOfJobId when not a callback, sends it when set', () {
      const base = CreateJobInput(
        customerId: 'c',
        serviceAddressId: 'a',
        serviceType: 't',
        problemDescription: 'p',
      );
      expect(base.toJson().containsKey('callbackOfJobId'), isFalse);
      const linked = CreateJobInput(
        customerId: 'c',
        serviceAddressId: 'a',
        serviceType: 't',
        problemDescription: 'p',
        callbackOfJobId: 'job-old',
      );
      expect(linked.toJson()['callbackOfJobId'], 'job-old');
    });
  });

  group('CreateJobScreen callback picker', () {
    final completedOld = _cj(
      'job-old',
      42,
      'COMPLETED',
      completedAt: DateTime(2026, 3, 3),
    );
    final jobsByCustomer = {
      'cust-1': [
        completedOld,
        _cj('job-open', 50, 'IN_PROGRESS'),
        _cj('job-cancelled', 51, 'CANCELLED'),
      ],
      'cust-2': [
        _cj('job-bob', 7, 'COMPLETED', completedAt: DateTime(2026, 2, 2)),
      ],
    };

    Future<_FakeJobsRepository> pump(
      WidgetTester tester, {
      ApiException? error,
    }) async {
      tester.view.physicalSize = const Size(1080, 3200);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(() {
        tester.view.resetPhysicalSize();
        tester.view.resetDevicePixelRatio();
      });
      final jobsRepo = _FakeJobsRepository(error: error);
      final router = GoRouter(
        routes: [
          GoRoute(
            path: '/',
            builder: (context, state) => const CreateJobScreen(),
          ),
          GoRoute(
            path: '/schedule-job/:id',
            builder: (context, state) =>
                Scaffold(body: Text('SCHEDULE ${state.pathParameters['id']}')),
          ),
        ],
      );
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            jobsRepositoryProvider.overrideWithValue(jobsRepo),
            customersRepositoryProvider.overrideWithValue(
              _FakeCustomersRepository(jobsByCustomer),
            ),
            pickerCustomersProvider.overrideWith(
              (ref) => Future.value(
                PaginatedCustomers(
                  items: [
                    _customer('cust-1', 'Alice', 'Smith', 'addr-1'),
                    _customer('cust-2', 'Bob', 'Jones', 'addr-2'),
                  ],
                  meta: _meta,
                ),
              ),
            ),
            customerDetailProvider('cust-1').overrideWith(
              (ref) =>
                  Future.value(_customer('cust-1', 'Alice', 'Smith', 'addr-1')),
            ),
            customerDetailProvider('cust-2').overrideWith(
              (ref) =>
                  Future.value(_customer('cust-2', 'Bob', 'Jones', 'addr-2')),
            ),
          ],
          child: MaterialApp.router(routerConfig: router),
        ),
      );
      await tester.pumpAndSettle();
      return jobsRepo;
    }

    Future<void> pickCustomer(
      WidgetTester tester,
      Finder opener,
      String name,
    ) async {
      await tester.tap(opener);
      await tester.pumpAndSettle();
      await tester.tap(find.text(name).last);
      await tester.pumpAndSettle();
    }

    Future<void> pickAddress(WidgetTester tester) async {
      await tester.tap(find.text('Select a service address'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Home · 100 Main St, Austin').last);
      await tester.pumpAndSettle();
    }

    Future<void> fillAndSubmit(WidgetTester tester) async {
      await tester.enterText(find.byType(TextField).at(1), 'AC Not Cooling');
      await tester.enterText(find.byType(TextField).at(2), 'Warm air');
      final submit = find.text('Continue to Schedule & Dispatch');
      await tester.ensureVisible(submit);
      await tester.tap(submit);
      await tester.pumpAndSettle();
    }

    testWidgets('asks first for a customer, then lists only that '
        "customer's completed jobs", (tester) async {
      await pump(tester);
      expect(find.text(callbackPickerQuestion), findsOneWidget);
      expect(
        find.text('Choose a customer first to link an earlier job'),
        findsOneWidget,
      );

      await pickCustomer(tester, find.text('Select a customer'), 'Alice Smith');

      // Default is "no callback"; open the list.
      await tester.tap(find.text(callbackNoneLabel));
      await tester.pumpAndSettle();
      expect(find.text('#42 · Mar 3, 2026 · AC Repair'), findsOneWidget);
      expect(find.textContaining('#50'), findsNothing); // in progress
      expect(find.textContaining('#51'), findsNothing); // cancelled
      expect(find.textContaining('#7 '), findsNothing); // other customer
    });

    testWidgets('create sends callbackOfJobId when one is chosen', (
      tester,
    ) async {
      final repo = await pump(tester);
      await pickCustomer(tester, find.text('Select a customer'), 'Alice Smith');
      await pickAddress(tester);
      await pickCustomer(
        tester,
        find.text(callbackNoneLabel),
        '#42 · Mar 3, 2026 · AC Repair',
      );
      await fillAndSubmit(tester);

      expect(repo.lastInput?.callbackOfJobId, 'job-old');
      expect(find.text('SCHEDULE job-new'), findsOneWidget);
    });

    testWidgets('create sends no callback by default', (tester) async {
      final repo = await pump(tester);
      await pickCustomer(tester, find.text('Select a customer'), 'Alice Smith');
      await pickAddress(tester);
      await fillAndSubmit(tester);

      expect(repo.lastInput, isNotNull);
      expect(repo.lastInput!.callbackOfJobId, isNull);
      expect(repo.lastInput!.toJson().containsKey('callbackOfJobId'), isFalse);
    });

    testWidgets('changing the customer resets the chosen callback', (
      tester,
    ) async {
      final repo = await pump(tester);
      await pickCustomer(tester, find.text('Select a customer'), 'Alice Smith');
      await pickCustomer(
        tester,
        find.text(callbackNoneLabel),
        '#42 · Mar 3, 2026 · AC Repair',
      );
      expect(find.text('#42 · Mar 3, 2026 · AC Repair'), findsOneWidget);

      await pickCustomer(tester, find.text('Alice Smith').first, 'Bob Jones');

      expect(find.text('#42 · Mar 3, 2026 · AC Repair'), findsNothing);
      expect(find.text(callbackNoneLabel), findsOneWidget);

      await pickAddress(tester);
      await fillAndSubmit(tester);
      expect(repo.lastInput?.callbackOfJobId, isNull);
    });

    testWidgets('a callback error shows plain words and clears the choice', (
      tester,
    ) async {
      final repo = await pump(
        tester,
        error: const ApiException(
          statusCode: 422,
          code: 'JOB_CALLBACK_NOT_COMPLETED',
          message: 'A callback can only be for a completed job',
        ),
      );
      await pickCustomer(tester, find.text('Select a customer'), 'Alice Smith');
      await pickAddress(tester);
      await pickCustomer(
        tester,
        find.text(callbackNoneLabel),
        '#42 · Mar 3, 2026 · AC Repair',
      );
      await fillAndSubmit(tester);

      expect(repo.lastInput?.callbackOfJobId, 'job-old');
      expect(
        find.text(
          'A callback can only be for a job that is already completed.',
        ),
        findsOneWidget,
      );
      expect(find.text(callbackNoneLabel), findsOneWidget);
      expect(find.text('SCHEDULE job-new'), findsNothing);
    });
  });
}
