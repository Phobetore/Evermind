import { afterEach, describe, expect, test, vi } from "vitest";
import { describeFailure, type Failure } from "@/lib/errors";
import { fakePrepare } from "./fake/media";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import { openWindow } from "./fake/window";
import { HALF_CHARACTER } from "./input";

type Hook = (call: Call, key: string) => void | Promise<void>;

/** A window, with its own modules. Opened one after the other, never at once. */
async function windowOn(store: FakeStore) {
  // Put in place for each window: a module replaced once with `vi.mock` outlives `vi.resetModules`,
  // and its `whole` would read through the storage of the first window ever opened.
  vi.doMock("./media", async (real) => ({ ...(await real<object>()), prepare: fakePrepare }));
  const { data, host } = await openWindow(store);
  const kv = await import("./kv");
  const { keys } = await import("./schema");
  const w = { data, host, kv, keys, hook: null as Hook | null };
  host.beforeCall = async (call, key) => {
    await w.hook?.(call, key);
  };
  return w;
}

/** A store whose opening keys are already written, so that no window of the test writes them. */
async function openedStore() {
  const store = new FakeStore();
  await (await windowOn(store)).kv.listKeys("per/");
  return store;
}

/** The server as a test sees it, with no window in between. */
function server(store: FakeStore) {
  const { storage } = new FakeHost(store);
  return {
    value: async <T = Record<string, unknown>>(key: string) => (await storage.get({ key })).value as T,
    put: (key: string, value: unknown) => storage.set({ key, value }),
    keys: async (prefix: string) => (await storage.list({ prefix, limit: 500 })).items.map((i) => i.key),
  };
}

const fakeClock = () => vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 12, 10) });
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

afterEach(() => vi.useRealTimers());

const PNG = () => new File(["png"], "a.png", { type: "image/png" });

const defaults = async (w: Awaited<ReturnType<typeof windowOn>>) =>
  (await w.data.personas.list()).filter((p) => p.is_default).map((p) => p.name);

