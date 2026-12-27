import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Catalog } from "@/data/anna/host";
import { sdkOf } from "@/data/anna/fake/sdk";
import { FakeHost, FakeStore, type Call } from "@/data/anna/fake/store";
import type { Script } from "@/data/anna/fake/model";
import { openWindow } from "@/data/anna/fake/window";
import type { Spend } from "./guard";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

/** What every window of a test wrote to the console. */
let lines: unknown[][] = [];

beforeEach(() => {
  lines = [];
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 19, 10) });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const perMillion = (inputCU: number, outputCU: number) => ({ unit: "per_million_tokens", inputCU, outputCU });
const thinks = (more: Record<string, unknown> = {}) => ({ thinking: { supported: true, ...more } });

/** A list shaped as the host's: the edition's model, two that think and can stop, one that cannot
 *  stop, one that does not think and has the smallest window, and a medium. */
const listing = (remainingCU = 1_000, dear = 10_000): Catalog => ({
  models: [
    { modelName: "qwen3.8-flash", pricing: perMillion(129, 405), capabilities: { contextLength: 32_768, maxOutputTokens: 8_192, ...thinks() } },
    { modelName: "think-cheap", pricing: perMillion(10, 40), capabilities: { contextLength: 65_536, maxOutputTokens: 8_192, ...thinks() } },
    { modelName: "think-dear", pricing: perMillion(300, dear), capabilities: { contextLength: 131_072, ...thinks() } },
    { modelName: "think-only", pricing: perMillion(1, 2), capabilities: { contextLength: 65_536, ...thinks({ canDisable: false }) } },
    { modelName: "small", isPlatformDefault: true, pricing: perMillion(5, 20), capabilities: { contextLength: 4_096, maxOutputTokens: 1_024 } },
    { modelName: "pictures", serviceTypes: ["image_gen"], pricing: { unit: "per_image", cuPerImage: 40 }, capabilities: { contextLength: 1_000 } },
  ],
  quota: { remainingCU },
});

/** The calls that reach a model or a session; the list is read by the guard around every step. */
const MODEL_CALLS = new Set(["create", "run", "cancel", "runStatus", "frames", "history", "delete", "complete", "stream"]);

/** A window of the edition, its host behind the real door, every call noted by the fake SDK, and
 *  the probe's board with all its buttons, a ceiling of 60 already set. */
async function opened(catalog: Catalog = listing(), store = new FakeStore()) {
  if (!vi.isMockFunction(console.info)) vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => void lines.push(args));
  store.model.setCatalog(catalog);
  const { host, data } = await openWindow(store);
  const page = await import("@/data/anna/host");
  const sdk = sdkOf(host);
  page.useHost(page.hostOf(sdk));
  const written: string[] = [];
  host.beforeCall = (call: Call, key: string) => void ((call === "set" || call === "delete") && written.push(key));
  const { Board } = await import("./board");
  const { allSteps } = await import("./steps");
  const board = new Board(allSteps(), () => {});
  await board.press("Set ceiling", "60");
  await board.press("Set ceiling", "60");
  const records = () => lines.filter(([tag]) => tag === "[probe]").map(([, json]) => JSON.parse(json as string));
  /** Presses a button while the clock runs, until the step is no longer running. */
  const press = async (name: string, input?: string) => {
    const pressed = board.press(name, input);
    let done = false;
    void pressed.finally(() => (done = true));
    for (let i = 0; i < 600 && !done; i++) await vi.advanceTimersByTimeAsync(SECOND);
    await pressed;
  };
  /** Both clicks of a step that asks a model. */
  const run = async (name: string, input?: string) => {
    await press(name, input);
    expect(board.rows.find((row) => row.name === name)?.state, `${name} asks its Confirm`).toBe("confirm");
    await press(name);
  };
  const counted = () => {
    const out: Record<string, number> = {};
    for (const { name } of sdk.calls) if (MODEL_CALLS.has(name)) out[name] = (out[name] ?? 0) + 1;
    return out;
  };
  const args = (name: string) => sdk.calls.filter((call) => call.name === name).map((call) => call.args as Record<string, unknown>);
  /** What the step found, as its [probe] record says it. */
  const result = (name: string) => {
    const record = records().findLast((r) => r.step === name);
    expect(record, `${name} has its record`).toMatchObject({ state: "done" });
    return record.result;
  };
  const sessionsLeft = () => [...store.model.sessions.values()].filter((session) => !session.revoked).length;
  /** The calls a press made that reach a model or a session, by name. */
  const countedBy = async (pressing: () => Promise<void>) => {
    const before = sdk.calls.length;
    await pressing();
    const out: Record<string, number> = {};
    for (const { name } of sdk.calls.slice(before)) if (MODEL_CALLS.has(name)) out[name] = (out[name] ?? 0) + 1;
    return out;
  };
  return { store, host, data, board, sdk, press, run, counted, countedBy, args, result, records, written, sessionsLeft };
}

/** Lets the clock run, a second at a time, until `done` says so, or `most` has passed. */
async function until(done: () => boolean | Promise<boolean>, most = 10 * MINUTE): Promise<void> {
  for (let ms = 0; ms < most; ms += SECOND) {
    if (await done()) return;
    await vi.advanceTimersByTimeAsync(SECOND);
  }
  throw new Error("It never came.");
}

/** Presses that run together, the clock running ten seconds at a time until each is over, three
 *  hours at most. */
async function together(...pressing: Promise<void>[]): Promise<void> {
  let left = pressing.length;
  for (const pressed of pressing) void pressed.finally(() => left--);
  for (let i = 0; i < 1_080 && left > 0; i++) await vi.advanceTimersByTimeAsync(10 * SECOND);
  await Promise.all(pressing);
}

/** A card and a conversation with its greeting, made through the edition of this window. */
async function scene(w: Awaited<ReturnType<typeof opened>>) {
  const card = await w.data.characters.create({ name: "Ana", description: "A baker.", greeting: "Welcome." } as never);
  return (await w.data.conversations.create({ character_id: card.id, persona_id: null, model_id: null })).id;
}

/** A conversation whose character already replied `replies` times after its greeting, by the
 *  edition's own turns, none of which brought its memory to a pass. */
async function withReplies(w: Awaited<ReturnType<typeof opened>>, replies: number): Promise<string> {
  const id = await scene(w);
  for (let n = 0; n < replies; n++) {
    w.store.model.queue("run", quick());
    await w.data.turns.start({ conversation_id: id, mode: "send", content: `Hello ${n}.` });
    await until(async () => (await rootOf(w.store, id)).turn === null);
  }
  await vi.advanceTimersByTimeAsync(10 * SECOND);
  expect(w.counted().complete, "no pass yet").toBeUndefined();
  return id;
}

/** Every key under the prefix, on the server, with no window in between. */
async function keysOf(store: FakeStore, prefix = ""): Promise<string[]> {
  return (await new FakeHost(store).storage.list({ prefix, limit: 500 })).items.map((item) => item.key);
}

