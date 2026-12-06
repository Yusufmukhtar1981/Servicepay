import 'magic_voice_controller.dart';
import 'magic_voice_stub.dart' if (dart.library.io) 'magic_voice_mobile.dart'
    as platform;

MagicRecorderPort createMagicRecorder() => platform.createRecorder();
MagicPlayerPort createMagicPlayer() => platform.createPlayer();
bool get magicVoicePlatformSupported => platform.voiceSupported;
