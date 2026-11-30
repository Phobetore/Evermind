import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { AssistState } from "../types";
import { FakeHost, FakeStore, type Call, type Link } from "./fake/store";
import { openWindow } from "./fake/window";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 10, 30, 10) });
});
afterEach(() => vi.useRealTimers());

type Hook = (call: Call, key: string) => void | Promise<void>;

/** A window, its modules, and every call it made, with the key each named. */
async function windowOn(store: FakeStore, options: { window?: string; link?: Link } = {}) {
  const { host, data } = await openWindow(store, options);
  const calls: { call: Call; key: string }[] = [];
  const w = { host, data, calls, before: null as Hook | null };
  host.beforeCall = async (call, key) => {
    calls.push({ call, key });
    await w.before?.(call, key);
  };
  return w;
}

type Win = Awaited<ReturnType<typeof windowOn>>;

/** The server as a test sees it, with no window in between. */
function server(store: FakeStore) {
  const { storage } = new FakeHost(store);
  return {
    value: async <T = Record<string, unknown>>(key: string) => {
      const got = await storage.get({ key });
      return got.exists ? (got.value as T) : null;
    },
    keys: async (prefix: string) => (await storage.list({ prefix, limit: 500 })).items.map((item) => item.key),
  };
}

async function until(done: () => boolean | Promise<boolean>, most = 10 * MINUTE, step = 100): Promise<void> {
  for (let ms = 0; ms < most; ms += step) {
    if (await done()) return;
    await vi.advanceTimersByTimeAsync(step);
  }
  throw new Error("It never came.");
}

/** What a call gives, the clock let run until it does. */
async function settled<T>(work: Promise<T>, most = 10 * MINUTE): Promise<T> {
  let out: { value: T } | { error: unknown } | null = null;
  work.then((value) => (out = { value }), (error: unknown) => (out = { error }));
  await until(() => out !== null, most);
  const got = out as unknown as { value: T } | { error: unknown };
  if ("error" in got) throw got.error;
  return got.value;
}

const refusal = (work: Promise<unknown>) => settled(work).then(() => null, (error: unknown) => error);

const CARD = {
  name: "Mira", tagline: "A thief of the docks", description: "She lives by the harbour, and steals from it.",
  personality: "Quick, wary.", scenario: "A night market.", greeting: "Looking for something?",
  alternate_greetings: ["You again."], example_dialogues: "<START>\n{{user}}: Hi.\n{{char}}: Hm.",
  tags: ["thief"], lore_entries: [{ keys: ["Docks"], content: "Where the ships come in." }],
};

/** A text in pieces of `size` characters, as a model writes it. */
const piecesOf = (text: string, size = 12) => Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));

/** A card written slowly, a piece every half second. */
const slowCard = (card: Record<string, unknown> = CARD) => ({ pieces: piecesOf(JSON.stringify(card)), every: 500 });

const ask = (over: Record<string, unknown> = {}) =>
  ({ prompt: "A thief of the docks.", kind: "character", existing: {}, model_id: null, client_id: `c-${Math.random()}`, ...over }) as never;

const begin = async (w: Win, over: Record<string, unknown> = {}) => (await settled(w.data.characters.assist.start(ask(over)))).id;

const stateOf = (w: Win, id: string) => settled(w.data.characters.assist.state(id));
const rootOf = (store: FakeStore, id: string) => server(store).value<Record<string, unknown>>(`t/assist/${id}`);

/** Asks how the card stands every second, as the editor does, until it has ended. */
async function followed(w: Win, id: string, most = 5 * MINUTE): Promise<AssistState[]> {
  const states: AssistState[] = [];
  for (let ms = 0; ms < most; ms += SECOND) {
    const now = await stateOf(w, id);
    states.push(now);
    if (!now.running) return states;
    await vi.advanceTimersByTimeAsync(SECOND);
  }
  throw new Error("It never ended.");
}

