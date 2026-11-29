import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { applyBalances, applyDepositBalance } from "./balances";
import { QrPanel } from "./qr";
import { EndingWorldBanner, PokerTableIntro } from "./endingworld";

type State = ApiResponse<typeof api, "getState">;
type RoundSummary = State["history"][number];
type LastResultsData = ApiResponse<typeof api, "getLastResults">;
type LastResultItem = LastResultsData["results"][number];
type Wallet = ApiResponse<typeof api, "getWallet">;
type SessionUser = NonNullable<ApiResponse<typeof api, "getSession">["user"]>;

const TOKEN_KEY = "ng-unified-token";
// Last live-draws snapshot, for a fast first paint: the board renders
// from this the moment the page opens (stale-while-revalidate) instead
// of sitting on "Loading live draws…" while the first getState returns.
// Only snapshots younger than 60 seconds are used — a draw slot lasts
// 30 minutes, so a snapshot that old is at most one poll behind, and
// the live poll replaces it within about a second anyway.
const STATE_CACHE_KEY = "ng-last-state";
const STATE_CACHE_MAX_AGE_MS = 60_000;
function readCachedState(): { data: State; at: number } | null {
  try {
    const raw = localStorage.getItem(STATE_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { data?: unknown; at?: unknown };
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.at !== "number" || Date.now() - parsed.at > STATE_CACHE_MAX_AGE_MS) return null;
    const d = parsed.data as { games?: unknown } | null;
    if (!d || !Array.isArray(d.games) || d.games.length !== 3) return null;
    return { data: parsed.data as State, at: parsed.at };
  } catch {
    return null;
  }
}
// Device-level "this browser has signed up before" flag. It only chooses
// which popup (signup vs login) is shown first — it is NOT a login: every
// visit still requires the login/signup popup after the Terms popup.
const VISITED_KEY = "ng-unified-visited";
const BET = 11;
const WIN_FLAT = 100;
const GAME_NAMES: Record<string, string> = {
  sangam: "7 SANGAM",
  chetak: "7 CHETAK",
  super: "7 SUPER",
};
// Static game meta for the board's first paint: before the first
// getState returns, the board renders these three rows with zero counts
// instead of an empty "Loading live draws…" — the rows are there from
// the first frame and fill in with live counts the moment data lands.
// Betting stays closed until live data arrives (round is null).
const GAME_META: { game: "sangam" | "chetak" | "super"; name: string; sub: string }[] = [
  { game: "sangam", name: "7 SANGAM", sub: "GOLDEN STAR" },
  { game: "chetak", name: "7 CHETAK", sub: "ROYAL RIDER" },
  { game: "super", name: "7 SUPER", sub: "MEGA JACKPOT" },
];

// Backward compatibility with the older single-round backend: that
// server's getState has no `games` array — it returns one `round` with
// the 20-second cycle. The deployed frontend must never crash on that
// shape: `data?.games[0]` throws
// "TypeError: Cannot read properties of undefined (reading '0')" the
// moment getState resolves, and with no error boundary React unmounts
// the whole app, leaving a totally blank page right after login. So
// adapt the old payload into the three-game shape (the single round
// shows as 7 SANGAM) instead of assuming `games` exists. A payload
// that already has `games` passes through untouched.
function normalizePlayerState(raw: unknown): State | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (Array.isArray(r.games)) return raw as State;
  const round = (r.round ?? null) as Record<string, unknown> | null;
  const game = {
    game: "sangam",
    name: "7 SANGAM",
    sub: "GOLDEN STAR",
    round: round
      ? { ...round, drawAt: (round.endsAt as number | undefined) ?? 0 }
      : null,
    myEntries: (r.myEntries as State["games"][number]["myEntries"]) ?? [],
    lastResult: (r.lastResult as State["games"][number]["lastResult"]) ?? null,
  };
  return {
    ...(r as unknown as State),
    games: [game],
    drawId: round ? `ROUND ${String(round.id ?? "—")}` : null,
    drawAt: (round?.endsAt as number | undefined) ?? null,
    nextDrawAt:
      (round?.resultEndsAt as number | undefined) ?? Date.now() + 23_000,
    phase: (r.phase as State["phase"]) ?? "betting",
    history: (r.history as State["history"]) ?? [],
  } as State;
}

function inr(n: number): string {
  return `₹${n.toLocaleString("en-IN")}`;
}

// The amount a player types for a bet must buy whole ₹11 slots: ₹11 =
// 1 slot, ₹110 = 10 slots. Anything else is rejected with a plain
// message, in the board and in the pay panel alike.
function parseBetAmount(text: string): { slots: number; error: string | null } {
  const digits = text.replace(/[^0-9]/g, "");
  const n = Number(digits);
  if (!digits || n <= 0)
    return { slots: 0, error: "Enter a bet amount — ₹11 buys 1 slot." };
  if (n % BET !== 0)
    return {
      slots: 0,
      error: `Amount must be a multiple of ₹${BET} (₹11, ₹22, ₹33 …). ₹${n} buys no whole slot.`,
    };
  const slots = n / BET;
  if (slots > 100)
    return { slots: 0, error: "Maximum ₹1,100 per tap (100 slots)." };
  return { slots, error: null };
}

// Draw time for the header / result column, e.g. "11:00 AM".
function drawTimeLabel(ms: number | null | undefined): string {
  if (!ms) return "—";
  const p = istParts(ms);
  return fmt12(p.h, p.mi);
}

