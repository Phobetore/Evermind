import { afterEach, describe, expect, test, vi } from "vitest";
import { FakeHost, FakeStore } from "./store";

/** What a refused call carries: the platform's code, or none for a lost connection. */
const failure = (promise: Promise<unknown>) =>
  promise.then(() => { throw new Error("it was not refused"); }, (e: { code?: string }) => e);

/** Lets every answer already given reach its caller. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Whether a promise has settled, without waiting for it. */
function watch(promise: Promise<unknown>) {
  const state = { settled: false };
  promise.then(() => { state.settled = true; }, () => { state.settled = true; });
  return state;
}

afterEach(() => vi.useRealTimers());

describe("what the platform was measured to do", () => {
  test("1,000 \"é\" count for 2,002 bytes, and 131,071 of them are the last accepted", async () => {
    const { storage } = new FakeHost(new FakeStore());
    expect(await storage.set({ key: "a", value: "é".repeat(1000) })).toMatchObject({ size_bytes: 2002 });
    expect(await storage.set({ key: "b", value: "é".repeat(131_071) })).toMatchObject({ size_bytes: 262_144 });
    expect(await failure(storage.set({ key: "c", value: "é".repeat(131_072) })))
      .toMatchObject({ code: "value_too_large" });
    expect((await storage.get({ key: "c" })).exists).toBe(false);
  });

  test("a stale etag, or a key that is gone, is refused as precondition_failed", async () => {
    const { storage } = new FakeHost(new FakeStore());
    const first = await storage.set({ key: "k", value: 1 });
    await storage.set({ key: "k", value: 2 });
    expect(await failure(storage.set({ key: "k", value: 3, if_match: first.etag })))
      .toMatchObject({ code: "precondition_failed" });
    expect((await storage.get({ key: "k" })).value).toBe(2);
    expect(await failure(storage.set({ key: "absent", value: 3, if_match: first.etag })))
      .toMatchObject({ code: "precondition_failed" });
    expect((await storage.get({ key: "absent" })).exists).toBe(false);
  });

  test("of three conditional writes on one etag, one passes", async () => {
    const { storage } = new FakeHost(new FakeStore());
    const { etag } = await storage.set({ key: "k", value: 0 });
    const outcomes = await Promise.allSettled(
      [1, 2, 3].map((value) => storage.set({ key: "k", value, if_match: etag })),
    );
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((o) => o.status === "rejected").map((o) => (o as PromiseRejectedResult).reason.code))
      .toEqual(["precondition_failed", "precondition_failed"]);
  });

  test("two equal values have the same etag whatever the order of their keys or their metadata", async () => {
    const { storage } = new FakeHost(new FakeStore());
    const a = await storage.set({ key: "a", value: { x: 1, y: { p: [1, 2], q: "é" } }, metadata: { m: 1 } });
    const b = await storage.set({ key: "b", value: { y: { q: "é", p: [1, 2] }, x: 1 }, metadata: { m: 2 } });
    expect(b.etag).toBe(a.etag);
    expect(a.etag).toMatch(/^[0-9a-f]{32}$/);
    const c = await storage.set({ key: "c", value: { x: 1, y: { p: [2, 1], q: "é" } } });
    expect(c.etag).not.toBe(a.etag);
    // The same string everywhere: what was written, what is read, what is listed.
    expect((await storage.get({ key: "a" })).etag).toBe(a.etag);
    expect((await storage.list({ prefix: "a" })).items[0].etag).toBe(a.etag);
    // An if_match taken from an equal value written elsewhere passes.
    await storage.set({ key: "a", value: 5, if_match: b.etag });
  });

  test("an object read back has its keys sorted", async () => {
    const { storage } = new FakeHost(new FakeStore());
    await storage.set({ key: "k", value: { b: 1, a: { d: 1, c: 2 }, list: [{ z: 1, y: 2 }] } });
    const { value } = await storage.get({ key: "k" }) as { value: Record<string, unknown> };
    expect(Object.keys(value)).toEqual(["a", "b", "list"]);
    expect(Object.keys(value.a as object)).toEqual(["c", "d"]);
    expect(Object.keys((value.list as object[])[0])).toEqual(["y", "z"]);
  });

  test("metadata come back in a listing, are wiped by a write that leaves them out, and are untouched by a refused write", async () => {
    const { storage } = new FakeHost(new FakeStore());
    const { etag } = await storage.set({ key: "k", value: 1, metadata: { b: "é", a: { n: null } } });
    const listed = (await storage.list({ prefix: "k" })).items[0];
    expect(listed.metadata).toEqual({ a: { n: null }, b: "é" });
    expect(Object.keys(listed.metadata!)).toEqual(["a", "b"]);
    // They are not part of the value: neither read back by get nor counted in its size.
    expect(await storage.get({ key: "k" })).toEqual({ exists: true, value: 1, etag });
    expect(listed.size_bytes).toBe(1);

    await storage.set({ key: "k", value: 2, metadata: { kept: true } });
    await failure(storage.set({ key: "k", value: 3, if_match: etag }));
    expect((await storage.list({ prefix: "k" })).items[0].metadata).toEqual({ kept: true });

    await storage.set({ key: "k", value: 2 });
    expect((await storage.list({ prefix: "k" })).items[0].metadata).toEqual({});
  });

  test("a listing hands back 100 keys at a time, sorted, without the values, honours a limit, and sees a write at once", async () => {
    const { storage } = new FakeHost(new FakeStore());
    const keys = Array.from({ length: 250 }, (_, i) => `p/${String(i).padStart(3, "0")}`);
    for (const key of [...keys].reverse()) await storage.set({ key, value: { big: "x".repeat(10) } });
    await storage.set({ key: "q/other", value: 1 });

    const first = await storage.list({ prefix: "p/" });
    expect(first.items.map((i) => i.key)).toEqual(keys.slice(0, 100));
    expect(Object.keys(first.items[0]).sort()).toEqual(["etag", "key", "metadata", "size_bytes", "updated_at"]);
    const second = await storage.list({ prefix: "p/", cursor: first.next_cursor! });
    expect(second.items.map((i) => i.key)).toEqual(keys.slice(100, 200));
    const third = await storage.list({ prefix: "p/", cursor: second.next_cursor! });
    expect(third.items.map((i) => i.key)).toEqual(keys.slice(200));
    expect(third.next_cursor).toBeNull();

    const whole = await storage.list({ prefix: "p/", limit: 500 });
    expect(whole.items).toHaveLength(250);
    expect(whole.next_cursor).toBeNull();

    await storage.set({ key: "p/new", value: 1 });
    expect((await storage.list({ prefix: "p/n" })).items.map((i) => i.key)).toEqual(["p/new"]);
    await storage.delete({ key: "p/new" });
    expect((await storage.list({ prefix: "p/n" })).items).toEqual([]);
  });

  test("deleting a key that is not there is told as not_found, and a conditional delete refuses a stale etag", async () => {
    const { storage } = new FakeHost(new FakeStore());
    expect(await failure(storage.delete({ key: "absent" }))).toMatchObject({ code: "not_found" });
    const old = await storage.set({ key: "k", value: 1 });
    const now = await storage.set({ key: "k", value: 2 });
    expect(await failure(storage.delete({ key: "k", if_match: old.etag })))
      .toMatchObject({ code: "precondition_failed" });
    expect((await storage.get({ key: "k" })).exists).toBe(true);
    await storage.delete({ key: "k", if_match: now.etag });
    expect((await storage.get({ key: "k" })).exists).toBe(false);
  });

  test("a key segment over 128 characters is an invalid path", async () => {
    const { storage } = new FakeHost(new FakeStore());
    await storage.set({ key: `a/${"s".repeat(128)}`, value: 1 });
    expect(await failure(storage.set({ key: `a/${"s".repeat(129)}`, value: 1 })))
      .toMatchObject({ code: "invalid_path" });
    expect(await failure(storage.get({ key: "a//b" }))).toMatchObject({ code: "invalid_path" });
    expect(await failure(storage.set({ key: Array(11).fill("s".repeat(100)).join("/"), value: 1 }))).toMatchObject({ code: "invalid_path" });
    // Measured: colons, capitals, spaces, dots, hashes and accents are all accepted.
    await storage.set({ key: "a:B c.d#é/x", value: 1 });
  });

  test("an error carries a code and a message, and a value left undefined is refused", async () => {
    const { storage } = new FakeHost(new FakeStore());
    const error = await failure(storage.delete({ key: "absent" })) as { code: string; message: string };
    expect(typeof error.message).toBe("string");
    expect(error.message).not.toBe("");
    expect(await failure(storage.set({ key: "k", value: undefined }))).toHaveProperty("code");
    expect((await storage.get({ key: "k" })).exists).toBe(false);
  });

  test("updated_at is the server's time to the microsecond, without a zone", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 10, 10, 21, 7, 27, 354), toFake: ["Date"] });
    const { storage } = new FakeHost(new FakeStore());
    await storage.set({ key: "k", value: 1 });
    expect((await storage.list({ prefix: "k" })).items[0].updated_at).toBe("2026-11-10T21:07:27.354000");
  });
});

