import 'dart:async';

import 'package:flutter/foundation.dart';

import 'magic_conversation.dart';
import 'magic_speech.dart';
import '../services/magic_api.dart';

typedef MagicPlanLoader = Future<Map<String, dynamic>> Function(String network);

/// What Magic hands to an existing secure workflow after explicit review.
class MagicLaunch {
  const MagicLaunch({
    required this.handler,
    required this.service,
    required this.slots,
    this.plan,
  });
  final MagicHandler handler;
  final MagicService service;
  final Map<String, String> slots;
  final Map<String, dynamic>? plan;
}

class MagicMessage {
  const MagicMessage(this.fromCustomer, this.text);
  final bool fromCustomer;
  final String text;
}

/// Multi-turn assistant state. Memory only; discarded on dispose/session change.
class MagicAssistantController extends ChangeNotifier {
  MagicAssistantController({
    required this.api,
    required this.loadPlans,
    required this.onLaunch,
    this.speech,
    this.onResponse,
  });

  /// Optional native spoken guidance; tap-only.
  final MagicSpeech? speech;
  final Future<void> Function(MagicMessage message, bool hausa)? onResponse;

  final MagicApi api;
  final MagicPlanLoader loadPlans;
  final Future<void> Function(MagicLaunch launch) onLaunch;

  MagicCatalogue? catalogue;
  String? catalogueError;
  bool loadingCatalogue = false;
  bool busy = false;
  bool hausa = false;
  final List<MagicMessage> messages = <MagicMessage>[];
  final MagicConversation conversation = MagicConversation();
  MagicService? service;
  Map<String, dynamic>? matchedPlan;
  List<Map<String, dynamic>> planChoices = <Map<String, dynamic>>[];
  bool reviewed = false;
  bool readyForReview = false;
  int _epoch = 0;
  bool _disposed = false;

  String t(String en, String ha) => hausa ? ha : en;

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  void _say(String text) {
    final message = MagicMessage(false, text);
    messages.add(message);
    final speak = onResponse;
    if (speak != null) {
      unawaited(speak(message, hausa).catchError((Object _) {}));
    }
  }

  void invalidateVoiceSession() {
    _wipe();
    busy = false;
    catalogueError = 'Your session changed. Sign in again to use Magic.';
    _notify();
  }

  List<MagicService> get availableServices =>
      (catalogue?.services ?? const <MagicService>[])
          .where((MagicService s) => s.available && magicHandlerFor(s) != null)
          .toList();

  List<MagicService> get unavailableServices =>
      (catalogue?.services ?? const <MagicService>[])
          .where((MagicService s) => !s.available || magicHandlerFor(s) == null)
          .toList();

  Future<void> loadCatalogue() async {
    final int epoch = _epoch;
    loadingCatalogue = true;
    catalogueError = null;
    _notify();
    try {
      final MagicCatalogue c = await api.services();
      if (epoch != _epoch || _disposed) return;
      catalogue = c;
    } on MagicApiException catch (e) {
      if (epoch != _epoch || _disposed) return;
      catalogue = null; // fail closed: nothing is shown as operational
      catalogueError = e.message;
      if (e.sessionChanged) _wipe();
    } catch (_) {
      if (epoch != _epoch || _disposed) return;
      catalogue = null;
      catalogueError = t(
          'Magic services could not load. Nothing is available until they do.',
          'Ba a iya loda sabis na Magic ba. Babu abin da ke aiki har sai an loda.');
    } finally {
      if (epoch == _epoch) loadingCatalogue = false;
      _notify();
    }
  }

  void _wipe() {
    _epoch++;
    messages.clear();
    conversation.reset();
    _clearStep();
    service = null;
    catalogue = null;
  }

  void _clearStep() {
    matchedPlan = null;
    planChoices = <Map<String, dynamic>>[];
    reviewed = false;
    readyForReview = false;
  }

  void restart() {
    _epoch++;
    messages.clear();
    conversation.reset();
    service = null;
    _clearStep();
    busy = false;
    _notify();
  }

  void selectService(MagicService s) {
    if (busy || !s.available) return;
    final MagicHandler? h = magicHandlerFor(s);
    if (h == null) return;
    conversation.reset();
    conversation.handler = h;
    conversation.serviceId = s.id;
    conversation.pendingSlot = conversation.nextMissing();
    service = s;
    _clearStep();
    messages.add(MagicMessage(true, s.label(hausa)));
    unawaited(_advance(_epoch));
  }

