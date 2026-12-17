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

/// Reads an amount in minor units that the API may send as a number or as a
/// numeric string. Anything unreadable is 0. Display only.
int portalMinorAmount(Object? value) =>
    int.tryParse(value?.toString() ?? '') ?? 0;

/// Parses an ISO date from the API into local time, or null when it is
/// missing or unreadable, so a raw timestamp is never shown to a homeowner.
DateTime? portalParseDate(Object? value) {
  final text = value?.toString() ?? '';
  if (text.isEmpty) return null;
  return DateTime.tryParse(text)?.toLocal();
}

/// A quantity without trailing zeros: `1`, `2`, `1.5` (never `1.00`).
String portalQuantity(Object? value) {
  final number = num.tryParse(value?.toString() ?? '');
  if (number == null) return '1';
  if (number == number.roundToDouble()) return number.round().toString();
  return number.toString();
}

/// Homeowner words for an invoice status. Same words as the job page.
String portalInvoiceStatusWords(String status) {
  switch (status) {
    case 'PAID':
      return 'Paid';
    case 'PARTIALLY_PAID':
      return 'Partly paid';
    case 'OVERDUE':
      return 'Overdue';
    case 'VOID':
      return 'Cancelled';
    case 'ISSUED':
    default:
      return 'Payment due';
  }
}

/// Homeowner words for how a payment was made.
String portalPaymentMethodWords(String? method) {
  switch (method) {
    case 'CASH':
      return 'Cash';
    case 'CARD':
      return 'Card';
    case 'BANK_TRANSFER':
      return 'Bank transfer';
    default:
      return 'Other';
  }
}

/// Homeowner words for the reason a problem was reported on an invoice.
String portalDisputeReasonWords(String? reason) {
  switch (reason) {
    case 'INCORRECT_AMOUNT':
      return 'The amount is wrong';
    case 'DUPLICATE_CHARGE':
      return 'I was charged twice';
    case 'SERVICE_NOT_RENDERED':
      return 'The work was not done';
    case 'GOODS_NOT_RECEIVED':
      return 'I never received the parts or equipment';
    default:
      return 'Something else';
  }
}

/// Where a reported problem stands, in plain words.
String portalDisputeStatusWords(String? status) {
  switch (status) {
    case 'UNDER_REVIEW':
      return 'Being reviewed';
    case 'RESOLVED':
      return 'Resolved';
    case 'OPEN':
    default:
      return 'Received';
  }
}

/// What the team decided about a reported problem, or null when there is no
/// decision to show yet.
String? portalDisputeResolutionWords(String? resolution) {
  switch (resolution) {
    case 'UPHELD':
      return 'The invoice stays as it was';
    case 'ADJUSTED':
      return 'The invoice was adjusted';
    case 'REFUNDED':
      return 'You were refunded';
    default:
      return null;
  }
}

/// Shown after the customer approves or declines a quote.
const portalQuoteApproved = 'Thanks — you approved this quote.';
const portalQuoteDeclined = 'You declined this quote.';

/// Question to the service provider about a quote.
const portalQuestionSent = 'Your question was sent.';
const portalQuestionSendFailed =
    "We couldn't send your question just now. Please try again in a moment.";

/// Invoice sheet: checkout, payment state, reported problems, receipts.
const portalCheckoutFailed =
    "We couldn't start checkout just now. Please try again in a moment.";
const portalInvoicePaymentPending =
    "Your payment isn't finished yet. Complete it on the checkout page to "
    'confirm.';
const portalInvoiceCheckoutExpired =
    'Your checkout timed out. Start a new payment below.';
const portalInvoicePaymentFailed =
    "Your payment didn't go through. Please try again.";
const portalDisputeSent =
    'Thanks — we got your report. Our team will review it.';
const portalDisputeSendFailed =
    "We couldn't send your report just now. Please try again in a moment.";
const portalReceiptLoadFailed =
    "We couldn't load your receipt just now. Please try again in a moment.";