describe("what the tests make it do", () => {
  test("a lost answer: the write happened and the caller got an error without a code", async () => {
    const store = new FakeStore();
    const host = new FakeHost(store);
    host.failNext("set", "transport", { applied: true });
    const error = await failure(host.storage.set({ key: "k", value: 1 }));
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBeUndefined();
    expect((await new FakeHost(store).storage.get({ key: "k" })).value).toBe(1);

    // Without `applied`, the call failed before anything was written.
    host.failNext("set", "transport");
    await failure(host.storage.set({ key: "k", value: 2 }));
    expect((await host.storage.get({ key: "k" })).value).toBe(1);
    // A code makes it a storage error.
    host.failNext("get", "rate_limited");
    expect(await failure(host.storage.get({ key: "k" }))).toMatchObject({ code: "rate_limited" });
  });

  test("a halted window never hears back, and another window sees what it had written", async () => {
    const store = new FakeStore();
    const window = new FakeHost(store);
    window.afterCall = (call) => { if (call === "set") window.halt(); };
    const write = watch(window.storage.set({ key: "k", value: "written" }));
    await settle();
    const later = watch(window.storage.get({ key: "k" }));
    await settle();
    expect(write.settled).toBe(false);
    expect(later.settled).toBe(false);
    expect((await new FakeHost(store).storage.get({ key: "k" })).value).toBe("written");
  });

  test("held calls pass in the order the test releases them, with the fault it gives", async () => {
    const store = new FakeStore();
    store.hold = true;
    const a = new FakeHost(store);
    const b = new FakeHost(store);
    const first = a.storage.set({ key: "k", value: "a" });
    const second = b.storage.set({ key: "k", value: "b" });
    const third = b.storage.get({ key: "k" });
    await settle();
    expect(store.waiting.map((w) => [w.window, w.call, w.key])).toEqual([[a, "set", "k"], [b, "set", "k"], [b, "get", "k"]]);

    store.release(1);
    store.release(0, { code: "transport", applied: true });
    store.release(0);
    expect(store.waiting).toEqual([]);
    await second;
    expect((await failure(first)).code).toBeUndefined();
    expect((await third).value).toBe("a");

    // A fault asked for while a call waits is for the next call, not for the one held.
    const held = a.storage.set({ key: "k", value: "held" });
    await settle();
    a.failNext("set", "rate_limited");
    store.release(0);
    expect(await held).toMatchObject({ size_bytes: 6 });
    const next = a.storage.set({ key: "k", value: "next" });
    await settle();
    store.release(0);
    expect(await failure(next)).toMatchObject({ code: "rate_limited" });

    // A fault the test gives on release takes the place of the one queued, which is not kept.
    a.failNext("set", "rate_limited");
    const given = a.storage.set({ key: "k", value: "given" });
    await settle();
    store.release(0, { code: "quota_exceeded" });
    expect(await failure(given)).toMatchObject({ code: "quota_exceeded" });
    const clean = a.storage.set({ key: "k", value: "clean" });
    await settle();
    store.release(0);
    expect(await clean).toMatchObject({ size_bytes: 7 });
  });

  test("a held call of a halted window applies and never answers", async () => {
    const store = new FakeStore();
    store.hold = true;
    const window = new FakeHost(store);
    const write = watch(window.storage.set({ key: "k", value: 1 }));
    await settle();
    window.halt();
    store.release(0);
    await settle();
    expect(write.settled).toBe(false);
    store.hold = false;
    expect((await new FakeHost(store).storage.get({ key: "k" })).value).toBe(1);
  });

  test("a key can be aged, or left without a date", async () => {
    const store = new FakeStore();
    const { storage } = new FakeHost(store);
    await storage.set({ key: "a", value: 1 });
    await storage.set({ key: "b", value: 1 });
    store.setDate("a", "2026-11-01T08:00:00.000000");
    store.setDate("b", null);
    const { items } = await storage.list({ prefix: "" });
    expect(items.map((i) => i.updated_at)).toEqual(["2026-11-01T08:00:00.000000", null]);
    // A dump keeps them, and everything else, for a store loaded elsewhere.
    const again = await new FakeHost(FakeStore.load(store.dump())).storage.list({ prefix: "" });
    expect(again).toEqual(await storage.list({ prefix: "" }));
  });

  test("faults asked twice are served one after the other", async () => {
    const host = new FakeHost(new FakeStore());
    host.failNext("get", "rate_limited");
    host.failNext("get", "transport");
    expect(await failure(host.storage.get({ key: "k" }))).toMatchObject({ code: "rate_limited" });
    expect((await failure(host.storage.get({ key: "k" }))).code).toBeUndefined();
    expect((await host.storage.get({ key: "k" })).exists).toBe(false);

    // Asked from beforeCall, a fault is for the call under way.
    host.beforeCall = (call) => { if (call === "delete") host.failNext("delete", "not_found"); };
    await host.storage.set({ key: "k", value: 1 });
    expect(await failure(host.storage.delete({ key: "k" }))).toMatchObject({ code: "not_found" });
    expect((await host.storage.get({ key: "k" })).exists).toBe(true);
  });

  test("a key named __proto__ is kept as JSON keeps it: read back, counted, and part of the etag", async () => {
    const { storage } = new FakeHost(new FakeStore());
    const value = JSON.parse('{ "notes": { "__proto__": "a note", "en": "another" } }') as { notes: Record<string, string> };
    const written = await storage.set({ key: "a", value });
    expect(written.size_bytes).toBe(new TextEncoder().encode(JSON.stringify(value)).length);
    const got = (await storage.get({ key: "a" })).value as typeof value;
    expect(Object.keys(got.notes)).toEqual(["__proto__", "en"]);
    const without = await storage.set({ key: "b", value: { notes: { en: "another" } } });
    expect(without.etag).not.toBe(written.etag);
  });

  test("a full store refuses what grows and lets through what shrinks or deletes", async () => {
    const store = new FakeStore();
    const { storage } = new FakeHost(store);
    await storage.set({ key: "a", value: "x".repeat(98) });    // 100 bytes
    await storage.set({ key: "b", value: "x".repeat(48) });    // 50 bytes
    store.quota = 160;
    await storage.set({ key: "c", value: "x".repeat(8) });     // 10 bytes: 160, still allowed
    expect(await failure(storage.set({ key: "d", value: 1 }))).toMatchObject({ code: "quota_exceeded" });
    expect(await failure(storage.set({ key: "b", value: "x".repeat(49) }))).toMatchObject({ code: "quota_exceeded" });
    store.quota = 100;
    await storage.set({ key: "b", value: "x".repeat(48) });    // the same size: it does not grow
    await storage.set({ key: "a", value: "x".repeat(10) });    // it shrinks, though the store is still over
    await storage.delete({ key: "c" });
    expect((await storage.list({ prefix: "" })).items.map((i) => i.key)).toEqual(["a", "b"]);
  });
});

describe("the host's list of models", () => {
  test("is read like any value: it waits for no other page, and writes nothing", async () => {
    const store = new FakeStore();
    const done: string[] = [];
    store.shared = {
      read: () => null, write: () => void done.push("write"),
      alone: async (work) => {
        done.push("alone");
        return work();
      },
    };
    const host = new FakeHost(store);
    await host.llm.catalog();
    expect(done).toEqual([]);
    await host.storage.set({ key: "a", value: 1 });
    expect(done).toEqual(["alone", "write"]);
  });

  test("is each caller's own copy, and the one a test set is there when the store is loaded again", async () => {
    const store = new FakeStore();
    const got = await new FakeHost(store).llm.catalog();
    got.models.length = 0;
    expect((await new FakeHost(store).llm.catalog()).models.length).toBeGreaterThan(0);
    expect((await new FakeHost(new FakeStore()).llm.catalog()).models.length).toBeGreaterThan(0);
    const set = { models: [{ modelName: "only" }], quota: { remainingCU: 7 } };
    store.model.setCatalog(set);
    expect(await new FakeHost(FakeStore.load(store.dump())).llm.catalog()).toEqual(set);
  });
});