/** The turn root of a conversation, as the server keeps it. */
const rootOf = async (store: FakeStore, id: string) =>
  (await new FakeHost(store).storage.get({ key: `t/${id}` })).value as { turn: Record<string, unknown> | null };

/** A quick answer: it starts at once and writes a piece a tenth of a second. */
const quick = (more: Partial<Script> = {}): Script => ({ pieces: ["One", " word", "."], firstAfter: 100, every: 100, ...more });

describe("the helpers", () => {
  test("a text of N UTF-16 units made of emoji has N/2 code points and 2N bytes", async () => {
    const { emoji, sizes } = await import("./measures/shared");
    for (const units of [2, 32_000, 64_000]) {
      expect(sizes(emoji(units))).toEqual({ units, codePoints: units / 2, bytes: 2 * units });
    }
    expect(sizes("abc")).toEqual({ units: 3, codePoints: 3, bytes: 3 });
  });

  test("a model typed beside the button is taken only when the list has it", async () => {
    const { modelFor } = await import("./measures/shared");
    const catalog = listing();
    expect(modelFor(catalog, undefined, () => catalog.models[1])).toBe("think-cheap");
    expect(modelFor(catalog, "  ", () => catalog.models[1])).toBe("think-cheap");
    expect(modelFor(catalog, " small ", () => catalog.models[1])).toBe("small");
    expect(modelFor(catalog, "unlisted", () => catalog.models[1])).toBeNull();
    expect(modelFor(catalog, undefined, () => null)).toBeNull();
  });
});

