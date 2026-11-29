import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { QrPanel } from "./qr";
import { EndingWorldBanner } from "./endingworld";

type AdminState = ApiResponse<typeof api, "getAdminState">;
const GAME_NAMES: Record<string, string> = {
  sangam: "7 SANGAM",
  chetak: "7 CHETAK",
  super: "7 SUPER",
};
type HistoryRow = AdminState["history"][number];

// Backward compatibility with the older single-round backend: that
// server's getAdminState has no `games` array (and no drawId / drawAt /
// nextDrawAt / balanceAdjustments) — it returns one `round` on the
// 20-second cycle. The deployed console must never crash on that
// shape: `data.games[0]` throws
// "TypeError: Cannot read properties of undefined (reading '0')" the
// moment getAdminState resolves, and with no error boundary React
// unmounts the whole app, leaving a totally blank page right after the
// admin password. So adapt the old payload into the three-game shape
// (the single round shows as 7 SANGAM; audit history defaults to an
// empty list) instead of assuming the new fields exist. A payload that
// already has `games` passes through untouched.
function normalizeAdminState(raw: unknown): AdminState | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (Array.isArray(r.games)) return raw as AdminState;
  const round = (r.round ?? null) as Record<string, unknown> | null;
  const game = {
    game: "sangam",
    name: "7 SANGAM",
    sub: "GOLDEN STAR",
    round: round
      ? { ...round, drawAt: (round.endsAt as number | undefined) ?? 0 }
      : null,
  };
  const withGame = (rows: unknown) =>
    Array.isArray(rows)
      ? rows.map((x) => ({ ...(x as object), game: "sangam" }))
      : [];
  return {
    ...(r as unknown as AdminState),
    games: [game],
    drawsOpen: true,
    drawId: round ? `ROUND ${String(round.id ?? "—")}` : null,
    drawAt: (round?.endsAt as number | undefined) ?? null,
    nextDrawAt:
      (round?.resultEndsAt as number | undefined) ?? Date.now() + 23_000,
    phase: (r.phase as AdminState["phase"]) ?? "betting",
    history: withGame(r.history) as AdminState["history"],
    overrideLog: withGame(r.overrideLog) as AdminState["overrideLog"],
    lastResults: withGame(r.lastResults) as AdminState["lastResults"],
    balanceAdjustments: [],
  } as AdminState;
}

