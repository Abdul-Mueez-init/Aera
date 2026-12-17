import 'dart:convert';

import 'package:aera/core/network/api_client.dart';
import 'package:aera/core/utils/dialer.dart';
import 'package:aera/features/auth/providers/auth_provider.dart';
import 'package:aera/features/customers/customer_detail_screen.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

void main() {
  testWidgets('the call button uses the shared dialer', (tester) async {
    final dialled = <String>[];
    final client = MockClient((request) async {
      if (request.url.path.endsWith('/customers/c-1')) {
        return http.Response(
          jsonEncode({
            'data': {
              'id': 'c-1',
              'firstName': 'Jim',
              'lastName': 'Halpert',
              'phone': '+1 555 0100',
              'status': 'ACTIVE',
              'createdAt': '2026-01-01T00:00:00.000Z',
              'updatedAt': '2026-01-01T00:00:00.000Z',
              'addresses': <Object>[],
            },
          }),
          200,
        );
      }
      return http.Response(
        jsonEncode({
          'error': {'code': 'RESOURCE_NOT_FOUND', 'message': 'Not found'},
        }),
        404,
      );
    });

    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          apiClientProvider.overrideWithValue(
            ApiClient(baseUrl: 'http://test.local', client: client),
          ),
          dialerProvider.overrideWithValue((phone) async {
            dialled.add(phone);
            return true;
          }),
          currentRoleProvider.overrideWithValue('OWNER'),
          currentUserProvider.overrideWithValue(null),
          currentCompanyProvider.overrideWithValue(null),
        ],
        child: const MaterialApp(home: CustomerDetailScreen(customerId: 'c-1')),
      ),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.byIcon(Icons.phone_outlined));
    await tester.pump();

    expect(dialled, ['+1 555 0100']);
  });
}
