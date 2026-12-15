// Observe provider usage, persist its cache and apply threshold and ordering policy.
// Docs: references/runner.md, section on usage thresholds.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { byCodePoint } from "../common/digest.ts";
import { atomicWrite, isRecord, now } from "../common/files.ts";

export const DEFAULT_QUOTA_THRESHOLD = 0.85;
export const THRESHOLD_ENV = "AGENT_RUNNER_QUOTA_THRESHOLD";
export const DEFAULT_QUOTA_GRACE = 900;
export const USAGE_POLL_SECONDS = 15;
export const WEEKLY = "seven_day";
export const STOP_FILE = "quota-threshold.txt";
const WINDOW_NAMES = new Map([
  [300, "five_hour"],
  [10080, WEEKLY],
]);
const warnedUsage = new Set<string>();

/** `used` is a 0-1 fraction; `resets_at` is epoch seconds. */
export interface Window {
  used: number;
  resets_at: number | null;
}
export type Windows = Record<string, Window>;
type Usage = Record<string, { observed_utc?: string; windows: Windows }>;

const number = (value: unknown): number | null =>
  typeof value === "number" ? value : null;

export function windowName(minutes: number): string {
  return WINDOW_NAMES.get(minutes) ?? "window_" + minutes + "m";
}

/** Usage windows reported by one provider event. */
export function usageFromEvent(event: unknown): Windows {
  if (!isRecord(event)) return {};
  const windows: Windows = {};
  if (event["type"] === "rate_limit_event") {
    // Claude: rate_limit_info.unifiedWindows.<name>.{utilization (0-1), resetsAt, status}.
    const info = isRecord(event["rate_limit_info"])
      ? event["rate_limit_info"]
      : {};
    let found = info["unifiedWindows"];
    if (!isRecord(found) && info["rateLimitType"])
      found = { [String(info["rateLimitType"])]: info };
    for (const [name, window] of Object.entries(isRecord(found) ? found : {})) {
      if (!isRecord(window)) continue;
      let used = number(window["utilization"]);
      if (window["status"] === "rejected") used = Math.max(used ?? 0, 1);
      if (used !== null)
        windows[name] = { used, resets_at: number(window["resetsAt"]) };
    }
    return windows;
  }
  // Codex: event_msg/token_count payload (rollout file) or the same payload on stdout.
  const payload = event["type"] === "event_msg" ? event["payload"] : event;
  if (!isRecord(payload) || payload["type"] !== "token_count") return {};
  const limits = payload["rate_limits"];
  for (const window of isRecord(limits) ? Object.values(limits) : []) {
    if (!isRecord(window)) continue;
    const used = number(window["used_percent"]);
    const minutes = number(window["window_minutes"]);
    if (used !== null && minutes !== null) {
      windows[windowName(Math.trunc(minutes))] = {
        used: used / 100,
        resets_at: number(window["resets_at"]),
      };
    }
  }
  return windows;
}

/** Latest value of every window reported in a JSONL stream. */
export function usageFromLines(lines: string[]): Windows {
  const windows: Windows = {};
  for (const line of lines) {
    if (!line.includes("rate_limit")) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    Object.assign(windows, usageFromEvent(event));
  }
  return windows;
}

export function readLines(path: string): string[] {
  try {
    return readFileSync(path, "utf8").split(/\r\n|\r|\n/);
  } catch {
    return [];
  }
}

function digitEntries(directories: string[]): string[] {
  return directories.flatMap((directory) => {
    try {
      return readdirSync(directory)
        .filter((name) => /^[0-9]/.test(name))
        .map((name) => join(directory, name));
    } catch {
      return [];
    }
  });
}

/** Newest Codex rollout files; Codex records rate limits there on every token_count event. */
export function codexRollouts(
  since: number | null = null,
  limit = 3,
): string[] {
  const root = join(
    process.env["CODEX_HOME"] || join(homedir(), ".codex"),
    "sessions",
  );
  const days = digitEntries(digitEntries(digitEntries([root])))
    .sort(byCodePoint)
    .reverse()
    .slice(0, 3);
  const found: [number, string][] = [];
  for (const day of days) {
    let names: string[];
    try {
      names = readdirSync(day);
    } catch {
      continue;
    }
    for (const name of names.filter(
      (item) => item.startsWith("rollout-") && item.endsWith(".jsonl"),
    )) {
      const path = join(day, name);
      let modified: number;
      try {
        modified = statSync(path).mtimeMs / 1000;
      } catch {
        continue;
      }
      if (since === null || modified >= since) found.push([modified, path]);
    }
  }
  found.sort((a, b) => b[0] - a[0] || byCodePoint(b[1], a[1]));
  return found.slice(0, limit).map(([, path]) => path);
}

