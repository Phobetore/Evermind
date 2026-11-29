import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { DataError } from "../errors";
import { hostOf, useHost, type AnnaAgent, type Frame, type Runtime } from "./host";
import {
  DEFAULT_MODEL, FIRST_FRAME_MS, FRAMES_WAIT_MS, QUIET_MS, THINKING_OFF, cancelRun, closeSession, complete, failureOf,
  openSession, replay, runTurn, stream, type ModelEvent,
} from "./model";
import { wellFormed } from "./whole";
import { sdkOf } from "./fake/sdk";
import { FakeHost, FakeStore, type Call } from "./fake/store";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

let store: FakeStore;
let host: FakeHost;
/** Every call this window made, in order. */
let calls: Call[];

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 10, 29, 10) });
  store = new FakeStore();
  host = new FakeHost(store);
  calls = [];
  host.beforeCall = (call) => {
    calls.push(call);
  };
  useHost(host);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Reads events in the background while the clock runs: what came so far, and whether they ended. */
function reader(events: AsyncIterable<ModelEvent>) {
  const state = { events: [] as ModelEvent[], ended: false };
  void (async () => {
    for await (const event of events) state.events.push(event);
    state.ended = true;
  })();
  return state;
}

/** Every event, read while the clock runs, a second at a time, until they end. */
async function readAll(events: AsyncIterable<ModelEvent>, most = 30 * MINUTE): Promise<ModelEvent[]> {
  const state = reader(events);
  for (let ms = 0; ms < most && !state.ended; ms += SECOND) await vi.advanceTimersByTimeAsync(SECOND);
  expect(state.ended).toBe(true);
  return state.events;
}

const textOf = (events: ModelEvent[]) => events.flatMap((e) => (e.type === "delta" ? [e.text] : [])).join("");
const last = (events: ModelEvent[]) => events.at(-1)!;
const kindOf = (event: ModelEvent) => (event.type === "failed" ? event.error.kind : event.type);
const count = (call: Call) => calls.filter((c) => c === call).length;

/** A session, and a turn sent in it, read by model.ts. */
async function sent(content = "Hi.", runId = "run-1") {
  const session = (await openSession("You are Juno.", null))!;
  const events = runTurn({ session, runId, system: "You are Juno.", content, signal: new AbortController().signal, mark: null });
  return { session, events };
}

describe("what the host says, as a kind the interface says", () => {
  test.each([
    ["APP_QUOTA_EXCEEDED", "model_no_credit"], ["quota_exceeded", "model_no_credit"],
    ["APP_PROVIDER_ERROR", "model_error"], ["provider_error", "model_error"],
    ["rate_limited", "model_rate_limited"], ["RATE_LIMITED", "model_rate_limited"],
    ["queue_timeout", "model_connection_lost"], ["QUEUE_TIMEOUT", "model_connection_lost"],
    ["task_cancelled", "model_connection_lost"], ["TASK_CANCELLED", "model_connection_lost"],
    ["APP_SESSION_REVOKED", "window_closed"], ["app_session_revoked", "window_closed"],
    ["APP_SESSION_EXPIRED", "window_closed"], ["session_expired", "window_closed"],
    ["APP_SESSION_NOT_FOUND", "window_closed"],
    ["APP_INVALID_REQUEST", "model_error"], ["permission_denied", "model_error"], ["something_new", "model_error"],
  ])("%s is %s", (code, kind) => {
    const error = failureOf(Object.assign(new Error("the host's own words"), { code }));
    expect(error).toBeInstanceOf(DataError);
    expect(error!.kind).toBe(kind);
    // What the host wrote stays out of what the page may show.
    expect(error!.message).not.toContain("the host's own words");
  });

  test("a code is read where the platform puts it: its code, its error code, or an APP_ name", () => {
    expect(failureOf({ errorCode: "APP_QUOTA_EXCEEDED" })!.kind).toBe("model_no_credit");
    expect(failureOf(Object.assign(new Error("x"), { name: "APP_SESSION_REVOKED", code: -32011 }))!.kind).toBe("window_closed");
    expect(failureOf({ code: -32017 })!.kind).toBe("window_closed");
    expect(failureOf({ code: -32099 })!.kind).toBe("model_error");
  });

  test("an error with no code is no kind at all: what became of the call is not known", () => {
    expect(failureOf(new Error("The connection to the host was lost."))).toBeNull();
    expect(failureOf(new TypeError("Failed to fetch"))).toBeNull();
    expect(failureOf(null)).toBeNull();
  });
});

