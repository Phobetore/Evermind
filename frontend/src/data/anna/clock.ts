/** The server's time, for what one window compares with a date another wrote: whether a turn is
 *  still being written elsewhere, whether a lease is stale. A device's clock can be hours off, or
 *  set while the page runs: nothing is judged by it. */
import { DataError } from "../errors";
import { mono, now } from "./host";
import * as kv from "./kv";
import { keys } from "./schema";

const MINUTE = 60_000;

/** A measure is taken again after this long. Measuring costs a write and a listing; a clock that
 *  drifts moves by milliseconds in an hour. What guards against a clock set while the page runs is
 *  the jump rule, not this. */
export const CLOCK_FRESH_MS = 10 * MINUTE;
/** A measure whose write took longer than this is not kept: its error is half of it, which stays
 *  well under the minute a turn's page is given before another takes it over. */
export const CLOCK_RTT_MAX_MS = 30_000;
/** After a measure that failed, none is tried again before this: on a slow link each attempt is
 *  one more write in line behind the ones that made it fail. */
export const CLOCK_RETRY_MS = 15_000;
/** The device's clock and its monotonic clock part by more than this only when the time was set
 *  or the device slept with its monotonic clock stopped: a drift, or a correction by slewing, is
 *  far smaller. The offset is then forgotten. */
export const CLOCK_JUMP_MS = 2_000;

/** A time as the server writes it (`2026-11-10T21:07:27.354102`, no zone), in milliseconds; null
 *  for anything else. Read as UTC: the server's own zone does not matter, as such times are only
 *  ever compared with one another. */
export function serverMs(at: unknown): number | null {
  if (typeof at !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?$/.exec(at);
  if (!m) return null;
  const ms = m[7] ? Number(m[7].padEnd(3, "0").slice(0, 3)) : 0;
  const time = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], ms);
  return Number.isFinite(time) ? time : null;
}

/** A time of `serverTime` written the way the server writes its dates, for a date kept in a value
 *  that `serverMs` and `fresh` read back like any other. */
export function serverStamp(ms: number): string {
  return new Date(ms).toISOString().replace("Z", "") + "000";
}

const kindOf = (error: unknown) => (error as { kind?: unknown } | null)?.kind;

/** The latest date of the listing of `meta/`: what the server wrote last there, so never later than
 *  its time now. A sweep that starts from it is late, never early. */
async function latestOfMeta(signal?: AbortSignal): Promise<string> {
  let latest: string | null = null;
  for (const item of await kv.listKeys("meta/", () => signal?.aborted === true)) {
    const time = serverMs(item.updated_at);
    if (time !== null && (latest === null || time > serverMs(latest)!)) latest = item.updated_at;
  }
  if (latest === null) throw new Error("The server's time could not be told.");
  return latest;
}

/** How the server's time was told: read from the clock just written (`exact`), from the latest date
 *  under `meta/` because a full storage refused the clock (`full`), or from that same date because
 *  the clock was written but its date could not be read (`unread`). */
export type Told = "exact" | "full" | "unread";

/** The server's time, and how it was told. `signal` stops it: nothing more is asked for. */
export async function told(signal?: AbortSignal): Promise<{ at: string; told: Told }> {
  try {
    await kv.update<{ n: string }>(keys.clock, () => ({ n: kv.unique() }), { create: true, signal });
    const line = await kv.listed(keys.clock, { signal });
    if (line && serverMs(line.updated_at) !== null) return { at: line.updated_at!, told: "exact" };
    return { at: await latestOfMeta(signal), told: "unread" };
  } catch (error) {
    if (kindOf(error) !== "storage_full") throw error;
  }
  return { at: await latestOfMeta(signal), told: "full" };
}

/** The server's time: `meta/clock` written with a value it never held, and its date read back by a
 *  listing. A full storage refuses the write: the latest date under `meta/` then stands for it. */
export async function serverNow(signal?: AbortSignal): Promise<string> {
  return (await told(signal)).at;
}

/** The offset kept: the server's time less the device's, and when it was measured by both of the
 *  device's clocks. */
type Offset = { offset: number; at: number; atMono: number };

