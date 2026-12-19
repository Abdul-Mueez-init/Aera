import 'package:aera/features/team/widgets/invitation_code_dialog.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:google_fonts/google_fonts.dart';

void main() {
  setUpAll(() {
    GoogleFonts.config.allowRuntimeFetching = false;
  });

  test('buildInvitationMessage carries company, role and the code', () {
    final message = buildInvitationMessage(
      companyName: 'Cool Air HVAC',
      roleLabel: 'Technician',
      token: 'ABC-123',
    );
    expect(message, contains('join Cool Air HVAC on Aera as Technician.'));
    expect(message, contains('Tap "I have an invitation"'));
    expect(message, contains('ABC-123'));
    expect(message, contains('works once and expires in 7 days'));
  });

  Future<void> pumpDialog(
    WidgetTester tester, {
    double textScale = 1.0,
    Size size = const Size(800, 1200),
    String memberName = 'Ana Reyes',
  }) async {
    tester.view.physicalSize = size;
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    await tester.pumpWidget(
      MaterialApp(
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(
            context,
          ).copyWith(textScaler: TextScaler.linear(textScale)),
          child: child!,
        ),
        home: Scaffold(
          body: Center(
            child: InvitationCodeDialog(
              memberName: memberName,
              roleLabel: 'Technician',
              token: 'ABC-123-XYZ',
              companyName: 'Cool Air HVAC',
            ),
          ),
        ),
      ),
    );
    await tester.pump(const Duration(milliseconds: 100));
  }

  testWidgets('shows who the code is for and the code itself', (tester) async {
    await pumpDialog(tester);

    expect(find.text('Invitation created'), findsOneWidget);
    expect(find.textContaining('Send this code to Ana Reyes.'), findsOneWidget);
    expect(find.text('ABC-123-XYZ'), findsOneWidget);
    expect(find.text('Copy'), findsOneWidget);
    expect(find.text('WhatsApp'), findsOneWidget);
    expect(find.text('Done'), findsOneWidget);
  });

  testWidgets('Copy puts only the code on the clipboard', (tester) async {
    final copied = <String>[];
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      SystemChannels.platform,
      (call) async {
        if (call.method == 'Clipboard.setData') {
          copied.add((call.arguments as Map)['text'] as String);
        }
        return null;
      },
    );
    addTearDown(
      () => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
        SystemChannels.platform,
        null,
      ),
    );
    await pumpDialog(tester);

    await tester.tap(find.text('Copy'));
    await tester.pump(const Duration(milliseconds: 100));

    expect(copied, ['ABC-123-XYZ']);
    expect(find.text('Copied'), findsOneWidget);
  });

  testWidgets('360dp wide at 2x text: no overflow', (tester) async {
    await pumpDialog(
      tester,
      textScale: 2.0,
      size: const Size(360, 740),
      memberName: 'Alexandria Montgomery-Featherstonehaugh',
    );
    expect(tester.takeException(), isNull);
  });
}
