/** Where the lines of Spending are kept: each page writes the calls it makes under a key of its own for
 *  each day (spend/{day}/{w}), and what they add up to goes with them as the key's metadata, in the same
 *  write. A call leaves one line: put down as it starts, beside it and never waited for, ended in its
 *  place by the page that led it or by the one that took it over. Nothing here ever fails a call: the end
 *  that cannot be written waits in the page for its next write, and takes the whole line with it. */
import type { Kind } from "@/types";
import { DataError } from "../errors";
import { Sum } from "./amounts";
import { moneyOf, pricingOf } from "./callRules";
import { serverMs, serverStamp, serverTime } from "./clock";
import { mono, now } from "./host";
import * as kv from "./kv";
import { endedOf, type Clocks } from "./metaRules";
import { keys } from "./schema";
import { claimOf, clearOf, dayOf, daysAfter, forgetOf, isDay, isLeft, staleOf, tallyOf, type Things } from "./spendingRules";
import {
  DAY_MOST, DRAFTS, fitted, IN_GROUP, LINE_MAX, STATES, USES, type DayMeta, type DayRoot, type GroupOfCalls, type Line, type RunningCall,
} from "./spendLines";

/** An instant as a line writes it, and a server its rows. */
const instant = (ms: number) => new Date(ms).toISOString().replace("Z", "+00:00");

/** This device's zone, by its name. */
export const zoneHere = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";

/** The time now as a line writes it, and the day it is on this device. */
export function nowHere(): { at: string; day: string } {
  const at = instant(now());
  return { at, day: dayOf(at, zoneHere()) };
}

/** How long the host's time is waited for: what asked for it does without. */
const TIME_MS = 10_000;
const hostTime = () => kv.asked(() => serverTime(), { within: TIME_MS }).catch(() => null);

/** The host's time and this device's, for one reading. */
export async function clocks(): Promise<Clocks> {
  const server = await hostTime();
  return { server, device: now() };
}

/** What the lines of a key add up to. The same lines give the same sums, in whatever order the storage
 *  gives them back. */
export function sumsOf({ day, lines, taken }: DayRoot): DayMeta {
  const meta: DayMeta = { v: 1, day, first: null, last: null, ids: [], names: [], g: [], running: [], oldest: null, taken, jobs: [] };
  const places = new Map<string, number>();
  const names = new Map<number, [string | null, string | null]>();
  // A conversation may have the id of a card: each kind has its own places.
  const place = (kind: string, id: string | null): number => {
    if (id === null) return -1;
    const known = places.get(`${kind} ${id}`);
    if (known !== undefined) return known;
    places.set(`${kind} ${id}`, meta.ids.length);
    return meta.ids.push(id) - 1;
  };
  // The latest call comes last: the names it copied are the ones kept.
  const named = (kind: string, id: string | null, name: string | null, more: string | null): number => {
    const at = place(kind, id);
    if (at >= 0) names.set(at, [name, more]);
    return at;
  };
  const groups = new Map<string, { of: number[]; calls: number[]; cost: Sum; reported: Sum; estimated: Sum; last: string }>();
  const inOrder = Object.values(lines).sort((a, b) => (a.started_at < b.started_at || (a.started_at === b.started_at && a.id < b.id) ? -1 : 1));
  for (const line of inOrder) {
    const tally = tallyOf(line);
    const things = [
      named("model", line.model_id, line.model_name, null), named("card", line.card_id, line.card_name, line.card_kind),
      named("conversation", line.conversation_id, line.conversation_title, line.card_name),
    ] as const;
    const use = USES.indexOf(tally.use as (typeof USES)[number]);
    const draft = tally.draft ? DRAFTS.indexOf(line.card_kind, 1) : 0;
    if (line.card_id === null && line.job_id !== null) {
      const job = place("job", line.job_id);
      if (!meta.jobs.includes(job)) meta.jobs.push(job);
    }
    meta.oldest ??= line.started_at;
    if (line.outcome === "running") {
      const price = line.price_source === null ? null : line.price_in;
      meta.running.push([line.id, line.started_at, line.server_at, line.tokens_in, price, use, ...things, draft, tally.retried] satisfies RunningCall);
      continue;
    }
    meta.first ??= line.started_at;
    meta.last = line.started_at;
    const of = [STATES.indexOf(tally.state), use, ...things, draft, tally.measured ? 1 : 0];
    const group = groups.get(of.join()) ?? { of, calls: [0, 0, 0, 0, 0], cost: new Sum(), reported: new Sum(), estimated: new Sum(), last: "" };
    groups.set(of.join(), group);
    group.calls = [tally.calls, tally.retried, tally.tokens_in, tally.tokens_out, tally.tokens_reasoning].map((more, n) => group.calls[n] + more);
    group.cost.addExact(tally.cost);
    group.reported.addExact(tally.reported);
    group.estimated.addExact(tally.estimated);
    group.last = line.started_at;
  }
  meta.names = [...names].map(([id, said]) => [id, ...said]);
  meta.g = [...groups.values()].map(({ of, calls, cost, reported, estimated, last }) => {
    const amounts = [cost.exact, reported.exact, estimated.exact];
    const rests = amounts.map(([, rest]) => rest);
    return [...of, ...calls, ...amounts.map(([sum]) => sum), last, ...(rests.some((rest) => rest !== 0) ? [rests] : [])] as unknown as GroupOfCalls;
  });
  return meta;
}

