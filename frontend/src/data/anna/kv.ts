/** The one way this edition reads, writes and updates what it keeps on Anna. Each thing has a root,
 *  changed only by `update`, one conditional write at a time; everything else (a slice, a page, an
 *  image) is a leaf, written once by the `leaf` that `update` hands to its `change`, under a name
 *  nothing else uses. A write whose answer was lost is found again by the list of writes each root
 *  carries, so nothing is done twice and nothing still named is deleted. */
import { DataError } from "../errors";
import type { Asking } from "../types";
import { awaited, connect, now, type AnnaStorage, type Meta } from "./host";
import { isLeaf, opened, wellFormed } from "./schema";

/** Measured on the platform: a value of 262,144 bytes of JSON is accepted, one more is not. */
export const MAX_VALUE = 262_144;

/** What a `change` may give back. `update` keeps in each root the list of its sixteen last writes,
 *  which takes up to 281 bytes once full (`,"_ops":[`, sixteen names of 14 characters in their
 *  quotes, fifteen commas, `]`): counted full at every write, so that a root accepted once is never
 *  refused later for its list alone. */
export const MAX_ROOT = MAX_VALUE - 281;

const encoder = new TextEncoder();

/** What the host counts: the UTF-8 bytes of JSON.stringify(value). */
export function sizeOf(value: unknown): number {
  const text = JSON.stringify(value);
  return text === undefined ? 0 : encoder.encode(text).length;
}

function hex(digits: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(Math.ceil(digits / 2)));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").slice(0, digits);
}

/** 12 hex digits at random: the part of a leaf's name, or of a write's, that no other has. */
export const unique = (): string => hex(12);
/** The first digits of the name of each write of this page: the last name of a root's list tells whether the
 *  last to write it was this page or another. */
const PAGE = hex(8);
let calls = 0;
/** The name of an update, 12 hex digits too, which no other has in the sixteen a root keeps. */
const nameOfCall = (): string => PAGE + (calls++ & 0xffff).toString(16).padStart(4, "0");
/** 32 hex digits, as the server's identifiers. */
export const id32 = (): string => hex(32);

export type Listed = { key: string; etag: string; size_bytes: number; updated_at: string | null; metadata: Meta };
/** Writes a leaf of the root being changed: an object, under a key that is a leaf's (`isLeaf`; any
 *  other is refused before anything is sent) and that nothing was ever written under. A caller
 *  draws the name of every leaf inside its change, anew at every attempt (`unique()`, or `id32()`
 *  for an image), never before the update: so no leaf key is ever written twice. A key drawn
 *  before would be the same at every attempt, deleted by one that gives up and written again by
 *  the next, and a deletion that arrives late would take it from under the root that names it; the
 *  same prepared image sent again by a second call would be deleted under its root too. An attempt
 *  that does not write its root deletes the leaves it wrote. */
export type Leaf = (key: string, value: unknown) => Promise<void>;
type Change<T> = (current: T | null, leaf: Leaf) => T | undefined | Promise<T | undefined>;
/** `passing`: the root is not kept in memory, but for one this page holds already: for what rewrites
 *  many it will not read again. `turn`: how long, in ms, it waits behind this page's earlier writes of the
 *  key, of which one that nobody answers takes twenty minutes; past it, it is `NotSent`. `lighter`: the write
 *  takes something away, and must go through on a full storage, which refuses what makes a value grow: the list
 *  of writes gives up its oldest names for its own, and for what the sums take more. Only where a change made
 *  twice changes nothing: a list that gives up names no longer tells of an older write whose answer was lost.
 *  `signal`: nothing more is asked for once it is aborted, and the root is not written; a write on its way
 *  by then goes on. */
type Options<T> = { create?: boolean; meta?: (value: T) => Meta; passing?: boolean; turn?: number; lighter?: boolean; signal?: AbortSignal };
type Updated<T> = { before: T | null; after: T | null; changed: boolean };

/** Thrown by a `change` that does not find a leaf its root names: read fresh, it may be there. */
export class Missing extends Error {}

/** A fault of the code, not of the storage: it is never tried again, and never a `DataError`. */
class Misuse extends Error {}

/** A write refused before anything of it was sent: this page's earlier write of the same key had no answer
 *  yet, and its caller would not wait longer. `network` to whoever does not ask further. */
export class NotSent extends DataError {
  constructor() {
    super("The storage has not answered an earlier write.", { kind: "network" });
  }
}

/** A creation given up before it left, on a link too slow for it to leave soon after a read that saw its key absent:
 *  nothing of it can land, nor of an update sent before it, which the key it was made on is no longer there for.
 *  `network` to whoever does not ask further. */
export class TooSlow extends DataError {
  constructor() {
    super("The link is too slow to send this.", { kind: "network" });
  }
}

/** The storage codes Anna was measured to answer with. Anything else, with or without a code of its
 *  own, is a call whose outcome nobody knows. */
const KNOWN = new Set([
  "precondition_failed", "not_found", "value_too_large", "quota_exceeded", "invalid_path", "rate_limited",
  "invalid_value",
]);

function codeOf(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && KNOWN.has(code) ? code : null;
}

const failed = (kind: string, message: string, cause?: unknown) =>
  new DataError(message, cause === undefined ? { kind } : { kind, cause });

/** The storage asking to slow down. It says so of itself (`resource`), so that the person is not
 *  told of attempts they did not make. */
