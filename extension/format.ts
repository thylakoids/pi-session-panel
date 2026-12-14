import { sliceByColumn, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";

/** The working glyph, following Claude Code 2.1.304. */
const SPINNER_FRAMES = ["·", "✢", "✳", "✶", "✻", "✽"] as const;
export function spinnerGlyphAt(elapsed: number): string {
  const eased = (1 - Math.cos(2 * Math.PI * elapsed / 2000)) / 2;
  return SPINNER_FRAMES[Math.round(eased * (SPINNER_FRAMES.length - 1))]!;
}

/** Single-line labels from sessions and RPC events must stay inside their cells. */
export function cleanLabel(text: string): string {
  return stripTerminalSequences(text).replace(/\s+/g, " ").trim();
}

export function padEndVisible(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Duration of a running session, to the second: 7s, 1m07s, 1h02m. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

/** Coarse age for a session that is not running: now, 4m, 3h, 2d. */
export function formatAge(updatedAt: number, at = Date.now()): string {
  const delta = Math.max(0, at - updatedAt);
  if (delta < MINUTE) return "now";
  if (delta < HOUR) return `${Math.floor(delta / MINUTE)}m`;
  if (delta < DAY) return `${Math.floor(delta / HOUR)}h`;
  return `${Math.floor(delta / DAY)}d`;
}

/** Keep the project name visible when the parent path does not fit. */
export function shortCwd(cwd: string, width: number): string {
  const home = process.env.HOME;
  const path = home && (cwd === home || cwd.startsWith(home + "/")) ? "~" + cwd.slice(home.length) : cwd;
  const size = visibleWidth(path);
  if (size <= width) return path;
  const parts = path.split("/");
  let tail = parts.pop()!;
  const root = parts.shift() ?? "";
  const prefix = root + "/…/";
  if (visibleWidth(prefix + tail) > width) {
    if (visibleWidth(tail) <= width) return tail;
    return "…" + sliceByColumn(path, size - width + 1, width - 1, true);
  }
  while (parts.length && visibleWidth(prefix + parts.at(-1) + "/" + tail) <= width) {
    tail = parts.pop() + "/" + tail;
  }
  return prefix + tail;
}
