# Withdrawal automated QA report — 2026-12-12

Environment: isolated PostgreSQL, backend localhost:3192, frontend
Vite preview localhost:4173 built with localhost API URL, Chromium
(headless shell) via playwright-core harness in /tmp (repo has no
Playwright dependency; cached Chromium used). Disposable accounts,
test OTP mode. All app requests verified localhost (QA-19); Google
Fonts is the only external request. No production connectivity.

Harness: `server/test/withdrawal-browser-qa.mjs`.
Evidence: `docs/qa-evidence/` (results.json, screenshots, receipt PDFs).

| ID | Steps | Expected | Actual | Status |
|---|---|---|---|---|
| QA-01 | Release migration isolated PG | exit 0 | exit 0 | Pass |
| QA-02 | Backend+frontend startup | health ok | checks all zero | Pass |
| QA-03 | Disposable accounts, seed Winning | 1000 | seeded | Pass |
| QA-04 | Player browser session | balance visible | visible, screenshot | Pass |
| QA-05 | Withdrawal 300 | Winning 700 | 700 | Pass |
| QA-06 | PDF inspect | id/amount/status/IST/virtual | all present | Pass |
| QA-07 | Browser PDF download (Wallet tab) | download event | downloaded PDF saved | Pass |
| QA-08 | First QR after re-download | rejected | invalid/replaced error | Pass |
| QA-09 | Newest QR preview | player/amount/collectable | QA Player 300 true | Pass |
| QA-10 | Other player receipt access | rejected | Receipt not found | Pass |
| QA-11 | Preview only | treasury 0 | 0 | Pass |
| QA-12 | Collect + duplicate | treasury 300 once | 300 | Pass |
| QA-13 | Revoked QR | rejected | revoked error | Pass |
| QA-14 | Forged QR | rejected | not a receipt error | Pass |
| QA-15 | Redistribute 120 | Deposit 120, treasury 180 | 120/180 | Pass |
| QA-16 | Insufficient treasury | rejected | balance error | Pass |
| QA-17-android | 390×844 emulation | no overflow | ok, screenshot | Pass |
| QA-17-iphone | 375×812 emulation | no overflow | ok, screenshot | Pass |
| QA-18 | Network abort during collect | balance unchanged | 180→180 | Pass |
| QA-19 | Request audit | localhost only | localhost + fonts | Pass |

Total: **20 passed, 0 failed.** Admin treasury UI itself was exercised
via API + paste-payload path; full admin browser login flow and camera
scanning were not automated (see compatibility report).
