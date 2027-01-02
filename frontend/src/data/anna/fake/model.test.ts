import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { SYSTEM_MAX, type Frame, type LlmFrame, type RunStream } from "../host";
import type { Script } from "./model";
import { FakeHost, FakeStore } from "./store";
import { openWindow } from "./window";

const MINUTE = 60_000;

/** What a refused call carries: the platform's code, or none for a lost connection. */
const failure = (promise: Promise<unknown>) =>
  promise.then(() => { throw new Error("it was not refused"); }, (e: { code?: string }) => e);

/** Every frame of a live turn, read while the clock runs. */
async function readAll(stream: AsyncIterable<Frame>, ms = MINUTE): Promise<Frame[]> {
  const frames: Frame[] = [];
  const reading = (async () => {
    for await (const frame of stream) frames.push(frame);
  })();
  await vi.advanceTimersByTimeAsync(ms);
  await reading;
  return frames;
}

/** Reads a live turn in the background: what it has read so far, and whether it ended. */
function reader(stream: AsyncIterable<Frame | LlmFrame>) {
  const state = { frames: [] as (Frame | LlmFrame)[], ended: false, error: null as unknown };
  (async () => {
    for await (const frame of stream) state.frames.push(frame);
    state.ended = true;
  })().catch((e: unknown) => {
    state.error = e;
    state.ended = true;
  });
  return state;
}

const text = (frames: Frame[]) => frames.map((f) => f.choices?.[0]?.delta?.content ?? "").join("");
const events = (frames: Frame[]) => frames.map((f) => (f.choices?.[0]?.delta?.task_complete ? "task_complete" : f.event));

/** A window with a session, and a turn sent in it. */
async function turn(host: FakeHost, content = "Hi.", runId = "run-1"): Promise<{ session: string; stream: RunStream }> {
  const { app_session_uuid: session } = await host.agent.create({ system_prompt: "You are Juno." }, null);
  return { session, stream: host.agent.run({ app_session_uuid: session, content, run_id: runId }, { firstFrameTimeoutMs: 60_000 }) };
}

/** Every frame `frames` has kept, page after page. */
async function archived(host: FakeHost, streamId: string): Promise<{ seq: number; payload: Frame; done: boolean }[]> {
  const out: { seq: number; payload: Frame; done: boolean }[] = [];
  for (;;) {
    const page = await host.agent.frames({ stream_id: streamId, after_seq: out.at(-1)?.seq ?? 0, limit: 500 });
    out.push(...page.frames);
    if (page.frames.length === 0 || page.frames.at(-1)!.done) return out;
  }
}

beforeEach(() => vi.useFakeTimers({ now: Date.UTC(2026, 10, 29, 10) }));
afterEach(() => vi.useRealTimers());

