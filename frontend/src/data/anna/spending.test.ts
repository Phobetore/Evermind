import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { SpendingDetail } from "@/types";
import type { Cut } from "../types";
import type { Script } from "./fake/model";
import { begun, instant, kept, over } from "./fake/spendPage";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import { openWindow } from "./fake/window";
import { linesIn, modelsServed } from "./metaRules";
import { csvOf, detailOf, periodOf, summaryOf, totalOf, type Things } from "./spendingRules";
import type { DayRoot, Line } from "./spendLines";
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

  test("reads a conversation's calls in the days that name it alone, and nothing at all of a card's or a use's", async () => {
    const { store, a, id } = await scene();
    const own = { conversation_id: id };
    await seeded(store, [call("2026-12-01"), call("2026-12-02", own), call("2026-12-03"), call("2026-12-04", own), call("2026-12-05", { started_at: "2026-12-05T08:00:00.000+00:00" })]);
    a.calls.length = 0;
    await settled(a.spending.detail({ from: "2026-12-03", to: TODAY, cut: "conversation", key: id }));
    expect(under(a, "spend/")).toEqual(["list spend/2026-12-", "list spend/", "get spend/2026-12-04/seed0"]);
    a.calls.length = 0;
    await settled(a.spending.detail({ from: "2026-12-03", to: TODAY, cut: "use", key: "reply" }));
    await settled(a.spending.detail({ from: "2026-12-03", to: TODAY, cut: "card", key: "card-1" }));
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
    expect(under(a, "spend/").filter((each) => each.startsWith("list"))).toEqual(
      ["list spend/2026-12-", "list spend/", "list spend/2026-11-", "list spend/2026-10-"]);
    expect(under(a, "spend/2").filter((each) => each.startsWith("get")).sort()).toEqual(
      ["get spend/2026-10-11/seed0", "get spend/2026-10-12/seed0", "get spend/2026-12-01/seed0", "get spend/2026-12-03/seed0"]);
    // Opened over days long gone, they are the same.
    expect(await settled(a.spending.detail({ from: "2026-08-01", to: "2026-08-31", cut: "model", key: "model-1" }))).toMatchObject({ calls: 60, per100: { n: 100, cost: 190 } });
    // Under twenty, nothing is measured, and no month before the first call is looked in.
    a.calls.length = 0;
    expect(await settled(a.spending.detail({ from: "2026-12-01", to: "2026-12-02", cut: "model", key: "model-2" }))).toMatchObject({ per100: null });
    expect(under(a, "spend/").filter((each) => each.startsWith("list")).at(-1)).toBe("list spend/2026-08-");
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

  test("a storage that fails says so, as anywhere else", async () => {
    const { a } = await scene();
    for (const ask of [() => a.spending.summary({}), () => a.spending.total({ days: "all" }), () => a.spending.exportCsv({}), () => a.spending.clear({ dryRun: true })]) {
      a.before = (call) => {
        if (call === "list") a.host.failNext("list", "transport");
      };
      expect(await refusal(ask())).toMatchObject({ name: "DataError", kind: "network" });
    }
    a.before = () => new Promise(() => {});
    expect(await refusal(a.spending.summary({}, { within: 3 * SECOND }))).toMatchObject({ kind: "network" });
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

  test("is saved all the same, and as soon, when its drafts cannot be claimed", async () => {
    const { store, a } = await scene();
    await drafts(store);
    a.before = (_, key) => (key.startsWith("spend/") ? new Promise(() => {}) : undefined);
    const { got, ms } = await timed(a.data.characters.create({ ...card, assist_jobs: ["job-1"] } as never));
    expect(ms).toBeLessThan(SECOND);
    expect(await settled(a.data.characters.get(got.id))).toMatchObject({ kind: "scenario" });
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
