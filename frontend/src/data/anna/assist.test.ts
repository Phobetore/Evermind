import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { estimateTokens } from "@/engine/tokens";
import type { AssistState } from "../types";
import { failureOf, TEXT_MAX } from "./assist";
import { FakeHost, FakeStore, type Call, type Link } from "./fake/store";
import { sizeOf } from "./kv";
import { openWindow } from "./fake/window";
import { COMPLETE_MAX, CONTEXT_MARGIN, DEFAULT_MODEL, HOST_WINDOW } from "./model";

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

  test("a card whose model counted reasoning teaches the model served it reasons, however the card ended", async () => {
    for (const pieces of [[JSON.stringify(CARD)], []]) {
      const store = new FakeStore();
      const a = await windowOn(store);
      store.model.queue("stream", { pieces, model: "card-model", usage: { prompt: 500, completion: 900, reasoning: 300 } });
      const id = await begin(a);
      const end = (await followed(a, id)).at(-1)!;
      expect(end.error === null, String(pieces.length)).toBe(pieces.length > 0);
      await until(async () => (await server(store).value("hm/card-model")) !== null, MINUTE);
      expect(await server(store).value("hm/card-model")).toMatchObject({ reasons: 1 });
    }
  });

  test.each<[string, string | undefined, string[], number | undefined, string]>([
    ["counted", undefined, [], 4096, "model_only_thought"],
    ["counted, another model served", "card-model", [], 4096, "model_only_thought"],
    ["that the host did not count", undefined, [], undefined, "model_only_thought"],
    ["written between tags", undefined, ["<think>A thief, ", "or a guard?"], undefined, "model_unreadable"],
    ["written between tags, a word of the card after it", undefined, ["<think>A thief.</think>", '{"name": "Mi'], undefined, "model_unreadable"],
  ])("a card whose room went in thinking is given the most a plain call may write at the next press: %s", async (_, model, pieces, reasoning, kind) => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const thinks = { pieces, stop: "maxTokens" as const, model, usage: { prompt: 500, completion: 4096, ...(reasoning ? { reasoning } : {}) } };
    store.model.queue("stream", thinks, { pieces: [JSON.stringify(CARD)], model });
    expect((await followed(a, await begin(a))).at(-1)!.error).toMatchObject({ kind });
    // Pressed again at once, before anything else is asked of the store.
    expect((await followed(a, await begin(a))).at(-1)!).toMatchObject({ error: null, draft: { name: "Mira" } });
    const [first, second] = store.model.streams.map((s) => s.request);
    expect(first.maxTokens).toBe(4096);
    expect(second.maxTokens).toBe(COMPLETE_MAX);
  });

  test("a card of a model known to reason, whose brief is long, is given what the window leaves", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await new FakeHost(store).storage.set({ key: `hm/${DEFAULT_MODEL}`, value: { reasons: 1 } });
    await begin(a, { prompt: "a".repeat(34_000) });
    const { systemPrompt, messages, maxTokens } = store.model.streams[0].request;
    const prompt = estimateTokens(systemPrompt!) + messages.reduce((n, m) => n + estimateTokens(m.content), 0);
    expect(maxTokens).toBe(HOST_WINDOW - prompt - CONTEXT_MARGIN);
    expect(maxTokens).toBeGreaterThan(4096);
    expect(maxTokens).toBeLessThan(COMPLETE_MAX);
  });

  test("a card whose model is known to reason waits five minutes for its first word, then two for each, one of another model two", async () => {
    const card = [JSON.stringify(CARD)];
    const said = async (script: Parameters<FakeStore["model"]["queue"]>[1], knows: boolean) => {
      const store = new FakeStore();
      const a = await windowOn(store);
      if (knows) await new FakeHost(store).storage.set({ key: `hm/${DEFAULT_MODEL}`, value: { reasons: 1 } });
      store.model.queue("stream", script);
      return (await followed(a, await begin(a), 15 * MINUTE)).at(-1)!;
    };
    const lost = { error: { kind: "model_connection_lost" } };
    const whole = { error: null, draft: { name: "Mira" } };
    expect(await said({ pieces: card, firstAfter: 290 * SECOND }, true)).toMatchObject(whole);
    expect(await said({ pieces: card, firstAfter: 310 * SECOND }, true)).toMatchObject(lost);
    expect(await said({ pieces: ['{"name": "Mi', 'ra"}'], every: 130 * SECOND }, true)).toMatchObject(lost);
    expect(await said({ pieces: card, firstAfter: 130 * SECOND }, false)).toMatchObject(lost);
  });

  test("an answer of blanks is a card that could not be read, never only thought, as the server says it", async () => {
    for (const reasoning of [0, 300]) {
      const store = new FakeStore();
      const a = await windowOn(store);
      store.model.queue("stream", { pieces: [" ", "\n"], stop: "maxTokens", usage: { prompt: 500, completion: 900, reasoning } });
      const end = (await followed(a, await begin(a))).at(-1)!;
      expect(end.error).toMatchObject({ kind: "model_unreadable" });
    }
  });

  test("a model that answers in words has them told, from the page that asked and from the root any window reads", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store, { window: "b" });
    const words = "I would rather not write this one.\n\nWhat about her rival, the harbour master?";
    const error = {
      error: "The model answered in words, and wrote no card. Put the idea another way.", kind: "model_no_card", said: words,
    };
    store.model.queue("stream", { pieces: piecesOf(words) });
    const id = await begin(a);
    expect((await followed(a, id)).at(-1)!).toMatchObject({ draft: null, unread: false, error });
    await until(async () => (await rootOf(store, id))?.done === true, MINUTE);
    expect((await stateOf(b, id)).error).toEqual(error);
  });

  test("a card too dear for the credit left in the room thinking needs is asked once more in a card's own", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await new FakeHost(store).storage.set({ key: `hm/${DEFAULT_MODEL}`, value: { reasons: 1 } });
    // What the credit left pays for, at the most a request may write.
    let pays = 4096;
    const asked: (number | null)[] = [];
    store.model.answer("stream", ({ request }) => {
      const maxTokens = request!.maxTokens ?? null;
      asked.push(maxTokens);
      return (maxTokens ?? Infinity) > pays ? { pieces: [], fail: { code: "quota_exceeded", after: -1 } } : { pieces: [JSON.stringify(CARD)] };
    });
    expect((await followed(a, await begin(a))).at(-1)!).toMatchObject({ error: null, draft: { name: "Mira" } });
    expect(asked).toEqual([COMPLETE_MAX, 4096]);
    // Refused in its own room too: said, and asked no more.
    pays = 0;
    expect((await followed(a, await begin(a))).at(-1)!.error).toMatchObject({ kind: "model_no_credit" });
    expect(asked).toHaveLength(4);
  });

  test("a card stopped while its model says nothing ends there and then, though its model is known to reason for long", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await new FakeHost(store).storage.set({ key: `hm/${DEFAULT_MODEL}`, value: { reasons: 1 } });
    store.model.queue("stream", { pieces: [JSON.stringify(CARD)], firstAfter: 290 * SECOND });
    const id = await begin(a);
    await vi.advanceTimersByTimeAsync(30 * SECOND);
    const asked = Date.now();
    expect(await settled(a.data.characters.assist.stop(id), 5 * SECOND)).toMatchObject({ running: false, stopped: true, error: null });
    expect(Date.now() - asked).toBeLessThan(2 * SECOND);
  });

  test("a card pressed again knows what the last one showed, though the store never answers of it", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    store.model.queue(
      "stream", { pieces: [], stop: "maxTokens", usage: { prompt: 500, completion: 4096, reasoning: 4096 } }, { pieces: [JSON.stringify(CARD)] },
    );
    a.before = (call, key) => (call === "set" && key.startsWith("hm/") ? new Promise(() => {}) : undefined);
    await followed(a, await begin(a), 30 * SECOND);
    expect(await server(store).keys("hm/")).toEqual([]);
    await settled(a.data.characters.assist.start(ask()), 30 * SECOND);
    expect(store.model.streams[1].request.maxTokens).toBe(COMPLETE_MAX);
  });

  test("the model is always sent a ceiling, raised to what a whole card needs", async () => {
    // A way whose reply is given little room, and one that leaves the room to the model.
    for (const room of [300, null]) {
      const store = new FakeStore();
      const a = await windowOn(store);
      // Measured, and never seen to reason.
      await new FakeHost(store).storage.set({ key: `hm/${DEFAULT_MODEL}`, value: { usage_seen: 1 } });
      await settled(a.data.ways.update("balanced", { reply_room: room } as never));
      store.model.queue("stream", { pieces: [JSON.stringify(CARD)] });
      await begin(a);
      // A short brief leaves the host's window room for the most a card is given.
      expect(store.model.streams[0].request.maxTokens, String(room)).toBe(4096);
    }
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
    // The root is read again only when its listing moved: once per write at most, not per look.
    const key = `t/assist/${id}`;
    const reads = b.calls.filter((c) => c.call === "get" && c.key === key).length;
    const writes = a.calls.filter((c) => c.call === "set" && c.key === key).length;
    expect(reads).toBeLessThanOrEqual(writes);
    expect(states.length).toBeGreaterThan(reads + 3);
  });

  test("a card seen from another window counts its time between two writes of its page", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    store.model.queue("stream", slowCard());
    const id = await begin(a);
    await until(async () => String((await rootOf(store, id))?.text ?? "").includes('"name"'));
    // Its page goes silent: the root stays as it was, and fresh, for a while.
    a.host.halt();
    const b = await windowOn(store);
    const first = await stateOf(b, id);
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    const later = await stateOf(b, id);
    expect(later.running).toBe(true);
    expect(later.seconds - first.seconds).toBeGreaterThanOrEqual(4.9);
  });

  test("a window that read the root before its page beat again ends nothing, and the card goes on", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    store.model.queue("stream", slowCard());
    const id = await begin(a);
    const key = `t/assist/${id}`;
    const b = await windowOn(store);
    // Seen once, so that its clock is measured against the server's.
    expect(await stateOf(b, id)).toMatchObject({ running: true });
    await vi.advanceTimersByTimeAsync(SECOND);
    let read: number | null = null;
    b.before = async (call, k) => {
      if (k !== key) return;
      if (call === "list" && read === null) {
        // Listed as if its page had been silent past a minute.
        read = (await rootOf(store, id))!.beat as number;
        store.setDate(key, stamp(Date.now() - 2 * MINUTE));
      } else if (call !== "list" && read !== null) {
        b.before = null;
        // Its page beats between this window's read and its end.
        const seenBeat = read;
        while (((await rootOf(store, id))!.beat as number) <= seenBeat) await new Promise((r) => setTimeout(r, 100));
      }
    };
    expect(await stateOf(b, id)).toMatchObject({ running: true, error: null });
    expect(read).not.toBeNull();
    const end = (await followed(b, id)).at(-1)!;
    expect(end).toMatchObject({ running: false, error: null, missing: [], draft: { name: "Mira", greeting: "Looking for something?" } });
    expect(store.model.streams).toHaveLength(1);
  });

  test("a card another window ended stays ended, its page letting it go at its next beat", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    store.model.queue("stream", slowCard());
    const id = await begin(a);
    const key = `t/assist/${id}`;
    await until(async () => String((await rootOf(store, id))?.text ?? "").includes('"tagline"'));
    const b = await windowOn(store);
    expect(await stateOf(b, id)).toMatchObject({ running: true });
    await vi.advanceTimersByTimeAsync(SECOND);
    // Listed as if its page had been silent past a minute: ended there, its window taken for closed.
    store.setDate(key, stamp(Date.now() - 2 * MINUTE));
    expect(await stateOf(b, id)).toMatchObject({ running: false, error: { kind: "window_closed" } });
    const endedRoot = await rootOf(store, id);
    expect(endedRoot).toMatchObject({ done: true, text: "" });
    await vi.advanceTimersByTimeAsync(30 * SECOND);
    expect(await rootOf(store, id)).toEqual(endedRoot);
    expect(await stateOf(a, id)).toMatchObject({ running: false, error: { kind: "window_closed" } });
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
    // A page that beats only every twenty seconds is alive: its card is never ended for it.
    const end = states.at(-1)!;
    expect(end).toMatchObject({ running: false, error: null, cut: false, draft: { name: "Mira" } });
    expect(end.draft!.description).toHaveLength(190_000);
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

  test("a card whose stream went quiet as its phone slept ends after two minutes, keeping what was complete", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    store.model.queue("stream", slowCard());
    const id = await begin(a);
    await until(async () => (await a.data.characters.assist.state(id)).fields.includes("tagline"));
    // The phone locks: the stream it was reading says nothing more, not even its end.
    a.host.sleep();
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    a.host.wake();
    const at = Date.now();
    const end = (await followed(a, id)).at(-1)!;
    expect(Date.now() - at).toBeLessThan(3 * MINUTE);
    expect(end.error).toMatchObject({ kind: "model_connection_lost" });
    expect(end.draft).toMatchObject({ name: "Mira", tagline: "A thief of the docks" });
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

  test("stopping a card whose page has been silent past a minute ends it at once, stopped", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    store.model.queue("stream", slowCard());
    const id = await begin(a);
    await until(async () => String((await rootOf(store, id))?.text ?? "").includes('"tagline"'));
    a.host.halt();
    const b = await windowOn(store);
    expect(await stateOf(b, id)).toMatchObject({ running: true });
    await vi.advanceTimersByTimeAsync(SECOND);
    store.setDate(`t/assist/${id}`, stamp(Date.now() - 2 * MINUTE));
    const at = Date.now();
    const stopped = await settled(b.data.characters.assist.stop(id));
    expect(Date.now() - at).toBeLessThan(5 * SECOND);
    expect(stopped).toMatchObject({ running: false, stopped: true, error: null, draft: { name: "Mira" } });
  });

  test("the end of a card refused once for a passing reason is written again, whole in every window", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    let sets = 0;
    a.before = (call, key) => {
      // The first write makes the root; the next, with a card written at once, is its end: refused
      // at each of the storage's own attempts, it is refused to the page.
      if (call === "set" && key.startsWith("t/assist/") && ++sets >= 2 && sets <= 7) a.host.failNext("set", "rate_limited");
    };
    store.model.queue("stream", { pieces: [JSON.stringify(CARD)] });
    const id = await begin(a);
    await until(async () => (await rootOf(store, id))?.done === true);
    expect(sets).toBeGreaterThanOrEqual(8);
    const whole = { running: false, error: null, missing: [], draft: { name: "Mira", greeting: "Looking for something?" } };
    expect(await stateOf(a, id)).toMatchObject(whole);
    const b = await windowOn(store);
    expect(await stateOf(b, id)).toMatchObject(whole);
  });

  test("the end of a card the storage refuses for good is still given in its page, the refusal said", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    let sets = 0;
    a.before = (call, key) => {
      if (call === "set" && key.startsWith("t/assist/") && ++sets === 2) a.host.failNext("set", "quota_exceeded");
    };
    store.model.queue("stream", { pieces: [JSON.stringify(CARD)] });
    const id = await begin(a);
    await until(() => sets >= 2);
    await vi.advanceTimersByTimeAsync(SECOND);
    for (const wait of [0, 2 * MINUTE]) {
      await vi.advanceTimersByTimeAsync(wait);
      expect(await stateOf(a, id)).toMatchObject({
        running: false, missing: [], error: { kind: "storage_full" }, draft: { name: "Mira", greeting: "Looking for something?" },
      });
    }
  });

  test("an answer of characters of several bytes is cut by its bytes, at a whole character", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const head = `{"name": "Mira", "tagline": "A thief", "description": "`;
    const characters = Array.from(head + "日😀".repeat(40_000));
    // The longest run of whole characters whose size, as the storage counts it, is within the bound.
    let kept = 0;
    let bytes = 2;
    for (const character of characters) {
      if (bytes + sizeOf(character) - 2 > TEXT_MAX) break;
      bytes += sizeOf(character) - 2;
      kept++;
    }
    expect(bytes).toBeGreaterThan(TEXT_MAX - 4);
    // One piece that ends just short of the bound, one that would pass it by a few bytes, then the rest.
    const pieces = [characters.slice(0, kept - 6), characters.slice(kept - 6, kept + 6), characters.slice(kept + 6)].map((p) => p.join(""));
    store.model.queue("stream", { pieces, every: 200 });
    const id = await begin(a);
    const end = (await followed(a, id)).at(-1)!;
    expect(end).toMatchObject({ running: false, cut: true, error: null, draft: { name: "Mira", tagline: "A thief" } });
    expect(end.written).toBe(kept);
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

/** The card as a model breaks it: the dialogue of its other opening in straight quotes left as they
 *  are, the second before a comma, which no reading takes as text. */
const BROKEN = JSON.stringify(CARD).replace('"You again."', '"*She leans in.* \"Closer\", she whispers."');
/** The fields of CARD past that opening, whatever becomes of it. */
const AFTER = { example_dialogues: CARD.example_dialogues, tags: ["thief"], lore_entries: CARD.lore_entries };

describe("a card whose answer cannot be read whole", () => {
  test("keeps the fields past the break, says which is missing and that part was not read, in every window", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    store.model.queue("stream", { pieces: piecesOf(BROKEN), every: 100 });
    const id = await begin(a);
    const states = await followed(a, id);
    for (const running of states.slice(0, -1)) expect(running.unread).toBe(false);
    const end = states.at(-1)!;
    expect(end).toMatchObject({ running: false, unread: true, cut: false, stopped: false, error: null, missing: ["alternate_greetings"] });
    expect(end.draft).toMatchObject({ name: "Mira", greeting: "Looking for something?", ...AFTER });
    expect(end.draft).not.toHaveProperty("alternate_greetings");
    await until(async () => (await rootOf(store, id))?.done === true);
    expect(await rootOf(store, id)).toMatchObject({ unread: true });
    const b = await windowOn(store);
    expect(await stateOf(b, id)).toEqual(end);
  });

  test("is not said unread when it was cut for lack of room or stopped, and keeps what came all the same", async () => {
    const cutShort = BROKEN.slice(0, BROKEN.indexOf("Where the ships"));
    const store = new FakeStore();
    const a = await windowOn(store);
    store.model.queue("stream", { pieces: [cutShort], stop: "maxTokens" });
    const cut = (await followed(a, await begin(a))).at(-1)!;
    expect(cut).toMatchObject({ cut: true, unread: false, error: null, missing: ["alternate_greetings", "lore_entries"], draft: { tags: ["thief"] } });

    store.model.queue("stream", { pieces: [cutShort, "!"], every: MINUTE });
    const id = await begin(a);
    await until(async () => (await a.data.characters.assist.state(id)).written === cutShort.length);
    const stopped = await settled(a.data.characters.assist.stop(id));
    expect(stopped).toMatchObject({ stopped: true, unread: false, error: null, missing: ["alternate_greetings", "lore_entries"], draft: { tags: ["thief"] } });
  });

  test("ended before a card said whether it was read whole, is not said unread", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    store.model.queue("stream", { pieces: [BROKEN] });
    const id = await begin(a);
    await until(async () => (await rootOf(store, id))?.done === true);
    const { unread, ...before } = (await rootOf(store, id))!;
    expect(unread).toBe(true);
    await new FakeHost(store).storage.set({ key: `t/assist/${id}`, value: before });
    const b = await windowOn(store);
    expect(await stateOf(b, id)).toMatchObject({ running: false, unread: false, missing: ["alternate_greetings"] });
  });

  test("ended by another window once its page is gone, keeps the fields past the break, and says the window closed", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    store.model.queue("stream", { pieces: piecesOf(BROKEN), every: 2 * SECOND });
    const id = await begin(a);
    await until(async () => String((await rootOf(store, id))?.text ?? "").includes('"lore_entries"'));
    a.host.halt();
    const b = await windowOn(store);
    const end = (await followed(b, id)).at(-1)!;
    expect(end).toMatchObject({ unread: false, error: { kind: "window_closed" }, missing: ["alternate_greetings", "lore_entries"] });
    expect(end.draft).toMatchObject({ name: "Mira", tags: ["thief"], example_dialogues: CARD.example_dialogues });
  });
});

