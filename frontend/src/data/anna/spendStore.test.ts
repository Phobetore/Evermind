import { afterEach, describe, expect, test, vi } from "vitest";
import type { SpendingDetail } from "@/types";
import { FakeHost, FakeStore } from "./fake/store";
import { apart, begun, instant, kept, openPage, over, type Page } from "./fake/spendPage";
import { prng } from "./fake/storm";
import { detailFromMeta, growthFromMeta, linesIn, modelsServed, sinceFromMeta, summaryFromMeta, totalFromMeta, type Clocks } from "./metaRules";
import { daysAfter, detailOf, periodOf, sinceOf, summaryOf, totalOf, type Things } from "./spendingRules";
import { DAY_MOST, fitted, LINE_MAX, NAME_MAX, USAGE_RAW_MAX, type DayRoot, type Line } from "./spendLines";
import { sumsOf } from "./spendStore";

const HOUR = 3_600_000;
/** For the tests that fill a key or draw whole months: seconds of work beside the rest of the suite. */
const LONG = { timeout: 60_000 };
const START = Date.UTC(2026, 11, 5, 10);

/** The clock the platform and the pages read; the pauses between attempts stay real. */
const fakeClock = (at = START) => vi.useFakeTimers({ toFake: ["Date"], now: at });

/** Every clock and every timer, moved by hand. */
const slowClock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: START });
const settled = async () => {
  for (let n = 0; n < 40; n++) await new Promise<void>((resolve) => setImmediate(resolve));
};
async function pass(ms: number) {
  for (let left = ms; left > 0; left -= 1_000) await vi.advanceTimersByTimeAsync(Math.min(left, 1_000));
  await settled();
}
/** The first call of the storage that `which` names is never answered, nor lands. */
function hang(page: Page, call: "set" | "list" | "delete", which: (key: string) => boolean) {
  const storage = page.host.storage as unknown as Record<string, (a: { key?: string; prefix?: string }) => Promise<unknown>>;
  const through = storage[call];
  let hung = false;
  storage[call] = (a) => {
    if (hung || !which(a.key ?? a.prefix ?? "")) return through(a);
    hung = true;
    return new Promise(() => {});
  };
}

/** The pauses between attempts, not waited for. */
function hurried() {
  const real = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms = 0) => real(run, ms >= 200 && ms <= 3_000 ? 0 : ms)) as typeof setTimeout);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const lineIn = (keys: { root: DayRoot }[], id: string) => keys.flatMap(({ root }) => (root.lines[id] ? [root.lines[id]] : []));
const metasOf = async (store: FakeStore) => (await kept(store)).map(({ meta }) => meta);
const NOBODY = { characters: new Map(), conversations: new Map() };
/** How many calls a reader counts, hours later. */
async function counted(store: FakeStore, clocks: Clocks = { server: Date.now() + 5 * HOUR, device: Date.now() + 5 * HOUR }) {
  return totalFromMeta(await metasOf(store), { days: "all", today: "2026-12-31" }, clocks).calls;
}
const callsTo = (page: Page, call: string) => page.calls.filter((c) => c.call === call && /^(spend\/|meta\/spending)/.test(c.key)).length;

describe("a link too slow to create a key", () => {
  test("leaves an end to the place of its beginning, which lands meanwhile: nothing of it had left", LONG, async () => {
    slowClock();
    const store = new FakeStore();
    const other = await openPage(store);
    await other.kv.read("meta/schema");
    const page = await openPage(store, { link: { rate: 1_000, base: 31_000 } });
    const line = begun("c");
    let reads = 0;
    page.before = async (call, key) => {
      // By the third time she looks whether her key is there, her beginning has landed under another of hers.
      if (call !== "get" || !key.startsWith("spend/") || ++reads !== 3) return;
      const root: DayRoot = { day: line.day, w: "first", lines: { c: line }, taken: [] };
      await new FakeHost(store).storage.set({ key: `spend/${line.day}/first`, value: root, metadata: sumsOf(root) });
    };
    const ending = page.spend.end(over(line));
    await pass(20 * 60_000);
    expect(await ending).toMatchObject({ outcome: "whole" });
    expect((await kept(store)).map(({ root }) => [root.w, root.taken, root.lines.c.outcome])).toEqual([["first", [], "whole"]]);
  });
});

describe("a line", () => {
  test("a line made of the longest names and the largest usage still fits in LINE_MAX", () => {
    // Six bytes of JSON a character.
    const long = "\u0001".repeat(5_000);
    const some = { conversation_title: long, card_name: long, model_name: long, model_id: long, model_asked: long, model_served: long };
    const line = fitted(over(begun("a".repeat(32)), { ...some, usage_raw: { said: "x".repeat(USAGE_RAW_MAX - 20) } }));
    expect(new TextEncoder().encode(JSON.stringify(line)).length).toBeLessThanOrEqual(LINE_MAX);
    expect(line).toMatchObject({ usage_raw: null, cost: 0.25 });
    // The names that tell models apart are cut like the others, and no further.
    expect([line.model_id.length, line.model_asked.length, line.model_served!.length]).toEqual([NAME_MAX, NAME_MAX, NAME_MAX]);
    expect(line.conversation_title!.length).toBeGreaterThan(0);
  });

  test("its names are cut at whole characters, and what fits is left as it is", () => {
    const line = fitted(begun("a", { conversation_title: "\u{1F600}".repeat(200), card_name: null, usage_raw: { prompt_tokens: 12 } }));
    expect(line.conversation_title).toBe("\u{1F600}".repeat(NAME_MAX));
    expect(line).toMatchObject({ card_name: null, model_name: "Aurore", usage_raw: { prompt_tokens: 12 } });
    expect(fitted(line)).toEqual(line);
    expect(fitted(begun("a", { usage_raw: { said: "x".repeat(USAGE_RAW_MAX) } })).usage_raw).toBeNull();
  });
});

describe("where a line goes", () => {
  test("an ordinary day fits in one key and a heavy one in three, for two writes a call and nothing read or listed but to make a key", LONG, async () => {
    fakeClock();
    const store = new FakeStore();
    const page = await openPage(store);
    await page.clock.serverTime();
    for (let n = 0; n < 150; n++) {
      const line = begun(page.kv.id32(), { conversation_title: "A title of some forty characters or so, yes", usage_raw: { input: 2_091, output: 83, reasoning: 0 } }, START + n * 60_000);
      vi.setSystemTime(START + n * 60_000);
      await page.spend.begin(line);
      await page.spend.end(over(line));
      await page.kv.idle();
      // The first call of the page makes its key, and notes since when calls are counted.
      if (n === 0) page.calls.length = 0;
      if (n === 49) expect((await kept(store)).map(({ root }) => Object.keys(root.lines).length)).toEqual([50]);
    }
    const keys = await kept(store);
    expect(keys).toHaveLength(3);
    expect(keys.reduce((all, { root }) => all + Object.keys(root.lines).length, 0)).toBe(150);
    for (const { root } of keys) expect(page.kv.sizeOf(root)).toBeLessThanOrEqual(DAY_MOST);
    // Read before it is created and once after: the key that was full is not read again.
    expect([callsTo(page, "set"), callsTo(page, "get"), callsTo(page, "list")]).toEqual([149 * 2, 2 * 2, 0]);
  });

  test("a page creates only its own key: two windows that write the same day write two keys, and both lines count", async () => {
    fakeClock();
    const store = new FakeStore();
    const [a, b] = [await openPage(store), await openPage(store)];
    const lines = [begun("a1"), begun("b1")];
    await Promise.all([a.spend.begin(lines[0]), b.spend.begin(lines[1])]);
    await Promise.all([a.spend.end(over(lines[0])), b.spend.end(over(lines[1]))]);
    const keys = await kept(store);
    expect(keys).toHaveLength(2);
    expect(keys.map(({ root }) => root.day)).toEqual(["2026-12-05", "2026-12-05"]);
    expect(await counted(store)).toBe(2);
  });

  test("a page whose key is too full for one more line goes on in a key of its own drawn anew, and an end is never refused for its size", LONG, async () => {
    fakeClock();
    const store = new FakeStore();
    const page = await openPage(store);
    const long = "\u0001".repeat(NAME_MAX);
    const ids = Array.from({ length: 100 }, () => page.kv.id32());
    const lines = ids.map((id) => begun(id));
    // All of them running at once, then each ended four times as large as it began.
    for (const line of lines) await page.spend.begin(line);
    expect((await kept(store)).length).toBeGreaterThan(1);
    for (const line of lines) await page.spend.end(over(line, { model_id: long, model_name: long, model_served: long, usage_raw: { said: "x".repeat(490) } }));
    const keys = await kept(store);
    for (const { root } of keys) expect(page.kv.sizeOf(root)).toBeLessThanOrEqual(DAY_MOST);
    expect(ids.map((id) => lineIn(keys, id).map(({ outcome }) => outcome))).toEqual(ids.map(() => ["whole"]));
    expect(keys.flatMap(({ root }) => root.taken)).toEqual([]);
  });

  test("a key takes one more line while two of the largest there can be fit, the one it takes as it ends and the next, and no longer", async () => {
    fakeClock();
    const store = new FakeStore();
    const page = await openPage(store);
    let before = 0;
    for (let n = 0; ; n++) {
      const keys = await kept(store);
      if (keys.length > 1) break;
      if (keys.length) before = page.kv.sizeOf(keys[0].root);
      const line = begun(`a${n}`);
      await page.spend.begin(line);
      await page.spend.end(over(line));
    }
    // One of these lines weighs some eight hundred bytes: the last taken, and the one that still left room.
    expect(before + 2 * LINE_MAX).toBeGreaterThan(DAY_MOST);
    expect(before + 2 * LINE_MAX - 2 * 900).toBeLessThanOrEqual(DAY_MOST);
  });

  test("a call is of the day its device was on as it began, wherever its end is", async () => {
    fakeClock();
    const store = new FakeStore();
    const page = await openPage(store);
    const line = begun("late", { day: "2026-12-04", started_at: "2026-12-04T22:59:58.000+00:00" });
    await page.spend.begin(line);
    await page.spend.end(over(line));
    expect((await kept(store)).map(({ key, root }) => [key.slice(0, 17), root.day, Object.keys(root.lines)])).toEqual([["spend/2026-12-04/", "2026-12-04", ["late"]]]);
  });

  test("the host's time at its beginning is kept with it, or none when it cannot be told", async () => {
    fakeClock();
    const store = new FakeStore();
    store.ahead = 2 * HOUR;
    const page = await openPage(store);
    await page.spend.begin(begun("told"));
    const at = page.clock.serverMs(lineIn(await kept(store), "told")[0].server_at)!;
    expect(Math.abs(at - (START + 2 * HOUR))).toBeLessThan(1_000);

    const blind = await openPage(store);
    blind.before = (call, key) => {
      if (call === "list" && key === "meta/clock") blind.host.failNext("list", "invalid_path");
    };
    await blind.spend.begin(begun("untold"));
    expect(lineIn(await kept(store), "untold")[0].server_at).toBeNull();
  });

  test("since when calls are counted is noted once, and left as it is", async () => {
    fakeClock();
    const store = new FakeStore();
    const first = await openPage(store);
    const line = begun("a");
    await first.spend.begin(line);
    await first.kv.idle();
    vi.setSystemTime(START + HOUR);
    const next = await openPage(store);
    await next.spend.begin(begun("b"));
    await next.kv.idle();
    expect(store.peek("meta/spending")).toMatchObject({ since: line.started_at });
  });
});

