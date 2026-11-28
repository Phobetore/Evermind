/** The sweep: what an interrupted write left behind, taken away. A leaf written by an attempt that
 *  never wrote its root, a slice a deletion did not reach, the memory of a conversation whose record
 *  went: nothing names them, and nothing else would ever delete them. A key goes only once it is
 *  more than a day old by the server's clock, which an attempt never is (rule 6: it gives up after
 *  twenty minutes), and only after the root that could name it was read, after the listing. */
import { finishDeleting, type CardRoot } from "./characters";
import * as kv from "./kv";
import type { StoredMemory } from "./memories";
import { opened, keys } from "./schema";
import * as story from "./story";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Another window that started sweeping less than this ago is still at it. */
const TEN_MINUTES = 10 * MINUTE;

/** `meta/swept`: when the last sweep ended, and when the one under way started. */
type Swept = { last?: string; started?: string };

/** A time as the server writes it (`2026-11-10T21:07:27.354102`, no zone), in milliseconds; null
 *  for anything else. Never compared with the device's clock: only with another of the server's. */
function timeOf(at: unknown): number | null {
  if (typeof at !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?$/.exec(at);
  if (!m) return null;
  const ms = m[7] ? Number(m[7].padEnd(3, "0").slice(0, 3)) : 0;
  const time = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], ms);
  return Number.isFinite(time) ? time : null;
}

const kindOf = (error: unknown) => (error as { kind?: unknown } | null)?.kind;

/** The latest date of the listing of `meta/`: what the server wrote last there, so never later than
 *  its time now. A sweep that starts from it is late, never early. */
async function latestOfMeta(): Promise<string> {
  let latest: string | null = null;
  for (const item of await kv.listKeys("meta/")) {
    const time = timeOf(item.updated_at);
    if (time !== null && (latest === null || time > timeOf(latest)!)) latest = item.updated_at;
  }
  if (latest === null) throw new Error("The server's time could not be told.");
  return latest;
}

/** How the server's time was told: read from the clock just written (`exact`), from the latest date
 *  under `meta/` because a full storage refused the clock (`full`), or from that same date because
 *  the clock was written but its date could not be read (`unread`). */
type Told = "exact" | "full" | "unread";

/** The server's time, and how it was told. */
async function clock(): Promise<{ at: string; told: Told }> {
  try {
    await kv.update<{ n: string }>(keys.clock, () => ({ n: kv.unique() }), { create: true });
    const line = await kv.listed(keys.clock);
    if (line && timeOf(line.updated_at) !== null) return { at: line.updated_at!, told: "exact" };
    return { at: await latestOfMeta(), told: "unread" };
  } catch (error) {
    if (kindOf(error) !== "storage_full") throw error;
  }
  return { at: await latestOfMeta(), told: "full" };
}

/** The server's time: `meta/clock` written with a value it never held, and its date read back by a
 *  listing. A full storage refuses the write: the latest date under `meta/` then stands for it. */
export async function serverNow(): Promise<string> {
  return (await clock()).at;
}

/** Less than `ms` before `now`, or after it: a date the server's clock cannot place is too recent
 *  to act on. */
function within(at: unknown, now: number, ms: number): boolean {
  const time = timeOf(at);
  return time !== null && now - time < ms;
}

/** No sweep ended in the last day, and none started in the last ten minutes. */
const due = (value: Swept | null, now: number) =>
  !within(value?.last, now, DAY) && !within(value?.started, now, TEN_MINUTES);

/** Whether a key may go: it has a date, and that date is more than a day before `now`. */
const old = (item: kv.Listed, now: number) => {
  const time = timeOf(item.updated_at);
  return time !== null && now - time > DAY;
};

/** The id a key is kept under: the part after its first `/`, up to the next. */
const ownerOf = (key: string) => key.split("/")[1] ?? "";

