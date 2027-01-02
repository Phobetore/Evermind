import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { connect, hostOf, useHost, type Frame, type LlmFrame, type Runtime } from "./host";
import { sdkOf } from "./fake/sdk";
import { FakeHost, FakeStore } from "./fake/store";
import { openWindow } from "./fake/window";

test("a connection that failed is tried again on the next call", async () => {
  // The platform's SDK is not served to the tests, so loading it fails.
  const first = connect();
  await expect(first).rejects.toBeDefined();
  const second = connect();
  expect(second).not.toBe(first);
  await expect(second).rejects.toBeDefined();

  // Once a connection is made, it is the one every call gets.
  const fake = new FakeHost(new FakeStore());
  useHost(fake);
  expect(await connect()).toBe(fake);
  expect(connect()).toBe(connect());
});

describe("the host over the platform's SDK", () => {
  afterEach(() => vi.useRealTimers());

  test("every call to a model goes out text only, under the session's id, and the SDK keeps its own watch past the page's", async () => {
    vi.useFakeTimers();
    const store = new FakeStore();
    store.model.queue("run", { pieces: ["Hi ", "there."] });
    const sdk = sdkOf(new FakeHost(store));
    const host = hostOf(sdk);
    const { app_session_uuid } = await host.agent.create({ system_prompt: "You are Juno." }, null);
    const stream = host.agent.run({ app_session_uuid, content: "Hello", run_id: "r1", maxTokens: 700 }, { firstFrameTimeoutMs: 60_000 });
    const frames: Frame[] = [];
    const reading = (async () => {
      for await (const frame of stream) frames.push(frame);
    })();
    await vi.advanceTimersByTimeAsync(60_000);
    await reading;
    expect(frames.map((f) => f.choices?.[0]?.delta?.content ?? "").join("")).toBe("Hi there.");
    expect(stream.runId).toBe("r1");
    expect(stream.streamId).toBe(store.model.runs[0].stream_id);
    expect(store.model.runs[0].session).toBe(app_session_uuid);
    expect(sdk.calls.slice(0, 2)).toEqual([
      { name: "create", args: { submode: "auto", system_prompt: "You are Juno.", quotaCaps: { allowed_tools: [] } }, options: undefined },
      {
        name: "run",
        args: { content: "Hello", run_id: "r1", maxTokens: 700, allowed_tools: [], firstFrameTimeoutMs: 120_000 },
        options: undefined,
      },
    ]);
  });

  test("what is read back, cancelled and removed reaches the stand-in, and a completion's mark stays in the page", async () => {
    vi.useFakeTimers();
    const store = new FakeStore();
    const sdk = sdkOf(new FakeHost(store));
    const host = hostOf(sdk);
    const { app_session_uuid } = await host.agent.create({ system_prompt: "p" }, null);
    const stream = host.agent.run({ app_session_uuid, content: "Hello", run_id: "r1" }, { firstFrameTimeoutMs: 60_000 });
    const reading = (async () => {
      for await (const frame of stream) void frame;
    })();
    await vi.advanceTimersByTimeAsync(60_000);
    await reading;
    expect(await host.agent.runStatus({ app_session_uuid, run_id: "r1" })).toMatchObject({ status: "completed" });
    expect((await host.agent.frames({ stream_id: stream.streamId!, after_seq: 0, limit: 500 })).frames.at(-1)!.done).toBe(true);
    expect((await host.agent.history({ app_session_uuid, limit: 10 })).messages).toHaveLength(2);
    await host.agent.cancel({ app_session_uuid, run_id: "r1" });
    await host.agent.remove({ app_session_uuid });
    expect(store.model.sessions.get(app_session_uuid)!.revoked).toBe(true);

    const answer = host.llm.complete({ messages: [{ role: "user", content: "x" }] }, "f/c1");
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await answer).content.text).toBe("Hello.");
    expect(sdk.calls.find((c) => c.name === "complete")!.args).toEqual({ messages: [{ role: "user", content: "x" }] });

    const abort = new AbortController();
    const got: unknown[] = [];
    const streaming = (async () => {
      for await (const frame of host.llm.stream({ messages: [{ role: "user", content: "x" }] }, abort.signal, null)) got.push(frame);
    })();
    await vi.advanceTimersByTimeAsync(60_000);
    await streaming;
    expect(got.at(-1)).toMatchObject({ event: "complete", content: { text: "Hello." } });
    expect(store.model.streams).toHaveLength(1);
  });

  test("the storage can be carried by a promise, though the SDK's own answers any name, `then` included", async () => {
    const sdk = sdkOf(new FakeHost(new FakeStore()));
    expect(Reflect.get(sdk.storage, "then")).toBeTypeOf("function");
    const storage = await Promise.resolve(hostOf(sdk).storage);
    await storage.set({ key: "a/1", value: { n: 1 } });
    expect(await storage.get({ key: "a/1" })).toMatchObject({ exists: true, value: { n: 1 } });
    expect((await storage.list({ prefix: "a/" })).items.map((item) => item.key)).toEqual(["a/1"]);
    await storage.delete({ key: "a/1" });
    expect(await storage.get({ key: "a/1" })).toMatchObject({ exists: false });
  });

  test("the window's id and its language come from the SDK, and the time from the device", () => {
    const fake = new FakeHost(new FakeStore(), { locale: "fr-FR", window: "win_a" });
    const host = hostOf(sdkOf(fake));
    expect(host.windowId).toBe("win_a");
    expect(host.locale).toBe("fr-FR");
    expect(hostOf({ ...sdkOf(fake), windowUuid: "" }).windowId).toBeNull();
    expect(Math.abs(host.now() - Date.now())).toBeLessThan(1_000);
    expect(typeof host.mono()).toBe("number");
  });

  test("a turn's stream is named by the first frame that carries it, when the SDK does not say it", async () => {
    const said: Frame[] = [{ event: "run_meta", run_id: "r1" }, { event: "sse", run_id: "r1", stream_id: "strm_1" }, { event: "end" }];
    const sdk = sdkOf(new FakeHost(new FakeStore()));
    const runtime: Runtime = {
      ...sdk,
      agent: {
        session: {
          ...sdk.agent.session,
          attach: () => ({
            run: () => ({
              async *[Symbol.asyncIterator]() {
                yield* said;
              },
            }),
          }),
        },
      },
    };
    const stream = hostOf(runtime).agent.run({ app_session_uuid: "aps_1", content: "Hi", run_id: "r1" }, { firstFrameTimeoutMs: 1 });
    const seen: (string | null)[] = [stream.streamId];
    for await (const frame of stream) {
      void frame;
      seen.push(stream.streamId);
    }
    expect(seen).toEqual([null, null, "strm_1", "strm_1"]);
  });

  test("the list of models is asked for whole, and refused by a version of the platform that has none", async () => {
    const sdk = sdkOf(new FakeHost(new FakeStore()));
    expect(await hostOf(sdk).llm.catalog()).toMatchObject({ models: expect.any(Array), quota: { remainingCU: 1000 } });
    expect(sdk.calls).toEqual([{ name: "catalog", args: {}, options: undefined }]);
    await expect(hostOf({ ...sdk, llm: { ...sdk.llm, catalog: undefined } }).llm.catalog()).rejects.toMatchObject({ code: "not_implemented" });
  });

  /** A runtime whose `llm.stream` gives what `frames` says, and notes the options it was given. */
  function streaming(frames: () => AsyncIterator<LlmFrame>) {
    const sdk = sdkOf(new FakeHost(new FakeStore()));
    const options: unknown[] = [];
    const runtime: Runtime = {
      ...sdk,
      llm: {
        ...sdk.llm,
        stream: (_a, o) => {
          options.push(o);
          return { [Symbol.asyncIterator]: frames };
        },
      },
    };
    return { host: hostOf(runtime), options };
  }

  test("a stream the SDK leaves silent ends once it is aborted, and the SDK's is closed", async () => {
    vi.useFakeTimers();
    const closed = vi.fn(async () => ({ done: true as const, value: undefined }));
    const { host, options } = streaming(() => ({ next: () => new Promise<never>(() => {}), return: closed }));
    const abort = new AbortController();
    let ended = false;
    void (async () => {
      for await (const frame of host.llm.stream({ messages: [{ role: "user", content: "x" }] }, abort.signal, null)) void frame;
      ended = true;
    })();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ended).toBe(false);
    abort.abort();
    await vi.advanceTimersByTimeAsync(10);
    expect(ended).toBe(true);
    expect(closed).toHaveBeenCalled();
    expect(options).toEqual([{ signal: abort.signal }]);
  });

  test("a stream whose SDK ignores the abort gives nothing more once it is aborted", async () => {
    const abort = new AbortController();
    const { host } = streaming(() => {
      let n = 0;
      return { next: async () => ({ done: false, value: { event: "model_token", text: `${n++}` } as LlmFrame }) };
    });
    const got: LlmFrame[] = [];
    for await (const frame of host.llm.stream({ messages: [{ role: "user", content: "x" }] }, abort.signal, null)) {
      got.push(frame);
      abort.abort();
      // A stream that did not stop would go on for ever.
      if (got.length === 5) break;
    }
    expect(got).toEqual([{ event: "model_token", text: "0" }]);
  });
});