describe("the end of a call", () => {
  test("a line begun here and ended by another page is one line", async () => {
    fakeClock();
    const store = new FakeStore();
    const [a, b] = [await openPage(store), await openPage(store)];
    const line = begun("a1");
    await a.spend.begin(line);
    const { server_at } = lineIn(await kept(store), "a1")[0];
    const last = over(line, {
      message_id: "reply-1", variant: 2, model_id: "model-2", model_name: "Brume", model_served: "maker/model-2", tokens_in: 2_091, tokens_reasoning: 12,
      price_in: 129, price_out: 405, cost: 0.31, cost_source: "reported", cut: true, usage_raw: { input: 2_091 },
    });
    await b.spend.end(last);
    const keys = await kept(store);
    expect(keys.map(({ root }) => [Object.keys(root.lines), root.taken])).toEqual([[["a1"], []]]);
    expect(lineIn(keys, "a1")).toEqual([{ ...last, server_at }]);
  });

  describe("that knows no price", () => {
    const UNPRICED = { model_name: null, price_in: null, price_out: null, price_source: null, cost: null, cost_source: "none" } as const;
    const COUNTED = { tokens_in: 2_091, tokens_out: 83 } as const;

    /** A call another page began at 129 and 405, then ended some ways in turn. */
    async function endedBy(...ends: Partial<Line>[]) {
      fakeClock();
      const store = new FakeStore();
      const [a, b] = [await openPage(store), await openPage(store)];
      const line = begun("a1", { price_in: 129, price_out: 405 });
      await a.spend.begin(line);
      for (const some of ends) await b.spend.end(over(line, some), { over: true });
      return lineIn(await kept(store), "a1")[0];
    }

    test("leaves the line the one it began with, and its name, and what they make of its own counts", async () => {
      expect(await endedBy({ ...COUNTED, ...UNPRICED })).toMatchObject({
        ...COUNTED, outcome: "whole", model_name: "Aurore", price_in: 129, price_out: 405, price_source: "read", cost: 0.303354, cost_source: "computed",
      });
    });

    test("leaves as it is the cost of a line that had ended, read again with the same counts", async () => {
      const priced = { ...COUNTED, price_in: 129, price_out: 405, cost: 0.303354 };
      expect(await endedBy(priced, { ...COUNTED, ...UNPRICED })).toMatchObject({ cost: 0.303354, cost_source: "computed", price_in: 129, model_name: "Aurore" });
    });

    test("changes no cost the host said, nor what was turned away", async () => {
      expect(await endedBy({ ...COUNTED, ...UNPRICED, cost: 0.31, cost_source: "reported" })).toMatchObject({ cost: 0.31, cost_source: "reported", price_in: 129 });
      const refused = { outcome: "refused", tokens_in: 0, tokens_out: 0, cost: 0, cost_source: "none" } as const;
      expect(await endedBy({ ...UNPRICED, ...refused })).toMatchObject({ ...refused, price_in: 129, model_name: "Aurore" });
    });

    test("but one that knows it, changed in the list since the call began, says it, and what it makes", async () => {
      expect(await endedBy({ ...COUNTED, price_in: 300, price_out: 600, cost: 0.6771 })).toMatchObject({ price_in: 300, price_out: 600, cost: 0.6771 });
    });

    test("takes neither for another model than the one the line names", async () => {
      expect(await endedBy({ ...COUNTED, ...UNPRICED, model_id: "model-2", model_served: "model-2" })).toMatchObject({ ...UNPRICED, model_id: "model-2" });
    });
  });

  test("an end written twice is one line, the second in the place of the first", async () => {
    fakeClock();
    const store = new FakeStore();
    const page = await openPage(store);
    const line = begun("a1");
    await page.spend.begin(line);
    await page.spend.end(over(line));
    await page.spend.end(over(line, { outcome: "discarded" }));
    expect(lineIn(await kept(store), "a1").map(({ outcome }) => outcome)).toEqual(["discarded"]);
    expect(await counted(store)).toBe(1);
  });

  test("a page that ended a call it had to look for does not look again to end it once more", async () => {
    fakeClock();
    const store = new FakeStore();
    const page = await openPage(store);
    const line = begun("a1");
    await page.spend.end(over(line));
    await page.kv.idle();
    page.calls.length = 0;
    await page.spend.end(over(line, { outcome: "discarded" }));
    expect([callsTo(page, "set"), callsTo(page, "get"), callsTo(page, "list")]).toEqual([1, 0, 0]);
    expect(lineIn(await kept(store), "a1").map(({ outcome }) => outcome)).toEqual(["discarded"]);
  });

  test("an end asked for again while the first still looks for its line is the one that stands", async () => {
    fakeClock();
    const store = new FakeStore();
    const page = await openPage(store);
    const line = begun("a1");
    let looks = 0;
    page.before = (call, key) => (call === "list" && key.startsWith("spend/") && ++looks <= 3 ? new Promise((resolve) => setTimeout(resolve, 60)) : undefined);
    const first = page.spend.end(over(line));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await Promise.all([first, page.spend.end(over(line, { outcome: "discarded" }))]);
    expect(lineIn(await kept(store), "a1").map(({ outcome }) => outcome)).toEqual(["discarded"]);
  });

  test("a line ended in its place is ended there again by a page that takes the call over once more", async () => {
    fakeClock();
    const store = new FakeStore();
    const [a, b] = [await openPage(store), await openPage(store)];
    const line = begun("a1");
    await a.spend.begin(line);
    await a.spend.end(over(line));
    // Nothing in the sums of the key names it any more: its page closed before it ended its turn.
    await b.spend.end(over(line, { cost: 0.5 }));
    const keys = await kept(store);
    expect(keys).toHaveLength(1);
    expect(lineIn(keys, "a1").map(({ cost }) => cost)).toEqual([0.5]);
  });

  test("an end taken over and the beginning page's own write to the same key at the same time keep both", async () => {
    fakeClock();
    const store = new FakeStore();
    const [a, b] = [await openPage(store), await openPage(store)];
    const [one, two] = [begun("a1"), begun("a2")];
    await a.spend.begin(one);
    await Promise.all([b.spend.end(over(one)), a.spend.begin(two)]);
    const keys = await kept(store);
    expect(keys).toHaveLength(1);
    expect([lineIn(keys, "a1")[0].outcome, lineIn(keys, "a2")[0].outcome]).toEqual(["whole", "running"]);
  });

  test("a beginning that lands after its end changes nothing", async () => {
    fakeClock();
    const store = new FakeStore();
    const page = await openPage(store);
    const line = begun("a1");
    await page.spend.end(over(line));
    await page.spend.begin(line);
    expect(lineIn(await kept(store), "a1").map(({ outcome }) => outcome)).toEqual(["whole"]);
  });

  test("a beginning that comes after its end writes nothing, or the next end would go to the copy it left", LONG, async () => {
    fakeClock();
    const store = new FakeStore();
    const page = await openPage(store);
    // Up to where the next line is the last its key takes.
    for (let n = 0; ; n++) {
      const line = begun(`c${n}`);
      await page.spend.begin(line);
      await page.spend.end(over(line));
      const [{ root }] = await kept(store);
      if (page.kv.sizeOf(root) + 2 * LINE_MAX > DAY_MOST - 700) break;
    }
    const line = begun("a1");
    await page.spend.end(over(line));
    await page.spend.begin(begun("a2"));
    page.calls.length = 0;
    await page.spend.begin(line);
    expect(callsTo(page, "set")).toBe(0);
    await page.spend.end(over(line, { outcome: "discarded" }));
    expect(lineIn(await kept(store), "a1").map(({ outcome }) => outcome)).toEqual(["discarded"]);
  });

  test("an end that did not find its line writes it here and names it taken, and the running copy that lands later counts nowhere", async () => {
    fakeClock();
    const store = new FakeStore();
    const [a, b] = [await openPage(store), await openPage(store)];
    const line = begun("a1");
    vi.setSystemTime(START + 90_000);
    await b.spend.end(over(line));
    await a.spend.begin(line);
    const keys = await kept(store);
    expect(keys.map(({ root }) => [root.lines.a1.outcome, root.taken]).sort()).toEqual([["running", []], ["whole", ["a1"]]]);
    expect(await counted(store)).toBe(1);
    expect(linesIn(keys.map(({ root }) => root), { server: Date.now() + 5 * HOUR, device: 0 }).map(({ outcome }) => outcome)).toEqual(["whole"]);
    // And its own page, back, ends it where it was ended.
    await a.spend.end(over(line, { cost: 0.5 }));
    expect((await kept(store)).flatMap(({ root }) => (root.lines.a1.outcome === "running" ? [] : [root.lines.a1.cost]))).toEqual([0.5]);
  });

  test.each([
    ["its device awake", () => {}],
    ["its device asleep, its monotonic clock stopped", (page: Page) => void (page.host.monoLost += 90_000)],
    ["its device's clock set back", (page: Page) => void (page.host.skew -= 90_000)],
  ])("a beginning that was long to land, %s, is looked for like any other: another page may have ended its call meanwhile", async (_, meanwhile) => {
    fakeClock();
    const store = new FakeStore();
    const [a, b] = [await openPage(store), await openPage(store)];
    const line = begun("a1");
    let wake!: () => void;
    const woken = new Promise<void>((resolve) => (wake = resolve));
    a.before = (call, key) => (call === "set" && key.startsWith("spend/") ? woken : undefined);
    const beginning = a.spend.begin(line);
    await new Promise((resolve) => setTimeout(resolve, 20));
    vi.setSystemTime(START + 90_000);
    meanwhile(a);
    await b.spend.end(over(line));
    wake();
    await beginning;
    await a.spend.end(over(line, { outcome: "stopped" }));
    const keys = await kept(store);
    expect(keys).toHaveLength(2);
    expect(await counted(store)).toBe(1);
    expect(lineIn(keys, "a1").map(({ outcome }) => outcome).sort()).toEqual(["running", "stopped"]);
  });

  test.each([["2026-12-04", "a day behind"], ["2026-12-06", "a day ahead"]])("a line of %s is found from a device that is on another day, %s", async (day) => {
    fakeClock();
    const store = new FakeStore();
    const [a, b] = [await openPage(store), await openPage(store)];
    await a.spend.begin(begun("a1", { day }));
    await b.spend.end(over(begun("a1")));
    expect((await kept(store)).map(({ root }) => [root.day, root.lines.a1.outcome, root.lines.a1.day])).toEqual([[day, "whole", day]]);
  });

  test("an end says the line it leaves: its own, the one that stood before it, or none", async () => {
    fakeClock();
    const store = new FakeStore();
    const [a, b] = [await openPage(store), await openPage(store)];
    const [whole, left, gone] = [begun("whole"), begun("left"), begun("gone")];
    for (const line of [whole, left, gone]) await a.spend.begin(line);
    // With what its beginning had that its end does not know.
    expect(await a.spend.end(over(whole, { price_in: null, price_out: null, price_source: null, cost: null, cost_source: "none" })))
      .toMatchObject({ id: "whole", outcome: "whole", price_in: 250, cost: 0.3 });
    expect(await b.spend.end(over(whole, { cost: 9 }), { over: true, first: true })).toMatchObject({ id: "whole", cost: 0.3 });
    expect(await b.spend.end(over(left, { cost: 9 }), { over: true, first: true })).toMatchObject({ id: "left", cost: 9 });
    // Found nowhere, and written here.
    expect(await b.spend.end(over(begun("late")))).toMatchObject({ id: "late", cost: 0.25 });
    expect(await b.spend.end(over(begun("never")), { over: true, begun: true })).toBeNull();
    await b.spend.clear(null);
    expect(await a.spend.end(over(whole))).toBeNull();
  });

  test("an end the storage does not take leaves none that its page can tell", async () => {
    fakeClock();
    hurried();
    const page = await openPage(new FakeStore());
    page.before = (call, key) => {
      if (call === "set" && key.startsWith("spend/")) page.host.failNext("set", "quota_exceeded");
    };
    expect(await page.spend.end(over(begun("a1")))).toBeNull();
  });

  test("a line of weeks ago is found by a page that takes its call over today", async () => {
    fakeClock(START - 40 * 24 * HOUR);
    const store = new FakeStore();
    const a = await openPage(store);
    const line = begun("a1");
    await a.spend.begin(line);
    vi.setSystemTime(START);
    const b = await openPage(store);
    await b.spend.end(over(line));
    expect((await kept(store)).map(({ root }) => root.lines.a1.outcome)).toEqual(["whole"]);
    // Three months of keys, and not a listing a day.
    expect(b.calls.filter(({ call }) => call === "list").map(({ key }) => key)).toEqual(["spend/2026-10-", "spend/2026-11-", "spend/2026-12-"]);
  });

  test("looked for by a listing of three days, not of a month, when it began today", async () => {
    fakeClock();
    const page = await openPage(new FakeStore());
    await page.spend.end(over(begun("a1")));
    expect(page.calls.filter(({ call, key }) => call === "list" && key.startsWith("spend/")).map(({ key }) => key))
      .toEqual(["spend/2026-12-04/", "spend/2026-12-05/", "spend/2026-12-06/"]);
  });

  test("an end asked for while its beginning is on its way waits for it, and looks for nothing", async () => {
    const page = await openPage(new FakeStore());
    await page.clock.serverTime();
    await page.spend.begin(begun("a0"));
    await page.kv.idle();
    page.calls.length = 0;
    const line = begun("a1");
    void page.spend.begin(line);
    await page.spend.end(over(line));
    expect([callsTo(page, "set"), callsTo(page, "get"), callsTo(page, "list")]).toEqual([2, 0, 0]);
  });

  test("an end leaves the names, the card and the beginning as they are kept, forgotten or claimed meanwhile", async () => {
    fakeClock();
    const store = new FakeStore();
    const [a, b] = [await openPage(store), await openPage(store)];
    const told = begun("a1");
    const draft = begun("a2", { purpose: "card", conversation_id: null, conversation_title: null, card_id: null, card_name: null, card_kind: null, job_id: "job-1" });
    for (const line of [told, draft]) await a.spend.begin(line);
    const { server_at } = lineIn(await kept(store), "a1")[0];
    expect(await b.spend.forget("conversation", "convo-1", NOBODY)).toBe(1);
    expect(await b.spend.claim(["job-1"], "card-9", "Mira", "scenario")).toBe(1);
    for (const line of [told, draft]) await a.spend.end(over(line, { started_at: "2020-01-01T00:00:00.000+00:00" }));
    const keys = await kept(store);
    expect(lineIn(keys, "a1")[0]).toMatchObject({ outcome: "whole", conversation_title: null, card_name: "Serana", server_at, started_at: told.started_at });
    expect(lineIn(keys, "a2")[0]).toMatchObject({ outcome: "whole", card_id: "card-9", card_name: "Mira", card_kind: "scenario" });
  });
});