const slowDown = (cause?: unknown) =>
  new DataError("The storage asked to slow down.", { kind: "rate_limited", resource: "storage", ...(cause === undefined ? {} : { cause }) });

/** Anna's refusals as the interface names them. A known code with no meaning of its own here
 *  (`invalid_path`) goes on as it is. */
function mapped(error: unknown): unknown {
  if (error instanceof DataError || error instanceof Missing || error instanceof Misuse) return error;
  const code = codeOf(error);
  if (code === "value_too_large") return failed("value_too_large", "Too large to be kept.", error);
  if (code === "quota_exceeded") return failed("storage_full", "The storage is full.", error);
  if (code === "rate_limited") return slowDown(error);
  if (code === null) return failed("network", "No answer from the storage.", error);
  return error;
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const TEN_SECONDS = 10_000;
const FIVE_SECONDS = 5_000;
const FIVE_MINUTES = 5 * 60_000;
const TWENTY_MINUTES = 20 * 60_000;

/** Older than `ms`. A clock that was set back makes nothing younger: an age it cannot give is one
 *  too many. */
function older(at: number, ms: number): boolean {
  const age = now() - at;
  return age > ms || age < 0;
}

const storage = async (): Promise<AnnaStorage> => (await connect()).storage;

/** Forty calls at once is what Anna was measured to take without refusing any: no more of this
 *  page's are on the wire together, whoever sends them. The others wait for their turn, in order. */
const AT_ONCE = 40;
/** Of the forty, what the writes of leaves may hold: a page's own upload (a card of forty slices)
 *  would otherwise hold every place for as long as it takes, and what is not a leaf (a read or a
 *  listing, a root or a creation, a deletion), which the storage would answer at once, would wait
 *  behind it, or be given up. */
const LEAVES_AT_ONCE = 32;
/** The reads of a reader of everything (`Reading.passing`) hold places of those thirty-two too, and no
 *  more than these at once. On a slow link, all that is on the wire is carried before what the page
 *  asks for next: a value is two seconds of a link of 1 Mbit/s, and a page that writes a reply must get
 *  its beat through well within the minute after which another window takes it over (`ALIVE_MS`). Four
 *  values on their way are all that a link of 100 Mbit/s carries in the time of an answer. The texts of
 *  a memory's lines, a few kilobytes each and the most numerous of the leaves, are `light`: they take
 *  what is left of the thirty-two. */
export const PASSING_AT_ONCE = 4;

type Lane = "leaf" | "passing" | "light" | "other";
const onTheWire: Record<Lane, number> = { leaf: 0, passing: 0, light: 0, other: 0 };
const waiting: Record<Lane, (() => void)[]> = { leaf: [], passing: [], light: [], other: [] };

/** Lets in whoever may go: what the page asks for first, then its leaves, then the reads in passing. */
function admit(): void {
  for (;;) {
    const { leaf, passing, light, other } = onTheWire;
    if (leaf + passing + light + other >= AT_ONCE) return;
    const next = waiting.other.shift() ?? (leaf + passing + light >= LEAVES_AT_ONCE ? undefined
      : waiting.leaf.shift() ?? (passing < PASSING_AT_ONCE ? waiting.passing.shift() : undefined) ?? waiting.light.shift());
    if (!next) return;
    next();
  }
}

/** A place among the forty. What it gives back gives the place back; once, however often called. */
function place(lane: Lane): Promise<() => void> {
  return new Promise((resolve) => {
    waiting[lane].push(() => {
      onTheWire[lane]++;
      let given = false;
      resolve(() => {
        if (given) return;
        given = true;
        onTheWire[lane]--;
        admit();
      });
    });
    admit();
  });
}

/** A call that hangs: an outcome nobody knows. */
class Unanswered extends Error {}

/** How long a call is waited for. One read in passing has three others beside it at most, and a link
 *  that does not carry four values in five minutes carries no export; a page's own may have forty. */
const withinOf = (lane: Lane) => (lane === "passing" || lane === "light" ? FIVE_MINUTES : TWENTY_MINUTES);

/** One call to the storage, its place already held. Nobody answering it for as long as its lane waits is
 *  nobody answering it: an error without a code, so that nothing waits for ever on a call that hangs.
 *  Slow to answer, it is said to be (`awaited`), but for one read in passing: whoever reads everything
 *  tells how far they are. */
async function onTheLine<T>(s: AnnaStorage, call: (s: AnnaStorage) => Promise<T>, lane: Lane = "other"): Promise<T> {
  let late: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = Promise.race([
      call(s),
      new Promise<never>((_, reject) => {
        late = setTimeout(() => reject(new Unanswered("No answer from the storage in all this time.")), withinOf(lane));
      }),
    ]);
    return await (lane === "passing" || lane === "light" ? answer : awaited(answer));
  } finally {
    clearTimeout(late);
  }
}

/** One call to the storage, once it has its place; at once when `held`, the caller holding one
 *  already for it (the second read of a creation, made on its root's place). Not sent when `gone`
 *  says by then that nobody waits for its answer any longer: what an abandoned work had still to
 *  ask for, a batch, a page of a listing or a call waiting for its place, stops here. */
async function sent<T>(
  call: (s: AnnaStorage) => Promise<T>, lane: Lane = "other", held = false, gone?: () => boolean,
): Promise<T> {
  const s = await storage();
  if (held) return onTheLine(s, call);
  const giveBack = await place(lane);
  try {
    if (gone?.()) throw failed("network", "Nobody waits for the answer any longer.");
    return await onTheLine(s, call, lane);
  } finally {
    giveBack();
  }
}

