import 'package:flutter_test/flutter_test.dart';
import 'package:servicepay_app/services/data_purchase_intent.dart';

class MemoryStorage implements DataPurchaseIntentStorage {
  final values = <String, String>{};
  @override
  Future<String?> read(String key) async => values[key];
  @override
  Future<void> write(String key, String value) async { values[key] = value; }
  @override
  Future<void> delete(String key) async { values.remove(key); }
}

void main() {
  test('hiding and restoring a notice preserves original purchase and account isolation', () async {
    final storage = MemoryStorage();
    final intent = DataPurchaseIntent(storage: storage, accountId: () async => 'customer-a');
    final other = DataPurchaseIntent(storage: storage, accountId: () async => 'customer-b');
    final key = await intent.keyForSubmission(network: 'MTN', phone: '08012345678',
        planCode: 'plan', price: 100);
    final original = Map<String, String>.from(storage.values);
    await intent.setHistoryRequestHidden(key, true);
    expect(await intent.hiddenHistoryRequests(), contains(key));
    expect(await other.hiddenHistoryRequests(), isEmpty);
    expect((await intent.pending())?['key'], key);
    for (final entry in original.entries) {
      expect(storage.values[entry.key], entry.value);
    }
    await intent.setHistoryRequestHidden(key, false);
    expect(await intent.hiddenHistoryRequests(), isEmpty);
    expect((await intent.pending())?['key'], key);
  });
}
