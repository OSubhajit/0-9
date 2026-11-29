// Inspect deterrents — PLAYER side only (the admin console is untouched).
//
// These are DETERRENTS, not security. DevTools is a browser feature and
// no website can truly remove it: the browser's own menus still exist,
// and anyone determined can fetch the page another way. The real
// protection is server-side — no secrets ship in the client bundle,
// and every admin action needs a one-time grant plus the console
// password, with lockout after 5 wrong attempts.
//
// What this does, while the player pages are open:
// - blocks the right-click context menu,
// - intercepts the usual inspect shortcuts (F12, Ctrl/Cmd+Shift+I/J/C,
//   Ctrl/Cmd+U view-source, Ctrl/Cmd+S save),
// - watches for DevTools opening (the window-size gap it leaves) and
//   blanks the page with a notice while it stays open.

import { useEffect } from "react";

const DEVTOOLS_GAP_PX = 160;
const OVERLAY_ID = "inspect-blocked-overlay";

function isInspectShortcut(e: KeyboardEvent): boolean {
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  if (e.key === "F12") return true;
  if (mod && e.shiftKey && (k === "i" || k === "j" || k === "c")) return true;
  if (mod && (k === "u" || k === "s")) return true;
  return false;
}

function showOverlay(): void {
  if (document.getElementById(OVERLAY_ID)) return;
  const el = document.createElement("div");
  el.id = OVERLAY_ID;
  el.setAttribute("role", "alert");
  el.style.cssText =
    "position:fixed;inset:0;z-index:99999;background:#1e3a8a;color:#fff;" +
    "display:flex;align-items:center;justify-content:center;text-align:center;" +
    "font-family:system-ui,sans-serif;font-size:18px;padding:24px;";
  el.textContent = "Inspect is disabled on this site. Please close DevTools to continue.";
  document.body.appendChild(el);
}

function hideOverlay(): void {
  document.getElementById(OVERLAY_ID)?.remove();
}

export function useInspectDeterrents(): void {
  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isInspectShortcut(e)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    const checkDevTools = () => {
      const gapW = window.outerWidth - window.innerWidth;
      const gapH = window.outerHeight - window.innerHeight;
      if (gapW > DEVTOOLS_GAP_PX || gapH > DEVTOOLS_GAP_PX) showOverlay();
      else hideOverlay();
    };
    const timer = window.setInterval(checkDevTools, 500);
    document.addEventListener("contextmenu", onContextMenu);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", checkDevTools);
    checkDevTools();
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("contextmenu", onContextMenu);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", checkDevTools);
      hideOverlay();
    };
  }, []);
}
