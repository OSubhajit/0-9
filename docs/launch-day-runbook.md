# Launch day runbook

Roles: owner (platform env, approvals), operator (deploy steps),
tester (smoke plan, physical devices). Launch outside betting-critical
minutes where possible; draws run 09:00–21:00 IST every 30 minutes.

1. T-60m: confirm checklist complete, staging green, backups verified,
   rollback candidates identified, comms ready.
2. T-30m: freeze changes; record release commit; confirm env values by
   name only (never print secrets).
3. T-0: backup → release migration → backend deploy → health/commit
   check → frontend deploy → bundle check.
4. T+15m: smoke test plan end to end incl. physical QR scan.
5. T+30m: go/no-go. Failure in core flows → rollback plan.
6. First draw cycle: watch health checks, logs, settlement, stuck
   claims, wallet/treasury reconciliation.
7. End of day: violation reports, constraint validation scheduling,
   shim-removal follow-up, incident notes.
