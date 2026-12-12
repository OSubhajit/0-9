// Ending World admin panel.
//
// This component is lazy-loaded by App.tsx only after the hidden entry
// succeeds: admin-number OTP, Player/Admin choice, then the server-side
// console-password check. It has no public route, no stored admin token,
// and no demo data. Every value and control below calls the same shared
// backend/database as the player site.
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { adminPollMs } from "./polling";
import { EndingWorldBanner } from "./endingworld";
import { QrPanel, QrScanner } from "./qr";
import {
  ClaimOperationGuard,
  claimActionLabel,
  claimActionRequiresReason,
  claimConfirmationText,
  permittedClaimActions,
  reconcileClaimStatus,
  validateClaimAction,
  type ClaimAction,
} from "./claim-actions";

type AdminState = ApiResponse<typeof api, "getAdminState">;
type UserDetail = ApiResponse<typeof api, "getUserDetail">;
type Game = AdminState["games"][number];
type GameId = Game["game"];
type UserRow = AdminState["users"][number];
type ClaimRow = AdminState["withdrawals"][number];
type AmountType = "deposit" | "winning";
type Audience = "all" | "logged_in" | "winning";
type Page =
  | "dashboard"
  | "payouts"
  | "claims"
  | "treasury"
  | "draw-swap"
  | "users"
  | "wallet-qr"
  | "broadcast"
  | "stats"
  | "result-chart"
  | "profile"
  | "about";

const PAGES: { id: Page; label: string }[] = [
  { id: "dashboard", label: "Dashboard" },
  { id: "payouts", label: "Payouts" },
  { id: "claims", label: "Claims" },
  { id: "treasury", label: "Treasury" },
  { id: "draw-swap", label: "Draw & Swap" },
  { id: "users", label: "Users" },
  { id: "wallet-qr", label: "Wallet & QR" },
  { id: "broadcast", label: "Broadcast" },
  { id: "stats", label: "Stats" },
  { id: "result-chart", label: "Result Chart" },
  { id: "profile", label: "Profile" },
  { id: "about", label: "About" },
];

const GAME_NAMES: Record<GameId, string> = {
  sangam: "7 SANGAM",
  chetak: "7 CHETAK",
  super: "7 SUPER",
};

function money(value: number): string {
  return `₹${value.toLocaleString("en-IN")}`;
}

function fmtTime(ms: number | null | undefined): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function fmtDateTime(ms: number | null | undefined): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function fmtDrawTime(ms: number | null | undefined): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function amountLabel(type: AmountType): string {
  return type === "deposit" ? "Deposit Amount" : "Winning Amount";
}

function audienceLabel(audience: Audience): string {
  if (audience === "logged_in") return "Logged-in players";
  if (audience === "winning") return "Players with Winning Amount";
  return "All players";
}

function phaseLabel(data: AdminState): string {
  if (data.phase === "betting") return "Betting open";
  if (data.phase === "locked") return "Betting locked";
  if (data.phase === "result") return "Result showing";
  return "Draws closed";
}

function useServerClock(data: AdminState | undefined) {
  const [now, setNow] = useState(() => Date.now());
  const [offset, setOffset] = useState(0);
  useEffect(() => {
    if (data) setOffset(data.serverNow - Date.now());
  }, [data?.serverNow]);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, []);
  return now + offset;
}