/** A read, a listing, a leaf or a delete, played again as it is after an unknown outcome or a
 *  request to slow down: doing it twice changes nothing. Six times at most, and not once more when
 *  `gone` says that nobody waits for the answer any longer. It is asked again after the pause:
 *  somebody may have come to wait for it meanwhile. A read in passing that hung is not: who reads so
 *  much waits for the storage as a whole, and asks again itself. */
async function replayed<T>(
  call: (s: AnnaStorage) => Promise<T>,
  gone?: () => boolean,
  lane: Lane = "other",
  held = false,
): Promise<T> {
  let slowedDown = false;
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      return await sent(call, lane, held, gone);
    } catch (error) {
      const code = codeOf(error);
      if (code !== null && code !== "rate_limited") throw error;
      slowedDown = code === "rate_limited";
      if (error instanceof Unanswered && withinOf(lane) === FIVE_MINUTES) break;
      if (attempt < 6) await pause(200 * attempt);
      if (gone?.()) break;
    }
  }
  throw slowedDown ? slowDown() : failed("network", "No answer from the storage.");
}

type Stored = Record<string, unknown> & { _ops?: string[] };
type Kept = { value: unknown; etag: string };

function frozen<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) frozen(inner);
  }
  return value;
}

/** The value as a `change` and a reader see it: without the list of writes `update` keeps in it. */
function strip(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value) || !("_ops" in value)) return value;
  const { _ops, ...rest } = value as Stored;
  void _ops;
  return Object.freeze(rest);
}

const opsOf = (value: unknown): string[] => {
  const ops = (value as Stored | null)?._ops;
  return Array.isArray(ops) ? ops : [];
};

/** A copy with every object's keys sorted: the platform does not keep their order. Built from its
 *  entries, so that a key named `__proto__` stays a key. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value !== null && typeof value === "object") {
    const from = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(from).sort().map((key) => [key, sorted(from[key])]));
  }
  return value;
}

const same = (a: unknown, b: unknown) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

/** Whether a write may be behind a list of writes that does not name it. `last` is the last name of
 *  the list the write was built on, or undefined when there was none (a creation, a root written by
 *  hand). A write that landed sits right after `last`, and leaves the list after it: a list that
 *  is not full, or that still holds `last`, would hold the write too. A full list without `last`
 *  says nothing: sixteen writes or more came since. */
const hidden = (ops: string[], last: string | undefined) =>
  ops.length >= 16 && (last === undefined || !ops.includes(last));

/** The last value and etag this page read or wrote, by root. Never an absence: another window may
 *  create the key at any time. Never a leaf: written once and never changed, a slice, a page or an
 *  image would only stay in memory for as long as the page lives. */
const cache = new Map<string, Kept>();

/** One `update` or `remove` of a key at a time in this page: two would only race each other. */
const turns = new Map<string, Promise<unknown>>();

async function inTurn<T>(key: string, work: () => Promise<T>, within?: number): Promise<T> {
  const ahead = turns.get(key);
  const before = ahead ?? Promise.resolve();
  let done!: () => void;
  const gate = new Promise<void>((resolve) => (done = resolve));
  const mine = before.then(() => gate);
  turns.set(key, mine);
  const leave = () => {
    if (turns.get(key) === mine) turns.delete(key);
  };
  if (ahead && within !== undefined) {
    try {
      await asked(() => before, { within });
    } catch {
      // Those that came after it still wait for the one ahead of it.
      done();
      void mine.then(leave);
      throw new NotSent();
    }
  } else await before;
  try {
    return await work();
  } finally {
    done();
    leave();
  }
}

/** The leaves of this page go out through one line. An attempt takes it at its first leaf and keeps
 *  it until it is over, so that two large uploads pass one after the other and each keeps its
 *  twenty minutes. */
let line: Promise<void> = Promise.resolve();

function takeLine(): Promise<() => void> {
  const before = line;
  let release!: () => void;
  const mine = new Promise<void>((resolve) => (release = resolve));
  line = before.then(() => mine);
  return before.then(() => release);
}

/** What this page last read of a root: its etag, and the list of its last writes. */
type Known = { etag: string; ops: string[] };

/** Of each root this page has read, apart from `cache`, which is let go at each refusal and each answer lost.
 *  Those read in passing are not kept here either: no more of them than of roots the page has held, at a few
 *  hundred bytes each. */
const lastKnown = new Map<string, Known>();

let foundChanged: (key: string) => void = () => {};

/** Has `listener` told of each root this page had that another has written, or deleted, since. A page is told
 *  nothing by the storage: it finds out when it next reads the root, or is refused a write of it. */
export function onWrittenElsewhere(listener: (key: string) => void): void {
  foundChanged = listener;
}

/** What a read says of a root, or null when it is not there; `asOf`: what was known of it as the read left. The
 *  last name in its list says whose write it is: this page's own say nothing new. */
function learn(key: string, now: Known | null, asOf: Known | undefined): void {
  const had = lastKnown.get(key);
  // This page deleted it or read it again meanwhile: the answer may be older than that, unless it holds the
  // last write found then.
  const last = had?.ops.at(-1);
  if (had !== asOf && !(now && last !== undefined && now.ops.includes(last))) return;
  if (now) lastKnown.set(key, now);
  else lastKnown.delete(key);
  if (!had || had.etag === now?.etag || now?.ops.at(-1)?.startsWith(PAGE)) return;
  try {
    foundChanged(key);
  } catch {
    // Nothing of a read or of a write hangs on who is told.
  }
}

