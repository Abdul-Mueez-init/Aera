import 'dart:io';

import 'package:aera/core/network/api_client.dart';
import 'package:aera/features/auth/data/auth_repository.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/technician/cache/technician_read_cache.dart';
import 'package:aera/features/technician/data/technician_repository.dart';
import 'package:aera/features/technician/providers/technician_read_providers.dart';
import 'package:aera/features/technician/technician_home_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

import 'cache/memory_read_cache_store.dart';

const _offlineBanner = "Showing saved job details — you're offline.";

class _Server {
  Object? error;
  int calls = 0;
}

class _FakeTechnicianRepository extends TechnicianRepository {
  _FakeTechnicianRepository(this.server)
    : super(ApiClient(baseUrl: 'http://test.local'));

  final _Server server;

  @override
  Future<Object?> getTodayJson(DateTime date) async {
    server.calls++;
    final failure = server.error;
    if (failure != null) throw failure;
    return {
      'jobs': [
        {
          'id': 'job-1',
          'jobNumber': 101,
          'serviceType': 'AC repair',
          'problemDescription': 'No cooling',
          'status': 'SCHEDULED',
          'type': 'REPAIR',
          'customer': {'id': 'c-1', 'firstName': 'Jim', 'lastName': 'Halpert'},
          'serviceAddress': {'id': 'addr-1'},
        },
      ],
    };
  }
}

/// One phone: [store] outlives each app start.
class _Phone {
  final store = MemoryReadCacheStore();
  final server = _Server();

  List<Override> overrides({String userId = 'user1'}) => [
    currentUserProvider.overrideWithValue(
      AuthUser(id: userId, email: 'a@b.co', firstName: 'A', lastName: 'B'),
    ),
    currentCompanyProvider.overrideWithValue(
      const AuthCompany(id: 'co1', name: 'Co', slug: 'co'),
    ),
    readCacheStoreProvider.overrideWithValue(store),
    technicianRepositoryProvider.overrideWithValue(
      _FakeTechnicianRepository(server),
    ),
  ];
}

/// Starts the app from scratch on [phone], showing the technician home.
Future<void> _startApp(
  WidgetTester tester,
  _Phone phone, {
  String userId = 'user1',
}) async {
  // Drop the previous ProviderScope, so nothing survives in memory.
  await tester.pumpWidget(const SizedBox());
  await tester.pumpWidget(
    ProviderScope(
      overrides: phone.overrides(userId: userId),
      child: const MaterialApp(home: TechnicianHomeScreen()),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('online: shows today\'s jobs with no banner and saves them', (
    tester,
  ) async {
    final phone = _Phone();
    await _startApp(tester, phone);

    expect(find.text('AC repair'), findsOneWidget);
    expect(find.text(_offlineBanner), findsNothing);
    expect(
      phone.store.data.keys.where((k) => k.contains('.user1_co1.todayJobs_')),
      hasLength(1),
    );
  });

  testWidgets('offline: the saved list is shown with the offline banner', (
    tester,
  ) async {
    final phone = _Phone();
    await _startApp(tester, phone);

    phone.server.error = const SocketException('offline');
    await _startApp(tester, phone);

    expect(find.text('AC repair'), findsOneWidget);
    expect(find.text('Jim Halpert'), findsOneWidget);
    expect(find.text(_offlineBanner), findsOneWidget);
  });

  testWidgets('offline with nothing saved: error and Retry, no banner', (
    tester,
  ) async {
    final phone = _Phone()..server.error = const SocketException('offline');
    await _startApp(tester, phone);

    expect(find.text('Could not load today\'s jobs'), findsOneWidget);
    expect(find.text('Retry'), findsOneWidget);
    expect(find.text(_offlineBanner), findsNothing);
  });

  testWidgets('another account on the same phone never sees this list', (
    tester,
  ) async {
    final phone = _Phone();
    await _startApp(tester, phone);

    phone.server.error = const SocketException('offline');
    await _startApp(tester, phone, userId: 'user2');

    expect(find.text('AC repair'), findsNothing);
    expect(find.text('Could not load today\'s jobs'), findsOneWidget);
    // The first account's copy is untouched.
    final mine = TechnicianReadCache(store: phone.store, scope: 'user1_co1');
    final today = TechnicianRepository.formatTodayDate(DateTime.now());
    expect(await mine.load(CacheKey.todayJobs(today)), isNotNull);
  });
}
