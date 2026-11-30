import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Message } from "@/types";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import type { Script } from "./fake/model";
import { openWindow } from "./fake/window";
import type { Lease, StoredMemory } from "./memories";
import { LEASE_CALL_MS, LEASE_MS, UPLOAD_FLOOR } from "./pass";
import type { StoredMessage } from "./story";

// The memory keeping itself in the browser edition: a pass under its lease, the second ask with
// more room, the cadence after a whole reply, what the memory owes the changes of its story, and
// what is too large for one value kept in slices.

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 10, 30, 10) });
});
afterEach(() => vi.useRealTimers());

type Hook = (call: Call, key: string) => void | Promise<void>;

/** A window, its modules, and every call it made, with the key each named. */
async function windowOn(store: FakeStore, options: Parameters<typeof openWindow>[1] = {}) {
  const { host, data } = await openWindow(store, options);
  const [memories, story, kv, pass, clock] = await Promise.all([
    import("./memories"), import("./story"), import("./kv"), import("./pass"), import("./clock"),
  ]);
  const calls: { call: Call; key: string }[] = [];
  const w = { host, data, memories, story, kv, pass, clock, calls, before: null as Hook | null };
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
    put: (key: string, value: unknown) => storage.set({ key, value }),
    remove: (key: string) => storage.delete({ key }),
    keys: async (prefix: string) => (await storage.list({ prefix, limit: 500 })).items.map((i) => i.key),
  };
}