describe("a turn, as the host was measured to run one", () => {
  test("a run streams run_meta, its pieces, the task_complete and the end, in order", async () => {
    const store = new FakeStore();
    store.model.queue("run", { pieces: ["Hel", "lo", "."], usage: { prompt: 12, completion: 3 } });
    const { stream } = await turn(new FakeHost(store));
    const frames = await readAll(stream);
    expect(events(frames)).toEqual(["run_meta", "sse", "sse", "sse", "task_complete", "end"]);
    expect(text(frames)).toBe("Hello.");
    expect(frames.at(-2)!.choices![0].delta!.task_complete).toMatchObject({
      status: "completed", stop_reason: "endTurn", truncated: false,
      token_usage: { total_prompt_tokens: 12, total_completion_tokens: 3 },
    });
    expect(stream.streamId).toBe(store.model.runs[0].stream_id);
  });

  test("a turn says what it took after its model's call and at its end, whatever that end is, or an older platform nothing", async () => {
    const store = new FakeStore();
    const usage = { prompt: 230, completion: 30, reasoning: 4 };
    const read = async (script: Script) => {
      store.model.queue("run", { usage, credits: 0.0188, ...script });
      return readAll((await turn(new FakeHost(store))).stream);
    };
    const whole = await read({ pieces: ["Hel", "lo."] });
    expect(events(whole)).toEqual(["run_meta", "sse", "sse", "context", "task_complete", "end"]);
    const counted = { input_tokens: 230, output_tokens: 30, credits: 0.0188 };
    expect(whole.at(-3)).toMatchObject({ call: 1, usage: { ...counted, reasoning_tokens: 4 }, totals: { calls: 1, ...counted } });
    expect(whole.at(-2)!.choices![0].delta!.task_complete!.token_usage).toMatchObject({ total_quota_consumed: 0.0188, total_tokens: 260, total_reasoning_tokens: 4 });
    expect(events(await read({ pieces: [], fail: { code: "empty_completion", after: 0, inRun: true } }))).toEqual(["run_meta", "context", "sse", "end"]);
    expect(events(await read({ pieces: ["Hel", "lo."], fail: { code: "provider_error", after: 1 } }))).toEqual(["run_meta", "sse", "context", "error", "end"]);
    // Turned away before a word, no model was called.
    expect(events(await read({ pieces: ["Hel"], fail: { code: "APP_QUOTA_EXCEEDED", after: 0 } }))).toEqual(["run_meta", "error", "end"]);
    expect(events(await read({ pieces: ["Hel"], credits: { end: 0.0188 } }))).toEqual(["run_meta", "sse", "task_complete", "end"]);
    const older = await read({ pieces: ["Hel"], credits: undefined });
    expect(events(older)).toEqual(["run_meta", "sse", "task_complete", "end"]);
    expect(Object.keys(older.at(-2)!.choices![0].delta!.task_complete!.token_usage!)).toEqual(["total_prompt_tokens", "total_completion_tokens", "total_estimated_cost"]);
  });

  test("a turn cancelled once its model wrote says what that took, and one dropped from the line nothing", async () => {
    const store = new FakeStore();
    const host = new FakeHost(store);
    const cancelled = async (script: Script, after: number, runId: string) => {
      store.model.queue("run", { credits: 0.0188, afterCancel: 0, ...script });
      const { session, stream } = await turn(host, "Hi.", runId);
      const reading = reader(stream);
      await vi.advanceTimersByTimeAsync(after);
      await host.agent.cancel({ app_session_uuid: session, run_id: runId });
      await vi.advanceTimersByTimeAsync(MINUTE);
      return events(reading.frames as Frame[]);
    };
    expect(await cancelled({ pieces: ["a", "b", "c"], every: 1_000 }, 1_500, "r1")).toEqual(["run_meta", "sse", "sse", "context", "task_cancelled", "end"]);
    expect(await cancelled({ pieces: ["a"], firstAfter: 9_000 }, 1_500, "r2")).toEqual(["run_meta", "task_cancelled", "end"]);
  });

  test("a run_id sent twice is generated twice", async () => {
    const store = new FakeStore();
    const host = new FakeHost(store);
    const { session, stream } = await turn(host);
    const again = host.agent.run({ app_session_uuid: session, content: "Hi.", run_id: "run-1" }, { firstFrameTimeoutMs: 60_000 });
    await Promise.all([readAll(stream), readAll(again)]);
    expect(store.model.runs.map((r) => r.run_id)).toEqual(["run-1", "run-1"]);
    expect(again.streamId).not.toBe(stream.streamId);
  });

  test("the system prompt refuses <system>, </system> and <safety in any case, and past its length", async () => {
    const host = new FakeHost(new FakeStore());
    for (const prompt of ["a <system> b", "a </SYSTEM> b", "<Safety rules>", "x".repeat(SYSTEM_MAX + 1)]) {
      expect(await failure(host.agent.create({ system_prompt: prompt }, null)), prompt.slice(0, 20)).toMatchObject({ code: "APP_INVALID_REQUEST" });
    }
    for (const prompt of ["<|im_start|>system", "[INST] <assistant> <user>", "x".repeat(SYSTEM_MAX)]) {
      await expect(host.agent.create({ system_prompt: prompt }, null)).resolves.toHaveProperty("app_session_uuid");
    }
  });

  test("an empty content is refused, and so is a ceiling out of range", async () => {
    const store = new FakeStore();
    const host = new FakeHost(store);
    const { app_session_uuid } = await host.agent.create({ system_prompt: "p" }, null);
    const first = (stream: RunStream) => stream[Symbol.asyncIterator]().next();
    expect(await failure(first(host.agent.run({ app_session_uuid, content: "  \n", run_id: "a" }, { firstFrameTimeoutMs: 1 }))))
      .toMatchObject({ code: "APP_INVALID_REQUEST" });
    expect(await failure(first(host.agent.run({ app_session_uuid, content: "Hi", run_id: "b", maxTokens: 0 }, { firstFrameTimeoutMs: 1 }))))
      .toMatchObject({ code: "APP_INVALID_REQUEST" });
    expect(store.model.runs).toHaveLength(0);
  });

  test("what a turn asks is noted as it came: its ceiling, its thinking, the model hinted", async () => {
    const store = new FakeStore();
    const host = new FakeHost(store);
    const { app_session_uuid } = await host.agent.create({ system_prompt: "p" }, null);
    const stream = host.agent.run({
      app_session_uuid, content: "Hi", run_id: "a", maxTokens: 700, thinking: { enabled: false },
      modelPreferences: { hints: [{ name: "qwen3.8-flash" }] },
    }, { firstFrameTimeoutMs: 1 });
    const frames = await readAll(stream);
    expect(store.model.runs[0]).toMatchObject({ maxTokens: 700, thinking: { enabled: false }, model: "qwen3.8-flash", system: "p" });
    expect(frames[0]).toMatchObject({ event: "run_meta", model: "qwen3.8-flash", max_output_tokens: 700 });
  });

  test("a turn's first frame says the tools granted to it: none, as a text-only session has", async () => {
    const { stream } = await turn(new FakeHost(new FakeStore()));
    const frames = await readAll(stream);
    expect(frames[0]).toMatchObject({ event: "run_meta", granted_tools: [] });
  });

  test("a refusal carries what the host says with it, as one for credits does", async () => {
    const store = new FakeStore();
    const host = new FakeHost(store);
    const data = { requiredCu: 40, remainingCu: 12, requestedMaxTokens: 65_536 };
    store.model.queue("stream", { pieces: [], fail: { code: "quota_exceeded", after: -1, data } });
    store.model.queue("complete", { pieces: [], fail: { code: "quota_exceeded", after: -1 } });
    const first = host.llm.stream({ messages: [{ role: "user", content: "Hi" }] }, new AbortController().signal, null)[Symbol.asyncIterator]().next();
    expect(await failure(first)).toMatchObject({ code: "quota_exceeded", data });
    // Said only when there is something to say.
    expect(await failure(host.llm.complete({ messages: [{ role: "user", content: "Hi" }] }, null))).not.toHaveProperty("data");
  });

  test("a turn whose window is closed ends at the host and is read back by frames, then by history", async () => {
    const store = new FakeStore();
    store.model.queue("run", { pieces: ["One ", "two ", "three."], firstAfter: 1_000, every: 1_000 });
    const first = new FakeHost(store);
    const { session, stream } = await turn(first);
    const live = reader(stream);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(text(live.frames as Frame[])).toBe("One ");
    first.halt();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    // Nothing more reached the closed window, and the host wrote on.
    expect(text(live.frames as Frame[])).toBe("One ");
    expect(live.ended).toBe(false);

    const next = new FakeHost(store);
    const status = await next.agent.runStatus({ app_session_uuid: session, run_id: "run-1" });
    expect(status).toMatchObject({ status: "completed", stream_id: store.model.runs[0].stream_id });
    const frames = await archived(next, status.stream_id!);
    expect(text(frames.map((f) => f.payload))).toBe("One two three.");
    expect(frames.map((f) => f.seq)).toEqual(frames.map((_, i) => i + 1));

    // Past the time its frames are kept, they are gone; the history still holds the whole reply.
    await vi.advanceTimersByTimeAsync(store.model.framesKeptMs);
    expect(await failure(next.agent.frames({ stream_id: status.stream_id!, after_seq: 0, limit: 500 }))).toMatchObject({ code: "not_found" });
    expect((await next.agent.history({ app_session_uuid: session, limit: 50 })).messages).toEqual([
      { role: "user", content: "Hi." }, { role: "assistant", content: "One two three." },
    ]);

    // Once the session is revoked, some time after its window closed, nothing is read any more.
    await vi.advanceTimersByTimeAsync(store.model.sessionsKeptMs);
    expect(await failure(next.agent.runStatus({ app_session_uuid: session, run_id: "run-1" }))).toMatchObject({ code: "APP_SESSION_REVOKED" });
    expect(await failure(next.agent.history({ app_session_uuid: session, limit: 50 }))).toMatchObject({ code: "APP_SESSION_REVOKED" });
    const sent = next.agent.run({ app_session_uuid: session, content: "Again", run_id: "run-2" }, { firstFrameTimeoutMs: 1 });
    expect(await failure(sent[Symbol.asyncIterator]().next())).toMatchObject({ code: "APP_SESSION_REVOKED" });
  });

  test("the frames of a revoked session are gone with it", async () => {
    const store = new FakeStore();
    store.model.framesKeptMs = 60 * MINUTE;
    const first = new FakeHost(store);
    const { stream } = await turn(first);
    await readAll(stream, 1_000);
    first.halt();
    await vi.advanceTimersByTimeAsync(store.model.sessionsKeptMs + 1);
    expect(await failure(new FakeHost(store).agent.frames({ stream_id: stream.streamId!, after_seq: 0, limit: 500 })))
      .toMatchObject({ code: "not_found" });
  });

  test("a window opened again under its id keeps its sessions", async () => {
    const store = new FakeStore();
    const first = new FakeHost(store);
    const { session, stream } = await turn(first);
    await readAll(stream, 1_000);
    first.halt();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    const reloaded = new FakeHost(store, { window: first.id });
    store.model.reopened(reloaded.id);
    await vi.advanceTimersByTimeAsync(store.model.sessionsKeptMs + MINUTE);
    expect((await reloaded.agent.history({ app_session_uuid: session, limit: 50 })).messages).toHaveLength(2);
    expect(reloaded.windowId).toBe(first.windowId);
  });

  test("a window opened again through openWindow keeps its sessions", async () => {
    const store = new FakeStore();
    const { host: first } = await openWindow(store);
    const { session, stream } = await turn(first);
    await readAll(stream, 1_000);
    first.halt();
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    const { host: again } = await openWindow(store, { window: first.id });
    await vi.advanceTimersByTimeAsync(store.model.sessionsKeptMs + MINUTE);
    expect((await again.agent.history({ app_session_uuid: session, limit: 50 })).messages).toHaveLength(2);
  });

  test("a session left idle for half an hour expires, its window open or not", async () => {
    const store = new FakeStore();
    const host = new FakeHost(store);
    const { session, stream } = await turn(host);
    await readAll(stream, 1_000);
    // Read now and then, it lives on.
    await vi.advanceTimersByTimeAsync(25 * MINUTE);
    await expect(host.agent.runStatus({ app_session_uuid: session, run_id: "run-1" })).resolves.toHaveProperty("status", "completed");
    await vi.advanceTimersByTimeAsync(25 * MINUTE);
    expect((await host.agent.history({ app_session_uuid: session, limit: 50 })).messages).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(store.model.sessionIdleMs + 1);
    for (const refused of [
      host.agent.runStatus({ app_session_uuid: session, run_id: "run-1" }),
      host.agent.history({ app_session_uuid: session, limit: 50 }),
      host.agent.cancel({ app_session_uuid: session, run_id: "run-1" }),
      host.agent.run({ app_session_uuid: session, content: "Again", run_id: "run-2" }, { firstFrameTimeoutMs: 1 })[Symbol.asyncIterator]().next(),
    ]) {
      expect(await failure(refused)).toMatchObject({ code: "APP_SESSION_EXPIRED" });
    }
    expect(await failure(host.agent.frames({ stream_id: stream.streamId!, after_seq: 0, limit: 500 }))).toMatchObject({ code: "not_found" });
  });

  test("a turn under way keeps its session from idling", async () => {
    const store = new FakeStore();
    store.model.queue("run", { pieces: Array.from({ length: 41 }, (_, i) => `${i} `), firstAfter: 0, every: MINUTE });
    const host = new FakeHost(store);
    const { session } = await turn(host);
    // Written for forty minutes, read by no one.
    await vi.advanceTimersByTimeAsync(50 * MINUTE);
    await expect(host.agent.runStatus({ app_session_uuid: session, run_id: "run-1" })).resolves.toHaveProperty("status", "completed");
    await vi.advanceTimersByTimeAsync(store.model.sessionIdleMs + 1);
    expect(await failure(host.agent.history({ app_session_uuid: session, limit: 50 }))).toMatchObject({ code: "APP_SESSION_EXPIRED" });
  });

  test("a session ends a day after it was made, however often it is used", async () => {
    const store = new FakeStore();
    const host = new FakeHost(store);
    const { session, stream } = await turn(host);
    await readAll(stream, 1_000);
    for (let minutes = 20; minutes < 24 * 60; minutes += 20) {
      await vi.advanceTimersByTimeAsync(20 * MINUTE);
      await expect(host.agent.runStatus({ app_session_uuid: session, run_id: "run-1" }), `${minutes} min`).resolves.toHaveProperty("status");
    }
    await vi.advanceTimersByTimeAsync(21 * MINUTE);
    expect(await failure(host.agent.runStatus({ app_session_uuid: session, run_id: "run-1" }))).toMatchObject({ code: "APP_SESSION_EXPIRED" });
  });

  test("a cancel in a session that is gone, or was never made, is refused", async () => {
    const store = new FakeStore();
    const host = new FakeHost(store);
    const { session, stream } = await turn(host);
    await readAll(stream, 1_000);
    expect(await failure(host.agent.cancel({ app_session_uuid: "aps_none", run_id: "run-1" }))).toMatchObject({ code: "APP_SESSION_REVOKED" });
    await host.agent.remove({ app_session_uuid: session });
    expect(await failure(host.agent.cancel({ app_session_uuid: session, run_id: "run-1" }))).toMatchObject({ code: "APP_SESSION_REVOKED" });
  });

  test("history during a turn holds the person's message alone", async () => {
    const store = new FakeStore();
    store.model.queue("run", { pieces: ["a", "b", "c"], firstAfter: 0, every: 1_000 });
    const host = new FakeHost(store);
    const { session } = await turn(host);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(store.model.runs[0].written).not.toBe("");
    expect((await host.agent.history({ app_session_uuid: session, limit: 50 })).messages).toEqual([{ role: "user", content: "Hi." }]);
  });

  test("frames come 500 to a page", async () => {
    const store = new FakeStore();
    store.model.queue("run", { pieces: Array.from({ length: 1_200 }, (_, i) => `${i} `), every: 1 });
    const host = new FakeHost(store);
    const { stream } = await turn(host);
    await readAll(stream);
    const page = await host.agent.frames({ stream_id: stream.streamId!, after_seq: 0, limit: 900 });
    expect(page.frames).toHaveLength(500);
    expect(page.complete).toBe(false);
    const frames = await archived(host, stream.streamId!);
    expect(frames).toHaveLength(1 + 1_200 + 2);
    expect(frames.at(-1)!.done).toBe(true);
  });

  test("frames past thirty calls a minute are rate_limited", async () => {
    const store = new FakeStore();
    const host = new FakeHost(store);
    const { stream } = await turn(host);
    await readAll(stream);
    const ask = () => host.agent.frames({ stream_id: stream.streamId!, after_seq: 0, limit: 500 });
    for (let i = 0; i < 30; i++) await ask();
    expect(await failure(ask())).toMatchObject({ code: "rate_limited" });
    await vi.advanceTimersByTimeAsync(MINUTE);
    await expect(ask()).resolves.toHaveProperty("frames");
  });

  test("a cancel lets the pieces still in flight through, then the end", async () => {
    for (const [afterCancel, more] of [[10, 10], [undefined, 30]] as const) {
      const store = new FakeStore();
      store.model.queue("run", { pieces: Array.from({ length: 100 }, (_, i) => `${i} `), firstAfter: 100, every: 100, afterCancel });
      const host = new FakeHost(store);
      const { session, stream } = await turn(host);
      const live = reader(stream);
      await vi.advanceTimersByTimeAsync(450);
      await expect(host.agent.cancel({ app_session_uuid: session, run_id: "run-1" })).resolves.toEqual({ cancelled: true });
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      const frames = live.frames as Frame[];
      // Four pieces before the cancel, then the ones in flight.
      expect(frames.filter((f) => f.choices?.[0]?.delta?.content !== undefined)).toHaveLength(4 + more);
      expect(events(frames).slice(-2)).toEqual(["task_cancelled", "end"]);
      expect(store.model.runs[0].cancelledAt).not.toBeNull();
      expect((await host.agent.runStatus({ app_session_uuid: session, run_id: "run-1" })).status).toBe("cancelled");
    }
  });

  test("a cancel before the first piece ends the run at once", async () => {
    const store = new FakeStore();
    store.model.queue("run", { pieces: ["never"], firstAfter: 5_000 });
    const host = new FakeHost(store);
    const { session, stream } = await turn(host);
    const live = reader(stream);
    await vi.advanceTimersByTimeAsync(100);
    expect((await host.agent.runStatus({ app_session_uuid: session, run_id: "run-1" })).status).toBe("queued");
    await host.agent.cancel({ app_session_uuid: session, run_id: "run-1" });
    await vi.advanceTimersByTimeAsync(10);
    expect(events(live.frames as Frame[])).toEqual(["run_meta", "task_cancelled", "end"]);
    expect(live.ended).toBe(true);
  });

  test("an error before the run rejects it, one in the stream comes as an error frame then the end, a queue timeout as its own", async () => {
    const store = new FakeStore();
    store.model.queue(
      "run",
      { pieces: ["x"], fail: { code: "APP_QUOTA_EXCEEDED", after: -1 } },
      { pieces: ["a", "b", "c"], fail: { code: "APP_QUOTA_EXCEEDED", message: "no credits", after: 2 } },
      { pieces: ["a"], fail: { code: "queue_timeout", after: 0 } },
    );
    const host = new FakeHost(store);
    const { app_session_uuid } = await host.agent.create({ system_prompt: "p" }, null);
    const run = (id: string) => host.agent.run({ app_session_uuid, content: "Hi", run_id: id }, { firstFrameTimeoutMs: 1 });
    expect(await failure(run("a")[Symbol.asyncIterator]().next())).toMatchObject({ code: "APP_QUOTA_EXCEEDED" });
    const failed = await readAll(run("b"));
    expect(text(failed)).toBe("ab");
    expect(failed.slice(-2)).toMatchObject([{ event: "error", code: "APP_QUOTA_EXCEEDED", message: "no credits" }, { event: "end" }]);
    expect(events(await readAll(run("c")))).toEqual(["run_meta", "queue_timeout", "end"]);
    expect((await host.agent.runStatus({ app_session_uuid, run_id: "b" })).status).toBe("failed");
  });

  test("a link that drops in the middle of a turn ends the live read with no code, and the host writes on", async () => {
    const store = new FakeStore();
    store.model.queue("run", { pieces: ["a", "b", "c", "d"], fail: { code: "transport", after: 2 } });
    const host = new FakeHost(store);
    const { session, stream } = await turn(host);
    const live = reader(stream);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(text(live.frames as Frame[])).toBe("ab");
    expect(live.error).toBeInstanceOf(Error);
    expect((live.error as { code?: string }).code).toBeUndefined();
    expect(text((await archived(host, stream.streamId!)).map((f) => f.payload))).toBe("abcd");
    expect((await host.agent.runStatus({ app_session_uuid: session, run_id: "run-1" })).status).toBe("completed");
  });

  test("a removed session takes no more turns", async () => {
    const store = new FakeStore();
    const host = new FakeHost(store);
    const { session, stream } = await turn(host);
    await readAll(stream);
    await host.agent.remove({ app_session_uuid: session });
    expect(await failure(host.agent.history({ app_session_uuid: session, limit: 10 }))).toMatchObject({ code: "APP_SESSION_REVOKED" });
  });

  test("a run's record names the conversation whose root names it, or none", async () => {
    const store = new FakeStore();
    const host = new FakeHost(store);
    await host.storage.set({ key: "t/c1", value: { turn: { run_id: "run-1", reply_id: "m9" }, last: null } });
    await host.storage.set({ key: "t/c2", value: { turn: null, last: null } });
    const seen: string[] = [];
    host.beforeCall = (call, key) => {
      if (call === "run") seen.push(key);
    };
    await readAll((await turn(host, "Hi.", "run-1")).stream);
    const other = await turn(host, "Hi.", "run-2");
    await readAll(other.stream);
    expect(store.model.runs.map((r) => [r.conv, r.reply_id])).toEqual([["c1", "m9"], [null, null]]);
    expect(seen).toEqual(["t/c1", other.session]);
  });

  test("a model call is keyed by its mark: the one it is given, or the root naming its session, run or stream", async () => {
    const store = new FakeStore();
    const host = new FakeHost(store);
    const keys: string[] = [];
    host.beforeCall = (call, key) => {
      if (!["get", "set", "delete", "list"].includes(call)) keys.push(`${call}:${key}`);
    };
    // A session made for a turn is held by its mark, before anything names it.
    store.hold = true;
    const made = host.agent.create({ system_prompt: "p" }, "t/c1");
    await vi.advanceTimersByTimeAsync(10);
    expect(store.waiting.map((w) => [w.call, w.key])).toEqual([["session", "t/c1"]]);
    expect(store.model.sessions.size).toBe(0);
    store.release(0);
    store.hold = false;
    const { app_session_uuid } = await made;
    const root = (stream_id: string | null) => ({ turn: { run_id: "run-1", reply_id: "m1", session: app_session_uuid, stream_id }, last: null });
    await host.storage.set({ key: "t/c1", value: root(null) });
    const stream = host.agent.run({ app_session_uuid, content: "Hi", run_id: "run-1" }, { firstFrameTimeoutMs: 1 });
    await readAll(stream, 1_000);
    await host.storage.set({ key: "t/c1", value: root(stream.streamId) });
    await host.agent.runStatus({ app_session_uuid, run_id: "run-1" });
    await host.agent.cancel({ app_session_uuid, run_id: "run-1" });
    await host.agent.frames({ stream_id: stream.streamId!, after_seq: 0, limit: 500 });
    await host.agent.history({ app_session_uuid, limit: 10 });
    await host.agent.remove({ app_session_uuid });
    expect(keys).toEqual(["session:t/c1", "run:t/c1", "runStatus:t/c1", "cancel:t/c1", "frames:t/c1", "history:t/c1", "remove:t/c1"]);

    // Named by no root, a call is keyed by what it names.
    keys.length = 0;
    const loose = await turn(host, "Hi.", "run-2");
    await readAll(loose.stream, 1_000);
    await host.agent.runStatus({ app_session_uuid: loose.session, run_id: "run-2" });
    await host.agent.frames({ stream_id: loose.stream.streamId!, after_seq: 0, limit: 500 });
    expect(keys).toEqual(["session:", `run:${loose.session}`, `runStatus:${loose.session}`, `frames:${loose.stream.streamId}`]);
  });

  test("a model call can fail as a storage call does: refused, or applied with its answer lost", async () => {
    const store = new FakeStore();
    const host = new FakeHost(store);
    const { app_session_uuid } = await host.agent.create({ system_prompt: "p" }, null);
    const first = (runId: string) =>
      host.agent.run({ app_session_uuid, content: "Hi", run_id: runId }, { firstFrameTimeoutMs: 1 })[Symbol.asyncIterator]().next();
    host.failNext("run", "APP_PROVIDER_ERROR");
    expect(await failure(first("a"))).toMatchObject({ code: "APP_PROVIDER_ERROR" });
    expect(store.model.runs).toHaveLength(0);
    // The turn went out and is written at the host; the page only lost the answer.
    host.failNext("run", "transport", { applied: true });
    const lost = await failure(first("b"));
    expect(lost).toBeInstanceOf(Error);
    expect(lost.code).toBeUndefined();
    expect(store.model.runs.map((r) => r.run_id)).toEqual(["b"]);
  });

  test("a held run reaches the host only once it is let through", async () => {
    const store = new FakeStore();
    const host = new FakeHost(store);
    await host.storage.set({ key: "t/c1", value: { turn: { run_id: "run-1", reply_id: "m1" }, last: null } });
    const { app_session_uuid } = await host.agent.create({ system_prompt: "p" }, null);
    store.hold = true;
    const live = reader(host.agent.run({ app_session_uuid, content: "Hi", run_id: "run-1" }, { firstFrameTimeoutMs: 1 }));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(store.waiting.map((w) => [w.call, w.key])).toEqual([["run", "t/c1"]]);
    expect(store.model.runs).toHaveLength(0);
    store.release(0);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(store.model.runs).toHaveLength(1);
    expect(text(live.frames as Frame[])).toBe("Hello.");
  });
});