describe("the measures", () => {
  test("the buttons are there, after the first ones, in the order the measures are taken", async () => {
    const { board } = await opened();
    expect(board.rows.map((row) => row.name).slice(6)).toEqual([
      "catalog", "rawFrames", "thinking", "firstWord", "systemUnit", "contentLength", "maxTokens", "overWindow", "quotaShape", "leaveStream",
      "turnReadout", "sessionWatch", "Stop the watch", "sendAt", "usageVsEstimate", "storage", "timings", "beats", "offlineWrite",
    ]);
  });

  test("catalog reads the list once, asks no model, and says what the next measures pick", async () => {
    const { press, counted, sdk, result, written } = await opened();
    const before = sdk.calls.length;
    await press("catalog");
    expect(sdk.calls.slice(before).map((call) => call.name)).toEqual(["catalog"]);
    expect(counted()).toEqual({});
    expect(result("catalog")).toEqual({
      models: 6,
      quota: { remainingCU: 1_000 },
      default: {
        modelName: "qwen3.8-flash", listed: true, contextLength: 32_768, maxOutputTokens: 8_192,
        thinking: { supported: true }, pricing: perMillion(129, 405),
      },
      stoppable: ["qwen3.8-flash", "think-cheap", "think-dear"],
      cheapestStoppable: "think-cheap",
      dearestStoppable: "think-dear",
      smallestWindow: { modelName: "small", contextLength: 4_096 },
      platformDefault: "small",
      thinkingKeys: ["canDisable", "supported"],
    });
    expect(written.filter((key) => !key.startsWith("probe/"))).toEqual([]);
  });

  test("catalog says when the edition's model is not on the list", async () => {
    const { press, result } = await opened({ models: listing().models.slice(1) });
    await press("catalog");
    expect(result("catalog")).toMatchObject({
      quota: null,
      default: { modelName: "qwen3.8-flash", listed: false, contextLength: null, maxOutputTokens: null, thinking: null, pricing: null },
    });
  });

  test("thinking tries each shape in a session's turn and in a plain call, on the cheapest model that can stop", async () => {
    const { store, run, counted, args, result, sessionsLeft, written, board, records } = await opened();
    const usage = { prompt: 20, completion: 2 };
    store.model.answer("complete", () => quick({ usage: { ...usage, reasoning: 0 } }));
    store.model.queue("run", ...[1, 2, 3, 4].map(() => quick({ usage })));
    await run("thinking");
    // Four turns of 200 and two plain calls of 200, at most 2,000 sent each turn: nothing more priced.
    const [, cheap] = listing().models;
    const price = cheap.pricing as { inputCU: number; outputCU: number };
    const turn = 2_000 * price.inputCU + 200 * price.outputCU;
    const plainCall = 7 * price.inputCU + 200 * price.outputCU;
    expect(records().find((r) => r.step === "thinking" && r.state === "asked").shown).toBeCloseTo(((4 * turn + 2 * plainCall) / 1e6) * 1.5);
    expect(board.rows.find((row) => row.name === "thinking")?.state).toBe("done");
    expect(counted()).toEqual({ create: 4, run: 4, delete: 4, complete: 2 });
    expect(sessionsLeft()).toBe(0);
    const turns = args("run");
    expect(turns.map((turn) => ("thinking" in turn ? turn.thinking : "nothing"))).toEqual([false, { enabled: false }, { effort: "none" }, "nothing"]);
    expect(turns.map((turn) => turn.maxTokens)).toEqual([200, 200, 200, 200]);
    // Every turn through the door: text only, on the model picked.
    expect(turns.every((turn) => JSON.stringify(turn.allowed_tools) === "[]")).toBe(true);
    expect(turns.every((turn) => JSON.stringify(turn.modelPreferences) === JSON.stringify({ hints: [{ name: "think-cheap" }] }))).toBe(true);
    const plain = args("complete");
    expect(plain.map((call) => ("thinking" in call ? call.thinking : "nothing"))).toEqual([false, "nothing"]);
    expect(plain.map((call) => call.maxTokens)).toEqual([200, 200]);
    const found = result("thinking");
    expect(found.model).toBe("think-cheap");
    expect(found.turns).toHaveLength(4);
    expect(found.turns[0]).toEqual({
      shape: "false", granted_tools: [], thinking: { requested: false, effective: { enabled: false } },
      requested: false, effective: { enabled: false }, reason: null,
      token_usage: { total_prompt_tokens: 20, total_completion_tokens: 2, total_estimated_cost: 0.0123 },
      stop_reason: "endTurn", truncated: false, refused: null,
    });
    expect(found.turns.map((turn: { shape: string }) => turn.shape)).toEqual(["false", "{ enabled: false }", '{ effort: "none" }', "nothing"]);
    expect(found.completes).toEqual([
      { shape: "false", thinking: null, requested: null, effective: null, reason: null, usage: { inputTokens: 20, outputTokens: 2, reasoningTokens: 0 }, stopReason: "endTurn", refused: null },
      { shape: "nothing", thinking: null, requested: null, effective: null, reason: null, usage: { inputTokens: 20, outputTokens: 2, reasoningTokens: 0 }, stopReason: "endTurn", refused: null },
    ]);
    expect(found).not.toHaveProperty("largePlace");
    expect(written.filter((key) => !key.startsWith("probe/"))).toEqual([]);
  });

  test("firstWord gives a model left to think a large place, once, and times how long it says nothing", async () => {
    const { store, run, counted, args, result, sessionsLeft, records } = await opened();
    // It thinks thirty seconds before its first word.
    store.model.queue("run", quick({ firstAfter: 30 * SECOND, reasons: true }));
    await run("firstWord");
    // One turn: at most 2,000 sent at 10 a million, 8,192 written at 40, times 1.5.
    expect(records().find((r) => r.step === "firstWord" && r.state === "asked").shown).toBeCloseTo(((2_000 * 10 + 8_192 * 40) / 1e6) * 1.5);
    expect(counted()).toEqual({ create: 1, run: 1, delete: 1 });
    expect(sessionsLeft()).toBe(0);
    const [turn] = args("run");
    expect(turn).toMatchObject({ maxTokens: 8_192, modelPreferences: { hints: [{ name: "think-cheap" }] } });
    expect(turn).not.toHaveProperty("thinking");
    const found = result("firstWord");
    expect(found).toMatchObject({
      model: "think-cheap", maxTokens: 8_192, quietMs: 120_000, effective: { enabled: true }, firstTextMs: 30 * SECOND,
      longestQuietMs: 30 * SECOND, stop_reason: "endTurn", refused: null,
    });
  });

  test("thinking records a shape the host refuses, and goes on with the next", async () => {
    const { store, run, counted, result, sessionsLeft } = await opened();
    store.model.answer("run", () => quick());
    store.model.queue("run", quick(), quick(), quick({ fail: { code: "APP_INVALID_REQUEST", message: "thinking.effort must be one of", after: -1 } }));
    await run("thinking", "qwen3.8-flash");
    expect(counted()).toEqual({ create: 4, run: 4, delete: 4, complete: 2 });
    expect(sessionsLeft()).toBe(0);
    const found = result("thinking");
    expect(found.model).toBe("qwen3.8-flash");
    expect(found.turns[2]).toMatchObject({
      shape: '{ effort: "none" }', granted_tools: null,
      refused: { code: "APP_INVALID_REQUEST", message: "thinking.effort must be one of", data: null },
    });
    expect(found.turns[3]).toMatchObject({ shape: "nothing", refused: null });
  });

  test("systemUnit makes sessions only, says which prompt each length was taken or refused, and removes each", async () => {
    const { press, counted, args, result, sessionsLeft } = await opened();
    await press("systemUnit");
    // The fake host counts the 32,000 in UTF-16 units, as the edition does.
    expect(counted()).toEqual({ create: 5, delete: 2 });
    expect(sessionsLeft()).toBe(0);
    expect(args("create").map((call) => String(call.system_prompt).length)).toEqual([32_000, 32_001, 32_000, 32_002, 64_000]);
    const found = result("systemUnit");
    expect(found.prompts.map(({ prompt, units, codePoints, bytes, accepted }: Record<string, unknown>) => [prompt, units, codePoints, bytes, accepted]))
      .toEqual([
        ["32,000 letters", 32_000, 32_000, 32_000, true],
        ["32,001 letters", 32_001, 32_001, 32_001, false],
        ["16,000 emoji", 32_000, 16_000, 64_000, true],
        ["16,001 emoji", 32_002, 16_001, 64_004, false],
        ["32,000 emoji", 64_000, 32_000, 128_000, false],
      ]);
    expect(found.prompts[1].refused).toMatchObject({ code: "APP_INVALID_REQUEST" });
  });

  test("rawFrames keeps a turn's first and last frames as they came, live and read back, and lets one think when a ceiling is typed", async () => {
    const { store, run, counted, args, result, sessionsLeft } = await opened();
    store.model.queue("run", quick({ pieces: Array.from({ length: 20 }, (_, i) => `w${i} `) }), quick({ pieces: [], fail: { code: "empty_completion", after: 0, inRun: true } }));
    await run("rawFrames");
    expect(counted()).toEqual({ create: 1, run: 1, frames: 1, delete: 1 });
    const found = result("rawFrames");
    expect(found).toMatchObject({ model: "qwen3.8-flash", count: 23, keptCount: 23, refused: null });
    expect(found.live).toHaveLength(11);
    expect(found.live[6]).toBe("(13 more)");
    expect(JSON.parse(found.live[0])).toMatchObject({ event: "run_meta" });
    expect(JSON.parse(found.live.at(-1))).toMatchObject({ event: "end" });
    expect(JSON.parse(found.kept[0])).toMatchObject({ seq: 1, payload: { event: "run_meta" } });
    await run("rawFrames", "20");
    expect(args("run").map((call) => [call.maxTokens, "thinking" in call ? call.thinking : "as the host does"])).toEqual([[200, false], [20, "as the host does"]]);
    expect(result("rawFrames").live.map((line: string) => JSON.parse(line).error_type ?? null)).toEqual([null, "empty_completion", null]);
    expect(sessionsLeft()).toBe(0);
  });

  test("contentLength sends 40,000 then 120,000 characters, and stops at the first refusal", async () => {
    const { store, run, counted, args, result, sessionsLeft } = await opened();
    store.model.answer("run", () => quick({ usage: { prompt: 8_000, completion: 3 } }));
    await run("contentLength");
    expect(counted()).toEqual({ create: 2, run: 2, delete: 2 });
    expect(args("run").map((call) => [String(call.content).length, call.maxTokens, call.thinking])).toEqual([[40_000, 16, false], [120_000, 16, false]]);
    expect(args("run").every((call) => JSON.stringify(call.modelPreferences) === JSON.stringify({ hints: [{ name: "qwen3.8-flash" }] }))).toBe(true);
    expect(result("contentLength")).toEqual({
      model: "qwen3.8-flash",
      lengths: [40_000, 120_000].map((chars) => ({
        chars, refused: null, stop_reason: "endTurn",
        token_usage: { total_prompt_tokens: 8_000, total_completion_tokens: 3, total_estimated_cost: 0.0123 },
      })),
    });
    expect(sessionsLeft()).toBe(0);

    const second = await opened();
    second.store.model.queue("run", quick({ fail: { code: "APP_INVALID_REQUEST", message: "content too long", after: -1 } }));
    await second.run("contentLength");
    expect(second.counted()).toEqual({ create: 1, run: 1, delete: 1 });
    expect(second.result("contentLength").lengths).toEqual([
      { chars: 40_000, refused: { name: "Error", code: "APP_INVALID_REQUEST", message: "content too long", data: null }, stop_reason: null, token_usage: null },
    ]);
    expect(second.sessionsLeft()).toBe(0);
  });

  test("maxTokens asks 20, then nothing, and says what the host held each turn to", async () => {
    const { store, run, counted, args, result, sessionsLeft } = await opened();
    store.model.queue("run", quick({ stop: "maxTokens", usage: { prompt: 30, completion: 20 } }), quick({ usage: { prompt: 30, completion: 190 } }));
    await run("maxTokens");
    expect(counted()).toEqual({ create: 2, run: 2, delete: 2 });
    expect(sessionsLeft()).toBe(0);
    expect(args("run").map((call) => [call.content, "maxTokens" in call ? call.maxTokens : "nothing", call.thinking]))
      .toEqual([["Write 150 words.", 20, false], ["Write 150 words.", "nothing", false]]);
    expect(result("maxTokens")).toEqual({
      model: "qwen3.8-flash",
      turns: [
        { asked: 20, max_output_tokens: 20, truncated: true, stop_reason: "maxTokens", total_completion_tokens: 20, refused: null },
        { asked: null, max_output_tokens: null, truncated: false, stop_reason: "endTurn", total_completion_tokens: 190, refused: null },
      ],
    });
  });

  test("overWindow sends some 1.2 times the smallest window, and says what was billed or the refusal", async () => {
    const { store, run, counted, args, result, sessionsLeft } = await opened();
    store.model.queue("run", quick({ usage: { prompt: 4_916, completion: 1 } }));
    await run("overWindow");
    expect(counted()).toEqual({ create: 1, run: 1, delete: 1 });
    expect(sessionsLeft()).toBe(0);
    const [turn] = args("run");
    expect(turn).toMatchObject({ maxTokens: 16, modelPreferences: { hints: [{ name: "small" }] } });
    // A word a token: 4,916 of them, 1.2 times 4,096.
    expect(String(turn.content).match(/word/g)).toHaveLength(4_916);
    expect(result("overWindow")).toEqual({
      model: "small", contextLength: 4_096, words: 4_916, chars: 24_580, refused: null, stop_reason: "endTurn", truncated: false,
      token_usage: { total_prompt_tokens: 4_916, total_completion_tokens: 1, total_estimated_cost: 0.0123 },
    });

    const second = await opened();
    second.store.model.queue("run", quick({ fail: { code: "APP_CONTEXT_TOO_LONG", after: -1, data: { contextLength: 4_096 } } }));
    await second.run("overWindow");
    expect(second.result("overWindow")).toMatchObject({
      refused: { code: "APP_CONTEXT_TOO_LONG", data: { contextLength: 4_096 } }, token_usage: null,
    });
    expect(second.sessionsLeft()).toBe(0);
  });

  test("quotaShape streams once past the ceiling on the dearest model that can stop, its thinking cut, and says where the refusal came", async () => {
    const data = { requiredCu: 983, remainingCu: 300, requestedMaxTokens: 65_536 };
    const { store, run, counted, args, result, records } = await opened(listing(300));
    store.model.queue("stream", { pieces: [], fail: { code: "quota_exceeded", after: -1, data } });
    await run("quotaShape");
    expect(records().find((r) => r.step === "quotaShape" && r.state === "asked")).toMatchObject({ past: true });
    expect(counted()).toEqual({ stream: 1 });
    const [call] = args("stream");
    expect(call).toMatchObject({
      maxTokens: 65_536, thinking: false, modelPreferences: { hints: [{ name: "think-dear" }] },
      messages: [{ role: "user", content: "Answer with the single word OK." }],
    });
    expect(result("quotaShape")).toEqual({
      model: "think-dear", thinking: false, past: true, chunks: 0, served: null,
      refused: { where: "before any chunk", name: "Error", code: "quota_exceeded", message: "quota_exceeded", data },
    });

    // The shape typed beside it; a piece written first says it was not refused before any.
    const second = await opened(listing(300));
    second.store.model.queue("stream", { pieces: ["O"], firstAfter: 100, fail: { code: "quota_exceeded", after: 1 } });
    await second.run("quotaShape", '{ "effort": "none" }');
    expect(second.args("stream")[0]).toMatchObject({ thinking: { effort: "none" } });
    expect(second.result("quotaShape")).toMatchObject({ chunks: 1, refused: null });
  });

  test("quotaShape served after all leaves its stream at the first piece, before the model writes on", async () => {
    const { store, run, result } = await opened(listing(300));
    store.model.queue("stream", { pieces: ["O", "K", "."], firstAfter: 100, every: MINUTE });
    await run("quotaShape");
    expect(result("quotaShape")).toMatchObject({ past: true, chunks: 1, served: null, refused: null });
    // Left a minute before the second piece would have come.
    const [stream] = store.model.streams;
    expect(Date.now() - stream.at).toBeLessThan(MINUTE);
  });

  test("quotaShape is skipped, with nothing sent, when the host would not refuse it before the model", async () => {
    // Its worst cost, some 983, under 1.5 times the balance, and far over the ceiling of 60: the host
    // would take it to the model. Nothing is priced, and it says why it skipped.
    const { run, counted, result, records } = await opened(listing(1_000_000));
    await run("quotaShape");
    expect(records().find((r) => r.step === "quotaShape" && r.state === "asked")).toMatchObject({ past: false, shown: 0 });
    expect(counted()).toEqual({});
    expect(result("quotaShape")).toMatchObject({
      model: "think-dear", skipped: true, past: false, why: expect.stringContaining("1.5 times the balance"),
    });
  });

  test("quotaShape sends nothing when the shape typed is no shape, or one that leaves the model thinking", async () => {
    const { shapeOf } = await import("./measures/quotaShape");
    const { THINKING_OFF } = await import("@/data/anna/model");
    expect(shapeOf()).toBe(THINKING_OFF);
    expect(shapeOf(JSON.stringify(THINKING_OFF))).toEqual(THINKING_OFF);
    expect(shapeOf("false")).toBe(false);
    expect(shapeOf('{ "enabled": false }')).toEqual({ enabled: false });
    expect(shapeOf('{ "effort": "none" }')).toEqual({ effort: "none" });
    // What it would cost if served is priced on a model that does not think: any other shape is refused.
    for (const typed of ["true", "{}", '{ "enabled": true }', '{ "effort": "minimal" }', '{ "enabled": false, "budgetTokens": 9000 }', "null", "[]", '"off"']) {
      expect(() => shapeOf(typed), typed).toThrow();
    }
    for (const typed of ["off", "true", '{ "effort": "minimal" }']) {
      const { board, run, counted, records } = await opened(listing(300));
      await run("quotaShape", typed);
      expect(board.rows.find((row) => row.name === "quotaShape")?.state, typed).toBe("failed");
      expect(records().at(-1)).toMatchObject({ step: "quotaShape", state: "failed" });
      expect(counted(), typed).toEqual({});
    }
  });

  test("leaveStream leaves the live read after three pieces, asks the run's state every 5 s for a minute, then reads its count back", async () => {
    const { store, run, counted, result, sessionsLeft } = await opened();
    const pieces = Array.from({ length: 40 }, (_, i) => `w${i} `);
    store.model.queue("run", { pieces, firstAfter: 500, every: 500, usage: { prompt: 30, completion: 400 } });
    await run("leaveStream");
    expect(counted()).toEqual({ create: 1, run: 1, runStatus: 12, frames: 1, delete: 1 });
    expect(store.model.runs[0].thinking).toBe(false);
    expect(sessionsLeft()).toBe(0);
    const found = result("leaveStream");
    expect(found).toMatchObject({ model: "qwen3.8-flash", left: true, textsRead: 3, final: "completed", total_completion_tokens: 400, by: "frames" });
    // Still written at the host after the page left it, then done.
    expect(found.polls[0]).toEqual({ afterMs: 5_000, status: "running" });
    expect(found.polls.at(-1)).toEqual({ afterMs: 60_000, status: "completed" });
    expect(found.polls).toHaveLength(12);
    expect(store.model.runs[0].status).toBe("completed");
  });

  test("leaveStream reads the history when the frames are gone", async () => {
    const { store, run, counted, result } = await opened();
    store.model.framesKeptMs = 0;
    store.model.queue("run", { pieces: ["a ", "b ", "c ", "d."], firstAfter: 500, every: 500 });
    await run("leaveStream");
    expect(counted()).toEqual({ create: 1, run: 1, runStatus: 12, frames: 1, history: 1, delete: 1 });
    expect(result("leaveStream")).toMatchObject({
      final: "completed", total_completion_tokens: null, by: "history", historyChars: 8, framesRefused: { code: "not_found" },
    });
  });

  test("a measure whose list changed between its two clicks sends nothing: a price raised, or another model picked", async () => {
    const w = await opened();
    const repriced = (name: string, inputCU: number, outputCU: number): Catalog => ({
      ...listing(),
      models: listing().models.map((entry) => (entry.modelName === name ? { ...entry, pricing: perMillion(inputCU, outputCU) } : entry)),
    });
    const refusedFor = () => w.records().at(-1);
    // The edition's model writes at ten times its price by the Confirm.
    await w.press("maxTokens");
    w.store.model.setCatalog(repriced("qwen3.8-flash", 129, 4_050));
    await w.press("maxTokens");
    expect(refusedFor()).toMatchObject({ step: "maxTokens", state: "refused", why: "changed" });
    // The dearest model that can stop thinking is now the cheapest: thinking would ask another one.
    w.store.model.setCatalog(listing());
    await w.press("thinking");
    w.store.model.setCatalog(repriced("think-dear", 1, 2));
    await w.press("thinking");
    expect(refusedFor()).toMatchObject({ step: "thinking", state: "refused", why: "changed" });
    expect(w.counted()).toEqual({});
    expect({ runs: w.store.model.runs.length, completions: w.store.model.completions.length, streams: w.store.model.streams.length })
      .toEqual({ runs: 0, completions: 0, streams: 0 });
  });

  test("a measure's every key is under probe/, and no measure leaves a session behind", async () => {
    const { store, run, press, written, sessionsLeft } = await opened();
    store.model.answer("run", () => quick());
    await press("catalog");
    await press("systemUnit");
    for (const name of ["thinking", "firstWord", "contentLength", "maxTokens", "overWindow", "leaveStream"]) await run(name);
    for (const name of ["storage", "beats", "offlineWrite"]) await press(name);
    expect(written.length).toBeGreaterThan(10);
    expect(written.filter((key) => !key.startsWith("probe/"))).toEqual([]);
    expect(sessionsLeft()).toBe(0);
    // Nothing of the edition's: only what the probe keeps of its own steps.
    const keys = (await new FakeHost(store).storage.list({ prefix: "" })).items.map((item) => item.key);
    expect(keys.filter((key) => !/^probe\/(runs\/|budget$|clock$)/.test(key))).toEqual([]);
  });
});

