/** A storm on the lines of Spending alone: three pages that put calls down and end them at once on one
 *  storage, drawn from a seed, with no screen and no model. Pages freeze and come back, or close between
 *  a beginning and its end; another takes their calls over; answers are lost after the write landed, or
 *  the write lands up to a minute after it was given up; a page is cut from the storage for a while; one
 *  call hangs until nobody waits for it; and somebody clears, at times a storage too full to note it,
 *  forgets a name or saves a new card in the middle. What must hold is checked as each write lands, then once everything has settled, by a page
 *  that opens hours later. The same seed always plays the same storm.
 *
 *  I1: no call is lost. Each one begun is under a key, and each one ended is ended there, but for what a
 *      clear took and what a closed page never got to write.
 *  I2: no call is counted twice, but when two pages ended it, each looked for its line before the other's
 *      had landed, and one of the two wrote within seconds of its look: the one mix that is let through.
 *  I3: the metadata of each key is what its lines add up to.
 *  I4: a key is only ever created by the page that drew it.
 *  I5: a name forgotten and a card claimed stay so where they were, unless the creation of their key, given
 *      up, lands over them: the storage has no condition to refuse it by.
 *  I6: no end stays in the memory of its page alone, though a call of hers hangs, unless it is the one that
 *      writes this very end, which may land, or she takes the call over, and its beginning is kept.
 *  I7: a call a clear took does not come back by a page that had ended it, nor by one that takes it over
 *      knowing of the clear.
 *  I8: an end asked for only if nobody has ended the call takes the place of no other.
 *  I9: an end asked for only where the call began adds no line.
 *  I10: an end that knows no price leaves the line the one it had, which makes its cost. */
import { AsyncLocalStorage } from "node:async_hooks";
import { vi } from "vitest";
import { moneyOf, pricingOf } from "../callRules";
import { linesIn, totalFromMeta } from "../metaRules";
import { dayOf } from "../spendingRules";
import type { DayMeta, DayRoot, Line } from "../spendLines";
import { sumsOf } from "../spendStore";
import { isBlind, type Landing, type Look as Listed } from "./doubles";
import { begun, instant, kept, openPage, over, type Page } from "./spendPage";
import { FakeStore, type Fault } from "./store";
import { prng } from "./storm";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
/** Ten minutes before midnight where the devices are. */
const START = Date.UTC(2026, 10, 10, 22, 50);
const ZONE = "Europe/Paris";
/** How long a page stays silent before another takes its call over. */
const SILENT = MINUTE;
/** By when a call that ended is under a key, if its page was awake and the storage answered it. */
const KEPT_BY = 3 * MINUTE;

/** A page of the storm. `frozen`: nothing it sent leaves until it thaws; `cut`: until when every answer
 *  of the storage is lost for it; `held`: until when it was frozen, asleep or cut; `faults`: how many of
 *  its calls failed. */
type Actor = Page & {
  name: string; skew: number; dead: boolean; frozen: boolean; asleepSince: number | null; cut: number; held: number; faults: number;
  doing: Set<Promise<unknown>>;
};

type Called = {
  id: string; line: Line; by: Actor; begun: number;
  /** Another page can read its answer again: a reply; nothing else can be taken over. */
  turn: boolean;
  /** The pages that ended it, in the order they were asked to; when the last that took it over was, if
   *  any; and when each said that it began. */
  ends: Actor[];
  overAt: number;
  said: Began[];
  /** The pages that asked to end it only where it began: found nowhere, it is left so. */
  ifBegun: Actor[];
};

/** What an end of the storm says of itself on the line it writes: which page asked for it, how, and whether she
 *  could read the prices. */
type Mark = { by: string; first: boolean; begun: boolean; priced: boolean };
const UNPRICED = { model_name: null, price_in: null, price_out: null, price_source: null, cost: null, cost_source: "none" } as const;
/** What a line's own price makes of its counts. */
const madeOf = (line: Line) => moneyOf({ ...line, cached: null, cache_write: null, reasoning: null, source: line.tokens_source }, pricingOf(line));
const markOf = (line: Line | undefined) => line?.usage_raw as Mark | null | undefined;

