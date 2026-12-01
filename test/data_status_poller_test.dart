import 'dart:async';
import 'package:flutter_test/flutter_test.dart';
import 'package:servicepay_app/services/data_status_poller.dart';

void main() {
  testWidgets('bounded backoff observes same key and stops on success',
      (tester) async {
    final calls = <bool>[];
    final keys = <String>[];
    var delivered = 0;
    final poller = DataStatusPoller(
      query: (key, recordedOnly) async {
        keys.add(key);
        calls.add(recordedOnly);
        return {'status': calls.length == 3 ? 'SUCCESSFUL' : 'PENDING'};
      },
      isVisible: () => true,
      onResult: (result) async {
        if (result['status'] == 'SUCCESSFUL') {
          delivered++;
          return true;
        }
        return false;
      },
    )..start('original-intent');
    addTearDown(poller.stop);
    await tester.pump(const Duration(seconds: 2));
    await tester.pump(const Duration(seconds: 4));
    await tester.pump(const Duration(seconds: 8));
    await tester.pump(const Duration(seconds: 60));
    poller.stop();
    expect(calls, [true, true, false]);
    expect(keys, everyElement('original-intent'));
    expect(delivered, 1);
  });

  testWidgets('never overlaps a slow status request and preserves uncertainty',
      (tester) async {
    var calls = 0;
    final response = Completer<Map<String, dynamic>>();
    final poller = DataStatusPoller(
      query: (_, __) { calls++; return response.future; },
      isVisible: () => true,
      onResult: (_) async => false,
    )..start('saved-key');
    addTearDown(poller.stop);
    await tester.pump(const Duration(seconds: 2));
    await tester.pump(const Duration(seconds: 19));
    expect(calls, 1);
    response.complete({'status': 'UNKNOWN'});
    await tester.pump();
    await tester.pump(const Duration(seconds: 3));
    expect(calls, 1);
    await tester.pump(const Duration(seconds: 1));
    expect(calls, 2);
    poller.stop();
  });

  testWidgets('background does not poll and disposed observer ignores late response',
      (tester) async {
    var visible = false;
    var calls = 0;
    var results = 0;
    final response = Completer<Map<String, dynamic>>();
    final poller = DataStatusPoller(
      query: (_, __) { calls++; return response.future; },
      isVisible: () => visible,
      onResult: (_) async { results++; return true; },
    )..start('saved-key');
    await tester.pump(const Duration(seconds: 2));
    expect(calls, 0);
    visible = true;
    await tester.pump(const Duration(seconds: 4));
    expect(calls, 1);
    poller.stop();
    response.complete({'status': 'SUCCESSFUL'});
    await tester.pump();
    expect(results, 0);
  });

  testWidgets('finite retries retain key on errors and stop on auth failure',
      (tester) async {
    var calls = 0;
    final keys = <String>[];
    final poller = DataStatusPoller(
      query: (key, _) async {
        keys.add(key);
        calls++;
        if (calls == 1) throw StateError('offline');
        return {'authenticationRequired': true};
      },
      isVisible: () => true,
      onResult: (_) async => false,
    )..start('unchanged-key');
    addTearDown(poller.stop);
    await tester.pump(const Duration(seconds: 2));
    await tester.pump(const Duration(seconds: 4));
    await tester.pump(const Duration(seconds: 90));
    poller.stop();
    expect(calls, 2);
    expect(keys, everyElement('unchanged-key'));
  });
}