describe("a storage slow to answer", () => {
  beforeEach(() => void vi.useFakeTimers({ now: Date.UTC(2026, 11, 28, 10) }));
  afterEach(() => vi.useRealTimers());

  /** A page on a host whose calls on `slow/…` answer when they are let go, and what it was told. */
  async function page() {
    const { data, host } = await openWindow(new FakeStore());
    const [kv, { SLOW_MS }] = await Promise.all([import("./kv"), import("./host")]);
    await kv.idle();
    const held: (() => void)[] = [];
    host.beforeCall = (_, key) => (key.startsWith("slow/") ? new Promise<void>((resolve) => held.push(resolve)) : undefined);
    const said: boolean[] = [];
    const stop = data.onSlow!((slow) => void said.push(slow));
    return { data, host, kv, SLOW_MS, held, said, stop };
  }

  test("is said after three seconds, once however many wait, and no more once none does", async () => {
    const { kv, SLOW_MS, held, said, stop, data } = await page();
    expect(SLOW_MS).toBe(3_000);
    const first = kv.update("slow/a", () => ({ n: 1 }), { create: true });
    await vi.advanceTimersByTimeAsync(1_000);
    const second = kv.read("slow/b");
    await vi.advanceTimersByTimeAsync(1_999);
    expect(said).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(said).toEqual([true]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(said).toEqual([true]);
    // Whoever begins to listen meanwhile is told at once.
    const later: boolean[] = [];
    data.onSlow!((slow) => void later.push(slow));
    expect(later).toEqual([true]);
    // One answered, the other not.
    held.shift()!();
    await vi.advanceTimersByTimeAsync(0);
    expect(said).toEqual([true]);
    for (let i = 0; i < 10; i++) {
      while (held.length) held.shift()!();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    await Promise.all([first, second]);
    expect([said, later]).toEqual([[true, false], [true, false]]);
    // And nothing more to one who stopped listening.
    stop();
    void kv.read("slow/c");
    await vi.advanceTimersByTimeAsync(4_000);
    expect([said, later]).toEqual([[true, false], [true, false, true]]);
  });

  /** What the page saves of a persona, each of its two calls answered this long after it was sent. */
  async function saves(each: number) {
    const opened = await page();
    const { id } = await opened.data.personas.create({ name: "Ana", description: "" } as never);
    await vi.advanceTimersByTimeAsync(1_000);
    let calls = 0;
    opened.host.beforeCall = () => (calls++, new Promise<void>((resolve) => setTimeout(resolve, each)));
    return { ...opened, calls: () => calls, save: (name: string) => opened.data.personas.update(id, { name }) };
  }

  test("what a person did is waited for as a whole, however many calls it takes: two of two seconds and a half are five", async () => {
    const { save, calls, said, SLOW_MS } = await saves(2_500);
    const saved = save("Anna");
    await vi.advanceTimersByTimeAsync(SLOW_MS - 1);
    expect([said, calls()]).toEqual([[], 2]);
    await vi.advanceTimersByTimeAsync(1);
    expect(said).toEqual([true]);
    await vi.advanceTimersByTimeAsync(2_000);
    await saved;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(said).toEqual([true, false]);
  });

  test("one thing that begins as another ends is the same wait, and one a moment later is another", async () => {
    const { save, said } = await saves(1_000);
    for (const name of ["Anna", "Annie", "Anne"]) {
      const saved = save(name);
      await vi.advanceTimersByTimeAsync(2_000);
      await saved;
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(said).toEqual([]);
    // A card, then its portrait, to who pressed Save once.
    const both = save("Ana").then(() => save("Anna"));
    await vi.advanceTimersByTimeAsync(2_999);
    expect(said).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(said).toEqual([true]);
    await vi.advanceTimersByTimeAsync(1_000);
    await both;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(said).toEqual([true, false]);
  });

  test("what the page does by itself is waited for by nobody, one call after the other", async () => {
    const { kv, host, said } = await page();
    host.beforeCall = () => new Promise<void>((resolve) => setTimeout(resolve, 2_500));
    // As the sweep does once a day, as the page opens.
    kv.later(async () => {
      for (const prefix of ["c/", "char/", "per/"]) await kv.listKeys(prefix);
    });
    await vi.advanceTimersByTimeAsync(9_000);
    expect(said).toEqual([]);
  });

  test("one that answers in time, or that fails, is not said, and no timer is left once nothing waits", async () => {
    const { kv, held, said, host } = await page();
    const before = vi.getTimerCount();
    const work = kv.read("slow/a");
    await vi.advanceTimersByTimeAsync(2_900);
    held.shift()!();
    await work;
    host.failNext("get", "invalid_path");
    host.beforeCall = null;
    await expect(kv.read("slow/b")).rejects.toBeDefined();
    expect(vi.getTimerCount()).toBe(before);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(said).toEqual([]);
  });

  test("one that is given up is no longer waited for, and what an export reads in passing is never said", async () => {
    const { kv, held, said } = await page();
    const quiet = kv.read("slow/a", { passing: new Map() }).catch(() => null);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(said).toEqual([]);
    held.length = 0;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await quiet;
    // A call that hangs for good: asked again once it is given up, and said to be slow again only then.
    void kv.read("slow/b").catch(() => null);
    await vi.advanceTimersByTimeAsync(19 * 60_000);
    expect(said).toEqual([true]);
    await vi.advanceTimersByTimeAsync(60_000 + 1_000);
    expect(said).toEqual([true, false]);
  });
});
