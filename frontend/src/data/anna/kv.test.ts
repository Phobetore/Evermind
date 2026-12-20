import { afterEach, describe, expect, test, vi } from "vitest";
import { DataError } from "../errors";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import { openWindow } from "./fake/window";
import type { Leaf } from "./kv";

type Hook = (call: Call, key: string) => void | Promise<void>;

/** A window, with its own `kv` and the calls it made. Opened one after the other, never at once. */
async function windowOn(store: FakeStore) {
  const { host } = await openWindow(store);
  const kv = await import("./kv");
  const { keys } = await import("./schema");
  const calls: { call: Call; key: string }[] = [];
  const w = { host, kv, keys, calls, hook: null as Hook | null };
  host.beforeCall = async (call, key) => {
    calls.push({ call, key });
    await w.hook?.(call, key);
  };
  return w;
}

type Win = Awaited<ReturnType<typeof windowOn>>;

const count = (w: Win, call: Call, key: string | RegExp) =>
  w.calls.filter((c) => c.call === call && (typeof key === "string" ? c.key === key : key.test(c.key))).length;

/** The server as a test sees it, with no window in between. */
function server(store: FakeStore) {
  const { storage } = new FakeHost(store);
  return {
    storage,
    value: async <T = Record<string, unknown>>(key: string) => (await storage.get({ key })).value as T,
    has: async (key: string) => (await storage.get({ key })).exists,
    keys: async (prefix: string) => {
      const out: string[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await storage.list({ prefix, cursor, limit: 500 });
        out.push(...page.items.map((i) => i.key));
        if (!page.next_cursor) return out;
        cursor = page.next_cursor;
      }
    },
  };
}

/** The clock the platform and the edition read; the pauses between attempts stay real. */
const fakeClock = () => vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 12, 10) });
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** The timers the page sets from here on, each waiting what `really` says instead of what it asked. */
function timers(really: (ms: number) => number) {
  const real = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms = 0) =>
    real(run, really(ms))) as typeof setTimeout);
}

/** The pauses between attempts (200 ms to 2 s), not waited for. Gives back those it saw. */
function pauses(): number[] {
  const seen: number[] = [];
  timers((ms) => {
    if (ms < 200 || ms > 2_000) return ms;
    seen.push(ms);
    return 0;
  });
  return seen;
}

/** The twenty minutes after which a call nobody answered is given up, passed in 50 ms. */
const impatient = () => timers((ms) => (ms === 20 * MINUTE ? 50 : ms));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Failure = { name?: string; kind?: string; code?: string; message?: string } | null;

/** What a call was refused with, or null when it was not. */
const failureOf = (call: Promise<unknown>): Promise<Failure> => call.then(() => null, (e: unknown) => e as Failure);

/** What a promise came to, or "pending" after `ms`. */
const outcome = <T>(promise: Promise<T>, ms = 300) =>
  Promise.race([
    promise.then((ok) => ({ ok }), (error: unknown) => ({ error })),
    wait(ms).then(() => "pending" as const),
  ]);

/** A promise held closed until `open` is called. */
const gate = () => {
  let open!: () => void;
  const closed = new Promise<void>((resolve) => (open = resolve));
  return { closed, open };
};

/** How many reads of the page reach the wire together when forty-five are asked for at once: forty
 *  when every place the page's earlier calls took was given back. */
async function placesLeft(w: Win): Promise<number> {
  const link = gate();
  const before = w.hook;
  w.hook = async (call, key) => {
    if (call === "get" && key.startsWith("probe/")) await link.closed;
  };
  const from = w.calls.length;
  const reads = Array.from({ length: 45 }, (_, i) => w.kv.read(`probe/${w.kv.unique()}${i}`));
  await wait(40);
  const onTheWire = w.calls.slice(from).filter((c) => c.call === "get" && c.key.startsWith("probe/")).length;
  link.open();
  await Promise.all(reads);
  w.hook = before;
  return onTheWire;
}

type Doc = { n: number; leaf?: string; list?: string[]; marks?: string[] };

/** A change that writes one leaf and names it. */
const withLeaf = (w: Win, runs: { n: number } = { n: 0 }) => async (now: Doc | null, leaf: Leaf) => {
  runs.n++;
  const name = `m/k/${w.kv.unique()}`;
  await leaf(name, { at: runs.n });
  return { ...(now ?? { n: 0 }), n: (now?.n ?? 0) + 1, leaf: name };
};

type Card = { id: string; name: string; card: { set: string; count: number }; avatar: string };

/** A card kept in slices, and its image: the leaves a creation sends before its root. */
const newCard = (w: Win, id: string, slices: number, size = 1_000) => async (now: Card | null, leaf: Leaf) => {
  if (now) return undefined;
  const set = w.kv.unique();
  const media = w.kv.id32();
  await w.kv.inBatches([
    ...Array.from({ length: slices }, (_, i) => () => leaf(w.keys.card(id, set, i), { text: "x".repeat(size) })),
    () => leaf(w.keys.media(media), { type: "image/webp", data: "A".repeat(1_000) }),
  ]);
  return { id, name: "C", card: { set, count: slices }, avatar: media };
};

const namedBy = (w: Win, card: Card) => [
  ...Array.from({ length: card.card.count }, (_, i) => w.keys.card(card.id, card.card.set, i)),
  w.keys.media(card.avatar),
];

const isLeaf = /^(card|media)\//;

/** The sweep, by hand: every leaf over a day old that no card names. */
async function sweepByHand(w: Win) {
  const named = new Set<string>();
  for (const { value } of await w.kv.readAll<Card>("char/")) for (const key of namedBy(w, value)) named.add(key);
  const leaves = [...(await w.kv.listKeys("card/")), ...(await w.kv.listKeys("media/"))];
  const old = (at: string | null) => at !== null && Date.now() - Date.parse(`${at.slice(0, 23)}Z`) > DAY;
  for (const item of leaves) if (old(item.updated_at) && !named.has(item.key)) await w.kv.remove(item.key);
}

describe("races", () => {
  test("update keeps a change made by another window between its read and its write", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0, list: ["first"] }), { create: true });
    let once = false;
    a.hook = async (call, key) => {
      if (call !== "set" || key !== "doc/k" || once) return;
      once = true;
      await b.kv.update<Doc>("doc/k", (now) => ({ ...now!, list: [...now!.list!, "b"] }));
    };
    await a.kv.update<Doc>("doc/k", (now) => ({ ...now!, list: [...now!.list!, "a"] }));
    expect((await server(store).value<Doc>("doc/k")).list).toEqual(["first", "b", "a"]);
  });

  test("after a lost race the change runs again on the new state, and the leaves of the lost attempt are gone", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    let once = false;
    a.hook = async (call, key) => {
      if (call !== "set" || key !== "doc/k" || once) return;
      once = true;
      await b.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: 10 }));
    };
    const runs = { n: 0 };
    await a.kv.update<Doc>("doc/k", withLeaf(a, runs));
    const kept = await server(store).value<Doc>("doc/k");
    expect(runs.n).toBe(2);
    expect(kept.n).toBe(11);
    expect(await server(store).keys("m/")).toEqual([kept.leaf]);
  });

  test("update gives up after six lost races, as a conflict", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const elsewhere = server(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    let other = 100;
    a.hook = async (call, key) => {
      if (call === "set" && key === "doc/k") await elsewhere.storage.set({ key, value: { n: other++ } });
    };
    a.calls.length = 0;
    await expect(a.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: now!.n + 1 })))
      .rejects.toMatchObject({ name: "DataError", kind: "conflict" });
    expect(count(a, "set", "doc/k")).toBe(6);
  });

  test("two updates of one key from one page never race each other", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    a.calls.length = 0;
    const add = (now: Doc | null) => ({ ...now!, n: now!.n + 1 });
    await Promise.all([a.kv.update("doc/k", add), a.kv.update("doc/k", add)]);
    expect((await server(store).value<Doc>("doc/k")).n).toBe(2);
    expect(count(a, "set", "doc/k")).toBe(2);
  });

  test("a set then a remove of one key leave no key", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await Promise.all([a.kv.update("doc/k", () => ({ n: 1 }), { create: true }), a.kv.remove("doc/k")]);
    expect(await server(store).has("doc/k")).toBe(false);
  });
});