describe("a turn read live", () => {
  test("its pieces come as they are written, then its end with the model served and its counts", async () => {
    store.model.queue("run", { pieces: ["Once ", "upon ", "a time."], usage: { prompt: 120, completion: 9 }, model: "qwen-served" });
    const { events } = await sent();
    const got = await readAll(events);
    expect(textOf(got)).toBe("Once upon a time.");
    expect(got[0]).toEqual({ type: "meta", model: "qwen-served", streamId: store.model.runs[0].stream_id });
    expect(last(got)).toEqual({ type: "done", stop: "end_turn", usage: { input: 120, output: 9, reasoning: null }, model: "qwen-served" });
    expect(count("runStatus")).toBe(0);
  });

  test("it asks for the default model, with no thinking, and the ceiling it is given", async () => {
    const session = (await openSession("You are Juno.", null))!;
    await readAll(runTurn({ session, runId: "r", system: "You are Juno.", content: "Hi.", maxTokens: 700, signal: new AbortController().signal, mark: null }));
    expect(store.model.runs[0]).toMatchObject({ model: DEFAULT_MODEL, thinking: THINKING_OFF, maxTokens: 700, run_id: "r" });
  });

  test("an emoji cut between two pieces comes out whole", async () => {
    store.model.queue("run", { pieces: ["Hi \ud83d", "\ude00 there, \ud83c", "\uddeb🇷."] });
    const { events } = await sent();
    const got = await readAll(events);
    expect(textOf(got)).toBe("Hi \u{1F600} there, \u{1F1EB}\u{1F1F7}.");
    for (const e of got) if (e.type === "delta") expect(wellFormed(e.text)).toBe(e.text);
  });

  test("a turn stopped by the host's filter keeps its words and says why", async () => {
    store.model.queue("run", { pieces: ["She ", "said"], stop: "contentFilter" });
    const got = await readAll((await sent()).events);
    expect(textOf(got)).toBe("She said");
    expect(last(got)).toMatchObject({ type: "done", stop: "contentFilter" });
  });

  test("a turn the filter left with no word is withheld, with its reason", async () => {
    store.model.queue("run", { pieces: [], stop: "contentFilter" });
    const failed = last(await readAll((await sent()).events));
    expect(failed).toMatchObject({ type: "failed" });
    expect(failed.type === "failed" && failed.error).toMatchObject({ kind: "model_withheld", reason: "contentFilter" });
  });

  test("a turn cut at its ceiling after some words keeps them, and says it was cut", async () => {
    store.model.queue("run", { pieces: ["Half ", "a reply"], stop: "maxTokens" });
    const got = await readAll((await sent()).events);
    expect(textOf(got)).toBe("Half a reply");
    expect(last(got)).toMatchObject({ type: "done", stop: "length" });
  });

  test("a turn that ran out of room before a word only thought", async () => {
    store.model.queue("run", { pieces: [], stop: "maxTokens" });
    expect(kindOf(last(await readAll((await sent()).events)))).toBe("model_only_thought");
  });

  test("a refusal at the start is told by its kind, and nothing is read back", async () => {
    store.model.queue("run", { pieces: ["x"], fail: { code: "APP_QUOTA_EXCEEDED", after: -1 } });
    const got = await readAll((await sent()).events);
    expect(got.map(kindOf)).toEqual(["model_no_credit"]);
    expect(store.model.runs).toHaveLength(0);
    expect(count("runStatus") + count("frames") + count("history")).toBe(0);
  });

  test("a refusal for too many calls at the start is a refusal, not a turn to read back", async () => {
    host.failNext("run", "rate_limited");
    const got = await readAll((await sent()).events);
    expect(got.map(kindOf)).toEqual(["model_rate_limited"]);
    expect(count("runStatus")).toBe(0);
  });

  test("a turn in a session that is gone is told as a window closed", async () => {
    const session = (await openSession("You are Juno.", null))!;
    await host.agent.remove({ app_session_uuid: session });
    const got = await readAll(runTurn({ session, runId: "r", system: "s", content: "Hi.", signal: new AbortController().signal, mark: null }));
    expect(got.map(kindOf)).toEqual(["window_closed"]);
  });

  test.each([
    ["APP_PROVIDER_ERROR", "model_error"], ["APP_QUOTA_EXCEEDED", "model_no_credit"],
    ["queue_timeout", "model_connection_lost"], ["task_cancelled", "model_connection_lost"],
  ])("a failure in the stream (%s) keeps the words that came and says %s", async (code, kind) => {
    store.model.queue("run", { pieces: ["One ", "two ", "three."], fail: { code, after: 2 } });
    const got = await readAll((await sent()).events);
    expect(textOf(got)).toBe("One two ");
    expect(kindOf(last(got))).toBe(kind);
    expect(count("runStatus")).toBe(0);
  });

  test("a run whose answer was lost on the way is read back, never sent again", async () => {
    store.model.queue("run", { pieces: ["Still ", "here."] });
    host.failNext("run", "transport", { applied: true });
    const got = await readAll((await sent()).events);
    expect(textOf(got)).toBe("Still here.");
    expect(last(got)).toMatchObject({ type: "done", stop: "end_turn" });
    expect(store.model.runs).toHaveLength(1);
    expect(count("run")).toBe(1);
  });

  test("a run lost before it reached the host is the connection lost: nothing was paid", async () => {
    host.failNext("run", "transport");
    const got = await readAll((await sent()).events);
    expect(got.map(kindOf)).toEqual(["model_connection_lost"]);
    expect(store.model.runs).toHaveLength(0);
    expect(count("runStatus")).toBe(1);
  });

  test("a turn with no word for a minute is read back from its frames, and asked once", async () => {
    store.model.queue("run", { pieces: ["Slow ", "start."], firstAfter: FIRST_FRAME_MS + 30 * SECOND });
    const state = reader((await sent()).events);
    await vi.advanceTimersByTimeAsync(FIRST_FRAME_MS - SECOND);
    expect(count("runStatus")).toBe(0);
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    expect(count("runStatus")).toBe(1);
    for (let i = 0; i < 120 && !state.ended; i++) await vi.advanceTimersByTimeAsync(SECOND);
    expect(textOf(state.events)).toBe("Slow start.");
    expect(store.model.runs).toHaveLength(1);
  });

  test("a turn quiet for two minutes is read back, and no word comes twice", async () => {
    store.model.queue("run", { pieces: ["A ", "B ", "C."], firstAfter: SECOND, every: QUIET_MS + MINUTE });
    const state = reader((await sent()).events);
    await vi.advanceTimersByTimeAsync(SECOND + QUIET_MS - SECOND);
    expect(count("runStatus")).toBe(0);
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    expect(count("runStatus")).toBe(1);
    for (let i = 0; i < 600 && !state.ended; i++) await vi.advanceTimersByTimeAsync(SECOND);
    expect(textOf(state.events)).toBe("A B C.");
    expect(state.events.filter((e) => e.type === "done")).toHaveLength(1);
  });

  test("a stream whose link breaks is read on from the frames, and no word comes twice", async () => {
    store.model.queue("run", { pieces: ["1 ", "2 ", "3 ", "4 ", "5."], fail: { code: "transport", after: 2 } });
    const got = await readAll((await sent()).events);
    expect(textOf(got)).toBe("1 2 3 4 5.");
    expect(store.model.runs).toHaveLength(1);
    expect(count("runStatus")).toBe(1);
  });

  test("the link coming back sends a live turn to its frames at once", async () => {
    vi.resetModules();
    const target = new EventTarget();
    vi.stubGlobal("addEventListener", target.addEventListener.bind(target));
    (await import("./host")).useHost(host);
    const fresh = await import("./model");
    store.model.queue("run", { pieces: ["a ", "b ", "c."], firstAfter: SECOND, every: MINUTE });
    const session = (await fresh.openSession("s", null))!;
    const state = reader(fresh.runTurn({ session, runId: "r", system: "s", content: "Hi.", signal: new AbortController().signal, mark: null }));
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(textOf(state.events)).toBe("a ");
    target.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(count("runStatus")).toBe(1);
    for (let i = 0; i < 600 && !state.ended; i++) await vi.advanceTimersByTimeAsync(SECOND);
    expect(textOf(state.events)).toBe("a b c.");
  });

  test("the stream is named by the first frame that carries its id, even one that ends it", async () => {
    const frames: Frame[] = [
      { event: "run_meta", model: "m" },
      { event: "error", stream_id: "strm_1", code: "APP_PROVIDER_ERROR" },
    ];
    const custom = Object.create(host) as FakeHost & { agent: AnnaAgent };
    custom.agent = {
      ...host.agent,
      run: () => ({
        runId: "r", streamId: null,
        async *[Symbol.asyncIterator]() {
          yield* frames;
        },
      }),
    };
    useHost(custom);
    const got = await readAll(runTurn({ session: "aps_1", runId: "r", system: "s", content: "Hi.", signal: new AbortController().signal, mark: null }));
    expect(got).toEqual([
      { type: "meta", model: "m", streamId: null },
      { type: "meta", model: "m", streamId: "strm_1" },
      { type: "failed", error: expect.objectContaining({ kind: "model_error" }) },
    ]);
  });

  test("a turn whose reader stops gives nothing more", async () => {
    store.model.queue("run", { pieces: ["a ", "b ", "c."], every: 10 * SECOND });
    const session = (await openSession("s", null))!;
    const abort = new AbortController();
    const state = reader(runTurn({ session, runId: "r", system: "s", content: "Hi.", signal: abort.signal, mark: null }));
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    abort.abort();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(state.ended).toBe(true);
    expect(textOf(state.events)).toBe("a ");
  });
});