/** Lets the clock run, a tenth of a second at a time, until `done` says so, or `most` has passed. */
async function until(done: () => boolean | Promise<boolean>, most = 10 * MINUTE): Promise<void> {
  for (let ms = 0; ms < most; ms += 100) {
    if (await done()) return;
    await vi.advanceTimersByTimeAsync(100);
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

/** A model's answer to a pass. */
const pass = (facts: string[], summary: string | null = "So far."): Script => ({
  pieces: [JSON.stringify({ facts: facts.map((content) => ({ content })), ...(summary === null ? {} : { summary }) })],
});

let next = 0;
const newId = () => (++next).toString(16).padStart(32, "0");

/** A card, a conversation with its greeting, and `exchanges` of the person's message then a
 *  reply, written into the story as a turn leaves them. */
async function scene(exchanges = 0, text = (p: number) => `Turn number ${p}.`) {
  const store = new FakeStore();
  const a = await windowOn(store);
  const card = await a.data.characters.create({ name: "Ana", description: "A baker.", greeting: "Welcome." } as never);
  const convo = await a.data.conversations.create({ character_id: card.id, persona_id: null, model_id: null });
  const c = {
    store, a, id: convo.id, s: server(store),
    async talk(n: number, w: Win = a) {
      let at = (await w.story.head(convo.id))!.story.last_position;
      for (let i = 0; i < n * 2; i++) {
        at++;
        const made: Omit<StoredMessage, "position"> = {
          id: newId(), role: at % 2 ? "user" : "assistant", variants: [text(at)], active_index: 0, meta: {},
          created_at: "2026-11-30T10:00:00",
        };
        await w.story.append(convo.id, made, made.id);
      }
    },
    memory: async () => (await c.s.value<StoredMemory>(`f/${convo.id}`))!,
    messages: async (w: Win = a): Promise<Message[]> => (await w.story.read(convo.id))!.messages,
    asked: (i: number) => store.model.completions[i].request.messages[0].content,
  };
  await c.talk(exchanges);
  return c;
}

/** The turns a pass's request names, by their position. */
const turnsIn = (content: string) => [...content.matchAll(/\(turn (\d+)\)/g)].map((m) => Number(m[1]));

describe("a pass asked for", () => {
  test("Remember reads every turn the memory has not read, writes its facts and its summary, and lifts its lease in that write", async () => {
    const c = await scene(5);
    c.store.model.queue("complete", pass(["Ana bakes bread."], "Ana and Alex met."));

    const got = await settled(c.a.data.memories.extract(c.id));

    expect(got.facts_added.map((f) => [f.content, f.source_position, f.source])).toEqual([["Ana bakes bread.", 10, "auto"]]);
    expect(got.summary).toBe("Ana and Alex met.");
    expect(got.memories).toHaveLength(1);
    // The greeting is the card's, not a turn of the story.
    expect(turnsIn(c.asked(0))).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const memory = await c.memory();
    expect([memory.position, memory.summary, memory.running, memory.rows.map((r) => r.p)]).toEqual([10, "Ana and Alex met.", null, [10]]);
    expect(c.store.model.completions).toHaveLength(1);
    expect(c.store.model.completions[0]).toMatchObject({ mark: `f/${c.id}`, request: { thinking: false } });
  });

  test("a pass whose model counted reasoning teaches the model served it reasons, whether its answer reads or not", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", { ...pass(["Ana bakes bread."]), model: "pass-model", usage: { prompt: 500, completion: 90, reasoning: 30 } });
    await settled(c.a.data.memories.extract(c.id));
    expect(await c.s.value("hm/pass-model")).toMatchObject({ reasons: 1 });
    await c.talk(2);
    // Cut by its room, it is asked once more with more, and that answer, which thought, does not read.
    c.store.model.queue(
      "complete",
      { pieces: ['{"facts": ['], stop: "maxTokens", model: "other-pass-model" },
      { pieces: ["Not JSON."], model: "other-pass-model", usage: { prompt: 500, completion: 90, reasoning: 30 } },
    );
    expect(await refusal(c.a.data.memories.extract(c.id))).toMatchObject({ kind: "model_unreadable" });
    expect(await c.s.value("hm/other-pass-model")).toMatchObject({ reasons: 1 });
  });

  test("a window that asks while another's pass waits for the model is refused, and nothing is paid twice", async () => {
    const c = await scene(4);
    const b = await windowOn(c.store);
    c.store.model.queue("complete", { ...pass(["Once."]), firstAfter: 30 * SECOND });
    const first = c.a.data.memories.extract(c.id);
    await until(() => c.store.model.completions.length === 1);

    expect(await refusal(b.data.memories.extract(c.id))).toMatchObject({ kind: "memory_busy" });

    await settled(first);
    expect(c.store.model.completions).toHaveLength(1);
    expect((await b.data.memories.list(c.id)).map((f) => f.content)).toEqual(["Once."]);
  });

  test("a pass reads the story after its lease is written, never before", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", pass([]));
    c.a.calls.length = 0;

    await settled(c.a.data.memories.extract(c.id));

    const lease = c.a.calls.findIndex((x) => x.call === "set" && x.key === `f/${c.id}`);
    const story = c.a.calls.findIndex((x) => (x.call === "get" || x.call === "list") && x.key === `c/${c.id}`);
    expect(lease).toBeGreaterThanOrEqual(0);
    expect(story).toBeGreaterThan(lease);
  });

  test("a pass with nothing to read lifts its lease, asks nothing, and the next pass is not refused", async () => {
    const c = await scene(2);
    c.store.model.queue("complete", pass(["One."]));
    await settled(c.a.data.memories.extract(c.id));

    const again = await settled(c.a.data.memories.extract(c.id));

    expect(again.facts_added).toEqual([]);
    expect(c.store.model.completions).toHaveLength(1);
    expect((await c.memory()).running).toBeNull();
    await c.talk(1);
    const b = await windowOn(c.store);
    c.store.model.queue("complete", pass(["Two."]));
    expect((await settled(b.data.memories.extract(c.id))).facts_added.map((f) => f.content)).toEqual(["Two."]);
  });

  test("two windows that start a pass together pay for one", async () => {
    const c = await scene(4);
    const b = await windowOn(c.store);
    // Each has told the host's time already: two measures at once refuse each other.
    await settled(c.a.clock.serverTime());
    await settled(b.clock.serverTime());
    c.store.model.answer("complete", () => ({ ...pass(["Once."]), firstAfter: 20 * SECOND }));

    const [one, two] = await Promise.all([refusal(c.a.data.memories.extract(c.id)), refusal(b.data.memories.extract(c.id))]);

    expect(c.store.model.completions).toHaveLength(1);
    expect([one, two].filter((e) => e === null)).toHaveLength(1);
    expect([one, two].find((e) => e !== null)).toMatchObject({ kind: "memory_busy", status: 409 });
    expect((await c.a.data.memories.list(c.id)).map((f) => f.content)).toEqual(["Once."]);
  });

  test("a call to the model whose answer was lost keeps the lease until it lapses, and no second pass pays meanwhile", async () => {
    const c = await scene(4);
    c.store.model.queue("complete", { pieces: [], fail: { code: "transport", after: 0 } });

    expect(await refusal(c.a.data.memories.extract(c.id))).toMatchObject({ kind: "model_connection_lost" });

    const b = await windowOn(c.store);
    expect(await refusal(b.data.memories.extract(c.id))).toMatchObject({ kind: "memory_busy" });
    expect((await c.memory()).running).toMatchObject({ op: "extract" });
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(await refusal(b.data.memories.extract(c.id))).toMatchObject({ kind: "memory_busy" });
    expect(c.store.model.completions).toHaveLength(1);
    // Past its lease, the pass runs.
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    c.store.model.queue("complete", pass(["Late."]));
    expect((await settled(b.data.memories.extract(c.id))).facts_added.map((f) => f.content)).toEqual(["Late."]);
  });

  test("a pass cut short by its room is asked once more with more, and the next pass starts there", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", { pieces: ['{"facts": [{"content": "Ha'], stop: "maxTokens" }, pass(["Half kept."]));

    const got = await settled(c.a.data.memories.extract(c.id));

    expect(got.facts_added.map((f) => f.content)).toEqual(["Half kept."]);
    const [first, second] = c.store.model.completions;
    expect([undefined, 2048]).toContain(first.request.maxTokens);
    expect(second.request.maxTokens).toBe(8192);
    expect(c.store.model.completions).toHaveLength(2);

    // Learned: one call now, from that room.
    await c.talk(1);
    c.store.model.queue("complete", pass(["Third."]));
    await settled(c.a.data.memories.extract(c.id));
    expect(c.store.model.completions).toHaveLength(3);
    expect(c.store.model.completions[2].request.maxTokens).toBe(8192);
  });

  test("a pass that ran out of the most a plain call may write is not asked again", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", { pieces: ['{"facts": [{"content": "Ha'], stop: "maxTokens" }, pass(["Learned."]));
    await settled(c.a.data.memories.extract(c.id));
    await c.talk(1);
    // It starts from the room it learned, all a plain call may write: no more is left to ask for.
    c.store.model.queue("complete", { pieces: ['{"facts": [{"content": "Ha'], stop: "maxTokens" }, pass(["Never asked."]));

    expect(await refusal(c.a.data.memories.extract(c.id))).toMatchObject({ kind: "model_unreadable" });

    expect(c.store.model.completions.map((x) => x.request.maxTokens)).toEqual([2048, 8192, 8192]);
  });

  test("a pass whose answer cannot be read says so, and writes nothing but the lifted lease", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", { pieces: ["I would rather not."] });

    expect(await refusal(c.a.data.memories.extract(c.id))).toMatchObject({ kind: "model_unreadable", status: 502 });

    const memory = await c.memory();
    expect([memory.position, memory.facts, memory.running]).toEqual([0, [], null]);
    expect(memory.failed?.pass).toMatchObject({ kind: "model_unreadable", operation: "extract" });
    expect((await c.a.data.conversations.get(c.id)).memory_error).toMatchObject({ kind: "model_unreadable", operation: "extract" });
    // A Remember that succeeds clears it.
    c.store.model.queue("complete", pass(["Now."]));
    await settled(c.a.data.memories.extract(c.id));
    expect((await c.a.data.conversations.get(c.id)).memory_error).toBeNull();
  });

  test("a fact changed in another window while the model read refuses the pass, and keeps the person's words", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", pass(["First."]));
    await settled(c.a.data.memories.extract(c.id));
    await c.talk(1);
    const b = await windowOn(c.store);
    const fact = (await b.data.memories.list(c.id))[0];
    c.store.model.queue("complete", { ...pass(["Second."]), firstAfter: 10 * SECOND });
    c.a.before = async (call) => {
      if (call !== "complete") return;
      c.a.before = null;
      await b.data.memories.update(fact.id, { content: "Put right." });
    };

    expect(await refusal(c.a.data.memories.extract(c.id))).toMatchObject({ kind: "facts_changed" });

    expect((await b.data.memories.list(c.id)).map((f) => [f.content, f.source])).toEqual([["Put right.", "user"]]);
    expect((await c.memory()).running).toBeNull();
  });

  test("a pass of a story with a page that cannot be read says why, and asks nothing", async () => {
    const big = (p: number) => `Turn ${p} ` + "x".repeat(30_000);
    const d = await scene(12, big);
    const page = (await d.s.keys(`m/${d.id}/`))[0];
    expect(page).toBeDefined();
    await d.s.remove(page);
    const fresh = await windowOn(d.store);

    expect(await refusal(fresh.data.memories.extract(d.id))).toMatchObject({ kind: "story_incomplete" });

    expect(d.store.model.completions).toHaveLength(0);
    expect((await d.memory()).running).toBeNull();
    expect((await d.memory()).failed).toBeNull();
  });

  test("the conversation says its memory is running, and which, only while the lease is fresh", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", { ...pass(["Slow."]), firstAfter: 30 * SECOND });
    const asked = c.a.data.memories.extract(c.id);
    const b = await windowOn(c.store);
    await until(() => c.store.model.completions.length === 1);

    expect(await settled(b.data.conversations.get(c.id))).toMatchObject({ memory_running: true, memory_operation: "extract" });

    await settled(asked);
    expect(await settled(b.data.conversations.get(c.id))).toMatchObject({ memory_running: false, memory_operation: null });
  });

  test("a Remember whose page closes before its answer is told by the next page, once its lease lapsed", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", { ...pass(["Never kept."]), firstAfter: 60 * SECOND });
    void c.a.data.memories.extract(c.id).catch(() => undefined);
    await until(() => c.store.model.completions.length === 1);
    c.a.host.halt();

    const b = await windowOn(c.store);
    expect(await settled(b.data.conversations.get(c.id))).toMatchObject({ memory_running: true, memory_error: null });
    await vi.advanceTimersByTimeAsync(8 * MINUTE);
    const later = await windowOn(c.store);
    // Opening never waits for the host's time: a page that has not measured it yet takes a lease as
    // fresh, and measures it behind.
    await settled(later.data.conversations.get(c.id));
    await settled(later.kv.idle());
    const got = await settled(later.data.conversations.get(c.id));

    expect(got).toMatchObject({ memory_running: false, memory_error: { kind: "window_closed", operation: "extract" } });
    expect((await c.memory()).facts).toEqual([]);
    // The next pass takes the lapsed lease over, and says nothing more of it once it succeeds.
    c.store.model.queue("complete", pass(["Kept."]));
    await settled(later.data.memories.extract(c.id));
    expect((await settled(later.data.conversations.get(c.id))).memory_error).toBeNull();
  });
});