describe("an unknown outcome", () => {
  test("a write that will not wait longer for its turn is refused with nothing of it sent, and those behind it keep theirs", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0, list: [] }), { create: true });
    const link = gate();
    a.hook = (call) => (call === "set" ? link.closed : undefined);
    const add = (what: string, turn?: number) => a.kv.update<Doc>("doc/k", (now) => ({ ...now!, list: [...now!.list!, what] }), { turn });
    const first = add("first");
    await vi.waitFor(() => expect(count(a, "set", "doc/k")).toBe(2));
    const [given, removal] = await Promise.all([failureOf(add("given up", 30)), failureOf(a.kv.remove("doc/k", { turn: 30 }))]);
    for (const failure of [given, removal]) {
      expect(failure).toBeInstanceOf(a.kv.NotSent);
      expect(failure).toMatchObject({ kind: "network" });
    }
    const behind = add("behind");
    const patient = add("patient", 5_000);
    // Nobody goes before the first is over, though two that were ahead of them left.
    await wait(40);
    expect(count(a, "set", "doc/k")).toBe(2);
    link.open();
    await Promise.all([first, behind, patient]);
    expect((await server(store).value<Doc>("doc/k")).list).toEqual(["first", "behind", "patient"]);
    expect(count(a, "delete", "doc/k")).toBe(0);
    // One alone waits for nobody, however little it would.
    a.hook = null;
    await add("alone", 0);
    expect((await server(store).value<Doc>("doc/k")).list).toHaveLength(4);
  });

  test("a write whose answer was lost is found done at the next read: the change is not run again, and its leaves are checked", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const elsewhere = server(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    const runs = { n: 0 };
    let written = "";
    a.hook = (call, key) => {
      if (call !== "set") return;
      if (key.startsWith("m/")) written = key;
      if (key === "doc/k") {
        a.hook = null;
        a.host.failNext("set", "transport", { applied: true });
      }
    };
    a.host.afterCall = async (call, key) => {
      // Swept while nobody knew whether its root was written.
      if (call === "set" && key === "doc/k") await elsewhere.storage.delete({ key: written });
    };
    const done = await a.kv.update<Doc>("doc/k", withLeaf(a, runs));
    expect(runs.n).toBe(1);
    expect(done).toMatchObject({ changed: true, after: { n: 1, leaf: written } });
    expect((await elsewhere.value<Doc>("doc/k")).n).toBe(1);
    expect(await elsewhere.has(written)).toBe(true);
  });

  test("a write that never got through is run again and lands once", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    a.hook = (call, key) => {
      if (call !== "set" || key !== "doc/k") return;
      a.hook = null;
      a.host.failNext("set", "transport");
    };
    const runs = { n: 0 };
    await a.kv.update<Doc>("doc/k", withLeaf(a, runs));
    const kept = await server(store).value<Doc>("doc/k");
    expect(runs.n).toBe(2);
    expect(kept.n).toBe(1);
    // The leaf of the attempt that never got through is named by nothing: it went.
    expect(await server(store).keys("m/")).toEqual([kept.leaf]);
  });

  test("a write whose outcome is unknown deletes no leaf", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    let lost = false;
    a.hook = (call, key) => {
      if (call === "set" && key === "doc/k") {
        lost = true;
        a.host.failNext("set", "transport");
      }
      // The page dies before it learns anything more.
      if (call === "get" && key === "doc/k" && lost) a.host.halt();
    };
    a.calls.length = 0;
    void a.kv.update<Doc>("doc/k", withLeaf(a));
    await wait(500);
    expect(lost).toBe(true);
    expect(count(a, "delete", /.*/)).toBe(0);
    expect(await server(store).keys("m/")).toHaveLength(1);
  });

  test("ten seconds after an unknown outcome, update stops with network and writes nothing", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    let lost = false;
    a.hook = (call, key) => {
      if (call === "set" && key === "doc/k") {
        lost = true;
        a.host.failNext("set", "transport");
      }
      if (call === "get" && key === "doc/k" && lost) pass(11_000);
    };
    a.calls.length = 0;
    await expect(a.kv.update<Doc>("doc/k", withLeaf(a))).rejects.toMatchObject({ name: "DataError", kind: "network" });
    expect(count(a, "set", "doc/k")).toBe(1);
    expect(count(a, "delete", /.*/)).toBe(0);
    expect((await server(store).value<Doc>("doc/k")).n).toBe(0);
    // Its leaf stays for the sweep: nobody knows whether a root names it.
    expect(await server(store).keys("m/")).toHaveLength(1);
  });

  test("a write that never gets through, six times, is told as network", { timeout: 20_000 }, async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    a.hook = (call, key) => {
      if (call === "set" && key === "doc/k") a.host.failNext("set", "transport");
    };
    a.calls.length = 0;
    await expect(a.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: now!.n + 1 })))
      .rejects.toMatchObject({ name: "DataError", kind: "network" });
    expect(count(a, "set", "doc/k")).toBe(6);
    expect((await server(store).value<Doc>("doc/k")).n).toBe(0);
  });

  test("a change that would throw on its own effect is not run on it", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0, marks: [] }), { create: true });
    a.hook = (call, key) => {
      if (call !== "set" || key !== "doc/k") return;
      a.hook = null;
      a.host.failNext("set", "transport", { applied: true });
    };
    let runs = 0;
    const done = await a.kv.update<Doc>("doc/k", (now) => {
      runs++;
      if (now!.marks!.includes("m")) throw new DataError("Already marked.", { kind: "conflict" });
      return { ...now!, marks: [...now!.marks!, "m"] };
    });
    expect(runs).toBe(1);
    expect(done.changed).toBe(true);
    expect((await server(store).value<Doc>("doc/k")).marks).toEqual(["m"]);
  });

  test("a write whose answer was lost is still found done after another window wrote the root", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0, list: [] }), { create: true });
    a.hook = (call, key) => {
      if (call !== "set" || key !== "doc/k") return;
      a.hook = null;
      a.host.failNext("set", "transport", { applied: true });
    };
    a.host.afterCall = async (call, key) => {
      if (call !== "set" || key !== "doc/k") return;
      a.host.afterCall = null;
      await b.kv.update<Doc>("doc/k", (now) => ({ ...now!, list: [...now!.list!, "b"] }));
    };
    let runs = 0;
    const done = await a.kv.update<Doc>("doc/k", (now) => {
      runs++;
      return { ...now!, n: now!.n + 1 };
    });
    expect(runs).toBe(1);
    expect(done).toMatchObject({ changed: true, after: { n: 1 } });
    expect(await server(store).value<Doc>("doc/k")).toMatchObject({ n: 1, list: ["b"] });
  });

  /** A write of `doc/k` that lands and whose answer is lost, followed by `writes` changes made in
   *  another window before the page can look for it. */
  const lostThenWrittenElsewhere = async (writes: number) => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    a.hook = (call, key) => {
      if (call !== "set" || key !== "doc/k") return;
      a.hook = null;
      a.host.failNext("set", "transport", { applied: true });
    };
    a.host.afterCall = async (call, key) => {
      if (call !== "set" || key !== "doc/k") return;
      a.host.afterCall = null;
      for (let i = 0; i < writes; i++) await b.kv.update<Doc>("doc/k", (now) => ({ ...now!, marks: [...(now!.marks ?? []), "b"] }));
    };
    let runs = 0;
    const failure = await failureOf(a.kv.update<Doc>("doc/k", (now) => {
      runs++;
      return { ...now!, n: now!.n + 1 };
    }));
    return { store, b, runs, failure };
  };

  test("a write whose answer was lost is still found done after fifteen writes elsewhere, and the list of writes never holds more than sixteen", async () => {
    const { store, b, runs, failure } = await lostThenWrittenElsewhere(15);
    expect(failure).toBeNull();
    expect(runs).toBe(1);
    expect((await server(store).value<Doc>("doc/k")).n).toBe(1);
    for (let i = 0; i < 5; i++) await b.kv.update<Doc>("doc/k", (now) => ({ ...now!, marks: [...now!.marks!, "more"] }));
    expect((await server(store).value<{ _ops: string[] }>("doc/k"))._ops).toHaveLength(16);
  });

  test("a write that takes something away can be told to weigh no more than what it replaces: the oldest names of the list make room for its own", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    type Named = { name: string | null; _ops?: string[] };
    await a.kv.update<Named>("doc/k", () => ({ name: "Ana" }), { create: true });
    for (const name of ["Ana II", "Bo"]) await a.kv.update<Named>("doc/k", () => ({ name }));
    const before = await server(store).value<Named>("doc/k");
    store.quota = store.total();
    // It frees nothing to speak of, and its own name in the list would make it heavier.
    expect(await failureOf(a.kv.update<Named>("doc/k", () => ({ name: null })))).toMatchObject({ kind: "storage_full" });
    expect((await a.kv.update<Named>("doc/k", () => ({ name: null }), { lighter: true })).changed).toBe(true);
    const after = await server(store).value<Named>("doc/k");
    expect(after.name).toBeNull();
    expect(after._ops).toHaveLength(3);
    expect(after._ops!.slice(0, 2)).toEqual(before._ops!.slice(1));
    expect(store.total()).toBeLessThanOrEqual(store.quota!);
  });

  test("it gives up as many as it takes, its own never, and what its sums weigh counts with it", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    type Doc2 = { n: string; _ops?: string[] };
    await a.kv.update<Doc2>("doc/k", () => ({ n: "0" }), { create: true });
    for (let n = 1; n < 6; n++) await a.kv.update<Doc2>("doc/k", () => ({ n: String(n) }));
    const opsAfter = async (n: string, meta?: (value: Doc2) => { x: string }) => {
      await a.kv.update<Doc2>("doc/k", () => ({ n }), { lighter: true, meta });
      return (await server(store).value<Doc2>("doc/k"))._ops!.length;
    };
    // Twenty bytes more, and its own name: two names and a place less.
    expect(await opsAfter("x".repeat(21))).toBe(4);
    // As heavy as it was, but for its sums: one name for its own, another for them.
    expect(await opsAfter("y".repeat(21), ({ n }) => ({ x: n.startsWith("y") ? "0123456789" : "" }))).toBe(3);
    expect(await opsAfter("z".repeat(400))).toBe(1);
  });

  test("after sixteen writes elsewhere the list of writes no longer tells: the change is not run again, and the call says network", async () => {
    const { store, runs, failure } = await lostThenWrittenElsewhere(16);
    expect(failure).toMatchObject({ name: "DataError", kind: "network" });
    expect(runs).toBe(1);
    // Asked for once, made once.
    expect((await server(store).value<Doc>("doc/k")).n).toBe(1);
  });

  test("a write that never got through is run again and lands, however full the root's list of writes is", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    for (let i = 1; i <= 20; i++) await a.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: i }));
    a.hook = (call, key) => {
      if (call !== "set" || key !== "doc/k") return;
      a.hook = null;
      a.host.failNext("set", "transport");
    };
    let runs = 0;
    const done = await a.kv.update<Doc>("doc/k", (now) => {
      runs++;
      return { ...now!, n: now!.n + 1 };
    });
    // The list still holds the write this one was built on: it would hold this one too.
    expect(runs).toBe(2);
    expect(done).toMatchObject({ changed: true, after: { n: 21 } });
    expect((await server(store).value<Doc>("doc/k")).n).toBe(21);
  });

  test("two attempts unanswered, the second one landed: its leaf is kept, the first one's is gone, and the change is not run a third time", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    let sets = 0;
    a.hook = (call, key) => {
      if (call !== "set" || key !== "doc/k") return;
      sets++;
      if (sets === 1) a.host.failNext("set", "transport");
      if (sets === 2) a.host.failNext("set", "transport", { applied: true });
    };
    pauses();
    const runs = { n: 0 };
    const done = await a.kv.update<Doc>("doc/k", withLeaf(a, runs));
    const kept = await server(store).value<Doc>("doc/k");
    expect(runs.n).toBe(2);
    expect(kept.n).toBe(1);
    expect(done.after?.leaf).toBe(kept.leaf);
    expect(await server(store).keys("m/")).toEqual([kept.leaf]);
  });

  /** An image is named before the update that writes it, so its key is the same at every attempt. */
  const avatar = (image: string) => async (now: Doc | null, leaf: Leaf) => {
    await leaf(image, { type: "image/webp", data: "AAAA" });
    return { ...now!, leaf: image };
  };

  test("a leaf named before the update is still there when the attempt that lands follows one that never got through", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    const image = a.keys.media(a.kv.id32());
    a.hook = (call, key) => {
      if (call !== "set" || key !== "doc/k") return;
      a.hook = null;
      a.host.failNext("set", "transport");
    };
    a.calls.length = 0;
    const done = await a.kv.update<Doc>("doc/k", avatar(image));
    expect(done.changed).toBe(true);
    expect(count(a, "set", "doc/k")).toBe(2);
    expect((await server(store).value<Doc>("doc/k")).leaf).toBe(image);
    expect(await server(store).has(image)).toBe(true);
  });

  test("a leaf named before the update is still there when the second of two unanswered attempts is the one that landed", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    const image = a.keys.media(a.kv.id32());
    let sets = 0;
    a.hook = (call, key) => {
      if (call !== "set" || key !== "doc/k") return;
      sets++;
      if (sets === 1) a.host.failNext("set", "transport");
      if (sets === 2) a.host.failNext("set", "transport", { applied: true });
    };
    pauses();
    const done = await a.kv.update<Doc>("doc/k", avatar(image));
    expect(done.changed).toBe(true);
    expect((await server(store).value<Doc>("doc/k")).leaf).toBe(image);
    expect(await server(store).has(image)).toBe(true);
  });

  test("an attempt nobody heard back from, which lands just before the last one loses its race: told as network, and the leaf its root names stays", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const elsewhere = server(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    const send = a.host.storage.set;
    let sets = 0;
    let other = 100;
    let onItsWay: Parameters<typeof send>[0] | null = null;
    a.host.storage.set = async (args) => {
      if (args.key !== "doc/k") return send(args);
      sets++;
      // Four lost races; the fifth write leaves and nobody hears back; it lands just before the sixth.
      if (sets <= 4) await elsewhere.storage.set({ key: "doc/k", value: { n: other++ } });
      if (sets === 5) {
        onItsWay = structuredClone(args);
        throw new Error("The connection was lost.");
      }
      if (sets === 6) await elsewhere.storage.set(onItsWay!);
      return send(args);
    };
    pauses();
    const failure = await failureOf(a.kv.update<Doc>("doc/k", avatar("m/k/named-before")));
    expect(sets).toBe(6);
    // Not "nothing was saved, try again": the change was made.
    expect(failure).toMatchObject({ name: "DataError", kind: "network" });
    expect(await elsewhere.value<Doc>("doc/k")).toMatchObject({ n: 103, leaf: "m/k/named-before" });
    expect(await elsewhere.has("m/k/named-before")).toBe(true);
  });

  /** Every write of `doc/k` gets no answer and never lands; each read that follows finds the clock
   *  `later` ms further. Gives back how many times the root was sent. */
  const unansweredEvery = async (later: number) => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    let lost = false;
    a.hook = (call, key) => {
      if (call === "set" && key === "doc/k") {
        lost = true;
        a.host.failNext("set", "transport");
      }
      if (call === "get" && key === "doc/k" && lost) pass(later);
    };
    a.calls.length = 0;
    pauses();
    const failure = await failureOf(a.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: now!.n + 1 })));
    return { failure, sent: count(a, "set", "doc/k") };
  };

  test("the ten seconds count from the oldest unanswered attempt", async () => {
    // Attempts at 0 s, 4 s and 8 s; at 12 s the first one is over ten seconds old.
    const { failure, sent } = await unansweredEvery(4_000);
    expect(failure).toMatchObject({ name: "DataError", kind: "network" });
    expect(sent).toBe(3);
  });

  test("nine seconds after an unknown outcome, the write is played again", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    let lost = false;
    a.hook = (call, key) => {
      if (call === "set" && key === "doc/k" && !lost) {
        lost = true;
        a.host.failNext("set", "transport");
        return;
      }
      if (call === "get" && key === "doc/k" && lost) pass(9_000);
    };
    const done = await a.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: now!.n + 1 }));
    expect(done.changed).toBe(true);
    expect((await server(store).value<Doc>("doc/k")).n).toBe(1);
  });

  test("a write that landed is found done however long its lost answer took", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    let lost = false;
    a.hook = (call, key) => {
      if (call === "set" && key === "doc/k" && !lost) {
        lost = true;
        a.host.failNext("set", "transport", { applied: true });
        return;
      }
      if (call === "get" && key === "doc/k" && lost) pass(11_000);
    };
    const done = await a.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: now!.n + 1 }));
    expect(done).toMatchObject({ changed: true, after: { n: 1 } });
    expect((await server(store).value<Doc>("doc/k")).n).toBe(1);
  });

  test("after a write whose answer was lost, a read refused six times is told as network, not as a refusal", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    let lost = false;
    a.hook = (call, key) => {
      if (key !== "doc/k") return;
      if (call === "set" && !lost) {
        lost = true;
        a.host.failNext("set", "transport", { applied: true });
      } else if (call === "get" && lost) a.host.failNext("get", "rate_limited");
    };
    pauses();
    const failure = await failureOf(a.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: now!.n + 1 })));
    // The write was made: "the storage refused, try again in a minute" would be false.
    expect((await server(store).value<Doc>("doc/k")).n).toBe(1);
    expect(failure).toMatchObject({ name: "DataError", kind: "network" });
  });

  // The first attempt's write leaves and nobody hears back; the next attempt meets a refusal of its
  // own; then the first write lands. Whatever the refusal, the change was made.
  for (const exit of ["a leaf refused for room", "a value too large", "nothing left to change", "a root refused for room"]) {
    test(`a refusal met while an earlier attempt is unanswered is told as network: ${exit}`, async () => {
      const store = new FakeStore();
      const a = await windowOn(store);
      const elsewhere = server(store);
      await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
      const send = a.host.storage.set;
      let roots = 0;
      let onItsWay: Parameters<typeof send>[0] | null = null;
      a.host.storage.set = async (args) => {
        if (args.key === "doc/k" && ++roots === 1) {
          onItsWay = structuredClone(args);
          throw new Error("The connection was lost.");
        }
        const second = onItsWay !== null;
        if (second && exit === "a leaf refused for room" && args.key.startsWith("m/")) a.host.failNext("set", "quota_exceeded");
        if (second && exit === "a root refused for room" && args.key === "doc/k") a.host.failNext("set", "quota_exceeded");
        return send(args);
      };
      pauses();
      let runs = 0;
      const failure = await failureOf(a.kv.update<Record<string, unknown>>("doc/k", async (now, leaf) => {
        runs++;
        if (runs === 2 && exit === "nothing left to change") return undefined;
        const name = `m/k/${a.kv.unique()}`;
        await leaf(name, { text: "a page" });
        const pad = runs === 2 && exit === "a value too large" ? { pad: "x".repeat(a.kv.MAX_VALUE) } : {};
        return { ...now!, n: (now!.n as number) + 1, leaf: name, ...pad };
      }));
      // The first write lands.
      await elsewhere.storage.set(onItsWay!);
      const kept = await elsewhere.value<Doc>("doc/k");
      expect(kept.n).toBe(1);
      expect(await elsewhere.has(kept.leaf!)).toBe(true);
      // "Your storage is full", "too large", "nothing changed": each would be false.
      expect(failure).toMatchObject({ name: "DataError", kind: "network" });
    });
  }

  // The same rule at the exits the four tests above do not reach: a root that is gone (step 3),
  // what the change throws that is not a DataError (step 4), what JSON or `meta` throw (step 6), a
  // known code that goes out as it is elsewhere (step 10). Only a fault of the code is told as it is.
  type Person = { id: string; name: string; n: number; leaf?: string };
  const again = async (now: Person | null, leaf: Leaf, w: Win) => {
    const name = `m/p1/${w.kv.unique()}`;
    await leaf(name, { text: "a page" });
    return { ...now!, n: now!.n + 1, leaf: name };
  };
  const NETWORK = { name: "DataError", kind: "network" };
  const exits: {
    name: string;
    /** What the second run of the change does. */
    second: (now: Person | null, leaf: Leaf, w: Win) => Promise<Person | undefined> | Person | undefined;
    /** Done once the first write is on its way. */
    then?: (w: Win, elsewhere: ReturnType<typeof server>) => void | Promise<void>;
    meta?: (run: () => number) => (value: Person) => Record<string, string>;
    /** The first write was applied, its answer alone lost, before the call went on. */
    applied?: boolean;
    said: Record<string, unknown>;
    /** The root in the end is not the first write's. */
    rootGone?: boolean;
  }[] = [
    { name: "step 3: the root is gone and was not to be created, the change gives back nothing", applied: true,
      then: async (_w, elsewhere) => { await elsewhere.storage.delete({ key: "per/p1" }); }, second: () => undefined, said: NETWORK, rootGone: true },
    { name: "step 3: the root is gone and was not to be created, the change throws not_found", applied: true,
      then: async (_w, elsewhere) => { await elsewhere.storage.delete({ key: "per/p1" }); },
      second: (now) => { if (!now) throw new DataError("No such person.", { kind: "not_found" }); return now; },
      said: NETWORK, rootGone: true },
    // What was met is kept as the cause, for whoever looks into it.
    { name: "step 4: the change throws a TypeError", second: () => { throw new TypeError("now.list is not iterable"); }, said: { ...NETWORK, cause: expect.any(TypeError) } },
    { name: "step 4: the change throws Missing, twice", second: (_now, _leaf, w) => { throw new w.kv.Missing("a page is missing"); }, said: NETWORK },
    { name: "step 6: a value JSON cannot write (BigInt)", second: async (now, leaf, w) => ({ ...(await again(now, leaf, w)), n: BigInt(2) as unknown as number }), said: NETWORK },
    { name: "step 6: a meta that throws", second: again, meta: (run) => () => { if (run() > 1) throw new Error("meta failed"); return {}; }, said: NETWORK },
    { name: "step 10: the root refused with a code that goes out as it is (invalid_path)", second: again,
      then: (w) => {
        let left = 1;
        w.hook = (call, key) => {
          if (call === "set" && key === "per/p1" && left-- > 0) w.host.failNext("set", "invalid_path");
        };
      },
      said: NETWORK },
    // A fault of the code says nothing of the storage: it goes out as it is.
    { name: "step 6: what is not an object, a fault of the code, told as it is", second: () => null as unknown as Person, said: { name: "Error" } },
  ];
  for (const exit of exits) {
    test(`while an earlier attempt is unanswered, ${exit.name}: told as ${exit.said.name === "Error" ? "it is" : "network"}`, async () => {
      fakeClock();
      const store = new FakeStore();
      const a = await windowOn(store);
      const elsewhere = server(store);
      await a.kv.update<Person>("per/p1", () => ({ id: "p1", name: "Ada", n: 0 }), { create: true });
      const send = a.host.storage.set;
      let roots = 0;
      let onItsWay: Parameters<typeof send>[0] | null = null;
      a.host.storage.set = async (args) => {
        if (args.key === "per/p1" && ++roots === 1) {
          onItsWay = structuredClone(args);
          if (exit.applied) await elsewhere.storage.set(onItsWay);
          await exit.then?.(a, elsewhere);
          throw new Error("The connection was lost.");
        }
        return send(args);
      };
      pauses();
      let runs = 0;
      const firstLeaf: string[] = [];
      const failure = await failureOf(a.kv.update<Person>("per/p1", async (now, leaf) => {
        runs++;
        if (runs > 1) return exit.second(now, leaf, a);
        const next = await again(now, leaf, a);
        firstLeaf.push(next.leaf);
        return next;
      }, exit.meta ? { meta: exit.meta(() => runs) } : {}));
      // The first write lands a moment after the call gave its answer.
      if (!exit.applied) await elsewhere.storage.set(onItsWay!).catch(() => {});
      expect(runs).toBeGreaterThan(1);
      expect(failure).toMatchObject(exit.said);
      if (!exit.rootGone) {
        // The change was made: the root is the first attempt's.
        const kept = await elsewhere.value<Person>("per/p1");
        expect(kept).toMatchObject({ n: 1, leaf: firstLeaf[0] });
      }
      // The leaf of the unanswered attempt stays; no leaf of a later attempt does.
      expect(await elsewhere.keys("m/p1/")).toEqual(firstLeaf);
    });
  }

  test("the pause after an unknown outcome is 200 ms times the attempt", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    a.hook = (call, key) => {
      if (call === "set" && key === "doc/k") a.host.failNext("set", "transport");
    };
    const seen = pauses();
    await expect(a.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: now!.n + 1 })))
      .rejects.toMatchObject({ name: "DataError", kind: "network" });
    expect(seen.slice(0, 5)).toEqual([200, 400, 600, 800, 1_000]);
  });
});