function timeOf(ms: number): string {
  return new Date(ms).toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function dateTimeOf(ms: number): string {
  return new Date(ms).toLocaleString("en-IN", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
}

function dateOf(ms: number): string {
  return new Date(ms).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

// IST helpers: draw slots are 09:00-21:00 IST, so slot math is done in
// Asia/Kolkata regardless of the viewer's local timezone.
function istParts(ms: number): { y: number; mo: number; d: number; h: number; mi: number } {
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
  return { y: get("year"), mo: get("month"), d: get("day"), h: get("hour") % 24, mi: get("minute") };
}
function fmt12(h24: number, mi: number): string {
  const ap = h24 >= 12 ? "PM" : "AM";
  let h = h24 % 12;
  if (h === 0) h = 12;
  return `${h}:${String(mi).padStart(2, "0")} ${ap}`;
}
function dateShort(ms: number): string {
  return new Date(ms).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}
function time12Sec(ms: number): string {
  const p = istParts(ms);
  const ap = p.h >= 12 ? "PM" : "AM";
  let h = p.h % 12;
  if (h === 0) h = 12;
  const sec = new Date(ms).getSeconds();
  return `${h}:${String(p.mi).padStart(2, "0")}:${String(sec).padStart(2, "0")} ${ap}`;
}
// Draw number (1-25) for a draw time, or null outside 09:00-21:00 IST.
function drawNoOf(drawAtMs: number): number | null {
  const p = istParts(drawAtMs);
  const mins = p.h * 60 + p.mi;
  if (mins < 9 * 60 || mins > 21 * 60 || (mins - 9 * 60) % 30 !== 0) return null;
  return (mins - 9 * 60) / 30 + 1;
}

type Tab = "dashboard" | "wallet" | "notifications" | "profile" | "about";

export function PlayerApp(props: {
  // Called only when the login flow completes the admin branch of the
  // hidden entry: the server verified the admin number's OTP, the
  // admin panel was chosen on the choice screen, and the server then
  // checked the admin password. Ordinary logins — and the player-side
  // choice for that same number — never touch this.
  onAdminUnlocked: (token: string) => void;
}) {
  const queryClient = useQueryClient();
  // Entry flow: Terms popup first, on every visit. Nothing of the game or
  // dashboard renders until the terms are accepted.
  const [termsAccepted, setTermsAccepted] = useState(false);
  // T&C "Back" dismisses the popup and the game is browsed as a guest;
  // the login popup only auto-opens after Accept.
  const [termsDismissed, setTermsDismissed] = useState(false);
  // Flash line under the pay panel (last result / app note).
  const [resultFlash, setResultFlash] = useState("");
  // Bet amount in ₹, typed by the player (board Qty/Amt boxes and the
  // pay panel edit the same value): one amount for the whole board,
  // must be a multiple of ₹11 — one tap on a digit buys that many
  // ₹11 slots. Default ₹11 = 1 slot.
  const [betAmount, setBetAmount] = useState("11");
  // The player session survives a reload: the server issues 30-day
  // sessions, and the token is stored in localStorage on login and
  // restored here on load, then revalidated by the getSession query
  // below. (The ADMIN token is different — it lives only in memory in
  // App.tsx and is deliberately dropped on reload, so the admin console
  // can never be reopened without repeating the OTP + password steps.)
  const [token, setToken] = useState(
    () => localStorage.getItem(TOKEN_KEY) ?? "",
  );
  const [loginUser, setLoginUser] = useState<SessionUser | null>(null);
  const [hasVisited] = useState(
    () => localStorage.getItem(VISITED_KEY) === "1",
  );
  const [tab, setTab] = useState<Tab>("dashboard");
  const [resetOpen, setResetOpen] = useState(false);
  // Guest browsing: the login/signup popup is optional — a guest can
  // close it ("Back to game") and browse the board without logging in;
  // login is only required to play or pay. authOpen drives the popup;
  // authDismissed stops it reopening on its own after being closed.
  const [authOpen, setAuthOpen] = useState(false);
  const [authMode, setAuthMode] = useState<"signup" | "login">(
    hasVisited ? "login" : "signup",
  );
  const [authDismissed, setAuthDismissed] = useState(false);
  const [chartOpen, setChartOpen] = useState(false);
  const [howToOpen, setHowToOpen] = useState(false);
  const [resultBoard, setResultBoard] = useState<{
    drawId: string;
    results: { game: string; name: string; finalDigit: number }[];
  } | null>(null);
  const shownResultRef = useRef("");

  const openAuth = (mode: "signup" | "login") => {
    setAuthMode(mode);
    setAuthDismissed(false);
    setAuthOpen(true);
  };

  const session = useQuery({
    queryKey: ["session", token],
    queryFn: () => api.getSession({ token }),
    enabled: token.length > 0,
  });
  const user = session.data?.user ?? loginUser;

  // If the restored token no longer validates (expired after 30 days,
  // or logged out from another tab), the server returns a null user:
  // drop the dead token so the login popup appears instead of a
  // half-logged-in shell. Only act once the session query has actually
  // answered — while it is still loading, `user` falls back to
  // `loginUser` and nothing is cleared.
  useEffect(() => {
    if (token && session.isSuccess && !session.data?.user) {
      localStorage.removeItem(TOKEN_KEY);
      setToken("");
      setLoginUser(null);
    }
  }, [token, session.isSuccess, session.data]);

  // Open the login/signup popup once, after Terms are accepted, unless
  // the guest already closed it. (Placed after `user` is declared.)
  // While a restored token is still being validated, wait — do not
  // flash the login popup at a player whose session is about to
  // restore itself.
  useEffect(() => {
    if (termsAccepted && !user && !authDismissed && !(token && session.isPending)) {
      // Read the visited flag live: hasVisited was captured at mount
      // (false on a first visit), so after a signup + logout it would
      // still say "signup" and the modal would reopen in the wrong mode.
      const visitedNow = localStorage.getItem(VISITED_KEY) === "1";
      setAuthMode(visitedNow ? "login" : "signup");
      setAuthOpen(true);
    }
  }, [termsAccepted, user, authDismissed, hasVisited, token, session.isPending]);

  // The board is visible to guests too, so getState polls with an empty
  // token until someone logs in (myEntries/balances are empty then).
  // First paint comes from the last snapshot cached in localStorage
  // (younger than 60s only), so the board shows live rows immediately
  // even on a slow first fetch; the 1s poll replaces it with fresh
  // server data right away.
  const state = useQuery({
    queryKey: ["state", token],
    queryFn: () => api.getState({ token }),
    refetchInterval: 1000,
    initialData: () => readCachedState()?.data,
    initialDataUpdatedAt: () => readCachedState()?.at ?? 0,
  });
  // Keep the snapshot fresh for the next visit / reload.
  useEffect(() => {
    if (!state.data) return;
    try {
      localStorage.setItem(
        STATE_CACHE_KEY,
        JSON.stringify({ at: Date.now(), data: state.data }),
      );
    } catch {
      // Storage full or unavailable — the board just loads live instead.
    }
  }, [state.data]);

  // Wallet data also feeds the dashboard stats (lifetime totals). It
  // polls every 5s as a self-heal, so a balance can never stay stale
  // for long even if a mutation's cache update is missed.
  const wallet = useQuery({
    queryKey: ["wallet", token],
    queryFn: () => api.getWallet({ token }),
    enabled: !!user && token.length > 0,
    refetchInterval: 5000,
  });

  // Notifications feed the unread badge on the Notifications tab.
  const notif = useQuery({
    queryKey: ["notifications", token],
    queryFn: () => api.getNotifications({ token }),
    enabled: !!user && token.length > 0,
    refetchInterval: 5000,
  });
  const unreadCount = notif.data?.unreadCount ?? 0;

  // Last Results — the latest 100 settled rounds, newest first. Refreshed
  // every 3s so a new result appears and the oldest drops off automatically
  // once the list passes 100.
  const lastResults = useQuery({
    queryKey: ["lastResults", token],
    queryFn: () => api.getLastResults({ token }),
    enabled: !!user && token.length > 0,
    refetchInterval: 3000,
  });

  // Local 100ms tick for a smooth countdown, corrected by the server clock
  // offset from the latest getState response. The server decides results;
  // this only drives the display.
  const [tick, setTick] = useState(() => Date.now());
  const offsetRef = useRef(0);
  useEffect(() => {
    const t = setInterval(() => setTick(Date.now()), 100);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (state.data) offsetRef.current = state.data.serverNow - Date.now();
  }, [state.data]);
  const serverNow = tick + offsetRef.current;

  const logout = useMutation({
    mutationFn: async () => await api.logout({ token }),
    onSettled: () => {
      localStorage.removeItem(TOKEN_KEY);
      setToken("");
      setLoginUser(null);
      setTab("dashboard");
      // Do NOT clear/invalidate the cache here. Every user-scoped query
      // is keyed by token (["wallet", token], ["notifications", token],
      // ["pay-code", token], ["session", token], ["state", token]), so
      // the token change above re-keys them: the dead-token queries go
      // inactive and are never refetched, and the guest queries mount
      // fresh. Clearing the cache instead notifies the still-mounted
      // observers, which refetch with the just-revoked token and log
      // 400s (getWallet/getNotifications) — even deferred by a tick,
      // the clear could fire before React's unmount commit. The board
      // re-fetches as a guest; the localStorage state snapshot keeps
      // the first paint.
    },
  });

  const handleLoggedIn = (t: string, u: SessionUser) => {
    setAuthOpen(false);
    localStorage.setItem(TOKEN_KEY, t);
    localStorage.setItem(VISITED_KEY, "1");
    setToken(t);
    setLoginUser(u);
    queryClient.invalidateQueries();
  };

  // Normalised above: an older backend's single-round payload is
  // adapted into the three-game shape, so `games` is always an array
  // here and can never throw on `games[0]`.
  const data = normalizePlayerState(state.data);
  // One shared draw slot for all three games: same draw ID, same timer,
  // same phase. The first game's round carries the shared times.
  const phase = data?.phase ?? "betting";
  const firstRound = data?.games?.[0]?.round ?? null;
  const phaseEndMs =
    phase === "betting"
      ? (firstRound?.endsAt ?? 0)
      : phase === "locked"
        ? (data?.drawAt ?? 0)
        : phase === "result"
          ? (firstRound?.resultEndsAt ?? 0)
          : (data?.nextDrawAt ?? 0);
  const msLeft = Math.max(0, phaseEndMs - serverNow);
  const mmss = `${Math.floor(msLeft / 60000)}:${String(Math.floor((msLeft % 60000) / 1000)).padStart(2, "0")}`;
  const betProgress =
    phase === "betting" && firstRound
      ? Math.min(1, Math.max(0, msLeft / (25 * 60 * 1000)))
      : phase === "locked"
        ? 1
        : phase === "result" && firstRound
          ? Math.min(1, Math.max(0, msLeft / (3 * 60 * 1000)))
          : 0;
  // Preview info-strip values, all from the live server state.
  const drawParts = data?.drawAt ? istParts(data.drawAt) : null;
  const drawNo = data?.drawAt ? drawNoOf(data.drawAt) : null;
  const nextParts = data?.nextDrawAt ? istParts(data.nextDrawAt) : null;
  const nextDrawLabel = drawParts
    ? fmt12(drawParts.h, drawParts.mi)
    : nextParts
      ? `${fmt12(nextParts.h, nextParts.mi)} (Tomorrow)`
      : "—";
  const countdownTarget =
    phase === "betting" || phase === "locked"
      ? (data?.drawAt ?? data?.nextDrawAt ?? 0)
      : (data?.nextDrawAt ?? 0);
  const cdLeft = Math.max(0, countdownTarget - serverNow);
  const countdown = `${Math.floor(cdLeft / 3600000)}:${String(Math.floor(cdLeft / 60000) % 60).padStart(2, "0")}:${String(Math.floor(cdLeft / 1000) % 60).padStart(2, "0")}`;
  const nowIst = istParts(serverNow);
  const replayResult = () => {
    const res = (data?.games ?? [])
      .map((g) => ({
        game: g.game,
        name: g.name,
        finalDigit: g.lastResult?.finalDigit ?? -1,
      }))
      .filter((r) => r.finalDigit >= 0);
    if (res.length > 0 && data?.drawId)
      setResultBoard({ drawId: data.drawId, results: res });
  };
  // Settled draw times (drawAt = startsAt + 27 min) for the schedule grid.
  // Primary source: the server's declaredDrawAts — every draw declared
  // today, no history cap, no login requirement. Fallback (older
  // backends): the capped history / last-100 results.
  const declaredDrawAts = data?.declaredDrawAts ?? [];
  const settledStarts = [
    ...(lastResults.data?.results ?? []),
    ...(data?.history ?? []),
  ].map((r) => r.startsAt + 27 * 60 * 1000);
  const allMyEntries = (data?.games ?? []).flatMap((g) =>
    g.myEntries.map((m) => ({ ...m, game: g.game, name: g.name })),
  );

  // Result Board: when a draw settles, open the overlay once for that
  // draw — digit tiles spin, then settle one game at a time.
  useEffect(() => {
    if (phase !== "result" || !data?.drawId) return;
    if (shownResultRef.current === data.drawId) return;
    const res = (data?.games ?? [])
      .map((g) => ({
        game: g.game,
        name: g.name,
        finalDigit: g.lastResult?.finalDigit ?? -1,
      }))
      .filter((r) => r.finalDigit >= 0);
    if (res.length === 0) return;
    shownResultRef.current = data.drawId;
    setResultBoard({ drawId: data.drawId, results: res });
    setResultFlash(
      `🎉 Draw declared: ${res.map((r) => `${r.name} ${r.finalDigit}`).join(" • ")} — same on player & admin`,
    );
  }, [phase, data?.drawId, data?.games]);

  return (
    <div>
      {/* Preview board: banner + info strip + game grid + teal login bar
          + pay panel + action strip + QR + footer nav. */}
      <main className="board" aria-label="Ending World player dashboard">
        <EndingWorldBanner
          nextDraw={nextDrawLabel}
          todayDate={dateShort(serverNow)}
          nowTime={time12Sec(serverNow)}
          timeToDraw={countdown}
          drawsOpen={data?.phase !== "closed"}
        />

        <BettingBoard
          data={data}
          phase={phase}
          token={token}
          loggedIn={!!user}
          balance={data?.myBalance ?? null}
          betAmount={betAmount}
          onBetAmountChange={setBetAmount}
          onNeedLogin={() => openAuth(hasVisited ? "login" : "signup")}
          onReplayResult={replayResult}
        />

        <LoginBar
          user={user}
          deposit={data?.myDepositBalance ?? user?.depositBalance ?? 0}
          winning={data?.myWinningBalance ?? user?.winningBalance ?? 0}
          totalQty={allMyEntries.reduce((a, m) => a + m.entries, 0)}
          totalAmt={allMyEntries.reduce((a, m) => a + m.stake, 0)}
          onOpenLogin={(mode) => openAuth(mode)}
          onLogout={() => logout.mutate()}
        />

        <PayPanel
          token={token}
          betAmount={betAmount}
          onBetAmountChange={setBetAmount}
          onNeedLogin={() => openAuth("login")}
        />

        <div className="actionstrip">
          <button className="btn-go" type="button" onClick={replayResult}>
            RESULT BOARD — REPLAY LAST DRAW
          </button>
          <span id="resultFlash" role="status">
            {resultFlash}
          </span>
        </div>

        <div className="qrsection">
          <div className="qrbox">
            <h3>📷 QR — SEND &amp; RECEIVE AMOUNT (PLAYER TO PLAYER)</h3>
            {user ? (
              <PlayerQrSection token={token} />
            ) : (
              <div className="qrwrap">
                <div className="qrcard">
                  <p style={{ fontSize: 13, color: "#475569", padding: 8 }}>
                    Log in to activate your personal QR.
                  </p>
                  <div className="qlab">
                    YOUR RECEIVE QR
                    <br />
                    Another player scans to send you amount
                  </div>
                </div>
                <div style={{ flex: 1, minWidth: 200 }}>
                  <p
                    style={{
                      fontSize: 13.5,
                      lineHeight: 1.6,
                      color: "#475569",
                      margin: "0 0 8px",
                    }}
                  >
                    Show this QR to <b>receive</b> amount into your account,
                    or scan another player&apos;s QR to <b>send</b> amount
                    from your balance. Editing any player&apos;s amount is{" "}
                    <b>admin panel only</b> — players cannot edit amounts
                    here.
                  </p>
                  <button
                    className="btn-dark"
                    type="button"
                    onClick={() => openAuth("login")}
                  >
                    📷 Scan QR to Send Amount
                  </button>
                  <p
                    style={{ fontSize: 12, color: "#64748b", margin: "8px 0 0" }}
                  >
                    Guest mode — login to activate your personal QR.
                  </p>
                </div>
              </div>
            )}
          </div>
        </div>

        <FooterNav
          onResultChart={() => setChartOpen(true)}
          onFreeAccount={() =>
            user ? setTab("profile") : openAuth("signup")
          }
          onUserLogin={() => (user ? setTab("profile") : openAuth("login"))}
          onHowToPlay={() => setHowToOpen(true)}
          onApp={() =>
            setResultFlash("📱 Ending World Android App — coming soon.")
          }
        />
      </main>

      <DaySchedule
        declaredDrawAts={declaredDrawAts}
        settledStarts={settledStarts}
        nowMs={serverNow}
      />

      {user && (
        <div className="board" aria-label="Your account">
          <div className="board-head">
            <span>YOUR ACCOUNT — TEST MODE</span>
            <span className="badge dark">TEST MODE</span>
          </div>
          <div style={{ background: "#fff", padding: "14px 16px 18px" }}>
          <>
            {/* Amounts strip — the two amounts, always shown separately */}
            <div className="mt-3 grid grid-cols-2 gap-2">
              <div className="border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
                <p className="text-[11px] tracking-widest text-[var(--dim)]">
                  DEPOSIT AMOUNT (TEST)
                </p>
                <p className="mono text-2xl font-bold text-[var(--accent)]">
                  {inr(data?.myDepositBalance ?? user.depositBalance)}
                </p>
                <p className="text-[11px] font-bold text-[var(--danger)]">
                  Non-withdrawable — play only
                </p>
              </div>
              <div className="border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
                <p className="text-[11px] tracking-widest text-[var(--dim)]">
                  WINNING AMOUNT (TEST)
                </p>
                <p className="mono text-2xl font-bold text-[var(--win)]">
                  {inr(data?.myWinningBalance ?? user.winningBalance)}
                </p>
                <p className="text-[11px] text-[var(--dim)]">
                  Claimable above ₹150 · claim limit per 12 hrs shown in Wallet
                </p>
              </div>
            </div>

            {/* Account strip */}
            <div className="mt-2 flex items-stretch gap-2">
              <div className="flex-1 border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
                <p className="text-[11px] tracking-widest text-[var(--dim)]">
                  LOGGED IN AS
                </p>
                <p className="truncate text-sm font-semibold">
                  {user.name || user.phone}
                </p>
                <p className="mono truncate text-xs text-[var(--dim)]">
                  {user.phone}
                  {user.upiId ? ` · ${user.upiId}` : ""}
                </p>
              </div>
              <button
                type="button"
                aria-label="Log out"
                onClick={() => logout.mutate()}
                className="border border-[var(--border)] bg-[var(--surface)] px-3 text-sm text-[var(--dim)]"
              >
                Log out
              </button>
            </div>

            {/* Parts / tabs */}
            <nav
              aria-label="Sections"
              className="mt-3 grid grid-cols-[1.05fr_0.75fr_1.45fr_0.85fr_0.75fr] border border-[var(--border)] bg-[var(--surface)]"
            >
              {(
                [
                  ["dashboard", "Dashboard"],
                  ["wallet", "Wallet"],
                  ["notifications", "Notifications"],
                  ["profile", "Profile"],
                  ["about", "About"],
                ] as [Tab, string][]
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  aria-pressed={tab === key}
                  aria-label={
                    key === "notifications" && unreadCount > 0
                      ? `Notifications, ${unreadCount} unread`
                      : label
                  }
                  onClick={() => setTab(key)}
                  className={`relative px-1 py-2 text-xs font-bold sm:text-sm ${
                    tab === key
                      ? "bg-[var(--accent)] text-[var(--accent-ink)]"
                      : "text-[var(--dim)]"
                  }`}
                >
                  {label}
                  {key === "notifications" && unreadCount > 0 && (
                    <span className="mono absolute top-1 right-1 bg-[var(--danger)] px-1 text-[10px] font-bold text-white">
                      {unreadCount}
                    </span>
                  )}
                </button>
              ))}
            </nav>

            {tab === "dashboard" && (
              <>
                {/* My picks this draw */}
                <section
                  aria-label="My picks this draw"
                  className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-3 py-3"
                >
                  <h2 className="text-sm font-bold tracking-widest text-[var(--dim)]">
                    MY PICKS — DRAW {data?.drawId ?? "—"}
                  </h2>
                  {!data || allMyEntries.length === 0 ? (
                    <p className="mt-1 text-sm text-[var(--dim)]">
                      You have no entries in this draw yet. Tap a digit above
                      to buy an entry for {inr(BET)}.
                    </p>
                  ) : (
                    <ul className="mt-2 space-y-1">
                      {allMyEntries.map((m) => (
                        <li
                          key={`${m.game}-${m.digit}`}
                          className="flex items-center justify-between gap-2 text-sm"
                        >
                          <span>
                            {m.name} — Digit{" "}
                            <span className="mono text-base font-bold">
                              {m.digit}
                            </span>
                          </span>
                          <span className="mono text-[var(--dim)]">
                            {m.entries} {m.entries === 1 ? "entry" : "entries"}{" "}
                            · {inr(m.stake)} staked · wins {inr(m.stake * 2)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                <StatsSection
                  history={data?.history ?? []}
                  wallet={wallet.data}
                />

                <LastResultsSection
                  results={lastResults.data?.results ?? data?.history ?? []}
                  isLoading={lastResults.isPending}
                  loggedIn={!!user}
                />
              </>
            )}

            {tab === "wallet" && token && (
              <WalletPanel token={token} userUpi={user.upiId} />
            )}

            {tab === "notifications" && token && (
              <NotificationsPanel token={token} />
            )}

            {tab === "profile" && token && (
              <ProfilePanel
                token={token}
                user={user}
                onResetPassword={() => setResetOpen(true)}
                onLogout={() => logout.mutate()}
              />
            )}

            {tab === "about" && (
              <AboutPanel
                user={user}
                onResetPassword={() => setResetOpen(true)}
              />
            )}
          </>
          </div>
        </div>
      )}

      <p className="legal">
        TEST MODE — SIMULATED MONEY ONLY. No real payments, no live UPI
        payouts, no SMS. OTPs are shown on screen in test mode.
        <br />
        Purchase of lottery using this website is strictly prohibited in the
        states where lotteries are banned. You must be above 18 years to
        play.
        <br />
        © Ending World. All rights reserved.
      </p>


      {/* 1) Terms popup — first thing on every visit. */}
      {!termsAccepted && !termsDismissed && (
        <TermsModal
          onAccept={() => setTermsAccepted(true)}
          onBack={() => setTermsDismissed(true)}
        />
      )}

      {/* 2) Signup (first-time visitor) / Login (returning) popup.
          Optional: a guest can close it and browse the board. */}
      {termsAccepted && !user && authOpen && (
        <AuthModal
          initialMode={authMode}
          onLoggedIn={handleLoggedIn}
          onAdminUnlocked={props.onAdminUnlocked}
          onClose={() => {
            setAuthOpen(false);
            setAuthDismissed(true);
          }}
        />
      )}

      {/* Result Board overlay — digit tiles settle one by one. */}
      {resultBoard && (
        <ResultBoardOverlay
          drawId={resultBoard.drawId}
          results={resultBoard.results}
          onClose={() => setResultBoard(null)}
        />
      )}

      {/* Result Chart — last 100 results. */}
      {chartOpen && (
        <ResultChartModal
          results={lastResults.data?.results ?? data?.history ?? []}
          onClose={() => setChartOpen(false)}
        />
      )}

      {/* How to play. */}
      {howToOpen && <HowToPlayModal onClose={() => setHowToOpen(false)} />}

      {/* Password reset opened from the About page. */}
      {resetOpen && user && (
        <ResetPasswordModal
          initialPhone={user.phone}
          onClose={() => setResetOpen(false)}
        />
      )}
    </div>
  );
}

function ModalShell(props: {
  label: string;
  children: ReactNode;
  onClose?: () => void;
  narrow?: boolean;
}) {
  return (
    <div className="modal-veil open" role="presentation">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={props.label}
        className={`modal${props.narrow === false ? "" : " narrow"}`}
      >
        <header>
          <span>{props.label}</span>
          {props.onClose ? (
            <button type="button" aria-label="Close" onClick={props.onClose}>
              &times;
            </button>
          ) : (
            <span />
          )}
        </header>
        <div className="mbody">{props.children}</div>
      </div>
    </div>
  );
}


function TermsModal(props: { onAccept: () => void; onBack: () => void }) {
  return (
    <div className="modal-veil open" role="dialog" aria-modal="true" aria-label="Terms and conditions">
      <div className="modal narrow">
        <header>
          <span>TERMS &amp; CONDITIONS</span>
        </header>
        <div className="mbody">
          <p>
            <b>Ending World — Preview terms (to be discussed and finalised later).</b>
          </p>
          <p>
            • Players must be 18+. Play is not available where lotteries are banned.
            <br />
            • Draws every 30 minutes, 9:00 AM – 9:00 PM. Betting for the first 9:00 AM draw opens 8:33 AM.
            <br />
            • Ticket ₹11 per entry. Least-selected digit wins ₹100 flat per entry, credited to Winning Amount.
            <br />
            • Deposit Amount is playable but non-withdrawable; only Winning Amount can be claimed (above ₹150, max 5 claims / 12 hrs).
            <br />
            • This is a test build — all money shown is test money: no real payments, no live UPI payouts, no SMS.
          </p>
          <button className="btn-modal" type="button" onClick={props.onAccept}>
            Accept &amp; Continue
          </button>
          <button className="btn-modal plain" type="button" onClick={props.onBack}>
            Back — View Game Without Login
          </button>
        </div>
      </div>
    </div>
  );
}


function AuthModal(props: {
  initialMode: "signup" | "login";
  onLoggedIn: (token: string, user: SessionUser) => void;
  onAdminUnlocked: (token: string) => void;
  onClose: () => void;
}) {
  const [mode, setMode] = useState<"signup" | "login">(props.initialMode);
  // The modal can stay mounted while the opener asks for a different
  // mode (e.g. it auto-opened in signup mode after logout, then the
  // Login button is pressed): follow initialMode, not just the first one.
  useEffect(() => {
    setMode(props.initialMode);
  }, [props.initialMode]);
  const [showReset, setShowReset] = useState(false);
  // Set only when the server answers an OTP verification with a grant
  // instead of a player session (the admin number). No other login ever
  // reaches the choice step, and nothing on screen leads to it. The
  // profile carries any first-time signup fields, used only if the
  // player side is chosen and the account is created then.
  const [adminGrant, setAdminGrant] = useState("");
  const [adminProfile, setAdminProfile] = useState({
    name: "",
    upiId: "",
    password: "",
  });
  const [adminStep, setAdminStep] = useState<"choice" | "password">(
    "choice",
  );

  const handleGrant = (
    grant: string,
    profile: { name: string; upiId: string; password: string },
  ) => {
    setAdminGrant(grant);
    setAdminProfile(profile);
    setAdminStep("choice");
  };

  const title = showReset
    ? "RESET PASSWORD"
    : adminGrant
      ? adminStep === "choice"
        ? "YOUR NUMBER IS VERIFIED ✅"
        : "ADMIN PASSWORD"
      : mode === "signup"
        ? "SIGN UP — FIRST TIME"
        : "WELCOME BACK — LOGIN";

  return (
    <div className="modal-veil open" role="dialog" aria-modal="true" aria-label="Login or sign up">
      <div className="modal narrow">
        <header>
          <span>{title}</span>
          <button type="button" aria-label="Close" onClick={props.onClose}>
            &times;
          </button>
        </header>
        <div className="mbody mform">
          <p style={{ margin: 0 }}>
            Login is <b>optional</b> for viewing — but to play &amp; pay you must login.
          </p>
          {showReset ? (
            <ResetPasswordFlow onBack={() => setShowReset(false)} />
          ) : adminGrant && adminStep === "choice" ? (
            <AdminChoiceStep
              grant={adminGrant}
              profile={adminProfile}
              onLoggedIn={props.onLoggedIn}
              onAdminChosen={() => setAdminStep("password")}
              onCancel={() => setAdminGrant("")}
            />
          ) : adminGrant ? (
            <AdminPasswordStep
              grant={adminGrant}
              onUnlocked={props.onAdminUnlocked}
              onCancel={() => setAdminStep("choice")}
            />
          ) : (
            <>
              {/* Approved spinning poker-table login animation (fast,
                  ~2.2s): table spins in, cards deal and flip, then the
                  login card rises in the lower half. */}
              <PokerTableIntro />
              <div className="ew-login-rise" style={{ animationDelay: "1.3s" }}>
                <div className="tabs">
                  <button
                    type="button"
                    className={mode === "signup" ? "on" : ""}
                    onClick={() => setMode("signup")}
                  >
                    Sign Up — First Time
                  </button>
                  <button
                    type="button"
                    className={mode === "login" ? "on" : ""}
                    onClick={() => setMode("login")}
                  >
                    Login
                  </button>
                </div>
                {mode === "signup" ? (
                  <SignupForm
                    onLoggedIn={props.onLoggedIn}
                    onAdminGrant={handleGrant}
                    onSwitchToLogin={() => setMode("login")}
                  />
                ) : (
                  <LoginForm
                    onLoggedIn={props.onLoggedIn}
                    onAdminGrant={handleGrant}
                    onSwitchToSignup={() => setMode("signup")}
                    onForgotPassword={() => setShowReset(true)}
                  />
                )}
              </div>
              {/* Login is optional: a guest can go back and browse the board. */}
              <button
                type="button"
                onClick={props.onClose}
                className="btn-modal plain"
              >
                ← Back — View Game Without Login
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}


// The post-OTP choice, shown ONLY for the admin number: the server has
// verified the OTP and returned a one-time grant instead of a session.
// "Open Player Side" exchanges the grant for a normal player session —
// no password — and the player dashboard opens. "Open Admin Panel"
// moves on to the admin password step. Any other number never sees
// this screen: it goes straight to the player dashboard.
function AdminChoiceStep(props: {
  grant: string;
  profile: { name: string; upiId: string; password: string };
  onLoggedIn: (token: string, user: SessionUser) => void;
  onAdminChosen: () => void;
  onCancel: () => void;
}) {
  const [error, setError] = useState("");

  const openPlayer = useMutation({
    mutationFn: async () =>
      await api.openPlayerSide({ grant: props.grant, ...props.profile }),
    onSuccess: (res) => props.onLoggedIn(res.token, res.user),
    onError: (e) =>
      setError(e instanceof Error ? e.message : "Login failed. Try again."),
  });

  return (
    <div>
      <p style={{ margin: 0 }}>
        Your admin number is verified. Which side do you want to open?{" "}
        <small style={{ color: "#64748b" }}>
          (Shown only for the admin number — all other players go straight to
          the Player site.)
        </small>
      </p>
      <button
        className="choicebtn"
        type="button"
        disabled={openPlayer.isPending}
        onClick={() => openPlayer.mutate()}
      >
        🎮 Open Player Side
        <small>Play the game, see your balance, pay &amp; bet</small>
      </button>
      <button
        className="choicebtn admin"
        type="button"
        onClick={props.onAdminChosen}
      >
        🛠 Open Admin Panel
        <small>Manage game money &amp; player accounts — admin password required</small>
      </button>
      <button className="btn-modal plain" type="button" onClick={props.onCancel}>
        ← Back — View Game Without Login
      </button>
      {error && (
        <p role="alert" style={{ fontWeight: 800, color: "#b91c1c", margin: "10px 0 0" }}>
          {error}
        </p>
      )}
    </div>
  );
}


// The admin password step of the hidden admin entry. It appears only
// after the server has verified the admin number's OTP, returned a
// one-time grant, and the admin panel was picked on the choice screen.
// The password typed here is only sent to the server, which checks it
// and answers pass/fail — it is never stored, compared, or shown
// anywhere in the client.
function AdminPasswordStep(props: {
  grant: string;
  onUnlocked: (token: string) => void;
  onCancel: () => void;
}) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");

  const submit = useMutation({
    mutationFn: async () =>
      await api.adminPasswordLogin({ grant: props.grant, password }),
    onSuccess: (res) => {
      setError("");
      setPassword("");
      props.onUnlocked(res.token);
    },
    onError: (e) => {
      setPassword("");
      setError(e instanceof Error ? e.message : "Login failed. Try again.");
    },
  });

  return (
    <div>
      <p style={{ margin: 0 }}>
        You chose the admin panel. Enter the admin password to open it —
        it is checked on the server.
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!password) {
            setError("Enter the admin password.");
            return;
          }
          setError("");
          submit.mutate();
        }}
      >
        <label htmlFor="ap-password">Admin password</label>
        <input
          id="ap-password"
          name="password"
          type="password"
          autoComplete="off"
          placeholder="Admin password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <button
          type="submit"
          disabled={submit.isPending}
          className="btn-modal"
        >
          {submit.isPending ? "Checking…" : "Open admin console"}
        </button>
        <button
          type="button"
          onClick={props.onCancel}
          className="btn-modal plain"
        >
          Back
        </button>
      </form>
      {error && (
        <p role="alert" style={{ fontWeight: 800, color: "#b91c1c", margin: "10px 0 0" }}>
          {error}
        </p>
      )}
    </div>
  );
}


const inputCls =
  "mt-1 w-full border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2";
const labelCls = "mt-3 block text-sm text-[var(--dim)]";

function SignupForm(props: {
  onLoggedIn: (token: string, user: SessionUser) => void;
  onAdminGrant: (
    grant: string,
    profile: { name: string; upiId: string; password: string },
  ) => void;
  onSwitchToLogin: () => void;
}) {
  const [step, setStep] = useState<"details" | "otp">("details");
  const [phone, setPhone] = useState("");
  const [name, setName] = useState("");
  const [upiId, setUpiId] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [demoCode, setDemoCode] = useState("");
  const [error, setError] = useState("");

  const requestOtp = useMutation({
    mutationFn: async () => await api.requestOtp({ phone }),
    onSuccess: (res) => {
      setDemoCode(res.demoCode);
      setStep("otp");
      setError("");
    },
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
  });
  const verifyOtp = useMutation({
    mutationFn: async () =>
      await api.verifyOtp({ phone, code, name, upiId, password }),
    onSuccess: (res) => {
      // The server decides: a player session for ordinary numbers, a
      // grant (and the choice screen) for the one admin number.
      if (res.kind === "admin")
        props.onAdminGrant(res.grant, { name, upiId, password });
      else props.onLoggedIn(res.token, res.user);
    },
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
  });

  return (
    <div>
      <h2 className="text-lg font-bold">Sign up — first time here</h2>
      <p className="mt-1 text-sm text-[var(--dim)]">
        Create your test account with your mobile number. Test mode: no SMS
        is sent, the OTP appears on this screen.
      </p>
      {step === "details" ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!/^[6-9]\d{9}$/.test(phone.trim())) {
              setError("Enter a valid 10-digit Indian mobile number.");
              return;
            }
            if (!name.trim()) {
              setError("Enter your name.");
              return;
            }
            const upi = upiId.trim();
            if (upi && !/^[\w.\-]{2,}@[a-zA-Z]{2,}$/.test(upi)) {
              setError(
                "That UPI ID doesn't look right — it should look like name@okhdfcbank. Fix it, or clear the field: it's optional.",
              );
              return;
            }
            if (password.length < 4) {
              setError("Create a password of at least 4 characters.");
              return;
            }
            setError("");
            requestOtp.mutate();
          }}
        >
          <label htmlFor="su-phone" className={labelCls}>
            Mobile number
          </label>
          <input
            id="su-phone"
            name="phone"
            inputMode="numeric"
            autoComplete="tel"
            placeholder="98765 43210"
            value={phone}
            onChange={(e) => setPhone(e.target.value.replace(/\s/g, ""))}
            className={`mono ${inputCls} text-lg`}
          />
          <label htmlFor="su-name" className={labelCls}>
            Your name
          </label>
          <input
            id="su-name"
            name="name"
            autoComplete="name"
            placeholder="e.g. Rahul Sharma"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className={inputCls}
          />
          <label htmlFor="su-upi" className={labelCls}>
            UPI ID for test withdrawals (optional)
          </label>
          <input
            id="su-upi"
            name="upiId"
            autoComplete="off"
            placeholder="name@okhdfcbank"
            value={upiId}
            onChange={(e) => setUpiId(e.target.value)}
            className={`mono ${inputCls}`}
          />
          <label htmlFor="su-password" className={labelCls}>
            Create a password
          </label>
          <input
            id="su-password"
            name="password"
            type="password"
            autoComplete="new-password"
            placeholder="At least 4 characters"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className={inputCls}
          />
          <button
            type="submit"
            disabled={requestOtp.isPending}
            className="mt-3 w-full bg-[var(--accent)] px-3 py-2 font-bold text-[var(--accent-ink)] disabled:opacity-50"
          >
            {requestOtp.isPending ? "Sending…" : "Get test OTP to verify"}
          </button>
        </form>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!/^\d{6}$/.test(code.trim())) {
              setError("Enter the 6-digit OTP shown below.");
              return;
            }
            setError("");
            verifyOtp.mutate();
          }}
        >
          <p className="mono mt-2 border border-dashed border-[var(--accent)] px-3 py-2 text-center text-lg font-bold text-[var(--accent)]">
            TEST OTP for {phone}: {demoCode}
          </p>
          <label htmlFor="su-otp" className={labelCls}>
            Enter OTP to create your account
          </label>
          <input
            id="su-otp"
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder="6-digit code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            className={`mono ${inputCls} text-lg tracking-widest`}
          />
          <button
            type="submit"
            disabled={verifyOtp.isPending}
            className="mt-3 w-full bg-[var(--accent)] px-3 py-2 font-bold text-[var(--accent-ink)] disabled:opacity-50"
          >
            {verifyOtp.isPending ? "Verifying…" : "Verify & create account"}
          </button>
          <button
            type="button"
            onClick={() => {
              setStep("details");
              setCode("");
              setError("");
            }}
            className="mt-2 w-full border border-[var(--border)] px-3 py-2 text-sm text-[var(--dim)]"
          >
            Edit details
          </button>
        </form>
      )}
      {error && (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      )}
      <p className="mt-3 text-center text-sm text-[var(--dim)]">
        Already have an account?{" "}
        <button
          type="button"
          onClick={props.onSwitchToLogin}
          className="font-bold text-[var(--accent)] underline"
        >
          Log in
        </button>
      </p>
    </div>
  );
}