describe("a pass and its story", () => {
  test("a pass whose turns were cut while the model read keeps nothing of them", async () => {
    const c = await scene(6);
    const b = await windowOn(c.store);
    await b.story.read(c.id);
    c.store.model.queue("complete", { ...pass(["Of the end."]), firstAfter: 20 * SECOND });
    c.a.before = async (call) => {
      if (call !== "complete") return;
      c.a.before = null;
      const sixth = (await c.messages(b)).find((m) => m.position === 6)!;
      await b.data.messages.removeFrom(sixth.id);
    };

    await settled(c.a.data.memories.extract(c.id));
    // The story goes on past where the memory read, as it did before the cut.
    await c.talk(5, b);

    // The next reader takes the memory back before the turns that went.
    const reader = await windowOn(c.store);
    const read = await settled(reader.data.conversations.get(c.id));
    await reader.kv.idle();
    expect(read.messages!.map((m) => m.position)).toEqual([...Array(16).keys()]);
    const memory = await c.memory();
    expect(memory.position).toBeLessThanOrEqual(5);
    expect(memory.facts.filter((f) => f.source_position > 5)).toEqual([]);
    expect((await reader.data.memories.list(c.id)).map((f) => f.content)).not.toContain("Of the end.");
  });

  test("an edit whose write of the story lands after the pass is taken back by the next reader", async () => {
    const c = await scene(6);
    const b = await windowOn(c.store);
    const fifth = (await c.messages(b)).find((m) => m.position === 5)!;
    c.store.model.queue("complete", { ...pass(["Read from the old words."]), firstAfter: 20 * SECOND });
    let written = () => {};
    const passWritten = new Promise<void>((resolve) => (written = resolve));
    const editing: { done: Promise<unknown> | null } = { done: null };
    c.a.before = async (call) => {
      if (call !== "complete") return;
      c.a.before = null;
      // Its write of the story waits until the pass has written.
      b.before = async (at, key) => {
        if (at === "set" && key === `c/${c.id}`) await passWritten;
      };
      editing.done = b.data.messages.update(fifth.id, { content: "Other words." });
    };

    await settled(c.a.data.memories.extract(c.id));
    expect((await c.memory()).position).toBe(12);
    written();
    await settled(editing.done!);

    const reader = await windowOn(c.store);
    const inputs = await settled(reader.data.conversations.outlook(c.id));
    void inputs;
    const memory = await c.memory();
    expect(memory.position).toBeLessThanOrEqual(4);
    expect(memory.facts.map((f) => f.content)).not.toContain("Read from the old words.");
    expect(memory.edits_seen).toBe((await c.s.value<{ edit_n: number }>(`c/${c.id}`))!.edit_n);
  });

  test("a pass that another window took back for an edit it did not read writes nothing", async () => {
    const c = await scene(6);
    const b = await windowOn(c.store);
    const third = (await c.messages(b)).find((m) => m.position === 3)!;
    c.store.model.queue("complete", pass(["First."]));
    await settled(c.a.data.memories.extract(c.id));
    await c.talk(2);
    c.store.model.queue("complete", { ...pass(["From the old third."]), firstAfter: 20 * SECOND });
    c.a.before = async (call) => {
      if (call !== "complete") return;
      c.a.before = null;
      await b.data.messages.update(third.id, { content: "Another third." });
      // A third window reads the story and the memory together, and settles what is owed.
      const reader = await windowOn(c.store);
      await reader.data.conversations.outlook(c.id);
    };

    expect(await refusal(c.a.data.memories.extract(c.id))).toMatchObject({ kind: "conversation_changed" });

    expect((await c.memory()).facts.map((f) => f.content)).not.toContain("From the old third.");
    expect((await c.memory()).running).toBeNull();
  });

  test("a cut stopped between the memory and the story loses no turn", async () => {
    const c = await scene(50);
    // The memory read the whole story, as passes would have.
    const s = c.s;
    const k = "d".repeat(12);
    await s.put(`fs/${c.id}/${String(100).padStart(8, "0")}-${k}`, { text: "All of it." });
    const memory = await c.memory();
    await s.put(`f/${c.id}`, { ...memory, position: 100, summary: "All of it.", rows: [{ p: 100, t: 0, k }] });
    // A cut at 10 whose page died once the memory was taken back: the story is whole.
    await c.a.memories.rewind(c.id, 9);
    expect((await c.memory()).position).toBe(0);

    expect((await c.messages()).map((m) => m.position)).toEqual([...Array(101).keys()]);

    // The newest forty unread, as the server reads them after any rewind: one paid call, and the
    // memory reads to the end again.
    c.store.model.queue("complete", pass(["The end."]));
    await settled(c.a.data.memories.extract(c.id));
    const turns = turnsIn(c.asked(0));
    expect([turns[0], turns.at(-1), turns.length]).toEqual([61, 100, 40]);
    expect((await c.memory()).position).toBe(100);

    // Nothing is due again before eight more replies.
    for (let i = 0; i < 7; i++) {
      await c.talk(1);
      c.a.pass.scheduleIfDue(c.id);
      await c.a.kv.idle();
    }
    expect(c.store.model.completions).toHaveLength(1);
  });

  test("the greeting is the card's, never read by a pass", async () => {
    const c = await scene(3);
    const greeting = (await c.messages())[0];
    expect(greeting.meta).toMatchObject({ greeting: true });
    c.store.model.queue("complete", pass([]));
    await settled(c.a.data.memories.extract(c.id));
    expect(turnsIn(c.asked(0))).not.toContain(0);
  });
});

