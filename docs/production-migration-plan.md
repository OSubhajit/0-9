# Production migration plan

Current production schema: migrations 0000–0004. Release adds
0005–0011 in journal order via one command.

1. Confirm backup + restore verification complete.
2. Single backend replica; note draw schedule (avoid lock minutes).
3. Run exactly once: `bun run db:migrate:release`
   Advisory lock serializes; non-zero exit stops launch; never
   hand-edit journal; 0007 invalidates pending OTPs (users resend),
   existing sessions continue via hashed tokens, 0007 irreversible.
4. Verify journal = 12, health ok/checks zero, commit matches.
5. Deploy backend from main (server-only start, schema gate),
   then frontend after VITE_API_URL correction; verify bundle.
6. Smoke plan; monitor first draw settlement and stuck claims.
7. Off-peak: run violation reports (owner-approved, read-only),
   remediate by compensating entries only, VALIDATE constraints
   one by one. Never delete financial history.
