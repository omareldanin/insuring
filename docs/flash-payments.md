# Flash insurance payments

> **Status:** Flash is currently disabled (`FLASH_ENABLED=false`). UPG is the active payment method — see `upg-payments.md`. When Flash is enabled again, clients choose a method with `{ "provider": "FLASH" }` on checkout.

Implemented for one platform merchant account and EGP. Applies to CAR, LIFE, HEALTH documents and renewals. No card details enter this backend. Insurance compensation claims in `Refund` remain separate from payment refunds.

## Enable the integration

1. Obtain client ID, client secret, numeric Flash web integration ID, webhook signing secret and the correct environment API URL from Flash. The supplied PDF specifies `https://beta-api.useflash.app`; it does not identify a production URL. This implementation expects Flash web links on `useflash.app` domains, not InstaPay QR payloads.
2. Apply the included migration to the intended database using your normal deployment workflow:

   ```sh
   npx prisma migrate deploy
   npx prisma generate
   npm run build
   ```

   The new migration is `src/prisma/migrations/20261015180000_flash_payments/migration.sql`. It adds nullable approved amounts for existing records and new payment/event tables, without changing historical paid flags. The constraints and unique active checkout key are part of the migration; do not substitute `db push` in production. Review any other pending migrations before deploying. No application database migration was run during implementation.
3. Merge `.env.flash.example` into your environment and supply secrets through your deployment secret store. Set `FLASH_ENABLED=true` when the integration is ready. The scheduler and checkout are disabled by default. Do not expose these variables to frontend builds.
4. Give Flash the public HTTPS callback URL `https://YOUR_API_HOST/payments/flash/webhook`. It has HMAC authentication and intentionally does not require a customer JWT. No redirect/return URL parameter is invented: the supplied API contract does not document one.
5. Add the frontend Pay button and status polling described below. Set `PAYMENT_PAGE_BASE_URL` to that existing frontend page if approval messages should contain a link. This repository contains the backend; no frontend page was created.
6. Run a sandbox payment using credentials and signed webhook fixtures supplied by Flash before enabling production traffic.

## Approval endpoints and compatibility changes

`PATCH /document/confirm/:id` now requires an active ADMIN account and this body:

```json
{
  "documentNumber": "INS-100",
  "startDate": "2026-11-01",
  "endDate": "2027-11-01",
  "value": "1250.50"
}
```

`value` is the final approved premium in EGP, expressed as a decimal string with at most two decimal places. The backend saves `125050` piastres. Values below EGP 5 are rejected, matching the supplied Flash minimum. The supported maximum is EGP 21,474,836.47, the limit of a Prisma/PostgreSQL `Int` in piastres. Calculation of quotes remains in the existing application; an admin approves the final amount.

`PATCH /document/renew/confirm/:id` now requires ADMIN and `value`, `startDate`, `endDate`. It approves the renewal and proposed dates. Coverage dates change only when that renewal is paid. Only one approved, unpaid renewal is allowed for a document. The original document must already be approved and paid.

Repeated identical approvals are idempotent. Changing approval while an active payment exists is rejected. Cancel that checkout first and wait for provider-confirmed cancellation. Paid approvals cannot be rewritten.

Ordinary document/renewal updates cannot set `paid` or `confirmed`; these fields were removed from update DTOs and services. `paidKey`/`paidImage` remain evidence only. Uploaded evidence does not establish payment. Approved documents are immutable through generic edit routes, enforced under the same database row lock used for approval and checkout. Document read, update, deletion and renewal creation now enforce ownership/assigned partner/assigned salesperson access in the changed paths. The existing public signup accepted ADMIN, and user creation/profile updates also allowed role escalation or changing another account’s credentials. These bypasses are closed: public signup permits CLIENT/PARTNER, only admins assign privileged roles, and non-admin profile edits require self/managed-account access. Current database roles are used. Existing account roles were not changed; review existing ADMIN membership because earlier public registrations could have selected that role. This is not a comprehensive authorization audit of other app features.

Existing confirmed, unpaid documents have no stored approved amount and must be re-approved with `value` before checkout. Existing paid records are preserved, even if they have no `Payment` row or `paidAt`. There is no automatic import or assumption about historical receipt evidence. This change does not implement a manual bank-transfer verification endpoint.

## Frontend API contract

All routes below require the existing Bearer JWT, except the webhook.

| Method and path | Purpose |
| --- | --- |
| `POST /payments/documents/:id/checkout` | Create or reuse checkout. No body required; client prices are ignored. |
| `GET /payments/documents/:id/status` | Read document approval, payment flag, approved amount and latest checkout. |
| `POST /payments/renewals/:id/checkout` | Create or reuse a renewal checkout. |
| `GET /payments/renewals/:id/status` | Read that renewal's payment status. |
| `POST /payments/:paymentId/cancel` | Persist cancellation intent and ask Flash to cancel an unpaid order. |
| `GET /payments/review` | ADMIN only: up to 100 most recently updated payments requiring investigation. |
| `POST /payments/flash/webhook` | Flash callback using the `signature` header. |

Checkout response example:

```json
{
  "id": "9e274153-fc4b-4af1-91e9-82b6b529eff2",
  "documentId": 100,
  "renewalId": null,
  "status": "PENDING",
  "amountCents": 125050,
  "currency": "EGP",
  "paymentLink": "https://pay.useflash.app/example",
  "expiresAt": "2026-11-01T13:00:00.000Z",
  "expired": false,
  "paidAt": null,
  "cancellationPending": false
}
```