describe("the automatic pass", () => {
  test("is due after eight whole replies, runs from the page that wrote the last, and leaves the four newest unread", async () => {
    const c = await scene(7);
    c.store.model.queue("run", { pieces: ["The eighth."] });
    c.store.model.queue("complete", pass(["Eight replies in."]));

    await settled(c.a.data.turns.start({ conversation_id: c.id, mode: "send", content: "Again." }));
    await until(() => c.store.model.completions.length === 1);
    await until(async () => (await c.memory()).running === null && (await c.memory()).position > 0);

    expect(c.store.model.completions[0].window).toBe(c.a.host.id);
    // Seventeen messages, the four newest left: up to the twelfth.
    expect(turnsIn(c.asked(0)).at(-1)).toBe(12);
    expect((await c.memory()).position).toBe(12);
  });

  test("is not due after seven, nor ever while the automatic memory is switched off", async () => {
    const c = await scene(7);
    c.a.pass.scheduleIfDue(c.id);
    await c.a.kv.idle();
    expect(c.store.model.completions).toHaveLength(0);

    await c.talk(1);
    await c.a.data.settings.update({ auto_memory: false });
    c.a.pass.scheduleIfDue(c.id);
    await c.a.kv.idle();
    expect(c.store.model.completions).toHaveLength(0);

    await c.a.data.settings.update({ auto_memory: true });
    c.store.model.queue("complete", pass([]));
    c.a.pass.scheduleIfDue(c.id);
    await until(() => c.store.model.completions.length === 1);
  });

  test("a failed automatic pass waits seven whole replies, and the seventh tries again", async () => {
    const c = await scene(8);
    c.store.model.queue("complete", { pieces: [], fail: { code: "provider_error", after: 0 } });
    c.a.pass.scheduleIfDue(c.id);
    await until(async () => (await c.memory()).failed !== null);
    expect((await c.memory()).left).toBe(7);
    expect((await settled(c.a.data.conversations.get(c.id))).memory_error).toMatchObject({ kind: "model_error", operation: "pass" });

    for (let i = 1; i <= 6; i++) {
      await c.talk(1);
      c.a.pass.scheduleIfDue(c.id);
      await c.a.kv.idle();
    }
    expect(c.store.model.completions).toHaveLength(1);
    expect((await c.memory()).left).toBe(1);

    c.store.model.queue("complete", pass(["At last."]));
    await c.talk(1);
    c.a.pass.scheduleIfDue(c.id);
    await until(() => c.store.model.completions.length === 2);
    await until(async () => (await c.memory()).running === null && (await c.memory()).failed === null);
  });
});

