import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { DataError } from "../errors";
import { hostOf, useHost, type AnnaAgent, type Frame, type HistoryMessage, type Runtime } from "./host";
import {
  COMPLETE_MAX, DEFAULT_MODEL, FIRST_FRAME_MS, HELD_RUN_MS, QUIET_MS, THINKING_OFF, cancelRun, closeSession, complete, failureOf,
  openSession, replay, runTurn, stopOf, stream, tookBy, UNANSWERED_MOST, type ModelEvent,
} from "./model";
import { wellFormed } from "./whole";
import { sdkOf } from "./fake/sdk";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import type { Script } from "./fake/model";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

let store: FakeStore;
let host: FakeHost;
/** Every call this window made, in order. */
let calls: Call[];

/** What every call names: the model it asks for, and its ceiling. */
const ASKED = { model: DEFAULT_MODEL, maxTokens: 700 };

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

/** The text the events leave shown after `shown`: each piece added, a whole text in place of all before it. */
const textOf = (events: ModelEvent[], shown = "") =>
  events.reduce((text, e) => (e.type === "delta" ? text + e.text : e.type === "whole" ? e.text : text), shown);
const last = (events: ModelEvent[]) => events.at(-1)!;
const kindOf = (event: ModelEvent) => (event.type === "failed" ? event.error.kind : event.type);
const count = (call: Call) => calls.filter((c) => c === call).length;

/** The host the page talks to, set from a helper rather than a test. */
const talkTo = useHost;

/** This window, with some of its calls to the host's agent answered otherwise. */
function withAgent(change: (agent: AnnaAgent) => Partial<AnnaAgent>): void {
  const custom = Object.create(host) as FakeHost & { agent: AnnaAgent };
  custom.agent = { ...host.agent, ...change(host.agent) };
  talkTo(custom);
}

/** This window, its live turns read for `frames` frames, then broken: by an error thrown, or by a
 *  stream that stops with no end. The host writes on all the same. */
function liveCutAfter(frames: number, how: "stops" | { code: unknown }): void {
  withAgent((agent) => ({
    run: (a, options) => {
      const turn = agent.run(a, options);
      return {
        runId: turn.runId,
        get streamId() {
          return turn.streamId;
        },
        async *[Symbol.asyncIterator]() {
          let read = 0;
          for await (const frame of turn) {
            if (read++ === frames) {
              if (how === "stops") return;
              throw Object.assign(new Error("the host's own words"), how);
            }
            yield frame;
          }
        },
      };
    },
  }));
}

