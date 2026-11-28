import { useEffect, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import { QrPanel } from "./qr";
import { EndingWorldBanner, PokerTableIntro } from "./endingworld";

type State = ApiResponse<typeof api, "getState">;
type RoundSummary = State["history"][number];
type LastResultsData = ApiResponse<typeof api, "getLastResults">;
type LastResultItem = LastResultsData["results"][number];
type Wallet = ApiResponse<typeof api, "getWallet">;
type SessionUser = NonNullable<ApiResponse<typeof api, "getSession">["user"]>;

const TOKEN_KEY = "ng-unified-token";
// Device-level "this browser has signed up before" flag. It only chooses
// which popup (signup vs login) is shown first — it is NOT a login: every
// visit still requires the login/signup popup after the Terms popup.
const VISITED_KEY = "ng-unified-visited";
const BET = 10;
const GAME_NAMES: Record<string, string> = {
  sangam: "7 SANGAM",
  chetak: "7 CHETAK",
  super: "7 SUPER",
};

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
  // No auto-login: any token left over from a previous visit is dropped on
  // load, so the signup/login popup appears on every visit.
  const [token, setToken] = useState("");
  const [loginUser, setLoginUser] = useState<SessionUser | null>(null);
  const [hasVisited] = useState(
    () => localStorage.getItem(VISITED_KEY) === "1",
  );
  const [tab, setTab] = useState<Tab>("dashboard");
  const [resetOpen, setResetOpen] = useState(false);

  useEffect(() => {
    localStorage.removeItem(TOKEN_KEY);
  }, []);

  const session = useQuery({
    queryKey: ["session", token],
    queryFn: () => api.getSession({ token }),
    enabled: token.length > 0,
  });
  const user = session.data?.user ?? loginUser;

  const state = useQuery({
    queryKey: ["state", token],
    queryFn: () => api.getState({ token }),
    refetchInterval: 1000,
    enabled: !!user,
  });

  // Wallet data also feeds the dashboard stats (lifetime totals).
  const wallet = useQuery({
    queryKey: ["wallet", token],
    queryFn: () => api.getWallet({ token }),
    enabled: !!user && token.length > 0,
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
      queryClient.invalidateQueries();
    },
  });

  const handleLoggedIn = (t: string, u: SessionUser) => {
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
  const totalEntries = (data?.games ?? []).reduce(
    (a, g) => a + (g.round?.totalEntries ?? 0),
    0,
  );
  const totalPool = (data?.games ?? []).reduce(
    (a, g) => a + (g.round?.totalPool ?? 0),
    0,
  );
  const allMyEntries = (data?.games ?? []).flatMap((g) =>
    g.myEntries.map((m) => ({ ...m, game: g.game, name: g.name })),
  );

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">

      <main className="mx-auto w-full max-w-2xl px-4 pb-10">
        {/* Ending World dashboard header: navy banner, live draw pills,
            orange action buttons. */}
        <EndingWorldBanner
          nextDraw={data?.drawId ?? "—"}
          todayDate={dateOf(Date.now())}
          nowTime={timeOf(serverNow)}
          timeToDraw={mmss}
          drawsOpen={data?.phase !== "closed"}
          onResultChart={() =>
            document
              .getElementById("last-results")
              ?.scrollIntoView({ behavior: "smooth" })
          }
          onFreeAccount={() => setTab("profile")}
          onUserLogin={() => setTab("profile")}
          onHowToPlay={() => setTab("about")}
        />
        {/* Test mode banner — this build never touches real money. */}
        <div className="mt-3 border border-[var(--accent)] bg-[var(--surface)] px-3 py-2">
          <p className="mono text-xs font-bold tracking-widest text-[var(--accent)]">
            TEST MODE — SIMULATED MONEY ONLY
          </p>
          <p className="mt-0.5 text-xs text-[var(--dim)]">
            No real payments, no live UPI payouts, no SMS. OTPs are shown on
            screen, top-ups and withdrawals are fake test transactions.
          </p>
        </div>

        {!user ? (
          <div className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-4 py-6 text-center">
            <p className="text-base font-bold">Ending World</p>
            <p className="mt-1 text-sm text-[var(--dim)]">
              {!termsAccepted
                ? "Please read and accept the Terms and Conditions to continue."
                : hasVisited
                  ? "Welcome back — please log in to open your dashboard."
                  : "Please sign up to open your dashboard."}
            </p>
          </div>
        ) : (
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
                {/* Draw hero — one shared draw for all three games */}
                <section
                  aria-label="Live draw"
                  className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-4 py-4"
                >
                  <div className="flex items-end justify-between gap-3">
                    <div>
                      <p className="text-[11px] tracking-widest text-[var(--dim)]">
                        DRAW{" "}
                        <span className="mono">
                          {data?.drawId ?? "—"}
                        </span>
                      </p>
                      <p className="mono text-6xl leading-none font-bold">
                        {phase === "closed" ? (
                          <span className="text-2xl">CLOSED</span>
                        ) : (
                          mmss
                        )}
                      </p>
                      <p className="mt-1 text-sm text-[var(--dim)]">
                        {phase === "betting"
                          ? "Betting open — least-picked digit wins 2×"
                          : phase === "locked"
                            ? "Betting locked — draw in a moment"
                            : phase === "result"
                              ? "Result showing — next draw opens shortly"
                              : `Draws closed — next draw ${data?.nextDrawAt ? dateTimeOf(data.nextDrawAt) : ""}`}
                      </p>
                    </div>
                    <div className="text-right">
                      <p className="text-[11px] tracking-widest text-[var(--dim)]">
                        ENTRIES
                      </p>
                      <p className="mono text-xl font-bold">{totalEntries}</p>
                      <p className="text-[11px] tracking-widest text-[var(--dim)]">
                        POOL
                      </p>
                      <p className="mono text-xl font-bold text-[var(--accent)]">
                        {inr(totalPool)}
                      </p>
                    </div>
                  </div>

                  <div
                    className="mt-3 h-2 w-full bg-[var(--surface-2)]"
                    role="progressbar"
                    aria-label="Time left in this phase"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(betProgress * 100)}
                  >
                    <div
                      className={`h-full ${phase === "result" ? "bg-[var(--win)]" : "bg-[var(--accent)]"}`}
                      style={{ width: `${betProgress * 100}%` }}
                    />
                  </div>
                  <p className="mt-2 text-xs text-[var(--dim)]">
                    Draws every 30 minutes, 09:00 AM – 09:00 PM IST. Betting
                    locks 2 minutes before each draw.
                  </p>
                </section>

                {/* One betting grid per game, all for the same draw */}
                {(data?.games ?? []).map((g) => (
                  <section
                    key={g.game}
                    aria-label={g.name}
                    className="mt-3 border border-[var(--border)] bg-[var(--surface)] px-3 py-3"
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <h2 className="text-base font-bold">
                        {g.name}{" "}
                        <span className="text-xs font-normal tracking-widest text-[var(--dim)]">
                          {g.sub}
                        </span>
                      </h2>
                      <span className="mono text-xs text-[var(--dim)]">
                        Draw #{g.round?.id ?? "—"}
                      </span>
                    </div>
                    {phase === "result" && g.lastResult ? (
                      <ResultBanner result={g.lastResult} />
                    ) : g.lastResult ? (
                      <p className="mt-1 text-xs text-[var(--dim)]">
                        Last draw: winning digit{" "}
                        <span className="mono font-bold text-[var(--win)]">
                          {g.lastResult.finalDigit}
                        </span>
                      </p>
                    ) : null}
                    <DigitGrid
                      token={token}
                      loggedIn={!!user}
                      game={g.game}
                      gameName={g.name}
                      counts={g.round?.counts ?? new Array(10).fill(0)}
                      stakes={g.round?.stakes ?? new Array(10).fill(0)}
                      myEntries={g.myEntries}
                      bettingOpen={phase === "betting"}
                      balance={data?.myBalance ?? null}
                    />
                  </section>
                ))}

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
        )}
      </main>

      {/* 1) Terms popup — first thing on every visit. */}
      {!termsAccepted && <TermsModal onAccept={() => setTermsAccepted(true)} />}

      {/* 2) Signup (first-time visitor) / Login (returning) popup. */}
      {termsAccepted && !user && (
        <AuthModal
          initialMode={hasVisited ? "login" : "signup"}
          onLoggedIn={handleLoggedIn}
          onAdminUnlocked={props.onAdminUnlocked}
        />
      )}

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