describe("the lease", () => {
  /** A pass cut short by its room: the first answer, then the second ask's. */
  const cutThenWhole = (): Script[] => [{ pieces: ['{"facts": [{"content": "Ha'], stop: "maxTokens" }, pass(["Whole."])];

  test("a page whose lease another window took during its call does not make its second ask", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", ...cutThenWhole());
    c.a.before = async (call) => {
      if (call !== "complete") return;
      c.a.before = null;
      // Its lease lapsed while the model wrote, and another window took the memory over.
      const memory = await c.memory();
      await c.s.put(`f/${c.id}`, { ...memory, running: { since: c.a.clock.serverStamp(c.store.now()), op: "pass", page: "another" } });
    };

    expect(await refusal(c.a.data.memories.extract(c.id))).toMatchObject({ kind: "memory_busy" });

    expect(c.store.model.completions).toHaveLength(1);
    expect((await c.memory()).running).toMatchObject({ page: "another" });
  });

  test("before each call the lease is written again, longer by what the call carries", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", ...cutThenWhole());
    const leases: Lease[] = [];
    c.a.before = async (call) => {
      if (call === "complete") leases.push((await c.memory()).running!);
    };
    c.a.calls.length = 0;

    await settled(c.a.data.memories.extract(c.id));

    expect(leases).toHaveLength(2);
    const sets = c.a.calls.map((x, i) => (x.call === "set" && x.key === `f/${c.id}` ? i : -1)).filter((i) => i >= 0);
    const calls = c.a.calls.map((x, i) => (x.call === "complete" ? i : -1)).filter((i) => i >= 0);
    // The take, then a renewal before each call.
    expect(sets.filter((i) => i < calls[0])).toHaveLength(2);
    expect(sets.filter((i) => i > calls[0] && i < calls[1])).toHaveLength(1);
    leases.forEach((lease, i) => {
      const { request } = c.store.model.completions[i];
      const up = (JSON.stringify({ system: request.systemPrompt, messages: request.messages }).length * 1000) / UPLOAD_FLOOR;
      expect(lease.ms! - LEASE_MS).toBeGreaterThanOrEqual(up);
    });
  });

  test("another window is refused while the lease holds by its own length, past LEASE_MS", async () => {
    const c = await scene(4);
    c.store.model.queue("complete", { pieces: [], fail: { code: "transport", after: 0 } });
    expect(await refusal(c.a.data.memories.extract(c.id))).toMatchObject({ kind: "model_connection_lost" });
    const lease = (await c.memory()).running!;
    const since = c.a.clock.serverMs(lease.since)!;
    expect(lease.ms! - LEASE_MS).toBeGreaterThan(4 * SECOND);

    const b = await windowOn(c.store);
    await vi.advanceTimersByTimeAsync(since + LEASE_MS + 2 * SECOND - c.store.now());
    expect(await refusal(b.data.memories.extract(c.id))).toMatchObject({ kind: "memory_busy" });

    await vi.advanceTimersByTimeAsync(since + lease.ms! + SECOND - c.store.now());
    c.store.model.queue("complete", pass(["Late."]));
    expect((await settled(b.data.memories.extract(c.id))).facts_added.map((f) => f.content)).toEqual(["Late."]);
  });

  /** Another page's lease, taken past LEASE_MS ago, that still holds by its own length. */
  const longLease = (c: Awaited<ReturnType<typeof scene>>, op: Lease["op"]): Lease => ({
    since: c.a.clock.serverStamp(c.store.now() - LEASE_MS - MINUTE), op, page: "another", ms: LEASE_MS + 5 * MINUTE,
  });

  test("a reply that ends under another page's lease, past LEASE_MS but within its own length, counts nothing of the wait", async () => {
    const c = await scene(8);
    await settled(c.a.clock.serverTime());
    await c.s.put(`f/${c.id}`, { ...(await c.memory()), left: 3, running: longLease(c, "pass") });

    c.a.pass.scheduleIfDue(c.id);
    await settled(c.a.kv.idle());

    expect((await c.memory()).left).toBe(3);
    expect(c.store.model.completions).toHaveLength(0);
  });

  test("a Remember of another page, past LEASE_MS but within its own length, is said to run", async () => {
    const c = await scene(3);
    await c.s.put(`f/${c.id}`, { ...(await c.memory()), running: longLease(c, "extract") });
    const b = await windowOn(c.store);
    await settled(b.data.conversations.get(c.id));
    await settled(b.kv.idle());

    expect(await settled(b.data.conversations.get(c.id))).toMatchObject({
      memory_running: true, memory_operation: "extract", memory_error: null,
    });
  });

  test("a renewal that lands too late is written again, and a third too late gives the pass up", async () => {
    const c = await scene(3);
    let late = 0;
    let most = 3;
    let sets = 0;
    c.a.before = async (call, key) => {
      if (call !== "set" || key !== `f/${c.id}`) return;
      // The first is the take.
      if (++sets === 1 || late >= most) return;
      late++;
      await new Promise((resolve) => setTimeout(resolve, LEASE_CALL_MS + 5 * SECOND));
    };

    expect(await refusal(c.a.data.memories.extract(c.id))).toMatchObject({ kind: "network" });
    expect(late).toBe(3);
    expect(c.store.model.completions).toHaveLength(0);
    expect((await c.memory()).running).toBeNull();

    // One late renewal, then one in time: the call leaves.
    [late, most, sets] = [0, 1, 0];
    c.store.model.queue("complete", pass(["In time."]));
    expect((await settled(c.a.data.memories.extract(c.id))).facts_added.map((f) => f.content)).toEqual(["In time."]);
    expect(late).toBe(1);
  });

  test("two pages that finish a reply at once each count one of the wait", async () => {
    const c = await scene(4);
    const memory = await c.memory();
    await c.s.put(`f/${c.id}`, { ...memory, left: 7 });
    const b = await windowOn(c.store);
    await Promise.all([c.a.kv.idle(), b.kv.idle()]);

    c.a.pass.scheduleIfDue(c.id);
    b.pass.scheduleIfDue(c.id);
    await until(async () => (await c.memory()).left === 5, MINUTE);
  });
});

describe("what else a pass leaves alone", () => {
  /** The turn root of the conversation, as the server holds it. */
  const turnOf = async (c: Awaited<ReturnType<typeof scene>>) => (await c.s.value<{ turn: unknown; last: unknown }>(`t/${c.id}`))!;

  test("a second Remember of the same page while one runs is refused at once, reading nothing", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", { ...pass(["Once."]), firstAfter: 20 * SECOND });
    const first = c.a.data.memories.extract(c.id);
    await until(() => c.store.model.completions.length === 1);
    c.a.calls.length = 0;

    expect(await refusal(c.a.data.memories.extract(c.id))).toMatchObject({ kind: "memory_busy" });

    expect(c.a.calls.filter((x) => x.key === `f/${c.id}`)).toEqual([]);
    await settled(first);
    expect(c.store.model.completions).toHaveLength(1);
  });

  test("a Remember that succeeds ends the wait of a failed automatic pass", async () => {
    const c = await scene(8);
    c.store.model.queue("complete", { pieces: [], fail: { code: "provider_error", after: 0 } });
    c.a.pass.scheduleIfDue(c.id);
    await until(async () => (await c.memory()).left === 7);

    c.store.model.queue("complete", pass(["Asked for."]));
    await settled(c.a.data.memories.extract(c.id));

    expect((await c.memory()).left).toBe(0);
  });

  test("a reply finished while a Remember runs counts nothing of the wait, in this page or in another", async () => {
    const c = await scene(8);
    await c.s.put(`f/${c.id}`, { ...(await c.memory()), left: 3 });
    const unreadable = { pieces: ["Not a memory."], firstAfter: 30 * SECOND };

    c.store.model.queue("complete", unreadable);
    const here = refusal(c.a.data.memories.extract(c.id));
    await until(() => c.store.model.completions.length === 1);
    c.a.pass.scheduleIfDue(c.id);
    await settled(c.a.kv.idle());
    expect((await c.memory()).left).toBe(3);
    await here;

    const b = await windowOn(c.store);
    c.store.model.queue("complete", unreadable);
    const there = refusal(b.data.memories.extract(c.id));
    await until(() => c.store.model.completions.length === 2);
    c.a.pass.scheduleIfDue(c.id);
    await settled(c.a.kv.idle());
    expect((await c.memory()).left).toBe(3);
    await there;
    expect(c.store.model.completions).toHaveLength(2);
  });

  test("a second ask the host refuses leaves the first answer's failure", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", { pieces: ['{"facts": [{"content": "Ha'], stop: "maxTokens" },
      { pieces: [], fail: { code: "APP_INVALID_REQUEST", after: -1 } });

    expect(await refusal(c.a.data.memories.extract(c.id))).toMatchObject({ kind: "model_unreadable" });

    expect((await c.memory()).failed?.pass).toMatchObject({ kind: "model_unreadable" });
  });

  test("a reply that failed, or one the person stopped, makes no pass due", async () => {
    const c = await scene(8);
    c.store.model.queue("run", { pieces: [], fail: { code: "APP_QUOTA_EXCEEDED", after: -1 } });
    await settled(c.a.data.turns.start({ conversation_id: c.id, mode: "send", content: "Again." }));
    await until(async () => (await turnOf(c)).turn === null);
    await settled(c.a.kv.idle());
    expect(c.store.model.completions).toHaveLength(0);

    const d = await scene(8);
    d.store.model.queue("run", { pieces: ["One ", "two ", "three."], every: 5 * SECOND });
    await settled(d.a.data.turns.start({ conversation_id: d.id, mode: "send", content: "Again." }));
    await until(async () => (await turnOf(d)).turn !== null && d.store.model.runs.length === 1);
    await vi.advanceTimersByTimeAsync(6 * SECOND);
    await settled(d.a.data.turns.stop(d.id));
    await until(async () => (await turnOf(d)).turn === null);
    await settled(d.a.kv.idle());
    expect((await d.messages()).at(-1)!.role).toBe("assistant");
    expect(d.store.model.completions).toHaveLength(0);
  });

  test("a lease that lapsed says nothing runs, and names no operation", async () => {
    const c = await scene(3);
    const since = c.a.clock.serverStamp(c.store.now() - 10 * MINUTE);
    await c.s.put(`f/${c.id}`, { ...(await c.memory()), running: { since, op: "consolidate", page: "another" } });
    const b = await windowOn(c.store);
    await settled(b.data.conversations.get(c.id));
    await settled(b.kv.idle());

    expect(await settled(b.data.conversations.get(c.id))).toMatchObject({
      memory_running: false, memory_operation: null, memory_error: null,
    });
  });
});

