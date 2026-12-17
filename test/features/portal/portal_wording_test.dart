import 'package:aera/features/portal/portal_wording.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('portal wording helpers', () {
    test('money is read from numbers or strings and shown in dollars', () {
      expect(portalMinorAmount('125050'), 125050);
      expect(portalMinorAmount(8000), 8000);
      expect(portalMinorAmount(null), 0);
      expect(portalMinorAmount('abc'), 0);
      expect(portalMoney(125050, 'USD'), '\$1,250.50');
      expect(portalMoney(125050, ''), '\$1,250.50');
    });

    test('dates parse to local time and never fall back to raw text', () {
      final parsed = portalParseDate('2027-01-05T12:00:00');
      expect(parsed, isNotNull);
      expect(portalDate(parsed!), 'Jan 5, 2027');
      expect(portalParseDate('not a date'), isNull);
      expect(portalParseDate(''), isNull);
      expect(portalParseDate(null), isNull);
    });

    test('quantities drop trailing zeros', () {
      expect(portalQuantity('1.00'), '1');
      expect(portalQuantity(2), '2');
      expect(portalQuantity('1.50'), '1.5');
      expect(portalQuantity(null), '1');
      expect(portalQuantity('x'), '1');
    });

    test('invoice status and payment method use homeowner words', () {
      expect(portalInvoiceStatusWords('PAID'), 'Paid');
      expect(portalInvoiceStatusWords('PARTIALLY_PAID'), 'Partly paid');
      expect(portalInvoiceStatusWords('OVERDUE'), 'Overdue');
      expect(portalInvoiceStatusWords('VOID'), 'Cancelled');
      expect(portalInvoiceStatusWords('ISSUED'), 'Payment due');
      expect(portalInvoiceStatusWords('SOMETHING_NEW'), 'Payment due');
      expect(portalPaymentMethodWords('CASH'), 'Cash');
      expect(portalPaymentMethodWords('CARD'), 'Card');
      expect(portalPaymentMethodWords('BANK_TRANSFER'), 'Bank transfer');
      expect(portalPaymentMethodWords('SOMETHING_NEW'), 'Other');
    });

    test('reported-problem words cover every reason, status and decision', () {
      expect(portalDisputeReasonWords('INCORRECT_AMOUNT'), 'The amount is wrong');
      expect(portalDisputeReasonWords('DUPLICATE_CHARGE'), 'I was charged twice');
      expect(
        portalDisputeReasonWords('SERVICE_NOT_RENDERED'),
        'The work was not done',
      );
      expect(
        portalDisputeReasonWords('GOODS_NOT_RECEIVED'),
        'I never received the parts or equipment',
      );
      expect(portalDisputeReasonWords('OTHER'), 'Something else');
      expect(portalDisputeReasonWords(null), 'Something else');
      expect(portalDisputeStatusWords('OPEN'), 'Received');
      expect(portalDisputeStatusWords('UNDER_REVIEW'), 'Being reviewed');
      expect(portalDisputeStatusWords('RESOLVED'), 'Resolved');
      expect(portalDisputeResolutionWords('UPHELD'), isNotNull);
      expect(portalDisputeResolutionWords('ADJUSTED'), isNotNull);
      expect(portalDisputeResolutionWords('REFUNDED'), 'You were refunded');
      expect(portalDisputeResolutionWords(null), isNull);
      expect(portalDisputeResolutionWords('SOMETHING_NEW'), isNull);
    });

    test('fixed sentences are plain and contain no raw codes', () {
      const sentences = [
        portalQuoteApproved,
        portalQuoteDeclined,
        portalQuestionSent,
        portalQuestionSendFailed,
        portalCheckoutFailed,
        portalInvoicePaymentPending,
        portalInvoiceCheckoutExpired,
        portalInvoicePaymentFailed,
        portalDisputeSent,
        portalDisputeSendFailed,
        portalReceiptLoadFailed,
        portalReviewSendFailed,
        portalNoRequestsYet,
        portalNoQuotesYet,
        portalNoJobsYet,
        portalNoInvoicesYet,
        portalAppointmentUnknown,
        portalRescheduleSent,
        portalRescheduleSendFailed,
        portalTrackingUnavailable,
        portalTrackingStale,
      ];
      for (final sentence in sentences) {
        expect(sentence.endsWith('.'), isTrue, reason: sentence);
        expect(RegExp('[A-Z]{2,}').hasMatch(sentence), isFalse, reason: sentence);
        expect(sentence.contains('_'), isFalse, reason: sentence);
      }
    });

    test('times use a 12-hour clock with AM and PM', () {
      expect(portalTime(DateTime(2027, 1, 5, 0, 0)), '12:00 AM');
      expect(portalTime(DateTime(2027, 1, 5, 9, 5)), '9:05 AM');
      expect(portalTime(DateTime(2027, 1, 5, 12, 0)), '12:00 PM');
      expect(portalTime(DateTime(2027, 1, 5, 23, 59)), '11:59 PM');
    });

    test('an appointment reads as a date and a plain time window', () {
      final start = DateTime(2027, 1, 5, 9, 0);
      expect(
        portalAppointment(start, DateTime(2027, 1, 5, 11, 0)),
        'Jan 5, 2027, 9:00 AM to 11:00 AM',
      );
      expect(
        portalAppointment(
          DateTime(2027, 1, 5, 22, 0),
          DateTime(2027, 1, 6, 1, 30),
        ),
        'Jan 5, 2027, 10:00 PM to Jan 6, 2027, 1:30 AM',
      );
      expect(portalAppointment(start, null), 'Jan 5, 2027, 9:00 AM');
      expect(portalAppointment(start, start), 'Jan 5, 2027, 9:00 AM');
      expect(
        portalAppointment(start, DateTime(2027, 1, 5, 8, 0)),
        'Jan 5, 2027, 9:00 AM',
      );
    });

    test('job, quote and request statuses use homeowner words', () {
      expect(portalJobStatusWords('EN_ROUTE'), 'Technician on the way');
      expect(portalJobStatusWords('WAITING_PARTS'), 'Waiting for parts');
      expect(portalJobStatusWords('IN_PROGRESS'), 'Work in progress');
      expect(portalJobStatusWords('SCHEDULED'), 'Scheduled');
      expect(portalJobStatusWords('QUOTING'), 'Preparing your quote');
      expect(portalJobStatusWords('COMPLETED'), 'Completed');
      expect(portalJobStatusWords('CANCELLED'), 'Cancelled');
      expect(portalJobStatusWords('NEW'), 'Not scheduled yet');
      expect(portalJobStatusWords('SOMETHING_NEW'), 'Not scheduled yet');
      expect(portalQuoteStatusWords('SENT'), 'Needs your answer');
      expect(portalQuoteStatusWords('APPROVED'), 'Approved');
      expect(portalQuoteStatusWords('DECLINED'), 'Declined');
      expect(portalQuoteStatusWords('EXPIRED'), 'Expired');
      expect(portalQuoteStatusWords('SOMETHING_NEW'), 'Closed');
      expect(portalRequestStatusWords('SUBMITTED'), 'Received');
      expect(portalRequestStatusWords('NEEDS_INFO'), 'More info needed');
      expect(portalRequestStatusWords('QUOTING'), 'Preparing your quote');
      expect(portalRequestStatusWords('QUOTED'), 'Quote ready');
      expect(portalRequestStatusWords('ACCEPTED'), 'Quote approved');
      expect(portalRequestStatusWords('DECLINED'), 'Declined');
      expect(portalRequestStatusWords('EXPIRED'), 'Expired');
      expect(portalRequestStatusWords('CANCELLED'), 'Cancelled');
      expect(portalRequestStatusWords('CLOSED'), 'Closed');
      expect(portalRequestStatusWords('SOMETHING_NEW'), 'Received');
      expect(portalRequestStatusWords(''), 'Received');
    });

    test('arrival and review wording never show raw numbers or codes', () {
      const in12 = 'Your technician should arrive in about 12 minutes.';
      const onTheWay = 'Your technician is on the way.';
      expect(portalArrivalWords(12), in12);
      expect(portalArrivalWords(11.6), in12);
      expect(
        portalArrivalWords(1),
        'Your technician should arrive in about 1 minute.',
      );
      expect(portalArrivalWords(0), 'Your technician is almost there.');
      expect(portalArrivalWords(null), onTheWay);
      expect(portalArrivalWords('soon'), onTheWay);
      expect(portalArrivalWords(-5), onTheWay);
      expect(portalArrivalWords(double.nan), onTheWay);

      const thanks = 'Thanks — your review was sent.';
      expect(
        portalReviewSubmittedWords(4),
        'Thanks — you rated this service 4 out of 5.',
      );
      expect(
        portalReviewSubmittedWords('5'),
        'Thanks — you rated this service 5 out of 5.',
      );
      expect(portalReviewSubmittedWords(null), thanks);
      expect(portalReviewSubmittedWords(9), thanks);
    });
  });
}