let kept: Offset | null = null;
let measuring: Promise<void> | null = null;
let failedAt: number | null = null;
let shown = false;

/** The device's two clocks parted since the measure: the offset no longer says anything. */
function jumped(o: Offset): boolean {
  return Math.abs(now() - o.at - (mono() - o.atMono)) > CLOCK_JUMP_MS;
}

/** The offset kept, once the jump rule has had its say. */
function offset(): Offset | null {
  if (kept && jumped(kept)) kept = null;
  return kept;
}

/** One measure: `meta/clock` written with a value it never held, under metadata naming it, and its
 *  date read back. The server dated it between the moment the write left and the moment it was
 *  answered, whatever attempts it took: the error is at most half that time. */
async function measure(): Promise<void> {
  const a = now();
  const ma = mono();
  let n = "";
  await kv.update<{ n: string }>(keys.clock, () => ({ n: (n = kv.unique()) }), {
    create: true,
    meta: (value) => ({ n: value.n }),
  });
  const b = now();
  const mb = mono();
  // The device's time moved apart from its monotonic time while the write was out.
  if (Math.abs(b - a - (mb - ma)) > CLOCK_JUMP_MS) throw new Error("The clock was set during the measure.");
  if (mb - ma > CLOCK_RTT_MAX_MS) throw new Error("The measure took too long.");
  const line = await kv.listed(keys.clock);
  // Another window wrote the clock since: its date is not this write's.
  if (!line || line.metadata.n !== n) throw new Error("The clock was written again meanwhile.");
  const server = serverMs(line.updated_at);
  if (server === null) throw new Error("The clock has no date.");
  kept = { offset: server - (a + b) / 2, at: b, atMono: mb };
}

/** Whether a measure is due: there is none, the one kept is old, or the page was shown since. */
function due(): boolean {
  const o = offset();
  return o === null || shown || mono() - o.atMono > CLOCK_FRESH_MS;
}

/** A measure under way, or one started now if one is due and the last failure is old enough; null
 *  when none is to be had. One at a time, shared by every caller. */
function measured(): Promise<void> | null {
  if (measuring) return measuring;
  if (!due()) return null;
  if (failedAt !== null && mono() - failedAt < CLOCK_RETRY_MS) return null;
  shown = false;
  const run: Promise<void> = measure()
    .then(() => {
      failedAt = null;
    })
    .catch(() => {
      failedAt = mono();
    })
    .finally(() => {
      if (measuring === run) measuring = null;
    });
  measuring = run;
  return run;
}

/** The server's time now, in the milliseconds of `serverMs`. With an offset kept, at once, and a
 *  measure due is taken behind it; without one, the measure under way is waited for. Rejects
 *  `network` when no measure is had: nothing is dated by a guess. */
export async function serverTime(): Promise<number> {
  const o = offset();
  const pending = measured();
  if (o) return now() + o.offset;
  if (pending) await pending;
  const after = offset();
  if (after) return now() + after.offset;
  throw new DataError("The server's time could not be told.", { kind: "network" });
}

/** Whether something dated `updatedAt` by the server was written less than `ms` ago. Never "old"
 *  on a guessed time: with no measure, a dated value is taken as fresh, and a measure is asked
 *  for. Without a date, nothing proves it is alive. */
export async function fresh(updatedAt: string | null, ms: number): Promise<boolean> {
  const at = serverMs(updatedAt);
  if (at === null) return false;
  const o = offset();
  void measured();
  if (!o) return true;
  return now() + o.offset - at < ms;
}

/** How long ago something dated `updatedAt` by the server was written, in ms; null when no measure
 *  kept can tell, and none is asked for. */
export function age(updatedAt: string | null): number | null {
  const at = serverMs(updatedAt);
  const o = offset();
  return at === null || !o ? null : Math.max(now() + o.offset - at, 0);
}

/** The page is shown again: what the device did while it was hidden is not known, so the next use
 *  measures again. */
export function pageShown(): void {
  shown = true;
}

/** For the tests: as a page that never measured. */
export function resetClock(): void {
  kept = null;
  measuring = null;
  failedAt = null;
  shown = false;
}
