import 'package:flutter_test/flutter_test.dart';
import 'package:servicepay_app/magic/magic_assistant.dart';
import 'package:servicepay_app/services/magic_api.dart';

class FakeApi extends MagicApi {
  FakeApi(this.catalogue, {this.fail = false}) : super(readToken: () async => 't');
  final MagicCatalogue catalogue;
  final bool fail;
  int interpretCalls = 0;
  @override
  Future<MagicCatalogue> services() async {
    if (fail) throw const MagicApiException('down');
    return catalogue;
  }

  @override
  Future<MagicInterpretation> interpret({
    required String message,
    String language = 'auto',
    String? serviceId,
    Map<String, String> slots = const {},
  }) async {
    interpretCalls++;
    return const MagicInterpretation(
        serviceId: null, slots: {}, language: 'en', aiUsed: false);
  }
}

const data = MagicService(
    id: 'data', title: 'Data', titleHa: 'Data', featureKey: 'DATA', available: true);
const cable = MagicService(
    id: 'cable', title: 'Cable TV', titleHa: '', featureKey: 'CABLE_TV',
    available: false, reason: 'under maintenance');
const unknown = MagicService(
    id: 'flights', title: 'Flights', titleHa: '', featureKey: 'FLIGHT_BOOKING',
    available: true);

void main() {
  MagicAssistantController make({bool fail = false, List<MagicLaunch>? launches,
      List<Map<String, dynamic>>? plans}) {
    return MagicAssistantController(
      api: FakeApi(const MagicCatalogue(services: [data, cable, unknown], aiEnabled: false),
          fail: fail),
      loadPlans: (n) async => {
        'success': true,
        'plans': plans ??
            [
              {'code': 'g5', 'name': 'Glo 5GB', 'price': '1500'},
              {'code': 'g1', 'name': 'Glo 1GB', 'price': '350'},
            ]
      },
      onLaunch: (l) async => launches?.add(l),
    );
  }

  test('catalogue failure fails closed', () async {
    final c = make(fail: true);
    await c.loadCatalogue();
    expect(c.catalogue, isNull);
    expect(c.availableServices, isEmpty);
    await c.send('buy data');
    expect(c.messages, isEmpty);
  });

  test('unsupported or unavailable services are never actionable', () async {
    final c = make();
    await c.loadCatalogue();
    expect(c.availableServices.map((s) => s.id), ['data']);
    expect(c.unavailableServices.map((s) => s.id), containsAll(['cable', 'flights']));
    await c.send('pay my dstv');
    expect(c.conversation.handler, isNull);
    expect(c.messages.last.text, contains('under maintenance'));
    expect(c.canLaunch, isFalse);
  });

  test('multi-turn data flow, live plan match and confirmation guard', () async {
    final launches = <MagicLaunch>[];
    final c = make(launches: launches);
    await c.loadCatalogue();
    await c.send('Buy data');
    expect(c.conversation.pendingSlot, 'network');
    await c.send('Glo for 07051234567');
    expect(c.conversation.pendingSlot, 'bundle');
    await c.send('5GB');
    expect(c.matchedPlan!['code'], 'g5');
    expect(c.readyForReview, isTrue);
    expect(c.canLaunch, isFalse, reason: 'review checkbox required');
    await c.launch();
    expect(launches, isEmpty);
    c.setReviewed(true);
    expect(c.canLaunch, isTrue);
    await c.launch();
    expect(launches.single.plan!['code'], 'g5');
    expect(launches.single.slots['phone'], '07051234567');
    expect(c.messages.last.text, isNot(contains('was successful')));
  });

  test('no exact plan asks customer to choose among real plans', () async {
    final c = make();
    await c.loadCatalogue();
    await c.send('buy glo data 08051234567 3GB');
    expect(c.matchedPlan, isNull);
    expect(c.planChoices.map((p) => p['code']), ['g5', 'g1']);
    c.choosePlan({'code': 'fake', 'name': 'Fake', 'price': '1'});
    expect(c.matchedPlan, isNull);
    c.choosePlan(c.planChoices.last);
    expect(c.matchedPlan!['code'], 'g1');
  });
}
