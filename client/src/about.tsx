// About — standalone page, opened in a NEW tab from the dashboard's
// ABOUT button (route /about, guest-viewable, no login). This used to
// be the About tab inside My Account; it moved out so the account page
// keeps only Dashboard / Wallet / Notifications / Profile. The content
// is unchanged: about text, how to play, rules, and Account & password.
// The informational sections show for everyone. The Account & password
// block shows the account only for a logged-in player (the session is
// restored from the same localStorage token the dashboard uses); a
// guest sees a login prompt there instead — password reset is never
// exposed without a session, mirroring how the QR section handles
// guests. Vercel rewrites /about to index.html so the SPA boots here.
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import {
  BET,
  TOKEN_KEY,
  inr,
  ResetPasswordModal,
  type SessionUser,
} from "./player";

function AboutPanel(props: {
  user: SessionUser | null;
  accountLoading: boolean;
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

      <section
        aria-label="Account and password"
        className="border border-[var(--border)] bg-[var(--surface)] px-4 py-4"
      >
        <h2 className="text-base font-bold">Account &amp; password</h2>
        {props.accountLoading ? (
          <p className="mt-1 text-sm text-[var(--dim)]">
            Loading your account…
          </p>
        ) : props.user ? (
          <>
            <p className="mono mt-1 text-sm text-[var(--dim)]">
              {props.user.phone}
              {props.user.name ? ` · ${props.user.name}` : ""}
              {props.user.upiId ? ` · ${props.user.upiId}` : ""}
            </p>
            <p className="mt-1 text-sm text-[var(--dim)]">
              {props.user.hasPassword
                ? "You have a password set. You can log in with OTP or with your password."
                : "You don't have a password set yet. Resetting below lets you set one — verify with the OTP."}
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
          </>
        ) : (
          <>
            <p className="mt-1 text-sm text-[var(--dim)]">
              Log in to see your account and reset your password.
            </p>
            <button
              type="button"
              onClick={() =>
                window.open("/my-account", "_blank", "noopener")
              }
              className="mt-3 w-full border border-[var(--accent)] px-3 py-2 font-bold text-[var(--accent)]"
            >
              Log in
            </button>
            <p className="mt-2 text-xs text-[var(--dim)]">
              Password reset is also available from the login popup — tap
              "Forgot password? Reset password" there.
            </p>
          </>
        )}
      </section>
    </div>
  );
}

export function AboutPage() {
  const [resetOpen, setResetOpen] = useState(false);
  // Same session restore as the dashboard: the player token lives in
  // localStorage and is revalidated by the getSession query. No token
  // (or an expired one) means a guest — the page still renders, with
  // a login prompt in place of the Account & password block.
  const [token, setToken] = useState(
    () => localStorage.getItem(TOKEN_KEY) ?? "",
  );

  useEffect(() => {
    document.title = "About — Ending World";
  }, []);

  const session = useQuery({
    queryKey: ["session", token],
    queryFn: () => api.getSession({ token }),
    enabled: token.length > 0,
  });
  const user = session.data?.user ?? null;
  const accountLoading = token.length > 0 && session.isPending;

  // A restored token that no longer validates (expired after 30 days,
  // or logged out from another tab) is dropped so the page settles as
  // a guest instead of a half-logged-in shell — same as the dashboard.
  useEffect(() => {
    if (token && session.isSuccess && !session.data?.user) {
      localStorage.removeItem(TOKEN_KEY);
      setToken("");
    }
  }, [token, session.isSuccess, session.data]);

  return (
    <div className="chart-page">
      <p className="chart-back">
        <a href="/">‹ Back to Ending World</a>
      </p>
      <h1>About</h1>
      <AboutPanel
        user={user}
        accountLoading={accountLoading}
        onResetPassword={() => setResetOpen(true)}
      />
      {resetOpen && user && (
        <ResetPasswordModal
          initialPhone={user.phone}
          onClose={() => setResetOpen(false)}
        />
      )}
      <p className="chart-foot">Ending World • About</p>
    </div>
  );
}
