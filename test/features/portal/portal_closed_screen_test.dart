import 'package:aera/core/widgets/aera_card.dart';
import 'package:aera/features/portal/data/portal_repository.dart';
import 'package:aera/features/portal/portal_closed_screen.dart';
import 'package:aera/features/portal/providers/portal_provider.dart';
import 'package:aera/features/portal/widgets/portal_contact_tiles.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

Future<void> _pumpClosed(
  WidgetTester tester,
  PortalClosed? closed, {
  Size size = const Size(800, 600),
  double textScale = 1,
}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);

  final container = ProviderContainer();
  addTearDown(container.dispose);
  if (closed != null) {
    container.read(portalClosedProvider.notifier).state = closed;
  }
  await tester.pumpWidget(
    UncontrolledProviderScope(
      container: container,
      child: MaterialApp(
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(
            context,
          ).copyWith(textScaler: TextScaler.linear(textScale)),
          child: child!,
        ),
        home: const PortalClosedScreen(),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

const _contact = CompanyContactInfo(
  companyName: 'Acme HVAC',
  companyPhone: '+1555000111',
  contacts: [
    PortalContact(
      role: 'OWNER',
      name: 'Olivia Owner',
      phone: '+1555000222',
      email: 'olivia@acme.example',
    ),
    PortalContact(role: 'DISPATCHER', name: 'Dan Dispatch'),
  ],
);

/// A company that sent a name and nothing to call or email.
const _contactWithoutTiles = CompanyContactInfo(
  companyName: 'Acme HVAC',
  contacts: [PortalContact(role: 'DISPATCHER', name: 'Dan Dispatch')],
);

/// Long names and addresses, the worst case for a 360dp screen.
const _longContact = CompanyContactInfo(
  companyName:
      'Acme Heating, Cooling and Refrigeration of Greater Metropolitan '
      'Springfield',
  companyPhone: '+1 (555) 000-1111 ext. 2222',
  contacts: [
    PortalContact(
      role: 'OWNER',
      name: 'Olivia Montgomery-Featherstonehaugh the Third',
      phone: '+1 (555) 000-2222',
      email: 'olivia.montgomery.featherstonehaugh@acme-heating-and-cooling.example',
    ),
  ],
);

void main() {
  testWidgets('deactivated: plain message, ask for a new link, contact tiles', (
    tester,
  ) async {
    await _pumpClosed(
      tester,
      const PortalClosed(
        variant: PortalClosedVariant.deactivated,
        contact: _contact,
      ),
    );

    expect(find.text('This link is no longer active'), findsOneWidget);
    expect(
      find.textContaining("Your service details can't be opened with it"),
      findsOneWidget,
    );
    expect(
      find.textContaining('ask Acme HVAC to send you a new link'),
      findsOneWidget,
    );
    // The old jargon is gone.
    expect(find.textContaining('Portal access deactivated'), findsNothing);
    expect(find.textContaining('queries'), findsNothing);
    expect(find.textContaining('your portal access'), findsNothing);

    expect(find.text('CONTACT ACME HVAC'), findsOneWidget);
    // Company tile + one tile for the owner's phone and one for their email.
    expect(find.text('Acme HVAC'), findsWidgets);
    expect(find.text('Olivia Owner'), findsNWidgets(2));
    expect(find.textContaining('+1555000111'), findsOneWidget);
    expect(find.textContaining('+1555000222'), findsOneWidget);
    expect(find.textContaining('olivia@acme.example'), findsOneWidget);
  });

  testWidgets('already used: says so and asks for a new link', (tester) async {
    await _pumpClosed(
      tester,
      const PortalClosed(
        variant: PortalClosedVariant.alreadyUsed,
        contact: _contact,
      ),
    );

    expect(find.text('This link was already used'), findsOneWidget);
    expect(
      find.textContaining('already opened on another device'),
      findsOneWidget,
    );
    expect(
      find.textContaining('Ask Acme HVAC to send you a new link.'),
      findsOneWidget,
    );
  });

  testWidgets('expired: says so and asks for a new link', (tester) async {
    await _pumpClosed(
      tester,
      const PortalClosed(
        variant: PortalClosedVariant.expired,
        contact: _contact,
      ),
    );

    expect(find.text('This link has expired'), findsOneWidget);
    expect(
      find.textContaining('Ask Acme HVAC to send you a new link.'),
      findsOneWidget,
    );
  });

  testWidgets('invalid (no closed state): plain guidance, no contact heading', (
    tester,
  ) async {
    await _pumpClosed(tester, null);

    expect(find.text("This link doesn't work"), findsOneWidget);
    expect(find.textContaining('Link not valid'), findsNothing);
    expect(find.textContaining("isn't valid"), findsNothing);
    expect(
      find.textContaining('the whole link your service provider sent you'),
      findsOneWidget,
    );
    expect(
      find.textContaining('ask them to send you a new link'),
      findsOneWidget,
    );
    expect(find.textContaining('CONTACT'), findsNothing);
    expect(find.byType(PortalContactTiles), findsNothing);
  });

  for (final variant in [
    PortalClosedVariant.deactivated,
    PortalClosedVariant.alreadyUsed,
    PortalClosedVariant.expired,
    PortalClosedVariant.invalid,
  ]) {
    testWidgets('$variant with no phone or email: no heading, no tiles, '
        'no pointer to tiles that are not there', (tester) async {
      await _pumpClosed(
        tester,
        PortalClosed(variant: variant, contact: _contactWithoutTiles),
      );

      expect(find.textContaining('CONTACT'), findsNothing);
      expect(find.byType(PortalContactTiles), findsNothing);
      expect(find.textContaining('below'), findsNothing);
      // Still tells the customer what to do, by name.
      expect(find.textContaining('Acme HVAC'), findsOneWidget);
      expect(find.textContaining('new link'), findsOneWidget);
    });
  }

  testWidgets('a company with no contact details at all still gets guidance', (
    tester,
  ) async {
    await _pumpClosed(
      tester,
      const PortalClosed(
        variant: PortalClosedVariant.deactivated,
        contact: CompanyContactInfo(companyName: 'Acme HVAC'),
      ),
    );

    expect(find.textContaining('ask Acme HVAC'), findsOneWidget);
    expect(find.textContaining('CONTACT'), findsNothing);
  });

  group('360dp wide, long names', () {
    for (final scale in [1.0, 1.5]) {
      testWidgets('closed screen with long contact details (text x$scale)', (
        tester,
      ) async {
        await _pumpClosed(
          tester,
          const PortalClosed(
            variant: PortalClosedVariant.deactivated,
            contact: _longContact,
          ),
          size: const Size(360, 640),
          textScale: scale,
        );

        // A layout overflow is reported as an exception by the test binding.
        expect(tester.takeException(), isNull);

        // The heading wraps inside the screen.
        final heading = tester.getRect(
          find.textContaining('CONTACT ACME HEATING'),
        );
        expect(heading.left, greaterThanOrEqualTo(0));
        expect(heading.right, lessThanOrEqualTo(360));

        // Company tile + the owner's phone tile + the owner's email tile:
        // each stays on screen and is at least 48dp tall.
        final tiles = tester.widgetList(find.byType(AeraCard)).length;
        expect(tiles, 3);
        for (var i = 0; i < tiles; i++) {
          final rect = tester.getRect(find.byType(AeraCard).at(i));
          expect(rect.height, greaterThanOrEqualTo(48));
          expect(rect.left, greaterThanOrEqualTo(0));
          expect(rect.right, lessThanOrEqualTo(360));
        }

        // The email is shown in full (it wraps; it is never cut off).
        expect(
          find.textContaining(
            'olivia.montgomery.featherstonehaugh@acme-heating-and-cooling'
            '.example',
          ),
          findsOneWidget,
        );
      });
    }

    for (final variant in [
      PortalClosedVariant.deactivated,
      PortalClosedVariant.alreadyUsed,
      PortalClosedVariant.expired,
      PortalClosedVariant.invalid,
    ]) {
      testWidgets('$variant message fits without contact tiles', (
        tester,
      ) async {
        await _pumpClosed(
          tester,
          PortalClosed(
            variant: variant,
            contact: const CompanyContactInfo(
              companyName:
                  'Acme Heating, Cooling and Refrigeration of Greater '
                  'Metropolitan Springfield',
            ),
          ),
          size: const Size(360, 640),
          textScale: 1.5,
        );

        expect(tester.takeException(), isNull);
        expect(find.byType(AeraCard), findsNothing);
      });
    }
  });

  group('contact tiles', () {
    testWidgets('a contact with no name is shown by role', (tester) async {
      await _pumpClosed(
        tester,
        const PortalClosed(
          variant: PortalClosedVariant.deactivated,
          contact: CompanyContactInfo(
            companyName: 'Acme HVAC',
            contacts: [
              PortalContact(role: 'DISPATCHER', name: '', phone: '+1555000333'),
            ],
          ),
        ),
      );

      expect(find.text('Dispatcher'), findsOneWidget);
      expect(find.text('Dispatcher • +1555000333'), findsOneWidget);
    });

    test('portalHasContactTiles is true only when something can be tapped', () {
      expect(portalHasContactTiles(_contact), isTrue);
      expect(portalHasContactTiles(_contactWithoutTiles), isFalse);
      expect(
        portalHasContactTiles(const CompanyContactInfo(companyName: 'A')),
        isFalse,
      );
      expect(
        portalHasContactTiles(
          const CompanyContactInfo(companyName: 'A', companyPhone: ''),
        ),
        isFalse,
      );
      expect(
        portalHasContactTiles(
          const CompanyContactInfo(companyName: 'A', companyPhone: '+1555'),
        ),
        isTrue,
      );
      expect(
        portalHasContactTiles(
          const CompanyContactInfo(
            companyName: 'A',
            contacts: [PortalContact(role: 'OWNER', name: 'O', email: 'o@a.x')],
          ),
        ),
        isTrue,
      );
    });
  });
}
