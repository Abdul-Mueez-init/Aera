import 'package:flutter/material.dart';
import 'package:intl/intl.dart';
import '../../../core/theme/aera_colors.dart';
import '../../../core/theme/aera_spacing.dart';
import '../../../core/theme/aera_typography.dart';
import '../../../core/widgets/aera_card.dart';
import '../data/quotes_repository.dart';

/// Plain words for each outcome; an unknown one is shown as sent.
String followUpOutcomeLabel(String outcome) => switch (outcome) {
  'INTERESTED' => 'Interested',
  'DECLINED' => 'Said no',
  'CALLBACK_LATER' => 'Asked for a call later',
  'NO_ANSWER' => 'No answer',
  'WRONG_NUMBER' => 'Wrong number',
  'DO_NOT_CALL' => 'Asked not to be called',
  _ => outcome.replaceAll('_', ' '),
};

/// Follow-up calls on one quote, in the order the server sends them.
class QuoteFollowUpHistoryCard extends StatelessWidget {
  const QuoteFollowUpHistoryCard({super.key, required this.attempts});

  final List<QuoteFollowUpAttempt> attempts;

  @override
  Widget build(BuildContext context) {
    return AeraCard(
      padding: const EdgeInsets.all(AeraSpacing.s4),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            'Follow-up calls',
            style: AeraTypography.h3.copyWith(fontSize: 15),
          ),
          for (final attempt in attempts) ...[
            const SizedBox(height: AeraSpacing.s3),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Expanded(
                  child: Text(
                    followUpOutcomeLabel(attempt.outcome),
                    style: AeraTypography.bodyMedium.copyWith(
                      color: attempt.outcome == 'DO_NOT_CALL'
                          ? AeraColors.danger
                          : AeraColors.ink,
                    ),
                  ),
                ),
                const SizedBox(width: AeraSpacing.s2),
                Text(
                  DateFormat('MMM d, h:mm a').format(attempt.recordedAt),
                  style: AeraTypography.label.copyWith(
                    color: AeraColors.outline,
                  ),
                ),
              ],
            ),
            if (attempt.note != null) ...[
              const SizedBox(height: AeraSpacing.s1),
              Text(attempt.note!, style: AeraTypography.bodySm),
            ],
          ],
        ],
      ),
    );
  }
}
