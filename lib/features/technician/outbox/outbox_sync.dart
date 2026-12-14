import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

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
    if (state == AppLifecycleState.resumed) _drain();
  }

  void _drain() {
    if (!mounted) return;
    unawaited(ref.read(jobOutboxProvider.notifier).drain());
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
