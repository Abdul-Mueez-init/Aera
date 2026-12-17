import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';
import '../../../core/theme/aera_colors.dart';
import '../../../core/theme/aera_radii.dart';

/// Shown when the server refuses to generate an invoice with
/// `INVOICE_UNPRICED_ITEMS`. [details] is that error's payload,
/// `{items: [{id, kind, name}]}`. "Price items" opens the office pricing
/// screen; nothing is generated afterwards until the user asks again.
Future<void> showUnpricedItemsDialog(
  BuildContext context, {
  required String jobId,
  required Object? details,
}) async {
  final items = details is Map ? details['items'] : null;
  final names = <String>[
    if (items is List)
      for (final item in items)
        if (item is Map && item['name'] is String) item['name'] as String,
  ];

  final price = await showDialog<bool>(
    context: context,
    builder: (dialogContext) => AlertDialog(
      backgroundColor: AeraColors.surface,
      shape: RoundedRectangleBorder(borderRadius: AeraRadii.borderLg),
      title: const Text('Not priced yet'),
      content: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            for (final name in names) Text('• $name'),
            if (names.isNotEmpty) const SizedBox(height: 12),
            const Text('Price these first, then generate the invoice.'),
          ],
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(dialogContext).pop(false),
          child: const Text('Cancel'),
        ),
        TextButton(
          onPressed: () => Navigator.of(dialogContext).pop(true),
          child: const Text('Price items'),
        ),
      ],
    ),
  );

  if (price == true && context.mounted) {
    context.push('/job-pricing/$jobId');
  }
}