function LoginForm(props: {
  onLoggedIn: (token: string, user: SessionUser) => void;
  onAdminGrant: (
    grant: string,
    profile: { name: string; upiId: string; password: string },
  ) => void;
  onSwitchToSignup: () => void;
  onForgotPassword: () => void;
}) {
  const [method, setMethod] = useState<"otp" | "password">("otp");
  const [step, setStep] = useState<"phone" | "otp">("phone");
  const [phone, setPhone] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [demoCode, setDemoCode] = useState("");
  const [error, setError] = useState("");

  const requestOtp = useMutation({
    mutationFn: async () => await api.requestOtp({ phone }),
    onSuccess: (res) => {
      setDemoCode(res.demoCode);
      setStep("otp");
      setError("");
    },
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
  });
  const verifyOtp = useMutation({
    mutationFn: async () =>
      await api.verifyOtp({ phone, code, name: "", upiId: "", password: "" }),
    onSuccess: (res) => {
      // The server decides: a player session for ordinary numbers, a
      // grant (and the choice screen) for the one admin number.
      if (res.kind === "admin")
        props.onAdminGrant(res.grant, { name: "", upiId: "", password: "" });
      else props.onLoggedIn(res.token, res.user);
    },
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
  });
  const passwordLogin = useMutation({
    mutationFn: async () => await api.loginWithPassword({ phone, password }),
    onSuccess: (res) => props.onLoggedIn(res.token, res.user),
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
  });

  return (
    <div>
      <h2 className="text-lg font-bold">Log in — welcome back</h2>
      <p className="mt-1 text-sm text-[var(--dim)]">
        Log in on every visit to open your dashboard. Test mode: no SMS is
        sent, the OTP appears on this screen.
      </p>

      <div className="mt-3 grid grid-cols-2 border border-[var(--border)]">
        <button
          type="button"
          aria-pressed={method === "otp"}
          onClick={() => {
            setMethod("otp");
            setError("");
          }}
          className={`px-2 py-2 text-sm font-bold ${method === "otp" ? "bg-[var(--accent)] text-[var(--accent-ink)]" : "text-[var(--dim)]"}`}
        >
          Login with OTP
        </button>
        <button
          type="button"
          aria-pressed={method === "password"}
          onClick={() => {
            setMethod("password");
            setError("");
          }}
          className={`px-2 py-2 text-sm font-bold ${method === "password" ? "bg-[var(--accent)] text-[var(--accent-ink)]" : "text-[var(--dim)]"}`}
        >
          Login with password
        </button>
      </div>

      {method === "otp" && step === "phone" && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!/^[6-9]\d{9}$/.test(phone.trim())) {
              setError("Enter a valid 10-digit Indian mobile number.");
              return;
            }
            setError("");
            requestOtp.mutate();
          }}
        >
          <label htmlFor="li-phone" className={labelCls}>
            Mobile number
          </label>
          <input
            id="li-phone"
            name="phone"
            inputMode="numeric"
            autoComplete="tel"
            placeholder="98765 43210"
            value={phone}
            onChange={(e) => setPhone(e.target.value.replace(/\s/g, ""))}
            className={`mono ${inputCls} text-lg`}
          />
          <button
            type="submit"
            disabled={requestOtp.isPending}
            className="mt-3 w-full bg-[var(--accent)] px-3 py-2 font-bold text-[var(--accent-ink)] disabled:opacity-50"
          >
            {requestOtp.isPending ? "Sending…" : "Get test OTP"}
          </button>
        </form>
      )}

      {method === "otp" && step === "otp" && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!/^\d{6}$/.test(code.trim())) {
              setError("Enter the 6-digit OTP shown below.");
              return;
            }
            setError("");
            verifyOtp.mutate();
          }}
        >
          <p className="mono mt-2 border border-dashed border-[var(--accent)] px-3 py-2 text-center text-lg font-bold text-[var(--accent)]">
            TEST OTP for {phone}: {demoCode}
          </p>
          <label htmlFor="li-otp" className={labelCls}>
            Enter OTP
          </label>
          <input
            id="li-otp"
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder="6-digit code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            className={`mono ${inputCls} text-lg tracking-widest`}
          />
          <button
            type="submit"
            disabled={verifyOtp.isPending}
            className="mt-3 w-full bg-[var(--accent)] px-3 py-2 font-bold text-[var(--accent-ink)] disabled:opacity-50"
          >
            {verifyOtp.isPending ? "Verifying…" : "Verify & log in"}
          </button>
          <button
            type="button"
            onClick={() => {
              setStep("phone");
              setCode("");
              setError("");
            }}
            className="mt-2 w-full border border-[var(--border)] px-3 py-2 text-sm text-[var(--dim)]"
          >
            Use a different number
          </button>
        </form>
      )}

      {method === "password" && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!/^[6-9]\d{9}$/.test(phone.trim())) {
              setError("Enter a valid 10-digit Indian mobile number.");
              return;
            }
            if (!password) {
              setError("Enter your password.");
              return;
            }
            setError("");
            passwordLogin.mutate();
          }}
        >
          <label htmlFor="lp-phone" className={labelCls}>
            Mobile number
          </label>
          <input
            id="lp-phone"
            name="phone"
            inputMode="numeric"
            autoComplete="tel"
            placeholder="98765 43210"
            value={phone}
            onChange={(e) => setPhone(e.target.value.replace(/\s/g, ""))}
            className={`mono ${inputCls} text-lg`}
          />
          <label htmlFor="lp-password" className={labelCls}>
            Password
          </label>
          <input
            id="lp-password"
            name="password"
            type="password"
            autoComplete="current-password"
            placeholder="Your password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className={inputCls}
          />
          <button
            type="submit"
            disabled={passwordLogin.isPending}
            className="mt-3 w-full bg-[var(--accent)] px-3 py-2 font-bold text-[var(--accent-ink)] disabled:opacity-50"
          >
            {passwordLogin.isPending ? "Logging in…" : "Log in"}
          </button>
        </form>
      )}

      {error && (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      )}

      <p className="mt-3 text-center text-sm">
        <button
          type="button"
          onClick={props.onForgotPassword}
          className="font-bold text-[var(--accent)] underline"
        >
          Forgot password? Reset password
        </button>
      </p>
      <p className="mt-2 text-center text-sm text-[var(--dim)]">
        New here?{" "}
        <button
          type="button"
          onClick={props.onSwitchToSignup}
          className="font-bold text-[var(--accent)] underline"
        >
          Sign up
        </button>
      </p>
    </div>
  );
}

