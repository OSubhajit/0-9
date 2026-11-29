// Daily Result Chart — standalone page, opened in the SAME tab from the
// dashboard's RESULT CHART button (route /result-chart, guest-viewable,
// no login). Shows one IST date at a time: 25 draw slots, 09:00 AM to
// 09:00 PM every 30 minutes, with each game's declared result digit.
// Data comes from the server action getResultsByDate — real stored
// rounds where they exist; past dates in the last 7 years are filled
// with deterministic seeded digits where no round is stored (the same
// date always shows the same digits); a slot whose draw has not
// happened yet, a future date, or a date older than 7 years shows
// "—". The chart page itself renders whatever the action returns.
//
// The date picker is custom, like the reference screenshots: a day
// grid (Su–Sa), a month grid (Jan–Dec) and a year grid, with a
// "Today: …" footer. The date field shows DD-MM-YYYY in red, with a
// calendar button and a Search button.
// The chart page renders the SAME footer nav as the dashboard
// (FooterNav), so MY ACCOUNT works here exactly like RESULT CHART:
// same-tab navigation via window.location.href. There is no login dialog on this page,
// so USER LOGIN opens /my-account in a new tab — a guest lands on
// the login window there, a logged-in player on the account page.
// The nav sits in a .player-root wrapper so it looks identical to
// the dashboard's nav (deep-blue strip, orange buttons with dark
// text).
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
import { FooterNav } from "./player";

const IST_OFFSET_MS = (5 * 60 + 30) * 60_000;

type DateParts = { y: number; m: number; d: number }; // m: 0-based

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY_NAMES = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

function istParts(now: number): DateParts {
  const ist = new Date(now + IST_OFFSET_MS);
  return { y: ist.getUTCFullYear(), m: ist.getUTCMonth(), d: ist.getUTCDate() };
}

