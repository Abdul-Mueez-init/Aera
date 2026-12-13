import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../core/network/api_response.dart';
import '../../core/theme/aera_colors.dart';
import '../../core/theme/aera_typography.dart';
import '../../core/widgets/aera_button.dart';
import '../../core/widgets/aera_card.dart';
import '../../core/widgets/aera_status_chip.dart';
import 'accounting_copy.dart';
import 'data/accounting_repository.dart';
import 'providers/accounting_provider.dart';

enum _Activity { connecting, syncing, disconnecting }

/// Lets the OWNER connect QuickBooks or Xero, copy records across and
/// disconnect. Owner-only: the entry point is hidden for other roles, the
/// route guard turns them away, and every endpoint is OWNER-only on the
/// server.
class AccountingScreen extends ConsumerStatefulWidget {
  const AccountingScreen({super.key});

  @override
  ConsumerState<AccountingScreen> createState() => _AccountingScreenState();
}

class _AccountingScreenState extends ConsumerState<AccountingScreen>
    with WidgetsBindingObserver {
  /// What each app's card is busy doing. At most one thing per app.
  final Map<AccountingProvider, _Activity> _activity = {};

  /// Apps whose connect page was just opened in the browser.
  final Set<AccountingProvider> _awaitingBrowser = {};

  /// Inline problems, per app. Cleared when the owner tries again.
  final Map<AccountingProvider, String> _notices = {};

  /// The run that "Sync now" just returned, so its result shows immediately
  /// even if the run history cannot be reloaded.
  final Map<AccountingProvider, SyncRun> _finishedRuns = {};

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  /// Coming back from the browser: reload so a new connection shows up
  /// without the owner pulling to refresh.
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state != AppLifecycleState.resumed) return;
    setState(_awaitingBrowser.clear);
    ref.invalidate(accountingOverviewProvider);
  }

  // ---- actions ----------------------------------------------------------------

  Future<void> _connect(AccountingProvider provider) async {
    if (_activity.containsKey(provider)) return;
    setState(() {
      _activity[provider] = _Activity.connecting;
      _notices.remove(provider);
      _awaitingBrowser.remove(provider);
    });

    String? notice;
    var opened = false;
    try {
      final url = await ref
          .read(accountingRepositoryProvider)
          .startConnect(provider);
      final uri = Uri.tryParse(url);
      if (uri == null || uri.scheme != 'https') {
        notice = AccountingCopy.cannotOpenBrowser;
      } else {
        try {
          opened = await ref.read(externalUrlOpenerProvider)(uri);
        } catch (_) {
          opened = false;
        }
        if (!opened) notice = AccountingCopy.cannotOpenBrowser;
      }
    } catch (error) {
      notice = AccountingCopy.errorMessage(
        error,
        provider: provider,
        action: AccountingAction.connect,
      );
    }

    if (!mounted) return;
    setState(() {
      _activity.remove(provider);
      if (opened) _awaitingBrowser.add(provider);
      if (notice != null) _notices[provider] = notice;
    });
  }

  Future<void> _sync(AccountingProvider provider) async {
    if (_activity.containsKey(provider)) return;
    setState(() {
      _activity[provider] = _Activity.syncing;
      _notices.remove(provider);
    });

    SyncRun? run;
    String? notice;
    try {
      run = await ref.read(accountingRepositoryProvider).syncNow(provider);
    } catch (error) {
      notice = AccountingCopy.errorMessage(
        error,
        provider: provider,
        action: AccountingAction.sync,
      );
    }

    if (!mounted) return;
    setState(() {
      _activity.remove(provider);
      if (run != null) _finishedRuns[provider] = run;
      if (notice != null) _notices[provider] = notice;
    });
    // Always reload: a refused sync usually means the connection changed.
    ref.invalidate(accountingOverviewProvider);
  }

  Future<void> _disconnect(AccountingProvider provider) async {
    if (_activity.containsKey(provider)) return;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text(AccountingCopy.disconnectTitle(provider)),
        content: Text(AccountingCopy.disconnectBody(provider)),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text(AccountingCopy.cancelButton),
          ),
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(true),
            style: TextButton.styleFrom(foregroundColor: AeraColors.danger),
            child: const Text(AccountingCopy.disconnectButton),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;

    setState(() {
      _activity[provider] = _Activity.disconnecting;
      _notices.remove(provider);
    });

    String? notice;
    var disconnected = false;
    try {
      await ref.read(accountingRepositoryProvider).disconnect(provider);
      disconnected = true;
    } on ApiException catch (error) {
      // Already gone on the server: the result is what the owner wanted.
      if (error.statusCode == 404) {
        disconnected = true;
      } else {
        notice = AccountingCopy.errorMessage(
          error,
          provider: provider,
          action: AccountingAction.disconnect,
        );
      }
    } catch (error) {
      notice = AccountingCopy.errorMessage(
        error,
        provider: provider,
        action: AccountingAction.disconnect,
      );
    }

    if (!mounted) return;
    setState(() {
      _activity.remove(provider);
      if (disconnected) {
        _finishedRuns.remove(provider);
        _awaitingBrowser.remove(provider);
      }
      if (notice != null) _notices[provider] = notice;
    });
    ref.invalidate(accountingOverviewProvider);
    if (disconnected) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(AccountingCopy.disconnected(provider))),
      );
    }
  }

  // ---- build --------------------------------------------------------------------

  @override
  Widget build(BuildContext context) {
    final overview = ref.watch(accountingOverviewProvider);
    final now = ref.watch(accountingClockProvider)();
    // Keep showing the last good data while a reload is running or fails.
    final data = overview.valueOrNull;

    return Scaffold(
      backgroundColor: AeraColors.canvas,
      appBar: AppBar(title: const Text(AccountingCopy.screenTitle)),
      body: data == null
          ? overview.when(
              loading: () => const Center(child: CircularProgressIndicator()),
              error: (_, _) => _LoadError(
                onRetry: () => ref.invalidate(accountingOverviewProvider),
              ),
              data: (_) => const SizedBox.shrink(),
            )
          : RefreshIndicator(
              onRefresh: () async {
                ref.invalidate(accountingOverviewProvider);
                try {
                  await ref.read(accountingOverviewProvider.future);
                } catch (_) {
                  // The screen keeps its last good data; nothing to show.
                }
              },
              child: ListView(
                physics: const AlwaysScrollableScrollPhysics(),
                padding: const EdgeInsets.all(16),
                children: [
                  Text(AccountingCopy.intro, style: AeraTypography.bodySm),
                  const SizedBox(height: 16),
                  for (final provider in AccountingProvider.values) ...[
                    _ProviderCard(
                      provider: provider,
                      connection: data.connections[provider],
                      run: _newerRun(
                        _finishedRuns[provider],
                        data.latestRuns[provider],
                      ),
                      activity: _activity[provider],
                      awaitingBrowser: _awaitingBrowser.contains(provider),
                      notice: _notices[provider],
                      now: now,
                      onConnect: () => _connect(provider),
                      onSync: () => _sync(provider),
                      onDisconnect: () => _disconnect(provider),
                    ),
                    const SizedBox(height: 12),
                  ],
                ],
              ),
            ),
    );
  }
}