function ResetPasswordFlow(props: {
  initialPhone?: string;
  onBack?: () => void;
  onClose?: () => void;
}) {
  const [step, setStep] = useState<"phone" | "otp" | "done">("phone");
  const [phone, setPhone] = useState(props.initialPhone ?? "");
  const [code, setCode] = useState("");
  const [demoCode, setDemoCode] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [error, setError] = useState("");

  const requestOtp = useMutation({
    mutationFn: async () => await api.requestOtp({ phone }),
    onSuccess: (res) => {
      setDemoCode(res.demoCode);
      setStep("otp");
      setError("");
    },
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
  });
  const reset = useMutation({
    mutationFn: async () =>
      await api.resetPassword({ phone, code, newPassword }),
    onSuccess: () => {
      setStep("done");
      setError("");
    },
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
  });

  return (
    <div>
      <h2 className="text-lg font-bold">Reset password</h2>
      <p className="mt-1 text-sm text-[var(--dim)]">
        Enter your registered mobile number, verify the test OTP shown on
        screen, and set a new password. Test mode: no SMS is sent.
      </p>

      {step === "phone" && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!/^[6-9]\d{9}$/.test(phone.trim())) {
              setError("Enter a valid 10-digit Indian mobile number.");
              return;
            }
            setError("");
            requestOtp.mutate();
          }}
        >
          <label htmlFor="rp-phone" className={labelCls}>
            Registered mobile number
          </label>
          <input
            id="rp-phone"
            name="phone"
            inputMode="numeric"
            autoComplete="tel"
            placeholder="98765 43210"
            value={phone}
            onChange={(e) => setPhone(e.target.value.replace(/\s/g, ""))}
            className={`mono ${inputCls} text-lg`}
          />
          <button
            type="submit"
            disabled={requestOtp.isPending}
            className="mt-3 w-full bg-[var(--accent)] px-3 py-2 font-bold text-[var(--accent-ink)] disabled:opacity-50"
          >
            {requestOtp.isPending ? "Sending…" : "Get test OTP"}
          </button>
        </form>
      )}

      {step === "otp" && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!/^\d{6}$/.test(code.trim())) {
              setError("Enter the 6-digit OTP shown below.");
              return;
            }
            if (newPassword.length < 4) {
              setError("New password must be at least 4 characters.");
              return;
            }
            setError("");
            reset.mutate();
          }}
        >
          <p className="mono mt-2 border border-dashed border-[var(--accent)] px-3 py-2 text-center text-lg font-bold text-[var(--accent)]">
            TEST OTP for {phone}: {demoCode}
          </p>
          <label htmlFor="rp-otp" className={labelCls}>
            Enter OTP
          </label>
          <input
            id="rp-otp"
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder="6-digit code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            className={`mono ${inputCls} text-lg tracking-widest`}
          />
          <label htmlFor="rp-new-password" className={labelCls}>
            New password
          </label>
          <input
            id="rp-new-password"
            name="newPassword"
            type="password"
            autoComplete="new-password"
            placeholder="At least 4 characters"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            className={inputCls}
          />
          <button
            type="submit"
            disabled={reset.isPending}
            className="mt-3 w-full bg-[var(--accent)] px-3 py-2 font-bold text-[var(--accent-ink)] disabled:opacity-50"
          >
            {reset.isPending ? "Resetting…" : "Reset password"}
          </button>
          <button
            type="button"
            onClick={() => {
              setStep("phone");
              setCode("");
              setError("");
            }}
            className="mt-2 w-full border border-[var(--border)] px-3 py-2 text-sm text-[var(--dim)]"
          >
            Start over
          </button>
        </form>
      )}

      {step === "done" && (
        <div className="mt-3">
          <p className="border border-[var(--win)] bg-[var(--surface-2)] px-3 py-2 text-sm font-bold text-[var(--win)]">
            Password reset successful. You can now log in with your new
            password, or with OTP as before.
          </p>
        </div>
      )}

      {error && (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
          {error}
        </p>
      )}

      {(props.onBack || props.onClose) && (
        <button
          type="button"
          onClick={() => (props.onBack ? props.onBack() : props.onClose?.())}
          className="mt-3 w-full border border-[var(--border)] px-3 py-2 text-sm text-[var(--dim)]"
        >
          {step === "done" ? "Done" : "Back"}
        </button>
      )}
    </div>
  );
}

function ResetPasswordModal(props: {
  initialPhone: string;
  onClose: () => void;
}) {
  return (
    <ModalShell label="Reset password">
      <ResetPasswordFlow
        initialPhone={props.initialPhone}
        onClose={props.onClose}
      />
    </ModalShell>
  );
}

function StatsSection(props: { history: RoundSummary[]; wallet?: Wallet }) {
  const played = props.history.filter((r) => r.myStake > 0);
  const roundsPlayed = played.length;
  const roundsWon = played.filter((r) => r.myReturn > 0).length;
  const stakedRecent = played.reduce((a, r) => a + r.myStake, 0);
  const returnedRecent = played.reduce((a, r) => a + r.myReturn, 0);

  const txns = props.wallet?.txns ?? [];
  const deposited = txns
    .filter((t) => t.kind === "topup")
    .reduce((a, t) => a + t.amount, 0);
  const wagered = txns
    .filter((t) => t.kind === "bet")
    .reduce((a, t) => a + Math.abs(t.amount), 0);
  const won = txns
    .filter((t) => t.kind === "win")
    .reduce((a, t) => a + t.amount, 0);
  const withdrawn = txns
    .filter((t) => t.kind === "withdraw")
    .reduce((a, t) => a + Math.abs(t.amount), 0);

  const cells: [string, string][] = [
    ["ROUNDS PLAYED (RECENT)", String(roundsPlayed)],
    ["ROUNDS WON (RECENT)", String(roundsWon)],
    [
      "WIN RATE (RECENT)",
      roundsPlayed > 0
        ? `${Math.round((roundsWon / roundsPlayed) * 100)}%`
        : "—",
    ],
    ["NET (RECENT ROUNDS)", `${returnedRecent - stakedRecent >= 0 ? "+" : "−"}${inr(Math.abs(returnedRecent - stakedRecent))}`],
    ["TOTAL DEPOSITED (TEST)", inr(deposited)],
    ["TOTAL WAGERED", inr(wagered)],
    ["TOTAL WON (₹100 WINS)", inr(won)],
    ["TOTAL CLAIMED FROM WINNINGS (TEST)", inr(withdrawn)],
  ];

  return (
    <section
      aria-label="My stats"
      className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-3 py-3"
    >
      <h2 className="text-sm font-bold tracking-widest text-[var(--dim)]">
        MY STATS
      </h2>
      <div className="mt-2 grid grid-cols-2 gap-2">
        {cells.map(([label, value]) => (
          <div
            key={label}
            className="border border-[var(--border)] bg-[var(--surface-2)] px-2 py-2"
          >
            <p className="text-[10px] tracking-widest text-[var(--dim)]">
              {label}
            </p>
            <p className="mono mt-0.5 text-base font-bold">{value}</p>
          </div>
        ))}
      </div>
      <p className="mt-2 text-xs text-[var(--dim)]">
        Recent-round stats cover the rounds listed below; wallet totals cover
        your latest statement entries in Wallet.
      </p>
    </section>
  );
}