describe("an end only where it is wanted", () => {
  const exact = { tokens_in: 2_091, tokens_out: 83, cost: 0.31, cost_source: "reported" } as const;
  const guess = { tokens_in: 1_900, tokens_out: 60, tokens_source: "estimated", cost: 0.27, outcome: "stopped" } as const;

  test.each([["ended in its place", true], ["ended where it was not found", false]])("asked for if nobody has ended the call, it leaves the one another page wrote: %s", async (_, inPlace) => {
    fakeClock();
    const store = new FakeStore();
    const [a, b] = [await openPage(store), await openPage(store)];
    const line = begun("a1");
    if (inPlace) await a.spend.begin(line);
    await a.spend.end(over(line, exact));
    const before = await kept(store);
    await b.spend.end(over(line, guess), { over: true, first: true });
    expect(await kept(store)).toEqual(before);
    expect(lineIn(before, "a1").map(({ cost }) => cost)).toEqual([0.31]);
  });

  test("and it ends one that nobody has, whose beginning is kept or found nowhere", async () => {
    fakeClock();
    const store = new FakeStore();
    const [a, b] = [await openPage(store), await openPage(store)];
    await a.spend.begin(begun("a1"));
    for (const id of ["a1", "a2"]) await b.spend.end(over(begun(id), guess), { over: true, first: true });
    const keys = await kept(store);
    expect(["a1", "a2"].map((id) => lineIn(keys, id).map(({ outcome }) => outcome))).toEqual([["stopped"], ["stopped"]]);
  });

  test("nor does it take the place of one its own page wrote, or still has to write", async () => {
    fakeClock();
    hurried();
    const store = new FakeStore();
    const page = await openPage(store);
    const line = begun("a1");
    await page.spend.begin(line);
    page.before = (call, key) => {
      if (call === "set" && key.startsWith("spend/")) page.host.failNext("set", "invalid_path");
    };
    await page.spend.end(over(line, exact));
    expect(lineIn(await kept(store), "a1").map(({ outcome }) => outcome)).toEqual(["running"]);
    page.before = null;
    await page.spend.end(over(line, guess), { first: true });
    await page.spend.begin(begun("a2"));
    await page.kv.idle();
    expect(lineIn(await kept(store), "a1").map(({ cost }) => cost)).toEqual([0.31]);
    await page.spend.end(over(line, guess), { first: true });
    expect(lineIn(await kept(store), "a1").map(({ cost }) => cost)).toEqual([0.31]);
  });

  test("nor of one written between its look for the line and its own write, the beginning having landed since", async () => {
    slowClock();
    const store = new FakeStore();
    const [a, b] = [await openPage(store), await openPage(store)];
    const line = begun("a1");
    const gates = { begin: () => {}, look: () => {} };
    const held = { begin: new Promise<void>((resolve) => (gates.begin = resolve)), look: new Promise<void>((resolve) => (gates.look = resolve)) };
    a.before = (call, key) => (call === "set" && key.startsWith("spend/") ? held.begin : undefined);
    void a.spend.begin(line);
    await settled();
    // It looks for its line before that has landed: nowhere, and is told so a moment later.
    a.host.afterCall = (call, key) => (call === "list" && key.startsWith("spend/") ? held.look : undefined);
    void a.spend.end(over(line, guess), { first: true });
    await pass(61_000);
    expect(a.calls.filter(({ call, key }) => call === "list" && key.startsWith("spend/"))).toHaveLength(3);
    gates.begin();
    await settled();
    await b.spend.end(over(line, exact), { over: true });
    const before = await kept(store);
    expect(lineIn(before, "a1").map(({ cost }) => cost)).toEqual([0.31]);
    gates.look();
    await pass(5_000);
    expect(await kept(store)).toEqual(before);
  });

  test("asked for only where the call began, it adds no line for one found nowhere", async () => {
    fakeClock();
    const store = new FakeStore();
    const [a, b] = [await openPage(store), await openPage(store)];
    await a.spend.begin(begun("a1"));
    for (const id of ["a1", "a2"]) await b.spend.end(over(begun(id), { outcome: "refused", cost: 0, cost_source: "none" }), { over: true, begun: true });
    const keys = await kept(store);
    expect(keys.map(({ root }) => Object.keys(root.lines))).toEqual([["a1"]]);
    expect(lineIn(keys, "a1").map(({ outcome }) => outcome)).toEqual(["refused"]);
  });

  test("and left so for want of its beginning, the call can still be ended once that has landed", async () => {
    fakeClock();
    const store = new FakeStore();
    const [a, b] = [await openPage(store), await openPage(store)];
    const line = begun("a1");
    await b.spend.end(over(line, { outcome: "refused", cost: 0, cost_source: "none" }), { over: true, begun: true });
    await a.spend.begin(line);
    await b.spend.end(over(line, guess), { over: true, first: true });
    expect((await kept(store)).map(({ root }) => [root.lines.a1.outcome, root.taken])).toEqual([["stopped", []]]);
  });
});

