import 'package:aera/features/portal/portal_landing_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

Future<void> _pumpLanding(
  WidgetTester tester, {
  double textScale = 1,
}) async {
  tester.view.physicalSize = const Size(360, 640);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);

  await tester.pumpWidget(
    MaterialApp(
      builder: (context, child) => MediaQuery(
        data: MediaQuery.of(
          context,
        ).copyWith(textScaler: TextScaler.linear(textScale)),
        child: child!,
      ),
      home: const PortalLandingScreen(),
    ),
  );
}

void main() {
  testWidgets('says the private link is the way in and nothing to sign in to', (
    tester,
  ) async {
    await _pumpLanding(tester);

    expect(
      find.text('Open the link your service provider sent you'),
      findsOneWidget,
    );
    expect(find.textContaining('private link'), findsOneWidget);
    expect(find.textContaining('only way to see your service'), findsOneWidget);
    expect(find.textContaining('nothing to sign in to'), findsOneWidget);
    expect(find.textContaining('ask your service provider'), findsOneWidget);
    // No sign-in or sign-up controls exist on this page.
    expect(find.byType(TextField), findsNothing);
    expect(find.byType(ElevatedButton), findsNothing);
    expect(tester.takeException(), isNull);
  });

  testWidgets('fits a 360dp screen at a large text size', (tester) async {
    await _pumpLanding(tester, textScale: 1.6);

    expect(find.textContaining('nothing to sign in to'), findsOneWidget);
    expect(tester.takeException(), isNull);
  });
}
