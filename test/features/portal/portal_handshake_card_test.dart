import 'package:aera/features/portal/data/portal_repository.dart';
import 'package:aera/features/portal/widgets/portal_handshake_card.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets('renders the 6-digit code large with the safety warning', (
    tester,
  ) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: Scaffold(
          body: PortalHandshakeCard(
            handshake: PortalHandshake(code: '483920', technicianName: 'Mike'),
          ),
        ),
      ),
    );

    expect(find.text('483920'), findsOneWidget);
    expect(
      find.textContaining('Give this code to the technician when they arrive'),
      findsOneWidget,
    );
    expect(
      find.textContaining('Do not share it by phone or message'),
      findsOneWidget,
    );
    expect(find.textContaining('Only give it to Mike'), findsOneWidget);

    // The code is rendered prominently (display size, well above body text).
    final codeWidget = tester.widget<Text>(find.text('483920'));
    expect(codeWidget.style?.fontSize, greaterThan(30));
  });

  testWidgets('renders without a technician name', (tester) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: Scaffold(
          body: PortalHandshakeCard(handshake: PortalHandshake(code: '001234')),
        ),
      ),
    );

    expect(find.text('001234'), findsOneWidget);
    expect(find.textContaining('Only give it to'), findsNothing);
  });

  testWidgets('keeps the full security instruction word for word', (
    tester,
  ) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: Scaffold(
          body: PortalHandshakeCard(
            handshake: PortalHandshake(code: '483920', technicianName: 'Mike'),
          ),
        ),
      ),
    );

    expect(
      find.text(
        'Give this code to the technician when they arrive. '
        'Do not share it by phone or message.',
      ),
      findsOneWidget,
    );
    expect(
      find.text('Only give it to Mike, your technician.'),
      findsOneWidget,
    );
  });

  for (final scale in [1.0, 1.6, 2.0]) {
    testWidgets(
      'code stays on one line and the card does not overflow at 360dp '
      '(text x$scale)',
      (tester) async {
        tester.view.physicalSize = const Size(360, 780);
        tester.view.devicePixelRatio = 1;
        addTearDown(tester.view.reset);

        await tester.pumpWidget(
          MaterialApp(
            builder: (context, child) => MediaQuery(
              data: MediaQuery.of(
                context,
              ).copyWith(textScaler: TextScaler.linear(scale)),
              child: child!,
            ),
            home: const Scaffold(
              body: SingleChildScrollView(
                // Same side margins the customer home screen gives the card.
                padding: EdgeInsets.symmetric(horizontal: 16, vertical: 12),
                child: PortalHandshakeCard(
                  handshake: PortalHandshake(
                    code: '483920',
                    technicianName: 'Alexandria Montgomery-Featherstonehaugh',
                  ),
                ),
              ),
            ),
          ),
        );

        expect(tester.takeException(), isNull);
        expect(find.text('483920'), findsOneWidget);

        // One line: the code is never taller than a single line of its text.
        final codeSize = tester.getSize(find.text('483920'));
        expect(codeSize.height, lessThan(44 * scale * 1.6));

        // Every digit sits inside the card, so nothing is clipped.
        final card = tester.getRect(find.byType(PortalHandshakeCard));
        final code = tester.getRect(find.text('483920'));
        expect(code.left, greaterThanOrEqualTo(card.left));
        expect(code.right, lessThanOrEqualTo(card.right));
      },
    );
  }
}
