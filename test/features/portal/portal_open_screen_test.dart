import 'package:aera/core/widgets/aera_button.dart';
import 'package:aera/features/portal/data/portal_repository.dart';
import 'package:aera/features/portal/data/portal_session_store.dart';
import 'package:aera/features/portal/portal_open_screen.dart';
import 'package:aera/features/portal/providers/portal_provider.dart';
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

/// Every call fails the way a lost connection does, so the open screen ends
/// in its retry state. No transport method touches the network.
class _OfflinePortalRepository extends PortalRepository {
  _OfflinePortalRepository()
    : super(
        baseUrl: 'http://test',
        client: http.Client(),
        store: _FakeStore(),
        forceWebTransport: true,
      );

  int exchangeCalls = 0;

  @override
  Future<PortalResult> exchange(String token) async {
    exchangeCalls++;
    return const PortalFailure('server said no');
  }

  @override
  Future<PortalResult> session() async =>
      const PortalFailure('server said no');
}

Future<_OfflinePortalRepository> _pumpOpen(
  WidgetTester tester, {
  Size size = const Size(360, 640),
  double textScale = 1,
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);

  final repository = _OfflinePortalRepository();
  await tester.pumpWidget(
    ProviderScope(
      overrides: [portalRepositoryProvider.overrideWithValue(repository)],
      child: MaterialApp(
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(
            context,
          ).copyWith(textScaler: TextScaler.linear(textScale)),
          child: child!,
        ),
        home: const PortalOpenScreen(fragment: 't=test-token'),
      ),
    ),
  );
  // Bounded pumps only: the loading state shows a spinner that never settles.
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 50));
  await tester.pump();
  return repository;
}

void main() {
  testWidgets('failure: plain sentences, no server text, Try again works', (
    tester,
  ) async {
    final repository = await _pumpOpen(tester);

    expect(find.text("We couldn't load your service details"), findsOneWidget);
    expect(
      find.text('Check your internet connection, then tap "Try again".'),
      findsOneWidget,
    );
    expect(find.text('Try again'), findsOneWidget);
    // Never the server's own words, and never the old wording.
    expect(find.textContaining('server said no'), findsNothing);
    expect(find.textContaining('service portal'), findsNothing);
    expect(find.textContaining('your link'), findsNothing);

    final button = find.byType(AeraButton);
    expect(tester.getSize(button).height, greaterThanOrEqualTo(48));
    expect(tester.takeException(), isNull);

    // Tapping Try again goes back to loading, then fails the same way.
    final callsBefore = repository.exchangeCalls;
    await tester.tap(find.text('Try again'));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    await tester.pump();
    expect(repository.exchangeCalls, callsBefore + 1);
    expect(find.text('Try again'), findsOneWidget);
  });

  testWidgets('failure fits a 360dp screen at a large text size', (
    tester,
  ) async {
    await _pumpOpen(tester, textScale: 1.6);

    expect(find.text('Try again'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}