describe("a turn read back", () => {
  /** A turn sent and left to end at the host, read by nobody. */
  async function ended(pieces: string[]) {
    store.model.queue("run", { pieces, every: 1 });
    const session = (await openSession("s", null))!;
    const { app_session_uuid } = { app_session_uuid: session };
    const run = host.agent.run({ app_session_uuid, content: "Hi.", run_id: "r" }, { firstFrameTimeoutMs: MINUTE });
    void (async () => {
      for await (const frame of run) void frame;
    })();
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    calls.length = 0;
    return { session, streamId: store.model.runs[0].stream_id };
  }
  const back = (session: string | null, streamId: string | null, after = "", resumed = false) =>
    replay({ session, runId: "r", streamId, after, signal: new AbortController().signal, resumed });

  test("from what was already shown, only what follows comes", async () => {
    const { session, streamId } = await ended(["One ", "two ", "three ", "four."]);
    const got = await readAll(back(session, streamId, "One two "));
    expect(textOf(got)).toBe("three four.");
    expect(got[0]).toMatchObject({ type: "meta", streamId });
    expect(last(got)).toMatchObject({ type: "done", stop: "end_turn" });
  });

  test("an emoji cut at the edge of what was shown comes out whole, once", async () => {
    const { session, streamId } = await ended(["Hi \ud83d", "\ude00!"]);
    expect(textOf(await readAll(back(session, streamId, "Hi ")))).toBe("\u{1F600}!");
  });

  test("its frames are read page after page", async () => {
    const pieces = Array.from({ length: 1_200 }, (_, i) => `${i} `);
    const { session, streamId } = await ended(pieces);
    const got = await readAll(back(session, streamId));
    expect(textOf(got)).toBe(pieces.join(""));
    // 1,200 pieces with their first frame, their completion and their end: three pages of 500.
    expect(count("frames")).toBe(3);
  });

  test("frames refused for too many calls are asked again twenty seconds later", async () => {
    const { session, streamId } = await ended(["a", "b"]);
    host.failNext("frames", "rate_limited");
    const state = reader(back(session, streamId));
    await vi.advanceTimersByTimeAsync(FRAMES_WAIT_MS - SECOND);
    expect(count("frames")).toBe(1);
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    expect(count("frames")).toBe(2);
    for (let i = 0; i < 60 && !state.ended; i++) await vi.advanceTimersByTimeAsync(SECOND);
    expect(textOf(state.events)).toBe("ab");
  });

  test("a status or a history refused for too many calls, or a lost link, is asked again", async () => {
    const { session, streamId } = await ended(["x", "y"]);
    store.model.framesKeptMs = 0;
    host.failNext("runStatus", "rate_limited");
    host.failNext("history", "transport");
    const got = await readAll(back(session, streamId));
    expect(textOf(got)).toBe("xy");
    expect(count("runStatus")).toBe(2);
    expect(count("history")).toBe(2);
  });

  test("once the frames are gone, the history gives the reply", async () => {
    const { session, streamId } = await ended(["Kept ", "whole."]);
    store.model.framesKeptMs = 0;
    const got = await readAll(back(session, streamId, "Kept "));
    expect(textOf(got)).toBe("whole.");
    expect(last(got)).toEqual({ type: "done", stop: null, usage: { input: null, output: null, reasoning: null }, model: null });
    expect(count("history")).toBe(1);
  });

  test("with no stream known, the status names it", async () => {
    const { session } = await ended(["by ", "status"]);
    expect(textOf(await readAll(back(session, null)))).toBe("by status");
  });

  test("a session gone leaves nothing to read: a window closed", async () => {
    const { session, streamId } = await ended(["gone"]);
    await host.agent.remove({ app_session_uuid: session });
    expect((await readAll(back(session, streamId, "go"))).map(kindOf)).toEqual(["window_closed"]);
  });

  test("a run the host never had is the connection lost for the page that sent it, a window closed for one that took it over", async () => {
    const session = (await openSession("s", null))!;
    expect((await readAll(back(session, null))).map(kindOf)).toEqual(["model_connection_lost"]);
    expect((await readAll(back(session, null, "", true))).map(kindOf)).toEqual(["window_closed"]);
  });

  test("a reply written with no session cannot be read back", async () => {
    expect((await readAll(back(null, null, "some"))).map(kindOf)).toEqual(["window_closed"]);
    expect(calls).toEqual([]);
  });
});

