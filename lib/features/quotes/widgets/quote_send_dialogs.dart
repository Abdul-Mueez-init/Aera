import 'package:flutter/material.dart';
import '../../../core/theme/aera_colors.dart';
import '../../../core/theme/aera_radii.dart';

/// What the app needs from a `QUOTE_UNPRICED_ITEMS` (422) error payload:
/// `{itemIds: [...], items: [{id, name}], allZero: bool}`.
///
/// [allZero] is the server's own answer to "is every line $0?", so the app
/// never guesses from line items. A missing or malformed payload reads as
/// `allZero == false`: the safe outcome is the blocked message, never the
/// courtesy-quote confirmation.
class UnpricedQuoteDetails {
  const UnpricedQuoteDetails({required this.names, required this.allZero});

  final List<String> names;
  final bool allZero;

  factory UnpricedQuoteDetails.fromDetails(Object? details) {
    final items = details is Map ? details['items'] : null;
    return UnpricedQuoteDetails(
      names: [
        if (items is List)
          for (final item in items)
            if (item is Map && item['name'] is String) item['name'] as String,
      ],
      allZero: details is Map && details['allZero'] == true,
    );
  }
}

/// Mixed priced + $0 lines (or an unrecognised payload): the quote cannot be
/// sent at all, so this dialog has no way forward except to go and price.
Future<void> showUnpricedQuoteDialog(
  BuildContext context, {
  required List<String> names,
}) {
  return showDialog<void>(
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
            const Text('Price these first, then send the quote.'),
          ],
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(dialogContext).pop(),
          child: const Text('OK'),
        ),
      ],
    ),
  );
}

/// Every line is $0: the office may still choose to send it as a courtesy
/// quote. Returns true only on an explicit confirm.
Future<bool> showCourtesyQuoteDialog(BuildContext context) async {
  final confirmed = await showDialog<bool>(
    context: context,
    builder: (dialogContext) => AlertDialog(
      backgroundColor: AeraColors.surface,
      shape: RoundedRectangleBorder(borderRadius: AeraRadii.borderLg),
      title: const Text('Courtesy quote'),
      content: const Text(
        'This quote totals \$0. Send it as a courtesy quote?',
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(dialogContext).pop(false),
          child: const Text('Cancel'),
        ),
        TextButton(
          onPressed: () => Navigator.of(dialogContext).pop(true),
          child: const Text('Send courtesy quote'),
        ),
      ],
    ),
  );
  return confirmed == true;
}