describe("Condense", () => {
  test("merges the model's facts nobody pinned and keeps the person's; fewer than eight are refused", async () => {
    const c = await scene(3);
    const theirs = await c.a.data.memories.create(c.id, { content: "Mine.", is_pinned: false });
    expect(await refusal(c.a.data.memories.consolidate(c.id))).toMatchObject({ kind: "too_few_facts", status: 409 });
    expect(c.store.model.completions).toHaveLength(0);

    c.store.model.queue("complete", pass(Array.from({ length: 9 }, (_, i) => `Fact ${i}.`)));
    await settled(c.a.data.memories.extract(c.id));
    c.store.model.queue("complete", { pieces: [JSON.stringify({ facts: [{ content: "Facts 0 to 8." }] })] });

    const got = await settled(c.a.data.memories.consolidate(c.id));

    expect([got.before, got.after]).toEqual([10, 2]);
    expect(got.memories.map((f) => f.content).sort()).toEqual(["Facts 0 to 8.", theirs.content]);
    expect((await c.memory()).running).toBeNull();
  });

  test("its renewal before the call is longer by the memory the write after it may cut again", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", pass(Array.from({ length: 9 }, (_, i) => `Fact ${i}.`)));
    await settled(c.a.data.memories.extract(c.id));
    // The person's own facts are never sent to merge, but the write carries them.
    for (let i = 0; i < 60; i++) await c.a.data.memories.create(c.id, { content: `Theirs ${i} `.padEnd(1_500, "t"), is_pinned: true });
    const whole = (await c.a.memories.readMemory(c.id))!.memory;
    const weight = JSON.stringify({ facts: whole.facts, rows: whole.rows, summary: whole.summary }).length;
    let lease: Lease | null = null;
    c.a.before = async (call) => {
      if (call === "complete") lease = (await c.memory()).running;
    };
    c.store.model.queue("complete", { pieces: [JSON.stringify({ facts: [{ content: "Facts 0 to 8." }] })] });

    await settled(c.a.data.memories.consolidate(c.id));

    const { request } = c.store.model.completions.at(-1)!;
    const up = JSON.stringify({ system: request.systemPrompt, messages: request.messages }).length;
    expect(lease!.ms! - LEASE_MS).toBeGreaterThanOrEqual(((up + weight) * 1000) / UPLOAD_FLOOR);
    expect((await c.memory()).running).toBeNull();
  });
});