describe("a card written by the assistant", () => {
  test("the card is written in sight, its fields complete one after the other, and ends whole", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    store.model.queue("stream", slowCard());
    const id = await begin(a);
    const states = await followed(a, id);
    const running = states.filter((s) => s.running);
    // Seen under way with some fields complete and others not yet.
    expect(running.some((s) => s.fields.includes("name") && !s.fields.includes("greeting"))).toBe(true);
    for (const [i, s] of running.entries()) {
      if (i > 0) expect(s.fields.length).toBeGreaterThanOrEqual(running[i - 1].fields.length);
      expect(s.draft).toBeNull();
    }
    const end = states.at(-1)!;
    expect(end).toMatchObject({ running: false, missing: [], error: null, cut: false, stopped: false });
    expect(end.draft).toMatchObject({ name: "Mira", tags: ["thief"], lore_entries: [{ keys: ["Docks"], content: "Where the ships come in." }] });
    expect(store.model.streams).toHaveLength(1);
    expect(store.model.streams[0].mark).toBe(`t/assist/${id}`);
    expect(await rootOf(store, id)).toMatchObject({ done: true, text: "" });
  });

  test("the model is always sent a ceiling, raised to what a whole card needs", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    store.model.queue("stream", { pieces: [JSON.stringify(CARD)] });
    await begin(a);
    const asked = store.model.streams[0].request.maxTokens;
    expect(asked).toEqual(expect.any(Number));
    expect(asked).toBeGreaterThanOrEqual(1024);
  });

  test("a card being written is seen from another window, whose time never goes back", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    store.model.queue("stream", slowCard());
    const id = await begin(a);
    const b = await windowOn(store);
    const states = await followed(b, id);
    expect(states.filter((s) => s.running).some((s) => s.fields.includes("name"))).toBe(true);
    for (const [i, s] of states.entries()) if (i > 0) expect(s.seconds).toBeGreaterThanOrEqual(states[i - 1].seconds);
    expect(states.at(-1)).toMatchObject({ running: false, error: null, draft: { name: "Mira" } });
    expect(store.model.streams).toHaveLength(1);
  });

  test("a card's time shown in another window never goes back, when the page writing it is on a slow link", async () => {
    const store = new FakeStore();
    // Each root goes up later after its count than the one before, as it grows.
    const a = await windowOn(store, { link: { rate: 10_000, base: 0 } });
    const long = `{"name": "Mira", "description": "${"x".repeat(190_000)}"}`;
    store.model.queue("stream", { pieces: piecesOf(long, 2_000), every: 400 });
    const id = await begin(a);
    const b = await windowOn(store);
    const states = await followed(b, id, 10 * MINUTE);
    // Under way, never back; once ended, the time its page counted, which stops there.
    const running = states.filter((s) => s.running);
    expect(running.length).toBeGreaterThan(5);
    for (const [i, s] of running.entries()) if (i > 0) expect(s.seconds).toBeGreaterThanOrEqual(running[i - 1].seconds);
    expect(states.at(-1)).toMatchObject({ running: false, draft: { name: "Mira" } });
  });

  test("the time stops counting when the card is done", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    store.model.queue("stream", { pieces: piecesOf(JSON.stringify(CARD), 40), every: 500 });
    const id = await begin(a);
    const end = (await followed(a, id)).at(-1)!;
    expect(end.seconds).toBeGreaterThan(2);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect((await stateOf(a, id)).seconds).toBe(end.seconds);
    const b = await windowOn(store);
    expect((await stateOf(b, id)).seconds).toBe(end.seconds);
  });

  test("a card whose window was reloaded keeps the fields that were complete, and says the window closed", async () => {
    const store = new FakeStore();
    const a = await windowOn(store, { window: "W" });
    store.model.queue("stream", slowCard());
    const id = await begin(a);
    await until(async () => String((await rootOf(store, id))?.text ?? "").includes('"description"'));
    a.host.halt();
    const reloaded = await windowOn(store, { window: "W" });
    const at = Date.now();
    // Still under way while its root is fresh: a reload is never told apart from a second tab.
    expect(await stateOf(reloaded, id)).toMatchObject({ running: true });
    const states = await followed(reloaded, id);
    const end = states.at(-1)!;
    expect(Date.now() - at).toBeLessThan(90 * SECOND);
    expect(end.error).toMatchObject({ kind: "window_closed" });
    expect(end.draft).toMatchObject({ name: "Mira", tagline: "A thief of the docks" });
    expect(end.missing).toContain("personality");
    expect(store.model.streams).toHaveLength(1);
  });

  test("a brief the host's window holds goes; a longer one is refused before the model, with its length", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    store.model.queue("stream", { pieces: [JSON.stringify(CARD)] });
    await begin(a, { prompt: "a".repeat(45_000) });
    expect(store.model.streams).toHaveLength(1);
    const before = await server(store).keys("t/assist/");
    for (const length of [60_000, 120_000]) {
      const refused = await refusal(a.data.characters.assist.start(ask({ prompt: "a".repeat(length) })));
      expect(refused).toMatchObject({ kind: "brief_too_long", status: 422, params: { context: 16_384 } });
    }
    const said = await refusal(a.data.characters.assist.start(ask({ prompt: "a".repeat(60_000) })));
    expect(said).toMatchObject({ params: { needed: 19_100, context: 16_384 } });
    expect(store.model.streams).toHaveLength(1);
    expect(await server(store).keys("t/assist/")).toEqual(before);
  });

  test("a brief the server would refuse is refused the same way, and nothing is written", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    expect(await refusal(a.data.characters.assist.start(ask({ prompt: "ab" })))).toMatchObject({
      status: 422, kind: "text_too_short", params: { limit: 3, length: 2 },
    });
    expect(await refusal(a.data.characters.assist.start(ask({ client_id: "c".repeat(65) })))).toMatchObject({
      status: 422, kind: "text_too_long", params: { limit: 64, length: 65 },
    });
    expect(await server(store).keys("t/assist/")).toEqual([]);
    expect(await server(store).keys("ta/")).toEqual([]);
    expect(store.model.streams).toHaveLength(0);
  });

  test("asked again under the same client id, start is the card begun the first time", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    store.model.queue("stream", slowCard());
    const [one, two] = await settled(Promise.all([
      a.data.characters.assist.start(ask({ client_id: "same" })), a.data.characters.assist.start(ask({ client_id: "same" })),
    ]));
    expect(two.id).toBe(one.id);
    expect((await settled(a.data.characters.assist.start(ask({ client_id: "same" })))).id).toBe(one.id);
    expect(store.model.streams).toHaveLength(1);
    expect(await server(store).keys("t/assist/")).toEqual([`t/assist/${one.id}`]);
  });

  test("a card whose root could not be written starts no stream, and the next start under the same client id makes one", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    let failed = false;
    a.before = (call, key) => {
      if (call === "set" && key.startsWith("t/assist/") && !failed) {
        failed = true;
        a.host.failNext("set", "quota_exceeded");
      }
    };
    expect(await refusal(a.data.characters.assist.start(ask({ client_id: "same" })))).toMatchObject({ kind: "storage_full" });
    expect(store.model.streams).toHaveLength(0);
    store.model.queue("stream", { pieces: [JSON.stringify(CARD)] });
    const id = await begin(a, { client_id: "same" });
    expect(store.model.streams).toHaveLength(1);
    expect(await server(store).keys("t/assist/")).toEqual([`t/assist/${id}`]);
  });

  test("stopping keeps what was complete", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    store.model.queue("stream", slowCard());
    const id = await begin(a);
    await until(async () => (await a.data.characters.assist.state(id)).fields.includes("tagline"));
    const stopped = await settled(a.data.characters.assist.stop(id));
    expect(stopped).toMatchObject({ running: false, stopped: true, error: null, cut: false });
    expect(stopped.draft).toMatchObject({ name: "Mira", tagline: "A thief of the docks" });
    expect(stopped.missing).toEqual(expect.arrayContaining(["greeting", "tags"]));
    await until(async () => (await rootOf(store, id))?.done === true);
    expect(await rootOf(store, id)).toMatchObject({ stopped: true, text: "" });
  });

  test("a field the person already wrote is never replaced, in this window or another", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    store.model.queue("stream", { pieces: [JSON.stringify(CARD)] });
    const existing = { name: "Kept", tags: ["mine"], lore_entries: [{ keys: ["docks"], content: "Mine too." }] };
    const id = await begin(a, { existing });
    const end = (await followed(a, id)).at(-1)!;
    expect(end.draft).toMatchObject({ name: "Kept", tags: ["mine"], tagline: "A thief of the docks" });
    // An entry on a subject the book already has is not added again, and the book lacks nothing.
    expect(end.draft).not.toHaveProperty("lore_entries");
    expect(end.missing).toEqual([]);
    // What the person wrote is not carried by the root, and is put back over the model's fields.
    await until(async () => (await rootOf(store, id))?.done === true);
    expect((await rootOf(store, id))!.draft).not.toHaveProperty("name");
    const b = await windowOn(store);
    expect((await stateOf(b, id)).draft).toEqual(end.draft);
  });

  test("stopping from another window ends it, the page writing it seeing the stop", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    store.model.queue("stream", slowCard());
    const id = await begin(a);
    await until(async () => (await a.data.characters.assist.state(id)).fields.includes("name"));
    const b = await windowOn(store);
    const at = Date.now();
    const stopped = await settled(b.data.characters.assist.stop(id));
    expect(Date.now() - at).toBeLessThan(30 * SECOND);
    expect(stopped).toMatchObject({ running: false, stopped: true, error: null, draft: { name: "Mira" } });
    expect(await stateOf(a, id)).toMatchObject({ running: false, stopped: true });
    expect(store.model.streams).toHaveLength(1);
  });

  test("stopping a card whose page died ends it after a minute without a beat", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    store.model.queue("stream", slowCard());
    const id = await begin(a);
    await until(async () => String((await rootOf(store, id))?.text ?? "").includes('"tagline"'));
    a.host.halt();
    const b = await windowOn(store);
    const at = Date.now();
    const stopped = await settled(b.data.characters.assist.stop(id));
    expect(Date.now() - at).toBeGreaterThanOrEqual(STOP_WAIT);
    expect(Date.now() - at).toBeLessThan(STOP_WAIT + 25 * SECOND);
    expect(stopped).toMatchObject({ running: false, stopped: true, error: null, draft: { name: "Mira" } });
  });

  test("an answer that reaches 200 KB stops there, and is cut as the server says it", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const long = `{"name": "Mira", "tagline": "A thief", "description": "${"x".repeat(250_000)}`;
    store.model.queue("stream", { pieces: piecesOf(long, 10_000), every: 200 });
    const id = await begin(a);
    const end = (await followed(a, id)).at(-1)!;
    expect(end).toMatchObject({ running: false, cut: true, error: null, draft: { name: "Mira", tagline: "A thief" } });
    expect(end.written).toBeLessThanOrEqual(200_000);
    expect(end.written).toBeGreaterThan(190_000);
    expect(end.missing).toContain("description");
  });

  test("a card is written even when the server's time cannot be told", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    a.before = (call, key) => {
      if (call === "set" && key === "meta/clock") a.host.failNext("set", "quota_exceeded");
    };
    store.model.queue("stream", { pieces: [JSON.stringify(CARD)] });
    const id = await begin(a);
    expect((await followed(a, id)).at(-1)).toMatchObject({ running: false, error: null, draft: { name: "Mira" } });
    expect(await rootOf(store, id)).toMatchObject({ started: null, done: true });
  });

  test("an unknown card is not found", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const unknown = { kind: "not_found", resource: "assist" };
    expect(await refusal(a.data.characters.assist.state("f".repeat(32)))).toMatchObject(unknown);
    expect(await refusal(a.data.characters.assist.stop("f".repeat(32)))).toMatchObject(unknown);
  });
});

const STOP_WAIT = MINUTE;
