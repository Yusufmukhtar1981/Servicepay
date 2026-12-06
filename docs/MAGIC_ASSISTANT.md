# ServicePay Magic assistant (Flutter)

Magic is a multi-turn assistant that works in memory only. It collects details, asks the customer to review them, and then hands off to the existing secure workflow. It never pays, never reports success, and never sends new generic payment HTTP calls. The only exception is `POST /magic/delivery`, which is PIN-protected on the server.

## Contract
- `GET /api/magic/services` is authenticated and fails closed.
  - `featureKey` is converted from camelCase to SNAKE_UPPER (`cableTv` becomes `CABLE_TV`).
  - Ids are converted before matching (`magicNormalizeId`: `transactionStatus` becomes `transaction_status`).
  - An unknown id with the WALLET feature key does not count as the wallet service.
- A service can be used only if it is `available: true`, maps to a handler in this app, and passes the ordinary feature gate (`isBlocked`).
- `POST /api/magic/interpret` receives only redacted text. Labelled PIN/NIN/BVN values (`is`, `=`, `:`, Hausa `dina`) are hidden even when the digits look like a phone number, and they are never kept in conversation slots.

## Support matrix

| Service | Collected in chat | Hand-off (no auto-submit) |
|---|---|---|
| Data | network, phone, bundle or amount; matched against the live plan list | `DataScreen` prefill; existing confirm, PIN and status flow |
| Airtime | network, phone, amount | `AirtimeScreen` prefill; existing quote and PIN |
| Electricity | meter, amount (required); provider and meter type (optional) | `ElectricityScreen(magicPrefill)`. The provider is applied only if exactly one live distribution company (disco) matches. Meter verification and PIN are unchanged. |
| Exam PIN | exam type, quantity (1 to 10) | `ExamPinScreen(magicPrefill)`. The exam type is applied only if exactly one live product matches. |
| Transfer | recipient phone, amount | `TransferScreen(magicPrefill)`. A restored unresolved transfer intent wins. Existing authorization is used. |
| Support | complaint (redacted) | `SupportRequestScreen(initialDescription)`, editable; the customer submits it |
| Transaction status | optional reference | `TransactionsScreen(initialSearch)`, which filters the list |
| Marketplace | search query, optional quantity | `MarketplaceScreen(initialQuery, initialQuantity)`. Search uses the existing catalogue. Product details add N units to the existing cart; the existing checkout and PIN follow. |
| Marketplace orders | none | `MarketplaceMyOrdersScreen` |
| Delivery | pickup, destination, receiver, phone, package (states optional) | `CreateDeliveryScreen(magicMode)`. Fee review, then the existing PIN dialog, then `POST /magic/delivery` with `confirmed:true`, `transactionPin`, `confirmedDeliveryFee`, `confirmedPricingVersion`. Before every POST, the same retained key and a SHA-256 fingerprint of the request are re-persisted under the token owner (`delivery_magic_pending_v2-<owner>`). The write must succeed, otherwise nothing is sent. The session is rechecked after the dialogs and again just before dispatch. |
| Delivery status | none | `DeliveryHistoryScreen` |
| NIN / BVN | nothing (IDs are entered only in the native secure form) | `IdVerificationScreen` / `BvnVerificationScreen` |
| Wallet, Funding, Profile, Referral | none (read-only) | existing authenticated screens |
| Solar, Amana, EduPay, Empowerment, Phone Financing, Keke, Organizations | none | existing guarded screens, which run their own forms, PIN and status |

## Not finished
- **Cable TV:** recognised but refused. `CableScreen` has no live purchase API; it only shows a SnackBar.
- **Flight booking:** not supported.
- **Prefill gaps:** Solar, Amana, EduPay, Empowerment, Phone Financing, Keke and Organizations open without prefill. Marketplace has no single-product auto-pick: the customer chooses from the search results.
- **Spoken replies:** unsupported. `MagicSpeech` stays as an interface only. It defaults to unavailable (`verifiedCapability: false`), so no Read aloud button appears. Speech recognition and typed English/Hausa are unchanged.
- **Hausa speech:** recognition is offered only when the device reports a Hausa locale. Accuracy has not been verified.