/** `held`: the caller holds a place for this read already. `passing`: the root is not kept here, but
 *  for a newer value of one that is. */
async function rawRead(key: string, gone?: () => boolean, held = false, passing = false, lane: Lane = "other"): Promise<Kept | null> {
  const asOf = lastKnown.get(key);
  const got = await replayed((s) => s.get({ key }), gone, lane, held);
  if (!isLeaf(key) && (!passing || lastKnown.has(key)) && (!got.exists || typeof got.etag === "string")) {
    learn(key, got.exists ? { etag: got.etag!, ops: opsOf(got.value) } : null, asOf);
  }
  if (!got.exists) {
    cache.delete(key);
    return null;
  }
  if (!wellFormed(key, strip(got.value))) {
    cache.delete(key);
    throw failed("schema", `${key} does not have the shape this edition reads.`);
  }
  // Every write of a root is conditional on its etag: a storage that gives none would take them all.
  if (typeof got.etag !== "string" || got.etag === "") {
    cache.delete(key);
    throw failed("schema", `${key} came without an etag: nothing could be changed safely.`);
  }
  const kept = { value: frozen(got.value), etag: got.etag };
  if (!isLeaf(key) && (!passing || cache.has(key))) cache.set(key, kept);
  return kept;
}

/** Rejects as the HTTP source does: `network` when no answer came within `within` ms, and the
 *  signal's reason when it is aborted. The work is told, by `gone`, once nobody waits for it. */
export function asked<T>(work: (gone: () => boolean) => Promise<T>, asking?: Asking): Promise<T> {
  const signal = asking?.signal;
  const within = asking?.within;
  if (!signal && within === undefined) return work(() => false);
  return new Promise<T>((resolve, reject) => {
    let over = false;
    let late: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      over = true;
      clearTimeout(late);
      signal?.removeEventListener("abort", aborted);
    };
    const aborted = () => {
      stop();
      reject(signal?.reason);
    };
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    signal?.addEventListener("abort", aborted, { once: true });
    if (within !== undefined) {
      late = setTimeout(() => {
        stop();
        reject(failed("network", "No answer in time."));
      }, within);
    }
    work(() => over).then(
      (value) => {
        stop();
        resolve(value);
      },
      (error: unknown) => {
        stop();
        reject(error);
      },
    );
  });
}

/** For the opening only, which every other call waits for. */
export async function readBeforeOpening<T>(key: string, gone?: () => boolean): Promise<{ value: T; etag: string } | null> {
  const kept = await rawRead(key, gone);
  return kept ? { value: strip(kept.value) as T, etag: kept.etag } : null;
}

/** How something is read. `passing`: by a reader of everything, as an export is, and one at a time for
 *  each thing it reads: its calls let the others of the page go ahead, this page keeps no root of it,
 *  but for a newer value of one it has, and the leaves of that one thing are kept in the map, its own:
 *  looked at again for what was missing, only that is asked for. `during`: goes round each of its calls,
 *  and nothing else of the work. */
export type Reading = Asking & { passing?: Map<string, unknown>; during?: <T>(call: Promise<T>) => Promise<T> };

/** Always asks the server, but for a leaf read in passing already. The value is frozen, and its shape
 *  checked. */
export async function read<T>(key: string, asking?: Reading): Promise<{ value: T; etag: string } | null> {
  const passing = asking?.passing;
  return asked(async (gone) => {
    await opened();
    if (!passing) return readBeforeOpening<T>(key, gone);
    const known = passing.get(key) as { value: T; etag: string } | undefined;
    if (known) return known;
    const call = rawRead(key, gone, false, true, key.startsWith("fs/") ? "light" : "passing");
    const kept = await (asking.during?.(call) ?? call);
    const got = kept && { value: strip(kept.value) as T, etag: kept.etag };
    if (got && isLeaf(key)) passing.set(key, got);
    return got;
  }, asking);
}

async function rawListed(key: string, gone?: () => boolean): Promise<Listed | null> {
  // The key itself sorts first among those it begins.
  const page = await replayed((s) => s.list({ prefix: key }), gone);
  const item = page.items.find((i) => i.key === key);
  return item ? { ...item, metadata: item.metadata ?? {} } : null;
}

/** Whether the storage answers one small listing, asked once and never again whatever comes of it: for what would ask
 *  it a great deal more only once it does. */
export async function answers(): Promise<boolean> {
  try {
    await opened();
    await sent((s) => s.list({ prefix: "meta/", limit: 1 }));
    return true;
  } catch {
    return false;
  }
}

/** The line of the listing for this exact key. */
export async function listed(key: string, asking?: Asking): Promise<Listed | null> {
  return asked(async (gone) => {
    await opened();
    return rawListed(key, gone);
  }, asking);
}

/** A root as fresh as a read, for the price of a listing when it has not changed: the value this
 *  page last read or wrote is given back while the listing says the same etag, and read again
 *  otherwise. A root can weigh 250 KB, a listing a few hundred bytes: on a phone's link, the
 *  difference between a turn that starts at once and one that starts half a minute later. */
