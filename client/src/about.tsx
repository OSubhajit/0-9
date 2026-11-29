// About — standalone page, opened in the SAME tab from the dashboard's
// ABOUT button (route /about, guest-viewable, no login). This used to
// be the About tab inside My Account; it moved out so the account page
// keeps only Dashboard / Wallet / Notifications / Profile. The content
// is the public informational sections only: about text, how to play,
// and rules. The Account & password block was removed from here (the
// user asked for it out) — password reset stays reachable from the
// login popup ("Forgot password? Reset password"), and name/UPI edits
// stay in the Profile section of My Account. The page needs no session
// at all now, so it makes no API calls. Vercel rewrites /about to
// index.html so the SPA boots here.
//
// The page renders the SAME footer nav as the dashboard (FooterNav),
// so MY ACCOUNT works here exactly like RESULT CHART: same-tab
// navigation via window.location.href. There is no login dialog on this page, so USER LOGIN
// opens /my-account in a new tab — a guest lands on the login window
// there, a logged-in player on the account page. The nav sits in a
// .player-root wrapper so it looks identical to the dashboard's nav
// (deep-blue strip, orange buttons with dark text).
import { useEffect, useState } from "react";
import { BET, FooterNav, inr } from "./player";

function AboutPanel() {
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
          from 0 to 9 in any game. When the draw closes, one winning digit
          is declared in each game. Every entry on the winning digit is
          paid back at 2× your stake per winning entry into the player's Winning Amount.
        </p>
      </section>

      <section
        aria-label="How to play"
        className="border border-[var(--border)] bg-[var(--surface)] px-4 py-4 text-sm text-[var(--dim)]"
      >
        <h2 className="font-bold text-[var(--text)]">How to play</h2>
        <ol className="mt-1 list-decimal space-y-1 pl-5">
          <li>Receive money into your Deposit Amount by QR transfer — share your receive QR in Wallet and have another player scan it to send you money.</li>
          <li>
            On the Dashboard, type how many slots you want on each digit
            in the digit boxes, then press BUY for that game — each slot
            costs ₹11, and the total is taken from your account at once.
          </li>
          <li>Draws happen every 30 minutes, 09:00 AM – 09:00 PM IST. Betting closes before each draw, and the result shows for 3 minutes after the draw.</li>
          <li>If your digit wins, 2× your stake per winning entry lands in your Winning Amount instantly — a ₹11 entry pays ₹22.</li>
          <li>Claim your Winning Amount to your UPI ID from Wallet — claims open above ₹150, up to your claim limit in 12 hours (5 by default — the exact limit for your account is shown in Wallet).</li>
        </ol>
      </section>

      <section
        aria-label="Game rules"
        className="border border-[var(--border)] bg-[var(--surface)] px-4 py-4 text-sm text-[var(--dim)]"
      >
        <h2 className="font-bold text-[var(--text)]">Rules</h2>
        <ul className="mt-1 list-disc space-y-1 pl-5">
          <li>Each draw: 25 minutes of betting, then betting locks, then the result shows for 3 minutes. Draws run 09:00 AM – 09:00 PM IST only.</li>
          <li>One entry costs {inr(BET)}. Stakes are taken from your Deposit Amount first, then from your Winning Amount. You can buy entries on as many digits as you like, more than once.</li>
          <li>Every draw declares one winning digit per game.</li>
          <li>Every entry on the winning digit gets 2× its stake back into your Winning Amount, instantly. Losing stakes are lost — they were already taken when you pressed BUY.</li>
          <li>Your money is split in two: Deposit Amount (from QR transfers — playable, but never withdrawable, no matter how large) and Winning Amount (from wins — the only money you can claim).</li>
          <li>Claims: your Winning Amount must be more than ₹150, and you can claim at most 5 times in any 12 hours.</li>
          <li>Crowd entries also play each draw, so the counts are a real contest even when you play alone.</li>
        </ul>
      </section>
    </div>
  );
}

export function AboutPage() {
  const [appNote, setAppNote] = useState("");
  useEffect(() => {
    document.title = "About — Ending World";
  }, []);

  return (
    <div className="chart-page">
      <p className="chart-back">
        <a href="/">‹ Back to Ending World</a>
      </p>
      <h1>About</h1>
      <AboutPanel />
      <p className="chart-foot">Ending World • About</p>
      <div className="player-root">
        <FooterNav
          onResultChart={() => { window.location.href = "/result-chart"; }}
          onMyAccount={() => { window.location.href = "/my-account"; }}
          onUserLogin={() => window.open("/my-account", "_blank", "noopener")}
          onAbout={() => { window.location.href = "/about"; }}
          onApp={() => setAppNote("📱 Ending World Android App — coming soon.")}
        />
        {appNote && (
          <p className="chart-note" role="status">{appNote}</p>
        )}
      </div>
    </div>
  );
}
