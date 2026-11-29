// ENDING WORLD banner + info strip — the regenerated preview's exact
// layout (gold radial body, navy banner with a gold field at the top
// and a navy semicircular dome rising into it holding the card suits
// and two big 3D red dice, roulette wheel, poker chips, gradient
// ENDING WORLD title (no banner tagline — removed 2026-11-29 at the
// user's request), and the four live info boxes). Presentation only:
// every value underneath is live server data passed in as props.
// The approved spinning poker-table login animation is unchanged.
import type { CSSProperties } from "react";

const WHEEL_NUMS = [0, 32, 15, 19, 4, 21, 2, 25, 17, 34, 6, 27, 13, 36, 11, 30, 8, 23];
const WHEEL_COLS = ["#1d8a4e", "#c0272d", "#15151f", "#c0272d", "#15151f", "#c0272d", "#15151f", "#c0272d", "#15151f", "#c0272d", "#15151f", "#c0272d", "#15151f", "#c0272d", "#15151f", "#c0272d", "#15151f", "#c0272d"];

function RouletteWheel() {
  const step = 360 / WHEEL_NUMS.length;
  const pockets = WHEEL_NUMS.map((n, i) => {
    const a1 = ((i * step - 90) * Math.PI) / 180;
    const a2 = (((i + 1) * step - 90) * Math.PI) / 180;
    const am = (((i + 0.5) * step - 90) * Math.PI) / 180;
    const d = `M100 100 L${100 + 88 * Math.cos(a1)} ${100 + 88 * Math.sin(a1)} A88 88 0 0 1 ${100 + 88 * Math.cos(a2)} ${100 + 88 * Math.sin(a2)} Z`;
    const nx = 100 + 74 * Math.cos(am);
    const ny = 100 + 74 * Math.sin(am);
    // Numbers run radially, as on a real wheel (see the user's
    // reference photo: gold rim, red/black pockets, white numerals).
    const deg = (i + 0.5) * step;
    return (
      <g key={n}>
        <path d={d} fill={WHEEL_COLS[i]} stroke="#d4a017" strokeWidth="1.5" />
        <text
          x={nx}
          y={ny + 4}
          fill="#fff"
          fontSize="11"
          fontWeight="700"
          textAnchor="middle"
          transform={`rotate(${deg} ${nx} ${ny})`}
        >
          {n}
        </text>
      </g>
    );
  });
  // Eight gold spokes across the centre, as on the reference wheel.
  const spokes = Array.from({ length: 8 }, (_, k) => {
    const a = (k * Math.PI) / 4;
    return (
      <line
        key={k}
        x1={100 + 14 * Math.cos(a)}
        y1={100 + 14 * Math.sin(a)}
        x2={100 + 57 * Math.cos(a)}
        y2={100 + 57 * Math.sin(a)}
      />
    );
  });
  return (
    <svg className="wheel" viewBox="0 0 200 200" aria-hidden="true">
      <defs>
        <radialGradient id="wheelGold" cx="50%" cy="42%" r="65%">
          <stop offset="0%" stopColor="#fff7cc" />
          <stop offset="45%" stopColor="#f5c542" />
          <stop offset="80%" stopColor="#d4a017" />
          <stop offset="100%" stopColor="#a67c00" />
        </radialGradient>
      </defs>
      {/* Thick gold rim, like the reference wheel (was a flat grey ring). */}
      <circle cx="100" cy="100" r="99" fill="url(#wheelGold)" />
      <circle cx="100" cy="100" r="99" fill="none" stroke="#7c5a00" strokeWidth="1.5" />
      <circle cx="100" cy="100" r="89" fill="#0f2040" />
      <g>{pockets}</g>
      {/* Gold centre with spokes, like the reference (was flat cream
          with a brown cross). */}
      <circle cx="100" cy="100" r="60" fill="url(#wheelGold)" />
      <circle cx="100" cy="100" r="60" fill="none" stroke="#8a6400" strokeWidth="2" />
      <g stroke="#b98a00" strokeWidth="2.5">
        {spokes}
      </g>
      <circle cx="100" cy="100" r="34" fill="none" stroke="#b98a00" strokeWidth="1.5" />
      <circle cx="100" cy="100" r="12" fill="url(#wheelGold)" stroke="#8a6400" strokeWidth="2" />
      <circle cx="100" cy="100" r="4" fill="#8a6400" />
    </svg>
  );
}