describe("answers lost and a storage that fails", () => {
  test("a write whose answer was lost is one line", async () => {
    hurried();
    const store = new FakeStore();
    const page = await openPage(store);
    const line = begun("a1");
    page.before = (call, key) => {
      if (call === "set" && key.startsWith("spend/") && page.calls.filter((c) => c.call === "set" && c.key === key).length % 2) {
        page.host.failNext("set", "transport", { applied: true });
      }
    };
    await page.spend.begin(line);
    await page.spend.end(over(line));
    const keys = await kept(store);
    expect(keys.map(({ root }) => [root.lines.a1.outcome, root.taken])).toEqual([["whole", []]]);
  });

  test("an end that could not be written goes with the page's next write, and nothing here ever rejects", async () => {
    hurried();
    const store = new FakeStore();
    const page = await openPage(store);
    const [one, two] = [begun("a1"), begun("a2")];
    await page.spend.begin(one);
    let down = true;
    page.before = (call) => {
      if (down) page.host.failNext(call, "transport");
    };
    await expect(page.spend.end(over(one))).resolves.toBeNull();
    await expect(page.spend.begin(begun("a3"))).resolves.toBeUndefined();
    expect(lineIn(await kept(store), "a1")[0].outcome).toBe("running");
    down = false;
    await page.spend.begin(two);
    await page.kv.idle();
    expect(lineIn(await kept(store), "a1")[0]).toMatchObject({ outcome: "whole", cost: 0.25 });
  });

  test("an end refused by a storage that comes back is written without waiting for another write", async () => {
    hurried();
    const store = new FakeStore();
    const page = await openPage(store);
    const line = begun("a1");
    await page.spend.begin(line);
    let failures = 0;
    page.before = (call, key) => {
      // As many as one try of a write takes before it gives up, and a few of the next.
      if (call === "set" && key.startsWith("spend/") && ++failures <= 8) page.host.failNext("set", "transport");
    };
    await page.spend.end(over(line));
    expect(lineIn(await kept(store), "a1")[0].outcome).toBe("whole");
  });

  /** A page whose storage refuses every call until `back` is called; the end of its call then given up. */
  async function owing(more: { online?: EventTarget; page?: EventTarget } = {}) {
    slowClock();
    if (more.online) vi.stubGlobal("addEventListener", more.online.addEventListener.bind(more.online));
    if (more.page) vi.stubGlobal("document", more.page);
    const store = new FakeStore();
    const page = await openPage(store);
    const line = begun("a1");
    await page.spend.begin(line);
    await settled();
    let down = true;
    page.before = (call) => {
      if (down) page.host.failNext(call, "transport");
    };
    let ending: Promise<Line | null> | null = page.spend.end(over(line));
    void ending.then(() => (ending = null));
    while (ending) await pass(1_000);
    expect(lineIn(await kept(store), "a1")[0].outcome).toBe("running");
    expect(page.spend.owes()).toBe(true);
    const calls = page.calls.length;
    down = false;
    return { store, page, made: () => page.calls.length - calls, written: async () => lineIn(await kept(store), "a1")[0].outcome };
  }

  test("an end the storage would not take is tried again on its own while it is owed, with no other write, and then no more", async () => {
    const { page, made, written } = await owing();
    await pass(10_000);
    expect(made()).toBe(0);
    await pass(15_000);
    expect(await written()).toBe("whole");
    expect(page.spend.owes()).toBe(false);
    // Nothing more is owed: no timer of it is left in the page.
    await pass(60_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  test.each(["online", "visible"] as const)("an end the storage would not take is tried again as soon as the page is %s again", async (back) => {
    const [online, shown] = [new EventTarget(), Object.assign(new EventTarget(), { visibilityState: "hidden" })];
    const { written } = await owing({ online, page: shown });
    await pass(1_000);
    expect(await written()).toBe("running");
    if (back === "online") online.dispatchEvent(new Event("online"));
    else {
      shown.visibilityState = "visible";
      shown.dispatchEvent(new Event("visibilitychange"));
    }
    await pass(2_000);
    expect(await written()).toBe("whole");
  });

  test("an end refused thirty times on the timer, twenty seconds apart, is tried on it no more, but still as the page comes back", async () => {
    const online = new EventTarget();
    const { page, written } = await owing({ online });
    let down = true;
    page.before = (call) => {
      if (down) page.host.failNext(call, "transport");
    };
    await pass(12 * 60_000);
    expect(vi.getTimerCount()).toBe(0);
    const calls = page.calls.length;
    await pass(10 * 60_000);
    expect(page.calls.length).toBe(calls);
    down = false;
    online.dispatchEvent(new Event("online"));
    await pass(2_000);
    expect(await written()).toBe("whole");
  });

  /** The small listings the timer's tries ask the storage for, one each. */
  const tries = (page: Page) => page.calls.filter(({ call, key }) => call === "list" && key === "meta/").length;

  test("the timer tries an end given up exactly thirty times, each a small listing, and none after", LONG, async () => {
    const { page } = await owing();
    page.before = (call) => page.host.failNext(call, "transport");
    const before = tries(page);
    await pass(12 * 60_000);
    expect(tries(page) - before).toBe(30);
    await pass(30 * 60_000);
    expect(tries(page) - before).toBe(30);
  });

  test("an end given up after the timer stopped trying starts it again: both are written by it once the storage answers", LONG, async () => {
    const { store, page } = await owing();
    let down = true;
    page.before = (call) => {
      if (down) page.host.failNext(call, "transport");
    };
    await pass(12 * 60_000);
    expect(vi.getTimerCount()).toBe(0);
    const line = begun("a2");
    void page.spend.begin(line);
    await pass(15_000);
    let ending: Promise<Line | null> | null = page.spend.end(over(line));
    void ending.then(() => (ending = null));
    while (ending) await pass(1_000);
    down = false;
    await pass(25_000);
    expect((await kept(store)).flatMap(({ root }) => Object.values(root.lines).map(({ id, outcome }) => `${id}:${outcome}`)).sort())
      .toEqual(["a1:whole", "a2:whole"]);
    expect(page.spend.owes()).toBe(false);
  });

  test("an end owed goes with a clear made elsewhere after its call ended, as it would have had it landed", async () => {
    const { store, page, written } = await owing();
    await pass(10_000);
    const other = await openPage(store);
    // Its call ended nine seconds after it began, at the start.
    expect(Date.now()).toBeGreaterThan(START + 9_000);
    await other.spend.clear(null);
    expect(await written()).toBe("running");
    await pass(25_000);
    expect(lineIn(await kept(store), "a1")).toEqual([]);
    expect(page.spend.owes()).toBe(false);
    await pass(2 * HOUR);
    expect(await counted(store)).toBe(0);
  });

  test("and so it does when a clear of other days was noted after that clear of everything", async () => {
    const { store, page, written } = await owing();
    const { day } = lineIn(await kept(store), "a1")[0];
    await pass(10_000);
    const other = await openPage(store);
    await other.spend.clear(null);
    await pass(1_000);
    await other.spend.clear(daysAfter(day, -3));
    expect(await written()).toBe("running");
    await pass(25_000);
    expect(lineIn(await kept(store), "a1")).toEqual([]);
    expect(page.spend.owes()).toBe(false);
    await pass(2 * HOUR);
    expect(await counted(store)).toBe(0);
  });

  test("nor does an end owed whose refusal the host could not date: a clear noted since may have come before it", async () => {
    slowClock();
    const store = new FakeStore();
    const page = await openPage(store);
    // Its beginning dated already, the page never asked the host's time: it cannot when the storage refuses all.
    const line = begun("a1", { server_at: "2026-12-05T10:00:00.000000" });
    await page.spend.begin(line);
    await settled();
    let down = true;
    page.before = (call) => {
      if (down) page.host.failNext(call, "transport");
    };
    let ending: Promise<Line | null> | null = page.spend.end(over(line));
    void ending.then(() => (ending = null));
    while (ending) await pass(1_000);
    expect(page.spend.owes()).toBe(true);
    await (await openPage(store)).spend.clear(null);
    expect(lineIn(await kept(store), "a1").map(({ outcome }) => outcome)).toEqual(["running"]);
    down = false;
    await pass(25_000);
    expect(lineIn(await kept(store), "a1").map(({ outcome }) => outcome)).toEqual(["whole"]);
    expect(page.spend.owes()).toBe(false);
  });

  test("but an end owed of a call still under way as that clear was made stays, and counts", async () => {
    slowClock();
    const store = new FakeStore();
    const page = await openPage(store);
    const line = begun("a1");
    await page.spend.begin(line);
    await settled();
    await (await openPage(store)).spend.clear(null);
    let down = true;
    page.before = (call) => {
      if (down) page.host.failNext(call, "transport");
    };
    vi.setSystemTime(Date.parse(over(line).ended_at!));
    let ending: Promise<Line | null> | null = page.spend.end(over(line));
    void ending.then(() => (ending = null));
    while (ending) await pass(1_000);
    expect(page.spend.owes()).toBe(true);
    down = false;
    await pass(25_000);
    expect(lineIn(await kept(store), "a1")[0].outcome).toBe("whole");
    expect(await counted(store)).toBe(1);
  });

  test("nor one whose line is nowhere yet, its beginning still on its way: that would land after it, and count an hour on", async () => {
    slowClock();
    const store = new FakeStore();
    const page = await openPage(store);
    const line = begun("a1");
    hang(page, "set", (key) => key.startsWith("spend/"));
    void page.spend.begin(line);
    await settled();
    let down = true;
    page.before = (call) => {
      if (down) page.host.failNext(call, "transport");
    };
    let ending: Promise<Line | null> | null = page.spend.end(over(line));
    void ending.then(() => (ending = null));
    while (ending) await pass(1_000);
    expect(page.spend.owes()).toBe(true);
    await (await openPage(store)).spend.clear(null);
    down = false;
    // Its key held by the beginning that hangs, it goes under another of the page's within a minute.
    await pass(2 * 60_000);
    expect(lineIn(await kept(store), "a1").map(({ outcome }) => outcome)).toEqual(["whole"]);
  });

  test("an end owed of a call taken over, found nowhere before a clear was made, is written once it can be: that clear took none of it", async () => {
    slowClock();
    const store = new FakeStore();
    const first = await openPage(store);
    const line = begun("a1");
    // Its page put nothing down that ever landed: its beginning hangs, and the page goes.
    hang(first, "set", (key) => key.startsWith("spend/"));
    void first.spend.begin(line);
    await settled();
    const page = await openPage(store);
    await page.clock.serverTime();
    let down = true;
    page.before = (call) => {
      if (down && call === "set") page.host.failNext(call, "transport");
    };
    let ending: Promise<Line | null> | null = page.spend.end(over(line), { over: true });
    void ending.then(() => (ending = null));
    while (ending) await pass(1_000);
    expect(page.spend.owes()).toBe(true);
    await (await openPage(store)).spend.clear(null);
    down = false;
    await pass(25_000);
    expect(lineIn(await kept(store), "a1").map(({ outcome }) => outcome)).toEqual(["whole"]);
  });

  test("but a call ended, then cleared, stays cleared when another page takes it over whose storage refuses at first to say what the clears noted", async () => {
    slowClock();
    const store = new FakeStore();
    const [first, clearer] = [await openPage(store), await openPage(store)];
    const line = begun("a1");
    await first.spend.begin(line);
    await first.spend.end(over(line));
    await pass(60_000);
    await clearer.spend.clear(null);
    expect(lineIn(await kept(store), "a1")).toEqual([]);
    const taker = await openPage(store);
    let refused = 0;
    taker.before = (call, key) => {
      if (call === "get" && key === "meta/spending" && ++refused <= 6) taker.host.failNext(call, "transport");
    };
    let ending: Promise<Line | null> | null = taker.spend.end(over(line, { outcome: "stopped" }), { over: true });
    void ending.then(() => (ending = null));
    while (ending) await pass(1_000);
    await pass(2 * 60_000);
    expect(refused).toBeGreaterThan(6);
    expect(taker.spend.owes()).toBe(false);
    expect(lineIn(await kept(store), "a1")).toEqual([]);
    expect(await counted(store)).toBe(0);
  });

  test.each([0, -3])("nor one refused after everything was cleared, whatever clear of other days is noted next (the days before %i days from its own)", async (days) => {
    slowClock();
    const store = new FakeStore();
    const page = await openPage(store);
    const line = begun("a1");
    await page.spend.begin(line);
    await settled();
    const other = await openPage(store);
    await other.spend.clear(null);
    await pass(1_000);
    let down = true;
    page.before = (call) => {
      if (down) page.host.failNext(call, "transport");
    };
    vi.setSystemTime(Date.parse(over(line).ended_at!));
    let ending: Promise<Line | null> | null = page.spend.end(over(line));
    void ending.then(() => (ending = null));
    while (ending) await pass(1_000);
    await other.spend.clear(daysAfter(line.day, days));
    expect(store.peek("meta/spending")).toHaveProperty("all_server_at");
    down = false;
    await pass(25_000);
    expect(lineIn(await kept(store), "a1").map(({ outcome }) => outcome)).toEqual(["whole"]);
    expect(await counted(store)).toBe(1);
  });

  test("nor does one go with a clear of the days before its own, made since, though everything was cleared before it ended", async () => {
    slowClock();
    const store = new FakeStore();
    const page = await openPage(store);
    const line = begun("a1");
    await page.spend.begin(line);
    await settled();
    const other = await openPage(store);
    await other.spend.clear(null);
    let down = true;
    page.before = (call) => {
      if (down) page.host.failNext(call, "transport");
    };
    vi.setSystemTime(Date.parse(over(line).ended_at!));
    let ending: Promise<Line | null> | null = page.spend.end(over(line));
    void ending.then(() => (ending = null));
    while (ending) await pass(1_000);
    await other.spend.clear(line.day);
    down = false;
    await pass(25_000);
    expect(lineIn(await kept(store), "a1")[0].outcome).toBe("whole");
  });

  test.each(["timer", "online"] as const)("a try of the %s on a link still cut is one call of the storage, which nothing answers", async (by) => {
    const online = new EventTarget();
    const { page } = await owing({ online });
    page.before = (call) => page.host.failNext(call, "transport");
    await pass(5_000);
    const calls = page.calls.length;
    if (by === "online") online.dispatchEvent(new Event("online"));
    await pass(by === "online" ? 2_000 : 16_000);
    expect(page.calls.length - calls).toBe(1);
  });

  test("a page that owes no end keeps no timer for it", async () => {
    slowClock();
    const page = await openPage(new FakeStore());
    const line = begun("a1");
    await page.spend.begin(line);
    await page.spend.end(over(line));
    await pass(60_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("a key whose creation nobody answered takes no more lines: it may still land, over whatever is there", async () => {
    hurried();
    const store = new FakeStore();
    const page = await openPage(store);
    const [one, two] = [begun("a1"), begun("a2")];
    page.before = (call, key) => {
      if (call === "set" && key.startsWith("spend/")) page.host.failNext("set", "transport");
    };
    await page.spend.begin(one);
    const first = page.calls.find(({ call, key }) => call === "set" && key.startsWith("spend/"))!.key;
    page.before = null;
    await page.spend.begin(two);
    await page.spend.end(over(one));
    const keys = await kept(store);
    expect(keys.map(({ root }) => Object.keys(root.lines).sort())).toEqual([["a1", "a2"]]);
    expect(keys[0].key).not.toBe(first);
  });
});

describe("a write given up that lands after all", () => {
  /** The writes of Spending that nobody answers, as many as `most`, kept to land later. */
  function lose(page: Page, most: number) {
    const { storage } = page.host;
    const set = storage.set;
    const lost: Parameters<typeof set>[0][] = [];
    storage.set = (a) => {
      if (!a.key.startsWith("spend/") || lost.length === most) return set(a);
      lost.push(structuredClone(a));
      return Promise.reject(new Error("No answer."));
    };
    return lost;
  }

  test("an end asked for before its beginning, its first write landing last, is one line", async () => {
    const store = new FakeStore();
    const page = await openPage(store);
    await page.clock.serverTime();
    const lost = lose(page, 1);
    const line = begun("a1");
    const ending = page.spend.end(over(line));
    await new Promise((resolve) => setTimeout(resolve, 600));
    // The price has come: its beginning goes, while its end waits to be tried again.
    await page.spend.begin(line);
    await ending;
    const ended = async () => lineIn(await kept(store), "a1").filter(({ outcome }) => outcome !== "running");
    expect(await ended()).toHaveLength(1);
    await new FakeHost(store).storage.set(lost[0]);
    expect(await counted(store)).toBe(1);
    expect(await ended()).toHaveLength(1);
  });

  test("a beginning and an end nobody answered, both landing late, are one line", async () => {
    const store = new FakeStore();
    const page = await openPage(store);
    await page.clock.serverTime();
    const lost = lose(page, 2);
    const line = begun("a1");
    void page.spend.begin(line);
    const ending = page.spend.end(over(line));
    await vi.waitFor(() => expect(lost).toHaveLength(2));
    // The beginning lands while its end waits to be tried again: it is not ended in its place.
    await new FakeHost(store).storage.set(lost[0]);
    await ending;
    await new FakeHost(store).storage.set(lost[1]);
    expect(await counted(store)).toBe(1);
    expect(lineIn(await kept(store), "a1").filter(({ outcome }) => outcome !== "running")).toHaveLength(1);
  });

  test("nor is it ended a second time in the place of its beginning when that one is found among the lines", async () => {
    const store = new FakeStore();
    const page = await openPage(store);
    await page.clock.serverTime();
    const lost = lose(page, 2);
    const [line, other] = [begun("a1"), begun("a2")];
    void page.spend.begin(line);
    const ending = page.spend.end(over(line));
    await vi.waitFor(() => expect(lost).toHaveLength(2));
    const { key, value } = lost[0];
    const root = value as DayRoot;
    // With a call of its conversation that ended, and no sums: its lines are read.
    await new FakeHost(store).storage.set({ key, value: { ...root, lines: { ...root.lines, a2: over(other) } }, metadata: sumsOf({ ...root, lines: { a2: over(other) } }) as never });
    await ending;
    await new FakeHost(store).storage.set(lost[1]);
    expect(lineIn(await kept(store), "a1").filter(({ outcome }) => outcome !== "running")).toHaveLength(1);
  });
});

describe("a storage that does not answer", () => {
  /** A call made and ended, then what is kept of it as time goes. */
  async function made(page: Page, id: string) {
    const line = begun(id);
    void page.spend.begin(line);
    await pass(3_000);
    void page.spend.end(over(line));
  }

  test.each([["set", (key: string) => key === "meta/clock"], ["list", (key: string) => key === "meta/clock"]] as const)(
    "a call is kept within a minute though the host's time never comes (%s)", async (call, which) => {
      slowClock();
      const store = new FakeStore();
      const page = await openPage(store);
      hang(page, call, which);
      await made(page, "a1");
      await pass(57_000);
      expect(lineIn(await kept(store), "a1")[0]).toMatchObject({ outcome: "whole", server_at: null });
    });

  test("a call whose beginning is never answered is kept under another key within two minutes of its end", async () => {
    slowClock();
    const store = new FakeStore();
    const page = await openPage(store);
    await page.clock.serverTime();
    hang(page, "set", (key) => key.startsWith("spend/"));
    await made(page, "a1");
    await pass(117_000);
    expect(lineIn(await kept(store), "a1").map(({ outcome }) => outcome)).toEqual(["whole"]);
  });

  test("an end that went elsewhere does not go as well where it had waited, though its beginning landed there meanwhile", async () => {
    slowClock();
    const store = new FakeStore();
    const page = await openPage(store);
    await page.clock.serverTime();
    const { storage } = page.host;
    const set = storage.set;
    let first = true;
    storage.set = (a) => {
      if (!first || !a.key.startsWith("spend/")) return set(a);
      first = false;
      // Once its end has looked for it, and waits behind it.
      setTimeout(() => void new FakeHost(store).storage.set(structuredClone(a)), 70_000);
      return new Promise(() => {});
    };
    await made(page, "a1");
    await pass(30 * 60_000);
    expect(lineIn(await kept(store), "a1").map(({ outcome }) => outcome).sort()).toEqual(["running", "whole"]);
  });

  test("the calls of a page whose key is never answered are kept under another within two minutes", async () => {
    slowClock();
    const store = new FakeStore();
    const page = await openPage(store);
    await page.clock.serverTime();
    hang(page, "set", (key) => key.startsWith("spend/"));
    for (const id of ["a1", "a2", "a3"]) await made(page, id);
    await pass(111_000);
    const keys = await kept(store);
    expect(keys).toHaveLength(1);
    expect(Object.values(keys[0].root.lines).map(({ id, outcome }) => [id, outcome]).sort()).toEqual([["a1", "whole"], ["a2", "whole"], ["a3", "whole"]]);
    // The next one goes there at once.
    await made(page, "a4");
    await pass(1_000);
    expect(lineIn(await kept(store), "a4")[0].outcome).toBe("whole");
    // Once the first is given up, nothing that waited behind it goes after all.
    await pass(25 * 60_000);
    expect((await kept(store)).map(({ key }) => key)).toEqual([keys[0].key]);
  });

  test("a storage that answers nothing is asked a few things for a call, however long it lasts", async () => {
    slowClock();
    const page = await openPage(new FakeStore());
    await page.clock.serverTime();
    page.before = () => new Promise(() => {});
    page.calls.length = 0;
    await made(page, "a1");
    await pass(15 * 60_000);
    // Its key read before it is made, then the three days its end looks for it in.
    expect(page.calls.map(({ call }) => call)).toEqual(["get", "list", "list", "list"]);
  });

  /** A page that has put a call down, whose next write of its key is never answered. */
  async function held() {
    slowClock();
    const store = new FakeStore();
    const page = await openPage(store);
    await page.clock.serverTime();
    await page.spend.begin(begun("a1"));
    await page.kv.idle();
    hang(page, "set", (key) => key.startsWith("spend/"));
    void page.spend.begin(begun("a2"));
    await settled();
    return { store, page };
  }

  test("the end of a call whose key is held goes elsewhere within a minute, and is counted once", async () => {
    const { store, page } = await held();
    void page.spend.end(over(begun("a1")));
    await pass(50_000);
    const keys = await kept(store);
    expect(lineIn(keys, "a1").map(({ outcome }) => outcome).sort()).toEqual(["running", "whole"]);
    expect(keys.flatMap(({ root }) => root.taken)).toEqual(["a1"]);
    expect(await counted(store)).toBe(1);
    // The calls that follow go there too.
    void page.spend.begin(begun("a3"));
    await pass(1_000);
    expect(lineIn(await kept(store), "a3")).toHaveLength(1);
  });

  test("but waits for its turn once another page ended the call there", async () => {
    const { store, page } = await held();
    await (await openPage(store)).spend.end(over(begun("a1")), { over: true });
    void page.spend.end(over(begun("a1"), { cost: 0.5 }));
    await pass(10 * 60_000);
    expect(lineIn(await kept(store), "a1").map(({ cost }) => cost)).toEqual([0.25]);
    await pass(15 * 60_000);
    expect(lineIn(await kept(store), "a1").map(({ cost }) => cost)).toEqual([0.5]);
  });

  test("and waits too to end a call it takes over, which its own page ends there without a look", async () => {
    const { store, page } = await held();
    const other = await openPage(store);
    const theirs = begun("b1");
    await other.spend.begin(theirs);
    const [{ key }] = (await kept(store)).filter(({ root }) => root.lines.b1);
    hang(page, "set", (each) => each === key);
    // A name taken away from it: the write of the other page's key that nobody answers.
    void page.spend.forget("conversation", "convo-1", NOBODY).catch(() => {});
    await pass(12_000);
    void page.spend.end(over(theirs), { over: true });
    await pass(5 * 60_000);
    await other.spend.end(over(theirs));
    await pass(30 * 60_000);
    expect(lineIn(await kept(store), "b1").map(({ outcome }) => outcome)).toEqual(["whole"]);
  });

  test("nor does an end go elsewhere once it was sent to its place with no answer: it may land there", async () => {
    slowClock();
    const store = new FakeStore();
    const page = await openPage(store);
    await page.clock.serverTime();
    for (const id of ["a1", "a2"]) await page.spend.begin(begun(id));
    await page.kv.idle();
    const { storage } = page.host;
    const set = storage.set;
    const lost: Parameters<typeof set>[0][] = [];
    storage.set = (a) => {
      if (!a.key.startsWith("spend/") || lost.length > 6) return set(a);
      lost.push(structuredClone(a));
      // Every try of the first end is refused at once; the write that comes next hangs.
      return lost.length === 7 ? new Promise(() => {}) : Promise.reject(new Error("No answer."));
    };
    void page.spend.end(over(begun("a1")));
    while (lost.length < 6) await pass(100);
    void page.spend.end(over(begun("a2")));
    await pass(5 * 60_000);
    // The last of those tries lands, its key unchanged since.
    await new FakeHost(store).storage.set(lost[5]).catch(() => {});
    await pass(45 * 60_000);
    expect(lineIn(await kept(store), "a1").filter(({ outcome }) => outcome !== "running")).toHaveLength(1);
  });

  test.each([
    ["forget", (page: Page) => page.spend.forget("conversation", "convo-1", NOBODY)],
    ["claim", (page: Page) => page.spend.claim(["job-1"], "card-9", "Mira", "character")],
    ["clear", (page: Page) => page.spend.clear(null)],
    ["clear, a call under way beside it", (page: Page) => page.spend.clear(null)],
  ] as const)("what needs a key that is held says so within a minute (%s)", async (what, ask) => {
    slowClock();
    const store = new FakeStore();
    const page = await openPage(store);
    await page.clock.serverTime();
    const draft = begun("a1", { purpose: "card", card_id: null, card_name: null, card_kind: null, job_id: "job-1" });
    await page.spend.begin(draft);
    await page.spend.end(over(draft));
    if (what.includes("under way")) await page.spend.begin(begun("a0"));
    await page.kv.idle();
    hang(page, "set", (key) => key.startsWith("spend/"));
    void page.spend.begin(begun("a2"));
    await settled();
    let failure: unknown = null;
    void ask(page).catch((error: unknown) => (failure = error));
    await pass(45_000);
    expect(failure).toMatchObject({ kind: "network" });
  });

  test("a clear refused for a key that is held leaves no copy of a call that it took elsewhere", async () => {
    const { store, page } = await held();
    void page.spend.end(over(begun("a1")));
    await pass(50_000);
    await expect(Promise.all([page.spend.clear(null), pass(45_000)])).rejects.toMatchObject({ kind: "network" });
    // Once the key is free again.
    await pass(25 * 60_000);
    expect(await page.spend.clear(null)).toBe(1);
    expect(lineIn(await kept(store), "a1")).toEqual([]);
  });

  test("a host whose time never comes holds back neither a clear nor a reading", async () => {
    slowClock();
    const store = new FakeStore();
    const page = await openPage(store);
    await page.spend.begin(begun("a1"));
    await page.spend.end(over(begun("a1")));
    await page.kv.idle();
    const other = await openPage(store);
    await other.kv.read("meta/schema");
    hang(other, "set", (key) => key === "meta/clock");
    const [clocks, cleared] = [vi.fn(), vi.fn()];
    void other.spend.clocks().then(clocks);
    void other.spend.clear(null).then(cleared);
    await pass(15_000);
    expect(clocks).toHaveBeenCalledWith(expect.objectContaining({ server: null }));
    expect(cleared).toHaveBeenCalledWith(1);
  });

  test("a name is taken away though a beginning never lands", async () => {
    slowClock();
    const store = new FakeStore();
    const page = await openPage(store);
    await page.clock.serverTime();
    await page.spend.begin(begun("a0"));
    hang(page, "set", (key) => key.startsWith("spend/"));
    // Of another day: the write that hangs does not hold the key the name is taken from.
    void page.spend.begin(begun("a1", { day: "2026-12-04" }));
    await settled();
    let changed: number | null = null;
    void page.spend.forget("conversation", "convo-1", NOBODY).then((n) => (changed = n));
    await pass(12_000);
    expect(changed).toBe(1);
    expect(lineIn(await kept(store), "a0")[0].conversation_title).toBeNull();
  });

  test("a storage that refuses everything is given up, not asked again and again under new keys", async () => {
    slowClock();
    const page = await openPage(new FakeStore());
    await page.kv.read("meta/schema");
    page.before = (call) => page.host.failNext(call, "transport");
    let done = false;
    void page.spend.begin(begun("a1")).then(() => (done = true));
    await pass(90_000);
    expect(done).toBe(true);
    expect(new Set(page.calls.filter(({ key }) => key.startsWith("spend/")).map(({ key }) => key)).size).toBe(1);
  });
});

test("an end nobody answered is tried again under the same key, where it may still land", async () => {
  hurried();
  const store = new FakeStore();
  const page = await openPage(store);
  const line = begun("a1");
  // Its first write hangs, and lands once its page has given it up and tried again.
  const { storage } = page.host;
  const set = storage.set;
  let hung: Parameters<typeof set>[0] | null = null;
  let failing = true;
  storage.set = (a) => {
    if (!a.key.startsWith("spend/") || !failing) return set(a);
    hung ??= a;
    return Promise.reject(new Error("No answer."));
  };
  await page.spend.end(over(line));
  failing = false;
  await page.spend.begin(begun("a2"));
  await page.kv.idle();
  await new FakeHost(store).storage.set(hung!);
  const keys = await kept(store);
  expect(lineIn(keys, "a1").map(({ outcome }) => outcome)).toEqual(["whole"]);
  expect(lineIn(keys, "a2")).toHaveLength(1);
});

describe("what a clear, a forget and a claim write", () => {
  /** Two days of one page: the first over; of the second, one call over and one still under way. */
  async function twoDays() {
    fakeClock();
    const store = new FakeStore();
    const page = await openPage(store);
    const lines = {
      old: begun("old", { day: "2026-12-04" }), done: begun("done"), under: begun("under"),
    };
    for (const line of Object.values(lines)) await page.spend.begin(line);
    await page.spend.end(over(lines.old));
    await page.spend.end(over(lines.done));
    await page.kv.idle();
    return { store, page, lines };
  }

  test("a clear takes the calls that are over, leaves one under way as it is kept, and counts from now on", async () => {
    const { store, lines } = await twoDays();
    const before = lineIn(await kept(store), "under")[0];
    vi.setSystemTime(START + 60_000);
    const other = await openPage(store);
    expect(await other.spend.clear(null)).toBe(2);
    const keys = await kept(store);
    expect(keys.map(({ root }) => root.lines)).toEqual([{ under: before }]);
    expect(store.peek("meta/spending")).toMatchObject({ since: instant(START + 60_000) });
    await other.spend.end(over(lines.under));
    expect(await counted(store)).toBe(1);
  });

  test("a clear that is refused says so once nothing of it is on its way any more", async () => {
    slowClock();
    const store = new FakeStore();
    const page = await openPage(store);
    const { storage } = new FakeHost(store);
    for (const day of ["2026-12-01", "2026-12-02", "2026-12-03"]) {
      const root: DayRoot = { day, w: "seeded", lines: { [day]: over(begun(day, { day })) }, taken: [] };
      await storage.set({ key: `spend/${day}/seeded`, value: root, metadata: sumsOf(root) });
    }
    const days: number[] = [];
    page.before = async (call, key) => {
      if (call !== "delete" || !key.startsWith("spend/")) return;
      // The first is refused at once, the others take a while.
      if (days.push(Date.now()) === 1) page.host.failNext("delete", "quota_exceeded");
      else await new Promise((resolve) => setTimeout(resolve, 5_000));
    };
    let left: number | null = null;
    const going = page.spend.clear(null).catch(async () => (left = (await kept(store)).length));
    await pass(2_000);
    expect(left).toBeNull();
    await pass(5_000);
    await going;
    expect(left).toBe(1);
  });

  test("a clear of the days before one leaves that day whole", async () => {
    const { store, page } = await twoDays();
    expect(await page.spend.clear("2026-12-05")).toBe(1);
    expect((await kept(store)).map(({ root }) => Object.keys(root.lines).sort())).toEqual([["done", "under"]]);
  });

  test("a clear takes a call left running too long, and counts it", async () => {
    const { store } = await twoDays();
    vi.setSystemTime(START + 2 * HOUR);
    const other = await openPage(store);
    expect(await other.spend.clear(null)).toBe(3);
    expect(await kept(store)).toEqual([]);
  });

  test("an end that comes while a key is being cleared is not lost with it", async () => {
    const { store, page } = await twoDays();
    const ahead = begun("ahead", { day: "2026-12-04" });
    const other = await openPage(store);
    vi.setSystemTime(START + 60_000);
    let since: unknown;
    other.before = async (call) => {
      if (call !== "delete") return;
      other.before = null;
      since = store.peek("meta/spending");
      // Between the listing and the deletion.
      await page.spend.begin(ahead);
    };
    expect(await other.spend.clear("2026-12-05")).toBe(1);
    expect((await kept(store)).map(({ root }) => Object.keys(root.lines).sort())).toEqual([["ahead"], ["done", "under"]]);
    // Said before anything goes, for a page that would take over a call it no longer finds.
    expect(since).toMatchObject({ since: instant(START + 60_000) });
  });

  test("a clear takes with a call the copy of it left running elsewhere, and does not count it", async () => {
    fakeClock();
    const store = new FakeStore();
    const [a, b] = [await openPage(store), await openPage(store)];
    const [line, under] = [begun("a1"), begun("a2")];
    await b.spend.end(over(line));
    for (const each of [line, under]) await a.spend.begin(each);
    expect(await b.spend.clear(null)).toBe(1);
    expect((await kept(store)).map(({ root }) => Object.keys(root.lines))).toEqual([["a2"]]);
    expect(await counted(store)).toBe(1);
  });

  test("a clear takes a call left running too long beside one still under way in the same key", async () => {
    fakeClock();
    const store = new FakeStore();
    const page = await openPage(store);
    await page.spend.begin(begun("old"));
    vi.setSystemTime(START + 2 * HOUR);
    await page.spend.begin(begun("young"));
    expect(await (await openPage(store)).spend.clear(null)).toBe(1);
    expect((await kept(store)).map(({ root }) => Object.keys(root.lines))).toEqual([["young"]]);
  });

  test("a copy alone in its key, hours later, goes with the call it is a copy of, and is not counted", async () => {
    fakeClock();
    const store = new FakeStore();
    const [a, b] = [await openPage(store), await openPage(store)];
    await b.spend.end(over(begun("a1")));
    await a.spend.begin(begun("a1"));
    vi.setSystemTime(START + 2 * HOUR);
    expect(await (await openPage(store)).spend.clear(null)).toBe(1);
    expect(await kept(store)).toEqual([]);
  });

  test("a call cleared does not come back when its page ends it once more", async () => {
    const { store, page, lines } = await twoDays();
    expect(await page.spend.clear(null)).toBe(2);
    for (const line of [lines.old, lines.done, lines.under]) await page.spend.end(over(line, { outcome: "discarded" }));
    await page.kv.idle();
    expect((await kept(store)).flatMap(({ root }) => Object.values(root.lines).map(({ id, outcome }) => [id, outcome]))).toEqual([["under", "discarded"]]);
  });

  test("nor when another page takes it over the next day, ended or left running too long", async () => {
    const { store, lines } = await twoDays();
    vi.setSystemTime(START + 20 * HOUR);
    const other = await openPage(store);
    expect(await other.spend.clear(null)).toBe(3);
    vi.setSystemTime(START + 24 * HOUR);
    for (const line of [lines.done, lines.under]) await other.spend.end(over(line), { over: true });
    expect(await kept(store)).toEqual([]);
    // One that began after the clear is written, wherever its beginning went.
    const later = begun("later");
    await other.spend.end(over(later), { over: true });
    expect(lineIn(await kept(store), "later").map(({ outcome }) => outcome)).toEqual(["whole"]);
  });

  test("a call taken over is left nowhere only by a clear that took the calls of its day, since it began", async () => {
    fakeClock();
    const store = new FakeStore();
    const other = await openPage(store);
    const takenOver = async (id: string, some: Partial<Line> = {}) => {
      const line = begun(id, some);
      vi.setSystemTime(Date.now() + 60_000);
      await other.spend.end(over(line), { over: true });
      return lineIn(await kept(store), id).length;
    };
    // Counting began after it did; nothing was cleared.
    const early = begun("early");
    vi.setSystemTime(START + 60_000);
    await other.spend.begin(begun("first"));
    await other.kv.idle();
    await other.spend.end(over(early), { over: true });
    expect(lineIn(await kept(store), "early")).toHaveLength(1);
    // The days before one were cleared, then those before an earlier one.
    const [yesterday, today] = [begun("yesterday", { day: "2026-12-04" }), begun("today")];
    for (const before of ["2026-12-05", "2026-12-01"]) {
      vi.setSystemTime(Date.now() + 60_000);
      await other.spend.clear(before);
    }
    for (const line of [yesterday, today]) await other.spend.end(over(line), { over: true });
    expect([lineIn(await kept(store), "yesterday").length, lineIn(await kept(store), "today").length]).toEqual([0, 1]);
    expect(await takenOver("after", { day: "2026-12-04" })).toBe(1);
    // Then everything, and the days before one again: the first still holds.
    const last = begun("last");
    vi.setSystemTime(Date.now() + 60_000);
    await other.spend.clear(null);
    await other.spend.clear("2026-12-01");
    await other.spend.end(over(last), { over: true });
    expect((await kept(store)).map(({ root }) => Object.keys(root.lines))).toEqual([["first"]]);
  });

  test.each([90_000, 5 * 60_000, 2 * HOUR, 48 * HOUR].flatMap((skew) => [[skew, "everything"], [skew, "the days before the next"]] as const))(
    "a call of a device %i ms ahead, ended then cleared of %s, is left nowhere by a page on time that takes it over: by the host's clock, the clear came after its page was last heard of",
    async (skew, what) => {
      fakeClock();
      const store = new FakeStore();
      const first = await openPage(store, { skew });
      const line = begun("y", {}, Date.now() + skew);
      await first.spend.begin(line);
      await first.spend.end(over(line));
      await first.kv.idle();
      // When the root of its turn was last written, as the page that takes the turn over reads it.
      const alive = Date.now();
      vi.setSystemTime(Date.now() + 60_000);
      expect(await (await openPage(store)).spend.clear(what === "everything" ? null : daysAfter(line.day, 1))).toBe(1);
      vi.setSystemTime(Date.now() + 60_000);
      await (await openPage(store)).spend.end(over(line, { outcome: "stopped" }), { over: true, alive });
      expect(await kept(store)).toEqual([]);
    },
  );

  test.each([-30 * 60_000, -2 * HOUR])(
    "a call of a device %i ms behind, begun ten minutes after everything was cleared and never put down, is written by the page that takes it over, though a clear of the days before an earlier day was noted since",
    async (skew) => {
      fakeClock();
      const store = new FakeStore();
      await (await openPage(store)).spend.clear(null);
      vi.setSystemTime(Date.now() + 10 * 60_000);
      // Its page went before anything of it landed.
      const line = begun("z", {}, Date.now() + skew);
      const alive = Date.now() + 5_000;
      vi.setSystemTime(Date.now() + 30_000);
      await (await openPage(store)).spend.clear(daysAfter(line.day, -3));
      vi.setSystemTime(Date.now() + 60_000);
      await (await openPage(store)).spend.end(over(line, { outcome: "stopped" }), { over: true, alive });
      expect(lineIn(await kept(store), "z").map(({ outcome }) => outcome)).toEqual(["stopped"]);
    },
  );

  test.each([-30 * 60_000, -2 * HOUR])(
    "and so it is after two clears of other days: the second keeps the host's date of the clear of everything (%i ms behind)",
    async (skew) => {
      fakeClock();
      const store = new FakeStore();
      await (await openPage(store)).spend.clear(null);
      vi.setSystemTime(Date.now() + 10 * 60_000);
      const line = begun("z", {}, Date.now() + skew);
      const alive = Date.now() + 5_000;
      for (const days of [-3, -2]) {
        vi.setSystemTime(Date.now() + 30_000);
        await (await openPage(store)).spend.clear(daysAfter(line.day, days));
      }
      vi.setSystemTime(Date.now() + 60_000);
      await (await openPage(store)).spend.end(over(line, { outcome: "stopped" }), { over: true, alive });
      expect(lineIn(await kept(store), "z").map(({ outcome }) => outcome)).toEqual(["stopped"]);
    },
  );

  test.each([90_000, 2 * HOUR, -2 * HOUR])(
    "a call of a device %i ms off, ended then cleared of everything, stays nowhere when a clear of other days was noted after, as another page takes it over",
    async (skew) => {
      fakeClock();
      const store = new FakeStore();
      const first = await openPage(store, { skew });
      const line = begun("y", {}, Date.now() + skew);
      await first.spend.begin(line);
      await first.spend.end(over(line));
      await first.kv.idle();
      const alive = Date.now();
      vi.setSystemTime(Date.now() + 60_000);
      expect(await (await openPage(store)).spend.clear(null)).toBe(1);
      vi.setSystemTime(Date.now() + 30_000);
      await (await openPage(store)).spend.clear(daysAfter(line.day, -3));
      vi.setSystemTime(Date.now() + 60_000);
      await (await openPage(store)).spend.end(over(line, { outcome: "stopped" }), { over: true, alive });
      expect(await kept(store)).toEqual([]);
    },
  );

  test("a clear of other days that reads the note as another clear of everything lands keeps no date of the one before", async () => {
    fakeClock();
    const store = new FakeStore();
    await (await openPage(store)).spend.clear(null);
    vi.setSystemTime(Date.now() + 10 * 60_000);
    // A call of a device behind, ended, then everything cleared again while a clear of other days was being noted.
    const first = await openPage(store, { skew: -2 * HOUR });
    const line = begun("y", {}, Date.now() - 2 * HOUR);
    await first.spend.begin(line);
    await first.spend.end(over(line));
    await first.kv.idle();
    const alive = Date.now();
    vi.setSystemTime(Date.now() + 60_000);
    const [late, again] = [await openPage(store), await openPage(store)];
    let cleared = false;
    late.before = async (call, key) => {
      if (call !== "set" || key !== "meta/spending" || cleared) return;
      cleared = true;
      vi.setSystemTime(Date.now() + 1_000);
      expect(await again.spend.clear(null)).toBe(1);
    };
    await late.spend.clear(daysAfter(line.day, -3));
    expect(cleared).toBe(true);
    expect(store.peek("meta/spending")).not.toHaveProperty("all_server_at");
    vi.setSystemTime(Date.now() + 60_000);
    await (await openPage(store)).spend.end(over(line, { outcome: "stopped" }), { over: true, alive });
    expect(await kept(store)).toEqual([]);
  });

  test("nor does a clear of other days whose listing of the note and reading of it part, another clear of everything landing in between", async () => {
    fakeClock();
    const store = new FakeStore();
    const [first, again, late] = [await openPage(store), await openPage(store), await openPage(store)];
    await first.spend.clear(null);
    vi.setSystemTime(Date.now() + 10 * 60_000);
    let cleared = false;
    late.before = async (call, key) => {
      if (call !== "get" || key !== "meta/spending" || cleared) return;
      cleared = true;
      vi.setSystemTime(Date.now() + 1_000);
      await again.spend.clear(null);
      vi.setSystemTime(Date.now() + 1_000);
    };
    await late.spend.clear("2026-11-01");
    expect(cleared).toBe(true);
    expect(late.calls.filter(({ key }) => key === "meta/spending").map(({ call }) => call).slice(0, 2)).toEqual(["list", "get"]);
    expect(store.peek("meta/spending")).not.toHaveProperty("all_server_at");
  });

  test("a note written before the host's date of a clear of everything was kept still reads: that clear is judged by the devices' clocks", async () => {
    fakeClock();
    const store = new FakeStore();
    const at = (ms: number) => instant(START + ms);
    // Everything cleared at ten, then the days before the first of December, as a page of before wrote it.
    await new FakeHost(store).storage.set({
      key: "meta/spending", value: { since: at(60_000), all: at(0), part: { at: at(60_000), before: "2026-12-01" } },
    });
    vi.setSystemTime(START + 2 * 60_000);
    const taker = await openPage(store);
    const [before, after] = [begun("before", {}, START - 60_000), begun("after", {}, START + 30_000)];
    for (const line of [before, after]) await taker.spend.end(over(line, { outcome: "stopped" }), { over: true, alive: START - 5 * 60_000 });
    expect([lineIn(await kept(store), "before").length, lineIn(await kept(store), "after").length]).toEqual([0, 1]);
  });

  test("a call taken over, its line never put down, is written though a clear of the days before its own was noted since its page was last heard of", async () => {
    fakeClock();
    const store = new FakeStore();
    // Its page went before anything of it landed.
    const line = begun("w");
    const alive = Date.now() + 5_000;
    vi.setSystemTime(Date.now() + 60_000);
    await (await openPage(store)).spend.clear(line.day);
    vi.setSystemTime(Date.now() + 60_000);
    await (await openPage(store)).spend.end(over(line, { outcome: "stopped" }), { over: true, alive });
    expect(lineIn(await kept(store), "w").map(({ outcome }) => outcome)).toEqual(["stopped"]);
  });

  test.each([-90_000, -2 * HOUR, -48 * HOUR])("a call of a device %i ms behind, begun after everything was cleared, its line never put down, is written by the page that takes it over", async (skew) => {
    fakeClock();
    const store = new FakeStore();
    await (await openPage(store)).spend.clear(null);
    vi.setSystemTime(Date.now() + 60_000);
    // Its page went before anything of it landed.
    const line = begun("z", {}, Date.now() + skew);
    const alive = Date.now() + 5_000;
    vi.setSystemTime(Date.now() + 70_000);
    await (await openPage(store)).spend.end(over(line, { outcome: "stopped" }), { over: true, alive });
    expect(lineIn(await kept(store), "z").map(({ outcome }) => outcome)).toEqual(["stopped"]);
  });

  test("and is ended once its beginning lands, though it came after that clear", async () => {
    slowClock();
    const store = new FakeStore();
    const [asleep, other] = [await openPage(store), await openPage(store)];
    let wakes = () => {};
    const sleep = new Promise<void>((resolve) => (wakes = resolve));
    asleep.before = (call, key) => (call === "set" && key.startsWith("spend/") ? sleep : undefined);
    const line = begun("late");
    const begins = asleep.spend.begin(line);
    await pass(60_000);
    const takenOver = async () => {
      const ends = other.spend.end(over(line), { over: true, first: true });
      await pass(20_000);
      return ends;
    };
    const clears = other.spend.clear("2026-12-06");
    await pass(5_000);
    await clears;
    expect(await takenOver()).toBeNull();
    expect(await kept(store)).toEqual([]);
    wakes();
    await pass(5_000);
    await begins;
    expect(await takenOver()).toMatchObject({ id: "late", outcome: "whole" });
    expect(lineIn(await kept(store), "late").map(({ outcome }) => outcome)).toEqual(["whole"]);
  });

  test("a call under way that a device whose clock is wrong cleared as too old is counted once it ends", async () => {
    fakeClock();
    const store = new FakeStore();
    const page = await openPage(store);
    // The host's time could not be told: its device alone says when it began.
    page.before = (call, key) => {
      if (call === "list" && key === "meta/clock") page.host.failNext("list", "invalid_path");
    };
    const line = begun("a1");
    await page.spend.begin(line);
    page.before = null;
    expect(await (await openPage(store, { skew: 2 * HOUR })).spend.clear(null)).toBe(1);
    await page.spend.end(over(line));
    expect(lineIn(await kept(store), "a1").map(({ outcome }) => outcome)).toEqual(["whole"]);
  });

  test("a call whose beginning never landed, ended then cleared, does not come back when its page ends it once more", async () => {
    hurried();
    const store = new FakeStore();
    const page = await openPage(store);
    const line = begun("a1");
    let down = true;
    page.before = (call, key) => {
      if (down && call === "set" && key.startsWith("spend/")) page.host.failNext("set", "transport");
    };
    await page.spend.begin(line);
    down = false;
    await page.spend.end(over(line));
    expect(await page.spend.clear(null)).toBe(1);
    await page.spend.end(over(line, { outcome: "discarded" }));
    expect(await kept(store)).toEqual([]);
  });

  test("a call under way that could not be put down is written by its page, though everything was cleared meanwhile", async () => {
    hurried();
    const store = new FakeStore();
    const page = await openPage(store);
    const line = begun("a1");
    let down = true;
    page.before = (call, key) => {
      if (down && call === "set" && key.startsWith("spend/")) page.host.failNext("set", "transport");
    };
    await page.spend.begin(line);
    down = false;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await page.spend.clear(null);
    await page.spend.end(over(line));
    expect(lineIn(await kept(store), "a1").map(({ outcome }) => outcome)).toEqual(["whole"]);
  });

  test("a name taken away, or given, before a call could be put down is so on its line once it is", async () => {
    hurried();
    const store = new FakeStore();
    const page = await openPage(store);
    const draft = begun("a2", { purpose: "card", conversation_id: null, conversation_title: null, card_id: null, card_name: null, card_kind: null, job_id: "job-1" });
    const lines = [begun("a1"), draft];
    let down = true;
    page.before = (call, key) => {
      if (down && call === "set" && key.startsWith("spend/")) page.host.failNext("set", "transport");
    };
    for (const line of lines) await page.spend.begin(line);
    down = false;
    expect(await page.spend.forget("conversation", "convo-1", NOBODY)).toBe(0);
    expect(await page.spend.claim(["job-1"], "card-9", "Mira", "scenario")).toBe(0);
    for (const line of lines) await page.spend.end(over(line));
    // A call that began after keeps the name it copied.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await page.spend.begin(begun("a3"));
    const keys = await kept(store);
    expect(lineIn(keys, "a1")[0].conversation_title).toBeNull();
    expect(lineIn(keys, "a2")[0]).toMatchObject({ card_id: "card-9", card_name: "Mira" });
    expect(lineIn(keys, "a3")[0].conversation_title).toBe("At the inn");
  });

  test("a beginning sent before a name is taken away, and landing long after, loses it with its end", async () => {
    slowClock();
    const store = new FakeStore();
    const page = await openPage(store);
    await page.clock.serverTime();
    let go!: () => void;
    const gate = new Promise<void>((resolve) => (go = resolve));
    page.before = (call, key) => (call === "set" && key.startsWith("spend/") ? gate : undefined);
    const line = begun("a1");
    const beginning = page.spend.begin(line);
    await settled();
    page.before = null;
    const forgetting = page.spend.forget("conversation", "convo-1", NOBODY);
    await pass(12_000);
    expect(await forgetting).toBe(0);
    go();
    await beginning;
    await page.spend.end(over(line));
    expect(lineIn(await kept(store), "a1").map(({ conversation_title }) => conversation_title)).toEqual([null]);
  });

  test("an end written as a name is being taken away does not come with it", async () => {
    const store = new FakeStore();
    const page = await openPage(store);
    const { storage } = page.host;
    const list = storage.list;
    const line = begun("a1");
    let ending: Promise<unknown> | undefined;
    // Between what is listed and what is rewritten.
    storage.list = async (a) => {
      const got = await list(a);
      if (a.prefix === "spend/") await (ending ??= page.spend.end(over(line)));
      return got;
    };
    await page.spend.forget("conversation", "convo-1", NOBODY);
    expect(lineIn(await kept(store), "a1").map(({ conversation_title }) => conversation_title)).toEqual([null]);
  });

  test("a name that could not be taken away stays on the lines written after", async () => {
    hurried();
    const store = new FakeStore();
    const page = await openPage(store);
    const line = begun("a1");
    page.before = (call, key) => {
      if (call === "list" && key === "spend/") page.host.failNext("list", "transport");
    };
    await expect(page.spend.forget("conversation", "convo-1", NOBODY)).rejects.toMatchObject({ kind: "network" });
    await page.spend.end(over(line));
    expect(lineIn(await kept(store), "a1")[0].conversation_title).toBe("At the inn");
  });

  test("a name is taken away from a storage with no byte to spare, however short it was", async () => {
    fakeClock();
    const store = new FakeStore();
    const page = await openPage(store);
    const days = Array.from({ length: 25 }, (_, n) => `2026-11-${String(n + 1).padStart(2, "0")}`);
    for (const day of days) {
      const line = begun(`of-${day}`, { day, conversation_title: "Bo", card_name: "X" });
      await page.spend.begin(line);
      await page.spend.end(over(line));
    }
    await page.kv.idle();
    const weigh = async () => JSON.stringify(await metasOf(store)).length;
    const [total, sums] = [store.total(), await weigh()];
    store.quota = total;
    // Each key weighs as much at most, its sums counted too.
    expect(await page.spend.forget("conversation", "convo-1", NOBODY)).toBe(25);
    expect(await page.spend.forget("card", "card-1", NOBODY)).toBe(25);
    expect((await kept(store)).flatMap(({ root }) => Object.values(root.lines)).map(({ conversation_title, card_name }) => [conversation_title, card_name]))
      .toEqual(days.map(() => [null, null]));
    expect(store.total()).toBeLessThanOrEqual(total);
    expect(store.total() + await weigh()).toBeLessThanOrEqual(total + sums);
  });

  test("a clear is not refused by a storage exactly full: a key it takes whole, with no call under way, goes before it is noted", async () => {
    const { store, page, lines } = await twoDays();
    store.quota = store.total();
    vi.setSystemTime(START + 60_000);
    page.calls.length = 0;
    expect(await page.spend.clear(null)).toBe(2);
    expect((await kept(store)).map(({ root }) => Object.keys(root.lines))).toEqual([["under"]]);
    expect(store.peek("meta/spending")).toMatchObject({ since: instant(START + 60_000), all: instant(START + 60_000) });
    // The old day first, whole; then the note; then the day that holds the call under way.
    const did = page.calls.filter(({ call, key }) => call !== "get" && call !== "list" && key !== "meta/clock").map(({ call, key }) => `${call} ${key.split("/").slice(0, 2).join("/")}`);
    expect(did).toEqual(["set meta/spending", "delete spend/2026-12-04", "set meta/spending", "set spend/2026-12-05"]);
    await page.spend.end(over(lines.under));
    expect(await counted(store)).toBe(1);
  });

  test("but is, with nothing gone, when each of its keys holds a call under way, or the end of one left running elsewhere", async () => {
    fakeClock();
    const store = new FakeStore();
    const [a, b] = [await openPage(store), await openPage(store)];
    // A call whose end went elsewhere than its beginning: alone, the copy would count again.
    const [copy, ends] = [begun("copy"), over(begun("copy"))];
    await a.spend.begin(copy);
    const { storage } = new FakeHost(store);
    const root: DayRoot = { day: copy.day, w: "end", lines: { copy: ends }, taken: ["copy"] };
    await storage.set({ key: `spend/${copy.day}/end`, value: root, metadata: sumsOf(root) });
    await a.kv.idle();
    store.quota = store.total();
    const before = await kept(store);
    await expect(b.spend.clear(null)).rejects.toMatchObject({ kind: "storage_full" });
    expect(await kept(store)).toEqual(before);
    // Any other refusal stands at once.
    store.quota = null;
    b.before = (call, key) => {
      if (call === "set" && key === "meta/spending") b.host.failNext("set", "invalid_value");
    };
    await b.spend.end(over(begun("whole", { day: "2026-12-04" })));
    const withOne = await kept(store);
    await expect(b.spend.clear(null)).rejects.toThrow();
    expect(await kept(store)).toEqual(withOne);
    // Nor is a day it leaves taken for it.
    b.before = null;
    store.quota = store.total();
    await expect(b.spend.clear("2026-12-04")).rejects.toMatchObject({ kind: "storage_full" });
    expect(await kept(store)).toEqual(withOne);
  });

  test("a clear that is refused waits for what went with it before it says so, and a few seconds at most for one nobody answers", async () => {
    slowClock();
    const store = new FakeStore();
    const page = await openPage(store);
    const days = ["2026-12-01", "2026-12-02", "2026-12-03"];
    for (const day of days) {
      const ends = page.spend.end(over(begun(`of-${day}`, { day })));
      await pass(2_000);
      await ends;
    }
    const key = (day: string) => (asked: string) => asked.startsWith(`spend/${day}/`);
    const clearRefused = async (after: number) => {
      let said: unknown = null;
      page.spend.clear(null).catch((error: unknown) => (said = error));
      await pass(after);
      return said;
    };
    // One day is refused at once; another goes two seconds later.
    page.before = (call, asked) => {
      if (call !== "delete") return;
      if (key("2026-12-01")(asked)) page.host.failNext("delete", "quota_exceeded");
      if (key("2026-12-02")(asked)) return new Promise((resolve) => setTimeout(resolve, 2_000));
    };
    expect(await clearRefused(1_000)).toBeNull();
    await pass(3_000);
    expect((await kept(store)).map(({ root }) => root.day)).toEqual(["2026-12-01"]);
    // Nobody answers for the other: the refusal is said all the same.
    const again = page.spend.end(over(begun("more", { day: "2026-12-03" })));
    await pass(2_000);
    await again;
    hang(page, "delete", key("2026-12-03"));
    expect(await clearRefused(8_000)).toMatchObject({ kind: "storage_full" });
  });

  test("a page keeps in memory none of the keys of others it took a name from", async () => {
    fakeClock();
    const store = new FakeStore();
    const [a, b] = [await openPage(store), await openPage(store)];
    await a.spend.begin(begun("a1"));
    expect(await b.spend.forget("conversation", "convo-1", NOBODY)).toBe(1);
    b.calls.length = 0;
    await b.kv.readListed((await kept(store))[0].key);
    expect(callsTo(b, "get")).toBe(1);
  });

  test("a key nobody can read, with sums or without, keeps nothing else from being counted, renamed, ended or cleared", async () => {
    const { store, page, lines } = await twoDays();
    const { storage } = new FakeHost(store);
    await storage.set({ key: "spend/2026-12-04/bad", value: { nothing: 1 } });
    await storage.set({ key: "spend/2026-12-05/bad", value: { nothing: 1 }, metadata: { ...sumsOf({ day: "2026-12-05", w: "bad", lines: { gone: begun("gone"), other: over(begun("other")) }, taken: [] }) } as never });
    const days = await page.spend.listPeriod(null, "");
    expect(days.map(({ key }) => key).filter((key) => key.endsWith("bad"))).toEqual(["spend/2026-12-05/bad"]);
    expect((await page.spend.readDays(days)).flatMap((root) => Object.keys(root.lines)).sort()).toEqual(["done", "old", "under"]);
    expect(await page.spend.forget("conversation", "convo-1", NOBODY)).toBe(3);
    const other = await openPage(store);
    await other.spend.end(over(lines.under), { over: true });
    await other.spend.end(over(begun("gone")), { over: true });
    const metas = (await other.spend.listPeriod(null, "")).map(({ meta }) => meta);
    expect(totalFromMeta(metas, { days: "all", today: "2026-12-31" }, { server: START + 5 * HOUR, device: START + 5 * HOUR }).calls).toBe(5);
    expect(await other.spend.clear("2026-12-05")).toBe(1);
    expect((await kept(store)).map(({ key }) => key).filter((key) => key.endsWith("bad"))).toEqual(["spend/2026-12-05/bad"]);
    await other.spend.clear(null);
    expect(await kept(store)).toEqual([]);
  });

  test("a key nobody can read whose sums say that a call is under way is cleared like any other", async () => {
    const { store, page } = await twoDays();
    const sums = sumsOf({ day: "2026-12-05", w: "bad", lines: { b1: begun("b1") }, taken: [] });
    await new FakeHost(store).storage.set({ key: "spend/2026-12-05/bad", value: { nothing: 1 }, metadata: sums as never });
    expect(await page.spend.clear(null)).toBe(2);
    expect((await kept(store)).map(({ root }) => Object.keys(root.lines))).toEqual([["under"]]);
  });

  test("forgetting a card forgets her conversations' titles too, on the calls of another page, and says how many it changed", async () => {
    fakeClock();
    const store = new FakeStore();
    const [a, b] = [await openPage(store), await openPage(store)];
    for (const line of [begun("hers"), begun("theirs", { conversation_id: "convo-2", card_id: "card-2", card_name: "Brelyna" })]) await a.spend.begin(line);
    // Under a key that names her conversation, and not her.
    await b.spend.begin(begun("asked", { card_id: "card-2", card_name: "Brelyna" }));
    const things = { conversations: new Map([["convo-1", { title: "At the inn", character_id: "card-1" }]]) };
    expect(await b.spend.forget("card", "card-1", things)).toBe(2);
    const keys = await kept(store);
    expect(["hers", "theirs", "asked"].map((id) => [lineIn(keys, id)[0].card_name, lineIn(keys, id)[0].conversation_title]))
      .toEqual([[null, null], ["Brelyna", "At the inn"], [null, null]]);
    expect(keys.map(({ meta }) => meta)).toEqual(keys.map(({ root }) => sumsOf(root)));
  });

  test("a name forgotten as its call begins does not come with its line", async () => {
    fakeClock();
    const store = new FakeStore();
    const page = await openPage(store);
    const beginning = page.spend.begin(begun("a1"));
    await page.spend.forget("conversation", "convo-1", NOBODY);
    await beginning;
    expect(lineIn(await kept(store), "a1")[0].conversation_title).toBeNull();
  });

  test("nor with one already sent when its name is taken away, though its page closes before its end", async () => {
    const store = new FakeStore();
    const page = await openPage(store);
    await page.clock.serverTime();
    let go!: () => void;
    const held = new Promise<void>((resolve) => (go = resolve));
    page.before = (call, key) => (call === "set" && key.startsWith("spend/") ? held : undefined);
    const beginning = page.spend.begin(begun("a1"));
    await vi.waitFor(() => expect(callsTo(page, "set")).toBe(1));
    page.before = null;
    const forgetting = page.spend.forget("conversation", "convo-1", NOBODY);
    setTimeout(go, 50);
    await Promise.all([beginning, forgetting]);
    expect(lineIn(await kept(store), "a1")[0].conversation_title).toBeNull();
  });

  test("a claimed card's name is cut like any other", async () => {
    fakeClock();
    const store = new FakeStore();
    const page = await openPage(store);
    const draft = begun("a1", { purpose: "card", conversation_id: null, conversation_title: null, card_id: null, card_name: null, card_kind: null, job_id: "job-1" });
    await page.spend.begin(draft);
    await page.spend.end(over(draft));
    expect((await metasOf(store))[0].jobs).toHaveLength(1);
    await page.spend.claim(["job-1"], "card-9", "M".repeat(1_000), "character");
    const [{ root, meta }] = await kept(store);
    expect(root.lines.a1.card_name).toBe("M".repeat(NAME_MAX));
    expect(meta.jobs).toEqual([]);
  });
});

describe("what is read", () => {
  test("a period is read by a listing a month, and no value", async () => {
    fakeClock(Date.UTC(2027, 0, 2, 10));
    const store = new FakeStore();
    const page = await openPage(store);
    for (const day of ["2026-11-30", "2026-12-04", "2027-01-02"]) {
      const line = begun(`of ${day}`, { day, started_at: `${day}T10:00:00.000+00:00` });
      await page.spend.begin(line);
      await page.spend.end(over(line));
    }
    const reader = await openPage(store);
    const listed = await reader.spend.listPeriod("2026-12-04", "2027-01-02");
    expect(listed.map(({ meta }) => meta.day)).toEqual(["2026-12-04", "2027-01-02"]);
    expect(reader.calls.filter(({ key }) => key.startsWith("spend/")).map(({ call, key }) => [call, key]))
      .toEqual([["list", "spend/2026-12-"], ["list", "spend/2027-01-"]]);
    expect((await reader.spend.listPeriod(null, "2027-01-02")).map(({ meta }) => meta.day)).toEqual(["2026-11-30", "2026-12-04", "2027-01-02"]);
    expect((await reader.spend.readDays(listed)).map(({ day, lines }) => [day, Object.keys(lines)])).toEqual([["2026-12-04", ["of 2026-12-04"]], ["2027-01-02", ["of 2027-01-02"]]]);
  });

  test("what a key's lines add up to is written as a listing of a year can carry it", () => {
    const at = (n: number) => `2026-12-05T1${n}:00:00.000+00:00`;
    const draft = { purpose: "card", conversation_id: null, conversation_title: null, card_id: null, card_name: null, card_kind: "scenario", job_id: "job-1" } as const;
    const lines = [
      // A conversation that has the id of its card: the names of each are its own.
      over(begun("1", { started_at: at(1), conversation_id: "same", card_id: "same" }), { cost: 0.1 }),
      over(begun("2", { started_at: at(2), conversation_id: "same", card_id: "same", attempt: 1, conversation_title: "At the sea", card_name: "Serana, older" }), { cost: 0.2, tokens_source: "estimated", tokens_reasoning: 40 }),
      over(begun("3", { started_at: at(3), ...draft }), { cost: 0.31, cost_source: "reported" }),
      begun("4", { started_at: at(0), ...draft, server_at: "2026-12-05T10:00:00.000000", card_kind: null }),
      over(begun("5", { started_at: at(4), conversation_id: null, card_id: null, purpose: "consolidation" }), { cost: null, cost_source: "none" }),
      over(begun("6", { started_at: at(5), conversation_id: "same", card_id: "same", conversation_title: "At the sea", card_name: "Serana, older" }), { outcome: "stopped" }),
    ];
    expect(sumsOf({ day: "2026-12-05", w: "0", lines: Object.fromEntries(lines.map((line) => [line.id, line])), taken: ["2"] })).toEqual({
      v: 1, day: "2026-12-05", first: at(1), last: at(5), oldest: at(0),
      ids: ["model-1", "job-1", "same", "same"],
      names: [[0, "Aurore", null], [2, "Serana, older", "character"], [3, "At the sea", "Serana, older"]],
      g: [
        [0, 0, 0, 2, 3, 0, 1, 2, 1, 2_000, 200, 40, 0.1 + 0.2, 0, 0.2, at(2), [-2.7755575615628914e-17, 0, 0]],
        [0, 5, 0, -1, -1, 3, 0, 1, 0, 1_000, 100, 0, 0.31, 0.31, 0, at(3)],
        [2, 4, 0, -1, -1, 0, 0, 1, 0, 1_000, 100, 0, 0, 0, 0, at(4)],
        // A reply cut off is a group of its own: a hundred replies are measured on whole ones.
        [0, 0, 0, 2, 3, 0, 0, 1, 0, 1_000, 100, 0, 0.25, 0, 0, at(5)],
      ],
      running: [["4", at(0), "2026-12-05T10:00:00.000000", 1_000, 250, 5, 0, -1, -1, 1, 0]],
      taken: ["2"], jobs: [1],
    });
  });

  test("a key listed without its sums is added up from its lines", async () => {
    fakeClock();
    const store = new FakeStore();
    const page = await openPage(store);
    const line = begun("a1");
    await page.spend.begin(line);
    await page.spend.end(over(line));
    const [{ key, root, meta }] = await kept(store);
    await new FakeHost(store).storage.set({ key, value: root });
    expect((await page.spend.listPeriod("2026-12-05", "2026-12-05"))[0].meta).toEqual(meta);
  });

  test("a running line is old by the server's time, whatever the device's clock says", async () => {
    fakeClock();
    const store = new FakeStore();
    store.ahead = -3 * HOUR;
    // Its device is two hours ahead, and the reader's a day behind.
    const page = await openPage(store, { skew: 2 * HOUR });
    await page.spend.begin(begun("a1", {}, START + 2 * HOUR));
    const reader = await openPage(store, { skew: -24 * HOUR });
    const total = async () => totalFromMeta((await reader.spend.listPeriod(null, "")).map(({ meta }) => meta), { days: "all", today: "2026-12-05" }, await reader.spend.clocks());
    vi.setSystemTime(START + HOUR - 5_000);
    expect((await total()).calls).toBe(0);
    vi.setSystemTime(START + HOUR + 5_000);
    expect(await total()).toMatchObject({ calls: 1, total: 0.25 });
  });

  test("a model only a call left running names is served like any other", () => {
    const line = begun("1", { day: "2026-12-05", started_at: "2026-12-05T10:00:00.000+00:00" });
    const metas = [sumsOf({ day: "2026-12-05", w: "0", lines: { 1: line }, taken: [] })];
    const { models } = summaryFromMeta(metas, NOBODY, periodOf("2026-12-05", "2026-12-05", { at: "", day: "2026-01-01" }), null, { server: null, device: START + 24 * HOUR });
    expect(models.map((model) => [model[1], model.at(-1)])).toEqual([["Aurore", false]]);
  });

  test("the name of a model is the one its latest call copied, or its own id, and none is deleted", () => {
    const at = (n: number) => ({ started_at: `2026-12-05T1${n}:00:00.000+00:00` });
    const lines = [begun("1", { model_name: "First", ...at(1) }), begun("2", { model_name: "Second", ...at(2) }), begun("3", { model_id: "maker/plain", model_name: null, ...at(0) })];
    const metas = [lines.slice(0, 1), lines.slice(1)].map((some, w) => sumsOf({ day: "2026-12-05", w: String(w), lines: Object.fromEntries(some.map((line) => [line.id, over(line)])), taken: [] }));
    for (const some of [metas, [...metas].reverse()]) {
      expect(Object.fromEntries(modelsServed(some))).toMatchObject({ "model-1": { name: "Second" }, "maker/plain": { name: "maker/plain" } });
      const { models } = summaryFromMeta(some, NOBODY, periodOf("2026-12-05", "2026-12-05", { at: "", day: "2026-01-01" }), null, { server: null, device: 0 });
      expect(models.map(([, name, service, , , , , , , , , deleted]) => [name, service, deleted])).toEqual([["Second", "Anna", false], ["maker/plain", "Anna", false]]);
    }
  });
});

describe("the sums of the keys", () => {
  const DAYS = ["2026-10-30", "2026-11-01", "2026-11-28", "2026-12-03", "2026-12-04", "2026-12-05"];
  const NOW = Date.parse("2026-12-05T20:00:00.000Z");
  const PRICES = [[0.0295, 0.4375], [129, 405], [0.5, 1.5], [12.5, 62.35], [0, 0]];

  /** Some pages' keys over three months, from a seed: every way a call can end, at prices with decimals. */
  function drawn(seed: number): DayRoot[] {
    const rng = prng(seed);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(rng() * list.length)];
    const roots: DayRoot[] = [];
    let made = 0;
    const calls: Line[] = [];
    for (const day of DAYS) {
      for (let w = 0; w < 1 + Math.floor(rng() * 3); w++) {
        const root: DayRoot = { day, w: String(w), lines: {}, taken: [] };
        for (let n = Math.floor(rng() * 40); n > 0; n--) {
          const [price_in, price_out] = pick(PRICES);
          const [conversation, model] = [Math.floor(rng() * 5), Math.floor(rng() * 3)];
          const id = `call-${String(++made).padStart(5, "0")}`;
          const at = Date.parse(`${day}T08:00:00.000Z`) + Math.floor(rng() * 11.5 * HOUR);
          const purpose = pick(["reply", "reply", "reply", "regenerate", "continue", "pen", "memory", "consolidation", "card"] as const);
          const draft = purpose === "card" && rng() < 0.6;
          const started: Line = begun(id, {
            day, started_at: instant(at), server_at: rng() < 0.7 ? new Date(at).toISOString().slice(0, 23) + "000" : null, purpose,
            attempt: rng() < 0.1 ? 1 : 0, conversation_id: `convo-${conversation}`, conversation_title: `Story ${conversation}`,
            card_id: `card-${conversation % 3}`, card_name: `Card ${conversation % 3}`, card_kind: conversation % 3 ? "character" : "scenario",
            model_id: `model-${model}`, model_name: `Model ${model}`, tokens_in: 1 + Math.floor(rng() * 6_000), price_in, price_out,
            ...(draft ? { conversation_id: null, conversation_title: null, card_id: null, card_name: null, card_kind: pick([null, "character"] as const), job_id: `job-${Math.floor(rng() * 4)}` } : {}),
            ...(rng() < 0.1 ? { price_in: null, price_out: null, price_source: null } : {}),
          });
          const tokens_out = Math.floor(rng() * 900);
          const outcome = pick([...Array<"whole">(6).fill("whole"), "stopped", "failed", "refused", "empty", "discarded", "running"] as const);
          const said = rng() < 0.2;
          const computed = started.price_in === null ? null : (started.tokens_in * started.price_in + tokens_out * started.price_out!) / 1e6;
          const line: Line = outcome === "running" ? started
            : outcome === "refused" ? over(started, { outcome, tokens_in: 0, tokens_out: 0, cost: 0, cost_source: "none" })
              : over(started, {
                outcome, tokens_out, tokens_reasoning: pick([null, Math.floor(tokens_out / 3)]), tokens_source: pick(["server", "server", "estimated", "mixed"] as const),
                cost: said ? Math.floor(rng() * 1e5) / 1e5 : computed, cost_source: said ? "reported" : computed === null ? "none" : "computed",
              });
          root.lines[id] = line;
          calls.push(line);
        }
        roots.push(root);
      }
    }
    // Some ended where their beginning was not found, which landed after.
    for (const line of calls.filter(({ outcome }) => outcome !== "running" && rng() < 0.05)) {
      const there = roots.find((root) => line.id in root.lines)!;
      there.taken.push(line.id);
      const other = roots.find((root) => root.day === there.day && root !== there);
      if (other) other.lines[line.id] = { ...line, outcome: "running", ended_at: null, tokens_out: 0, cost: null, cost_source: "none" };
    }
    return roots;
  }

  const SINCE = { at: "2026-01-01T00:00:00.000+00:00", day: "2026-01-01" };
  const ALIVE = {
    characters: new Map([["card-0", { name: "Of today", kind: "character" as const }]]),
    conversations: new Map([["convo-1", { title: "Renamed", character_id: "card-0" }]]),
  };

  /** A conversation opened from the sums of its days, and how many days were read for it. */
  async function opened(roots: DayRoot[], key: string, period: ReturnType<typeof periodOf>, clocks: Clocks) {
    const metas = roots.map((root) => JSON.parse(JSON.stringify(sumsOf(root))));
    const days: string[] = [];
    const growth = await growthFromMeta(metas, key, period, clocks, async (day) => {
      days.push(day);
      return linesIn(roots.filter((root) => root.day === day).reverse(), clocks);
    });
    return { found: detailFromMeta(metas, ALIVE, "conversation", key, period, clocks, undefined, { growth }), days };
  }
  const from = (roots: DayRoot[], key: string, period: ReturnType<typeof periodOf>, clocks: Clocks) =>
    detailOf(linesIn(roots, clocks), { ...ALIVE, models: modelsServed(roots.map(sumsOf)) }, "conversation", key, period);

  test("a conversation opened from the sums of its days is the one its lines make, two of those days read at most", LONG, async () => {
    const differ: { path: string; by: number }[] = [];
    let [grown, most] = [0, 0];
    for (let seed = 1; seed <= 200; seed++) {
      const roots = drawn(seed);
      const clocks = seed % 5 ? { server: NOW, device: NOW } : { server: null, device: NOW };
      const period = periodOf([null, "2026-11-06", "2026-10-30"][seed % 3], "2026-12-05", SINCE);
      for (const key of ["convo-0", "convo-1", "nobody"]) {
        const { found, days } = await opened(roots, key, period, clocks);
        const made = from(roots, key, period, clocks);
        differ.push(...apart(found, made));
        if (made && "growth" in made && made.growth) grown++;
        most = Math.max(most, days.length);
      }
    }
    expect(differ).toEqual([]);
    expect(grown).toBeGreaterThan(50);
    expect(most).toBe(2);
  });

  test.each<[replies: number[], read: number[]]>([
    // Under ten replies nothing has grown; a tenth that ends where a day does is in its sums.
    [[9], []], [[10], [0]], [[4, 5], []], [[1, 8, 1], []], [[5, 6], [0, 1]], [[11], [0]], [[2, 9], [1]],
    [[10, 81, 10], [1]], [[11, 80, 10], []], [[40, 61], [0, 1]], [[3, 3, 3, 3, 80, 4, 5], [3, 4]], [[6, 0, 6, 0, 77, 12], [2, 5]],
  ])("with %j replies on its days, the days read are %j, and only whole ones that were paid for count", async (replies, read) => {
    const days = replies.map((_, n) => `2026-11-${String(n + 1).padStart(2, "0")}`);
    let made = 0;
    const roots = days.flatMap((day, n) => {
      const at = (i: number) => `${day}T${String(8 + Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000+00:00`;
      const call = (i: number, some: Partial<Line> = {}) => over(begun(`c-${++made}`, { day, started_at: at(i) }), { cost: 0.1 + made / 1_000, ...some });
      const its = [
        ...Array.from({ length: replies[n] }, (_, i) => call(i, { cut: i % 7 === 0, purpose: (["reply", "regenerate", "continue"] as const)[i % 3] })),
        // None of these is one of them.
        call(0, { outcome: "failed", cost: 9 }), call(1, { outcome: "stopped", cost: 9 }), call(2, { cost: 0 }), call(3, { cost: null, cost_source: "none" }),
        call(4, { purpose: "pen", cost: 9 }), call(5, { conversation_id: "convo-2", cost: 9 }),
        begun(`r-${n}`, { day, started_at: at(6) }), begun(`l-${n}`, { day, started_at: at(7), price_in: 9_000_000 }),
      ];
      return [0, 1, 2].map((w) => ({ day, w: String(w), taken: [], lines: Object.fromEntries(its.filter((_, i) => i % 3 === w).map((line) => [line.id, line])) }));
    });
    const period = periodOf(null, "2026-12-05", SINCE);
    const clocks = { server: null, device: NOW };
    const { found, days: asked } = await opened(roots, "convo-1", period, clocks);
    expect(found).toEqual(from(roots, "convo-1", period, clocks));
    expect((found as { growth: unknown }).growth === null).toBe(replies.reduce((all, n) => all + n) < 10);
    expect(asked).toEqual(read.map((n) => days[n]));
  });

  test("sums read from the keys' metadata are the sums made from their lines", LONG, () => {
    let [amounts, measured, reasoned] = [0, 0, 0];
    const differ: { path: string; by: number }[] = [];
    for (let seed = 1; seed <= 200; seed++) {
      const roots = drawn(seed);
      // As the storage gives them back: through JSON, its keys in another order.
      const metas = roots.map((root) => JSON.parse(JSON.stringify(sumsOf({ ...root, lines: Object.fromEntries(Object.entries(root.lines).reverse()) }))));
      const clocks = seed % 5 ? { server: NOW, device: NOW } : { server: null, device: NOW };
      const lines = linesIn(roots, clocks);
      const things: Things = { ...ALIVE, models: modelsServed(metas) };
      const one = <T>(list: readonly T[], each = 1): T => list[Math.floor(seed / each) % list.length];
      const period = periodOf(one(["2026-12-05", "2026-11-06", "2026-10-30"]), "2026-12-05", SINCE);
      const model = one([null, "model-1"], 3);
      const made = summaryOf(lines, things, period, model, 3);
      amounts += JSON.stringify(made).match(/\d\.\d/g)?.length ?? 0;
      differ.push(...apart(summaryFromMeta(metas, ALIVE, period, model, clocks, 3), made));
      const [cut, key] = one([["card", "card-1"], ["card", ""], ["use", "reply"], ["use", "memory"], ["model", "model-0"], ["model", "model-1"]] as const, 3);
      const opened: SpendingDetail | null = detailOf(lines, things, cut, key, period, 2);
      // Its last replies are all a model is opened from besides.
      const replies = cut === "model" ? lines.filter(({ model_id }) => model_id === key) : [];
      differ.push(...apart(detailFromMeta(metas, ALIVE, cut, key, period, clocks, 2, { replies }), opened));
      if (opened && "per100" in opened) [measured, reasoned] = [measured + (opened.per100 ? 1 : 0), reasoned + opened.tokens.reasoning];
      const asked = { ...one([{}, { model: "model-1" }, { card: "card-1" }, { conversation: "convo-1" }]), days: one([30, "all"] as const, 4), today: "2026-12-05" };
      differ.push(...apart(totalFromMeta(metas, asked, clocks), totalOf(lines, asked)));
      expect(sinceFromMeta(metas, null, instant(NOW), "Europe/Paris")).toEqual(sinceOf(roots.flatMap((root) => Object.values(root.lines)), null, instant(NOW), "Europe/Paris"));
    }
    expect(amounts).toBeGreaterThan(2_000);
    expect(measured).toBeGreaterThan(20);
    expect(reasoned).toBeGreaterThan(1_000);
    expect(differ).toEqual([]);
  });
});
