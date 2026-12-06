# Magic conversational gateway

## Trust boundary

The assistant interprets customer intent. It is not a financial execution
authority. The language model can select only a registered, currently available
service ID. Provider catalogue prices, recipients, credentials, transaction
status and financial outcomes cannot be supplied by model output.

- `GET /api/magic/services`: exact CUSTOMER role, existing authentication,
  no-store, read-only current global service settings. Missing settings fail
  closed rather than creating defaults.
- `POST /api/magic/interpret`: same authentication, 2,000-character limit,
  separate per-user rate limit, sensitive-credential rejection, no transcript
  persistence, no model tool calls, no payment side effects, no automatic retry.
- `POST /api/magic/delivery`: separate explicit secure form, current server fee
  and pricing-version confirmation, existing server PIN middleware, existing
  coverage validation and existing Delivery controller. It is also bound to the
  existing global Delivery feature guard. The controller rechecks the mandatory
  pricing version inside its original wallet transaction. Legacy routes and
  payment, refund, commission and rider-assignment logic are unchanged.

Data/Airtime and other workflows continue through their existing authenticated
forms, actual catalogue/quote data, confirmation/PIN, durable request keys and
verified transaction status. Interpretation never submits a purchase.

## AI authorization

Owner-approved Magic allowance: **US$2 per UTC day across all Magic users**,
independent of Smart Support and Marketing.

Known commands are interpreted locally without provider inference. An unknown
command may use one bounded existing OpenAI adapter call only when:

1. `MAGIC_AI_ENABLED` is explicitly `true`.
2. The Magic-only AI configuration has a credential, an allowlisted small
   model (`gpt-4o-mini` or `gpt-4.1-mini`) and the official HTTPS chat endpoint.
3. An atomic database reservation succeeds.

Each inference reserves **US$0.10 conservatively**, allowing at most 20 such
calls/day, not $0.10 of claimed actual provider billing. Reservations survive
errors, timeouts and ambiguous outcomes; there is no retry or automatic refund
of an inference reservation. The existing adapter caps output at 500 tokens.
Do not advertise this reservation figure as measured invoice cost.

The existing `AISupportRateLimit` collection and its exact unique `(user,bucket)`
index are reused with a distinct reserved Magic budget identity ending `000003`
and separate negative rate-limit bucket namespace. Support's identity ending
`000001` and all existing counters are untouched. Missing index/database
readiness prevents inference. No startup migration, index creation, new
financial collection or production setting write is performed by these routes.

The owner authorized a Magic-only credential repair after a read-only production
authentication check rejected the existing shared credential with HTTP 401.
Use only `MAGIC_OPENAI_API_KEY`, optionally `MAGIC_AI_MODEL`; there is no fallback
to Support, Marketing or the workspace-local managed proxy. The shared adapter
accepts an explicit server-owned config for Magic; other callers retain their
original default config. Magic's call timeout is bounded at 10 seconds.

Do not copy or reuse the Marketing-only credential. No provider credential is
included in client code, responses, tests, logs or this document.

## Release checks

- Use a credential-stripped child process and disposable loopback MongoDB for
  tests. The local launcher accepts explicit test filenames only.
- Confirm the production existing budget collection/index using read-only
  metadata before enabling inference; obtain approval for any missing index.
- Confirm the Magic-only AI model/endpoint and authenticate the scoped
  credential without exposing it. Presence alone does not prove authentication.
- Do not enable a provider or claim live AI success from mocked tests.
- Merge Flutter changes into a new isolated native release copy. Preserve
  application ID, upload key, Firebase, provider configuration and History
  pending-notice cleanup. Never edit the historical release project.
- Existing device speech recognition may accept supported installed locales.
  Spoken replies are not configured; do not advertise an unavailable read-aloud
  action or claim Hausa recognition quality without physical-device evidence.
- Cable is explicitly unavailable: the original UI has no purchase endpoint.
  A legacy enabled flag is not evidence of a working subscription integration.

## Rollback

Disable only Magic inference via its explicit activation flag if necessary.
Revert only the Magic route mount/alias and new Magic frontend entry changes
through the existing release process. Preserve existing usage records, all
customer financial records and unresolved payment keys. No database rollback,
counter deletion, transaction replay or provider change is required.