describe("where the host gives no session", () => {
  test("a refused session is the one reason a turn goes by a stream, which writes it all the same", async () => {
    host.failNext("session", "permission_denied");
    const session = await openSession("You are Juno.", null);
    expect(session).toBeNull();
    store.model.queue("stream", { pieces: ["By ", "stream."], model: "served" });
    const got = await readAll(runTurn({ session, runId: "r", system: "You are Juno.", content: "Hi.", maxTokens: 500, signal: new AbortController().signal, mark: "t/c1" }));
    expect(textOf(got)).toBe("By stream.");
    expect(last(got)).toMatchObject({ type: "done", stop: "end_turn", model: "served" });
    expect(store.model.runs).toHaveLength(0);
    expect(store.model.streams[0]).toMatchObject({ mark: "t/c1" });
    expect(store.model.streams[0].request).toMatchObject({
      systemPrompt: "You are Juno.", messages: [{ role: "user", content: "Hi." }], maxTokens: 500,
      modelPreferences: { hints: [{ name: DEFAULT_MODEL }] }, thinking: THINKING_OFF,
    });
  });

  test("so is a version of the host with no sessions at all", async () => {
    const older: Runtime = { ...sdkOf(host), agent: undefined };
    useHost(hostOf(older));
    expect(await openSession("s", null)).toBeNull();
  });

  test.each([
    ["APP_INVALID_REQUEST", "model_error"], ["rate_limited", "model_rate_limited"], ["transport", "model_connection_lost"],
  ])("a session refused otherwise (%s) is a failure, never a stream", async (code, kind) => {
    host.failNext("session", code);
    await expect(openSession("s", null)).rejects.toMatchObject({ kind });
    expect(store.model.streams).toHaveLength(0);
  });
});