function AboutPanel(props: {
  user: SessionUser;
  onResetPassword: () => void;
}) {
  return (
    <div className="mt-3 space-y-3">
      <section
        aria-label="About the game"
        className="border border-[var(--border)] bg-[var(--surface)] px-4 py-4"
      >
        <h2 className="text-base font-bold">About Number Game 0–9</h2>
        <p className="mt-1 text-sm text-[var(--dim)]">
          Number Game 0–9 is a numbers game with three games — 7 SANGAM,
          7 CHETAK and 7 SUPER. Every draw, players buy entries on digits
          from 0 to 9 in any game. When the draw closes, the digit with
          the fewest entries wins in each game — so the winning move is to
          pick the digit everyone else is ignoring. Every entry on the
          winning digit is paid back at ₹100 flat per winning entry into the player's Winning Amount.
        </p>
        <p className="mt-2 text-sm text-[var(--dim)]">
          This build is a test-mode demo: all money is simulated, top-ups and
          withdrawals are fake test transactions, and no real payment, live
          UPI payout, or SMS is involved.
        </p>
      </section>

      <section
        aria-label="How to play"
        className="border border-[var(--border)] bg-[var(--surface)] px-4 py-4 text-sm text-[var(--dim)]"
      >
        <h2 className="font-bold text-[var(--text)]">How to play</h2>
        <ol className="mt-1 list-decimal space-y-1 pl-5">
          <li>Deposit test money from Wallet — ₹50 to ₹50,000 per deposit, into your Deposit Amount.</li>
          <li>
            On the Dashboard, set your bet amount (multiples of ₹11), then
            tap a digit to buy that many ₹11 entries. Tap again for more,
            and play as many digits as you like.
          </li>
          <li>Draws happen every 30 minutes, 09:00 AM – 09:00 PM IST. Betting locks 2 minutes before each draw, and the result shows for 3 minutes after the draw.</li>
          <li>If your digit wins, ₹100 per winning entry lands in your Winning Amount instantly.</li>
          <li>Claim your Winning Amount to your UPI ID from Wallet — claims open above ₹150, up to your claim limit in 12 hours (5 by default — the exact limit for your account is shown in Wallet).</li>
        </ol>
      </section>

      <section
        aria-label="Game rules"
        className="border border-[var(--border)] bg-[var(--surface)] px-4 py-4 text-sm text-[var(--dim)]"
      >
        <h2 className="font-bold text-[var(--text)]">Rules</h2>
        <ul className="mt-1 list-disc space-y-1 pl-5">
          <li>Each draw: 25 minutes of betting, 2 minutes locked, then the result shows for 3 minutes. Draws run 09:00 AM – 09:00 PM IST only.</li>
          <li>One entry costs {inr(BET)}. Stakes are taken from your Deposit Amount first, then from your Winning Amount. You can buy entries on as many digits as you like, more than once.</li>
          <li>The digit with the fewest entries wins. Digits with no entries can't win. Ties: lowest total staked, then smallest digit.</li>
          <li>Every entry on the winning digit gets ₹100 back into your Winning Amount, instantly.</li>
          <li>Your money is split in two: Deposit Amount (from deposits — playable, but never withdrawable, no matter how large) and Winning Amount (from wins — the only money you can claim).</li>
          <li>Claims: your Winning Amount must be more than ₹150, and you can claim at most 5 times in any 12 hours.</li>
          <li>A simulated crowd also plays each draw, so the counts are a real contest even when you play alone.</li>
        </ul>
      </section>

      <section
        aria-label="Account and password"
        className="border border-[var(--border)] bg-[var(--surface)] px-4 py-4"
      >
        <h2 className="text-base font-bold">Account &amp; password</h2>
        <p className="mono mt-1 text-sm text-[var(--dim)]">
          {props.user.phone}
          {props.user.name ? ` · ${props.user.name}` : ""}
          {props.user.upiId ? ` · ${props.user.upiId}` : ""}
        </p>
        <p className="mt-1 text-sm text-[var(--dim)]">
          {props.user.hasPassword
            ? "You have a password set. You can log in with OTP or with your password."
            : "You don't have a password set yet. Resetting below lets you set one — verify with the test OTP."}
        </p>
        <button
          type="button"
          onClick={props.onResetPassword}
          className="mt-3 w-full border border-[var(--accent)] px-3 py-2 font-bold text-[var(--accent)]"
        >
          Reset password
        </button>
        <p className="mt-2 text-xs text-[var(--dim)]">
          Password reset is also available from the login popup — tap
          "Forgot password? Reset password" there. Name and UPI ID can be
          edited in the Profile section.
        </p>
      </section>
    </div>
  );
}

function ResultBanner({ result }: { result: RoundSummary }) {
  return (
    <div className="mt-3 border border-[var(--win)] bg-[var(--surface-2)] px-3 py-2">
      <p className="text-sm">
        Winning digit{" "}
        <span className="mono text-xl font-bold text-[var(--win)]">
          {result.finalDigit}
        </span>{" "}
        — {result.totalEntries} entries, pool {inr(result.totalPool)}, paid
        out {inr(result.payoutTotal)}.
      </p>
      {result.myReturn > 0 ? (
        <p className="mono mt-1 text-base font-bold text-[var(--win)]">
          Congratulations! You won {inr(result.myReturn)} — credited to your
          Winning Amount.
        </p>
      ) : result.myStake > 0 ? (
        <p className="mt-1 text-sm text-[var(--dim)]">
          Your entries staked {inr(result.myStake)} this round — no win this
          time.
        </p>
      ) : null}
    </div>
  );
}

function RoundRow({ r, loggedIn }: { r: RoundSummary; loggedIn: boolean }) {
  const minCount = Math.min(...r.counts.filter((c) => c >= 1), Infinity);
  return (
    <li className="border border-[var(--border)] bg-[var(--surface)] px-3 py-2">
      <div className="flex items-center justify-between gap-2">
        <p className="mono text-sm font-bold">
          {GAME_NAMES[r.game] ?? r.game} · Draw #{r.id}
        </p>
        <p className="text-sm">
          Result{" "}
          <span className="mono text-lg font-bold text-[var(--win)]">
            {r.finalDigit}
          </span>
        </p>
      </div>
      <p className="mono mt-1 text-xs text-[var(--dim)]">
        {r.counts
          .map((c, d) => `${d}:${c}${c === minCount && c >= 1 ? "*" : ""}`)
          .join("  ")}
      </p>
      <p className="mt-1 text-xs text-[var(--dim)]">
        {r.totalEntries} entries · pool {inr(r.totalPool)} · paid{" "}
        {inr(r.payoutTotal)}
      </p>
      {loggedIn && r.myStake > 0 && (
        <p
          className={`mono mt-1 text-sm font-bold ${r.myNet >= 0 ? "text-[var(--win)]" : "text-[var(--danger)]"}`}
        >
          You: staked {inr(r.myStake)} · got {inr(r.myReturn)} · net{" "}
          {r.myNet >= 0 ? "+" : "−"}
          {inr(Math.abs(r.myNet))}
        </p>
      )}
    </li>
  );
}

function LastResultRow({
  r,
  loggedIn,
}: {
  r: LastResultItem;
  loggedIn: boolean;
}) {
  const resultTime = r.settledAt ?? r.startsAt;
  const played = loggedIn && r.myStake > 0;
  const won = played && r.myReturn > 0;
  const lost = played && r.myReturn === 0;
  return (
    <li className="border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="mono text-sm font-bold">
            Draw #{r.id}
            <span className="ml-2 text-xs font-normal text-[var(--dim)]">
              {dateTimeOf(resultTime)} · {timeOf(resultTime)}
            </span>
          </p>
          <p className="mt-0.5 text-xs text-[var(--dim)]">
            {r.totalEntries} entries · Pool {inr(r.totalPool)}
            {r.payoutTotal > 0 ? ` · Paid out ${inr(r.payoutTotal)}` : ""}
          </p>
        </div>
        <div className="shrink-0 text-center">
          <p className="text-[10px] tracking-widest text-[var(--dim)]">
            WINNING DIGIT
          </p>
          <p className="mono text-2xl leading-none font-bold text-[var(--win)]">
            {r.finalDigit ?? "—"}
          </p>
        </div>
      </div>

      {loggedIn ? (
        played ? (
          <div
            className={`mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 border px-2 py-1.5 text-xs ${
              won
                ? "border-[var(--win)] bg-[var(--surface-2)]"
                : "border-[var(--border)] bg-[var(--surface-2)]"
            }`}
          >
            <span
              className={`mono font-bold tracking-wider ${won ? "text-[var(--win)]" : "text-[var(--danger)]"}`}
            >
              {won ? "✓ YOU WON" : "✕ YOU LOST"}
            </span>
            <span className="mono text-[var(--dim)]">
              Staked {inr(r.myStake)}
            </span>
            <span className="mono">
              Payout{" "}
              <span className={won ? "font-bold text-[var(--win)]" : ""}>
                {inr(r.myReturn)}
              </span>
            </span>
            <span
              className={`mono font-bold ${r.myNet >= 0 ? "text-[var(--win)]" : "text-[var(--danger)]"}`}
            >
              Net {r.myNet >= 0 ? "+" : "−"}
              {inr(Math.abs(r.myNet))}
            </span>
            {lost && (
              <span className="text-[var(--dim)]">No payout this round</span>
            )}
          </div>
        ) : (
          <p className="mt-2 text-xs text-[var(--dim)]">
            You didn't play this round — no stake, no payout.
          </p>
        )
      ) : null}

      <p className="mono mt-1.5 text-[11px] text-[var(--dim)]">
        {r.counts
          .map((c, d) => `${d}:${c}`)
          .join("  ")}
      </p>
    </li>
  );
}

function LastResultsSection(props: {
  results: LastResultItem[];
  isLoading: boolean;
  loggedIn: boolean;
}) {
  const count = props.results.length;
  return (
    <section id="last-results" aria-label="Last results" className="mt-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-bold tracking-widest text-[var(--dim)]">
          LAST RESULTS
        </h2>
        <span className="mono border border-[var(--border)] bg-[var(--surface)] px-2 py-0.5 text-[11px] font-bold text-[var(--dim)]">
          {count} / 100 · NEWEST FIRST
        </span>
      </div>
      <p className="mt-1 text-xs text-[var(--dim)]">
        Keeps exactly the last 100 results. When result 101 arrives, the
        oldest result is removed automatically — one by one — so this list
        never holds more than 100.
      </p>

      {props.isLoading && count === 0 ? (
        <p className="mt-2 border border-[var(--border)] bg-[var(--surface)] px-3 py-3 text-sm text-[var(--dim)]">
          Loading last results…
        </p>
      ) : count === 0 ? (
        <p className="mt-2 border border-[var(--border)] bg-[var(--surface)] px-3 py-3 text-sm text-[var(--dim)]">
          No settled draws yet — the first result lands at the next 30-minute draw (09:00 AM – 09:00 PM IST). Results will appear here, newest first.
        </p>
      ) : (
        <>
          <div className="mt-2 max-h-[720px] overflow-y-auto pr-0.5">
            <ul className="space-y-2">
              {props.results.map((r) => (
                <LastResultRow key={r.id} r={r} loggedIn={props.loggedIn} />
              ))}
            </ul>
          </div>
          <p className="mt-2 text-center text-[11px] text-[var(--dim)]">
            {count === 100
              ? "Showing the latest 100 results — the next new result will remove the oldest one at the bottom."
              : `Showing ${count} result${count === 1 ? "" : "s"} — up to 100 are kept here.`}
          </p>
        </>
      )}
    </section>
  );
}