function toISO(p: DateParts): string {
  return `${p.y}-${String(p.m + 1).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

function toDisplay(p: DateParts): string {
  return `${String(p.d).padStart(2, "0")}-${String(p.m + 1).padStart(2, "0")}-${p.y}`;
}

function todayLong(now: number): string {
  const p = istParts(now);
  return `${MONTH_NAMES[p.m]} ${p.d}, ${p.y}`;
}

function validDate(p: DateParts): boolean {
  if (p.y < 2019 || p.y > 2035 || p.m < 0 || p.m > 11 || p.d < 1 || p.d > 31) return false;
  const days = new Date(Date.UTC(p.y, p.m + 1, 0)).getUTCDate();
  return p.d <= days;
}

function parseDisplay(text: string): DateParts | null {
  const m = text.trim().match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
  if (!m) return null;
  const p = { d: Number(m[1]), m: Number(m[2]) - 1, y: Number(m[3]) };
  return validDate(p) ? p : null;
}

function fmtDrawTime(drawAt: number): string {
  const ist = new Date(drawAt + IST_OFFSET_MS);
  const h = ist.getUTCHours();
  const mi = ist.getUTCMinutes();
  const ampm = h >= 12 ? "PM" : "AM";
  const hh = h % 12 === 0 ? 12 : h % 12;
  return `${String(hh).padStart(2, "0")}:${String(mi).padStart(2, "0")} ${ampm}`;
}

type PickerView = "day" | "month" | "year";

function DatePickerPopup(props: {
  selected: DateParts;
  onPick: (p: DateParts) => void;
  onClose: () => void;
}) {
  const today = istParts(Date.now());
  const [view, setView] = useState<PickerView>("day");
  // The month / year the popup is currently showing.
  const [viewYear, setViewYear] = useState(props.selected.y);
  const [viewMonth, setViewMonth] = useState(props.selected.m);
  // Year grid window start (12 years, like the reference 2019–2030).
  const [yearStart, setYearStart] = useState(2019);

  const daysInMonth = new Date(Date.UTC(viewYear, viewMonth + 1, 0)).getUTCDate();
  const firstWeekday = new Date(Date.UTC(viewYear, viewMonth, 1)).getUTCDay();
  const cells: (number | null)[] = [];
  for (let i = 0; i < firstWeekday; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(d);

  const isToday = (d: number) =>
    viewYear === today.y && viewMonth === today.m && d === today.d;
  const isSelected = (d: number) =>
    viewYear === props.selected.y && viewMonth === props.selected.m && d === props.selected.d;

  const shiftMonth = (delta: number) => {
    let m = viewMonth + delta;
    let y = viewYear;
    if (m < 0) { m = 11; y -= 1; }
    if (m > 11) { m = 0; y += 1; }
    setViewMonth(m);
    setViewYear(y);
  };

  return (
    <div className="rc-picker" role="dialog" aria-label="Choose a date">
      {view === "day" && (
        <>
          <div className="rc-picker-head">
            <button type="button" aria-label="Previous month" onClick={() => shiftMonth(-1)}>‹</button>
            <button type="button" className="rc-picker-title" onClick={() => setView("month")}>
              {MONTH_NAMES[viewMonth]}, {viewYear}
            </button>
            <button type="button" aria-label="Next month" onClick={() => shiftMonth(1)}>›</button>
          </div>
          <div className="rc-cal-grid rc-weekdays">
            {DAY_NAMES.map((d) => (
              <span key={d}>{d}</span>
            ))}
          </div>
          <div className="rc-cal-grid">
            {cells.map((d, i) =>
              d === null ? (
                <span key={`blank-${i}`} className="rc-cal-blank" />
              ) : (
                <button
                  type="button"
                  key={d}
                  className={
                    "rc-cal-day" +
                    (isToday(d) ? " rc-today" : "") +
                    (isSelected(d) ? " rc-selected" : "")
                  }
                  onClick={() => props.onPick({ y: viewYear, m: viewMonth, d })}
                >
                  {d}
                </button>
              ),
            )}
          </div>
        </>
      )}
      {view === "month" && (
        <>
          <div className="rc-picker-head">
            <button type="button" aria-label="Previous year" onClick={() => setViewYear(viewYear - 1)}>‹</button>
            <button type="button" className="rc-picker-title" onClick={() => setView("year")}>
              {viewYear}
            </button>
            <button type="button" aria-label="Next year" onClick={() => setViewYear(viewYear + 1)}>›</button>
          </div>
          <div className="rc-month-grid">
            {MONTH_SHORT.map((name, i) => (
              <button
                type="button"
                key={name}
                className={
                  "rc-month-cell" +
                  (viewYear === today.y && i === today.m ? " rc-today" : "") +
                  (viewYear === props.selected.y && i === props.selected.m ? " rc-selected" : "")
                }
                onClick={() => {
                  setViewMonth(i);
                  setView("day");
                }}
              >
                {name}
              </button>
            ))}
          </div>
        </>
      )}
      {view === "year" && (
        <>
          <div className="rc-picker-head">
            <button type="button" aria-label="Earlier years" onClick={() => setYearStart(yearStart - 12)}>‹</button>
            <span className="rc-picker-title">{yearStart}–{yearStart + 11}</span>
            <button type="button" aria-label="Later years" onClick={() => setYearStart(yearStart + 12)}>›</button>
          </div>
          <div className="rc-year-grid">
            {Array.from({ length: 12 }, (_, i) => yearStart + i).map((y) => (
              <button
                type="button"
                key={y}
                className={
                  "rc-year-cell" +
                  (y === today.y ? " rc-today" : "") +
                  (y === props.selected.y ? " rc-selected" : "")
                }
                onClick={() => {
                  setViewYear(y);
                  setView("month");
                }}
              >
                {y}
              </button>
            ))}
          </div>
        </>
      )}
      <div className="rc-picker-foot">Today: {todayLong(Date.now())}</div>
      <button type="button" className="rc-picker-close" onClick={props.onClose}>
        Close
      </button>
    </div>
  );
}

export function ResultChartPage() {
  const today = istParts(Date.now());
  const [selected, setSelected] = useState<DateParts>(today);
  const [fieldText, setFieldText] = useState(toDisplay(today));
  const [pickerOpen, setPickerOpen] = useState(false);
  const [fieldError, setFieldError] = useState("");
  const [appNote, setAppNote] = useState("");

  useEffect(() => {
    document.title = "Daily Result Chart — Ending World";
  }, []);

  const dateISO = toISO(selected);
  const query = useQuery({
    queryKey: ["resultsByDate", dateISO],
    queryFn: () => api.getResultsByDate({ date: dateISO }),
  });

  const loadDate = (p: DateParts) => {
    setSelected(p);
    setFieldText(toDisplay(p));
    setFieldError("");
    setPickerOpen(false);
  };

  const onSearch = () => {
    const p = parseDisplay(fieldText);
    if (!p) {
      setFieldError("Enter a date as DD-MM-YYYY, e.g. 29-11-2026.");
      return;
    }
    loadDate(p);
  };

  const slots = query.data?.slots ?? [];

  return (
    <div className="chart-page">
      <p className="chart-back">
        <a href="/">‹ Back to Ending World</a>
      </p>
      <h1>Daily Result Chart</h1>
      <div className="chart-select">
        <label htmlFor="rc-date">Select Date</label>
        <input
          id="rc-date"
          value={fieldText}
          onChange={(e) => {
            setFieldText(e.target.value);
            setFieldError("");
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") onSearch();
          }}
          onFocus={() => setPickerOpen(true)}
          inputMode="numeric"
          autoComplete="off"
          aria-label="Select date, DD-MM-YYYY"
        />
        <button
          type="button"
          className="rc-cal-btn"
          aria-label="Open calendar"
          onClick={() => setPickerOpen((v) => !v)}
        >
          📅
        </button>
        <button type="button" className="rc-search-btn" onClick={onSearch}>
          Search
        </button>
        {pickerOpen && (
          <DatePickerPopup
            selected={selected}
            onPick={loadDate}
            onClose={() => setPickerOpen(false)}
          />
        )}
      </div>
      {fieldError && (
        <p className="chart-error" role="alert">{fieldError}</p>
      )}
      {query.isPending ? (
        <p className="chart-status">Loading results…</p>
      ) : query.isError ? (
        <p className="chart-error" role="alert">
          Could not load results — {query.error instanceof Error ? query.error.message : "try again."}
        </p>
      ) : (
        <>
          <div className="chart-table-wrap">
            <table className="chart-table">
              <thead>
                <tr>
                  <th>DrawTime</th>
                  <th>7 SANGAM</th>
                  <th>7 CHETAK</th>
                  <th>7 SUPER</th>
                </tr>
              </thead>
              <tbody>
                {slots.map((s, i) => (
                  <tr key={s.drawAt} className={i % 2 === 1 ? "alt" : undefined}>
                    <td className="rc-time">{fmtDrawTime(s.drawAt)}</td>
                    <td>{s.sangam ?? "—"}</td>
                    <td>{s.chetak ?? "—"}</td>
                    <td>{s.super ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="chart-note">
            Results for {toDisplay(selected)} — draws run every 30 minutes,
            9:00 AM to 9:00 PM IST. “—” means no result declared yet for
            that draw.
          </p>
        </>
      )}
      <p className="chart-foot">Ending World • Daily Result Chart</p>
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
