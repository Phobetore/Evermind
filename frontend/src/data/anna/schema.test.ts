import { describe, expect, test } from "vitest";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import { openWindow } from "./fake/window";

/** A window, with its own `kv` and `schema`, and the calls it made. */
async function windowOn(store: FakeStore) {
  const { host } = await openWindow(store);
  const kv = await import("./kv");
  const schema = await import("./schema");
  const calls: { call: Call; key: string }[] = [];
  host.beforeCall = (call, key) => void calls.push({ call, key });
  return { host, kv, schema, calls };
}

const writes = (calls: { call: Call }[]) => calls.filter((c) => c.call === "set" || c.call === "delete");

/** What a window's opening creates. */
const OPENING = ["dev/all", "meta/schema", "set/app"];

describe("the opening", () => {
  test("an unknown schema version stops every call, and nothing is written", async () => {
    const store = new FakeStore();
    const { storage } = new FakeHost(store);
    await storage.set({ key: "meta/schema", value: { version: 2 } });
    const { kv, calls } = await windowOn(store);
    const schema = { name: "DataError", kind: "schema" };
    await expect(kv.read("char/a")).rejects.toMatchObject(schema);
    await expect(kv.update("char/a", () => ({ id: "a", name: "A" }), { create: true })).rejects.toMatchObject(schema);
    await expect(kv.remove("char/a")).rejects.toMatchObject(schema);
    await expect(kv.listKeys("char/")).rejects.toMatchObject(schema);
    expect(writes(calls)).toEqual([]);
    expect((await storage.list({ prefix: "" })).items.map((i) => i.key)).toEqual(["meta/schema"]);
  });

  test("an opening stopped after its first write is finished by the next one", async () => {
    const store = new FakeStore();
    const { storage } = new FakeHost(store);
    const first = await windowOn(store);
    // The page dies as soon as its first write lands.
    first.host.afterCall = (call) => {
      if (call === "set") first.host.halt();
    };
    void first.kv.read("char/a");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(writes(first.calls)).toHaveLength(1);
    expect((await storage.list({ prefix: "" })).items).toHaveLength(1);

    const next = await windowOn(store);
    expect(await next.kv.read("char/a")).toBeNull();
    expect((await storage.list({ prefix: "" })).items.map((i) => i.key)).toEqual(OPENING);
    expect((await storage.get({ key: "meta/schema" })).value).toMatchObject({ version: 1 });
    expect((await storage.get({ key: "set/app" })).value).toMatchObject({ values: {}, default_persona: null });
  });

  test("the device's record stays well formed once it has been written", async () => {
    const store = new FakeStore();
    const first = await windowOn(store);
    expect(await first.schema.openedDevice()).toEqual({});
    await first.kv.update<Record<string, { v: string; t: number }>>("dev/all", (now) => ({
      ...now, "evermind:theme": { v: "dark", t: 1 },
    }));
    const read = await first.kv.read<Record<string, unknown>>("dev/all");
    expect(first.schema.wellFormed("dev/all", read!.value)).toBe(true);

    const next = await windowOn(store);
    expect(await next.schema.openedDevice()).toEqual({ "evermind:theme": { v: "dark", t: 1 } });
    expect((await next.kv.read("dev/all"))!.value).toEqual({ "evermind:theme": { v: "dark", t: 1 } });
  });
});

