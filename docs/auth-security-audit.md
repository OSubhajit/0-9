# Authentication and Session Security Audit — 0-9 Game

Date: 2026-12-12
Branch: `fix/atomic-draw-lock`
Scope: audit before code changes in this batch. Existing draw-lock,
wallet, claim, and admin-claim work was already present locally and was
not treated as authentication evidence.

## Architecture found

- Backend actions: `server/src/actions.ts`
- HTTP entry/rate limits: `server/src/index.ts`
- Schema: `server/src/schema.ts`
- Player auth UI/token storage: `client/src/player.tsx`, `client/src/App.tsx`
- Admin UI: `client/src/admin.tsx` (lazy chunk; admin token kept in memory)
- Tables: `users`, `otp_codes`, `sessions`, `admin_sessions`,
  `admin_grants`

## Endpoint inventory

| Endpoint | Purpose | Auth |
|---|---|---|
| `requestOtp` | Create OTP | none |
| `verifyOtp` | Verify OTP; player session or admin grant | OTP |
| `checkAccount` | Whether phone is registered | none |
| `loginWithPassword` | Player password login | password |
| `resetPassword` | OTP password reset | OTP |
| `getSession` | Resolve player session | player token |
| `logout` | End player session | player token |
| `openPlayerSide` | Consume admin-number grant as player | grant |
| `adminPasswordLogin` | Consume grant + console password | grant + admin password |
| `adminLogout` | End admin session | admin token |
| all admin actions | Admin operations | `requireAdmin` admin token |

## Findings

### Critical / High

1. **OTP plaintext storage and exposure**
   - `otp_codes.code` stored the 6-digit code directly.
   - `requestOtp` always returned `demoCode`; player UI displayed it.
   - No purpose separation: a login OTP and reset OTP were the same pool.
   - New OTP did not invalidate older unconsumed OTPs.
   - No resend cooldown; request limiting was in-memory per phone plus
     in-memory per-IP in `index.ts`, resetting on restart/replica.

2. **OTP consumption race**
   - `verifyOtp` and `resetPassword` selected the latest unconsumed OTP,
     compared in application code, then updated `consumed=1` by ID only.
   - Concurrent requests could both observe unconsumed and both succeed.
   - Expiry was checked after code comparison; wrong-attempt counting was
     in-memory for login and absent for reset.

3. **Weak password hashing and policy**
   - `hashPassword` was a custom fast non-KDF `t_...` hash.
   - Minimum new password length was 4; maximum 64 and passwords were
     trimmed, silently changing passphrases.
   - Password login compared hashes with `!==`.
   - Unknown account, no-password, and wrong-password errors differed,
     enabling account enumeration.

4. **Plaintext bearer sessions**
   - `sessions.token`, `admin_sessions.token`, and
     `admin_grants.token` stored raw bearer values as primary keys.
   - Database disclosure would disclose live player/admin/grant tokens.
   - Player expiry was computed from `createdAt` (30 days); admin expiry
     12 hours. No explicit `expires_at`/`revoked_at`.
   - Logout deleted the row (effective revocation), but password reset
     did not revoke existing player sessions.

5. **Grant replay race**
   - `openPlayerSide` and `adminPasswordLogin` selected grant, checked
     expiry, then deleted by token without checking deleted row count.
   - Concurrent use could both pass the select before either delete.
   - Wrong console-password attempts were in-memory per raw grant.

6. **Reset weaknesses**
   - Reset used the same OTP pool as login, had no per-phone wrong-code
     limit, revealed whether the account existed, did not revoke
     sessions, and shared the OTP consumption race.

### Medium

7. **Rate-limit durability / proxy trust**
   - IP limits are in-memory and trust first `x-forwarded-for` /
     `cf-connecting-ip` without a documented trusted-proxy model.
   - `checkAccount` intentionally reveals registration for entry flow
     and was not in the IP rate-limited action set.
   - Password login had IP limiting but no per-account failure limit.

8. **Token generation / storage in browser**
   - Tokens used `crypto.randomUUID()` (cryptographically random) but
     only UUID entropy/format and were stored raw server-side.
   - Player token is in `localStorage` for reload persistence; admin
     token is memory-only. No cookie session exists, so cookie flags do
     not currently apply. Bearer-token XSS impact remains a frontend
     risk; server-side hashing limits database-disclosure impact.

9. **Admin password**
   - Server env-only and constant-time compared via SHA-256 digests.
   - Empty/unset password cannot match a non-empty candidate in normal
     flow, but startup does not fail closed with a clear config error.
   - Historical public-git exposure/rotation remains an operational
     item outside this code batch; no secret value is recorded here.

10. **Schema constraints/indexes**
    - No OTP phone/purpose/created index, attempts, consumed timestamp,
      session expiry/revocation fields, or grant attempts/consumed fields.
    - No foreign keys from sessions/OTP/grants to users.

## Preservation constraints for remediation

- Preserve users, wallet balances/history, claims, draws, and API
  response shapes where possible.
- Existing password hashes must verify once and upgrade transparently;
  do not reset all passwords.
- Existing live sessions should be migrated by hashing stored tokens in
  SQL, then removing raw token columns.
- Pending OTPs/grants are short-lived; migration may invalidate them
  rather than preserving plaintext secrets.
- Test OTP display must require an explicit test-mode environment flag;
  production responses must not expose OTPs.
- No commit, push, deploy, or production-data change without approval.


## Temporary OTP display mode (2026-12-12)
Server-side flag only: `EXPOSE_TEST_OTP=1` plus non-production
`NODE_ENV`. Production startup fails if exposure is enabled, and
`exposeTestOtp()` is false in production regardless. OTP generation,
HMAC storage, expiry, attempts, and rate limits are unchanged; the
code is returned as `demoCode` only in restricted testing, kept in
frontend memory state only, never logged or persisted. Future MSG91
delivery plugs into the same requestOtp service: send the generated
code via MSG91 and keep demoCode empty. Dedicated tests:
`server/test/otp-display-mode.test.ts` (9 passed).