export async function readListed<T>(key: string, asking?: Asking): Promise<{ value: T; etag: string } | null> {
  return asked(async (gone) => {
    await opened();
    const line = await rawListed(key, gone);
    if (!line) return null;
    const known = cache.get(key);
    if (known && known.etag === line.etag) return { value: strip(known.value) as T, etag: known.etag };
    return readBeforeOpening<T>(key, gone);
  }, asking);
}

/** By a listing, which costs less than reading a value that may be large. */
export async function exists(key: string): Promise<boolean> {
  await opened();
  return (await rawListed(key)) !== null;
}

/** Every key under the prefix, all pages of the listing. A cursor the platform no longer knows (it
 *  does not outlive a deploy) is answered by an empty page: the listing would end there, short,
 *  and say nothing. It is then listed again from the start, once; ending the same way a second
 *  time, it is at its end. `gone`: nobody waits for it any longer. `during`: goes round each call. */
export async function listKeys(prefix: string, gone?: () => boolean, during?: Reading["during"]): Promise<Listed[]> {
  await opened();
  for (let again = false; ; again = true) {
    const out: Listed[] = [];
    let cursor: string | undefined;
    for (;;) {
      const call = replayed((s) => s.list({ prefix, cursor, limit: 500 }), gone);
      const page = await (during?.(call) ?? call);
      if (cursor !== undefined && page.items.length === 0 && !again) break;
      for (const item of page.items) out.push({ ...item, metadata: item.metadata ?? {} });
      if (!page.next_cursor) return out;
      cursor = page.next_cursor;
    }
  }
}

/** The value of a key a listing just named: what this page last read or wrote of it while the
 *  listing says the same etag, and a read otherwise. `passing`: for a reader of every story, which
 *  keeps what it needs of each itself: kept here, they would stay in memory for as long as the page
 *  lives. */
export async function readAt<T>(
  item: { key: string; etag: string }, options: { gone?: () => boolean; passing?: boolean } = {},
): Promise<{ value: T; etag: string } | null> {
  const known = cache.get(item.key);
  const got = known && known.etag === item.etag ? known : await rawRead(item.key, options.gone, false, options.passing);
  return got ? { value: strip(got.value) as T, etag: got.etag } : null;
}

/** The line of the first key under the prefix its caller takes, in the order of the keys; null when there is
 *  none. The first of all most often is, and is listed alone. */
export async function firstUnder(prefix: string, takes: (item: { key: string }) => boolean = () => true): Promise<Listed | null> {
  await opened();
  for (let [cursor, limit] = [undefined as string | undefined, 1]; ; limit = Math.min(limit * 10, 500)) {
    const page = await replayed((s) => s.list({ prefix, cursor, limit }));
    const item = page.items.find(takes);
    if (item || !page.next_cursor) return item ? { ...item, metadata: item.metadata ?? {} } : null;
    cursor = page.next_cursor;
  }
}

/** Every value under the prefix: only those whose etag changed since this page last saw them are
 *  read again. What is no longer listed is no longer kept. `asking` bounds the whole of it. */
export async function readAll<T>(prefix: string, asking?: Asking): Promise<{ key: string; value: T; etag: string }[]> {
  return asked(async (gone) => {
    const items = await listKeys(prefix, gone);
    const there = new Set(items.map((item) => item.key));
    for (const key of cache.keys()) {
      if (!key.startsWith(prefix) || there.has(key)) continue;
      cache.delete(key);
      lastKnown.delete(key);
    }
    const got = await inBatches(items.map((item) => async () => {
      const read = await readAt<T>(item, { gone });
      return read ? { key: item.key, ...read } : null;
    }));
    return got.filter((entry) => entry !== null);
  }, asking);
}

/** By batches of 40 at once: what Anna was measured to take without refusing any. */
export async function inBatches<T>(tasks: (() => Promise<T>)[]): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < tasks.length; i += 40) out.push(...(await Promise.all(tasks.slice(i, i + 40).map((t) => t()))));
  return out;
}

async function setLeaf(key: string, value: unknown): Promise<void> {
  try {
    await replayed((s) => s.set({ key, value }), undefined, "leaf");
  } catch (error) {
    throw mapped(error);
  }
}

type Leaves = [key: string, value: unknown][];

/** Leaves nothing names any more. One whose deletion fails is the sweep's to take; it changes
 *  nothing of what the call says. */
async function dropLeaves(leaves: Leaves): Promise<void> {
  await inBatches(leaves.map(([key]) => async () => {
    try {
      await replayed((s) => s.delete({ key }));
    } catch {
      // Already gone, or for the sweep.
    }
  }));
}

/** A leaf can be swept between its write and the root that names it: written again if so. The root
 *  is written by then: a leaf that cannot be looked for, or written again, changes nothing of what
 *  the call says either. */
async function checkLeaves(leaves: Leaves): Promise<void> {
  await inBatches(leaves.map(([key, value]) => async () => {
    try {
      if (!(await rawListed(key))) await setLeaf(key, value);
    } catch {
      // What reads the root does without a leaf that is missing.
    }
  }));
}

/** `leaves`, less the keys `kept` holds too. A second protection, for a caller that would break the
 *  rule of `Leaf` and pass the same key at every attempt: deleted as one attempt's, it would be
 *  gone for the attempt that keeps it. */
const but = (leaves: Leaves, kept: Leaves): Leaves => leaves.filter(([key]) => !kept.some(([other]) => other === key));

/** An attempt whose outcome nobody knows: what it read, what it wrote, its leaves, and `last`, the
 *  last name of the list of writes it was built on. */