function ModalShell(props: { label: string; children: ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-3 sm:items-center">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={props.label}
        className="max-h-[92vh] w-full max-w-md overflow-y-auto border border-[var(--accent)] bg-[var(--surface)] px-4 py-4"
      >
        {props.children}
      </div>
    </div>
  );
}

function TermsModal({ onAccept }: { onAccept: () => void }) {
  return (
    <ModalShell label="Terms and Conditions">
      <h2 className="text-lg font-bold">Terms and Conditions</h2>
      <p className="mono mt-2 border border-dashed border-[var(--accent)] px-3 py-2 text-xs font-bold tracking-widest text-[var(--accent)]">
        PLACEHOLDER — TO BE DISCUSSED AND FINALISED LATER
      </p>
      <p className="mt-2 text-sm text-[var(--dim)]">
        The terms below are draft placeholder text only. They are not the
        final terms of this game and will be replaced once the final Terms
        and Conditions are discussed and agreed.
      </p>
      <div className="mt-3 max-h-64 space-y-2 overflow-y-auto border border-[var(--border)] bg-[var(--surface-2)] px-3 py-3 text-sm text-[var(--dim)]">
        <p>
          <strong className="text-[var(--text)]">
            1. Placeholder — eligibility.
          </strong>{" "}
          [To be finalised: who may play, age limit, and region rules will be
          written here.]
        </p>
        <p>
          <strong className="text-[var(--text)]">
            2. Placeholder — how the game works.
          </strong>{" "}
          [To be finalised: rounds, entry price, how the winning digit is
          decided, and payouts will be written here.]
        </p>
        <p>
          <strong className="text-[var(--text)]">
            3. Placeholder — wallet, deposits and withdrawals.
          </strong>{" "}
          [To be finalised: deposit, withdrawal, refund and balance rules
          will be written here.]
        </p>
        <p>
          <strong className="text-[var(--text)]">
            4. Placeholder — fair play.
          </strong>{" "}
          [To be finalised: misuse, multiple accounts, and account closure
          rules will be written here.]
        </p>
        <p>
          <strong className="text-[var(--text)]">
            5. Placeholder — liability and changes.
          </strong>{" "}
          [To be finalised: limits of liability and how changes to these
          terms are announced will be written here.]
        </p>
        <p>
          <strong className="text-[var(--text)]">Test mode note.</strong> This
          build runs in test mode only: no real money, no real payments, no
          live payouts and no SMS. All balances and transactions are
          simulated.
        </p>
      </div>
      <button
        type="button"
        onClick={onAccept}
        className="mt-3 w-full bg-[var(--accent)] px-3 py-2 font-bold text-[var(--accent-ink)]"
      >
        Accept &amp; continue
      </button>
      <p className="mt-2 text-center text-xs text-[var(--dim)]">
        You must accept the Terms and Conditions to continue to the game.
      </p>
    </ModalShell>
  );
}