describe("the next minute", () => {
  test("the next whole minute is read on the server's clock", async () => {
    const { nextMinute } = await import("./measures/sendAt");
    const at = Date.UTC(2026, 11, 19, 10, 0);
    expect(nextMinute(at)).toBe(at + MINUTE);
    expect(nextMinute(at + 1)).toBe(at + MINUTE);
    expect(nextMinute(at + MINUTE - 1)).toBe(at + MINUTE);
    // The server 37.5 s ahead of this device: the message leaves on the server's minute.
    const store = new FakeStore();
    store.ahead = 37_500;
    const w = await opened(listing(), store);
    const id = await scene(w);
    await w.run("sendAt", id);
    const [turn] = store.model.runs;
    const found = w.result("sendAt");
    expect(Date.parse(found.sentAt) % MINUTE).toBe(0);
    expect(turn.at - Date.parse(found.sentAt)).toBeGreaterThanOrEqual(0);
    expect(turn.at - Date.parse(found.sentAt)).toBeLessThan(SECOND);
  });
});

/** A turn sent from one window, which is then closed by its cross once the host has named its
 *  stream; then the probe's window, opened a second later on the same server. */
async function closedTurn(script: Partial<Script> = {}) {
  const store = new FakeStore();
  const a = await opened(listing(), store);
  const id = await scene(a);
  store.model.queue("run", {
    pieces: Array.from({ length: 40 }, (_, i) => `w${i} `), firstAfter: 500, every: 3 * SECOND, usage: { prompt: 300, completion: 40 }, ...script,
  });
  await a.data.turns.start({ conversation_id: id, mode: "send", content: "Tell me a story." });
  await until(async () => typeof (await rootOf(store, id)).turn?.stream_id === "string");
  a.host.halt();
  await vi.advanceTimersByTimeAsync(SECOND);
  const b = await opened(listing(), store);
  return { store, id, b, turn: (await rootOf(store, id)).turn! };
}

