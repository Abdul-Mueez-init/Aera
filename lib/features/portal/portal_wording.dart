import 'package:intl/intl.dart';

/// Customer-facing wording and formatting shared by the portal screens.
///
/// Everything here is display-only: it never changes what the portal sends
/// to or reads from the backend. The portal must never show a server
/// message, an error code or a raw status value to a homeowner, so every
/// failure the customer can see is one of the plain sentences below.

/// Formats an amount held in minor units (cents) for a homeowner, e.g.
/// `$1,250.50`. Display only — money arithmetic never happens here.
String portalMoney(int minor, String currency) {
  final code = currency.trim().isEmpty ? 'USD' : currency.trim().toUpperCase();
  return NumberFormat.simpleCurrency(name: code).format(minor / 100);
}

/// A calendar date such as `Jan 5, 2027`.
String portalDate(DateTime value) => DateFormat.yMMMd().format(value);

/// Shown under the spinner while the service details load.
const portalLoadingMessage = 'Loading your service details…';

/// Shown when the service details could not be loaded at all.
const portalLoadFailedTitle = "We couldn't load your service details";
const portalLoadFailedBody =
    'Check your internet connection, then tap "Try again".';

/// Shown when approving or declining a quote did not go through.
const portalQuoteSaveFailed =
    "We couldn't save your answer just now. Please try again in a moment. "
    'If it keeps happening, contact your service provider.';

/// Shown when a review did not go through.
const portalReviewSendFailed =
    "We couldn't send your review just now. Please try again in a moment.";