SyncRun? _newerRun(SyncRun? a, SyncRun? b) {
  if (a == null) return b;
  if (b == null) return a;
  final aTime = a.finishedAt;
  final bTime = b.finishedAt;
  if (aTime == null) return b;
  if (bTime == null) return a;
  return bTime.isAfter(aTime) ? b : a;
}

class _ProviderCard extends StatelessWidget {
  const _ProviderCard({
    required this.provider,
    required this.connection,
    required this.run,
    required this.activity,
    required this.awaitingBrowser,
    required this.notice,
    required this.now,
    required this.onConnect,
    required this.onSync,
    required this.onDisconnect,
  });

  final AccountingProvider provider;
  final AccountingConnection? connection;
  final SyncRun? run;
  final _Activity? activity;
  final bool awaitingBrowser;
  final String? notice;
  final DateTime now;
  final VoidCallback onConnect;
  final VoidCallback onSync;
  final VoidCallback onDisconnect;

  @override
  Widget build(BuildContext context) {
    final status =
        connection?.status ?? AccountingConnectionStatus.disconnected;
    final busy = activity != null;

    return AeraCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(child: Text(provider.label, style: AeraTypography.h3)),
              AeraStatusChip(
                label: AccountingCopy.statusLabel(status),
                type: switch (status) {
                  AccountingConnectionStatus.connected =>
                    AeraStatusType.success,
                  AccountingConnectionStatus.error => AeraStatusType.warning,
                  AccountingConnectionStatus.disconnected =>
                    AeraStatusType.neutral,
                },
                showDot: true,
              ),
            ],
          ),
          const SizedBox(height: 8),
          Text(AccountingCopy.blurb(provider), style: AeraTypography.bodySm),
          const SizedBox(height: 12),
          if (status == AccountingConnectionStatus.error) ...[
            Text(
              AccountingCopy.needsReconnecting(provider),
              style: AeraTypography.bodyMedium.copyWith(
                color: AeraColors.warning,
                fontWeight: FontWeight.w600,
              ),
            ),
            const SizedBox(height: 12),
          ],
          if (status == AccountingConnectionStatus.connected) ...[
            Text(
              AccountingCopy.lastSyncedLine(
                now: now,
                run: run,
                connectionLastSyncAt: connection?.lastSyncAt,
              ),
              style: AeraTypography.bodySm,
            ),
            const SizedBox(height: 12),
          ],
          if (activity == _Activity.syncing) ...[
            const _Progress(text: AccountingCopy.copying),
            const SizedBox(height: 12),
          ],
          if (awaitingBrowser) ...[
            Text(
              AccountingCopy.finishInBrowser,
              style: AeraTypography.bodySm.copyWith(color: AeraColors.info),
            ),
            const SizedBox(height: 12),
          ],
          if (notice != null) ...[
            Text(
              notice!,
              style: AeraTypography.bodySm.copyWith(color: AeraColors.danger),
            ),
            const SizedBox(height: 12),
          ],
          _actions(status, busy),
        ],
      ),
    );
  }

  Widget _actions(AccountingConnectionStatus status, bool busy) {
    switch (status) {
      case AccountingConnectionStatus.connected:
        return Row(
          children: [
            Expanded(
              child: AeraButton(
                text: AccountingCopy.syncButton,
                onPressed: busy ? null : onSync,
              ),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: AeraButton(
                text: AccountingCopy.disconnectButton,
                variant: AeraButtonVariant.outline,
                onPressed: busy ? null : onDisconnect,
                isLoading: activity == _Activity.disconnecting,
              ),
            ),
          ],
        );
      case AccountingConnectionStatus.error:
        return AeraButton(
          text: AccountingCopy.reconnectButton,
          onPressed: busy ? null : onConnect,
          isLoading: activity == _Activity.connecting,
        );
      case AccountingConnectionStatus.disconnected:
        return AeraButton(
          text: AccountingCopy.connectButton,
          onPressed: busy ? null : onConnect,
          isLoading: activity == _Activity.connecting,
        );
    }
  }
}

class _Progress extends StatelessWidget {
  const _Progress({required this.text});

  final String text;

  @override
  Widget build(BuildContext context) {
    return Row(
      children: [
        const SizedBox(
          width: 16,
          height: 16,
          child: CircularProgressIndicator(strokeWidth: 2),
        ),
        const SizedBox(width: 10),
        Expanded(child: Text(text, style: AeraTypography.bodySm)),
      ],
    );
  }
}

class _LoadError extends StatelessWidget {
  const _LoadError({required this.onRetry});

  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const Icon(
              Icons.cloud_off_outlined,
              size: 36,
              color: AeraColors.inkSoft,
            ),
            const SizedBox(height: 12),
            Text(
              AccountingCopy.loadFailedTitle,
              textAlign: TextAlign.center,
              style: AeraTypography.bodyMedium,
            ),
            const SizedBox(height: 4),
            Text(
              AccountingCopy.loadFailedHint,
              textAlign: TextAlign.center,
              style: AeraTypography.bodySm,
            ),
            const SizedBox(height: 16),
            AeraButton(
              text: AccountingCopy.retryButton,
              isFullWidth: false,
              onPressed: onRetry,
            ),
          ],
        ),
      ),
    );
  }
}