function byOwner(items: kv.Listed[]): Map<string, kv.Listed[]> {
  const out = new Map<string, kv.Listed[]>();
  for (const item of items) {
    const id = ownerOf(item.key);
    out.set(id, [...(out.get(id) ?? []), item]);
  }
  return out;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type Count = { n: number };

/** Removes a key that nothing names, and counts it if it was there. */
async function drop(key: string, count: Count, ifMatch?: string): Promise<void> {
  if (await kv.remove(key, ifMatch === undefined ? {} : { ifMatch })) count.n++;
}

/** The sweep itself, steps in the plan's order. Everything is listed first, and the roots are read
 *  after: a leaf listed was written before the read of the root that would name it. The first
 *  error stops it all, the listings before anything is removed. */
async function sweeping(now: string, count: Count): Promise<void> {
  const at = timeOf(now);
  if (at === null) throw new Error(`${now} is not a time of the server.`);
  const listed: Record<string, kv.Listed[]> = {};
  for (const prefix of ["c/", "char/", "per/", "f/", "t/", "m/", "fs/", "lore/", "card/", "notes/", "media/"]) {
    listed[prefix] = await kv.listKeys(prefix);
  }
  const aged = (items: kv.Listed[]) => items.filter((item) => old(item, at));
  // Batches run inside batches below, and a card finished runs its own: the calls they start still
  // go out forty at most, since every call of this page waits for its place among the forty.

  // 1. Cards marked for deletion, whatever their age: the mark is the deletion, and what goes with
  // it was only left because a window stopped. Each card finished counts as one.
  const finished = new Set<string>();
  await kv.inBatches(listed["char/"].map((item) => async () => {
    const got = await kv.read<CardRoot>(item.key);
    if (!got || got.value.deleting !== true) return;
    const id = item.key.slice("char/".length);
    await finishDeleting(id);
    finished.add(id);
    count.n++;
  }));

  // 2. Conversations whose card is gone, the card looked for right before. Each counts as one: the
  // rest of it goes with it, by `removeStory`.
  await kv.inBatches(aged(listed["c/"]).map((item) => async () => {
    const id = item.key.slice("c/".length);
    let card = (item.metadata as { character_id?: unknown }).character_id;
    if (typeof card !== "string") card = (await kv.read<story.Story>(item.key))?.value.character_id;
    if (typeof card !== "string" || finished.has(card)) return;
    if (await kv.exists(keys.character(card))) return;
    if (await story.removeStory(id)) count.n++;
  }));

  // 3. A memory or a turn without its conversation, the conversation looked for right before. Taken
  // only as it was listed: changed since, something is writing it.
  await kv.inBatches(aged([...listed["f/"], ...listed["t/"]]).map((item) => async () => {
    if (await kv.exists(keys.story(ownerOf(item.key)))) return;
    await drop(item.key, count, item.etag);
  }));

  // 4. Pages the record does not name, read now; all of them when there is no record. A record
  // whose list of pages cannot be read names what it may: its pages are left. The read lets such a
  // list through (`wellFormed` only asks for a list), so the check is here.
  await kv.inBatches([...byOwner(aged(listed["m/"]))].map(([id, pages]) => async () => {
    const got = await kv.read<story.Story>(keys.story(id));
    const refs: unknown[] = got ? got.value.pages : [];
    if (!refs.every((ref) => isObject(ref) && typeof ref.n === "string")) return;
    const named = new Set(refs.map((ref) => keys.page(id, (ref as story.PageRef).n)));
    await kv.inBatches(pages.filter((page) => !named.has(page.key)).map((page) => () => drop(page.key, count)));
  }));

  // 5. The lines of summaries the memory does not name, then the slices of a card that are not of
  // the sets it names, each against its root read now.
  await kv.inBatches([...byOwner(aged(listed["fs/"]))].map(([id, lines]) => async () => {
    const got = await kv.read<StoredMemory>(keys.memory(id));
    const rows: unknown[] = got ? got.value.rows : [];
    // A line that cannot be read names nothing, as the memory reads it.
    const named = new Set(rows
      .filter((row): row is { p: number; k: string } => isObject(row) && Number.isInteger(row.p) && typeof row.k === "string")
      .map((row) => keys.summary(id, row.p, row.k)));
    await kv.inBatches(lines.filter((line) => !named.has(line.key)).map((line) => () => drop(line.key, count)));
  }));
  const slices = aged([...listed["lore/"], ...listed["card/"], ...listed["notes/"]]);
  await kv.inBatches([...byOwner(slices)].map(([id, under]) => async () => {
    const got = await kv.read<CardRoot>(keys.character(id));
    const setOf = (kind: string) => {
      const pointer = got?.value[kind];
      return isObject(pointer) && typeof pointer.set === "string" ? pointer.set : null;
    };
    const sets = { lore: setOf("lore"), card: setOf("card"), notes: setOf("notes") } as Record<string, string | null>;
    const unnamed = under.filter((slice) => {
      const [kind, , set] = slice.key.split("/");
      return sets[kind] !== set;
    });
    await kv.inBatches(unnamed.map((slice) => () => drop(slice.key, count)));
  }));

  // 6. Images that neither a card nor a persona (their values) nor a conversation (its line) names.
  // An image has no owner to read again: the day it must be old is what keeps one on its way.
  const images = aged(listed["media/"]);
  if (images.length) {
    const [cards, personas, lines] = await Promise.all([
      kv.readAll<{ avatar?: unknown }>("char/"), kv.readAll<{ avatar?: unknown }>("per/"), story.lines(),
    ]);
    const named = new Set<string>();
    for (const { value } of [...cards, ...personas]) {
      if (isObject(value.avatar) && typeof value.avatar.media === "string") named.add(keys.media(value.avatar.media));
    }
    for (const line of lines) if (typeof line.wallpaper === "string") named.add(keys.media(line.wallpaper));
    await kv.inBatches(images.filter((image) => !named.has(image.key)).map((image) => () => drop(image.key, count)));
  }
}

/** One sweep at the server's time `now`. Gives the number of keys removed, a card or a
 *  conversation finished counting as one. */
export async function sweep(now: string): Promise<number> {
  const count = { n: 0 };
  await sweeping(now, count);
  return count.n;
}

/** Sweeps if no sweep ended in the last day and none is under way, and notes it once it is over:
 *  one cut short is done again. Gives the number of keys removed, or 0 if it was not the time. Never
 *  throws: whatever it could not take, the next one will. */
export async function sweepIfDue(): Promise<number> {
  const count = { n: 0 };
  try {
    const { at: now, told } = await clock();
    // The clock was written, so the storage is not full, but the server gave it no date this page
    // can read. Swept from an older date, it would sweep at every opening and never note it: the
    // next opening, with a date that reads, does it.
    if (told === "unread") return 0;
    if (told === "full") {
      // A full storage could not write the clock. The date it stands on is no later than the end of
      // the last sweep noted, so that sweep would always look less than a day old, and nothing can
      // be noted while it is full: it sweeps each time, notes nothing, and ages are still measured
      // from that early date, so nothing young goes.
      // Nor is a sweep under way looked for. That date does not move while the storage is full, so a
      // sweep started just before it filled would look under way for as long as it stays full, and
      // nothing would ever be swept again: the one place a sweep is needed most. The cost is
      // accepted: while the storage stays full, each opening sweeps (an hour apart at least in a
      // page), and two windows may sweep side by side, removing the same keys, which is harmless.
      // How long a sweep takes on a full storage of 200 conversations is for the check on the
      // platform to measure.
      await sweeping(now, count);
      return count.n;
    }
    const at = timeOf(now)!;
    const seen = await kv.read<Swept>(keys.swept);
    if (!due(seen?.value ?? null, at)) return 0;
    // Only the window that changed the mark sweeps: two that read it at once both find it due.
    let noted = true;
    try {
      const marked = await kv.update<Swept>(keys.swept, (current) => (due(current, at) ? { ...current, started: now } : undefined), {
        create: true,
      });
      if (!marked.changed) return 0;
    } catch (error) {
      // A full storage is when the sweep matters most: it goes on, and notes nothing.
      if (kindOf(error) !== "storage_full") throw error;
      noted = false;
    }
    await sweeping(now, count);
    if (noted) await kv.update<Swept>(keys.swept, () => ({ last: now }), { create: true });
    return count.n;
  } catch {
    return count.n;
  }
}

let started = false;
let lastStart = 0;

/** Once the storage is open, then each time the page comes back into view, an hour apart at least.
 *  Only in a page: a test window sweeps when its test asks. */
export function startSweep(): void {
  if (started || typeof document === "undefined") return;
  started = true;
  const run = () => {
    lastStart = Date.now();
    kv.later(async () => {
      await opened();
      await sweepIfDue();
    });
  };
  run();
  document.addEventListener("visibilitychange", () => {
    const since = Date.now() - lastStart;
    // A clock set back makes nothing younger.
    if (document.visibilityState === "visible" && (since >= HOUR || since < 0)) run();
  });
}