function AuthModal(props: {
  initialMode: "signup" | "login";
  onLoggedIn: (token: string, user: SessionUser) => void;
  onAdminUnlocked: (token: string) => void;
}) {
  const [mode, setMode] = useState<"signup" | "login">(props.initialMode);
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

  if (showReset) {
    return (
      <ModalShell label="Reset password">
        <ResetPasswordFlow onBack={() => setShowReset(false)} />
      </ModalShell>
    );
  }

  if (adminGrant && adminStep === "choice") {
    return (
      <ModalShell label="Choose a side">
        <AdminChoiceStep
          grant={adminGrant}
          profile={adminProfile}
          onLoggedIn={props.onLoggedIn}
          onAdminChosen={() => setAdminStep("password")}
          onCancel={() => setAdminGrant("")}
        />
      </ModalShell>
    );
  }

  if (adminGrant) {
    return (
      <ModalShell label="Admin password">
        <AdminPasswordStep
          grant={adminGrant}
          onUnlocked={props.onAdminUnlocked}
          onCancel={() => setAdminStep("choice")}
        />
      </ModalShell>
    );
  }

  return (
    <ModalShell label={mode === "signup" ? "Sign up" : "Log in"}>
      {/* Approved spinning poker-table login animation (fast, ~2.2s):
          table spins in, cards deal and flip, then the login card rises
          in the lower half. */}
      <PokerTableIntro />
      <div
        className="ew-login-rise"
        style={{ animationDelay: "1.9s" }}
      >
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
    </ModalShell>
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
      <h2 className="text-lg font-bold">Your number is verified</h2>
      <p className="mt-1 text-sm text-[var(--dim)]">
        Choose which side to open. The player side opens straight away;
        the admin panel will ask for the admin password first.
      </p>
      <button
        type="button"
        disabled={openPlayer.isPending}
        onClick={() => openPlayer.mutate()}
        className="mt-3 w-full bg-[var(--accent)] px-3 py-2 font-bold text-[var(--accent-ink)] disabled:opacity-50"
      >
        {openPlayer.isPending ? "Opening…" : "Open Player Side"}
      </button>
      <button
        type="button"
        onClick={props.onAdminChosen}
        className="mt-2 w-full border border-[var(--accent)] px-3 py-2 font-bold text-[var(--accent)]"
      >
        Open Admin Panel
      </button>
      <button
        type="button"
        onClick={props.onCancel}
        className="mt-2 w-full border border-[var(--border)] px-3 py-2 text-sm text-[var(--dim)]"
      >
        Back to log in
      </button>
      {error && (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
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
      <h2 className="text-lg font-bold">Admin password</h2>
      <p className="mt-1 text-sm text-[var(--dim)]">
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
        <label htmlFor="ap-password" className={labelCls}>
          Admin password
        </label>
        <input
          id="ap-password"
          name="password"
          type="password"
          autoComplete="off"
          placeholder="Admin password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className={inputCls}
        />
        <button
          type="submit"
          disabled={submit.isPending}
          className="mt-3 w-full bg-[var(--accent)] px-3 py-2 font-bold text-[var(--accent-ink)] disabled:opacity-50"
        >
          {submit.isPending ? "Checking…" : "Open admin console"}
        </button>
        <button
          type="button"
          onClick={props.onCancel}
          className="mt-2 w-full border border-[var(--border)] px-3 py-2 text-sm text-[var(--dim)]"
        >
          Back
        </button>
      </form>
      {error && (
        <p role="alert" className="mt-2 text-sm text-[var(--danger)]">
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
    ["TOTAL WON (2× CREDITS)", inr(won)],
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
          winning digit is paid back at 2× into the player's Winning Amount.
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
            On the Dashboard, tap a digit to buy one entry for {inr(BET)}.
            Tap again for another entry, and play as many digits as you like.
          </li>
          <li>Draws happen every 30 minutes, 09:00 AM – 09:00 PM IST. Betting locks 2 minutes before each draw, and the result shows for 3 minutes after the draw.</li>
          <li>If your digit wins, 2× per entry lands in your Winning Amount instantly.</li>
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
          <li>Every entry on the winning digit gets 2× back into your Winning Amount, instantly.</li>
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
}) {
  const queryClient = useQueryClient();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const bet = useMutation({
    mutationFn: async (digit: number) =>
      await api.placeBet({ token: props.token, game: props.game, digit }),
    onSuccess: (_res, digit) => {
      setError("");
      setNotice(`Entry bought on digit ${digit} in ${props.gameName} for ${inr(BET)}.`);
      queryClient.invalidateQueries({ queryKey: ["state"] });
      queryClient.invalidateQueries({ queryKey: ["wallet"] });
    },
    onError: (e) => setError(e instanceof Error ? e.message : String(e)),
  });

  const eligible = props.counts
    .map((c, d) => ({ c, d }))
    .filter((x) => x.c >= 1);
  const minCount =
    eligible.length > 0 ? Math.min(...eligible.map((x) => x.c)) : null;
  const cantAfford = props.balance !== null && props.balance < BET;

  return (
    <section aria-label="Pick a number" className="mt-3">
      <div className="grid grid-cols-5 gap-2">
        {props.counts.map((count, digit) => {
          const mine = props.myEntries.find((m) => m.digit === digit);
          const leading = minCount !== null && count === minCount && count >= 1;
          return (
            <button
              key={digit}
              type="button"
              aria-label={`Buy entry on digit ${digit}, ${count} ${count === 1 ? "entry" : "entries"} so far${mine ? `, you have ${mine.entries}` : ""}`}
              disabled={!props.bettingOpen || bet.isPending}
              onClick={() => {
                if (!props.loggedIn) {
                  setError("Log in with your mobile number first — then deposit (test mode) and play.");
                  return;
                }
                bet.mutate(digit);
              }}
              className={`relative border px-1 py-2 text-center ${
                leading
                  ? "border-[var(--win)] bg-[var(--surface-2)]"
                  : "border-[var(--border)] bg-[var(--surface)]"
              } disabled:opacity-50`}
            >
              <span className="mono block text-3xl font-bold">{digit}</span>
              <span className="mono block text-[11px] text-[var(--dim)]">
                {count} {count === 1 ? "entry" : "entries"}
              </span>
              <span className="mono block text-[11px] text-[var(--dim)]">
                {inr(props.stakes[digit] ?? 0)}
              </span>
              {leading && (
                <span className="mt-0.5 block text-[10px] font-bold tracking-wider text-[var(--win)]">
                  LEAST PICKED
                </span>
              )}
              {mine && (
                <span className="mono absolute top-1 right-1 bg-[var(--accent)] px-1 text-[11px] font-bold text-[var(--accent-ink)]">
                  ×{mine.entries}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <p className="mt-2 text-xs text-[var(--dim)]">
        Tap a digit to buy one entry for {inr(BET)}. Tap again for another
        entry on the same digit. Stakes are taken from your Deposit Amount
        first, then from your Winning Amount.
        {!props.bettingOpen && " Betting is closed for this draw."}
        {props.loggedIn && cantAfford &&
          " Your total balance is below ₹10 — deposit in Wallet to keep playing."}
      </p>
      {notice && !error && (
        <p className="mt-1 text-sm text-[var(--win)]">{notice}</p>
      )}
      {error && (
        <p role="alert" className="mt-1 text-sm text-[var(--danger)]">
          {error}
        </p>
      )}
    </section>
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
    win: "Winnings 2× → Winning Amount",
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