  /// One customer turn (typed or recognised speech).
  Future<void> send(String text) async {
    final String clean = text.trim();
    if (busy || clean.isEmpty || catalogue == null) return;
    final int epoch = _epoch;
    final MagicExtraction local = MagicExtractor.extract(clean);
    if (local.hausa) hausa = true;
    messages.add(MagicMessage(true, MagicExtractor.redactSensitive(clean)));
    if (local.cancel) {
      conversation.reset();
      service = null;
      _clearStep();
      _say(t('Cancelled. Nothing was paid. What would you like to do?',
          'An soke. Ba a biya komai ba. Me kake so ka yi?'));
      _notify();
      return;
    }
    busy = true;
    _clearStep();
    _notify();
    MagicExtraction turn = local;
    try {
      if (local.handler == null &&
          conversation.handler == null &&
          catalogue!.aiEnabled) {
        final MagicInterpretation i = await api.interpret(
          message: MagicExtractor.redactSensitive(clean),
          language: hausa ? 'ha' : 'auto',
          serviceId: conversation.serviceId,
          slots: Map<String, String>.from(conversation.slots),
        );
        if (epoch != _epoch || _disposed) return;
        final MagicService? s = catalogue!.byId(i.serviceId);
        final Map<String, String> slots = <String, String>{...local.slots};
        i.slots.forEach((String k, String v) {
          if (k == 'bundleSize') {
            if (magicBundleMb(v) != null) slots['bundle'] = v.toUpperCase();
          } else if (k == 'phone') {
            final String? p = MagicExtractor.normalizePhone(v);
            if (p != null) slots['phone'] = p;
          } else if (k == 'network') {
            final String? n = MagicExtractor.network(v);
            if (n != null) slots['network'] = n;
          } else if (k == 'amount') {
            if (RegExp(r'^\d{1,7}(?:\.\d{1,2})?$').hasMatch(v)) slots[k] = v;
          } else {
            slots[k] = v;
          }
        });
        if (i.language == 'ha') hausa = true;
        turn = MagicExtraction(
            handler: s == null ? null : magicHandlerFor(s),
            slots: slots,
            hausa: hausa);
      }
      conversation.apply(turn, rawAnswer: clean);
      await _advance(epoch);
    } on MagicApiException catch (e) {
      if (epoch != _epoch || _disposed) return;
      if (e.sessionChanged) {
        _wipe();
        catalogueError = e.message;
      } else {
        conversation.apply(local, rawAnswer: clean);
        await _advance(epoch);
      }
    } catch (_) {
      if (epoch != _epoch || _disposed) return;
      conversation.apply(local, rawAnswer: clean);
      await _advance(epoch);
    } finally {
      if (epoch == _epoch) busy = false;
      _notify();
    }
  }

  MagicService? _serviceFor(MagicHandler h) {
    for (final MagicService s
        in catalogue?.services ?? const <MagicService>[]) {
      if (magicHandlerFor(s) == h) return s;
    }
    return null;
  }

  Future<void> _advance(int epoch) async {
    final MagicHandler? h = conversation.handler;
    if (h == null) {
      _say(t(
          'I did not catch which service you need. Choose one below or say it another way.',
          'Ban gane sabis din ba. Zabi daya a kasa ko fada ta wata hanya.'));
      _notify();
      return;
    }
    final MagicService? s = _serviceFor(h);
    if (s == null || !s.available) {
      final String reason = s?.reason.isNotEmpty == true
          ? s!.reason
          : t('not available right now', 'ba ya aiki yanzu');
      _say(t('${s?.title ?? 'That service'} is $reason. Nothing was started.',
          '${s?.label(true) ?? 'Wannan sabis'}: $reason. Ba a fara komai ba.'));
      conversation.reset();
      service = null;
      _notify();
      return;
    }
    if (magicNoSecureWorkflow.contains(h)) {
      _say(t(
          '${s.title} payments do not have a live secure checkout in this app yet. Nothing was started or paid.',
          '${s.label(true)}: babu biya mai tsaro a manhajar nan tukuna. Ba a fara ko biya komai ba.'));
      conversation.reset();
      service = null;
      _notify();
      return;
    }
    service = s;
    conversation.serviceId = s.id;
    final String? missing = conversation.nextMissing();
    if (missing != null) {
      conversation.pendingSlot = missing;
      _say(conversation.question(missing, hausa));
      _notify();
      return;
    }
    if (h == MagicHandler.data) {
      await _matchPlan(epoch);
      return;
    }
    readyForReview = true;
    _say(t('Please review the details below, then continue to the secure step.',
        'Da fatan ka duba bayanan a kasa, sannan ka ci gaba zuwa mataki mai tsaro.'));
    _notify();
  }

