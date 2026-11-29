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

import { useState } from "react";
import { PlayerApp } from "./player";
import { AdminApp } from "./admin";
import { ResultChartPage } from "./resultchart";

export function App() {
  const [adminToken, setAdminToken] = useState("");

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

  return (
    <div>
      {adminToken ? (
        <AdminApp token={adminToken} onExit={() => setAdminToken("")} />
      ) : (
        <PlayerApp onAdminUnlocked={(t) => setAdminToken(t)} />
      )}
    </div>
  );
}
