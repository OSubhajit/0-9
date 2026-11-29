// Number Game 0–9 — two sides, ONE shared backend, no routes between
// them.
//
// The plain entry always renders the Player side. There is no admin
// address, no admin link, and no switcher: the Admin side exists only
// in memory, reached solely through the player login flow — when the
// admin mobile number's OTP verifies, the server issues a one-time
// grant and the login popup shows a choice that only that number ever
// sees: "Open Player Side" (the grant is exchanged for a normal player
// session, no password) or "Open Admin Panel" (the login popup then
// asks for the admin password, and the server checks it against the
// grant before this shell is handed an admin session token). Any other
// number goes straight to the player dashboard with no choice shown.
// Reloading the page drops the ADMIN token and returns to the Player
// side, so the admin console can never be reopened without repeating
// the OTP and password steps. (The PLAYER token is different — it is
// stored in localStorage by the player site and restored on reload,
// see player.tsx, so a signed-in player stays signed in.)
//
// Both sides call the same server actions against the same shared
// database, so what happens on one side is exactly what the other side
// sees.

import { lazy, Suspense, useState } from "react";
import { PlayerApp } from "./player";
import { ResultChartPage } from "./resultchart";
import { AboutPage } from "./about";
import { ProfilePage } from "./profile";

// The admin console is NOT part of the player bundle: it loads as a
// separate chunk only after the hidden entry unlocks it (OTP for the
// admin number + console password). A player inspecting the initial
// bundle therefore finds no admin UI code and no admin action calls in
// it — the entry point itself (the post-OTP choice in the player login
// flow) still has to live in the player code, because the server's
// admin grant is answered there, but the console itself stays out.
const AdminApp = lazy(() =>
  import("./admin").then((m) => ({ default: m.AdminApp })),
);

export function App() {
  const [adminToken, setAdminToken] = useState("");

  // The admin console is checked first: an admin unlock issued from
  // any tab (dashboard, /my-account) must reach the console, not be
  // swallowed by a route's early return below.
  if (adminToken) {
    return (
      <div>
        <Suspense
          fallback={
            <div style={{ padding: 40, textAlign: "center" }}>Loading…</div>
          }
        >
          <AdminApp token={adminToken} onExit={() => setAdminToken("")} />
        </Suspense>
      </div>
    );
  }

  // Standalone Daily Result Chart page: the dashboard's RESULT CHART
  // button opens /result-chart in a new tab, and the page loads
  // directly by URL with no login (results are public). Vercel
  // rewrites /result-chart to index.html so the SPA boots here.
  const path =
    typeof window !== "undefined"
      ? window.location.pathname.replace(/\/$/, "")
      : "";
  if (path === "/result-chart") {
    return <ResultChartPage />;
  }

  // Standalone My Account page: the dashboard's MY ACCOUNT button
  // opens /my-account in a new tab, and the page loads directly by
  // URL. Logged in, it shows the account; a guest gets the login
  // window there. Vercel rewrites /my-account to index.html too.
  if (path === "/my-account") {
    return <PlayerApp onAdminUnlocked={(t) => setAdminToken(t)} startOnAccount />;
  }

  // Standalone About page: the dashboard's ABOUT button opens /about
  // in a new tab, and the page loads directly by URL with no login
  // (about, how to play and rules are public). Vercel rewrites /about
  // to index.html too.
  if (path === "/about") {
    return <AboutPage />;
  }

  // Standalone Profile page: the dashboard's PROFILE button opens
  // /profile in the SAME tab, and the page loads directly by URL.
  // Logged in, it shows the Profile section; a guest gets the login
  // window there (Terms are skipped on this page, like /my-account).
  // Vercel rewrites /profile to index.html too.
  if (path === "/profile") {
    return <ProfilePage onAdminUnlocked={(t) => setAdminToken(t)} />;
  }

  return (
    <div>
      <PlayerApp onAdminUnlocked={(t) => setAdminToken(t)} />
    </div>
  );
}
