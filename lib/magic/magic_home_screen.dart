import 'dart:math' as math;
import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../servicepay_theme.dart';
import 'magic_assistant.dart';
import 'magic_assistant_panel.dart';
import 'magic_input.dart';
import '../services/magic_api.dart';
import 'magic_speech.dart';
import 'magic_intent.dart';
import 'magic_voice_controller.dart';
import 'magic_voice_panel.dart';
import 'magic_voice_platform.dart';
import '../services/magic_voice_api.dart';

/// ServicePay Magic Lite: a bilingual guide that points customers to the
/// existing bill-payment screens. It never pays, never navigates on its own
/// and never persists recognized speech or scanned bill text.
class MagicHomeScreen extends StatefulWidget {
  const MagicHomeScreen({
    super.key,
    required this.onOpen,
    this.input,
    this.api,
    this.speech,
    this.loadPlans,
    this.onLaunch,
    this.voice,
  });

  final Future<void> Function(MagicIntent intent) onOpen;
  final MagicInput? input;

  /// When [api], [loadPlans] and [onLaunch] are all supplied, typed and spoken
  /// requests go to the multi-turn assistant backed by live server metadata.
  final MagicApi? api;

  /// Spoken replies are unsupported; only a verified capability may be passed.
  final MagicSpeech? speech;
  final MagicPlanLoader? loadPlans;
  final Future<void> Function(MagicLaunch launch)? onLaunch;
  final MagicVoiceController? voice;

  @override
  State<MagicHomeScreen> createState() => _MagicHomeScreenState();
}

enum _Busy { none, voice, scan, opening }

