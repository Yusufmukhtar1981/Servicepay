# Native Marketing & AI Manager

## Integration and scope

The native Flutter `MarketingHubScreen` replaces the external-site launcher
inside the existing Admin navigation. It uses the existing Admin JWT session
and `/api/admin/marketing/manager` APIs. There is no iframe, Clerk, SSO or new
login system. Production deployment requires subsequent owner approval.

Existing Marketing department, Marketing Management, campaigns, canonical
content records, budgets, analytics, staff permissions and audit trails remain
in place. Campaign, analytics and department audit views are reused directly.

## Modules

- AI Marketing Manager: approved-facts-grounded saved review drafts.
- Content Studio and Social Media Manager: canonical content editing,
  submission, independent approval and manual publication evidence.
- Poster Designer: editable headline/copy/CTA and native text-layout preview.
  It does not claim AI imagery or automatic poster distribution.
- Video Studio: script and production brief, not a rendered video.
- WhatsApp Leads: explicit consent/evidence, revision checks and revocation;
  no automatic contact import or messaging.
- Referral Marketing: reviewable communication plans, no changes to financial
  referrals, attribution, commission rates or customer rewards.
- Calendar: scheduled content with pagination; sorting covers the displayed
  page, not an asserted complete calendar.
- Settings, approvals, analytics and audit: existing Admin role authority and
  persisted marketing records, with explicit unavailable integration states.

## Storage and authorization

All records remain in the existing `marketingrecords` namespace. New
discriminators are `nativeLead`, `nativeReferral`, `nativeSettings`,
`nativeQuota` and `nativeRequest`; no new collection or index is created.
Existing readiness checks fail closed when the namespace/indexes are missing.
Nothing is provisioned on startup. An unavailable production namespace is a
release blocker, not permission for automatic creation.

Every new route runs after existing `protect` and `loadStaffRole`, requires
`staffAccess.isHeadOffice`, and returns `Cache-Control: private, no-store`.
Private lead/settings/request records cannot be requested through the original
generic record endpoints. Shared department audit entries for private manager
records exclude contact details, approved facts and provider errors.

All new approval paths use record revisions and independent contributors.
Canonical content/budget decisions also check recorded material-edit history
so legacy records without contributor arrays cannot bypass independent review.
Marketing approvals never transfer money or authorize customer-wallet changes.

## AI configuration and safety

The native extension reuses the existing backend `aiProvider.service.js`
configuration, not the standalone Hub's Clerk or database configuration.
It does not change any provider credentials. Configuration readiness is exposed
only as a boolean. An administrator must save approved facts and explicitly set
a daily request limit (0 disables; maximum 100). Request limits are not a claim
of a dollar-denominated spending cap.

Settings and quota reservation serialize through a shared marketing document
inside MongoDB transactions. Provider calls happen outside transactions,
have a maximum 60-second timeout, no redirects and no automatic retries.
Failed/uncertain requests retain their quota reservation.

Provider failures emit one bounded `MARKETING_AI_PROVIDER_FAILURE` server-log
event. It contains only the server-generated native request ID, a fixed failure
kind, a numeric upstream HTTP status and exact allowlisted transport/provider
error codes. Unknown values become null/unclassified. Exceptions, messages,
stacks, URLs, headers, prompts, response bodies and customer fields are never
serialized. Log-sink failure cannot change the existing quota, failure or
no-retry behavior. These diagnostics are not included in client responses,
Marketing records or shared audit payloads. They cannot recover details from
requests that failed before this diagnostic patch.

Generation persists an idempotent dispatch record before calling the provider.
The same key returns its completed draft or a conflict for an already dispatched
uncertain request; it never generates twice. The UI retains the key following
ambiguous failures and offers only an explicit same-key status retry or a
clearly separate new request. No output becomes approved or published
automatically.

## Preservation and deployment

The standalone app, original SQLite data and verified backups are untouched.
No import or identity mapping is automatic. Migrating those records requires
an approved mapping, preserving original authorship and permissions.

No customer app code, financial API, wallet logic, payment integration or
commission calculation is part of this release. Deploy only after owner approval
through the existing independent Backend and Admin pipelines, never Workspace
Publish. Customer deployment and Android generation are not needed.

## Verification commands

Install the exact nested backend dependencies with its frozen lockfile.
Run Mongo integration tests in a clean child environment with no inherited
production URI/provider keys:

```
env -i PATH="$PATH" HOME="$HOME" NODE_ENV=test \
 JWT_SECRET=native-marketing-disposable-test-key \
 MONGOMS_DOWNLOAD_DIR=/home/runner/workspace/.cache/mongodb-binaries \
 node --test --test-concurrency=1 \
 artifacts/api-server/servicepay/backend/test/marketingManager.integration.test.js \
 artifacts/api-server/servicepay/backend/test/marketing.integration.test.js \
 artifacts/api-server/servicepay/backend/test/marketingPerformance.integration.test.js
```

Use the cached Flutter 3.32 SDK matching the existing lockfile. Run analysis and
the focused marketing navigation/API/widget suites, then build `lib/main.dart`
in release mode. Keep output under ignored local directories.

`test/fixtures/marketingManager.preview.js` and Flutter
`test/marketing_manager_browser.dart` are opt-in disposable browser verification
fixtures, never production entry points. The server refuses inherited secrets
and starts only a local replica set with synthetic accounts and mocked AI.
The Flutter target reuses the real Admin login widget with an injected transport
restricted to fixture authentication. It renders the actual native manager,
not the entire production Admin shell. Report this evidence separately from a
production login or deployment. Stop it and restore the normal Admin preview
after verification.

## Completed verification

- 82 backend integration/regression tests passed across the native manager,
  existing Marketing department and Marketing Performance suites.
- 29 Flutter navigation, API and widget tests passed; targeted analysis reported
  no issues. The native manager checks include a 320-pixel layout and clearing
  visible records after authorization failure.
- The full Admin `lib/main.dart` release build succeeded with the existing
  locked Flutter SDK. Output: `.local/native-marketing-admin-release`.
- An independent browser pass used the actual Admin login widget and controller
  with synthetic accounts in the disposable fixture: login, persisted Settings,
  mocked AI draft creation, submission, logout, independent reviewer login,
  approval, saved lead/consent, mobile record/editor and logout succeeded.
- The browser target renders the actual manager but a test shell rather than
  the complete production Admin navigation. Full navigation visibility and
  existing tools were covered by Flutter/regression tests, not a production
  browser session.
- Minor mobile consent-label and save-confirmation wording found by the browser
  pass was corrected; mobile navigation explicitly indicates horizontal swipe.
- No real AI/provider messages or ad spending occurred. Production accounts,
  production storage readiness and live AI credentials were not tested or
  changed. Production is not deployed and awaits explicit owner approval.