/** When a page says that a call began, and on which day. */
type Began = Pick<Line, "started_at" | "day">;
/** What is noted of the clears: when the last of everything was, and the last of the days before one. */
type Cleared = { all?: string; part?: { at: string; before: string } };
const covers = ({ all, part }: Cleared, { started_at, day }: Began) =>
  (all !== undefined && started_at < all) || (part !== undefined && day < part.before && started_at < part.at);

/** A listing an operation of a page was given, or what it read of the clears. */
type Look = Listed & { noted?: Cleared };
/** One operation of a page, for what it looks at and the calls it ends. `clears`: what vanishes by a write of
 *  it was cleared. */
type Doing = { looks: Look[]; ends: Set<string>; clears: boolean; full?: boolean };
/** A call as it left its page, with what its operation had looked at by then: one that hangs lands long
 *  after its page has looked again. */
type Sent = { call: string; key: string; args: Record<string, unknown>; doing: Doing | undefined; looks: Look[]; fault?: Fault };
/** What a storm came to: what it broke, and how much of what it is for it played. `full`: clears that found no
 *  room to be noted; `late`: writes that landed after they were given up; `hung`: those that did once their
 *  page had waited twenty minutes. */
export type Told = { violations: string[]; calls: number; takeovers: number; doubles: number; cleared: number; full: number; keys: number; late: number; hung: number };

/** The operation a call of the storage is made by. One for every storm: each of these slows down every
 *  promise made after it. */
const doing = new AsyncLocalStorage<Doing>();

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const same = (a: unknown, b: unknown): boolean => JSON.stringify(inOrder(a)) === JSON.stringify(inOrder(b));
function inOrder(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(inOrder);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, inner]) => [key, inOrder(inner)]));
}