class _MagicHomeScreenState extends State<MagicHomeScreen>
    with WidgetsBindingObserver {
  static const List<MagicIntent> _choices = <MagicIntent>[
    MagicIntent.airtime,
    MagicIntent.data,
    MagicIntent.electricity,
    MagicIntent.cable,
    MagicIntent.wallet,
    MagicIntent.history,
  ];

  MagicInput? _input; // created lazily on first user gesture only
  bool _hausa = false;
  _Busy _busy = _Busy.none;
  int _session = 0; // bumps invalidate late async results

  final TextEditingController _request = TextEditingController();
  String? _heard; // recognized or typed text under review
  MagicIntent? _intent;
  bool _showManual = false;
  String? _notice;
  bool _noticeIsError = false;

  // Bill review (memory only).
  bool _billOpen = false;
  final TextEditingController _billRaw = TextEditingController();
  final TextEditingController _billAccount = TextEditingController();
  final TextEditingController _billAmount = TextEditingController();
  bool _billConfirmed = false;

  MagicAssistantController? _assistant;
  MagicVoiceController? _voiceController;
  int _voiceReply = 0;
  final _random = math.Random.secure();

  String t(String en, String ha) => _hausa ? ha : en;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    if (widget.api != null &&
        widget.loadPlans != null &&
        widget.onLaunch != null) {
      if (widget.voice != null || magicVoicePlatformSupported) {
        _voiceController = widget.voice ??
            MagicVoiceController(
              recorder: createMagicRecorder(),
              player: createMagicPlayer(),
              api: MagicVoiceApi(),
              onTranscript: (text) async {
                if (_voiceController?.language == 'ha') _hausa = true;
                if (_voiceController?.language == 'en') _hausa = false;
                _assistant?.hausa = _hausa;
                await _assistant?.send(text);
              },
              newRequestId: () => base64UrlEncode(
                      List<int>.generate(24, (_) => _random.nextInt(256)))
                  .replaceAll('=', ''),
              onSessionChanged: () => _assistant?.invalidateVoiceSession(),
            );
        _voiceController!.addListener(_voiceChanged);
      }
      _assistant = MagicAssistantController(
        api: widget.api!,
        loadPlans: widget.loadPlans!,
        onLaunch: (launch) async {
          await _voiceController?.interrupt();
          await widget.onLaunch!(launch);
        },
        speech: widget.speech, // null by default: no spoken replies
        onResponse: _voiceController == null
            ? null
            : (message, ha) {
                // Do not spend on cloud speech merely for opening the catalogue.
                if (!(_assistant?.messages.any((m) => m.fromCustomer) ??
                    false)) {
                  return Future<void>.value();
                }
                return _voiceController!.speakResponse('reply-${++_voiceReply}',
                    magicSpeakable(message.text), ha ? 'ha' : 'en');
              },
      );
      _assistant!.loadCatalogue();
    }
  }

  void _voiceChanged() {
    if (mounted) setState(() {});
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.paused ||
        state == AppLifecycleState.detached) {
      unawaited(_voiceController?.interrupt() ?? Future<void>.value());
    }
    // The camera activity and permission dialogs legitimately suspend Flutter.
    // Do not discard a scan merely because its camera is in the foreground.
    if ((state == AppLifecycleState.paused ||
            state == AppLifecycleState.detached) &&
        _busy == _Busy.voice) {
      _cancelActive();
    }
  }

  @override
  void deactivate() {
    unawaited(_voiceController?.interrupt() ?? Future<void>.value());
    _cancelActive(notify: false);
    super.deactivate();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _session++;
    final MagicInput? input = _input;
    _input = null;
    if (input != null) {
      input.stop().catchError((Object _) {}).whenComplete(() {
        if (widget.input == null) input.dispose();
      });
    }
    _assistant?.dispose();
    _assistant = null;
    _voiceController?.removeListener(_voiceChanged);
    if (widget.voice == null) _voiceController?.dispose();
    _voiceController = null;
    _request.dispose();
    _billRaw.dispose();
    _billAccount.dispose();
    _billAmount.dispose();
    super.dispose();
  }

  void _cancelActive({bool notify = true}) {
    if (_busy != _Busy.voice && _busy != _Busy.scan) return;
    _session++;
    _input?.stop().catchError((Object _) {});
    if (notify && mounted) {
      setState(() {
        _busy = _Busy.none;
        _setNotice(t('Listening stopped. Nothing was kept.',
            'An dakatar. Ba a ajiye komai ba.'));
      });
    } else {
      _busy = _Busy.none;
    }
  }

  void _setNotice(String? text, {bool error = false}) {
    _notice = text;
    _noticeIsError = error;
  }

  MagicInput _acquire() => _input ??= widget.input ?? createMagicInput();

  void _review(String text) {
    final String clean = text.trim();
    final MagicAssistantController? assistant = _assistant;
    if (assistant != null) {
      if (clean.isEmpty) return;
      assistant.hausa = _hausa;
      _request.clear();
      setState(() {
        _billOpen = false;
        _setNotice(null);
      });
      assistant.send(clean).whenComplete(() {
        if (mounted && assistant.hausa != _hausa) {
          setState(() => _hausa = assistant.hausa);
        }
      });
      return;
    }
    final MagicIntent intent = MagicParser.parse(clean);
    setState(() {
      _heard = clean;
      _intent = intent == MagicIntent.unknown ? null : intent;
      _showManual = intent == MagicIntent.unknown;
      _billOpen = false;
      _setNotice(intent == MagicIntent.unknown
          ? t('Not sure what you need. Pick a service below.',
              'Ba mu gane ba. Zabi sabis a kasa.')
          : null);
    });
  }

  Future<void> _voice() async {
    if (_voiceController != null) {
      await _voiceController!.startRecording();
      return;
    }
    if (_busy != _Busy.none) return;
    final int session = ++_session;
    setState(() {
      _busy = _Busy.voice;
      _setNotice(null);
    });
    try {
      final MagicInput input = _acquire();
      String? text;
      bool fellBack = false;
      if (_assistant != null && input is MagicMultilingualInput) {
        final MagicHeard? heard =
            await (input as MagicMultilingualInput).listen(preferHausa: _hausa);
        text = heard?.text;
        fellBack = _hausa && heard != null && !heard.hausaLocale;
      } else {
        text = await input.listenEnglish();
      }
      if (!mounted || session != _session) return;

      if (text == null || text.trim().isEmpty) {
        setState(() => _setNotice(t('No request heard. Try again or type it.',
            'Ba a ji komai ba. Sake gwadawa ko rubuta.')));
        return;
      }
      _request.text = text.trim();
      _review(text);
      if (fellBack && mounted) {
        setState(() => _setNotice(t('',
            'Babu muryar Hausa a wannan waya; an yi amfani da Turanci. Kana iya rubutawa.')));
      }
    } on MagicInputException catch (e) {
      if (mounted && session == _session) {
        setState(() => _setNotice(e.message, error: true));
      }
    } catch (_) {
      if (mounted && session == _session) {
        setState(() => _setNotice(
            t('Voice is unavailable right now. Please type instead.',
                'Murya ba ta aiki yanzu. Da fatan a rubuta.'),
            error: true));
      }
    } finally {
      if (mounted && session == _session) setState(() => _busy = _Busy.none);
    }
  }

  Future<void> _scan() async {
    if (_busy != _Busy.none) return;
    final int session = ++_session;
    setState(() {
      _busy = _Busy.scan;
      _setNotice(null);
    });
    try {
      final String? raw = await _acquire().scanBill();
      if (!mounted || session != _session) return;
      if (raw == null || raw.trim().isEmpty) {
        setState(() => _setNotice(t('Scan cancelled. Nothing was kept.',
            'An soke dubawa. Ba a ajiye komai ba.')));
        return;
      }
      _loadBill(raw);
    } on MagicInputException catch (e) {
      if (mounted && session == _session) {
        setState(() => _setNotice(e.message, error: true));
      }
    } catch (_) {
      if (mounted && session == _session) {
        setState(() => _setNotice(
            t('Could not read the bill. You can type the details.',
                'Ba a iya karanta takardar ba. Kuna iya rubutawa.'),
            error: true));
      }
    } finally {
      if (mounted && session == _session) setState(() => _busy = _Busy.none);
    }
  }

  void _loadBill(String raw) {
    final MagicBill bill = MagicBill.parse(raw);
    _billRaw.text = raw;
    _billAccount.text = bill.accountNumber; // kept as text: leading zeroes stay
    _billAmount.text = bill.amount;
    setState(() {
      _billOpen = true;
      _billConfirmed = false;
      _heard = null;
      _intent = null;
      _showManual = false;
    });
  }

  void _reparseBill() {
    final MagicBill bill = MagicBill.parse(_billRaw.text);
    setState(() {
      _billAccount.text = bill.accountNumber;
      _billAmount.text = bill.amount;
      _billConfirmed = false;
    });
  }

  Future<void> _open(MagicIntent intent) async {
    if (_busy != _Busy.none) return;
    setState(() => _busy = _Busy.opening);
    try {
      await widget.onOpen(intent);
    } catch (_) {
      if (mounted) {
        setState(() => _setNotice(
            t('That screen could not open. Please try again.',
                'Ba a iya bude shafin ba. Sake gwadawa.'),
            error: true));
      }
    } finally {
      if (mounted) setState(() => _busy = _Busy.none);
    }
  }

  Future<void> _copy(String label, String value) async {
    if (value.trim().isEmpty) return;
    await Clipboard.setData(ClipboardData(text: value.trim()));
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(SnackBar(
      content: Text(t('$label copied. Paste it on the next screen.',
          'An kwafi $label. Liƙa a shafi na gaba.')),
      duration: const Duration(seconds: 2),
    ));
  }

  @override
  Widget build(BuildContext context) {
    final bool still = MediaQuery.of(context).disableAnimations;
    final Duration d =
        still ? Duration.zero : const Duration(milliseconds: 260);
    final bool idle = _busy == _Busy.none &&
        !(_voiceController?.busy ?? false) &&
        _voiceController?.phase != MagicVoicePhase.review;
    final TextTheme tt = Theme.of(context).textTheme;

    return Scaffold(
      backgroundColor: ServicePayColors.canvas,
      appBar: AppBar(
        title: const Text('Magic Lite'),
        actions: <Widget>[
          Padding(
            padding: const EdgeInsets.only(right: 12),
            child: _LanguageToggle(
              key: const Key('magic-language'),
              hausa: _hausa,
              onChanged: (bool v) => setState(() {
                _hausa = v;
                _assistant?.hausa = v;
              }),
            ),
          ),
        ],
      ),
      body: SafeArea(
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 560),
            child: ListView(
              padding: const EdgeInsets.fromLTRB(20, 8, 20, 32),
              children: <Widget>[
                Center(
                  child: _MagicOrb(
                    active: _busy == _Busy.voice || _busy == _Busy.scan,
                    still: still,
                    label: _busy == _Busy.voice
                        ? t('Listening', 'Ana saurare')
                        : t('Magic Orb', 'Kwallon Magic'),
                  ),
                ),
                const SizedBox(height: 18),
                Semantics(
                  header: true,
                  child: Text(
                    t('Welcome to ServicePay Magic',
                        'Barka da zuwa ServicePay Magic'),
                    textAlign: TextAlign.center,
                    style: tt.headlineSmall,
                  ),
                ),
                const SizedBox(height: 8),
                Text(
                  t('Tell us what you want to pay. We will point you to the right screen - you stay in control and nothing is paid here.',
                      'Faɗa mana abin da kake so ka biya. Za mu nuna maka shafin da ya dace - kai ne ke da iko, ba a biya komai a nan.'),
                  textAlign: TextAlign.center,
                  style: tt.bodyMedium,
                ),
                const SizedBox(height: 22),
                if (_voiceController != null)
                  MagicVoicePanel(controller: _voiceController!, hausa: _hausa),
                Row(children: <Widget>[
                  if (_voiceController == null) ...<Widget>[
                    Expanded(
                      child: _ActionTile(
                        key: const Key('magic-voice'),
                        icon: _busy == _Busy.voice
                            ? Icons.stop_circle_outlined
                            : Icons.mic_none_rounded,
                        label: _busy == _Busy.voice
                            ? t('Stop', 'Tsaya')
                            : t('Voice', 'Murya'),
                        busy: _busy == _Busy.voice,
                        onTap: _busy == _Busy.voice
                            ? _cancelActive
                            : (idle ? _voice : null),
                      ),
                    ),
                    const SizedBox(width: 10),
                  ],
                  Expanded(
                    child: _ActionTile(
                      key: const Key('magic-scan'),
                      icon: Icons.document_scanner_outlined,
                      label: t('Scan Bill', 'Duba Takarda'),
                      busy: _busy == _Busy.scan,
                      onTap: idle ? _scan : null,
                    ),
                  ),
                ]),
                const SizedBox(height: 8),
                Text(
                  _voiceController != null
                      ? t('Record up to one minute, including pauses. Review your complete transcript before sending.',
                          'Yi nadin murya har minti daya tare da hutawa. Duba cikakkun kalmomi kafin aikawa.')
                      : _assistant != null
                          ? t('Voice uses English. Switch to HA to use Hausa speech if your device has it; this has not been verified on real devices. You can always type.',
                              'Zabi HA don amfani da muryar Hausa idan wayarka tana da ita; ba a tabbatar a waya ta gaske ba. Kana iya rubutawa koyaushe.')
                          : t('Voice understands English only. Hausa speech recognition has not been verified on devices.',
                              'Murya tana fahimtar Turanci kawai. Ba a tabbatar da gane Hausa a waya ba tukuna.'),
                  style: tt.labelSmall?.copyWith(fontSize: 12.5),
                ),
                Text(
                  _voiceController != null
                      ? t('Voice audio and spoken guidance use ElevenLabs over the internet. Do not speak a PIN, password, NIN or BVN. Bill text recognition stays on your device.',
                          'Ana amfani da ElevenLabs ta intanet don murya. Kada ka fadi PIN, kalmar sirri, NIN ko BVN. Ana karanta takarda a wayarka.')
                      : t('Your device speech service may use the internet. Bill text recognition stays on your device.',
                          'Sabis na murya na waya na iya amfani da intanet. Ana karanta takardar a wayarka kawai.'),
                  style: tt.labelSmall?.copyWith(fontSize: 12.5),
                ),
                const SizedBox(height: 18),
                Text(t('Type Request', 'Rubuta Bukata'), style: tt.titleMedium),
                const SizedBox(height: 8),
                TextField(
                  key: const Key('magic-request'),
                  controller: _request,
                  enabled: idle,
                  maxLength: 2000,
                  textInputAction: TextInputAction.done,
                  onSubmitted: (String v) {
                    if (v.trim().isNotEmpty) _review(v);
                  },
                  decoration: InputDecoration(
                    hintText:
                        t('e.g. buy MTN data', 'misali: sayi data na MTN'),
                    suffixIcon: IconButton(
                      key: const Key('magic-submit'),
                      tooltip: t('Check request', 'Duba bukata'),
                      icon: const Icon(Icons.arrow_forward_rounded),
                      onPressed: idle
                          ? () {
                              if (_request.text.trim().isEmpty) {
                                setState(() => _setNotice(t(
                                    'Type what you need first.',
                                    'Rubuta abin da kake bukata tukuna.')));
                              } else {
                                _review(_request.text);
                              }
                            }
                          : null,
                    ),
                  ),
                ),
                AnimatedSwitcher(
                  duration: d,
                  child: _notice == null
                      ? const SizedBox.shrink()
                      : _Notice(
                          key: ValueKey<String>(_notice!),
                          text: _notice!,
                          error: _noticeIsError),
                ),
                if (_assistant != null)
                  IgnorePointer(
                      ignoring: !idle,
                      child: MagicAssistantPanel(controller: _assistant!)),
                if (_assistant != null && _billOpen) _billCard(tt),
                if (_assistant != null)
                  const SizedBox.shrink()
                else if (still)
                  Column(children: <Widget>[
                    if (_heard != null) _resultCard(tt),
                    if (_showManual || _heard != null) _manualChoices(tt),
                    if (_billOpen) _billCard(tt),
                  ])
                else
                  AnimatedSize(
                    duration: d,
                    curve: Curves.easeOutCubic,
                    child: Column(children: <Widget>[
                      if (_heard != null) _resultCard(tt),
                      if (_showManual || _heard != null) _manualChoices(tt),
                      if (_billOpen) _billCard(tt),
                    ]),
                  ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _resultCard(TextTheme tt) {
    final MagicIntent? intent = _intent;
    return _Panel(
      children: <Widget>[
        Text(t('We understood', 'Mun fahimta'), style: tt.labelMedium),
        const SizedBox(height: 4),
        Text('"${_heard!}"', style: tt.bodyLarge),
        const SizedBox(height: 12),
        if (intent != null) ...<Widget>[
          Row(children: <Widget>[
            const Icon(Icons.check_circle_outline,
                color: ServicePayColors.accent),
            const SizedBox(width: 8),
            Expanded(
              child: Text(intent.title(_hausa), style: tt.titleMedium),
            ),
          ]),
          const SizedBox(height: 12),
          FilledButton.icon(
            key: const Key('magic-continue'),
            onPressed: _busy == _Busy.none ? () => _open(intent) : null,
            icon: _busy == _Busy.opening
                ? const SizedBox.square(
                    dimension: 16,
                    child: CircularProgressIndicator(strokeWidth: 2))
                : const Icon(Icons.arrow_forward_rounded),
            label: Text(t('Continue to ${intent.title(false)}',
                'Ci gaba zuwa ${intent.title(true)}')),
          ),
          const SizedBox(height: 6),
          Text(
              t('You will review and confirm everything on that screen.',
                  'Za ka duba ka tabbatar da komai a wannan shafin.'),
              style: tt.labelSmall?.copyWith(fontSize: 12.5)),
        ],
      ],
    );
  }

  Widget _manualChoices(TextTheme tt) {
    return Padding(
      padding: const EdgeInsets.only(top: 14),
      child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text(
                _intent == null
                    ? t('Choose a service', 'Zabi sabis')
                    : t('Or choose another service', 'Ko zabi wani sabis'),
                style: tt.titleMedium),
            const SizedBox(height: 8),
            Wrap(spacing: 8, runSpacing: 8, children: <Widget>[
              for (final MagicIntent c in _choices)
                ChoiceChip(
                  key: Key('magic-choice-${c.name}'),
                  label: Text(c.title(_hausa)),
                  selected: _intent == c,
                  onSelected: _busy == _Busy.none
                      ? (_) => setState(() {
                            _intent = c;
                            _heard ??= c.title(_hausa);
                            _setNotice(null);
                          })
                      : null,
                ),
            ]),
          ]),
    );
  }

  Widget _billCard(TextTheme tt) {
    final bool idle = _busy == _Busy.none;
    return _Panel(
      children: <Widget>[
        Row(children: <Widget>[
          Expanded(
              child: Text(t('Review your bill', 'Duba takardar ku'),
                  style: tt.titleMedium)),
          IconButton(
            tooltip: t('Discard scan', 'Watsar'),
            icon: const Icon(Icons.close_rounded),
            onPressed: () => setState(() {
              _billOpen = false;
              _billRaw.clear();
              _billAccount.clear();
              _billAmount.clear();
            }),
          ),
        ]),
        Text(
            t('Scans can be wrong. Check each field against your paper bill. Empty means we could not read it safely.',
                'Dubawa na iya kuskure. Kwatanta kowane fili da takardar ku. Babu komai yana nufin ba mu karanta shi lafiya ba.'),
            style: tt.bodyMedium),
        const SizedBox(height: 12),
        TextField(
          controller: _billRaw,
          minLines: 2,
          maxLines: 5,
          onChanged: (_) => setState(() => _billConfirmed = false),
          decoration: InputDecoration(
            labelText: t('Text read from bill', 'Rubutun da aka karanta'),
            suffixIcon: IconButton(
              tooltip: t('Read fields again', 'Sake karantawa'),
              icon: const Icon(Icons.refresh_rounded),
              onPressed: _reparseBill,
            ),
          ),
        ),
        const SizedBox(height: 10),
        _copyField(
            'magic-bill-account',
            _billAccount,
            t('Meter / account number', 'Lambar mita / asusu'),
            TextInputType.text),
        const SizedBox(height: 10),
        _copyField(
            'magic-bill-amount',
            _billAmount,
            t('Amount (NGN)', 'Kudi (NGN)'),
            const TextInputType.numberWithOptions(decimal: true)),
        const SizedBox(height: 8),
        Material(
          type: MaterialType.transparency,
          child: CheckboxListTile(
            key: const Key('magic-bill-confirm'),
            contentPadding: EdgeInsets.zero,
            controlAffinity: ListTileControlAffinity.leading,
            value: _billConfirmed,
            onChanged: (bool? v) => setState(() => _billConfirmed = v ?? false),
            title: Text(
                t('I checked these details', 'Na duba wadannan bayanai'),
                style: tt.bodyLarge),
          ),
        ),
        Text(
            t('These are not filled in for you. Copy them, then enter them yourself on the Electricity screen.',
                'Ba za a cike maka su ba. Kwafa su, sannan ka shigar da kanka a shafin Wutar Lantarki.'),
            style: tt.labelSmall?.copyWith(fontSize: 12.5)),
        const SizedBox(height: 12),
        FilledButton.icon(
          key: const Key('magic-continue'),
          onPressed: idle && _billConfirmed
              ? () => _open(MagicIntent.electricity)
              : null,
          icon: const Icon(Icons.bolt_rounded),
          label: Text(t('Continue to Electricity',
              'Ci gaba zuwa ${MagicIntent.electricity.title(true)}')),
        ),
      ],
    );
  }

  Widget _copyField(
      String key, TextEditingController c, String label, TextInputType type) {
    return TextField(
      key: Key(key),
      controller: c,
      keyboardType: type,
      onChanged: (_) => setState(() => _billConfirmed = false),
      decoration: InputDecoration(
        labelText: label,
        suffixIcon: IconButton(
          tooltip: t('Copy $label', 'Kwafi $label'),
          icon: const Icon(Icons.copy_rounded),
          onPressed: c.text.trim().isEmpty ? null : () => _copy(label, c.text),
        ),
      ),
    );
  }
}

class _LanguageToggle extends StatelessWidget {
  const _LanguageToggle(
      {super.key, required this.hausa, required this.onChanged});
  final bool hausa;
  final ValueChanged<bool> onChanged;

  @override
  Widget build(BuildContext context) {
    return Semantics(
      label: 'Language',
      child: SegmentedButton<bool>(
        showSelectedIcon: false,
        style: SegmentedButton.styleFrom(
          selectedBackgroundColor: ServicePayColors.accent,
          selectedForegroundColor: ServicePayColors.onAccent,
          foregroundColor: ServicePayColors.muted,
          side: const BorderSide(color: ServicePayColors.border),
          visualDensity: VisualDensity.compact,
        ),
        segments: const <ButtonSegment<bool>>[
          ButtonSegment<bool>(value: false, label: Text('EN')),
          ButtonSegment<bool>(value: true, label: Text('HA')),
        ],
        selected: <bool>{hausa},
        onSelectionChanged: (Set<bool> s) => onChanged(s.first),
      ),
    );
  }
}

class _ActionTile extends StatelessWidget {
  const _ActionTile(
      {super.key,
      required this.icon,
      required this.label,
      required this.busy,
      required this.onTap});
  final IconData icon;
  final String label;
  final bool busy;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final bool enabled = onTap != null;
    return Semantics(
      button: true,
      enabled: enabled,
      label: label,
      excludeSemantics: true,
      child: Material(
        color: busy ? ServicePayColors.brand : ServicePayColors.surface,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(18),
          side: BorderSide(
              color: busy ? ServicePayColors.accent : ServicePayColors.border),
        ),
        child: InkWell(
          borderRadius: BorderRadius.circular(18),
          onTap: onTap,
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 84),
            child: Padding(
              padding: const EdgeInsets.all(12),
              child: Column(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: <Widget>[
                    Icon(icon,
                        size: 28,
                        color: enabled
                            ? ServicePayColors.accent
                            : ServicePayColors.disabled),
                    const SizedBox(height: 6),
                    Text(label,
                        textAlign: TextAlign.center,
                        style: TextStyle(
                            fontWeight: FontWeight.w700,
                            color: enabled
                                ? ServicePayColors.ink
                                : ServicePayColors.disabled)),
                  ]),
            ),
          ),
        ),
      ),
    );
  }
}

