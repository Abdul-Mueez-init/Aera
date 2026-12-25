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

/// A clock time such as `9:00 AM`. Built by hand (not with `DateFormat`) so
/// the text is the same on every device and locale.
String portalTime(DateTime value) {
  final hour = value.hour % 12 == 0 ? 12 : value.hour % 12;
  final minute = value.minute.toString().padLeft(2, '0');
  return '$hour:$minute ${value.hour < 12 ? 'AM' : 'PM'}';
}

/// An appointment window in plain words, e.g.
/// `Jan 5, 2027, 9:00 AM to 11:00 AM`. A window that ends on another day
/// names both days. An [end] that is missing or not after [start] is left out.
String portalAppointment(DateTime start, DateTime? end) {
  final from = '${portalDate(start)}, ${portalTime(start)}';
  if (end == null || !end.isAfter(start)) return from;
  final sameDay =
      start.year == end.year &&
      start.month == end.month &&
      start.day == end.day;
  final to = sameDay
      ? portalTime(end)
      : '${portalDate(end)}, ${portalTime(end)}';
  return '$from to $to';
}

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

/// Request intake and conversation: fixed homeowner messages.
const portalRequestSubmitFailed =
    "We couldn't send your request just now. Please try again in a moment.";
const portalRequestAddressRequired = 'Enter a street address and city.';
const portalRequestChooseAddress = 'Choose a service address.';
const portalRequestMessageSendFailed =
    "We couldn't send your message just now. Please try again in a moment.";

/// Appointment proposal messages.
const portalProposalPickFailed =
    "We couldn't save that appointment time. Please choose a time and try again.";
const portalProposalConfirmFailed =
    "We couldn't confirm your appointment just now. Please try again in a moment.";
const portalProposalDepositUnpaid =
    "Please pay your deposit first, then confirm your time. If you don't see the deposit under Invoices yet, contact your service provider.";
const portalProposalExpired =
    'These appointment options are no longer available. Contact your service provider for new times.';
const portalProposalNoTimes =
    'There are no appointment times to choose from yet. Check back soon.';
const portalProposalTimeUnavailable = 'Time to be confirmed';

/// Workspace lists: what each empty tab says.
const portalNoRequestsYet =
    'You have no requests yet. Tap "New request" to ask for service.';
const portalNoQuotesYet =
    'You have no quotes yet. When your service provider sends one, it will '
    'appear here.';
const portalNoJobsYet =
    'You have no jobs yet. Once a visit is booked, it will appear here.';
const portalNoInvoicesYet =
    'You have no invoices yet. When your service provider sends one, it will '
    'appear here.';

/// Job page: appointment and the "different time" request.
const portalAppointmentUnknown =
    "We'll confirm your appointment time soon.";
const portalRescheduleSent = 'Your request for a different time was sent.';
const portalRescheduleSendFailed =
    "We couldn't send your request just now. Please try again in a moment.";

/// Live tracking on a job that is on the way.
const portalTrackingLoading = "Checking your technician's location…";
const portalTrackingUnavailable =
    "We can't show your technician's location right now.";
const portalTrackingStale =
    "We're waiting for a fresh location from your technician.";

/// Homeowner words for a job status. Same words as the job page.
String portalJobStatusWords(String status) {
  switch (status) {
    case 'COMPLETED':
      return 'Completed';
    case 'CANCELLED':
      return 'Cancelled';
    case 'IN_PROGRESS':
      return 'Work in progress';
    case 'WAITING_PARTS':
      return 'Waiting for parts';
    case 'EN_ROUTE':
      return 'Technician on the way';
    case 'SCHEDULED':
      return 'Scheduled';
    case 'QUOTING':
      return 'Preparing your quote';
    case 'NEW':
    default:
      return 'Not scheduled yet';
  }
}

/// Homeowner words for a quote status. Same words as the job page.
String portalQuoteStatusWords(String status) {
  switch (status) {
    case 'SENT':
      return 'Needs your answer';
    case 'APPROVED':
      return 'Approved';
    case 'DECLINED':
      return 'Declined';
    case 'EXPIRED':
      return 'Expired';
    default:
      return 'Closed';
  }
}

/// Homeowner words for a service request status.
String portalRequestStatusWords(String status) {
  switch (status) {
    case 'NEEDS_INFO':
      return 'More info needed';
    case 'QUOTING':
      return 'Preparing your quote';
    case 'QUOTED':
      return 'Quote ready';
    case 'ACCEPTED':
      return 'Quote approved';
    case 'DECLINED':
      return 'Declined';
    case 'EXPIRED':
      return 'Expired';
    case 'CANCELLED':
      return 'Cancelled';
    case 'CLOSED':
      return 'Closed';
    case 'SUBMITTED':
    default:
      return 'Received';
  }
}

/// When the technician should arrive. [eta] is the minutes the API sent;
/// anything that is not a number of minutes falls back to a plain sentence.
String portalArrivalWords(Object? eta) {
  if (eta is! num || eta.isNaN || eta.isInfinite || eta < 0) {
    return 'Your technician is on the way.';
  }
  final minutes = eta.round();
  if (minutes == 0) return 'Your technician is almost there.';
  if (minutes == 1) return 'Your technician should arrive in about 1 minute.';
  return 'Your technician should arrive in about $minutes minutes.';
}

/// The line shown once a review has been sent. [rating] is what the API
/// stored; an unreadable rating still gets a plain thank-you.
String portalReviewSubmittedWords(Object? rating) {
  final stars = int.tryParse(rating?.toString() ?? '');
  if (stars == null || stars < 1 || stars > 5) {
    return 'Thanks — your review was sent.';
  }
  return 'Thanks — you rated this service $stars out of 5.';
}