function ChipDefs() {
  return (
    <svg width="0" height="0" style={{ position: "absolute" }} aria-hidden="true">
      <defs>
        <g id="chip-red">
          <circle cx="35" cy="35" r="33" fill="#c0272d" />
          <circle cx="35" cy="35" r="33" fill="none" stroke="#fff" strokeWidth="7" strokeDasharray="9 7.3" />
          <circle cx="35" cy="35" r="21" fill="#fff" />
          <text x="35" y="44" textAnchor="middle" fontSize="24" fill="#c0272d" fontFamily="Georgia,serif">&#9829;</text>
        </g>
        <g id="chip-green">
          <circle cx="35" cy="35" r="33" fill="#1d8a4e" />
          <circle cx="35" cy="35" r="33" fill="none" stroke="#fff" strokeWidth="7" strokeDasharray="9 7.3" />
          <circle cx="35" cy="35" r="21" fill="#fff" />
          <text x="35" y="44" textAnchor="middle" fontSize="24" fill="#1d8a4e" fontFamily="Georgia,serif">&#9824;</text>
        </g>
        <g id="chip-blue">
          <circle cx="35" cy="35" r="33" fill="#2470c2" />
          <circle cx="35" cy="35" r="33" fill="none" stroke="#fff" strokeWidth="7" strokeDasharray="9 7.3" />
          <circle cx="35" cy="35" r="21" fill="#fff" />
          <text x="35" y="44" textAnchor="middle" fontSize="24" fill="#2470c2" fontFamily="Georgia,serif">&#9830;</text>
        </g>
      </defs>
    </svg>
  );
}

type Pip = [number, number];

// One die drawn as a 3D isometric cube: light-red top face, mid-red
// left face, dark-red right face, white pips on each visible face —
// like the big 3D dice in the user's reference image (was two flat
// rounded squares).
function DieCube({
  transform,
  top,
  left,
  right,
}: {
  transform: string;
  top: Pip[];
  left: Pip[];
  right: Pip[];
}) {
  return (
    <g transform={transform}>
      <polygon points="32,2 62,17 32,32 2,17" fill="#f87171" stroke="#7f1d1d" strokeWidth="1.5" />
      <polygon points="2,17 32,32 32,62 2,47" fill="#dc2626" stroke="#7f1d1d" strokeWidth="1.5" />
      <polygon points="62,17 32,32 32,62 62,47" fill="#b91c1c" stroke="#7f1d1d" strokeWidth="1.5" />
      {top.map(([cx, cy], i) => (
        <circle key={`t${i}`} cx={cx} cy={cy} r="3.4" fill="#fff" />
      ))}
      {left.map(([cx, cy], i) => (
        <circle key={`l${i}`} cx={cx} cy={cy} r="3.4" fill="#fff" />
      ))}
      {right.map(([cx, cy], i) => (
        <circle key={`r${i}`} cx={cx} cy={cy} r="3.4" fill="#fff" />
      ))}
    </g>
  );
}

function Dice() {
  // overflow:visible so the rotated die corners (which extend ~1px past
  // the viewBox) are never clipped by the SVG viewport itself.
  return (
    <svg width="140" height="76" viewBox="0 0 140 76" style={{ overflow: "visible" }}>
      <DieCube
        transform="translate(2,2) rotate(-7 34 34)"
        top={[
          [32, 10],
          [20, 17],
          [44, 17],
          [32, 24],
        ]}
        left={[
          [14, 32],
          [20, 47],
        ]}
        right={[
          [50, 31],
          [47, 39],
          [44, 47],
        ]}
      />
      <DieCube
        transform="translate(72,10) rotate(6 104 42)"
        top={[
          [22, 12],
          [42, 12],
          [22, 22],
          [42, 22],
        ]}
        left={[[17, 39]]}
        right={[
          [50, 33],
          [44, 46],
        ]}
      />
    </svg>
  );
}