describe("whose answer a call gets", () => {
  test("a run, a completion and a stream each take their own answer, whatever the order they come in", async () => {
    const store = new FakeStore();
    store.model.queue("run", { pieces: ["the turn"] });
    store.model.queue("complete", { pieces: ["the ", "pass"] });
    store.model.queue("stream", { pieces: ["the ", "pen"] });
    const host = new FakeHost(store);
    const asked = host.llm.complete({ messages: [{ role: "user", content: "remember" }] }, "f/c1");
    const streamed = reader(host.llm.stream({ messages: [{ role: "user", content: "write" }] }, new AbortController().signal, null));
    const { stream } = await turn(host);
    const frames = await readAll(stream);
    expect(text(frames)).toBe("the turn");
    expect((await asked).content.text).toBe("the pass");
    expect(streamed.frames.filter((f) => f.event === "model_token").map((f) => (f as { text: string }).text).join("")).toBe("the pen");
  });

  test("two windows asking at once each get the answer to their own request", async () => {
    const store = new FakeStore();
    store.model.answer("run", ({ content }) => ({ pieces: [`to ${content}`] }));
    const [a, b] = [new FakeHost(store), new FakeHost(store)];
    const [ta, tb] = await Promise.all([turn(a, "Ann", "r-a"), turn(b, "Bob", "r-b")]);
    const [fa, fb] = await Promise.all([readAll(tb.stream), readAll(ta.stream)]);
    expect([text(fb), text(fa)]).toEqual(["to Ann", "to Bob"]);
    expect(store.model.runs.map((r) => r.window).sort()).toEqual([a.id, b.id].sort());
  });

  test("a script queued is taken before the answer drawn from the request", async () => {
    const store = new FakeStore();
    store.model.answer("run", () => ({ pieces: ["answered"] }));
    store.model.queue("run", { pieces: ["queued"] });
    const host = new FakeHost(store);
    expect(text(await readAll((await turn(host, "Hi.", "a")).stream))).toBe("queued");
    expect(text(await readAll((await turn(host, "Hi.", "b")).stream))).toBe("answered");
  });

  test("past its fallback, the scripts run out to the fallback", async () => {
    const store = new FakeStore();
    store.model.fallback = { pieces: ["fallback"] };
    expect(text(await readAll((await turn(new FakeHost(store))).stream))).toBe("fallback");
  });
});