describe("what a pass leaves of what others wrote", () => {
  test("a pass that read an edit its memory had not reached is not taken back for it by the next reader", async () => {
    const c = await scene(6);
    c.store.model.queue("complete", pass(["Of six."]));
    await settled(c.a.data.memories.extract(c.id));
    await c.talk(2);
    const fourteen = (await c.messages()).find((m) => m.position === 14)!;
    await c.a.data.messages.update(fourteen.id, { content: "Changed before any pass read it." });
    // Past what the memory read: owed nothing, noted nothing.
    await settled(c.a.data.conversations.outlook(c.id));
    expect((await c.memory()).edits_seen).toBe(0);

    c.store.model.queue("complete", pass(["Of sixteen."]));
    await settled(c.a.data.memories.extract(c.id));
    const reader = await windowOn(c.store);
    await settled(reader.data.conversations.outlook(c.id));
    await reader.kv.idle();

    const memory = await c.memory();
    expect(memory.position).toBe(16);
    expect(memory.facts.map((f) => f.content)).toEqual(["Of six.", "Of sixteen."]);
    expect(c.store.model.completions).toHaveLength(2);
  });

  test("a summary a person saved while the model read stays theirs, and the pass's facts are kept", async () => {
    const c = await scene(4);
    const b = await windowOn(c.store);
    c.store.model.queue("complete", { ...pass(["Kept as well."], "The model's."), firstAfter: 10 * SECOND });
    c.a.before = async (call) => {
      if (call !== "complete") return;
      c.a.before = null;
      await b.data.conversations.update(c.id, { summary: "Mine.", summary_was: "" });
    };

    await settled(c.a.data.memories.extract(c.id));

    const memory = await c.memory();
    expect(memory.summary).toBe("Mine.");
    expect(memory.position).toBe(0);
    expect(memory.facts.map((f) => f.content)).toEqual(["Kept as well."]);
  });

  test("a fact a person changed while the model merged refuses the Condense, and keeps their words", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", pass(Array.from({ length: 9 }, (_, i) => `Fact ${i}.`)));
    await settled(c.a.data.memories.extract(c.id));
    const b = await windowOn(c.store);
    const fact = (await b.data.memories.list(c.id))[0];
    c.store.model.queue("complete", { pieces: [JSON.stringify({ facts: [{ content: "All of them." }] })], firstAfter: 10 * SECOND });
    c.a.before = async (call) => {
      if (call !== "complete") return;
      c.a.before = null;
      await b.data.memories.update(fact.id, { content: "Put right." });
    };

    expect(await refusal(c.a.data.memories.consolidate(c.id))).toMatchObject({ kind: "facts_changed" });

    const listed = await b.data.memories.list(c.id);
    expect(listed).toHaveLength(9);
    expect(listed.find((f) => f.id === fact.id)).toMatchObject({ content: "Put right.", source: "user" });
    expect((await c.memory()).running).toBeNull();
  });

  test("a write while a slice of the memory cannot be read is refused, and loses no fact", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", pass(Array.from({ length: 1000 }, (_, i) => `Fact ${i}: ` + "a detail ".repeat(20))));
    await settled(c.a.data.memories.extract(c.id));
    const root = await c.memory();
    const slices = await c.s.keys(`ff/${c.id}/`);
    const gone = slices[0];
    const held = await c.s.value(gone);
    await c.s.remove(gone);

    const fresh = await windowOn(c.store);
    expect(await refusal(fresh.data.memories.create(c.id, { content: "One more." }))).not.toBeNull();

    expect(await c.memory()).toEqual(root);
    expect((await c.s.keys(`ff/${c.id}/`)).sort()).toEqual(slices.filter((k) => k !== gone).sort());
    await c.s.put(gone, held);
    expect(await (await windowOn(c.store)).data.memories.list(c.id)).toHaveLength(1000);
  });
});

describe("what the memory owes its story", () => {
  /** The memory as a pass that read to `p` leaves it, written straight into the server. */
  async function readTo(c: Awaited<ReturnType<typeof scene>>, p: number, more: Partial<StoredMemory> = {}) {
    const k = "e".repeat(12);
    await c.s.put(`fs/${c.id}/${String(p).padStart(8, "0")}-${k}`, { text: `To ${p}.` });
    await c.s.put(`f/${c.id}`, { ...(await c.memory()), position: p, summary: `To ${p}.`, rows: [{ p, t: 0, k }], ...more });
  }

  /** Opens the conversation in a fresh window, and waits for what that opening mends. */
  async function opened(c: Awaited<ReturnType<typeof scene>>) {
    const reader = await windowOn(c.store);
    await settled(reader.data.conversations.outlook(c.id));
    await settled(reader.kv.idle());
    return c.memory();
  }

  test("a reply the memory read, shown again in other words after its pass, takes the memory back at the next reading", async () => {
    const c = await scene(6);
    c.store.model.queue("complete", pass(["Of the old twelfth."]));
    await settled(c.a.data.memories.extract(c.id));
    expect((await c.memory()).position).toBe(12);

    c.store.model.queue("run", { pieces: ["Other words."] });
    await settled(c.a.data.turns.start({ conversation_id: c.id, mode: "regenerate" }));
    await until(async () => (await c.messages()).at(-1)!.variants.length === 2);

    const memory = await opened(c);
    expect(memory.position).toBeLessThanOrEqual(11);
    expect(memory.facts.map((f) => f.content)).not.toContain("Of the old twelfth.");
  });

  test("an unread change that fell off the list of sixty-four takes the memory back to the start", async () => {
    const c = await scene(40);
    await readTo(c, 10);
    const messages = await c.messages();
    // Past what it read, each of them: only the one that left the list may be before.
    for (let p = 11; p <= 75; p++) await c.a.data.messages.update(messages[p].id, { content: `Changed ${p}.` });
    expect((await c.s.value<{ edits_floor: number }>(`c/${c.id}`))!.edits_floor).toBe(1);

    const memory = await opened(c);
    expect([memory.position, memory.summary]).toEqual([0, ""]);
    expect(memory.edits_seen).toBe(65);
  });

  test("a memory whose only reach is a correction is taken back by a change at the turn it corrected from", async () => {
    const c = await scene(6);
    const corrected = {
      id: "c".repeat(32), content: "New words.", source_position: 2, is_pinned: false, source: "auto" as const,
      created_at: "2026-11-30T10:00:00+00:00", previous_content: "Old words.", corrected_at: 10,
    };
    await readTo(c, 4, { facts: [corrected] });
    const eight = (await c.messages()).find((m) => m.position === 8)!;

    await c.a.data.messages.update(eight.id, { content: "Changed." });

    const memory = await opened(c);
    expect(memory.facts.map((f) => [f.content, f.corrected_at])).toEqual([["Old words.", null]]);
  });

  test("past thirty-two unread changes beyond what it read, the memory notes them and stays where it is", async () => {
    const c = await scene(30);
    await readTo(c, 10);
    const messages = await c.messages();
    for (let p = 11; p <= 42; p++) await c.a.data.messages.update(messages[p].id, { content: `Changed ${p}.` });
    expect((await opened(c)).edits_seen).toBe(0);

    await c.a.data.messages.update(messages[43].id, { content: "One more." });

    const memory = await opened(c);
    expect([memory.edits_seen, memory.position, memory.summary]).toEqual([33, 10, "To 10."]);
  });

  test("an edit of a turn the memory read takes it back before that turn at the next reading; one it did not read takes nothing", async () => {
    const c = await scene(6);
    c.store.model.queue("complete", pass(["Of six."]));
    await settled(c.a.data.memories.extract(c.id));
    const read = (await c.memory()).position;
    expect(read).toBe(12);
    await c.talk(2);

    const fourteen = (await c.messages()).find((m) => m.position === 14)!;
    await c.a.data.messages.update(fourteen.id, { content: "Not read yet." });
    await settled(c.a.data.conversations.outlook(c.id));
    expect((await c.memory()).position).toBe(12);
    expect((await c.memory()).facts.map((f) => f.content)).toEqual(["Of six."]);

    const four = (await c.messages()).find((m) => m.position === 4)!;
    await c.a.data.messages.update(four.id, { content: "Read, and changed." });
    await settled(c.a.data.conversations.outlook(c.id));
    const memory = await c.memory();
    expect(memory.position).toBeLessThanOrEqual(3);
    expect(memory.facts).toEqual([]);
  });

  test("a typo put right in the greeting takes nothing back", async () => {
    const c = await scene(4);
    c.store.model.queue("complete", pass(["Kept."]));
    await settled(c.a.data.memories.extract(c.id));
    const greeting = (await c.messages())[0];
    const before = (await c.s.value<{ edit_n?: number }>(`c/${c.id}`))!.edit_n ?? 0;

    await c.a.data.messages.update(greeting.id, { content: "Welcome!" });

    expect((await c.s.value<{ edit_n?: number }>(`c/${c.id}`))!.edit_n ?? 0).toBe(before);
    await settled(c.a.data.conversations.outlook(c.id));
    expect((await c.memory()).facts.map((f) => f.content)).toEqual(["Kept."]);
  });

  test("every change of a message already there is noted in its root, one per position, sixty-four at most; an append is not", async () => {
    const c = await scene(40);
    const root = async () => (await c.s.value<{ edits?: { n: number; p: number }[]; edit_n?: number; edits_floor?: number }>(`c/${c.id}`))!;
    await c.talk(1);
    expect((await root()).edit_n ?? 0).toBe(0);

    const messages = await c.messages();
    await c.a.data.messages.update(messages[5].id, { content: "Five." });
    await c.a.data.messages.update(messages[5].id, { content: "Five again." });
    expect(await root()).toMatchObject({ edit_n: 2, edits: [{ n: 2, p: 5 }], edits_floor: 0 });

    for (let p = 6; p <= 70; p++) await c.a.data.messages.update(messages[p].id, { content: `Changed ${p}.` });
    const many = await root();
    expect(many.edits).toHaveLength(64);
    expect(many.edits![0]).toEqual({ n: 4, p: 7 });
    expect(many.edits_floor).toBe(3);

    await c.a.data.messages.removeFrom(messages[80].id);
    expect((await root()).edits!.at(-1)).toEqual({ n: 68, p: 80 });
  });

  test("a branch reads its source's memory before its story, and leaves behind what the source owes", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", pass(["Of the old fourth."]));
    await settled(c.a.data.memories.extract(c.id));
    await c.talk(3);
    const fourth = (await c.messages()).find((m) => m.position === 4)!;
    await c.a.data.messages.update(fourth.id, { content: "Another fourth." });
    const b = await windowOn(c.store);
    b.calls.length = 0;
    const eight = (await c.messages(b)).find((m) => m.position === 8)!;
    b.calls.length = 0;

    const branch = await settled(b.data.messages.branch(eight.id));

    const memoryRead = b.calls.findIndex((x) => x.key === `f/${c.id}`);
    const storyRead = b.calls.findIndex((x) => x.key === `c/${c.id}`);
    expect(memoryRead).toBeGreaterThanOrEqual(0);
    expect(memoryRead).toBeLessThan(storyRead);
    expect((await b.data.memories.list(branch.id)).map((f) => f.content)).toEqual([]);
  });
});