type Unknown<T> = { op: string; at: number; leaves: Leaves; before: T | null; after: T; creating: boolean; last: string | undefined };

/** What an attempt is about to write: `kept` is the value as the storage will keep it. */
type Ready = { op: string; kept: Stored; metadata: Meta };

/** Steps 5 and 6, which await nothing: null when there is nothing to change. Throws what makes the
 *  value unfit to be written: a shape its key could not be read with (a fault of the code), a size
 *  over the bound, or whatever JSON or `meta` throw. */
function weighed<T>(key: string, current: Kept | null, before: T | null, next: T | undefined, op: string, options: Options<T>): Ready | null {
  if (next === undefined || (current && same(next, before))) return null;
  if (next === null || typeof next !== "object" || Array.isArray(next)) {
    throw new Misuse(`The change of ${key} gave back what is not an object.`);
  }
  if (sizeOf(next) > MAX_ROOT) throw failed("value_too_large", "Too large to be kept.");
  const ops = [...opsOf(current?.value), op].slice(-16);
  const value: Stored = { ...(next as Stored), _ops: ops };
  if (options.lighter && current && before !== null) {
    const sums = options.meta ? sizeOf(options.meta(next)) - sizeOf(options.meta(before)) : 0;
    let more = sizeOf(value) - sizeOf(current.value) + Math.max(0, sums);
    // A name goes with its comma.
    while (more > 0 && ops.length > 1) more -= sizeOf(ops.shift()) + 1;
  }
  // Through JSON, as the storage keeps it: what it drops (a field left undefined) is not there to
  // be read again, and the page's next change must start from what is kept, not from what was given.
  const kept = JSON.parse(JSON.stringify(value)) as Stored;
  if (!wellFormed(key, strip(kept))) {
    throw new Misuse(`The change of ${key} gave back a value this edition could not read again.`);
  }
  return { op, kept: frozen(sorted(kept)) as Stored, metadata: options.meta?.(next) ?? {} };
}

/** For the opening only, which every other call waits for. */
export function updateBeforeOpening<T>(key: string, change: Change<T>, options: Options<T> = {}): Promise<Updated<T>> {
  return inTurn(key, () => attempts(key, change, options), options.turn);
}

/** The update, step by step: the numbers in the comments are its steps. While an
 *  attempt of the call is unanswered, its write may land a moment after any later exit: every exit
 *  but « done » then says `network`, the one word that does not say what nobody knows. A fault of
 *  the code goes out as it is: it says nothing of the storage. */
async function attempts<T>(key: string, change: Change<T>, options: Options<T>): Promise<Updated<T>> {
  const unknown: Unknown<T>[] = [];
  const unsure = () => unknown.length > 0;
  try {
    return await attempted(key, change, options, unknown, unsure);
  } catch (error) {
    if (!unsure() || error instanceof Misuse || (error instanceof DataError && error.kind === "network")) throw error;
    throw failed("network", "No answer from the storage.", error);
  }
}

