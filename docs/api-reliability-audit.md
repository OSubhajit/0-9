# API reliability audit — 0-9 game (2026-12-12)

Branch: `fix/atomic-draw-lock`. All actions are `POST /api/actions/<name>`
with JSON body; auth is a bearer token in the body (player/admin), OTP, or
admin grant as noted. No code was changed before this audit.

## Existing shared idempotency infrastructure

`server/src/wallet.ts:runIdempotent` is the single implementation. The
`idempotency_keys` table primary key is `(scope, actor_key, key)`; the key
row, request fingerprint (SHA-256 of stable-stringified payload), mutation,
and JSON result commit in one PostgreSQL transaction. Concurrent duplicates
wait on the unique index and return the original result; same key with a
different payload is rejected. Scopes before this task: `place_buy`,
`request_withdrawal`, `qr_send`, `admin_qr_send`, `adjust_balance`,
`admin_claim_action`. Settlement uses deterministic ledger keys
`settlement:<roundId>:<userId>` plus the draw lock; claim refunds use
`claim-refund:<claimId>`.

Gap: there is no status/result lookup endpoint, so after a lost response a
client can only retry the same mutation with the same key (safe, but the UI
cannot distinguish pending/completed/failed without reissuing). The key row
is only visible after commit (result filled before commit), so a committed
operation is discoverable; an in-flight one is not separately recorded.

## Endpoint inventory

| Action | Auth | State change | Transaction | Idempotency before | Duplicate risk |
|---|---|---|---|---|---|
| requestOtp | phone + rate limits | OTP row (HMAC), invalidates older | yes | cooldown + caps | Retry sends a new OTP after cooldown; old code invalid. Acceptable, not a duplicate-state risk. |
| verifyOtp | OTP | consumes OTP, session/grant | atomic consume | single-use OTP | Replay rejected; concurrent exactly one. |
| checkAccount | none, IP-limited | none | n/a | n/a | Read-only. |
| loginWithPassword | phone/password | session row, hash upgrade | partial | failure limits | Retry creates another session; harmless, sessions revocable. |
| resetPassword | reset OTP | password, revoke sessions | yes | single-use OTP | Replay/concurrent exactly one. |
| getSession/getState/getLastResults/getResultsByDate/getWallet/getNotifications/getAdminState/getUserDetail/getMyPayCode/getAdminPayCode | player/admin token or guest | syncRounds may settle/backfill; presence touch | settlement locked | settlement deterministic | Reads; settlement exactly-once under draw lock. |
| logout/adminLogout | token | revoke session | single update | naturally idempotent | Repeat returns ok, session stays revoked. |
| placeBuy | player | wallet debit, bets, ledger | yes, draw+wallet lock | `place_buy` key | Safe when client sends key (frontend does). |
| topUp | player | none (disabled) | n/a | n/a | Always rejects. |
| requestWithdrawal | player | Winning debit, claim, ledger, event | yes | `request_withdrawal` key | Safe with key. |
| updateProfile | player | name/UPI | single update | none | Naturally idempotent set; retry same values = same state. |
| markNotificationsRead | player | read flags | single update | naturally idempotent | Repeat is no-op. |
| openPlayerSide | grant | consumes grant, session | atomic consume | single-use grant | Concurrent exactly one. |
| adminPasswordLogin | grant + password | consumes grant, admin session | yes | single-use grant, attempt cap | Concurrent exactly one. |
| sendBroadcast | admin | notifications + broadcast row | batch | **none** | **Retry/double-click duplicates notifications and history.** |
| adminClaimAction | admin | claim transition/refund/event | yes | `admin_claim_action` key | Safe with key; UI supplies stable key. |
| setClaimLimit | admin | user limits + history rows | batch, unlocked reads | **none** | **Retry duplicates history rows; concurrent edits can record stale previous limit.** |
| setOverride | admin | override digit + swap log | yes, draw lock | **none** | **Retry duplicates swap-log rows; lost response ambiguous.** |
| clearOverride | admin | clears override | yes, draw lock | **none** | Retry after success errors "no swap armed" instead of original result. |
| adjustBalance | admin | wallet delta, ledger, audit, notification | yes | `adjust_balance` key | Safe with key. |
| qrSend | player | sender/recipient wallet, ledger, transfer | yes | `qr_send` key | Safe with key. |
| adminQrSend | admin | recipient wallet, ledger, audit, transfer | yes | `admin_qr_send` key | Safe with key. |
| Settlement (internal) | system | round status, winner credits, notifications | yes, draw lock | deterministic ledger key | Exactly-once verified. |
| Claim auto-pay (internal) | system | processing→paid/failed, notification | claim lock | conditional transition + ledger verify | Exactly-once verified. |
| Refund (internal) | admin/system | Winning credit, ledger | claim+wallet lock | deterministic refund key | Exactly-once verified. |

## Client retry/timeout behaviour before this task

- `client/src/api.ts`: 20 s timeout for every call, AbortSignal support,
  identical read deduplication, wallet-action UUID keys with in-flight
  sharing. No automatic retry; a timeout surfaces as an error and the user
  retrying a wallet action generates a **new** key unless the UI kept the
  original (claim UI does; BUY/QR/admin forms do not), so a committed-but-
  lost-response BUY could be duplicated by a manual retry with a fresh key.
- No Retry-After handling (server does not send it; rate-limit errors are
  JSON messages), no error classification, no backoff/jitter.
- Mutations other than wallet actions send no idempotency key.

## Required fixes from this audit

1. Extend the existing `runIdempotent` scopes; do not add a second system:
   `set_override`, `clear_override`, `send_broadcast`, `set_claim_limit`.
   Record initiating admin actor for broadcasts (new columns) and swap log.
2. Operation-status lookup reusing `idempotency_keys`, scoped by actor:
   player token or admin token resolves to the same actor keys used by
   mutations; return pending/completed/not-found without leaking other
   actors' operations. Because key+result commit atomically, "pending"
   means no committed record yet (still in flight or never ran); retrying
   with the same key is the safe recovery and returns the original result.
3. Client: generate one key per user intent for every keyed mutation,
   retain it across timeout/network failure retries of the same payload,
   classify retryable errors, bounded backoff with jitter only for reads
   and keyed mutations, never blind-retry unkeyed mutations, respect
   Retry-After if present.
4. Timeout policy per action class, configurable via options; a client
   timeout must be reported as ambiguous for mutations, with recovery via
   same-key retry / status lookup.
