// Frontend Admin Claim UI logic tests.
// bun run test:admin-claims-ui
import { readFile } from "node:fs/promises";
import {
  ClaimOperationGuard,
  claimConfirmationText,
  permittedClaimActions,
  reconcileClaimStatus,
  validateClaimAction,
} from "../src/claim-actions";

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) { passed++; console.log(`PASS ${name}`); }
  else { failed++; console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`); }
}
function eq(name: string, actual: unknown, expected: unknown) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected),
    `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

eq("processing actions", permittedClaimActions("processing"), ["approve", "reject", "cancel"]);
eq("approved actions", permittedClaimActions("approved"), ["pay"]);
for (const status of ["paid", "rejected", "cancelled", "failed", "unknown"]) {
  eq(`${status} has no actions`, permittedClaimActions(status), []);
}
check("reject requires reason", validateClaimAction("reject", "") !== null);
check("cancel requires reason", validateClaimAction("cancel", "  ") !== null);
check("reject with reason valid", validateClaimAction("reject", "Invalid UPI") === null);
check("approve reason optional", validateClaimAction("approve", "") === null);
check("pay reason optional", validateClaimAction("pay", "") === null);
check("confirmation names claim and amount",
  claimConfirmationText("pay", { id: 7, amount: 500, ref: "pout_X" }).includes("#7") &&
  claimConfirmationText("pay", { id: 7, amount: 500, ref: "pout_X" }).includes("₹500"));

// Duplicate clicks: second begin returns the same pending operation/key.
{
  let keys = 0;
  const guard = new ClaimOperationGuard();
  const first = guard.begin(1, "approve", "", () => `key-${++keys}`);
  const second = guard.begin(1, "approve", "", () => `key-${++keys}`);
  check("duplicate click flagged", second.duplicate);
  eq("duplicate click same key", second.operation.idempotencyKey, first.operation.idempotencyKey);
  eq("duplicate click generated one key", keys, 1);
  guard.succeed();
  check("guard clears after success", !guard.isPending && guard.retryOperation === null);
}

// Network failure: retry reuses the exact same idempotency key.
{
  let keys = 0;
  const guard = new ClaimOperationGuard();
  const first = guard.begin(2, "reject", "Bad UPI", () => `key-${++keys}`);
  guard.fail();
  eq("failed operation retained for retry", guard.retryOperation?.idempotencyKey, first.operation.idempotencyKey);
  const retry = guard.begin(2, "reject", "Bad UPI", () => `key-${++keys}`);
  eq("network retry same key", retry.operation.idempotencyKey, first.operation.idempotencyKey);
  eq("network retry generated no new key", keys, 1);
  guard.succeed();
}

// Changing payload after failure creates a fresh operation/key.
{
  let keys = 0;
  const guard = new ClaimOperationGuard();
  guard.begin(3, "reject", "Bad UPI", () => `key-${++keys}`);
  guard.fail();
  const changed = guard.begin(3, "reject", "Other reason", () => `key-${++keys}`);
  eq("changed payload gets new key", changed.operation.idempotencyKey, "key-2");
}

// Simulated duplicate/network API: one backend execution per key.
{
  const executed = new Map<string, string>();
  let calls = 0;
  const fakeApi = async (key: string, failFirst = false) => {
    calls++;
    if (failFirst && calls === 1) throw new Error("network down");
    if (!executed.has(key)) executed.set(key, "approved");
    return executed.get(key);
  };
  const guard = new ClaimOperationGuard();
  const op = guard.begin(4, "approve", "", () => "stable-key").operation;
  let firstError = false;
  try { await fakeApi(op.idempotencyKey, true); } catch { firstError = true; guard.fail(); }
  check("simulated network failure surfaced", firstError);
  const retry = guard.begin(4, "approve", "", () => "new-key").operation;
  const result = await fakeApi(retry.idempotencyKey);
  guard.succeed();
  eq("simulated retry result", result, "approved");
  eq("simulated backend executed once", executed.size, 1);
}

// Refresh reconciliation: optimistic bridge, backend status after refresh.
eq("refresh before backend catches up", reconcileClaimStatus("processing", "approved"), "approved");
eq("refresh after backend catches up", reconcileClaimStatus("approved", "approved"), "approved");
eq("refresh without optimistic uses backend", reconcileClaimStatus("paid", undefined), "paid");

// UI wiring assertions: page exists, backend-only action, confirmation,
// required reason, refresh, error/retry, and history are rendered.
const admin = await readFile(new URL("../src/admin.tsx", import.meta.url), "utf8");
for (const [name, needle] of [
  ["claims nav page", '{ id: "claims", label: "Claims" }'],
  ["backend adminClaimAction used", "api.adminClaimAction"],
  ["confirmation panel", "Confirm claim action"],
  ["required reason label", "Reason{claimActionRequiresReason"],
  ["refresh control", "Refresh claims"],
  ["safe retry control", "Retry safely"],
  ["history rendered", "claim.events.map"],
  ["player/UPI/status rendered", "claim.upiId"],
  ["duplicate guard used", "new ClaimOperationGuard()"],
] as const) {
  check(name, admin.includes(needle));
}
check("frontend does not write wallet balances",
  !admin.includes("depositBalance:") && !admin.includes("winningBalance:"));

console.log(`Admin claim UI tests: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
