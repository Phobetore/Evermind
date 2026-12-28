import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { SpendingDetail } from "@/types";
import type { Cut } from "../types";
import type { Script } from "./fake/model";
import { begun, instant, kept, over } from "./fake/spendPage";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import { openWindow } from "./fake/window";
import { linesIn, modelsServed } from "./metaRules";
import { csvOf, detailOf, periodOf, summaryOf, totalOf, type Things } from "./spendingRules";
import { IN_GROUP, type DayRoot, type Line } from "./spendLines";
import { sumsOf } from "./spendStore";

// What the interface is told of Spending: the sums of the lines this edition keeps, read with as little as
// the question takes; what a clear, a deletion and a new card change of them; and what the end of a turn says
// its conversation has cost.

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const TODAY = "2026-12-05";
const START = Date.UTC(2026, 11, 5, 10);
/** What the stand-in's list takes of a reply with these counts. */
const COUNTED = { prompt: 2_091, completion: 83 };
const PAID = 0.303354;

beforeEach(() => {
  vi.useFakeTimers({ now: START });
});
afterEach(() => vi.useRealTimers());

type Hook = (call: Call, key: string) => void | Promise<void>;

/** A window, its modules, and every call it made, with the key each named. */
async function windowOn(store: FakeStore, options: Parameters<typeof openWindow>[1] = {}) {
  const { host, data } = await openWindow(store, options);
  const [kv, story] = await Promise.all([import("./kv"), import("./story")]);
  const calls: { call: Call; key: string }[] = [];
  const w = { host, data, spending: data.spending!, kv, story, calls, before: null as Hook | null };
  host.beforeCall = async (call, key) => {
    calls.push({ call, key });
    await w.before?.(call, key);
  };
  return w;
}
type Win = Awaited<ReturnType<typeof windowOn>>;

/** Lets the clock run, a tenth of a second at a time, until `done` says so, or `most` has passed. */
async function until(done: () => boolean | Promise<boolean>, most = 10 * MINUTE): Promise<void> {
  for (let ms = 0; ms < most; ms += 100) {
    if (await done()) return;
    await vi.advanceTimersByTimeAsync(100);
  }
  throw new Error("It never came.");
}

/** What a call gives, the clock let run until it does; and how long that took. */
async function timed<T>(work: Promise<T>): Promise<{ got: T; ms: number }> {
  const from = Date.now();
  let out: { value: T } | { error: unknown } | null = null;
  work.then((value) => (out = { value }), (error: unknown) => (out = { error }));
  await until(() => out !== null);
  const got = out as unknown as { value: T } | { error: unknown };
  if ("error" in got) throw got.error;
  return { got: got.value, ms: Date.now() - from };
}
const settled = async <T>(work: Promise<T>): Promise<T> => (await timed(work)).got;
const refusal = (work: Promise<unknown>) => settled(work).then(() => null, (error: unknown) => error as { kind?: string; status?: number; message?: string });

/** Long enough for every line on its way to be written. */
const quiet = () => vi.advanceTimersByTimeAsync(15 * SECOND);

type Root = { turn: { partial: string; stream_id: string | null } | null };
const rootOf = (store: FakeStore, id: string) => store.peek(`t/${id}`) as Root;
const ended = (store: FakeStore, id: string) => () => rootOf(store, id).turn === null;

/** A card, a persona and a conversation with its greeting, made by window `a`. */
async function scene(store = new FakeStore(), options: Parameters<typeof openWindow>[1] = {}) {
  const a = await windowOn(store, options);
  const made = await settled(a.data.characters.create({ name: "Ana", description: "A baker.", greeting: "Welcome." } as never));
  await settled(a.data.personas.create({ name: "Alex", description: "" } as never));
  const { id } = await settled(a.data.conversations.create({ character_id: made.id, persona_id: null, model_id: null }));
  return { store, a, id, card: made.id };
}

const send = (w: Win, id: string, content = "Hello.") => w.data.turns.start({ conversation_id: id, mode: "send", content });
async function reply(store: FakeStore, w: Win, id: string, script: Script = { pieces: ["Bread."], usage: COUNTED }) {
  store.model.queue("run", script);
  await send(w, id);
  await until(ended(store, id));
}

/** Calls of other days, kept as the page that made them would have: at most 50 a key. */
async function seeded(store: FakeStore, lines: readonly Line[]): Promise<DayRoot[]> {
  const { storage } = new FakeHost(store);
  const roots: DayRoot[] = [];
  for (const day of [...new Set(lines.map((line) => line.day))].sort()) {
    const its = lines.filter((line) => line.day === day);
    for (let n = 0; n < its.length; n += 50) {
      const some = its.slice(n, n + 50);
      const root: DayRoot = { day, w: `seed${n / 50}`, lines: Object.fromEntries(some.map((line) => [line.id, line])), taken: [] };
      roots.push(root);
      await storage.set({ key: `spend/${day}/${root.w}`, value: root, metadata: sumsOf(root) });
    }
  }
  return roots;
}

/** A card or a conversation as it would be, made on another day. */
async function madeOn(store: FakeStore, key: string, created_at: string): Promise<void> {
  const { storage } = new FakeHost(store);
  const { items: [line] } = await storage.list({ prefix: key });
  await storage.set({ key, value: { ...(store.peek(key) as object), created_at }, metadata: { ...line.metadata, ...(key.startsWith("c/") ? { created_at } : {}) } });
}

/** A call that ended under one key, its beginning left running under another. */
async function copied(store: FakeStore, line: Line): Promise<void> {
  const { storage } = new FakeHost(store);
  const running: Line = { ...line, outcome: "running", ended_at: null, tokens_out: 0, cost: null, cost_source: "none" };
  for (const root of [{ day: line.day, w: "end", lines: { [line.id]: line }, taken: [line.id] }, { day: line.day, w: "begin", lines: { [line.id]: running }, taken: [] }]) {
    await storage.set({ key: `spend/${line.day}/${root.w}`, value: root, metadata: sumsOf(root) });
  }
}

let drawn = 0;
/** A call that ended, as its page wrote it. */
const call = (day: string, some: Partial<Line> = {}): Line =>
  over(begun(`seeded-${String(++drawn).padStart(6, "0")}`, { day, started_at: `${day}T12:00:00.000+00:00` }), some);
const under = (w: Win, prefix: string) => w.calls.filter(({ key }) => key.startsWith(prefix)).map(({ call, key }) => `${call} ${key}`);
const linesOf = async (store: FakeStore) => linesIn((await kept(store)).map(({ root }) => root), { server: null, device: Date.now() });

/** Four months of calls, for a conversation and its card that are there and others that are gone. */
function months(id: string, card: string): Line[] {
  const here = { conversation_id: id, conversation_title: "As it was", card_id: card, card_name: "Ana" };
  const days = ["2026-09-10", "2026-10-20", "2026-11-02", "2026-11-06", "2026-11-27", "2026-12-01", "2026-12-04", TODAY];
  return days.flatMap((day, n) => [
    call(day, { ...here, cost: 0.1 * (n + 1), tokens_reasoning: 7 }), call(day, { ...here, purpose: "pen", cost: 0.31, cost_source: "reported" }),
    call(day, { cost: 1 + n }), call(day, { model_id: "model-2", model_name: "Boreal", cost: null, cost_source: "none", price_in: null, price_out: null, price_source: null }),
    call(day, { purpose: "card", conversation_id: null, conversation_title: null, card_id: null, card_name: null, job_id: `job-${n}`, cost: 0.5 }),
  ]);
}
/** What exists once `scene` is played: its card by the name its calls copied, its conversation by its title of today. */
const alive = (id: string, card: string): Omit<Things, "models"> => ({
  characters: new Map([[card, { name: "Ana", kind: "character" }]]), conversations: new Map([[id, { title: "Of today", character_id: card }]]),
});
const metas = async (store: FakeStore) => (await kept(store)).map(({ meta }) => meta);
async function told() {
  const { store, a, id, card } = await scene();
  await settled(a.data.conversations.update(id, { title: "Of today" }));
  for (const key of [`c/${id}`, `char/${card}`]) await madeOn(store, key, "2026-09-01T12:00:00+00:00");
  await seeded(store, months(id, card));
  a.calls.length = 0;
  return { store, a, id, card };
}