function DigitGrid(props: {
  token: string;
  loggedIn: boolean;
  game: "sangam" | "chetak" | "super";
  gameName: string;
  counts: number[];
  stakes: number[];
  myEntries: { digit: number; entries: number; stake: number }[];
  bettingOpen: boolean;
  balance: number | null;
  // Slots bought by one tap on a digit (from the amount the player
  // typed: ₹11 per slot). amountError blocks the tap with the message.
  slots: number;
  amountError: string | null;
  onNeedLogin: () => void;
  onStatus: (msg: string, isError: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const bet = useMutation({
    mutationFn: async (digit: number) =>
      await api.placeBet({
        token: props.token,
        game: props.game,
        digit,
        slots: props.slots,
      }),
    onSuccess: (res, digit) => {
      props.onStatus(
        `Bought ${res.slots} ${res.slots === 1 ? "entry" : "entries"} on digit ${digit} in ${props.gameName} for ${inr(res.totalStake)}.`,
        false,
      );
      // The stake comes off the Deposit Amount at once — write the
      // server-returned balances into the cache immediately so the
      // Deposit card drops by ₹11 per slot the moment the entries are bought.
      applyBalances(queryClient, props.token, res);
      queryClient.invalidateQueries({ queryKey: ["state"] });
      queryClient.invalidateQueries({ queryKey: ["wallet"] });
    },
    onError: (e) =>
      props.onStatus(e instanceof Error ? e.message : String(e), true),
  });

  const eligible = props.counts
    .map((c, d) => ({ c, d }))
    .filter((x) => x.c >= 1);
  const minCount =
    eligible.length > 0 ? Math.min(...eligible.map((x) => x.c)) : null;

  return (
    <>
      {props.counts.map((count, digit) => {
        const mine = props.myEntries.find((m) => m.digit === digit);
        const leading = minCount !== null && count === minCount && count >= 1;
        return (
          <button
            key={digit}
            type="button"
            className="dcell"
            data-d={digit}
            aria-label={`Buy entry on digit ${digit}, ${count} ${count === 1 ? "entry" : "entries"} so far${mine ? `, you have ${mine.entries}` : ""}`}
            disabled={!props.bettingOpen || bet.isPending}
            onClick={() => {
              if (!props.loggedIn) {
                props.onNeedLogin();
                return;
              }
              if (props.amountError) {
                props.onStatus(props.amountError, true);
                return;
              }
              bet.mutate(digit);
            }}
          >
            <span className="dnum">{digit}</span>
            <span className="dcnt">
              {count} {count === 1 ? "entry" : "entries"}
            </span>
            <span className="damt">{inr(props.stakes[digit] ?? 0)}</span>
            {leading && <span className="dlead">LEAST PICKED</span>}
            {mine && <span className="dmy">×{mine.entries}</span>}
          </button>
        );
      })}
    </>
  );
}


function WalletPanel({ token, userUpi }: { token: string; userUpi: string }) {
  const queryClient = useQueryClient();
  const wallet = useQuery({
    queryKey: ["wallet", token],
    queryFn: () => api.getWallet({ token }),
    refetchInterval: (query) =>
      query.state.data?.withdrawals.some((w) => w.status === "processing")
        ? 2000
        : 8000,
  });
  const data: Wallet | undefined = wallet.data;

  const [topAmount, setTopAmount] = useState("100");
  const [payOpen, setPayOpen] = useState(false);
  const [payStage, setPayStage] = useState<"choose" | "processing" | "done">(
    "choose",
  );
  const [payRef, setPayRef] = useState("");
  const [topError, setTopError] = useState("");

  const [wdAmount, setWdAmount] = useState("");
  const [wdUpi, setWdUpi] = useState(userUpi);
  const [wdError, setWdError] = useState("");
  const [wdDone, setWdDone] = useState("");

  useEffect(() => {
    if (userUpi && !wdUpi) setWdUpi(userUpi);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userUpi]);

  const topUp = useMutation({
    mutationFn: async (amount: number) => await api.topUp({ token, amount }),
    onSuccess: (res) => {
      setPayRef(res.ref);
      setPayStage("done");
      // Write the new balances into the cache at once — the Deposit
      // card must show the credit now, not after the next poll.
      applyBalances(queryClient, token, res);
      queryClient.invalidateQueries({ queryKey: ["wallet"] });
      queryClient.invalidateQueries({ queryKey: ["state"] });
      queryClient.invalidateQueries({ queryKey: ["session"] });
      queryClient.invalidateQueries({ queryKey: ["notifications"] });
    },
    onError: (e) => {
      setTopError(e instanceof Error ? e.message : String(e));
      setPayStage("choose");
    },
  });

  const withdraw = useMutation({
    mutationFn: async () =>
      await api.requestWithdrawal({
        token,
        amount: Number(wdAmount),
        upiId: wdUpi.trim(),
      }),
    onSuccess: (res) => {
      setWdDone(
        `Claim started from your Winning Amount — ref ${res.ref}. Claims used in the last 12 hours: ${res.claimsUsed} of ${res.claimsLimit}. It will flip to Paid in a few seconds (simulated).`,
      );
      setWdError("");
      setWdAmount("");
      // The claim debits the Winning Amount at once — write the new
      // balances into the cache immediately.
      applyBalances(queryClient, token, res);
      queryClient.invalidateQueries({ queryKey: ["wallet"] });
      queryClient.invalidateQueries({ queryKey: ["state"] });
      queryClient.invalidateQueries({ queryKey: ["session"] });
      queryClient.invalidateQueries({ queryKey: ["notifications"] });
    },
    onError: (e) => {
      setWdError(e instanceof Error ? e.message : String(e));
      setWdDone("");
    },
  });

  const kindLabel: Record<string, string> = {
    topup: "Deposit (test)",
    bet: "Entry",
    win: "Win ₹100 per entry → Winning Amount",
    withdraw: "Claim — winnings (test)",
    admin_adjust: "Admin balance adjustment",
    qr_send: "QR test send",
    qr_receive: "QR test receive",
  };

  const claim = data?.claim;
  const winningNow = data?.winningBalance ?? 0;
  const claimBlockedByAmount = !!data && winningNow <= 150;
  const claimBlockedByLimit = !!claim && claim.claimsUsed >= claim.claimsLimit;

  return (
    <section
      aria-label="Wallet"
      className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-4 py-4"
    >
      <h2 className="text-base font-bold">Wallet — test mode</h2>

      {/* The two amounts, always separate */}
      <div className="mt-2 grid grid-cols-2 gap-2">
        <div className="border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2">
          <p className="text-[11px] tracking-widest text-[var(--dim)]">
            DEPOSIT AMOUNT
          </p>
          <p className="mono text-xl font-bold text-[var(--accent)]">
            {data ? inr(data.depositBalance) : "…"}
          </p>
          <p className="text-[11px] font-bold text-[var(--danger)]">
            Non-withdrawable — can be used to play, never claimed
          </p>
        </div>
        <div className="border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2">
          <p className="text-[11px] tracking-widest text-[var(--dim)]">
            WINNING AMOUNT
          </p>
          <p className="mono text-xl font-bold text-[var(--win)]">
            {data ? inr(data.winningBalance) : "…"}
          </p>
          <p className="text-[11px] text-[var(--dim)]">
            The only claimable money — claims open above ₹150
          </p>
        </div>
      </div>

      {/* Deposits / top up */}
      <h3 className="mt-3 text-sm font-bold tracking-widest text-[var(--dim)]">
        DEPOSIT — TOP UP (SIMULATED PAYMENT)
      </h3>
      <p className="mt-1 text-xs text-[var(--dim)]">
        Deposits go to your Deposit Amount only. Minimum ₹50, maximum
        ₹50,000 at one time. Deposit Amount can be used to play but can
        NEVER be claimed or withdrawn, no matter how large it grows.
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        {[50, 100, 500, 1000, 5000].map((a) => (
          <button
            key={a}
            type="button"
            aria-label={`Top up amount ${a} rupees`}
            onClick={() => setTopAmount(String(a))}
            className={`mono border px-3 py-1 ${
              topAmount === String(a)
                ? "border-[var(--accent)] text-[var(--accent)]"
                : "border-[var(--border)] text-[var(--dim)]"
            }`}
          >
            {inr(a)}
          </button>
        ))}
      </div>
      <div className="mt-2 flex gap-2">
        <input
          aria-label="Top-up amount in rupees"
          name="amount"
          inputMode="numeric"
          value={topAmount}
          onChange={(e) => setTopAmount(e.target.value)}
          className="mono w-32 border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2"
        />
        <button
          type="button"
          onClick={() => {
            const amt = Number(topAmount);
            if (!Number.isInteger(amt) || amt < 50 || amt > 50000) {
              setTopError("Enter a deposit between ₹50 and ₹50,000.");
              return;
            }
            setTopError("");
            setPayStage("choose");
            setPayOpen(true);
          }}
          className="flex-1 bg-[var(--accent)] px-3 py-2 font-bold text-[var(--accent-ink)]"
        >
          Pay {inr(Number(topAmount) || 0)} — test checkout
        </button>
      </div>
      {topError && (
        <p role="alert" className="mt-1 text-sm text-[var(--danger)]">
          {topError}
        </p>
      )}

      {payOpen && (
        <div
          role="dialog"
          aria-label="Simulated test payment"
          className="mt-3 border border-[var(--accent)] bg-[var(--surface-2)] px-3 py-3"
        >
          {payStage === "choose" && (
            <>
              <p className="mono text-xs font-bold tracking-widest text-[var(--accent)]">
                TEST CHECKOUT — NO REAL PAYMENT
              </p>
              <p className="mt-1 text-sm">
                Pay <span className="mono font-bold">{inr(Number(topAmount) || 0)}</span>{" "}
                by UPI (simulated) into your Deposit Amount. In production
                this step would open a real payment page; here it just
                pretends to succeed.
              </p>
              <div className="mt-2 flex gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setPayStage("processing");
                    setTimeout(() => topUp.mutate(Number(topAmount)), 900);
                  }}
                  className="flex-1 bg-[var(--win)] px-3 py-2 font-bold text-[#06130b]"
                >
                  Simulate successful payment
                </button>
                <button
                  type="button"
                  onClick={() => setPayOpen(false)}
                  className="border border-[var(--border)] px-3 py-2 text-sm text-[var(--dim)]"
                >
                  Cancel
                </button>
              </div>
            </>
          )}
          {payStage === "processing" && (
            <p className="mono text-sm text-[var(--dim)]">
              Processing test payment…
            </p>
          )}
          {payStage === "done" && (
            <>
              <p className="text-sm font-bold text-[var(--win)]">
                Test payment successful — Deposit Amount credited.
              </p>
              <p className="mono mt-1 text-xs text-[var(--dim)]">
                Payment ref: {payRef}
              </p>
              <button
                type="button"
                onClick={() => setPayOpen(false)}
                className="mt-2 border border-[var(--border)] px-3 py-1 text-sm"
              >
                Done
              </button>
            </>
          )}
        </div>
      )}

      {/* Claim winnings to UPI */}
      <h3 className="mt-4 text-sm font-bold tracking-widest text-[var(--dim)]">
        CLAIM WINNINGS — WITHDRAW TO UPI (SIMULATED PAYOUT)
      </h3>
      {data && claim && (
        <div className="mt-2 border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2 text-sm">
          <p>
            Winning Amount:{" "}
            <span className="mono font-bold text-[var(--win)]">
              {inr(winningNow)}
            </span>{" "}
            · Claims used in the last 12 hours:{" "}
            <span className="mono font-bold">
              {claim.claimsUsed} of {claim.claimsLimit}
            </span>
          </p>
          {claimBlockedByAmount ? (
            <p className="mt-1 text-[var(--danger)]">
              Claims open only when your Winning Amount is more than ₹150.
              You need {inr(151 - winningNow)} more in winnings before you
              can claim.
            </p>
          ) : claimBlockedByLimit ? (
            <p className="mt-1 text-[var(--danger)]">
              Claim limit reached — {claim.claimsUsed} of {claim.claimsLimit}{" "}
              claims used in the last 12 hours.
              {claim.nextClaimAt
                ? ` Your next claim becomes available at ${dateTimeOf(claim.nextClaimAt)}.`
                : ""}
            </p>
          ) : (
            <p className="mt-1 text-[var(--dim)]">
              You can claim from your Winning Amount now. Only winnings can
              be claimed — your Deposit Amount (
              {inr(data.depositBalance)}) can never be claimed.
            </p>
          )}
        </div>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const amt = Number(wdAmount);
          if (!Number.isInteger(amt) || amt < 1) {
            setWdError("Enter a claim amount of at least ₹1.");
            return;
          }
          if (data && amt > data.winningBalance) {
            setWdError(
              `You can claim only from your Winning Amount (${inr(data.winningBalance)}). Your Deposit Amount (${inr(data.depositBalance)}) can never be claimed or withdrawn.`,
            );
            return;
          }
          if (!/^[\w.\-]{2,}@[a-zA-Z]{2,}$/.test(wdUpi.trim())) {
            setWdError("Enter a valid UPI ID like name@okhdfcbank.");
            return;
          }
          withdraw.mutate();
        }}
      >
        <div className="mt-2 flex gap-2">
          <input
            aria-label="Claim amount in rupees"
            name="amount"
            inputMode="numeric"
            placeholder="Amount ₹"
            value={wdAmount}
            onChange={(e) => setWdAmount(e.target.value)}
            className="mono w-32 border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2"
          />
          <input
            aria-label="UPI ID for withdrawal"
            name="upiId"
            placeholder="name@okhdfcbank"
            value={wdUpi}
            onChange={(e) => setWdUpi(e.target.value)}
            className="mono flex-1 border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2"
          />
        </div>
        <button
          type="submit"
          disabled={withdraw.isPending}
          className="mt-2 w-full border border-[var(--accent)] px-3 py-2 font-bold text-[var(--accent)] disabled:opacity-50"
        >
          {withdraw.isPending ? "Starting…" : "Claim winnings (test payout)"}
        </button>
      </form>
      {wdError && (
        <p role="alert" className="mt-1 text-sm text-[var(--danger)]">
          {wdError}
        </p>
      )}
      {wdDone && <p className="mt-1 text-sm text-[var(--win)]">{wdDone}</p>}

      {data && data.withdrawals.length > 0 && (
        <ul className="mt-2 space-y-1">
          {data.withdrawals.map((w) => (
            <li
              key={w.id}
              className="flex items-center justify-between border border-[var(--border)] px-2 py-1 text-sm"
            >
              <span className="mono">
                {inr(w.amount)} → {w.upiId}
              </span>
              <span
                className={`mono text-xs font-bold ${
                  w.status === "paid"
                    ? "text-[var(--win)]"
                    : w.status === "failed"
                      ? "text-[var(--danger)]"
                      : "text-[var(--accent)]"
                }`}
              >
                {w.status.toUpperCase()}
                {w.status === "paid" && w.paidAt
                  ? ` · ${timeOf(w.paidAt)}`
                  : ""}
              </span>
            </li>
          ))}
        </ul>
      )}

      <PlayerQrSection token={token} />

      {/* Statement */}
      <h3 className="mt-4 text-sm font-bold tracking-widest text-[var(--dim)]">
        WALLET STATEMENT
      </h3>
      <p className="mt-1 text-xs text-[var(--dim)]">
        Each row shows your Deposit Amount (Dep) and Winning Amount (Win)
        after that transaction.
      </p>
      {wallet.isPending ? (
        <p className="mt-2 text-sm text-[var(--dim)]">Loading…</p>
      ) : !data || data.txns.length === 0 ? (
        <p className="mt-2 text-sm text-[var(--dim)]">
          No transactions yet. Deposit (test) to start playing.
        </p>
      ) : (
        <ul className="mt-2 divide-y divide-[var(--border)] border border-[var(--border)]">
          {data.txns.map((t) => (
            <li key={t.id} className="flex items-start justify-between gap-2 px-2 py-2">
              <div>
                <p className="text-sm font-semibold">
                  {kindLabel[t.kind] ?? t.kind}
                </p>
                <p className="text-xs text-[var(--dim)]">
                  {t.note} · {timeOf(t.createdAt)}
                </p>
              </div>
              <div className="text-right">
                <p
                  className={`mono text-sm font-bold ${t.amount >= 0 ? "text-[var(--win)]" : "text-[var(--danger)]"}`}
                >
                  {t.amount >= 0 ? "+" : "−"}
                  {inr(Math.abs(t.amount))}
                </p>
                <p className="mono text-xs text-[var(--dim)]">
                  Dep {inr(t.depositAfter)} · Win {inr(t.winningAfter)}
                </p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// Player-to-player QR transfers (test mode): your own receive QR plus
// a scanner to send test money to another player. The send debits your
// Deposit Amount and credits theirs — balances can never be edited
// from the player side, only moved by QR transfer.
function PlayerQrSection({ token }: { token: string }) {
  const queryClient = useQueryClient();
  const code = useQuery({
    queryKey: ["pay-code", token],
    queryFn: () => api.getMyPayCode({ token }),
    refetchInterval: 30000,
  });
  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ["wallet"] });
    queryClient.invalidateQueries({ queryKey: ["state"] });
    queryClient.invalidateQueries({ queryKey: ["session"] });
    queryClient.invalidateQueries({ queryKey: ["notifications"] });
  };
  return (
    <QrPanel
      heading="QR — send & receive test money"
      payString={code.data?.payString ?? null}
      identifier={code.data?.identifier ?? ""}
      receiveHint="Show this code to another player."
      sendFn={async (args) => {
        const res = await api.qrSend({ token, ...args });
        // The send debits the sender's Deposit Amount at once — write
        // it into the cache immediately so the Deposit card drops now.
        applyDepositBalance(queryClient, token, res.senderDepositBalance);
        return {
          recipientName: res.recipientName,
          recipientPhone: res.recipientPhone,
          amount: res.amount,
          ref: res.ref,
        };
      }}
      onSent={invalidate}
    />
  );
}

function NotificationsPanel({ token }: { token: string }) {
  const queryClient = useQueryClient();
  const q = useQuery({
    queryKey: ["notifications", token],
    queryFn: () => api.getNotifications({ token }),
    refetchInterval: 5000,
  });
  const markRead = useMutation({
    mutationFn: async () => await api.markNotificationsRead({ token }),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: ["notifications"] }),
    onError: (e) => setMarkError(e instanceof Error ? e.message : String(e)),
  });
  const [markError, setMarkError] = useState("");

  const kindChip: Record<string, string> = {
    win: "WIN",
    result: "RESULT",
    topup: "DEPOSIT",
    withdraw_processing: "WITHDRAWAL",
    withdraw_paid: "WITHDRAWAL",
    withdraw_failed: "WITHDRAWAL",
    account: "ACCOUNT",
  };
  const items = q.data?.notifications ?? [];
  const unread = q.data?.unreadCount ?? 0;

  return (
    <section
      aria-label="Notifications"
      className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-4 py-4"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-bold">Notifications</h2>
        <button
          type="button"
          disabled={unread === 0 || markRead.isPending}
          onClick={() => {
            setMarkError("");
            markRead.mutate();
          }}
          className="border border-[var(--border)] px-3 py-1 text-sm text-[var(--dim)] disabled:opacity-50"
        >
          {markRead.isPending ? "Marking…" : "Mark all read"}
        </button>
      </div>
      <p className="mt-1 text-xs text-[var(--dim)]">
        In-app notifications only — test mode, no SMS is sent.
        {unread > 0 ? ` ${unread} unread.` : ""}
      </p>
      {markError && (
        <p role="alert" className="mt-1 text-sm text-[var(--danger)]">
          {markError}
        </p>
      )}
      {q.isPending ? (
        <p className="mt-3 text-sm text-[var(--dim)]">Loading…</p>
      ) : items.length === 0 ? (
        <p className="mt-3 border border-[var(--border)] bg-[var(--surface-2)] px-3 py-3 text-sm text-[var(--dim)]">
          No notifications yet. Wins, round results, top-ups, withdrawals and
          account notices will appear here.
        </p>
      ) : (
        <ul className="mt-3 space-y-2">
          {items.map((n) => (
            <li
              key={n.id}
              className={`border px-3 py-2 ${
                n.read
                  ? "border-[var(--border)]"
                  : "border-[var(--accent)] bg-[var(--surface-2)]"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="mono text-[10px] font-bold tracking-widest text-[var(--accent)]">
                  {kindChip[n.kind] ?? "NOTICE"}
                </span>
                <span className="flex items-center gap-2">
                  {!n.read && (
                    <span className="text-[10px] font-bold tracking-widest text-[var(--accent)]">
                      NEW
                    </span>
                  )}
                  <span className="mono text-xs text-[var(--dim)]">
                    {dateTimeOf(n.createdAt)}
                  </span>
                </span>
              </div>
              <p className="mt-1 text-sm font-semibold">{n.title}</p>
              {n.body && (
                <p className="mt-0.5 text-sm text-[var(--dim)]">{n.body}</p>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function ProfilePanel(props: {
  token: string;
  user: SessionUser;
  onResetPassword: () => void;
  onLogout: () => void;
}) {
  const queryClient = useQueryClient();
  const [name, setName] = useState(props.user.name);
  const [upiId, setUpiId] = useState(props.user.upiId);
  const [msg, setMsg] = useState("");
  const [msgIsError, setMsgIsError] = useState(false);

  const save = useMutation({
    mutationFn: async () =>
      await api.updateProfile({
        token: props.token,
        name: name.trim(),
        upiId: upiId.trim(),
      }),
    onSuccess: () => {
      setMsg("Profile saved.");
      setMsgIsError(false);
      queryClient.invalidateQueries({ queryKey: ["session"] });
      queryClient.invalidateQueries({ queryKey: ["wallet"] });
    },
    onError: (e) => {
      setMsg(e instanceof Error ? e.message : String(e));
      setMsgIsError(true);
    },
  });

  const rows: [string, string][] = [
    ["NAME", props.user.name || "—"],
    ["MOBILE NUMBER", props.user.phone],
    ["REGISTERED UPI ID", props.user.upiId || "Not set"],
    [
      "ACCOUNT CREATED",
      `${dateOf(props.user.createdAt)} · ${timeOf(props.user.createdAt)}`,
    ],
    ["PASSWORD", props.user.hasPassword ? "Set" : "Not set — OTP login only"],
    [
      "DEPOSIT AMOUNT (TEST)",
      `${inr(props.user.depositBalance)} — non-withdrawable`,
    ],
    ["WINNING AMOUNT (TEST)", inr(props.user.winningBalance)],
    ["TOTAL BALANCE (TEST)", inr(props.user.balance)],
  ];

  return (
    <section
      aria-label="Profile"
      className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-4 py-4"
    >
      <h2 className="text-base font-bold">Profile</h2>
      <dl className="mt-3 divide-y divide-[var(--border)] border border-[var(--border)]">
        {rows.map(([label, value]) => (
          <div
            key={label}
            className="flex items-center justify-between gap-3 px-3 py-2"
          >
            <dt className="text-[11px] tracking-widest text-[var(--dim)]">
              {label}
            </dt>
            <dd className="mono text-right text-sm font-semibold">{value}</dd>
          </div>
        ))}
      </dl>

      <h3 className="mt-4 text-sm font-bold tracking-widest text-[var(--dim)]">
        EDIT NAME &amp; UPI ID
      </h3>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!name.trim()) {
            setMsg("Name is required.");
            setMsgIsError(true);
            return;
          }
          if (!/^[\w.\-]{2,}@[a-zA-Z]{2,}$/.test(upiId.trim())) {
            setMsg("Enter a valid UPI ID like name@okhdfcbank.");
            setMsgIsError(true);
            return;
          }
          setMsg("");
          save.mutate();
        }}
      >
        <label htmlFor="profile-name" className={labelCls}>
          Name
        </label>
        <input
          id="profile-name"
          name="name"
          autoComplete="name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Your name"
          className={inputCls}
        />
        <label htmlFor="profile-upi" className={labelCls}>
          Registered UPI ID
        </label>
        <input
          id="profile-upi"
          name="upiId"
          autoComplete="off"
          value={upiId}
          onChange={(e) => setUpiId(e.target.value)}
          placeholder="name@okhdfcbank"
          className={`mono ${inputCls}`}
        />
        <button
          type="submit"
          disabled={save.isPending}
          className="mt-3 w-full bg-[var(--accent)] px-3 py-2 font-bold text-[var(--accent-ink)] disabled:opacity-50"
        >
          {save.isPending ? "Saving…" : "Save profile"}
        </button>
        {msg && (
          <p
            role={msgIsError ? "alert" : undefined}
            className={`mt-1 text-sm ${msgIsError ? "text-[var(--danger)]" : "text-[var(--win)]"}`}
          >
            {msg}
          </p>
        )}
      </form>

      <div className="mt-4 grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={props.onResetPassword}
          className="border border-[var(--accent)] px-3 py-2 font-bold text-[var(--accent)]"
        >
          Reset password
        </button>
        <button
          type="button"
          onClick={props.onLogout}
          className="border border-[var(--border)] px-3 py-2 font-bold text-[var(--dim)]"
        >
          Log out
        </button>
      </div>
      <p className="mt-2 text-xs text-[var(--dim)]">
        Password reset verifies your registered mobile number with a test OTP
        shown on screen — no SMS is sent in test mode.
      </p>
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* Ending World dashboard format (ported from the dashboard preview): */
/* one board — banner (above) > 4 pills > 3-row digit grid > teal     */
/* login bar > footer nav — with the live 30-min / OTP / wallet / QR  */
/* engine behind it. Demo-only behaviour (15-min draws, 2-digit      */
/* results, fake login) is deliberately NOT copied — Win 100 is now the real payout.          */
/* ------------------------------------------------------------------ */

const GAME_SR: Record<string, string> = {
  sangam: "A",
  chetak: "B",
  super: "C",
};
const GAME_ROW_CLASS: Record<string, string> = {
  sangam: "r-sangam",
  chetak: "r-chetak",
  super: "r-super",
};

function BettingBoard(props: {
  data: State | undefined;
  phase: State["phase"];
  token: string;
  loggedIn: boolean;
  balance: number | null;
  betAmount: string;
  onBetAmountChange: (v: string) => void;
  onNeedLogin: () => void;
  onReplayResult: () => void;
}) {
  // The amount the player typed (₹, multiples of 11) → slots per tap.
  const bet = parseBetAmount(props.betAmount);
  const drawTime = drawTimeLabel(props.data?.drawAt);
  // Per-game bet status lines, shown under that game's row.
  const [status, setStatus] = useState<
    Record<string, { msg: string; err: boolean }>
  >({});
  // The three rows render from the first frame: live games when the
  // data has arrived, static placeholder rows (zero counts, betting
  // closed) while the first getState is still in flight — never an
  // empty "Loading live draws…" board.
  const live = props.data !== undefined;
  const games = props.data
    ? props.data.games
    : GAME_META.map((m) => ({
        ...m,
        round: null,
        myEntries: [] as { digit: number; entries: number; stake: number }[],
        lastResult: null,
      }));
  return (
    <section className="grid" aria-label="Number selection board">
      <div className="ghead" aria-hidden="true">
        <div>Name</div>
        <div>Sr.</div>
        <div>Win</div>
        {Array.from({ length: 10 }, (_, d) => (
          <div key={d}>{d}</div>
        ))}
        <div>Qty.</div>
        <div>Amt.</div>
        <div>{drawTime}</div>
      </div>
      {games.map((g) => {
        const st = status[g.game];
        return (
          <Fragment key={g.game}>
            <div
              className={`grow ${GAME_ROW_CLASS[g.game] ?? "r-sangam"}`}
              data-game={g.game}
            >
              <div className="c-name">
                <span className="gname">{g.name}</span>
                <span className="agent">{g.sub}</span>
                <span className="meta">
                  Sr. {GAME_SR[g.game] ?? "—"} · Win 100
                </span>
              </div>
              <div className="c-sr">{GAME_SR[g.game] ?? "—"}</div>
              <div className="c-win">100</div>
              <div className="digits">
                <DigitGrid
                  token={props.token}
                  loggedIn={props.loggedIn}
                  game={g.game}
                  gameName={g.name}
                  counts={g.round?.counts ?? new Array(10).fill(0)}
                  stakes={g.round?.stakes ?? new Array(10).fill(0)}
                  myEntries={g.myEntries}
                  bettingOpen={live && props.phase === "betting"}
                  balance={props.balance}
                  slots={bet.slots}
                  amountError={bet.error}
                  onNeedLogin={props.onNeedLogin}
                  onStatus={(msg, err) =>
                    setStatus((prev) => ({ ...prev, [g.game]: { msg, err } }))
                  }
                />
              </div>
              <div className="c-qty">
                <input
                  className="boxinput"
                  value={bet.slots > 0 ? String(bet.slots) : ""}
                  onChange={(e) => {
                    const v = e.target.value.replace(/[^0-9]/g, "");
                    const n = Number(v);
                    if (!v) {
                      props.onBetAmountChange("");
                      return;
                    }
                    if (n >= 1 && n <= 100)
                      props.onBetAmountChange(String(n * BET));
                  }}
                  inputMode="numeric"
                  aria-label={`${g.name} slots to buy per tap`}
                />
              </div>
              <div className="c-amt">
                <input
                  className="boxinput"
                  value={props.betAmount}
                  onChange={(e) =>
                    props.onBetAmountChange(
                      e.target.value.replace(/[^0-9]/g, ""),
                    )
                  }
                  inputMode="numeric"
                  aria-label={`${g.name} bet amount in rupees`}
                />
              </div>
              <button
                type="button"
                className="c-result"
                onClick={props.onReplayResult}
                aria-label={`Last result for ${g.name} — replay result board`}
              >
                <span className="rlab">
                  {g.lastResult ? "LAST RESULT" : "DRAW TIME"}
                </span>
                <span className={`rnum${g.lastResult ? "" : " time"}`}>
                  {g.lastResult ? g.lastResult.finalDigit : drawTime}
                </span>
              </button>
            </div>
            {st && (
              <div
                className={`grow-msg${st.err ? " err" : ""}`}
                role={st.err ? "alert" : "status"}
              >
                {st.msg}
              </div>
            )}
          </Fragment>
        );
      })}
      {!live && <p className="grow-msg">Connecting to live draws…</p>}
      <p className="grow-msg">
        Set the amount first — Qty is slots, Amt is ₹ in multiples of ₹11
        (₹11 = 1 slot, ₹110 = 10 slots) — then tap a digit to buy{" "}
        {bet.slots > 0
          ? `${bet.slots} ${bet.slots === 1 ? "slot" : "slots"} for ${inr(bet.slots * BET)}`
          : "that many slots"}{" "}
        per tap. Stakes come from your Deposit Amount first, then your
        Winning Amount.{" "}
        {bet.error ? (
          <b style={{ color: "#b91c1c" }}>{bet.error}</b>
        ) : null}{" "}
        {props.phase === "betting"
          ? "Betting open — least-picked digit wins ₹100 per entry."
          : props.phase === "locked"
            ? "Betting locked — draw in a moment."
            : props.phase === "result"
              ? "Result showing — next draw opens shortly."
              : "Draws closed — next draw 09:00 AM IST."}
      </p>
    </section>
  );
}


// Preview teal login bar: guest state (Login / Sign Up buttons) or, when
// logged in, the three balance cards (Available / Deposit / Winning)
// plus the totals row. Password login lives in the login popup, not
// in this bar.
function LoginBar(props: {
  user: SessionUser | null;
  deposit: number;
  winning: number;
  totalQty: number;
  totalAmt: number;
  onOpenLogin: (mode: "signup" | "login") => void;
  onLogout: () => void;
}) {
  // Balances come from the 1s-polling game-state query (via props), NOT
  // from the session user: the session query fetches once at login, so
  // reading user.depositBalance froze the cards at their login-time
  // values and a server-side change (admin edit, QR send, winnings at
  // settle) never showed until reload. The state query is the live
  // source; the session user is only the fallback before it answers.
  const deposit = props.deposit;
  const winning = props.winning;
  return (
    <section className="loginbar" aria-label="Your account">
      <div className="row1">
        {props.user ? (
          <div className="who">
            👤 {props.user.name || props.user.phone}
            <small>
              Logged in • {props.user.phone} • You can play &amp; pay now.
            </small>
          </div>
        ) : (
          <div className="who">
            👀 Viewing as Guest
            <small>
              You can see the full game without login — but to play &amp; pay,
              login is required.
            </small>
          </div>
        )}
        <div className="acctbtns">
          {props.user ? (
            <button className="btn-login" type="button" onClick={props.onLogout}>
              Logout
            </button>
          ) : (
            <>
              <button
                className="btn-login gold"
                type="button"
                onClick={() => props.onOpenLogin("login")}
              >
                Login
              </button>
              <button
                className="btn-login"
                type="button"
                onClick={() => props.onOpenLogin("signup")}
              >
                Sign Up — First Time
              </button>
            </>
          )}
        </div>
      </div>
      {props.user && (
        <div className="balgrid">
          <div className="balbox main">
            <div className="bl">AVAILABLE BALANCE</div>
            <div className="bv">{inr(deposit + winning)}</div>
          </div>
          <div className="balbox">
            <div className="bl">DEPOSIT AMOUNT • NON-WITHDRAWABLE</div>
            <div className="bv">{inr(deposit)}</div>
          </div>
          <div className="balbox">
            <div className="bl">WINNING AMOUNT • CLAIMABLE &gt; ₹150</div>
            <div className="bv">{inr(winning)}</div>
          </div>
        </div>
      )}
      <div className="totalsrow">
        <span className="note">
          Ticket ₹11 • Win ₹100 per winning entry • Least-selected digit wins
          • Betting closes <b style={{ color: "#fef08a" }}>2 mins before</b>{" "}
          draw.
        </span>
        <div className="totals">
          <span>Total:</span>
          <input
            className="boxinput"
            value={props.totalQty}
            readOnly
            aria-label="Total quantity"
          />
          <input
            className="boxinput"
            value={props.totalAmt}
            readOnly
            aria-label="Total amount"
          />
        </div>
      </div>
    </section>
  );
}


// Preview footer nav — the four orange buttons + the Android app badge.
function FooterNav(props: {
  onResultChart: () => void;
  onFreeAccount: () => void;
  onUserLogin: () => void;
  onHowToPlay: () => void;
  onApp: () => void;
}) {
  return (
    <nav className="footnav">
      <button className="btn-nav" type="button" onClick={props.onResultChart}>
        RESULT CHART
      </button>
      <button className="btn-nav" type="button" onClick={props.onFreeAccount}>
        FREE ACCOUNT
      </button>
      <button className="btn-nav" type="button" onClick={props.onUserLogin}>
        USER LOGIN
      </button>
      <button className="btn-nav" type="button" onClick={props.onHowToPlay}>
        HOW TO PLAY
      </button>
      <button
        className="appbadge"
        type="button"
        onClick={props.onApp}
        aria-label="Get the Ending World Android app"
      >
        <span aria-hidden="true">▶</span>
        <span style={{ textAlign: "left" }}>
          <span className="t1">Get Ending World</span>
          <br />
          <span className="t2">ANDROID APP</span>
        </span>
      </button>
    </nav>
  );
}


// Preview pay panel — top up the Deposit Amount (test mode only,
// simulated money). Guests see the panel with a login prompt.
function PayPanel(props: {
  token: string;
  betAmount: string;
  onBetAmountChange: (v: string) => void;
  onNeedLogin: () => void;
}) {
  const { token } = props;
  const bet = parseBetAmount(props.betAmount);
  const queryClient = useQueryClient();
  const [amount, setAmount] = useState("100");
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const topUp = useMutation({
    mutationFn: async (amt: number) => await api.topUp({ token, amount: amt }),
    onSuccess: (res) => {
      setDone(
        `Paid ${inr(Number(amount))} into your Deposit Amount (test) — ref ${res.ref}.`,
      );
      setError("");
      // Write the new balances into the cache at once — the Deposit
      // card must show the credit now, not after the next poll.
      applyBalances(queryClient, token, res);
      queryClient.invalidateQueries({ queryKey: ["wallet"] });
      queryClient.invalidateQueries({ queryKey: ["state"] });
      queryClient.invalidateQueries({ queryKey: ["session"] });
    },
    onError: (e) => {
      setError(e instanceof Error ? e.message : String(e));
      setDone("");
    },
  });
  if (!token) {
    return (
      <section className="paypanel" aria-label="Pay and place bet">
        <h3>💳 PAY &amp; PLACE BET — AFTER SELECTING YOUR NUMBERS</h3>
        <div className="prow">
          <span>Amount to pay (from your selection above)</span>
          <span className="pamt">₹0</span>
        </div>
        <div className="prow" style={{ marginTop: 8 }}>
          <span style={{ color: "#64748b", fontSize: 13 }}>
            Login to see your balance and pay.
          </span>
          <button className="btn-go" type="button" onClick={props.onNeedLogin}>
            PAY NOW &amp; PLACE BET
          </button>
        </div>
        <div className="paymsg" role="status" />
      </section>
    );
  }
  return (
    <section className="paypanel" aria-label="Pay and place bet">
      <h3>💳 PAY — TOP UP DEPOSIT (TEST)</h3>
      <div className="prow">
        <span>Amount to add to your Deposit Amount</span>
        <span className="pamt">{inr(Number(amount) || 0)}</span>
      </div>
      <div className="prow" style={{ marginTop: 8 }}>
        <span style={{ color: "#64748b", fontSize: 13 }}>
          <label htmlFor="pay-amount">Amount ₹ </label>
          <input
            id="pay-amount"
            value={amount}
            onChange={(e) => setAmount(e.target.value.replace(/[^0-9]/g, ""))}
            inputMode="numeric"
            style={{ width: 90, textAlign: "center" }}
          />{" "}
          Test mode only — simulated money. Deposit is playable but never
          claimable (₹50 – ₹50,000 per top-up).
        </span>
        <button
          className="btn-go"
          type="button"
          disabled={topUp.isPending}
          onClick={() => {
            const n = Number(amount);
            if (!n || n < 50 || n > 50000) {
              setError("Enter ₹50 – ₹50,000.");
              return;
            }
            topUp.mutate(n);
          }}
        >
          PAY NOW
        </button>
      </div>
      <div className="prow" style={{ marginTop: 12 }}>
        <span>
          Bet amount per digit tap — enter how much you want to bet
          <span
            style={{
              color: "#64748b",
              fontSize: 13,
              display: "block",
              fontWeight: 600,
            }}
          >
            ₹11 per slot · must be a multiple of ₹11 (₹11, ₹22, ₹33 …).
            Tapping a digit on the board buys that many slots.{" "}
            {bet.slots > 0
              ? `= ${bet.slots} ${bet.slots === 1 ? "slot" : "slots"} per tap.`
              : ""}
          </span>
          {bet.error ? (
            <span style={{ color: "#b91c1c", fontSize: 13 }}>
              {bet.error}
            </span>
          ) : null}
        </span>
        <span>
          <label htmlFor="bet-amount">Amount ₹ </label>
          <input
            id="bet-amount"
            value={props.betAmount}
            onChange={(e) =>
              props.onBetAmountChange(e.target.value.replace(/[^0-9]/g, ""))
            }
            inputMode="numeric"
            style={{ width: 90, textAlign: "center" }}
          />
        </span>
      </div>
      <div
        className="paymsg"
        role="status"
        style={{ color: error ? "#b91c1c" : "#0f766e" }}
      >
        {error || done}
      </div>
    </section>
  );
}


// Preview Result Board overlay — digit tiles roll, then settle one game
// at a time. Real results are one digit per game (the preview's
// two-digit tiles were its simulated 2-digit results); nothing here is
// invented — the tile shows the server's finalDigit.
function ResultBoardOverlay(props: {
  drawId: string;
  results: { game: string; name: string; finalDigit: number }[];
  onClose: () => void;
}) {
  const [settled, setSettled] = useState<number[]>([]);
  const [spinning, setSpinning] = useState<number[]>(() =>
    props.results.map(() => Math.floor(Math.random() * 10)),
  );
  useEffect(() => {
    const spin = setInterval(
      () =>
        setSpinning((s) =>
          s.map((v, i) =>
            settled.includes(i) ? v : Math.floor(Math.random() * 10),
          ),
        ),
      70,
    );
    const timers = props.results.map((_, i) =>
      setTimeout(() => setSettled((s) => [...s, i]), 700 + i * 450),
    );
    const close = setTimeout(
      () => props.onClose(),
      700 + props.results.length * 450 + 2200,
    );
    return () => {
      clearInterval(spin);
      timers.forEach(clearTimeout);
      clearTimeout(close);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  return (
    <div
      className="rb-overlay open"
      role="dialog"
      aria-modal="true"
      aria-label="Result board"
    >
      <div className="rb-inner">
        <button
          className="rb-close"
          type="button"
          aria-label="Close result board"
          onClick={props.onClose}
        >
          &times;
        </button>
        <div className="rb-grid">
          {props.results.map((r, i) => {
            const done = reduced || settled.includes(i);
            return (
              <div key={r.game} className="rb-game">
                <h3>{r.name}</h3>
                <div className="rb-tiles">
                  <div className={`rb-tile${done ? " settled" : " rolling"}`}>
                    {done ? r.finalDigit : spinning[i]}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
        <div className="rb-drawtime">
          DRAW TIME: <span>{props.drawId}</span>
        </div>
        <div className="rb-status">
          {settled.length === props.results.length || reduced
            ? "RESULT DECLARED — SAME ON PLAYER & ADMIN"
            : "RESULT ROLLING…"}
        </div>
      </div>
    </div>
  );
}


// Preview Result Chart — today, Draw Time × the three games, latest
// highlighted. Groups the per-game results by draw slot.
function ResultChartModal(props: {
  results: LastResultItem[];
  onClose: () => void;
}) {
  const games: ("sangam" | "chetak" | "super")[] = ["sangam", "chetak", "super"];
  const bySlot = new Map<number, LastResultItem[]>();
  for (const r of props.results) {
    const list = bySlot.get(r.startsAt) ?? [];
    list.push(r);
    bySlot.set(r.startsAt, list);
  }
  const rows = [...bySlot.entries()].sort((a, b) => b[0] - a[0]);
  return (
    <ModalShell label="RESULT CHART — TODAY" onClose={props.onClose} narrow={false}>
      {rows.length === 0 ? (
        <p style={{ margin: 0 }}>
          No draws declared yet today — first draw is <b>9:00 AM</b> (betting
          opens 8:33 AM). The chart fills in as each of today&apos;s 25 draws
          declares.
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
              {rows.map(([startsAt, rs], i) => (
                <tr key={startsAt} className={i === 0 ? "latest" : undefined}>
                  <td>{dateTimeOf(startsAt + 27 * 60 * 1000)}</td>
                  {games.map((g) => (
                    <td key={g}>
                      {rs.find((r) => r.game === g)?.finalDigit ?? "—"}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          <p style={{ margin: "10px 0 0", fontSize: 13, color: "#64748b" }}>
            Today&apos;s draws only — 30-minute slots, 9:00 AM to 9:00 PM (25
            draws). Latest declared draw is highlighted.
          </p>
        </>
      )}
      <button
        type="button"
        onClick={props.onClose}
        className="btn-modal"
      >
        Close
      </button>
    </ModalShell>
  );
}


function HowToPlayModal(props: { onClose: () => void }) {
  return (
    <ModalShell label="HOW TO PLAY" onClose={props.onClose}>
      <p>
        Draws run <b>every 30 minutes, 9:00 AM to 9:00 PM</b> — 25 draws a
        day. Betting for the first 9:00 AM draw opens at 8:33 AM, and
        betting closes 2 minutes before each draw. Three games — 7 SANGAM,
        7 CHETAK and 7 SUPER — each with its own result.
      </p>
      <ul>
        <li>Browse free as guest — login only to play &amp; pay.</li>
        <li>
          Tap a digit <b>0–9</b> to buy entries. Each slot is ₹11 — enter
          any amount in multiples of ₹11.
        </li>
        <li>
          Press <b>PAY NOW</b> in the pay panel to top up your Deposit
          Amount (test mode, simulated money).
        </li>
        <li>
          The <b>least-selected digit</b> wins; win is <b>₹100 flat per
          winning entry</b>, credited to Winning Amount.
        </li>
        <li>
          Watch <b>Time To Draw</b> — at zero, the Result Board opens and
          digits spin then settle.
        </li>
        <li>
          Open <b>RESULT CHART</b> any time for every result declared today.
        </li>
      </ul>
      <p>Players must be above 18. Play is not available in states where lotteries are banned.</p>
      <button
        type="button"
        onClick={props.onClose}
        className="btn-modal"
      >
        Close
      </button>
    </ModalShell>
  );
}

// Full-day draw schedule — the preview's 25-slot grid (9:00 AM–9:00 PM,
// every 30 mins). A slot is marked DECLARED only when a real settled
// round exists for it; NEXT is the next slot after now (IST). Primary
// source is the server's declaredDrawAts (every declared draw today);
// settledStarts (capped history) is only a fallback for older backends.
// After the last draw (past 9 PM) every slot is DECLARED and the next
// draw is tomorrow 9:00 AM — no slot is highlighted NEXT then.
function DaySchedule(props: {
  declaredDrawAts: number[];
  settledStarts: number[];
  nowMs: number;
}) {
  const now = istParts(props.nowMs);
  const nowMin = now.h * 60 + now.mi;
  const slots: number[] = [];
  for (let m = 9 * 60; m <= 21 * 60; m += 30) slots.push(m);
  let nextIdx = -1;
  for (let i = 0; i < slots.length; i++) {
    if ((slots[i] ?? 0) > nowMin) {
      nextIdx = i;
      break;
    }
  }
  if (nowMin < 9 * 60) nextIdx = 0;
  const declared = (slotMin: number) => {
    if (props.declaredDrawAts.length > 0) {
      return props.declaredDrawAts.some((ms) => {
        const p = istParts(ms);
        return (
          p.y === now.y &&
          p.mo === now.mo &&
          p.d === now.d &&
          p.h * 60 + p.mi === slotMin
        );
      });
    }
    return props.settledStarts.some((ms) => {
      const p = istParts(ms);
      return (
        p.y === now.y &&
        p.mo === now.mo &&
        p.d === now.d &&
        p.h * 60 + p.mi === slotMin
      );
    });
  };
  const allDone = slots.every((m) => declared(m));
  return (
    <div className="board">
      <section className="section" aria-label="Full day draw schedule">
        <h2>Today&apos;s Full Schedule — Every 30 Minutes, 9:00 AM to 9:00 PM</h2>
        <p className="lead">
          First draw <b>9:00 AM</b> — betting for it opens at <b>8:33 AM</b> —
          last draw <b>9:00 PM</b>, one draw every <b>30 minutes</b> —{" "}
          <b>25 draws per day</b>. No draws before 9 AM or after 9 PM.
          {allDone
            ? " All 25 draws are declared — next draw tomorrow 9:00 AM."
            : " Highlighted slot is the next draw; green slots are already declared."}
        </p>
        <div className="sched-grid">
          {slots.map((mins, idx) => {
            const isDone = declared(mins);
            const cls = isDone
              ? "slot done"
              : idx === nextIdx
                ? "slot next"
                : "slot upcoming";
            const st = isDone ? "DECLARED" : idx === nextIdx ? "NEXT DRAW" : "UPCOMING";
            return (
              <div key={mins} className={cls}>
                <div className="t">{fmt12(Math.floor(mins / 60), mins % 60)}</div>
                <div className="n">DRAW #{idx + 1} • 3 GAMES</div>
                <span className="st">{st}</span>
              </div>
            );
          })}
        </div>
        <div
          style={{
            display: "flex",
            gap: 14,
            flexWrap: "wrap",
            marginTop: 12,
            fontSize: 12.5,
            fontWeight: 700,
            color: "#475569",
          }}
        >
          <span>🟢 Declared</span>
          <span>🟧 Next Draw</span>
          <span>⬜ Upcoming</span>
          <span>⏰ Betting closes 2 mins before each draw</span>
        </div>
      </section>
    </div>
  );
}