/** A key of a day, as a listing names it; `updated_at`: when it was last written, by the host's clock. */
export type DayKey = { key: string; etag: string; updated_at: string | null; meta: DayMeta };

/** A key of Spending as it was found; `meta` is null for one whose value nobody can read. */
type Found = Omit<DayKey, "meta"> & { meta: DayMeta | null };

/** What some work on a key gives, or `none` when its value does not have the shape this edition reads: one
 *  such key must not keep the others from being counted, or cleared. */
const orNone = <T, N>(work: Promise<T>, none: N): Promise<T | N> => work.catch((error: unknown) => {
  if (error instanceof DataError && error.kind === "schema") return none;
  throw error;
});

/** Whether a key is one a page keeps its calls of a day under. Whatever else is found beside them was written by
 *  another hand: it counts nowhere, and is left where it is. */
function isOfADay({ key }: { key: string }): boolean {
  const [, day, w, ...more] = key.split("/");
  return Boolean(w) && more.length === 0 && isDay(day);
}

/** Whether these are the sums of a key, as this version writes them. */
function isItsSums(metadata: kv.Listed["metadata"], key: string): boolean {
  const { v, day, ids, names, g, running, taken, jobs } = metadata as Partial<DayMeta>;
  return v === 1 && day === key.split("/")[1] && [ids, names, running, taken, jobs].every(Array.isArray)
    && Array.isArray(g) && g.every((group) => Array.isArray(group) && typeof group[IN_GROUP.last] === "string");
}

async function foundUnder(prefix: string): Promise<Found[]> {
  const items = (await kv.listKeys(prefix)).filter(isOfADay);
  const days = await kv.inBatches(items.map((item) => async () => {
    const { key, etag, updated_at } = item;
    if (isItsSums(item.metadata, key)) return { key, etag, updated_at, meta: item.metadata as DayMeta };
    // Listed without its sums, or with some this version does not read: they are made again from its lines.
    const read = await orNone(kv.readAt<DayRoot>(item, { passing: true }), "unreadable" as const);
    if (read === "unreadable") return { key, etag, updated_at, meta: null };
    return read && { key, etag, updated_at, meta: sumsOf(read.value) };
  }));
  return days.filter((day) => day !== null);
}

const listedUnder = async (prefix: string): Promise<DayKey[]> =>
  (await foundUnder(prefix)).flatMap(({ meta, ...day }) => (meta ? [{ ...day, meta }] : []));

function monthsOf(first: string, last: string): string[] {
  const months: string[] = [];
  for (let [year, month] = first.split("-").map(Number); ; month === 12 ? (year++, month = 1) : month++) {
    const said = `${year}-${String(month).padStart(2, "0")}`;
    if (said > last) return months;
    months.push(said);
  }
}

/** The most months listed one by one: past two years, all there is takes fewer listings. */
export const MONTHS_APART = 24;

/** The keys of every month from one day to another; every key when `first` is null, or years before. By a
 *  listing a month, and no value read. */
export async function listPeriod(first: string | null, last: string): Promise<DayKey[]> {
  const months = first === null ? [] : monthsOf(first, last);
  if (first === null || months.length > MONTHS_APART) return listedUnder("spend/");
  return (await Promise.all(months.map((month) => listedUnder(`spend/${month}-`)))).flat();
}

/** The lines of these keys. Those no longer there are left out, and those nobody can read. */
export async function readDays(days: readonly { key: string; etag: string }[]): Promise<DayRoot[]> {
  const read = await kv.inBatches(days.map((day) => () => orNone(kv.readAt<DayRoot>(day, { passing: true }), null)));
  return read.flatMap((got) => (got ? [got.value] : []));
}

/** A key this page drew. `left`: no line goes there any more. */
type Own = { key: string; w: string; left: boolean };

/** The key this page writes each day's calls under. */
const own = new Map<string, Own>();
/** Where the line of each call this page wrote is. */
const landed = new Map<string, string>();
/** The calls whose end this page was told is kept. */
const ended = new Set<string>();
/** The beginnings of this page still on their way. */
const begins = new Map<string, Promise<void>>();
/** How a call is ended. `over`: another page made it, and this one takes it over. `first`: only if nobody
 *  has ended it, as an estimate never takes the place of what the host said. `begun`: only where its
 *  beginning is kept, for a call the host never had. `alive`: of one taken over, the host's time when the
 *  page that made it was last heard of, after its call had begun: when its root was last written. `sure`: asked as
 *  the storage is about to be written, for a line that says what was guessed by a page that could hear nothing; null
 *  when nothing more is known, and throws while nothing can be. */
export type Ending = {
  over?: boolean; first?: boolean; begun?: boolean; alive?: number | null;
  sure?: () => Promise<({ line: Line } & Pick<Ending, "first" | "begun">) | null>;
};

/** The ends not written yet. */
const owed = new Map<string, { line: Line; how: Ending }>();
/** The key each of them was put under by a write nobody answered. It may still land there: written under
 *  another meanwhile, its beginning's or one of this page's, the call would be counted twice. */
const tried = new Map<string, Own>();
/** The calls whose end went to the place of their beginning with no answer: it may still land there. */
const sent = new Set<string>();

