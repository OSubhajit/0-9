// Next-draw date label helpers. Dates are compared in Asia/Kolkata,
// matching the game's draw schedule and istParts() in player.tsx.
function istDateKey(ms: number): string {
  const parts = new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (t: string) => parts.find((x) => x.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** " (Tomorrow)" only when the next draw falls on a later IST calendar day. */
export function nextDrawDaySuffix(nextDrawAtMs: number, nowMs: number): string {
  return istDateKey(nextDrawAtMs) > istDateKey(nowMs) ? " (Tomorrow)" : "";
}