class _Notice extends StatelessWidget {
  const _Notice({super.key, required this.text, required this.error});
  final String text;
  final bool error;

  @override
  Widget build(BuildContext context) {
    final Color c = error ? ServicePayColors.danger : ServicePayColors.info;
    return Semantics(
      liveRegion: true,
      child: Padding(
        padding: const EdgeInsets.only(top: 12),
        child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Icon(error ? Icons.error_outline : Icons.info_outline,
                  color: c, size: 20),
              const SizedBox(width: 8),
              Expanded(
                  child: Text(text, style: TextStyle(color: c, height: 1.35))),
            ]),
      ),
    );
  }
}

class _Panel extends StatelessWidget {
  const _Panel({required this.children});
  final List<Widget> children;

  @override
  Widget build(BuildContext context) {
    return Container(
      width: double.infinity,
      margin: const EdgeInsets.only(top: 16),
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: ServicePayColors.surface,
        borderRadius: BorderRadius.circular(20),
        border: Border.all(color: ServicePayColors.border),
      ),
      child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch, children: children),
    );
  }
}

/// Bright-green breathing orb. Static when the platform requests reduced
/// motion; pulses faster while listening or scanning.
class _MagicOrb extends StatefulWidget {
  const _MagicOrb(
      {required this.active, required this.still, required this.label});
  final bool active;
  final bool still;
  final String label;