describe("a period", () => {
  test("is the sums of its lines, under the names of today, read by a listing a month with the one before, and no value", async () => {
    const { store, a, id, card } = await told();
    const things = { ...alive(id, card), models: modelsServed(await metas(store)) };
    const found = await settled(a.spending.summary({ from: "2026-11-29", to: TODAY }));
    const period = periodOf("2026-11-29", TODAY, { at: "2026-09-10T12:00:00.000+00:00", day: "2026-09-10" });
    expect(found).toEqual(summaryOf(await linesOf(store), things, period, null));
    expect(found).toMatchObject({ currency: "energy", calls: 15, previous: { unpriced_calls: 1 } });
    expect(found.conversations.find(([key]) => key === id)!.slice(0, 3)).toEqual([id, "Of today", "Ana"]);
    expect(found.conversations.find(([key]) => key === id)!.at(-1)).toBe(false);
    expect(found.cards.find(([key]) => key === "card-1")!.at(-1)).toBe(true);
    expect(under(a, "spend/")).toEqual(["list spend/2026-11-", "list spend/2026-12-", "list spend/"]);
    // Of one model, and by weeks, as the rules make them.
    for (const [from, model] of [["2026-11-06", "model-2"], [undefined, "model-1"], ["2026-11-06", undefined]] as const) {
      const its = periodOf(from ?? null, TODAY, { at: "2026-09-10T12:00:00.000+00:00", day: "2026-09-10" });
      expect(await settled(a.spending.summary({ from, to: TODAY, model }))).toEqual(summaryOf(await linesOf(store), things, its, model ?? null));
    }
  });

  test("since the start takes one listing of all, however many months that is, and ends today when nothing says", async () => {
    const { a } = await told();
    const found = await settled(a.spending.summary({}));
    expect(found).toMatchObject({ calls: 40, previous: null, since: "2026-09-10T12:00:00.000+00:00" });
    expect(under(a, "spend/").filter((each) => each === "list spend/")).toHaveLength(2);
    expect(under(a, "spend/").filter((each) => each !== "list spend/")).toEqual([]);
    a.calls.length = 0;
    expect(await settled(a.spending.summary({ from: "2000-01-01", to: "2100-12-31" }))).toMatchObject({ calls: 40, previous: null });
    expect(under(a, "spend/")).toEqual(["list spend/", "list spend/"]);
  });

  test("counts since what was noted, or since the oldest call left, which a clear of the days before one leaves in a month not listed", async () => {
    const { store, a } = await told();
    expect((await settled(a.spending.summary({ from: TODAY, to: TODAY }))).since).toBe("2026-09-10T12:00:00.000+00:00");
    expect(await settled(a.spending.clear({ before: "2026-11-01", dryRun: false }))).toEqual({ deleted: 10, since: "2026-11-02T12:00:00.000+00:00" });
    // Nothing of the days before is in the months this period lists: they were counted all the same.
    expect(await settled(a.spending.summary({ from: "2026-12-04", to: "2026-12-04" }))).toMatchObject({ since: "2026-11-02T12:00:00.000+00:00", previous: { cost: 0 } });
    await settled(a.spending.clear({ dryRun: false }));
    const now = instant(Date.now());
    expect((await settled(a.spending.summary({ to: TODAY }))).since <= now).toBe(true);
    expect((await settled(a.spending.summary({ to: TODAY }))).since).toBe((store.peek("meta/spending") as { since: string }).since);
  });

  test("a call made where it was still the day before is counted since the start", async () => {
    const { store, a } = await scene();
    const far = { started_at: "2026-12-04T03:00:00.000+00:00", day: "2026-12-02" };
    await seeded(store, [call("2026-12-02", far), call("2026-12-04")]);
    expect((await settled(a.spending.summary({}))).calls).toBe(2);
  });

  test("a card whose calls say no kind is a character, as one is that does not say otherwise, and one whose name they lost has none", async () => {
    const { store, a, card } = await scene();
    const shown = async () => (await settled(a.spending.summary({}))).cards.map((line) => [...line.slice(0, 3), line.at(-1)]);
    await seeded(store, [call(TODAY, { card_id: card, card_name: "Ana", card_kind: null })]);
    expect(await shown()).toEqual([[card, "Ana", "character", false]]);
    await settled(a.spending.forget("card", card));
    expect(await shown()).toEqual([[card, "", "character", false]]);
  });

  test("a card being deleted is gone already, and so are her conversations", async () => {
    const { store, a, id, card } = await told();
    a.before = (call, key) => (call === "delete" && key === `c/${id}` ? new Promise(() => {}) : undefined);
    await settled(a.data.characters.remove(card));
    const found = await settled(a.spending.summary({ from: TODAY, to: TODAY }));
    expect(store.peek(`c/${id}`)).toBeDefined();
    expect(found.cards.find(([key]) => key === card)!.slice(0, 2).concat(found.cards.find(([key]) => key === card)!.at(-1)!)).toEqual([card, "Ana", true]);
    expect(found.conversations.find(([key]) => key === id)!.slice(0, 3).concat(found.conversations.find(([key]) => key === id)!.at(-1)!)).toEqual([id, "As it was", "Ana", true]);
  });
});

describe("a line opened", () => {
  test("is what its lines make, by any cut, and a line with no call in the period is not found", async () => {
    const { store, a, id, card } = await told();
    const things = { ...alive(id, card), models: modelsServed(await metas(store)) };
    const since = { at: "2026-09-10T12:00:00.000+00:00", day: "2026-09-10" };
    const lines = await linesOf(store);
    const opened: [Cut, string][] = [
      ["conversation", id], ["conversation", "convo-1"], ["card", card], ["card", ""], ["use", "pen"], ["use", "card"], ["model", "model-1"], ["model", "model-2"],
    ];
    for (const from of ["2026-11-29", undefined]) {
      for (const [cut, key] of opened) {
        const want: SpendingDetail | null = detailOf(lines, things, cut, key, periodOf(from ?? null, TODAY, since));
        expect(want).not.toBeNull();
        expect(await settled(a.spending.detail({ from, to: TODAY, cut, key })), `${cut} ${key}`).toEqual(want);
      }
      for (const [cut, key] of [["conversation", "nobody"], ["card", "nobody"], ["model", "nobody"], ["use", "continue"]] as const) {
        expect(await refusal(a.spending.detail({ from, to: TODAY, cut, key }))).toMatchObject({ kind: "not_found", status: 404, message: "Nothing of that line was found." });
      }
    }
  });

  // What i18n/browserEdition.test.ts names as never shown of Spending: its screens have no true sentence for it.
  test("is given nothing of what no sentence says here: no price to type, no key of one's own, no cache, no model deleted, no speed test", async () => {
    const { store, a, id, card } = await scene();
    const gone = { model_id: "withdrawn", model_name: null, cost: null, cost_source: "none", price_in: null, price_out: null, price_source: null } as const;
    await seeded(store, [
      ...months(id, card), call(TODAY, gone), call(TODAY, { model_id: "fake-free", model_name: "Fake Free", cost: 0, price_in: 0, price_out: 0 }),
      ...Array.from({ length: 30 }, () => call(TODAY, { tokens_source: "estimated" })),
    ]);
    const found = await settled(a.spending.summary({}));
    expect(found.models.map(([key]) => key).sort()).toEqual(["model-1", "model-2", "withdrawn"]);
    expect(found.models.map(([, , service, , upstream_cost, upstream, , , , , , deleted]) => [service, upstream_cost, upstream, deleted]))
      .toEqual(found.models.map(() => ["Anna", 0, null, false]));
    expect(found.free.map(([key, , where, , , service]) => [key, where, service])).toEqual([["fake-free", "service", "Anna"]]);
    expect(found.uses.map(([use]) => use)).not.toContain("speed");
    expect(found.sources).toMatchObject({ computed_typed: 0 });
    for (const [key] of found.models) {
      const detail = await settled(a.spending.detail({ cut: "model", key: key! }));
      expect(detail, key!).toMatchObject({ deleted: false, priceable: false, cost_upstream: 0, upstream: null, at_most: false, tokens: { cached: 0 }, sources: { computed_typed: 0 } });
      expect((detail as { per100: { typed: boolean } | null }).per100?.typed ?? false, key!).toBe(false);
    }
    expect(await settled(a.spending.detail({ cut: "model", key: "model-1" }))).toMatchObject({ per100: { typed: false } });
  });

  test("reads a conversation's calls on the days where its first and its last tenth end alone, and nothing at all of a card's or a use's", async () => {
    const { store, a, id } = await scene();
    const days = Array.from({ length: 12 }, (_, n) => `2026-11-${String(n + 10)}`);
    // Ten replies a day, then fifty calls of another, which fill a key of their own.
    const lines = days.flatMap((day, n) => [
      ...Array.from({ length: 10 }, (_, i) => call(day, { conversation_id: id, cost: 1 + n, started_at: `${day}T12:${10 + i}:00.000+00:00` })),
      ...Array.from({ length: 90 }, () => call(day, { purpose: "pen" })),
    ]);
    await seeded(store, lines);
    a.calls.length = 0;
    const found = await settled(a.spending.detail({ from: "2026-11-01", to: "2026-11-30", cut: "conversation", key: id }));
    expect(found).toMatchObject({ calls: 120, cost: 780, growth: { first: 1.166667, last: 11.833333 } });
    expect(under(a, "spend/")).toEqual(["list spend/2026-11-", "list spend/", "get spend/2026-11-11/seed0", "get spend/2026-11-20/seed0"]);
    a.calls.length = 0;
    expect(await settled(a.spending.detail({ from: "2026-11-12", to: "2026-11-12", cut: "conversation", key: id }))).toMatchObject({ calls: 10, growth: { first: 3, last: 3 } });
    expect(under(a, "spend/").filter((each) => each.startsWith("get"))).toEqual(["get spend/2026-11-12/seed0"]);
    a.calls.length = 0;
    await settled(a.spending.detail({ from: "2026-11-01", to: TODAY, cut: "use", key: "reply" }));
    await settled(a.spending.detail({ from: "2026-11-01", to: TODAY, cut: "card", key: "card-1" }));
    expect(under(a, "spend/").filter((each) => each.startsWith("get"))).toEqual([]);
  });

  test("since the start, a conversation's months begin with the one it was made in, and a card's with the one before, for her drafts", async () => {
    const { store, a, id, card } = await scene();
    // Made on the first of the month: the day before is of another, where a device a day behind may have been.
    await madeOn(store, `c/${id}`, "2026-11-01T12:00:00+00:00");
    await madeOn(store, `char/${card}`, "2026-11-15T12:00:00+00:00");
    await seeded(store, [call("2026-09-30", { conversation_id: id }), call("2026-10-31", { conversation_id: id, card_id: card }), call(TODAY, { conversation_id: id, card_id: card })]);
    a.calls.length = 0;
    expect(await settled(a.spending.detail({ cut: "conversation", key: id }))).toMatchObject({ calls: 2 });
    expect(under(a, "spend/").filter((each) => each.startsWith("list"))).toEqual(["list spend/2026-10-", "list spend/2026-11-", "list spend/2026-12-", "list spend/"]);
    a.calls.length = 0;
    expect(await settled(a.spending.total({ card, days: "all" }))).toMatchObject({ calls: 2 });
    expect(under(a, "spend/")).toEqual(["list spend/2026-10-", "list spend/2026-11-", "list spend/2026-12-"]);
  });

  test("a model's hundred is made of its last replies, whenever they were, read from the latest day back and no further", async () => {
    const { store, a } = await scene();
    const many = (day: string, n: number, some: Partial<Line> = {}) => Array.from({ length: n }, () => call(day, { cost: 1, ...some }));
    await seeded(store, [
      ...many("2026-08-20", 60, { cost: 5 }), ...many("2026-10-11", 40, { cost: 3 }), ...many("2026-10-12", 30, { cost: 2 }),
      // Cut short, for the pen or of another model: none of them is measured.
      ...many("2026-12-01", 30, { outcome: "stopped" }), ...many("2026-12-01", 5, { purpose: "pen" }), ...many("2026-12-02", 10, { model_id: "model-2" }),
      ...many("2026-12-02", 3, { purpose: "pen" }), ...many("2026-12-02", 3, { cost: null, cost_source: "none" }),
      ...many("2026-12-03", 40),
    ]);
    a.calls.length = 0;
    const found = await settled(a.spending.detail({ from: "2026-12-01", to: "2026-12-02", cut: "model", key: "model-1" }));
    expect(found).toMatchObject({ calls: 41, per100: { n: 100, cost: (40 * 1 + 30 * 2 + 30 * 3), typed: false } });
    // November is empty: all there is takes one listing, where each month before could be too.
    expect(under(a, "spend/").filter((each) => each.startsWith("list"))).toEqual(["list spend/2026-12-", "list spend/", "list spend/2026-11-", "list spend/"]);
    expect(under(a, "spend/2").filter((each) => each.startsWith("get")).sort()).toEqual(
      ["get spend/2026-10-11/seed0", "get spend/2026-10-12/seed0", "get spend/2026-12-03/seed0"]);
    // Opened over days long gone, they are the same.
    expect(await settled(a.spending.detail({ from: "2026-08-01", to: "2026-08-31", cut: "model", key: "model-1" }))).toMatchObject({ calls: 60, per100: { n: 100, cost: 190 } });
    // Under twenty, nothing is measured.
    expect(await settled(a.spending.detail({ from: "2026-12-01", to: "2026-12-02", cut: "model", key: "model-2" }))).toMatchObject({ per100: null });
  });

  test("a model's last replies are looked for a month at a time while there are calls, two years at most, and no further than the first", async () => {
    const opened = async (lines: Line[], key = "model-1") => {
      const { store, a } = await scene(new FakeStore());
      await seeded(store, lines);
      a.calls.length = 0;
      const found = await settled(a.spending.detail({ from: "2026-12-01", cut: "model", key }));
      // The first is the period's, the second the first key of all.
      const [, , ...before] = under(a, "spend/").filter((each) => each.startsWith("list"));
      return { per100: (found as { per100: unknown }).per100, before };
    };
    const monthly = (from: number, months: number) => Array.from({ length: months }, (_, n) => {
      const day = new Date(Date.UTC(2026, from - n, 1)).toISOString().slice(0, 10);
      return [call(day, { model_id: n % 2 ? "model-2" : "model-1" }), call(day, { purpose: "pen" })];
    }).flat();
    // Four months, and nothing before: none is looked in.
    expect((await opened(monthly(11, 4))).before).toEqual(["list spend/2026-11-", "list spend/2026-10-", "list spend/2026-09-"]);
    // One call dated by a clock that had never been set.
    expect((await opened([call("2026-12-01"), call("1970-01-01")])).before).toEqual(["list spend/2026-11-", "list spend/"]);
    const { before, per100 } = await opened(monthly(11, 60));
    expect(before).toHaveLength(25);
    expect(before.at(-1)).toBe("list spend/");
    expect(per100).toMatchObject({ n: 30 });
  });

  test("a model's replies are counted once over years that take one listing of all", async () => {
    const { store, a } = await scene();
    await seeded(store, ["2023-05-01", "2026-12-01"].flatMap((day) => Array.from({ length: 30 }, () => call(day, { cost: 1 }))));
    expect(await settled(a.spending.detail({ from: "2024-01-01", cut: "model", key: "model-1" }))).toMatchObject({ calls: 30, per100: { n: 60, cost: 100 } });
  });

  test("the drafts of cards not saved yet are looked for in all there is, and no card is", async () => {
    const { a } = await told();
    expect(await settled(a.spending.detail({ cut: "card", key: "" }))).toMatchObject({ calls: 8, name: null });
    expect(under(a, "char/")).toEqual(["list char/"]);
  });

  test("a model's last day is read whole, whichever of its pages wrote last, and no day before it once it has a hundred", async () => {
    const { store, a } = await scene();
    const at = (n: number) => `${TODAY}T0${Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}:00.000+00:00`;
    // Three keys of one day, the dearest twenty replies in the last.
    await seeded(store, [call("2026-12-04"), ...Array.from({ length: 120 }, (_, n) => call(TODAY, { started_at: at(n), cost: n < 100 ? 1 : 2 }))]);
    a.calls.length = 0;
    expect(await settled(a.spending.detail({ cut: "model", key: "model-1" }))).toMatchObject({ calls: 121, per100: { n: 100, cost: 120 } });
    expect(under(a, "spend/2").map((each) => each.split("/")[1])).toEqual([TODAY, TODAY, TODAY]);
  });
});

