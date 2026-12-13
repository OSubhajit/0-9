import { nextDrawDaySuffix } from "../src/next-draw-label";

let passed = 0, failed = 0;
function check(name: string, actual: string, expected: string) {
  if (actual === expected) { passed++; console.log(`PASS ${name}`); }
  else { failed++; console.log(`FAIL ${name}: got "${actual}", want "${expected}"`); }
}
// IST = UTC+5:30. 2026-12-13 07:59 IST = 02:29 UTC; next draw 09:00 IST today.
check("draw later today has no suffix",
  nextDrawDaySuffix(Date.UTC(2026, 11, 13, 3, 30), Date.UTC(2026, 11, 13, 2, 29)), "");
// 2026-12-13 21:30 IST = 16:00 UTC; next draw 2026-12-14 09:00 IST = 03:30 UTC.
check("draw tomorrow has suffix",
  nextDrawDaySuffix(Date.UTC(2026, 11, 14, 3, 30), Date.UTC(2026, 11, 13, 16, 0)),
  " (Tomorrow)");
// Month boundary: 2026-12-31 22:00 IST, next 2027-01-01 09:00 IST.
check("month boundary tomorrow",
  nextDrawDaySuffix(Date.UTC(2027, 0, 1, 3, 30), Date.UTC(2026, 11, 31, 16, 30)),
  " (Tomorrow)");
// Just after IST midnight: 2026-12-14 00:30 IST = 2026-12-13 19:00 UTC,
// next draw today 09:00 IST.
check("after IST midnight, draw today",
  nextDrawDaySuffix(Date.UTC(2026, 11, 14, 3, 30), Date.UTC(2026, 11, 13, 19, 0)), "");
console.log(`Next-draw label tests: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
