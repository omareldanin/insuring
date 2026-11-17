# UPG payments (Tahweel / mVisa QR)

Implements the UPG Connect APIDirect Digital/QR flow from *UPG Integration Guide – APIDirect* §2.3–2.5 (PDF pp. 21–38): Generate QR, Request to Pay, Check Payment Status and Notification Services. Same approval, ownership and settlement rules as Flash (see `flash-payments.md`): an admin approves the final amount, the customer pays, and the document/renewal is marked paid atomically with an in-app notification.

## Current state

- **UPG is the active payment method** (`UPG_ENABLED=true`).
- **Flash is disabled** (`FLASH_ENABLED=false`). Its code is unchanged and can be re-enabled later; then both methods are offered.
- **Refunds are disabled.** The UPG `RefundTransaction` API (§2.3.2) is not implemented and no refund route exists. Any refund/reversal UPG reports (Appendix E types 2, 3, 11, 12, 13, 14, 16) puts the payment into permanent `REVIEW`; handle it with the bank. The insurance-claims `Refund` feature is unrelated and untouched.
- The Data Services API (§2.6 FilterTransactions) is not used.

## Enable

1. Get from your partner bank (Appendix A): UPG merchant ID, a **Digital/QR** terminal ID, the hex merchant secret key, and wallet test accounts.
2. Apply the migration `src/prisma/migrations/20261111120000_upg_payments/migration.sql` with your normal flow (`npx prisma migrate deploy && npx prisma generate && npm run build`). It adds `Payment.provider` (existing rows become `FLASH`), UPG reference/QR columns and the `UpgPaymentEvent` table. No data is changed.
3. Merge `.env.upg.example` into the environment and restart.
4. Give the bank this notification URL to register in UPG: `https://YOUR_API_HOST/payments/upg/notification`.
5. Run a staging payment with a Tahweel wallet before switching `UPG_BASE_URL` to production.

## Flow

1. `POST /payments/documents/:id/checkout` (or `/payments/renewals/:id/checkout`). Optional body `{ "provider": "UPG" | "FLASH" }`; when omitted the first enabled method is used. The backend calls **GenerateQR** with the approved amount in piastres, currency 818, `MerchantReference` = payment UUID.
2. The response contains `qrCode` (the ISO QR payload). Render it as a QR image; the customer scans it from any Tahweel-enabled wallet (or mVisa if enabled). On a phone the customer can also use **Request to Pay**:
   `POST /payments/:paymentId/request-to-pay` with optional `{ "mobileNumber": "01xxxxxxxxx" }` (defaults to the document owner's phone) sends a Tahweel push request for the same QR. Limited to one per minute per payment.
3. Poll `GET /payments/documents/:id/status` every 3–5 s while the screen is open, as for Flash.
4. Payment is confirmed only by **CheckTxnStatus** (`IsPaid=true`). A UPG notification is verified (SecureHash) and stored, then only triggers a status check — its body is never trusted for settlement. The scheduler also checks open QRs every minute.

`GET /payments/methods` → `{ "methods": [{ "provider": "UPG", "type": "QR", "requestToPay": true }], "refundsEnabled": false }`.

Payment view fields added: `provider`, `qrCode` (only while payable), `canRequestToPay`. `paymentLink` is Flash-only.

## Cancellation and expiry

UPG has no cancel API. Canceling a QR hides it (`cancellationPending=true`) but it stays reserved until UPG validity + 5 minutes have passed **and** CheckTxnStatus confirms it unpaid; then it becomes `CANCELED` and a new checkout can be created. An expired unpaid QR is released the same way automatically. If a released QR is later reported paid, the payment goes to permanent review (`CANCELED_ORDER_REPORTED_SUCCESS`).

## Points to confirm in staging

- **DateTimeLocalTrxn**: guide text says `YYMMDDHHMMSSmm`, Appendix G example uses `YYYYMMDDHHMMSS`. Both are 14 characters; switch with `UPG_DATETIME_FORMAT` if UPG rejects requests.
- **Notification hash**: Appendix G text says "all parameters except SecureHash" but its example signs only Amount, Currency, DateTimeLocalTrxn, MerchantId, TerminalId. Both forms are accepted; both need the secret key.
- **Currency** is sent as `"818"` (GenerateQR sample) and amounts as integer piastres.
- **AmountTrxn in CheckTxnStatus** is optional in the guide. A different paid amount goes to review; if it is absent, the fixed-amount QR bound to our `SystemReference` is accepted.
- **RequestToPay staging host** differs in the guide; set `UPG_R2P_URL` if needed.

## Tests

`src/app/payments/upg.spec.ts` checks the hash against the Appendix C, F and G worked examples, the GenerateQR/CheckTxnStatus request bodies, unique DateTimeLocalTrxn values, that no refund API exists, and the settlement, amount-mismatch, expiry, cancel and refund-notification paths.