/** Latest known usage: the runner's saved snapshot, Codex rollout files, then the run's own stdout. */
export function observedUsage(
  provider: string,
  directory: string,
  stdout: string | null = null,
  since: number | null = null,
): Windows {
  const windows: Windows = {};
  // A cached window without a reset time can never expire, so only live reports may use one.
  for (const [name, window] of Object.entries(
    loadUsage(directory)[provider]?.windows ?? {},
  )) {
    if (window.resets_at !== null && window.resets_at !== undefined)
      windows[name] = window;
  }
  if (provider === "codex") {
    for (const path of codexRollouts(since).reverse())
      Object.assign(windows, usageFromLines(readLines(path)));
  }
  if (stdout !== null)
    Object.assign(windows, usageFromLines(readLines(stdout)));
  return windows;
}

function validWindow(window: unknown): boolean {
  return (
    isRecord(window) &&
    number(window["used"]) !== null &&
    (window["resets_at"] === null ||
      window["resets_at"] === undefined ||
      number(window["resets_at"]) !== null)
  );
}

/** The runner's usage cache; a damaged or wrong-shaped file counts as no cache. */
export function loadUsage(directory: string): Usage {
  const path = join(directory, "usage.json");
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    data = undefined;
  }
  const valid =
    isRecord(data) &&
    Object.values(data).every(
      (entry) =>
        isRecord(entry) &&
        isRecord(entry["windows"]) &&
        Object.values(entry["windows"]).every(validWindow),
    );
  if (valid) return data as Usage;
  if (!warnedUsage.has(path)) {
    warnedUsage.add(path);
    console.error("Ignoring unreadable usage cache: " + path);
  }
  return {};
}

export function saveUsage(
  directory: string,
  provider: string,
  windows: Windows,
): void {
  if (Object.keys(windows).length === 0) return;
  const data = loadUsage(directory);
  data[provider] = { observed_utc: now(), windows };
  atomicWrite(
    join(directory, "usage.json"),
    JSON.stringify(data, null, 2) + "\n",
  );
}

/** A window whose reset time has passed counts as unused. */
export function currentUsed(
  window: Window,
  clock: number | null = null,
): number {
  const reset = window.resets_at;
  if (
    reset !== null &&
    reset !== undefined &&
    reset <= (clock ?? Date.now() / 1000)
  )
    return 0;
  return window.used ?? 0;
}

const percent = (fraction: number) => Math.round(fraction * 100) + "%";

/** Describe the first window at or above the threshold, or return null. */
export function overThreshold(
  windows: Windows,
  threshold: number,
  clock: number | null = null,
): string | null {
  for (const name of Object.keys(windows).sort(byCodePoint)) {
    const used = currentUsed(windows[name]!, clock);
    if (used >= threshold)
      return (
        name +
        " " +
        percent(used) +
        " used (threshold " +
        percent(threshold) +
        ")"
      );
  }
  return null;
}

export function weeklyHeadroom(
  windows: Windows,
  clock: number | null = null,
): number | null {
  const window = windows[WEEKLY];
  return window === undefined ? null : 1 - currentUsed(window, clock);
}

/** Providers to try: under-threshold first, more weekly headroom first when both are known. */
/**
 * The order to try providers in. The listed order stands, except that a provider whose usage is known to be at
 * or over the threshold moves to the end. With `byHeadroom`, the provider with more known weekly headroom goes
 * first (two providers, both weekly windows known).
 */
export function orderProviders(
  providers: string[],
  usage: Record<string, Windows>,
  threshold: number,
  options: { clock?: number | null; byHeadroom?: boolean } = {},
): string[] {
  const clock = options.clock ?? null;
  const ordered = [...providers];
  if (options.byHeadroom && ordered.length === 2) {
    const headroom = ordered.map((provider) => weeklyHeadroom(usage[provider] ?? {}, clock));
    if (headroom[0] !== null && headroom[1] !== null && headroom[1]! > headroom[0]!) ordered.reverse();
  }
  const spent = (provider: string) =>
    Number(overThreshold(usage[provider] ?? {}, threshold, clock) !== null);
  return ordered.sort((a, b) => spent(a) - spent(b));
}