/** A session, and a turn sent in it, read by model.ts. */
async function sent(content = "Hi.", runId = "run-1") {
  const session = (await openSession("You are Juno.", null))!;
  const events = runTurn({ ...ASKED, session, runId, system: "You are Juno.", content, signal: new AbortController().signal, mark: null });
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

  test("an error the platform named and gave no code is read by its name", () => {
    expect(failureOf(Object.assign(new Error("x"), { name: "APP_SESSION_REVOKED" }))!.kind).toBe("window_closed");
    expect(failureOf(Object.assign(new Error("x"), { name: "APP_RATE_LIMITED" }))!.kind).toBe("model_rate_limited");
  });

  test("a turn cut short by the host is said cut at its ceiling, whatever word it ends with", () => {
    expect(stopOf("endTurn", true)).toBe("length");
    expect(stopOf("maxTokens")).toBe("length");
    expect(stopOf("endTurn")).toBe("end_turn");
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
    expect(last(got)).toEqual({ type: "done", stop: "end_turn", usage: { input: 120, output: 9, reasoning: null, cached: null, credits: null, said: expect.anything() }, model: "qwen-served" });
    expect(count("runStatus")).toBe(0);
  });

  test("it asks for the default model, with no thinking, and the ceiling it is given", async () => {
    const session = (await openSession("You are Juno.", null))!;
    await readAll(runTurn({ ...ASKED, session, runId: "r", system: "You are Juno.", content: "Hi.", maxTokens: 700, signal: new AbortController().signal, mark: null }));
    expect(store.model.runs[0]).toMatchObject({ model: DEFAULT_MODEL, thinking: THINKING_OFF, maxTokens: 700, run_id: "r" });
  });

  test("a model the host says reasons is told with its first frame, before its first word", async () => {
    store.model.queue("run", { pieces: ["Once."], reasons: true });
    const got = await readAll((await sent()).events);
    expect(got[0]).toEqual({ type: "meta", model: DEFAULT_MODEL, streamId: store.model.runs[0].stream_id, thinking: true });
    expect(got.map((e) => e.type)).toEqual(["meta", "delta", "done"]);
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

  test("a turn of blanks up to its ceiling, or that its filter stopped, wrote: how it stopped is told, for whoever judges what it wrote", async () => {
    for (const [word, stop] of [["maxTokens", "length"], ["contentFilter", "contentFilter"]] as const) {
      store.model.queue("run", { pieces: [" ", "\n"], stop: word });
      const got = await readAll((await sent()).events);
      expect(textOf(got)).toBe(" \n");
      expect(last(got)).toMatchObject({ type: "done", stop });
    }
  });

  test("a refusal at the start is told by its kind, and nothing is read back", async () => {
    store.model.queue("run", { pieces: ["x"], fail: { code: "APP_QUOTA_EXCEEDED", after: -1 } });
    const got = await readAll((await sent()).events);
    expect(got.map(kindOf)).toEqual(["model_no_credit"]);
    expect(store.model.runs).toHaveLength(0);
    expect(count("runStatus") + count("frames") + count("history")).toBe(0);
  });

  test.each([
    ["refused at its start", -1, true], ["refused in its stream", 0, undefined],
  ])("a turn %s says which", async (_, after, atStart) => {
    store.model.queue("run", { pieces: [], fail: { code: "APP_INVALID_REQUEST", after } });
    const got = await readAll((await sent()).events);
    expect(last(got)).toEqual({ type: "failed", error: expect.objectContaining({ kind: "model_error" }), ...(atStart ? { atStart } : {}) });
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
    const got = await readAll(runTurn({ ...ASKED, session, runId: "r", system: "s", content: "Hi.", signal: new AbortController().signal, mark: null }));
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

  test.each([
    ["provider_error", "model_error"], ["rate_limited", "model_rate_limited"], ["never_heard_of", "model_error"],
  ])("a failure said inside the turn's own stream (%s) is not taken for its end: it says %s", async (code, kind) => {
    store.model.queue("run", { pieces: ["One ", "two ", "three."], fail: { code, after: 2, inRun: true } });
    const got = await readAll((await sent()).events);
    expect(textOf(got)).toBe("One two ");
    expect(kindOf(last(got))).toBe(kind);
    expect(count("runStatus")).toBe(0);
  });

  test("a turn that ends with nothing written, and says so, is judged as any other that wrote nothing", async () => {
    store.model.queue("run", { pieces: [], fail: { code: "empty_completion", after: 0, inRun: true } });
    const got = await readAll((await sent()).events);
    store.model.queue("run", { pieces: [] });
    const silent = await readAll((await sent()).events);
    expect(textOf(got)).toBe("");
    expect([last(got)!.type, kindOf(last(got))]).toEqual([last(silent)!.type, kindOf(last(silent))]);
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

  describe("whose own call nobody has answered, and of which the host says it knows nothing", () => {
    /** The turn sent, its call held on its way until `arrives` ms after the host was first asked of it. */
    async function held(arrives: number) {
      store.model.queue("run", { pieces: ["Late, ", "but here."] });
      host.beforeCall = async (call) => {
        calls.push(call);
        if (call === "run") {
          while (count("runStatus") === 0) await new Promise((resolve) => setTimeout(resolve, 50));
          await new Promise((resolve) => setTimeout(resolve, arrives));
        }
      };
      const session = (await openSession("You are Juno.", null))!;
      const stop = new AbortController();
      const state = reader(runTurn({ ...ASKED, session, runId: "run-1", system: "You are Juno.", content: "Hi.", signal: stop.signal, mark: null }));
      await vi.advanceTimersByTimeAsync(FIRST_FRAME_MS + 500);
      expect(count("runStatus")).toBe(1);
      expect(state.ended).toBe(false);
      return { state, stop };
    }

    test("is asked of once more a moment later, and read back if it has come since", async () => {
      const { state } = await held(1_000);
      await vi.advanceTimersByTimeAsync(HELD_RUN_MS + 5 * SECOND);
      expect(state.ended).toBe(true);
      expect(textOf(state.events)).toBe("Late, but here.");
      expect(last(state.events)).toMatchObject({ type: "done" });
      expect([store.model.runs.length, count("run"), count("runStatus")]).toEqual([1, 1, 2]);
    });

    test("is lost when the host says so twice, three seconds apart: nobody is left to wait for long", async () => {
      const { state } = await held(MINUTE);
      await vi.advanceTimersByTimeAsync(3 * SECOND);
      expect(state.events.map(kindOf)).toEqual(["model_connection_lost"]);
      expect(count("runStatus")).toBe(2);
    });

    test.each<[string, () => void, string[]]>([
      ["had given it words", () => store.model.queue("run", { pieces: ["Once ", "more."], every: 5 * MINUTE }), ["meta", "delta", "model_connection_lost"]],
      ["ended it with nothing", () => liveCutAfter(0, "stops"), ["model_connection_lost"]],
    ])("but not when the host %s: it was answered", async (_, answered, said) => {
      answered();
      host.failNext("runStatus", "not_found");
      const { events } = await sent();
      expect((await readAll(events)).map(kindOf)).toEqual(said);
      expect(count("runStatus")).toBe(1);
    });

    test("is asked of no more once it is stopped", async () => {
      const { state, stop } = await held(MINUTE);
      stop.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect([state.ended, state.events]).toEqual([true, []]);
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(count("runStatus")).toBe(1);
    });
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

  test.each([
    "session_token_expired", "rate_limited", "invalid_token", "internal_error", "APP_QUOTA_EXCEEDED",
  ])("a live read broken by an error with a code (%s) once the host has the run is read back, never taken for a refusal", async (code) => {
    liveCutAfter(3, { code });
    store.model.queue("run", { pieces: ["One ", "two ", "three ", "four."] });
    const got = await readAll((await sent()).events);
    expect(textOf(got)).toBe("One two three four.");
    expect(last(got)).toMatchObject({ type: "done", stop: "end_turn" });
    expect(count("runStatus")).toBe(1);
    expect(store.model.runs).toHaveLength(1);
  });

  test("a live read broken by a coded error after frames that never named their stream is read back", async () => {
    withAgent((agent) => ({
      run: (a, options) => {
        const turn = agent.run(a, options);
        return {
          runId: turn.runId, streamId: null,
          async *[Symbol.asyncIterator]() {
            let read = 0;
            for await (const frame of turn) {
              if (read++ === 2) throw Object.assign(new Error("the host's own words"), { code: "rate_limited" });
              const { stream_id, ...unnamed } = frame;
              void stream_id;
              yield unnamed;
            }
          },
        };
      },
    }));
    store.model.queue("run", { pieces: ["One ", "two ", "three ", "four."] });
    const got = await readAll((await sent()).events);
    expect(textOf(got)).toBe("One two three four.");
    expect(last(got)).toMatchObject({ type: "done", stop: "end_turn" });
    expect(count("runStatus")).toBe(1);
    expect(store.model.runs).toHaveLength(1);
  });

  test("a coded error before any frame of a run whose stream the SDK knows is read back", async () => {
    withAgent((agent) => ({
      run: (a, options) => {
        const turn = agent.run(a, options);
        return {
          runId: turn.runId,
          get streamId() {
            return turn.streamId;
          },
          async *[Symbol.asyncIterator]() {
            // The SDK has the stream named, and breaks before it hands on a frame.
            await turn[Symbol.asyncIterator]().next();
            throw Object.assign(new Error("the host's own words"), { code: "rate_limited" });
          },
        };
      },
    }));
    store.model.queue("run", { pieces: ["Paid ", "for."] });
    const got = await readAll((await sent()).events);
    expect(textOf(got)).toBe("Paid for.");
    expect(last(got)).toMatchObject({ type: "done", stop: "end_turn" });
    expect(count("runStatus")).toBe(1);
    expect(store.model.runs).toHaveLength(1);
  });

  test("a live stream that stops without its end is read back from its frames", async () => {
    liveCutAfter(2, "stops");
    store.model.queue("run", { pieces: ["Read ", "on ", "to ", "the end."] });
    const got = await readAll((await sent()).events);
    expect(textOf(got)).toBe("Read on to the end.");
    expect(last(got)).toMatchObject({ type: "done", stop: "end_turn" });
    expect(count("runStatus")).toBe(1);
    expect(store.model.runs).toHaveLength(1);
  });

  test("it asks for the model it is given, and keeps the one the end of the turn says it served", async () => {
    withAgent(() => ({
      run: (a) => {
        void a;
        return {
          runId: "r", streamId: "strm_1",
          async *[Symbol.asyncIterator]() {
            yield { event: "run_meta", stream_id: "strm_1", model: "asked-for" };
            yield { event: "sse", choices: [{ delta: { content: "Hi." } }] };
            yield { event: "sse", choices: [{ delta: { task_complete: { stop_reason: "endTurn", model: "served-late" } } }] };
            yield { event: "end" };
          },
        };
      },
    }));
    const got = await readAll(runTurn({ ...ASKED, session: "aps_1", runId: "r", system: "s", content: "Hi.", signal: new AbortController().signal, mark: null }));
    expect(last(got)).toMatchObject({ type: "done", model: "served-late" });
    useHost(host);
    const session = (await openSession("s", null))!;
    await readAll(runTurn({ ...ASKED, session, runId: "r2", system: "s", content: "Hi.", model: "other-model", signal: new AbortController().signal, mark: null }));
    expect(store.model.runs[0].model).toBe("other-model");
  });

  test("the link coming back sends a live turn to its frames at once", async () => {
    vi.resetModules();
    const target = new EventTarget();
    vi.stubGlobal("addEventListener", target.addEventListener.bind(target));
    (await import("./host")).useHost(host);
    const fresh = await import("./model");
    store.model.queue("run", { pieces: ["a ", "b ", "c."], firstAfter: SECOND, every: MINUTE });
    const session = (await fresh.openSession("s", null))!;
    const state = reader(fresh.runTurn({ ...ASKED, session, runId: "r", system: "s", content: "Hi.", signal: new AbortController().signal, mark: null }));
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    expect(textOf(state.events)).toBe("a ");
    target.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(count("runStatus")).toBe(1);
    for (let i = 0; i < 600 && !state.ended; i++) await vi.advanceTimersByTimeAsync(SECOND);
    expect(textOf(state.events)).toBe("a b c.");
  });

  test("the link coming back while nobody has answered the turn's own call leaves it the time to come", async () => {
    vi.resetModules();
    const target = new EventTarget();
    vi.stubGlobal("addEventListener", target.addEventListener.bind(target));
    (await import("./host")).useHost(host);
    const fresh = await import("./model");
    store.model.queue("run", { pieces: ["Here."] });
    const session = (await fresh.openSession("s", null))!;
    host.beforeCall = async (call) => {
      calls.push(call);
      if (call === "run") await new Promise((resolve) => setTimeout(resolve, 12 * SECOND));
    };
    const state = reader(fresh.runTurn({ ...ASKED, session, runId: "r", system: "s", content: "Hi.", signal: new AbortController().signal, mark: null }));
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    target.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(textOf(state.events)).toBe("Here.");
    expect(last(state.events)).toMatchObject({ type: "done" });
    expect([store.model.runs.length, count("runStatus")]).toEqual([1, 2]);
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
    const got = await readAll(runTurn({ ...ASKED, session: "aps_1", runId: "r", system: "s", content: "Hi.", signal: new AbortController().signal, mark: null }));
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
    const state = reader(runTurn({ ...ASKED, session, runId: "r", system: "s", content: "Hi.", signal: abort.signal, mark: null }));
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    abort.abort();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(state.ended).toBe(true);
    expect(textOf(state.events)).toBe("a ");
  });
});

describe("a turn read back", () => {
  /** A turn sent and left to end at the host, read by nobody. */
  async function ended(pieces: string[], more: Partial<Script> = {}) {
    store.model.queue("run", { pieces, every: 1, ...more });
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

  test("a model the host says reasons is told again to the page that reads its turn back", async () => {
    const { session, streamId } = await ended(["One ", "two."], { reasons: true });
    const got = await readAll(back(session, streamId));
    expect(got.filter((e) => e.type === "meta" && e.thinking)).toHaveLength(1);
    expect(textOf(got)).toBe("One two.");
  });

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
    await vi.advanceTimersByTimeAsync(20 * SECOND - SECOND);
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

  /** The host's answers to one of its calls lost, but those `answers` lets through, by their rank. */
  function loses(call: "runStatus" | "frames" | "history", answers: (n: number) => boolean = () => false) {
    const seen = { asked: 0 };
    host.beforeCall = (made) => {
      calls.push(made);
      if (made === call && !answers(++seen.asked)) host.failNext(call, seen.asked % 2 ? "transport" : "rate_limited");
    };
    return seen;
  }

  test.each(["runStatus", "frames", "history"] as const)("a host that never answers is asked ninety times, and no run is sent: %s", async (call) => {
    const { session, streamId } = await ended(["Some ", "words."]);
    if (call === "history") store.model.framesKeptMs = 0;
    store.model.sessionIdleMs = store.model.sessionsKeptMs = 24 * 60 * MINUTE;
    const seen = loses(call);
    const got = await readAll(back(session, streamId, "Some "), 60 * MINUTE);
    expect(seen.asked).toBe(UNANSWERED_MOST);
    expect(UNANSWERED_MOST).toBe(90);
    // Told that it was never read back, so that it is never asked of the model again either.
    expect(last(got)).toMatchObject({ type: "failed", error: { kind: "model_connection_lost" }, unread: true });
    expect(store.model.runs).toHaveLength(1);
  });

  test("one answer in between starts the count again", async () => {
    const pieces = Array.from({ length: 600 }, (_, i) => `${i} `);
    const { session, streamId } = await ended(pieces);
    store.model.framesKeptMs = store.model.sessionIdleMs = store.model.sessionsKeptMs = 24 * 60 * MINUTE;
    // The first page comes at the ninetieth ask, the second at the ninetieth after it.
    const seen = loses("frames", (n) => n % UNANSWERED_MOST === 0);
    const got = await readAll(back(session, streamId), 90 * MINUTE);
    expect(seen.asked).toBe(2 * UNANSWERED_MOST);
    expect(textOf(got)).toBe(pieces.join(""));
    expect(last(got)).toMatchObject({ type: "done" });
  });

  test("the count goes from the frames to the history: each door that opens starts it again, and none that does not", async () => {
    const { session, streamId } = await ended(["Some ", "words."]);
    store.model.sessionIdleMs = store.model.sessionsKeptMs = 24 * 60 * MINUTE;
    // Sixty of a status, one answer, then frames gone after sixty more: the history is left ninety of its own only if
    // that refusal counts as an answer, as it is one.
    let [asked, history] = [0, 0];
    host.beforeCall = (made) => {
      if (made === "runStatus" && ++asked <= 60) host.failNext("runStatus", "transport");
      if (made === "frames") host.failNext("frames", ++asked <= 121 ? "transport" : "not_found");
      if (made === "history") host.failNext("history", (history++, "transport"));
    };
    const got = await readAll(back(session, streamId), 90 * MINUTE);
    expect(history).toBe(UNANSWERED_MOST);
    expect(last(got)).toMatchObject({ type: "failed", unread: true });
  });

  test("once the frames are gone, the history gives the reply", async () => {
    const { session, streamId } = await ended(["Kept ", "whole."]);
    store.model.framesKeptMs = 0;
    const got = await readAll(back(session, streamId, "Kept "));
    expect(textOf(got)).toBe("whole.");
    expect(last(got)).toEqual({ type: "done", stop: null, usage: { input: null, output: null, reasoning: null, cached: null, credits: null, said: null }, model: null });
    expect(count("history")).toBe(1);
  });

  test("frames gone after a page was read: the history gives only what follows that page", async () => {
    const pieces = Array.from({ length: 1_200 }, (_, i) => `${i} `);
    const { session, streamId } = await ended(pieces);
    // The frames go once their first page is read, as they do while a phone sleeps between two.
    host.afterCall = (call) => {
      if (call === "frames") store.model.framesKeptMs = 0;
    };
    const got = await readAll(back(session, streamId, "0 1 "));
    host.afterCall = null;
    expect(textOf(got, "0 1 ")).toBe(pieces.join(""));
    expect(count("history")).toBe(1);
  });

  test("frames that do not begin with what was shown give their whole text in its place", async () => {
    // What was shown has a Cyrillic "е" where the frames have a Latin "e".
    const shown = "Onе ";
    const { session, streamId } = await ended(["One ", "two ", "three."]);
    const got = await readAll(back(session, streamId, shown));
    expect(got).toContainEqual({ type: "whole", text: "One " });
    expect(textOf(got, shown)).toBe("One two three.");
  });

  test("a history that does not begin with what was shown gives its whole text in its place", async () => {
    const shown = "Kеpt ";
    const { session, streamId } = await ended(["Kept ", "whole."]);
    store.model.framesKeptMs = 0;
    const got = await readAll(back(session, streamId, shown));
    expect(got).toContainEqual({ type: "whole", text: "Kept whole." });
    expect(textOf(got, shown)).toBe("Kept whole.");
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

  test("a run the host never had is the connection lost for the page that sent it, a window closed for one that took it over, and asked of once", async () => {
    const session = (await openSession("s", null))!;
    expect((await readAll(back(session, null))).map(kindOf)).toEqual(["model_connection_lost"]);
    expect((await readAll(back(session, null, "", true))).map(kindOf)).toEqual(["window_closed"]);
    expect(count("runStatus")).toBe(2);
  });

  test("a reply written with no session cannot be read back", async () => {
    expect((await readAll(back(null, null, "some"))).map(kindOf)).toEqual(["window_closed"]);
    expect(calls).toEqual([]);
  });

  test("a turn still in line, its stream not named yet, is waited for and read whole", async () => {
    store.model.queue("run", { pieces: ["Worth ", "the ", "wait."], firstAfter: 30 * SECOND, namedLate: true });
    const session = (await openSession("s", null))!;
    // Sent, and read live by nobody.
    void host.agent.run({ app_session_uuid: session, content: "Hi.", run_id: "r" }, { firstFrameTimeoutMs: MINUTE });
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(await host.agent.runStatus({ app_session_uuid: session, run_id: "r" })).toMatchObject({ status: "queued", stream_id: null });
    calls.length = 0;
    const got = await readAll(back(session, null));
    expect(textOf(got)).toBe("Worth the wait.");
    expect(last(got)).toMatchObject({ type: "done", stop: "end_turn" });
    expect(count("runStatus")).toBeGreaterThan(1);
    expect(store.model.runs).toHaveLength(1);
  });

  test("a history that holds only the person's message is a window closed", async () => {
    const { session, streamId } = await ended([]);
    store.model.framesKeptMs = 0;
    expect((await readAll(back(session, streamId))).map(kindOf)).toEqual(["meta", "window_closed"]);
    expect(count("history")).toBe(1);
  });

  test.each([
    ["session_token_expired", { code: "session_token_expired" }], ["its number", { code: -32018 }],
  ])("a status refused for a session's token that lapsed (%s) is asked again", async (_, error) => {
    const { session, streamId } = await ended(["Asked ", "again."]);
    let refused = false;
    withAgent((agent) => ({
      runStatus: async (a) => {
        if (!refused) {
          refused = true;
          throw Object.assign(new Error("x"), error);
        }
        return agent.runStatus(a);
      },
    }));
    const got = await readAll(back(session, streamId));
    expect(textOf(got)).toBe("Asked again.");
    expect(refused).toBe(true);
    expect(count("runStatus")).toBe(1);
  });

  test("a status that says the turn failed tells its failure once the frames are gone", async () => {
    const { session, streamId } = await ended(["One ", "two."], { fail: { code: "APP_PROVIDER_ERROR", after: 1 } });
    store.model.framesKeptMs = 0;
    expect((await readAll(back(session, streamId))).map(kindOf)).toEqual(["meta", "model_error"]);
    expect(count("history")).toBe(0);
  });

  test("a long turn read back as it is written asks for its frames at most twenty times a minute", async () => {
    const pieces = Array.from({ length: 300 }, (_, i) => `${i} `);
    store.model.queue("run", { pieces, every: SECOND });
    const session = (await openSession("s", null))!;
    void host.agent.run({ app_session_uuid: session, content: "Hi.", run_id: "r" }, { firstFrameTimeoutMs: MINUTE });
    await vi.advanceTimersByTimeAsync(SECOND);
    const asked: number[] = [];
    host.beforeCall = (call) => {
      if (call === "frames") asked.push(Date.now());
    };
    const got = await readAll(back(session, store.model.runs[0].stream_id));
    expect(textOf(got)).toBe(pieces.join(""));
    for (const at of asked) expect(asked.filter((t) => t >= at && t < at + MINUTE).length).toBeLessThanOrEqual(20);
  });

  describe("frames that end otherwise", () => {
    const meta = { seq: 1, payload: { event: "run_meta", model: "m" }, done: false };
    const said = (seq: number, content: string) => ({ seq, payload: { event: "sse", choices: [{ delta: { content } }] }, done: false });
    const completed = (seq: number, stop_reason: string, done = false) =>
      ({ seq, payload: { event: "sse", choices: [{ delta: { task_complete: { stop_reason } } }] }, done });
    /** A host whose turn has ended, its frames these, then nothing more however often asked. */
    function framesAre(page: { frames: { seq: number; payload: Frame; done: boolean }[]; complete?: boolean }) {
      withAgent(() => ({
        runStatus: async () => ({ status: "completed", stream_id: "strm_x" }),
        frames: async ({ after_seq }) => {
          calls.push("frames");
          return after_seq === 0 ? page : { frames: [], complete: false };
        },
      }));
    }

    test("a frame marked the last ends the turn, whatever it carries", async () => {
      framesAre({ frames: [meta, said(2, "Hi."), completed(3, "endTurn", true)], complete: false });
      const got = await readAll(back("aps_1", "strm_x"));
      expect(last(got)).toMatchObject({ type: "done", stop: "end_turn" });
      expect(count("frames")).toBe(1);
    });

    test("a page that says it is the last ends the turn, even with no end in it", async () => {
      framesAre({ frames: [meta, said(2, "Hi.")], complete: true });
      const got = await readAll(back("aps_1", "strm_x"));
      expect(textOf(got)).toBe("Hi.");
      expect(last(got)).toMatchObject({ type: "done" });
      expect(count("frames")).toBe(1);
    });

    test("frames shorter than what was shown end with what was shown: words were written", async () => {
      framesAre({ frames: [meta, completed(2, "maxTokens"), { seq: 3, payload: { event: "end" }, done: true }], complete: true });
      const got = await readAll(back("aps_1", "strm_x", "Half"));
      expect(last(got)).toMatchObject({ type: "done", stop: "length" });
    });
  });

  describe("the reply as the history keeps it", () => {
    /** A host whose turn's frames are gone, its history these messages, the newest last. */
    function historyIs(messages: HistoryMessage[]) {
      withAgent(() => ({
        runStatus: async () => ({ status: "completed", stream_id: null }),
        history: async ({ limit }) => ({ messages: messages.slice(-limit) }),
      }));
    }
    const asked = { role: "user", content: "Again." };

    test("is its last message of the model's", async () => {
      historyIs([{ role: "user", content: "Hi." }, { role: "assistant", content: "Old reply." }, asked, { role: "assistant", content: "New reply." }]);
      expect(textOf(await readAll(back("aps_1", null)))).toBe("New reply.");
    });

    test("is found under either name the host gives the model's messages", async () => {
      historyIs([{ role: "assistant", content: "Old reply." }, asked, { type: "ai", content: "New reply." }]);
      expect(textOf(await readAll(back("aps_1", null)))).toBe("New reply.");
    });

    test("is the text of its blocks, made whole", async () => {
      historyIs([asked, { role: "assistant", content: [{ type: "text", text: "New " }, { type: "image" }, { type: "text", text: "reply \ud83d" }] }]);
      expect(textOf(await readAll(back("aps_1", null)))).toBe("New reply �");
    });

    test("is found past what the host adds after it", async () => {
      const added = Array.from({ length: 5 }, () => ({ role: "system", content: "noted" }));
      historyIs([asked, { role: "assistant", content: "New reply." }, ...added]);
      expect(textOf(await readAll(back("aps_1", null)))).toBe("New reply.");
    });

    test.each([
      ["empty", ""], ["only blocks with no text", [{ type: "image" }]], ["shorter than what was shown", "One"],
    ])("that is %s keeps what was shown", async (_, content) => {
      historyIs([asked, { role: "assistant", content }]);
      const shown = "One two ";
      const got = await readAll(back("aps_1", null, shown));
      expect(got.filter((e) => e.type === "delta" || e.type === "whole")).toEqual([]);
      expect(textOf(got, shown)).toBe(shown);
      expect(last(got)).toMatchObject({ type: "done" });
    });
  });
});

describe("where the host gives no session", () => {
  test("a refused session is the one reason a turn goes by a stream, which writes it all the same", async () => {
    host.failNext("session", "permission_denied");
    const session = await openSession("You are Juno.", null);
    expect(session).toBeNull();
    store.model.queue("stream", { pieces: ["By ", "stream."], model: "served" });
    const got = await readAll(runTurn({ ...ASKED, session, runId: "r", system: "You are Juno.", content: "Hi.", maxTokens: 500, signal: new AbortController().signal, mark: "t/c1" }));
    expect(textOf(got)).toBe("By stream.");
    expect(last(got)).toMatchObject({ type: "done", stop: "end_turn", model: "served" });
    expect(store.model.runs).toHaveLength(0);
    expect(store.model.streams[0]).toMatchObject({ mark: "t/c1" });
    expect(store.model.streams[0].request).toMatchObject({
      systemPrompt: "You are Juno.", messages: [{ role: "user", content: "Hi." }], maxTokens: 500,
      modelPreferences: { hints: [{ name: DEFAULT_MODEL }] }, thinking: THINKING_OFF,
    });
  });

  test.each([
    ["refused at its start", -1, true], ["refused in its stream", 0, undefined],
  ])("a stream %s says which", async (_, after, atStart) => {
    store.model.queue("stream", { pieces: [], fail: { code: "APP_INVALID_REQUEST", after } });
    const got = await readAll(runTurn({ ...ASKED, session: null, runId: "r", system: "s", content: "Hi.", signal: new AbortController().signal, mark: null }));
    expect(last(got)).toEqual({ type: "failed", error: expect.objectContaining({ kind: "model_error" }), ...(atStart ? { atStart } : {}) });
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
    store.model.queue("complete", { pieces: ["ok \ude00 ", "fine"], stop: "maxTokens", usage: { prompt: 5, completion: 37, reasoning: 30 }, model: "m" });
    const answer = complete({ ...ASKED, system: "s", messages: [{ role: "user", content: "Hi." }], mark: "f/c1" });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(await answer).toEqual({ text: "ok � fine", stop: "length", usage: { input: 5, output: 37, reasoning: 30, cached: null, credits: null, said: expect.anything() }, model: "m" });
    expect(store.model.completions[0]).toMatchObject({ mark: "f/c1" });
    expect(store.model.completions[0].request).toMatchObject({ modelPreferences: { hints: [{ name: DEFAULT_MODEL }] }, thinking: THINKING_OFF });
  });

  test("a completion asked to write more than a plain call may is held to COMPLETE_MAX; one asked less is sent as it is", async () => {
    store.model.queue("complete", { pieces: ["ok"] }, { pieces: ["ok"] });
    const big = complete({ ...ASKED, system: "s", messages: [{ role: "user", content: "Hi." }], maxTokens: 20_000, mark: null });
    await vi.advanceTimersByTimeAsync(MINUTE);
    await big;
    const small = complete({ ...ASKED, system: "s", messages: [{ role: "user", content: "Hi." }], maxTokens: 700, mark: null });
    await vi.advanceTimersByTimeAsync(MINUTE);
    await small;
    expect(store.model.completions.map((c) => c.request.maxTokens)).toEqual([COMPLETE_MAX, 700]);
  });

  test("a completion refused is told by its kind; one lost on the way is the connection lost", async () => {
    store.model.queue("complete", { pieces: [], fail: { code: "APP_QUOTA_EXCEEDED", after: -1 } });
    const refused = complete({ ...ASKED, system: "s", messages: [{ role: "user", content: "Hi." }], mark: null });
    await expect(refused).rejects.toMatchObject({ kind: "model_no_credit" });
    host.failNext("complete", "transport");
    await expect(complete({ ...ASKED, system: "s", messages: [{ role: "user", content: "Hi." }], mark: null })).rejects.toMatchObject({ kind: "model_connection_lost" });
  });

  test("a stream's pieces come whole, then its end", async () => {
    store.model.queue("stream", { pieces: ["\ud83d", "\ude00 yes"], usage: { prompt: 1, completion: 2 } });
    const got = await readAll(stream({ ...ASKED, system: "s", messages: [{ role: "user", content: "Hi." }], mark: null }, new AbortController().signal));
    expect(textOf(got)).toBe("\u{1F600} yes");
    for (const e of got) if (e.type === "delta") expect(wellFormed(e.text)).toBe(e.text);
    expect(last(got)).toEqual({ type: "done", stop: "end_turn", usage: { input: 1, output: 2, reasoning: 0, cached: null, credits: null, said: expect.anything() }, model: DEFAULT_MODEL });
  });

  test.each([[1, 0], [15, 0], [16, 16]])("%i tokens counted for its thinking are %i of it: the host counts some of a model that was kept from it", async (said, thought) => {
    store.model.queue("stream", { pieces: ["Yes."], usage: { prompt: 1, completion: 20, reasoning: said } });
    const got = await readAll(stream({ ...ASKED, system: "s", messages: [{ role: "user", content: "Hi." }], mark: null }, new AbortController().signal));
    expect(last(got)).toMatchObject({ usage: { reasoning: thought, said: { reasoningTokens: said } } });
    store.model.queue("complete", { pieces: ["Yes."], usage: { prompt: 1, completion: 20, reasoning: said } });
    const answer = complete({ ...ASKED, system: "s", messages: [{ role: "user", content: "Hi." }], mark: null });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect((await answer).usage.reasoning).toBe(thought);
  });

  test("a call asks for the model it is given", async () => {
    store.model.queue("complete", { pieces: ["ok"] });
    const answer = complete({ ...ASKED, system: "s", messages: [{ role: "user", content: "Hi." }], model: "other-model", mark: null });
    await vi.advanceTimersByTimeAsync(MINUTE);
    await answer;
    expect(store.model.completions[0].request.modelPreferences).toEqual({ hints: [{ name: "other-model" }] });
  });

  test("a stream that reasoned and wrote nothing only thought", async () => {
    store.model.queue("stream", { pieces: [], usage: { prompt: 1, completion: 0, reasoning: 40 } });
    const got = await readAll(stream({ ...ASKED, system: "s", messages: [{ role: "user", content: "Hi." }], mark: null }, new AbortController().signal));
    expect(got.map(kindOf)).toEqual(["model_only_thought"]);
  });

  test("a stream of blanks wrote, whatever it reasoned: how it stopped is told, for whoever judges what it wrote", async () => {
    store.model.queue("stream", { pieces: [" ", "\n"], stop: "maxTokens", usage: { prompt: 1, completion: 50, reasoning: 40 } });
    const got = await readAll(stream({ ...ASKED, system: "s", messages: [{ role: "user", content: "Hi." }], mark: null }, new AbortController().signal));
    expect(last(got)).toMatchObject({ type: "done", stop: "length", usage: { reasoning: 40 } });
  });

  test("a stream that ends without its end is the connection lost, its words kept", async () => {
    const custom = Object.create(host) as FakeHost;
    Object.defineProperty(custom, "llm", {
      value: {
        ...host.llm,
        async *stream() {
          yield { event: "model_token", text: "Cut " };
        },
      },
    });
    useHost(custom);
    const got = await readAll(stream({ ...ASKED, system: "s", messages: [{ role: "user", content: "Hi." }], mark: null }, new AbortController().signal));
    expect(textOf(got)).toBe("Cut ");
    expect(kindOf(last(got))).toBe("model_connection_lost");
  });

  test.each(["ends", "throws"])("a stream its reader stops is no failure, whether it then %s", async (how) => {
    const abort = new AbortController();
    const custom = Object.create(host) as FakeHost;
    Object.defineProperty(custom, "llm", {
      value: {
        ...host.llm,
        async *stream(_: unknown, signal: AbortSignal) {
          yield { event: "model_token", text: "Stopped " };
          await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
          if (how === "throws") throw new DOMException("Aborted", "AbortError");
        },
      },
    });
    useHost(custom);
    const state = reader(stream({ ...ASKED, system: "s", messages: [{ role: "user", content: "Hi." }], mark: null }, abort.signal));
    await vi.advanceTimersByTimeAsync(SECOND);
    abort.abort();
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(state.ended).toBe(true);
    expect(state.events.map(kindOf)).toEqual(["delta"]);
  });

  test("a stream stopped ends there and then though the host never heeds it, and one stopped before it began asks for nothing", async () => {
    let asked = 0;
    let heard: AbortSignal | null = null;
    const custom = Object.create(host) as FakeHost;
    Object.defineProperty(custom, "llm", {
      value: {
        ...host.llm,
        stream(_: unknown, signal: AbortSignal) {
          asked++;
          heard = signal;
          return { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) };
        },
      },
    });
    useHost(custom);
    const abort = new AbortController();
    const call = { ...ASKED, system: "s", messages: [{ role: "user" as const, content: "Hi." }], mark: null, reasons: true };
    const state = reader(stream(call, abort.signal));
    await vi.advanceTimersByTimeAsync(30 * SECOND);
    abort.abort();
    await vi.advanceTimersByTimeAsync(1);
    expect(state).toMatchObject({ ended: true, events: [] });
    expect(heard!.aborted).toBe(true);
    expect(await readAll(stream(call, abort.signal))).toEqual([]);
    expect(asked).toBe(1);
  });

  test.each(["goes quiet", "sends an error", "is left by its reader"])("a stream that %s is closed at the host, its signal never aborted", async (how) => {
    let closed = false;
    const custom = Object.create(host) as FakeHost;
    Object.defineProperty(custom, "llm", {
      value: {
        ...host.llm,
        async *stream(_: unknown, signal: AbortSignal) {
          try {
            yield { event: "model_token", text: "Some " };
            if (how === "sends an error") yield { event: "error", code: "rate_limited" };
            // Says nothing more, as a stream a phone's sleep cut off: only an abort ends this wait.
            await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
          } finally {
            closed = true;
          }
        },
      },
    });
    useHost(custom);
    const reading = stream({ ...ASKED, system: "s", messages: [{ role: "user", content: "Hi." }], mark: null }, new AbortController().signal);
    if (how === "is left by its reader") {
      expect((await reading.next()).value).toMatchObject({ type: "delta" });
      await reading.return(undefined);
    } else {
      const state = reader(reading);
      await vi.advanceTimersByTimeAsync(QUIET_MS + SECOND);
      expect(state.ended).toBe(true);
      expect(kindOf(last(state.events))).toBe(how === "goes quiet" ? "model_connection_lost" : "model_rate_limited");
    }
    await vi.advanceTimersByTimeAsync(SECOND);
    expect(closed).toBe(true);
  });

  test("a stream's failure keeps what came and says its kind; a stream cut off is the connection lost", async () => {
    store.model.queue("stream", { pieces: ["a", "b", "c"], fail: { code: "rate_limited", after: 2 } });
    const got = await readAll(stream({ ...ASKED, system: "s", messages: [{ role: "user", content: "Hi." }], mark: null }, new AbortController().signal));
    expect(textOf(got)).toBe("ab");
    expect(kindOf(last(got))).toBe("model_rate_limited");
    host.failNext("stream", "transport");
    const lost = await readAll(stream({ ...ASKED, system: "s", messages: [{ role: "user", content: "Hi." }], mark: null }, new AbortController().signal));
    expect(lost.map(kindOf)).toEqual(["model_connection_lost"]);
  });

  test("a stream cut at its ceiling after some words keeps them, and says it was cut", async () => {
    store.model.queue("stream", { pieces: ["Half ", "a reply"], stop: "maxTokens" });
    const got = await readAll(stream({ ...ASKED, system: "s", messages: [{ role: "user", content: "Hi." }], mark: null }, new AbortController().signal));
    expect(textOf(got)).toBe("Half a reply");
    expect(last(got)).toMatchObject({ type: "done", stop: "length" });
  });

  test("the Energy the host said comes with the answer, of a complete and of a stream, and is none when it said none", async () => {
    const call = { ...ASKED, system: "s", messages: [{ role: "user" as const, content: "Hi." }], mark: null };
    const big = "x".repeat(50_000);
    for (const [script, credits] of [
      [{ pieces: ["Hi."], credits: 0.31 }, 0.31], [{ pieces: ["Hi."], credits: 0 }, 0], [{ pieces: ["Hi."] }, null],
      [{ pieces: ["Hi."], credits: -1 }, null], [{ pieces: ["Hi."], credits: "0.3" as never }, null],
      // A long one, whose end leaves its text out and says so in the same place.
      [{ pieces: [big], credits: 12.5 }, 12.5],
      // An end with no words carries it too: it was paid for.
      [{ pieces: [], stop: "maxTokens", credits: 2 }, 2],
    ] as [Script, number | null][]) {
      store.model.queue("complete", script);
      const whole = complete(call);
      await vi.advanceTimersByTimeAsync(SECOND);
      expect((await whole).usage.credits, JSON.stringify(script).slice(0, 60)).toBe(credits);
      store.model.queue("stream", script);
      const end = last(await readAll(stream(call, new AbortController().signal)));
      expect((end as { usage?: { credits: unknown } }).usage?.credits, JSON.stringify(script).slice(0, 60)).toBe(credits);
    }
  });

  test("what the host said of a plain call's count comes as it came, with what it took", async () => {
    const call = { ...ASKED, system: "s", messages: [{ role: "user" as const, content: "Hi." }], mark: null };
    const script: Script = { pieces: ["Hi."], usage: { prompt: 5, completion: 1, reasoning: 2 }, credits: 0.31 };
    const said = { inputTokens: 5, outputTokens: 1, reasoningTokens: 2, _meta: { quotaConsumed: 0.31 } };
    store.model.queue("complete", script);
    const whole = complete(call);
    await vi.advanceTimersByTimeAsync(SECOND);
    expect((await whole).usage.said).toEqual(said);
    store.model.queue("stream", script);
    expect((last(await readAll(stream(call, new AbortController().signal))) as { usage: { said: unknown } }).usage.said).toEqual(said);
  });

  test("a stream that ran out of room before a word only thought", async () => {
    store.model.queue("stream", { pieces: [], stop: "maxTokens" });
    const got = await readAll(stream({ ...ASKED, system: "s", messages: [{ role: "user", content: "Hi." }], mark: null }, new AbortController().signal));
    expect(got.map(kindOf)).toEqual(["model_only_thought"]);
  });
});

describe("what a session's turn took", () => {
  const usage = { prompt: 230, completion: 30 };
  const endOf = async (script: Script) => {
    store.model.queue("run", { usage, ...script });
    return last(await readAll((await sent()).events)) as Extract<ModelEvent, { type: "done" | "failed" }>;
  };

  test.each<[string, Script["credits"], number | null]>([
    ["both places that say it, alike", 0.0188, 0.0188],
    ["nothing, said to be so", 0, 0],
    ["the frame of its model's call alone", { context: 0.0188 }, 0.0188],
    ["its end alone", { end: 0.0188 }, 0.0188],
    // Each is a total of the turn, which only grows.
    ["its end, of more than the frame knew", { context: 0.0188, end: 0.0212 }, 0.0212],
    ["the frame, where the end was not filled in", { context: 0.0188, end: 0 }, 0.0188],
    ["neither, as an older platform", undefined, null],
    ["what is no amount", { context: -1, end: "0.3" as never }, null],
  ])("is read from %s", async (_, credits, took) => {
    expect(await endOf({ pieces: ["Hi."], credits })).toMatchObject({ type: "done", usage: { input: 230, output: 30, credits: took } });
  });

  test("comes with what the host said of its count, as it came, and with what it thought", async () => {
    const { usage: got } = await endOf({ pieces: ["Hi."], usage: { ...usage, reasoning: 20 }, credits: 0.0188 });
    expect(got).toMatchObject({ reasoning: 20, said: { total_prompt_tokens: 230, total_quota_consumed: 0.0188, total_reasoning_tokens: 20 } });
    // Too little of it to be a thought.
    expect((await endOf({ pieces: ["Hi."], usage: { ...usage, reasoning: 1 }, credits: 0.0188 })).usage).toMatchObject({ reasoning: 0, said: { total_reasoning_tokens: 1 } });
    // An older platform's says less, and nothing of it is taken for Energy.
    const said = { total_prompt_tokens: 230, total_completion_tokens: 30, total_estimated_cost: 0.0123 };
    expect((await endOf({ pieces: ["Hi."] })).usage).toEqual({ input: 230, output: 30, reasoning: null, cached: null, credits: null, said });
  });

  test("is known of one that wrote nothing, which has no end of its own to say it", async () => {
    const wordless: Script = { pieces: [], fail: { code: "empty_completion", after: 0, inRun: true }, credits: 0.0188 };
    const counted = { input: 230, output: 30, credits: 0.0188, said: { usage: expect.anything(), totals: expect.anything() } };
    expect(await endOf(wordless)).toMatchObject({ type: "done", usage: counted });
    // The whole room went into thinking, as the host's count says.
    expect(await endOf({ ...wordless, usage: { prompt: 230, completion: 200, reasoning: 200 } }))
      .toMatchObject({ type: "failed", error: { kind: "model_only_thought" }, usage: { ...counted, output: 200, reasoning: 200 } });
  });

  test.each([["in its own stream", { inRun: true as const }], ["by a frame of its own", {}]])("is known of one that failed %s after some words", async (_, how) => {
    const end = await endOf({ pieces: ["One ", "two "], fail: { code: "provider_error", after: 1, ...how }, credits: 0.0188 });
    expect(end).toMatchObject({ type: "failed", error: { kind: "model_error" }, usage: { input: 230, output: 30, credits: 0.0188 } });
  });

  test("is known of one read back by another page", async () => {
    store.model.queue("run", { pieces: ["Hi."], usage, credits: 0.0188 });
    const { session, events } = await sent();
    await readAll(events);
    const got = await readAll(replay({ session, runId: "run-1", streamId: null, after: "", signal: new AbortController().signal, resumed: true }));
    expect(last(got)).toMatchObject({ type: "done", usage: { input: 230, output: 30, credits: 0.0188 } });
  });
});

describe("a turn left before its end, asked what it took", () => {
  const usage = { prompt: 230, completion: 30 };
  const words = Array.from({ length: 40 }, (_, i) => `w${i} `);
  /** A turn whose reading is left after a while, its run cancelled, and what the host then says it took: how it
   *  said it, and in how many calls. */
  async function left(script: Partial<Script>, { named = true, gone = false } = {}) {
    store.model.queue("run", { pieces: words, every: 300, usage, ...script });
    const session = (await openSession("You are Juno.", null))!;
    const reading = new AbortController();
    const state = reader(runTurn({ ...ASKED, session, runId: "run-1", system: "s", content: "Hi.", signal: reading.signal, mark: null }));
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    reading.abort();
    void cancelRun(session, "run-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(state.ended).toBe(true);
    calls = [];
    let took: unknown = "nothing yet";
    void tookBy(session, "run-1", named ? store.model.runs[0].stream_id : null, () => gone).then((said) => (took = said));
    await vi.advanceTimersByTimeAsync(30 * SECOND);
    return took;
  }

  test("is told once the host has let its model go, from the frames it keeps", async () => {
    expect(await left({ credits: 0.0188, afterCancel: 2 })).toMatchObject({ input: 230, output: 30, credits: 0.0188 });
    expect(calls).toEqual(["frames", "frames"]);
  });

  test("one whose model writes on for ten seconds is looked at less and less often", async () => {
    expect(await left({ credits: 0.0188, afterCancel: 33 })).toMatchObject({ credits: 0.0188 });
    // At once, then after 1, 3, 6, 9 and 12 seconds.
    expect(calls).toHaveLength(6);
  });

  test("one whose stream was never named is asked for it first", async () => {
    expect(await left({ credits: 0.0188, afterCancel: 0 }, { named: false })).toMatchObject({ credits: 0.0188 });
    expect(calls.slice(0, 2)).toEqual(["runStatus", "frames"]);
  });

  test("one of an older platform says nothing when it was cancelled, and is asked no more", async () => {
    expect(await left({ afterCancel: 0 })).toBeNull();
    expect(calls).toEqual(["frames"]);
  });

  test("nothing is waited for once nobody asks, nor of a run whose frames are gone", async () => {
    expect(await left({ credits: 0.0188, afterCancel: 30 }, { gone: true })).toBeNull();
    expect(calls).toEqual(["frames"]);
    store.model.framesKeptMs = -1;
    store.model.runs = [];
    expect(await left({ credits: 0.0188, afterCancel: 0 })).toBeNull();
    expect(calls).toEqual(["frames"]);
  });

  test("a call that only says to slow down, or whose answer was lost, is made again", async () => {
    host.failNext("frames", "transport");
    expect(await left({ credits: 0.0188, afterCancel: 0 })).toMatchObject({ credits: 0.0188 });
    expect(calls).toEqual(["frames", "frames"]);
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