async function attempted<T>(
  key: string, change: Change<T>, options: Options<T>, unknown: Unknown<T>[], unsure: () => boolean,
): Promise<Updated<T>> {
  const call = nameOfCall();
  let lastLost = false;
  let lastSlowedDown = false;
  let missingOnce = false;
  let slowOnce = false;
  const passing = options.passing === true && !cache.has(key);
  // The leaves of an attempt that does not write its root go, but for the keys an attempt of
  // unknown outcome wrote too: those stay for as long as nobody knows.
  const drop = (leaves: Leaves) => dropLeaves(but(leaves, unknown.flatMap((u) => u.leaves)));
  const gone = () => options.signal?.aborted === true;
  tries: for (let attempt = 1; attempt <= 6; attempt++) {
    // The line of leaves, once the first leaf of the attempt has asked for it.
    const taken: { line: Promise<() => void> | null } = { line: null };
    try {
      // 1. From the cache at the first attempt only, and only if there is one. A read is as old as
      // its sending: its answer may have waited.
      let current: Kept | null;
      let fromCache = false;
      let readAt = 0;
      const known = attempt === 1 ? cache.get(key) : undefined;
      if (known) {
        current = known;
        fromCache = true;
      } else {
        readAt = now();
        // After an attempt nobody heard back from, a read that fails says nothing of that write:
        // `attempts` tells it as `network`.
        current = await rawRead(key, gone, false, passing);
      }

      // 2. An attempt of this call whose outcome is unknown, found in the list of writes: it was
      // done, and is finished with its own leaves.
      if (unknown.length) {
        const ops = opsOf(current?.value);
        const done = unknown.find((u) => ops.includes(u.op));
        if (done) {
          await checkLeaves(done.leaves);
          await dropLeaves(but(unknown.filter((u) => u !== done).flatMap((u) => u.leaves), done.leaves));
          return { before: done.before, after: done.after, changed: true };
        }
        if (older(unknown[0].at, TEN_SECONDS)) throw failed("network", "No answer from the storage.");
        // Created, then perhaps deleted elsewhere: it is not brought back.
        if (!current && unknown.some((u) => u.creating)) throw failed("network", "No answer from the storage.");
        // Sixteen writes came since: the list no longer tells whether it was done, and the change is
        // not run a second time on what may be its own effect.
        if (unknown.some((u) => hidden(ops, u.last))) throw failed("network", "No answer from the storage.");
      }

      const fresh: Leaves = [];
      let firstLeafAt: number | null = null;
      let open = true;
      const flying = new Set<Promise<void>>();
      const leaf: Leaf = (leafKey, value) => {
        // Kept for later, it would take the line and never give it back.
        if (!open) return Promise.reject(new Misuse(`A leaf of ${key} was called after its change ended.`));
        const going = (async () => {
          // Refused before anything is sent: a key that is not a leaf's (its own root's, or any
          // other root's, which it would write over without a condition and then delete with the
          // attempt), what could not be read again, what the host would refuse for its size.
          if (!isLeaf(leafKey) || !wellFormed(leafKey, value)) {
            throw new Misuse(`${leafKey} cannot be written as a leaf of ${key}.`);
          }
          if (sizeOf(value) > MAX_VALUE) throw failed("value_too_large", "Too large to be kept.");
          taken.line ??= takeLine();
          await taken.line;
          if (firstLeafAt === null) firstLeafAt = now();
          fresh.push([leafKey, value]);
          await setLeaf(leafKey, value);
        })();
        flying.add(going);
        const landed = () => void flying.delete(going);
        going.then(landed, landed);
        return going;
      };
      // Leaves still on their way when the change ends are waited for. A change that threw keeps
      // its own error: a leaf refused takes the others of its batch with it, still on their way. A
      // change that gave back a value without waiting for a leaf is a fault of the code. Either
      // way the leaves go, at step 3 or 4.
      const run = async (value: T | null): Promise<T | undefined> => {
        let outcome: { given: T | undefined } | { thrown: unknown };
        try {
          outcome = { given: await change(value, leaf) };
        } catch (error) {
          outcome = { thrown: error };
        }
        open = false;
        const loose = flying.size > 0;
        if (loose) await Promise.allSettled([...flying]);
        if ("thrown" in outcome) throw outcome.thrown;
        if (loose) throw new Misuse(`A leaf of ${key} was not awaited by its change.`);
        return outcome.given;
      };

      // 3. Absent, and not to be created: the change says what is missing, and nothing is written.
      if (!current && !options.create) {
        try {
          await run(null);
        } finally {
          await drop(fresh);
        }
        if (unsure()) throw failed("network", "No answer from the storage.");
        return { before: null, after: null, changed: false };
      }

      // 4. The change throws: its leaves go. A refusal decided on the cache may be the cache's
      // fault, so it is decided again on a fresh read, once; `Missing` too, once, on a fresh read.
      const before = (current ? strip(current.value) : null) as T | null;
      let next: T | undefined;
      try {
        next = await run(before);
      } catch (error) {
        await drop(fresh);
        if (error instanceof Misuse) throw error;
        if (fromCache) {
          cache.delete(key);
          continue;
        }
        if (error instanceof Missing && !missingOnce) {
          missingOnce = true;
          cache.delete(key);
          // This attempt lost no race, and was not asked to slow down.
          lastLost = false;
          lastSlowedDown = false;
          continue;
        }
        throw error;
      }

      // 5 and 6. Nothing to change, which is only decided on a fresh read; or a value that cannot
      // be written, and its leaves go.
      let ready: Ready | null;
      try {
        ready = weighed(key, current, before, next, `${call}.${attempt}`, options);
      } catch (error) {
        await drop(fresh);
        throw error;
      }
      if (!ready) {
        await drop(fresh);
        if (fromCache) {
          cache.delete(key);
          continue;
        }
        // An earlier attempt may still land: « nothing changed » would be false.
        if (unsure()) throw failed("network", "No answer from the storage.");
        return { before, after: before, changed: false };
      }
      const { op, kept, metadata } = ready;
      const after = next as T;

      // The ages of steps 7 and 8 are checked once the root holds its place among the forty, with
      // nothing awaited between them and the write but a second read made on that same place: a
      // root that waited its turn after its checks could leave minutes after the read that saw its
      // key absent, or name leaves the sweep took.
      const s = await storage();
      const giveBack = await place("other");
      // Whatever was awaited since, a stop is heard here.
      if (gone()) {
        giveBack();
        await drop(fresh);
        throw options.signal!.reason;
      }

      // 8, first half. A creation whose read is over five seconds old (the leaves took that time,
      // or its answer, or its turn) reads the key again, so that its unconditional write never
      // leaves long after a read that saw the key absent. The read goes on the place the root
      // holds, and the write follows it there: given back and taken again, the place would send
      // the root to the back of the line after each read, and a page whose places turn over more
      // slowly than five seconds would never create anything. A read that is itself over five
      // seconds old by its answer is made again: six reads at most. The place is held while the
      // read waits for its answer, as the root's would be while it is written: the forty never
      // wait on each other.
      for (let reads = 0; !current && older(readAt, FIVE_SECONDS); reads++) {
        if (reads === 6) {
          giveBack();
          await drop(fresh);
          throw new TooSlow();
        }
        readAt = now();
        let again: Kept | null;
        try {
          again = await rawRead(key, undefined, true, passing);
        } catch (error) {
          giveBack();
          // The root did not go: nothing names these leaves.
          await drop(fresh);
          throw mapped(error);
        }
        if (again) {
          giveBack();
          // Created by another window while the leaves went out: a lost race.
          await drop(fresh);
          cache.delete(key);
          lastLost = true;
          lastSlowedDown = false;
          continue tries;
        }
      }

      // 7. Checked last, the place held: a root written after a long wait would name leaves the
      // sweep may have taken.
      if (firstLeafAt !== null && older(firstLeafAt, TWENTY_MINUTES)) {
        giveBack();
        await drop(fresh);
        if (slowOnce) throw failed("network", "The link is too slow to send this.");
        slowOnce = true;
        // This attempt lost no race, and was not asked to slow down.
        lastLost = false;
        lastSlowedDown = false;
        continue;
      }

      // 8, second half.
      try {
        if (!current) {
          await onTheLine(s, (s) => s.set({ key, value: kept, metadata })).finally(giveBack);
          // The root is written. A read back that fails does not unsay it: the call ends as done.
          let back: Kept | null | undefined;
          try {
            back = await rawRead(key, gone, false, passing);
          } catch (error) {
            // But for a root another window wrote in a shape nobody reads.
            if (error instanceof DataError && error.kind === "schema") throw error;
          }
          if (back === null) {
            // Written, then deleted elsewhere: not brought back.
            return { before: null, after, changed: true };
          }
          if (back && !opsOf(back.value).includes(op)) {
            // A full list without this write does not say another window made the key: sixteen
            // writes may have followed it, and its root still names these leaves. Nobody knows.
            if (hidden(opsOf(back.value), undefined)) throw failed("network", "No answer from the storage.");
            // Another window created it at the same time: started again on what it wrote.
            await drop(fresh);
            lastLost = true;
            lastSlowedDown = false;
            continue;
          }
        } else {
          const written = await onTheLine(s, (s) => s.set({ key, value: kept, metadata, if_match: current.etag })).finally(giveBack);
          // An answer without an etag is nothing the next write could be conditional on.
          if (typeof written?.etag !== "string" || written.etag === "") cache.delete(key);
          else if (!passing) cache.set(key, { value: kept, etag: written.etag });
        }
      } catch (error) {
        // 10.
        if (error instanceof DataError) throw error;
        const code = codeOf(error);
        if (code === "precondition_failed") {
          await drop(fresh);
          cache.delete(key);
          lastLost = true;
          lastSlowedDown = false;
          continue;
        }
        if (code === "rate_limited") {
          await drop(fresh);
          cache.delete(key);
          lastLost = false;
          lastSlowedDown = true;
          await pause(200 * attempt);
          continue;
        }
        if (code !== null) {
          await drop(fresh);
          throw mapped(error);
        }
        // Nobody knows whether it was written: its leaves stay, and the next read tells. Whatever
        // the attempts that follow lose or are refused, the call now ends as done or `network`.
        cache.delete(key);
        unknown.push({ op, at: now(), leaves: fresh, before, after, creating: !current, last: opsOf(current?.value).at(-1) });
        await pause(200 * attempt);
        continue;
      }

      // 9. The leaves of the attempts that did not land go, but for the keys this one wrote too.
      await checkLeaves(fresh);
      await dropLeaves(but(unknown.flatMap((u) => u.leaves), fresh));
      return { before, after, changed: true };
    } finally {
      // The attempt gives the line back.
      if (taken.line) (await taken.line)();
    }
  }
  // 11. An attempt nobody heard back from may have landed since: nobody knows.
  if (unknown.length) throw failed("network", "No answer from the storage.");
  if (lastLost) throw failed("conflict", "Changed elsewhere at the same time.");
  if (lastSlowedDown) throw slowDown();
  throw failed("network", "No answer from the storage.");
}