  Future<void> _matchPlan(int epoch) async {
    final String network = conversation.slots['network']!;
    Map<String, dynamic> res;
    try {
      res = await loadPlans(network).timeout(const Duration(seconds: 12));
    } catch (_) {
      if (epoch != _epoch || _disposed) return;
      _say(t(
          'Live $network plans could not load. Nothing was paid. Try again shortly.',
          'Ba a iya loda tsare-tsaren $network ba. Ba a biya komai ba.'));
      _notify();
      return;
    }
    if (epoch != _epoch || _disposed) return;
    final Object? raw = res['plans'];
    if (res['success'] != true || raw is! List) {
      _say(t('Live $network plans are unavailable right now. Nothing was paid.',
          'Babu tsare-tsaren $network yanzu. Ba a biya komai ba.'));
      _notify();
      return;
    }
    final List<Map<String, dynamic>> plans = raw
        .whereType<Map>()
        .map((Map p) => Map<String, dynamic>.from(p))
        .toList();
    final MagicPlanMatch m = matchDataPlan(plans,
        bundle: conversation.slots['bundle'],
        amount: conversation.slots['bundle'] == null
            ? conversation.slots['amount']
            : null);
    switch (m.kind) {
      case MagicPlanMatchKind.exact:
        matchedPlan = m.single;
        readyForReview = true;
        _say(t('I found this live plan. Review it before the secure step.',
            'Na samo wannan tsarin. Duba shi kafin mataki mai tsaro.'));
      case MagicPlanMatchKind.ambiguous:
        planChoices = m.plans.take(12).toList();
        _say(t('More than one live plan matches. Please pick one.',
            'Akwai tsare-tsare da dama. Da fatan ka zabi daya.'));
      case MagicPlanMatchKind.none:
        planChoices = plans
            .where((Map<String, dynamic> p) =>
                magicPlanCode(p).isNotEmpty && magicPrice(p['price']) > 0)
            .take(12)
            .toList();
        _say(planChoices.isEmpty
            ? t('No live $network plans are listed right now.',
                'Babu tsarin $network yanzu.')
            : t('No live plan matches exactly. Pick one of these real plans.',
                'Babu tsarin da ya dace daidai. Zabi daya daga cikin wadannan.'));
    }
    _notify();
  }

  void choosePlan(Map<String, dynamic> plan) {
    if (busy || !planChoices.contains(plan)) return;
    matchedPlan = plan;
    planChoices = <Map<String, dynamic>>[];
    readyForReview = true;
    reviewed = false;
    _notify();
  }

  void setReviewed(bool value) {
    reviewed = value;
    _notify();
  }

  /// Confirmation guard: financial hand-offs require explicit review.
  bool get canLaunch {
    final MagicHandler? h = conversation.handler;
    if (busy || !readyForReview || service == null || h == null) return false;
    if (!service!.available) return false;
    if (h == MagicHandler.data && matchedPlan == null) return false;
    if (magicNoSecureWorkflow.contains(h)) return false;
    if (magicFinancialHandlers.contains(h) && !reviewed) return false;
    return true;
  }

  Future<void> launch() async {
    if (!canLaunch) return;
    final int epoch = _epoch;
    busy = true;
    _notify();
    try {
      await onLaunch(MagicLaunch(
        handler: conversation.handler!,
        service: service!,
        slots: Map<String, String>.unmodifiable(conversation.slots),
        plan: matchedPlan,
      ));
      if (epoch != _epoch || _disposed) return;
      _say(t(
          'Back in Magic. Check the screen you used for the real result; Magic never reports success on its own.',
          'Ka dawo Magic. Duba sakamakon gaske a shafin da ka yi amfani da shi.'));
      conversation.reset();
      service = null;
      _clearStep();
    } catch (_) {
      if (epoch != _epoch || _disposed) return;
      _say(t('That step could not open. Nothing was paid.',
          'Ba a iya bude matakin ba. Ba a biya komai ba.'));
    } finally {
      if (epoch == _epoch) busy = false;
      _notify();
    }
  }

  Future<void> speakMessage(MagicMessage m) async {
    final MagicSpeech? sp = speech;
    if (sp == null || m.fromCustomer || !messages.contains(m)) return;
    await sp.speak(m.text, hausa: hausa);
    _notify(); // hides the action if the bridge is missing
  }

  @override
  void dispose() {
    _disposed = true;
    final MagicSpeech? sp = speech;
    if (sp != null) sp.stop();
    _epoch++;
    messages.clear();
    conversation.reset();
    super.dispose();
  }
}
