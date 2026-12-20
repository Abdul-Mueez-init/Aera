import 'dart:async';

import 'package:http/http.dart' as http;

import '../../core/network/api_response.dart';
import '../support/support_copy.dart';
import 'data/accounting_repository.dart';

/// What the owner was doing when something went wrong.
enum AccountingAction { connect, disconnect, sync }

/// Every user-facing word on the Accounting screen lives here, so the
/// wording can be reviewed in one place and tested without a widget tree.
///
/// Rules this file keeps: no provider enum names (`QUICKBOOKS_ONLINE`), no
/// run IDs, no HTTP status codes and no server error text ever reach the
/// owner. "Sync" is explained in [intro] before the "Sync now" button
/// appears.
class AccountingCopy {
  AccountingCopy._();

  // ---- entry point and screen ---------------------------------------------

  static const String screenTitle = 'Accounting';
  static const String moreTileSubtitle = 'Connect QuickBooks or Xero';

  /// First mention of "sync": explains it in plain words.
  static const String intro =
      'Connect your accounting app and Aera will copy your customers, '
      'invoices and payments into it. Tap “Sync now” whenever you want '
      'the latest copied across.';

  // ---- cards ----------------------------------------------------------------

  /// One plain sentence per app. See the report: this deliberately does not
  /// say "Nothing is changed in …", because the copy writes into the app.
  static String blurb(AccountingProvider provider) =>
      "We'll copy your customers, invoices and payments from Aera into "
      '${provider.label}. We never delete anything in ${provider.label}.';

  static String statusLabel(AccountingConnectionStatus? status) =>
      switch (status) {
        AccountingConnectionStatus.connected => 'Connected',
        AccountingConnectionStatus.error => 'Needs reconnecting',
        _ => 'Not connected',
      };

  static String needsReconnecting(AccountingProvider provider) =>
      '${provider.label} needs reconnecting';

  static const String connectButton = 'Connect';
  static const String reconnectButton = 'Reconnect';
  static const String syncButton = 'Sync now';
  static const String disconnectButton = 'Disconnect';

  static const String copying = 'Copying your records…';
  static const String notCopiedYet =
      'Nothing copied yet. Tap “Sync now” to copy your records across.';
  static const String finishInBrowser =
      'Finish connecting in your browser, then come back here.';

  // ---- disconnect dialog ----------------------------------------------------

  static String disconnectTitle(AccountingProvider provider) =>
      'Disconnect ${provider.label}?';

  static String disconnectBody(AccountingProvider provider) =>
      'Aera will stop copying your records to ${provider.label}. '
      'Everything already in ${provider.label} stays as it is, and you can '
      'connect again any time.';

  static const String cancelButton = 'Cancel';

  static String disconnected(AccountingProvider provider) =>
      '${provider.label} is disconnected.';

  // ---- loading / error ------------------------------------------------------

  static const String loadFailedTitle =
      "We couldn't load your accounting details.";
  static const String loadFailedHint = 'Check your connection and try again.';
  static const String retryButton = 'Try again';

  static const String cannotOpenBrowser =
      "We couldn't open your browser. Please try again.";

  // ---- sync results ---------------------------------------------------------

  static String _records(int count) =>
      count == 1 ? '1 record' : '$count records';

  /// The plain result of one run.
  static String syncResult(SyncRun run) {
    switch (run.status) {
      case SyncRunStatus.running:
        return copying;
      case SyncRunStatus.succeeded:
        if (run.createdCount > 0) {
          final copied =
              'Copied ${run.createdCount} new '
              '${run.createdCount == 1 ? 'record' : 'records'}';
          return run.updatedCount > 0
              ? '$copied and updated ${run.updatedCount}'
              : copied;
        }
        if (run.updatedCount > 0) {
          return 'Updated ${_records(run.updatedCount)}';
        }
        return 'Everything is already up to date';
      case SyncRunStatus.partial:
      case SyncRunStatus.failed:
        const retry = "We'll try again next time you tap “Sync now”.";
        if (run.failedCount > 0) {
          return "Some records couldn't be copied (${run.failedCount}). "
              '$retry';
        }
        return "Your records couldn't be copied this time. $retry";
    }
  }

  /// "Last synced today 9:41 PM — Copied 3 new records". Falls back to the
  /// connection's own time when no run is on record.
  static String lastSyncedLine({
    required DateTime now,
    SyncRun? run,
    DateTime? connectionLastSyncAt,
  }) {
    final finishedAt = run?.finishedAt;
    if (run != null && finishedAt != null) {
      final prefix = run.status == SyncRunStatus.failed
          ? 'Last tried'
          : 'Last synced';
      return '$prefix ${when(finishedAt, now)} — ${syncResult(run)}';
    }
    if (connectionLastSyncAt != null) {
      return 'Last synced ${when(connectionLastSyncAt, now)}';
    }
    return notCopiedYet;
  }

  // ---- time -------------------------------------------------------------------

  static const List<String> _months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];

  /// "today 9:41 PM", "yesterday 9:41 PM", "Dec 3, 9:41 PM", or with the
  /// year when it is not this year. Both arguments are local times. Written
  /// by hand (not intl) so the text is identical on every device.
  static String when(DateTime moment, DateTime now) {
    final hour12 = moment.hour % 12 == 0 ? 12 : moment.hour % 12;
    final minutes = moment.minute.toString().padLeft(2, '0');
    final clock = '$hour12:$minutes ${moment.hour >= 12 ? 'PM' : 'AM'}';

    // Calendar-day arithmetic in UTC so a daylight-saving change can never
    // turn "yesterday" into "today".
    final daysAgo = DateTime.utc(
      now.year,
      now.month,
      now.day,
    ).difference(DateTime.utc(moment.year, moment.month, moment.day)).inDays;
    if (daysAgo <= 0) return 'today $clock';
    if (daysAgo == 1) return 'yesterday $clock';
    final date = '${_months[moment.month - 1]} ${moment.day}';
    return moment.year == now.year
        ? '$date, $clock'
        : '$date, ${moment.year}, $clock';
  }

  // ---- errors -----------------------------------------------------------------

  /// Plain words for anything that can go wrong. The server's own message,
  /// status code and error code are never shown.
  static String errorMessage(
    Object error, {
    required AccountingProvider provider,
    required AccountingAction action,
  }) {
    if (error is ApiException) {
      if (error.code == 'ACCOUNTING_NOT_CONFIGURED' ||
          (action == AccountingAction.connect && error.statusCode == 503)) {
        return "Connecting ${provider.label} isn't set up for your account "
            'yet. Please email ${SupportCopy.email}.';
      }
      switch (error.code) {
        case 'ACCOUNTING_SYNC_RUN_IN_PROGRESS':
          return 'Your records are already being copied. '
              'Check back in a minute.';
        case 'ACCOUNTING_CONNECTION_NOT_CONNECTED':
          return needsReconnecting(provider);
        case 'ACCOUNTING_CONNECTION_NOT_FOUND':
          return "${provider.label} isn't connected.";
      }
      if (error.statusCode == 403) return 'Only the owner can do this.';
      if (error.statusCode == 429 || error.code == 'RATE_LIMITED') {
        return 'Too many tries. Wait a few minutes, then try again.';
      }
    } else if (error is TimeoutException) {
      return action == AccountingAction.sync
          ? 'This is taking longer than usual. Check back in a few minutes.'
          : 'That took too long. Please try again.';
    } else if (error is http.ClientException) {
      return "We couldn't reach Aera. Check your connection and try again.";
    }
    return 'Something went wrong. Please try again.';
  }
}