/** Told when what this page holds of the totals of Spending may no longer be so: it begins the key of a day after it
 *  wrote under another's, where a clear made elsewhere of the keys it wrote before is heard only when one of them is
 *  written again, which it no longer is; or it took away the line of one of its calls, which went with a clear. */
let heldWrong = () => {};
export function onHeldWrong(listener: () => void): void {
  heldWrong = listener;
}

function ownOf(day: string): Own {
  const known = own.get(day);
  if (known && !known.left) return known;
  if (!known && own.size > 0) heldWrong();
  const w = kv.unique();
  const drawn = { key: keys.spendDay(day, w), w, left: false };
  own.set(day, drawn);
  return drawn;
}

/** Whether a key with these lines can take one more, however large, each one still running counted as
 *  large as its end can make it. */
function hasRoom(root: DayRoot): boolean {
  const toCome = Object.values(root.lines).reduce((all, line) => (line.outcome === "running" ? all + LINE_MAX - kv.sizeOf(line) : all), 0);
  return kv.sizeOf(root) + toCome + LINE_MAX <= DAY_MOST;
}

/** What an end says of a line, as the server's UPDATE does. The rest stays as it is kept: the names and
 *  the card the beginning copied may have been forgotten or claimed since. */
const ENDED = [
  "ended_at", "outcome", "message_id", "variant", "model_id", "model_name", "model_served", "tokens_in", "tokens_out", "tokens_reasoning",
  "tokens_source", "price_in", "price_out", "price_source", "cost", "cost_source", "cut", "usage_raw",
] as const satisfies readonly (keyof Line)[];

/** A line once it is over. The page that ends it may have no price for its model, the host's list being out of
 *  its reach: the one the line has stands then, with its name, and makes what it cost, as a server's row keeps
 *  the price it began with. */
function endOf(kept: Line, line: Line): Line {
  const over: Line = { ...kept, ...Object.fromEntries(ENDED.map((field) => [field, line[field]])) };
  if (line.model_id !== kept.model_id) return asToday(over);
  over.model_name ??= kept.model_name;
  if (line.price_source === null && kept.price_source !== null) {
    const { price_in, price_out, price_source } = kept;
    Object.assign(over, { price_in, price_out, price_source });
    if (line.cost_source === "none" && line.outcome !== "refused") {
      const tokens = { tokens_in: line.tokens_in, tokens_out: line.tokens_out, cached: null, cache_write: null, reasoning: null, source: line.tokens_source };
      Object.assign(over, { cost: moneyOf(tokens, pricingOf(kept)), cost_source: "computed" });
    }
  }
  return asToday(over);
}

/** Whether an end leaves the line as it is kept. */
const stands = (kept: Line, { first }: Ending): boolean => first === true && kept.outcome !== "running";

type Change = (lines: readonly Line[]) => { changed: number; lines: Line[] };
/** The names this page was asked to take away and the cards it was asked to name, and when. */
const renamed: { at: string; change: Change }[] = [];

/** A line as it is kept, what was renamed since its call began said of it again: it was on its way then,
 *  or only in this page. */
const asToday = (line: Line): Line =>
  fitted(renamed.reduce((said, { at, change }) => (line.started_at <= at ? change([said]).lines[0] : said), line));

/** Waits for some work `ms` at most, whatever comes of it. */
const atMost = (work: Promise<unknown> | undefined, ms: number): Promise<unknown> => (work ? kv.asked(() => work, { within: ms }).catch(() => {}) : Promise.resolve());

/** How long a write waits for its turn under a key: one before it that nobody answers would hold it for
 *  twenty minutes, and what it says would be in the memory of this page alone. */
const TURN_MS = 30_000;

/** A line as an end leaves it, and the key it is under. */
type Standing = { key: string; line: Line };

/** Writes a line under this page's key of its day. An end that finds it there ends it in its place, as its
 *  beginning may land after it was looked for, and another page end it meanwhile; one that does not adds it,
 *  and names it taken. A beginning that comes after its end changes nothing there; under another key it is a
 *  copy left running, which counts nowhere. */
async function put(line: Line, as: "begun" | "ended", how: Ending = {}): Promise<Standing> {
  for (;;) {
    const again = as === "ended" ? tried.get(line.id) : undefined;
    const mine = again ?? ownOf(line.day);
    let [refused, full] = [false, false];
    let standing = line;
    try {
      await kv.update<DayRoot>(mine.key, (root) => {
        const { lines, taken }: Pick<DayRoot, "lines" | "taken"> = root ?? { lines: {}, taken: [] };
        const kept = lines[line.id];
        refused = !kept && !again && mine.left;
        if (kept) standing = kept;
        if (refused || (kept && (as === "begun" || stands(kept, how)))) return undefined;
        standing = kept ? endOf(kept, line) : asToday(line);
        const next: DayRoot = {
          day: line.day, w: mine.w, lines: { ...lines, [line.id]: standing },
          taken: kept || as === "begun" ? taken : [...taken, line.id],
        };
        // Settled now for the next line: found out by it, it would cost a reading of the whole key.
        full = !hasRoom(next);
        return next;
      }, { create: true, meta: sumsOf, turn: TURN_MS });
    } catch (error) {
      refused = error instanceof kv.NotSent;
      // Nothing left for the key: what is looked for next may be anywhere.
      if (error instanceof kv.TooSlow) throw error;
      if (!refused) {
        // A creation has no condition to be refused by. One nobody answered may still land, over whatever
        // the key holds by then: no other line is put there.
        mine.left = true;
        if (as === "ended") tried.set(line.id, mine);
        throw error;
      }
    }
    if (refused || full) mine.left = true;
    if (!refused) return { key: mine.key, line: standing };
  }
}

