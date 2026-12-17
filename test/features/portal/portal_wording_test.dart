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
      ];
      for (final sentence in sentences) {
        expect(sentence.endsWith('.'), isTrue, reason: sentence);
        expect(RegExp('[A-Z]{2,}').hasMatch(sentence), isFalse, reason: sentence);
        expect(sentence.contains('_'), isFalse, reason: sentence);
      }
    });
  });
}
