import 'dart:async';
import 'dart:io' show IOException;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:http/http.dart' as http;
import '../../../core/network/api_response.dart';
import 'outbox_item.dart';
import 'outbox_store.dart';

/// Task 1.13b — on-device outbox for job execution writes.
///
/// Every covered write goes through [JobOutbox.submit]. It gets its
/// idempotency key and is saved to disk BEFORE the first network attempt, so
/// a write whose answer the phone never saw (timeout, signal lost mid-request)
/// can be replayed later with the same key and the server will not run it
/// twice.
///
/// Rules (all covered by `job_outbox_test.dart`):
///  * Only network-level failures queue a write. A server answer on the first
///    attempt is rethrown so the screen can show it exactly as it does today.
///  * Replay is strictly in queue order. A write submitted while earlier
///    writes for the same job are still waiting queues behind them.
///  * Network failure stops the replay and keeps everything; 409 in-progress
///    and 401/408/429/5xx stop it and back off; a deterministic rejection
///    (including a stored 422, which is a rejection, not a success) marks that
///    item failed and replay carries on with the rest.
///  * Items older than the server's 7-day key window are never sent again:
///    they become failed/expired for the technician to review.

/// What the technician is told when a write is saved instead of sent.
const String kSavedOnPhoneMessage =
    "Saved on your phone — will send when you're back online.";

/// The server keeps idempotency keys for 7 days from the first attempt. The
/// client only knows when the item was queued (never earlier than that first
/// attempt), so one hour is shaved off to stay on the safe side.
const Duration kOutboxMaxAge = Duration(hours: 7 * 24 - 1);

/// "3 updates waiting to send". Empty when nothing is waiting.
String pendingUpdatesLabel(int count) {
  if (count <= 0) return '';
  return count == 1
      ? '1 update waiting to send'
      : '$count updates waiting to send';
}

/// Wait before the next replay after the [attempts]-th attempt that ended
/// without a verdict: 5s, 15s, 45s, 2m15s, then 5 minutes.
Duration outboxBackoff(int attempts) {
  const cap = Duration(minutes: 5);
  if (attempts <= 0) return Duration.zero;
  var delay = const Duration(seconds: 5);
  for (var i = 1; i < attempts; i++) {
    delay *= 3;
    if (delay >= cap) return cap;
  }
  return delay;
}

/// What a failed send means for the queue.
enum OutboxErrorKind {
  /// The server did accept the write (2xx) but the reply was unreadable.
  accepted,

  /// The request may not have reached the server. Keep, retry on reconnect.
  network,

  /// 409 IDEMPOTENCY_KEY_IN_PROGRESS: an earlier attempt is still running.
  inProgress,

  /// 401/408/429/5xx or anything unknown: not a verdict on the write.
  retryLater,

  /// The server judged the write itself. Retrying cannot change the answer.
  rejected,
}

OutboxErrorKind classifyOutboxError(Object error) {
  if (error is ApiException) {
    final status = error.statusCode;
    if (status >= 200 && status < 300) return OutboxErrorKind.accepted;
    if (status == 409 && error.code == 'IDEMPOTENCY_KEY_IN_PROGRESS') {
      return OutboxErrorKind.inProgress;
    }
    if (status == 401 || status == 408 || status == 429 || status >= 500) {
      return OutboxErrorKind.retryLater;
    }
    return OutboxErrorKind.rejected;
  }
  if (error is TimeoutException ||
      error is IOException ||
      error is http.ClientException) {
    return OutboxErrorKind.network;
  }
  // Unknown errors are not proof the write is bad. They are bounded by the
  // back-off and, in the end, by the 7-day expiry.
  return OutboxErrorKind.retryLater;
}

/// Performs one item's HTTP call. Throws exactly what `ApiClient` throws.
typedef OutboxSend = Future<dynamic> Function(OutboxItem item);

class OutboxState {
  const OutboxState({this.items = const [], this.loaded = false});

  final List<OutboxItem> items;

  /// False until the saved queue has been read from disk.
  final bool loaded;

  List<OutboxItem> get pending => [
    for (final item in items)
      if (item.isPending) item,
  ];
  List<OutboxItem> get failed => [
    for (final item in items)
      if (item.isFailed) item,
  ];
  int get pendingCount => items.where((i) => i.isPending).length;