/** Ends a line in its place under a key, its own or another page's. `absent`: it is not there; `busy`: an
 *  earlier write of this page still holds the key, and nothing was sent. `patient`: it waits for its turn
 *  whatever that takes. */
async function endUnder(key: string, line: Line, how: Ending, patient: boolean): Promise<Standing | "absent" | "busy"> {
  let standing = null as Line | null;
  try {
    await orNone(kv.update<DayRoot>(key, (root) => {
      const kept = root?.lines[line.id];
      standing = kept === undefined ? null : stands(kept, how) ? kept : endOf(kept, line);
      return root && standing && standing !== kept ? { ...root, lines: { ...root.lines, [line.id]: standing } } : undefined;
    }, { meta: sumsOf, turn: patient ? undefined : TURN_MS }), null);
  } catch (error) {
    if (!(error instanceof kv.NotSent)) {
      sent.add(line.id);
      throw error;
    }
    for (const mine of own.values()) if (mine.key === key) mine.left = true;
    return "busy";
  }
  return standing ? { key, line: standing } : "absent";
}

/** The key that holds a call's line, looked for from the day before it began to tomorrow: another device
 *  may be on another day. The keys' sums name the calls still running, and those ended where they were
 *  not found; a line ended in its place is only seen among the lines, so the keys where its conversation
 *  has calls that ended are read. While its end may still land where this page put it, only a key where
 *  it ended will do: ended in the place of its beginning, it would be ended twice. `running`: it has not
 *  ended there. */
async function keyOf(line: Line, anyCopy = false): Promise<{ key: string; running: boolean } | null> {
  const today = nowHere().day;
  const [first, last] = [daysAfter(line.day, -1), daysAfter(line.day > today ? line.day : today, 1)];
  const days: string[] = [];
  for (let day = first; day <= last; day = daysAfter(day, 1)) days.push(day);
  // A few days are lighter to list one by one than the whole of their month.
  const listed = days.length <= 10 ? (await Promise.all(days.map((day) => listedUnder(`spend/${day}/`)))).flat() : await listPeriod(first, last);
  const taken = listed.find(({ meta }) => meta.taken.includes(line.id));
  if (taken) return { key: taken.key, running: false };
  const running = tried.has(line.id) && !anyCopy ? undefined : listed.find(({ meta }) => meta.running.some(([id]) => id === line.id));
  if (running) return { key: running.key, running: true };
  const may = listed.filter(({ meta }) => meta.g.some((group) => (meta.ids[group[IN_GROUP.conversation]] ?? null) === line.conversation_id));
  const roots = await readDays(may);
  const root = roots.find(({ lines }) => line.id in lines && lines[line.id].outcome !== "running");
  return root ? { key: keys.spendDay(root.day, root.w), running: false } : null;
}

/** What meta/spending says: since when calls are counted; when every one was last cleared; and the latest day
 *  before which they all were, and when that was. `all_server_at`: the host's date of the note of that last clear of
 *  everything, kept once a clear of the days before one was noted after it, as the note's own date is then the later
 *  one's; absent from a note written before it was kept. */
type Noted = { since: string; all?: string; part?: { at: string; before: string }; all_server_at?: string };

const readNoted = async (): Promise<Partial<Noted>> => (await orNone(kv.read<Noted>(keys.spending), null))?.value ?? {};

/** Since when calls are counted: as it was noted, or since the oldest of those kept, as a clear of the days
 *  before one leaves calls older than its note. The first key of all tells it, right to the day: another page's
 *  key of that same day may hold an earlier call. */
export async function countedFrom(): Promise<{ at: string | null; day: string | null }> {
  const [{ since }, first] = await Promise.all([readNoted(), kv.firstUnder("spend/", isOfADay)]);
  const { oldest } = (first?.metadata ?? {}) as Partial<DayMeta>;
  return { at: [since, oldest].filter((at) => typeof at === "string").sort()[0] ?? null, day: first?.key.split("/")[1] ?? null };
}

/** Whether a line found nowhere is one that a clear took, which its end must not bring back: this page had
 *  ended it already; or it takes over a call that a clear since its beginning covers. By the host's clock when
 *  it is known when the call's page was last heard of, two devices' clocks being as far apart as anyone set
 *  them: the last clear, noted later than that, of everything or of the days before one after this call's, or a
 *  clear of everything under a later one of other days, by the date its note kept; one noted before, while that
 *  page was still there, took none of a call under way. By the clocks of the devices that began the call and made
 *  the clear only where a date of the host is missing, as in a note written before it kept that one. */