describe("a turn read back", () => {
  test("turnReadout reads the turn's root, then asks the host for the run, a page of its frames and its history, and writes nothing", async () => {
    const { id, b, turn } = await closedTurn();
    const calls = await b.countedBy(() => b.press("turnReadout", id));
    expect(calls).toEqual({ runStatus: 1, frames: 1, history: 1 });
    expect(b.args("frames")).toEqual([{ stream_id: turn.stream_id, after_seq: 0, limit: 500 }]);
    expect(b.args("runStatus")).toEqual([{ app_session_uuid: turn.session, run_id: turn.run_id }]);
    expect(b.args("history")).toEqual([{ app_session_uuid: turn.session, limit: 10 }]);
    expect(b.result("turnReadout")).toEqual({
      conversation: id, from: "root",
      ids: { session: turn.session, run_id: turn.run_id, stream_id: turn.stream_id },
      root: { beat: turn.beat, page: turn.page, window: turn.window, updatedAt: expect.any(String) },
      runStatus: { status: "running", stream_id: turn.stream_id, model: "qwen3.8-flash", error: null },
      // A second after the close: its first frame and the pieces written by then.
      frames: { count: 2, done: false, chars: 3, task_complete: null },
      history: { messages: 1, replyChars: null },
    });
    expect(b.written.filter((key) => !key.startsWith("probe/"))).toEqual([]);
  });

  test("turnReadout keeps the ids it read, for a root that no longer names them", async () => {
    const { store, id, b, turn } = await closedTurn();
    await b.press("turnReadout", id);
    // Another window takes the turn over and ends it: the root names no turn any more.
    await new FakeHost(store).storage.set({ key: `t/${id}`, value: { turn: null, last: null } });
    await b.press("turnReadout", id);
    expect(b.result("turnReadout")).toMatchObject({
      from: "noted", root: null, ids: { session: turn.session, run_id: turn.run_id, stream_id: turn.stream_id },
    });
  });

  test("turnReadout of a conversation that never had a turn asks the host nothing", async () => {
    const w = await opened();
    const id = await scene(w);
    expect(await w.countedBy(() => w.press("turnReadout", id))).toEqual({});
    expect(w.result("turnReadout")).toEqual({
      conversation: id, from: null, ids: null, root: null, runStatus: null, frames: null, history: null,
    });
  });

  test("sessionWatch reads the run, its frames and the history every 5 minutes, each by the server's clock, until the session is revoked", async () => {
    const { id, b, turn } = await closedTurn();
    await b.press("turnReadout", id);
    const calls = await b.countedBy(() => together(b.board.press("sessionWatch", id)));
    expect(calls).toEqual({ runStatus: 4, frames: 4, history: 4 });
    const found = b.result("sessionWatch");
    expect(found).toMatchObject({
      conversation: id, ids: { session: turn.session, run_id: turn.run_id, stream_id: turn.stream_id }, afterMinutes: 0, ended: "revoked",
    });
    const { readings } = found;
    expect(readings).toHaveLength(4);
    expect(readings.map((r: { at: string }) => Date.parse(r.at) - Date.parse(found.from))).toEqual([0, 5, 10, 15].map((m) => m * MINUTE));
    expect(readings[0].runStatus).toMatchObject({ status: "running" });
    expect(readings[1]).toMatchObject({
      runStatus: { status: "completed" }, frames: { done: true, task_complete: { total_completion_tokens: 40 } },
      history: { messages: 2, replyChars: 40 * 4 - 10 },
    });
    // The frames go 5 minutes after the turn's end; the session 15 minutes after its window closed.
    expect(readings[2].frames).toEqual({ refused: { name: "Error", code: "not_found", message: "not_found", data: null } });
    expect(readings[3].runStatus).toMatchObject({ refused: { code: "APP_SESSION_REVOKED" } });
    expect(found.framesGoneAt).toBe(readings[2].at);
    expect(found.revokedAt).toBe(readings[3].at);
    // Each reading went to the console as it was taken.
    expect(b.records().filter((r) => r.step === "sessionWatch" && r.state === "reading")).toHaveLength(4);
    expect(b.written.filter((key) => !key.startsWith("probe/"))).toEqual([]);
  });

  test("sessionWatch starts from the time it is given, and says where it started from", async () => {
    const { id, b } = await closedTurn();
    await b.press("turnReadout", id);
    const calls = await b.countedBy(() => together(b.board.press("sessionWatch", `${id} 14`)));
    expect(calls).toEqual({ runStatus: 2, frames: 2, history: 2 });
    const found = b.result("sessionWatch");
    expect(found).toMatchObject({ afterMinutes: 14, ended: "revoked" });
    expect(Date.parse(found.firstAt) - Date.parse(found.from)).toBe(14 * MINUTE);
    expect(found.readings).toHaveLength(2);
  });

  test("sessionWatch stops after an hour of readings, or when told to", async () => {
    const { store, id, b } = await closedTurn();
    store.model.sessionsKeptMs = store.model.sessionIdleMs = 5 * 60 * MINUTE;
    await b.press("turnReadout", id);
    await together(b.board.press("sessionWatch", id));
    expect(b.result("sessionWatch")).toMatchObject({ ended: "hour", revokedAt: null });
    expect(b.result("sessionWatch").readings).toHaveLength(13);

    const watching = b.board.press("sessionWatch", id);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(b.board.rows.find((row) => row.name === "sessionWatch")?.state).toBe("running");
    await b.press("Stop the watch");
    // Stopped there and then, not at its next reading.
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(b.board.rows.find((row) => row.name === "sessionWatch")?.state).toBe("done");
    await together(watching);
    expect(b.result("sessionWatch")).toMatchObject({ ended: "stopped" });
    expect(b.result("sessionWatch").readings).toHaveLength(1);
    expect(b.result("Stop the watch")).toEqual({ stopped: true });
  });

  test("sessionWatch of a conversation with no turn read fails, asking the host nothing", async () => {
    const w = await opened();
    const id = await scene(w);
    expect(await w.countedBy(() => w.press("sessionWatch", id))).toEqual({});
    expect(w.board.rows.find((row) => row.name === "sessionWatch")?.state).toBe("failed");
  });
});