describe("a total", () => {
  test("is of thirty days or of all of them, for one thing or for none, as the rules add it up", async () => {
    const { store, a, id, card } = await told();
    const lines = await linesOf(store);
    for (const days of [30, "all"] as const) {
      for (const one of [{}, { model: "model-1" }, { conversation: "convo-1" }, { card: "card-1" }, { conversation: id }, { card }]) {
        expect(await settled(a.spending.total({ ...one, days }))).toEqual(totalOf(lines, { ...one, days, today: TODAY }));
      }
    }
    a.calls.length = 0;
    expect(await settled(a.spending.total({ days: 30 }))).toMatchObject({ currency: "energy", calls: 25 });
    expect(under(a, "spend/")).toEqual(["list spend/2026-11-", "list spend/2026-12-"]);
  });

  test("of a conversation lists its months one by one, two years of them at most, and all there is when no day says where they begin", async () => {
    const { store, a, id } = await scene();
    await seeded(store, [call("2025-10-01", { conversation_id: id }), call(TODAY)]);
    const listed = async (made: string) => {
      await madeOn(store, `c/${id}`, made);
      a.calls.length = 0;
      expect(await settled(a.spending.total({ conversation: id, days: "all" }))).toMatchObject({ calls: 1 });
      return under(a, "spend/");
    };
    expect(await listed("2025-10-01T12:00:00+00:00")).toHaveLength(16);
    expect((await listed("2025-01-15T12:00:00+00:00"))).toHaveLength(24);
    for (const made of ["2024-12-15T12:00:00+00:00", "some day"]) expect(await listed(made)).toEqual(["list spend/"]);
  });

  test("on the last day of a month counts a call another device made on the first of the next", async () => {
    vi.setSystemTime(Date.UTC(2026, 10, 30, 12));
    const { store, a, id } = await scene();
    await seeded(store, [call("2026-12-01", { conversation_id: id })]);
    a.calls.length = 0;
    expect(await settled(a.spending.total({ conversation: id, days: "all" }))).toMatchObject({ calls: 1 });
    // Made today, it can have no call in the months before.
    expect(under(a, "spend/")).toEqual(["list spend/2026-11-", "list spend/2026-12-"]);
    expect(await settled(a.spending.total({ days: 30 }))).toMatchObject({ calls: 1 });
  });
});

describe("the file", () => {
  test("is the calls of the period and no other, for a program or for a sheet, named by the day", async () => {
    const { store, a } = await told();
    const lines = await linesOf(store);
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const text = async ({ blob }: { blob: Blob }) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(await blob.arrayBuffer());
    const plain = await settled(a.spending.exportCsv({ from: "2026-11-06", to: "2026-12-01" }));
    expect(plain.filename).toBe(`evermind-spending-${TODAY}.csv`);
    expect(plain.blob.type).toMatch(/^text\/csv/);
    expect(await text(plain)).toBe(csvOf(lines, "2026-11-06", "2026-12-01"));
    expect((await text(plain)).split("\r\n")).toHaveLength(17);
    expect(under(a, "spend/").filter((each) => each.startsWith("get"))).toEqual(
      ["get spend/2026-11-06/seed0", "get spend/2026-11-27/seed0", "get spend/2026-12-01/seed0"]);
    for (const decimal of ["comma", "point"] as const) {
      const sheet = await settled(a.spending.exportCsv({ to: TODAY }, { decimal }));
      expect(await text(sheet)).toBe(csvOf(lines, null, TODAY, { zone, comma: decimal === "comma" }));
    }
    // With no end, it holds what a device whose clock is far ahead made.
    await seeded(store, [call("2027-01-01")]);
    expect((await text(await settled(a.spending.exportCsv({ from: "2026-12-04" })))).split("\r\n")).toHaveLength(13);
  });
});

describe("what is refused", () => {
  test.each<[string, (w: Win) => Promise<unknown>, string]>([
    ["a period that ends before it starts", (w) => w.spending.summary({ from: "2026-12-02", to: "2026-12-01" }), "A period cannot end before it starts."],
    ["one that starts after today and says no end", (w) => w.spending.summary({ from: "2026-12-06" }), "A period cannot end before it starts."],
    ["a line opened over one", (w) => w.spending.detail({ from: "2026-12-02", to: "2026-12-01", cut: "use", key: "pen" }), "A period cannot end before it starts."],
    ["a file of one", (w) => w.spending.exportCsv({ from: "2026-12-02", to: "2026-12-01" }), "A period cannot end before it starts."],
    ["a day that is none", (w) => w.spending.summary({ from: "2026-02-30", to: TODAY }), "That day cannot be read."],
    ["a day written otherwise", (w) => w.spending.detail({ to: "5/12/2026", cut: "use", key: "pen" }), "That day cannot be read."],
    ["no day at all", (w) => w.spending.exportCsv({ from: "" }), "That day cannot be read."],
    ["a day before 2000", (w) => w.spending.summary({ from: "1999-12-31", to: TODAY }), "That day is out of bounds."],
    ["a day after 2100", (w) => w.spending.summary({ to: "2101-01-01" }), "That day is out of bounds."],
    ["a clear before one", (w) => w.spending.clear({ before: "2101-01-01", dryRun: false }), "That day is out of bounds."],
    ["a clear counted before a day that is none", (w) => w.spending.clear({ before: "soon", dryRun: true }), "That day cannot be read."],
    ["a total of two things", (w) => w.spending.total({ card: "a", conversation: "b", days: 30 }), "Name one AI, one character or one conversation, or none."],
  ])("%s, before anything is asked of the storage", async (_, ask, message) => {
    const { a } = await scene();
    a.calls.length = 0;
    expect(await refusal(ask(a))).toMatchObject({ name: "DataError", kind: "bad_period", status: 422, message });
    expect(a.calls).toEqual([]);
  });

  test("a file from a day to come is empty, when nothing says it ends before", async () => {
    const { a } = await scene();
    const { blob } = await settled(a.spending.exportCsv({ from: "2027-01-01" }));
    expect((await blob.text()).split("\r\n")).toHaveLength(2);
  });

  test("a name to take away from nothing, or from what no id is", async () => {
    const { a } = await scene();
    for (const key of ["", "x".repeat(65)]) expect(await refusal(a.spending.forget("card", key))).toMatchObject({ status: 422 });
    expect(await settled(a.spending.forget("conversation", "nobody"))).toEqual({ forgotten: 0 });
  });
});

