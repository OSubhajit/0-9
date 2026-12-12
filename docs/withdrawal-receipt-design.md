# Withdrawal receipt + admin treasury design

Virtual game currency only. No payment gateway, bank, or payout provider.

## Flow

1. Player requests withdrawal: existing eligibility/limits, Winning
   debit via central wallet service, claim linked to ledger row,
   receipt ID + QR token generated, only SHA-256 token hash stored,
   PDF returned. Status `processing` = Pending Admin Collection.
   Receipt claims are excluded from test-mode auto-pay.
2. Player history shows receipt ID, amount, date, status label, and a
   PDF download button while pending. Downloading rotates the QR token
   and expiry (7 days); older copies/screenshots stop working.
3. Admin Treasury page: camera scanner (existing QrScanner) or paste
   payload → `adminScanReceipt` preview (credits nothing) → explicit
   Confirm → `adminCollectReceipt`.
4. Collection transaction: claim row lock, token hash verify, status/
   expiry/revocation check, linked debit verification, treasury credit
   + immutable `treasury_txns` entry, claim `paid` with collected
   actor/time, claim event, player notification — atomic and
   idempotent (`receipt_collection` scope). Repeats return the
   original result; concurrent scans credit once.
5. Redistribution: `adminRedistributeTreasury` debits treasury and
   credits player Deposit through the central wallet service in one
   transaction (`treasury_redistribution` scope), never negative,
   actor/reason recorded. No silent balance editing.
6. Reject/cancel before collection refunds Winning exactly once via
   existing mechanism. After collection there is no automatic refund;
   reversal would be a separate audited process (not implemented).

## PDF

Server-side minimal PDF writer (`server/src/receipt-pdf.ts`), no new
dependency. Navy Ending World header, receipt ID, player name + masked
ID, amount in virtual game currency, Asia/Kolkata date/time, status,
vector QR, "Virtual Game Currency Collection Receipt — Not a Cash or
Bank Withdrawal", presentation instructions, privacy warning.
QR payload `endingworld:receipt:<receiptId>:<token>` contains no
amount, balance, password, or session credential.

## Database (migration 0011, additive)

`withdrawals` receipt columns + unique indexes; singleton
`admin_treasury`; immutable `treasury_txns` with FKs, checks, unique
idempotency index, immutability trigger. Historical claims untouched.

## API

Additive: `requestWithdrawal` returns receiptId/PDF/QR payload;
`getWallet` withdrawals include receiptId/statusLabel/collectedAt;
new `getWithdrawalReceiptPdf`, `adminScanReceipt`,
`adminCollectReceipt`, `getAdminTreasury`, `adminRedistributeTreasury`.