describe("a message sent on the minute", () => {
  test("sendAt asks its Confirm, priced on a whole window of the edition's model, then sends with a client id of its own", async () => {
    const w = await opened();
    const id = await scene(w);
    const starts = vi.spyOn(w.data.turns, "start");
    await w.press("sendAt", id);
    // 16,384 sent at 129 a million, the model's 8,192 written at 405, times 1.5, for each of the three
    // runs a turn may send.
    expect(w.board.rows.find((row) => row.name === "sendAt")?.worst).toBeCloseTo(3 * ((16_384 * 129 + 8_192 * 405) / 1e6) * 1.5);
    expect(w.store.model.runs).toEqual([]);
    await w.press("sendAt");
    await until(() => w.sessionsLeft() === 0);
    expect(w.counted()).toEqual({ create: 1, run: 1, delete: 1 });
    const found = w.result("sendAt");
    expect(found).toMatchObject({
      conversation: id, model: "qwen3.8-flash", start: { user_message: { position: 1, role: "user" } }, running: false, outcome: null,
    });
    expect(found.client_id).toMatch(/^[0-9a-f]{32}$/);
    // The edition's own gesture, under the client id the result names.
    expect(starts.mock.calls).toEqual([[{ conversation_id: id, mode: "send", content: "Say hello in one short sentence.", client_id: found.client_id }]]);
    const messages = (await w.data.conversations.get(id)).messages!;
    expect(messages.map((m) => [m.role, m.content])).toEqual([["assistant", "Welcome."], ["user", "Say hello in one short sentence."], ["assistant", "Hello."]]);
  });

  test("two windows sending at the same minute: one message, one reply, the other refused", async () => {
    const store = new FakeStore();
    const a = await opened(listing(), store);
    const id = await scene(a);
    const b = await opened(listing(), store);
    await a.press("sendAt", id);
    await b.press("sendAt", id);
    await together(a.board.press("sendAt"), b.board.press("sendAt"));
    expect(store.model.runs).toHaveLength(1);
    const done = b.records().filter((r) => r.step === "sendAt" && r.state === "done").map((r) => r.result);
    expect(done).toHaveLength(2);
    expect(done[0].sentAt).toBe(done[1].sentAt);
    expect(done.filter((r) => r.start.refused)).toEqual([expect.objectContaining({ start: { refused: expect.objectContaining({ kind: "turn_running" }) } })]);
    const messages = (await b.data.conversations.get(id)).messages!;
    expect(messages.map((m) => m.role)).toEqual(["assistant", "user", "assistant"]);
  });

  test("sendAt sends nothing into a conversation whose memory pass could start after its reply", async () => {
    const { MAINTENANCE_EVERY } = await import("@/data/anna/pass");
    /** What a press of sendAt, and a minute after it, asked of a model. */
    const sending = (w: Awaited<ReturnType<typeof opened>>, id: string) => w.countedBy(async () => {
      await w.run("sendAt", id);
      await until(() => w.sessionsLeft() === 0);
      await vi.advanceTimersByTimeAsync(MINUTE);
    });
    // Seven replies: the next whole one makes eight, and the automatic pass would ask the model.
    const due = await opened();
    expect(await sending(due, await withReplies(due, MAINTENANCE_EVERY - 1))).toEqual({});
    expect(due.board.rows.find((row) => row.name === "sendAt")?.state).toBe("failed");
    expect(due.records().at(-1)).toMatchObject({ step: "sendAt", state: "failed", error: { message: expect.stringContaining("memory") } });
    // Six: a second window's reply would still make eight.
    const near = await opened();
    expect(await sending(near, await withReplies(near, MAINTENANCE_EVERY - 2))).toEqual({});
    expect(near.board.rows.find((row) => row.name === "sendAt")?.state).toBe("failed");
    // Five: even two replies leave the pass short of due. One reply, and no model asked after it.
    const far = await opened();
    expect(await sending(far, await withReplies(far, MAINTENANCE_EVERY - 3))).toEqual({ create: 1, run: 1, delete: 1 });
    expect(far.result("sendAt")).toMatchObject({ running: false });
  });

  test("sendAt prices every turn the edition may ask for its one message, each at the most it may write", async () => {
    const reasons = (store: FakeStore) => new FakeHost(store).storage.set({ key: "hm/qwen3.8-flash", value: { reasons: 1 } });
    const listSays = (most: number) => {
      const catalog = listing();
      catalog.models[0] = { ...catalog.models[0], capabilities: { ...catalog.models[0].capabilities, maxOutputTokens: most } };
      return catalog;
    };
    const silent: Script = { pieces: [] };
    const cases: [string, Catalog, (store: FakeStore) => Promise<unknown> | void, number][] = [
      // Asked again with the greeting folded in, as the server does.
      ["a silent reply", listing(), (store) => store.model.queue("run", silent, silent), 2],
      ["a refusal in its stream before a word", listing(), (store) => store.model.queue("run", ...Array(2).fill({ pieces: [], fail: { code: "SOMETHING_ELSE", after: 0 } })), 2],
      // Refused for its price, asked again under a ceiling, then silent, then folded.
      ["a reply refused for its price, then silent", listing(), async (store) => {
        await reasons(store);
        store.model.queue("run", { pieces: [], fail: { code: "QUOTA_EXCEEDED", after: -1 } }, silent, silent);
      }, 3],
      // The edition sends its own ceiling, above what the list says the model writes.
      ["a list that says the model writes 512 at most", listSays(512), (store) => store.model.queue("run", quick()), 1],
    ];
    for (const [label, catalog, setup, asked] of cases) {
      const w = await opened(catalog);
      const id = await scene(w);
      await setup(w.store);
      const { sendAtStep } = await import("./measures/sendAt");
      const priced = (sendAtStep.spends as (c: Catalog) => Spend[])(catalog);
      await w.run("sendAt", id);
      await until(() => w.sessionsLeft() === 0);
      // Every run sent, one the host refused at its start among them.
      const runs = w.args("run");
      expect(runs, label).toHaveLength(asked);
      expect(runs.length, label).toBeLessThanOrEqual(priced.length);
      // A turn sent no ceiling is held to what the list says its model writes.
      const listed = catalog.models[0].capabilities!.maxOutputTokens as number;
      runs.forEach((run, i) => {
        expect((run.maxTokens as number | undefined) ?? listed, `${label}: turn ${i + 1}`).toBeLessThanOrEqual(priced[i].maxTokens ?? listed);
      });
    }
  });

  test("sendAt with no conversation typed sends nothing", async () => {
    const w = await opened();
    await w.run("sendAt");
    expect(w.board.rows.find((row) => row.name === "sendAt")?.state).toBe("failed");
    expect(w.store.model.runs).toEqual([]);
  });
});