describe("a plain call to a model", () => {
  test("a completion's text is well formed, with its end and its counts", async () => {
    store.model.queue("complete", { pieces: ["ok \ude00 ", "fine"], stop: "maxTokens", usage: { prompt: 5, completion: 7, reasoning: 3 }, model: "m" });
    const answer = complete({ system: "s", messages: [{ role: "user", content: "Hi." }], mark: "f/c1" });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await answer).toEqual({ text: "ok � fine", stop: "length", usage: { input: 5, output: 7, reasoning: 3 }, model: "m" });
    expect(store.model.completions[0]).toMatchObject({ mark: "f/c1" });
    expect(store.model.completions[0].request).toMatchObject({ modelPreferences: { hints: [{ name: DEFAULT_MODEL }] }, thinking: THINKING_OFF });
  });

  test("a completion refused is told by its kind; one lost on the way is the connection lost", async () => {
    store.model.queue("complete", { pieces: [], fail: { code: "APP_QUOTA_EXCEEDED", after: -1 } });
    const refused = complete({ system: "s", messages: [{ role: "user", content: "Hi." }], mark: null });
    await expect(refused).rejects.toMatchObject({ kind: "model_no_credit" });
    host.failNext("complete", "transport");
    await expect(complete({ system: "s", messages: [{ role: "user", content: "Hi." }], mark: null })).rejects.toMatchObject({ kind: "model_connection_lost" });
  });

  test("a stream's pieces come whole, then its end", async () => {
    store.model.queue("stream", { pieces: ["\ud83d", "\ude00 yes"], usage: { prompt: 1, completion: 2 } });
    const got = await readAll(stream({ system: "s", messages: [{ role: "user", content: "Hi." }], mark: null }, new AbortController().signal));
    expect(textOf(got)).toBe("\u{1F600} yes");
    expect(last(got)).toEqual({ type: "done", stop: "end_turn", usage: { input: 1, output: 2, reasoning: null }, model: DEFAULT_MODEL });
  });

  test("a stream's failure keeps what came and says its kind; a stream cut off is the connection lost", async () => {
    store.model.queue("stream", { pieces: ["a", "b", "c"], fail: { code: "rate_limited", after: 2 } });
    const got = await readAll(stream({ system: "s", messages: [{ role: "user", content: "Hi." }], mark: null }, new AbortController().signal));
    expect(textOf(got)).toBe("ab");
    expect(kindOf(last(got))).toBe("model_rate_limited");
    host.failNext("stream", "transport");
    const lost = await readAll(stream({ system: "s", messages: [{ role: "user", content: "Hi." }], mark: null }, new AbortController().signal));
    expect(lost.map(kindOf)).toEqual(["model_connection_lost"]);
  });

  test("a stream cut at its ceiling after some words keeps them, and says it was cut", async () => {
    store.model.queue("stream", { pieces: ["Half ", "a reply"], stop: "maxTokens" });
    const got = await readAll(stream({ system: "s", messages: [{ role: "user", content: "Hi." }], mark: null }, new AbortController().signal));
    expect(textOf(got)).toBe("Half a reply");
    expect(last(got)).toMatchObject({ type: "done", stop: "length" });
  });

  test("a stream that ran out of room before a word only thought", async () => {
    store.model.queue("stream", { pieces: [], stop: "maxTokens" });
    const got = await readAll(stream({ system: "s", messages: [{ role: "user", content: "Hi." }], mark: null }, new AbortController().signal));
    expect(got.map(kindOf)).toEqual(["model_only_thought"]);
  });
});

describe("ending a turn and its session", () => {
  test("a cancel and a removal never fail, whatever the host answers", async () => {
    const session = (await openSession("s", null))!;
    host.failNext("cancel", "transport");
    host.failNext("remove", "APP_SESSION_REVOKED");
    await expect(cancelRun(session, "r")).resolves.toBeUndefined();
    await expect(closeSession(session)).resolves.toBeUndefined();
    expect(calls.filter((c) => c === "cancel" || c === "remove")).toEqual(["cancel", "remove"]);
  });
});