describe("completions and streams", () => {
  test("a completion answers once its model is done, by the host's clock, and notes its mark", async () => {
    const store = new FakeStore();
    store.model.queue("complete", { pieces: ["a", "b", "c"], firstAfter: 1_000, every: 500, model: "qwen" });
    const host = new FakeHost(store);
    const keys: string[] = [];
    host.beforeCall = (call, key) => {
      keys.push(`${call}:${key}`);
    };
    let answer: unknown = null;
    void host.llm.complete({ messages: [{ role: "user", content: "x" }] }, "f/c1").then((a) => (answer = a));
    await vi.advanceTimersByTimeAsync(1_900);
    expect(answer).toBeNull();
    await vi.advanceTimersByTimeAsync(200);
    expect(answer).toMatchObject({ content: { type: "text", text: "abc" }, model: "qwen", stopReason: "endTurn" });
    const second = host.llm.complete({ messages: [{ role: "user", content: "y" }] }, null);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await second;
    expect(keys).toEqual(["complete:f/c1", "complete:"]);
    expect(store.model.completions.map((c) => c.mark)).toEqual(["f/c1", null]);
  });

  test("a completion refused at the start rejects with its code, and is noted nowhere", async () => {
    const store = new FakeStore();
    store.model.queue("complete", { pieces: [], fail: { code: "APP_QUOTA_EXCEEDED", after: -1 } });
    const host = new FakeHost(store);
    expect(await failure(host.llm.complete({ messages: [{ role: "user", content: "x" }] }, null))).toMatchObject({ code: "APP_QUOTA_EXCEEDED" });
    expect(store.model.completions).toHaveLength(0);
  });

  test("a stream over 48 KB ends without its text in the complete frame", async () => {
    const store = new FakeStore();
    store.model.queue("stream", { pieces: ["a".repeat(30_000), "b".repeat(30_000)] }, { pieces: ["short"] });
    const host = new FakeHost(store);
    const long = reader(host.llm.stream({ messages: [{ role: "user", content: "x" }] }, new AbortController().signal, null));
    const short = reader(host.llm.stream({ messages: [{ role: "user", content: "x" }] }, new AbortController().signal, null));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(long.frames.at(-1)).toMatchObject({ event: "complete", _meta: { textOmitted: true, textLength: 60_000 } });
    expect((long.frames.at(-1) as { content?: unknown }).content).toBeUndefined();
    expect(short.frames.at(-1)).toMatchObject({ event: "complete", content: { text: "short" } });
  });

  test("a stream that fails in the middle says so in an error frame", async () => {
    const store = new FakeStore();
    store.model.queue("stream", { pieces: ["a", "b"], fail: { code: "APP_PROVIDER_ERROR", after: 1 } });
    const s = reader(new FakeHost(store).llm.stream({ messages: [{ role: "user", content: "x" }] }, new AbortController().signal, null));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(s.frames).toEqual([{ event: "model_token", text: "a" }, { event: "error", code: "APP_PROVIDER_ERROR", message: "APP_PROVIDER_ERROR" }]);
  });

  test("an aborted stream gives nothing more", async () => {
    const store = new FakeStore();
    store.model.queue("stream", { pieces: ["a", "b", "c"], every: 1_000 });
    const abort = new AbortController();
    const s = reader(new FakeHost(store).llm.stream({ messages: [{ role: "user", content: "x" }] }, abort.signal, null));
    await vi.advanceTimersByTimeAsync(500);
    abort.abort();
    // There and then, though its next word is not due yet.
    await vi.advanceTimersByTimeAsync(1);
    expect(s.ended).toBe(true);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(s.frames).toEqual([{ event: "model_token", text: "a" }]);
  });
});