describe("what the host counted", () => {
  test("usageVsEstimate reads the last reply's count and estimate, and their ratio, asking no model", async () => {
    const w = await opened();
    const id = await scene(w);
    await w.press("usageVsEstimate", id);
    // The greeting: no count, no estimate.
    expect(w.result("usageVsEstimate")).toMatchObject({ reply: { position: 0 }, usage: null, context: null, counted: null, estimated: null, ratio: null });
    w.store.model.queue("run", { pieces: ["Fresh bread."], usage: { prompt: 330, completion: 3 } });
    await w.data.turns.start({ conversation_id: id, mode: "send", content: "Hello." });
    await until(async () => (await rootOf(w.store, id)).turn === null);
    expect(await w.countedBy(() => w.press("usageVsEstimate", id))).toEqual({});
    const reply = (await w.data.conversations.get(id)).messages!.at(-1)!;
    const used = (reply.meta.context as { used_tokens: number }).used_tokens;
    expect(used).toBeGreaterThan(0);
    expect(w.result("usageVsEstimate")).toEqual({
      conversation: id, reply: { id: reply.id, position: 2 }, usage: reply.meta.usage, context: reply.meta.context,
      counted: 330, estimated: used, ratio: Math.round((330 / used) * 1_000) / 1_000,
    });
  });
});

describe("the storage, measured again", () => {
  test("storage redoes the measures of the storage under probe/s/, with the escapes, and leaves nothing", async () => {
    const w = await opened();
    expect(await w.countedBy(() => w.press("storage"))).toEqual({});
    const found = w.result("storage");
    expect(found.sizes.slice(0, 4)).toEqual([
      { what: "1,000 a", size_bytes: 1_002, sizeOf: 1_002 },
      { what: "1,000 é", size_bytes: 2_002, sizeOf: 2_002 },
      { what: "1,000 日", size_bytes: 3_002, sizeOf: 3_002 },
      { what: "1,000 emoji", size_bytes: 4_002, sizeOf: 4_002 },
    ]);
    expect(found.sizes[4]).toMatchObject({ what: "100 keys" });
    expect(found.sizes[4].size_bytes).toBe(found.sizes[4].sizeOf);
    expect(found.limit).toEqual([
      { what: "131,071 é", sizeOf: 262_144, accepted: true, size_bytes: 262_144 },
      { what: "131,072 é", sizeOf: 262_146, accepted: false, code: "value_too_large" },
      { what: "262,142 a", sizeOf: 262_144, accepted: true, size_bytes: 262_144 },
      { what: "262,143 a", sizeOf: 262_145, accepted: false, code: "value_too_large" },
    ]);
    expect(found.ifMatch).toEqual({ rounds: 10, winners: Array(10).fill(1), codes: ["precondition_failed"] });
    expect(found.conditionalDelete).toEqual({ wrongEtag: "precondition_failed", keptAfterWrong: true, rightEtag: true, absent: "not_found" });
    expect(found.listing).toEqual({ keys: 120, firstPage: 100, nextCursor: true, at500: 120, sorted: true });
    expect(found.keyOrder).toEqual({ objectOrderKept: false, arrayOrderKept: true });
    expect(found.metadata).toEqual({ withThem: { probe: "kept" }, afterAWriteWithout: {} });
    expect(found.segments).toEqual([
      { length: 128, accepted: true },
      { length: 129, accepted: false, code: "invalid_path" },
    ]);
    expect(found.escapes).toEqual(["quote", "backslash", "newline", "U+0001"].map((char) => ({
      char, sizeOf: 262_144, accepted: true, size_bytes: 262_144,
      over: { sizeOf: 262_144 + (char === "U+0001" ? 6 : 2), accepted: false, code: "value_too_large" },
    })));
    expect(found.left).toBe(0);
    expect(await keysOf(w.store, "probe/s/")).toEqual([]);
    expect(w.written.filter((key) => !key.startsWith("probe/"))).toEqual([]);
    expect(w.written.filter((key) => key.startsWith("probe/s/")).length).toBeGreaterThan(150);
  });
});