/** Changes a root by one conditional write. `change` gets a frozen value and gives back a copy, or
 *  `undefined` to change nothing; it only reads, writes its leaves through `leaf` (awaiting them)
 *  and gives back a value: what writes another root or deletes a key comes after, from the caller.
 *  Without `create`, a key that is not there is never written. */
export async function update<T>(key: string, change: Change<T>, options: Options<T> = {}): Promise<Updated<T>> {
  await opened();
  return updateBeforeOpening(key, change, options);
}

/** False if the key was not there, or if `ifMatch` no longer matches. `turn`: as for an update. */
export async function remove(key: string, options: { ifMatch?: string; turn?: number } = {}): Promise<boolean> {
  await opened();
  return inTurn(key, async () => {
    let unanswered = false;
    for (let attempt = 1; attempt <= 6; attempt++) {
      try {
        await sent((s) => s.delete(options.ifMatch === undefined ? { key } : { key, if_match: options.ifMatch }));
        cache.delete(key);
        lastKnown.delete(key);
        return true;
      } catch (error) {
        const code = codeOf(error);
        if (code === "not_found") {
          cache.delete(key);
          // Gone after an attempt nobody heard back from: that attempt deleted it.
          if (unanswered) lastKnown.delete(key);
          else learn(key, null, lastKnown.get(key));
          return unanswered;
        }
        if (code === "precondition_failed") return false;
        if (code === null || code === "rate_limited") {
          unanswered = true;
          cache.delete(key);
          if (attempt < 6) await pause(200 * attempt);
          continue;
        }
        throw mapped(error);
      }
    }
    throw failed("network", "No answer from the storage.");
  }, options.turn);
}

const pending = new Set<Promise<void>>();

/** Starts a task without waiting for it; its errors are swallowed. */
export function later(task: () => Promise<unknown>): void {
  const running = (async () => {
    try {
      await task();
    } catch {
      // Whatever it left is the sweep's to take.
    }
  })();
  pending.add(running);
  void running.finally(() => pending.delete(running));
}

/** Settled once everything started by `later` is over, including what those started. */
export async function idle(): Promise<void> {
  while (pending.size) await Promise.all([...pending]);
}