describe("what this page has just ended", () => {
  /** The writes of Spending take `ms` to leave. */
  const slow = (w: Win, ms: number) => {
    w.before = (call, key) => (call === "set" && key.startsWith("spend/") ? new Promise((resolve) => setTimeout(resolve, ms)) : undefined);
  };

  test("is in whatever is read next, though its line is still on its way", async () => {
    const { store, a, id } = await scene();
    slow(a, 2 * SECOND);
    const asks: [string, () => Promise<number>][] = [
      ["summary", async () => (await a.spending.summary({})).calls],
      ["detail", async () => (await a.spending.detail({ cut: "conversation", key: id })).calls],
      ["total", async () => (await a.spending.total({ days: 30 })).calls],
      ["file", async () => (await (await a.spending.exportCsv({})).blob.text()).split("\r\n").length - 2],
      ["clear, counted", async () => ((await a.spending.clear({ dryRun: true })) as { calls: number }).calls],
      ["clear", async () => ((await a.spending.clear({ dryRun: false })) as { deleted: number }).deleted],
    ];
    for (const [n, [name, ask]] of asks.entries()) {
      await reply(store, a, id);
      expect((await linesOf(store)).filter(({ outcome }) => outcome !== "running"), name).toHaveLength(n);
      expect(await settled(ask()), name).toBe(n + 1);
    }
  });

  /** A reply whose end comes while the storage answers nothing, for `ms`: its line could not be ended then. */
  async function cutAtItsEnd(ms: number) {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: Array.from({ length: 10 }, (_, n) => `Word ${n + 1}. `), every: 300, usage: COUNTED });
    await send(a, id);
    // As its eighth word is written at the host.
    await until(() => store.model.runs.length > 0 && store.now() >= store.model.runs[0].at + 200 + 7 * 300);
    const back = Date.now() + ms;
    a.before = (call) => {
      if (Date.now() < back) a.host.failNext(call, "transport");
    };
    await until(() => Date.now() >= back && ended(store, id)());
    expect((await linesOf(store)).map(({ outcome }) => outcome)).toEqual(["running"]);
    const calls = a.calls.length;
    return { a, made: () => a.calls.length - calls };
  }

  test("refused for a quarter of a minute, with no other call made, is in what is read ten seconds after the storage answers", async () => {
    const { a } = await cutAtItsEnd(15 * SECOND);
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(await settled(a.spending.summary({}))).toMatchObject({ calls: 1, total: PAID });
  });

  test("refused, is written first for whoever reads Spending, though its turn to be tried again has not come", async () => {
    const { a, made } = await cutAtItsEnd(15 * SECOND);
    expect(made()).toBe(0);
    const asks: (() => Promise<{ calls: number; total: number }>)[] = [() => a.spending.summary({}), () => a.spending.total({ days: 30 })];
    for (const ask of asks) expect(await settled(ask())).toMatchObject({ calls: 1, total: PAID });
  });

  test("is waited for ten seconds at most, when the storage holds its line", async () => {
    const { store, a, id } = await scene();
    a.before = (call, key) => (call === "set" && key.startsWith("spend/") ? new Promise(() => {}) : undefined);
    await reply(store, a, id);
    const { got, ms } = await timed(a.spending.summary({}));
    expect(got.calls).toBe(0);
    expect(ms).toBeGreaterThan(9 * SECOND);
    expect(ms).toBeLessThan(11 * SECOND);
  });

  test("and refused for good, it holds back no reading that comes after", async () => {
    const { store, a, id } = await scene();
    a.before = (call, key) => {
      if (call === "set" && key.startsWith("spend/")) a.host.failNext("set", "quota_exceeded");
    };
    await reply(store, a, id);
    await quiet();
    expect((await timed(a.spending.summary({}))).ms).toBeLessThan(SECOND);
  });

  test("is waited for though a claim that failed was on its way with it", async () => {
    const { store, a, id } = await scene();
    a.before = (call, key) => {
      if (call === "list" && key.startsWith("spend/2")) a.host.failNext("list", "invalid_path");
      return call === "set" && key.startsWith("spend/") ? new Promise((resolve) => setTimeout(resolve, 2 * SECOND)) : undefined;
    };
    await reply(store, a, id);
    await settled(a.data.characters.create({ name: "Mira", description: "", assist_jobs: ["job-1"] } as never));
    expect((await settled(a.spending.summary({}))).calls).toBe(1);
  });

  test("a storage that fails says so, as anywhere else", async () => {
    const { a } = await scene();
    for (const ask of [() => a.spending.summary({}), () => a.spending.total({ days: "all" }), () => a.spending.exportCsv({}), () => a.spending.clear({ dryRun: true })]) {
      a.before = (call) => {
        if (call === "list") a.host.failNext("list", "transport");
      };
      expect(await refusal(ask())).toMatchObject({ name: "DataError", kind: "network" });
    }
    a.before = () => new Promise(() => {});
    for (const ask of [() => a.spending.summary({}, { within: 3 * SECOND }), () => a.spending.detail({ cut: "use", key: "pen" }, { within: 3 * SECOND })]) {
      const from = Date.now();
      expect(await refusal(ask())).toMatchObject({ kind: "network" });
      expect(Date.now() - from).toBeLessThan(4 * SECOND);
    }
  });
});

describe("a key that is none of this edition's days", () => {
  const FOREIGN = ["spend/readme", "spend/2026-13-45/x", "spend/0", "spend/!note", "spend/2026-12-04/x/y", "spend/2026-02-30/x"];
  async function among(write: (storage: FakeHost["storage"], store: FakeStore) => Promise<unknown>) {
    const { store, a, id, card } = await scene();
    await madeOn(store, `c/${id}`, "2026-11-01T12:00:00+00:00");
    await seeded(store, [call("2026-11-03", { conversation_id: id, card_id: card, card_name: "Ana" }), call("2026-12-01"), call("2026-12-04", { conversation_id: id, card_id: card, card_name: "Ana" })]);
    await write(new FakeHost(store).storage, store);
    return { store, a, id, card };
  }
  const foreign = (storage: FakeHost["storage"]) => Promise.all(FOREIGN.map((key) => storage.set({ key, value: { text: "Not one of them.", lines: {}, day: "2026-12-04" } })));

  test("is left out of whatever is read, and does not hide the first day kept", async () => {
    const { a, id } = await among(foreign);
    expect(await settled(a.spending.summary({}))).toMatchObject({ calls: 3, total: 0.75, since: "2026-11-03T12:00:00.000+00:00" });
    expect(await settled(a.spending.summary({ from: "2026-12-04", to: TODAY }))).toMatchObject({ calls: 1, since: "2026-11-03T12:00:00.000+00:00" });
    for (const [cut, key] of [["conversation", id], ["card", "card-1"], ["use", "reply"], ["model", "model-1"]] as const) {
      expect(await settled(a.spending.detail({ cut, key })), cut).toMatchObject({ calls: { conversation: 2, card: 1, use: 3, model: 3 }[cut] });
    }
    for (const q of [{ days: 30 }, { days: "all" }, { conversation: id, days: "all" }] as const) expect((await settled(a.spending.total(q))).calls).toBe("conversation" in q ? 2 : 3 - (q.days === 30 ? 1 : 0));
    expect((await (await settled(a.spending.exportCsv({}))).blob.text()).split("\r\n")).toHaveLength(5);
    expect(await settled(a.spending.clear({ dryRun: true }))).toMatchObject({ calls: 3 });
  });

  test("is left where it is by a clear, and by a name taken away", async () => {
    const { store, a, id, card } = await among(foreign);
    expect(await settled(a.spending.forget("card", "card-1"))).toEqual({ forgotten: 1 });
    await settled(a.data.conversations.remove(id, { forgetName: true }));
    await settled(a.data.characters.remove(card, { forgetName: true }));
    await quiet();
    expect((await linesOf(store)).map(({ conversation_title, card_name }) => [conversation_title, card_name])).toEqual([[null, null], [null, null], [null, null]]);
    expect(await settled(a.spending.clear({ dryRun: false }))).toMatchObject({ deleted: 3 });
    expect((await kept(store)).map(({ key }) => key)).toEqual([...FOREIGN].sort());
  });

  test("one of a day that nobody can read, or whose sums or lines are broken, counts for what can be read of it", async () => {
    const day = "2026-12-04";
    const line = call(day, { cost: 4 });
    const root: DayRoot = { day, w: "x", lines: { [line.id]: line }, taken: [] };
    const sums = sumsOf(root);
    for (const [name, value, metadata, calls] of [
      ["no day at all", { hello: 1 }, undefined, 3],
      ["sums that say no more than their version", root, { v: 1 }, 4],
      ["sums of another day", root, { ...sums, day: "2026-12-05" }, 4],
      ["sums written another way", root, { ...sums, g: sums.g.map((group) => group.filter((_, i) => i !== IN_GROUP.measured)) }, 4],
      ["sums with no word of what is under way", root, { ...sums, running: null }, 4],
      ["a line that is none", { ...root, lines: { ...root.lines, x: 3 } }, undefined, 3],
      ["a line that does not say when it began", { ...root, lines: { ...root.lines, x: { ...line, id: "x", started_at: 7 } } }, undefined, 3],
      ["a line whose counts are none", { ...root, lines: { ...root.lines, x: { ...line, id: "x", tokens_in: "many" } } }, undefined, 3],
      ["lines of another day", { ...root, day: "2026-12-05" }, undefined, 3],
    ] as [string, object, object | undefined, number][]) {
      const { store, a } = await among((storage) => storage.set({ key: `spend/${day}/x`, value, metadata: metadata as never }));
      expect((await settled(a.spending.summary({}))).calls, name).toBe(calls);
      expect((await settled(a.spending.summary({ from: day, to: day }))).calls, name).toBe(calls - 2);
      expect((await settled(a.spending.total({ days: 30 }))).calls, name).toBe(calls - 1);
      expect((await (await settled(a.spending.exportCsv({}))).blob.text()).split("\r\n"), name).toHaveLength(calls + 2);
      expect(await settled(a.spending.forget("conversation", "convo-1")), name).toEqual({ forgotten: calls - 2 });
      expect(await settled(a.spending.clear({ dryRun: false })), name).toMatchObject({ deleted: calls });
      expect(await kept(store), name).toEqual([]);
    }
  });
});