describe("the timings", () => {
  const sizes = { first: 3, cards: 5, conversations: 8, onOneCard: 4, messages: 12, bigCardBytes: 300_000 };

  test("timings times each gesture on what Fabricate made, and adds ten messages without a model", async () => {
    const w = await opened();
    const { fabricate, LONG } = await import("./store");
    await fabricate("first", sizes);
    await fabricate("rest", sizes);
    const cards = (await w.data.characters.list()).length;
    const long = (await w.data.conversations.list()).find((c) => c.title === LONG)!;
    expect(await w.countedBy(() => w.press("timings"))).toEqual({});
    const found = w.result("timings");
    const ms = expect.any(Number);
    expect(found).toMatchObject({
      opening: null,
      home: { cards: 6, ms },
      conversations: { count: 8, ms },
      story: { conversation: long.id, messages: 12, firstMs: ms, secondMs: ms },
      search: { text: "long story", found: 1, firstMs: ms, secondMs: ms },
      sweep: { removed: 0, ms },
      exportCard: { ms },
      importCard: { ms },
      removeCard: { conversations: 4, ms },
      appends: { conversation: long.id, positions: Array.from({ length: 10 }, (_, i) => 12 + i) },
    });
    expect(found.exportCard.bytes).toBeGreaterThan(300_000);
    expect(found.importCard.bytes).toBeGreaterThanOrEqual(300_000);
    expect(found.appends.ms).toHaveLength(10);
    // The card removed with its conversations; the copy the import made, taken away again.
    expect(await w.data.characters.list()).toHaveLength(cards - 1);
    expect(await w.data.conversations.list()).toHaveLength(4);
    expect((await w.data.conversations.get(long.id)).messages).toHaveLength(22);
  });

  test("timings adds its ten messages to a conversation one reply short of its memory pass, and no model is asked", async () => {
    const { MAINTENANCE_EVERY } = await import("@/data/anna/pass");
    const w = await opened();
    const id = await withReplies(w, MAINTENANCE_EVERY - 1);
    const asked = await w.countedBy(async () => {
      await w.press("timings", id);
      await vi.advanceTimersByTimeAsync(MINUTE);
    });
    expect(asked).toEqual({});
    expect(w.result("timings").appends).toMatchObject({ conversation: id, positions: Array.from({ length: 10 }, (_, i) => 15 + i) });
  });

  test("timings says what was not made yet, and times what is there", async () => {
    const w = await opened();
    await w.press("timings");
    expect(w.result("timings")).toMatchObject({
      home: { cards: 0 }, conversations: { count: 0 }, story: null, exportCard: null, importCard: null, removeCard: null, appends: null,
    });
  });

  test("two windows adding ten messages each to one conversation: twenty messages, twenty places", async () => {
    const store = new FakeStore();
    const a = await opened(listing(), store);
    const { fabricate, LONG } = await import("./store");
    await fabricate("first", sizes);
    await fabricate("rest", sizes);
    const long = (await a.data.conversations.list()).find((c) => c.title === LONG)!;
    const b = await opened(listing(), store);
    await together(a.board.press("timings", long.id), b.board.press("timings", long.id));
    const done = b.records().filter((r) => r.step === "timings" && r.state === "done").map((r) => r.result.appends.positions);
    expect(done).toHaveLength(2);
    expect(new Set(done.flat()).size).toBe(20);
    expect((await b.data.conversations.get(long.id)).messages).toHaveLength(32);
  });
});

describe("a beat, and a write offline", () => {
  test("beats times a turn root of 2, 50 and 200 KB under probe/t/, alone then beside a 250 KB write, and leaves neither", async () => {
    const w = await opened();
    const roots: unknown[] = [];
    w.host.afterCall = (call, key) => void (call === "set" && key.startsWith("probe/t/") && roots.push(w.store.peek(key)));
    expect(await w.countedBy(() => w.press("beats"))).toEqual({});
    const found = w.result("beats");
    const ms = expect.any(Number);
    expect(found.alone).toEqual([2, 50, 200].map((kb) => ({ kb, bytes: kb * 1_024, ms: [ms, ms, ms] })));
    expect(found.beside).toEqual([2, 50, 200].map((kb) => ({ kb, bytes: kb * 1_024, ms, loadBytes: 250 * 1_024, loadMs: ms })));
    // The shape of a turn's root, which the edition would read as one.
    const { sound } = await import("@/data/anna/turnRoot");
    expect(roots).toHaveLength(12);
    for (const root of roots) expect(sound(root as never)).toBe(root);
    const keys = new Set(w.written.filter((key) => key.startsWith("probe/t/")));
    expect([...keys]).toEqual([expect.stringMatching(/^probe\/t\/[0-9a-f]{32}$/)]);
    expect(w.written).toContain("probe/load");
    expect(await keysOf(w.store, "probe/t/")).toEqual([]);
    expect(await keysOf(w.store, "probe/load")).toEqual([]);
  });

  test("offlineWrite keeps the shape of a failed write in memory, and keeps it under probe/runs/ once the network is back", async () => {
    const online = new EventTarget();
    vi.stubGlobal("window", online);
    const w = await opened();
    w.host.failNext("set", "transport");
    await w.press("offlineWrite");
    const failure = { name: "Error", code: null, message: "The connection to the storage was lost.", data: null };
    expect(w.result("offlineWrite")).toMatchObject({ written: false, failure, kept: "until the network is back" });
    const back = () => w.records().filter((r) => r.step === "offlineWrite" && r.state === "back online");
    expect(back()).toEqual([]);
    online.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(back()).toEqual([expect.objectContaining({ failure: expect.objectContaining(failure) })]);
    const runs = new FakeHost(w.store).storage;
    const kept = await Promise.all((await keysOf(w.store, "probe/runs/")).map(async (key) => (await runs.get({ key })).value));
    expect(kept.filter((r) => (r as { state: string }).state === "back online")).toHaveLength(1);
    // Kept once: the next time the network comes back, nothing is written again.
    online.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(back()).toHaveLength(1);
    expect(await keysOf(w.store, "probe/offline")).toEqual([]);
  });

  test("offlineWrite online writes its key, and takes it away", async () => {
    vi.stubGlobal("window", new EventTarget());
    const w = await opened();
    await w.press("offlineWrite");
    expect(w.result("offlineWrite")).toMatchObject({ written: true, size_bytes: expect.any(Number) });
    expect(w.written.filter((key) => key === "probe/offline")).toEqual(["probe/offline", "probe/offline"]);
    expect(await keysOf(w.store, "probe/offline")).toEqual([]);
  });
});