// The banner image on its own (player site, 2026-11-29): the player
// renders this OUTSIDE the navy `.board`, directly on the gold page
// background, so the image's transparent top corners — and the thin
// transparent margin below the artwork's white base line — show gold,
// not the navy board (#0f2040) that used to show through them. The
// file is unchanged: same trimmed image, natural 3:1 aspect, no
// stretch, no distortion. `.banner-outside` is exactly the board's
// width (max 1180px) with 3px side padding (the board's border
// width), so the image displays at exactly the board's inner width
// at every viewport, centred, same size as before.
export function EndingWorldImage() {
  return (
    <div className="banner-outside">
      <img
        src="/ending-world-banner.webp"
        className="banner-img"
        alt="Ending World"
      />
    </div>
  );
}

export function EndingWorldBanner(props: {
  nextDraw: string;
  todayDate: string;
  nowTime: string;
  timeToDraw: string;
  drawsOpen: boolean;
  compact?: boolean;
  // Player site only (2026-11-29): the user's supplied ENDING WORLD logo
  // image replaces the CSS/SVG banner. The admin panel never passes this,
  // so its banner is unchanged.
  imageBanner?: boolean;
}) {
  if (props.imageBanner) {
    // The banner image itself is rendered by the player OUTSIDE the
    // navy board (see EndingWorldImage above) so its transparent
    // corners show the gold page, not the navy board. This branch
    // renders only the info strip, which stays inside the board.
    // The banner area is the image itself, exactly as provided: no
    // stretching, no distortion, no cropping — it scales down
    // proportionally only to fit (max-width:100%, height:auto) and is
    // centred. The file is trimmed to the artwork's bounding box, and
    // the wrap has no background or padding, so the wrap's height is
    // the image's height. The info strip is a sibling below it, not
    // part of the banner area.
    return (
      <>
        {!props.compact && (
          <section className="infostrip" aria-label="Draw information">
            <div className="infobox ib-yellow">
              <div className="lab">Next Draw Time</div>
              <div className="val">{props.nextDraw}</div>
            </div>
            <div className="infobox ib-green">
              <div className="lab">Today Date</div>
              <div className="val">{props.todayDate}</div>
            </div>
            <div className="infobox ib-pink">
              <div className="lab">Now Time</div>
              <div className="val">{props.nowTime}</div>
            </div>
            <div className="infobox ib-orange">
              <div className="lab">Time To Draw</div>
              <div className="val">{props.drawsOpen ? props.timeToDraw : "—"}</div>
            </div>
          </section>
        )}
      </>
    );
  }
  return (
    <div className="banner-wrap">
      <ChipDefs />
      {/* Navy semicircular dome straddling the banner's top edge, like
          the Play India reference: its flat base sits on the navy
          banner's top edge and the dome rises into the gold field
          above. The four suits are arranged around the two big 3D
          dice inside the dome; the dice overlap the dome's base a
          little, sitting on the banner's top edge. */}
      <div className="arch" aria-hidden="true">
        <span className="suit s-diamond">&#9830;</span>
        <span className="suit s-spade">&#9824;</span>
        <span className="suit s-heart">&#9829;</span>
        <span className="suit s-club">&#9827;</span>
        <Dice />
      </div>
      <div className="banner">
        <RouletteWheel />
        {/* Poker-chip piles at the bottom corners, like the reference:
            stacked green / red / blue chips leaning on each other,
            two rows deep, instead of the old single row of small
            chips. */}
        <div className="chips left" aria-hidden="true">
          <svg style={{ width: "clamp(27px,4.5vw,54px)", transform: "rotate(-12deg)" }} viewBox="0 0 70 70"><use href="#chip-green" /></svg>
          <svg style={{ width: "clamp(26px,4.35vw,51px)", transform: "rotate(8deg) translateY(-9px)" }} viewBox="0 0 70 70"><use href="#chip-red" /></svg>
          <svg style={{ width: "clamp(24px,4.05vw,48px)", transform: "rotate(-6deg)" }} viewBox="0 0 70 70"><use href="#chip-blue" /></svg>
          <svg style={{ width: "clamp(23px,3.9vw,45px)", transform: "rotate(14deg) translateY(-12px)" }} viewBox="0 0 70 70"><use href="#chip-green" /></svg>
          <svg style={{ width: "clamp(21px,3.6vw,42px)", transform: "rotate(-10deg)" }} viewBox="0 0 70 70"><use href="#chip-red" /></svg>
          <svg style={{ width: "clamp(21px,3.45vw,39px)", transform: "rotate(6deg) translateY(-6px)" }} viewBox="0 0 70 70"><use href="#chip-blue" /></svg>
        </div>
        <div className="chips right" aria-hidden="true">
          <svg style={{ width: "clamp(26px,4.35vw,51px)", transform: "rotate(10deg)" }} viewBox="0 0 70 70"><use href="#chip-green" /></svg>
          <svg style={{ width: "clamp(24px,4.05vw,48px)", transform: "rotate(-8deg) translateY(-9px)" }} viewBox="0 0 70 70"><use href="#chip-blue" /></svg>
          <svg style={{ width: "clamp(27px,4.5vw,54px)", transform: "rotate(6deg)" }} viewBox="0 0 70 70"><use href="#chip-red" /></svg>
          <svg style={{ width: "clamp(21px,3.6vw,42px)", transform: "rotate(-12deg) translateY(-11px)" }} viewBox="0 0 70 70"><use href="#chip-green" /></svg>
          <svg style={{ width: "clamp(23px,3.9vw,45px)", transform: "rotate(9deg)" }} viewBox="0 0 70 70"><use href="#chip-red" /></svg>
        </div>
        <div className="brand">ENDING WORLD</div>
      </div>

      {!props.compact && (
        <section className="infostrip" aria-label="Draw information">
          <div className="infobox ib-yellow">
            <div className="lab">Next Draw Time</div>
            <div className="val">{props.nextDraw}</div>
          </div>
          <div className="infobox ib-green">
            <div className="lab">Today Date</div>
            <div className="val">{props.todayDate}</div>
          </div>
          <div className="infobox ib-pink">
            <div className="lab">Now Time</div>
            <div className="val">{props.nowTime}</div>
          </div>
          <div className="infobox ib-orange">
            <div className="lab">Time To Draw</div>
            <div className="val">{props.drawsOpen ? props.timeToDraw : "—"}</div>
          </div>
        </section>
      )}
    </div>
  );
}