describe("a clear", () => {
  test("says what would go before it takes anything, a call left running too long with the others, and takes that", async () => {
    const { store, a } = await told();
    const left = begun("left", { day: "2026-09-08", started_at: "2026-09-08T09:00:00.000+00:00" });
    await seeded(store, [left]);
    const before = JSON.stringify(await kept(store));
    expect(await settled(a.spending.clear({ before: "2026-11-06", dryRun: true }))).toEqual({ calls: 16, first: left.started_at, last: "2026-11-02T12:00:00.000+00:00" });
    expect(await settled(a.spending.clear({ before: "2026-09-08", dryRun: true }))).toEqual({ calls: 0, first: null, last: null });
    expect(await settled(a.spending.clear({ dryRun: true }))).toMatchObject({ calls: 41, last: `${TODAY}T12:00:00.000+00:00` });
    expect(JSON.stringify(await kept(store))).toBe(before);
    expect(under(a, "spend/").some((each) => /^(get|set|delete)/.test(each))).toBe(false);
    expect(await settled(a.spending.clear({ before: "2026-11-06", dryRun: false }))).toEqual({ deleted: 16, since: "2026-11-06T12:00:00.000+00:00" });
    expect((await settled(a.spending.summary({}))).calls).toBe(25);
    const done = await settled(a.spending.clear({ dryRun: false }));
    expect(done).toEqual({ deleted: 25, since: (store.peek("meta/spending") as { since: string }).since });
  });

  test("leaves a running line, and a line ended meanwhile in a day cleared counts once", async () => {
    const { store, a, id } = await scene();
    const b = await windowOn(store);
    const running = async () => {
      store.model.queue("run", { pieces: ["Bread."], firstAfter: 20 * SECOND, usage: COUNTED });
      await send(a, id);
      await vi.advanceTimersByTimeAsync(4 * SECOND);
    };
    const over = async () => {
      await until(ended(store, id));
      await quiet();
    };
    await running();
    expect(await settled(b.spending.clear({ dryRun: false }))).toMatchObject({ deleted: 0 });
    expect((await linesOf(store)).map(({ outcome }) => outcome)).toEqual(["running"]);
    await over();
    expect(await settled(b.spending.summary({}))).toMatchObject({ calls: 1, total: PAID });
    // This one ends once its key was listed, before it is cleared: it goes as a call that is over, once.
    await running();
    let held = false;
    b.before = async (call, key) => {
      if (held || call !== "get" || !key.startsWith("spend/2")) return;
      held = true;
      await over();
    };
    expect(await settled(b.spending.clear({ dryRun: false }))).toMatchObject({ deleted: 2 });
    expect(held).toBe(true);
    expect(await settled(b.spending.summary({}))).toMatchObject({ calls: 0, total: 0 });
    expect(await settled(a.spending.summary({}))).toMatchObject({ calls: 0, total: 0 });
  });
});

describe("a clear, and what is beside it", () => {
  test("counts a call once whose beginning was left running under another key, as it takes it", async () => {
    const { store, a } = await scene();
    await copied(store, call("2026-10-01"));
    expect(await settled(a.spending.clear({ dryRun: true }))).toMatchObject({ calls: 1 });
    expect(await settled(a.spending.clear({ dryRun: false }))).toMatchObject({ deleted: 1 });
  });

  test("says what it took though since when calls are counted can no longer be read", async () => {
    const { store, a } = await scene();
    await seeded(store, [call("2026-11-01"), call("2026-12-01")]);
    let taken = false;
    a.before = (call) => {
      if (call === "delete") taken = true;
      else if (taken) a.host.failNext(call, "transport");
    };
    const at = instant(Date.now());
    const done = (await settled(a.spending.clear({ dryRun: false }))) as { deleted: number; since: string };
    expect(done.deleted).toBe(2);
    expect(done.since >= at).toBe(true);
  });
});

describe("a name taken away", () => {
  test("is gone from its calls, whose money stays, and a card's takes her conversations' titles with it", async () => {
    const { store, a, id, card } = await told();
    expect(await settled(a.spending.forget("conversation", "convo-1"))).toEqual({ forgotten: 16 });
    const lines = await linesOf(store);
    expect(lines.filter(({ conversation_id }) => conversation_id === "convo-1").every(({ conversation_title, card_name }) => conversation_title === null && card_name === "Serana")).toBe(true);
    // A pass of her conversation names no card: it is found by whose the conversation is today.
    await seeded(store, [call("2026-11-03", { conversation_id: id, conversation_title: "As it was", card_id: null, card_name: null, purpose: "memory" })]);
    expect(await settled(a.spending.forget("card", card))).toEqual({ forgotten: 17 });
    const hers = (await linesOf(store)).filter(({ conversation_id }) => conversation_id === id);
    expect(hers.map(({ conversation_title, card_name }) => conversation_title ?? card_name).filter(Boolean)).toEqual([]);
    expect(await settled(a.spending.summary({}))).toMatchObject({ calls: 41 });
  });
});

describe("a deletion", () => {
  const names = (lines: Line[], id: string) =>
    [...new Set(lines.filter(({ conversation_id }) => conversation_id === id).map(({ conversation_title, card_name }) => `${conversation_title}/${card_name}`))];

  test("deleting a conversation keeps its lines under its title, and the tick forgets it", async () => {
    const { store, a, id, card } = await scene();
    const { id: other } = await settled(a.data.conversations.create({ character_id: card, persona_id: null, model_id: null }));
    for (const each of [id, other]) await reply(store, a, each);
    await quiet();
    a.calls.length = 0;
    await settled(a.data.conversations.remove(id));
    await quiet();
    expect(a.calls.filter(({ key }) => key.startsWith("spend/"))).toEqual([]);
    await settled(a.data.conversations.remove(other, { forgetName: true }));
    const { conversations, total } = await settled(a.spending.summary({}));
    expect(total).toBe(2 * PAID);
    expect(Object.fromEntries(conversations.map((line) => [line[0], [line[1], line[3], line.at(-1)]]))).toEqual({ [id]: ["Hello.", PAID, true], [other]: [null, PAID, true] });
    expect([names(await linesOf(store), id), names(await linesOf(store), other)]).toEqual([["Hello./Ana"], ["null/Ana"]]);
  });

  test("forgetting a card forgets her conversations' titles, on the calls that do not name her too, and on the one her deletion stopped", async () => {
    const { store, a, id, card } = await scene();
    await seeded(store, [call("2026-12-04", { conversation_id: id, conversation_title: "Hello.", card_id: null, card_name: null, purpose: "memory" }), call("2026-12-04")]);
    store.model.queue("run", { pieces: Array.from({ length: 60 }, (_, n) => `w${n} `), every: 500 });
    await send(a, id);
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 10);
    await settled(a.data.characters.remove(card, { forgetName: true }));
    await quiet();
    const lines = await linesOf(store);
    expect(lines.filter(({ conversation_id }) => conversation_id === id).map(({ outcome }) => outcome)).toEqual(["whole", "stopped"]);
    expect(names(lines, id)).toEqual(["null/null"]);
    expect(names(lines, "convo-1")).toEqual(["At the inn/Serana"]);
    expect((await settled(a.spending.summary({}))).cards.map((line) => [line[0], line[1], line.at(-1)])).toContainEqual([card, null, true]);
  });

  test("of a card alone keeps her name, and her conversations' titles", async () => {
    const { store, a, id, card } = await scene();
    await reply(store, a, id);
    await settled(a.data.characters.remove(card));
    await quiet();
    expect(names(await linesOf(store), id)).toEqual(["Hello./Ana"]);
  });

  test("whose names cannot be taken away does not take place, and says why", async () => {
    const { store, a, id, card } = await scene();
    await reply(store, a, id);
    await quiet();
    a.before = (call, key) => {
      if (call === "set" && key.startsWith("spend/")) a.host.failNext("set", "quota_exceeded");
    };
    expect(await refusal(a.data.conversations.remove(id, { forgetName: true }))).toMatchObject({ kind: "storage_full" });
    expect(await refusal(a.data.characters.remove(card, { forgetName: true }))).toMatchObject({ kind: "storage_full" });
    await quiet();
    expect((await settled(a.data.conversations.get(id))).title).toBe("Hello.");
    expect((await settled(a.data.characters.get(card))).name).toBe("Ana");
    a.before = null;
    await settled(a.data.characters.remove(card, { forgetName: true }));
    expect(await refusal(a.data.characters.get(card))).toMatchObject({ kind: "not_found" });
  });

  test("of what is not there takes no name away", async () => {
    const { store, a } = await scene();
    const [gone, lost] = ["a".repeat(32), "b".repeat(32)];
    await seeded(store, [call(TODAY, { conversation_id: gone, card_id: lost })]);
    expect(await refusal(a.data.conversations.remove(gone, { forgetName: true }))).toMatchObject({ kind: "not_found", resource: "conversation" });
    expect(await refusal(a.data.characters.remove(lost, { forgetName: true }))).toMatchObject({ kind: "not_found", resource: "character" });
    expect(names(await linesOf(store), gone)).toEqual(["At the inn/Serana"]);
  });

  test("a branch copies no line", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id);
    await quiet();
    const before = await linesOf(store);
    const branch = await settled(a.data.messages.branch((await a.story.read(id))!.messages.at(-1)!.id));
    await quiet();
    expect(await linesOf(store)).toEqual(before);
    expect(await settled(a.spending.total({ conversation: branch.id, days: "all" }))).toMatchObject({ calls: 0, total: 0, free: false });
    expect(await settled(a.spending.total({ conversation: id, days: "all" }))).toMatchObject({ calls: 1, total: PAID });
  });
});

