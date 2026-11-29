// Profile — standalone page, opened in the SAME tab from the
// dashboard's PROFILE button (route /profile). This used to be the
// Profile tab inside My Account; it moved out so the account page
// keeps only Dashboard / Wallet / Notifications. The Profile section
// itself is unchanged (detail rows, edit name & UPI form, Reset
// password, Log out) — it just lives here now, reusing the exported
// ProfilePanel from player.tsx with the redesign styling (the acct-*
// rules live under .player-root, so the panel renders inside one).
//
// Guests get the login window first (Terms are skipped on this page,
// like /my-account): the login popup auto-opens, and after login the
// Profile section shows. A guest who closes the popup sees a login
// prompt with a Log in button instead. The session is restored from
// the same localStorage token as the dashboard and revalidated by
// getSession; a dead token is dropped so the page settles as a guest.
// The login window still handles the admin number through OTP to the
// choice screen (onAdminUnlocked is passed through to App).
// Vercel rewrites /profile to index.html so the SPA boots here.
//
// The page renders the SAME footer nav as the dashboard (FooterNav),
// so the other buttons work here exactly as on the dashboard: same-tab
// navigation via window.location.href. The nav sits in a .player-root
// wrapper so it looks identical to the dashboard's nav (deep-blue
// strip, orange buttons with dark text).
import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";
import {
  AuthModal,
  FooterNav,
  ProfilePanel,
  ResetPasswordModal,
  TOKEN_KEY,
  VISITED_KEY,
} from "./player";
import type { SessionUser } from "./player";

export function ProfilePage(props: {
  // Called only when the login flow completes the admin branch of the
  // hidden entry (admin number's OTP verified, admin panel chosen,
  // console password checked). Ordinary logins never touch this.
  onAdminUnlocked: (token: string) => void;
}) {
  const queryClient = useQueryClient();
  // The player session survives a reload: the server issues 30-day
  // sessions, and the token is stored in localStorage on login and
  // restored here on load, then revalidated by the getSession query
  // below. (The ADMIN token is different — it lives only in memory in
  // App.tsx and is deliberately dropped on reload.)
  const [token, setToken] = useState(
    () => localStorage.getItem(TOKEN_KEY) ?? "",
  );
  const [loginUser, setLoginUser] = useState<SessionUser | null>(null);
  const [authOpen, setAuthOpen] = useState(false);
  const [authMode, setAuthMode] = useState<"signup" | "login">(
    () => (localStorage.getItem(VISITED_KEY) === "1" ? "login" : "signup"),
  );
  const [authDismissed, setAuthDismissed] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [appNote, setAppNote] = useState("");

  useEffect(() => {
    document.title = "Profile — Ending World";
  }, []);

  const session = useQuery({
    queryKey: ["session", token],
    queryFn: () => api.getSession({ token }),
    enabled: token.length > 0,
  });
  const user = session.data?.user ?? loginUser;

  // If the restored token no longer validates (expired after 30 days,
  // or logged out from another tab), the server returns a null user:
  // drop the dead token so the login window appears instead of a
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

  // Guests get the login window first: open the login/signup popup
  // once, unless the guest already closed it. While a restored token
  // is still being validated, wait — do not flash the login popup at
  // a player whose session is about to restore itself.
  useEffect(() => {
    if (!authOpen && !user && !authDismissed && !(token && session.isPending)) {
      // Read the visited flag live: it may have flipped since mount
      // (e.g. after a signup + logout), so the modal opens in the
      // right mode.
      const visitedNow = localStorage.getItem(VISITED_KEY) === "1";
      setAuthMode(visitedNow ? "login" : "signup");
      setAuthOpen(true);
    }
  }, [authOpen, user, authDismissed, token, session.isPending]);

  const openAuth = () => {
    const visitedNow = localStorage.getItem(VISITED_KEY) === "1";
    setAuthMode(visitedNow ? "login" : "signup");
    setAuthDismissed(false);
    setAuthOpen(true);
  };

  const handleLoggedIn = (t: string, u: SessionUser) => {
    setAuthOpen(false);
    localStorage.setItem(TOKEN_KEY, t);
    localStorage.setItem(VISITED_KEY, "1");
    setToken(t);
    setLoginUser(u);
    queryClient.invalidateQueries();
  };

  const logout = useMutation({
    mutationFn: async () => await api.logout({ token }),
    onSettled: () => {
      localStorage.removeItem(TOKEN_KEY);
      setToken("");
      setLoginUser(null);
      // After logging out the guest lands on the login window again.
      setAuthDismissed(false);
    },
  });

  return (
    <div className="chart-page">
      <p className="chart-back">
        <a href="/">‹ Back to Ending World</a>
      </p>
      <div className="player-root">
        {user ? (
          <ProfilePanel
            token={token}
            user={user}
            onResetPassword={() => setResetOpen(true)}
            onLogout={() => logout.mutate()}
          />
        ) : !authOpen ? (
          <section className="acct-card" aria-label="Log in to see your profile">
            <h2>Log in</h2>
            <p className="acct-sub">
              Log in to see your profile — your details, name &amp; UPI ID,
              password reset and log out live here.
            </p>
            <button
              type="button"
              onClick={openAuth}
              className="acct-btn-primary"
            >
              Log in
            </button>
          </section>
        ) : null}
      </div>
      <p className="chart-foot">Ending World • Profile</p>
      <div className="player-root">
        <FooterNav
          onResultChart={() => { window.location.href = "/result-chart"; }}
          onMyAccount={() => { window.location.href = "/my-account"; }}
          onProfile={() => { window.location.href = "/profile"; }}
          onAbout={() => { window.location.href = "/about"; }}
          onApp={() => setAppNote("📱 Ending World Android App — coming soon.")}
        />
        {appNote && (
          <p className="chart-note" role="status">{appNote}</p>
        )}
      </div>

      {/* Login window for guests — first thing on this page. */}
      {!user && authOpen && (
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

      {/* Password reset opened from the Profile section. */}
      {resetOpen && user && (
        <ResetPasswordModal
          initialPhone={user.phone}
          onClose={() => setResetOpen(false)}
        />
      )}
    </div>
  );
}