describe("a creation", () => {
  test("update does not bring back a key deleted elsewhere", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    await b.kv.remove("doc/k");
    const done = await a.kv.update<Doc>("doc/k", () => ({ n: 2 }));
    expect(done).toEqual({ before: null, after: null, changed: false });
    expect(await server(store).has("doc/k")).toBe(false);
  });

  test("update with create writes a key that was not there", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const done = await a.kv.update<Doc>("doc/new", (now) => (now ? undefined : { n: 1 }), { create: true });
    expect(done).toEqual({ before: null, after: { n: 1 }, changed: true });
    expect(await server(store).value("doc/new")).toMatchObject({ n: 1 });
  });

  test("a creation whose answer was lost, deleted at once elsewhere, does not come back", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const elsewhere = server(store);
    await a.kv.read("doc/other");
    a.hook = (call, key) => {
      if (call !== "set" || key !== "doc/new") return;
      a.hook = null;
      a.host.failNext("set", "transport", { applied: true });
    };
    a.host.afterCall = async (call, key) => {
      if (call === "set" && key === "doc/new") await elsewhere.storage.delete({ key });
    };
    await expect(a.kv.update<Doc>("doc/new", () => ({ n: 1 }), { create: true }))
      .rejects.toMatchObject({ name: "DataError", kind: "network" });
    expect(count(a, "set", "doc/new")).toBe(1);
    expect(await elsewhere.has("doc/new")).toBe(false);
  });

  test("a creation written, then deleted elsewhere before it reads back, is not written again", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const elsewhere = server(store);
    await a.kv.read("doc/other");
    a.host.afterCall = async (call, key) => {
      if (call === "set" && key === "doc/new") await elsewhere.storage.delete({ key });
    };
    const done = await a.kv.update<Doc>("doc/new", () => ({ n: 1 }), { create: true });
    expect(done).toEqual({ before: null, after: { n: 1 }, changed: true });
    expect(count(a, "set", "doc/new")).toBe(1);
    expect(await elsewhere.has("doc/new")).toBe(false);
  });

  test("two windows creating one key at once: the one that reads back the other's value starts again on it, and its own leaves are gone", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const elsewhere = server(store);
    await a.kv.read("doc/other");
    a.host.afterCall = async (call, key) => {
      if (call !== "set" || key !== "doc/new") return;
      a.host.afterCall = null;
      await elsewhere.storage.set({ key, value: { n: 5, list: ["other"] } });
    };
    const runs = { n: 0 };
    await a.kv.update<Doc>("doc/new", withLeaf(a, runs), { create: true });
    const kept = await elsewhere.value<Doc>("doc/new");
    expect(runs.n).toBe(2);
    expect(kept).toMatchObject({ n: 6, list: ["other"] });
    expect(await elsewhere.keys("m/")).toEqual([kept.leaf]);
  });

  test("a creation whose leaves took more than five seconds reads the key again, writes once at its first attempt, and keeps its leaves", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    a.hook = (call, key) => {
      if (call === "set" && isLeaf.test(key)) pass(2_200);
    };
    const done = await a.kv.update<Card>("char/c1", newCard(a, "c1", 27), { create: true });
    const card = await server(store).value<Card>("char/c1");
    expect(done.changed).toBe(true);
    expect(count(a, "set", "char/c1")).toBe(1);
    expect(count(a, "get", "char/c1")).toBe(3);
    expect(count(a, "set", isLeaf)).toBe(28);
    const kept = [...(await server(store).keys("card/")), ...(await server(store).keys("media/"))];
    expect(kept.sort()).toEqual(namedBy(a, card).sort());
  });

  test("a key that appeared while a creation sent its leaves is a lost race: the other window's change is kept, and the attempt's leaves are gone", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    await a.kv.read("doc/other");
    await b.kv.read("doc/other");
    const change = (w: Win, who: string) => async (now: Record<string, unknown> | null, leaf: Leaf) => {
      const tag = who + w.kv.unique();
      for (let i = 0; i < 5; i++) await leaf(`m/k/${tag}/${i}`, { i });
      return { ...(now ?? {}), [who]: tag };
    };
    let sent = 0;
    a.hook = async (call, key) => {
      if (call !== "set" || !key.startsWith("m/")) return;
      pass(2_000);
      if (++sent !== 4) return;
      // The other window creates the key, then makes a change to it that it is told was made.
      await b.kv.update("doc/new", change(b, "B"), { create: true });
      await b.kv.update<Record<string, unknown>>("doc/new", (now) => ({ ...now, n: 2 }));
    };
    await a.kv.update("doc/new", change(a, "A"), { create: true });
    const kept = await server(store).value<{ A: string; B: string; n: number }>("doc/new");
    expect(kept.n).toBe(2);
    expect(kept.B).toMatch(/^B/);
    expect(kept.A).toMatch(/^A/);
    const named = new Set([kept.A, kept.B]);
    expect((await server(store).keys("m/")).filter((key) => !named.has(key.split("/")[2]))).toEqual([]);
  });

  test("a creation whose second read gets no answer rejects network, and leaves no leaf", { timeout: 20_000 }, async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    let reads = 0;
    a.hook = (call, key) => {
      if (call === "set" && isLeaf.test(key)) pass(2_200);
      if (call === "get" && key === "char/c2" && ++reads > 1) throw new Error("The connection was lost.");
    };
    await expect(a.kv.update<Card>("char/c2", newCard(a, "c2", 4), { create: true }))
      .rejects.toMatchObject({ name: "DataError", kind: "network" });
    expect(count(a, "set", "char/c2")).toBe(0);
    expect(await server(store).keys("card/")).toEqual([]);
    expect(await server(store).keys("media/")).toEqual([]);
  });

  test("a creation whose second read is answered rate_limited six times rejects rate_limited, and leaves no leaf", { timeout: 20_000 }, async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    let reads = 0;
    a.hook = (call, key) => {
      if (call === "set" && isLeaf.test(key)) pass(2_200);
      if (call === "get" && key === "char/c6" && ++reads > 1) a.host.failNext("get", "rate_limited");
    };
    await expect(a.kv.update<Card>("char/c6", newCard(a, "c6", 4), { create: true }))
      .rejects.toMatchObject({ name: "DataError", kind: "rate_limited" });
    expect(count(a, "set", "char/c6")).toBe(0);
    expect(await server(store).keys("card/")).toEqual([]);
    expect(await server(store).keys("media/")).toEqual([]);
  });

  test("a creation whose leaves took less than five seconds writes without reading the key again", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    a.hook = (call, key) => {
      if (call === "set" && isLeaf.test(key)) pass(2_200);
    };
    await a.kv.update<Card>("char/c7", newCard(a, "c7", 1), { create: true });
    expect(count(a, "get", "char/c7")).toBe(2);
    expect(count(a, "set", "char/c7")).toBe(1);
  });

  /** A creation whose one leaf takes `ms`: how many times its key was read. */
  const readsOfASlowCreation = async (ms: number) => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    a.hook = (call, key) => {
      if (call === "set" && key.startsWith("m/")) pass(ms);
    };
    await a.kv.update<Doc>("doc/new", withLeaf(a), { create: true });
    return count(a, "get", "doc/new");
  };

  test("leaves that took 4.9 seconds: the key is not read again", async () => {
    expect(await readsOfASlowCreation(4_900)).toBe(2);
  });

  test("leaves that took 5.1 seconds: the key is read again", async () => {
    expect(await readsOfASlowCreation(5_100)).toBe(3);
  });

  test("a read that saw the key absent, but whose answer was ten minutes on its way, is not taken for a fresh one", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    await a.kv.read("doc/other");
    await b.kv.read("doc/other");
    let reads = 0;
    a.host.afterCall = async (call, key) => {
      if (call !== "get" || key !== "doc/new" || ++reads !== 1) return;
      // The phone sleeps while the answer is on its way; meanwhile the key is created elsewhere,
      // and changed.
      pass(10 * MINUTE);
      await b.kv.update<Record<string, unknown>>("doc/new", (now) => (now ? undefined : { B: 1 }), { create: true });
      await b.kv.update<Record<string, unknown>>("doc/new", (now) => ({ ...now, n: 2 }));
    };
    await a.kv.update<Record<string, unknown>>("doc/new", (now) => ({ ...(now ?? {}), A: 1 }), { create: true });
    expect(await server(store).value("doc/new")).toMatchObject({ A: 1, B: 1, n: 2 });
  });

  test("the second read of a slow creation has its age too: answered late, the key is read once more", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    await a.kv.read("doc/other");
    await b.kv.read("doc/other");
    let reads = 0;
    a.hook = (call, key) => {
      if (call === "set" && key.startsWith("m/")) pass(6_000);
    };
    a.host.afterCall = async (call, key) => {
      if (call !== "get" || key !== "doc/new" || ++reads !== 2) return;
      pass(10 * MINUTE);
      await b.kv.update<Doc>("doc/new", (now) => (now ? undefined : { n: 100 }), { create: true });
    };
    const runs = { n: 0 };
    await a.kv.update<Doc>("doc/new", withLeaf(a, runs), { create: true });
    const kept = await server(store).value<Doc>("doc/new");
    // What the other window created is built on, not written over.
    expect(kept.n).toBe(101);
    expect(runs.n).toBe(2);
    expect(await server(store).keys("m/")).toEqual([kept.leaf]);
  });

  test("a second read that is never fresh, six times, is told as network, and leaves no leaf", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.read("doc/other");
    a.hook = (call, key) => {
      if (call === "set" && key.startsWith("m/")) pass(6_000);
    };
    let reads = 0;
    a.host.afterCall = (call, key) => {
      if (call === "get" && key === "doc/new" && ++reads > 1) pass(6_000);
    };
    await expect(a.kv.update<Doc>("doc/new", withLeaf(a), { create: true }))
      .rejects.toMatchObject({ name: "DataError", kind: "network" });
    expect(count(a, "get", "doc/new")).toBe(7);
    expect(count(a, "set", "doc/new")).toBe(0);
    expect(await server(store).keys("m/")).toEqual([]);
  });

  test("a clock set back while the leaves go out makes nothing younger: the key is read again, and the leaves are sent once more", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.read("doc/other");
    let once = false;
    a.hook = (call, key) => {
      if (once || call !== "set" || !key.startsWith("m/")) return;
      once = true;
      pass(-60 * MINUTE);
    };
    const done = await a.kv.update<Doc>("doc/new", withLeaf(a), { create: true });
    expect(done.changed).toBe(true);
    // The read that saw the key absent has no age any more: read again. Nor has the first leaf:
    // the attempt starts again, once.
    expect(count(a, "get", "doc/new")).toBe(4);
    expect(count(a, "set", /^m\//)).toBe(2);
    expect(count(a, "set", "doc/new")).toBe(1);
    expect(await server(store).keys("m/")).toEqual([done.after!.leaf]);
  });

  /** A card created with three slices and an image, whose root is then changed `writes` times in
   *  another window before the creation has read it back. */
  const createdThenWrittenElsewhere = async (writes: number) => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    await a.kv.read("doc/other");
    await b.kv.read("doc/other");
    a.host.afterCall = async (call, key) => {
      if (call !== "set" || key !== "char/c1") return;
      a.host.afterCall = null;
      for (let i = 0; i < writes; i++) await b.kv.update<Card>("char/c1", (now) => ({ ...now!, name: `C${i}` }));
    };
    const failure = await failureOf(a.kv.update<Card>("char/c1", newCard(a, "c1", 3), { create: true }));
    const card = await server(store).value<Card>("char/c1");
    const kept = [...(await server(store).keys("card/")), ...(await server(store).keys("media/"))];
    return { failure, card, kept: kept.sort(), named: namedBy(a, card).sort() };
  };

  test("a creation read back after fifteen writes elsewhere is told as done, and every leaf its root names is there", async () => {
    const { failure, card, kept, named } = await createdThenWrittenElsewhere(15);
    expect(failure).toBeNull();
    expect(card.name).toBe("C14");
    expect(kept).toEqual(named);
  });

  test("a creation read back after sixteen writes elsewhere deletes no leaf its root names, and says network", async () => {
    const { failure, card, kept, named } = await createdThenWrittenElsewhere(16);
    // Its write is no longer among the sixteen last: that does not say another window made the card.
    expect(card.card.count).toBe(3);
    expect(kept).toEqual(named);
    expect(failure).toMatchObject({ name: "DataError", kind: "network" });
  });

  test("a creation written, whose read back is refused six times, is told as done, and its leaves are checked all the same", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const elsewhere = server(store);
    await a.kv.read("doc/other");
    let written = false;
    let image = "";
    a.hook = async (call, key) => {
      if (call === "set" && key.startsWith("media/")) image = key;
      if (key !== "char/c1") return;
      if (call === "set") {
        written = true;
        // Swept between its write and the root that names it.
        await elsewhere.storage.delete({ key: image });
      }
      if (call === "get" && written) a.host.failNext("get", "rate_limited");
    };
    pauses();
    const done = await a.kv.update<Card>("char/c1", newCard(a, "c1", 2), { create: true });
    expect(done.changed).toBe(true);
    const card = await server(store).value<Card>("char/c1");
    expect(done.after).toMatchObject({ id: "c1", avatar: card.avatar });
    const kept = [...(await server(store).keys("card/")), ...(await server(store).keys("media/"))];
    expect(kept.sort()).toEqual(namedBy(a, card).sort());
  });

  test("remove asked again after a lost answer says true", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await server(store).storage.set({ key: "doc/k", value: { n: 0 } });
    await a.kv.read("doc/k");
    a.host.failNext("delete", "transport", { applied: true });
    expect(await a.kv.remove("doc/k")).toBe(true);
    expect(await server(store).has("doc/k")).toBe(false);
  });

  test("remove with a stale etag removes nothing", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const { etag } = await server(store).storage.set({ key: "doc/k", value: { n: 0 } });
    await server(store).storage.set({ key: "doc/k", value: { n: 1 } });
    expect(await a.kv.remove("doc/k", { ifMatch: etag })).toBe(false);
    expect(await server(store).value("doc/k")).toEqual({ n: 1 });
  });

  test("remove of a key that is not there says false", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    expect(await a.kv.remove("doc/none")).toBe(false);
  });

  test("remove answered rate_limited is played again, and removes", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await server(store).storage.set({ key: "doc/k", value: { n: 0 } });
    await a.kv.read("doc/other");
    a.host.failNext("delete", "rate_limited");
    pauses();
    expect(await a.kv.remove("doc/k")).toBe(true);
    expect(await server(store).has("doc/k")).toBe(false);
  });

  test("remove takes rate_limited for an unknown outcome: a key then gone says true", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await server(store).storage.set({ key: "doc/k", value: { n: 0 } });
    await a.kv.read("doc/other");
    a.host.failNext("delete", "rate_limited", { applied: true });
    pauses();
    expect(await a.kv.remove("doc/k")).toBe(true);
  });

  test("remove never answered is tried six times, with the pauses of any call played again, then told as network", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await server(store).storage.set({ key: "doc/k", value: { n: 0 } });
    await a.kv.read("doc/other");
    a.hook = (call, key) => {
      if (call === "delete" && key === "doc/k") a.host.failNext("delete", "transport");
    };
    a.calls.length = 0;
    const seen = pauses();
    await expect(a.kv.remove("doc/k")).rejects.toMatchObject({ name: "DataError", kind: "network" });
    expect(count(a, "delete", "doc/k")).toBe(6);
    expect(seen).toEqual([200, 400, 600, 800, 1_000]);
    expect(await server(store).has("doc/k")).toBe(true);
  });

  test("remove with an etag, unanswered, then the key changed elsewhere: says false, and the key stays", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const elsewhere = server(store);
    const { etag } = await elsewhere.storage.set({ key: "doc/k", value: { n: 0 } });
    await a.kv.read("doc/other");
    let once = false;
    a.hook = async (call, key) => {
      if (call !== "delete" || key !== "doc/k" || once) return;
      once = true;
      a.host.failNext("delete", "transport");
      await elsewhere.storage.set({ key, value: { n: 1 } });
    };
    pauses();
    expect(await a.kv.remove("doc/k", { ifMatch: etag })).toBe(false);
    expect(await elsewhere.value("doc/k")).toEqual({ n: 1 });
  });
});

