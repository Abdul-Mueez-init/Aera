import 'package:intl/intl.dart';

import '../../../core/network/api_response.dart';
import '../outbox/job_outbox.dart' show OutboxErrorKind, classifyOutboxError;
import 'technician_read_cache.dart';

/// Why a screen is showing a saved copy instead of fresh server data.
enum StaleReason {
  /// No connection (no signal, timeout, or a page that is not our server's
  /// answer, such as a captive Wi-Fi login page).
  offline,

  /// The phone has a connection but the server did not answer properly
  /// (408, 429, 5xx).
  serverTrouble,
}

/// Saved copies older than this get the stronger "may be out of date" wording.
const Duration kStrongStaleAfter = Duration(hours: 24);

/// What a read returned: the [value], and, when it is a saved copy, why and
/// since when.
class CachedRead<T> {
  const CachedRead.live(this.value) : staleReason = null, savedAt = null;

  const CachedRead.stale(
    this.value, {
    required StaleReason this.staleReason,
    required DateTime this.savedAt,
  });

  final T value;
  final StaleReason? staleReason;
  final DateTime? savedAt;

  bool get isStale => staleReason != null;

  /// The same read with [transform] applied to the value (for example to hand
  /// a screen only the `Job` while keeping the stale information beside it).
  CachedRead<R> map<R>(R Function(T value) transform) {
    final reason = staleReason;
    final saved = savedAt;
    if (reason == null || saved == null) {
      return CachedRead<R>.live(transform(value));
    }
    return CachedRead<R>.stale(
      transform(value),
      staleReason: reason,
      savedAt: saved,
    );
  }
}

/// The plain-words line shown above saved data.
String staleBannerText(
  StaleReason reason, {
  required DateTime savedAt,
  required DateTime now,
}) {
  final strong = now.difference(savedAt) >= kStrongStaleAfter;
  final savedDay = DateFormat('EEE d MMM').format(savedAt.toLocal());
  switch (reason) {
    case StaleReason.offline:
      return strong
          ? "Showing job details saved $savedDay. They may be out of date — you're offline."
          : "Showing saved job details — you're offline.";
    case StaleReason.serverTrouble:
      return strong
          ? "We couldn't reach the server — showing job details saved $savedDay. They may be out of date."
          : "We couldn't reach the server — showing saved job details.";
  }
}

/// How a failed read is treated.
enum ReadFailureKind {
  /// Serve the saved copy, worded as offline.
  offline,

  /// Serve the saved copy, worded as a server problem.
  serverTrouble,

  /// The server says this job is not ours (403) or is gone (404): never serve
  /// the saved copy, and delete it.
  noLongerAllowed,

  /// Anything else (400, 401, 409, 422, parse errors, unknown errors): show
  /// the error, never serve the saved copy, keep it as it is.
  other,
}

ReadFailureKind classifyReadFailure(Object error) {
  if (error is ApiException) {
    final status = error.statusCode;
    if (status == 403 || status == 404) return ReadFailureKind.noLongerAllowed;
    if (status == 408 || status == 429 || status >= 500) {
      return ReadFailureKind.serverTrouble;
    }
    // A 2xx whose body is not our JSON is not our server answering (hotel or
    // airport Wi-Fi login page): treat it as no connection.
    final isSuccessStatus = status >= 200 && status < 300;
    if (isSuccessStatus && error.code == 'INVALID_JSON_RESPONSE') {
      return ReadFailureKind.offline;
    }
    return ReadFailureKind.other;
  }
  if (classifyOutboxError(error) == OutboxErrorKind.network) {
    return ReadFailureKind.offline;
  }
  return ReadFailureKind.other;
}

/// Task 1.13c-1 — fetch, remember, and fall back.
///
///  * Fetch succeeds: the answer is parsed, then saved over the old copy, and
///    returned as live. An answer that does not parse is never saved.
///  * Fetch fails offline / server trouble: the saved copy is returned as
///    stale. With no usable copy (none, expired, or it no longer parses) the
///    original error is rethrown unchanged.
///  * Fetch fails 403/404: the job's saved copies are deleted and the error
///    is rethrown.
///  * Any other failure: rethrown unchanged; the saved copy is left alone.
///
/// [fetch] returns the decoded server JSON; [parse] turns it into the value
/// the screen uses (for example `Job.fromJson`).
Future<CachedRead<T>> readThrough<T>({
  required TechnicianReadCache cache,
  required CacheKey key,
  required Future<Object?> Function() fetch,
  required T Function(Object? raw) parse,
}) async {
  final Object? raw;
  try {
    raw = await fetch();
  } catch (error, stack) {
    switch (classifyReadFailure(error)) {
      case ReadFailureKind.offline:
        return _servedOrThrow(
          cache,
          key,
          parse,
          StaleReason.offline,
          error,
          stack,
        );
      case ReadFailureKind.serverTrouble:
        return _servedOrThrow(
          cache,
          key,
          parse,
          StaleReason.serverTrouble,
          error,
          stack,
        );
      case ReadFailureKind.noLongerAllowed:
        final job = key.group;
        if (job != null) {
          await cache.removeJob(job);
        } else {
          await cache.remove(key);
        }
        Error.throwWithStackTrace(error, stack);
      case ReadFailureKind.other:
        Error.throwWithStackTrace(error, stack);
    }
  }

  final value = parse(raw);
  if (raw != null) await cache.save(key, raw);
  return CachedRead<T>.live(value);
}

Future<CachedRead<T>> _servedOrThrow<T>(
  TechnicianReadCache cache,
  CacheKey key,
  T Function(Object? raw) parse,
  StaleReason reason,
  Object error,
  StackTrace stack,
) async {
  final entry = await cache.load(key);
  if (entry != null) {
    try {
      return CachedRead<T>.stale(
        parse(entry.data),
        staleReason: reason,
        savedAt: entry.savedAt,
      );
    } catch (_) {
      // Saved in a shape this version no longer understands: drop it.
      await cache.remove(key);
    }
  }
  Error.throwWithStackTrace(error, stack);
}