// What the platform counted and took on 2 January 2027 for prompts that begin alike, each in a session of its own.
describe("what the host's model reads again", () => {
  const [IN, OUT, AGAIN] = [57.47, 180.08, 6.0];
  const priced = (store: FakeStore) => store.model.setCatalog({
    models: ["qwen3.8-flash", "maker/fake-plain"].map((modelName) => ({ modelName, pricing: { unit: "per_million_tokens", inputCU: IN, outputCU: OUT } })),
  });
  /** A text of that many tokens, four characters each, the same from one to the next as far as the shorter goes. */
  const long = (tokens: number, name = "a") => Array.from({ length: tokens }, (_, i) => `${name}${(i % 900).toString().padStart(3, "0")}`).join("");
  /** A prompt sent in a session of its own, and what the host says of it at its two places. */
  async function asked(store: FakeStore, tokens: number, { text = long(tokens), script = {}, model = "qwen3.8-flash" }: { text?: string; script?: Partial<Script>; model?: string } = {}) {
    const host = new FakeHost(store);
    store.model.queue("run", { pieces: ["The sea."], usage: { prompt: tokens, completion: 9 }, credits: "priced", ...script });
    const { app_session_uuid } = await host.agent.create({ system_prompt: text.slice(0, -40) }, null);
    const frames = await readAll(host.agent.run({
      app_session_uuid, content: text.slice(-40), run_id: `run-${store.model.runs.length}`, modelPreferences: { hints: [{ name: model }] },
    }, { firstFrameTimeoutMs: 60_000 }), 5_000);
    const { usage, totals } = frames.find((f) => f.event === "context") ?? {};
    const end = frames.at(-2)!.choices?.[0]?.delta?.task_complete?.token_usage;
    return { again: usage?.cache_read_tokens, same: [totals?.cache_read_tokens, end?.total_cache_read_tokens], took: usage?.credits ?? NaN, end: end?.total_quota_consumed };
  }

  test("is counted by whole blocks from the beginning of what was sent lately, and taken at a tenth: the platform's own table", async () => {
    const store = new FakeStore();
    priced(store);
    for (const [tokens, again, took] of [
      [2_427, 0, 0.1410], [2_427, 2_048, 0.0356], [2_682, 2_048, 0.0506], [3_447, 2_048, 0.0943], [4_467, 3_072, 0.1004], [4_722, 4_096, 0.0625],
    ]) {
      // As the system prompt grows, the line between it and the content moves: the beginning is that of the system prompt.
      const said = await asked(store, tokens);
      expect(said.again, `${tokens} tokens`).toBe(again);
      expect(said.same).toEqual([again, again]);
      expect(Math.abs(said.took - took), `${tokens} tokens took ${said.took}`).toBeLessThan(0.001);
      expect(said.end).toBe(said.took);
      expect(said.took).toBeCloseTo(((tokens - again) * IN + again * AGAIN + 9 * OUT) / 1e6, 9);
    }
  });

  test("is kept six minutes after it was sent, and no more after seven", async () => {
    for (const [minutes, again] of [[4.95, 2_048], [5.5, 2_048], [5.9, 2_048], [7, 0], [10, 0]]) {
      const store = new FakeStore();
      priced(store);
      await asked(store, 2_427);
      await vi.advanceTimersByTimeAsync(minutes * MINUTE - 5_000);
      expect((await asked(store, 2_427)).again, `${minutes} minutes later`).toBe(again);
    }
  });

  test("is that of its own model, from the first token on, by blocks of 256 on some of its servers", async () => {
    const store = new FakeStore();
    priced(store);
    await asked(store, 2_427);
    expect((await asked(store, 2_427, { text: `b${long(2_427).slice(1)}` })).again).toBe(0);
    expect((await asked(store, 2_427, { model: "maker/fake-plain" })).again).toBe(0);
    store.model.blockTokens = 256;
    expect((await asked(store, 2_427)).again).toBe(2_304);
  });

  test("is nothing of a prompt no model read: refused at the start or in the stream, dropped from the line", async () => {
    const store = new FakeStore();
    priced(store);
    const host = new FakeHost(store);
    const { app_session_uuid } = await host.agent.create({ system_prompt: long(2_417) }, null);
    const send = async (script: Partial<Script>, cancelled = false) => {
      store.model.queue("run", { pieces: ["The sea."], usage: { prompt: 2_427, completion: 9 }, ...script });
      const run_id = `r${store.model.runs.length}${Object.keys(script)}`;
      const live = reader(host.agent.run({ app_session_uuid, content: long(10), run_id }, { firstFrameTimeoutMs: 60_000 }));
      await vi.advanceTimersByTimeAsync(50);
      if (cancelled) await host.agent.cancel({ app_session_uuid, run_id });
      await vi.advanceTimersByTimeAsync(5_000);
      return live;
    };
    await send({ fail: { code: "APP_QUOTA_EXCEEDED", after: -1 } });
    await send({ fail: { code: "APP_QUOTA_EXCEEDED", after: 0 } });
    await send({ fail: { code: "queue_timeout", after: 0 } });
    await send({}, true);
    expect((await asked(store, 2_427)).again).toBe(0);
    // Read for a while before its first word.
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    void send({ firstAfter: 30_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await asked(store, 2_427)).again).toBe(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await asked(store, 2_427)).again).toBe(2_048);
  });

  test("is in what a completion and a stream take, which say nothing of it", async () => {
    const store = new FakeStore();
    priced(store);
    const host = new FakeHost(store);
    const script: Script = { pieces: ["The sea."], usage: { prompt: 2_427, completion: 9 }, credits: "priced" };
    store.model.queue("complete", script, script);
    store.model.queue("stream", script);
    const request = { systemPrompt: long(2_417), messages: [{ role: "user" as const, content: long(10) }], modelPreferences: { hints: [{ name: "qwen3.8-flash" }] } };
    const took = async () => {
      const answer = host.llm.complete(request, null);
      await vi.advanceTimersByTimeAsync(1_000);
      return answer;
    };
    const full = (2_427 * IN + 9 * OUT) / 1e6;
    const less = ((2_427 - 2_048) * IN + 2_048 * AGAIN + 9 * OUT) / 1e6;
    const first = await took();
    expect(first._meta!.quotaConsumed).toBeCloseTo(full, 9);
    expect(JSON.stringify(first.usage)).not.toContain("cache");
    expect((await took())._meta!.quotaConsumed).toBeCloseTo(less, 9);
    const live = reader(host.llm.stream(request, new AbortController().signal, null));
    await vi.advanceTimersByTimeAsync(1_000);
    expect((live.frames.at(-1) as { _meta?: { quotaConsumed?: number } })._meta!.quotaConsumed).toBeCloseTo(less, 9);
  });

  test("with a price of the script's own, or none in the list, what it took is as the script says, or is not said", async () => {
    const store = new FakeStore();
    priced(store);
    expect((await asked(store, 2_427, { script: { credits: 0.31 } })).took).toBe(0.31);
    expect((await asked(store, 2_427, { script: { credits: (all) => ({ context: all, end: all + 1 }) } })).end).toBeCloseTo((379 * IN + 2_048 * AGAIN + 9 * OUT) / 1e6 + 1, 9);
    store.model.setCatalog({ models: [] });
    expect((await asked(store, 2_427)).took).toBeNaN();
  });
});