describe("a memory too large for one value", () => {
  test("a thousand facts are kept, read and taken back", async () => {
    const c = await scene(6);
    await c.a.data.memories.create(c.id, { content: "The person's own." });
    const thousand = Array.from({ length: 1000 }, (_, i) => `Fact number ${i}: ` + "a detail of the story ".repeat(10).trim());
    c.store.model.queue("complete", pass(thousand));

    const got = await settled(c.a.data.memories.extract(c.id));

    expect(got.facts_added).toHaveLength(1000);
    const root = await c.memory();
    expect(root.sliced.length).toBeGreaterThan(0);
    expect((await c.s.keys(`ff/${c.id}/`)).length).toBe(root.sliced.reduce((n, s) => n + s.count, 0));
    const other = await windowOn(c.store);
    const listed = await other.data.memories.list(c.id);
    expect(listed).toHaveLength(1001);
    expect(new Set(listed.map((f) => f.content))).toEqual(new Set([...thousand, "The person's own."]));

    // A cut before the turns they came from takes them back; the person's stays.
    const sixth = (await c.messages(other)).find((m) => m.position === 6)!;
    await other.data.messages.removeFrom(sixth.id);
    await other.kv.idle();
    expect((await other.data.memories.list(c.id)).map((f) => f.content)).toEqual(["The person's own."]);
    expect(await c.s.keys(`ff/${c.id}/`)).toEqual([]);
    expect((await c.memory()).sliced).toEqual([]);
  });

  test("facts that would fill a whole value leave a small root, and a pass over the slowest link is written", async () => {
    const c = await scene(3);
    for (let i = 0; i < 12; i++) {
      c.store.model.queue("complete", pass(Array.from({ length: i < 11 ? 50 : 30 }, (_, j) => `Fact ${i}.${j}: ` + "a detail of the story ".repeat(10).trim())));
      await settled(c.a.data.memories.extract(c.id));
      await c.talk(1);
    }
    const root = await c.memory();
    expect(root.sliced.length).toBeGreaterThan(1);
    // Every write of the lease rewrites the root: it stays a few pages whatever the memory weighs.
    expect(JSON.stringify(root).length).toBeLessThan(40_000);

    const whole = (await c.a.memories.readMemory(c.id))!.memory;
    const weight = JSON.stringify({ facts: whole.facts, rows: whole.rows, summary: whole.summary }).length;
    const slow = await windowOn(c.store, { link: { rate: UPLOAD_FLOOR, base: 200 } });
    let lease: Lease | null = null;
    slow.before = async (call) => {
      if (call === "complete") lease = (await c.memory()).running;
    };
    c.store.model.queue("complete", pass(["The last."]));
    const got = await settled(slow.data.memories.extract(c.id), 90 * MINUTE);

    // Its length counts the request, and the memory the write after it may cut into a new set.
    const { request } = c.store.model.completions.at(-1)!;
    const up = JSON.stringify({ system: request.systemPrompt, messages: request.messages }).length;
    expect(lease!.ms! - LEASE_MS).toBeGreaterThanOrEqual(((up + weight) * 1000) / UPLOAD_FLOOR);
    expect(got.facts_added.map((f) => f.content)).toEqual(["The last."]);
    expect(got.memories).toHaveLength(581);
    expect(c.store.model.completions).toHaveLength(13);
    expect((await c.memory()).running).toBeNull();
  });
});
