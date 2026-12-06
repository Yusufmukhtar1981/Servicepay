import 'dart:async';

import 'package:flutter/material.dart';

import '../servicepay_theme.dart';
import 'magic_voice_controller.dart';

/// Voice controls for Magic. Listening, review and spoken guidance are kept
/// visually distinct. Nothing is sent until the customer taps Send, and no
/// voice action can complete a payment: payments still require the secure
/// ServicePay confirmation screen and transaction PIN.
class MagicVoicePanel extends StatefulWidget {
  const MagicVoicePanel(
      {super.key, required this.controller, this.hausa = false});
  final MagicVoiceController controller;
  final bool hausa;

  @override
  State<MagicVoicePanel> createState() => _MagicVoicePanelState();
}

class _MagicVoicePanelState extends State<MagicVoicePanel>
    with SingleTickerProviderStateMixin {
  final TextEditingController _edit = TextEditingController();
  late final AnimationController _pulse = AnimationController(
      vsync: this, duration: const Duration(milliseconds: 1100));
  MagicVoicePhase? _lastPhase;
  bool _reduceMotion = false;

  String t(String en, String ha) => widget.hausa ? ha : en;
  MagicVoiceController get c => widget.controller;

  @override
  void initState() {
    super.initState();
    c.addListener(_sync);
    _sync();
  }

  @override
  void didUpdateWidget(MagicVoicePanel old) {
    super.didUpdateWidget(old);
    if (old.controller != widget.controller) {
      old.controller.removeListener(_sync);
      _lastPhase = null;
      widget.controller.addListener(_sync);
      _sync();
    }
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _reduceMotion = MediaQuery.maybeDisableAnimationsOf(context) ?? false;
    _syncPulse();
  }

  void _sync() {
    final MagicVoicePhase p = c.phase;
    // Seed the editor only when entering review, never on later rebuilds.
    if (p == MagicVoicePhase.review && _lastPhase != MagicVoicePhase.review) {
      _edit.value = TextEditingValue(
          text: c.transcript,
          selection: TextSelection.collapsed(offset: c.transcript.length));
    } else if (p != MagicVoicePhase.review &&
        _lastPhase == MagicVoicePhase.review) {
      _edit.clear();
    }
    _lastPhase = p;
    _syncPulse();
  }

  void _syncPulse() {
    final bool want = c.isRecording && !_reduceMotion;
    if (want && !_pulse.isAnimating) {
      _pulse.repeat(reverse: true);
    } else if (!want && _pulse.isAnimating) {
      _pulse
        ..stop()
        ..value = 0;
    }
  }

  @override
  void dispose() {
    c.removeListener(_sync);
    _pulse.dispose();
    _edit.dispose();
    super.dispose();
  }

  String _phaseLabel(MagicVoicePhase p) => switch (p) {
        MagicVoicePhase.ready => t('Ready', 'A shirye'),
        MagicVoicePhase.starting =>
          t('Starting microphone', 'Ana kunna makirufo'),
        MagicVoicePhase.recording => t('Recording', 'Ana nadawa'),
        MagicVoicePhase.processing =>
          t('Processing voice', 'Ana sarrafa murya'),
        MagicVoicePhase.review => t('Review your words', 'Duba kalmominka'),
        MagicVoicePhase.responding =>
          t('Magic is responding', 'Magic na amsawa'),
        MagicVoicePhase.loadingSpeech =>
          t('Preparing spoken reply', 'Ana shirya amsa ta murya'),
        MagicVoicePhase.speaking => t('Speaking', 'Ana magana'),
        MagicVoicePhase.paused => t('Speech paused', 'An dakatar da magana'),
        MagicVoicePhase.interrupted => t('Interrupted', 'An katse'),
        MagicVoicePhase.error => t('Something went wrong', 'An sami matsala'),
      };

  Color _phaseColor(MagicVoicePhase p) => switch (p) {
        MagicVoicePhase.recording => ServicePayColors.danger,
        MagicVoicePhase.review => ServicePayColors.warning,
        MagicVoicePhase.speaking ||
        MagicVoicePhase.paused ||
        MagicVoicePhase.loadingSpeech =>
          ServicePayColors.info,
        MagicVoicePhase.interrupted ||
        MagicVoicePhase.error =>
          ServicePayColors.danger,
        _ => ServicePayColors.accent,
      };

  IconData _phaseIcon(MagicVoicePhase p) => switch (p) {
        MagicVoicePhase.recording => Icons.fiber_manual_record_rounded,
        MagicVoicePhase.review => Icons.edit_note_rounded,
        MagicVoicePhase.speaking ||
        MagicVoicePhase.paused ||
        MagicVoicePhase.loadingSpeech =>
          Icons.graphic_eq_rounded,
        MagicVoicePhase.interrupted => Icons.pause_circle_outline_rounded,
        MagicVoicePhase.error => Icons.error_outline_rounded,
        MagicVoicePhase.processing ||
        MagicVoicePhase.responding ||
        MagicVoicePhase.starting =>
          Icons.hourglass_top_rounded,
        _ => Icons.mic_none_rounded,
      };

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: c,
      builder: (BuildContext context, _) => _body(context),
    );
  }

  Widget _body(BuildContext context) {
    final TextTheme tt = Theme.of(context).textTheme;
    final MagicVoicePhase p = c.phase;
    final Color tone = _phaseColor(p);
    final bool idle = p == MagicVoicePhase.ready ||
        p == MagicVoicePhase.interrupted ||
        p == MagicVoicePhase.error;

    return Container(
      key: const Key('magic-voice-panel'),
      margin: const EdgeInsets.only(top: 16),
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: ServicePayColors.surface,
        borderRadius: BorderRadius.circular(20),
        border: Border.all(
            color: c.isRecording
                ? ServicePayColors.danger
                : ServicePayColors.border,
            width: c.isRecording ? 1.6 : 1),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: <Widget>[
          // Status header
          Semantics(
            liveRegion: true,
            label:
                '${_phaseLabel(p)}${c.isRecording ? ', ${c.timerLabel}' : ''}',
            child: ExcludeSemantics(
              child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Row(children: <Widget>[
                      _indicator(p, tone),
                      const SizedBox(width: 10),
                      Expanded(
                        child: Text(_phaseLabel(p),
                            key: const Key('magic-voice-phase'),
                            style: tt.titleMedium?.copyWith(color: tone),
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis),
                      ),
                    ]),
                    if (c.isRecording || p == MagicVoicePhase.processing)
                      Text('${c.timerLabel} / 01:00',
                          key: const Key('magic-voice-timer'),
                          style: tt.labelLarge?.copyWith(
                              fontFeatures: const <FontFeature>[
                                FontFeature.tabularFigures()
                              ])),
                  ]),
            ),
          ),
          if (c.isRecording) ...<Widget>[
            const SizedBox(height: 10),
            ClipRRect(
              borderRadius: BorderRadius.circular(4),
              child: LinearProgressIndicator(
                key: const Key('magic-voice-progress'),
                minHeight: 4,
                value: c.seconds / MagicVoiceController.maxSeconds,
                color: ServicePayColors.danger,
              ),
            ),
            const SizedBox(height: 8),
            Text(
                t('Listening. Tap STOP when you finish. Recording ends at one minute.',
                    'Ana saurara. Danna STOP idan ka gama. Nadin yana tsayawa a minti daya.'),
                style: tt.bodyMedium),
          ],
          if (p == MagicVoicePhase.processing ||
              p == MagicVoicePhase.responding ||
              p == MagicVoicePhase.starting ||
              p == MagicVoicePhase.loadingSpeech) ...<Widget>[
            const SizedBox(height: 10),
            const LinearProgressIndicator(
                minHeight: 3, key: Key('magic-voice-busy')),
          ],
          if (idle) ...<Widget>[
            const SizedBox(height: 14),
            Text(t('Voice language', 'Harshen murya'), style: tt.labelMedium),
            const SizedBox(height: 6),
            Wrap(spacing: 8, runSpacing: 8, children: <Widget>[
              _lang('auto', t('Auto', 'Kai tsaye')),
              _lang('ha', 'Hausa'),
              _lang('en', 'English'),
            ]),
            const SizedBox(height: 6),
            Text(
                t('Recognition quality may vary by language and device.',
                    'Ingancin ganewa na iya bambanta da harshe da na\'ura.'),
                style: tt.bodySmall),
          ],
          if (p == MagicVoicePhase.review) _review(tt),
          const SizedBox(height: 14),
          _controls(p),
          if (c.notice != null) ...<Widget>[
            const SizedBox(height: 12),
            _notice(c.notice!, p, tt),
          ],
          const SizedBox(height: 12),
          Text(
            t('Finished recordings are sent to ElevenLabs for transcription; replies use its cloud speech. Do not speak secrets. Voice shares Magic’s daily USD 2 cap and never makes a payment; confirm with your PIN on the secure screen.',
                'Ana tura nadin murya zuwa ElevenLabs don rubutawa da karanta amsa. Kada ka fadi sirri. Murya tana amfani da iyakar Magic ta USD 2 a rana. Sai ka tabbatar da biyan kudi da PIN a shafi mai tsaro.'),
            key: const Key('magic-voice-privacy'),
            style: tt.bodySmall?.copyWith(fontSize: 12.5),
          ),
        ],
      ),
    );
  }

  Widget _indicator(MagicVoicePhase p, Color tone) {
    final Widget dot = Container(
      key: const Key('magic-voice-indicator'),
      width: 36,
      height: 36,
      decoration: BoxDecoration(
        shape: BoxShape.circle,
        color: tone.withValues(alpha: 0.16),
        border: Border.all(color: tone, width: 1.4),
      ),
      child: Icon(_phaseIcon(p), size: 18, color: tone),
    );
    if (!c.isRecording || _reduceMotion) return dot;
    return AnimatedBuilder(
      animation: _pulse,
      builder: (_, Widget? child) => Transform.scale(
          scale: 1 + _pulse.value * 0.12,
          child: Opacity(opacity: 1 - _pulse.value * 0.35, child: child)),
      child: dot,
    );
  }

  Widget _lang(String code, String label) => ChoiceChip(
        key: Key('magic-voice-lang-$code'),
        label: Text(label),
        selected: c.language == code,
        onSelected: (_) {
          // The controller exposes language as a plain field.
          c.language = code;
          setState(() {});
        },
      );

  Widget _review(TextTheme tt) {
    return Padding(
      padding: const EdgeInsets.only(top: 12),
      child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: <Widget>[
            TextField(
              key: const Key('magic-voice-transcript'),
              controller: _edit,
              minLines: 2,
              maxLines: 6,
              maxLength: 2000,
              textInputAction: TextInputAction.newline,
              decoration: InputDecoration(
                labelText: t('What Magic heard', 'Abin da Magic ya ji'),
                helperText: t(
                    'Edit if needed. Nothing is sent until you tap Send.',
                    'Gyara idan ya dace. Ba a tura komai sai ka danna Tura.'),
                helperMaxLines: 3,
              ),
              onChanged: (_) => setState(() {}),
            ),
          ]),
    );
  }

  Widget _controls(MagicVoicePhase p) {
    final List<Widget> b = <Widget>[];
    switch (p) {
      case MagicVoicePhase.recording:
        b.add(FilledButton.icon(
          key: const Key('magic-voice-stop'),
          style: FilledButton.styleFrom(
              backgroundColor: ServicePayColors.danger,
              foregroundColor: const Color(0xFF3A0A05)),
          onPressed: () => unawaited(c.stopRecording()),
          icon: const Icon(Icons.stop_rounded),
          label: const Text('STOP'),
        ));
        b.add(OutlinedButton.icon(
          key: const Key('magic-voice-cancel'),
          onPressed: () => unawaited(c.cancelRecording()),
          icon: const Icon(Icons.close_rounded),
          label: Text(t('CANCEL', 'SOKE')),
        ));
      case MagicVoicePhase.starting:
        b.add(OutlinedButton.icon(
          key: const Key('magic-voice-cancel'),
          onPressed: () => unawaited(c.cancelRecording()),
          icon: const Icon(Icons.close_rounded),
          label: Text(t('CANCEL', 'SOKE')),
        ));
      case MagicVoicePhase.review:
        final String text = _edit.text.trim();
        b.add(FilledButton.icon(
          key: const Key('magic-voice-send'),
          onPressed: text.isEmpty || text.length > 2000
              ? null
              : () => unawaited(c.submitTranscript(_edit.text)),
          icon: const Icon(Icons.send_rounded),
          label: Text(t('Send', 'Tura')),
        ));
        b.add(OutlinedButton.icon(
          key: const Key('magic-voice-discard'),
          onPressed: () => unawaited(c.cancelRecording()),
          icon: const Icon(Icons.delete_outline_rounded),
          label: Text(t('Discard', 'Jefar')),
        ));
        b.add(TextButton.icon(
          key: const Key('magic-voice-rerecord'),
          onPressed: () async {
            await c.cancelRecording();
            await c.startRecording();
          },
          icon: const Icon(Icons.mic_rounded),
          label: Text(t('Record again', 'Sake nadawa')),
        ));
      case MagicVoicePhase.speaking:
        b.add(FilledButton.icon(
          key: const Key('magic-voice-pause'),
          onPressed: () => unawaited(c.pause()),
          icon: const Icon(Icons.pause_rounded),
          label: Text(t('Pause', 'Dakata')),
        ));
        b.add(_stopSpeech());
      case MagicVoicePhase.paused:
        b.add(FilledButton.icon(
          key: const Key('magic-voice-resume'),
          onPressed: c.muted ? null : () => unawaited(c.resume()),
          icon: const Icon(Icons.play_arrow_rounded),
          label: Text(t('Resume', 'Ci gaba')),
        ));
        b.add(_stopSpeech());
      case MagicVoicePhase.loadingSpeech:
        b.add(_stopSpeech());
      case MagicVoicePhase.processing:
      case MagicVoicePhase.responding:
        break;
      case MagicVoicePhase.ready:
      case MagicVoicePhase.interrupted:
      case MagicVoicePhase.error:
        b.add(FilledButton.icon(
          key: const Key('magic-voice-mic'),
          onPressed: () => unawaited(c.startRecording()),
          icon: const Icon(Icons.mic_rounded),
          label: Text(t('Speak', 'Yi magana')),
        ));
        if (c.hasResponse && !c.muted) {
          b.add(OutlinedButton.icon(
            key: const Key('magic-voice-play'),
            onPressed: () => unawaited(c.replay()),
            icon: const Icon(Icons.replay_rounded),
            label: Text(t('Play reply', 'Kunna amsa')),
          ));
        }
    }
    if (p != MagicVoicePhase.recording && p != MagicVoicePhase.starting) {
      b.add(TextButton.icon(
        key: const Key('magic-voice-mute'),
        onPressed: () => unawaited(c.toggleMute()),
        icon:
            Icon(c.muted ? Icons.volume_off_rounded : Icons.volume_up_rounded),
        label:
            Text(c.muted ? t('Unmute', 'Bude murya') : t('Mute', 'Rufe murya')),
      ));
    }
    return Wrap(spacing: 8, runSpacing: 8, children: b);
  }

  Widget _stopSpeech() => OutlinedButton.icon(
        key: const Key('magic-voice-stop-speech'),
        onPressed: () => unawaited(c.stopSpeech()),
        icon: const Icon(Icons.stop_rounded),
        label: Text(t('Stop', 'Tsaya')),
      );

  Widget _notice(String text, MagicVoicePhase p, TextTheme tt) {
    final bool bad =
        p == MagicVoicePhase.error || p == MagicVoicePhase.interrupted;
    final Color col = bad ? ServicePayColors.danger : ServicePayColors.muted;
    return Container(
      key: const Key('magic-voice-notice'),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: ServicePayColors.surfaceRaised,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(
            color: bad ? ServicePayColors.danger : ServicePayColors.border),
      ),
      child:
          Row(crossAxisAlignment: CrossAxisAlignment.start, children: <Widget>[
        Icon(bad ? Icons.info_outline_rounded : Icons.shield_outlined,
            size: 18, color: col),
        const SizedBox(width: 8),
        Expanded(child: Text(text, style: tt.bodyMedium?.copyWith(color: col))),
      ]),
    );
  }
}