  List<OutboxItem> pendingForJob(String jobId) => [
    for (final item in items)
      if (item.isPending && item.jobId == jobId) item,
  ];
  List<OutboxItem> failedForJob(String jobId) => [
    for (final item in items)
      if (item.isFailed && item.jobId == jobId) item,
  ];
}

/// Result of [JobOutbox.submit].
sealed class OutboxSubmitResult {
  const OutboxSubmitResult();
}

/// The server accepted the write. [response] is the decoded reply when this
/// write was sent directly, and null when it was sent behind earlier writes.
class OutboxSent extends OutboxSubmitResult {
  const OutboxSent([this.response]);
  final dynamic response;
}

/// Saved on the phone; it will be sent later. Show [kSavedOnPhoneMessage].
class OutboxQueued extends OutboxSubmitResult {
  const OutboxQueued(this.item);
  final OutboxItem item;
}

/// The write was queued behind earlier ones and the server then rejected it.
class OutboxFailed extends OutboxSubmitResult {
  const OutboxFailed(this.item);
  final OutboxItem item;
}

class JobOutbox extends StateNotifier<OutboxState> {
  JobOutbox({
    required OutboxStore store,
    required String scope,
    required OutboxSend send,
    bool enabled = true,
    DateTime Function()? clock,
  }) : _store = store,
       _scope = scope,
       _send = send,
       _enabled = enabled,
       _clock = clock ?? DateTime.now,
       super(const OutboxState()) {
    ready = _load();
  }

  final OutboxStore _store;
  final String _scope;
  final OutboxSend _send;
  final bool _enabled;
  final DateTime Function() _clock;

  /// Completes once the saved queue has been read from disk.
  late final Future<void> ready;

  /// How many writes are waiting to send, for callers outside the notifier.
  int get pendingCount => state.pendingCount;

  Future<void> _writeChain = Future.value();
  Future<void>? _drainFuture;
  bool _rerun = false;
  final Set<String> _inFlight = {};

  Future<void> _load() async {
    var items = <OutboxItem>[];
    if (_enabled) {
      try {
        items = await _store.load(_scope);
      } catch (_) {
        // The store is documented not to throw; if it does anyway, start
        // empty rather than break every outbox call.
      }
    }
    if (!mounted) return;
    state = OutboxState(items: List.unmodifiable(items), loaded: true);
  }

  /// Saves a write for sending and tries to send it.
  ///
  /// * Sent → [OutboxSent].
  /// * Request never reached the server → [OutboxQueued] (key kept).
  /// * Any server answer on a first, direct attempt → rethrown; nothing stays
  ///   queued, so the screen shows what it shows today.
  Future<OutboxSubmitResult> submit({
    required String jobId,
    required String jobLabel,
    required String kind,
    required String summary,
    required String path,
    required Map<String, dynamic> body,
  }) async {
    if (!_enabled) {
      throw StateError('Outbox is not available while signed out');
    }
    await ready;

    final item = OutboxItem(
      key: generateIdempotencyKey(),
      jobId: jobId,
      jobLabel: jobLabel,
      kind: kind,
      summary: summary,
      method: 'POST',
      path: path,
      body: body,
      queuedAt: _clock(),
    );
    // A write goes straight out only when nothing for this job is waiting;
    // otherwise it must queue behind those writes to keep their order.
    final direct = state.pendingForJob(jobId).isEmpty;

    // Claimed before the save below, so a background drain that starts while
    // the item is being written cannot send it a second time.
    if (direct) _inFlight.add(item.key);
    try {
      // Write-ahead: the key is on disk before the request leaves the phone.
      final saved = await _mutate((items) => [...items, item]);

      if (!direct) {
        await drain();
        final current = _byKey(item.key);
        if (current == null) return const OutboxSent();
        return current.isFailed ? OutboxFailed(current) : OutboxQueued(current);
      }

      try {
        final response = await _send(item);
        await _remove(item.key);
        return OutboxSent(response);
      } catch (error) {
        switch (classifyOutboxError(error)) {
          case OutboxErrorKind.accepted:
            await _remove(item.key);
            return const OutboxSent();
          case OutboxErrorKind.network:
            // Nothing was saved, so there is nothing to replay later.
            if (!saved) rethrow;
            final queued = item.copyWith(attempts: 1);
            await _replace(queued);
            return OutboxQueued(queued);
          case OutboxErrorKind.inProgress:
          case OutboxErrorKind.retryLater:
          case OutboxErrorKind.rejected:
            await _remove(item.key);
            rethrow;
        }
      }
    } finally {
      _inFlight.remove(item.key);
    }
  }