describe("personas", () => {
  test("the first persona made is the default", async () => {
    const w = await windowOn(new FakeStore());
    const first = await w.data.personas.create({ name: "First", description: "", is_default: false });
    expect(first.is_default).toBe(true);
    const second = await w.data.personas.create({ name: "Second", description: "", is_default: false });
    expect(second.is_default).toBe(false);
    expect(await defaults(w)).toEqual(["First"]);
  });

  test("a persona made as default takes the mark", async () => {
    const w = await windowOn(new FakeStore());
    await w.data.personas.create({ name: "First", description: "", is_default: false });
    const marked = await w.data.personas.create({ name: "Second", description: "", is_default: true });
    expect(marked.is_default).toBe(true);
    expect(await defaults(w)).toEqual(["Second"]);
  });

  test("marking one default unmarks the others, and unmarking leaves none", async () => {
    const w = await windowOn(new FakeStore());
    await w.data.personas.create({ name: "A", description: "", is_default: false });
    const b = await w.data.personas.create({ name: "B", description: "", is_default: false });
    expect((await w.data.personas.update(b.id, { is_default: true })).is_default).toBe(true);
    expect(await defaults(w)).toEqual(["B"]);
    expect((await w.data.personas.update(b.id, { is_default: false })).is_default).toBe(false);
    expect(await defaults(w)).toEqual([]);
  });

  test("the list has the default first, then the oldest first", async () => {
    fakeClock();
    const w = await windowOn(new FakeStore());
    await w.data.personas.create({ name: "A", description: "", is_default: false });
    pass(2_000);
    await w.data.personas.create({ name: "B", description: "", is_default: false });
    pass(2_000);
    await w.data.personas.create({ name: "C", description: "", is_default: true });
    expect((await w.data.personas.list()).map((p) => p.name)).toEqual(["C", "A", "B"]);
  });

  test("a change bumps the time of the change, and a field sent as null is left alone", async () => {
    fakeClock();
    const w = await windowOn(new FakeStore());
    const made = await w.data.personas.create({ name: "A", description: "d", is_default: false });
    pass(5_000);
    const changed = await w.data.personas.update(made.id, { name: "B", description: null } as never);
    expect(changed.name).toBe("B");
    expect(changed.description).toBe("d");
    expect(changed.updated_at > made.updated_at).toBe(true);
  });

  test("after the default is deleted, a new persona is not promoted", async () => {
    const w = await windowOn(new FakeStore());
    const a = await w.data.personas.create({ name: "A", description: "", is_default: false });
    await w.data.personas.create({ name: "B", description: "", is_default: false });
    await w.data.personas.remove(a.id);
    expect(await defaults(w)).toEqual([]);
    const c = await w.data.personas.create({ name: "C", description: "", is_default: false });
    expect(c.is_default).toBe(false);
    expect(await defaults(w)).toEqual([]);
  });

  test("an unknown persona is not found", async () => {
    const w = await windowOn(new FakeStore());
    const missing = { name: "DataError", kind: "not_found", resource: "persona" };
    await expect(w.data.personas.update("nope", { name: "x" })).rejects.toMatchObject(missing);
    await expect(w.data.personas.remove("nope")).rejects.toMatchObject(missing);
    await expect(w.data.personas.uploadAvatar("nope", PNG())).rejects.toMatchObject(missing);
  });

  test("a text with a lone surrogate is refused, and so is a name out of bounds", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await expect(
      w.data.personas.create({ name: "a", description: "\ud800", is_default: false }),
    ).rejects.toMatchObject({ name: "DataError", status: 422, message: HALF_CHARACTER });
    for (const name of ["", "n".repeat(201)]) {
      await expect(w.data.personas.create({ name, description: "", is_default: false })).rejects.toMatchObject({
        name: "DataError", status: 422,
      });
    }
    expect(await server(store).keys("per/")).toEqual([]);
  });

  test("a persona too large to be kept is refused as a persona, and nothing is written", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const tooLarge = { name: "DataError", kind: "value_too_large", resource: "persona" };
    const refused = await w.data.personas
      .create({ name: "Big", description: "d".repeat(300_000), is_default: true })
      .catch((error: unknown) => error);
    expect(refused).toMatchObject(tooLarge);
    // The person is told so in a sentence of its own, which says what to shorten.
    expect(describeFailure(refused as Failure, (key) => key)).toBe("errors.tooLargeToKeep.persona");
    expect(await server(store).keys("per/")).toEqual([]);
    // Refused before its mark: no default names it.
    expect((await server(store).value<{ default_persona: unknown }>(w.keys.settings)).default_persona).toBeNull();
    const made = await w.data.personas.create({ name: "Small", description: "s", is_default: false });
    await expect(w.data.personas.update(made.id, { description: "d".repeat(300_000) })).rejects.toMatchObject(tooLarge);
    expect((await server(store).value<{ description: string }>(w.keys.persona(made.id))).description).toBe("s");
  });

  test("two windows making the first persona leave exactly one default", async () => {
    const store = await openedStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    let once = false;
    a.hook = async (call, key) => {
      if (call !== "set" || key !== a.keys.settings || once) return;
      once = true;
      await b.data.personas.create({ name: "B", description: "", is_default: false });
    };
    await a.data.personas.create({ name: "A", description: "", is_default: false });
    expect(await defaults(a)).toHaveLength(1);
  });

  test("two windows marking two personas leave exactly one default", async () => {
    const store = await openedStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    const x = await a.data.personas.create({ name: "X", description: "", is_default: false });
    const y = await a.data.personas.create({ name: "Y", description: "", is_default: false });
    let once = false;
    a.hook = async (call, key) => {
      if (call !== "set" || key !== a.keys.settings || once) return;
      once = true;
      await b.data.personas.update(y.id, { is_default: true });
    };
    await a.data.personas.update(x.id, { is_default: true });
    expect(await defaults(a)).toEqual(["X"]);
  });

  test("a persona whose creation halted after its mark leaves no default", async () => {
    const store = await openedStore();
    const a = await windowOn(store);
    let stopped!: () => void;
    const halted = new Promise<void>((resolve) => (stopped = resolve));
    a.host.afterCall = (call, key) => {
      if (call === "set" && key === a.keys.settings) {
        a.host.halt();
        stopped();
      }
    };
    void a.data.personas.create({ name: "A", description: "", is_default: false });
    await halted;
    const b = await windowOn(store);
    expect(await b.data.personas.list()).toEqual([]);
    const made = await b.data.personas.create({ name: "B", description: "", is_default: false });
    expect(made.is_default).toBe(true);
    expect(await defaults(b)).toEqual(["B"]);
  });

  test("a persona read back always has a name and a description", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await server(store).put(w.keys.persona("p".repeat(32)), { id: "p".repeat(32), name: "Hand" });
    const [read] = await w.data.personas.list();
    expect(read.name).toBe("Hand");
    expect(read.description).toBe("");
    expect(read.avatar_url).toBeNull();
    expect(read.is_default).toBe(false);
  });

  test("a replaced portrait of a persona leaves no image behind, and a deleted persona takes its image", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.personas.create({ name: "A", description: "", is_default: false });
    await w.data.personas.uploadAvatar(made.id, PNG());
    const portrayed = await w.data.personas.uploadAvatar(made.id, PNG());
    expect(portrayed.avatar_url).toBe(`data:image/webp;base64,${"A".repeat(1000)}`);
    await w.kv.idle();
    expect(await server(store).keys("media/")).toHaveLength(1);
    await w.data.personas.remove(made.id);
    await w.kv.idle();
    expect(await server(store).keys("media/")).toEqual([]);
    expect(await server(store).keys("per/")).toEqual([]);
    expect((await server(store).value<{ default_persona: unknown }>(w.keys.settings)).default_persona).toBeNull();
  });

  test("a persona's image gets a name of its own at every attempt, and the names of the attempts that did not land are gone", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.personas.create({ name: "A", description: "", is_default: false });
    const sent: string[] = [];
    w.hook = async (call, key) => {
      if (call !== "set" || !key.startsWith("media/")) return;
      sent.push(key);
      if (sent.length !== 1) return;
      // While the first attempt's image goes out, another window changes the persona: that attempt
      // loses its race, and the next one is made on a fresh read.
      const root = await server(store).value<Record<string, unknown>>(w.keys.persona(made.id));
      await server(store).put(w.keys.persona(made.id), { ...root, description: "elsewhere" });
    };
    const portrayed = await w.data.personas.uploadAvatar(made.id, PNG());
    await w.kv.idle();
    expect(portrayed.description).toBe("elsewhere");
    expect(sent).toHaveLength(2);
    expect(sent[1]).not.toBe(sent[0]);
    const root = await server(store).value<{ avatar: { media: string } }>(w.keys.persona(made.id));
    expect(w.keys.media(root.avatar.media)).toBe(sent[1]);
    expect(await server(store).keys("media/")).toEqual([sent[1]]);
  });
});
