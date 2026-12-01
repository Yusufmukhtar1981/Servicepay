import 'dart:async';

/// Observes one newly submitted intent. Never creates or retries a purchase.
/// History remains the durable recovery path when this bounded observer ends.
class DataStatusPoller {
  DataStatusPoller({
    required this.query,
    required this.isVisible,
    required this.onResult,
    this.delays = const [
      Duration(seconds: 2),
      Duration(seconds: 4),
      Duration(seconds: 8),
      Duration(seconds: 16),
      Duration(seconds: 30),
    ],
  });

  final Future<Map<String, dynamic>> Function(String key, bool recordedOnly)
      query;
  final bool Function() isVisible;
  /// Returns true only after an authoritative terminal result was consumed.
  final Future<bool> Function(Map<String, dynamic> result) onResult;
  final List<Duration> delays;
  Timer? _timer;
  int _generation = 0;

  void stop() {
    _generation++;
    _timer?.cancel();
    _timer = null;
  }

  void start(String key) {
    stop();
    final generation = _generation;
    void schedule(int attempt) {
      if (generation != _generation || attempt >= delays.length) return;
      _timer = Timer(delays[attempt], () async {
        if (generation != _generation) return;
        if (!isVisible()) {
          schedule(attempt + 1);
          return;
        }
        try {
          // At most two reconciliation-capable reads, 46 seconds apart.
          // Other refreshes only observe committed records.
          final result = await query(key, attempt != 2 && attempt != 4)
              .timeout(const Duration(seconds: 20));
          if (generation != _generation) return;
          if (isVisible()) {
            if (await onResult(result)) {
              stop();
              return;
            }
            if (result['authenticationRequired'] == true ||
                result['supportReviewRequired'] == true) {
              stop();
              return;
            }
          }
        } catch (_) {
          // An unavailable status never retires the intent or releases funds.
        }
        schedule(attempt + 1);
      });
    }
    schedule(0);
  }
}