async function wasCleared({ id, started_at, day }: Line, { over, alive = null }: Ending): Promise<boolean> {
  if (ended.has(id) || !over) return ended.has(id);
  const { noted: { since, all, part, all_server_at }, at } = await notedWhen();
  const byDevices = (all !== undefined && started_at < all) || (part !== undefined && day < part.before && started_at < part.at);
  if (alive === null || at === null) return byDevices;
  if (at <= alive || since === undefined) return false;
  if (all === since || (part !== undefined && part.at === since && day < part.before)) return true;
  if (all === undefined) return false;
  // A clear of everything under a later one of the days before another: by the host's date of its own note, kept
  // with that later one; by the devices' clocks only for a note written before that date was kept.
  const allAt = serverMs(all_server_at ?? null);
  return allAt !== null ? allAt > alive : started_at < all;
}

/** Ends a line in its place; null when it is nowhere, or when an earlier write of
 *  this page has held that key for too long. It waits whatever that takes where the line may be ended there
 *  otherwise, or it would be ended twice: another page did, as the line says; an end this page sent is not
 *  answered yet; or the call is another page's, which ends it in its place without a look. */
async function inPlace(line: Line, how: Ending): Promise<Standing | null> {
  const first = tried.has(line.id) ? undefined : landed.get(line.id);
  const tries = new Map<string, "absent" | "busy">();
  for (let at = first === undefined ? await keyOf(line) : { key: first, running: true }; at; at = await keyOf(line)) {
    const before = tries.get(at.key);
    // Absent again, the sums of its key say what its lines do not.
    if (before === "absent" || (before === "busy" && at.running)) return null;
    const found = await endUnder(at.key, line, how, how.over || sent.has(line.id) || before === "busy");
    if (typeof found === "object") return found;
    tries.set(at.key, found);
  }
  return null;
}

/** The calls whose end the storage refused, and the host's time as it first did, or null when it could not be told: a
 *  clear may have been made since. */
const refusedAt = new Map<string, number | null>();

/** Whether a clear made since a call's end was refused covers it: had that end landed then, the clear would have taken
 *  it. By the host's clock alone, two devices' clocks being as far apart as anyone set them: the last clear noted, by
 *  the date the host gave its note, later than the refusal; all the calls, or those of the days before one after this
 *  call's; or, under a later clear of other days, the last clear of everything, by the date its note kept. */
async function clearedSinceRefused({ day }: Line, at: number | null): Promise<boolean> {
  const noted = at === null ? null : await notedSince(at);
  if (!noted) return false;
  const { since, all, part, all_server_at } = noted;
  const allAt = serverMs(all_server_at ?? null);
  return all === since || (part?.at === since && day < part.before) || (allAt !== null && at !== null && allAt > at);
}

/** What the clears noted, and the host's date of that note, as the listing gives it for that very value; null when
 *  the two cannot be told together, as another clear was noted in between. */
async function notedDated(): Promise<{ noted: Noted; at: string } | null> {
  const line = await kv.listed(keys.spending);
  const got = line?.updated_at ? await orNone(kv.read<Noted>(keys.spending), null) : null;
  return got && got.etag === line!.etag ? { noted: got.value, at: line!.updated_at! } : null;
}

/** What the clears noted, and the host's time when the last of them was; null when that cannot be told. */
async function notedWhen(): Promise<{ noted: Partial<Noted>; at: number | null }> {
  const noted = await orNone(kv.read<Noted>(keys.spending), null);
  const listed = noted && (await kv.listed(keys.spending));
  return { noted: noted?.value ?? {}, at: serverMs(listed?.updated_at ?? null) };
}

/** What the clears noted, when the last of them was noted later than `at` by the host's clock; null when none was. */
async function notedSince(after: number): Promise<Noted | null> {
  const { noted, at } = await notedWhen();
  return at !== null && at > after && noted.since !== undefined ? (noted as Noted) : null;
}

/** The host's time when this page first looked for the line of a call whose end it owes, and found it nowhere; null when
 *  that time could not be told. */
const nowhereAt = new Map<string, number | null>();

/** Whether no clear can have taken a call's line: this page found it nowhere before the last clear was noted, which
 *  took none of it then. Not known when, it is taken as not cleared: a call the host had is never let go on a guess. */
async function notTaken(id: string): Promise<boolean> {
  if (!nowhereAt.has(id)) return false;
  const at = nowhereAt.get(id)!;
  return at === null || (await notedSince(at)) !== null;
}

/** Takes a call's line away from the key that holds it, ended or not, as a clear takes one that is over. Whether it
 *  was found: one whose beginning is still on its way would land after, left running, and count an hour on. */
async function takeAway(line: Line): Promise<boolean> {
  const at = await keyOf(line, true);
  if (!at) return false;
  let found = false;
  await orNone(kv.update<DayRoot>(at.key, (root) => {
    found = !!root?.lines[line.id];
    if (!root || !found) return undefined;
    const lines = { ...root.lines };
    delete lines[line.id];
    return { ...root, lines };
  }, { meta: sumsOf, turn: TURN_MS }), null);
  return found;
}

/** Writes the end owed for a call in the place of its beginning, or under a key of this page when that one is
 *  held, the beginning being then a copy that counts nowhere, or when it is nowhere, was not cleared and is
 *  wanted all the same. Gives the line it leaves, or null when it leaves none. */
