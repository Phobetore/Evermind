import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Catalog } from "@/data/anna/host";
import { sdkOf } from "@/data/anna/fake/sdk";
import { FakeHost, FakeStore, type Call } from "@/data/anna/fake/store";
import type { Script } from "@/data/anna/fake/model";
import { openWindow } from "@/data/anna/fake/window";

const SECOND = 1_000;

beforeEach(() => vi.useFakeTimers({ now: Date.UTC(2026, 11, 19, 10) }));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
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
async function opened(catalog: Catalog = listing()) {
  const lines: unknown[][] = [];
  vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => void lines.push(args));
  const store = new FakeStore();
  store.model.setCatalog(catalog);
  const { host } = await openWindow(store);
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
  return { store, host, board, sdk, press, run, counted, args, result, records, written, sessionsLeft };
}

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
      "catalog", "thinking", "systemUnit", "contentLength", "maxTokens", "overWindow", "quotaShape", "leaveStream",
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

  test("thinking tries each shape in a session's turn and in a plain call, then a large place, on the cheapest model that can stop", async () => {
    const { store, run, counted, args, result, sessionsLeft, written } = await opened();
    const usage = { prompt: 20, completion: 2 };
    store.model.answer("complete", () => quick({ usage: { ...usage, reasoning: 0 } }));
    // The turn given a large place thinks thirty seconds before its first word.
    store.model.queue("run", ...[1, 2, 3, 4].map(() => quick({ usage })), quick({ firstAfter: 30 * SECOND, reasons: true }));
    await run("thinking");
    expect(counted()).toEqual({ create: 5, run: 5, delete: 5, complete: 2 });
    expect(sessionsLeft()).toBe(0);
    const turns = args("run");
    expect(turns.map((turn) => ("thinking" in turn ? turn.thinking : "nothing"))).toEqual([false, { enabled: false }, { effort: "none" }, "nothing", "nothing"]);
    expect(turns.map((turn) => turn.maxTokens)).toEqual([200, 200, 200, 200, 8_192]);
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
    expect(found.largePlace).toMatchObject({
      maxTokens: 8_192, quietMs: 120_000, effective: { enabled: true }, firstTextMs: 30 * SECOND, stop_reason: "endTurn", refused: null,
    });
    expect(found.largePlace.longestQuietMs).toBe(30 * SECOND);
    expect(written.filter((key) => !key.startsWith("probe/"))).toEqual([]);
  });

  test("thinking records a shape the host refuses, and goes on with the next", async () => {
    const { store, run, counted, result, sessionsLeft } = await opened();
    store.model.answer("run", () => quick());
    store.model.queue("run", quick(), quick(), quick({ fail: { code: "APP_INVALID_REQUEST", message: "thinking.effort must be one of", after: -1 } }));
    await run("thinking", "qwen3.8-flash");
    expect(counted()).toEqual({ create: 5, run: 5, delete: 5, complete: 2 });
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

  test("contentLength sends 40,000 then 120,000 characters, and stops at the first refusal", async () => {
    const { store, run, counted, args, result, sessionsLeft } = await opened();
    store.model.answer("run", () => quick({ usage: { prompt: 8_000, completion: 3 } }));
    await run("contentLength");
    expect(counted()).toEqual({ create: 2, run: 2, delete: 2 });
    expect(args("run").map((call) => [String(call.content).length, call.maxTokens])).toEqual([[40_000, 16], [120_000, 16]]);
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
    expect(args("run").map((call) => [call.content, "maxTokens" in call ? call.maxTokens : "nothing"]))
      .toEqual([["Write 150 words.", 20], ["Write 150 words.", "nothing"]]);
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

    // The shape typed beside it, and a refusal that comes once the stream has begun.
    const second = await opened(listing(300));
    second.store.model.queue("stream", { pieces: ["O"], firstAfter: 100, fail: { code: "quota_exceeded", after: 1 } });
    await second.run("quotaShape", '{ "effort": "minimal" }');
    expect(second.args("stream")[0]).toMatchObject({ thinking: { effort: "minimal" } });
    expect(second.result("quotaShape")).toMatchObject({ chunks: 1, refused: { where: "in the stream", code: "quota_exceeded" } });
  });

  test("quotaShape is skipped, with nothing sent, when the host would not refuse it before the model", async () => {
    // Its worst cost under 1.5 times the balance, and under the ceiling: the host would serve it.
    const { run, counted, result } = await opened(listing(1_000_000, 500));
    await run("quotaShape");
    expect(counted()).toEqual({});
    expect(result("quotaShape")).toMatchObject({ model: "think-dear", skipped: true, past: false });
  });

  test("quotaShape sends nothing when the shape typed is no shape", async () => {
    const { board, run, counted, records } = await opened(listing(300));
    await run("quotaShape", "off");
    expect(board.rows.find((row) => row.name === "quotaShape")?.state).toBe("failed");
    expect(records().at(-1)).toMatchObject({ step: "quotaShape", state: "failed" });
    expect(counted()).toEqual({});
  });

  test("leaveStream leaves the live read after three pieces, asks the run's state every 5 s for a minute, then reads its count back", async () => {
    const { store, run, counted, result, sessionsLeft } = await opened();
    const pieces = Array.from({ length: 40 }, (_, i) => `w${i} `);
    store.model.queue("run", { pieces, firstAfter: 500, every: 500, usage: { prompt: 30, completion: 400 } });
    await run("leaveStream");
    expect(counted()).toEqual({ create: 1, run: 1, runStatus: 12, frames: 1, delete: 1 });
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

  test("a measure's every key is under probe/, and no measure leaves a session behind", async () => {
    const { store, run, press, written, sessionsLeft } = await opened();
    store.model.answer("run", () => quick());
    await press("catalog");
    await press("systemUnit");
    for (const name of ["thinking", "contentLength", "maxTokens", "overWindow", "leaveStream"]) await run(name);
    expect(written.length).toBeGreaterThan(10);
    expect(written.filter((key) => !key.startsWith("probe/"))).toEqual([]);
    expect(sessionsLeft()).toBe(0);
    // Nothing of the edition's: only what the probe keeps of its own steps.
    const keys = (await new FakeHost(store).storage.list({ prefix: "" })).items.map((item) => item.key);
    expect(keys.filter((key) => !/^probe\/(runs\/|budget$|clock$)/.test(key))).toEqual([]);
  });
});