/** Plays one seed. The clock, the timers and the ids drawn are the storm's until the test puts them back. */
export async function spendStorm(seed: number, trace: (said: string) => void = () => {}): Promise<Told> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: START });
  // A timer of a page runs within the operation that set it, as the runtime carries it: the fake clock calls it from the
  // storm, which belongs to none. Set once the timers are faked, and gone with them.
  const fake = globalThis.setTimeout;
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const its = doing.getStore();
    return fake(() => (its ? doing.run(its, () => callback(...args)) : callback(...args)), ms);
  }) as typeof setTimeout;
  const rng = prng(seed);
  const ids = prng(seed ^ 0x5bd1e995);
  // Drawn apart: a storage found full changes nothing of the storm before it.
  const fulls = prng(seed ^ 0x2545f491);
  vi.spyOn(crypto, "getRandomValues").mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
    const bytes = array as unknown as Uint8Array;
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(ids() * 256);
    return array;
  });
  const between = (least: number, most: number) => least + Math.floor(rng() * (most - least));
  const chance = (p: number) => rng() < p;
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rng() * list.length)];

  const store = new FakeStore();
  // In some storms a key is full after two or three lines, as one is after some seventy.
  const full = chance(0.3) ? 10_240 : undefined;
  const told: Told = { violations: [], calls: 0, takeovers: 0, doubles: 0, cleared: 0, full: 0, keys: 0, late: 0, hung: 0 };
  const wrong = (what: string) => {
    trace(`!! ${what}`);
    told.violations.push(what);
  };

  // What is seen of the storage as each call lands.
  let seq = 0;
  const mirror = new Map<string, DayRoot>();
  const creators = new Map<string, string>();
  const ended = new Map<string, Landing[]>();
  /** When each call was first seen under a key. */
  const firstLanded = new Map<string, number>();
  /** The calls any key ever named taken. */
  const everTaken = new Set<string>();
  /** The calls a clear took, and have not been written again since; and each line it took, or that a late
   *  creation of its key wrote over, with that key. */
  const cleared = new Set<string>();
  const gone = new Set<string>();
  /** The calls each page was told it ended, and those whose end it sent with no answer. */
  const answered = new Set<string>();
  const unanswered = new Set<string>();
  /** What was noted of the clears, each time it was. */
  const noted: Cleared[] = [];
  const sent = new Map<Actor, Sent[]>();
  /** The operation whose call is landing. */
  let current: Sent | undefined;

  function landed(page: Actor, call: string, key: string, by: Sent | undefined): void {
    seq++;
    const clears = key === "meta/spending" ? (store.peek(key) as Cleared | undefined) ?? {} : undefined;
    if (call === "list" || (call === "get" && clears)) by?.doing?.looks.push({ prefix: key, seq, at: Date.now(), noted: clears });
    if (call === "set" && clears) noted.push(clears);
    if (!key.startsWith("spend/") || (call !== "set" && call !== "delete")) return;
    const before = mirror.get(key);
    const root = store.peek(key) as DayRoot | undefined;
    trace(`   ${page.name} ${call} ${key.slice(6)} ${root ? Object.values(root.lines).map((line) => `${line.id.slice(0, 4)}:${line.outcome.slice(0, 4)}`).join(" ") : "gone"}${root?.taken.length ? ` taken ${root.taken.map((id) => id.slice(0, 4)).join(" ")}` : ""}`);
    if (root) mirror.set(key, root);
    else mirror.delete(key);
    for (const id of Object.keys(before?.lines ?? {})) {
      if (root?.lines[id]) continue;
      if (by?.doing?.clears) {
        // A copy of a call that ended elsewhere goes with it; any other call under way stays, unless
        // nothing but its device's clock, which may be hours off, says when it began.
        const { outcome, server_at } = before!.lines[id];
        if (outcome === "running" && server_at !== null && !everTaken.has(id)) wrong(`I1 ${id.slice(0, 4)}, under way, went from ${key} by a clear of ${page.name}`);
        cleared.add(id);
        gone.add(`${key} ${id}`);
      } else if (goesWithAClear(page, id)) {
        // Its end, owed, goes with a clear noted since that covers it, as it would have had it landed before it.
        cleared.add(id);
        gone.add(`${key} ${id}`);
      } else wrong(`I1 ${id.slice(0, 4)} went from ${key} by a write of ${page.name}`);
    }
    if (!root) return;
    for (const id of root.taken) everTaken.add(id);
    for (const [id, line] of Object.entries(root.lines)) {
      if (!firstLanded.has(id)) firstLanded.set(id, Date.now());
      const who = `${page.name} ${id}`;
      const [was, mark] = [before?.lines[id], markOf(line)];
      // A creation given up that lands late has no condition to be refused by.
      if (was && was.outcome !== "running" && mark?.first && !same(markOf(was), mark) && by?.args.if_match !== undefined) {
        wrong(`I8 an estimate of ${page.name} takes the place of the end of ${id.slice(0, 4)} under ${key}`);
      }
      if (was?.price_source === "read" && mark && !mark.priced && by?.args.if_match !== undefined) {
        const cost = line.outcome === "refused" ? 0 : madeOf(line);
        if (line.price_in !== was.price_in || line.model_name !== was.model_name || line.cost !== cost) wrong(`I10 ${id.slice(0, 4)} loses its price under ${key} by ${page.name}`);
      }
      if (!was && mark?.begun) wrong(`I9 ${page.name} adds ${id.slice(0, 4)} under ${key}, which it found nowhere`);
      if (line.outcome !== "running" && (!before?.lines[id] || before.lines[id].outcome === "running")) {
        ended.set(id, [...(ended.get(id) ?? []), { key, page, seq, at: Date.now(), looks: by?.looks ?? [], alone: () => by?.doing?.ends.size === 1 }]);
        if (cleared.delete(id) && !before?.lines[id] && !unanswered.has(who)) {
          const told = by?.looks.filter(({ prefix }) => prefix === "meta/spending").at(-1);
          const hers = called.find((call) => call.id === id)?.by === page;
          if (answered.has(who) || (!hers && (!told || covers(told.noted!, line)))) wrong(`I7 ${id.slice(0, 4)}, cleared, comes back under ${key} by ${page.name}`);
        }
      }
      if (by && !by.fault && line.outcome !== "running" && before?.lines[id]?.outcome !== line.outcome) answered.add(who);
    }
    const [item] = (store.apply("list", { prefix: key }) as { items: { metadata: DayMeta }[] }).items;
    if (!same(item.metadata, JSON.parse(JSON.stringify(sumsOf(root))))) wrong(`I3 the sums of ${key} are not those of its lines`);
  }

  let born = 0;
  async function newPage(): Promise<Actor> {
    const skew = pick([0, 0, 0, 2 * HOUR, -2 * HOUR, 90 * SECOND]);
    const page = Object.assign(await openPage(store, { skew, full }), {
      name: `p${++born}`, skew, dead: false, frozen: false, asleepSince: null, cut: 0, held: 0, faults: 0, doing: new Set(),
    }) as Actor;
    sent.set(page, []);
    // Which operation each call belongs to, known as it leaves and kept until it lands; and what a write
    // is conditional on, which the storage alone is told.
    const { storage } = page.host;
    for (const call of ["get", "set", "delete", "list"] as const) {
      const through = storage[call] as (a: object) => Promise<unknown>;
      (storage as unknown as Record<string, unknown>)[call] = (a: { key?: string; prefix?: string; if_match?: string; value?: unknown }) => {
        const key = a.key ?? a.prefix ?? "";
        const by = doing.getStore();
        if (by && call === "set" && key.startsWith("spend/")) for (const id of endsIn(key, a)) by.ends.add(id);
        sent.get(page)!.push({ call, key, args: a, doing: by, looks: [...(by?.looks ?? [])] });
        if (call === "set" && key.startsWith("spend/") && a.if_match === undefined) {
          if (!creators.has(key)) creators.set(key, page.name);
          else if (creators.get(key) !== page.name) wrong(`I4 ${page.name} creates ${key}, which ${creators.get(key)} drew`);
        }
        return through(a);
      };
    }
    page.host.afterCall = (call, key) => landed(page, call, key, current);
    return page;
  }

  /** Runs one operation of a page, and knows it is under way until it is over, with what it left behind
   *  it to do. */
  function run(page: Actor, work: () => Promise<unknown>, clears = false): void {
    const going = doing.run({ looks: [], ends: new Set(), clears }, async () => {
      await work();
      await page.kv.idle();
    });
    page.doing.add(going);
    void going.finally(() => page.doing.delete(going));
  }

  // The store opened once before the storm, by a page of its own.
  const first = await openPage(store);
  await first.kv.read("meta/schema");
  store.hold = true;
  const slots: Actor[] = [];
  while (slots.length < 3) slots.push(await newPage());
  const everyone = [...slots];

  type Event = { at: number; what: string; run: () => void | Promise<void> };
  const events: Event[] = [];
  const later = (ms: number, what: string, work: () => void | Promise<void>) => events.push({ at: Date.now() + ms, what, run: work });

  /** How each end is asked for is drawn apart, so that the storms are otherwise the same. */
  const asks = prng(seed ^ 0x2545f491);

  const called: Called[] = [];
  /** The ends each page asked for, by page and call, and how many clears were noted by then. */
  const endsAsked = new Map<string, { line: Line; at: number }[]>();
  /** Whether a page may take away the line of a call: she asked to end it, and a clear noted after that covers its
   *  day, as it would have taken it had the end landed before it. */
  const goesWithAClear = (page: Actor, id: string) => endsAsked.get(`${page.name} ${id}`)
    ?.some(({ line, at }) => noted.slice(at).some(({ all, part }) => all !== undefined || (part !== undefined && line.day < part.before))) ?? false;
  const forgotten: { id: string; key: string }[] = [];
  const claimed: { id: string; key: string; card: string }[] = [];
  const hex = () => Array.from({ length: 32 }, () => Math.floor(ids() * 16).toString(16)).join("");

  /** The time and the day a page believes it is. */
  const herTime = (page: Actor, at = Date.now()) => {
    const started_at = instant(at + page.skew);
    return { started_at, day: dayOf(started_at, ZONE) };
  };

  function endOf(call: Called, page: Actor): void {
    if (page.dead) return;
    // A page asleep does nothing: what it had to do waits for it to wake.
    if (page.asleepSince !== null) return void later(SECOND, "the end waits", () => endOf(call, page));
    call.ends.push(page);
    trace(`${page.name} ends ${call.id.slice(0, 4)}`);
    const outcome = pick(["whole", "whole", "whole", "stopped", "failed", "refused"] as const);
    // Another page builds the line again from what it knows of the call, and of the things of today.
    const line = page === call.by ? call.line : { ...call.line, ...herTime(page, call.begun + between(-2, 2) * SECOND), conversation_title: "Rebuilt", card_name: "Rebuilt", attempt: 0 };
    call.said.push(line);
    if (page !== call.by) call.overAt = Date.now();
    const elsewhere = page !== call.by;
    const [first, ifBegun] = [asks() < 0.4, elsewhere && asks() < 0.2];
    const priced = asks() > 0.25;
    const usage_raw = { by: page.name, first, begun: ifBegun, priced } satisfies Mark;
    const cost = outcome === "refused" ? { cost: 0, cost_source: "none" as const } : priced ? { cost: between(1, 900) * 0.0295 } : {};
    const last = over(line, { usage_raw, outcome, ...(priced ? {} : UNPRICED), ...cost });
    if (ifBegun) call.ifBegun.push(page);
    endsAsked.set(`${page.name} ${call.id}`, [...(endsAsked.get(`${page.name} ${call.id}`) ?? []), { line: last, at: noted.length }]);
    run(page, () => page.spend.end(last, { over: elsewhere, first, begun: ifBegun }));
    const [at, faults] = [Date.now(), page.faults];
    later(KEPT_BY, "kept by then", () => {
      if (page.dead || ifBegun || page.held > at || page.faults - faults > 2 || cleared.has(call.id) || (elsewhere ? firstLanded : ended).has(call.id) || hung?.ends.has(call.id) || call.said.some(clearedSince)) return;
      wrong(`I6 ${call.id.slice(0, 4)}, which ${page.name} asked to end, is so in her memory alone`);
    });
    if (chance(0.1)) later(between(0, 3 * SECOND), "thrown away", () => {
      if (!page.dead) run(page, () => page.spend.end({ ...last, outcome: "discarded", usage_raw: { ...usage_raw, first: false } }, { over: elsewhere, begun: ifBegun }));
    });
  }

  /** Whether a clear since covers it: a page that takes over a call it finds nowhere then leaves it so. */
  const clearedSince = (began: Began) => noted.some((clears) => covers(clears, began));

  function takeOver(call: Called, gone: Actor): void {
    const page = pick(everyone.filter((each) => each !== gone && !each.dead && each.asleepSince === null));
    if (!page || !call.turn) return;
    told.takeovers++;
    endOf(call, page);
  }

  /** A page goes silent: what it sent is held with it, or lands with its answers waiting. */
  function freeze(page: Actor, ms: number): void {
    if (page.dead || page.asleepSince !== null) return;
    page.asleepSince = Date.now();
    page.held = Math.max(page.held, Date.now() + ms);
    page.frozen = chance(0.6);
    if (!page.frozen) page.host.sleep();
    trace(`${page.name} ${page.frozen ? "freezes" : "sleeps"} for ${Math.round(ms / SECOND)} s`);
    later(ms, "thaw", () => {
      trace(`${page.name} is back`);
      page.asleepSince = null;
      page.frozen = false;
      page.host.wake();
    });
    if (ms <= SILENT) return;
    for (const call of called.filter(({ by, ends }) => by === page && !ends.length)) {
      // Now and then at the very moment its own page comes back.
      const at = chance(0.5) ? ms + between(0, 1_500) : between(SILENT, ms);
      later(at, "taken over", () => takeOver(call, page));
    }
  }

  async function close(page: Actor): Promise<void> {
    if (page.dead) return;
    trace(`${page.name} closes`);
    page.dead = true;
    page.host.wake();
    page.host.halt();
    const next = await newPage();
    everyone.push(next);
    slots[slots.indexOf(page)] = next;
    for (const call of called.filter(({ by, ends }) => by === page && !(ends.length > 1))) {
      if (chance(0.85)) later(between(SECOND, 70 * SECOND), "taken over", () => takeOver(call, page));
    }
  }

  function start(): void {
    const page = pick(slots);
    if (page.asleepSince !== null) return void later(2 * SECOND, "a call", start);
    const n = between(0, 3);
    const purpose = pick(["reply", "reply", "reply", "pen", "memory", "card"] as const);
    const draft = purpose === "card" ? { conversation_id: null, conversation_title: null, card_id: null, card_name: null, card_kind: null, job_id: `job-${n}` } : {};
    const line = begun(hex(), {
      ...herTime(page), purpose, attempt: chance(0.1) ? 1 : 0, conversation_id: `convo-${n}`, conversation_title: `Story ${n}`, card_id: `card-${n % 2}`,
      card_name: `Card ${n % 2}`, tokens_in: between(1, 6_000), price_in: 0.0295, price_out: 0.4375, ...draft,
    });
    const call: Called = { id: line.id, line, by: page, begun: Date.now(), turn: purpose === "reply", ends: [], overAt: Infinity, said: [], ifBegun: [] };
    called.push(call);
    trace(`${page.name} begins ${call.id.slice(0, 4)}, ${purpose}`);
    // Down at once, or once the price of its model was read: its end may come first.
    const reads = chance(0.7) ? 0 : between(50, 3 * SECOND);
    if (reads) later(reads, "its beginning", () => (page.dead ? undefined : run(page, () => page.spend.begin(line))));
    else run(page, () => page.spend.begin(line));
    const lasts = pick([between(200, 2_000), between(3_000, 40_000), between(3_000, 40_000), between(60_000, 200_000)]);
    later(lasts, "its end", () => endOf(call, page));
    // Another page clears as this one writes; and what a page does as it writes is where it matters that
    // it stops.
    if (chance(0.06)) later(between(0, 1_500), "a clear", clear);
    if (chance(0.12)) later(between(0, 400), "a freeze", () => freeze(page, pick([between(2, 50), between(65, 200), between(65, 200)]) * SECOND));
    if (chance(0.08)) later(between(0, lasts + 600), "a close", () => close(page));
    if (chance(0.05)) later(between(0, lasts), "cut off", () => {
      trace(`${page.name} is cut from the storage`);
      page.cut = Date.now() + between(30, 150) * SECOND;
      page.held = Math.max(page.held, page.cut);
    });
  }

  const anyone = () => pick(slots.filter((page) => page.asleepSince === null));
  function clear(): void {
    const page = anyone();
    if (!page) return;
    const before = chance(0.4) ? null : pick(["2026-11-10", "2026-11-11"]);
    trace(`${page.name} clears ${before ?? "everything"}`);
    // A call that begins between what a clear lists and what it deletes.
    if (chance(0.6)) later(between(50, 900), "a call", start);
    run(page, () => page.spend.clear(before).catch(() => 0), true);
  }
  function rename(): void {
    const page = anyone();
    if (!page) return;
    const all = [...mirror].flatMap(([key, { lines }]) => Object.values(lines).map((line) => ({ key, line })));
    const n = between(0, 3);
    if (chance(0.5)) {
      trace(`${page.name} forgets convo-${n}`);
      const there = all.filter(({ line }) => line.conversation_id === `convo-${n}`);
      run(page, () => page.spend.forget("conversation", `convo-${n}`, { conversations: new Map() })
        .then(() => forgotten.push(...there.map(({ key, line }) => ({ id: line.id, key }))), () => {}));
    } else {
      trace(`${page.name} claims job-${n}`);
      const there = all.filter(({ line }) => line.job_id === `job-${n}` && line.card_id === null);
      const card = `new-${called.length}`;
      run(page, () => page.spend.claim([`job-${n}`], card, "New", "character")
        .then(() => claimed.push(...there.map(({ key, line }) => ({ id: line.id, key, card }))), () => {}));
    }
  }

  const calls = between(6, 16);
  for (let n = 0; n < calls; n++) later(between(0, 12 * MINUTE), "a call", start);
  for (let n = between(0, 3); n > 0; n--) later(between(MINUTE, 14 * MINUTE), "a clear", clear);
  for (let n = between(0, 4); n > 0; n--) later(between(MINUTE, 14 * MINUTE), "a name", rename);

  /** One call in some storms hangs past the twenty minutes its page waits for it, and lands after: what
   *  creates a key or changes one, or what tells the host's time. */
  let hangs = chance(0.4) ? pick(["creation", "creation", "change", "time"] as const) : null;
  const mayHang = (call: string, key: string) => (hangs === "time" ? key === "meta/clock" && call !== "get"
    : hangs !== null && call === "set" && key.startsWith("spend/") && mirror.has(key) === (hangs === "change"));
  let hung: { page: Actor; call: string; key: string; until: number; ends: Set<string> } | null = null;
  const isHung = (page: Actor, call: string, key: string) => hung?.page === page && hung.call === call && hung.key === key;
  /** The calls a write ends, or ends otherwise. */
  const endsIn = (key: string, { value }: { value?: unknown }) =>
    new Set(Object.entries((value as Partial<DayRoot> | undefined)?.lines ?? {})
      .flatMap(([id, { outcome }]) => (outcome === "running" || mirror.get(key)?.lines[id]?.outcome === outcome ? [] : [id])));
  let calm = false;

  type Waiting = { index: number; call: string; key: string; page: Actor };
  const waiting = (): Waiting[] => store.waiting.map(({ window, call, key }, index) => ({ index, call, key, page: everyone.find(({ host }) => host === window)! }));
  /** The calls that may land now. Of two alike, the first made. */
  const ready = () => waiting().filter(({ index, call, key, page }, _, all) => (page.dead || !page.frozen) && !isHung(page, call, key)
    && all.find((each) => each.page === page && each.call === call && each.key === key)!.index === index);

  /** A creation that came late wrote over what the key held: nothing said of its lines since holds. */
  function wroteOver(key: string, { if_match }: Record<string, unknown>): void {
    if (key.startsWith("spend/") && if_match === undefined) for (const id of Object.keys(mirror.get(key)?.lines ?? {})) gone.add(`${key} ${id}`);
  }

  function land({ index, page, call, key }: Waiting, fault?: Fault): Sent {
    const list = sent.get(page)!;
    const [left] = list.splice(list.findIndex((each) => each.call === call && each.key === key), 1);
    left.fault = fault;
    if (fault) {
      page.faults++;
      for (const id of endsIn(key, left.args)) unanswered.add(`${page.name} ${id}`);
    }
    current = left;
    // Its effect and what watches it run at once, within this.
    store.release(index, fault);
    current = undefined;
    // What nobody answered may still be on its way.
    if (!fault || fault.applied || call !== "set" || !key.startsWith("spend/") || !chance(0.5)) return left;
    later(between(100, MINUTE), "what was given up lands", () => {
      try {
        store.apply("set", left.args);
      } catch {
        return;
      }
      trace(`what ${page.name} had given up lands`);
      told.late++;
      const over = mirror.has(key);
      landed(page, call, key, left);
      if (over) wroteOver(key, left.args);
    });
    return left;
  }

  function release(next: Waiting): unknown {
    const { page, call, key } = next;
    const lost = { code: "transport" };
    if (page.dead) return land(next, chance(0.5) ? undefined : lost);
    if (calm) return land(next);
    if (Date.now() < page.cut) return land(next, { ...lost, applied: chance(0.2) });
    if (mayHang(call, key) && chance(0.4)) {
      hangs = null;
      trace(`${page.name}'s ${call} of ${key} hangs`);
      const { args } = sent.get(page)!.find((each) => each.call === call && each.key === key)!;
      hung = { page, call, key, until: Date.now() + between(21, 30) * MINUTE, ends: endsIn(key, args) };
      for (const id of hung.ends) unanswered.add(`${page.name} ${id}`);
      return;
    }
    if (call === "set" && key === "meta/spending" && sent.get(page)!.some((each) => each.key === key && each.doing?.clears) && fulls() < 0.4) {
      const { doing: by } = land(next, { code: "quota_exceeded" });
      if (by && !by.full) told.full++;
      if (by) by.full = true;
      return;
    }
    const x = rng();
    land(next, x < 0.04 ? { ...lost, applied: true } : x < 0.08 ? lost : undefined);
  }

  /** Lets the calls land, the timers run and what is drawn happen, until nothing is left to. */
  async function settle(): Promise<void> {
    for (let steps = 0; ; steps++) {
      if (steps > 60_000) {
        const left = [...events.map(({ what }) => what), ...waiting().map(({ page, call, key }) => `${page.name} ${call} ${key}`), `${vi.getTimerCount()} timers`];
        throw new Error(`The storm of seed ${seed} does not settle: ${left.slice(0, 10).join(", ")}`);
      }
      await tick();
      await tick();
      if (hung && Date.now() >= hung.until) {
        const late = waiting().find(({ page, call, key }) => isHung(page, call, key));
        hung = null;
        if (late) {
          trace("what hung lands");
          told.hung++;
          const over = mirror.has(late.key);
          const { args } = land(late);
          if (over) wroteOver(late.key, args);
          continue;
        }
      }
      const due = events.filter(({ at }) => at <= Date.now()).sort((a, b) => a.at - b.at)[0];
      if (due) {
        events.splice(events.indexOf(due), 1);
        await due.run();
        continue;
      }
      const list = ready();
      if (list.length) {
        release(pick(list));
        vi.advanceTimersByTime(between(5, 150));
        continue;
      }
      const next = Math.min(...events.map(({ at }) => at), hung ? hung.until : Infinity);
      // A closed page goes on waiting for answers that never come.
      if (next === Infinity && everyone.every((page) => page.dead || !page.doing.size)) return;
      // A page that waits between two tries, or the next thing to happen: whichever comes first.
      vi.advanceTimersByTime(vi.getTimerCount() > 0 ? Math.max(1, Math.min(next - Date.now(), SECOND)) : Math.max(1, next - Date.now()));
    }
  }

  await settle();
  // Then quiet: each page still there makes one more call, with which goes what it could not write.
  calm = true;
  for (const page of slots) {
    const line = begun(hex(), { ...herTime(page), conversation_id: "convo-last" });
    const call: Called = { id: line.id, line, by: page, begun: Date.now(), turn: false, ends: [page], overAt: Infinity, said: [], ifBegun: [] };
    called.push(call);
    run(page, () => page.spend.begin(line).then(() => page.spend.end(over(line))));
  }
  await settle();

  // What is there.
  store.hold = false;
  const keys = await kept(store);
  told.calls = called.length;
  told.keys = keys.length;
  told.cleared = cleared.size;
  const alive = (page: Actor) => !page.dead;
  // Not ended by its own page, or not for long enough, and taken over by some that found it nowhere, its
  // beginning still on its way, and knew of a clear since it began: they leave it to its beginning.
  const leftSo = (call: Called) => !(alive(call.by) && call.ends.includes(call.by)) && call.said.some(clearedSince)
    && call.overAt < (firstLanded.get(call.id) ?? Infinity);
  const at = (id: string) => keys.filter(({ root }) => root.lines[id]);
  const wanted = ({ ends, ifBegun }: Called) => ends.some((page) => alive(page) && !ifBegun.includes(page));
  for (const call of called) {
    const here = at(call.id).map(({ key, root }) => ({ key, line: root.lines[call.id] }));
    const short = call.id.slice(0, 4);
    if (!here.length) {
      if (cleared.has(call.id)) continue;
      if (leftSo(call)) continue;
      if (firstLanded.has(call.id) || wanted(call) || alive(call.by)) wrong(`I1 ${short} is nowhere`);
      continue;
    }
    const whole = here.filter(({ line }) => line.outcome !== "running");
    if (!whole.length && wanted(call) && !cleared.has(call.id) && !leftSo(call)) wrong(`I1 the end of ${short} is nowhere`);
    if (whole.length < 2) continue;
    // Counted twice.
    told.doubles++;
    const ends = whole.map(({ key }) => (ended.get(call.id) ?? []).filter((each) => each.key === key).at(-1)!);
    if (!isBlind(ends)) wrong(`I2 ${short} is ended under ${whole.map(({ key }) => key).join(" and ")}`);
  }
  for (const { id, key } of forgotten) {
    const line = keys.find((each) => each.key === key)?.root.lines[id];
    if (line && !gone.has(`${key} ${id}`) && line.conversation_title !== null) wrong(`I5 the title of ${id.slice(0, 4)} came back under ${key}`);
  }
  for (const { id, key, card } of claimed) {
    const line = keys.find((each) => each.key === key)?.root.lines[id];
    if (line && !gone.has(`${key} ${id}`) && line.card_id === null) wrong(`I5 ${id.slice(0, 4)} is no longer ${card}'s under ${key}`);
  }

  // What a page that opens hours later counts: each call once, the ones left running with the others.
  vi.setSystemTime(Date.now() + 5 * HOUR);
  const reader = await openPage(store);
  const listed = await reader.spend.listPeriod(null, "");
  const clocks = await reader.spend.clocks();
  // A copy left running whose call ended elsewhere is that call again, even once a clear took its end.
  const elsewhere = new Set(keys.flatMap(({ root }) => root.taken));
  const expected = called.reduce((all, { id }) => {
    const finished = at(id).filter(({ root }) => root.lines[id].outcome !== "running").length;
    return all + (finished || (at(id).length && !elsewhere.has(id) ? 1 : 0));
  }, 0);
  const counted = totalFromMeta(listed.map(({ meta }) => meta), { days: "all", today: "2026-12-31" }, clocks).calls;
  if (counted !== expected) wrong(`I2 a reader counts ${counted} calls by the sums, and ${expected} were made`);
  const read = linesIn(await reader.spend.readDays(listed), clocks).length;
  if (read !== expected) wrong(`I2 a reader counts ${read} calls by the lines, and ${expected} were made`);
  return told;
}