async function settled(id: string): Promise<Line | null> {
  const end = owed.get(id);
  if (!end) return null;
  if (end.how.sure) {
    const known = await end.how.sure();
    delete end.how.sure;
    if (known) {
      end.line = known.line;
      Object.assign(end.how, { first: known.first, begun: known.begun });
    }
  }
  const { line, how } = end;
  // Refused until a clear covered it: it goes with that clear where it is, as it would have had it landed. Found
  // nowhere, it is written as any other: a beginning still on its way would land after it, and count.
  const covered = refusedAt.has(id) && (await clearedSinceRefused(line, refusedAt.get(id)!));
  if (covered && (await takeAway(line))) {
    for (const some of [landed, tried, sent, refusedAt]) some.delete(id);
    ended.add(id);
    heldWrong();
    if (owed.get(id) === end) owed.delete(id);
    return null;
  }
  let standing = await inPlace(line, how);
  // A call taken over that a clear since its beginning covers is left, unless this page had found its line nowhere
  // before that clear: the clear took none of it, and the host had it.
  const untaken = standing === null && (await notTaken(id));
  if (standing === null && !nowhereAt.has(id)) nowhereAt.set(id, await hostTime());
  const left = standing === null && (how.begun || (!untaken && (await wasCleared(line, how))));
  if (!left) standing ??= await put(line, "ended", how);
  if (standing) landed.set(id, standing.key);
  else landed.delete(id);
  // One left for want of its beginning, or because a clear covers it, may still be ended: its beginning was
  // perhaps on its way, and lands yet.
  if (!left) ended.add(id);
  tried.delete(id);
  sent.delete(id);
  refusedAt.delete(id);
  nowhereAt.delete(id);
  // Another end may have been asked for meanwhile: that one is still to be written.
  if (owed.get(id) === end) owed.delete(id);
  return standing && standing.line;
}

/** Whether the end of a call is still to be written. */
export const owes = (): boolean => owed.size > 0;

const settling = new Map<string, Promise<unknown>>();

/** One end of a call at a time: two that looked for its line together would each write it. */
function settle(id: string): Promise<Line | null> {
  const before: Promise<unknown> = settling.get(id) ?? Promise.resolve();
  const mine = before.catch(() => {}).then(() => settled(id));
  settling.set(id, mine);
  const over = () => {
    if (settling.get(id) === mine) settling.delete(id);
  };
  mine.then(over, over);
  return mine;
}

/** The ends that could not be written, tried again: behind a write that was, those no other try holds; or, `queued`,
 *  each once more after the try under way, for whoever reads Spending, on a timer and as the page comes back. Settles
 *  once they were tried. */
export function settleOwed(queued = false): Promise<void> {
  const trying = (async () => {
    for (const id of [...owed.keys()]) if (queued || !settling.has(id)) await settle(id).catch(() => {});
  })();
  kv.later(() => trying);
  return trying;
}

/** How long an end the storage would not take waits to be tried again on its own, while the page writes nothing
 *  else of Spending: not oftener than a turn's page beats at its slowest. A page left open counts its call within
 *  that once the link is back, and one that comes back to the screen, or to the network, tries at once. Each of
 *  these tries asks the storage one small listing first, once, and the end only if it is answered (`tryOwed`): an
 *  end is a listing or two and the write of a key of up to 64 KB, each asked again by the storage's own rules when
 *  it is lost, which on a link that is still cut would be a dozen calls for nothing. */
const OWED_RETRY_MS = 20_000;
/** How many times in a row the timer tries, twenty seconds apart, each try taking what it takes: a storage, or a
 *  link, that refuses for longer is not coming back soon, and the page would go on asking for nothing. Its next
 *  write of Spending, its return to the network or the screen, and a reading of Spending still try. */
const OWED_TIMER_TRIES = 30;
let retrying: ReturnType<typeof setTimeout> | null = null;
let timerTries = 0;
let listening = false;

/** Tries what is owed again on a timer, while something is and thirty times at most since an end was last given up
 *  (`fresh`): a page that owes nothing keeps none. */
function retryOwed(fresh = false): void {
  if (fresh) timerTries = 0;
  if (retrying !== null || owed.size === 0 || timerTries >= OWED_TIMER_TRIES) return;
  listen();
  retrying = setTimeout(() => {
    retrying = null;
    timerTries++;
    void tryOwed().then(() => retryOwed());
  }, OWED_RETRY_MS);
}

/** What is owed, tried again on its own: once the storage answers one call. */
async function tryOwed(): Promise<void> {
  if (await kv.answers()) await settleOwed(true);
}

/** What is owed is tried again as soon as the page has the network back, or is shown again. */
function listen(): void {
  if (listening) return;
  listening = true;
  const back = () => {
    if (owed.size) void tryOwed();
  };
  globalThis.addEventListener?.("online", back);
  globalThis.document?.addEventListener("visibilitychange", () => {
    if (globalThis.document.visibilityState === "visible") back();
  });
}

let noted = false;

/** Notes since when this edition counts, once. Two windows that both find it missing differ by seconds. */
function noteSince(at: string): void {
  if (noted) return;
  noted = true;
  kv.later(async () => {
    try {
      await kv.update<Noted>(keys.spending, (current) => (current ? undefined : { since: at }), { create: true });
    } catch {
      noted = false;
    }
  });
}

/** A line down this soon after its call began was there before any other page could look for it: one takes
 *  a call over a minute after its page last gave a sign, and another tab of its window, which takes it at
 *  once, looks for it only past this. One that landed later is looked for like any other. */