Display `amountCents / 100`, open the returned link, then poll the status route every 3–5 seconds while the payment screen is visible. Refresh when the user returns to the app. Stop polling when paid or the screen is closed. Do not treat opening/returning from a link as payment proof. A status response includes `confirmed`, `paid`, `amountCents`, `currency`, and `payment` (the checkout object or `null`).

- `CREATING`: provider outcome may still be unknown; show “Preparing payment”. Retry checkout using the same document endpoint, not a new client-generated order ID.
- `PENDING`: show the payment link if present. A locally expired link is hidden, but expiry alone does not authorize a replacement order.
- `SUCCEEDED`: settlement was verified and the obligation marked paid atomically.
- `CANCELED`: Flash confirmed cancellation. A new checkout may now be created.
- `REVIEW`: hide checkout and direct the user to support; admins inspect `/payments/review`. No manual “force paid” route exists.
- `cancellationPending=true`: hide the link and wait. A cancellation request is not proof of cancellation. The scheduler retries interrupted cancellations.

Authorization allows the document owner, an active ADMIN, its assigned PARTNER, or its assigned SALES account. Current account state and role are read from the database, so stale JWT roles cannot grant payment access.

## Reliability and settlement rules

A local UUID is created before any network call and is sent as `aggregatorOrderId`. A document row lock and unique `activeKey` prevent simultaneous payable orders for the same obligation. Network requests are outside database transactions. A database lease coordinates request handlers and scheduled workers across instances, with fencing during settlement.

Unknown creation outcomes and `DUPLICATE_ORDER` are recovered by lookup using the same UUID. The code never guesses a new ID after a timeout. A canceled order reported as successful later is placed in review; it is not silently applied to a replacement approval. Failed transaction/order responses do not automatically release a payable checkout.

Callbacks are verified before storage. Durable events are deduplicated by canonical payload hash, not transaction ID alone, because a transaction can have several status notifications. Processing can be retried after crashes. Settlement updates the payment, document/renewal, and in-app notification in one transaction. Duplicate callbacks do not duplicate notifications or extend coverage twice. Payment success creates a database notification; it does not call Firebase or WhatsApp from the settlement transaction.

The existing approval message integrations still run after approval commits. Their external delivery is not transactional; inspect existing notification delivery errors if an approval message fails.

Financial anomalies (a canceled order becoming payable, duplicate success, or a confirmed refund) retain a permanent `reviewReason` and stop automatic processing until investigated. Later snapshots cannot silently clear them. Review and resolve these with Flash before making an audited administrative correction.

The scheduler checks up to 25 due payments each minute; per-order failures are retained and retried. Unresolved records are ordered by next check time to avoid repeatedly selecting only the first page. HTTP calls time out after 12 seconds, refresh an expired token once, and never log tokens, phone numbers, or callback bodies. `FlashPaymentEvent.payload` can contain personal data; limit database access and apply your retention policy after the reconciliation/audit period.

`paid` represents a successfully collected premium. A refund notification is retained for reconciliation; a provider-confirmed refund puts the payment in `REVIEW` without erasing historical payment or automatically deciding insurance cancellation. Automated refunds, partial-refund accounting, insurer payouts and policy cancellation decisions are outside this implementation.

## Flash contract points to verify in sandbox

The supplied PDF (pp. 12–14) signs flattened, alphabetically sorted, comma-joined `key=value` fields using HMAC-SHA256 hex. This implementation signs the untouched parsed JSON before normalizing status, omits `null`/empty-string values, preserves `0` and `false`, and uses constant-time digest comparison. Request DTO stripping is bypassed for the signed body.

The PDF does not define array serialization, exact empty-value semantics, boolean serialization or escaping. Arrays are rejected by default; the optional numeric dotted-index encoding (`items.0.code`) requires explicit `FLASH_WEBHOOK_INDEXED_ARRAYS=true` after agreement with Flash. Obtain a signed fixture containing these cases. The tests validate the implemented contract, not an independent production signature supplied by Flash.

The order lookup sample omits currency. When lookup reports success without currency, payment remains in review until a verified matching success webhook supplies the expected currency and exact `paidAmountCents`. Missing webhooks can be reconciled automatically if lookup returns currency. Confirm that behavior with Flash; there is deliberately no “assume EGP” bypass. Integration identity and environment are stored on each checkout and checked during reconciliation. Switching environment or integration while orders are unresolved requires resolving them in their original environment.

## Validation

```sh
npm run build
npm test -- --runInBand
TEST_DATABASE_URL='postgresql://TEST_USER:TEST_PASSWORD@127.0.0.1:5432/TEST_DB?schema=flash_payment_test' npm run test:payments:integration
```

The integration suite requires an explicitly supplied `TEST_DATABASE_URL` with schema `flash_payment_test`; it never defaults to the application's database URL. Provision that isolated schema with the pre-change schema and the new migration first. Tests add fixtures and never delete the user's application data.

During implementation the migration and integration suite were exercised on a fresh PGlite PostgreSQL instance because the sandbox blocked native PostgreSQL shared memory. PGlite serializes connections, so repeat the suite on ordinary PostgreSQL in CI to exercise native multi-connection lock behavior. No real Flash account, production signature fixture, payment, or refund was used.


Implementation verification on 2026-10-15: application build passed; Prisma generation and schema validation passed; 30 unit tests and 19 database/HTTP integration tests passed. The migration was applied to a fresh isolated PostgreSQL-compatible test database and checked against the final Prisma schema. Three existing Prisma warnings about required foreign keys using `onDelete: SetNull` remain outside this change.