// The approved spinning poker-table login animation (fast, ~2s):
// the table spins in (1½ turns), chips tumble on, five cards deal and
// flip face-up (A♠ K♥ Q♦ J♣ 10♠), a gold sparkle bursts. The login
// form itself rises in the lower half afterwards (ew-login-rise on the
// form wrapper in AuthModal), so the card never covers the table or
// the cards. The felt "ENDING WORLD" text sits OUTSIDE the spinning
// table element, so it stays upright and readable while the table
// spins; the chips land upright (numbers readable), and the form rises
// at 1.3s so the dialog has no long empty white stretch. Pure CSS,
// plays once when the login popup opens.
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
      className="relative mx-auto h-[210px] w-full overflow-hidden rounded-lg"
    >
      {/* Poker table: green felt oval with a gold rim, spins in. The
          "ENDING WORLD" felt text is a separate overlay OUTSIDE the
          spinning element: it used to rotate with the table, so during
          the spin it was tilted / reversed and faint. It now stays
          upright and solid white for the whole animation. */}
      <div className="ew-table-spin absolute top-3 left-1/2 h-36 w-[94%] -translate-x-1/2 rounded-[50%] border-4 border-[#ffd94d] bg-[#0b5d3b] shadow-[0_8px_0_rgba(0,0,0,0.3)]">
        <div className="absolute inset-3 rounded-[50%] border-2 border-dashed border-white/40" />
      </div>
      <p className="font-stencil pointer-events-none absolute top-3 left-1/2 z-10 flex h-36 w-[94%] -translate-x-1/2 items-center justify-center text-lg tracking-[0.25em]" style={{ color: "#ffffff" }}>
        ENDING WORLD
      </p>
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