export const LANDED_SOON_MS = 5_000;

/** Puts a call's line down as it starts. Not to be waited for, and never rejects: an end that does not
 *  find it writes it whole. */
export function begin(line: Line): Promise<void> {
  const from = mono();
  const going = (async () => {
    try {
      const time = line.server_at === null ? await hostTime() : null;
      const server_at = time === null ? line.server_at : serverStamp(time);
      // Its end came first: what it would leave is a copy, and a later end would go there.
      if (ended.has(line.id)) return;
      const { key } = await put({ ...line, server_at }, "begun");
      // A device asleep can stop one clock, and one that is set moves the other.
      if (Math.max(Math.abs(now() - Date.parse(line.started_at)), mono() - from) <= LANDED_SOON_MS) landed.set(line.id, key);
      noteSince(line.started_at);
      void settleOwed();
    } catch {
      // Its end looks for it.
    }
  })();
  begins.set(line.id, going);
  void going.then(() => begins.delete(line.id));
  return going;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** How many times an end is tried before it waits for the page's next write. */
const END_TRIES = 3;
/** How long an end waits for its beginning to land: past it, it looks for the line like any other page. */
const BEGIN_MS = 60_000;

/** Ends a call's line, wherever it is; a second end replaces the first, unless told otherwise. Never rejects:
 *  one that cannot be written stays in this page, and goes with its next write. Gives the line it leaves,
 *  which may be another's end, or the price this one did not know; null when it left none that is known. */
export async function end(line: Line, how: Ending = {}): Promise<Line | null> {
  // This page ended it already, or is about to.
  if (how.first && (ended.has(line.id) || owed.has(line.id))) return null;
  owed.set(line.id, { line, how });
  await atMost(begins.get(line.id), BEGIN_MS);
  for (let attempt = 1; attempt <= END_TRIES; attempt++) {
    try {
      const standing = await settle(line.id);
      noteSince(line.started_at);
      void settleOwed();
      return standing;
    } catch {
      if (!refusedAt.has(line.id)) refusedAt.set(line.id, await hostTime());
      if (attempt < END_TRIES) await pause(1_000 * attempt);
    }
  }
  retryOwed(true);
  return null;
}

/** Rewrites every line of `keys` that names one of these things, and those this page writes later of calls
 *  that had begun; nothing more of them if it fails. Says how many were kept and changed. A line this page is
 *  still putting down is waited for: it would come with the name after it was taken away. `lighter`: as for an
 *  update. */
async function rename(ids: ReadonlySet<string>, change: Change, { keys = () => listPeriod(null, ""), lighter = false } = {}): Promise<number> {
  const said = { at: nowHere().at, change };
  renamed.push(said);
  try {
    await atMost(Promise.all(begins.values()), NAMING_MS);
    return await rewrite((await keys()).filter(({ meta }) => meta.ids.some((id) => ids.has(id))), change, lighter);
  } catch (error) {
    renamed.splice(renamed.indexOf(said), 1);
    throw error;
  }
}

/** Rewrites the lines of some keys, and says how many `change` touched. */
async function rewrite(days: readonly DayKey[], change: Change, lighter: boolean): Promise<number> {
  const counts = await kv.inBatches(days.map(({ key }) => async () => {
    let count = 0;
    await orNone(kv.update<DayRoot>(key, (root) => {
      const { changed, lines } = change(Object.values(root?.lines ?? {}));
      count = changed;
      return root && changed ? { ...root, lines: Object.fromEntries(lines.map((line) => [line.id, fitted(line)])) } : undefined;
    }, { meta: sumsOf, passing: true, turn: TURN_MS, lighter }), null);
    return count;
  }));
  return counts.reduce((all, count) => all + count, 0);
}

/** How long a name waits, before it is taken away, for the lines this page is putting down. */
const NAMING_MS = 10_000;

/** Takes away the name a conversation or a card left on its calls, and a card's on those of the
 *  conversations that are hers today. Says how many calls it was on. It asks for no room: it goes with a
 *  deletion, which is what a full storage tells the person to do. */
export async function forget(cut: "conversation" | "card", key: string, things: Pick<Things, "conversations">): Promise<number> {
  const hers = cut === "card" ? [...things.conversations].filter(([, { character_id }]) => character_id === key).map(([id]) => id) : [];
  return rename(new Set([key, ...hers]), (lines) => forgetOf(lines, things, cut, key), { lighter: true });
}

/** The calls that wrote a card not saved yet, now that it is: they count under its name. They are looked for
 *  in the latest two months, and in all there is only when one of the jobs has none there. */
export async function claim(job_ids: readonly string[], card_id: string, name: string, kind: Kind): Promise<number> {
  return rename(new Set(job_ids), (lines) => claimOf(lines, job_ids, card_id, name, kind), { keys: async () => {
    const { day } = nowHere();
    const recent = await listPeriod(daysAfter(`${day.slice(0, 7)}-01`, -1), daysAfter(day, 1));
    const drafted = new Set(recent.flatMap(({ meta }) => meta.jobs.map((job) => meta.ids[job])));
    return job_ids.every((job) => drafted.has(job)) ? recent : listPeriod(null, "");
  } });
}

/** What a clear takes of one key: the whole key, only as it was listed, or every call that is over when
 *  one is still under way there. Changed since it was listed, it is looked at again: the end of a call
 *  may have come. One nobody can read goes whole, for no call. Says how many calls went. */
async function clearKey(day: Found, ended: ReadonlySet<string>, { server, device }: Clocks): Promise<number> {
  for (let found: Found | undefined = day; found; [found] = await foundUnder(found.key)) {
    const { key, etag, meta } = found;
    const running = meta?.running.filter(([id]) => !ended.has(id)) ?? [];
    const left = running.filter(([, started_at, server_at]) => isLeft({ started_at, server_at }, server, device));
    const calls = left.length < running.length ? await orNone(clearLines(key, ended, { server, device }), null) : null;
    if (calls !== null) return calls;
    if (await kv.remove(key, { ifMatch: etag, turn: TURN_MS })) return meta?.g.reduce((all, group) => all + group[IN_GROUP.calls], left.length) ?? 0;
  }
  return 0;
}

async function clearLines(key: string, ended: ReadonlySet<string>, { server, device }: Clocks): Promise<number> {
  let calls = 0;
  await kv.update<DayRoot>(key, (root) => {
    calls = 0;
    if (!root) return undefined;
    const counted = Object.values(root.lines).filter((line) => line.outcome !== "running" || !ended.has(line.id));
    const { gone, kept } = clearOf(counted.map((line) => staleOf(line, server, device)), null);
    calls = gone.calls;
    // Only calls under way stay, which are read as they are kept.
    return { ...root, lines: Object.fromEntries(kept.map((line) => [line.id, line])) };
  }, { meta: sumsOf, passing: true, turn: TURN_MS });
  return calls;
}

/** Whether a clear of everything, or of the days before one, takes the calls of a key. */
const goesWith = (before: string | null) => ({ key }: { key: string }): boolean => before === null || key.split("/")[1] < before;

/** Makes room on a full storage for what a clear notes first: takes one of the keys it takes whole. One with
 *  no call under way owes nothing to the note, as no page can take over what it holds; and one with the end of
 *  a call left running elsewhere is not taken, as that copy would count again. Says how many calls went, null
 *  when there is no such key. */
async function makeRoom(before: string | null): Promise<number | null> {
  const days = await foundUnder("spend/");
  const running = new Set(days.flatMap(({ meta }) => meta?.running.map(([id]) => id) ?? []));
  for (const day of days.filter(goesWith(before))) {
    const whole = day.meta !== null && day.meta.running.length === 0 && !day.meta.taken.some((id) => running.has(id));
    if (whole && await kv.remove(day.key, { ifMatch: day.etag, turn: TURN_MS })) return day.meta!.g.reduce((all, group) => all + group[IN_GROUP.calls], 0);
  }
  return null;
}

/** How long a clear that was refused waits for those of its writes still on their way. */
const REST_MS = 5_000;

/** Takes away the calls that are over, those of the days before one or all of them, and counts from now
 *  on. Says how many went. */
export async function clear(before: string | null): Promise<number> {
  const since = nowHere().at;
  // Of the days before one: the host's date of the last clear of everything goes on in the note, read while that
  // clear was the last noted. A page that takes over a call judges that clear by it, whatever the devices' clocks.
  const dated = before === null ? null : await notedDated().catch(() => null);
  const note = () => kv.update<Noted>(keys.spending, (noted) => {
    const { all_server_at: kept, ...was }: Partial<Noted> = noted ?? {};
    const part = before !== null && before >= (was.part?.before ?? "") ? { at: since, before } : was.part;
    const lastAll = was.all !== undefined && was.all === was.since;
    const allAt = before === null ? undefined : lastAll ? (dated !== null && dated.noted.since === was.since ? dated.at : undefined) : kept;
    return { ...was, since, ...(before === null ? { all: since } : {}), ...(part ? { part } : {}), ...(allAt ? { all_server_at: allAt } : {}) };
  }, { create: true });
  const gone: number[] = [];
  // Said first: a page that takes over a call cleared meanwhile knows it by this.
  await note().catch(async (error: unknown) => {
    const freed = error instanceof DataError && error.kind === "storage_full" ? await makeRoom(before) : null;
    if (freed === null) throw error;
    gone.push(freed);
    await note();
  });
  const [at, days] = await Promise.all([clocks(), foundUnder("spend/")]);
  const ended = endedOf(days.flatMap(({ meta }) => meta ?? []));
  const taken = days.filter(goesWith(before));
  // First the keys that hold a copy of a call ended elsewhere: were one refused once the other is gone,
  // nothing would say any more that it is a copy.
  const copies = ({ meta }: Found) => meta?.running.some(([id]) => ended.has(id)) ?? false;
  for (const some of [taken.filter(copies), taken.filter((day) => !copies(day))]) {
    const going: Promise<number>[] = [];
    const tasks = some.map((day) => () => {
      going.push(clearKey(day, ended, at));
      return going.at(-1)!;
    });
    gone.push(...await kv.inBatches(tasks).catch(async (error: unknown) => {
      // Those sent with the one refused go on: whoever counts what is left counts it once they are over, but
      // for one that nobody answers.
      await atMost(Promise.allSettled(going), REST_MS);
      throw error;
    }));
  }
  return gone.reduce((all, calls) => all + calls, 0);
}
