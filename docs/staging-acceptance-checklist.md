# Staging acceptance checklist

All must pass before production review. Test accounts/currency only.

- [ ] Admin login (hidden entry, staging OTP + password); wrong password lockout
- [ ] Player registration/login; wrong/expired OTP rejected; session expiry/revocation
- [ ] Betting window: BUY, duplicate BUY, balance/ledger; lock 2 min before draw
- [ ] Draw lifecycle: settlement once, winner 2×, plain player result, admin swap invisible to players
- [ ] Wallet Deposit/Winning split; QR send/receive between test players
- [ ] Withdrawal receipt PDF download/open/share; re-download invalidates old QR
- [ ] QR scanning: Android camera, iPhone camera, printed receipt, paste fallback, permission denied
- [ ] Treasury collection preview/confirm/duplicate/revoked/expired/forged
- [ ] Treasury redistribution; insufficient balance; concurrent redistribution
- [ ] Duplicate/concurrent BUY, claim, QR, broadcast, collection
- [ ] Broadcast audiences; notifications once
- [ ] Health checks zero; logs secret-free; CSP console clean; Firefox pass
- [ ] Database recovery: backup staging, restore to new DB, verify balances/ledger/health
- [ ] Migration from previous staging schema via release step only
- [ ] Network interruption during BUY/collection; same-key retry recovers