describe("leaves", () => {
  test("a leaf swept between its write and the update that names it is written again", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const elsewhere = server(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    let written = "";
    a.hook = async (call, key) => {
      if (call !== "set") return;
      if (key.startsWith("m/")) written = key;
      if (key === "doc/k") await elsewhere.storage.delete({ key: written });
    };
    await a.kv.update<Doc>("doc/k", withLeaf(a));
    expect((await elsewhere.value<Doc>("doc/k")).leaf).toBe(written);
    expect(await elsewhere.has(written)).toBe(true);
  });

  test("an attempt whose first leaf is over twenty minutes old starts again once, and lands", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    let stalled = false;
    a.hook = (call, key) => {
      if (stalled || call !== "set" || !key.startsWith("m/")) return;
      stalled = true;
      pass(25 * MINUTE);
    };
    a.calls.length = 0;
    const runs = { n: 0 };
    const three = async (now: Doc | null, leaf: Leaf) => {
      runs.n++;
      const names = [0, 1, 2].map(() => `m/k/${a.kv.unique()}`);
      for (const name of names) await leaf(name, {});
      return { ...now!, n: now!.n + 1, list: names };
    };
    await a.kv.update<Doc>("doc/k", three);
    const kept = await server(store).value<Doc>("doc/k");
    expect(runs.n).toBe(2);
    expect(count(a, "set", /^m\//)).toBe(6);
    expect(count(a, "set", "doc/k")).toBe(1);
    // The first attempt started from what the page kept; the second one reads the root again.
    expect(count(a, "get", "doc/k")).toBe(1);
    expect((await server(store).keys("m/")).sort()).toEqual([...kept.list!].sort());
  });

  test("an update whose leaves take over twenty minutes twice rejects network after two attempts, and leaves no leaf", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    a.hook = (call, key) => {
      if (call === "set" && key.startsWith("m/")) pass(50_000);
    };
    a.calls.length = 0;
    const many = async (now: Doc | null, leaf: Leaf) => {
      for (let i = 0; i < 27; i++) await leaf(`m/k/${a.kv.unique()}`, { i });
      return { ...now!, n: now!.n + 1 };
    };
    await expect(a.kv.update<Doc>("doc/k", many)).rejects.toMatchObject({ name: "DataError", kind: "network" });
    expect(count(a, "set", /^m\//)).toBe(54);
    expect(count(a, "set", "doc/k")).toBe(0);
    expect(await server(store).keys("m/")).toEqual([]);
  });

  test("a creation whose second read waits a day starts again, and the sweep takes nothing its root names", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    const c = await windowOn(store);
    await a.kv.read("doc/other");
    await b.kv.read("doc/other");
    await c.kv.read("doc/other");
    let reached!: () => void;
    let gate!: () => void;
    const atDelete = new Promise<void>((resolve) => (reached = resolve));
    const open = new Promise<void>((resolve) => (gate = resolve));
    // The sweep of the other window stops at its first deletion, until the creation is over.
    b.hook = async (call, key) => {
      if (call !== "delete" || !isLeaf.test(key)) return;
      reached();
      await open;
    };
    let reads = 0;
    let sweeping: Promise<void> = Promise.resolve();
    a.hook = async (call, key) => {
      if (call === "set" && isLeaf.test(key)) pass(2_200);
      if (call !== "get" || key !== "char/c5" || ++reads !== 2) return;
      // The phone sleeps a day; meanwhile a sweep starts elsewhere, and finds the key absent.
      pass(25 * 60 * MINUTE);
      sweeping = sweepByHand(b);
      await Promise.race([atDelete, sweeping]);
      throw new Error("The connection was lost.");
    };
    await a.kv.update<Card>("char/c5", newCard(a, "c5", 5), { create: true });
    gate();
    await sweeping;
    await b.kv.idle();
    const card = await c.kv.read<Card>("char/c5");
    expect(card).not.toBeNull();
    const leaves = await Promise.all(namedBy(c, card!.value).map((key) => c.kv.read(key)));
    expect(leaves.every((leaf) => leaf !== null)).toBe(true);
    expect(leaves).toHaveLength(6);
  });

  test("two cards of 7 MB created at once in one page over a slow link both land", { timeout: 30_000 }, async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    a.hook = (call, key) => {
      if (call === "set" && isLeaf.test(key)) pass(25_000);
    };
    const both = await Promise.allSettled([
      a.kv.update<Card>("char/c8", newCard(a, "c8", 27, 250_000), { create: true }),
      a.kv.update<Card>("char/c9", newCard(a, "c9", 27, 250_000), { create: true }),
    ]);
    expect(both.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(count(a, "set", /^char\//)).toBe(2);
    expect(count(a, "set", isLeaf)).toBe(56);
    expect(new Set(a.calls.filter((c) => c.call === "set" && isLeaf.test(c.key)).map((c) => c.key)).size).toBe(56);
  });

  test("a change that throws leaves no leaf, and its error reaches the caller as it is", async () => {
    const store = new FakeStore();
    await server(store).storage.set({ key: "doc/k", value: { n: 0 } });
    const a = await windowOn(store);
    const thrown = new Error("Something in the change went wrong.");
    await expect(a.kv.update<Doc>("doc/k", async (_now, leaf) => {
      await leaf(`m/k/${a.kv.unique()}`, {});
      throw thrown;
    })).rejects.toBe(thrown);
    expect(await server(store).keys("m/")).toEqual([]);
  });

  test("a change that wrote a leaf and then changes nothing leaves no leaf", async () => {
    const store = new FakeStore();
    await server(store).storage.set({ key: "doc/k", value: { n: 0 } });
    const a = await windowOn(store);
    const done = await a.kv.update<Doc>("doc/k", async (_now, leaf) => {
      await leaf(`m/k/${a.kv.unique()}`, {});
      return undefined;
    });
    expect(done.changed).toBe(false);
    expect(await server(store).keys("m/")).toEqual([]);
  });

  test("a change that throws Missing on a fresh read is run again once, then Missing reaches the caller", async () => {
    const store = new FakeStore();
    await server(store).storage.set({ key: "doc/k", value: { n: 0 } });
    const a = await windowOn(store);
    let runs = 0;
    await expect(a.kv.update<Doc>("doc/k", () => {
      runs++;
      throw new a.kv.Missing("A page it names is not there.");
    })).rejects.toBeInstanceOf(a.kv.Missing);
    expect(runs).toBe(2);
  });

  test("a change that refuses on a value from the cache is run again on a fresh read, once, and no leaf of the refused attempt stays", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }), { create: true });
    await b.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: 2 }));
    let runs = 0;
    await a.kv.update<Doc>("doc/k", async (now, leaf) => {
      runs++;
      const name = `m/k/${a.kv.unique()}`;
      await leaf(name, { n: now!.n });
      // A refusal that only the stale cache brings about.
      if (now!.n !== 2) throw new DataError("Changed meanwhile.", { kind: "conflict" });
      return { ...now!, leaf: name };
    });
    const kept = await server(store).value<Doc>("doc/k");
    expect(runs).toBe(2);
    expect(await server(store).keys("m/")).toEqual([kept.leaf]);

    // A change that always refuses: on the cache, then on a fresh read, and its error goes on.
    await a.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: 3 }));
    let again = 0;
    const refusal = new DataError("Changed meanwhile.", { kind: "conflict" });
    await expect(a.kv.update<Doc>("doc/k", async (_now, leaf) => {
      again++;
      await leaf(`m/k/${a.kv.unique()}`, {});
      throw refusal;
    })).rejects.toBe(refusal);
    expect(again).toBe(2);
    expect(await server(store).keys("m/")).toEqual([kept.leaf]);
  });

  test("a change that refuses on a fresh read is not run again", async () => {
    const store = new FakeStore();
    await server(store).storage.set({ key: "doc/k", value: { n: 0 } });
    const a = await windowOn(store);
    let runs = 0;
    await expect(a.kv.update<Doc>("doc/k", () => {
      runs++;
      throw new DataError("Not like this.", { kind: "conflict" });
    })).rejects.toMatchObject({ name: "DataError", kind: "conflict" });
    expect(runs).toBe(1);
  });

  test("a leaf called after its change has ended is refused at once, and the page's next leaves still go out", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    let kept: Leaf | null = null;
    await a.kv.update<Doc>("doc/k", (now, leaf) => {
      kept = leaf;
      return now ? undefined : { n: 1 };
    }, { create: true });
    a.calls.length = 0;
    const late = await kept!("m/late", {}).then(() => null, (e: unknown) => e as Error);
    expect(late).toBeInstanceOf(Error);
    expect(late?.name).toBe("Error");
    expect(count(a, "set", "m/late")).toBe(0);
    await a.kv.update<Doc>("doc/k", async (now, leaf) => {
      await leaf("m/ok", {});
      return { ...now!, leaf: "m/ok" };
    });
    expect(await server(store).keys("m/")).toEqual(["m/ok"]);
  });

  test("a leaf its change did not wait for fails the call, and leaves no leaf and no root", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }), { create: true });
    const failure = await a.kv.update<Doc>("doc/k", (now, leaf) => {
      void leaf("m/loose", {});
      return { ...now!, n: 2 };
    }).then(() => null, (e: unknown) => e as Error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure?.name).toBe("Error");
    expect(await server(store).keys("m/")).toEqual([]);
    expect((await server(store).value<Doc>("doc/k")).n).toBe(1);
  });

  test("a value too large is told as value_too_large, and its leaves are gone", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }), { create: true });
    await expect(a.kv.update<Doc & { big: string }>("doc/k", async (now, leaf) => {
      await leaf(`m/k/${a.kv.unique()}`, {});
      return { ...now!, big: "x".repeat(a.kv.MAX_VALUE) };
    })).rejects.toMatchObject({ name: "DataError", kind: "value_too_large" });
    expect(await server(store).keys("m/")).toEqual([]);
  });

  test("a full store is told as storage_full, and its leaves are gone", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }), { create: true });
    const listed = await server(store).storage.list({ prefix: "", limit: 500 });
    const used = listed.items.reduce((sum, item) => sum + item.size_bytes, 0);
    const leafValue = { text: "x".repeat(100) };
    // Room for the leaf, not for the root grown by a thousand bytes.
    store.quota = used + a.kv.sizeOf(leafValue) + 50;
    await expect(a.kv.update<Doc & { pad: string }>("doc/k", async (now, leaf) => {
      await leaf(`m/k/${a.kv.unique()}`, leafValue);
      return { ...now!, pad: "y".repeat(1_000) };
    })).rejects.toMatchObject({ name: "DataError", kind: "storage_full" });
    expect(await server(store).keys("m/")).toEqual([]);
    expect(await server(store).value("doc/k")).toMatchObject({ n: 1 });
  });

  test("an invalid path reaches the caller as it is, at once", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.read("doc/other");
    const key = `doc/${"a".repeat(129)}`;
    a.calls.length = 0;
    await expect(a.kv.update(key, () => ({ n: 1 }), { create: true })).rejects.toMatchObject({ code: "invalid_path" });
    expect(a.calls).toEqual([{ call: "get", key }]);

    // The root's own write refused with a known code: its leaf is gone, and it is not tried again.
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }), { create: true });
    a.hook = (call, at) => {
      if (call === "set" && at === "doc/k") a.host.failNext("set", "invalid_path");
    };
    a.calls.length = 0;
    await expect(a.kv.update<Doc>("doc/k", withLeaf(a))).rejects.toMatchObject({ code: "invalid_path" });
    expect(count(a, "set", "doc/k")).toBe(1);
    expect(await server(store).keys("m/")).toEqual([]);
    expect(await server(store).value("doc/k")).toMatchObject({ n: 1 });
    expect((await server(store).value<Doc>("doc/k")).leaf).toBeUndefined();
  });

  test("a root write answered rate_limited six times is told as rate_limited, and leaves no leaf", { timeout: 20_000 }, async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }), { create: true });
    a.hook = (call, key) => {
      if (call === "set" && key === "doc/k") a.host.failNext("set", "rate_limited");
    };
    a.calls.length = 0;
    await expect(a.kv.update<Doc>("doc/k", withLeaf(a)))
      .rejects.toMatchObject({ name: "DataError", kind: "rate_limited" });
    expect(count(a, "set", "doc/k")).toBe(6);
    expect(count(a, "set", /^m\//)).toBe(6);
    expect(await server(store).keys("m/")).toEqual([]);
    expect(await server(store).value("doc/k")).toMatchObject({ n: 1 });
  });

  test("a root write answered rate_limited once lands at the next attempt, and only the leaf it names stays", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }), { create: true });
    let refused = 0;
    a.hook = (call, key) => {
      if (call === "set" && key === "doc/k" && refused++ === 0) a.host.failNext("set", "rate_limited");
    };
    a.calls.length = 0;
    const done = await a.kv.update<Doc>("doc/k", withLeaf(a));
    expect(count(a, "set", "doc/k")).toBe(2);
    const root = await server(store).value<Doc>("doc/k");
    expect(root.n).toBe(2);
    expect(done.after?.leaf).toBe(root.leaf);
    expect(await server(store).keys("m/")).toEqual([root.leaf]);
  });

  /** Three slices sent together, as a card's are. `slow` says which take a moment more, as
   *  anything sent over a link does. */
  const threeSlices = (w: Win, sizes: number[]) => async (now: Card | null, leaf: Leaf) => {
    const set = w.kv.unique();
    await w.kv.inBatches(sizes.map((size, i) => () => leaf(w.keys.card("c1", set, i), { text: "x".repeat(size) })));
    return { ...now!, card: { set, count: sizes.length } };
  };

  const aCardOnTheServer = async (store: FakeStore) => {
    await server(store).storage.set({ key: "char/c1", value: { id: "c1", name: "C" } });
    const a = await windowOn(store);
    await a.kv.read("doc/other");
    return a;
  };

  test("a leaf refused by a full storage, while the others of its batch are on their way, is told as storage_full", async () => {
    const store = new FakeStore();
    const a = await aCardOnTheServer(store);
    const listed = await server(store).storage.list({ prefix: "", limit: 500 });
    // Room for the two small slices, not for the large one.
    store.quota = listed.items.reduce((sum, item) => sum + item.size_bytes, 0) + 2_000;
    a.hook = async (call, key) => {
      if (call === "set" && /^card\/c1\/.*\/0[12]$/.test(key)) await wait(20);
    };
    const failure = await failureOf(a.kv.update<Card>("char/c1", threeSlices(a, [5_000, 100, 100])));
    expect(failure).toMatchObject({ name: "DataError", kind: "storage_full" });
    // The two that were on their way were waited for, then deleted: none lands afterwards.
    await wait(60);
    expect(await server(store).keys("card/")).toEqual([]);
    expect((await server(store).value<Card>("char/c1")).card).toBeUndefined();
  });

  test("a leaf the host refuses for its size, while the others of its batch are on their way, is told as value_too_large", async () => {
    const store = new FakeStore();
    const a = await aCardOnTheServer(store);
    a.hook = async (call, key) => {
      if (call !== "set" || !key.startsWith("card/")) return;
      if (key.endsWith("/00")) a.host.failNext("set", "value_too_large");
      else await wait(20);
    };
    const failure = await failureOf(a.kv.update<Card>("char/c1", threeSlices(a, [100, 100, 100])));
    expect(failure).toMatchObject({ name: "DataError", kind: "value_too_large" });
    await wait(60);
    expect(await server(store).keys("card/")).toEqual([]);
  });

  test("a connection lost while the leaves of a batch go out is told as network", async () => {
    const store = new FakeStore();
    const a = await aCardOnTheServer(store);
    a.hook = (call, key) => {
      if (call === "set" && key.startsWith("card/")) throw new Error("The connection was lost.");
    };
    pauses();
    const failure = await failureOf(a.kv.update<Card>("char/c1", threeSlices(a, [100, 100, 100])));
    expect(failure).toMatchObject({ name: "DataError", kind: "network" });
    expect(await server(store).keys("card/")).toEqual([]);
  });

  test("a change run on a root that is not there leaves no leaf", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const done = await a.kv.update<Doc>("doc/gone", async (_now, leaf) => {
      await leaf(`m/k/${a.kv.unique()}`, {});
      return { n: 1 };
    });
    expect(done).toEqual({ before: null, after: null, changed: false });
    expect(await server(store).has("doc/gone")).toBe(false);
    expect(await server(store).keys("m/")).toEqual([]);
  });

  test("a leaf the host refuses for its size makes the change throw value_too_large, and no leaf stays", async () => {
    const store = new FakeStore();
    await server(store).storage.set({ key: "doc/k", value: { n: 1 } });
    const a = await windowOn(store);
    a.hook = (call, key) => {
      if (call === "set" && key === "m/k/refused") a.host.failNext("set", "value_too_large");
    };
    await expect(a.kv.update<Doc>("doc/k", async (now, leaf) => {
      await leaf(`m/k/${a.kv.unique()}`, {});
      await leaf("m/k/refused", {});
      return { ...now!, n: 2 };
    })).rejects.toMatchObject({ name: "DataError", kind: "value_too_large" });
    expect(await server(store).keys("m/")).toEqual([]);
    expect((await server(store).value<Doc>("doc/k")).n).toBe(1);
  });

  test("a leaf refused because the store is full makes the change throw storage_full, and no leaf stays", async () => {
    const store = new FakeStore();
    await server(store).storage.set({ key: "doc/k", value: { n: 1 } });
    const a = await windowOn(store);
    await a.kv.read("doc/other");
    const listed = await server(store).storage.list({ prefix: "", limit: 500 });
    store.quota = listed.items.reduce((sum, item) => sum + item.size_bytes, 0) + 10;
    await expect(a.kv.update<Doc>("doc/k", async (now, leaf) => {
      await leaf(`m/k/${a.kv.unique()}`, {});
      await leaf(`m/k/${a.kv.unique()}`, { text: "x".repeat(1_000) });
      return { ...now!, n: 2 };
    })).rejects.toMatchObject({ name: "DataError", kind: "storage_full" });
    expect(await server(store).keys("m/")).toEqual([]);
  });

  test("a leaf over what the host takes is refused before it is sent, and one of exactly that size is kept", async () => {
    const store = new FakeStore();
    await server(store).storage.set({ key: "doc/k", value: { n: 1 } });
    const a = await windowOn(store);
    expect(a.kv.MAX_VALUE).toBe(262_144);
    // {"text":"…"}: 11 bytes around the text.
    const full = { text: "x".repeat(a.kv.MAX_VALUE - 11) };
    await a.kv.update<Doc>("doc/k", async (now, leaf) => {
      await leaf("m/k/full", full);
      return { ...now!, n: 2, leaf: "m/k/full" };
    });
    expect((await a.kv.listed("m/k/full"))!.size_bytes).toBe(a.kv.MAX_VALUE);
    a.calls.length = 0;
    await expect(a.kv.update<Doc>("doc/k", async (now, leaf) => {
      await leaf("m/k/over", { text: `${full.text}x` });
      return { ...now!, n: 3 };
    })).rejects.toMatchObject({ name: "DataError", kind: "value_too_large" });
    expect(count(a, "set", /.*/)).toBe(0);
  });

  test("a leaf written but never answered is deleted when its change gives up", async () => {
    const store = new FakeStore();
    await server(store).storage.set({ key: "doc/k", value: { n: 1 } });
    const a = await windowOn(store);
    a.hook = (call, key) => {
      if (call === "set" && key.startsWith("m/")) a.host.failNext("set", "transport", { applied: true });
    };
    pauses();
    await expect(a.kv.update<Doc>("doc/k", withLeaf(a))).rejects.toMatchObject({ name: "DataError", kind: "network" });
    expect(await server(store).keys("m/")).toEqual([]);
  });

  test("a leaf not awaited fails the call at once: the change is not run again on a fresh read", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }), { create: true });
    let runs = 0;
    await expect(a.kv.update<Doc>("doc/k", (now, leaf) => {
      runs++;
      void leaf("m/loose", {});
      return { ...now!, n: 2 };
    })).rejects.toMatchObject({ name: "Error" });
    expect(runs).toBe(1);
  });

  test("a leaf named before the update is still there after a lost race, however slow the deletion of the lost attempt was", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    let once = false;
    a.hook = async (call, key) => {
      if (call === "set" && key === "doc/k" && !once) {
        once = true;
        await b.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: 10 }));
      }
      if (call === "delete" && key === "m/k/fixed") await wait(50);
    };
    await a.kv.update<Doc>("doc/k", async (now, leaf) => {
      await leaf("m/k/fixed", {});
      return { ...now!, n: now!.n + 1, leaf: "m/k/fixed" };
    });
    await wait(150);
    expect((await server(store).value<Doc>("doc/k")).n).toBe(11);
    expect(await server(store).has("m/k/fixed")).toBe(true);
  });

  test("a leaf whose deletion fails is left to the sweep: the update goes on, and lands", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }), { create: true });
    let once = false;
    a.hook = async (call, key) => {
      if (call === "set" && key === "doc/k" && !once) {
        once = true;
        await b.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: 10 }));
      }
      if (call === "delete") a.host.failNext("delete", "invalid_path");
    };
    const done = await a.kv.update<Doc>("doc/k", withLeaf(a));
    expect(done.changed).toBe(true);
    expect((await server(store).value<Doc>("doc/k")).n).toBe(11);
    expect(await server(store).keys("m/")).toHaveLength(2);
  });

  test("an update whose root was written, and whose check of its leaves is refused six times, is told as done", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    let written = false;
    a.hook = (call, key) => {
      if (call === "set" && key === "doc/k") written = true;
      if (call === "list" && written) a.host.failNext("list", "rate_limited");
    };
    pauses();
    const done = await a.kv.update<Doc>("doc/k", withLeaf(a));
    expect(done).toMatchObject({ changed: true, after: { n: 1 } });
    expect((await server(store).value<Doc>("doc/k")).n).toBe(1);
  });

  test("a change that goes on without a leaf the storage refused is told as done once its root is written", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }), { create: true });
    a.hook = (call, key) => {
      if (call === "set" && key === "m/k/refused") a.host.failNext("set", "quota_exceeded");
    };
    const done = await a.kv.update<Doc>("doc/k", async (now, leaf) => {
      await leaf("m/k/refused", {}).catch(() => {});
      return { ...now!, n: 2 };
    });
    expect(done.changed).toBe(true);
    expect((await server(store).value<Doc>("doc/k")).n).toBe(2);
    expect(await server(store).keys("m/")).toEqual([]);
  });

  test("a leaf that could not be read again is refused before anything is sent", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }), { create: true });
    a.calls.length = 0;
    for (const value of ["a text", ["a", "list"], 7, null, undefined]) {
      const failure = await failureOf(a.kv.update<Doc>("doc/k", async (now, leaf) => {
        await leaf("m/k/odd", value);
        return { ...now!, n: 2 };
      }));
      // A fault of the code: a plain error, not one of the storage's.
      expect(failure).toMatchObject({ name: "Error" });
    }
    expect(count(a, "set", /.*/)).toBe(0);
    expect((await server(store).value<Doc>("doc/k")).n).toBe(1);
  });

  test("a leaf under the key of its own root is refused, and the root stays", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }), { create: true });
    const failure = await failureOf(a.kv.update<Doc>("doc/k", async (now, leaf) => {
      await leaf("doc/k", { n: 99 });
      return now!;
    }));
    expect(failure).toMatchObject({ name: "Error" });
    expect(await server(store).value<Doc>("doc/k")).toMatchObject({ n: 1 });
  });

  test("a key that is not a leaf's is refused before anything is sent, and the root it names stays", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update("per/p1", () => ({ id: "p1", name: "Ada" }), { create: true });
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }), { create: true });
    a.calls.length = 0;
    // Each with the shape its key asks for, so that nothing else refuses it.
    const others: [string, unknown][] = [
      ["per/p1", { id: "p1", name: "written over" }],
      [a.keys.turn("s1"), {}],
      ["doc/other", {}],
    ];
    for (const [key, value] of others) {
      const failure = await failureOf(a.kv.update<Doc>("doc/k", async (now, leaf) => {
        await leaf(key, value);
        return { ...now!, n: 2 };
      }));
      // A fault of the code: a plain error, not one of the storage's.
      expect(failure).toMatchObject({ name: "Error" });
    }
    expect(count(a, "set", /.*/)).toBe(0);
    expect(count(a, "delete", /.*/)).toBe(0);
    expect(await server(store).value("per/p1")).toMatchObject({ name: "Ada" });
    expect(await server(store).has(a.keys.turn("s1"))).toBe(false);
    expect((await server(store).value<Doc>("doc/k")).n).toBe(1);
  });

  test("a value that JSON cannot write leaves no leaf, and its error reaches the caller", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }), { create: true });
    const loop: Record<string, unknown> = { n: 2 };
    loop.self = loop;
    const withALeaf = (next: unknown) => async (_now: unknown, leaf: Leaf) => {
      await leaf(`m/k/${a.kv.unique()}`, {});
      return next;
    };
    await expect(a.kv.update("doc/k", withALeaf({ n: BigInt(2) }))).rejects.toBeInstanceOf(TypeError);
    await expect(a.kv.update("doc/k", withALeaf(loop))).rejects.toBeInstanceOf(Error);
    const failed = new Error("The metadata could not be made.");
    await expect(a.kv.update("doc/k", withALeaf({ n: 2 }), {
      meta: () => {
        throw failed;
      },
    })).rejects.toBe(failed);
    expect(await server(store).keys("m/")).toEqual([]);
    expect((await server(store).value<Doc>("doc/k")).n).toBe(1);
  });

  /** An update whose first leaf stalls for `minutes`: how many times its change ran. */
  const runsOfAStalledUpdate = async (minutes: number) => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    let stalled = false;
    a.hook = (call, key) => {
      if (stalled || call !== "set" || !key.startsWith("m/")) return;
      stalled = true;
      pass(minutes * MINUTE);
    };
    let runs = 0;
    await a.kv.update<Doc>("doc/k", async (now, leaf) => {
      runs++;
      await leaf(`m/k/${a.kv.unique()}`, {});
      await leaf(`m/k/${a.kv.unique()}`, {});
      return { ...now!, n: now!.n + 1 };
    });
    return runs;
  };

  test("a first leaf nineteen minutes old: the root is written at this attempt", async () => {
    expect(await runsOfAStalledUpdate(19)).toBe(1);
  });

  test("a first leaf twenty-one minutes old: the attempt starts again", async () => {
    expect(await runsOfAStalledUpdate(21)).toBe(2);
  });

  test("a call nobody answers is given up after twenty minutes, and the page's next updates go on", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    impatient();
    let hung = false;
    a.hook = (call, key) => {
      if (hung || call !== "set" || !key.startsWith("m/")) return;
      hung = true;
      // This call is never answered: no error, no answer.
      return new Promise<void>(() => {});
    };
    const first = failureOf(a.kv.update<Doc>("doc/k", withLeaf(a)));
    // The next update of the key waits for its turn, and one of another key for the line of leaves.
    const second = failureOf(a.kv.update<Doc>("doc/k", (now) => ({ ...now!, list: ["second"] })));
    const third = failureOf(a.kv.update<Doc>("doc/third", withLeaf(a), { create: true }));
    expect(await Promise.all([first, second, third])).toEqual([null, null, null]);
    const kept = await server(store).value<Doc>("doc/k");
    expect(kept).toMatchObject({ n: 1, list: ["second"] });
    expect(await server(store).has(kept.leaf!)).toBe(true);
    expect(await server(store).has("doc/third")).toBe(true);
  });

  test("a root write nobody answers is given up after twenty minutes, the conditional one and the creation, and the key's next update goes on", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    // The twenty minutes pass in 50 ms; the pauses between attempts are not waited for.
    timers((ms) => (ms === 20 * MINUTE ? 50 : ms >= 200 && ms <= 2_000 ? 0 : ms));
    const never = new Promise<void>(() => {});
    let hung = 0;
    a.hook = async (call, key) => {
      if (call === "set" && key === "doc/k" && ++hung === 1) await never;
    };
    // Given up, the write is an unknown outcome; the next attempt finds it never landed, and lands.
    expect(await outcome(a.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: now!.n + 1 })), 3_000)).toMatchObject({ ok: { changed: true } });
    hung = 0;
    a.hook = async (call, key) => {
      if (call === "set" && key === "doc/new" && ++hung === 1) await never;
    };
    // A creation given up is not written again: nobody knows whether it was deleted meanwhile.
    expect(await outcome(a.kv.update<Doc>("doc/new", () => ({ n: 1 }), { create: true }), 3_000)).toMatchObject({ error: { kind: "network" } });
    a.hook = null;
    // The key's turn, and the places the hung writes held, were given back.
    expect(await outcome(a.kv.update<Doc>("doc/new", () => ({ n: 2 }), { create: true }), 3_000)).toMatchObject({ ok: { changed: true } });
    expect(await placesLeft(a)).toBe(40);
  });
});

