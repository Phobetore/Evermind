import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { estimateTokens } from "@/engine/tokens";
import { SERVED, type RunRecord, type Script } from "./fake/model";
import { kept } from "./fake/spendPage";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import { openWindow } from "./fake/window";
import { endedOf, modelsServed, totalFromMeta } from "./metaRules";
import { csvOf } from "./spendingRules";
import type { Line } from "./spendLines";
import type { TurnRecord } from "./turnRoot";

// Every call this edition makes to a model leaves one line of Spending, and only one: as many as the host
// was asked, whatever became of each. And nothing of a line ever holds back, changes or fails a call.

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const ASKED = "qwen3.8-flash";
/** What the stand-in's list takes of ASKED for these counts. */
const COUNTED = { prompt: 2_091, completion: 83 };
const PAID = (2_091 * 129 + 83 * 405) / 1e6;
const energy = (read: number, wrote: number) => (read * 129 + wrote * 405) / 1e6;
/** A line at what the host says its call took. */
const TOOK = { tokens_in: 2_091, tokens_out: 83, tokens_source: "server", cost: 0.31, cost_source: "reported" };
const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i} `);
/** A model that says the same again and again. */
const LOOPS: Script = { pieces: Array.from({ length: 80 }, () => "Elle nous a appelés. Elle nous a aidés. ") };

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 10, 30, 10) });
});
afterEach(() => vi.useRealTimers());

type Hook = (call: Call, key: string) => void | Promise<void>;

/** A window, its modules, and every call it made, with the key each named. */
async function windowOn(store: FakeStore, options: Parameters<typeof openWindow>[1] = {}) {
  const { host, data } = await openWindow(store, options);
  const [kv, story, clock, root] = await Promise.all([import("./kv"), import("./story"), import("./clock"), import("./turnRoot")]);
  const calls: { call: Call; key: string }[] = [];
  const w = { host, data, kv, story, clock, root, calls, before: null as Hook | null };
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

/** What a call gives, the clock let run until it does. */
async function settled<T>(work: Promise<T>, most = 10 * MINUTE): Promise<T> {
  let out: { value: T } | { error: unknown } | null = null;
  work.then((value) => (out = { value }), (error: unknown) => (out = { error }));
  await until(() => out !== null, most);
  const got = out as unknown as { value: T } | { error: unknown };
  if ("error" in got) throw got.error;
  return got.value;
}
const refusal = (work: Promise<unknown>) => settled(work).then(() => null, (error: unknown) => error as { kind?: string });

/** Long enough for every line on its way to be written. */
const quiet = () => vi.advanceTimersByTimeAsync(15 * SECOND);

type Root = { turn: { run_id: string; page: string; partial: string; stream_id: string | null; asked?: Record<string, unknown> } | null; last: Record<string, unknown> | null };
const rootOf = (store: FakeStore, id: string) => store.peek(`t/${id}`) as Root;
const ended = (store: FakeStore, id: string) => () => rootOf(store, id).turn === null;

/** A card, a persona and a conversation with its greeting, made by window `a`. */
async function scene(options: Parameters<typeof openWindow>[1] = {}) {
  const store = new FakeStore();
  const a = await windowOn(store, options);
  const made = await settled(a.data.characters.create({ name: "Ana", description: "A baker.", greeting: "Welcome." } as never));
  await settled(a.data.personas.create({ name: "Alex", description: "" } as never));
  const { id } = await settled(a.data.conversations.create({ character_id: made.id, persona_id: null, model_id: null }));
  return { store, a, id, card: made.id };
}

const send = (w: Win, id: string, content = "Hello.") => w.data.turns.start({ conversation_id: id, mode: "send", content });
async function reply(store: FakeStore, w: Win, id: string, ...scripts: Script[]) {
  store.model.queue("run", ...scripts);
  await send(w, id);
  await until(ended(store, id));
}

/** Every line kept, in the order the calls began, but for a running copy of a call that ended elsewhere. */
async function linesOf(store: FakeStore): Promise<Line[]> {
  const keys = (await kept(store)).map(({ root }) => root);
  const taken = endedOf(keys);
  return keys.flatMap(({ lines }) => Object.values(lines)).filter((line) => line.outcome !== "running" || !taken.has(line.id))
    .sort((x, y) => (x.started_at < y.started_at ? -1 : x.started_at > y.started_at ? 1 : x.attempt - y.attempt));
}

/** The host's calls and the lines, once each: a turn's by the id of its run; a plain call, which has none, by
 *  what it was made for. A call the host turned away has a line too, for nothing, as have the `lost`, which
 *  never reached it. */
async function onceEach(store: FakeStore, { lost = 0 } = {}): Promise<Line[]> {
  const lines = await linesOf(store);
  const { runs, streams, completions, refused } = store.model;
  const ids = lines.map(({ id }) => id);
  expect(new Set(ids).size).toBe(ids.length);
  const taken = runs.map((run: RunRecord) => run.run_id);
  for (const id of taken) expect(ids.filter((each) => each === id)).toHaveLength(1);
  // A reply by a plain stream is one of its run's id too, but the host is told none.
  const markOf = (line: Line) => (["memory", "consolidation"].includes(line.purpose) ? `f/${line.conversation_id}`
    : line.purpose === "card" ? `t/assist/${line.job_id}` : line.purpose === "pen" ? "pen" : `t/${line.conversation_id}`);
  const tally = (marks: string[]) => Object.fromEntries([...new Set(marks)].sort().map((mark) => [mark, marks.filter((each) => each === mark).length]));
  const plain = [...streams, ...completions, ...refused.filter(({ call }) => call !== "run")].map(({ mark }) => mark ?? "pen");
  const turnedAway = refused.flatMap(({ call, run_id }) => (call === "run" ? [run_id!] : []));
  turnedAway.push(...lines.filter(({ id, outcome }) => outcome === "refused" && !turnedAway.includes(id)).slice(0, lost).map(({ id }) => id));
  expect(tally(lines.filter(({ id }) => !taken.includes(id) && !turnedAway.includes(id)).map(markOf))).toEqual(tally(plain));
  for (const id of turnedAway) expect(lines.find((line) => line.id === id)).toMatchObject({ outcome: "refused", cost: 0, tokens_in: 0 });
  expect(lines.filter(({ outcome }) => outcome === "refused").every(({ cost, tokens_out }) => cost === 0 && tokens_out === 0)).toBe(true);
  return lines;
}

const has = (lines: Line[], field: keyof Line) => lines.map((line) => line[field]);

describe("a reply", () => {
  test("is put down as it leaves, for whom and for what, and ended with what the host counted at the price of its list", async () => {
    const { store, a, id, card } = await scene();
    store.model.queue("run", { pieces: ["Fresh ", "bread."], firstAfter: 8 * SECOND, usage: COUNTED });
    await send(a, id, "Hello there, Ana.");
    await vi.advanceTimersByTimeAsync(4 * SECOND);
    const [running] = await onceEach(store);
    const { asked } = rootOf(store, id).turn!;
    expect(running).toMatchObject({
      purpose: "reply", attempt: 0, outcome: "running", ended_at: null, day: "2026-11-30", conversation_id: id, conversation_title: "Hello there, Ana.",
      card_id: card, card_name: "Ana", card_kind: "character", job_id: null, variant: 0, model_id: ASKED, model_name: "Qwen 3.8 Flash", model_asked: ASKED,
      model_served: null, tokens_out: 0, tokens_source: "estimated", price_in: 129, price_out: 405, price_source: "read", cost: null, currency: "energy",
    });
    expect(running.tokens_in).toBe(asked!.tokens_in);
    expect(running.tokens_in).toBeGreaterThan(50);
    expect(running.server_at).not.toBeNull();
    await until(ended(store, id));
    await quiet();
    const [line] = await onceEach(store);
    const message = (await a.story.read(id))!.messages.at(-1)!;
    expect(line).toEqual({
      ...running, outcome: "whole", ended_at: expect.stringMatching(/\+00:00$/), message_id: message.id, model_served: ASKED,
      tokens_in: 2_091, tokens_out: 83, tokens_source: "server", cost: PAID, cost_source: "computed",
      usage_raw: { total_prompt_tokens: 2_091, total_completion_tokens: 83, total_estimated_cost: 0.0123 },
    });
    expect(Date.parse(line.ended_at!) - Date.parse(line.started_at)).toBeGreaterThanOrEqual(8 * SECOND);
  });

  test("a new version and more of a reply are each a line of their own, of the message and the version they write", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id, { pieces: ["First."] });
    for (const mode of ["regenerate", "continue"] as const) {
      store.model.queue("run", { pieces: [`By ${mode}.`] });
      await a.data.turns.start({ conversation_id: id, mode });
      await until(ended(store, id));
    }
    await quiet();
    const lines = await onceEach(store);
    const message = (await a.story.read(id))!.messages.at(-1)!;
    expect(lines.map(({ purpose, variant, message_id }) => [purpose, variant, message_id]))
      .toEqual([["reply", 0, message.id], ["regenerate", 1, message.id], ["continue", 1, message.id]]);
  });

  test("a silence to a story opening on its greeting, asked again, is two lines: the first empty, and paid for as it was counted", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id, { pieces: [], usage: { prompt: 900, completion: 0 } }, { pieces: ["Bread."], usage: COUNTED });
    await quiet();
    const lines = await onceEach(store);
    expect(lines.map(({ attempt, outcome, tokens_in, cost }) => [attempt, outcome, tokens_in, cost]))
      .toEqual([[0, "empty", 900, energy(900, 0)], [1, "whole", 2_091, PAID]]);
    expect(has(lines, "message_id")[0]).toBe(has(lines, "message_id")[1]);
  });

  test("silent, then refused in its stream for its price: two lines, the second for nothing", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id, { pieces: [] }, { pieces: [], fail: { code: "APP_QUOTA_EXCEEDED", after: 0 } }, { pieces: ["Bread."], usage: COUNTED });
    await quiet();
    expect((await onceEach(store)).map(({ attempt, outcome, tokens_in, cost, cost_source }) => [attempt, outcome, tokens_in === 0, cost === 0, cost_source]))
      .toEqual([[0, "empty", false, false, "computed"], [1, "refused", true, true, "none"]]);
    expect(store.model.runs).toHaveLength(2);
  });

  test("refused at its start and asked no more is one line, for nothing", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id, { pieces: [], fail: { code: "APP_RATE_LIMITED", after: -1 } });
    await quiet();
    expect(await onceEach(store)).toMatchObject([{ outcome: "refused", tokens_in: 0, tokens_out: 0, cost: 0, cost_source: "none", ended_at: expect.any(String) }]);
    expect(store.model.runs).toHaveLength(0);
  });

  test("that fails on its way is estimated: the prompt as its model was seen to count, and what came", async () => {
    const { store, id } = await scene();
    await new FakeHost(store).storage.set({ key: `hm/${ASKED}`, value: { token_ratio: 1.5, token_ratio_n: 4 } });
    const b = await windowOn(store);
    await reply(store, b, id, { pieces: ["Half a ", "loaf, ", "then"], fail: { code: "APP_PROVIDER_ERROR", after: 2 } });
    await quiet();
    const [line] = await onceEach(store);
    const { system, content } = store.model.runs[0];
    // The session's prompt writes the story its own way: the engine's count of the turn is near it, not it.
    const prompt = estimateTokens(system) + estimateTokens(content);
    expect(line.tokens_in).toBeGreaterThan(1.3 * prompt);
    expect(line.tokens_in).toBeLessThan(1.7 * prompt);
    expect(line).toMatchObject({ outcome: "failed", tokens_out: estimateTokens("Half a loaf, "), tokens_source: "estimated", cost_source: "computed" });
    expect(line.cost).toBe(energy(line.tokens_in, line.tokens_out));
  });

  test("that this page's own code breaks as it is read failed, its words kept", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(20), every: 300 });
    await send(a, id);
    void a.data.turns.follow(id, (event) => {
      if ("delta" in event && event.delta.includes("w5")) throw new Error("A screen broke.");
    }).catch(() => {});
    await until(ended(store, id));
    await quiet();
    expect(rootOf(store, id).last).toMatchObject({ kind: "model_connection_lost" });
    expect(await onceEach(store)).toMatchObject([{ outcome: "failed", tokens_source: "estimated" }]);
  });

  test("stopped is the model's the host had said it served", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(60), every: 500, model: SERVED });
    await send(a, id);
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 20);
    await settled(a.data.turns.stop(id));
    await quiet();
    expect(await onceEach(store)).toMatchObject([{ outcome: "stopped", model_id: SERVED, model_served: SERVED, price_in: 200 }]);
  });

  test("that the host had named, and knows no more, failed: it may have been written", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(60), every: 500, firstAfter: 200 * SECOND });
    await send(a, id);
    a.before = (call) => {
      if (call === "runStatus") a.host.failNext("runStatus", "not_found");
    };
    await until(ended(store, id));
    await quiet();
    expect(await onceEach(store)).toMatchObject([{ outcome: "failed", tokens_source: "estimated", cost_source: "computed" }]);
  });

  test("that never reached the host is a refusal, even where its beginning could not be kept", async () => {
    const { store, a, id } = await scene();
    let kept = false;
    a.before = (call, key) => {
      if (call === "run") return new Promise(() => {});
      if (!kept && call === "set" && key.startsWith("spend/")) a.host.failNext("set", "invalid_path");
      return undefined;
    };
    await send(a, id);
    await vi.advanceTimersByTimeAsync(30 * SECOND);
    expect(await linesOf(store)).toEqual([]);
    kept = true;
    await until(ended(store, id));
    await quiet();
    expect(await onceEach(store, { lost: 1 })).toMatchObject([{ outcome: "refused", tokens_in: 0, cost: 0 }]);
  });

  test("asked again folded is counted for that prompt, not for the first", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id, { pieces: [] }, { pieces: ["Bread."] });
    await quiet();
    const [first, second] = await onceEach(store);
    expect([first.tokens_source, second.tokens_source]).toEqual(["estimated", "estimated"]);
    expect(second.tokens_in).not.toBe(first.tokens_in);
  });

  test("of a scenario is a scenario's", async () => {
    const { store, a } = await scene();
    const inn = await a.data.characters.create({ name: "The inn", kind: "scenario", description: "An inn.", greeting: "You come in." } as never);
    const { id } = await a.data.conversations.create({ character_id: inn.id, persona_id: null, model_id: null });
    await reply(store, a, id, { pieces: ["Bread."] });
    await quiet();
    expect(await onceEach(store)).toMatchObject([{ card_id: inn.id, card_name: "The inn", card_kind: "scenario" }]);
  });

  test("held on its way until the host had said it knew nothing of it is read all the same, once, and is one line", async () => {
    const { store, a, id } = await scene();
    a.before = async (call) => {
      while (call === "run" && !a.calls.some((c) => c.call === "runStatus")) await new Promise((resolve) => setTimeout(resolve, SECOND));
    };
    store.model.queue("run", { pieces: ["Fresh ", "bread."], usage: COUNTED });
    await send(a, id);
    await until(ended(store, id));
    await quiet();
    expect((await a.story.read(id))!.messages.at(-1)!.content).toBe("Fresh bread.");
    expect(rootOf(store, id).last).toBeNull();
    expect(await onceEach(store)).toMatchObject([{ outcome: "whole", tokens_in: 2_091, cost: PAID }]);
  });

  test("stopped is so, with what had come", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(60), every: 500, usage: COUNTED });
    await send(a, id);
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 20);
    await settled(a.data.turns.stop(id));
    await quiet();
    const [line] = await onceEach(store);
    const said = (await a.story.read(id))!.messages.at(-1)!.content;
    expect(line).toMatchObject({ outcome: "stopped", tokens_source: "estimated", cost_source: "computed" });
    expect(line.tokens_out).toBeGreaterThanOrEqual(estimateTokens(said));
    expect(line.tokens_out).toBeLessThan(estimateTokens(said) + 10);
  });

  test("ended at the person's next line, or at its repeat, is whole: nobody stopped it", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id, { pieces: ["Bread.\nAlex: ", "Thank you."], every: 2 * SECOND });
    await reply(store, a, id, LOOPS);
    await quiet();
    const [first, second] = await onceEach(store);
    expect([first, second]).toMatchObject([{ outcome: "whole", tokens_source: "estimated" }, { outcome: "whole", tokens_source: "estimated" }]);
    // Every word that came was paid for, kept or not.
    expect(second.tokens_out).toBeGreaterThan(estimateTokens((await a.story.read(id))!.messages.at(-1)!.content));
  });

  test("stopped for repeating itself is cut, as more of one is, and the file says so: it did not end on its own", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id, { pieces: ["Bread.\nAlex: ", "Thank you."], every: 2 * SECOND });
    store.model.queue("run", LOOPS);
    await a.data.turns.start({ conversation_id: id, mode: "continue" });
    await until(ended(store, id));
    await reply(store, a, id, LOOPS);
    await quiet();
    const lines = await onceEach(store);
    expect(lines.map(({ purpose, outcome, cut }) => [purpose, outcome, cut])).toEqual([["reply", "whole", false], ["continue", "whole", true], ["reply", "whole", true]]);
    expect(csvOf(lines, null, null).trim().split("\r\n").slice(1).map((row) => row.split(",")[5])).toEqual(["whole", "cut", "cut"]);
  });

  test("is at what the host says it took, with what it thought, where the platform says it", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id, { pieces: ["Fresh ", "bread."], usage: { ...COUNTED, reasoning: 20 }, credits: 0.31 });
    await quiet();
    expect(await onceEach(store)).toMatchObject([{
      ...TOOK, outcome: "whole", tokens_reasoning: 20, price_in: 129, usage_raw: { total_prompt_tokens: 2_091, total_quota_consumed: 0.31 },
    }]);
    // Said by the host: nothing of it is worked out, nor estimated.
    expect(await settled(a.data.spending!.summary({}))).toMatchObject({ total: 0.31, sources: { reported: 0.31, computed_read: 0, estimated: 0 } });
  });

  test("that wrote nothing, or failed on its way, was paid for at what the host says it took", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id, { pieces: ["Fresh bread."], usage: COUNTED });
    const wordless: Script = { pieces: [], fail: { code: "empty_completion", after: 0, inRun: true }, usage: { prompt: 2_091, completion: 83, reasoning: 83 }, credits: 0.31 };
    await reply(store, a, id, wordless);
    // Its whole room went into thinking, as the host counted: said so, and not asked again for the same.
    expect(rootOf(store, id).last).toMatchObject({ kind: "model_only_thought" });
    await reply(store, a, id, { pieces: ["Half ", "a loaf"], fail: { code: "APP_PROVIDER_ERROR", after: 1 }, usage: COUNTED, credits: 0.31 });
    await quiet();
    expect((await onceEach(store)).slice(1)).toMatchObject([{ ...TOOK, outcome: "empty", tokens_reasoning: 83 }, { ...TOOK, outcome: "failed" }]);
  });

  test.each<[string, Script, string]>([
    ["stopped by the person", { pieces: words(60), every: 500 }, "stopped"],
    ["ended at the person's next line", { pieces: ["Bread.\nAlex: ", ...words(60)], every: 500 }, "whole"],
    ["stopped for its repeat", { ...LOOPS, every: 100 }, "whole"],
  ])("%s is at what the host says it took once it has let its model go, before its session is closed", async (_, script, outcome) => {
    const { store, a, id } = await scene();
    store.model.queue("run", { ...script, usage: COUNTED, credits: 0.31, afterCancel: 6 });
    await send(a, id);
    if (outcome === "stopped") {
      await until(() => (rootOf(store, id).turn?.partial ?? "").length > 20);
      await settled(a.data.turns.stop(id));
    }
    await until(ended(store, id));
    await quiet();
    expect(store.model.runs[0].status).toBe("cancelled");
    expect(await onceEach(store)).toMatchObject([{ ...TOOK, outcome }]);
    const its = a.calls.map(({ call }) => call).filter((call) => call === "frames" || call === "remove");
    expect(its.at(-1)).toBe("remove");
    expect(its.length).toBeGreaterThan(2);
  });

  test("stopped is estimated after ten seconds when the host has not let its model go by then, and its session is then closed", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(60), every: 500, usage: COUNTED, credits: 0.31 });
    await send(a, id);
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 20);
    await settled(a.data.turns.stop(id));
    await vi.advanceTimersByTimeAsync(9 * SECOND);
    expect(await onceEach(store)).toMatchObject([{ outcome: "running" }]);
    expect(a.calls.map(({ call }) => call)).not.toContain("remove");
    await vi.advanceTimersByTimeAsync(6 * SECOND);
    expect(await onceEach(store)).toMatchObject([{ outcome: "stopped", tokens_source: "estimated", cost_source: "computed" }]);
    expect(a.calls.map(({ call }) => call)).toContain("remove");
  });

  test("by a plain stream, where the host gives no session, says the Energy it took", async () => {
    const { store, a, id } = await scene();
    a.host.failNext("session", "permission_denied");
    store.model.queue("stream", { pieces: ["Bread."], usage: COUNTED, credits: 0.31 });
    await send(a, id);
    await until(ended(store, id));
    await quiet();
    expect(await onceEach(store)).toMatchObject([{ purpose: "reply", outcome: "whole", cost: 0.31, cost_source: "reported", tokens_in: 2_091, usage_raw: { _meta: { quotaConsumed: 0.31 } } }]);
    expect(store.model.streams).toHaveLength(1);
  });

  test("a model served other than the one asked is the line's model, priced at its own price", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id, { pieces: ["Bread."], usage: COUNTED, model: SERVED });
    await reply(store, a, id, { pieces: ["Bread."], usage: COUNTED, model: "nobody/knows-it" });
    await quiet();
    const said = { tokens_in: 2_091, model_asked: ASKED };
    expect(await onceEach(store)).toMatchObject([
      { ...said, model_id: SERVED, model_served: SERVED, model_name: "Fake Default", price_in: 200, price_out: 800, cost: (2_091 * 200 + 83 * 800) / 1e6 },
      { ...said, model_id: "nobody/knows-it", model_served: "nobody/knows-it", model_name: null, price_in: null, price_source: null, cost: null, cost_source: "none" },
    ]);
  });

  test("is put down without its price when the list is long to come, and ended with it once it has", async () => {
    const { store, a, id } = await scene();
    let come = () => {};
    const list = new Promise<void>((resolve) => (come = resolve));
    a.before = (call) => (call === "catalog" ? list : undefined);
    store.model.queue("run", { pieces: ["Fresh bread."], firstAfter: 20 * SECOND, usage: COUNTED });
    await send(a, id);
    await vi.advanceTimersByTimeAsync(4 * SECOND);
    expect(await onceEach(store)).toMatchObject([{ outcome: "running", model_id: ASKED, model_name: null, price_in: null, price_source: null }]);
    come();
    await until(ended(store, id));
    await quiet();
    expect(await onceEach(store)).toMatchObject([{ outcome: "whole", model_name: "Qwen 3.8 Flash", price_in: 129, price_source: "read", cost: PAID }]);
  });

  test("is priced while it runs when the list takes a moment to come", async () => {
    const { store, a, id } = await scene();
    a.before = (call) => (call === "catalog" ? new Promise((resolve) => setTimeout(resolve, SECOND)) : undefined);
    store.model.queue("run", { pieces: ["Fresh bread."], firstAfter: 10 * SECOND });
    await send(a, id);
    await vi.advanceTimersByTimeAsync(3 * SECOND);
    expect(await onceEach(store)).toMatchObject([{ outcome: "running", price_in: 129 }]);
  });

  test.each([[ASKED, 129], [SERVED, 200]])("over before the list has come is priced once it has, by %s, and dated when it ended", async (model, price_in) => {
    const { store, a, id } = await scene();
    a.before = (call) => (call === "catalog" ? new Promise((resolve) => setTimeout(resolve, 6 * SECOND)) : undefined);
    const from = Date.now();
    await reply(store, a, id, { pieces: ["Fresh bread."], usage: COUNTED, model });
    await quiet();
    const [line] = await onceEach(store);
    expect(line).toMatchObject({ outcome: "whole", model_id: model, price_in, price_source: "read" });
    expect(Date.parse(line.ended_at!) - from).toBeLessThan(2 * SECOND);
  });

  test("over as soon as it left is ended once its line is down, where it is, and looked for nowhere", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id, { pieces: ["Fresh bread."], usage: COUNTED });
    await quiet();
    a.calls.length = 0;
    await reply(store, a, id, { pieces: [], fail: { code: "APP_RATE_LIMITED", after: -1 } });
    await quiet();
    expect((await onceEach(store)).map(({ outcome }) => outcome)).toEqual(["whole", "refused"]);
    expect(a.calls.filter(({ key }) => key.startsWith("spend/")).map(({ call }) => call)).toEqual(["set", "set"]);
  });

  test("whose price nobody can tell is ended all the same, with its counts", async () => {
    const { store, a, id } = await scene();
    a.before = (call) => (call === "catalog" ? new Promise(() => {}) : undefined);
    await reply(store, a, id, { pieces: ["Fresh bread."], usage: COUNTED });
    await quiet();
    expect(await onceEach(store)).toMatchObject([{ outcome: "whole", tokens_in: 2_091, price_in: null, cost: null, cost_source: "none" }]);
  });

  test("a second ask whose session cannot be opened was not made: only the first has a line", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: [], firstAfter: SECOND, usage: COUNTED });
    await send(a, id);
    a.before = (call) => {
      if (call === "session") a.host.failNext("session", "provider_error");
    };
    await until(ended(store, id));
    await quiet();
    expect((await onceEach(store)).map(({ outcome }) => outcome)).toEqual(["empty"]);
    // The turn ends once more, which is no second end of that call: its key is made, then written once.
    expect(a.calls.filter(({ key }) => key.startsWith("spend/")).map(({ call }) => call)).toEqual(["get", "set", "get", "set"]);
  });

  test("a second ask its root has no room for was not made, and nothing says that the host never had the first", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: [], firstAfter: SECOND, usage: COUNTED });
    await send(a, id);
    const first = rootOf(store, id).turn!.run_id;
    let asks = 0;
    a.before = async (call, key) => {
      if (call === "session") asks++;
      else if (asks === 1 && call === "set" && key === `t/${id}`) {
        asks++;
        // Alone, for the refusal to be of this write: the line of the first is written at the same time.
        await new Promise<void>((resolve) => setTimeout(resolve, SECOND));
        a.host.failNext("set", "quota_exceeded");
      }
    };
    await until(ended(store, id));
    await quiet();
    expect(asks).toBe(2);
    expect((await onceEach(store)).map(({ id: run, outcome }) => [run, outcome])).toEqual([[first, "empty"]]);
    expect(store.peek(`t/${id}`)).not.toHaveProperty("never");
  });

  test("whose words are none of the reply is empty, whatever came", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id, { pieces: ["Ana: "], usage: COUNTED });
    await quiet();
    expect(await onceEach(store)).toMatchObject([{ outcome: "empty", tokens_out: 83, cost: PAID }]);
  });

  test.each<[string, (store: FakeStore, id: string) => Promise<unknown>]>([
    ["whose conversation another window deleted", (store, id) => new FakeHost(store).storage.delete({ key: `t/${id}` })],
    ["that its root no longer names", (store, id) => new FakeHost(store).storage.set({ key: `t/${id}`, value: { turn: null, last: null }, metadata: { run: null } })],
  ])("%s ends its line all the same: nobody else will", async (_, gone) => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(60), every: 500 });
    await send(a, id);
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 20);
    await gone(store, id);
    await vi.advanceTimersByTimeAsync(30 * SECOND);
    expect(await onceEach(store)).toMatchObject([{ outcome: "stopped", conversation_id: id, tokens_source: "estimated" }]);
  });
});

describe("the pen", () => {
  test("leaves its line, for the conversation, with the Energy the host says it took", async () => {
    const { store, a, id, card } = await scene();
    await reply(store, a, id, { pieces: ["Fresh bread."] });
    store.model.queue("stream", { pieces: ["I take ", "the bread."], usage: COUNTED, credits: 0.31 });
    expect(await settled(a.data.turns.impersonate(id))).toEqual({ text: "I take the bread." });
    await quiet();
    expect((await onceEach(store))[1]).toMatchObject({
      purpose: "pen", attempt: 0, outcome: "whole", conversation_id: id, conversation_title: "Hello.", card_id: card, card_name: "Ana", card_kind: "character",
      message_id: null, variant: null, job_id: null, cost: 0.31, cost_source: "reported", tokens_in: 2_091,
    });
  });

  test("keeps how much of what it wrote was reasoning", async () => {
    const { store, a, id } = await scene();
    store.model.queue("stream", { pieces: ["I wave."], usage: { ...COUNTED, reasoning: 40 } });
    await settled(a.data.turns.impersonate(id));
    await quiet();
    expect(await onceEach(store)).toMatchObject([{ tokens_out: 83, tokens_reasoning: 40 }]);
  });

  test("whose words are none of the message is empty, and one that fails on its way is failed", async () => {
    const { store, a, id } = await scene();
    store.model.queue("stream", { pieces: ["Alex:"] }, { pieces: [], stop: "maxTokens", usage: COUNTED }, { pieces: ["I ", "wave."], fail: { code: "provider_error", after: 1 } });
    for (const kind of ["model_empty", "model_only_thought", "model_error"]) expect(await refusal(a.data.turns.impersonate(id))).toMatchObject({ kind });
    await quiet();
    expect((await onceEach(store)).map(({ outcome, cut, cost }) => [outcome, cut, cost === PAID])).toEqual([["empty", false, false], ["empty", true, true], ["failed", false, false]]);
  });

  test("stopped for repeating itself is cut too", async () => {
    const { store, a, id } = await scene();
    store.model.queue("stream", LOOPS, { pieces: ["I wave."] });
    for (let i = 0; i < 2; i++) await settled(a.data.turns.impersonate(id));
    await quiet();
    expect((await onceEach(store)).map(({ outcome, cut }) => [outcome, cut])).toEqual([["whole", true], ["whole", false]]);
  });

  test("refused for its price is one line, for nothing", async () => {
    const { store, a, id } = await scene();
    store.model.queue("stream", { pieces: [], fail: { code: "quota_exceeded", after: -1 } }, { pieces: ["I wave."] });
    await expect(settled(a.data.turns.impersonate(id))).rejects.toMatchObject({ kind: "model_no_credit" });
    await quiet();
    expect((await onceEach(store)).map(({ attempt, outcome, cost }) => [attempt, outcome, cost === 0])).toEqual([[0, "refused", true]]);
  });
});

describe("the memory", () => {
  const facts = (...said: string[]): Script => ({ pieces: [JSON.stringify({ facts: said.map((content) => ({ content })), summary: "So far." })], usage: COUNTED });

  /** A conversation of a few turns, with no call made yet. */
  async function talked(exchanges = 3) {
    const s = await scene();
    const talk = async (n: number, w: Win = s.a) => {
      let at = (await w.story.head(s.id))!.story.last_position;
      for (let i = 0; i < 2 * n; i++) {
        at++;
        await w.story.append(s.id, {
          id: w.kv.id32(), role: at % 2 ? "user" : "assistant", variants: [`Turn number ${at}.`], active_index: 0, meta: {}, created_at: "2026-11-30T10:00:00",
        }, `said-${at}`);
      }
    };
    await talk(exchanges);
    return { ...s, talk };
  }

  test("a pass is a line, with the Energy the host says it took", async () => {
    const { store, a, id, card } = await talked();
    store.model.queue("complete", { ...facts("Ana bakes bread."), credits: 0.31 });
    await settled(a.data.memories.extract(id));
    await quiet();
    expect(await onceEach(store)).toMatchObject([{ purpose: "memory", attempt: 0, outcome: "whole", conversation_id: id, card_id: card, message_id: null, cost: 0.31, cost_source: "reported" }]);
  });

  test("a pass answered by another model is priced as that one", async () => {
    const { store, a, id } = await talked();
    store.model.queue("complete", { ...facts("Ana bakes bread."), model: SERVED });
    await settled(a.data.memories.extract(id));
    await quiet();
    expect(await onceEach(store)).toMatchObject([{ model_id: SERVED, model_asked: ASKED, model_name: "Fake Default", price_in: 200 }]);
  });

  test("asked again with more room, the first answer was thrown away; refused in a wide room and asked in its own, the first took nothing", async () => {
    const { store, a, id, talk } = await talked();
    store.model.queue("complete", { pieces: ['{"facts": ['], stop: "maxTokens", usage: COUNTED }, facts("Ana bakes bread."));
    await settled(a.data.memories.extract(id));
    await talk(1);
    store.model.queue("complete", { pieces: [], fail: { code: "quota_exceeded", after: -1 } }, facts("The oven is out."));
    await settled(a.data.memories.extract(id));
    await quiet();
    expect((await onceEach(store)).map(({ attempt, outcome, cut, cost }) => [attempt, outcome, cut, cost]))
      .toEqual([[0, "discarded", true, PAID], [1, "whole", false, PAID], [0, "refused", false, 0], [1, "whole", false, PAID]]);
  });

  test("an answer nobody can read was thrown away, one that was lost failed", async () => {
    const { store, a, id } = await talked();
    store.model.queue("complete", { pieces: ["Not JSON."], usage: COUNTED }, { pieces: [], usage: COUNTED }, { pieces: ["Never read."], fail: { code: "transport", after: 0 } });
    for (const kind of ["model_unreadable", "model_no_text", "model_connection_lost"]) expect(await refusal(a.data.memories.extract(id))).toMatchObject({ kind });
    await quiet();
    expect((await onceEach(store)).map(({ outcome, tokens_source }) => [outcome, tokens_source])).toEqual([["discarded", "server"], ["discarded", "server"], ["failed", "estimated"]]);
  });

  test.each<[string, (w: Win, id: string) => Promise<unknown>, string]>([
    ["the story was rewritten", async (w, id) => {
      const [, second] = (await w.story.read(id))!.messages;
      await w.data.messages.update(second.id, { content: "Other words." } as never);
      await w.data.conversations.get(id);
      await w.data.memories.list(id);
    }, "conversation_changed"],
    ["a fact changed", async (w, id) => {
      const [fact] = await w.data.memories.list(id);
      await w.data.memories.update(fact.id, { content: "She bakes cakes." });
    }, "facts_changed"],
  ])("a pass whose answer is thrown away because %s meanwhile says so, its cost kept", async (_, change, kind) => {
    const { store, a, id, talk } = await talked();
    store.model.queue("complete", facts("Ana bakes bread."));
    await settled(a.data.memories.extract(id));
    await talk(1);
    const b = await windowOn(store);
    await b.story.read(id);
    store.model.queue("complete", { ...facts("The oven is out."), firstAfter: 20 * SECOND });
    const pass = refusal(a.data.memories.extract(id));
    await until(() => store.model.completions.length === 2);
    await settled(change(b, id));
    expect(await pass).toMatchObject({ kind });
    await quiet();
    expect((await onceEach(store)).map(({ outcome, cost, cost_source }) => [outcome, cost, cost_source])).toEqual([["whole", PAID, "computed"], ["discarded", PAID, "computed"]]);
  });

  test.each<[string, number, string[]]>([
    ["already there", 0, ["set", "set", "set"]], ["come since", 4 * SECOND, ["get", "set", "get", "set"]], ["never come", Infinity, ["get", "set", "get", "set"]],
  ])("a pass thrown away ends so whenever its price comes, and once when that is known before its end is written: %s", async (_, comes, writes) => {
    const { store, a, id, talk } = await talked();
    store.model.queue("complete", facts("Ana bakes bread."));
    await settled(a.data.memories.extract(id));
    await talk(1);
    // A page just opened, which has not read the list yet, but for a pen before.
    const b = await windowOn(store);
    b.before = (call) => (call === "catalog" ? (comes === Infinity ? new Promise(() => {}) : new Promise((resolve) => setTimeout(resolve, comes))) : undefined);
    if (comes === 0) await settled(b.data.turns.impersonate(id));
    await quiet();
    b.calls.length = 0;
    const made = store.model.completions.length;
    store.model.queue("complete", { ...facts("The oven is out."), firstAfter: 2 * SECOND });
    const pass = refusal(b.data.memories.extract(id));
    await until(() => store.model.completions.length > made);
    const [, second] = (await a.story.read(id))!.messages;
    await a.data.messages.update(second.id, { content: "Other words." } as never);
    await a.data.conversations.get(id);
    await a.data.memories.list(id);
    expect(await pass).toMatchObject({ kind: "conversation_changed" });
    await quiet();
    expect((await onceEach(store)).at(-1)).toMatchObject({ purpose: "memory", outcome: "discarded", tokens_in: 2_091 });
    expect(b.calls.filter(({ key }) => key.startsWith("spend/")).map(({ call }) => call)).toEqual(writes);
  });

  test("a Condense is a line of its own use, thrown away too when a fact changed meanwhile", async () => {
    const { store, a, id, talk } = await talked();
    const many = Array.from({ length: 12 }, (_, i) => `Fact number ${i}.`);
    store.model.queue("complete", facts(...many), facts(), facts());
    for (let i = 0; i < 3; i++) {
      await settled(a.data.memories.extract(id));
      await talk(1);
    }
    const merged = { pieces: [JSON.stringify({ groups: [{ group: 1, facts: ["All of it."] }] })], firstAfter: 20 * SECOND };
    store.model.queue("complete", merged, merged);
    const changed = refusal(a.data.memories.consolidate(id));
    await until(() => store.model.completions.length === 4);
    const b = await windowOn(store);
    const [fact] = await settled(b.data.memories.list(id));
    await settled(b.data.memories.update(fact.id, { content: "Another." }));
    expect(await changed).toMatchObject({ kind: "facts_changed" });
    await settled(a.data.memories.consolidate(id));
    await quiet();
    expect((await onceEach(store)).slice(3).map(({ purpose, outcome }) => [purpose, outcome])).toEqual([["consolidation", "discarded"], ["consolidation", "whole"]]);
  });
});

describe("a card written by the assistant", () => {
  const CARD = { name: "Mira", description: "She lives by the harbour.", personality: "Wary.", greeting: "Looking for something?" };
  const begin = async (w: Win, over: Record<string, unknown> = {}) =>
    (await settled(w.data.characters.assist.start({ prompt: "A thief of the docks.", kind: "character", existing: {}, model_id: null, client_id: w.kv.id32(), ...over } as never))).id;
  async function written(w: Win, id: string) {
    let state = await settled(w.data.characters.assist.state(id));
    while (state.running) {
      await vi.advanceTimersByTimeAsync(SECOND);
      state = await settled(w.data.characters.assist.state(id));
    }
    return state;
  }

  test("is a line under the card's name when it is one saved, and under none when it is not", async () => {
    const { store, a, card } = await scene();
    store.model.queue("stream", ...Array.from({ length: 2 }, () => ({ pieces: [JSON.stringify(CARD)], usage: COUNTED, credits: 0.31 })));
    const draft = await begin(a, { existing: { name: "Mira" }, kind: "scenario" });
    await written(a, draft);
    const known = await begin(a, { card_id: card, existing: { name: " Ana " } });
    await written(a, known);
    await quiet();
    const said = { purpose: "card", outcome: "whole", conversation_id: null, conversation_title: null, message_id: null, cost: 0.31, cost_source: "reported" };
    expect(await onceEach(store)).toMatchObject([
      { ...said, job_id: draft, card_id: null, card_name: null, card_kind: "scenario" },
      { ...said, job_id: known, card_id: card, card_name: "Ana", card_kind: "character" },
    ]);
  });

  test("taken away by another page was stopped", async () => {
    const { store, a } = await scene();
    store.model.queue("stream", { pieces: JSON.stringify(CARD).split(" "), every: 2 * SECOND });
    const job = await begin(a);
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    await new FakeHost(store).storage.delete({ key: `t/assist/${job}` });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await onceEach(store)).toMatchObject([{ outcome: "stopped", job_id: job }]);
  });

  test("refused for its price and asked again is two lines; stopped, or failed, it is so", async () => {
    const { store } = await scene();
    await new FakeHost(store).storage.set({ key: `hm/${ASKED}`, value: { reasons: 1 } });
    const b = await windowOn(store);
    store.model.queue("stream", { pieces: [], fail: { code: "quota_exceeded", after: -1 } }, { pieces: [JSON.stringify(CARD)], usage: COUNTED });
    await written(b, await begin(b));
    store.model.queue("stream", { pieces: JSON.stringify(CARD).split(" "), every: 2 * SECOND }, { pieces: ['{"name": "Mi', 'ra"'], fail: { code: "provider_error", after: 1 } });
    const stopped = await begin(b);
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    await settled(b.data.characters.assist.stop(stopped));
    await written(b, await begin(b));
    await quiet();
    expect((await onceEach(store)).map(({ attempt, outcome, cost }) => [attempt, outcome, cost === 0])).toEqual([
      [0, "refused", true], [1, "whole", false], [0, "stopped", false], [0, "failed", false],
    ]);
  });
});

describe("a turn whose window closed", () => {
  /** Asks how the turn stands until it is over, as a page showing the conversation does. */
  const seen = (w: Win, id: string) => until(async () => (await w.data.turns.state(id)).running === false, 5 * MINUTE);

  test("is one line, ended by the window that takes it over with what the host counted", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(60), every: 500, usage: COUNTED });
    await send(a, id);
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 20);
    const [running] = await onceEach(store);
    a.host.halt();
    const b = await windowOn(store);
    await seen(b, id);
    await quiet();
    const keys = await kept(store);
    expect(keys).toHaveLength(1);
    expect(await onceEach(store)).toEqual([{
      ...running, outcome: "whole", ended_at: expect.any(String), model_served: ASKED, tokens_in: 2_091, tokens_out: 83, tokens_source: "server",
      cost: PAID, cost_source: "computed", usage_raw: expect.objectContaining({ total_prompt_tokens: 2_091 }),
    }]);
  });

  test.each<[string, number, Partial<Script>]>([
    ["reads it to its end", 0, {}], ["reads it back long after its end", 3 * MINUTE, {}],
    ["finds that it failed on its way", 0, { fail: { code: "APP_PROVIDER_ERROR", after: 50 } }],
  ])("is at what the host says it took, once, by the window that %s", async (_, gap, script) => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(60), every: 500, usage: COUNTED, credits: 0.31, ...script });
    await send(a, id);
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 20);
    a.host.halt();
    await vi.advanceTimersByTimeAsync(gap);
    const b = await windowOn(store);
    await seen(b, id);
    await quiet();
    expect(await onceEach(store)).toMatchObject([{ ...TOOK, outcome: script.fail ? "failed" : "whole" }]);
    expect(await settled(b.data.spending!.summary({}))).toMatchObject({ total: 0.31, calls: 1 });
  });

  test("and stopped by the window that takes it over, is at what the host says it took", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(300), every: 500, usage: COUNTED, credits: 0.31, afterCancel: 4 });
    await send(a, id);
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 20);
    a.host.halt();
    const b = await windowOn(store);
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    await b.clock.serverTime();
    await settled(b.data.turns.stop(id));
    await quiet();
    expect(store.model.runs[0].status).toBe("cancelled");
    expect(await onceEach(store)).toMatchObject([{ ...TOOK, outcome: "stopped" }]);
  });

  test("before its line could be put down has it written whole by the window that takes it over, as the first would have", async () => {
    const { store, a, id, card } = await scene();
    a.before = (call, key) => (call === "set" && key.startsWith("spend/") ? new Promise(() => {}) : undefined);
    store.model.queue("run", { pieces: words(60), every: 500, usage: COUNTED });
    const at = Date.now();
    await send(a, id, "Hello there.");
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 20);
    a.host.halt();
    const b = await windowOn(store);
    await seen(b, id);
    await quiet();
    const [line] = await onceEach(store);
    expect(line).toMatchObject({
      purpose: "reply", attempt: 0, outcome: "whole", day: "2026-11-30", conversation_title: "Hello there.", card_id: card, card_name: "Ana", tokens_in: 2_091, cost: PAID,
    });
    // When the call left, not when it was taken over.
    expect(Date.parse(line.started_at) - at).toBeLessThan(2 * SECOND);
  });

  test("whose root says nothing of its call, written before calls left a line, is taken over with none", async () => {
    const { store, a, id } = await scene();
    a.before = (call, key) => (call === "set" && key.startsWith("spend/") ? new Promise(() => {}) : undefined);
    store.model.queue("run", { pieces: words(60), every: 500 });
    await send(a, id);
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 20);
    a.host.halt();
    const { asked, ...turn } = rootOf(store, id).turn!;
    void asked;
    await new FakeHost(store).storage.set({ key: `t/${id}`, value: { turn, last: null }, metadata: { run: turn.run_id } });
    const b = await windowOn(store);
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    await b.clock.serverTime();
    await seen(b, id);
    await quiet();
    expect((await b.story.read(id))!.messages.at(-1)!.content).toBe(words(60).join("").trimEnd());
    expect(await linesOf(store)).toEqual([]);
  });

  test.each(["APP_RATE_LIMITED", "APP_QUOTA_EXCEEDED"])("whose words are gone, known failed by its status alone (%s), was not turned away: it had written", async (code) => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(60), every: 100, firstAfter: 1_500, fail: { code, after: 50 } });
    await send(a, id);
    await until(() => rootOf(store, id).turn?.stream_id != null);
    a.host.halt();
    await vi.advanceTimersByTimeAsync(8 * MINUTE);
    const b = await windowOn(store);
    await b.clock.serverTime();
    await seen(b, id);
    await quiet();
    expect(await onceEach(store)).toMatchObject([{ outcome: "failed", tokens_source: "estimated", cost_source: "computed" }]);
  });

  test("whose call its root names, and the host knows no more, failed: it may have been written", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(60), every: 500, firstAfter: 200 * SECOND });
    await send(a, id);
    await until(() => rootOf(store, id).turn?.stream_id != null);
    a.host.halt();
    const b = await windowOn(store, { window: a.host.id });
    b.before = (call) => {
      if (call === "runStatus") b.host.failNext("runStatus", "not_found");
    };
    await seen(b, id);
    await quiet();
    expect(await onceEach(store)).toMatchObject([{ outcome: "failed", tokens_source: "estimated" }]);
  });

  test("stopped by the window that takes it over once its root names its call, is so, and the host is asked nothing of it", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(60), every: 500, firstAfter: 200 * SECOND });
    await send(a, id);
    await until(() => rootOf(store, id).turn?.stream_id != null);
    a.host.halt();
    const b = await windowOn(store, { window: a.host.id });
    await settled(b.data.turns.stop(id));
    await quiet();
    expect(await onceEach(store)).toMatchObject([{ outcome: "stopped", tokens_out: 0 }]);
    expect(b.calls.some(({ call }) => call === "runStatus")).toBe(false);
  });

  test("by a page whose clock is ahead of the one that takes it over has its line ended at once", async () => {
    const { store, a, id } = await scene({ skew: HOUR });
    store.model.queue("run", { pieces: words(60), every: 500, usage: COUNTED });
    await send(a, id);
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 20);
    a.host.halt();
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    const b = await windowOn(store);
    await b.clock.serverTime();
    await seen(b, id);
    // It may close soon after the reply: nobody else can have put the line down since.
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(await onceEach(store)).toMatchObject([{ outcome: "whole", cost: PAID }]);
  });

  test("by a page whose clock is behind, begun after everything was cleared and its line never put down, is written by the window that takes it over", async () => {
    const { store, a, id } = await scene({ skew: -2 * HOUR });
    const clearer = await windowOn(store);
    await settled(clearer.data.spending!.clear({ dryRun: false }));
    await vi.advanceTimersByTimeAsync(MINUTE);
    // Nothing of its calls reaches Spending.
    a.host.beforeCall = (call, key) => (call === "set" && key.startsWith("spend/") ? new Promise<void>(() => {}) : undefined);
    store.model.queue("run", { pieces: words(60), every: 500, usage: COUNTED });
    await send(a, id);
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 20);
    a.host.halt();
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    const b = await windowOn(store);
    await b.clock.serverTime();
    await seen(b, id);
    await quiet();
    expect((await linesOf(store)).map(({ outcome }) => outcome)).toEqual(["whole"]);
  });

  test("by a page whose clock is ahead, ended then cleared before its turn was let go, stays cleared when another window takes it over", async () => {
    const { store, a, id } = await scene({ skew: HOUR });
    // Its page goes as it lets its turn go: the root still names the call, as it was last written while the reply came.
    a.host.beforeCall = (call, key, asked) =>
      call === "set" && key === `t/${id}` && (asked as { value?: Root }).value?.turn === null ? new Promise<void>(() => {}) : undefined;
    store.model.queue("run", { pieces: words(8), every: 500, usage: COUNTED });
    await send(a, id);
    await until(async () => (await linesOf(store)).some(({ outcome }) => outcome === "whole"));
    a.host.halt();
    const clearer = await windowOn(store);
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    await settled(clearer.data.spending!.clear({ dryRun: false }));
    expect(await linesOf(store)).toEqual([]);
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    const b = await windowOn(store);
    await b.clock.serverTime();
    await seen(b, id);
    await quiet();
    expect(rootOf(store, id).turn).toBeNull();
    expect(await linesOf(store)).toEqual([]);
  });

  test("though its page is back leaves the line to the window that has the turn", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(240), every: 500, usage: COUNTED });
    await send(a, id);
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 20);
    a.host.sleep();
    await vi.advanceTimersByTimeAsync(65 * SECOND);
    const b = await windowOn(store);
    await b.clock.serverTime();
    await b.data.turns.state(id);
    expect(rootOf(store, id).turn!.page).toBe(b.root.PAGE);
    a.host.wake();
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(rootOf(store, id).turn).not.toBeNull();
    expect(await onceEach(store)).toMatchObject([{ outcome: "running" }]);
    await until(ended(store, id));
    await quiet();
    expect(await onceEach(store)).toMatchObject([{ outcome: "whole", cost: PAID }]);
  });

  test("a second ask taken over is ended as the second", async () => {
    const { store, a, id } = await scene();
    a.before = (call, key) => (call === "set" && key.startsWith("spend/") && store.model.runs.length > 1 ? new Promise(() => {}) : undefined);
    store.model.queue("run", { pieces: [], firstAfter: 5 * SECOND }, { pieces: words(60), every: 500 });
    await send(a, id);
    await until(() => store.model.runs.length === 2 && (rootOf(store, id).turn?.partial ?? "").length > 20);
    a.host.halt();
    const b = await windowOn(store);
    await seen(b, id);
    await quiet();
    const lines = await onceEach(store);
    expect(lines[1]).toMatchObject({ attempt: 1, outcome: "whole" });
    expect(lines).toHaveLength(2);
  });

  test("and taken over hours later, it replaces its line left running, which counted as stopped until then", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(60), every: 500, usage: COUNTED });
    await send(a, id);
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 20);
    a.host.halt();
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    const metas = async () => (await kept(store)).map(({ meta }) => meta);
    const clocks = () => ({ server: Date.now(), device: Date.now() });
    const all = { days: "all", today: "2026-12-31" } as const;
    expect(totalFromMeta(await metas(), all, clocks()).calls).toBe(1);
    const b = await windowOn(store);
    await b.clock.serverTime();
    await seen(b, id);
    await quiet();
    // Its session is long gone, and what it wrote with it: what had come was read and written.
    expect(await onceEach(store)).toMatchObject([{ outcome: "failed", tokens_source: "estimated", cost_source: "computed" }]);
    expect(totalFromMeta(await metas(), all, clocks()).calls).toBe(1);
  });

  /** A window that goes the moment its reply is in the story, its turn still in the root, and its line still
   *  running: the end of it never leaves. */
  async function wroteThenClosed(mode: "send" | "regenerate" | "continue", script: Script) {
    const { store, a, id } = await scene();
    if (mode !== "send") await reply(store, a, id, { pieces: ["First."] });
    await quiet();
    const asked = store.model.runs.length;
    store.model.queue("run", script);
    a.before = (call, key) => {
      const over = store.model.runs.length > asked && Date.now() >= store.model.runs.at(-1)!.until;
      return over && call === "set" && key.startsWith("spend/") ? new Promise(() => {}) : undefined;
    };
    await a.data.turns.start({ conversation_id: id, mode, ...(mode === "send" ? { content: "Hello." } : {}) });
    const kept = () => JSON.stringify((store.peek(`c/${id}`) as { recent: unknown }).recent);
    const before = kept();
    a.host.afterCall = (call, key) => {
      if (call === "set" && key === `c/${id}` && kept() !== before) a.host.halt();
    };
    await until(() => kept() !== before);
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(rootOf(store, id).turn).not.toBeNull();
    const b = await windowOn(store);
    return { store, b, id };
  }

  test.each(["send", "regenerate", "continue"] as const)("after its reply was written, by a %s, ends its line all the same, with what the reply kept of the host's count", async (mode) => {
    const { store, b, id } = await wroteThenClosed(mode, { pieces: ["Fresh ", "bread."], usage: COUNTED, model: SERVED });
    const before = store.model.runs.length;
    expect((await linesOf(store)).at(-1)).toMatchObject({ outcome: "running" });
    await seen(b, id);
    await quiet();
    expect(store.model.runs).toHaveLength(before);
    expect((await onceEach(store)).at(-1)).toMatchObject({
      outcome: "whole", model_id: SERVED, tokens_in: 2_091, tokens_out: 83, tokens_source: "server", cost: (2_091 * 200 + 83 * 800) / 1e6, variant: mode === "regenerate" ? 1 : 0,
    });
  });

  test.each<[string, Script, boolean]>([
    ["ran into its ceiling", { pieces: ["Fresh ", "bread"], stop: "maxTokens", usage: COUNTED }, true],
    ["was stopped for repeating itself", LOOPS, true],
    ["ended on its own", { pieces: ["Fresh ", "bread."], usage: COUNTED }, false],
  ])("after a reply that %s was written, says of its line whether it was cut", async (_, script, cut) => {
    const { store, b, id } = await wroteThenClosed("send", script);
    await seen(b, id);
    await quiet();
    expect(await onceEach(store)).toMatchObject([{ outcome: "whole", cut }]);
  });

  test("after another version was written, counts that version's words, and after more of a reply, what its root says came", async () => {
    const long = words(40).join("");
    const version = await wroteThenClosed("regenerate", { pieces: [long] });
    await seen(version.b, version.id);
    await quiet();
    expect((await onceEach(version.store)).at(-1)).toMatchObject({ tokens_out: estimateTokens(long.trimEnd()), tokens_source: "estimated" });
    const more = await wroteThenClosed("continue", { pieces: words(8), every: SECOND });
    const { partial } = rootOf(more.store, more.id).turn!;
    expect(partial).not.toBe("");
    await seen(more.b, more.id);
    await quiet();
    expect((await onceEach(more.store)).at(-1)).toMatchObject({ tokens_out: estimateTokens(partial), tokens_source: "estimated" });
  });

  test("after a reply cut by a failure was written, ends its line as failed, what it says estimated", async () => {
    const { store, b, id } = await wroteThenClosed("send", { pieces: ["Half a ", "loaf"], fail: { code: "APP_PROVIDER_ERROR", after: 1 } });
    await seen(b, id);
    await quiet();
    expect(await onceEach(store)).toMatchObject([{ outcome: "failed", tokens_out: estimateTokens("Half a"), tokens_source: "estimated" }]);
  });

  test("after a reply the person stopped was written, ends its line as stopped", async () => {
    const { store, a, id } = await scene();
    let gone = false;
    a.before = (call, key) => (gone && call === "set" && !key.startsWith("c/") ? new Promise(() => {}) : undefined);
    store.model.queue("run", { pieces: words(60), every: 500 });
    await send(a, id);
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 20);
    gone = true;
    void a.data.turns.stop(id);
    await until(() => (store.peek(`c/${id}`) as { last_position: number }).last_position === 2);
    a.host.halt();
    const b = await windowOn(store);
    await seen(b, id);
    await quiet();
    const said = (await b.story.read(id))!.messages.at(-1)!.content;
    expect(await onceEach(store)).toMatchObject([{ outcome: "stopped", tokens_out: estimateTokens(said), tokens_source: "estimated" }]);
  });

  test("more of a reply, whose story cannot be read by the window that takes it over, is stopped with what had come", async () => {
    const { store, a, id } = await scene();
    await reply(store, a, id, { pieces: ["First."] });
    store.model.queue("run", { pieces: words(60), every: 500 });
    await a.data.turns.start({ conversation_id: id, mode: "continue" });
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 20);
    a.host.halt();
    await new FakeHost(store).storage.set({ key: `c/${id}`, value: { broken: true } });
    const b = await windowOn(store);
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    await b.clock.serverTime();
    void b.data.turns.stop(id).catch(() => {});
    await until(ended(store, id));
    await quiet();
    expect((await onceEach(store))[1]).toMatchObject({ purpose: "continue", outcome: "stopped", tokens_source: "estimated" });
  });

  /** A window where the list of prices cannot be had. */
  async function unpriced(store: FakeStore, options: Parameters<typeof openWindow>[1] = {}) {
    const w = await windowOn(store, options);
    w.before = (call) => {
      if (call === "catalog") w.host.failNext("catalog", "provider_error");
    };
    return w;
  }

  test("is priced as its line began, though the window that takes it over cannot read the prices", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(60), every: 500, usage: COUNTED });
    await send(a, id);
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 20);
    a.host.halt();
    const b = await unpriced(store);
    await seen(b, id);
    await quiet();
    expect(await onceEach(store)).toMatchObject([{ outcome: "whole", tokens_in: 2_091, model_name: "Qwen 3.8 Flash", price_in: 129, cost: PAID, cost_source: "computed" }]);
  });

  test("once its page had ended its line, keeps that cost when it is read again by a window that cannot read the prices", async () => {
    const { store, a, id } = await scene();
    // The line is ended, and the reply never gets to the story.
    a.before = (call, key) => {
      const over = store.model.runs.length > 0 && Date.now() >= store.model.runs[0].until;
      return over && call === "set" && key.startsWith("c/") ? new Promise(() => {}) : undefined;
    };
    store.model.queue("run", { pieces: ["Fresh ", "bread."], usage: COUNTED });
    await send(a, id);
    await until(async () => (await linesOf(store))[0]?.outcome === "whole");
    const before = await onceEach(store);
    a.host.halt();
    const b = await unpriced(store);
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    await b.clock.serverTime();
    await seen(b, id);
    await quiet();
    expect(await onceEach(store)).toEqual([{ ...before[0], ended_at: expect.any(String) }]);
    expect(modelsServed((await kept(store)).map(({ meta }) => meta)).get(ASKED)?.name).toBe("Qwen 3.8 Flash");
  });

  test("after its reply was written, its line left running, is at what the host says it took", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["Fresh ", "bread."], usage: COUNTED, credits: 0.31 });
    a.host.afterCall = (call, key) => {
      if (call === "set" && key === `c/${id}` && store.model.runs.length > 0 && Date.now() >= store.model.runs[0].until) a.host.halt();
    };
    await send(a, id);
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    expect(await onceEach(store)).toMatchObject([{ outcome: "running" }]);
    const b = await windowOn(store);
    await b.clock.serverTime();
    await seen(b, id);
    await quiet();
    expect(store.model.runs).toHaveLength(1);
    expect(await onceEach(store)).toMatchObject([{ ...TOOK, outcome: "whole" }]);
  });

  test("after its reply was written and its line ended, leaves that end as it is: the host was read to its end there", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: ["Fresh bread."], usage: COUNTED });
    // Its turn is never let go: the write that would do it hangs.
    let spoken = false;
    a.before = (call, key) => {
      spoken ||= call === "set" && key === `c/${id}` && store.model.runs.length > 0;
      return spoken && call === "set" && key === `t/${id}` ? new Promise(() => {}) : undefined;
    };
    await send(a, id);
    await until(async () => (await linesOf(store))[0]?.outcome === "whole");
    await quiet();
    const before = await onceEach(store);
    expect(before[0].usage_raw).not.toBeNull();
    a.host.halt();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    const b = await windowOn(store);
    await b.clock.serverTime();
    await seen(b, id);
    await quiet();
    expect(await onceEach(store)).toEqual(before);
  });

  test("taken over by another tab as that one closes, its conversation deleted on a full storage before anybody else can take it, stays as it began, and counts as stopped an hour on", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(300), every: 500, usage: COUNTED });
    await send(a, id);
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 20);
    const first = rootOf(store, id).turn!.page;
    // The other tab of the same window takes it at once, and is gone before it hears that it has it.
    const b = await windowOn(store, { window: a.host.id });
    b.host.afterCall = (call, key) => {
      if (call === "set" && key === `t/${id}`) b.host.halt();
    };
    void b.data.turns.state(id);
    await until(() => rootOf(store, id).turn!.page !== first);
    // The first finds out as it beats, and leaves the reply, with its line, to whoever has it now.
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    // Its stop is one more key, which a full storage refuses: the deletion goes on without it.
    const c = await windowOn(store);
    // Known already: the refusal is of the stop, not of the write that asks the host's time.
    await settled(c.clock.serverTime());
    c.before = (call, key) => {
      if (call === "set" && key.endsWith("/stop")) c.host.failNext("set", "quota_exceeded");
    };
    await settled(c.data.conversations.remove(id));
    await quiet();
    expect(store.peek(`t/${id}`)).toBeUndefined();
    const [left] = await onceEach(store);
    expect(left).toMatchObject({ outcome: "running", cost: null });
    expect(await settled(c.data.spending!.summary({}))).toMatchObject({ calls: 0 });
    // Its prompt as it was estimated, and nothing of what it wrote.
    await vi.advanceTimersByTimeAsync(61 * MINUTE);
    const said = await settled(c.data.spending!.summary({}));
    expect(said).toMatchObject({ calls: 1 });
    expect(said.total).toBeCloseTo(energy(left.tokens_in, 0), 6);
    expect(await (await settled(c.data.spending!.exportCsv({}))).blob.text()).toContain(",stopped,");
  });

  test("whose conversation is deleted before it is taken over is stopped, with what had come", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(60), every: 500, usage: COUNTED });
    await send(a, id);
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 20);
    a.host.halt();
    const partial = rootOf(store, id).turn!.partial;
    const b = await windowOn(store, { window: a.host.id });
    // Its story goes while this page is taking the turn over.
    b.before = async (call, key) => {
      if (call === "list" && key === `f/${id}`) {
        b.before = null;
        await new FakeHost(store).storage.delete({ key: `c/${id}` });
      }
    };
    void b.data.turns.stop(id).catch(() => {});
    await vi.advanceTimersByTimeAsync(30 * SECOND);
    expect(await onceEach(store)).toMatchObject([{ outcome: "stopped", conversation_id: id, conversation_title: "Hello.", tokens_out: estimateTokens(partial) }]);
  });

  test.each([["the host had it", false], ["nothing says that it did not", true]])("whose conversation is deleted, its turn with it, before anything says that its call left, is stopped all the same: %s", async (_, mute) => {
    const { store, a, id } = await scene();
    a.host.afterCall = (call) => {
      if (call === "run") a.host.halt();
    };
    store.model.queue("run", { pieces: words(60), every: 500 });
    void send(a, id);
    await until(() => store.model.runs.length === 1);
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    const b = await windowOn(store);
    await b.clock.serverTime();
    let there = true;
    b.before = async (call, key) => {
      if (mute && call === "runStatus") b.host.failNext("runStatus", "transport");
      if (there && call === "list" && key === `f/${id}`) {
        there = false;
        for (const gone of [`c/${id}`, `t/${id}`]) await new FakeHost(store).storage.delete({ key: gone });
      }
    };
    void b.data.turns.stop(id).catch(() => {});
    await vi.advanceTimersByTimeAsync(30 * SECOND);
    expect(await onceEach(store)).toMatchObject([{ outcome: "stopped", conversation_id: id, tokens_source: "estimated" }]);
  });

  test("before anything was sent leaves no line, nor does a call that was lost on its way", async () => {
    for (const at of ["session", "run"] as const) {
      const { store, a, id } = await scene();
      a.before = (call) => {
        if (call === at) a.host.halt();
      };
      void send(a, id);
      await until(() => a.calls.some((c) => c.call === at));
      await vi.advanceTimersByTimeAsync(70 * SECOND);
      const b = await windowOn(store);
      await b.clock.serverTime();
      await seen(b, id);
      await quiet();
      expect(await onceEach(store), at).toEqual([]);
    }
  });

  test.each([["the host has", true], ["never reached the host", false]])("stopped by the window that takes it over, before anything says whether it left, a call that %s has a line as the host tells", async (_, reached) => {
    const { store, a, id } = await scene();
    // Its page goes as it sends its call, whose stream it never names, and before its line is down.
    a.host.afterCall = (call) => {
      if (call === "run") a.host.halt();
    };
    a.before = (call) => {
      if (call === "run" && !reached) a.host.halt();
    };
    store.model.queue("run", { pieces: words(60), every: 500 });
    void send(a, id);
    await until(() => a.calls.some(({ call }) => call === "run"));
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    const b = await windowOn(store);
    await b.clock.serverTime();
    expect(await linesOf(store)).toEqual([]);
    await settled(b.data.turns.stop(id));
    await quiet();
    expect(store.model.runs).toHaveLength(reached ? 1 : 0);
    expect((await onceEach(store)).map(({ outcome }) => outcome)).toEqual(reached ? ["stopped"] : []);
  });

  test.each<[string, (b: Win) => Hook]>([
    ["takes a while to say so", () => (call) => (call === "runStatus" ? new Promise((resolve) => setTimeout(resolve, 3 * SECOND)) : undefined)],
    ["is not heard the first time", (b) => (call) => {
      if (call === "runStatus" && b.calls.filter((each) => each.call === "runStatus").length === 1) b.host.failNext("runStatus", "transport");
    }],
  ])("stopped by the window that takes it over, a call that never left its page has no line, though the host %s", async (_, hook) => {
    const { store, a, id } = await scene();
    a.before = (call) => {
      if (call === "run") a.host.halt();
    };
    void send(a, id);
    await until(() => a.calls.some(({ call }) => call === "run"));
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    const b = await windowOn(store);
    await b.clock.serverTime();
    b.before = hook(b);
    await settled(b.data.turns.stop(id));
    await quiet();
    expect(await onceEach(store)).toEqual([]);
  });

  test("given up before it was sent, by a window that closes before it lets its turn go, a call has no line", async () => {
    const { store, a, id } = await scene();
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    let given = false;
    a.before = async (call, key) => {
      if (call === "set" && key === `c/${id}`) {
        // The message is refused once the root has the session, and when the call was to leave.
        while (!rootOf(store, id).turn?.asked) await pause(100);
        a.host.failNext("set", "quota_exceeded");
        given = true;
      } else if (call === "set" && key === `t/${id}` && given) {
        await pause(5 * SECOND);
        a.host.halt();
      }
    };
    expect(await refusal(send(a, id))).toMatchObject({ kind: "storage_full" });
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    expect(rootOf(store, id).turn).toMatchObject({ asked: { attempt: 0 } });
    const b = await windowOn(store);
    await b.clock.serverTime();
    await settled(b.data.turns.stop(id));
    await quiet();
    expect(await onceEach(store)).toEqual([]);
  });

  test.each([["its message is refused", false], ["it is stopped", true]])("given up by its own window before it was sent, as %s, once another has taken the turn over, a call has no line", async (_, stopped) => {
    const { store, a, id } = await scene();
    const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    let until70 = Infinity;
    a.before = async (call, key) => {
      if (call === "set" && key === `c/${id}` && until70 === Infinity) {
        // Its call is to leave once its message is in the story, which takes it more than a minute.
        while (!rootOf(store, id).turn?.asked) await pause(100);
        until70 = Date.now() + 70 * SECOND;
        if (stopped) void a.data.turns.stop(id).catch(() => {});
        await pause(70 * SECOND);
        if (!stopped) a.host.failNext("set", "quota_exceeded");
      } else if (call === "set" && key === `t/${id}` && Date.now() < until70 && until70 < Infinity) await pause(until70 - Date.now());
    };
    void send(a, id).catch(() => {});
    await until(() => until70 < Infinity);
    await vi.advanceTimersByTimeAsync(65 * SECOND);
    const b = await windowOn(store);
    await b.clock.serverTime();
    const { page } = rootOf(store, id).turn!;
    // The other reads the story as the first lets the turn go and closes its session.
    b.before = (call, key) => (call === "list" && key === `f/${id}` ? pause(20 * SECOND) : undefined);
    void b.data.turns.stop(id).catch(() => {});
    await until(() => rootOf(store, id).turn?.page !== page);
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(store.model.runs).toEqual([]);
    expect(await onceEach(store)).toEqual([]);
  });

  test.each([["", 0, false], [", its storage slow", 4 * SECOND, false], [", the host saying nothing", 0, true], [", another reply written since", 0, false]])("taken over by a window that falls asleep, then by another, a call that never left its page has no line when the first wakes%s", async (how, ms, mute) => {
    const { store, a, id } = await scene();
    a.before = (call) => {
      if (call === "run") a.host.halt();
    };
    void send(a, id);
    await until(() => a.calls.some(({ call }) => call === "run"));
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    const b = await windowOn(store);
    await b.clock.serverTime();
    const { page } = rootOf(store, id).turn!;
    b.host.afterCall = (call, key) => {
      if (call === "set" && key === `t/${id}`) b.host.sleep();
    };
    void b.data.turns.state(id).catch(() => {});
    await until(() => rootOf(store, id).turn!.page !== page);
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    const c = await windowOn(store);
    await c.clock.serverTime();
    await settled(c.data.turns.stop(id));
    await quiet();
    expect(await onceEach(store)).toEqual([]);
    const since = how.includes("another reply") ? 1 : 0;
    if (since) await reply(store, c, id);
    await quiet();
    b.host.afterCall = null;
    b.before = (call) => {
      if (mute && call === "runStatus") b.host.failNext("runStatus", "transport");
      return ms && ["get", "set", "list"].includes(call) ? new Promise((resolve) => setTimeout(resolve, ms)) : undefined;
    };
    b.host.wake();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(await onceEach(store)).toHaveLength(since);
  });

  test("stopped by the window that takes it over while the host says nothing of whether it had the call, ends its line all the same", async () => {
    const { store, a, id } = await scene();
    // Its page goes as its call lands, its line down, its stream not named yet.
    a.before = (call) => (call === "run" ? new Promise((resolve) => setTimeout(resolve, 4 * SECOND)) : undefined);
    a.host.afterCall = (call) => {
      if (call === "run") a.host.halt();
    };
    store.model.queue("run", { pieces: words(60), every: 500 });
    await send(a, id);
    await until(() => store.model.runs.length === 1);
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    const b = await windowOn(store);
    await b.clock.serverTime();
    b.before = (call) => (call === "runStatus" ? new Promise(() => {}) : undefined);
    await settled(b.data.turns.stop(id));
    await quiet();
    expect(await onceEach(store)).toMatchObject([{ outcome: "stopped", tokens_source: "estimated" }]);
    await b.kv.idle();
  });

  test.each([["says it never had it, is for nothing", "not_found", "refused"], ["cannot tell of it, is stopped", "rate_limited", "stopped"]])("stopped by the window that takes it over, its line down and nothing more known of its call, when the host %s", async (_, code, outcome) => {
    const { store, a, id } = await scene();
    a.before = (call) => (call === "run" ? new Promise(() => {}) : undefined);
    void send(a, id);
    await until(async () => (await linesOf(store)).length === 1);
    a.host.halt();
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    const b = await windowOn(store);
    await b.clock.serverTime();
    b.before = (call) => {
      if (call === "runStatus") b.host.failNext("runStatus", code);
    };
    await settled(b.data.turns.stop(id));
    await quiet();
    expect((await linesOf(store)).map((line) => [line.outcome, line.cost === 0])).toEqual([[outcome, outcome === "refused"]]);
  });

  test("a call that was lost on its way ends the line put down for it, for nothing", async () => {
    const { store, a, id } = await scene();
    a.before = (call) => (call === "run" ? new Promise(() => {}) : undefined);
    void send(a, id);
    await until(async () => (await linesOf(store)).length === 1);
    a.host.halt();
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    const b = await windowOn(store);
    await b.clock.serverTime();
    await seen(b, id);
    await quiet();
    expect(await onceEach(store, { lost: 1 })).toMatchObject([{ outcome: "refused", tokens_in: 0, cost: 0 }]);
  });

  test("that slept as it was about to send it, and wakes once another has ended the turn, leaves it one line", async () => {
    const { store, a, id } = await scene();
    a.host.afterCall = (call, key) => {
      if (call === "set" && key === `t/${id}` && rootOf(store, id).turn?.asked) a.host.sleep();
    };
    void send(a, id);
    await until(() => rootOf(store, id).turn?.asked !== undefined);
    // Past the time its session lives: nobody can tell any more whether the call was made.
    await vi.advanceTimersByTimeAsync(40 * MINUTE);
    const b = await windowOn(store);
    await b.clock.serverTime();
    await seen(b, id);
    await quiet();
    expect(await linesOf(store)).toMatchObject([{ outcome: "failed", tokens_source: "estimated" }]);
    a.host.wake();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(store.model.refused).toHaveLength(1);
    expect((await linesOf(store)).map(({ outcome }) => outcome)).toEqual(["failed"]);
  });

  test("that slept as it was about to send it, and wakes once another was told that the host never had it, is refused its call, which is for nothing", async () => {
    const { store, a, id } = await scene();
    a.host.afterCall = (call, key) => {
      if (call === "set" && key === `t/${id}` && rootOf(store, id).turn?.asked) a.host.sleep();
    };
    void send(a, id);
    await until(() => rootOf(store, id).turn?.asked !== undefined);
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    const b = await windowOn(store);
    await b.clock.serverTime();
    await settled(b.data.turns.stop(id));
    await quiet();
    expect(await onceEach(store)).toEqual([]);
    a.host.afterCall = null;
    a.host.wake();
    await vi.advanceTimersByTimeAsync(MINUTE);
    // Nobody reads it any more: it must not be paid for.
    expect(store.model.runs).toEqual([]);
    expect((await onceEach(store)).map(({ outcome, cost }) => [outcome, cost])).toEqual(store.model.refused.map(() => ["refused", 0]));
  });

  test("never sent, and taken over twice, adds no line though the second is slow to end it: the first was told so, and noted it", async () => {
    const { store, a, id } = await scene();
    a.host.afterCall = (call, key) => {
      if (call === "set" && key === `t/${id}` && rootOf(store, id).turn?.asked) a.host.halt();
    };
    void send(a, id);
    await until(() => rootOf(store, id).turn?.asked !== undefined);
    const slowly = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    /** A window that takes the turn over, and is `read` ms at the card its prompt was made of. */
    const taking = async (read: number) => {
      await vi.advanceTimersByTimeAsync(70 * SECOND);
      const w = await windowOn(store);
      await w.clock.serverTime();
      w.before = (call, key) => (call === "get" && key.startsWith("char/") ? slowly(read) : undefined);
      void w.data.turns.stop(id).catch(() => {});
      await until(() => rootOf(store, id).turn?.page === w.root.PAGE);
      return w;
    };
    const b = await taking(80 * SECOND);
    const c = await taking(30 * SECOND);
    // Told that the host never had it, the first notes it, lets the turn go and closes its session: the host
    // can no longer tell the second, whose end takes longer than the line waits for it.
    c.before = (call, key) => (call === "get" && key.startsWith("char/") ? slowly(30 * SECOND) : call === "set" && key.startsWith("c/") ? slowly(90 * SECOND) : undefined);
    await until(() => rootOf(store, id).turn === null);
    expect((store.peek(`t/${id}`) as { never?: string[] }).never).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(store.model.runs).toEqual([]);
    expect(await linesOf(store)).toEqual([]);
    await b.kv.idle();
  });

  test("a turn stopped from another tab as it begins is one line, though its own page puts it down and ends it later", async () => {
    const { store, a, id } = await scene();
    let late = true;
    a.before = (call, key) => {
      if (!late || call !== "set" || !key.startsWith("spend/")) return undefined;
      late = false;
      return new Promise((resolve) => setTimeout(resolve, 2 * SECOND));
    };
    store.model.queue("run", { pieces: words(60), every: 500 });
    await send(a, id);
    await until(() => rootOf(store, id).turn?.stream_id != null);
    const b = await windowOn(store, { window: a.host.id });
    await settled(b.data.turns.stop(id));
    await quiet();
    const keys = await kept(store);
    expect(keys.flatMap(({ root }) => Object.values(root.lines)).filter(({ outcome }) => outcome !== "running")).toHaveLength(1);
    await onceEach(store);
  });

  test("a turn two tabs take one from the other as it begins is one line: the second finds what the first wrote", async () => {
    const { store, a, id } = await scene();
    a.before = (call, key) => (call === "set" && key.startsWith("spend/") ? new Promise(() => {}) : undefined);
    store.model.queue("run", { pieces: words(60), every: 500 });
    await send(a, id);
    await until(() => rootOf(store, id).turn?.stream_id != null);
    a.host.halt();
    const link = { rate: 0, base: 100 };
    const b = await windowOn(store, { window: a.host.id, link });
    // It never gets to let the turn go.
    b.before = (call, key) => (call === "set" && key.startsWith("c/") ? new Promise(() => {}) : undefined);
    void b.data.turns.stop(id);
    await until(() => rootOf(store, id).turn!.page === b.root.PAGE);
    await vi.advanceTimersByTimeAsync(600);
    const c = await windowOn(store, { window: a.host.id, link });
    await settled(c.data.turns.stop(id));
    await quiet();
    expect((await onceEach(store)).map(({ outcome }) => outcome)).toEqual(["stopped"]);
  });

  test("a page back with the Energy the host said it took puts it in the place of what another estimated", async () => {
    const { store, a, id } = await scene();
    a.host.failNext("session", "permission_denied");
    // Counted by nobody: the Energy is all that is said of it.
    store.model.queue("stream", { pieces: words(8), every: 500, credits: 0.31 });
    await send(a, id);
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 3);
    let back = () => {};
    const cut = new Promise<void>((resolve) => (back = resolve));
    a.before = () => cut;
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    const b = await windowOn(store);
    await b.clock.serverTime();
    await seen(b, id);
    await quiet();
    expect(await onceEach(store)).toMatchObject([{ outcome: "failed", tokens_source: "estimated", cost_source: "computed" }]);
    back();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await onceEach(store)).toMatchObject([{ outcome: "whole", cost: 0.31, cost_source: "reported" }]);
  });

  test("a page that stopped its reply as it lost the storage does not take back what another read of it since", async () => {
    const { store, a, id } = await scene();
    store.model.queue("run", { pieces: words(40), every: 500, usage: COUNTED });
    await send(a, id);
    await until(() => (rootOf(store, id).turn?.partial ?? "").length > 20);
    // Nothing this page sends leaves until it is back.
    let back = () => {};
    const cut = new Promise<void>((resolve) => (back = resolve));
    a.before = () => cut;
    void a.data.turns.stop(id);
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    const b = await windowOn(store);
    await b.clock.serverTime();
    await seen(b, id);
    await quiet();
    const whole = await onceEach(store);
    expect(whole).toMatchObject([{ outcome: "whole", tokens_in: 2_091, cost: PAID }]);
    back();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await onceEach(store)).toEqual(whole);
  });
});

describe("the line of a turn taken over, beside the root that lets the turn go", () => {
  const next = async (store: FakeStore) => {
    const w = await windowOn(store);
    await w.clock.serverTime();
    return w;
  };
  /** A conversation whose window went as it sent its call, which the host has or never had, or once its first words had
   *  come; and the window that comes a minute later, or after the `gap`. */
  async function left(when: "before its call left" | "as the host had it" | "with words come", gap = 70 * SECOND) {
    const { store, a, id } = await scene();
    a.before = (call) => {
      if (call === "run" && when === "before its call left") a.host.halt();
    };
    a.host.afterCall = (call, key) => {
      if (when === "with words come" ? key === `t/${id}` && rootOf(store, id).turn?.partial : call === "run") a.host.halt();
    };
    store.model.queue("run", { pieces: words(60), every: 500, usage: COUNTED });
    void send(a, id);
    await until(() => (when === "with words come" ? !!rootOf(store, id).turn?.partial : a.calls.some(({ call }) => call === "run")));
    await vi.advanceTimersByTimeAsync(gap);
    return { store, id, b: await next(store) };
  }
  /** Has a window lose each answer of the host about a run. */
  const deaf = (w: Win, call: Call) => {
    if (call === "runStatus") w.host.failNext("runStatus", "transport");
  };

  test.each([
    ...[2, 4, 8, 30].flatMap((seconds) => ["had it", "says nothing of it", "closed its session long after its window"].map((how) => [seconds, how, ""] as const)),
    [8, "says nothing of it", ", while another window has its own reply there"] as const,
  ])("is kept when the answer of its release is lost, the link down %i s, and the host %s%s", async (seconds, how, other) => {
    const mute = how === "says nothing of it";
    const { store, id, b } = await left("as the host had it", how.startsWith("closed") ? 20 * MINUTE : undefined);
    let [taken, lost] = [false, 0];
    b.host.afterCall = (call, key) => {
      if (call !== "set" || key !== `t/${id}`) return;
      if (!taken) taken = true;
      else if (!lost && rootOf(store, id).turn === null) {
        lost = Date.now();
        throw new Error("The answer was lost.");
      }
    };
    b.before = (call) => {
      if (mute) deaf(b, call);
      if (lost && Date.now() - lost < seconds * SECOND) b.host.failNext(call, "transport");
    };
    void b.data.turns.stop(id).catch(() => {});
    if (other) {
      const c = await next(store);
      await until(() => lost > 0);
      await reply(store, c, id);
    }
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(lost).toBeGreaterThan(0);
    // Whatever its window could not write goes with its next reply.
    await reply(store, b, id);
    await quiet();
    expect((await onceEach(store)).map(({ outcome }) => outcome)).toEqual(["stopped", "whole", ...(other ? ["whole"] : [])]);
  });

  test.each(["as the host had it", "with words come"] as const)("is written without a look at that root, whose release hangs, for a call whose window went %s", async (when) => {
    const { store, id, b } = await left(when);
    let taken = false;
    b.host.afterCall = (call, key) => {
      if (call === "set" && key === `t/${id}`) taken = true;
    };
    b.before = (call, key) => {
      // Nothing is asked of the host about a call it was heard of.
      if (when === "with words come") deaf(b, call);
      return taken && call === "set" && key === `t/${id}` ? new Promise(() => {}) : undefined;
    };
    void b.data.turns.stop(id).catch(() => {});
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    expect(rootOf(store, id).turn).not.toBeNull();
    expect((await onceEach(store)).map(({ outcome }) => outcome)).toEqual(["stopped"]);
    // And whoever opens Spending waits for nothing.
    const from = Date.now();
    expect(await settled(b.data.spending!.summary({}))).toMatchObject({ calls: 1 });
    expect(Date.now() - from).toBeLessThan(SECOND);
  });

  test.each([["and no other window comes", false], ["and another takes the turn over meanwhile, which finds it let go", true]])("is written all the same when the release takes more than a minute, the host having closed the session long after its window, %s", async (_, another) => {
    const { store, id, b } = await left("as the host had it", 20 * MINUTE);
    const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    let taken = 0;
    b.host.afterCall = (call, key) => {
      if (call === "set" && key === `t/${id}`) taken ||= Date.now();
    };
    b.before = (call, key) => (taken && call === "set" && key === `t/${id}` ? wait(Math.max(0, taken + 80 * SECOND - Date.now())) : undefined);
    void b.data.turns.stop(id).catch(() => {});
    if (another) {
      await vi.advanceTimersByTimeAsync(65 * SECOND);
      const c = await next(store);
      // What it writes in the story takes it past the release of the first.
      c.before = (call, key) => (call === "set" && key === `c/${id}` ? wait(20 * SECOND) : undefined);
      void c.data.turns.stop(id).catch(() => {});
    }
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(rootOf(store, id).turn).toBeNull();
    expect((await onceEach(store)).map(({ outcome }) => outcome)).toEqual(["stopped"]);
  });

  test("is there as soon as Spending is opened after a stop, on a storage that takes two seconds a call", async () => {
    const { store, id, b } = await left("as the host had it");
    b.before = (call) => (["get", "set", "delete", "list"].includes(call) ? new Promise((resolve) => setTimeout(resolve, 2 * SECOND)) : undefined);
    void b.data.turns.stop(id).catch(() => {});
    await until(ended(store, id));
    const from = Date.now();
    expect(await settled(b.data.spending!.summary({}))).toMatchObject({ calls: 1 });
    expect(Date.now() - from).toBeLessThanOrEqual(8 * SECOND);
  });

  test.each([["stop", "its conversation went"], ["state", "its conversation went"], ["stop", "its link comes back late"]] as const)("is none for a call that never left its window, when the one that took the turn over, by a %s, wakes after another ended it and %s", async (how, then) => {
    const offline = then === "its link comes back late";
    const { store, id, b } = await left("before its call left");
    const { page } = rootOf(store, id).turn!;
    b.host.afterCall = (call, key) => {
      if (call === "set" && key === `t/${id}`) b.host.sleep();
    };
    void b.data.turns[how](id).catch(() => {});
    await until(() => rootOf(store, id).turn!.page !== page);
    await vi.advanceTimersByTimeAsync(70 * SECOND);
    const c = await next(store);
    await settled(c.data.turns.stop(id));
    await quiet();
    if (!offline) await settled(c.data.conversations.remove(id));
    await quiet();
    expect(await onceEach(store)).toEqual([]);
    b.host.afterCall = null;
    const woke = Date.now();
    b.before = (call, key) => {
      if (offline && key === `t/${id}` && Date.now() - woke < 6 * SECOND) b.host.failNext(call, "transport");
    };
    b.host.wake();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(await onceEach(store)).toEqual([]);
  });

  test.each([
    ["a minute later, long after it stopped waiting", 67 * SECOND, false],
    ["minutes later, its line on its way to be written by then", 9 * MINUTE, false],
    ["minutes later, its first answer lost, and as it may close its session", 9 * MINUTE, true],
  ] as const)("is none for a call that never left its window, when the host says so only as the phone that asked wakes, %s", async (_, asleep, lost) => {
    const { store, id, b } = await left("before its call left");
    let slept = 0;
    let questions = 0;
    // Asleep from its question on, or from the second where the first was answered by nobody: that call, and all it asks
    // meanwhile, wait for it to wake, the host's answer last of all.
    b.before = (call) => {
      if (call === "runStatus" && ++questions === 1 && lost) return b.host.failNext("runStatus", "transport");
      if (call === "runStatus" && !slept) slept = Date.now();
      const wakes = slept + asleep + (call === "runStatus" ? 300 : 0);
      return slept && Date.now() < wakes ? new Promise((resolve) => setTimeout(resolve, wakes - Date.now())) : undefined;
    };
    void b.data.turns.stop(id).catch(() => {});
    await vi.advanceTimersByTimeAsync(asleep + 2 * MINUTE);
    await quiet();
    expect(slept).toBeGreaterThan(0);
    expect(await onceEach(store)).toEqual([]);
    // Nothing is left open at the host for it.
    expect([...store.model.sessions.values()].filter(({ revoked }) => !revoked)).toEqual([]);
  });

  test("is there for a call the host had, when it says so only as the phone that asked wakes: at what it took", async () => {
    const { store, id, b } = await left("as the host had it");
    store.model.runs[0].script.credits = 0.31;
    let slept = 0;
    b.before = (call) => {
      if (call === "runStatus" && !slept) slept = Date.now();
      const wakes = slept + 2 * MINUTE + (call === "runStatus" ? 300 : 0);
      return slept && Date.now() < wakes ? new Promise((resolve) => setTimeout(resolve, wakes - Date.now())) : undefined;
    };
    void b.data.turns.stop(id).catch(() => {});
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(await onceEach(store)).toMatchObject([{ outcome: "stopped", cost_source: "reported", cost: 0.31 }]);
  });

  test.each([
    ["deletes its conversation", 2, 0], ["deletes its conversation", 16, 0], ["deletes its conversation", 40, 0],
    ["deletes its conversation", 16, 1], ["opens its conversation, then deletes it", 16, 1],
  ] as const)("is kept for a call the host had, its window gone as it sent it, when another %s %i minutes later, at %i s a call of the storage", async (what, minutes, slow) => {
    const { store, id, b } = await left("as the host had it", minutes * MINUTE);
    b.before = (call) => (slow && ["get", "set", "delete", "list"].includes(call) ? new Promise((resolve) => setTimeout(resolve, slow * SECOND)) : undefined);
    if (what !== "deletes its conversation") {
      void b.data.turns.state(id).catch(() => {});
      await vi.advanceTimersByTimeAsync(SECOND);
    }
    await settled(b.data.conversations.remove(id));
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(store.peek(`t/${id}`)).toBeUndefined();
    expect((await onceEach(store)).map(({ outcome }) => outcome)).toEqual([what === "deletes its conversation" ? "stopped" : "failed"]);
  });

  test("is kept for a call the host had, its window long gone, when the one that takes its turn over finds its story gone, and its root goes once it let it go", async () => {
    const { store, id, b } = await left("as the host had it", 20 * MINUTE);
    const away = (key: string) => new FakeHost(store).storage.delete({ key });
    b.before = async (call, key) => {
      if (call === "list" && key === `f/${id}` && store.peek(`c/${id}`)) await away(`c/${id}`);
    };
    b.host.afterCall = async (call, key) => {
      if (call === "set" && key === `t/${id}` && rootOf(store, id).turn === null) await away(key);
    };
    void b.data.turns.stop(id).catch(() => {});
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(store.peek(`t/${id}`)).toBeUndefined();
    expect((await onceEach(store)).map(({ outcome }) => outcome)).toEqual(["stopped"]);
  });

  test.each<[string, object, string | { code: string } | null, "none" | "there" | "gone", string | null]>([
    ["a word of it had come", { partial: "Elle" }, null, "none", "failed"],
    ["its stream was named", { stream_id: "s1" }, null, "none", "failed"],
    ["its end is read, with nothing in it", {}, "done", "none", "empty"],
    ["nobody says anything of it", {}, null, "there", "failed"],
    ["nobody says anything of it, and its conversation went", {}, null, "gone", "failed"],
    ["another page was told that the host never had it", {}, null, "none", null],
    ["the host says it never had it", {}, { code: "not_found" }, "there", null],
    ["its session is closed", {}, { code: "APP_SESSION_REVOKED" }, "there", "failed"],
    ["its session is closed, and its conversation went", {}, { code: "APP_SESSION_REVOKED" }, "gone", null],
    ["its session has lived its time, and its conversation went", {}, { code: "APP_SESSION_EXPIRED" }, "gone", "failed"],
  ])("is there or is none, by what is known of the call: %s", async (_, change, read, its, outcome) => {
    const { store, a, id } = await scene();
    const { forTurn, takenOver } = await import("./calls");
    const { DataError } = await import("../errors");
    const { NO_USAGE } = await import("./model");
    const turn: TurnRecord = {
      client_id: null, mode: "send", reply_id: "r".repeat(32), base: { target: null, at: null, index: 0, answering: "u".repeat(32), answering_at: 1 },
      session: null, run_id: "1".repeat(32), stream_id: null, model: ASKED, names: { char: "Ana", user: "Alex" }, cut_at: [], partial: "", beat: 0,
      page: a.root.PAGE, window: a.host.id, asked: { at: new Date(Date.now() - MINUTE).toISOString(), day: "2026-11-30", attempt: 0, tokens_in: 100 }, ...change,
    };
    const call = takenOver(forTurn(id, turn, null), turn)!;
    if (read === "done") call.hears({ type: "done", stop: null, usage: NO_USAGE, model: null });
    else if (read !== null && typeof read === "object") call.hears({ type: "failed", error: new DataError("No.", { cause: read }) });
    call.ended({ error: read === null ? new DataError("No.") : undefined, turn: () => Promise.resolve(its) });
    await quiet();
    expect((await linesOf(store)).map((line) => line.outcome)).toEqual(outcome === null ? [] : [outcome]);
  });
});

describe("a call nobody counted", () => {
  const RATIO = { token_ratio: 2, token_ratio_n: 3 };

  /** What a gesture's prompt is counted to be by a page that opens on these models as they were learned. */
  async function countedWith(learned: Record<string, object>, gesture: (w: Win, id: string, store: FakeStore) => Promise<unknown>) {
    const { store, a, id } = await scene();
    // The model the story's replies name is another than the one asked.
    await reply(store, a, id, { pieces: ["Bread."], usage: COUNTED, model: SERVED });
    await quiet();
    for (const [name, row] of Object.entries(learned)) await new FakeHost(store).storage.set({ key: `hm/${name}`, value: row });
    const b = await windowOn(store);
    await gesture(b, id, store);
    await vi.advanceTimersByTimeAsync(MINUTE);
    const line = (await onceEach(store)).at(-1)!;
    expect(line).toMatchObject({ outcome: "whole", tokens_source: "estimated" });
    return line.tokens_in;
  }

  test.each<[string, string, (w: Win, id: string, store: FakeStore) => Promise<unknown>]>([
    ["a pen", SERVED, (w, id, store) => {
      store.model.queue("stream", { pieces: ["I wave."] });
      return settled(w.data.turns.impersonate(id));
    }],
    ["a pass", SERVED, (w, id, store) => {
      store.model.queue("complete", { pieces: [JSON.stringify({ facts: [{ content: "Ana bakes." }], summary: "So far." })] });
      return settled(w.data.memories.extract(id));
    }],
    ["a card", ASKED, (w, _, store) => {
      store.model.queue("stream", { pieces: ['{"name": "Mira"}'] });
      return settled(w.data.characters.assist.start({ prompt: "A thief.", kind: "character", existing: {}, model_id: null, client_id: "c1" } as never));
    }],
  ])("is estimated as its model was seen to count: %s", async (_, model, gesture) => {
    const plain = await countedWith({ [model]: {} }, gesture);
    expect(await countedWith({ [model]: RATIO }, gesture)).toBe(2 * plain);
    // A ratio no reply has measured says nothing.
    expect(await countedWith({ [model]: { token_ratio: 2 } }, gesture)).toBe(plain);
  });

  test("is counted to the whole token a server would, half way to the even one", async () => {
    await scene();
    const { asCounted } = await import("./calls");
    expect([5, 7, 8].map((tokens) => asCounted(tokens, { token_ratio: 0.5, token_ratio_n: 1 }))).toEqual([2, 4, 4]);
  });
});

describe("what a call never waits for", () => {
  /** Every gesture that calls a model, one after the other: what each gives, and how long it takes. `memory`:
   *  a pass and a card too, which date what they write by the host's time, and wait for it themselves. */
  async function everything(s: Awaited<ReturnType<typeof scene>>, memory = true) {
    const { store, a, id } = s;
    const out: unknown[] = [];
    const timed = async (work: () => Promise<unknown>) => {
      const from = Date.now();
      out.push(await work(), Date.now() - from);
    };
    store.model.answer("run", () => ({ pieces: ["Fresh ", "bread."], usage: COUNTED }));
    store.model.answer("stream", ({ request }) => ({ pieces: [request!.systemPrompt!.includes("ghost-writing") ? "I wave." : '{"name": "Mira"}'] }));
    store.model.answer("complete", () => ({ pieces: [JSON.stringify({ facts: [{ content: "Ana bakes." }], summary: "So far." })] }));
    await timed(async () => {
      await settled(send(a, id));
      await until(ended(store, id));
      return (await settled(a.story.read(id)))!.messages.map((m) => m.content);
    });
    await timed(async () => {
      store.model.queue("run", { pieces: words(40), every: 500 });
      await settled(send(a, id, "Go on."));
      await until(() => (rootOf(store, id).turn?.partial ?? "").length > 10);
      await settled(a.data.turns.stop(id));
      return (await settled(a.story.read(id)))!.messages.at(-1)!.content;
    });
    await timed(() => settled(a.data.turns.impersonate(id)));
    if (!memory) return out;
    await timed(async () => (await settled(a.data.memories.extract(id))).facts_added.map((f) => f.content));
    await timed(async () => {
      const job = await settled(a.data.characters.assist.start({ prompt: "A thief.", kind: "character", existing: {}, model_id: null, client_id: "c1" } as never));
      let state = await settled(a.data.characters.assist.state(job.id));
      while (state.running) state = await settled(a.data.characters.assist.state(job.id));
      return state.draft;
    });
    return out;
  }
  const ofSpending = (call: Call, key: string) => key.startsWith("spend/") || key === "meta/spending" || call === "catalog";

  /** A link where each call takes a third of a second, so that one waited for shows. */
  const link = { rate: 0, base: 300 };

  test("its line or the list of prices: with neither ever answered, each gesture gives the same, as soon", async () => {
    const expected = await everything(await scene({ link }));
    const s = await scene({ link });
    const hung: string[] = [];
    s.a.before = (call, key) => {
      if (!ofSpending(call, key)) return undefined;
      hung.push(call);
      return new Promise(() => {});
    };
    expect(await everything(s)).toEqual(expected);
    expect(hung).toEqual(expect.arrayContaining(["catalog", "get"]));
    expect(expected[0]).toEqual(["Welcome.", "Hello.", "Fresh bread."]);
  });

  test("the host's time, with which its line is dated: never told, a reply, its stop and the pen are the same, as soon", async () => {
    const expected = await everything(await scene({ link }), false);
    const s = await scene({ link });
    s.a.before = (_, key) => (key === "meta/clock" ? new Promise(() => {}) : undefined);
    expect(await everything(s, false)).toEqual(expected);
    // Its line does without, after ten seconds.
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect((await onceEach(s.store)).map(({ server_at, outcome }) => [server_at, outcome])).toEqual([[null, "whole"], [null, "stopped"], [null, "whole"]]);
  });

  test.each([["refuses them", "invalid_path"], ["is full for them", "quota_exceeded"], ["loses them", "transport"]])("a line that cannot be kept never fails the reply: the storage %s", async (_, code) => {
    const s = await scene();
    s.a.before = (call, key) => {
      if (call === "set" && (key.startsWith("spend/") || key === "meta/spending")) s.a.host.failNext("set", code);
      if (call === "catalog") s.a.host.failNext("catalog", code);
    };
    expect(await everything(s)).toEqual(await everything(await scene()));
    expect(await linesOf(s.store)).toEqual([]);
  });

  test("the call leaves first, and only then is anything of its line asked for", async () => {
    const { store, a, id } = await scene();
    store.model.queue("stream", { pieces: ["I wave."] });
    a.calls.length = 0;
    await send(a, id);
    await until(ended(store, id));
    await settled(a.data.turns.impersonate(id));
    await settled(a.data.memories.extract(id)).catch(() => {});
    await quiet();
    const order: string[] = a.calls.filter(({ call, key }) => ofSpending(call, key) || ["run", "stream", "complete"].includes(call)).map(({ call, key }) => (key.startsWith("spend/") ? "spend" : call));
    // The list is read once for all of them; each call is put down, then ended.
    expect(order.slice(0, 2)).toEqual(["run", "catalog"]);
    for (const call of ["stream", "complete"]) expect(order[order.indexOf(call) + 1]).toBe("spend");
  });
});

test("a stream whose reading throws ends its line, which says it failed", async () => {
  const { store } = await scene();
  const { heardBy, recording } = await import("./calls");
  const who = { purpose: "pen", conversation_id: "c1", conversation_title: null, card_id: null, card_name: null, card_kind: null, job_id: null, message_id: null, variant: null } as const;
  const breaks = async function* () {
    yield { type: "delta", text: "Half" } as const;
    throw new Error("The host is gone.");
  };
  const read = async () => {
    for await (const event of heardBy(recording(who, { model: ASKED, tokens_in: 100 }), breaks())) void event;
  };
  await expect(read()).rejects.toThrow("The host is gone.");
  await quiet();
  expect(await linesOf(store)).toMatchObject([{ outcome: "failed", tokens_in: 100, tokens_out: estimateTokens("Half") }]);
});

test("what a reply writes to the storage for its line: its beginning, then its end, and nothing read", async () => {
  const { store, a, id } = await scene();
  await reply(store, a, id, { pieces: ["Once."], usage: COUNTED });
  await quiet();
  a.calls.length = 0;
  await reply(store, a, id, { pieces: ["Fresh bread."], usage: COUNTED });
  await quiet();
  const own = a.calls.filter(({ key }) => /^(spend\/|meta\/)/.test(key) || key === "").map(({ call }) => call);
  expect(own).toEqual(["set", "set"]);
  expect(await onceEach(store)).toHaveLength(2);
});
