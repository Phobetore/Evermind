/** The sweep: what an interrupted write left behind, taken away. A leaf written by an attempt that
 *  never wrote its root, a slice a deletion did not reach, the memory of a conversation whose record
 *  went: nothing names them, and nothing else would ever delete them. A key goes only once it is
 *  more than a day old by the server's clock, which an attempt never is (it gives up after
 *  twenty minutes), and only after the root that could name it was read, after the listing. */
import { finishDeleting, type CardRoot } from "./characters";
import { pageShown, serverMs, serverNow, told as clock } from "./clock";
import { now } from "./host";
import * as kv from "./kv";
import { readMemory } from "./memories";
import { opened, keys } from "./schema";
import * as story from "./story";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Another window that started sweeping less than this ago is still at it. */
const TEN_MINUTES = 10 * MINUTE;

/** `meta/swept`: when the last sweep ended, and when the one under way started. */
type Swept = { last?: string; started?: string };

const timeOf = serverMs;

const kindOf = (error: unknown) => (error as { kind?: unknown } | null)?.kind;

/** The server's time, told by the clock (see clock.ts). */
export { serverNow };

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

/** The sweep itself, step by step. Everything is listed first, and the roots are read
 *  after: a leaf listed was written before the read of the root that would name it. The first
 *  error stops it all, the listings before anything is removed. */
async function sweeping(now: string, count: Count): Promise<void> {
  const at = timeOf(now);
  if (at === null) throw new Error(`${now} is not a time of the server.`);
  const listed: Record<string, kv.Listed[]> = {};
  for (const prefix of ["c/", "char/", "per/", "f/", "t/", "m/", "v/", "fs/", "ff/", "lore/", "card/", "notes/", "greet/", "media/", "ta/"]) {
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

  // 3. A memory or a turn without its conversation, the conversation looked for right before; and
  // a card the assistant wrote, with the stop asked for it, which nothing reads once its editor has
  // its draft. Taken only as it was listed: changed since, something is writing it.
  const cards = (item: kv.Listed) => item.key.startsWith("t/assist/");
  await kv.inBatches(aged([...listed["f/"], ...listed["t/"]]).map((item) => async () => {
    if (!cards(item) && (await kv.exists(keys.story(ownerOf(item.key))))) return;
    await drop(item.key, count, item.etag);
  }));

  // 3b. What the person had written when a card began, in slices of a set its root does not name,
  // the root read now; all of them when the root is gone.
  await kv.inBatches([...byOwner(aged(listed["ta/"]))].map(([id, slices]) => async () => {
    const got = await kv.read<{ existing?: { set?: unknown } | null }>(keys.assist(id));
    const set = got?.value.existing?.set;
    await kv.inBatches(slices.filter((slice) => slice.key.split("/")[2] !== set).map((slice) => () => drop(slice.key, count)));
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

  // 4b. Leaves of versions no message names: each found by the position its name starts with, in
  // the tail or in the page that holds it, read now; all of them when there is no record.
  await kv.inBatches([...byOwner(aged(listed["v/"]))].map(([id, leaves]) => async () => {
    const got = await kv.read<story.Story>(keys.story(id));
    const named = got ? await story.versionsNamed(id, got.value, leaves.map((leaf) => leaf.key)) : new Set<string>();
    // A record that cannot be read names what it may: its leaves are left.
    if (named === null) return;
    await kv.inBatches(leaves.filter((leaf) => !named.has(leaf.key)).map((leaf) => () => drop(leaf.key, count)));
  }));

  // 5. The lines of summaries the memory does not name, in its root or in its slices, and the
  // slices of a set it does not name; then the slices of a card that are not of the sets it names,
  // each against its root read now. A memory whose slices cannot be read names what it may: its
  // lines are left.
  const ofMemories = byOwner(aged([...listed["fs/"], ...listed["ff/"]]));
  await kv.inBatches([...ofMemories].map(([id, under]) => async () => {
    const got = await readMemory(id);
    const sets = new Map((got?.root.sliced ?? []).map((s) => [s.set, s.count]));
    const lost = got?.lost ?? false;
    const named = new Set((got?.memory.rows ?? []).map((row) => keys.summary(id, row.p, row.k)));
    const unnamed = under.filter((item) => {
      if (!item.key.startsWith("ff/")) return !lost && !named.has(item.key);
      const [, , set, n] = item.key.split("/");
      return !(Number(n) < (sets.get(set) ?? 0));
    });
    await kv.inBatches(unnamed.map((item) => () => drop(item.key, count)));
  }));
  const slices = aged([...listed["lore/"], ...listed["card/"], ...listed["notes/"], ...listed["greet/"]]);
  await kv.inBatches([...byOwner(slices)].map(([id, under]) => async () => {
    const got = await kv.read<CardRoot>(keys.character(id));
    const setOf = (kind: string) => {
      const pointer = got?.value[kind];
      return isObject(pointer) && typeof pointer.set === "string" ? pointer.set : null;
    };
    const sets = { lore: setOf("lore"), card: setOf("card"), notes: setOf("notes"), greet: setOf("greet") } as Record<string, string | null>;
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
    lastStart = now();
    kv.later(async () => {
      await opened();
      await sweepIfDue();
    });
  };
  run();
  document.addEventListener("visibilitychange", () => {
    // What the device did while the page was hidden is not known: its clock may have been set.
    if (document.visibilityState === "visible") pageShown();
    const since = now() - lastStart;
    // A clock set back makes nothing younger.
    if (document.visibilityState === "visible" && (since >= HOUR || since < 0)) run();
  });
}