  @override
  State<_MagicOrb> createState() => _MagicOrbState();
}

class _MagicOrbState extends State<_MagicOrb>
    with SingleTickerProviderStateMixin {
  late final AnimationController _c = AnimationController(
      vsync: this, duration: const Duration(milliseconds: 2600));

  @override
  void initState() {
    super.initState();
    _sync();
  }

  @override
  void didUpdateWidget(_MagicOrb old) {
    super.didUpdateWidget(old);
    _sync();
  }

  void _sync() {
    _c.duration = Duration(milliseconds: widget.active ? 1100 : 2600);
    if (widget.still) {
      _c.stop();
      _c.value = 0.5;
    } else if (!_c.isAnimating) {
      _c.repeat(reverse: true);
    } else {
      _c.repeat(reverse: true);
    }
  }

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final double size = math.min(MediaQuery.sizeOf(context).width * 0.42, 168);
    return Semantics(
      label: widget.label,
      image: true,
      child: SizedBox.square(
        dimension: size * 1.25,
        child: AnimatedBuilder(
          animation: _c,
          builder: (BuildContext context, Widget? _) {
            final double v = Curves.easeInOut.transform(_c.value);
            return Center(
              child: Transform.scale(
                scale: 0.94 + v * 0.08,
                child: Container(
                  width: size,
                  height: size,
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    gradient: const RadialGradient(
                      center: Alignment(-0.3, -0.35),
                      colors: <Color>[
                        Color(0xFFD9FFEF),
                        ServicePayColors.accent,
                        ServicePayColors.brand,
                        ServicePayColors.brandSoft,
                      ],
                      stops: <double>[0.0, 0.35, 0.75, 1.0],
                    ),
                    boxShadow: <BoxShadow>[
                      BoxShadow(
                        color: ServicePayColors.accent
                            .withValues(alpha: 0.25 + v * 0.3),
                        blurRadius: 24 + v * 26,
                        spreadRadius: 2 + v * 6,
                      ),
                    ],
                  ),
                  child: Icon(
                    widget.active
                        ? Icons.graphic_eq_rounded
                        : Icons.auto_awesome_rounded,
                    size: size * 0.32,
                    color: ServicePayColors.onAccent.withValues(alpha: 0.85),
                  ),
                ),
              ),
            );
          },
        ),
      ),
    );
  }
}