describe("the window", () => {
  test("a sleeping window's new calls wait for it to wake, one already sent is applied at once and answered at the wake, and its live stream stays silent", async () => {
    const store = new FakeStore();
    store.model.queue("run", { pieces: ["a", "b", "c"], every: 1_000 });
    const phone = new FakeHost(store, { link: { rate: 1_000_000, base: 1_000 } });
    const other = new FakeHost(store);
    const { stream } = await (async () => {
      const t = turn(phone);
      await vi.advanceTimersByTimeAsync(3_000);
      return t;
    })();
    const live = reader(stream);
    await vi.advanceTimersByTimeAsync(1_000);
    // On its way up: it reaches the server while the phone sleeps, and its answer waits.
    let written = false;
    void phone.storage.set({ key: "k", value: 1 }).then(() => (written = true));
    phone.sleep();
    await vi.advanceTimersByTimeAsync(600);
    expect((await other.storage.get({ key: "k" })).value).toBe(1);
    expect(written).toBe(false);
    let read = false;
    void phone.storage.get({ key: "k" }).then(() => (read = true));
    // Asked while it sleeps: it does not leave the phone.
    void phone.storage.set({ key: "later", value: 2 });
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(read).toBe(false);
    expect(written).toBe(false);
    expect((await other.storage.get({ key: "later" })).exists).toBe(false);
    const heard = live.frames.length;
    phone.wake();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(written).toBe(true);
    expect(read).toBe(true);
    expect((await other.storage.get({ key: "later" })).value).toBe(2);
    expect(live.frames.length).toBe(heard);
    expect(live.ended).toBe(false);
    // The turn itself went on at the host.
    expect(store.model.runs[0].written).toBe("abc");
  });

  test("a slow link delays each call by its bytes, both ways, and other windows not at all", async () => {
    const store = new FakeStore();
    const slow = new FakeHost(store, { link: { rate: 2_000, base: 1_000 } });
    const fast = new FakeHost(store);
    const arrived: Record<string, number> = {};
    for (const host of [slow, fast]) {
      host.afterCall = (call, key) => {
        arrived[`${call}:${key}`] = Date.now();
      };
    }
    const start = Date.now();
    let answered = 0;
    void slow.storage.set({ key: "big", value: "x".repeat(149_998) }).then(() => (answered = Date.now()));
    await vi.advanceTimersByTimeAsync(1_000);
    await fast.storage.set({ key: "small", value: 1 });
    expect(arrived["set:small"] - start).toBe(1_000);
    await vi.advanceTimersByTimeAsync(80_000);
    // 150,000 bytes at 2,000 a second, and half the base: 75.5 s up; a small answer back.
    expect(arrived["set:big"] - start).toBe(75_500);
    // Half the base, and some fifty bytes of answer.
    expect(answered - arrived["set:big"]).toBeGreaterThanOrEqual(520);
    expect(answered - arrived["set:big"]).toBeLessThan(560);

    const prompt = "p".repeat(19_998);
    const before = Date.now();
    void slow.agent.create({ system_prompt: prompt }, null);
    await vi.advanceTimersByTimeAsync(30_000);
    // 20,000 bytes of prompt: 10.5 s up.
    expect(arrived["session:"] - before).toBe(10_500);
  });

  test("a store loaded from its dump in the middle of a turn reads the frames that came meanwhile", async () => {
    const store = new FakeStore();
    store.model.queue("run", { pieces: ["a", "b", "c", "d"], firstAfter: 500, every: 1_000 });
    const { session, stream } = await turn(new FakeHost(store));
    await vi.advanceTimersByTimeAsync(1_000);
    const dump = store.dump();
    void stream;
    await vi.advanceTimersByTimeAsync(2_000);
    const loaded = FakeStore.load(dump);
    const host = new FakeHost(loaded);
    const page = await host.agent.frames({ stream_id: loaded.model.runs[0].stream_id, after_seq: 0, limit: 500 });
    expect(text(page.frames.map((f) => f.payload))).toBe("abc");
    expect((await host.agent.runStatus({ app_session_uuid: session, run_id: "run-1" })).status).toBe("running");
  });

  test("a dump keeps the server's clock and every length the host keeps things for", () => {
    const store = new FakeStore();
    store.ahead = 5_000;
    Object.assign(store.model, { framesKeptMs: 1, sessionsKeptMs: 2, sessionIdleMs: 3, sessionMaxMs: 4, cancelLag: 5 });
    const loaded = FakeStore.load(store.dump());
    expect(loaded.ahead).toBe(5_000);
    expect(loaded.model).toMatchObject({ framesKeptMs: 1, sessionsKeptMs: 2, sessionIdleMs: 3, sessionMaxMs: 4, cancelLag: 5 });
  });

  test("stores kept in one place are one server: what one writes or sends, the other reads", async () => {
    let kept: string | null = null;
    const place = { read: () => kept, write: (dump: string) => void (kept = dump) };
    const [a, b] = [new FakeStore(), new FakeStore()];
    a.shared = place;
    b.shared = place;
    const [ta, tb] = [new FakeHost(a), new FakeHost(b)];
    await ta.storage.set({ key: "probe/a", value: 1 });
    expect((await tb.storage.get({ key: "probe/a" })).value).toBe(1);
    await tb.storage.set({ key: "probe/b", value: 2 });
    // The first write is not lost to the second.
    expect((await ta.storage.list({ prefix: "probe/" })).items.map((i) => i.key)).toEqual(["probe/a", "probe/b"]);
    const { session, stream } = await turn(ta);
    await readAll(stream, 1_000);
    expect(await tb.agent.runStatus({ app_session_uuid: session, run_id: "run-1" })).toMatchObject({ status: "completed" });
    expect(b.model.runs).toHaveLength(1);
  });

  test("stores kept in one place are one server: a refusal served to one is not served to the other", async () => {
    let kept: string | null = null;
    const place = { read: () => kept, write: (dump: string) => void (kept = dump) };
    const [a, b] = [new FakeStore(), new FakeStore()];
    a.shared = place;
    b.shared = place;
    a.model.queue("complete", { pieces: [], fail: { after: -1, code: "APP_RATE_LIMITED" } });
    a.push();
    const request = { messages: [{ role: "user" as const, content: "Hi." }] };
    const [ta, tb] = [new FakeHost(a), new FakeHost(b)];
    expect(await failure(ta.llm.complete(request, null))).toMatchObject({ code: "APP_RATE_LIMITED" });
    // Settled either way, so that a second refusal fails the test rather than going unheard.
    const answer = tb.llm.complete(request, null).then((a) => a.content.text, (e: { code?: string }) => e.code);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await answer).toBe("Hello.");
    expect(FakeStore.load(kept!).model.dump().queues.complete).toEqual([]);
  });

  test("a session named by a refused call is kept alive for the other stores in its place", async () => {
    let kept: string | null = null;
    const place = { read: () => kept, write: (dump: string) => void (kept = dump) };
    const [a, b] = [new FakeStore(), new FakeStore()];
    a.shared = place;
    b.shared = place;
    const ta = new FakeHost(a);
    const { app_session_uuid } = await ta.agent.create({ system_prompt: "You are kind." }, null);
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    // Blank content is refused, but the call named its session all the same.
    expect(await failure(ta.agent.run({ app_session_uuid, run_id: "run-x", content: " " }, { firstFrameTimeoutMs: 60_000 })[Symbol.asyncIterator]().next()))
      .toMatchObject({ code: "APP_INVALID_REQUEST" });
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(await new FakeHost(b).agent.history({ app_session_uuid, limit: 50 })).toMatchObject({ messages: [] });
  });

  test("a live read hears a cancel taken up from the place the store is kept", async () => {
    let kept: string | null = null;
    const place = { read: () => kept, write: (dump: string) => void (kept = dump) };
    const [a, b] = [new FakeStore(), new FakeStore()];
    a.shared = place;
    b.shared = place;
    a.model.queue("run", { pieces: ["never"], firstAfter: 10 * MINUTE });
    const ta = new FakeHost(a);
    const { session, stream } = await turn(ta);
    const live = reader(stream);
    await vi.advanceTimersByTimeAsync(1_000);
    await new FakeHost(b).agent.cancel({ app_session_uuid: session, run_id: "run-1" });
    // As a page does on the event that says another page wrote: the read waiting for a first piece
    // ten minutes away looks again at once.
    a.pull();
    await vi.advanceTimersByTimeAsync(10);
    expect(events(live.frames as Frame[])).toEqual(["run_meta", "task_cancelled", "end"]);
    expect(live.ended).toBe(true);
  });

  test("a device's clock may be ahead of the server's, which may itself be ahead of Date.now()", async () => {
    const store = new FakeStore();
    store.ahead = 5_000;
    const host = new FakeHost(store, { skew: -7_200_000 });
    expect(host.now()).toBe(Date.now() - 7_200_000);
    expect(host.mono()).toBe(Date.now());
    await host.storage.set({ key: "k", value: 1 });
    const [item] = (await host.storage.list({ prefix: "k" })).items;
    expect(item.updated_at).toBe(new Date(Date.now() + 5_000).toISOString().replace("Z", "") + "000");
  });
});
