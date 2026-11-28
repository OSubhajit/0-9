// ENDING WORLD dashboard theme — shared by the Player site and the
// Admin console. This is the look from the Ending World dashboard
// (gold felt, navy banner, card suits / dice / roulette / poker chips,
// four live draw pills, teal login bar, orange action buttons, and the
// approved spinning poker-table login animation). It is presentation
// only: every flow underneath (OTP, choice, wallet, QR, 30-min draws)
// is unchanged.
import type { CSSProperties } from "react";

export function EndingWorldBanner(props: {
  nextDraw: string;
  todayDate: string;
  nowTime: string;
  timeToDraw: string;
  drawsOpen: boolean;
  onResultChart: () => void;
  onFreeAccount: () => void;
  onUserLogin: () => void;
  onHowToPlay: () => void;
  compact?: boolean;
}) {
  return (
    <div className="mt-3">
      {/* Navy banner: card-suit arch, dice, roulette, chips, big title. */}
      <header className="ew-banner relative overflow-hidden rounded-lg px-3 py-4 text-center">
        <p
          aria-hidden="true"
          className="text-xl tracking-[0.5em] text-white/90"
        >
          <span className="text-white">♠</span>{" "}
          <span className="text-red-400">♥</span>{" "}
          <span className="text-red-400">♦</span>{" "}
          <span className="text-white">♣</span>
        </p>
        <h1 className="ew-banner-title font-display text-4xl leading-none sm:text-5xl">
          ENDING WORLD
        </h1>
        <p className="mt-1 text-xs font-bold tracking-[0.3em] text-white/85">
          7 SANGAM · 7 CHETAK · 7 SUPER
        </p>
        <p className="mt-1 text-[11px] font-bold tracking-[0.25em] text-white/70">
          ♦ DICE · ROULETTE · POKER CHIPS ♦
        </p>
        {props.compact && (
          <p className="mt-1 text-xs font-bold tracking-[0.3em] text-[#ffd94d]">
            ADMIN CONSOLE · TEST MODE
          </p>
        )}
      </header>

      {!props.compact && (
        <>
          {/* Four live draw pills. */}
          <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div className="ew-pill rounded-md bg-[#122a7a] px-2 py-2 text-center text-white">
              <p className="text-[10px] font-bold tracking-widest text-[#ffd94d]">
                NEXT DRAW
              </p>
              <p className="mono mt-0.5 text-[13px] leading-tight font-bold">
                {props.nextDraw}
              </p>
            </div>
            <div className="ew-pill rounded-md bg-[#0e7c7b] px-2 py-2 text-center text-white">
              <p className="text-[10px] font-bold tracking-widest text-white/85">
                TODAY DATE
              </p>
              <p className="mono mt-0.5 text-[13px] leading-tight font-bold">
                {props.todayDate}
              </p>
            </div>
            <div className="ew-pill rounded-md bg-[#b45309] px-2 py-2 text-center text-white">
              <p className="text-[10px] font-bold tracking-widest text-white/85">
                NOW TIME
              </p>
              <p className="mono mt-0.5 text-[13px] leading-tight font-bold">
                {props.nowTime}
              </p>
            </div>
            <div className="ew-pill rounded-md bg-[#15803d] px-2 py-2 text-center text-white">
              <p className="text-[10px] font-bold tracking-widest text-white/85">
                TIME TO DRAW
              </p>
              <p className="mono mt-0.5 text-[13px] leading-tight font-bold">
                {props.drawsOpen ? props.timeToDraw : "CLOSED"}
              </p>
            </div>
          </div>

          {/* Orange action buttons. */}
          <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <button
              type="button"
              onClick={props.onResultChart}
              className="ew-btn-orange rounded-md px-2 py-2 text-xs font-bold tracking-wider"
            >
              RESULT CHART
            </button>
            <button
              type="button"
              onClick={props.onFreeAccount}
              className="ew-btn-orange rounded-md px-2 py-2 text-xs font-bold tracking-wider"
            >
              FREE ACCOUNT
            </button>
            <button
              type="button"
              onClick={props.onUserLogin}
              className="ew-btn-orange rounded-md px-2 py-2 text-xs font-bold tracking-wider"
            >
              USER LOGIN
            </button>
            <button
              type="button"
              onClick={props.onHowToPlay}
              className="ew-btn-orange rounded-md px-2 py-2 text-xs font-bold tracking-wider"
            >
              HOW TO PLAY
            </button>
          </div>
        </>
      )}
    </div>
  );
}