  /// Sends waiting items in order. Safe to call from anywhere, any number of
  /// times: concurrent calls share one run, and a call made during a run
  /// makes it go round once more.
  Future<void> drain() {
    final running = _drainFuture;
    if (running != null) {
      _rerun = true;
      return running;
    }
    return _drainFuture = _runDrain().whenComplete(() {
      _drainFuture = null;
    });
  }

  Future<void> _runDrain() async {
    if (!_enabled) return;
    await ready;
    do {
      _rerun = false;
      await _drainOnce();
    } while (_rerun && mounted);
  }

  Future<void> _drainOnce() async {
    final keys = [for (final item in state.pending) item.key];
    for (final key in keys) {
      if (!mounted) return;
      final item = _byKey(key);
      if (item == null || !item.isPending) continue;

      final now = _clock();
      if (!now.isBefore(item.queuedAt.add(kOutboxMaxAge))) {
        await _replace(
          item.copyWith(
            status: OutboxItemStatus.failed,
            failureReason: OutboxFailureReason.expired,
            clearNextAttempt: true,
          ),
        );
        continue;
      }

      // Order matters: never jump over an item that is waiting out a
      // back-off or is being sent by a direct submit right now.
      if (_inFlight.contains(key)) return;
      final notBefore = item.nextAttemptAt;
      if (notBefore != null && now.isBefore(notBefore)) return;

      _inFlight.add(key);
      try {
        await _send(item);
        await _remove(key);
      } catch (error) {
        final stop = await _afterFailedSend(item, error, now);
        if (stop) return;
      } finally {
        _inFlight.remove(key);
      }
    }
  }

  /// Records what a failed replay means. Returns true when the run must stop.
  Future<bool> _afterFailedSend(
    OutboxItem item,
    Object error,
    DateTime now,
  ) async {
    switch (classifyOutboxError(error)) {
      case OutboxErrorKind.accepted:
        await _remove(item.key);
        return false;
      case OutboxErrorKind.network:
        // No verdict and no point trying the rest: wait for the next
        // reconnect trigger.
        await _replace(item.copyWith(attempts: item.attempts + 1));
        return true;
      case OutboxErrorKind.inProgress:
      case OutboxErrorKind.retryLater:
        final attempts = item.attempts + 1;
        await _replace(
          item.copyWith(
            attempts: attempts,
            nextAttemptAt: now.add(outboxBackoff(attempts)),
          ),
        );
        return true;
      case OutboxErrorKind.rejected:
        await _replace(
          item.copyWith(
            status: OutboxItemStatus.failed,
            failureReason: OutboxFailureReason.rejected,
            failureCode: error is ApiException ? error.code : null,
            clearNextAttempt: true,
          ),
        );
        return false;
    }
  }

  /// Removes a failed item the technician has chosen to discard. Pending
  /// items cannot be discarded: that would silently lose a write.
  Future<bool> discard(String key) async {
    await ready;
    final item = _byKey(key);
    if (item == null || !item.isFailed) return false;
    await _remove(key);
    return true;
  }

  OutboxItem? _byKey(String key) {
    for (final item in state.items) {
      if (item.key == key) return item;
    }
    return null;
  }

  Future<bool> _remove(String key) =>
      _mutate((items) => [
        for (final item in items)
          if (item.key != key) item,
      ]);

  Future<bool> _replace(OutboxItem updated) => _mutate((items) => [
    for (final item in items)
      if (item.key == updated.key) updated else item,
  ]);

  /// Updates the in-memory queue at once, then saves it. Saves are chained so
  /// they land in order. Returns whether the save succeeded.
  Future<bool> _mutate(
    List<OutboxItem> Function(List<OutboxItem> items) change,
  ) {
    if (!mounted) return Future.value(false);
    final next = List<OutboxItem>.unmodifiable(change(state.items));
    state = OutboxState(items: next, loaded: state.loaded);
    final write = _writeChain.then((_) async {
      try {
        await _store.save(_scope, next);
        return true;
      } catch (_) {
        return false;
      }
    });
    _writeChain = write;
    return write;
  }
}
