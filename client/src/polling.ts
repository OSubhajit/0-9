// Adaptive polling intervals. Draws run every 30 minutes and betting
// locks 2 minutes before the draw, so 1-second polling is only useful
// near the lock/draw/result transition. Far from the draw, counts change
// only when someone buys; 5 s keeps the board visibly live at one fifth
// of the load. Closed hours need only notice the next opening.
export type PollPhase = "betting" | "locked" | "result" | "closed";

export function statePollMs(input: {
  phase?: PollPhase;
  drawAt?: number | null;
  serverNow?: number;
  failureCount?: number;
  visible?: boolean;
}): number | false {
  if (input.visible === false) return false;
  const failures = input.failureCount ?? 0;
  if (failures > 0) return Math.min(30_000, 1000 * 2 ** Math.min(failures, 5));
  if (!input.phase) return 2000;
  if (input.phase === "closed") return 30_000;
  if (input.phase === "locked" || input.phase === "result") return 1000;
  const remaining = (input.drawAt ?? 0) - (input.serverNow ?? Date.now());
  if (remaining <= 5 * 60_000) return 1000;
  if (remaining <= 15 * 60_000) return 3000;
  return 5000;
}

export function walletPollMs(input: {
  hasProcessingClaim?: boolean;
  failureCount?: number;
  visible?: boolean;
}): number | false {
  if (input.visible === false) return false;
  const failures = input.failureCount ?? 0;
  if (failures > 0) return Math.min(30_000, 2000 * 2 ** Math.min(failures, 4));
  return input.hasProcessingClaim ? 3000 : 15_000;
}

export function adminPollMs(input: {
  failureCount?: number;
  visible?: boolean;
}): number | false {
  if (input.visible === false) return false;
  const failures = input.failureCount ?? 0;
  if (failures > 0) return Math.min(30_000, 3000 * 2 ** Math.min(failures, 4));
  return 10_000;
}
