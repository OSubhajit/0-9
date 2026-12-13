# Production smoke test plan

Test accounts and virtual currency only, immediately after deploy.

1. Guest board loads, next draw/countdown correct, last results shown.
2. Player signup/login via production OTP; wrong OTP rejected.
3. Admin login via hidden entry + rotated password; Treasury page loads.
4. Admin credits test player; BUY one entry during betting window;
   balance/ledger correct; duplicate BUY does not double-debit.
5. Admin swap arm/clear; player side shows no swap information.
6. Settlement at draw: winner credited once, plain result.
7. Withdrawal receipt: PDF downloads, QR scans (physical phone),
   preview correct, collect once, duplicate no credit, history Collected.
8. Treasury redistribution to test player; totals reconcile.
9. Broadcast to test audience; notification received once.
10. Health endpoint ok, checks zero; logs secret-free; CSP console clean;
    QR camera permission flow on Android and iPhone.
Record pass/fail, commit, timestamps, screenshots. Any failure in
1–8 stops launch and triggers rollback plan.
