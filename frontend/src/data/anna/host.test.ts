import { afterEach, describe, expect, test, vi } from "vitest";
import { connect, hostOf, useHost, type Frame } from "./host";
import { sdkOf } from "./fake/sdk";
import { FakeHost, FakeStore } from "./fake/store";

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
    expect(sdk.calls.slice(0, 2)).toEqual([
      { name: "create", args: { submode: "auto", system_prompt: "You are Juno.", quotaCaps: { allowed_tools: [] } }, options: undefined },
      {
        name: "run",
        args: { app_session_uuid, content: "Hello", run_id: "r1", maxTokens: 700, allowed_tools: [] },
        options: { firstFrameTimeoutMs: 120_000 },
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

  test("the window's id and its language come from the SDK, and the time from the device", () => {
    const fake = new FakeHost(new FakeStore(), { locale: "fr-FR", window: "w-1" });
    const host = hostOf(sdkOf(fake));
    expect(host.windowId).toBe("w-1");
    expect(host.locale).toBe("fr-FR");
    expect(hostOf({ ...sdkOf(fake), windowUuid: "" }).windowId).toBeNull();
    expect(Math.abs(host.now() - Date.now())).toBeLessThan(1_000);
    expect(typeof host.mono()).toBe("number");
  });
});
