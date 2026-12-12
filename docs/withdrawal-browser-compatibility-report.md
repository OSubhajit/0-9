# Withdrawal browser compatibility report — 2026-12-12

| Surface | Method | Result |
|---|---|---|
| Desktop Chromium 1440×1000 | Automated (playwright-core, cached headless shell) | Pass: login session, wallet, PDF download, layout screenshots |
| Android dimensions 390×844 | Chromium mobile emulation | Pass: layout, no horizontal overflow. **Does not verify a physical Android camera** |
| iPhone dimensions 375×812 | Chromium mobile emulation | Pass: layout, no horizontal overflow. **Does not verify Safari or a physical iPhone camera** |
| Desktop Firefox | Not installed in this environment | Not Tested |
| PDF download/open | Chromium download event + saved PDF inspected | Pass |
| Camera permission denied/unavailable | Not automated (headless, no camera) | Not Tested — paste fallback verified via API payload |
| QR paste fallback | API payload scan/collect | Pass |
| Physical Android/iPhone camera scan | — | **Not Tested** |
| Printed-paper scan | — | **Not Tested** |

Evidence screenshots and PDFs in `docs/qa-evidence/`.