describe("the shape of a root", () => {
  test.each([
    ["meta/schema", { version: "1" }],
    ["meta/clock", { n: 5 }],
    ["meta/swept", { last: 5 }],
    ["meta/swept", { started: null }],
    ["set/app", { values: {} }],
    ["set/app", { values: [], default_persona: null }],
    ["dev/all", { "evermind:theme": { v: 1, t: 2 } }],
    ["char/a", { id: "a" }],
    ["char/a", { deleting: "yes" }],
    ["per/a", { name: "A" }],
    ["c/a", { id: "a", character_id: "b", pages: [], tail: [], last_position: 0.5, recent: [] }],
    ["c/a", { id: "a", character_id: "b", pages: {}, tail: [], last_position: 0, recent: [] }],
    ["f/a", { facts: [], rows: [], position: 0, summary: null }],
    ["f/a", { facts: [], rows: [], position: 1.5, summary: "" }],
    ["t/a", ["not", "an", "object"]],
    ["t/a", "text"],
    ["t/a", {}],
    ["t/a", { turn: "x", last: null }],
    ["t/a/stop", { reply: 1 }],
    ["t/assist/a", { client_id: "c", page: "p", text: "" }],
    ["t/assist/a", { client_id: 1, page: "p", text: "", done: false }],
    ["meta/spending", { since: null }],
    ["spend/2026-12-05/0123456789ab", { day: "2026-12-05", w: "0123456789ab", lines: [], taken: [] }],
    ["spend/2026-12-05/0123456789ab", { day: "2026-12-05", w: "0123456789ab", lines: {} }],
  ])("a root of the wrong shape is told as schema, and nothing is written: %s %j", async (key, value) => {
    const store = new FakeStore();
    const { storage } = new FakeHost(store);
    await storage.set({ key, value });
    const { kv, calls } = await windowOn(store);
    const schema = { name: "DataError", kind: "schema" };
    await expect(kv.read(key)).rejects.toMatchObject(schema);
    let runs = 0;
    await expect(kv.update(key, (now) => {
      runs++;
      return { ...(now as object), touched: true };
    })).rejects.toMatchObject(schema);
    expect(runs).toBe(0);
    expect(calls.filter((c) => c.call === "set" && c.key === key)).toEqual([]);
    expect((await storage.get({ key })).value).toEqual(value);
  });

  test.each([
    ["meta/schema", { version: 1 }],
    ["meta/clock", { n: "3f" }],
    ["meta/swept", {}],
    ["meta/swept", { last: "2026-11-12T10:00:00.000000", started: "2026-11-12T10:00:00.000000" }],
    ["set/app", { values: {}, default_persona: "p" }],
    ["dev/all", {}],
    ["char/a", { id: "a", name: "A" }],
    ["char/a", { deleting: true }],
    ["per/a", { id: "a", name: "A" }],
    ["c/a", { id: "a", character_id: "b", pages: [], tail: [], last_position: -1, recent: [] }],
    ["f/a", { facts: [], rows: [], position: 0, summary: "" }],
    ["t/a", { turn: null, last: null }],
    ["t/a", { turn: { run_id: "r" }, last: { kind: "model_empty" } }],
    ["t/a/stop", { reply: "r" }],
    ["t/assist/a", { client_id: null, page: "p", text: "", done: false }],
    ["meta/spending", { since: "2026-12-05T10:00:00.000+00:00" }],
    ["spend/2026-12-05/0123456789ab", { day: "2026-12-05", w: "0123456789ab", lines: {}, taken: [] }],
  ])("%s is well formed as %j", async (key, value) => {
    const { wellFormed } = await import("./schema");
    expect(wellFormed(key, value)).toBe(true);
  });

  test("a leaf is well formed when it is an object", async () => {
    const { wellFormed } = await import("./schema");
    for (const key of ["lore/a/0123456789ab/00", "card/a/0123456789ab/00", "m/a/0000-0123456789ab", "media/a"]) {
      expect(wellFormed(key, {})).toBe(true);
      expect(wellFormed(key, { anything: [1, "two"] })).toBe(true);
      expect(wellFormed(key, [])).toBe(false);
      expect(wellFormed(key, "text")).toBe(false);
      expect(wellFormed(key, null)).toBe(false);
    }
    const store = new FakeStore();
    await new FakeHost(store).storage.set({ key: "media/a", value: "text" });
    const { kv } = await windowOn(store);
    await expect(kv.read("media/a")).rejects.toMatchObject({ name: "DataError", kind: "schema" });
  });

  test("what is written once is a leaf, and no root is", async () => {
    const { isLeaf, keys } = await import("./schema");
    const leaves = [
      keys.lore("a", "0123456789ab", 0), keys.card("a", "0123456789ab", 0), keys.notes("a", "0123456789ab", 0),
      keys.media("a"), keys.page("a", "0000-0123456789ab"), keys.summary("a", 12, "0123456789ab"),
    ];
    const roots = [
      keys.schema, keys.clock, keys.swept, keys.settings, keys.device, keys.character("a"), keys.persona("a"),
      keys.story("a"), keys.memory("a"), keys.turn("a"), keys.turnStop("a"), keys.spending, keys.spendDay("2026-12-05", "0123456789ab"),
    ];
    for (const key of leaves) expect(isLeaf(key)).toBe(true);
    for (const key of roots) expect(isLeaf(key)).toBe(false);
  });
});