describe("the lorebook entry being typed as a card is asked for", () => {
  const TYPED = { keys: ["Élise"], content: "Élise keeps the toll bridge." };
  const WRITTEN = JSON.stringify({ name: "Mira", lore_entries: [
    { keys: ["the toll bridge", "elise"], content: "Its keeper, again." }, { keys: ["Docks"], content: "Where the ships come in." },
  ] });

  test("is told to the model, and what the model writes on its subject is left out, whichever window reads it", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    store.model.queue("stream", { pieces: piecesOf(WRITTEN), every: 500 });
    const id = await begin(a, { existing: { lore_draft: TYPED } });
    expect(store.model.streams[0].request.messages.at(-1)!.content).toContain("(cover other subjects):\nÉlise\n");
    const b = await windowOn(store);
    const [, theirs] = [await stateOf(a, id), await followed(b, id)];
    const ours = await stateOf(a, id);
    for (const end of [ours, theirs.at(-1)!]) {
      expect(end).toMatchObject({ running: false, lore: 1, error: null });
      expect(end.draft).toEqual({ name: "Mira", lore_entries: [{ keys: ["Docks"], content: "Where the ships come in." }] });
    }
    // Counted as it comes, one entry at most is ever shown done.
    expect(Math.max(...theirs.map((s) => s.lore))).toBe(1);
  });

  test("is still known to the window that ends the card of a page gone", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    store.model.queue("stream", { pieces: [...piecesOf(WRITTEN, 40), " "], every: 10 * SECOND });
    const id = await begin(a, { existing: { lore_draft: TYPED } });
    await until(async () => String((await rootOf(store, id))?.text ?? "").includes("come in."));
    a.host.halt();
    const b = await windowOn(store);
    const end = (await followed(b, id)).at(-1)!;
    expect(end).toMatchObject({ error: { kind: "window_closed" }, lore: 1 });
    expect(end.draft).toEqual({ name: "Mira", lore_entries: [{ keys: ["Docks"], content: "Where the ships come in." }] });
  });

  test("with keywords that outgrow the model's window, is the card's doing, not the brief's", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const refused = await refusal(a.data.characters.assist.start(ask({ existing: { lore_draft: { keys: ["y".repeat(60_000)], content: "c" } } })));
    expect(refused).toMatchObject({ kind: "card_too_long", status: 422 });
    expect(store.model.streams).toHaveLength(0);
  });
});

const STOP_WAIT = MINUTE;

/** A date as the storage writes it. */
const stamp = (ms: number) => new Date(ms).toISOString().replace("Z", "") + "000";

test("a card that fails for a reason of no kind is said in plain words, and its own words go to the console", () => {
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect(failureOf(new Error("database is locked"))).toEqual({ kind: "internal", message: "database is locked" });
    expect(said.mock.calls.flat().map(String).join(" ")).toContain("database is locked");
    // One of a kind of its own is the page's to say: nothing goes to the console.
    said.mockClear();
    expect(failureOf({ kind: "storage_full", message: "Full." })).toEqual({ kind: "storage_full", message: "Full." });
    expect(said).not.toHaveBeenCalled();
  } finally {
    said.mockRestore();
  }
});