describe("what a change gives back", () => {
  test("a value its key could not be read with is refused, and nothing is written", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.read("doc/other");
    a.calls.length = 0;
    // A field left undefined: JSON drops it, and no window could open this storage any more.
    const failure = await failureOf(a.kv.update<{ values: object; default_persona?: string | null }>(
      a.keys.settings, (now) => ({ ...now!, default_persona: undefined })));
    expect(failure).toMatchObject({ name: "Error" });
    expect(count(a, "set", a.keys.settings)).toBe(0);
    const later = await windowOn(store);
    expect((await later.kv.read(later.keys.settings))!.value).toEqual({ values: {}, default_persona: null });
  });

  test("a creation of the wrong shape is refused before it is written, with its leaves", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.read("doc/other");
    const failure = await failureOf(a.kv.update<Record<string, unknown>>("char/x", async (_now, leaf) => {
      await leaf(a.keys.card("x", "s", 0), { text: "the card" });
      return { id: "x" };
    }, { create: true }));
    expect(failure).toMatchObject({ name: "Error" });
    expect(await server(store).has("char/x")).toBe(false);
    expect(await server(store).keys("card/")).toEqual([]);
    expect(await a.kv.readAll("char/")).toEqual([]);
  });

  test("what is not an object is refused: null, a list, a text", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }), { create: true });
    a.calls.length = 0;
    for (const next of [null, ["a"], "a text", 7]) {
      expect(await failureOf(a.kv.update<unknown>("doc/k", () => next))).toMatchObject({ name: "Error" });
      expect(await failureOf(a.kv.update<unknown>("doc/new", () => next, { create: true }))).toMatchObject({ name: "Error" });
    }
    expect(count(a, "set", /.*/)).toBe(0);
    expect(await server(store).value("doc/k")).toMatchObject({ n: 1 });
  });

  test("a value equal but for the order of its keys writes nothing", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await server(store).storage.set({ key: "doc/k", value: { n: 0, list: ["a"], z: { b: 1, a: 2 } } });
    a.calls.length = 0;
    const done = await a.kv.update<Record<string, unknown>>("doc/k", (now) => ({ z: { b: 1, a: 2 }, n: now!.n, list: ["a"] }));
    expect(done.changed).toBe(false);
    expect(count(a, "set", "doc/k")).toBe(0);
  });

  test("a change never sees the list of writes, nor does what update gives back", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }), { create: true });
    await a.kv.read("doc/k");
    let seen: unknown = null;
    const done = await a.kv.update<Doc>("doc/k", (now) => {
      seen = now;
      return { ...now!, n: 2 };
    });
    expect(seen).toEqual({ n: 1 });
    expect(done.before).toEqual({ n: 1 });
    expect(done.after).toEqual({ n: 2 });
  });

  test("what a change gets is frozen in depth, from a read as from the cache", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await server(store).storage.set({ key: "doc/k", value: { n: 0, list: ["a"], deep: { inner: { x: 1 } } } });
    for (let i = 0; i < 2; i++) {
      await a.kv.update<Record<string, unknown>>("doc/k", (now) => {
        expect(Object.isFrozen(now)).toBe(true);
        expect(Object.isFrozen(now!.list)).toBe(true);
        expect(Object.isFrozen((now!.deep as { inner: object }).inner)).toBe(true);
        return { ...now, n: (now!.n as number) + 1 };
      });
    }
    const [entry] = await a.kv.readAll<Record<string, unknown>>("doc/k");
    expect(Object.isFrozen((entry.value.deep as { inner: object }).inner)).toBe(true);
  });

  test("a Missing thrown on the cached value does not count as the first Missing", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }), { create: true });
    let runs = 0;
    const done = await a.kv.update<Doc>("doc/k", (now) => {
      runs++;
      if (runs <= 2) throw new a.kv.Missing("A page it names is not there.");
      return { ...now!, n: 5 };
    });
    expect(runs).toBe(3);
    expect(done.changed).toBe(true);
  });

  test("a root is weighed with its list of writes full: what fits is written, one byte more is refused before anything is sent", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.read("doc/other");
    // {"pad":"…"}: 10 bytes around the pad.
    const fits = { pad: "x".repeat(a.kv.MAX_ROOT - 10) };
    expect(a.kv.sizeOf(fits)).toBe(a.kv.MAX_ROOT);
    expect((await a.kv.update("doc/fits", () => fits, { create: true })).changed).toBe(true);
    a.calls.length = 0;
    await expect(a.kv.update("doc/over", () => ({ pad: `${fits.pad}x` }), { create: true }))
      .rejects.toMatchObject({ name: "DataError", kind: "value_too_large" });
    expect(count(a, "set", "doc/over")).toBe(0);
  });

  test("a root accepted once is never refused for its list of writes alone, and at its fullest is exactly what the host takes", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.read("doc/other");
    type Padded = { flag: number; pad: string };
    // {"flag":0,"pad":"…"}: 19 bytes around the pad.
    await a.kv.update<Padded>("doc/big", () => ({ flag: 0, pad: "x".repeat(a.kv.MAX_ROOT - 19) }), { create: true });
    for (let i = 1; i <= 17; i++) {
      const done = await a.kv.update<Padded>("doc/big", (now) => ({ ...now!, flag: i % 10 }));
      expect(done.changed).toBe(true);
    }
    expect((await a.kv.listed("doc/big"))!.size_bytes).toBe(a.kv.MAX_VALUE);
  });

  test("a key named __proto__ is kept like any other, and a change that takes it away is told as made", async () => {
    type Noted = { notes: Record<string, string> };
    const store = new FakeStore();
    const a = await windowOn(store);
    const notes = JSON.parse('{ "__proto__": "a note", "en": "another" }') as Record<string, string>;
    await a.kv.update<Noted>("doc/k", () => ({ notes }), { create: true });
    // The page's next change starts from what it kept of its own write.
    let seen: string[] = [];
    await a.kv.update<Noted & { n?: number }>("doc/k", (now) => {
      seen = Object.keys(now!.notes).sort();
      return { ...now!, n: 1 };
    });
    expect(seen).toEqual(["__proto__", "en"]);
    expect(Object.keys((await server(store).value<Noted>("doc/k")).notes).sort()).toEqual(["__proto__", "en"]);
    const done = await a.kv.update<Noted>("doc/k", (now) => ({ ...now!, notes: { en: now!.notes.en } }));
    expect(done.changed).toBe(true);
    expect(Object.keys((await server(store).value<Noted>("doc/k")).notes)).toEqual(["en"]);
  });
});

describe("what the caller is told when the attempts run out", () => {
  /** Five lost races of `doc/k`; `sixth` says what happens to the sixth write. */
  const afterFiveLostRaces = async (sixth: "rate_limited" | "transport") => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const elsewhere = server(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    let sets = 0;
    let other = 100;
    a.hook = async (call, key) => {
      if (call !== "set" || key !== "doc/k") return;
      if (++sets <= 5) await elsewhere.storage.set({ key, value: { n: other++ } });
      else a.host.failNext("set", sixth);
    };
    pauses();
    return failureOf(a.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: now!.n + 1 })));
  };

  test("five lost races, then rate_limited: told as rate_limited", async () => {
    expect(await afterFiveLostRaces("rate_limited")).toMatchObject({ name: "DataError", kind: "rate_limited" });
  });

  test("five lost races, then no answer: told as network", async () => {
    expect(await afterFiveLostRaces("transport")).toMatchObject({ name: "DataError", kind: "network" });
  });

  test("five lost races, then a first Missing at the sixth attempt: not told as a conflict, the last attempt lost no race", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const elsewhere = server(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    let other = 100;
    a.hook = async (call, key) => {
      if (call === "set" && key === "doc/k") await elsewhere.storage.set({ key, value: { n: other++ } });
    };
    let runs = 0;
    const failure = await failureOf(a.kv.update<Doc>("doc/k", (now) => {
      runs++;
      if (runs === 6) throw new a.kv.Missing("A page it names is not there.");
      return { ...now!, n: now!.n + 1 };
    }));
    expect(runs).toBe(6);
    expect(failure).toMatchObject({ name: "DataError", kind: "network" });
  });

  test("five lost races, then leaves over twenty minutes old at the sixth attempt: not told as a conflict either", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    const elsewhere = server(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    let sets = 0;
    let leaves = 0;
    let other = 100;
    a.hook = async (call, key) => {
      if (call === "set" && key === "doc/k" && ++sets <= 5) await elsewhere.storage.set({ key, value: { n: other++ } });
      // The sixth attempt's leaf stalls: by the time its root could go, the leaf is too old.
      if (call === "set" && key.startsWith("m/") && ++leaves === 6) pass(25 * MINUTE);
    };
    const failure = await failureOf(a.kv.update<Doc>("doc/k", withLeaf(a)));
    expect(sets).toBe(5);
    expect(failure).toMatchObject({ name: "DataError", kind: "network" });
    expect(await elsewhere.keys("m/")).toEqual([]);
  });

  test("five rate_limited, then a creation another window wrote over at once: told as conflict", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const elsewhere = server(store);
    await a.kv.read("doc/other");
    let sets = 0;
    a.hook = (call, key) => {
      if (call === "set" && key === "doc/new" && ++sets <= 5) a.host.failNext("set", "rate_limited");
    };
    a.host.afterCall = async (call, key) => {
      if (call === "set" && key === "doc/new") await elsewhere.storage.set({ key, value: { n: 99 } });
    };
    pauses();
    const failure = await failureOf(a.kv.update<Doc>("doc/new", () => ({ n: 1 }), { create: true }));
    expect(sets).toBe(6);
    expect(failure).toMatchObject({ name: "DataError", kind: "conflict" });
  });

  test("five rate_limited, then the key appeared while the leaves went out: told as conflict, and no leaf stays", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    const elsewhere = server(store);
    await a.kv.read("doc/other");
    let sets = 0;
    let gets = 0;
    a.hook = async (call, key) => {
      if (call === "set" && key.startsWith("m/")) pass(6_000);
      if (call === "set" && key === "doc/new" && ++sets <= 5) a.host.failNext("set", "rate_limited");
      // Two reads of the key at each of the first five attempts; the twelfth is the second read of the sixth.
      if (call === "get" && key === "doc/new" && ++gets === 12) await elsewhere.storage.set({ key, value: { n: 99 } });
    };
    pauses();
    const failure = await failureOf(a.kv.update<Doc>("doc/new", withLeaf(a), { create: true }));
    expect(sets).toBe(5);
    expect(failure).toMatchObject({ name: "DataError", kind: "conflict" });
    expect(await elsewhere.keys("m/")).toEqual([]);
  });

  test("the pause after a rate_limited is 200 ms times the attempt", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
    a.hook = (call, key) => {
      if (call === "set" && key === "doc/k") a.host.failNext("set", "rate_limited");
    };
    const seen = pauses();
    // Told as the storage's own request: nobody here made too many attempts.
    await expect(a.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: now!.n + 1 })))
      .rejects.toMatchObject({ name: "DataError", kind: "rate_limited", resource: "storage" });
    expect(seen.slice(0, 5)).toEqual([200, 400, 600, 800, 1_000]);
  });
});