// The approved spinning poker-table login animation (fast, ~2.2s):
// the table spins in (1½ turns), chips tumble on, five cards deal and
// flip face-up (A♠ K♥ Q♦ J♣ 10♠), a gold sparkle bursts. The login
// form itself rises in the lower half afterwards (ew-login-rise on the
// form wrapper in AuthModal), so the card never covers the table or
// the cards. Pure CSS, plays once when the login popup opens.
export function PokerTableIntro() {
  const cards: {
    rank: string;
    suit: string;
    red: boolean;
    rot: string;
    delay: string;
  }[] = [
    { rank: "A", suit: "♠", red: false, rot: "-9deg", delay: "0.85s" },
    { rank: "K", suit: "♥", red: true, rot: "-4deg", delay: "1.0s" },
    { rank: "Q", suit: "♦", red: true, rot: "0deg", delay: "1.15s" },
    { rank: "J", suit: "♣", red: false, rot: "4deg", delay: "1.3s" },
    { rank: "10", suit: "♠", red: false, rot: "9deg", delay: "1.45s" },
  ];
  return (
    <div
      aria-hidden="true"
      className="relative mx-auto h-[240px] w-full overflow-hidden rounded-lg"
    >
      {/* Poker table: green felt oval with a gold rim, spins in. */}
      <div className="ew-table-spin absolute top-3 left-1/2 h-36 w-[94%] -translate-x-1/2 rounded-[50%] border-4 border-[#ffd94d] bg-[#0b5d3b] shadow-[0_8px_0_rgba(0,0,0,0.3)]">
        <div className="absolute inset-3 rounded-[50%] border-2 border-dashed border-white/40" />
        <p className="font-stencil absolute inset-0 flex items-center justify-center text-lg tracking-[0.25em] text-white/70">
          ENDING WORLD
        </p>
      </div>
      {/* Chips tumbling on. */}
      <span
        className="ew-chip-drop absolute top-6 left-[12%] inline-flex h-7 w-7 items-center justify-center rounded-full border-2 border-dashed border-white bg-red-600 text-[10px] font-bold text-white"
        style={{ animationDelay: "0.7s" }}
      >
        100
      </span>
      <span
        className="ew-chip-drop absolute top-10 right-[14%] inline-flex h-7 w-7 items-center justify-center rounded-full border-2 border-dashed border-white bg-blue-700 text-[10px] font-bold text-white"
        style={{ animationDelay: "0.85s" }}
      >
        50
      </span>
      <span
        className="ew-chip-drop absolute top-4 right-[30%] inline-flex h-6 w-6 items-center justify-center rounded-full border-2 border-dashed border-white bg-amber-500 text-[10px] font-bold text-white"
        style={{ animationDelay: "1s" }}
      >
        25
      </span>
      {/* Five cards dealing and flipping face-up. */}
      <div className="absolute inset-x-0 top-[118px] flex justify-center gap-1.5">
        {cards.map((c) => (
          <div
            key={`${c.rank}${c.suit}`}
            className="ew-card-deal"
            style={
              {
                animationDelay: c.delay,
                "--deal-rot": c.rot,
              } as CSSProperties
            }
          >
            <div
              className="ew-card-flip flex h-20 w-14 flex-col items-center justify-center rounded-md border-2 border-[#c99700] bg-white shadow-md"
              style={{ animationDelay: `calc(${c.delay} + 0.2s)` }}
            >
              <span
                className={`text-xl leading-none font-bold ${c.red ? "text-red-600" : "text-slate-900"}`}
              >
                {c.rank}
              </span>
              <span
                className={`text-2xl leading-none ${c.red ? "text-red-600" : "text-slate-900"}`}
              >
                {c.suit}
              </span>
            </div>
          </div>
        ))}
      </div>
      {/* Gold sparkle burst as the deal lands. */}
      <span
        className="ew-sparkle absolute top-[104px] left-1/2 -translate-x-1/2 text-3xl text-[#ffd94d]"
        style={{ animationDelay: "1.9s" }}
      >
        ✦
      </span>
    </div>
  );
}
