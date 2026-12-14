import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../providers/technician_read_refresh.dart';
import 'job_outbox.dart';
import 'job_outbox_provider.dart';

/// How often waiting writes are retried while the queue is not empty.
const Duration kOutboxSyncInterval = Duration(seconds: 30);

/// Task 1.13b2 — decides WHEN the outbox tries to send. Wrap the whole app in
/// it (`MaterialApp.router(builder: ...)`) so it lives as long as the app.
///
/// Triggers: app start, app resume, a signed-in account appearing (its saved
/// queue is read then), and every [kOutboxSyncInterval] while something is
/// waiting. The fourth trigger from the task — right after a direct send —
/// lives in `TechnicianWrites`.
///
/// Task 1.13c-2b: it also refreshes the technician reads (see
/// [invalidateTechnicianReads]) on app resume, so a saved-copy banner clears
/// once signal is back, and when a drain it ran empties the queue, so screens
/// show the server's view of the replayed writes. Drains started elsewhere
/// (after a direct send) do not refresh; their screens refresh themselves.
class OutboxSync extends ConsumerStatefulWidget {
  const OutboxSync({super.key, required this.child});

  final Widget child;

  @override
  ConsumerState<OutboxSync> createState() => _OutboxSyncState();
}

class _OutboxSyncState extends ConsumerState<OutboxSync>
    with WidgetsBindingObserver {
  Timer? _timer;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    // After the first frame, so the provider (and its disk read) exists.
    WidgetsBinding.instance.addPostFrameCallback((_) => _drain());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _timer?.cancel();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      _refreshReads();
      _drain();
    }
  }

  void _refreshReads() {
    if (!mounted) return;
    invalidateTechnicianReads(ref.invalidate);
  }

  void _drain() {
    if (!mounted) return;
    unawaited(_drainAndRefresh());
  }

  /// Sends what is waiting; when that empties the queue, refreshes the reads.
  /// Waits for the saved queue to be read first, so "was something waiting"
  /// is answered correctly at app start.
  Future<void> _drainAndRefresh() async {
    final outbox = ref.read(jobOutboxProvider.notifier);
    await outbox.ready;
    if (!mounted || !outbox.mounted) return;
    final hadWaiting = outbox.pendingCount > 0;
    await outbox.drain();
    if (!mounted || !outbox.mounted) return;
    if (hadWaiting && outbox.pendingCount == 0) _refreshReads();
  }

  void _keepTimerWhile(bool somethingIsWaiting) {
    if (!somethingIsWaiting) {
      _timer?.cancel();
      _timer = null;
    } else {
      _timer ??= Timer.periodic(kOutboxSyncInterval, (_) => _drain());
    }
  }

  @override
  Widget build(BuildContext context) {
    ref.listen<OutboxState>(
      jobOutboxProvider,
      (_, next) => _keepTimerWhile(next.pendingCount > 0),
    );
    // A different account signed in: its saved queue gets its own first try.
    ref.listen<JobOutbox>(
      jobOutboxProvider.notifier,
      (_, next) => unawaited(next.drain()),
    );
    return widget.child;
  }
}