function countdown(data: AdminState, serverNow: number): string {
  const round = data.games[0]?.round;
  const target =
    data.phase === "betting" || data.phase === "locked"
      ? data.drawAt
      : data.phase === "result"
        ? round?.resultEndsAt
        : data.nextDrawAt;
  if (!target) return "—";
  const remaining = Math.max(0, target - serverNow);
  const totalSeconds = Math.ceil(remaining / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
    : `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function lastResultFor(data: AdminState, game: GameId): number | null {
  return data.lastResults.find((r) => r.game === game)?.winningDigit ?? null;
}

function payoutForDigit(game: Game, digit: number | null): number {
  if (!game.round || digit === null) return 0;
  return (game.round.stakes[digit] ?? 0) * 2;
}

function payoutRange(game: Game): { lowest: number; highest: number } {
  if (!game.round) return { lowest: 0, highest: 0 };
  const payouts = game.round.counts
    .map((count, digit) => (count > 0 ? payoutForDigit(game, digit) : null))
    .filter((value): value is number => value !== null);
  if (payouts.length === 0) return { lowest: 0, highest: 0 };
  return { lowest: Math.min(...payouts), highest: Math.max(...payouts) };
}

export function AdminApp(props: { token: string; onExit: () => void }) {
  const { token, onExit } = props;
  const [page, setPage] = useState<Page>("dashboard");
  const [selectedUserId, setSelectedUserId] = useState<number | null>(null);
  const [userSearch, setUserSearch] = useState("");
  const [userPage, setUserPage] = useState(1);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);

  const state = useQuery({
    queryKey: ["admin-state", token, userSearch, userPage],
    queryFn: ({ signal }) => api.getAdminState(
      { token, userSearch, userPage, userPageSize: 100 }, { signal, retries: 2 },
    ),
    placeholderData: (previous) => previous,
    enabled: token.length > 0,
    refetchInterval: (query) => adminPollMs({
      failureCount: query.state.fetchFailureCount,
      visible: typeof document === "undefined" || document.visibilityState === "visible",
    }),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    retry: false,
  });
  const serverNow = useServerClock(state.data);

  useEffect(() => {
    if (state.isError) onExit();
  }, [state.isError, onExit]);

  const openProfile = (userId: number) => {
    setSelectedUserId(userId);
    setPage("profile");
  };

  return (
    <div className="admin-panel">
      <div className="admin-top">
        <p>Ending World · Admin Panel</p>
        <button
          type="button"
          className="btn-login gold"
          onClick={() => {
            void api.adminLogout({ token }).catch(() => undefined);
            onExit();
          }}
        >
          Log out
        </button>
      </div>

      <main className="admin-board" aria-label="Ending World admin panel">
        <EndingWorldBanner
          nextDraw={state.data ? fmtDrawTime(state.data.drawAt ?? state.data.nextDrawAt) : "—"}
          todayDate={new Date(serverNow).toLocaleDateString("en-IN", {
            timeZone: "Asia/Kolkata",
            day: "2-digit",
            month: "short",
            year: "numeric",
          })}
          nowTime={fmtTime(serverNow)}
          timeToDraw={state.data ? countdown(state.data, serverNow) : "—"}
          drawsOpen={state.data?.drawsOpen ?? false}
          compact={page !== "dashboard"}
        />
        <div className="admin-head">
          <span>ADMIN PANEL</span>
          <span className="sub">
            {state.data
              ? `${phaseLabel(state.data)} · ${state.data.drawId ?? `Next draw ${fmtDateTime(state.data.nextDrawAt)}`}`
              : "Connecting to the shared game backend…"}
          </span>
        </div>

        <nav className="admin-nav" aria-label="Admin pages">
          {PAGES.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={page === item.id}
              onClick={() => setPage(item.id)}
            >
              {item.label}
            </button>
          ))}
        </nav>

        {notice && (
          <div className={`notice${notice.error ? " error" : ""}`} role={notice.error ? "alert" : "status"}>
            <span>{notice.text}</span>
            <button type="button" aria-label="Dismiss message" onClick={() => setNotice(null)}>
              ×
            </button>
          </div>
        )}

        {state.isPending ? (
          <section className="admin-page" aria-label="Loading admin panel">
            <h1>Dashboard</h1>
            <p className="lead">Connecting to the shared game backend…</p>
          </section>
        ) : state.isError || !state.data ? (
          <section className="admin-page" aria-label="Admin panel unavailable">
            <h1>Dashboard</h1>
            <p className="lead">The admin session could not be loaded. Sign in again to continue.</p>
          </section>
        ) : (
          <AdminPage
            page={page}
            token={token}
            data={state.data}
            serverNow={serverNow}
            selectedUserId={selectedUserId}
            userSearch={userSearch}
            onUserSearch={(value) => { setUserSearch(value); setUserPage(1); }}
            userPage={userPage}
            onUserPage={setUserPage}
            onSelectUser={setSelectedUserId}
            onOpenProfile={openProfile}
            onNotice={setNotice}
          />
        )}
      </main>
    </div>
  );
}

function AdminPage(props: {
  page: Page;
  token: string;
  data: AdminState;
  serverNow: number;
  selectedUserId: number | null;
  userSearch: string;
  onUserSearch: (value: string) => void;
  userPage: number;
  onUserPage: (page: number) => void;
  onSelectUser: (userId: number | null) => void;
  onOpenProfile: (userId: number) => void;
  onNotice: (notice: { text: string; error?: boolean } | null) => void;
}) {
  switch (props.page) {
    case "dashboard":
      return <DashboardPage data={props.data} serverNow={props.serverNow} />;
    case "payouts":
      return <PayoutsPage data={props.data} />;
    case "claims":
      return <ClaimsPage token={props.token} data={props.data} onNotice={props.onNotice} />;
    case "treasury":
      return <TreasuryPage token={props.token} onNotice={props.onNotice} />;
    case "draw-swap":
      return <DrawSwapPage token={props.token} data={props.data} onNotice={props.onNotice} />;
    case "users":
      return (
        <UsersPage
          token={props.token}
          data={props.data}
          search={props.userSearch}
          onSearch={props.onUserSearch}
          page={props.userPage}
          onPage={props.onUserPage}
          onOpenProfile={props.onOpenProfile}
          onNotice={props.onNotice}
        />
      );
    case "wallet-qr":
      return <WalletQrPage token={props.token} data={props.data} />;
    case "broadcast":
      return <BroadcastPage token={props.token} data={props.data} onNotice={props.onNotice} />;
    case "stats":
      return <StatsPage data={props.data} />;
    case "result-chart":
      return <ResultChartPage data={props.data} />;
    case "profile":
      return (
        <ProfilePage
          token={props.token}
          data={props.data}
          selectedUserId={props.selectedUserId}
          onSelectUser={props.onSelectUser}
          onNotice={props.onNotice}
        />
      );
    case "about":
      return <AboutPage />;
  }
}

function GameBoard(props: { data: AdminState; game: Game }) {
  const { data, game } = props;
  const round = game.round;
  const projected = round?.projectedAutoDigit ?? null;
  const swapped = round?.overrideDigit ?? null;
  return (
    <section className="card" aria-label={`${game.name} current draw`}>
      <div className="game-title">
        <span className={`game-pill ${game.game}`}>{game.name} — {game.sub}</span>
        <b>
          {swapped !== null
            ? `SWAP → ${swapped}`
            : projected !== null
              ? `Projected auto → ${projected}`
              : "Projected auto → —"}
        </b>
      </div>
      {!round ? (
        <div className="empty">No current round for this game. Draws run 9:00 AM–9:00 PM IST.</div>
      ) : (
        <>
          <div className="digits" aria-label={`${game.name} digit entries`}>
            {round.counts.map((count, digit) => (
              <div
                key={digit}
                className={`digit${swapped === digit ? " swapped" : projected === digit ? " projected" : ""}`}
              >
                <div className="d">{digit}</div>
                <div className="c">{count} entries</div>
                <div className="c">{money(round.stakes[digit] ?? 0)}</div>
              </div>
            ))}
          </div>
          <div style={{ marginTop: 12 }}>
            <div className="kv"><span>Quantity</span><b>{round.totalEntries}</b></div>
            <div className="kv"><span>Amount</span><b>{money(round.totalPool)}</b></div>
            <div className="kv"><span>Player entries</span><b>{round.playerCounts.reduce((a, b) => a + b, 0)}</b></div>
            <div className="kv"><span>Crowd entries</span><b>{round.crowdCounts.reduce((a, b) => a + b, 0)}</b></div>
            <div className="kv"><span>Last result</span><b>{lastResultFor(data, game.game) ?? "—"}</b></div>
          </div>
        </>
      )}
    </section>
  );
}

function DashboardPage(props: { data: AdminState; serverNow: number }) {
  const { data } = props;
  const currentEntries = data.games.reduce((sum, g) => sum + (g.round?.totalEntries ?? 0), 0);
  const currentPool = data.games.reduce((sum, g) => sum + (g.round?.totalPool ?? 0), 0);
  return (
    <section className="admin-page" aria-label="Dashboard page">
      <h1>Dashboard</h1>
      <p className="lead">
        Current draw shared with the player site. Ticket ₹11 · Win 2× ·{" "}
        {phaseLabel(data)} · countdown {countdown(data, props.serverNow)}.
      </p>
      <div className="grid four">
        <div className="card navy"><div className="label">Current draw pool</div><div className="stat">{money(currentPool)}</div><div>{currentEntries} entries</div></div>
        <div className="card"><div className="label">Game money held</div><div className="stat">{money(data.totals.walletTotal)}</div><div className="muted">Deposit {money(data.totals.depositHeld)} · Winning {money(data.totals.winningHeld)}</div></div>
        <div className="card"><div className="label">Registered players</div><div className="stat">{data.totals.userCount}</div><div className="muted">{data.presence.online} online now</div></div>
        <div className="card"><div className="label">Next draw</div><div className="stat">{fmtDrawTime(data.drawAt ?? data.nextDrawAt)}</div><div className="muted">{data.drawId ?? fmtDateTime(data.nextDrawAt)}</div></div>
      </div>
      <div className="grid" style={{ marginTop: 14 }}>
        {data.games.map((game) => <GameBoard key={game.game} data={data} game={game} />)}
      </div>
    </section>
  );
}

function PayoutsPage(props: { data: AdminState }) {
  const { data } = props;
  return (
    <section className="admin-page" aria-label="Payouts page">
      <h1>Payouts</h1>
      <p className="lead">Current-draw payout exposure from the same entries players see. Winning entries pay 2× stake.</p>
      <div className="grid three">
        {data.games.map((game) => {
          const range = payoutRange(game);
          const effectiveDigit = game.round?.overrideDigit ?? game.round?.projectedAutoDigit ?? null;
          const effectivePayout = payoutForDigit(game, effectiveDigit);
          const pool = game.round?.totalPool ?? 0;
          return (
            <section key={game.game} className="card" aria-label={`${game.name} payout overview`}>
              <div className="game-title"><span className={`game-pill ${game.game}`}>{game.name}</span><b>{effectiveDigit === null ? "No result yet" : `Digit ${effectiveDigit}`}</b></div>
              <div className="kv"><span>Pool</span><b>{money(pool)}</b></div>
              <div className="kv"><span>Payout if projected/swap wins</span><b>{money(effectivePayout)}</b></div>
              <div className="kv"><span>Lowest payout</span><b>{money(range.lowest)}</b></div>
              <div className="kv"><span>Highest payout</span><b>{money(range.highest)}</b></div>
              <div className="kv"><span>House keeps</span><b>{money(pool - effectivePayout)}</b></div>
            </section>
          );
        })}
      </div>
      <section className="card" style={{ marginTop: 14 }} aria-label="Payout totals">
        <h2>Totals</h2>
        <div className="kv"><span>Today pool</span><b>{money(data.totals.todayPool)}</b></div>
        <div className="kv"><span>Today payout</span><b>{money(data.totals.todayPayout)}</b></div>
        <div className="kv"><span>Today house</span><b>{money(data.totals.todayHouse)}</b></div>
        <div className="kv"><span>All-time pool</span><b>{money(data.totals.totalPoolAllTime)}</b></div>
        <div className="kv"><span>All-time payout</span><b>{money(data.totals.totalPayoutAllTime)}</b></div>
        <div className="kv"><span>Pending claims</span><b>{data.totals.pendingWithdrawals} · {money(data.totals.pendingWithdrawalAmount)}</b></div>
      </section>
    </section>
  );
}


function TreasuryPage(props: {
  token: string;
  onNotice: (notice: { text: string; error?: boolean } | null) => void;
}) {
  const queryClient = useQueryClient();
  const [payload, setPayload] = useState("");
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof api.adminScanReceipt>> | null>(null);
  const [busy, setBusy] = useState(false);
  const [redistUser, setRedistUser] = useState("");
  const [redistAmount, setRedistAmount] = useState("");
  const treasury = useQuery({
    queryKey: ["admin-treasury", props.token],
    queryFn: () => api.getAdminTreasury({ token: props.token }, { retries: 2 }),
    refetchInterval: (query) => adminPollMs({ failureCount: query.state.fetchFailureCount, visible: document.visibilityState === "visible" }),
  });
  async function scan(code: string) {
    setPayload(code); setBusy(true); setPreview(null);
    try {
      setPreview(await api.adminScanReceipt({ token: props.token, qrPayload: code }));
    } catch (e) {
      props.onNotice({ text: e instanceof Error ? e.message : "Receipt scan failed.", error: true });
    } finally { setBusy(false); }
  }
  async function collect() {
    if (!preview?.collectable) return;
    setBusy(true);
    try {
      const r = await api.adminCollectReceipt(
        { token: props.token, qrPayload: payload }, { idempotent: true });
      props.onNotice({ text: `Collected ${r.amount} virtual currency. Treasury balance ${r.treasuryBalance}.` });
      setPreview(null); setPayload("");
      await queryClient.invalidateQueries({ queryKey: ["admin-treasury"] });
      await queryClient.invalidateQueries({ queryKey: ["admin-state"] });
    } catch (e) {
      props.onNotice({ text: e instanceof Error ? e.message : "Collection failed.", error: true });
    } finally { setBusy(false); }
  }
  async function redistribute() {
    const userId = Number(redistUser); const amount = Number(redistAmount);
    if (!Number.isInteger(userId) || userId < 1 || !Number.isInteger(amount) || amount < 1) {
      props.onNotice({ text: "Enter a player ID and whole-number amount.", error: true }); return;
    }
    setBusy(true);
    try {
      const r = await api.adminRedistributeTreasury(
        { token: props.token, userId, amount }, { idempotent: true });
      props.onNotice({ text: `Redistributed ${r.amount} virtual currency. Treasury balance ${r.treasuryBalance}.` });
      setRedistAmount("");
      await queryClient.invalidateQueries({ queryKey: ["admin-treasury"] });
      await queryClient.invalidateQueries({ queryKey: ["admin-state"] });
    } catch (e) {
      props.onNotice({ text: e instanceof Error ? e.message : "Redistribution failed.", error: true });
    } finally { setBusy(false); }
  }
  const t = treasury.data;
  return (
    <section className="admin-page" aria-label="Admin treasury page">
      <h1>Admin Treasury</h1>
      <p>Virtual game currency collected from player withdrawal receipts. Not cash or bank money.</p>
      <section className="card" style={{ marginTop: 14 }}>
        <h2>Balance</h2>
        <div className="kv"><span>Available</span><b>{t?.balance ?? "…"}</b></div>
        <div className="kv"><span>Total collected</span><b>{t?.totalCollected ?? "…"}</b></div>
        <div className="kv"><span>Total redistributed</span><b>{t?.totalRedistributed ?? "…"}</b></div>
      </section>
      <section className="card" style={{ marginTop: 14 }}>
        <h2>Collect withdrawal receipt</h2>
        <QrScanner onCode={(code) => void scan(code)} />
        <input aria-label="Receipt QR payload" placeholder="Or paste receipt QR text"
          value={payload} onChange={(e) => setPayload(e.target.value)} />
        <button disabled={busy || !payload} onClick={() => void scan(payload)}>Check receipt</button>
        {preview && (
          <div>
            <div className="kv"><span>Receipt ID</span><b>{preview.receiptId}</b></div>
            <div className="kv"><span>Player</span><b>{preview.playerName}</b></div>
            <div className="kv"><span>Amount</span><b>{preview.amount} virtual currency</b></div>
            <div className="kv"><span>Requested</span><b>{new Date(preview.createdAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}</b></div>
            <div className="kv"><span>Status</span><b>{preview.statusLabel}</b></div>
            <button disabled={busy || !preview.collectable} onClick={() => void collect()}>
              Confirm collection into treasury
            </button>
          </div>
        )}
      </section>
      <section className="card" style={{ marginTop: 14 }}>
        <h2>Redistribute to player</h2>
        <input aria-label="Player ID" placeholder="Player ID" value={redistUser}
          onChange={(e) => setRedistUser(e.target.value)} />
        <input aria-label="Amount" placeholder="Amount" value={redistAmount}
          onChange={(e) => setRedistAmount(e.target.value)} />
        <button disabled={busy} onClick={() => void redistribute()}>Redistribute</button>
      </section>
      <section className="card" style={{ marginTop: 14 }}>
        <h2>History</h2>
        {(t?.txns ?? []).map((x) => (
          <div className="kv" key={x.id}>
            <span>{x.kind} · {x.receiptId || x.ref} · {x.actorId}</span>
            <b>{x.amount} → {x.balanceAfter}</b>
          </div>
        ))}
      </section>
    </section>
  );
}

function ClaimsPage(props: {
  token: string;
  data: AdminState;
  onNotice: (notice: { text: string; error?: boolean } | null) => void;
}) {
  const queryClient = useQueryClient();
  const guard = useRef(new ClaimOperationGuard());
  const [statusFilter, setStatusFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<{ claim: ClaimRow; action: ClaimAction } | null>(null);
  const [reason, setReason] = useState("");
  const [localError, setLocalError] = useState("");
  const [optimistic, setOptimistic] = useState<Record<number, string>>({});
  const [pendingId, setPendingId] = useState<number | null>(null);
  const [retry, setRetry] = useState<{ claim: ClaimRow; action: ClaimAction; reason: string } | null>(null);

  const claims = useMemo(() => {
    const q = search.trim().toLowerCase();
    return props.data.withdrawals.filter((claim) => {
      const status = reconcileClaimStatus(claim.status, optimistic[claim.id]);
      if (statusFilter !== "all" && status !== statusFilter) return false;
      if (!q) return true;
      return [claim.id, claim.ref, claim.name, claim.phone, claim.upiId, status]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
  }, [props.data.withdrawals, search, statusFilter, optimistic]);

  const counts = useMemo(() => {
    const result: Record<string, number> = {};
    for (const claim of props.data.withdrawals) {
      const status = reconcileClaimStatus(claim.status, optimistic[claim.id]);
      result[status] = (result[status] ?? 0) + 1;
    }
    return result;
  }, [props.data.withdrawals, optimistic]);

  async function submit(claim: ClaimRow, action: ClaimAction, actionReason: string) {
    const validation = validateClaimAction(action, actionReason);
    if (validation) {
      setLocalError(validation);
      return;
    }
    const { operation, duplicate } = guard.current.begin(
      claim.id,
      action,
      actionReason,
    );
    if (duplicate) return;
    setPendingId(claim.id);
    setLocalError("");
    try {
      const result = await api.adminClaimAction({
        token: props.token,
        withdrawalId: operation.withdrawalId,
        action: operation.action,
        reason: operation.reason,
        idempotencyKey: operation.idempotencyKey,
      });
      guard.current.succeed();
      setRetry(null);
      setSelected(null);
      setReason("");
      setOptimistic((current) => ({ ...current, [claim.id]: result.status }));
      props.onNotice({
        text: `Claim #${result.withdrawalId} is now ${result.status}.`,
      });
      await queryClient.invalidateQueries({ queryKey: ["admin-state"] });
    } catch (error) {
      guard.current.fail();
      const message = error instanceof Error ? error.message : "Claim action could not be completed.";
      setLocalError(`${message} You can retry safely; the same idempotency key will be reused.`);
      setRetry({ claim, action, reason: actionReason });
      props.onNotice({ text: message, error: true });
      await queryClient.invalidateQueries({ queryKey: ["admin-state"] });
    } finally {
      setPendingId(null);
    }
  }

  return (
    <section className="admin-page" aria-label="Claims management page">
      <h1>Claims</h1>
      <p className="lead">
        Manage Winning Amount claims through the backend lifecycle. Wallet debits,
        refunds, ledger verification, locking, and idempotency are enforced by the
        backend; this page never changes a wallet directly.
      </p>
      <div className="grid four">
        <div className="card"><div className="label">Processing</div><div className="stat">{counts.processing ?? 0}</div></div>
        <div className="card"><div className="label">Approved</div><div className="stat">{counts.approved ?? 0}</div></div>
        <div className="card"><div className="label">Paid</div><div className="stat">{counts.paid ?? 0}</div></div>
        <div className="card"><div className="label">Pending amount</div><div className="stat">{money(props.data.totals.pendingWithdrawalAmount)}</div></div>
      </div>

      <section className="card" style={{ marginTop: 14 }} aria-label="Claim filters">
        <div className="grid two">
          <div>
            <label htmlFor="claim-search">Search player, claim ID, ref, or UPI</label>
            <input id="claim-search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search claims" />
          </div>
          <div>
            <label htmlFor="claim-status-filter">Status</label>
            <select id="claim-status-filter" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
              <option value="all">All statuses</option>
              <option value="processing">Processing</option>
              <option value="approved">Approved</option>
              <option value="paid">Paid</option>
              <option value="rejected">Rejected</option>
              <option value="cancelled">Cancelled</option>
              <option value="failed">Failed</option>
            </select>
          </div>
        </div>
        <div className="actions">
          <button type="button" className="btn secondary" onClick={() => void queryClient.invalidateQueries({ queryKey: ["admin-state"] })}>
            Refresh claims
          </button>
        </div>
      </section>

      {localError && (
        <div className="notice error" role="alert" style={{ margin: "14px 0" }}>
          <span>{localError}</span>
          {retry && (
            <button
              type="button"
              disabled={pendingId !== null}
              onClick={() => void submit(retry.claim, retry.action, retry.reason)}
            >
              Retry safely
            </button>
          )}
        </div>
      )}

      {selected && (
        <section className="card claim-confirm" style={{ marginTop: 14 }} aria-label="Confirm claim action">
          <h2>Confirm {claimActionLabel(selected.action).toLowerCase()}</h2>
          <p>{claimConfirmationText(selected.action, selected.claim)}</p>
          <div className="kv"><span>Player</span><b>{selected.claim.name || selected.claim.phone || `#${selected.claim.userId}`}</b></div>
          <div className="kv"><span>UPI</span><b>{selected.claim.upiId}</b></div>
          <div className="kv"><span>Current status</span><b>{reconcileClaimStatus(selected.claim.status, optimistic[selected.claim.id])}</b></div>
          <label htmlFor="claim-action-reason">
            Reason{claimActionRequiresReason(selected.action) ? " (required)" : " (optional)"}
          </label>
          <textarea
            id="claim-action-reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            maxLength={200}
            rows={3}
            placeholder={claimActionRequiresReason(selected.action) ? "Why is this claim being rejected/cancelled?" : "Optional admin note"}
          />
          <div className="actions">
            <button
              type="button"
              className={`btn${selected.action === "reject" || selected.action === "cancel" ? " danger" : ""}`}
              disabled={pendingId !== null}
              onClick={() => void submit(selected.claim, selected.action, reason)}
            >
              {pendingId === selected.claim.id ? "Working…" : `Confirm ${claimActionLabel(selected.action).toLowerCase()}`}
            </button>
            <button
              type="button"
              className="btn secondary"
              disabled={pendingId !== null}
              onClick={() => { setSelected(null); setReason(""); setLocalError(""); }}
            >
              Back
            </button>
          </div>
        </section>
      )}

      <section className="card" style={{ marginTop: 14 }} aria-label="Claims list">
        <h2>Claim requests</h2>
        {claims.length === 0 ? (
          <div className="empty">No claims match this view.</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Claim</th><th>Player</th><th>Amount / UPI</th><th>Status</th>
                  <th>Created</th><th>Ledger</th><th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {claims.map((claim) => {
                  const status = reconcileClaimStatus(claim.status, optimistic[claim.id]);
                  const actions = permittedClaimActions(status);
                  return (
                    <tr key={claim.id}>
                      <td>
                        <b>#{claim.id}</b>
                        <div className="muted small">{claim.ref}</div>
                        {claim.events.length > 0 && (
                          <details className="claim-history">
                            <summary>History ({claim.events.length})</summary>
                            {claim.events.map((event) => (
                              <div key={event.id} className="small">
                                <b>{event.action}</b> {event.fromStatus || "new"} → {event.toStatus}
                                <div className="muted">
                                  {event.actorType}{event.actorId ? ` · ${event.actorId}` : ""} · {fmtDateTime(event.createdAt)}
                                  {event.reason ? ` · ${event.reason}` : ""}
                                </div>
                              </div>
                            ))}
                          </details>
                        )}
                      </td>
                      <td>
                        <b>{claim.name || "Player"}</b>
                        <div className="muted small">{claim.phone || `#${claim.userId}`}</div>
                      </td>
                      <td>
                        <b>{money(claim.amount)}</b>
                        <div className="muted small">{claim.upiId}</div>
                      </td>
                      <td><span className={`status claim-${status}`}>{status}</span></td>
                      <td>
                        {fmtDateTime(claim.createdAt)}
                        {claim.paidAt && <div className="muted small">Paid {fmtDateTime(claim.paidAt)}</div>}
                      </td>
                      <td className="small">
                        Debit {claim.walletTxnId ? `#${claim.walletTxnId}` : "not linked"}
                        {claim.refundWalletTxnId && <div>Refund #{claim.refundWalletTxnId}</div>}
                      </td>
                      <td>
                        {actions.length === 0 ? (
                          <span className="muted small">No actions</span>
                        ) : (
                          <div className="claim-actions">
                            {actions.map((action) => (
                              <button
                                key={action}
                                type="button"
                                className={`btn btn-sm${action === "reject" || action === "cancel" ? " danger" : action === "pay" ? " gold" : " secondary"}`}
                                disabled={pendingId !== null}
                                onClick={() => {
                                  setSelected({ claim, action });
                                  setReason("");
                                  setLocalError("");
                                }}
                              >
                                {claimActionLabel(action)}
                              </button>
                            ))}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </section>
  );
}

function DrawSwapPage(props: {
  token: string;
  data: AdminState;
  onNotice: (notice: { text: string; error?: boolean } | null) => void;
}) {
  const queryClient = useQueryClient();
  const [game, setGame] = useState<GameId>("sangam");
  const [digit, setDigit] = useState(0);
  const selected = props.data.games.find((g) => g.game === game) ?? props.data.games[0];
  const bettingOpen = props.data.phase === "betting" && Boolean(selected?.round);

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["admin-state"] });
  const arm = useMutation({
    mutationFn: () => api.setOverride({ token: props.token, game, digit }, { idempotent: true }),
    onSuccess: (res) => {
      props.onNotice({ text: `Swap armed: ${GAME_NAMES[res.game]} → digit ${res.digit}. Players will see only the plain result.` });
      void invalidate();
    },
    onError: (error) => props.onNotice({ text: error instanceof Error ? error.message : "Swap could not be armed.", error: true }),
  });
  const clear = useMutation({
    mutationFn: () => api.clearOverride({ token: props.token, game }, { idempotent: true }),
    onSuccess: (res) => {
      props.onNotice({ text: `Swap cleared for ${GAME_NAMES[res.game]}. Auto result will apply.` });
      void invalidate();
    },
    onError: (error) => props.onNotice({ text: error instanceof Error ? error.message : "Swap could not be cleared.", error: true }),
  });

  return (
    <section className="admin-page" aria-label="Draw and swap page">
      <h1>Draw &amp; Swap</h1>
      <p className="lead">
        Next draw {fmtDrawTime(props.data.drawAt ?? props.data.nextDrawAt)} · {phaseLabel(props.data)}.
        Swap controls work only inside the betting window, before the 2-minute lock.
      </p>
      <div className="grid two">
        <section className="card" aria-label="Result swap controls">
          <h2>Result swap</h2>
          <label htmlFor="swap-game">Game</label>
          <select id="swap-game" value={game} onChange={(e) => setGame(e.target.value as GameId)}>
            {props.data.games.map((g) => <option key={g.game} value={g.game}>{g.name} — {g.sub}</option>)}
          </select>
          <label>Swap digit</label>
          <div className="digits" role="group" aria-label="Swap digit">
            {Array.from({ length: 10 }, (_, d) => (
              <button
                key={d}
                type="button"
                aria-pressed={digit === d}
                onClick={() => setDigit(d)}
                className="btn secondary"
                style={digit === d ? { background: "#ffcf00", borderColor: "#92400e" } : undefined}
              >
                {d}
              </button>
            ))}
          </div>
          <div className="kv" style={{ marginTop: 12 }}>
            <span>Projected auto</span><b>{selected?.round?.projectedAutoDigit ?? "—"}</b>
          </div>
          <div className="kv">
            <span>Armed swap</span><b>{selected?.round?.overrideDigit ?? "None"}</b>
          </div>
          <div className="actions">
            <button type="button" className="btn" disabled={!bettingOpen || arm.isPending} onClick={() => arm.mutate()}>
              {arm.isPending ? "Arming…" : `Arm swap — ${selected?.name ?? ""} → ${digit}`}
            </button>
            <button
              type="button"
              className="btn danger"
              disabled={!bettingOpen || selected?.round?.overrideDigit === null || clear.isPending}
              onClick={() => clear.mutate()}
            >
              {clear.isPending ? "Clearing…" : "Clear swap"}
            </button>
          </div>
          {!bettingOpen && <p className="muted small">Swap window is closed right now.</p>}
        </section>

        <section className="card" aria-label="Swap log">
          <h2>Swap log</h2>
          {props.data.overrideLog.length === 0 ? (
            <div className="empty">No swaps recorded yet.</div>
          ) : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Game</th><th>Round</th><th>Digit</th><th>Status</th><th>Time</th></tr></thead>
                <tbody>
                  {props.data.overrideLog.map((row) => {
                    const current = props.data.games.find((g) => g.game === row.game)?.round;
                    const status = current?.id === row.roundId && current.overrideDigit === row.digit ? "Armed" : "Recorded";
                    return (
                      <tr key={row.id}>
                        <td>{GAME_NAMES[row.game]}</td><td>#{row.roundId}</td><td>{row.digit}</td><td>{status}</td><td>{fmtDateTime(row.createdAt)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>

      <section className="card" style={{ marginTop: 14 }} aria-label="Round history">
        <h2>Round history &amp; last results</h2>
        {props.data.history.length === 0 ? (
          <div className="empty">No settled rounds yet.</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Draw</th><th>Game</th><th>Auto</th><th>Final</th><th>Pool</th><th>Payout</th><th>House</th></tr></thead>
              <tbody>
                {props.data.history.map((row) => (
                  <tr key={row.id}>
                    <td>{fmtDateTime(row.drawAt)}</td>
                    <td>{GAME_NAMES[row.game]}</td>
                    <td>{row.autoDigit ?? "—"}</td>
                    <td>{row.finalDigit ?? "—"}{row.overridden ? " (swap)" : ""}</td>
                    <td>{money(row.totalPool)}</td>
                    <td>{money(row.payoutTotal)}</td>
                    <td>{money(row.totalPool - row.payoutTotal)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </section>
  );
}

function UsersPage(props: {
  token: string;
  data: AdminState;
  search: string;
  onSearch: (value: string) => void;
  page: number;
  onPage: (page: number) => void;
  onOpenProfile: (userId: number) => void;
  onNotice: (notice: { text: string; error?: boolean } | null) => void;
}) {
  const queryClient = useQueryClient();
  const search = props.search;
  const [checked, setChecked] = useState<Set<number>>(new Set());
  const [claimLimit, setClaimLimit] = useState("5");

  const shown = props.data.users;
  const pageCount = Math.max(1, Math.ceil(props.data.usersTotal / props.data.userPageSize));

  const toggle = (userId: number) => {
    setChecked((previous) => {
      const next = new Set(previous);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      return next;
    });
  };

  const setLimit = useMutation({
    mutationFn: () => {
      const limit = Number(claimLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new Error("Claim limit must be a whole number from 1 to 100.");
      }
      const userIds = [...checked];
      if (userIds.length === 0) throw new Error("Select at least one player first.");
      return api.setClaimLimit({ token: props.token, userIds, limit }, { idempotent: true });
    },
    onSuccess: (res) => {
      props.onNotice({ text: `Claim limit set to ${res.limit} per 12 hours for ${res.updated} player${res.updated === 1 ? "" : "s"}.` });
      void queryClient.invalidateQueries({ queryKey: ["admin-state"] });
    },
    onError: (error) => props.onNotice({ text: error instanceof Error ? error.message : "Claim limit could not be set.", error: true }),
  });

  return (
    <section className="admin-page" aria-label="Users page">
      <h1>Users</h1>
      <p className="lead">Search players, select one or many for a claim-limit change, or tap a player to open Profile.</p>
      <section className="card" aria-label="User search and claim limits">
        <label htmlFor="user-search">Search by name, mobile, or UPI ID</label>
        <input id="user-search" value={search} onChange={(e) => props.onSearch(e.target.value)} placeholder="Search all players" />
        <div className="grid two">
          <div>
            <label htmlFor="bulk-claim-limit">Claim limit per 12 hours</label>
            <input id="bulk-claim-limit" inputMode="numeric" value={claimLimit} onChange={(e) => setClaimLimit(e.target.value)} />
          </div>
          <div className="actions" style={{ alignItems: "end" }}>
            <button
              type="button"
              className="btn secondary"
              onClick={() => setChecked(new Set(shown.map((u) => u.id)))}
            >
              Select all shown
            </button>
            <button type="button" className="btn" disabled={setLimit.isPending} onClick={() => setLimit.mutate()}>
              {setLimit.isPending ? "Setting…" : `Set limit (${checked.size} selected)`}
            </button>
          </div>
        </div>
      </section>

      <section className="card" style={{ marginTop: 14 }} aria-label="Player list">
        <h2>Players ({shown.length} shown of {props.data.usersTotal})</h2>
        {shown.length === 0 ? (
          <div className="empty">No players match this search.</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr><th>Select</th><th>Player</th><th>Mobile / UPI</th><th>Deposit</th><th>Winning</th><th>Claims 12h</th><th>Status</th><th>Last login</th></tr>
              </thead>
              <tbody>
                {shown.map((user) => (
                  <tr key={user.id} className="user-row" onClick={() => props.onOpenProfile(user.id)}>
                    <td onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        aria-label={`Select ${user.name || user.phone}`}
                        checked={checked.has(user.id)}
                        onChange={() => toggle(user.id)}
                        style={{ width: "auto" }}
                      />
                    </td>
                    <td><b>{user.name || "Player"}</b><div className="muted small">#{user.id}</div></td>
                    <td>{user.phone}<div className="muted small">{user.upiId || "No UPI ID"}</div></td>
                    <td>{money(user.depositBalance)}</td>
                    <td>{money(user.winningBalance)}</td>
                    <td>{user.claimsUsed12h}/{user.claimLimit}{user.claimLimitCustom ? " CUSTOM" : ""}</td>
                    <td><span className={`status ${user.status}`}>{user.status}</span></td>
                    <td>{fmtDateTime(user.lastLoginAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="actions" style={{ marginTop: 12 }}>
          <button type="button" className="btn secondary" disabled={props.page <= 1} onClick={() => props.onPage(props.page - 1)}>Previous page</button>
          <span>Page {props.page} of {pageCount}</span>
          <button type="button" className="btn secondary" disabled={props.page >= pageCount} onClick={() => props.onPage(props.page + 1)}>Next page</button>
        </div>
      </section>
    </section>
  );
}

function AmountEditForm(props: {
  token: string;
  userId: number;
  userLabel: string;
  onNotice: (notice: { text: string; error?: boolean } | null) => void;
}) {
  const queryClient = useQueryClient();
  const [amountType, setAmountType] = useState<AmountType>("deposit");
  const [mode, setMode] = useState<"add" | "set">("add");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");

  const save = useMutation({
    mutationFn: () => {
      const value = Number(amount);
      if (!Number.isInteger(value) || value < 0 || value > 50000) {
        throw new Error("Enter a whole-number amount from ₹0 to ₹50,000.");
      }
      if (mode === "add" && value < 1) throw new Error("Enter at least ₹1 to add.");
      return api.adjustBalance({
        token: props.token,
        userIds: [props.userId],
        amountType,
        mode,
        amount: value,
        note: note.trim(),
      }, { idempotent: true });
    },
    onSuccess: (res) => {
      const row = res.adjustments[0];
      props.onNotice({
        text: row
          ? `${amountLabel(res.amountType)} ${res.mode === "add" ? "increased" : "set"} for ${props.userLabel}: ${money(row.previousAmount)} → ${money(row.newAmount)}.`
          : "Amount saved.",
      });
      setAmount("");
      setNote("");
      void queryClient.invalidateQueries({ queryKey: ["admin-state"] });
      void queryClient.invalidateQueries({ queryKey: ["admin-user-detail"] });
    },
    onError: (error) => props.onNotice({ text: error instanceof Error ? error.message : "Amount could not be saved.", error: true }),
  });

  return (
    <section className="card" aria-label="Add or edit player amount">
      <h2>Add / edit player amount</h2>
      <label htmlFor="amount-type">Amount type</label>
      <select id="amount-type" value={amountType} onChange={(e) => setAmountType(e.target.value as AmountType)}>
        <option value="deposit">Deposit Amount</option>
        <option value="winning">Winning Amount</option>
      </select>
      <label htmlFor="amount-action">Action</label>
      <select id="amount-action" value={mode} onChange={(e) => setMode(e.target.value as "add" | "set")}>
        <option value="add">Add amount</option>
        <option value="set">Set exact amount</option>
      </select>
      <label htmlFor="amount-value">Amount (₹)</label>
      <input id="amount-value" inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0" />
      <label htmlFor="amount-note">Note (optional)</label>
      <input id="amount-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} />
      <div className="actions">
        <button type="button" className="btn" disabled={save.isPending} onClick={() => save.mutate()}>
          {save.isPending ? "Saving…" : `Save amount for ${props.userLabel}`}
        </button>
      </div>
    </section>
  );
}

function ProfilePage(props: {
  token: string;
  data: AdminState;
  selectedUserId: number | null;
  onSelectUser: (userId: number | null) => void;
  onNotice: (notice: { text: string; error?: boolean } | null) => void;
}) {
  const queryClient = useQueryClient();
  const selectedId = props.selectedUserId ?? props.data.users[0]?.id ?? null;
  const [claimLimit, setClaimLimit] = useState("5");
  const detail = useQuery({
    queryKey: ["admin-user-detail", props.token, selectedId],
    queryFn: () => api.getUserDetail({ token: props.token, userId: selectedId ?? 0 }, { retries: 2 }),
    enabled: selectedId !== null,
    refetchInterval: (query) => adminPollMs({
      failureCount: query.state.fetchFailureCount,
      visible: typeof document === "undefined" || document.visibilityState === "visible",
    }),
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
    retry: false,
  });

  useEffect(() => {
    if (detail.data) setClaimLimit(String(detail.data.user.claimLimit));
  }, [detail.data?.user.id, detail.data?.user.claimLimit]);

  const saveLimit = useMutation({
    mutationFn: () => {
      if (selectedId === null) throw new Error("Select a player first.");
      const limit = Number(claimLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new Error("Claim limit must be a whole number from 1 to 100.");
      }
      return api.setClaimLimit({ token: props.token, userIds: [selectedId], limit }, { idempotent: true });
    },
    onSuccess: (res) => {
      props.onNotice({ text: `Claim limit set to ${res.limit} per 12 hours.` });
      void queryClient.invalidateQueries({ queryKey: ["admin-state"] });
      void queryClient.invalidateQueries({ queryKey: ["admin-user-detail"] });
    },
    onError: (error) => props.onNotice({ text: error instanceof Error ? error.message : "Claim limit could not be set.", error: true }),
  });

  if (props.data.users.length === 0) {
    return (
      <section className="admin-page" aria-label="Profile page">
        <h1>Profile</h1>
        <div className="empty">No registered players yet.</div>
      </section>
    );
  }

  const user = detail.data?.user;
  return (
    <section className="admin-page" aria-label="Profile page">
      <h1>Profile</h1>
      <p className="lead">Player profile, wallet amounts, claim limit, recent bets, and wallet activity from the shared backend.</p>
      <section className="card" aria-label="Select player profile">
        <label htmlFor="profile-player">Player</label>
        <select
          id="profile-player"
          value={selectedId ?? ""}
          onChange={(e) => props.onSelectUser(Number(e.target.value))}
        >
          {props.data.users.map((u) => (
            <option key={u.id} value={u.id}>{u.name || "Player"} · {u.phone}</option>
          ))}
        </select>
      </section>

      {detail.isPending ? (
        <div className="empty" style={{ marginTop: 14 }}>Loading player profile…</div>
      ) : detail.isError || !detail.data || !user ? (
        <div className="empty" style={{ marginTop: 14 }}>Player profile could not be loaded.</div>
      ) : (
        <>
          <div className="grid two" style={{ marginTop: 14 }}>
            <section className="card" aria-label="Player details">
              <h2>{user.name || "Player"}</h2>
              <div className="kv"><span>Mobile</span><b>{user.phone}</b></div>
              <div className="kv"><span>UPI ID</span><b>{user.upiId || "—"}</b></div>
              <div className="kv"><span>Status</span><b>{user.status}</b></div>
              <div className="kv"><span>Deposit Amount</span><b>{money(user.depositBalance)}</b></div>
              <div className="kv"><span>Winning Amount</span><b>{money(user.winningBalance)}</b></div>
              <div className="kv"><span>Total balance</span><b>{money(user.balance)}</b></div>
              <div className="kv"><span>Claim limit</span><b>{user.claimsUsed12h}/{user.claimLimit} in 12h{user.claimLimitCustom ? " · CUSTOM" : ""}</b></div>
              <div className="kv"><span>Last login</span><b>{fmtDateTime(user.lastLoginAt)}</b></div>
              <div className="kv"><span>Joined</span><b>{fmtDateTime(user.createdAt)}</b></div>
              <label htmlFor="profile-claim-limit">Claim limit per 12 hours</label>
              <input id="profile-claim-limit" inputMode="numeric" value={claimLimit} onChange={(e) => setClaimLimit(e.target.value)} />
              <div className="actions">
                <button type="button" className="btn secondary" disabled={saveLimit.isPending} onClick={() => saveLimit.mutate()}>
                  {saveLimit.isPending ? "Setting…" : "Set claim limit"}
                </button>
              </div>
            </section>
            <AmountEditForm
              token={props.token}
              userId={user.id}
              userLabel={user.name || user.phone}
              onNotice={props.onNotice}
            />
          </div>

          <div className="grid two" style={{ marginTop: 14 }}>
            <section className="card" aria-label="Player recent bets">
              <h2>Recent bets</h2>
              {detail.data.recentBets.length === 0 ? <div className="empty">No bets yet.</div> : (
                <div className="table-wrap"><table>
                  <thead><tr><th>Game</th><th>Digit</th><th>Stake</th><th>Time</th></tr></thead>
                  <tbody>{detail.data.recentBets.slice(0, 8).map((bet) => (
                    <tr key={bet.id}><td>{GAME_NAMES[bet.game]}</td><td>{bet.digit}</td><td>{money(bet.stake)}</td><td>{fmtDateTime(bet.createdAt)}</td></tr>
                  ))}</tbody>
                </table></div>
              )}
            </section>
            <section className="card" aria-label="Player wallet activity">
              <h2>Wallet activity</h2>
              {detail.data.recentTxns.length === 0 ? <div className="empty">No wallet activity yet.</div> : (
                <div className="table-wrap"><table>
                  <thead><tr><th>Type</th><th>Amount</th><th>Deposit / Winning after</th><th>Note</th></tr></thead>
                  <tbody>{detail.data.recentTxns.slice(0, 8).map((txn) => (
                    <tr key={txn.id}><td>{txn.kind}</td><td>{money(txn.amount)}</td><td>{money(txn.depositAfter)} / {money(txn.winningAfter)}</td><td>{txn.note}</td></tr>
                  ))}</tbody>
                </table></div>
              )}
            </section>
          </div>

          <section className="card" style={{ marginTop: 14 }} aria-label="Player amount adjustment history">
            <h2>Amount adjustment history</h2>
            {detail.data.balanceAdjustHistory.length === 0 ? <div className="empty">No admin amount adjustments yet.</div> : (
              <div className="table-wrap"><table>
                <thead><tr><th>Amount type</th><th>Action</th><th>Previous</th><th>New</th><th>Note</th><th>Time</th></tr></thead>
                <tbody>{detail.data.balanceAdjustHistory.map((row) => (
                  <tr key={row.id}><td>{amountLabel(row.amountType)}</td><td>{row.mode} {money(row.amount)}</td><td>{money(row.previousAmount)}</td><td>{money(row.newAmount)}</td><td>{row.note || "—"}</td><td>{fmtDateTime(row.createdAt)}</td></tr>
                ))}</tbody>
              </table></div>
            )}
          </section>
        </>
      )}
    </section>
  );
}

function WalletQrPage(props: { token: string; data: AdminState }) {
  const queryClient = useQueryClient();
  const code = useQuery({
    queryKey: ["admin-pay-code", props.token],
    queryFn: () => api.getAdminPayCode({ token: props.token }, { retries: 2 }),
    refetchInterval: 30000,
    retry: false,
  });
  return (
    <section className="admin-page" aria-label="Wallet and QR page">
      <h1>Wallet &amp; QR</h1>
      <p className="lead">
        Admin QR receive, camera scan, manual pay-string entry, and admin QR send.
        A send credits the player&apos;s Deposit Amount in the shared wallet.
      </p>
      <div className="grid two">
        <section className="card" aria-label="Wallet totals">
          <h2>Wallet totals</h2>
          <div className="kv"><span>Deposit Amount held</span><b>{money(props.data.totals.depositHeld)}</b></div>
          <div className="kv"><span>Winning Amount held</span><b>{money(props.data.totals.winningHeld)}</b></div>
          <div className="kv"><span>Total game money held</span><b>{money(props.data.totals.walletTotal)}</b></div>
          <div className="kv"><span>Pending claims</span><b>{props.data.totals.pendingWithdrawals} · {money(props.data.totals.pendingWithdrawalAmount)}</b></div>
          {code.data && !code.data.hasPlayerAccount && (
            <p className="muted small">
              The admin number has no player wallet yet, so the receive code cannot take money until
              the admin number opens the Player Side once.
            </p>
          )}
          {code.isError && <p className="muted small">Admin QR code could not be loaded.</p>}
        </section>
        <section className="card" aria-label="Admin QR controls">
          <h2>Admin QR</h2>
          <QrPanel
            payString={code.data?.payString ?? null}
            identifier={code.data?.identifier ?? ""}
            sendFromNote=", credited to the player's Deposit Amount"
            sendFn={async (args) => {
              const res = await api.adminQrSend({ token: props.token, ...args }, { idempotent: true });
              return {
                recipientName: res.recipientName,
                recipientPhone: res.recipientPhone,
                amount: res.amount,
                ref: res.ref,
              };
            }}
            onSent={() => void queryClient.invalidateQueries({ queryKey: ["admin-state"] })}
          />
        </section>
      </div>

      <section className="card" style={{ marginTop: 14 }} aria-label="All player wallet activity">
        <h2>Wallet activity — all players</h2>
        {props.data.recentWalletTxns.length === 0 ? (
          <div className="empty">No wallet activity yet.</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Player</th><th>Type</th><th>Amount</th><th>Deposit / Winning after</th><th>Note</th><th>Time</th></tr></thead>
              <tbody>
                {props.data.recentWalletTxns.map((txn) => (
                  <tr key={txn.id}>
                    <td>{txn.name || txn.phone || `#${txn.userId}`}</td>
                    <td>{txn.kind}</td>
                    <td>{money(txn.amount)}</td>
                    <td>{money(txn.depositAfter)} / {money(txn.winningAfter)}</td>
                    <td>{txn.note}</td>
                    <td>{fmtDateTime(txn.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </section>
  );
}

function BroadcastPage(props: {
  token: string;
  data: AdminState;
  onNotice: (notice: { text: string; error?: boolean } | null) => void;
}) {
  const queryClient = useQueryClient();
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [audience, setAudience] = useState<Audience>("all");

  const send = useMutation({
    mutationFn: () => {
      if (!title.trim()) throw new Error("Write a broadcast title first.");
      if (!message.trim()) throw new Error("Write a broadcast message first.");
      return api.sendBroadcast({
        token: props.token,
        title: title.trim(),
        message: message.trim(),
        audience,
      }, { idempotent: true, timeoutMs: 60_000 });
    },
    onSuccess: (res) => {
      props.onNotice({
        text: `Broadcast sent to ${res.recipients} player${res.recipients === 1 ? "" : "s"} (${audienceLabel(res.audience)}).`,
      });
      setTitle("");
      setMessage("");
      void queryClient.invalidateQueries({ queryKey: ["admin-state"] });
    },
    onError: (error) => props.onNotice({ text: error instanceof Error ? error.message : "Broadcast could not be sent.", error: true }),
  });

  return (
    <section className="admin-page" aria-label="Broadcast page">
      <h1>Broadcast</h1>
      <p className="lead">
        Send an in-app notification to all players, logged-in players active in the last
        5 minutes, or players with a Winning Amount above ₹0.
      </p>
      <div className="grid two">
        <section className="card" aria-label="Send broadcast">
          <h2>Send broadcast</h2>
          <label htmlFor="broadcast-title">Title</label>
          <input id="broadcast-title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} placeholder="Broadcast title" />
          <label htmlFor="broadcast-message">Message</label>
          <textarea id="broadcast-message" value={message} onChange={(e) => setMessage(e.target.value)} maxLength={500} rows={5} placeholder="Broadcast message" />
          <label htmlFor="broadcast-audience">Audience</label>
          <select id="broadcast-audience" value={audience} onChange={(e) => setAudience(e.target.value as Audience)}>
            <option value="all">All players</option>
            <option value="logged_in">Logged-in players</option>
            <option value="winning">Players with Winning Amount</option>
          </select>
          <div className="actions">
            <button type="button" className="btn" disabled={send.isPending} onClick={() => send.mutate()}>
              {send.isPending ? "Sending…" : "Send broadcast"}
            </button>
          </div>
        </section>

        <section className="card" aria-label="Broadcast history">
          <h2>Sent broadcasts</h2>
          {props.data.broadcasts.length === 0 ? (
            <div className="empty">No broadcasts sent yet.</div>
          ) : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Title / message</th><th>Audience</th><th>Recipients</th><th>Time</th></tr></thead>
                <tbody>
                  {props.data.broadcasts.map((row) => (
                    <tr key={row.id}>
                      <td><b>{row.title}</b><div className="muted small">{row.message}</div></td>
                      <td>{audienceLabel(row.audience)}</td>
                      <td>{row.recipientCount}</td>
                      <td>{fmtDateTime(row.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </section>
  );
}

function StatsPage(props: { data: AdminState }) {
  const { data } = props;
  const currentEntries = data.games.reduce((sum, g) => sum + (g.round?.totalEntries ?? 0), 0);
  const currentPool = data.games.reduce((sum, g) => sum + (g.round?.totalPool ?? 0), 0);
  const armedSwaps = data.games.filter((g) => g.round?.overrideDigit !== null && g.round?.overrideDigit !== undefined).length;
  const maxDigit = Math.max(1, ...data.stats.currentDigitCounts);
  return (
    <section className="admin-page" aria-label="Stats page">
      <h1>Stats</h1>
      <p className="lead">Live statistics, digit frequency, and recent player bets from the shared backend.</p>
      <div className="grid four">
        <div className="card"><div className="label">Players</div><div className="stat">{data.stats.registeredUsers}</div></div>
        <div className="card"><div className="label">Current entries</div><div className="stat">{currentEntries}</div><div className="muted">{money(currentPool)} pool</div></div>
        <div className="card"><div className="label">Finished draws today</div><div className="stat">{data.totals.finishedDrawsToday}</div></div>
        <div className="card"><div className="label">Armed swaps</div><div className="stat">{armedSwaps}</div></div>
      </div>
      <div className="grid two" style={{ marginTop: 14 }}>
        <section className="card" aria-label="Live statistics">
          <h2>Live statistics</h2>
          <div className="kv"><span>Online now</span><b>{data.stats.onlineNow}</b></div>
          <div className="kv"><span>Playing now</span><b>{data.stats.playingNow}</b></div>
          <div className="kv"><span>Watching now</span><b>{data.stats.watchingNow}</b></div>
          <div className="kv"><span>Deposit held</span><b>{money(data.totals.depositHeld)}</b></div>
          <div className="kv"><span>Winning held</span><b>{money(data.totals.winningHeld)}</b></div>
          <div className="kv"><span>Today pool</span><b>{money(data.totals.todayPool)}</b></div>
          <div className="kv"><span>Today payout</span><b>{money(data.totals.todayPayout)}</b></div>
          <div className="kv"><span>Today house</span><b>{money(data.totals.todayHouse)}</b></div>
          <div className="kv"><span>Last results</span><b>{data.games.map((g) => `${g.name} ${lastResultFor(data, g.game) ?? "—"}`).join(" · ")}</b></div>
        </section>
        <section className="card" aria-label="Current digit frequency">
          <h2>Result digit frequency — current entries</h2>
          {data.stats.currentDigitCounts.map((count, digit) => (
            <div className="bar-row" key={digit}>
              <b>{digit}</b>
              <div className="bar"><span style={{ width: `${(count / maxDigit) * 100}%` }} /></div>
              <span>{count}</span>
            </div>
          ))}
        </section>
      </div>
      <section className="card" style={{ marginTop: 14 }} aria-label="Recent bets">
        <h2>Recent bets</h2>
        {data.recentBets.length === 0 ? (
          <div className="empty">No player bets yet.</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Player</th><th>Game</th><th>Digit</th><th>Stake</th><th>Status</th><th>Time</th></tr></thead>
              <tbody>
                {data.recentBets.map((bet) => (
                  <tr key={bet.id}>
                    <td>{bet.name || bet.phone || `#${bet.userId}`}</td>
                    <td>{GAME_NAMES[bet.game]}</td>
                    <td>{bet.digit}</td>
                    <td>{money(bet.stake)}</td>
                    <td>{bet.roundStatus}{bet.finalDigit !== null ? ` · result ${bet.finalDigit}` : ""}</td>
                    <td>{fmtDateTime(bet.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </section>
  );
}

function ResultChartPage(props: { data: AdminState }) {
  const rows = useMemo(() => {
    const byDraw = new Map<number, AdminState["lastResults"]>();
    for (const result of props.data.lastResults) {
      const list = byDraw.get(result.drawAt) ?? [];
      list.push(result);
      byDraw.set(result.drawAt, list);
    }
    return [...byDraw.entries()].sort((a, b) => b[0] - a[0]);
  }, [props.data.lastResults]);

  return (
    <section className="admin-page" aria-label="Result chart page">
      <h1>Result Chart</h1>
      <p className="lead">Declared results from stored rounds. Draws run every 30 minutes, 9:00 AM–9:00 PM IST; betting locks 2 minutes before each draw.</p>
      <section className="card" aria-label="Declared result chart">
        {rows.length === 0 ? (
          <div className="empty">No declared draws yet.</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead><tr><th>Draw</th><th>7 SANGAM</th><th>7 CHETAK</th><th>7 SUPER</th></tr></thead>
              <tbody>
                {rows.map(([drawAt, results]) => (
                  <tr key={drawAt}>
                    <td>{fmtDateTime(drawAt)}</td>
                    {(["sangam", "chetak", "super"] as GameId[]).map((game) => (
                      <td key={game}>{results.find((r) => r.game === game)?.winningDigit ?? "—"}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </section>
  );
}

function AboutPage() {
  return (
    <section className="admin-page" aria-label="About page">
      <h1>About</h1>
      <p className="lead">Ending World admin panel for managing the player site through the shared backend.</p>
      <div className="grid two">
        <section className="card" aria-label="About the game">
          <h2>About the game</h2>
          <p>
            Ending World has three games — 7 SANGAM, 7 CHETAK, and 7 SUPER. Players buy
            ₹11 entries on digits 0–9. Draws run every 30 minutes from 9:00 AM to
            9:00 PM IST, and each winning entry pays 2× stake into Winning Amount.
          </p>
        </section>
        <section className="card" aria-label="Admin sync">
          <h2>Admin sync</h2>
          <p>
            Dashboard, payouts, swaps, users, wallet amounts, QR sends, broadcasts,
            statistics, and results read and write the same database as the player site.
            Players see plain results only; swap information stays in this admin panel.
          </p>
        </section>
      </div>
    </section>
  );
}