describe("the cache, and lists", () => {
  test("an update starts from what the page last read, and reads again after a lost race", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    await server(store).storage.set({ key: "doc/k", value: { n: 0 } });
    await a.kv.read("doc/k");
    await a.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: now!.n + 1 }));
    expect(count(a, "get", "doc/k")).toBe(1);
    await b.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: now!.n + 10 }));
    await a.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: now!.n + 1 }));
    expect(count(a, "get", "doc/k")).toBe(2);
    expect((await server(store).value<Doc>("doc/k")).n).toBe(12);
  });

  test("a change that gives back an equal value writes nothing, and decides so on a fresh read", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await server(store).storage.set({ key: "doc/k", value: { n: 0, list: ["a"] } });
    await a.kv.read("doc/k");
    a.calls.length = 0;
    const done = await a.kv.update<Doc>("doc/k", (now) => ({ list: [...now!.list!], n: now!.n }));
    expect(done.changed).toBe(false);
    expect(count(a, "get", "doc/k")).toBe(1);
    expect(count(a, "set", "doc/k")).toBe(0);
  });

  test("two writes of equal values never share an etag", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }), { create: true });
    const first = await a.kv.listed("doc/k");
    await a.kv.update<Doc>("doc/k", () => ({ n: 2 }));
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }));
    const last = await a.kv.listed("doc/k");
    expect((await a.kv.read<Doc>("doc/k"))!.value).toEqual({ n: 1 });
    expect(last!.etag).not.toBe(first!.etag);
  });

  test("readAll reads a value again only when its etag changed", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    for (const id of ["a", "b", "c"]) await server(store).storage.set({ key: `docs/${id}`, value: { n: 0 } });
    expect(await a.kv.readAll("docs/")).toHaveLength(3);
    expect(count(a, "get", /^docs\//)).toBe(3);
    await server(store).storage.set({ key: "docs/b", value: { n: 1 } });
    const again = await a.kv.readAll<Doc>("docs/");
    expect(again.map((e) => e.value.n)).toEqual([0, 1, 0]);
    expect(count(a, "get", /^docs\//)).toBe(4);
    expect(Object.isFrozen(again[0].value)).toBe(true);
  });

  test("a value a listing just named is read only when it changed since this page last saw it", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await server(store).storage.set({ key: "doc/k", value: { n: 1 } });
    const named = async () => (await server(store).storage.list({ prefix: "doc/k" })).items[0];
    expect((await a.kv.readAt<Doc>(await named()))!.value).toEqual({ n: 1 });
    expect((await a.kv.readAt<Doc>(await named()))!.value).toEqual({ n: 1 });
    expect(count(a, "get", "doc/k")).toBe(1);
    await server(store).storage.set({ key: "doc/k", value: { n: 2 } });
    const now = await named();
    expect(await a.kv.readAt<Doc>(now)).toEqual({ value: { n: 2 }, etag: now.etag });
    await server(store).storage.delete({ key: "doc/k" });
    expect(await a.kv.readAt<Doc>({ ...now, etag: "another" })).toBeNull();
  });

  test("a read in passing that nobody answers is given up after five minutes, and asked for again by who reads; a page's own is waited for", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }), { create: true });
    timers((ms) => (ms === 5 * MINUTE ? 50 : ms === 20 * MINUTE ? 60_000 : ms));
    a.calls.length = 0;
    a.hook = () => new Promise(() => {});
    expect(await outcome(a.kv.read("doc/k", { passing: new Map() }))).toMatchObject({ error: { kind: "network" } });
    expect(await outcome(a.kv.read("fs/k/1", { passing: new Map() }))).toMatchObject({ error: { kind: "network" } });
    expect(a.calls).toHaveLength(2);
    expect(await outcome(a.kv.read("doc/k"))).toBe("pending");
    a.hook = null;
    expect((await a.kv.read<Doc>("doc/k", { passing: new Map() }))!.value.n).toBe(1);
  });

  test("a root read in passing is not kept, but for a newer value of one this page holds", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    for (const key of ["doc/held", "doc/passed"]) await server(store).storage.set({ key, value: { n: 1 } });
    await a.kv.read<Doc>("doc/held");
    await server(store).storage.set({ key: "doc/held", value: { n: 2 } });
    const named = new Map((await server(store).storage.list({ prefix: "doc/" })).items.map((item) => [item.key, item]));
    const twice = async (key: string) => {
      for (let i = 0; i < 2; i++) await a.kv.readAt<Doc>(named.get(key)!, { passing: true });
    };
    await twice("doc/passed");
    expect(count(a, "get", "doc/passed")).toBe(2);
    await twice("doc/held");
    expect(count(a, "get", "doc/held")).toBe(2);
  });

  test("a root updated in passing is not kept, created or changed, but for one this page holds", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await server(store).storage.set({ key: "doc/passed", value: { n: 0 } });
    await a.kv.update<Doc>("doc/held", () => ({ n: 0 }), { create: true });
    const twice = async (key: string) => {
      const before = count(a, "get", key);
      for (let i = 0; i < 2; i++) await a.kv.update<Doc>(key, (now) => ({ n: (now?.n ?? 0) + 1 }), { create: true, passing: true });
      return count(a, "get", key) - before;
    };
    expect(await twice("doc/held")).toBe(0);
    // Read once by each update.
    expect(await twice("doc/passed")).toBe(2);
    // Read once before it is created and once after, then once more to be changed.
    expect(await twice("doc/made")).toBe(3);
    for (const key of ["doc/held", "doc/passed", "doc/made"]) expect((await server(store).value<Doc>(key)).n).toBe(2);
    // What is held is the value written, not the one before it.
    expect((await a.kv.readListed<Doc>("doc/held"))!.value).toEqual({ n: 2 });
  });

  describe("a root another window wrote", () => {
    async function listening() {
      const store = new FakeStore();
      const a = await windowOn(store);
      const b = await windowOn(store);
      const told: string[] = [];
      a.kv.onWrittenElsewhere((key) => told.push(key));
      await a.kv.update<Doc>("doc/k", () => ({ n: 0 }), { create: true });
      await b.kv.read("doc/k");
      pauses();
      const by = (w: Win, n: number) => w.kv.update<Doc>("doc/k", () => ({ n }));
      /** What this page is told of, once it has looked again. */
      const heard = async () => {
        a.hook = a.host.afterCall = null;
        const got = await a.kv.read<Doc>("doc/k");
        return { n: got && got.value.n, told: told.splice(0) };
      };
      return { store, a, b, told, by, heard, other: server(store).storage };
    }

    test("is told to this page once, as it reads it, finds it gone or is refused a write of its own", async () => {
      const { a, b, told, by, heard, other } = await listening();
      await by(b, 1);
      await a.kv.readListed<Doc>("doc/k");
      expect(told.splice(0)).toEqual(["doc/k"]);
      expect(await heard()).toEqual({ n: 1, told: [] });
      await by(b, 2);
      await a.kv.update<Doc>("doc/k", (now) => ({ n: now!.n + 1 }));
      expect(await heard()).toEqual({ n: 3, told: ["doc/k"] });
      // Nothing to change by what it had: looked at again, it is another's.
      await by(b, 7);
      await a.kv.update<Doc>("doc/k", (now) => (now!.n === 7 ? undefined : now!));
      expect(await heard()).toEqual({ n: 7, told: ["doc/k"] });
      // Written by no hand that signs what it writes.
      await other.set({ key: "doc/k", value: { n: 8 } });
      expect(await heard()).toEqual({ n: 8, told: ["doc/k"] });
      await other.delete({ key: "doc/k" });
      expect(await heard()).toEqual({ n: null, told: ["doc/k"] });
      expect(await heard()).toEqual({ n: null, told: [] });
      expect(await a.kv.remove("doc/k")).toBe(false);
      expect(told).toEqual([]);
    });

    test("is told when what it deletes is gone already, by another", async () => {
      const { a, told, other } = await listening();
      await other.delete({ key: "doc/k" });
      expect(await a.kv.remove("doc/k")).toBe(false);
      expect(told).toEqual(["doc/k"]);
    });

    test("is told though the write it refused could not look again", async () => {
      const { a, b, by, heard } = await listening();
      await by(b, 5);
      a.hook = (call) => {
        if (call === "get") a.host.failNext("get", "transport");
      };
      await expect(by(a, 6)).rejects.toMatchObject({ kind: "network" });
      expect(await heard()).toEqual({ n: 5, told: ["doc/k"] });
    });

    test.each([[true, "landed"], [false, "never landed"]])("is told over a write of this page whose answer was lost, whether it %s (%s)", async (applied) => {
      const { a, b, by, heard } = await listening();
      a.host.failNext("set", "transport", { applied });
      // Between the answer lost and the look that follows it.
      let met = false;
      a.hook = async (call) => {
        if (call !== "get" || met) return;
        met = true;
        await by(b, 7);
      };
      await by(a, 6);
      expect(met).toBe(true);
      // Landed, it is done, and another's stands on it; otherwise this one goes over the other's.
      expect(await heard()).toEqual({ n: applied ? 7 : 6, told: ["doc/k"] });
    });

    test("is told by a read that left before a write of this page and is served after another's", async () => {
      const { a, b, told, by, heard } = await listening();
      let go = () => {};
      a.hook = (call) => (call === "get" ? new Promise<void>((resolve) => (go = resolve)) : undefined);
      const reading = a.kv.read<Doc>("doc/k");
      await wait(5);
      a.hook = null;
      await by(a, 1);
      await by(b, 2);
      go();
      expect((await reading)!.value.n).toBe(2);
      // By that read: what it found is kept, and a listing that says the same has nothing read again.
      expect(told).toEqual(["doc/k"]);
      expect(await heard()).toEqual({ n: 2, told: ["doc/k"] });
    });

    test("is told by each of two reads that find one more, whichever left first", async () => {
      const { a, b, told, by, heard } = await listening();
      let go = () => {};
      a.hook = (call) => (call === "get" ? new Promise<void>((resolve) => (go = resolve)) : undefined);
      const first = a.kv.read<Doc>("doc/k");
      await wait(5);
      a.hook = null;
      await by(b, 1);
      await a.kv.read<Doc>("doc/k");
      expect(told).toEqual(["doc/k"]);
      await by(b, 2);
      go();
      expect((await first)!.value.n).toBe(2);
      expect(told).toEqual(["doc/k", "doc/k"]);
      expect(await heard()).toEqual({ n: 2, told: ["doc/k", "doc/k"] });
    });

    test("is not told again by the answer of a read overtaken by another, or by this page's own deletion", async () => {
      const { a, b, told, by, heard } = await listening();
      let answered = () => {};
      const overtaken = async () => {
        a.host.afterCall = (call) => (call === "get" ? new Promise<void>((resolve) => (answered = resolve)) : undefined);
        const reading = a.kv.read<Doc>("doc/k");
        await wait(5);
        a.host.afterCall = null;
        return reading;
      };
      await by(b, 1);
      const older = overtaken();
      await wait(10);
      await by(b, 2);
      await a.kv.read<Doc>("doc/k");
      expect(told.splice(0)).toEqual(["doc/k"]);
      answered();
      expect((await older)!.value.n).toBe(1);
      expect(await heard()).toEqual({ n: 2, told: [] });
      const before = overtaken();
      await wait(10);
      await a.kv.remove("doc/k");
      answered();
      expect((await before)!.value.n).toBe(2);
      expect(await heard()).toEqual({ n: null, told: [] });
    });

    test("is told after a write of this page that was given up", async () => {
      const { a, b, by, heard } = await listening();
      a.hook = (call) => {
        if (call === "set") a.host.failNext("set", "transport");
      };
      await expect(by(a, 6)).rejects.toMatchObject({ kind: "network" });
      await by(b, 7);
      expect(await heard()).toEqual({ n: 7, told: ["doc/k"] });
    });

    test("is told once when it stands on a write of this page still waiting for its answer", async () => {
      const { a, b, by, heard } = await listening();
      let answered = () => {};
      a.host.afterCall = (call) => (call === "set" ? new Promise<void>((resolve) => (answered = resolve)) : undefined);
      const writing = by(a, 1);
      await wait(5);
      await by(b, 2);
      expect((await a.kv.read<Doc>("doc/k"))!.value.n).toBe(2);
      answered();
      await writing;
      expect(await heard()).toEqual({ n: 2, told: ["doc/k"] });
    });

    test("is not one this page never had, nor a write of its own: two in a row, one whose answer was lost, one that is played again", async () => {
      const { a, by, heard, other } = await listening();
      await other.set({ key: "doc/other", value: { n: 1 } });
      await a.kv.read("doc/other");
      await Promise.all([by(a, 1), by(a, 2)]);
      expect(await heard()).toEqual({ n: 2, told: [] });
      a.host.failNext("set", "transport", { applied: true });
      await by(a, 3);
      expect(await heard()).toEqual({ n: 3, told: [] });
      a.host.failNext("set", "transport");
      await by(a, 4);
      a.host.failNext("set", "rate_limited");
      await by(a, 5);
      expect(await heard()).toEqual({ n: 5, told: [] });
    });

    test("is told as it is read in passing too, when this page has it", async () => {
      const { a, b, told, by, heard, other } = await listening();
      await by(b, 1);
      const [item] = (await other.list({ prefix: "doc/k" })).items;
      expect((await a.kv.readAt<Doc>(item, { passing: true }))!.value.n).toBe(1);
      expect(told.splice(0)).toEqual(["doc/k"]);
      expect(await heard()).toEqual({ n: 1, told: [] });
    });

    test("is not one this page only passed by, nor one it has seen go from a listing", async () => {
      const { a, told, other } = await listening();
      await other.set({ key: "docs/a", value: { n: 1 } });
      const [item] = (await other.list({ prefix: "docs/a" })).items;
      await a.kv.readAt<Doc>(item, { passing: true });
      await other.set({ key: "docs/a", value: { n: 2 } });
      expect(await a.kv.readAll<Doc>("docs/")).toHaveLength(1);
      await other.delete({ key: "docs/a" });
      expect(await a.kv.readAll<Doc>("docs/")).toHaveLength(0);
      await other.set({ key: "docs/a", value: { n: 3 } });
      expect(await a.kv.readAll<Doc>("docs/")).toHaveLength(1);
      expect(told).toEqual([]);
    });

    test("is not a write of this page that a read finds before its answer comes, nor one it gave up that lands late", async () => {
      const { a, by, heard } = await listening();
      let answered = () => {};
      a.host.afterCall = (call) => (call === "set" ? new Promise<void>((resolve) => (answered = resolve)) : undefined);
      const writing = by(a, 1);
      await wait(5);
      expect((await a.kv.read<Doc>("doc/k"))!.value.n).toBe(1);
      answered();
      await writing;
      expect(await heard()).toEqual({ n: 1, told: [] });
      const late: (() => void)[] = [];
      a.hook = (call) => (call === "set" ? new Promise<void>((resolve) => late.push(resolve)) : undefined);
      vi.restoreAllMocks();
      timers((ms) => (ms === 20 * MINUTE ? 50 : ms >= 200 && ms <= 2_000 ? 0 : ms));
      await expect(by(a, 2)).rejects.toMatchObject({ kind: "network" });
      late.forEach((land) => land());
      await wait(20);
      expect(await heard()).toEqual({ n: 2, told: [] });
    });

    test("is not what a read that left before a write of this page still says of it", async () => {
      const { a, b, by, heard } = await listening();
      // The last it had was another's.
      await by(b, 1);
      expect(await heard()).toEqual({ n: 1, told: ["doc/k"] });
      let answered = () => {};
      a.host.afterCall = (call) => (call === "get" ? new Promise<void>((resolve) => (answered = resolve)) : undefined);
      const reading = a.kv.read<Doc>("doc/k");
      await wait(5);
      await by(a, 2);
      answered();
      expect((await reading)!.value.n).toBe(1);
      expect(await heard()).toEqual({ n: 2, told: [] });
      // Nor is what comes next missed for it.
      await by(b, 3);
      expect(await heard()).toEqual({ n: 3, told: ["doc/k"] });
    });

    test("is not one this page deleted, its answer lost or not, nor one it made again", async () => {
      const { a, by, heard } = await listening();
      await a.kv.remove("doc/k");
      expect(await heard()).toEqual({ n: null, told: [] });
      await a.kv.update<Doc>("doc/k", () => ({ n: 4 }), { create: true });
      a.host.failNext("delete", "transport", { applied: true });
      expect(await a.kv.remove("doc/k")).toBe(true);
      expect(await heard()).toEqual({ n: null, told: [] });
      await a.kv.update<Doc>("doc/k", () => ({ n: 5 }), { create: true });
      await by(a, 6);
      expect(await heard()).toEqual({ n: 6, told: [] });
    });

    test("is read, and written, whatever comes of telling it", async () => {
      const { a, b, by } = await listening();
      a.kv.onWrittenElsewhere(() => {
        throw new Error("A listener broke.");
      });
      await by(b, 5);
      expect((await a.kv.read<Doc>("doc/k"))!.value.n).toBe(5);
      await by(b, 6);
      await a.kv.update<Doc>("doc/k", (now) => ({ n: now!.n + 1 }));
      expect((await b.kv.read<Doc>("doc/k"))!.value.n).toBe(7);
    });
  });

  test("an update from a stale cache keeps what another window wrote", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0, list: [] }), { create: true });
    await b.kv.update<Doc>("doc/k", (now) => ({ ...now!, list: [...now!.list!, "b"] }));
    await a.kv.update<Doc>("doc/k", (now) => ({ ...now!, list: [...now!.list!, "a"] }));
    expect((await server(store).value<Doc>("doc/k")).list).toEqual(["b", "a"]);
  });

  test("a root written by hand, without its list of writes, is read and updated", async () => {
    const store = new FakeStore();
    await server(store).storage.set({ key: "doc/k", value: { n: 1 } });
    const a = await windowOn(store);
    expect((await a.kv.read<Doc>("doc/k"))!.value).toEqual({ n: 1 });
    await a.kv.update<Doc>("doc/k", (now) => {
      expect(Object.isFrozen(now)).toBe(true);
      return { ...now!, n: now!.n + 1 };
    });
    const kept = await server(store).value<Doc & { _ops: string[] }>("doc/k");
    expect(kept.n).toBe(2);
    expect(kept._ops).toHaveLength(1);
    expect((await a.kv.read<Doc>("doc/k"))!.value).toEqual({ n: 2 });
  });

  test("readAll follows the cursor past 500 keys", async () => {
    const store = new FakeStore();
    const elsewhere = server(store);
    for (let i = 0; i < 1_201; i++) await elsewhere.storage.set({ key: `docs/${String(i).padStart(4, "0")}`, value: { n: i } });
    const a = await windowOn(store);
    const all = await a.kv.readAll<Doc>("docs/");
    expect(all).toHaveLength(1_201);
    expect(all[1_200].value.n).toBe(1_200);
  });

  test("the metadata asked for are written with the value, every time", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const meta = (value: Doc) => ({ n: value.n });
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }), { create: true, meta });
    expect((await a.kv.listed("doc/k"))!.metadata).toEqual({ n: 1 });
    await a.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: 2 }), { meta });
    expect((await a.kv.listed("doc/k"))!.metadata).toEqual({ n: 2 });
    await a.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: 3 }));
    expect((await a.kv.listed("doc/k"))!.metadata).toEqual({});
  });

  test("sizeOf counts what the host counts", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const { storage } = server(store);
    for (const value of ["é", "日", "😀", { a: "é日😀", b: [1, 2, { c: null }] }]) {
      expect(a.kv.sizeOf(value)).toBe((await storage.set({ key: "doc/size", value })).size_bytes);
    }
  });

  test("a read that is not answered within its deadline is told as network", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.read("doc/other");
    store.hold = true;
    await expect(a.kv.read("doc/k", { within: 30 })).rejects.toMatchObject({ name: "DataError", kind: "network" });
  });

  test("a read nobody waits for any more is not asked for again", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.read("doc/other");
    a.hook = (call, key) => {
      if (call === "get" && key === "doc/k") a.host.failNext("get", "transport");
    };
    a.calls.length = 0;
    await expect(a.kv.read("doc/k", { within: 100 })).rejects.toMatchObject({ name: "DataError", kind: "network" });
    // Played again, it would have been asked for at 200 ms, and again at 600 ms.
    await wait(900);
    expect(count(a, "get", "doc/k")).toBe(1);
    const leaving = new AbortController();
    const listing = a.kv.listed("doc/k", { signal: leaving.signal });
    a.hook = (call, key) => {
      if (call === "list" && key === "doc/k") a.host.failNext("list", "transport");
    };
    a.calls.length = 0;
    leaving.abort(new Error("Left the page."));
    await expect(listing).rejects.toThrow("Left the page.");
    await wait(900);
    expect(count(a, "list", "doc/k")).toBeLessThanOrEqual(1);
  });

  test("idle waits for what was started later", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    let done = false;
    a.kv.later(async () => {
      await wait(20);
      a.kv.later(async () => {
        await wait(20);
        done = true;
      });
    });
    await a.kv.idle();
    expect(done).toBe(true);
  });

  test("a task started later that throws is swallowed, and idle still settles", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    a.kv.later(async () => {
      throw new Error("Whatever it left is the sweep's to take.");
    });
    await expect(a.kv.idle()).resolves.toBeUndefined();
  });

  test("what a page keeps of its own write is what the storage keeps of it", async () => {
    type Card = { id: string; name: string; notes: Record<string, string | undefined> };
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    await a.kv.update<Card>("char/x", () => ({ id: "x", name: "N", notes: { fr: "une note" } }), { create: true });
    // A key set to `undefined`: JSON drops it, the storage keeps `notes: {}`.
    await a.kv.update<Card>("char/x", (now) => ({ ...now!, notes: { ...now!.notes, fr: undefined } }));
    const [theirs] = await b.kv.readAll<Card>("char/");
    expect(Object.keys(theirs.value.notes)).toEqual([]);
    const [mine] = await a.kv.readAll<Card>("char/");
    expect(Object.keys(mine.value.notes)).toEqual([]);
    // And the page's next change decides on that, not on what it had given.
    const seen: string[][] = [];
    await a.kv.update<Card>("char/x", (now) => {
      seen.push(Object.keys(now!.notes));
      return { ...now!, name: `${Object.keys(now!.notes).length} notes` };
    });
    expect(seen).toEqual([[]]);
    expect((await server(store).value<Card>("char/x")).name).toBe("0 notes");
  });

  test("a value the storage keeps as a text is still that text after the page's next update", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.update<Record<string, unknown>>("doc/k", () => ({ n: 0 }), { create: true });
    await a.kv.update<Record<string, unknown>>("doc/k", (now) => ({ ...now, n: 1, at: new Date(0) }));
    expect((await server(store).value("doc/k")).at).toBe("1970-01-01T00:00:00.000Z");
    // The next update of this page starts from what it kept, and only touches n.
    await a.kv.update<Record<string, unknown>>("doc/k", (now) => ({ ...now, n: 2 }));
    expect((await server(store).value("doc/k")).at).toBe("1970-01-01T00:00:00.000Z");
  });

  test("a leaf a page has read is not kept in memory: only roots are", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const page = a.keys.page("s1", "0000-aaaaaaaaaaaa");
    await server(store).storage.set({ key: page, value: { messages: ["x".repeat(1_000)] } });
    await server(store).storage.set({ key: a.keys.story("s1"), value: { id: "s1", character_id: "c", pages: [], tail: [], last_position: 0, recent: [] } });
    await a.kv.read(page);
    await a.kv.read(a.keys.story("s1"));
    a.calls.length = 0;
    expect(await a.kv.readAll("m/s1/")).toHaveLength(1);
    expect(await a.kv.readAll("c/")).toHaveLength(1);
    // The page is asked for again; the root, whose etag has not changed, is not.
    expect(count(a, "get", page)).toBe(1);
    expect(count(a, "get", a.keys.story("s1"))).toBe(0);
  });

  test("readAll forgets what is no longer listed", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const elsewhere = server(store);
    for (const id of ["a", "b"]) await elsewhere.storage.set({ key: `docs/${id}`, value: { n: 0 } });
    expect(await a.kv.readAll("docs/")).toHaveLength(2);
    await elsewhere.storage.delete({ key: "docs/b" });
    expect(await a.kv.readAll("docs/")).toHaveLength(1);
    // Made again elsewhere, the same value under the same etag: the page starts from a read all the
    // same, not from a copy of something that was gone.
    await elsewhere.storage.set({ key: "docs/b", value: { n: 0 } });
    a.calls.length = 0;
    await a.kv.update<Doc>("docs/b", (now) => ({ ...now!, n: 1 }));
    expect(count(a, "get", "docs/b")).toBe(1);
  });

  test("a key deleted elsewhere, or by this page, is not brought back from what the page kept, and costs no write for nothing", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    const gone = { before: null, after: null, changed: false };
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }), { create: true });
    await b.kv.remove("doc/k");
    // Read absent: the page forgets what it kept of it.
    expect(await a.kv.read("doc/k")).toBeNull();
    a.calls.length = 0;
    expect(await a.kv.update<Doc>("doc/k", (now) => ({ ...(now ?? { n: 0 }), n: 5 }))).toEqual(gone);
    expect(count(a, "set", "doc/k")).toBe(0);
    expect(await a.kv.update<Doc>("doc/k", (now) => (now ? undefined : { n: 7 }), { create: true }))
      .toEqual({ before: null, after: { n: 7 }, changed: true });
    // Removed by this page: forgotten too.
    expect(await a.kv.remove("doc/k")).toBe(true);
    a.calls.length = 0;
    expect(await a.kv.update<Doc>("doc/k", (now) => ({ ...(now ?? { n: 0 }), n: 5 }))).toEqual(gone);
    expect(count(a, "set", "doc/k")).toBe(0);
    expect(await a.kv.update<Doc>("doc/k", (now) => (now ? undefined : { n: 8 }), { create: true }))
      .toEqual({ before: null, after: { n: 8 }, changed: true });
    expect((await a.kv.readAll<Doc>("doc/k")).map((e) => e.value)).toEqual([{ n: 8 }]);
  });

  test("after a call that gave up, the page's next update starts from a read, and builds on what was written", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const elsewhere = server(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }), { create: true });
    // An answer lost for a write that landed, then no answer to the read that looks for it.
    let lost = false;
    a.hook = (call, key) => {
      if (call === "set" && key === "doc/k" && !lost) {
        lost = true;
        a.host.failNext("set", "transport", { applied: true });
        return;
      }
      if (call === "get" && key === "doc/k" && lost) a.host.failNext("get", "transport");
    };
    pauses();
    await expect(a.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: now!.n + 1 }))).rejects.toMatchObject({ kind: "network" });
    a.hook = null;
    a.calls.length = 0;
    expect((await a.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: now!.n + 1 }))).after).toEqual({ n: 3 });
    expect(count(a, "set", "doc/k")).toBe(1);

    // Six lost races, as a conflict: what the page read at its last attempt is stale by then.
    let other = 100;
    a.hook = async (call, key) => {
      if (call === "set" && key === "doc/k") await elsewhere.storage.set({ key, value: { n: other++ } });
    };
    await expect(a.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: now!.n + 1 }))).rejects.toMatchObject({ kind: "conflict" });
    a.hook = null;
    a.calls.length = 0;
    expect((await a.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: now!.n + 1 }))).after).toEqual({ n: 106 });
    expect(count(a, "set", "doc/k")).toBe(1);
  });

  test("a copy that made a change refuse is dropped at once, even if the read that follows gets no answer", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 1 }), { create: true });
    await b.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: 20 }));
    let runs = 0;
    const onlyOnTwenty = (now: Doc | null) => {
      runs++;
      if (now!.n !== 20) throw new DataError("Only a stale copy says so.", { kind: "conflict" });
      return { ...now!, n: 21 };
    };
    a.hook = (call, key) => {
      if (call === "get" && key === "doc/k") a.host.failNext("get", "transport");
    };
    pauses();
    await expect(a.kv.update<Doc>("doc/k", onlyOnTwenty)).rejects.toMatchObject({ name: "DataError", kind: "network" });
    expect(runs).toBe(1);
    a.hook = null;
    // The next call starts from a read: the change is not run on the stale copy a second time.
    expect((await a.kv.update<Doc>("doc/k", onlyOnTwenty)).after).toEqual({ n: 21 });
    expect(runs).toBe(2);
  });

  test("listed and exists speak of the exact key, not of one it begins", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await server(store).storage.set({ key: "docs/ab", value: { n: 0 } });
    expect(await a.kv.listed("docs/a")).toBeNull();
    expect(await a.kv.exists("docs/a")).toBe(false);
    expect(await a.kv.exists("docs/ab")).toBe(true);
  });

  test("exists, listed and readAll wait for the opening too", async () => {
    const store = new FakeStore();
    await server(store).storage.set({ key: "meta/schema", value: { version: 2 } });
    const a = await windowOn(store);
    const schema = { name: "DataError", kind: "schema" };
    await expect(a.kv.exists("char/a")).rejects.toMatchObject(schema);
    await expect(a.kv.listed("char/a")).rejects.toMatchObject(schema);
    await expect(a.kv.readAll("char/")).rejects.toMatchObject(schema);
  });

  test("the first key under a prefix is listed alone", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const { storage } = server(store);
    for (const key of ["docs/b", "docs/a", "doc"]) await storage.set({ key, value: { v: 1 }, metadata: key === "docs/a" ? { n: "a" } : undefined });
    const list = vi.spyOn(a.host.storage, "list");
    expect(await a.kv.firstUnder("docs/")).toMatchObject({ key: "docs/a", metadata: { n: "a" } });
    expect(await a.kv.firstUnder("docs/b")).toMatchObject({ key: "docs/b", metadata: {} });
    expect(await a.kv.firstUnder("nothing/")).toBeNull();
    expect(list.mock.calls.map(([asked]) => asked.limit)).toEqual([1, 1, 1]);
    // One its caller does not take is passed over, by ever longer pages.
    for (let n = 0; n < 30; n++) await storage.set({ key: `docs/!${String(n).padStart(2, "0")}`, value: { v: 1 } });
    list.mockClear();
    expect(await a.kv.firstUnder("docs/", ({ key }) => !key.includes("!"))).toMatchObject({ key: "docs/a" });
    expect(list.mock.calls.map(([asked]) => asked.limit)).toEqual([1, 10, 100]);
    expect(await a.kv.firstUnder("docs/", () => false)).toBeNull();
  });

  test("listKeys asks for pages of 500", async () => {
    const store = new FakeStore();
    const elsewhere = server(store);
    for (let i = 0; i < 1_201; i++) await elsewhere.storage.set({ key: `docs/${String(i).padStart(4, "0")}`, value: { n: i } });
    const a = await windowOn(store);
    await a.kv.read("doc/other");
    a.calls.length = 0;
    expect(await a.kv.listKeys("docs/")).toHaveLength(1_201);
    expect(count(a, "list", "docs/")).toBe(3);
  });

  test("a listing cut short by a cursor the storage no longer knows is listed again from the start", async () => {
    const store = new FakeStore();
    const elsewhere = server(store);
    for (let i = 0; i < 1_201; i++) await elsewhere.storage.set({ key: `docs/${String(i).padStart(4, "0")}`, value: { n: i } });
    const a = await windowOn(store);
    await a.kv.read("doc/other");
    const list = a.host.storage.list;
    let stale = 1;
    // As the platform does with a cursor from before a deploy: an empty page, and no cursor.
    a.host.storage.list = async (args) => (args.cursor !== undefined && stale-- > 0 ? { items: [], next_cursor: null } : list(args));
    expect(await a.kv.listKeys("docs/")).toHaveLength(1_201);
    // A listing that ends that way a second time is at its end: it is not listed for ever.
    stale = Infinity;
    a.calls.length = 0;
    expect(await a.kv.listKeys("docs/")).toHaveLength(500);
    expect(count(a, "list", "docs/")).toBe(2);
  });

  test("a call nobody waits for any longer is not sent: the next page of a listing, or a read that waits for its place", async () => {
    const store = new FakeStore();
    const elsewhere = server(store);
    for (let i = 0; i < 1_001; i++) await elsewhere.storage.set({ key: `docs/${String(i).padStart(4, "0")}`, value: { n: i } });
    const a = await windowOn(store);
    await a.kv.read("doc/other");
    const refused = { name: "DataError", kind: "network" };
    let gone = false;
    a.hook = (call) => void (gone = call === "list");
    await expect(a.kv.listKeys("docs/", () => gone)).rejects.toMatchObject(refused);
    expect(count(a, "list", "docs/")).toBe(1);
    // Forty reads hold every place when the next one comes, and still when it is given up.
    gone = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    a.hook = () => held;
    const others = Promise.all(Array.from({ length: 40 }, (_, i) => a.kv.read(`slow/${i}`)));
    while (count(a, "get", /^slow\//) < 40) await wait(1);
    const waits = expect(a.kv.readAt({ key: "doc/k", etag: "" }, { gone: () => gone })).rejects.toMatchObject(refused);
    await wait(1);
    gone = true;
    release();
    await Promise.all([others, waits]);
    expect(count(a, "get", "doc/k")).toBe(0);
  });

  test("inBatches runs forty at once, never more", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    let running = 0;
    let most = 0;
    const out = await a.kv.inBatches(Array.from({ length: 100 }, (_, i) => async () => {
      most = Math.max(most, ++running);
      await wait(1);
      running--;
      return i;
    }));
    expect(out).toEqual(Array.from({ length: 100 }, (_, i) => i));
    expect(most).toBe(40);
  });

  test("two lists read at once never put more than forty calls of the page on the wire", async () => {
    const store = new FakeStore();
    const elsewhere = server(store);
    for (let i = 0; i < 60; i++) {
      await elsewhere.storage.set({ key: `docs/${String(i).padStart(2, "0")}`, value: { n: i } });
      await elsewhere.storage.set({ key: `more/${String(i).padStart(2, "0")}`, value: { n: i } });
    }
    const a = await windowOn(store);
    await a.kv.read("doc/other");
    let onTheWire = 0;
    let most = 0;
    a.hook = async (call) => {
      if (call !== "get") return;
      most = Math.max(most, ++onTheWire);
      await wait(5);
      onTheWire--;
    };
    const [docs, more] = await Promise.all([a.kv.readAll("docs/"), a.kv.readAll("more/")]);
    expect(docs).toHaveLength(60);
    expect(more).toHaveLength(60);
    expect(most).toBe(40);
  });

  test("a creation whose root waited its turn behind the page's other calls reads the key again: what another window wrote meanwhile is kept", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    await a.kv.read("doc/other");
    await b.kv.read("doc/other");
    let freeTheLink!: () => void;
    const slowLink = new Promise<void>((resolve) => (freeTheLink = resolve));
    let answerTheRead!: () => void;
    const readOnItsWay = new Promise<void>((resolve) => (answerTheRead = resolve));
    let reads = 0;
    a.hook = async (call, key) => {
      // A list the page reads over a slow link: each value a while on its way.
      if (call === "get" && key.startsWith("slow/")) await slowLink;
      if (call === "get" && key === "doc/new" && ++reads === 1) await readOnItsWay;
    };
    const slow: Promise<unknown>[] = Array.from({ length: 39 }, (_, i) => a.kv.read(`slow/${i}`));
    await wait(20);
    expect(count(a, "get", /^slow\//)).toBe(39);
    // The creation's read takes the fortieth place; one more value of the list waits, first in line.
    const creating = a.kv.update<Record<string, unknown>>("doc/new", (now) => ({ ...(now ?? {}), A: 1 }), { create: true });
    await wait(20);
    slow.push(a.kv.read("slow/39"));
    await wait(20);
    // The read is answered at once: the key is absent. The root then waits for a place.
    answerTheRead();
    await wait(50);
    // Ten minutes go by. Elsewhere the key is created, and changed.
    pass(10 * MINUTE);
    await b.kv.update<Record<string, unknown>>("doc/new", (now) => ({ ...(now ?? {}), B: 1 }), { create: true });
    await b.kv.update<Record<string, unknown>>("doc/new", (now) => ({ ...now, n: 2 }));
    freeTheLink();
    await creating;
    await Promise.all(slow);
    // The read that saw the key absent was ten minutes old when the root got its place: the key is
    // read again, and the creation is built on what the other window wrote.
    expect(await server(store).value("doc/new")).toMatchObject({ A: 1, B: 1, n: 2 });
  });

  test("a root that waited over twenty minutes for its place is not written with the leaf it sent before", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    await server(store).storage.set({ key: "doc/k", value: { n: 0 } });
    await a.kv.read("doc/k");
    const link = gate();
    const change = gate();
    a.hook = async (call, key) => {
      if (call === "get" && key.startsWith("slow/")) await link.closed;
    };
    let runs = 0;
    const names: string[] = [];
    const updating = a.kv.update<Doc>("doc/k", async (now, leaf) => {
      runs++;
      const name = `m/k/${a.kv.unique()}`;
      names.push(name);
      await leaf(name, { at: runs });
      if (runs === 1) await change.closed;
      return { ...now!, n: now!.n + 1, leaf: name };
    });
    await wait(20);
    expect(count(a, "set", /^m\/k\//)).toBe(1);
    // A list the page reads over a slow link takes the forty places.
    const slow = Array.from({ length: 40 }, (_, i) => a.kv.read(`slow/${i}`));
    await wait(20);
    expect(count(a, "get", /^slow\//)).toBe(40);
    change.open();
    await wait(30);
    expect(count(a, "set", "doc/k")).toBe(0);
    pass(25 * MINUTE);
    link.open();
    const done = await updating;
    await Promise.all(slow);
    expect(done.changed).toBe(true);
    // The first leaf was twenty-five minutes old when the root got its place: the sweep may have
    // taken it. The attempt starts again, and the root names the leaf of the second.
    expect(runs).toBe(2);
    expect(count(a, "set", "doc/k")).toBe(1);
    expect((await server(store).value<Doc>("doc/k")).leaf).toBe(names[1]);
    expect(await server(store).has(names[0])).toBe(false);
  });

  test("the second read of a creation goes on the place its root holds, and the write follows it there", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.read("doc/other");
    const gates = Array.from({ length: 42 }, () => gate());
    const change = gate();
    a.hook = async (call, key) => {
      if (call === "get" && key.startsWith("slow/")) await gates[Number(key.slice(5))].closed;
    };
    const slow = Array.from({ length: 40 }, (_, i) => a.kv.read(`slow/${i}`));
    await wait(20);
    expect(count(a, "get", /^slow\//)).toBe(40);
    // The creation's read waits for a place, then is answered at once: the key is absent.
    const creating = a.kv.update<Doc>("doc/new", async () => {
      await change.closed;
      return { n: 1 };
    }, { create: true });
    await wait(20);
    gates[0].open();
    await wait(30);
    expect(count(a, "get", "doc/new")).toBe(1);
    // The next value of the list takes the place back.
    const more = [a.kv.read("slow/40")];
    await wait(20);
    expect(count(a, "get", "slow/40")).toBe(1);
    // The change took six seconds: that read is too old. The root waits for a place behind the
    // list, and one more value of the list waits behind the root.
    pass(6_000);
    change.open();
    await wait(20);
    more.push(a.kv.read("slow/41"));
    await wait(20);
    expect(count(a, "get", "slow/41")).toBe(0);
    // One value of the list is answered, and no other: the root has the one place freed. It reads
    // the key again on it and writes at once; given back and taken again, the place would go to
    // the value behind it, and the root would still be waiting.
    gates[1].open();
    await wait(30);
    expect(count(a, "get", "doc/new")).toBe(2);
    expect(count(a, "set", "doc/new")).toBe(1);
    for (const g of gates) g.open();
    const done = await creating;
    await Promise.all([...slow, ...more]);
    expect(done.changed).toBe(true);
    expect(count(a, "set", "doc/new")).toBe(1);
    expect(await server(store).value("doc/new")).toMatchObject({ n: 1 });
  });

  // A long list read over a slow link: batches of forty reads, one after the other, each answered
  // `seconds` after it left; with `upload`, thirty-two leaves of a card hold their places all along.
  // Every call is answered and the storage refuses nothing: a creation asked for meanwhile is made,
  // however slowly the places turn over.
  for (const [lists, seconds, upload] of [[1, 6, false], [2, 3, false], [2, 6, false], [1, 2, true]] as const) {
    test(`a creation is made while ${lists === 1 ? "a list is" : "two lists are"} read by batches of forty${upload ? " during an upload" : ""}, a batch answered every ${seconds} s`, async () => {
      fakeClock();
      const store = new FakeStore();
      const a = await windowOn(store);
      await a.kv.read("doc/other");
      let current = gate();
      const link = gate();
      let onTheWire = 0;
      let most = 0;
      a.hook = async (call, key) => {
        most = Math.max(most, ++onTheWire);
        try {
          if (call === "get" && key.startsWith("slow/")) await current.closed;
          if (call === "set" && key.startsWith("m/big/")) await link.closed;
        } finally {
          onTheWire--;
        }
      };
      let sending: Promise<unknown> = Promise.resolve();
      if (upload) {
        await server(store).storage.set({ key: "doc/big", value: { n: 0 } });
        await a.kv.read("doc/big");
        sending = a.kv.update<Doc>("doc/big", async (now, leaf) => {
          await a.kv.inBatches(Array.from({ length: 32 }, (_, i) => () => leaf(`m/big/${i}`, { i })));
          return { ...now!, n: now!.n + 1 };
        });
        await wait(20);
      }
      let stop = false;
      let batches = 0;
      const listing = Promise.all(Array.from({ length: lists }, async () => {
        while (!stop) {
          const b = ++batches;
          await a.kv.inBatches(Array.from({ length: 40 }, (_, i) => () => a.kv.read(`slow/${b}-${i}`)));
        }
      }));
      await wait(20);
      let settled: unknown = "pending";
      const creating = a.kv.update<Doc>("doc/new", () => ({ n: 1 }), { create: true })
        .then((done) => (settled = { changed: done.changed }), (error: { kind?: string }) => (settled = { error: error.kind }));
      await wait(20);
      for (let rounds = 0; settled === "pending" && rounds < 80; rounds++) {
        // The calls on the wire are answered; the next ones leave.
        pass(seconds * 1_000);
        const done = current;
        current = gate();
        done.open();
        await wait(30);
      }
      stop = true;
      current.open();
      link.open();
      a.hook = null;
      await Promise.all([creating, listing, sending]);
      expect(settled).toEqual({ changed: true });
      // Its first read, the second one on the root's place, and the read back.
      expect(count(a, "get", "doc/new")).toBe(3);
      expect(count(a, "set", "doc/new")).toBe(1);
      expect(most).toBeLessThanOrEqual(40);
    });
  }

  test("every way out of the root's place gives it back: the page still has its forty places", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    const elsewhere = server(store);
    await a.kv.read("doc/other");
    pauses();
    const left: Record<string, number> = {};
    left.start = await placesLeft(a);
    // A creation with a fresh read.
    await a.kv.update<Doc>("doc/a", () => ({ n: 1 }), { create: true });
    left.creation = await placesLeft(a);
    // A creation whose read is too old: read again, then written.
    let first = true;
    await a.kv.update<Doc>("doc/b", () => {
      if (first) pass(6_000);
      first = false;
      return { n: 1 };
    }, { create: true });
    left.rereadThenWritten = await placesLeft(a);
    // A creation whose read is too old, and the key appeared meanwhile: a lost race.
    first = true;
    await a.kv.update<Doc>("doc/c", async (now) => {
      if (first) {
        pass(6_000);
        await elsewhere.storage.set({ key: "doc/c", value: { n: 10 } });
      }
      first = false;
      return { n: (now?.n ?? 0) + 1 };
    }, { create: true });
    left.rereadAppeared = await placesLeft(a);
    // A creation whose second read is never fresh: six of them, then network.
    a.hook = (call, key) => {
      if (call === "get" && key === "doc/d") pass(6_000);
    };
    left.sixRereadsSaid = (await failureOf(a.kv.update<Doc>("doc/d", () => ({ n: 1 }), { create: true })))?.kind === "network" ? 1 : 0;
    a.hook = null;
    left.sixRereads = await placesLeft(a);
    // A creation whose second read gets no answer.
    let gets = 0;
    a.hook = (call, key) => {
      if (call === "get" && key === "doc/e" && ++gets > 1) a.host.failNext("get", "transport");
    };
    first = true;
    left.rereadFailedSaid = (await failureOf(a.kv.update<Doc>("doc/e", () => {
      if (first) pass(6_000);
      first = false;
      return { n: 1 };
    }, { create: true })))?.kind === "network" ? 1 : 0;
    a.hook = null;
    left.rereadFailed = await placesLeft(a);
    // An update whose first leaf is over twenty minutes old: started again once.
    let runs = 0;
    await a.kv.update<Doc>("doc/a", async (now, leaf) => {
      const name = `m/a/${a.kv.unique()}`;
      await leaf(name, {});
      if (++runs === 1) pass(25 * MINUTE);
      return { ...now!, n: now!.n + 1, leaf: name };
    });
    left.twentyMinutesOnce = await placesLeft(a);
    // Twice: network.
    left.twentyMinutesTwiceSaid = (await failureOf(a.kv.update<Doc>("doc/a", async (now, leaf) => {
      await leaf(`m/a/${a.kv.unique()}`, {});
      pass(25 * MINUTE);
      return { ...now!, n: now!.n + 1 };
    })))?.kind === "network" ? 1 : 0;
    left.twentyMinutesTwice = await placesLeft(a);
    // A lost race, an unanswered write, a refused one, a request to slow down.
    for (const fault of ["precondition_failed", "transport", "quota_exceeded", "rate_limited"]) {
      let failedOnce = false;
      a.hook = (call, key) => {
        if (call === "set" && key === "doc/a" && !failedOnce) {
          failedOnce = true;
          a.host.failNext("set", fault);
        }
      };
      await failureOf(a.kv.update<Doc>("doc/a", (now) => ({ ...now!, n: now!.n + 1 })));
      a.hook = null;
      left[fault] = await placesLeft(a);
    }
    for (const [after, places] of Object.entries(left)) if (!after.endsWith("Said")) expect(`${after}: ${places}`).toBe(`${after}: 40`);
    expect(left).toMatchObject({ sixRereadsSaid: 1, rereadFailedSaid: 1, twentyMinutesTwiceSaid: 1 });
  });

  test("what is not a leaf goes before the leaves that wait, whoever asked first", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await server(store).storage.set({ key: "doc/k", value: { n: 0 } });
    await server(store).storage.set({ key: "doc/shown", value: { n: 7 } });
    await a.kv.read("doc/k");
    const gates = Array.from({ length: 40 }, () => gate());
    const order: string[] = [];
    a.hook = async (call, key) => {
      order.push(`${call} ${key}`);
      if (call === "get" && key.startsWith("slow/")) await gates[Number(key.slice(5))].closed;
    };
    const slow = Array.from({ length: 40 }, (_, i) => a.kv.read(`slow/${i}`));
    await wait(20);
    // The forty places are taken. A leaf asks for one, then a read; then one place is freed.
    const sending = a.kv.update<Doc>("doc/k", async (now, leaf) => {
      await leaf("m/k/one", { i: 1 });
      return { ...now!, n: now!.n + 1 };
    });
    await wait(20);
    const reading = a.kv.read<Doc>("doc/shown");
    await wait(20);
    expect(order.filter((o) => !o.startsWith("get slow/"))).toEqual([]);
    gates[0].open();
    await wait(30);
    for (const g of gates) g.open();
    await Promise.all([...slow, sending, reading]);
    const rest = order.filter((o) => !o.startsWith("get slow/"));
    expect(rest.indexOf("get doc/shown")).toBeGreaterThanOrEqual(0);
    expect(rest.indexOf("get doc/shown")).toBeLessThan(rest.indexOf("set m/k/one"));
  });

  test("an upload of the page's leaves leaves room on the wire for a read, a listing, a root write, a creation and a deletion, and never more than forty calls", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await server(store).storage.set({ key: "doc/k", value: { n: 0 } });
    await server(store).storage.set({ key: "doc/shown", value: { n: 7 } });
    await server(store).storage.set({ key: "doc/gone", value: { n: 0 } });
    await server(store).storage.set({ key: "doc/other", value: { n: 0 } });
    await a.kv.read("doc/k");
    await a.kv.read("doc/other");
    let freeTheLink!: () => void;
    const slowLink = new Promise<void>((resolve) => (freeTheLink = resolve));
    let onTheWire = 0;
    let most = 0;
    a.hook = async (call, key) => {
      most = Math.max(most, ++onTheWire);
      try {
        if (call === "set" && key.startsWith("m/")) await slowLink;
      } finally {
        onTheWire--;
      }
    };
    const sending = a.kv.update<Doc>("doc/k", async (now, leaf) => {
      await a.kv.inBatches(Array.from({ length: 40 }, (_, i) => () => leaf(`m/k/${i}`, { i })));
      return { ...now!, n: now!.n + 1 };
    });
    await wait(30);
    // Thirty-two of the forty leaves are on the wire; eight places are kept for the rest.
    expect(count(a, "set", /^m\//)).toBe(32);
    const shown = await failureOf(a.kv.read<Doc>("doc/shown", { within: 300 }).then((got) => expect(got?.value.n).toBe(7)));
    // Each of the others is answered within 300 ms too: none waits behind the leaves.
    const served = {
      listed: await outcome(a.kv.listed("doc/shown")),
      listKeys: await outcome(a.kv.listKeys("doc/")),
      update: await outcome(a.kv.update<Doc>("doc/other", (now) => ({ ...now!, n: now!.n + 1 }))),
      creation: await outcome(a.kv.update<Doc>("doc/made", () => ({ n: 1 }), { create: true })),
      remove: await outcome(a.kv.remove("doc/gone")),
    };
    const settled = (got: unknown) => (got === "pending" ? "pending" : got !== null && typeof got === "object" && "error" in got ? "error" : "ok");
    for (const [what, got] of Object.entries(served)) expect(`${what}: ${settled(got)}`).toBe(`${what}: ok`);
    freeTheLink();
    await sending;
    expect(shown).toBeNull();
    expect(served.remove).toEqual({ ok: true });
    expect(await server(store).value<Doc>("doc/other")).toMatchObject({ n: 1 });
    expect(await server(store).value<Doc>("doc/made")).toMatchObject({ n: 1 });
    expect(await server(store).has("doc/gone")).toBe(false);
    expect((await server(store).value<Doc>("doc/k")).n).toBe(1);
    expect(await server(store).keys("m/")).toHaveLength(40);
    expect(most).toBeLessThanOrEqual(40);
  });

  test("a reader of everything has a few calls on the wire, and what the page asks for goes ahead of the rest", async () => {
    const a = await windowOn(new FakeStore());
    await a.kv.read("doc/other");
    const link = gate();
    const page = gate();
    a.hook = async (call, key) => {
      if (call === "get" && key.startsWith("every/")) await link.closed;
      if (call === "get" && key.startsWith("page/")) await page.closed;
    };
    const everything = Array.from({ length: 60 }, (_, i) => a.kv.read(`every/${i}`, { passing: new Map() }));
    await wait(20);
    expect(count(a, "get", /^every\//)).toBe(a.kv.PASSING_AT_ONCE);
    // Asked for after them, all that is left of the wire is the page's, and so is each place given back.
    const asked = Array.from({ length: 45 }, (_, i) => a.kv.read(`page/${i}`));
    await wait(20);
    expect(count(a, "get", /^page\//)).toBe(40 - a.kv.PASSING_AT_ONCE);
    link.open();
    await wait(20);
    expect([count(a, "get", /^page\//), count(a, "get", /^every\//)]).toEqual([40, a.kv.PASSING_AT_ONCE]);
    page.open();
    await Promise.all([...asked, ...everything]);
    expect(count(a, "get", /^every\//)).toBe(60);
    expect(await placesLeft(a)).toBe(40);
  });

  test("the texts of a memory, small and many, take more of the wire, and leave the page its eight places", async () => {
    const a = await windowOn(new FakeStore());
    await a.kv.read("doc/other");
    const link = gate();
    a.hook = async (call, key) => {
      if (key.startsWith("fs/") || key.startsWith("m/")) await link.closed;
    };
    const everything = ["m/k/", "fs/k/"].flatMap((under) => Array.from({ length: 60 }, (_, i) => a.kv.read(`${under}${i}`, { passing: new Map() })));
    await wait(20);
    expect([count(a, "get", /^fs\//), count(a, "get", /^m\//)]).toEqual([32 - a.kv.PASSING_AT_ONCE, a.kv.PASSING_AT_ONCE]);
    expect(await outcome(a.kv.read("doc/k"))).toEqual({ ok: null });
    link.open();
    await Promise.all(everything);
  });

  test("beside an upload too, a reader of everything leaves room for what the page asks for", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await server(store).storage.set({ key: "doc/k", value: { n: 0 } });
    await a.kv.read("doc/k");
    const link = gate();
    a.hook = async (call, key) => {
      if (key.startsWith("m/") || key.startsWith("every/")) await link.closed;
    };
    const everything = Array.from({ length: 60 }, (_, i) => a.kv.read(`every/${i}`, { passing: new Map() }));
    await wait(20);
    const sending = a.kv.update<Doc>("doc/k", async (now, leaf) => {
      await a.kv.inBatches(Array.from({ length: 40 }, (_, i) => () => leaf(`m/k/${i}`, { i })));
      return { ...now!, n: 1 };
    });
    await wait(20);
    expect(count(a, "set", /^m\//) + count(a, "get", /^every\//)).toBe(32);
    expect(await outcome(a.kv.read("doc/k"))).toMatchObject({ ok: { value: { n: 0 } } });
    link.open();
    await Promise.all([sending, ...everything]);
  });

  test("the page's own upload goes ahead of all that a reader of everything still waits for", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await server(store).storage.set({ key: "doc/k", value: { n: 0 } });
    await a.kv.read("doc/k");
    const link = gate();
    const upload = gate();
    a.hook = async (call, key) => {
      if (call === "set" && key.startsWith("m/")) await upload.closed;
      else if (/^(every|fs)\//.test(key)) await link.closed;
    };
    const everything = ["every/", "fs/k/"].flatMap((under) => Array.from({ length: 60 }, (_, i) => a.kv.read(`${under}${i}`, { passing: new Map() })));
    await wait(20);
    const reading = count(a, "get", /^(every|fs)\//);
    expect(reading).toBe(32);
    const sending = a.kv.update<Doc>("doc/k", async (now, leaf) => {
      await a.kv.inBatches(Array.from({ length: 40 }, (_, i) => () => leaf(`m/k/${i}`, { i })));
      return { ...now!, n: 1 };
    });
    await wait(20);
    expect(count(a, "set", /^m\//)).toBe(0);
    // Every place that is given back is the upload's, as far as leaves may hold them.
    link.open();
    await wait(20);
    expect([count(a, "set", /^m\//), count(a, "get", /^(every|fs)\//)]).toEqual([32, reading]);
    upload.open();
    await Promise.all([sending, ...everything]);
    expect(await placesLeft(a)).toBe(40);
  });

  test("what a reader of everything has read of one thing is kept for it alone, and its leaves are asked for once", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await server(store).storage.set({ key: "doc/k", value: { n: 1 } });
    await server(store).storage.set({ key: "m/k/one", value: { n: 2 } });
    const passing = new Map<string, unknown>();
    const twice = async () => [(await a.kv.read<Doc>("doc/k", { passing }))!.value.n, (await a.kv.read<Doc>("m/k/one", { passing }))!.value.n, await a.kv.read("m/k/gone", { passing })];
    expect([await twice(), await twice()]).toEqual([[1, 2, null], [1, 2, null]]);
    // A root changes, and a leaf that was not there may come: only those are asked for again.
    expect([count(a, "get", "doc/k"), count(a, "get", "m/k/one"), count(a, "get", "m/k/gone")]).toEqual([2, 1, 2]);
    // Nothing of it is in the page.
    const [item] = await a.kv.listKeys("doc/k");
    await a.kv.readAt(item);
    await a.kv.read("m/k/one");
    expect([count(a, "get", "doc/k"), count(a, "get", "m/k/one")]).toEqual([3, 2]);
  });

  test("unique is 12 hex digits and id32 is 32", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    expect(a.kv.unique()).toMatch(/^[0-9a-f]{12}$/);
    expect(a.kv.id32()).toMatch(/^[0-9a-f]{32}$/);
  });

  test("a read whose signal is aborted rejects with the signal's reason", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.read("doc/other");
    const gone = new AbortController();
    gone.abort(new Error("Left the page."));
    await expect(a.kv.read("doc/k", { signal: gone.signal })).rejects.toThrow("Left the page.");
    store.hold = true;
    const leaving = new AbortController();
    const reading = a.kv.read("doc/k", { signal: leaving.signal });
    leaving.abort(new Error("Left meanwhile."));
    await expect(reading).rejects.toThrow("Left meanwhile.");
  });

  test("a read is played six times, with a pause of 200 ms times the attempt between them, then told as network", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.read("doc/other");
    a.hook = (call, key) => {
      if (call === "get" && key === "doc/k") a.host.failNext("get", "transport");
    };
    a.calls.length = 0;
    const seen = pauses();
    await expect(a.kv.read("doc/k")).rejects.toMatchObject({ name: "DataError", kind: "network" });
    expect(count(a, "get", "doc/k")).toBe(6);
    expect(seen).toEqual([200, 400, 600, 800, 1_000]);
  });

  test("a read answered rate_limited six times is told as the storage's request to slow down", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.read("doc/other");
    a.hook = (call, key) => {
      if (call === "get" && key === "doc/k") a.host.failNext("get", "rate_limited");
    };
    a.calls.length = 0;
    pauses();
    await expect(a.kv.read("doc/k")).rejects.toMatchObject({ name: "DataError", kind: "rate_limited", resource: "storage" });
    expect(count(a, "get", "doc/k")).toBe(6);
  });

  test("one rate_limited, then no answer five times: told as network", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await a.kv.read("doc/other");
    let gets = 0;
    a.hook = (call, key) => {
      if (call === "get" && key === "doc/k") a.host.failNext("get", ++gets === 1 ? "rate_limited" : "transport");
    };
    pauses();
    await expect(a.kv.read("doc/k")).rejects.toMatchObject({ name: "DataError", kind: "network" });
  });

  test("a read answered rate_limited once is played again, and answers", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await server(store).storage.set({ key: "doc/k", value: { n: 7 } });
    await a.kv.read("doc/other");
    a.host.failNext("get", "rate_limited");
    pauses();
    expect((await a.kv.read<Doc>("doc/k"))!.value.n).toBe(7);
  });

  test("a value that comes without an etag cannot be changed safely: told as schema, and nothing is written", async () => {
    const store = new FakeStore();
    await server(store).storage.set({ key: "doc/k", value: { n: 1 } });
    const a = await windowOn(store);
    await a.kv.read("doc/other");
    const get = a.host.storage.get;
    // A storage that knows no etag takes every write, whatever `if_match` says.
    a.host.storage.get = async (args) => {
      const got = await get(args);
      return { exists: got.exists, value: got.value };
    };
    await expect(a.kv.read("doc/k")).rejects.toMatchObject({ name: "DataError", kind: "schema" });
    a.calls.length = 0;
    await expect(a.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: 2 }))).rejects.toMatchObject({ name: "DataError", kind: "schema" });
    expect(count(a, "set", "doc/k")).toBe(0);
  });

  test("a write answered without an etag is not what the page's next update starts from", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    await a.kv.update<Doc>("doc/k", () => ({ n: 0, list: [] }), { create: true });
    const set = a.host.storage.set;
    a.host.storage.set = async (args) => {
      const { size_bytes } = await set(args);
      return { size_bytes } as Awaited<ReturnType<typeof set>>;
    };
    await a.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: 1 }));
    await b.kv.update<Doc>("doc/k", (now) => ({ ...now!, list: [...now!.list!, "b"] }));
    // Started from a copy with no etag, this write would carry no condition, and take b's away.
    await a.kv.update<Doc>("doc/k", (now) => ({ ...now!, n: 2 }));
    expect(await server(store).value<Doc>("doc/k")).toMatchObject({ n: 2, list: ["b"] });
  });
});