function fmtTime(ms: number): string {
  return new Date(ms).toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function fmtDateTime(ms: number): string {
  return new Date(ms).toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

// The Admin console. It renders ONLY with an admin session token handed
// down by the app shell, which the shell itself receives solely from the
// player login flow: the admin number's OTP verified on the server, then
// the admin password checked on the server against the one-time grant.
// There is no admin login form here, no stored token, and no address
// that opens this view — logging out (or an expired session) returns to
// the Player side, and re-entry means repeating both login steps.
export function AdminApp(props: { token: string; onExit: () => void }) {
  const { token, onExit } = props;

  const state = useQuery({
    queryKey: ["admin-state", token],
    queryFn: () => api.getAdminState({ token }),
    enabled: token.length > 0,
    refetchInterval: 1000,
    retry: false,
  });

  // A session the server no longer accepts (expired) leaves the console
  // entirely instead of spinning forever.
  useEffect(() => {
    if (state.isError) onExit();
  }, [state.isError, onExit]);

  return (
    <div>
      <div
        style={{
          maxWidth: 1180,
          margin: "0 auto 10px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <p
          style={{
            fontSize: 12,
            fontWeight: 800,
            letterSpacing: 2,
            color: "#422006",
            textTransform: "uppercase",
            margin: 0,
          }}
        >
          Test mode · Admin console
        </p>
        <button
          type="button"
          onClick={() => {
            api.adminLogout({ token }).catch(() => undefined);
            onExit();
          }}
          className="btn-login"
        >
          Log out
        </button>
      </div>

      {state.isPending ? (
        <main className="board" aria-label="Admin panel">
          <EndingWorldBanner
            nextDraw=""
            todayDate=""
            nowTime=""
            timeToDraw=""
            drawsOpen={false}
            compact
          />
          <p style={{ padding: "48px 16px", textAlign: "center", color: "#fff" }}>
            Connecting to the game engine…
          </p>
        </main>
      ) : state.isError || !state.data ? (
        <main className="board" aria-label="Admin panel">
          <EndingWorldBanner
            nextDraw=""
            todayDate=""
            nowTime=""
            timeToDraw=""
            drawsOpen={false}
            compact
          />
          <p style={{ padding: "48px 16px", textAlign: "center", color: "#fda4af" }}>
            Could not load the console. Check your connection and reload.
          </p>
        </main>
      ) : (
        <Console token={token} data={normalizeAdminState(state.data)!} />
      )}
    </div>
  );
}

function useCountdown(data: AdminState) {
  const [now, setNow] = useState(() => Date.now());
  // Correct the local clock against the server clock in every payload, so
  // the countdown matches the server's round window even when the device
  // clock is skewed.
  const [offset, setOffset] = useState(0);
  useEffect(() => {
    setOffset(data.serverNow - Date.now());
  }, [data.serverNow]);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 200);
    return () => clearInterval(t);
  }, []);
  // `games` is normalised before Console renders, but guard anyway so
  // a payload missing it can never throw here.
  const round = data.games?.[0]?.round ?? null;
  const phaseEnd =
    data.phase === "betting"
      ? (round?.endsAt ?? 0)
      : data.phase === "locked"
        ? (data.drawAt ?? 0)
        : data.phase === "result"
          ? (round?.resultEndsAt ?? 0)
          : (data.nextDrawAt ?? 0);
  const phaseStart =
    data.phase === "betting"
      ? (round?.startsAt ?? phaseEnd)
      : data.phase === "locked"
        ? (round?.endsAt ?? phaseEnd)
        : data.phase === "result"
          ? (data.drawAt ?? phaseEnd)
          : phaseEnd;
  const remainingMs = Math.max(0, phaseEnd - (now + offset));
  const totalMs = Math.max(1, phaseEnd - phaseStart);
  const seconds = Math.ceil(remainingMs / 1000);
  return {
    seconds,
    mmss: `${Math.floor(remainingMs / 60000)}:${String(Math.floor((remainingMs % 60000) / 1000)).padStart(2, "0")}`,
    fraction: Math.min(1, Math.max(0, remainingMs / totalMs)),
  };
}

function Console(props: { token: string; data: AdminState }) {
  const { data } = props;
  const { seconds, mmss } = useCountdown(data);
  const [chartOpen, setChartOpen] = useState(false);
  const totalEntries = (data.games ?? []).reduce(
    (a, g) => a + (g.round?.totalEntries ?? 0),
    0,
  );
  const totalPool = (data.games ?? []).reduce(
    (a, g) => a + (g.round?.totalPool ?? 0),
    0,
  );

  return (
    <>
      {/* Preview admin board: live cards fed by the same shared
          rounds the players bet on. No Publish/Hold buttons: the server
          has no publish or hold action — results settle automatically at
          the draw time, and swaps are armed per game below. */}
      <main className="board" aria-label="Admin panel">
        <EndingWorldBanner
          nextDraw={data.drawId ?? "—"}
          todayDate=""
          nowTime=""
          timeToDraw={mmss}
          drawsOpen={data.phase !== "closed"}
          compact
        />
        <div className="board-head">
          <span>🛠 ADMIN PANEL</span>
          <span style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <span className="sub">Same shared draw as the Player view • Test mode</span>
            <span className="badge dark">ADMIN VIEW</span>
          </span>
        </div>
        <div className="admin-body">
          <div className="admin-card">
            <h3>CURRENT DRAW — SHARED WITH PLAYER</h3>
            <div className="kv"><span>Draw</span><b>{data.drawId ?? "—"}</b></div>
            <div className="kv"><span>Countdown (same as player)</span><b>{data.phase === "closed" ? "—" : mmss}</b></div>
            <div className="kv"><span>Status</span><b>{data.phase === "betting" ? "Betting Open" : data.phase === "locked" ? "Betting Closed (2-min lock)" : data.phase === "result" ? "Result showing" : "Closed — Night"}</b></div>
            <div className="kv"><span>Window</span><b>9:00 AM – 9:00 PM • Every 30 mins</b></div>
            <div className="kv"><span>Total draws today</span><b>25 draws</b></div>
          </div>
          <div className="admin-card">
            <h3>LIVE TOTALS — FROM PLAYER SIDE</h3>
            <div className="kv"><span>Total Qty (all games)</span><b>{totalEntries}</b></div>
            <div className="kv"><span>Total Amount</span><b>₹{totalPool}</b></div>
            <div className="kv"><span>7 SANGAM / CHETAK / SUPER</span><b>{(data.games ?? []).map((g) => g.round?.totalEntries ?? 0).join(" / ")}</b></div>
            <div className="kv"><span>Last Result (synced)</span><b>{data.lastResult ? `${GAME_NAMES[data.lastResult.game] ?? data.lastResult.game} ${data.lastResult.finalDigit ?? "—"}` : "—"}</b></div>
          </div>
          <div className="admin-card">
            <h3>💰 GAME MONEY — RECEIVED FROM PLAYERS</h3>
            <div className="kv"><span>Received this draw (player payments)</span><b>₹{totalPool}</b></div>
            <div className="kv"><span>Total pool, all time</span><b>₹{data.totals.totalPoolAllTime}</b></div>
            <div className="kv"><span>In player wallets</span><b>₹{data.totals.walletTotal}</b></div>
            <div className="kv"><span>Latest test withdrawal</span><b>{data.withdrawals[0] ? `₹${data.withdrawals[0].amount} → ${data.withdrawals[0].upiId}` : "—"}</b></div>
            <p style={{ fontSize: 12, margin: "6px 0 0", lineHeight: 1.5 }}>
              Every amount a player pays for a bet lands here automatically — admin manages the full game amount from this panel.
            </p>
          </div>
          <div className="admin-card wide">
            <h3>👥 PLAYER ACCOUNTS — ADD / EDIT AMOUNT (ADMIN ONLY)</h3>
            <UsersSection token={props.token} data={data} />
            <p style={{ fontSize: 12, margin: "6px 0 0", lineHeight: 1.5 }}>
              Type an amount on any player → <b style={{ color: "#fff" }}>Add</b> increases Deposit, <b style={{ color: "#fff" }}>Set</b> replaces it. Only admin can edit amounts — players cannot.
            </p>
          </div>
          <div className="admin-card">
            <h3>📷 QR — SEND &amp; RECEIVE AMOUNT (ADMIN)</h3>
            <AdminQrSection token={props.token} />
          </div>
          <div className="admin-card">
            <h3>SYNC LOG</h3>
            <div className="log">
              {(() => {
                const entries = [
                  ...(data.overrideLog ?? []).map((l) => ({
                    at: l.createdAt,
                    text: `Swap armed — ${GAME_NAMES[l.game] ?? l.game} draw #${l.roundId} → digit ${l.digit}`,
                  })),
                  ...(data.balanceAdjustments ?? []).map((a) => ({
                    at: a.createdAt,
                    text: `${a.mode === "add" ? "Added" : "Set"} ₹${a.amount} ${a.mode === "add" ? "to" : "for"} ${a.name || a.phone} (Deposit ₹${a.previousDeposit} → ₹${a.newDeposit})`,
                  })),
                ].sort((x, y) => y.at - x.at).slice(0, 6);
                if (entries.length === 0) {
                  return (
                    <div>
                      <span>—</span>
                      <em style={{ fontStyle: "normal" }}>Admin connected • Same Draw ID as Player</em>
                    </div>
                  );
                }
                return entries.map((e, i) => (
                  <div key={i}>
                    <span>{fmtTime(e.at)}</span>
                    <em style={{ fontStyle: "normal" }}>{e.text}</em>
                  </div>
                ));
              })()}
            </div>
          </div>
          <div className="admin-actions" style={{ gridColumn: "1/-1" }}>
            <button className="btn-admin full" type="button" onClick={() => setChartOpen(true)}>
              View Full Day Chart — 25 Draws
            </button>
          </div>
          <p className="admin-note">
            In production both sides read <b>one draw record</b> from the server. Changing time/result in Admin instantly reflects on Player — no manual refresh.
          </p>
        </div>
      </main>

      {/* Per-game live counts + swap panels, and the rest of the console,
          in a second board below. */}
      <div className="board">
        <div style={{ background: "#fff", padding: "16px 18px 20px" }}>
      {(data.games ?? []).map((g) => {
        const round = g.round;
        if (!round) return null;
        const maxCount = Math.max(1, ...round.counts);
        return (
          <section key={g.game} aria-label={g.name} className="mt-6">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="font-display text-xl font-bold">
                {g.name}{" "}
                <span className="text-xs font-normal tracking-widest text-[var(--dim)]">
                  {g.sub}
                </span>
              </h2>
              <span className="mono text-sm text-[var(--dim)]">
                Draw #{round.id} ·{" "}
                {round.overrideDigit !== null
                  ? `swap armed → digit ${round.overrideDigit}`
                  : `auto winner now: ${round.projectedAutoDigit ?? "—"}`}
              </span>
            </div>
            <div className="mt-4 grid grid-cols-5 gap-2 lg:grid-cols-10">
              {round.counts.map((count, d) => {
                const isProjected =
                  data.phase === "betting" &&
                  round.overrideDigit === null &&
                  round.projectedAutoDigit === d;
                const isSwapped = round.overrideDigit === d;
                return (
                  <div
                    key={d}
                    className={`border px-2 py-3 text-center ${
                      isSwapped
                        ? "border-[var(--accent)] bg-[var(--surface-2)]"
                        : isProjected
                          ? "border-[var(--win)] bg-[var(--surface)]"
                          : "border-[var(--border)] bg-[var(--surface)]"
                    }`}
                  >
                    <p className="font-display text-3xl font-bold">{d}</p>
                    <div className="mx-auto mt-2 h-1.5 w-full bg-[var(--surface-2)]">
                      <div
                        className="h-full bg-[var(--accent)]"
                        style={{ width: `${(count / maxCount) * 100}%` }}
                      />
                    </div>
                    <p className="mono mt-2 text-lg font-bold">{count}</p>
                    <p className="text-xs text-[var(--dim)]">
                      entries · ₹{round.stakes[d] ?? 0}
                    </p>
                    <p className="text-xs text-[var(--dim)]">
                      {round.playerCounts[d] ?? 0} players ·{" "}
                      {round.crowdCounts[d] ?? 0} crowd
                    </p>
                    {isSwapped && (
                      <p className="mt-1 text-xs font-bold text-[var(--accent)]">
                        SWAP ARMED
                      </p>
                    )}
                    {isProjected && (
                      <p className="mt-1 text-xs font-bold text-[var(--win)]">
                        AUTO WINNER
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
            <SwapPanel
              token={props.token}
              game={g.game}
              gameName={g.name}
              roundId={round.id}
              bettingOpen={data.phase === "betting"}
              secondsLeft={seconds}
              armedDigit={round.overrideDigit}
            />
          </section>
        );
      })}

      {data.lastResult && <LastResult row={data.lastResult} />}

      {/* Totals */}
      <section aria-label="Game totals" className="mt-8">
        <h2 className="font-display text-lg font-bold">Totals</h2>
        <div className="mono mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
          <Total label="Registered users" value={String(data.totals.userCount)} />
          <Total label="In player wallets" value={`₹${data.totals.walletTotal}`} />
          <Total label="Rounds settled" value={String(data.totals.roundsSettled)} />
          <Total label="Pool, all time" value={`₹${data.totals.totalPoolAllTime}`} />
          <Total label="Paid out, all time" value={`₹${data.totals.totalPayoutAllTime}`} />
          <Total
            label="Withdrawals pending"
            value={`${data.totals.pendingWithdrawals} · ₹${data.totals.pendingWithdrawalAmount}`}
          />
        </div>
      </section>

      <LiveStatisticsSection data={data} />

      <AdminLastResultsSection data={data} />


      <BroadcastPanel token={props.token} data={data} />

      {/* Withdrawals */}
      <section aria-label="Payout overview" className="mt-8">
        <h2 className="font-display text-lg font-bold">
          Payouts — test withdrawals
        </h2>
        {data.withdrawals.length === 0 ? (
          <p className="mt-2 text-sm text-[var(--dim)]">
            No test withdrawals yet. Simulated payouts (Processing → Paid)
            will be listed here.
          </p>
        ) : (
          <ul className="mt-3 divide-y divide-[var(--border)] border border-[var(--border)]">
            {data.withdrawals.map((w) => (
              <li
                key={w.id}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm"
              >
                <span className="mono">
                  ₹{w.amount} → {w.upiId}
                  <span className="block text-xs text-[var(--dim)]">
                    {w.phone} · {fmtDateTime(w.createdAt)} · {w.ref}
                  </span>
                </span>
                <span
                  className={`px-2 py-0.5 text-xs font-bold ${
                    w.status === "paid"
                      ? "bg-[var(--win)] text-[var(--accent-text)]"
                      : "bg-[var(--surface-2)] text-[var(--dim)]"
                  }`}
                >
                  {w.status.toUpperCase()}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Round history */}
      <section aria-label="Round history" className="mt-8">
        <h2 className="font-display text-lg font-bold">Round history</h2>
        {data.history.length === 0 ? (
          <p className="mt-2 text-sm text-[var(--dim)]">
            No settled draws yet — the first result lands at the next 30-minute draw
            after the round opens.
          </p>
        ) : (
          <ul className="mt-3 divide-y divide-[var(--border)] border border-[var(--border)]">
            {data.history.map((r) => (
              <HistoryItem key={r.id} row={r} />
            ))}
          </ul>
        )}
      </section>

      {/* Swap log */}
      <section aria-label="Swap log" className="mt-8">
        <h2 className="font-display text-lg font-bold">Swap log</h2>
        {data.overrideLog.length === 0 ? (
          <p className="mt-2 text-sm text-[var(--dim)]">
            No result swaps yet. Every swap armed from this console is
            recorded here by round and digit.
          </p>
        ) : (
          <ul className="mt-3 divide-y divide-[var(--border)] border border-[var(--border)]">
            {data.overrideLog.map((l) => (
              <li key={l.id} className="px-3 py-2 text-sm">
                Round #{l.roundId} — result swapped to digit{" "}
                <span className="font-display font-bold">{l.digit}</span>
                <span className="block text-xs text-[var(--dim)]">
                  {fmtTime(l.createdAt)} · {fmtDateTime(l.createdAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
        </div>
      </div>
      {chartOpen && (
        <AdminChartModal
          results={data.lastResults}
          onClose={() => setChartOpen(false)}
        />
      )}
    </>
  );
}

type UserRow = AdminState["users"][number];

function StatusBadge(props: { status: UserRow["status"] }) {
  const styles =
    props.status === "playing"
      ? "bg-[var(--win)] text-[var(--accent-text)]"
      : props.status === "watching"
        ? "bg-[var(--accent)] text-[var(--accent-text)]"
        : "bg-[var(--surface-2)] text-[var(--dim)]";
  return (
    <span className={`px-2 py-0.5 text-xs font-bold ${styles}`}>
      {props.status.toUpperCase()}
    </span>
  );
}

function UsersSection(props: { token: string; data: AdminState }) {
  const { data } = props;
  const queryClient = useQueryClient();
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [checkedIds, setCheckedIds] = useState<number[]>([]);
  const [bulkLimit, setBulkLimit] = useState("10");
  const [bulkError, setBulkError] = useState("");
  const [bulkDone, setBulkDone] = useState("");
  const [bulkAdjustMode, setBulkAdjustMode] = useState<"add" | "set">("add");
  const [bulkAdjustAmount, setBulkAdjustAmount] = useState("500");
  const [bulkAdjustNote, setBulkAdjustNote] = useState("");
  const [bulkAdjustError, setBulkAdjustError] = useState("");
  const [bulkAdjustDone, setBulkAdjustDone] = useState("");

  const q = query.trim().toLowerCase();
  const filtered = q
    ? data.users.filter(
        (u) =>
          u.name.toLowerCase().includes(q) ||
          u.phone.toLowerCase().includes(q) ||
          u.upiId.toLowerCase().includes(q),
      )
    : data.users;

  const allFilteredChecked =
    filtered.length > 0 &&
    filtered.every((u) => checkedIds.includes(u.id));

  const toggleUser = (id: number) => {
    setCheckedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
    setBulkDone("");
  };

  const toggleAllFiltered = () => {
    setCheckedIds((prev) => {
      if (filtered.every((u) => prev.includes(u.id))) {
        return prev.filter((id) => !filtered.some((u) => u.id === id));
      }
      return [...new Set([...prev, ...filtered.map((u) => u.id)])];
    });
    setBulkDone("");
  };

  const adjustBulk = useMutation({
    mutationFn: async () =>
      await api.adjustBalance({
        token: props.token,
        userIds: checkedIds,
        mode: bulkAdjustMode,
        amount: Number(bulkAdjustAmount),
        note: bulkAdjustNote.trim(),
      }),
    onSuccess: (res) => {
      setBulkAdjustDone(
        bulkAdjustMode === "add"
          ? `Added ₹${res.amount} to the Deposit Amount of ${res.updated} selected user${res.updated === 1 ? "" : "s"}. Each edit is in the adjustment history below.`
          : `Set the Deposit Amount to ₹${res.amount} for ${res.updated} selected user${res.updated === 1 ? "" : "s"}. Each edit is in the adjustment history below.`,
      );
      setBulkAdjustError("");
      setCheckedIds([]);
      queryClient.invalidateQueries({ queryKey: ["admin-state"] });
    },
    onError: (e) => {
      setBulkAdjustError(
        e instanceof Error
          ? e.message
          : "The balance adjustment could not be saved.",
      );
      setBulkAdjustDone("");
    },
  });

  const setLimit = useMutation({
    mutationFn: async () =>
      await api.setClaimLimit({
        token: props.token,
        userIds: checkedIds,
        limit: Number(bulkLimit),
      }),
    onSuccess: (res) => {
      setBulkDone(
        `Claim limit set to ${res.limit} claims in 12 hours for ${res.updated} selected user${res.updated === 1 ? "" : "s"}. This is the limit now enforced when they claim their Winning Amount.`,
      );
      setBulkError("");
      setCheckedIds([]);
      queryClient.invalidateQueries({ queryKey: ["admin-state"] });
    },
    onError: (e) => {
      setBulkError(
        e instanceof Error ? e.message : "The claim limit could not be saved.",
      );
      setBulkDone("");
    },
  });

  return (
    <section aria-label="Users" className="mt-8">
      <h2 className="font-display text-lg font-bold">Users</h2>
      <p className="mt-1 text-sm text-[var(--dim)]">
        Everyone who has signed up, with login, wallet, bets and wins.
        Status is live: <strong>playing</strong> means a bet in the current
        round, <strong>watching</strong> means logged in on the site right
        now without a bet this round. The <strong>claim limit</strong>{" "}
        column shows how many Winning Amount claims each user may make in
        12 hours (default 5) — tick users and set a new limit below, or
        open a profile to change one user.
      </p>

      <div className="mono mt-3 grid grid-cols-3 gap-2 text-center">
        <div className="border border-[var(--border)] bg-[var(--surface)] px-2 py-3">
          <p className="text-2xl font-bold">{data.presence.online}</p>
          <p className="text-xs text-[var(--dim)]">online now</p>
        </div>
        <div className="border border-[var(--border)] bg-[var(--surface)] px-2 py-3">
          <p className="text-2xl font-bold text-[var(--win)]">
            {data.presence.playing}
          </p>
          <p className="text-xs text-[var(--dim)]">playing this round</p>
        </div>
        <div className="border border-[var(--border)] bg-[var(--surface)] px-2 py-3">
          <p className="text-2xl font-bold text-[var(--accent)]">
            {data.presence.watching}
          </p>
          <p className="text-xs text-[var(--dim)]">watching, not betting</p>
        </div>
      </div>

      <label
        htmlFor="user-search"
        className="mt-4 block text-sm text-[var(--dim)]"
      >
        Search a user by name, mobile number or UPI ID
      </label>
      <input
        id="user-search"
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="e.g. Priya, 98765, priya@okhdfcbank"
        className="mt-1 w-full border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
      />

      {/* Bulk claim-limit control for the ticked users */}
      <div className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
        <p className="text-sm font-bold">
          Winning Amount claim limit —{" "}
          {checkedIds.length === 0
            ? "tick users in the table to select them"
            : `${checkedIds.length} user${checkedIds.length === 1 ? "" : "s"} selected`}
        </p>
        <form
          className="mt-2 flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (checkedIds.length === 0) {
              setBulkError(
                "Tick at least one user in the table first, then set their claim limit.",
              );
              setBulkDone("");
              return;
            }
            const n = Number(bulkLimit);
            if (!Number.isInteger(n) || n < 1 || n > 100) {
              setBulkError(
                "Enter a whole-number claim limit between 1 and 100.",
              );
              setBulkDone("");
              return;
            }
            setLimit.mutate();
          }}
        >
          <div>
            <label
              htmlFor="bulk-claim-limit"
              className="block text-xs text-[var(--dim)]"
            >
              Claims allowed in 12 hours
            </label>
            <input
              id="bulk-claim-limit"
              name="limit"
              type="number"
              inputMode="numeric"
              value={bulkLimit}
              onChange={(e) => setBulkLimit(e.target.value)}
              className="mono mt-1 w-28 border border-[var(--border)] bg-[var(--bg)] px-3 py-2"
            />
          </div>
          <button
            type="submit"
            disabled={setLimit.isPending || checkedIds.length === 0}
            className="bg-[var(--accent)] px-3 py-2 font-bold text-[var(--accent-text)] disabled:opacity-50"
          >
            {setLimit.isPending
              ? "Saving…"
              : `Set limit for ${checkedIds.length} selected`}
          </button>
          {checkedIds.length > 0 && (
            <button
              type="button"
              onClick={() => setCheckedIds([])}
              className="border border-[var(--border)] px-3 py-2 text-sm"
            >
              Clear selection
            </button>
          )}
        </form>
        <p className="mt-2 text-xs text-[var(--dim)]">
          Default is 5 claims in 12 hours. A custom limit replaces the
          default for those users and is enforced when they claim their
          Winning Amount (claimable only above ₹150).
        </p>
        {bulkDone && (
          <p role="status" className="mt-2 text-sm text-[var(--win)]">
            {bulkDone}
          </p>
        )}
        {bulkError && (
          <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
            {bulkError}
          </p>
        )}
      </div>

      {/* Bulk Deposit Amount adjustment for the ticked users */}
      <div className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
        <p className="text-sm font-bold">
          Deposit Amount — add / set for{" "}
          {checkedIds.length === 0
            ? "ticked users in the table"
            : `${checkedIds.length} selected user${checkedIds.length === 1 ? "" : "s"}`}
        </p>
        <p className="mt-1 text-xs text-[var(--dim)]">
          Only the Deposit Amount can be changed here — Winning Amount is
          never edited directly (wins only come from game payouts). Every
          edit is recorded in the adjustment history below and in each
          player&apos;s wallet statement, and the player is notified.
        </p>
        <form
          className="mt-2 flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (checkedIds.length === 0) {
              setBulkAdjustError(
                "Tick at least one user in the table first, then adjust their Deposit Amount.",
              );
              setBulkAdjustDone("");
              return;
            }
            const n = Number(bulkAdjustAmount);
            if (
              !Number.isInteger(n) ||
              n < (bulkAdjustMode === "add" ? 1 : 0) ||
              n > 50000
            ) {
              setBulkAdjustError(
                bulkAdjustMode === "add"
                  ? "Enter a whole-number amount between ₹1 and ₹50,000 to add."
                  : "Enter a whole-number amount between ₹0 and ₹50,000 to set.",
              );
              setBulkAdjustDone("");
              return;
            }
            adjustBulk.mutate();
          }}
        >
          <div>
            <label
              htmlFor="bulk-adjust-mode"
              className="block text-xs text-[var(--dim)]"
            >
              Action
            </label>
            <select
              id="bulk-adjust-mode"
              value={bulkAdjustMode}
              onChange={(e) =>
                setBulkAdjustMode(e.target.value as "add" | "set")
              }
              className="mt-1 border border-[var(--border)] bg-[var(--bg)] px-3 py-2"
            >
              <option value="add">Add ₹ to Deposit</option>
              <option value="set">Set Deposit to ₹</option>
            </select>
          </div>
          <div>
            <label
              htmlFor="bulk-adjust-amount"
              className="block text-xs text-[var(--dim)]"
            >
              Amount ₹ (max ₹50,000)
            </label>
            <input
              id="bulk-adjust-amount"
              name="amount"
              type="number"
              inputMode="numeric"
              value={bulkAdjustAmount}
              onChange={(e) => setBulkAdjustAmount(e.target.value)}
              className="mono mt-1 w-32 border border-[var(--border)] bg-[var(--bg)] px-3 py-2"
            />
          </div>
          <div className="min-w-48 flex-1">
            <label
              htmlFor="bulk-adjust-note"
              className="block text-xs text-[var(--dim)]"
            >
              Note (optional, shown to the player)
            </label>
            <input
              id="bulk-adjust-note"
              name="note"
              value={bulkAdjustNote}
              onChange={(e) => setBulkAdjustNote(e.target.value)}
              placeholder="e.g. Test credit"
              className="mt-1 w-full border border-[var(--border)] bg-[var(--bg)] px-3 py-2"
            />
          </div>
          <button
            type="submit"
            disabled={adjustBulk.isPending || checkedIds.length === 0}
            className="bg-[var(--accent)] px-3 py-2 font-bold text-[var(--accent-text)] disabled:opacity-50"
          >
            {adjustBulk.isPending
              ? "Saving…"
              : bulkAdjustMode === "add"
                ? `Add to ${checkedIds.length} selected`
                : `Set for ${checkedIds.length} selected`}
          </button>
        </form>
        {bulkAdjustDone && (
          <p role="status" className="mt-2 text-sm text-[var(--win)]">
            {bulkAdjustDone}
          </p>
        )}
        {bulkAdjustError && (
          <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
            {bulkAdjustError}
          </p>
        )}
      </div>

      {/* Adjustment audit history — older backends send no
          balanceAdjustments list, so default to empty instead of throwing. */}
      <div className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
        <p className="text-sm font-bold">
          Balance adjustment history — latest{" "}
          {(data.balanceAdjustments ?? []).length}
        </p>
        {(data.balanceAdjustments ?? []).length === 0 ? (
          <p className="mt-1 text-sm text-[var(--dim)]">
            No admin balance adjustments yet. Adds and sets made here, in a
            user profile, or by an admin QR send will appear here with the
            previous and new Deposit Amount.
          </p>
        ) : (
          <ul className="mono mt-2 divide-y divide-[var(--border)] text-sm">
            {(data.balanceAdjustments ?? []).map((a) => (
              <li
                key={a.id}
                className="flex flex-wrap justify-between gap-2 py-1.5"
              >
                <span>
                  {a.mode === "add" ? "Added" : "Set"} ₹{a.amount} ·{" "}
                  {a.name || a.phone} ({a.phone})
                  {a.note ? ` · “${a.note}”` : ""}
                </span>
                <span className="text-right">
                  Deposit ₹{a.previousDeposit} → ₹{a.newDeposit} ·{" "}
                  {fmtDateTime(a.createdAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {data.users.length === 0 ? (
        <p className="mt-3 text-sm text-[var(--dim)]">
          No players have signed up yet. Signups, logins, wallet balances
          and play history will appear here as people register and play.
        </p>
      ) : filtered.length === 0 ? (
        <p className="mt-3 text-sm text-[var(--dim)]">
          No user matches “{query}”. Try a different name, mobile number or
          UPI ID.
        </p>
      ) : (
        <div className="mt-3 overflow-x-auto border border-[var(--border)]">
          <table className="w-full min-w-[900px] text-left text-sm">
            <thead className="bg-[var(--surface)] text-[var(--dim)]">
              <tr>
                <th className="px-3 py-2 font-medium">
                  <input
                    type="checkbox"
                    aria-label="Select all users shown"
                    checked={allFilteredChecked}
                    onChange={toggleAllFiltered}
                    className="h-4 w-4 align-middle"
                  />
                </th>
                <th className="px-3 py-2 font-medium">Player</th>
                <th className="px-3 py-2 font-medium">UPI ID</th>
                <th className="px-3 py-2 font-medium">Last login</th>
                <th className="px-3 py-2 text-right font-medium">Deposit ₹</th>
                <th className="px-3 py-2 text-right font-medium">Winning ₹</th>
                <th className="px-3 py-2 text-right font-medium">Bets</th>
                <th className="px-3 py-2 text-right font-medium">Wins</th>
                <th className="px-3 py-2 text-right font-medium">Won</th>
                <th className="px-3 py-2 font-medium">Claim limit (12h)</th>
                <th className="px-3 py-2 font-medium">Status</th>
                <th className="px-3 py-2 font-medium">
                  <span className="sr-only">Open profile</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((u) => (
                <tr key={u.id} className="border-t border-[var(--border)]">
                  <td className="px-3 py-2">
                    <input
                      type="checkbox"
                      aria-label={`Select ${u.name || u.phone} for claim limit change`}
                      checked={checkedIds.includes(u.id)}
                      onChange={() => toggleUser(u.id)}
                      className="h-4 w-4 align-middle"
                    />
                  </td>
                  <td className="px-3 py-2">
                    <span className="font-medium">{u.name || "—"}</span>
                    <span className="mono block text-xs text-[var(--dim)]">
                      {u.phone} · signed up {fmtDateTime(u.createdAt)}
                    </span>
                  </td>
                  <td className="mono px-3 py-2">{u.upiId || "—"}</td>
                  <td className="px-3 py-2 text-xs">
                    {u.lastLoginAt ? fmtDateTime(u.lastLoginAt) : "—"}
                  </td>
                  <td className="mono px-3 py-2 text-right">
                    ₹{u.depositBalance}
                  </td>
                  <td className="mono px-3 py-2 text-right font-bold">
                    ₹{u.winningBalance}
                  </td>
                  <td className="mono px-3 py-2 text-right">{u.entries}</td>
                  <td className="mono px-3 py-2 text-right">{u.totalWins}</td>
                  <td className="mono px-3 py-2 text-right">₹{u.won}</td>
                  <td className="px-3 py-2">
                    <span className="mono font-bold">
                      {u.claimLimit} claims
                    </span>
                    {u.claimLimitCustom ? (
                      <span className="ml-1 bg-[var(--accent)] px-1.5 py-0.5 text-[11px] font-bold text-[var(--accent-text)]">
                        CUSTOM
                      </span>
                    ) : (
                      <span className="ml-1 text-[11px] text-[var(--dim)]">
                        default
                      </span>
                    )}
                    <span className="block text-xs text-[var(--dim)]">
                      {u.claimsUsed12h} used · {u.claimsRemaining} left
                      {u.claimLimitUpdatedAt
                        ? ` · set ${fmtDateTime(u.claimLimitUpdatedAt)}`
                        : ""}
                    </span>
                  </td>
                  <td className="px-3 py-2">
                    <StatusBadge status={u.status} />
                  </td>
                  <td className="px-3 py-2 text-right">
                    <button
                      type="button"
                      aria-label={`Open profile of ${u.name || u.phone}`}
                      onClick={() => setSelectedId(u.id)}
                      className="border border-[var(--border)] px-2 py-1 text-xs font-bold"
                    >
                      View profile
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {selectedId !== null && (
        <UserDetail
          token={props.token}
          userId={selectedId}
          onClose={() => setSelectedId(null)}
        />
      )}
    </section>
  );
}

function UserDetail(props: {
  token: string;
  userId: number;
  onClose: () => void;
}) {
  const detail = useQuery({
    queryKey: ["user-detail", props.token, props.userId],
    queryFn: () =>
      api.getUserDetail({ token: props.token, userId: props.userId }),
    refetchInterval: 3000,
    retry: false,
  });

  return (
    <div
      className="fixed inset-0 z-10 flex items-end justify-center bg-black/60 p-0 sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="User profile"
    >
      <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto border border-[var(--border)] bg-[var(--bg)] px-4 py-4">
        <div className="flex items-start justify-between gap-3">
          <h3 className="font-display text-xl font-bold">User profile</h3>
          <button
            type="button"
            onClick={props.onClose}
            aria-label="Close user profile"
            className="border border-[var(--border)] px-3 py-1 text-sm"
          >
            Close
          </button>
        </div>

        {detail.isPending ? (
          <p className="py-10 text-center text-sm text-[var(--dim)]">
            Loading profile…
          </p>
        ) : detail.isError || !detail.data ? (
          <p className="py-10 text-center text-sm text-[var(--danger)]">
            Could not load this profile. Close and try again.
          </p>
        ) : (
          <>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <p className="font-display text-2xl font-bold">
                {detail.data.user.name || "—"}
              </p>
              <StatusBadge status={detail.data.user.status} />
            </div>
            <dl className="mono mt-3 grid grid-cols-2 gap-2 text-sm sm:grid-cols-3">
              <DetailField label="Mobile" value={detail.data.user.phone} />
              <DetailField
                label="UPI ID"
                value={detail.data.user.upiId || "—"}
              />
              <DetailField
                label="Deposit Amount (never claimable)"
                value={`₹${detail.data.user.depositBalance}`}
              />
              <DetailField
                label="Winning Amount"
                value={`₹${detail.data.user.winningBalance}`}
              />
              <DetailField
                label="Signed up"
                value={fmtDateTime(detail.data.user.createdAt)}
              />
              <DetailField
                label="Last login"
                value={
                  detail.data.user.lastLoginAt
                    ? fmtDateTime(detail.data.user.lastLoginAt)
                    : "—"
                }
              />
              <DetailField
                label="Notifications received"
                value={String(detail.data.user.notificationsReceived)}
              />
              <DetailField
                label="Total bets"
                value={`${detail.data.user.totalBets} (₹${detail.data.user.totalStaked} staked)`}
              />
              <DetailField
                label="Total wins"
                value={`${detail.data.user.totalWins} (₹${detail.data.user.totalWon} won)`}
              />
            </dl>

            <ClaimLimitPanel
              key={detail.data.user.id}
              token={props.token}
              userId={detail.data.user.id}
              userName={detail.data.user.name || detail.data.user.phone}
              claimLimit={detail.data.user.claimLimit}
              claimLimitCustom={detail.data.user.claimLimitCustom}
              claimsUsed12h={detail.data.user.claimsUsed12h}
              claimsRemaining={detail.data.user.claimsRemaining}
              claimableWinning={detail.data.user.claimableWinning}
              claimLimitUpdatedAt={detail.data.user.claimLimitUpdatedAt}
              history={detail.data.claimLimitHistory}
              recentClaims={detail.data.recentClaims}
            />

            <BalanceAdjustPanel
              key={`bal-${detail.data.user.id}`}
              token={props.token}
              userId={detail.data.user.id}
              userName={detail.data.user.name || detail.data.user.phone}
              depositBalance={detail.data.user.depositBalance}
              history={detail.data.balanceAdjustHistory}
            />

            <h4 className="font-display mt-5 font-bold">Recent bets</h4>
            {detail.data.recentBets.length === 0 ? (
              <p className="mt-1 text-sm text-[var(--dim)]">
                No bets placed yet.
              </p>
            ) : (
              <ul className="mono mt-2 divide-y divide-[var(--border)] border border-[var(--border)] text-sm">
                {detail.data.recentBets.map((b) => (
                  <li
                    key={b.id}
                    className="flex justify-between px-3 py-1.5"
                  >
                    <span>
                      Round #{b.roundId} · digit {b.digit}
                    </span>
                    <span>
                      ₹{b.stake} · {fmtTime(b.createdAt)}
                    </span>
                  </li>
                ))}
              </ul>
            )}

            <h4 className="font-display mt-5 font-bold">Recent wallet activity</h4>
            {detail.data.recentTxns.length === 0 ? (
              <p className="mt-1 text-sm text-[var(--dim)]">
                No wallet transactions yet.
              </p>
            ) : (
              <ul className="mono mt-2 divide-y divide-[var(--border)] border border-[var(--border)] text-sm">
                {detail.data.recentTxns.map((t) => (
                  <li
                    key={t.id}
                    className="flex justify-between gap-2 px-3 py-1.5"
                  >
                    <span>
                      {t.kind.toUpperCase()} {t.amount >= 0 ? "+" : ""}₹
                      {t.amount}
                      <span className="block text-xs text-[var(--dim)]">
                        {t.note}
                      </span>
                    </span>
                    <span className="text-right">
                      ₹{t.balanceAfter}
                      <span className="block text-xs text-[var(--dim)]">
                        {fmtDateTime(t.createdAt)}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            )}

            {detail.data.recentWithdrawals.length > 0 && (
              <>
                <h4 className="font-display mt-5 font-bold">
                  Recent withdrawals
                </h4>
                <ul className="mono mt-2 divide-y divide-[var(--border)] border border-[var(--border)] text-sm">
                  {detail.data.recentWithdrawals.map((w) => (
                    <li
                      key={w.id}
                      className="flex justify-between px-3 py-1.5"
                    >
                      <span>
                        ₹{w.amount} → {w.upiId}
                      </span>
                      <span>{w.status.toUpperCase()}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}

type ClaimDetail = ApiResponse<typeof api, "getUserDetail">;

function ClaimLimitPanel(props: {
  token: string;
  userId: number;
  userName: string;
  claimLimit: number;
  claimLimitCustom: boolean;
  claimsUsed12h: number;
  claimsRemaining: number;
  claimableWinning: number;
  claimLimitUpdatedAt: number | null;
  history: ClaimDetail["claimLimitHistory"];
  recentClaims: ClaimDetail["recentClaims"];
}) {
  const queryClient = useQueryClient();
  const [limitInput, setLimitInput] = useState(String(props.claimLimit));
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  const save = useMutation({
    mutationFn: async () =>
      await api.setClaimLimit({
        token: props.token,
        userIds: [props.userId],
        limit: Number(limitInput),
      }),
    onSuccess: (res) => {
      setDone(
        `Claim limit for ${props.userName} is now ${res.limit} claims in 12 hours — this is the limit enforced on their next Winning Amount claim.`,
      );
      setError("");
      queryClient.invalidateQueries({ queryKey: ["admin-state"] });
      queryClient.invalidateQueries({ queryKey: ["user-detail"] });
    },
    onError: (e) => {
      setError(
        e instanceof Error ? e.message : "The claim limit could not be saved.",
      );
      setDone("");
    },
  });

  return (
    <div className="mt-5 border border-[var(--accent)] bg-[var(--surface)] px-3 py-3">
      <h4 className="font-display font-bold">
        Winning Amount claim limit
      </h4>
      <p className="mt-1 text-sm text-[var(--dim)]">
        How many times this user can claim their Winning Amount in a
        rolling 12 hours. Claims are allowed only while the claimable
        Winning Amount is more than ₹150. The limit below is the one
        actually enforced on a claim.
      </p>
      <dl className="mono mt-3 grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
        <DetailField
          label="Effective limit"
          value={`${props.claimLimit} / 12h${props.claimLimitCustom ? " (custom)" : " (default)"}`}
        />
        <DetailField
          label="Claims used (12h)"
          value={String(props.claimsUsed12h)}
        />
        <DetailField
          label="Claims remaining"
          value={String(props.claimsRemaining)}
        />
        <DetailField
          label="Claimable Winning Amount"
          value={`₹${props.claimableWinning}`}
        />
      </dl>
      <p className="mt-2 text-xs text-[var(--dim)]">
        {props.claimLimitUpdatedAt
          ? `Limit last changed ${fmtDateTime(props.claimLimitUpdatedAt)} · ${fmtTime(props.claimLimitUpdatedAt)}`
          : "Limit never changed by an admin — the default of 5 applies."}
      </p>

      <form
        className="mt-3 flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          const n = Number(limitInput);
          if (!Number.isInteger(n) || n < 1 || n > 100) {
            setError("Enter a whole-number claim limit between 1 and 100.");
            setDone("");
            return;
          }
          save.mutate();
        }}
      >
        <div>
          <label
            htmlFor="detail-claim-limit"
            className="block text-xs text-[var(--dim)]"
          >
            New limit — claims in 12 hours
          </label>
          <input
            id="detail-claim-limit"
            name="limit"
            type="number"
            inputMode="numeric"
            value={limitInput}
            onChange={(e) => setLimitInput(e.target.value)}
            className="mono mt-1 w-28 border border-[var(--border)] bg-[var(--bg)] px-3 py-2"
          />
        </div>
        <button
          type="submit"
          disabled={save.isPending}
          className="bg-[var(--accent)] px-3 py-2 font-bold text-[var(--accent-text)] disabled:opacity-50"
        >
          {save.isPending ? "Saving…" : "Save claim limit"}
        </button>
      </form>
      {done && (
        <p role="status" className="mt-2 text-sm text-[var(--win)]">
          {done}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      )}

      {props.history.length > 0 && (
        <>
          <h5 className="font-display mt-4 text-sm font-bold">
            Limit change history
          </h5>
          <ul className="mono mt-1 divide-y divide-[var(--border)] border border-[var(--border)] text-sm">
            {props.history.map((h) => (
              <li key={h.id} className="flex justify-between px-3 py-1.5">
                <span>
                  {h.previousLimit} → {h.newLimit} claims / 12h
                </span>
                <span className="text-xs text-[var(--dim)]">
                  {fmtDateTime(h.createdAt)} · {fmtTime(h.createdAt)}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}

      {props.recentClaims.length > 0 && (
        <>
          <h5 className="font-display mt-4 text-sm font-bold">
            Recent Winning Amount claims
          </h5>
          <ul className="mono mt-1 divide-y divide-[var(--border)] border border-[var(--border)] text-sm">
            {props.recentClaims.map((c) => (
              <li key={c.id} className="flex justify-between px-3 py-1.5">
                <span>Claimed ₹{c.amount}</span>
                <span className="text-xs text-[var(--dim)]">
                  {fmtDateTime(c.createdAt)} · {fmtTime(c.createdAt)}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

// Per-user Deposit Amount add/set (admin only). Winning Amount is
// never editable here — it only ever grows from game payouts.
function BalanceAdjustPanel(props: {
  token: string;
  userId: number;
  userName: string;
  depositBalance: number;
  history: ClaimDetail["balanceAdjustHistory"];
}) {
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<"add" | "set">("add");
  const [amountInput, setAmountInput] = useState("500");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  const save = useMutation({
    mutationFn: async () =>
      await api.adjustBalance({
        token: props.token,
        userIds: [props.userId],
        mode,
        amount: Number(amountInput),
        note: note.trim(),
      }),
    onSuccess: (res) => {
      const a = res.adjustments[0];
      setDone(
        a
          ? mode === "add"
            ? `Added ₹${res.amount} to ${props.userName}'s Deposit Amount — now ₹${a.newDeposit} (was ₹${a.previousDeposit}).`
            : `Set ${props.userName}'s Deposit Amount to ₹${a.newDeposit} (was ₹${a.previousDeposit}).`
          : "Saved.",
      );
      setError("");
      queryClient.invalidateQueries({ queryKey: ["admin-state"] });
      queryClient.invalidateQueries({ queryKey: ["user-detail"] });
    },
    onError: (e) => {
      setError(
        e instanceof Error
          ? e.message
          : "The balance adjustment could not be saved.",
      );
      setDone("");
    },
  });

  return (
    <div className="mt-5 border border-[var(--accent)] bg-[var(--surface)] px-3 py-3">
      <h4 className="font-display font-bold">
        Deposit Amount — add / set (admin only)
      </h4>
      <p className="mt-1 text-sm text-[var(--dim)]">
        Current Deposit Amount:{" "}
        <span className="mono font-bold">₹{props.depositBalance}</span>.
        Winning Amount is never edited directly. Every edit is recorded
        below and in the player&apos;s wallet statement, and the player is
        notified.
      </p>
      <form
        className="mt-3 flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          const n = Number(amountInput);
          if (
            !Number.isInteger(n) ||
            n < (mode === "add" ? 1 : 0) ||
            n > 50000
          ) {
            setError(
              mode === "add"
                ? "Enter a whole-number amount between ₹1 and ₹50,000 to add."
                : "Enter a whole-number amount between ₹0 and ₹50,000 to set.",
            );
            setDone("");
            return;
          }
          save.mutate();
        }}
      >
        <div>
          <label
            htmlFor="detail-adjust-mode"
            className="block text-xs text-[var(--dim)]"
          >
            Action
          </label>
          <select
            id="detail-adjust-mode"
            value={mode}
            onChange={(e) => setMode(e.target.value as "add" | "set")}
            className="mt-1 border border-[var(--border)] bg-[var(--bg)] px-3 py-2"
          >
            <option value="add">Add ₹ to Deposit</option>
            <option value="set">Set Deposit to ₹</option>
          </select>
        </div>
        <div>
          <label
            htmlFor="detail-adjust-amount"
            className="block text-xs text-[var(--dim)]"
          >
            Amount ₹ (max ₹50,000)
          </label>
          <input
            id="detail-adjust-amount"
            name="amount"
            type="number"
            inputMode="numeric"
            value={amountInput}
            onChange={(e) => setAmountInput(e.target.value)}
            className="mono mt-1 w-32 border border-[var(--border)] bg-[var(--bg)] px-3 py-2"
          />
        </div>
        <div className="min-w-48 flex-1">
          <label
            htmlFor="detail-adjust-note"
            className="block text-xs text-[var(--dim)]"
          >
            Note (optional, shown to the player)
          </label>
          <input
            id="detail-adjust-note"
            name="note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="e.g. Test credit"
            className="mt-1 w-full border border-[var(--border)] bg-[var(--bg)] px-3 py-2"
          />
        </div>
        <button
          type="submit"
          disabled={save.isPending}
          className="bg-[var(--accent)] px-3 py-2 font-bold text-[var(--accent-text)] disabled:opacity-50"
        >
          {save.isPending ? "Saving…" : "Save adjustment"}
        </button>
      </form>
      {done && (
        <p role="status" className="mt-2 text-sm text-[var(--win)]">
          {done}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      )}
      {props.history.length > 0 && (
        <>
          <h5 className="font-display mt-4 text-sm font-bold">
            Adjustment history
          </h5>
          <ul className="mono mt-1 divide-y divide-[var(--border)] border border-[var(--border)] text-sm">
            {props.history.map((h) => (
              <li key={h.id} className="flex justify-between gap-2 px-3 py-1.5">
                <span>
                  {h.mode === "add" ? "Added" : "Set"} ₹{h.amount} · Deposit
                  ₹{h.previousDeposit} → ₹{h.newDeposit}
                  {h.note ? ` · “${h.note}”` : ""}
                </span>
                <span className="text-xs text-[var(--dim)]">
                  {fmtDateTime(h.createdAt)}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function DetailField(props: { label: string; value: string }) {
  return (
    <div className="border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
      <dt className="text-xs text-[var(--dim)]">{props.label}</dt>
      <dd className="mt-0.5 font-bold break-all">{props.value}</dd>
    </div>
  );
}

// Admin QR (test mode): the admin's own receive QR plus a scanner to
// send test money to a player. An admin send has no admin wallet to
// debit — it credits the player's Deposit Amount and is logged as an
// admin balance adjustment, exactly like an Add from the Users section.
function AdminQrSection(props: { token: string }) {
  const queryClient = useQueryClient();
  const code = useQuery({
    queryKey: ["admin-pay-code", props.token],
    queryFn: () => api.getAdminPayCode({ token: props.token }),
    refetchInterval: 30000,
  });
  return (
    <>
      <QrPanel
        heading="QR — admin receive & send (test mode)"
        payString={code.data?.payString ?? null}
        identifier={code.data?.identifier ?? ""}
        receiveHint="This is the admin's receive code. A player who scans it sends test money to the admin's player wallet."
        sendFromNote=", credited to the player's Deposit Amount (no admin wallet is debited)"
        sendFn={async (args) => {
          const res = await api.adminQrSend({ token: props.token, ...args });
          return {
            recipientName: res.recipientName,
            recipientPhone: res.recipientPhone,
            amount: res.amount,
            ref: res.ref,
          };
        }}
        onSent={() =>
          queryClient.invalidateQueries({ queryKey: ["admin-state"] })
        }
      />
      {code.data && !code.data.hasPlayerAccount && (
        <p className="mt-2 text-sm text-[var(--danger)]">
          The admin number has no player wallet yet, so this receive code
          cannot take money until the admin number has opened the Player
          Side once (that creates its player account).
        </p>
      )}
    </>
  );
}

function BroadcastPanel(props: { token: string; data: AdminState }) {
  const queryClient = useQueryClient();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  const send = useMutation({
    mutationFn: async () =>
      await api.sendBroadcast({ token: props.token, message }),
    onSuccess: (res) => {
      setDone(
        `Notification sent to all ${res.recipients} registered user${res.recipients === 1 ? "" : "s"}. It will appear in their Notifications section.`,
      );
      setError("");
      setMessage("");
      queryClient.invalidateQueries({ queryKey: ["admin-state"] });
    },
    onError: (e) => {
      setError(
        e instanceof Error ? e.message : "The notification could not be sent.",
      );
      setDone("");
    },
  });

  return (
    <section
      aria-label="Broadcast notification"
      className="mt-8 border border-[var(--accent)] bg-[var(--surface)] px-4 py-4"
    >
      <h2 className="font-display text-lg font-bold">
        Send notification to all users
      </h2>
      <p className="mt-1 text-sm text-[var(--dim)]">
        Write a message and send it to every registered user at once. It
        appears in each player's Notifications section. Test mode: in-app
        only, no SMS.
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!message.trim()) {
            setError("Write a message first.");
            setDone("");
            return;
          }
          send.mutate();
        }}
      >
        <label
          htmlFor="broadcast-message"
          className="mt-3 block text-sm text-[var(--dim)]"
        >
          Message for all users
        </label>
        <textarea
          id="broadcast-message"
          name="message"
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          rows={3}
          placeholder="e.g. New rounds are live — good luck!"
          className="mt-1 w-full border border-[var(--border)] bg-[var(--bg)] px-3 py-2"
        />
        <button
          type="submit"
          disabled={send.isPending}
          className="mt-3 w-full bg-[var(--accent)] px-3 py-2 font-bold text-[var(--accent-text)] disabled:opacity-50 sm:w-auto"
        >
          {send.isPending
            ? "Sending…"
            : `Send to all users (${props.data.users.length})`}
        </button>
      </form>
      {done && (
        <p role="status" className="mt-3 text-sm text-[var(--win)]">
          {done}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-3 text-sm text-[var(--danger)]">
          {error}
        </p>
      )}

      <h3 className="font-display mt-5 font-bold">Sent history</h3>
      {props.data.broadcasts.length === 0 ? (
        <p className="mt-1 text-sm text-[var(--dim)]">
          No broadcasts sent yet. Every notification you send to all users
          is recorded here.
        </p>
      ) : (
        <ul className="mt-2 divide-y divide-[var(--border)] border border-[var(--border)]">
          {props.data.broadcasts.map((b) => (
            <li key={b.id} className="px-3 py-2 text-sm">
              {b.message}
              <span className="block text-xs text-[var(--dim)]">
                Sent to {b.recipientCount} user
                {b.recipientCount === 1 ? "" : "s"} · {fmtDateTime(b.createdAt)}{" "}
                · {fmtTime(b.createdAt)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function LiveStatisticsSection(props: { data: AdminState }) {
  const s = props.data.stats;
  const maxCurrent = Math.max(1, ...s.currentDigitCounts);
  const maxLast100 = Math.max(1, ...s.last100DigitCounts);
  const maxWin100 = Math.max(1, ...s.last100WinningDigitCounts);

  return (
    <section aria-label="Live statistics" className="mt-8 border border-[var(--border)] bg-[var(--surface)] px-4 py-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-display text-lg font-bold">Live Statistics</h2>
        <span className="flex items-center gap-1.5 text-xs font-bold text-[var(--win)]">
          <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-[var(--win)]" aria-hidden="true" />
          LIVE · updates every second
        </span>
      </div>
      <p className="mt-1 text-sm text-[var(--dim)]">
        All-time totals plus who is on the site right now. Per-digit counts show the current round and the last 100 rounds together.
      </p>

      <div className="mono mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div className="border border-[var(--border)] bg-[var(--bg)] px-3 py-3">
          <p className="text-2xl font-bold">{s.totalRoundsPlayed}</p>
          <p className="text-xs text-[var(--dim)]">total rounds played</p>
        </div>
        <div className="border border-[var(--border)] bg-[var(--bg)] px-3 py-3">
          <p className="text-2xl font-bold">{s.totalEntries}</p>
          <p className="text-xs text-[var(--dim)]">total entries / bets</p>
        </div>
        <div className="border border-[var(--border)] bg-[var(--bg)] px-3 py-3">
          <p className="text-2xl font-bold">₹{s.totalStaked}</p>
          <p className="text-xs text-[var(--dim)]">total amount staked</p>
        </div>
        <div className="border border-[var(--border)] bg-[var(--bg)] px-3 py-3">
          <p className="text-2xl font-bold text-[var(--win)]">₹{s.totalPaidOut}</p>
          <p className="text-xs text-[var(--dim)]">total paid out in winnings</p>
        </div>
        <div className="border border-[var(--border)] bg-[var(--bg)] px-3 py-3">
          <p className="text-2xl font-bold">{s.onlineNow}</p>
          <p className="text-xs text-[var(--dim)]">total players online now</p>
        </div>
        <div className="border border-[var(--border)] bg-[var(--bg)] px-3 py-3">
          <p className="text-2xl font-bold text-[var(--win)]">{s.playingNow}</p>
          <p className="text-xs text-[var(--dim)]">total playing now</p>
        </div>
        <div className="border border-[var(--border)] bg-[var(--bg)] px-3 py-3">
          <p className="text-2xl font-bold text-[var(--accent)]">{s.watchingNow}</p>
          <p className="text-xs text-[var(--dim)]">total watching now</p>
        </div>
        <div className="border border-[var(--border)] bg-[var(--bg)] px-3 py-3">
          <p className="text-2xl font-bold">{s.registeredUsers}</p>
          <p className="text-xs text-[var(--dim)]">total registered users</p>
        </div>
      </div>

      <h3 className="font-display mt-5 font-bold">Per-digit counts — current draw {props.data.drawId ?? "—"}</h3>
      <div className="mt-2 grid grid-cols-5 gap-2 lg:grid-cols-10">
        {s.currentDigitCounts.map((count, d) => (
          <div key={d} className="border border-[var(--border)] bg-[var(--bg)] px-2 py-2 text-center">
            <p className="font-display text-xl font-bold">{d}</p>
            <div className="mx-auto mt-1.5 h-1.5 w-full bg-[var(--surface-2)]">
              <div className="h-full bg-[var(--accent)]" style={{ width: `${(count / maxCurrent) * 100}%` }} />
            </div>
            <p className="mono mt-1.5 text-base font-bold">{count}</p>
            <p className="text-[11px] text-[var(--dim)]">entries</p>
          </div>
        ))}
      </div>

      <h3 className="font-display mt-5 font-bold">Per-digit counts — last 100 rounds (entries)</h3>
      <p className="text-xs text-[var(--dim)]">Total entries per digit across the last {Math.min(100, s.totalRoundsPlayed)} settled rounds.</p>
      <div className="mt-2 grid grid-cols-5 gap-2 lg:grid-cols-10">
        {s.last100DigitCounts.map((count, d) => (
          <div key={d} className="border border-[var(--border)] bg-[var(--bg)] px-2 py-2 text-center">
            <p className="font-display text-xl font-bold">{d}</p>
            <div className="mx-auto mt-1.5 h-1.5 w-full bg-[var(--surface-2)]">
              <div className="h-full bg-[var(--win)]" style={{ width: `${(count / maxLast100) * 100}%` }} />
            </div>
            <p className="mono mt-1.5 text-base font-bold">{count}</p>
            <p className="text-[11px] text-[var(--dim)]">entries</p>
          </div>
        ))}
      </div>

      <h3 className="font-display mt-5 font-bold">Winning digit — last 100 rounds</h3>
      <p className="text-xs text-[var(--dim)]">How many times each digit was the winning digit in the last 100 results.</p>
      <div className="mt-2 grid grid-cols-5 gap-2 lg:grid-cols-10">
        {s.last100WinningDigitCounts.map((count, d) => (
          <div key={d} className="border border-[var(--border)] bg-[var(--bg)] px-2 py-2 text-center">
            <p className="font-display text-xl font-bold">{d}</p>
            <div className="mx-auto mt-1.5 h-1.5 w-full bg-[var(--surface-2)]">
              <div className="h-full bg-[var(--accent)]" style={{ width: `${(count / maxWin100) * 100}%` }} />
            </div>
            <p className="mono mt-1.5 text-base font-bold">{count}×</p>
            <p className="text-[11px] text-[var(--dim)]">wins</p>
          </div>
        ))}
      </div>
    </section>
  );
}

function AdminLastResultsSection(props: { data: AdminState }) {
  const results = props.data.lastResults;
  return (
    <section aria-label="Last results" className="mt-8">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 className="font-display text-lg font-bold">Last Results</h2>
          <p className="mt-1 text-sm text-[var(--dim)]">
            Keeps exactly the last 100 results, newest first. When result 101 arrives, the oldest is erased one by one — this list never holds more than 100.
          </p>
        </div>
        <span className="mono border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-xs font-bold">
          {results.length} / 100 results
        </span>
      </div>

      {results.length === 0 ? (
        <p className="mt-3 text-sm text-[var(--dim)]">
          No results yet — the first result lands at the next 30-minute draw (09:00 AM – 09:00 PM IST).
        </p>
      ) : (
        <div className="mt-3 overflow-x-auto border border-[var(--border)]">
          <table className="w-full min-w-[720px] text-left text-sm">
            <thead className="bg-[var(--surface)] text-[var(--dim)]">
              <tr>
                <th className="px-3 py-2 font-medium">Game</th>
                <th className="px-3 py-2 font-medium">Draw</th>
                <th className="px-3 py-2 font-medium">Winning digit</th>
                <th className="px-3 py-2 text-right font-medium">Entries</th>
                <th className="px-3 py-2 text-right font-medium">Pool</th>
                <th className="px-3 py-2 text-right font-medium">Winners</th>
                <th className="px-3 py-2 text-right font-medium">Payout</th>
                <th className="px-3 py-2 font-medium">Time</th>
              </tr>
            </thead>
            <tbody>
              {results.map((r) => (
                <tr key={r.id} className="border-t border-[var(--border)]">
                  <td className="px-3 py-2 font-bold">{GAME_NAMES[r.game] ?? r.game}</td>
                  <td className="mono px-3 py-2 font-bold">#{r.id}</td>
                  <td className="px-3 py-2">
                    <span className="font-display inline-flex h-9 w-9 items-center justify-center border border-[var(--win)] bg-[var(--surface)] text-xl font-bold text-[var(--win)]">
                      {r.winningDigit ?? "—"}
                    </span>
                  </td>
                  <td className="mono px-3 py-2 text-right">{r.totalEntries}</td>
                  <td className="mono px-3 py-2 text-right">₹{r.totalPool}</td>
                  <td className="mono px-3 py-2 text-right">{r.winnersCount}</td>
                  <td className="mono px-3 py-2 text-right font-bold">₹{r.payoutTotal}</td>
                  <td className="px-3 py-2 text-xs whitespace-nowrap">
                    {r.settledAt ? `${fmtDateTime(r.settledAt)} · ${fmtTime(r.settledAt)}` : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {results.length >= 100 && (
        <p className="mt-2 text-xs text-[var(--dim)]">
          Showing the newest 100 results. Older results have been erased one by one as new results arrived.
        </p>
      )}
    </section>
  );
}

function Total(props: { label: string; value: string }) {
  return (
    <div className="border border-[var(--border)] bg-[var(--surface)] px-3 py-3">
      <p className="text-xl font-bold">{props.value}</p>
      <p className="text-xs text-[var(--dim)]">{props.label}</p>
    </div>
  );
}

function LastResult(props: { row: HistoryRow }) {
  const r = props.row;
  return (
    <section
      aria-label="Last result"
      className="mt-6 border border-[var(--win)] bg-[var(--surface)] px-4 py-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-[var(--dim)]">
          Last result — round #{r.id}
        </p>
        {r.overridden ? (
          <span className="bg-[var(--accent)] px-2 py-0.5 text-xs font-bold text-[var(--accent-text)]">
            ADMIN SWAP
          </span>
        ) : (
          <span className="bg-[var(--surface-2)] px-2 py-0.5 text-xs font-bold text-[var(--dim)]">
            AUTO RESULT
          </span>
        )}
      </div>
      <p className="mt-2 text-lg">
        Winning digit{" "}
        <span className="font-display text-4xl font-bold text-[var(--win)]">
          {r.finalDigit ?? "—"}
        </span>
        {r.overridden && (
          <span className="ml-3 text-sm text-[var(--dim)]">
            auto result was {r.autoDigit ?? "—"}
          </span>
        )}
      </p>
      <p className="mono mt-1 text-sm text-[var(--dim)]">
        {r.totalEntries} entries · pool ₹{r.totalPool} · paid out ₹
        {r.payoutTotal}
      </p>
    </section>
  );
}

function HistoryItem(props: { row: HistoryRow }) {
  const r = props.row;
  const [open, setOpen] = useState(false);
  return (
    <li className="px-3 py-2">
      <button
        type="button"
        aria-expanded={open}
        aria-label={`Round ${r.id} details`}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full flex-wrap items-center justify-between gap-2 text-left text-sm"
      >
        <span>
          Round #{r.id} — winner{" "}
          <span className="font-display text-lg font-bold">{r.finalDigit ?? "—"}</span>
          {r.overridden && (
            <span className="ml-2 bg-[var(--accent)] px-1.5 py-0.5 text-xs font-bold text-[var(--accent-text)]">
              SWAP (auto {r.autoDigit ?? "—"})
            </span>
          )}
        </span>
        <span className="mono text-xs text-[var(--dim)]">
          {r.totalEntries} entries · pool ₹{r.totalPool} · paid ₹{r.payoutTotal}
          {r.settledAt ? ` · ${fmtTime(r.settledAt)}` : ""}
        </span>
      </button>
      {open && (
        <div className="mono mt-2 grid grid-cols-5 gap-1 text-center text-xs sm:grid-cols-10">
          {r.counts.map((c, d) => (
            <div
              key={d}
              className={`border px-1 py-1.5 ${
                d === r.finalDigit
                  ? "border-[var(--win)] font-bold"
                  : "border-[var(--border)] text-[var(--dim)]"
              }`}
            >
              <span className="block text-sm">{d}</span>
              {c} entries
            </div>
          ))}
        </div>
      )}
    </li>
  );
}

function SwapPanel(props: {
  token: string;
  game: "sangam" | "chetak" | "super";
  gameName: string;
  roundId: number;
  bettingOpen: boolean;
  secondsLeft: number;
  armedDigit: number | null;
}) {
  const queryClient = useQueryClient();
  const [digit, setDigit] = useState(0);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["admin-state"] });

  const swap = useMutation({
    mutationFn: async () =>
      await api.setOverride({ token: props.token, game: props.game, digit }),
    onSuccess: (res) => {
      setDone(
        `Swap armed for ${props.gameName} draw #${res.roundId}: the result will be digit ${res.digit}. Recorded in the swap log below.`,
      );
      setError("");
      invalidate();
    },
    onError: (e) => {
      setError(
        e instanceof Error
          ? e.message
          : "The swap could not be saved. Try again inside the betting window.",
      );
      setDone("");
    },
  });

  const clear = useMutation({
    mutationFn: async () => await api.clearOverride({ token: props.token, game: props.game }),
    onSuccess: (res) => {
      setDone(
        `Swap removed from ${props.gameName} draw #${res.roundId} — the auto result will apply.`,
      );
      setError("");
      invalidate();
    },
    onError: (e) => {
      setError(e instanceof Error ? e.message : "Could not remove the swap.");
      setDone("");
    },
  });

  return (
    <section
      aria-label="Result swap panel"
      className="mt-6 border border-[var(--accent)] bg-[var(--surface)] px-4 py-4"
    >
      <h2 className="font-display text-lg font-bold">Result swap — {props.gameName}</h2>
      <p className="mt-1 text-sm text-[var(--dim)]">
        Swap this game's result to any digit — only inside the betting
        window, up to 2 minutes before the draw
        {props.bettingOpen
          ? ` (${props.secondsLeft}s left)`
          : " (window closed right now)"}
        . If no swap is entered, the auto logic applies: the least-selected
        digit by entry count wins and pays 2× the stake per winning entry.
      </p>
      <p className="mono mt-2 text-sm">
        Draw #{props.roundId} ·{" "}
        {props.armedDigit !== null
          ? `swap armed → digit ${props.armedDigit}`
          : "no swap armed — auto logic will apply"}
      </p>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!props.bettingOpen) {
            setError(
              "Betting window is closed — swaps are only allowed inside the betting window, up to 2 minutes before the draw. Wait for the next draw.",
            );
            setDone("");
            return;
          }
          swap.mutate();
        }}
      >
        <p className="mt-3 text-sm text-[var(--dim)]">Swap result to digit</p>
        <div className="mt-1 grid grid-cols-5 gap-1 sm:grid-cols-10">
          {Array.from({ length: 10 }, (_, d) => (
            <button
              key={d}
              type="button"
              aria-label={`Swap result to digit ${d}`}
              aria-pressed={digit === d}
              onClick={() => setDigit(d)}
              className={`font-display border py-2 text-xl font-bold ${
                digit === d
                  ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--accent-text)]"
                  : "border-[var(--border)]"
              }`}
            >
              {d}
            </button>
          ))}
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="submit"
            disabled={swap.isPending || !props.bettingOpen}
            className="flex-1 bg-[var(--accent)] px-3 py-2 font-bold text-[var(--accent-text)] disabled:opacity-50"
          >
            {swap.isPending
              ? "Arming swap…"
              : `Arm swap → digit ${digit} for round #${props.roundId}`}
          </button>
          {props.armedDigit !== null && (
            <button
              type="button"
              disabled={clear.isPending || !props.bettingOpen}
              onClick={() => clear.mutate()}
              className="border border-[var(--border)] px-3 py-2 font-bold disabled:opacity-50"
            >
              {clear.isPending ? "Removing…" : "Remove swap"}
            </button>
          )}
        </div>
        {!props.bettingOpen && (
          <p className="mt-2 text-xs text-[var(--dim)]">
            The panel unlocks again when the next round's betting window
            opens.
          </p>
        )}
      </form>
      {done && (
        <p role="status" className="mt-3 text-sm text-[var(--win)]">
          {done}
        </p>
      )}
      {error && (
        <p role="alert" className="mt-3 text-sm text-[var(--danger)]">
          {error}
        </p>
      )}
    </section>
  );
}

// Full-day result chart (admin): Draw Time × the three games, latest
// highlighted. Groups the last-100 results by their 30-minute IST draw
// slot (settledAt falls just after the draw time).
function AdminChartModal(props: {
  results: AdminState["lastResults"];
  onClose: () => void;
}) {
  const games: ("sangam" | "chetak" | "super")[] = ["sangam", "chetak", "super"];
  const slotKey = (ms: number) => {
    const parts = new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "numeric",
      minute: "numeric",
      hour12: false,
    }).formatToParts(new Date(ms));
    const get = (t: string) => Number(parts.find((x) => x.type === t)?.value ?? 0);
    const mins = (get("hour") % 24) * 60 + get("minute");
    const slot = Math.floor(mins / 30) * 30;
    return `${get("year")}-${get("month")}-${get("day")} ${slot}`;
  };
  const slotLabel = (key: string) => {
    const slot = Number(key.split(" ")[1]);
    const h = Math.floor(slot / 60);
    const m = slot % 60;
    const ap = h >= 12 ? "PM" : "AM";
    const hh = h % 12 === 0 ? 12 : h % 12;
    return `${hh}:${String(m).padStart(2, "0")} ${ap}`;
  };
  const bySlot = new Map<string, AdminState["lastResults"]>();
  for (const r of props.results) {
    if (!r.settledAt) continue;
    const k = slotKey(r.settledAt);
    const list = bySlot.get(k) ?? [];
    list.push(r);
    bySlot.set(k, list);
  }
  const rows = [...bySlot.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1));
  return (
    <div className="modal-veil open" role="dialog" aria-modal="true" aria-label="Result chart">
      <div className="modal">
        <header>
          <span>RESULT CHART — TODAY</span>
          <button type="button" aria-label="Close" onClick={props.onClose}>
            &times;
          </button>
        </header>
        <div className="mbody">
          {rows.length === 0 ? (
            <p style={{ margin: 0 }}>
              No draws declared yet today — first draw is <b>9:00 AM</b>{" "}
              (betting opens 8:33 AM). The chart fills in as each of
              today&apos;s 25 draws declares.
            </p>
          ) : (
            <>
              <table className="chart-table">
                <thead>
                  <tr>
                    <th>Draw Time</th>
                    <th>7 SANGAM</th>
                    <th>7 CHETAK</th>
                    <th>7 SUPER</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(([key, rs], i) => (
                    <tr key={key} className={i === 0 ? "latest" : undefined}>
                      <td>{slotLabel(key)}</td>
                      {games.map((g) => (
                        <td key={g}>
                          {rs.find((r) => r.game === g)?.winningDigit ?? "—"}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
              <p style={{ margin: "10px 0 0", fontSize: 13, color: "#64748b" }}>
                Today&apos;s draws only — 30-minute slots, 9:00 AM to 9:00 PM
                (25 draws). Latest declared draw is highlighted.
              </p>
            </>
          )}
          <button type="button" onClick={props.onClose} className="btn-modal">
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