describe("a new card", () => {
  const drafts = (store: FakeStore) => seeded(store, ["job-1", "job-2", "job-3"].flatMap((job_id) =>
    [call("2026-12-01", { purpose: "card", conversation_id: null, conversation_title: null, card_id: null, card_name: null, card_kind: null, job_id, cost: 0.31 })]));
  const card = { name: " Mira ", kind: "scenario", description: "She lives by the harbour." };

  test("claims its drafts, under the name it is saved by, before its own page says what it cost", async () => {
    const { store, a } = await scene();
    await drafts(store);
    a.before = (call, key) => (call === "set" && key.startsWith("spend/") ? new Promise((resolve) => setTimeout(resolve, 2 * SECOND)) : undefined);
    const made = await settled(a.data.characters.create({ ...card, assist_jobs: ["job-1", "job-3"] } as never));
    expect(made).not.toHaveProperty("assist_jobs");
    expect(await settled(a.spending.total({ card: made.id, days: "all" }))).toMatchObject({ calls: 2, total: 0.62 });
    const { cards } = await settled(a.spending.summary({}));
    expect(cards.map(([id, name, kind, cost]) => [id, name, kind, cost])).toEqual([[made.id, made.name, "scenario", 0.62], [null, null, null, 0.31]]);
  });

  test("finds its drafts in the latest two months, and looks in all there is only when a job is named by none of them", async () => {
    const draft = (day: string, job_id: string) =>
      call(day, { purpose: "card", conversation_id: null, conversation_title: null, card_id: null, card_name: null, card_kind: null, job_id });
    const { store, a } = await scene();
    // A conversation may have the id of a job.
    await seeded(store, [call("2026-12-03", { conversation_id: "old" }), draft("2026-08-03", "old"), draft("2026-11-01", "last"), draft("2026-12-04", "new"), draft("2026-12-04", "new"), draft("2026-12-04", "other")]);
    const claimed = async (assist_jobs: string[]) => {
      a.calls.length = 0;
      const { id } = await settled(a.data.characters.create({ ...card, assist_jobs } as never));
      await quiet();
      return { lists: under(a, "spend/").filter((each) => each.startsWith("list")), days: (await linesOf(store)).filter(({ card_id }) => card_id === id).map(({ day }) => day).sort() };
    };
    expect(await claimed(["last", "new"])).toEqual({ lists: ["list spend/2026-11-", "list spend/2026-12-"], days: ["2026-11-01", "2026-12-04", "2026-12-04"] });
    expect(await claimed(["other", "old"])).toEqual({ lists: ["list spend/2026-11-", "list spend/2026-12-", "list spend/"], days: ["2026-08-03", "2026-12-04"] });
    // And one nobody has a call of, which its page could not write or another card has.
    expect(await claimed(["never"])).toEqual({ lists: ["list spend/2026-11-", "list spend/2026-12-", "list spend/"], days: [] });
  });

  test("is saved all the same, without waiting, when its drafts cannot be claimed", async () => {
    const { store, a } = await scene();
    await drafts(store);
    // Never answered: waited for, the card would never come.
    a.before = (_, key) => (key.startsWith("spend/") ? new Promise(() => {}) : undefined);
    const made = await settled(a.data.characters.create({ ...card, assist_jobs: ["job-1"] } as never));
    expect(await settled(a.data.characters.get(made.id))).toMatchObject({ kind: "scenario" });
  });

  test("that no job wrote reads nothing of Spending", async () => {
    const { a } = await scene();
    a.calls.length = 0;
    await settled(a.data.characters.create({ ...card, assist_jobs: [] } as never));
    await settled(a.data.characters.create(card as never));
    await quiet();
    expect(under(a, "spend/")).toEqual([]);
  });

  test.each([[["x".repeat(65)]], [[""]], [[7]], ["job-1"], [Array.from({ length: 51 }, (_, n) => `job-${n}`)]])(
    "named by jobs that are none is refused as the server refuses it, and not saved", async (assist_jobs) => {
      const { a } = await scene();
      expect(await refusal(a.data.characters.create({ ...card, assist_jobs } as never))).toMatchObject({ status: 422 });
      expect(await settled(a.data.characters.list())).toHaveLength(1);
    });
});

