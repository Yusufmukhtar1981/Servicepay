# Magic voice upgrade — local readiness

## Release status

Not deployed. No new APK/AAB packaged. Existing release projects, application ID,
signing material, Firebase, Customer financial workflows and backend production
configuration are unchanged.

The latest cloud-provider validation is blocked. ElevenLabs model and voice
catalogue requests returned HTTP 401 after the permission update. The original
model error identified `missing_permissions` / `models_read`; an installed
integration is not evidence that speech requests are authorized. No paid speech
requests have been made.

## Implementation

- Android PCM capture is owned by the application, not the short-phrase speech
  recognizer. The previous recognizer's silence/final-result windows do not
  control the new recording path.
- Monotonic 60-second limit; STOP and CANCEL; bounded mono 16 kHz / 16-bit WAV.
  Long silence does not complete a recording. OS stream interruption discards
  the clip and does not submit a partial request.
- STOP/maximum duration transcribe the completed recording. Transcripts are
  editable and require an explicit Send before conversational processing.
- Hausa, English and automatic/mixed transcription request options. Explicit
  Hausa/English selection also selects the response language; automatic
  transcription otherwise preserves the existing HA/EN response preference.
- Existing assistant replies connect to cloud speech, not a second chat
  completion. Catalogue greetings do not spend speech budget simply on opening
  the page. Replay caches the last response in memory. Play, pause, resume,
  stop and mute are provided; microphone startup first stops speech.
- Session-bound authorization before and after HTTP responses, cached replay,
  recording and transcript submission. Late replies cannot reappear in a new
  recording/session.
- Unsupported platforms do not make automatic paid speech requests. This new
  recording/playback adapter is Android-only; existing typed web use remains.

## Backend and cost safeguards

Authenticated CUSTOMER-only routes under `/api/magic/voice`:

- GET `/capabilities`
- POST `/transcribe` — `audio/wav`; maximum 60 seconds
- POST `/speak` — existing guidance text, maximum 400 characters; English/Hausa

Private values, malformed audio, unknown languages and oversized responses are
rejected. Audio/text bodies and upstream credential errors are not logged by
these handlers. Recordings are not written to disk or a new database collection.
Cloud processing is disclosed; provider zero-retention is not claimed.

Interpretation and speech reserve against the same existing global Magic
USD 2/day allowance. Current conservative reservations: USD 0.10 per
transcription and USD 0.50 per synthesis; existing interpretation remains
USD 0.10. This intentionally permits only a small number of daily voice turns.
These are admission reservations, **not measured provider prices**.

Production voice remains fail-closed until all voice enablement,
model/language-capability and cost-bound verification flags are explicitly
configured. A selected voice's licence/royalties and model/account prices must
be verified before enabling those flags.

Provider POSTs have a 30-second deadline and no automatic retry. Ambiguous
failures retain their budget reservation. Request keys coalesce identical
in-flight requests; changed payloads with the same key conflict. A bounded
16-entry / 2-minute process-local cache is not cross-process durable
idempotency. It is for voice requests only, never financial authorization.

The Replit connector is usable only in an authorized Replit runtime. The
external Render backend requires separately approved Magic-only speech
credentials/configuration; its existing OpenAI, Support and Marketing
credentials must not be repurposed. No production speech credential was added.

## Evidence and limitations

- Targeted backend suite: 57 tests passed. After the final cache/auth refinements,
  the affected voice/router subset passed all 21 tests.
- Flutter canonical SDK: 50 unique targeted cases passed across focused runs
  (31 existing conversation/API/Home cases, 4 new API cases, and 15 current
  controller/UI cases).
- Native release SDK: all 19 new voice cases passed.
- Narrow-phone/reduced-motion tests found a large-text timer overflow. It was
  fixed and rechecked at 320 px with 1x/2x text scaling.
- Timing tests use simulated elapsed clocks and mocked audio/providers. They
  do not prove real microphone duration, recognition accuracy, naturalness,
  Bluetooth routing, telephone interruption or physical-device playback.
- A broader unchanged Support/DATA-PIN regression invocation reached 55
  passing cases and zero reported failures before its 60-second command cap.
  That invocation did not finish and is not claimed as a passed full suite.
- Changed Magic sources and tests pass canonical Flutter analysis with no
  issues.
- ARM64 native release compilation passed both `compileFlutterBuildRelease`
  and `compileReleaseKotlin` in 4m 59s. No APK/AAB was packaged. All 693
  original protected source/configuration files remained byte-identical;
  application ID remains `ng.servicepay.app`, min SDK 24 and target SDK 36.
  Native and canonical recording drivers both resolve to `record_android`
  1.5.2. The previously signed build-34 AAB checksum is unchanged.
- Detailed build status and logs are in
  `generated-artifacts/magic-voice-native/`.

## Remaining release gates

1. Repair authorization on the exact connected ElevenLabs credential; confirm
   model and voice catalogue reads without replacing unrelated credentials.
2. Verify actual permitted Hausa/English models, selected voice and account
   pricing, then approve bounded live synthetic speech tests under the same
   global spending cap.
3. Verify 5/20/45/approximately-60-second real recordings, 5–10-second pauses,
   STOP/CANCEL, transcript correction, Hausa/English/mixed speech, playback
   controls, session changes, Bluetooth/headset and interruption on an
   authorized Android device.
4. Configure the approved staging/production runtime securely only with the
   owner's separate approval. No production startup or deployment is implied
   by local compilation.
5. Only after the required voice tests pass, prepare the next appropriately
   versioned signed AAB and verify its integrity/signing before any release.