describe("what a conversation has cost, at the end of a turn", () => {
  const ask = (w: Win, id: string) => settled(w.spending.total({ conversation: id, days: "all" }));
  /** What the end of the last turn carries. */
  async function carried(w: Win, id: string) {
    const state = await settled(w.data.turns.state(id));
    if (state.running) throw new Error("Still running.");
    return state.spent ?? null;
  }
  /** What a window that never saw any of it reads, once all is written. */
  async function truth(store: FakeStore, id: string) {
    await quiet();
    return ask(await windowOn(store), id);
  }
  const facts = (...said: string[]): Script => ({ pieces: [JSON.stringify({ facts: said.map((content) => ({ content })), summary: "So far." })], usage: COUNTED });
  const words = (n: number, some: Partial<Script> = {}): Script => ({ pieces: Array.from({ length: n }, (_, i) => `w${i} `), every: 500, usage: COUNTED, ...some });

  test("the end of a turn carries what its conversation cost once the panel has read it, with nothing more asked of the storage", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id);
    expect(await carried(a, id)).toBeNull();
    await quiet();
    a.calls.length = 0;
    await reply(store, a, id);
    expect(await carried(a, id)).toBeNull();
    await quiet();
    // What each names, but for what is drawn anew.
    const made = () => a.calls.map(({ call, key }) => `${call} ${key.replace(/[0-9a-f]{12,}|aps_\w+/g, "*")}`).sort();
    const without = made();
    expect(await ask(a, id)).toMatchObject({ calls: 2 });
    a.calls.length = 0;
    await reply(store, a, id);
    const spent = await carried(a, id);
    expect(spent).toEqual({ total: 0.910062, currency: "energy", calls: 3, unpriced_calls: 0, free: false });
    await quiet();
    expect(made()).toEqual(without);
    // Asked again on the same story, the same.
    expect(await carried(a, id)).toBe(spent);
    expect(await truth(store, id)).toEqual(spent);
  });

  test("goes on with each call of this page for it, whatever it was for, and with none for another", async () => {
    const { store, a, id, card } = await scene();
    const { id: other } = await settled(a.data.conversations.create({ character_id: card, persona_id: null, model_id: null }));
    expect(await ask(a, id)).toMatchObject({ calls: 0 });
    // A silence asked again, a reply refused, the pen, a pass whose first answer is thrown away, a card.
    store.model.queue("run", { pieces: [], usage: { prompt: 900, completion: 0 } });
    await reply(store, a, id);
    await reply(store, a, id, { pieces: [], fail: { code: "APP_RATE_LIMITED", after: -1 } });
    store.model.queue("stream", { pieces: ["I wave."], usage: COUNTED, credits: 0.31 });
    await settled(a.data.turns.impersonate(id));
    for (let n = 0; n < 3; n++) await reply(store, a, id);
    store.model.queue("complete", { pieces: ['{"facts": ['], stop: "maxTokens", usage: COUNTED }, facts("Ana bakes bread."));
    await settled(a.data.memories.extract(id));
    await reply(store, a, other);
    await reply(store, a, id);
    const spent = await carried(a, id);
    expect(spent).toMatchObject({ calls: 10, total: 2.549578 });
    expect(await truth(store, id)).toEqual(spent);
  });

  test("a pass thrown away once its first end was said is one call", async () => {
    const { store, a, id } = await scene();
    for (let n = 0; n < 3; n++) await reply(store, a, id);
    store.model.queue("complete", facts("Ana bakes bread."));
    await settled(a.data.memories.extract(id));
    await reply(store, a, id);
    await quiet();
    expect(await ask(a, id)).toMatchObject({ calls: 5 });
    store.model.queue("complete", { ...facts("The oven is out."), firstAfter: 5 * SECOND });
    const pass = refusal(a.data.memories.extract(id));
    await until(() => store.model.completions.length === 2);
    const [, second] = (await a.story.read(id))!.messages;
    await settled(a.data.messages.update(second.id, { content: "Other words." } as never));
    await settled(a.data.conversations.get(id));
    await settled(a.data.memories.list(id));
    a.before = (call, key) => (call === "set" && key.startsWith("spend/") ? new Promise((resolve) => setTimeout(resolve, 2 * SECOND)) : undefined);
    expect(await pass).not.toBeNull();
    // And is so in what is read next, though it is said after its end.
    expect((await (await settled(a.spending.exportCsv({}))).blob.text()).split(",discarded,")).toHaveLength(2);
    await reply(store, a, id);
    const spent = await carried(a, id);
    expect(spent).toMatchObject({ calls: 7 });
    expect(await truth(store, id)).toEqual(spent);
    expect((await linesOf(store)).filter(({ outcome }) => outcome === "discarded")).toHaveLength(1);
  });

  test("a call that ends while the total is being read is counted once", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id);
    await quiet();
    for (const moment of ["before the listing", "after it"] as const) {
      // The reply is over, and its line written, while the listing is on its way there or back.
      let met = false;
      const meet = async (call: Call, key: string) => {
        if (met || call !== "list" || !key.startsWith("spend/")) return;
        met = true;
        await reply(store, a, id);
        await quiet();
      };
      if (moment === "before the listing") a.before = meet;
      else a.host.afterCall = meet;
      await ask(a, id);
      a.before = a.host.afterCall = null;
      expect(met).toBe(true);
      await reply(store, a, id);
      expect(await carried(a, id), moment).toEqual(await truth(store, id));
    }
  });

  test("a total read again because a call ended meanwhile has that call, though its line is still on its way", async () => {
    const { store, a, id } = await scene();
    a.before = (call, key) => (call === "set" && key.startsWith("spend/") ? new Promise((resolve) => setTimeout(resolve, 2 * SECOND)) : undefined);
    let met = false;
    a.host.afterCall = async (call, key) => {
      if (met || call !== "list" || !key.startsWith("spend/2")) return;
      met = true;
      await reply(store, a, id);
    };
    expect(await ask(a, id)).toMatchObject({ calls: 1 });
  });

  test("a call that ends while the panel waits for the line of another is waited for too", async () => {
    const { store, a, id } = await scene();
    a.before = (call, key) => (call === "set" && key.startsWith("spend/") ? new Promise((resolve) => setTimeout(resolve, 2 * SECOND)) : undefined);
    await reply(store, a, id);
    const asking = a.spending.total({ conversation: id, days: "all" });
    await vi.advanceTimersByTimeAsync(SECOND);
    store.model.queue("stream", { pieces: ["I wave."], usage: COUNTED, credits: 0.31 });
    await settled(a.data.turns.impersonate(id));
    expect(await settled(asking)).toMatchObject({ calls: 2 });
    await reply(store, a, id);
    expect(await carried(a, id)).toMatchObject({ calls: 3 });
  });

  test("a total read while this page still works out what a call cost is said, and not held", async () => {
    const { id } = await scene();
    const { callEnds, holding, spentOn } = await import("./spentHere");
    const none = { total: 0, currency: "energy", calls: 0, unpriced_calls: 0, free: false };
    const line = call(TODAY, { conversation_id: id });
    const late = new Promise<{ line: Line; heard: boolean }>((resolve) => setTimeout(() => resolve({ line, heard: true }), 15 * SECOND));
    callEnds({ id: "mine", conversation: id, taken: false }, late, late.then(() => line));
    const { got, ms } = await timed(holding(id, async () => ({ total: none, running: [] })));
    expect(got).toBe(none);
    expect(ms).toBeLessThan(11 * SECOND);
    await quiet();
    expect(await settled(spentOn(id))).toBeNull();
  });

  test.each<[string, { before?: boolean; during?: boolean; running: string[] }, number | null]>([
    // Another page took its turn over while this one slept, and ended it: its line is in the total already.
    ["is in it already, as another page ended it, holds it no more", { before: true, running: [] }, null],
    ["was under way as it was read is added to it", { before: true, running: ["mine"] }, 2],
    ["had not begun as its reading did is added to it", { during: true, running: [] }, 2],
    ["had not begun as it was read is added to it", { running: [] }, 2],
  ])("a call of this page that ends after the total was read, and %s", async (_, { before, during, running }, calls) => {
    const { id } = await scene();
    const { callBegins, callEnds, holding, spentOn } = await import("./spentHere");
    const line = call(TODAY, { conversation_id: id });
    if (before) callBegins("mine");
    await settled(holding(id, async () => {
      if (during) callBegins("mine");
      return { total: { total: 1, currency: "energy", calls: 1, unpriced_calls: 0, free: false }, running };
    }));
    if (!before && !during) callBegins("mine");
    callEnds({ id: "mine", conversation: id, taken: false }, Promise.resolve({ line, heard: true }), Promise.resolve(line));
    await quiet();
    expect((await settled(spentOn(id)))?.calls ?? null).toBe(calls);
    // It is over: one read since has it, and is held.
    await settled(holding(id, async () => ({ total: { total: 2, currency: "energy", calls: 2, unpriced_calls: 0, free: false }, running: [] })));
    callBegins("next");
    callEnds({ id: "next", conversation: id, taken: false }, Promise.resolve({ line, heard: true }), Promise.resolve(line));
    expect((await settled(spentOn(id)))?.calls).toBe(3);
  });

  test("a reading that cannot be held takes away the total held before it, which may be short of what it says", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id);
    await quiet();
    expect(await ask(a, id)).toMatchObject({ calls: 1 });
    // Nothing tells this window of it.
    const b = await windowOn(store);
    store.model.queue("stream", { pieces: ["I wave."], usage: COUNTED, credits: 0.31 });
    await settled(b.data.turns.impersonate(id));
    await quiet();
    a.before = (call, key) => {
      if (call === "set" && key.startsWith("spend/")) a.host.failNext("set", "quota_exceeded");
    };
    await reply(store, a, id);
    await quiet();
    expect(await ask(a, id)).toMatchObject({ calls: 2 });
    a.before = null;
    await reply(store, a, id);
    expect(await carried(a, id)).toBeNull();
    expect(await truth(store, id)).toMatchObject({ calls: 4 });
  });

  test("and is not said when one ended during each of two readings, which may have counted it or not", async () => {
    const { store, a, id } = await scene();
    a.host.afterCall = async (call, key) => {
      if (call !== "list" || !key.startsWith("spend/2")) return;
      await reply(store, a, id);
      await quiet();
    };
    await ask(a, id);
    a.host.afterCall = null;
    expect(await truth(store, id)).toMatchObject({ calls: 2 });
    await reply(store, a, id);
    expect(await carried(a, id)).toBeNull();
  });

  test("the panel read while a reply is written has it counted at its end", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", words(20));
    await send(a, id);
    await vi.advanceTimersByTimeAsync(4 * SECOND);
    expect(await ask(a, id)).toMatchObject({ calls: 0 });
    await until(ended(store, id));
    expect(await carried(a, id)).toMatchObject({ calls: 1, total: PAID });
  });

  test("a price late to come is in no hurry: that end carries none, and the next is right", async () => {
    const { store, a, id } = await scene();
    await ask(a, id);
    a.before = (call) => (call === "catalog" ? new Promise((resolve) => setTimeout(resolve, 9 * SECOND)) : undefined);
    await reply(store, a, id);
    const { got, ms } = await timed(a.data.turns.state(id));
    expect(got).not.toHaveProperty("spent");
    expect(ms).toBeLessThan(3 * SECOND);
    await quiet();
    await reply(store, a, id);
    const spent = await carried(a, id);
    expect(spent).toMatchObject({ calls: 2 });
    expect(await truth(store, id)).toEqual(spent);
  });

  test("a reply stopped is over as soon as any: its end waits for nothing the host is still to say, and the next read has it", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id);
    await quiet();
    expect(await ask(a, id)).toMatchObject({ calls: 1 });
    store.model.queue("run", words(60, { credits: 0.31, afterCancel: 8 }));
    await send(a, id);
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    await settled(a.data.turns.stop(id));
    await until(() => rootOf(store, id).turn === null);
    const from = Date.now();
    expect(await carried(a, id)).toBeNull();
    expect(Date.now() - from).toBeLessThan(500);
    const spent = await ask(a, id);
    expect(spent).toMatchObject({ calls: 2, total: 0.613354 });
    expect(await truth(store, id)).toEqual(spent);
  });

  test("goes once Spending is cleared, though it was read while the calls were being taken", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id);
    await quiet();
    let met = false;
    a.before = async (call, key) => {
      if (met || call !== "delete" || !key.startsWith("spend/")) return;
      met = true;
      expect(await ask(a, id)).toMatchObject({ calls: 1 });
    };
    expect(await settled(a.spending.clear({ dryRun: false }))).toMatchObject({ deleted: 1 });
    expect(met).toBe(true);
    await reply(store, a, id);
    expect(await carried(a, id)).toBeNull();
  });

  test("goes once this page takes away the line of its call whose end a clear made elsewhere covered", async () => {
    const { store, a, id } = await scene();
    await ask(a, id);
    store.model.queue("run", words(10, { every: 300 }));
    await send(a, id);
    // The storage answers nothing as the reply ends, for long enough that its line is given up.
    await until(() => store.model.runs.length > 0 && store.now() >= store.model.runs[0].at + 200 + 7 * 300);
    const back = Date.now() + 15 * SECOND;
    a.before = (call) => {
      if (Date.now() < back) a.host.failNext(call, "transport");
    };
    await until(() => Date.now() >= back && ended(store, id)());
    expect(await carried(a, id)).toMatchObject({ calls: 1 });
    expect(await settled((await windowOn(store)).spending.clear({ dryRun: false }))).toMatchObject({ deleted: 0 });
    await vi.advanceTimersByTimeAsync(30 * SECOND);
    expect(await linesOf(store)).toEqual([]);
    await reply(store, a, id);
    const spent = await carried(a, id);
    expect(spent === null || spent.calls === 1, JSON.stringify(spent)).toBe(true);
  });

  test("goes once this page begins the key of another day: a clear elsewhere of the key it wrote before is heard there alone", async () => {
    const { store, a, id } = await scene();
    await ask(a, id);
    await reply(store, a, id);
    expect(await carried(a, id)).toMatchObject({ calls: 1 });
    const b = await windowOn(store);
    expect(await settled(b.spending.clear({ dryRun: false }))).toMatchObject({ deleted: 1 });
    vi.setSystemTime(Date.now() + 24 * 60 * MINUTE);
    await reply(store, a, id);
    const spent = await carried(a, id);
    expect(spent === null || spent.calls === 1, JSON.stringify(spent)).toBe(true);
    expect(await truth(store, id)).toMatchObject({ calls: 1 });
  });

  test("is never the one of thirty days", async () => {
    const { store, a, id } = await scene();
    expect(await settled(a.spending.total({ conversation: id, days: 30 }))).toMatchObject({ calls: 0 });
    await reply(store, a, id);
    expect(await carried(a, id)).toBeNull();
  });

  test("a copy of an ended call left running elsewhere holds nothing back", async () => {
    const { store, a, id } = await scene();
    const line = call(TODAY, { conversation_id: id, started_at: instant(Date.now()) });
    await copied(store, line);
    expect(await ask(a, id)).toMatchObject({ calls: 1 });
    await reply(store, a, id);
    expect(await carried(a, id)).toMatchObject({ calls: 2 });
  });

  test("goes when Spending is cleared, and comes back once it is read again", async () => {
    const { store, a, id } = await scene();
    await ask(a, id);
    await reply(store, a, id);
    expect(await carried(a, id)).not.toBeNull();
    await settled(a.spending.clear({ dryRun: false }));
    expect(await carried(a, id)).toBeNull();
    await reply(store, a, id);
    expect(await carried(a, id)).toBeNull();
    await ask(a, id);
    await reply(store, a, id);
    expect(await carried(a, id)).toMatchObject({ calls: 2 });
  });

  test.each<[string, (b: Win, id: string, store: FakeStore) => Promise<unknown>]>([
    ["wrote a reply in it", (b, id, store) => reply(store, b, id)],
    ["remembered it", async (b, id, store) => {
      store.model.queue("complete", facts("Ana bakes bread."));
      await settled(b.data.memories.extract(id));
    }],
    ["cleared Spending", (b) => settled(b.spending.clear({ dryRun: false }))],
  ])("is not said once another window %s, until it is read again", async (_, other) => {
    const { store, a, id } = await scene();
    for (let n = 0; n < 4; n++) await reply(store, a, id);
    await quiet();
    await ask(a, id);
    await reply(store, a, id);
    expect(await carried(a, id)).toMatchObject({ calls: 5 });
    await quiet();
    const b = await windowOn(store);
    await other(b, id, store);
    await quiet();
    await reply(store, a, id);
    expect(await carried(a, id)).toBeNull();
    await ask(a, id);
    await reply(store, a, id);
    // With the pass its eighth reply is followed by, whose end comes after.
    expect(await carried(a, id)).not.toBeNull();
    await quiet();
    const spent = await carried(a, id);
    expect(spent).toMatchObject({ calls: expect.any(Number) });
    expect(await truth(store, id)).toEqual(spent);
  });

  test("is not said once another window replied while the last write of this one's turn, which landed, was without its answer", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id);
    await quiet();
    const b = await windowOn(store);
    await settled(b.data.turns.state(id));
    expect(await ask(a, id)).toMatchObject({ calls: 1 });
    let met = false;
    a.host.afterCall = async (call, key) => {
      if (met || call !== "set" || key !== `t/${id}` || rootOf(store, id).turn !== null) return;
      met = true;
      await reply(store, b, id);
      throw new Error("The link was lost.");
    };
    await reply(store, a, id);
    await until(ended(store, id));
    await quiet();
    expect(met).toBe(true);
    await reply(store, a, id);
    expect(await carried(a, id)).toBeNull();
    await ask(a, id);
    await reply(store, a, id);
    expect(await carried(a, id)).toEqual(await truth(store, id));
  });

  test.each<[string, (a: Win, id: string, store: FakeStore) => Promise<unknown>]>([
    ["replied", (a, id, store) => reply(store, a, id)],
    ["remembered", async (a, id, store) => {
      store.model.queue("complete", facts("Ana bakes bread."));
      await settled(a.data.memories.extract(id));
    }],
  ])("a window that had read nothing but the total hears that another %s since", async (_, other) => {
    const { store, a, id } = await scene();
    for (let n = 0; n < 4; n++) await reply(store, a, id);
    await quiet();
    const b = await windowOn(store);
    expect(await ask(b, id)).toMatchObject({ calls: 4 });
    await other(a, id, store);
    await quiet();
    await reply(store, b, id);
    expect(await carried(b, id)).toBeNull();
  });

  test("a window listens for the others before it lists what they spent: one that replies between the two is counted", async () => {
    const { store, a, id } = await scene();
    const b = await windowOn(store);
    let met = false;
    b.before = async (call, key) => {
      if (met || call !== "list" || key !== `t/${id}`) return;
      met = true;
      await reply(store, a, id);
      await quiet();
    };
    expect(await ask(b, id)).toMatchObject({ calls: 1 });
    expect(met).toBe(true);
    await reply(store, b, id);
    const spent = await carried(b, id);
    expect(spent).toMatchObject({ calls: 2 });
    expect(await truth(store, id)).toEqual(spent);
  });

  test("is read though the memory beside it cannot be, and is not held then: nothing would tell of another's pass", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id);
    await quiet();
    await new FakeHost(store).storage.set({ key: `f/${id}`, value: { broken: true } });
    const b = await windowOn(store);
    expect(await ask(b, id)).toMatchObject({ calls: 1 });
    const { spentOn } = await import("./spentHere");
    expect(await settled(spentOn(id))).toBeNull();
  });

  test("is not said while another window has a call under way for it, which this one will not hear the end of", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id);
    const b = await windowOn(store);
    store.model.queue("stream", words(40, { credits: 0.31 }));
    const pen = b.data.turns.impersonate(id);
    await vi.advanceTimersByTimeAsync(4 * SECOND);
    expect(await ask(a, id)).toMatchObject({ calls: 1 });
    await reply(store, a, id);
    expect(await carried(a, id)).toBeNull();
    await settled(pen);
  });

  test("a turn taken over counts once, in the total read while its window was already gone", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id);
    await quiet();
    store.model.queue("run", words(40));
    await send(a, id);
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 10);
    a.host.halt();
    // The same window, reloaded: its panel is read as the page opens, the turn under way.
    const b = await windowOn(store, { window: a.host.id });
    const [state, total] = await Promise.all([settled(b.data.turns.state(id)), ask(b, id)]);
    expect(state).toMatchObject({ running: true });
    expect(total).toMatchObject({ calls: 1 });
    await until(ended(store, id));
    const spent = await carried(b, id);
    expect(spent).toMatchObject({ calls: 2 });
    expect(await truth(store, id)).toEqual(spent);
  });

  test("a turn taken over whose line had ended is not counted again, as nobody knows here that it had", async () => {
    const { store, a, id } = await scene();
    a.host.afterCall = async (call, key) => {
      if (call === "set" && key.startsWith("spend/") && (await linesOf(store)).some(({ outcome }) => outcome === "whole")) a.host.halt();
    };
    a.before = (call, key) => (call === "set" && key === `c/${id}` && store.model.runs.length ? new Promise(() => {}) : undefined);
    store.model.queue("run", words(4));
    await send(a, id);
    await until(async () => (await linesOf(store)).some(({ outcome }) => outcome === "whole"));
    const b = await windowOn(store, { window: a.host.id });
    expect(await ask(b, id)).toMatchObject({ calls: 1 });
    await settled(b.data.turns.state(id));
    await until(ended(store, id));
    expect((await settled(b.data.turns.state(id))).running).toBe(false);
    expect(await carried(b, id)).toBeNull();
    expect(await truth(store, id)).toMatchObject({ calls: 1 });
  });

  test("a turn taken over counts too in a total read once this window leads it", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", words(40));
    await send(a, id);
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 10);
    a.host.halt();
    const b = await windowOn(store, { window: a.host.id });
    expect(await settled(b.data.turns.state(id))).toMatchObject({ running: true });
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(await ask(b, id)).toMatchObject({ calls: 0 });
    await until(ended(store, id));
    expect(await carried(b, id)).toMatchObject({ calls: 1, total: PAID });
  });

  test("a turn taken over by a window with no list of prices counts at the price its line began with", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id);
    await quiet();
    store.model.queue("run", words(40));
    await send(a, id);
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 10);
    a.host.halt();
    const b = await windowOn(store, { window: a.host.id });
    b.before = (call) => {
      if (call === "catalog") b.host.failNext("catalog", "transport");
    };
    await Promise.all([settled(b.data.turns.state(id)), ask(b, id)]);
    await until(ended(store, id));
    await quiet();
    const spent = await carried(b, id);
    expect(spent).toMatchObject({ calls: 2, total: 2 * PAID, unpriced_calls: 0 });
    expect(await truth(store, id)).toEqual(spent);
  });

  test("a turn taken over whose end is only guessed counts as what is kept of it, once that is written", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", words(40));
    await send(a, id);
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 10);
    a.host.halt();
    const b = await windowOn(store, { window: a.host.id });
    await Promise.all([settled(b.data.turns.state(id)), ask(b, id)]);
    // Its session is over: what it wrote since, and what it took, are nowhere any more.
    for (const session of store.model.sessions.values()) session.revoked = true;
    await until(ended(store, id));
    await quiet();
    const spent = await carried(b, id);
    expect(spent).toMatchObject({ calls: 1 });
    expect(await truth(store, id)).toEqual(spent);
  });

  test("a total let go while the end of a turn waits for what a call cost is not said", async () => {
    const { id } = await scene();
    const { callEnds, holding, letGo, spentOn } = await import("./spentHere");
    const none = { total: 0, currency: "energy", calls: 0, unpriced_calls: 0, free: false };
    await settled(holding(id, async () => ({ total: none, running: [] })));
    const line = call(TODAY, { conversation_id: id });
    const late = new Promise<{ line: Line; heard: boolean }>((resolve) => setTimeout(() => resolve({ line, heard: true }), SECOND));
    callEnds({ id: "mine", conversation: id, taken: false }, late, Promise.resolve(line));
    const saying = spentOn(id);
    await vi.advanceTimersByTimeAsync(500);
    letGo(id);
    expect(await settled(saying)).toBeNull();
  });

  test("a call taken over counts as the end that stands, and one that stands nowhere takes the total with it", async () => {
    const { a, id } = await scene();
    const { callEnds, holding, spentOn } = await import("./spentHere");
    void a;
    const none = { total: 0, currency: "energy", calls: 0, unpriced_calls: 0, free: false };
    const guess = call(TODAY, { conversation_id: id, cost: 9 });
    const held = () => settled(holding(id, async () => ({ total: none, running: ["theirs"] })));
    const ends = (kept: Line | null) => callEnds({ id: "theirs", conversation: id, taken: true }, Promise.resolve({ line: guess, heard: false }), Promise.resolve(kept));
    await held();
    ends({ ...guess, cost: 1 });
    expect(await settled(spentOn(id))).toMatchObject({ calls: 1, total: 1 });
    await held();
    ends(null);
    expect(await settled(spentOn(id))).toBeNull();
  });

  describe("with a call under way elsewhere that the host never dated, old by this device's clock alone, which is two hours ahead", () => {
    const line = async (store: FakeStore) => (await linesOf(store))[0];
    /** A window whose reply is written, its line put down with no date of the host; and one beside it, its clock ahead. */
    async function undated() {
      const s = await scene();
      s.a.before = (call, key) => {
        if (key === "meta/clock") s.a.host.failNext(call, "transport");
      };
      s.store.model.queue("run", words(60));
      await send(s.a, s.id);
      await until(async () => (await line(s.store)) !== undefined);
      expect(await line(s.store)).toMatchObject({ outcome: "running", server_at: null });
      return { ...s, b: await windowOn(s.store, { skew: 120 * MINUTE }) };
    }

    test("the total is not held: that call may end after this window last looked, and nothing would say so", async () => {
      const { store, a, b, id } = await undated();
      // Its reply is over and its turn let go, its end still on its way to the storage.
      let land = () => {};
      const held = new Promise<void>((resolve) => (land = resolve));
      a.before = (call, key) => {
        if (key === "meta/clock") a.host.failNext(call, "transport");
        return call === "set" && key.startsWith("spend/") ? held : undefined;
      };
      await until(ended(store, id));
      await settled(b.data.turns.state(id));
      expect(await ask(b, id)).toMatchObject({ calls: 1 });
      expect(await line(store)).toMatchObject({ outcome: "running" });
      land();
      await quiet();
      expect(await line(store)).toMatchObject({ outcome: "whole", cost: PAID });
      await reply(store, b, id);
      expect(await carried(b, id)).toBeNull();
      const spent = await ask(b, id);
      expect(spent).toMatchObject({ calls: 2, total: 2 * PAID });
      expect(await truth(store, id)).toEqual(spent);
    });

    test("it is held again an hour after its key was last written, when it is old whatever the clocks say", async () => {
      const { store, a, b, id } = await undated();
      a.host.halt();
      // Taken over by nobody: its conversation's root names no turn any more.
      await new FakeHost(store).storage.set({ key: `t/${id}`, value: { turn: null, last: null }, metadata: { run: null } });
      expect(await ask(b, id)).toMatchObject({ calls: 1 });
      await reply(store, b, id);
      expect(await carried(b, id)).toBeNull();
      await vi.advanceTimersByTimeAsync(61 * MINUTE);
      await settled(b.data.conversations.get(id));
      expect(await ask(b, id)).toMatchObject({ calls: 2 });
      await reply(store, b, id);
      expect(await carried(b, id)).toMatchObject({ calls: 3 });
    });
  });

  test("a call an hour asleep, counted as stopped meanwhile, is not counted again as it ends", async () => {
    const { store, a, id } = await scene();
    store.model.queue("stream", words(20, { credits: 0.31 }));
    await reply(store, a, id);
    const pen = a.data.turns.impersonate(id);
    await vi.advanceTimersByTimeAsync(4 * SECOND);
    vi.setSystemTime(Date.now() + 65 * MINUTE);
    expect(await ask(a, id)).toMatchObject({ calls: 2 });
    await settled(pen);
    await reply(store, a, id);
    expect(await carried(a, id)).toBeNull();
    expect(await truth(store, id)).toMatchObject({ calls: 3 });
  });

  test("a call whose end the storage refused is not left out of a total read since", async () => {
    const { store, a, id } = await scene();
    a.before = (call, key) => {
      if (call === "set" && key.startsWith("spend/")) a.host.failNext("set", "quota_exceeded");
    };
    await reply(store, a, id);
    await quiet();
    expect(await ask(a, id)).toMatchObject({ calls: 0 });
    a.before = null;
    await reply(store, a, id);
    expect(await carried(a, id)).toBeNull();
    expect(await truth(store, id)).toMatchObject({ calls: 2 });
  });

  test("goes with its conversation, or its card", async () => {
    const { store, a, id, card } = await scene();
    const { id: other } = await settled(a.data.conversations.create({ character_id: card, persona_id: null, model_id: null }));
    const { spentOn } = await import("./spentHere");
    for (const each of [id, other]) {
      await ask(a, each);
      await reply(store, a, each);
      expect(await settled(spentOn(each))).toMatchObject({ calls: 1 });
    }
    await settled(a.data.conversations.remove(id));
    expect(await settled(spentOn(id))).toBeNull();
    await settled(a.data.characters.remove(card));
    expect(await settled(spentOn(other))).toBeNull();
  });
});
