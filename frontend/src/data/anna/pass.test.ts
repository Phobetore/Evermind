import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { estimateTokens } from "@/engine/tokens";
import type { Message } from "@/types";
import type { Catalog } from "./host";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import type { Script } from "./fake/model";
import { openWindow } from "./fake/window";
import type { Lease, StoredMemory } from "./memories";
import { CONTEXT_MARGIN, DEFAULT_MODEL, HOST_WINDOW } from "./model";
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

/** A model's answer to a pass or a Condense, as it is written. */
const answer = (value: unknown): Script => ({ pieces: [JSON.stringify(value)] });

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

/** Three passes, the first of which wrote `facts`: Condense is given only the facts of the passes
 *  before the two newest. */
async function threePasses(c: Awaited<ReturnType<typeof scene>>, facts: string[]): Promise<void> {
  c.store.model.queue("complete", pass(facts));
  await settled(c.a.data.memories.extract(c.id));
  for (const summary of ["Then.", "And then."]) {
    await c.talk(1);
    c.store.model.queue("complete", pass([], summary));
    await settled(c.a.data.memories.extract(c.id));
  }
}

/** A Condense's answer: the facts of the group it was given first. */
const merged = (facts: string[]): Script => ({ pieces: [JSON.stringify({ groups: [{ group: 1, facts }] })] });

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

  test.each<[string, Script[], string | null]>([
    ["read", [{ ...pass(["Ana bakes bread."]), model: "pass-model", usage: { prompt: 500, completion: 90, reasoning: 30 } }], null],
    // Cut by its room, it is asked once more with more, and that answer, which thought, does not read.
    ["asked twice and never read", [
      { pieces: ['{"facts": ['], stop: "maxTokens", model: "pass-model" },
      { pieces: ["Not JSON."], model: "pass-model", usage: { prompt: 500, completion: 90, reasoning: 30 } },
    ], "model_unreadable"],
  ])("a pass whose model counted reasoning teaches the model served and the one asked for that it reasons: %s", async (_, answers, kind) => {
    const c = await scene(3);
    c.store.model.queue("complete", ...answers);
    const failed = await refusal(c.a.data.memories.extract(c.id));
    if (kind === null) expect(failed).toBeNull();
    else expect(failed).toMatchObject({ kind });
    expect(await c.s.value("hm/pass-model")).toMatchObject({ reasons: 1 });
    // Nothing a memory keeps says which model was served: the next pass asks for the same one.
    expect(await c.s.value(`hm/${DEFAULT_MODEL}`)).toMatchObject({ reasons: 1 });
  });

  /** What a model answers that spends a pass's own room reasoning. */
  const thoughtThrough: Script = { pieces: [], stop: "maxTokens", model: "other-model", usage: { prompt: 500, completion: 2048, reasoning: 2048 } };
  /** The same, of which the host counted nothing. */
  const uncounted: Script = { ...thoughtThrough, usage: { prompt: 500, completion: 2048 } };

  /** A reply whose count names the model the host served for it. */
  const replyOf = (model: string): Omit<StoredMessage, "position"> => ({
    id: newId(), role: "assistant", variants: ["Warm bread."], active_index: 0, created_at: "2026-11-30T10:00:00",
    meta: { usage: { prompt: 500, completion: 20, model_id: DEFAULT_MODEL, model } },
  });

  test.each([["counted", thoughtThrough], ["not counted", uncounted]])("the pass of a page just opened asks a model known to reason once, with the room its thinking needs: %s", async (_, thinks) => {
    const c = await scene(3);
    c.store.model.queue("complete", thinks, pass(["Ana bakes bread."]));
    await settled(c.a.data.memories.extract(c.id));
    // Whatever model the story's replies name, the pass asks for the same one again.
    await c.a.story.append(c.id, replyOf("story-model"), "named");
    const b = await windowOn(c.store);
    c.store.model.queue("complete", pass(["The oven is out."]));
    expect((await settled(b.data.memories.extract(c.id))).facts_added.map((f) => f.content)).toEqual(["The oven is out."]);
    expect(c.store.model.completions.map((x) => x.request.maxTokens)).toEqual([2048, 8192, 8192]);
  });

  test("what a first answer showed is learned though the second is lost, and nothing waits for the store to say so", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", thoughtThrough, { pieces: [], fail: { code: "transport", after: 0 } });
    expect(await refusal(c.a.data.memories.extract(c.id))).toMatchObject({ kind: "model_connection_lost" });
    // Once the lease of the answer that was lost has lapsed.
    await vi.advanceTimersByTimeAsync(LEASE_MS + LEASE_CALL_MS);
    const b = await windowOn(c.store);
    b.host.beforeCall = (call, key) => (call === "set" && key.startsWith("hm/") ? new Promise(() => {}) : Promise.resolve());
    c.store.model.queue("complete", { ...pass(["Ana bakes bread."]), usage: { prompt: 500, completion: 90, reasoning: 30 } });
    expect((await settled(b.data.memories.extract(c.id), MINUTE)).facts_added).toHaveLength(1);
    expect(c.store.model.completions.map((x) => x.request.maxTokens)).toEqual([2048, 8192, 8192]);
  });

  test("a pass too dear for the credit left in the room thinking needs is asked once more in its own", async () => {
    const c = await scene(3);
    await c.s.put(`hm/${DEFAULT_MODEL}`, { reasons: 1 });
    // What the credit left pays for, at the most a request may write.
    let pays = 2048;
    const asked: (number | null)[] = [];
    c.store.model.answer("complete", ({ request }) => {
      const maxTokens = request!.maxTokens ?? null;
      asked.push(maxTokens);
      return (maxTokens ?? Infinity) > pays ? { pieces: [], fail: { code: "quota_exceeded", after: -1 } } : pass(["Ana bakes bread."]);
    });
    expect((await settled(c.a.data.memories.extract(c.id))).facts_added).toHaveLength(1);
    expect(asked).toEqual([8192, 2048]);
    await c.talk(1);
    // Refused in its own room too: said, and asked no more.
    pays = 0;
    expect(await refusal(c.a.data.memories.extract(c.id))).toMatchObject({ kind: "model_no_credit" });
    expect(asked).toEqual([8192, 2048, 8192, 2048]);
  });

  test("a pass refused for its price in its own room is asked no more", async () => {
    const c = await scene(3);
    let asked = 0;
    c.store.model.answer("complete", () => {
      asked++;
      return { pieces: [], fail: { code: "quota_exceeded", after: -1 } };
    });
    expect(await refusal(c.a.data.memories.extract(c.id))).toMatchObject({ kind: "model_no_credit" });
    expect(asked).toBe(1);
  });

  // The server sends such a pass none, and lets its model decide: here all that it could write would be weighed, and paid for.
  test.each([[false, 2048], [true, 8192]])("a pass whose way leaves the room to the model is sent the least its answer needs, and room for thinking when it is known to: %s", async (thinks, sent) => {
    const c = await scene(3);
    if (thinks) await c.s.put(`hm/${DEFAULT_MODEL}`, { reasons: 1 });
    await settled(c.a.data.ways.update("balanced", { reply_room: null } as never));
    c.store.model.queue("complete", pass(["Ana bakes bread."]));
    await settled(c.a.data.memories.extract(c.id));
    expect(c.store.model.completions[0].request.maxTokens).toBe(sent);
  });

  test("a Condense, and a pass of a story whose replies showed that their model reasons, are given that room too", async () => {
    const c = await scene(2);
    await threePasses(c, Array.from({ length: 9 }, (_, i) => `Fact ${i}.`));
    const sent = c.store.model.completions.length;
    expect(c.store.model.completions.map((x) => x.request.maxTokens)).toEqual(Array(sent).fill(2048));
    // The model the newest reply names, not the one asked for, is the one known to reason.
    await c.a.story.append(c.id, replyOf("other-model"), "named");
    await c.s.put("hm/other-model", { reasons: 1 });
    c.store.model.queue("complete", merged(["One fact."]));
    await settled(c.a.data.memories.consolidate(c.id));
    c.store.model.queue("complete", pass(["The bread is warm."]));
    await settled(c.a.data.memories.extract(c.id));
    expect(c.store.model.completions.slice(sent).map((x) => x.request.maxTokens)).toEqual([8192, 8192]);
  });

  test("the room a model known to reason is given never goes past what the window leaves beside a long prompt", async () => {
    // One turn is never cut, however long.
    const c = await scene(1, (p) => `Turn number ${p}. ${"The waves come and go. ".repeat(p === 1 ? 1_600 : 1)}`);
    await c.s.put(`hm/${DEFAULT_MODEL}`, { reasons: 1 });
    c.store.model.queue("complete", pass(["The sea is loud."]));
    await settled(c.a.data.memories.extract(c.id));
    const [{ request }] = c.store.model.completions;
    const prompt = estimateTokens(request.systemPrompt!) + estimateTokens(request.messages[0].content);
    expect(request.maxTokens).toBe(HOST_WINDOW - prompt - CONTEXT_MARGIN);
    expect(request.maxTokens).toBeGreaterThan(2048);
    expect(request.maxTokens).toBeLessThan(8192);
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

  test("a pass that fails for a reason of no kind is kept in plain words, and its own words go to the console", async () => {
    const { bodyOf } = await import("./pass");
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(bodyOf(new Error("database is locked"), "extract"))
        .toEqual({ error: "The memory task failed.", kind: "internal", operation: "extract" });
      expect(said.mock.calls.flat().map(String).join(" ")).toContain("database is locked");
    } finally {
      said.mockRestore();
    }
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

  test("a fact forgotten in another window while the model read refuses the pass, and stays forgotten", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", pass(["First."]));
    await settled(c.a.data.memories.extract(c.id));
    await c.talk(1);
    const b = await windowOn(c.store);
    const fact = (await b.data.memories.list(c.id))[0];
    c.store.model.queue("complete", { ...pass(["Second."], "Two."), firstAfter: 10 * SECOND });
    c.a.before = async (call) => {
      if (call !== "complete") return;
      c.a.before = null;
      await b.data.memories.remove(fact.id);
    };

    expect(await refusal(c.a.data.memories.extract(c.id))).toMatchObject({ kind: "facts_changed" });

    const memory = await c.memory();
    expect([memory.position, memory.summary, memory.running]).toEqual([6, "So far.", null]);
    expect(memory.facts.map((f) => f.content)).toEqual(["First."]);
    expect((await b.data.memories.forgotten!(c.id)).map((f) => f.id)).toEqual([fact.id]);
  });

  test("a fact a person adds while the model read moves no label of the prompt: the correction lands on the fact it named", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", pass(["Ana bakes bread."]));
    await settled(c.a.data.memories.extract(c.id));
    await c.talk(1);
    const b = await windowOn(c.store);
    await b.data.memories.list(c.id);
    c.store.model.queue("complete", {
      ...answer({ updated_facts: [{ replaces: "F1", content: "Ana bakes rye." }], summary: "Two." }), firstAfter: 10 * SECOND,
    });
    c.a.before = async (call) => {
      if (call !== "complete") return;
      c.a.before = null;
      // At turn 0, it would come first in a list made now.
      await b.data.memories.create(c.id, { content: "Mine." });
    };

    const got = await settled(c.a.data.memories.extract(c.id));

    expect(c.asked(1)).toContain("F1 t6: Ana bakes bread.");
    expect(got.facts_corrected!.map((f) => [f.content, f.previous_content])).toEqual([["Ana bakes rye.", "Ana bakes bread."]]);
    expect(got.memories.map((f) => [f.content, f.source, f.previous_content])).toEqual([
      ["Mine.", "user", null], ["Ana bakes rye.", "auto", "Ana bakes bread."],
    ]);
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

/** What the stand-in's list takes for our model, in Energy a million tokens. */
const [IN, OUT] = [129, 405];

describe("how much a pass reads at once", () => {
  /** What a call carried, in the engine's tokens, its room in. */
  const held = ({ request }: { request: { systemPrompt?: string; messages: { content: string }[]; maxTokens?: number } }) =>
    estimateTokens(request.systemPrompt!) + estimateTokens(request.messages[0].content) + request.maxTokens!;

  test("is what the window holds beside its answer, the oldest turns first: what is left is read by the next, and no turn is passed over", async () => {
    // Exchanges of five thousand tokens: eight of them are more than twice the window.
    const c = await scene(8, (p) => `Turn number ${p}. ${"The waves come and go. ".repeat(p % 2 ? 450 : 300)}`);
    const read: number[] = [];
    for (let n = 0; n < 9 && (read.at(-1) ?? 0) < 16; n++) {
      const said = (await settled(c.a.data.conversations.outlook(c.id, { only: "current" }))).current.energy!.remember!;
      c.store.model.queue("complete", pass([`Read ${n}.`]));
      await settled(c.a.data.memories.extract(c.id));
      const call = c.store.model.completions.at(-1)!;
      expect(held(call)).toBeLessThanOrEqual(HOST_WINDOW - CONTEXT_MARGIN);
      // What was said of it was of that prompt.
      const { request } = call;
      expect(said.likely).toBeCloseTo(((held(call) - request.maxTokens!) * IN + 400 * OUT) / 1e6, 6);
      const turns = turnsIn(c.asked(n));
      expect(turns[0]).toBe((read.at(-1) ?? 0) + 1);
      read.push(...turns);
      expect((await c.memory()).position).toBe(read.at(-1));
    }
    expect(read).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));
  });

  test("is never less than a quarter of it, whatever the memory alone takes, and one turn however long", async () => {
    const c = await scene(8, (p) => `Turn number ${p}. ${"The waves come and go. ".repeat(20)}`);
    const memory = await c.memory();
    const facts = Array.from({ length: 900 }, (_, i) => c.a.memories.newFact(`Fact ${i}: ${"she keeps the lamp lit. ".repeat(3)}`, 0));
    await c.s.put(`f/${c.id}`, { ...memory, facts });
    c.store.model.queue("complete", pass([]));
    const w = await windowOn(c.store);
    await settled(w.data.memories.extract(c.id));
    expect(turnsIn(c.asked(0)).filter((turn, i, all) => all.indexOf(turn) === i && turn > 0)).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));

    const d = await scene(3, (p) => `Turn number ${p}. ${"The waves come and go. ".repeat(p === 1 ? 3_000 : 1)}`);
    d.store.model.queue("complete", pass([]), pass([]));
    await settled(d.a.data.memories.extract(d.id));
    expect(turnsIn(d.asked(0))[0]).toBe(1);
  });

  test("is never what the person said out of the story alone", async () => {
    const c = await scene(0);
    const long = "The waves come and go. ".repeat(1_600);
    const lines: [string, string, object][] = [["user", `Aside. ${long}`, { mode: "ooc" }], ["user", `Aside too. ${long}`, { mode: "ooc" }], ["assistant", `Yes. ${long}`, {}], ["user", `And. ${long}`, {}]];
    for (const [role, text, meta] of lines) {
      const id = newId();
      await c.a.story.append(c.id, { id, role, variants: [text], active_index: 0, meta, created_at: "2026-11-30T10:00:00" } as never, id);
    }
    c.store.model.queue("complete", pass(["Yes."]));
    await settled(c.a.data.memories.extract(c.id));
    expect(turnsIn(c.asked(0))).toEqual([3]);
    expect((await c.memory()).position).toBe(3);
  });
});

describe("the automatic pass", () => {
  test("is due after eight whole replies, runs from the page that wrote the last, and leaves the four newest unread", async () => {
    const c = await scene(7);
    // The page says it ahead, or it would wait for the reply after.
    expect((await settled(c.a.data.conversations.outlook(c.id, { only: "current" }))).current.energy!.memory).not.toBeNull();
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

describe("the automatic memory says what it takes, and knows when to stop", () => {
  const perMillion = (inputCU: number, outputCU: number): Catalog => ({
    models: [{
      modelName: DEFAULT_MODEL, serviceTypes: ["text"], pricing: { unit: "per_million_tokens", inputCU, outputCU },
      capabilities: { contextLength: 1_048_576, maxOutputTokens: 131_072, thinking: { supported: true, canDisable: true } },
    }],
  });
  type Said = Parameters<Parameters<NonNullable<Win["data"]["energy"]>["onUpdate"]>[0]>[0];
  const fails: Script = { pieces: [], fail: { code: "provider_error", after: 0 } };

  /** Whole replies until the next automatic pass is due, then the look after the last one, and what it set off over. */
  async function next(c: Awaited<ReturnType<typeof scene>>, w: Win = c.a): Promise<void> {
    const { left } = await c.memory();
    await c.talk(Math.max(left, 1), w);
    // The wait is counted reply by reply: the storm and the test above do; here it is taken as waited.
    await c.s.put(`f/${c.id}`, { ...(await c.memory()), left: Math.min(left, 1) });
    w.pass.scheduleIfDue(c.id);
    await settled(w.kv.idle());
    await until(async () => (await c.memory()).running === null);
  }

  test("an automatic update is said as it leaves and as it is over, with what it took", async () => {
    const c = await scene(8);
    const said: (Said & { asked: number; running: boolean })[] = [];
    const stop = c.a.data.energy!.onUpdate((now) => {
      said.push({ ...now, asked: c.store.model.completions.length, running: (c.store.peek(`f/${c.id}`) as StoredMemory).running !== null });
    });
    c.store.model.queue("complete", { ...pass(["Ana bakes bread."]), credits: 0.5 });
    const foreseen = (await settled(c.a.data.conversations.outlook(c.id, { only: "current" }))).current.energy!.remember!;
    c.a.pass.scheduleIfDue(c.id);
    await until(() => said.length === 2);

    expect(said).toMatchObject([
      // As its first call leaves, under its lease; then once its memory is written, and lets the next one go.
      { conversation_id: c.id, over: false, asked: 0, running: true }, { conversation_id: c.id, over: true, took: 0.5, kept: true, asked: 1, running: false },
    ]);
    // What the line before it said it would take, but for the four messages it leaves unread.
    const { energy } = said[0] as Extract<Said, { over: false }>;
    expect(energy.likely).toBeLessThan(foreseen.likely);
    expect(energy.likely / foreseen.likely).toBeGreaterThan(0.9);

    // One asked for by hand is told by the button that asked for it, and nobody hears one more once they stopped.
    await c.talk(1);
    c.store.model.queue("complete", pass([]));
    await settled(c.a.data.memories.extract(c.id));
    expect(said).toHaveLength(2);
    stop();
    await c.talk(8);
    c.store.model.queue("complete", pass([]));
    c.a.pass.scheduleIfDue(c.id);
    await until(() => c.store.model.completions.length === 3);
    await settled(c.a.kv.idle());
    expect(said).toHaveLength(2);
  });

  test.each<[string, Script[], number | null]>([
    ["the host did not say", [pass([])], null],
    // Not asked again: what it was said to take was one ask.
    ["ran out of its room, and was paid for", [{ pieces: ['{"facts": ['], stop: "maxTokens", credits: 0.25 }, { ...pass([]), credits: 0.5 }], 0.25],
    ["failed with no word of it", [fails], null],
    ["was refused for its price, for nothing", [{ pieces: [], fail: { code: "quota_exceeded", after: -1 } }], 0],
    ["could not be read, and was paid for", [{ pieces: ["Not JSON."], credits: 0.25 }], 0.25],
  ])("one that %s is over with what is sure of it", async (why, scripts, took) => {
    const c = await scene(8);
    const said: Said[] = [];
    c.a.data.energy!.onUpdate((now) => void said.push(now));
    // Whoever hears it and fails is no failure of the memory.
    c.a.data.energy!.onUpdate(() => {
      throw new Error("Not mine.");
    });
    c.store.model.queue("complete", ...scripts);
    c.a.pass.scheduleIfDue(c.id);
    await until(() => said.length === 2);
    expect(said[1]).toEqual({ conversation_id: c.id, over: true, took, kept: why === "the host did not say" });
  });

  const edits = (at: number) => async (c: Awaited<ReturnType<typeof scene>>, b: Win) => {
    const { id } = (await c.messages(b)).find((m) => m.position === at)!;
    await settled(b.data.messages.update(id, { content: "Said otherwise." }));
    await settled(b.data.conversations.outlook(c.id));
  };
  const types = (c: Awaited<ReturnType<typeof scene>>, b: Win) => b.data.conversations.update(c.id, { summary: "Mine.", summary_was: "First." });
  test.each<[string, (c: Awaited<ReturnType<typeof scene>>, b: Win) => Promise<unknown>, string[], boolean, number?]>([
    ["nothing of its story changed", async () => {}, ["Second."], true],
    ["nothing changed, and it found no fact", async () => {}, [], true],
    ["a message it had read was changed", edits(3), ["Second."], false],
    // Written, then taken back for that change, as the next reading of the story would.
    ["a message it was reading was changed", edits(9), ["Second."], false],
    ["a message it was reading was changed, past the turn of its fact", edits(9), ["Second."], true, 7],
    ["a message it left unread was changed", edits(21), ["Second."], true],
    ["a fact it was given was changed", async (c, b) => {
      const [fact] = await b.data.memories.list(c.id);
      await b.data.memories.update(fact.id, { content: "Put right." });
    }, ["Second."], false],
    ["another page took its lease over", async (c, b) => {
      await c.s.put(`f/${c.id}`, { ...(await c.memory()), running: { since: b.clock.serverStamp(c.store.now()), op: "extract", page: "another" } });
    }, ["Second."], false],
    // Its facts are kept beside the person's summary; with none, there is nothing of it.
    ["a summary was typed over its own", types, ["Second."], true],
    ["a summary was typed over its own, and it found no fact", types, [], false],
  ])("one that was paid for says whether anything of it was written: %s while the model read", async (_, meanwhile, facts, kept, turn) => {
    const c = await scene(3);
    const second = answer({ facts: facts.map((content) => ({ content, ...(turn ? { turn } : {}) })), summary: "Second." });
    c.store.model.queue("complete", pass(["First."], "First."), { ...second, firstAfter: 10 * SECOND, credits: 0.25 });
    await settled(c.a.data.memories.extract(c.id));
    await c.talk(8);
    const b = await windowOn(c.store);
    await settled(b.clock.serverTime());
    const said: Said[] = [];
    c.a.data.energy!.onUpdate((now) => void said.push(now));
    c.a.before = async (call) => {
      if (call !== "complete") return;
      c.a.before = null;
      void meanwhile(c, b);
    };
    c.a.pass.scheduleIfDue(c.id);
    await until(() => said.length === 2);
    expect(said[1]).toEqual({ conversation_id: c.id, over: true, took: 0.25, kept });
    const found = (await c.memory()).facts.map((f) => f.content).includes("Second.");
    expect(found).toBe(kept && facts.length > 0);
  });

  test("one that ran out of its room is a failure, and the next says what the room it needs may take, and has it, in whichever page", async () => {
    const c = await scene(8);
    const said: { likely: number; most: number }[] = [];
    const cut: Script = { pieces: ['{"facts": [{"content": "Ha'], stop: "maxTokens", usage: { prompt: 1_500, completion: 2048 } };
    c.store.model.queue("complete", cut);
    await next(c);
    expect(c.store.model.completions).toHaveLength(1);
    expect(await c.memory()).toMatchObject({ misses: 1, left: 7, failed: { pass: { kind: "model_unreadable" } } });
    await settled(c.a.kv.idle());

    const b = await windowOn(c.store);
    b.data.energy!.onUpdate((now) => void (now.over || said.push(now.energy)));
    const ahead = async () => (await settled(b.data.conversations.outlook(c.id, { only: "current" }))).current.energy!;
    // Said of a Remember as of the one to come: nothing tells how much more than that room it takes.
    const { remember } = await ahead();
    expect(remember!.likely).toBe(remember!.most);
    c.store.model.queue("complete", { ...pass(["Whole."]), usage: { prompt: 1_500, completion: 2_600 } });
    await next(c, b);
    expect(c.store.model.completions.map(({ request }) => request.maxTokens)).toEqual([2048, 8192]);
    expect(said[0].likely).toBe(said[0].most);
    expect((await c.memory()).misses).toBeUndefined();
    await settled(b.kv.idle());

    // Once one was counted whole, the next is said at what it took, in the same room; and nothing of that one is read again by
    // then, which would take less.
    await c.talk(8, b);
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    const after = await ahead();
    expect(after.memory!.likely).toBeLessThan(after.memory!.most);
    expect(after.memory!.most - after.memory!.likely).toBeCloseTo(((8192 - 2_600) * OUT) / 1e6, 6);
  });

  test("one that only thinks its room away is foreseen, the next time, at all the room it is given, though its model's replies think little", async () => {
    const c = await scene(8);
    await c.s.put(`hm/${DEFAULT_MODEL}`, { reasons: 1, reply_tokens_avg: { medium: { avg: 90, n: 8 }, thinking: { avg: 10, n: 8 } } });
    const said: { likely: number; most: number }[] = [];
    c.a.data.energy!.onUpdate((now) => void (now.over || said.push(now.energy)));
    c.store.model.answer("complete", ({ request }) => ({
      pieces: [], stop: "maxTokens", usage: { prompt: 1_500, completion: request!.maxTokens!, reasoning: request!.maxTokens! },
    }));
    for (let n = 0; n < 3; n++) {
      // Long enough apart for nothing of one to be read again by the next, which would take less.
      await vi.advanceTimersByTimeAsync(5 * MINUTE);
      await next(c);
    }
    expect(said.map(({ likely, most }) => likely === most)).toEqual([false, true, true]);
    expect((await c.memory()).failed!.pass!.kind).toBe("memory_paused");
  });

  test("one refused for lack of Energy took nothing: it is no failure of those that stop the memory, which goes on once there is some", async () => {
    const c = await scene(8);
    let asked = 0;
    c.store.model.answer("complete", () => (asked++, { pieces: [], fail: { code: "quota_exceeded", after: -1 } }));
    for (let n = 1; n <= 5; n++) {
      await next(c);
      expect(asked).toBe(n);
      expect(await c.memory()).toMatchObject({ left: 7, failed: { pass: { kind: "model_no_credit", operation: "pass" } } });
    }
    expect((await c.memory()).misses).toBeUndefined();
    c.store.model.answer("complete", () => pass(["Renewed."]));
    await next(c);
    expect(await c.memory()).toMatchObject({ running: null, failed: null, left: 0 });
    expect((await c.memory()).facts.map((f) => f.content)).toEqual(["Renewed."]);
  });

  test.each([["the story was cut back to where it had read", true], ["nothing of it was ever read, and no one speaks", false]])("stopped after three failures, a memory with nothing left to read starts again as the person asks for it, and takes nothing: %s", async (_, cut) => {
    const c = await scene(4);
    const last = (await settled(c.a.data.conversations.get(c.id))).messages!.at(-1)!.position;
    const paused = { pass: { error: "Stopped.", kind: "memory_paused", operation: "pass" as const }, last: "pass" as const };
    const root = await c.memory();
    await c.s.put(`f/${c.id}`, { ...root, position: last, misses: 3, left: 5, failed: paused });
    expect((await settled(c.a.data.conversations.get(c.id))).memory_error!.kind).toBe("memory_paused");
    const got = await settled(c.a.data.memories.extract(c.id));
    expect(got).toMatchObject({ facts_added: [], restarted: true });
    expect(c.store.model.completions).toEqual([]);
    expect(await c.memory()).toMatchObject({ running: null, failed: null, left: 0 });
    expect((await c.memory()).misses).toBeUndefined();
    expect((await settled(c.a.data.conversations.get(c.id))).memory_error).toBeNull();
    // Pressed again, with nothing stopped, it says nothing of it.
    expect((await settled(c.a.data.memories.extract(c.id))).restarted).toBeUndefined();
    // And the next that is due leaves.
    if (!cut) return;
    c.store.model.answer("complete", () => pass(["Kept."]));
    await c.talk(8);
    await next(c);
    expect(c.store.model.completions).toHaveLength(1);
  });

  test("one that asks nothing says nothing, unless the conversation now says why", async () => {
    const c = await scene(7);
    const said: Said[] = [];
    c.a.data.energy!.onUpdate((now) => void said.push(now));
    c.a.pass.scheduleIfDue(c.id);
    await settled(c.a.kv.idle());
    expect(said).toEqual([]);

    // Due, and its lease taken over before its call: no failure, and nothing to read again.
    await c.talk(1);
    c.a.before = async (call, key) => {
      if (call !== "set" || key !== `f/${c.id}` || (await c.memory()).running === null) return;
      c.a.before = null;
      await c.s.put(`f/${c.id}`, { ...(await c.memory()), running: { since: c.a.clock.serverStamp(c.store.now()), op: "pass", page: "another" } });
    };
    c.a.pass.scheduleIfDue(c.id);
    await settled(c.a.kv.idle());
    expect(c.a.before).toBeNull();
    expect(c.store.model.completions).toHaveLength(0);
    expect(said).toEqual([]);

    // With no model to ask, it says so: the page marks it at once.
    const d = await scene(8);
    d.store.model.setCatalog({ models: [{ modelName: "maker/draws", serviceTypes: ["text"], pricing: {}, capabilities: {} }] } as never);
    await settled((await import("./catalog")).priceOf(DEFAULT_MODEL));
    d.a.data.energy!.onUpdate((now) => void said.push(now));
    d.a.pass.scheduleIfDue(d.id);
    await until(() => said.length > 0);
    expect(said).toEqual([{ conversation_id: d.id, over: true, took: 0, kept: false }]);
    expect((await d.memory()).failed!.pass).toMatchObject({ kind: "model_none_listed" });
  });

  test("a third failure in a row stops the automatic memory, and says so; a Remember that succeeds starts it again", async () => {
    const c = await scene(8);
    c.store.model.answer("complete", () => fails);
    for (const [n, kind] of [[1, "model_error"], [2, "model_error"], [3, "memory_paused"]] as const) {
      await next(c);
      expect(c.store.model.completions).toHaveLength(n);
      expect((await settled(c.a.data.conversations.get(c.id))).memory_error).toMatchObject({ kind, operation: "pass" });
    }
    // Not one more, however many replies come, in this page or in another; and none is said to come.
    const b = await windowOn(c.store);
    for (const w of [c.a, b, c.a]) await next(c, w);
    expect(c.store.model.completions).toHaveLength(3);
    expect((await settled(c.a.data.conversations.outlook(c.id, { only: "current" }))).current.energy!.memory).toBeNull();
    // A Remember that fails too says why, and starts nothing.
    expect(await refusal(c.a.data.memories.extract(c.id))).toMatchObject({ kind: "model_error" });
    await next(c);
    expect(c.store.model.completions).toHaveLength(4);

    c.store.model.answer("complete", () => pass(["At last."]));
    await settled(c.a.data.memories.extract(c.id));
    expect((await settled(c.a.data.conversations.get(c.id))).memory_error).toBeNull();
    await c.talk(8);
    c.a.pass.scheduleIfDue(c.id);
    await until(() => c.store.model.completions.length === 6);
  });

  test("two failures with a success between do not stop it, nor does a Remember that fails after them", async () => {
    const c = await scene(8);
    for (const script of [fails, fails, pass(["Read."]), fails, fails]) {
      c.store.model.queue("complete", script);
      await next(c);
      await c.talk(8);
    }
    expect(c.store.model.completions).toHaveLength(5);
    c.store.model.queue("complete", fails, pass(["Still there."]));
    expect(await refusal(c.a.data.memories.extract(c.id))).toMatchObject({ kind: "model_error" });
    await next(c);
    expect(c.store.model.completions).toHaveLength(7);
    expect((await c.memory()).misses).toBeUndefined();
  });

  test("an answer that never came counts, and one a person's change made useless does not", async () => {
    const c = await scene(8);
    c.store.model.queue("complete", { pieces: [], fail: { code: "transport", after: 0 } });
    c.a.pass.scheduleIfDue(c.id);
    await until(async () => (await c.memory()).misses === 1);
    // Its lease is kept: the call may still run. Counted already, it is not counted again once that lease has lapsed.
    expect((await c.memory()).running).not.toBeNull();
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    await oneMore(c, c.a);
    expect(await c.memory()).toMatchObject({ misses: 1, left: 6 });

    const d = await scene(6);
    d.store.model.queue("complete", pass(["First."]), { ...pass(["From the old third."]), firstAfter: 10 * SECOND });
    await settled(d.a.data.memories.extract(d.id));
    await d.talk(8);
    d.a.pass.scheduleIfDue(d.id);
    await until(() => d.store.model.completions.length === 2);
    // Edited in another window, whose next reading takes the memory back for it.
    const b = await windowOn(d.store);
    const edited = (await settled(b.data.conversations.get(d.id))).messages!.find((m) => m.position === 3)!;
    await settled(b.data.messages.update(edited.id, { content: "Said otherwise." }));
    await settled(b.data.conversations.outlook(d.id));
    await until(async () => (await d.memory()).running === null);
    await settled(d.a.kv.idle());
    expect((await d.memory()).facts.map((f) => f.content)).not.toContain("From the old third.");
    expect((await d.memory()).misses).toBeUndefined();
  });

  /** A whole reply ending in a page, and its look at the memory; the pass it set off, if any, is left at the model. */
  async function oneMore(c: Awaited<ReturnType<typeof scene>>, w: Win): Promise<void> {
    // Its page knows the server's time by the end of a reply.
    await settled(w.clock.serverTime());
    const before = c.store.model.completions.length;
    await c.talk(1, w);
    w.pass.scheduleIfDue(c.id);
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    if (c.store.model.completions.length === before) await settled(w.kv.idle());
  }

  test("a pass whose page closed while the model answered is a failure once its lease has lapsed: it waits as one does, and a third in a row stops the memory", async () => {
    const c = await scene(7);
    c.store.model.answer("complete", () => ({ ...pass(["Never read."]), firstAfter: 20 * SECOND }));
    const left: number[] = [];
    const over: [number, Said][] = [];
    let w = c.a;
    for (let n = 8; n <= 40; n++) {
      const before = c.store.model.completions.length;
      w.data.energy!.onUpdate((now) => void (now.over && over.push([n, now])));
      await oneMore(c, w);
      if (c.store.model.completions.length > before) left.push(n);
      // Closed five seconds after its reply, and opened again much later.
      w.host.halt();
      await vi.advanceTimersByTimeAsync(20 * MINUTE);
      w = await windowOn(c.store);
    }
    expect(left).toEqual([8, 15, 22]);
    expect(await c.memory()).toMatchObject({ misses: 3, position: 0, failed: { pass: { kind: "memory_paused", operation: "pass" } } });
    // The page that counts the third is told, once: nobody knows what that one took.
    expect(over).toEqual([[23, { conversation_id: c.id, over: true, took: null, kept: false }]]);
    // The person's own ask still brings it back.
    c.store.model.answer("complete", () => pass(["At last."]));
    await settled(w.data.memories.extract(c.id));
    expect((await c.memory()).misses).toBeUndefined();
  });

  test("a pass whose page closed is counted once, by whichever page sees it lapsed first, a Remember among them; one that never asked its model is not", async () => {
    const c = await scene(7);
    const leave = async () => {
      c.store.model.queue("complete", { ...pass(["Never read."]), firstAfter: 20 * SECOND });
      const w = await windowOn(c.store);
      await oneMore(c, w);
      w.host.halt();
      await vi.advanceTimersByTimeAsync(20 * MINUTE);
    };
    await leave();
    expect((await c.memory()).running).toMatchObject({ op: "pass", asked: true });
    const [a, b] = [await windowOn(c.store), await windowOn(c.store)];
    for (const w of [a, b]) await settled(w.clock.serverTime());
    await c.talk(1, a);
    for (const w of [a, b]) w.pass.scheduleIfDue(c.id);
    await settled(Promise.all([a.kv.idle(), b.kv.idle()]));
    // Each of the two looks counts one of the wait.
    expect(await c.memory()).toMatchObject({ misses: 1, left: 5 });
    expect(c.store.model.completions).toHaveLength(1);

    await c.s.put(`f/${c.id}`, { ...(await c.memory()), left: 1 });
    await leave();
    c.store.model.queue("complete", fails);
    expect(await refusal((await windowOn(c.store)).data.memories.extract(c.id))).toMatchObject({ kind: "model_error" });
    expect((await c.memory()).misses).toBe(2);

    // Gone before its call: its lease says so, and the next reply sets one off.
    const d = await scene(8);
    const since = d.a.clock.serverStamp(d.store.now() - 20 * MINUTE);
    await d.s.put(`f/${d.id}`, { ...(await d.memory()), running: { since, op: "pass", page: "another" } });
    await settled(d.a.clock.serverTime());
    d.store.model.queue("complete", pass(["Read."]));
    await next(d);
    expect(d.store.model.completions).toHaveLength(1);
  });

  test("a page whose phone slept through its pass still writes it as it wakes, though another counted it as lost", async () => {
    const c = await scene(7);
    c.store.model.queue("complete", { ...pass(["Kept."]), firstAfter: 20 * SECOND });
    await oneMore(c, c.a);
    c.a.host.sleep();
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    const b = await windowOn(c.store);
    await oneMore(c, b);
    expect(await c.memory()).toMatchObject({ misses: 1, left: 6 });
    c.a.host.wake();
    await until(async () => (await c.memory()).facts.length > 0);
    expect(await c.memory()).toMatchObject({ running: null, left: 0 });
    expect((await c.memory()).misses).toBeUndefined();
  });

  test("a pass whose end the storage never took is a failure too, in the page that ran it", async () => {
    const c = await scene(7);
    let down = false;
    c.a.before = (call, key) => {
      if (call === "complete") down = true;
      else if (down && call === "set" && key === `f/${c.id}`) c.a.host.failNext("set", "transport");
    };
    const left: number[] = [];
    for (let n = 8; n <= 30; n++) {
      const before = c.store.model.completions.length;
      await oneMore(c, c.a);
      if (c.store.model.completions.length > before) left.push(n);
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      down = false;
      await vi.advanceTimersByTimeAsync(20 * MINUTE);
    }
    expect(left).toEqual([8, 15, 22]);
    expect((await c.memory()).misses).toBe(3);
  });

  test("an update foreseen over 20 waits for the person, and is looked at again after as long as a failed one", async () => {
    const c = await scene(8);
    c.store.model.setCatalog(perMillion(20_000, 20_000));
    await settled((await import("./catalog")).priceOf(DEFAULT_MODEL));
    // Said to come by no line, as none leaves by itself.
    expect((await settled(c.a.data.conversations.outlook(c.id, { only: "current" }))).current.energy!.memory).toBeNull();
    const said: Said[] = [];
    const heard: StoredMemory[] = [];
    c.a.data.energy!.onUpdate((now) => {
      said.push(now);
      heard.push(c.store.peek(`f/${c.id}`) as StoredMemory);
    });
    c.a.pass.scheduleIfDue(c.id);
    await until(async () => (await c.memory()).failed !== null);
    await settled(c.a.kv.idle());
    expect(c.store.model.completions).toHaveLength(0);
    // The page is told once the conversation says why, and that it waits: the next reading of it may be long in coming.
    expect(said).toEqual([{ conversation_id: c.id, over: true, took: 0, kept: false }]);
    const waits = { running: null, left: 7, failed: { pass: { kind: "memory_heavy", operation: "pass" } } };
    expect(heard).toMatchObject([waits]);
    expect(await c.memory()).toMatchObject(waits);
    // It never left: it is no failure in a row of those that stop the memory.
    expect((await c.memory()).misses).toBeUndefined();

    // The person's press is their agreement.
    c.store.model.queue("complete", pass(["Agreed."]));
    await settled(c.a.data.memories.extract(c.id));
    expect((await c.memory()).failed).toBeNull();
  });

  test("a root from before this counts no failure, and one that cannot be read as a count is none", async () => {
    for (const misses of [undefined, null, "3", 3.5, -2, { odd: 1 }]) {
      const c = await scene(8);
      const { misses: none, ...root } = await c.memory();
      void none;
      await c.s.put(`f/${c.id}`, misses === undefined ? root : { ...root, misses });
      c.store.model.queue("complete", pass(["Read."]));
      const w = await windowOn(c.store);
      w.pass.scheduleIfDue(c.id);
      await until(() => c.store.model.completions.length === 1);
    }
  });

  test("a branch starts with none of its source's failures", async () => {
    const c = await scene(8);
    await c.s.put(`f/${c.id}`, { ...(await c.memory()), misses: 3 });
    const w = await windowOn(c.store);
    const last = (await settled(w.data.conversations.get(c.id))).messages!.at(-1)!;
    const branch = await settled(w.data.messages.branch(last.id));
    expect((await c.s.value<StoredMemory>(`f/${branch.id}`))!.misses).toBeUndefined();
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

    await threePasses(c, Array.from({ length: 9 }, (_, i) => `Fact ${i}.`));
    c.store.model.queue("complete", merged(["Facts 0 to 8."]));

    const got = await settled(c.a.data.memories.consolidate(c.id));

    expect([got.before, got.after]).toEqual([10, 2]);
    expect(got.memories.map((f) => f.content).sort()).toEqual(["Facts 0 to 8.", theirs.content]);
    // At the newest turn of the facts it replaces, as the server's.
    expect(got.memories.find((f) => f.content === "Facts 0 to 8.")!.source_position).toBe(6);
    expect((await c.memory()).running).toBeNull();
  });

  test("its renewal before the call is longer by the memory the write after it may cut again", async () => {
    const c = await scene(3);
    await threePasses(c, Array.from({ length: 9 }, (_, i) => `Fact ${i}.`));
    // The person's own facts are never sent to merge, but the write carries them.
    for (let i = 0; i < 60; i++) await c.a.data.memories.create(c.id, { content: `Theirs ${i} `.padEnd(1_500, "t"), is_pinned: true });
    const whole = (await c.a.memories.readMemory(c.id))!.memory;
    const weight = JSON.stringify({ facts: whole.facts, rows: whole.rows, summary: whole.summary }).length;
    let lease: Lease | null = null;
    c.a.before = async (call) => {
      if (call === "complete") lease = (await c.memory()).running;
    };
    c.store.model.queue("complete", merged(["Facts 0 to 8."]));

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
    await threePasses(c, Array.from({ length: 9 }, (_, i) => `Fact ${i}.`));
    const b = await windowOn(c.store);
    const fact = (await b.data.memories.list(c.id))[0];
    c.store.model.queue("complete", { ...merged(["All of them."]), firstAfter: 10 * SECOND });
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

describe("a summary the person typed, under one a pass wrote past the end of a story cut meanwhile", () => {
  /** A story of fifteen messages whose memory read to the ninth, where the person typed the summary; then a
   *  pass that reads it to its end. `meanwhile`: while the model reads, once an old message was put right and
   *  the story cut after the ninth. */
  async function overtaken(meanwhile?: (c: Awaited<ReturnType<typeof scene>>) => Promise<unknown>) {
    const c = await scene(7);
    const k = "e".repeat(12);
    await c.s.put(`fs/${c.id}/00000008-${k}`, { text: "To 8." });
    await c.s.put(`f/${c.id}`, { ...(await c.memory()), position: 8, summary: "To 8.", rows: [{ p: 8, t: 0, k }] });
    await c.a.data.conversations.update(c.id, { summary: "Mine.", summary_was: "To 8." });
    c.store.model.queue("complete", pass(["Of the last turn."], "And after."));
    c.a.before = async (call) => {
      if (call !== "complete") return;
      c.a.before = null;
      const messages = await c.messages();
      await c.a.data.messages.update(messages[3].id, { content: "Put right." });
      await c.a.data.messages.removeFrom(messages[9].id);
      await meanwhile?.(c);
    };
    await settled(c.a.data.memories.extract(c.id));
    return c;
  }
  /** The same, and nothing of it settled yet: the line of the pass over theirs. */
  async function landed() {
    const c = await overtaken();
    expect((await c.memory()).rows.map(({ p, t }) => [p, t])).toEqual([[8, 1], [14, 0]]);
    expect(await c.a.story.head(c.id)).toMatchObject({ story: { last_position: 8 } });
    return c;
  }
  const THEIRS = { summary: "Mine.", summary_own: "Mine.", position: 0 };

  test("is kept, and sent to the model, by a message sent in the same page", async () => {
    const c = await landed();
    c.store.model.queue("run", { pieces: ["Yes."] });
    await settled(c.a.data.turns.start({ conversation_id: c.id, mode: "send", content: "And then?" }));
    await until(async () => (await c.messages()).length === 11);
    expect(c.store.model.runs[0].system).toContain("Mine.");
    expect(await c.memory()).toMatchObject(THEIRS);
  });

  test("is kept by what follows a reply", async () => {
    const c = await landed();
    c.a.pass.scheduleIfDue(c.id);
    await c.a.kv.idle();
    expect(await c.memory()).toMatchObject(THEIRS);
    expect(c.store.model.completions).toHaveLength(1);
  });

  test("goes with a branch made after the turns it tells, and with none made before", async () => {
    const c = await landed();
    // Pinned, a fact of the turns cut stays, at the end of what is left: in the branch as in its source.
    const [late] = await c.a.data.memories.list(c.id);
    await c.a.data.memories.update(late.id, { is_pinned: true });
    const messages = await c.messages();
    c.a.calls.length = 0;
    const whole = await settled(c.a.data.messages.branch(messages[8].id));
    const memory = (await c.s.value<StoredMemory>(`f/${whole.id}`))!;
    expect(memory).toMatchObject({ ...THEIRS, rows: [{ p: 0, t: 2 }], facts: [{ content: "Of the last turn." }] });
    expect(await c.s.value(`fs/${whole.id}/00000000-${memory.rows[0].k}`)).toMatchObject({ text: "Mine.", own: "Mine." });
    // A line not written yet is asked of nobody.
    expect(c.a.calls.filter(({ key }) => /^fs\/.*-$/.test(key))).toEqual([]);
    expect((await settled(c.a.data.conversations.get(whole.id))).summary).toBe("Mine.");
    const earlier = await settled(c.a.data.messages.branch(messages[6].id));
    expect(await c.s.value<StoredMemory>(`f/${earlier.id}`)).toMatchObject({ summary: "", summary_own: "", position: 0 });
  });

  test("is kept when the pass lands between the reading of a turn and its settling", async () => {
    const reading: { done?: Promise<unknown> } = {};
    let land = () => {};
    const written = new Promise<void>((resolve) => (land = resolve));
    const c = await overtaken(async ({ store, id }) => {
      const b = await windowOn(store);
      let held = () => {};
      const waits = new Promise<void>((resolve) => (held = resolve));
      // Read, and about to write what it settled of the memory as it was before the pass.
      b.before = async (call, key) => {
        if (call !== "set" || key !== `f/${id}`) return;
        b.before = null;
        held();
        await written;
      };
      reading.done = b.data.conversations.outlook(id);
      await waits;
    });
    land();
    await settled(reading.done!);
    expect(await c.memory()).toMatchObject(THEIRS);
  });

  test("a memory that went further beside a longer story, between the two, is left as it is", async () => {
    const c = await landed();
    const b = await windowOn(c.store);
    b.before = async (call, key) => {
      if (call !== "set" || key !== `f/${c.id}`) return;
      b.before = null;
      // Another window settles it, the story goes on, and a pass reads it to its end.
      const other = await windowOn(c.store);
      await other.data.conversations.outlook(c.id);
      await c.talk(4, other);
      c.store.model.queue("complete", pass(["Of sixteen."], "Further."));
      await other.data.memories.extract(c.id);
    };
    await settled(b.data.conversations.outlook(c.id));
    const memory = await c.memory();
    expect([memory.position, memory.facts.map((f) => f.content)]).toEqual([16, ["Of sixteen."]]);
    expect(memory.summary_own).toBe("Mine.");
    expect(memory.summary).toContain("Further.");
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

describe("the memory of a long story", () => {
  /** Cuts the story from the message at `position` on. */
  async function cutAt(c: Awaited<ReturnType<typeof scene>>, position: number) {
    const at = (await c.messages()).find((m) => m.position === position)!;
    await settled(c.a.data.messages.removeFrom(at.id));
  }

  const contents = (facts: { content: string }[]) => facts.map((f) => f.content);

  test("a change written among the new facts corrects the fact it names by its label, and says so", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", pass(["Ana bakes bread."]));
    await settled(c.a.data.memories.extract(c.id));
    await c.talk(1);
    c.store.model.queue("complete", answer({ facts: [{ content: "Ana bakes rye.", replaces: "F1" }], summary: "On." }));

    const got = await settled(c.a.data.memories.extract(c.id));

    expect(c.asked(1)).toContain("F1 t6: Ana bakes bread.");
    expect(got.facts_added).toEqual([]);
    expect(got.facts_corrected).toMatchObject([{ content: "Ana bakes rye.", previous_content: "Ana bakes bread.", corrected_at: 8 }]);
    expect(contents(got.memories)).toEqual(["Ana bakes rye."]);
  });

  test("each new fact keeps the turn it tells of, and a turn outside those read is the last one read", async () => {
    const c = await scene(5);
    c.store.model.queue("complete", answer({ facts: [{ content: "Of three.", turn: 3 }, { content: "Of later.", turn: 99 }] }));

    const got = await settled(c.a.data.memories.extract(c.id));

    expect(got.facts_added.map((f) => [f.content, f.source_position])).toEqual([["Of three.", 3], ["Of later.", 10]]);
  });

  test("a fact the person forgot is not written again, and the pass is told of it", async () => {
    const c = await scene(3);
    const theirs = await c.a.data.memories.create(c.id, { content: "Alex fears the dark." });
    await c.a.data.memories.remove(theirs.id);
    c.store.model.queue("complete", pass(["Alex fears the dark.", "Ana sings."]));

    const got = await settled(c.a.data.memories.extract(c.id));

    expect(c.asked(0)).toContain("REMOVED BY THE PLAYER:\n- Alex fears the dark.");
    expect(c.asked(0)).toContain("FACTS ALREADY RECORDED:\n(none yet)");
    expect(contents(got.facts_added)).toEqual(["Ana sings."]);
    expect(contents(await c.a.data.memories.forgotten!(c.id))).toEqual(["Alex fears the dark."]);
  });

  test("a remember whose facts cannot be read keeps its turns and says why", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", answer({ facts: [{ content: 5 }, null], summary: "Read." }));

    const refused = await refusal(c.a.data.memories.extract(c.id));

    expect(refused).toMatchObject({ kind: "model_unreadable", message: "Unreadable memory response: none of its facts can be read." });
    const memory = await c.memory();
    expect([memory.position, memory.summary, memory.facts]).toEqual([0, "", []]);
    expect(memory.failed?.pass).toMatchObject({ kind: "model_unreadable", operation: "extract" });
  });

  test("facts written as plain strings are read", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", answer({ facts: ["Ana bakes bread."], summary: "Met." }));

    const got = await settled(c.a.data.memories.extract(c.id));

    expect(contents(got.facts_added)).toEqual(["Ana bakes bread."]);
  });

  test("a fact a pass found out of date is in no list, and comes back with a cut before that pass", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", pass(["Ana is single."]));
    await settled(c.a.data.memories.extract(c.id));
    await c.talk(2);
    c.store.model.queue("complete", answer({ facts: ["Ana is married."], obsolete_facts: ["F1"], summary: "Wed." }));

    const got = await settled(c.a.data.memories.extract(c.id));

    expect(contents(got.memories)).toEqual(["Ana is married."]);
    expect((await c.memory()).facts.find((f) => f.content === "Ana is single.")).toMatchObject({ outdated_at: 10 });
    // Out of date, it is no fact a person forgot, and is gone for forgetting.
    expect(await c.a.data.memories.forgotten!(c.id)).toEqual([]);
    const single = (await c.memory()).facts.find((f) => f.content === "Ana is single.")!;
    await expect(c.a.data.memories.remove(single.id)).rejects.toMatchObject({ kind: "not_found" });
    await expect(c.a.data.memories.update(single.id, { content: "No." })).rejects.toMatchObject({ kind: "not_found" });
    // Said again, it is a fact of its own: what is set aside is no double.
    await c.talk(1);
    c.store.model.queue("complete", answer({ facts: ["Ana is single."], summary: "Again." }));
    const again = await settled(c.a.data.memories.extract(c.id));
    expect(again.facts_added.map((f) => f.id)).not.toContain(single.id);

    await cutAt(c, 9);

    expect(contents(await c.a.data.memories.list(c.id))).toEqual(["Ana is single."]);
    // Given back, it keeps no empty mark in the root.
    expect((await c.memory()).facts.find((f) => f.content === "Ana is single.")).not.toHaveProperty("outdated_at");
  });

  test("a fact corrected twice is back as it was before the first, and a cut between keeps the first", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", pass(["Ana is a baker."]));
    await settled(c.a.data.memories.extract(c.id));
    for (const [content, summary] of [["Ana is a cook.", "Two."], ["Ana is a chef.", "Three."]]) {
      await c.talk(1);
      c.store.model.queue("complete", answer({ updated_facts: [{ replaces: "F1", content }], summary }));
      await settled(c.a.data.memories.extract(c.id));
    }
    expect((await c.memory()).facts[0]).toMatchObject({
      content: "Ana is a chef.", previous_content: "Ana is a cook.", corrected_at: 10, earlier_corrections: [[8, "Ana is a baker."]],
    });
    // Only a cut reads them: the routes never give them.
    expect((await c.a.data.memories.list(c.id))[0]).not.toHaveProperty("earlier_corrections");
    const b = await windowOn(c.store);
    // A branch before both goes back past each, at once.
    const branch = await settled(c.a.data.messages.branch((await c.messages()).find((m) => m.position === 7)!.id));
    expect((await b.data.memories.list(branch.id))[0]).toMatchObject({ content: "Ana is a baker.", previous_content: null, corrected_at: null });

    await cutAt(c, 9);
    expect((await b.data.memories.list(c.id))[0]).toMatchObject({ content: "Ana is a cook.", previous_content: "Ana is a baker.", corrected_at: 8 });

    await cutAt(c, 7);
    expect((await b.data.memories.list(c.id))[0]).toMatchObject({ content: "Ana is a baker.", previous_content: null, corrected_at: null });
  });

  test("what a person wrote of the summary stays whole at its start through two passes, and goes back with a cut as the summary does", async () => {
    const c = await scene(3);
    await c.a.data.conversations.update(c.id, { summary: "Mine.", summary_was: "" });
    for (const [said, at] of [["First.", 6], ["Second.", 10]] as const) {
      if (at > 6) await c.talk(2);
      c.store.model.queue("complete", pass([], said));
      await settled(c.a.data.memories.extract(c.id));
    }
    expect([(await c.memory()).summary, (await c.memory()).summary_own]).toEqual(["Mine.\n\nFirst.\n\nSecond.", "Mine."]);

    const branch = await settled(c.a.data.messages.branch((await c.messages()).find((m) => m.position === 7)!.id));
    await cutAt(c, 7);

    for (const id of [c.id, branch.id]) {
      const memory = (await c.s.value<StoredMemory>(`f/${id}`))!;
      expect([memory.summary, memory.summary_own, memory.position]).toEqual(["Mine.\n\nFirst.", "Mine.", 6]);
    }
    // The next pass of the story cut back adds to what the person wrote, never over it.
    await c.talk(1);
    c.store.model.queue("complete", pass([], "Anew."));
    await settled(c.a.data.memories.extract(c.id));
    expect((await c.memory()).summary).toBe("Mine.\n\nFirst.\n\nAnew.");
  });

  test("a memory kept before what a person wrote was kept apart reads a summary of theirs as theirs whole", async () => {
    const c = await scene(3);
    await c.a.data.conversations.update(c.id, { summary: "Mine.", summary_was: "" });
    c.store.model.queue("complete", pass([], "First."));
    await settled(c.a.data.memories.extract(c.id));
    // As a memory written before: no `summary_own` in its root, no `own` in the leaves of its lines.
    const before = await c.memory();
    for (const row of before.rows) {
      const key = `fs/${c.id}/${String(row.p).padStart(8, "0")}-${row.k}`;
      await c.s.put(key, { text: (await c.s.value<{ text: string }>(key))!.text });
    }
    const { summary_own: dropped, ...root } = before;
    void dropped;
    await c.s.put(`f/${c.id}`, { ...root, summary: "Mine." });
    const b = await windowOn(c.store);
    expect((await b.memories.readMemory(c.id))!.memory.summary_own).toBe("");
    await c.s.put(`f/${c.id}`, { ...root, summary: "Mine.", rows: [{ ...root.rows[0], t: 1 }] });
    expect((await b.memories.readMemory(c.id))!.memory.summary_own).toBe("Mine.");
    await c.s.put(`f/${c.id}`, root);

    // The line at 0 is the person's: a cut back to it gives back their whole summary as theirs.
    const read = await settled(b.data.conversations.get(c.id));
    await settled(b.data.messages.removeFrom(read.messages!.find((m) => m.position === 1)!.id));

    const memory = await c.memory();
    expect([memory.position, memory.summary, memory.summary_own]).toEqual([0, "Mine.", "Mine."]);
  });

  test("a short story cut before every pass keeps nothing a person wrote of it", async () => {
    const c = await scene(4);
    c.store.model.queue("complete", pass([], "To 8."));
    await settled(c.a.data.memories.extract(c.id));
    await c.a.data.conversations.update(c.id, { summary: "Mine.", summary_was: "To 8." });
    await c.talk(4);
    c.store.model.queue("complete", pass([], "To 16."));
    await settled(c.a.data.memories.extract(c.id));
    expect((await c.memory()).summary_own).toBe("Mine.");

    await cutAt(c, 5);

    const memory = await c.memory();
    expect([memory.position, memory.summary, memory.summary_own]).toEqual([0, "", ""]);
  });

  test("a long summary has its start shortened and the person's words kept", async () => {
    const c = await scene(3);
    await c.a.data.conversations.update(c.id, { summary: "Mine.", summary_was: "" });
    const long = (word: string) => `${word} `.repeat(200).trim();
    for (const [n, said] of [long("one"), long("two")].entries()) {
      if (n) await c.talk(1);
      c.store.model.queue("complete", pass([], said));
      await settled(c.a.data.memories.extract(c.id));
    }
    await c.talk(1);
    c.store.model.queue("complete", answer({ facts: [], summary: "Three.", earlier: "Short." }));

    await settled(c.a.data.memories.extract(c.id));

    expect(c.asked(2)).toContain("STORY SO FAR, written by the player, keep as is:\nMine.\n\nSTORY SO FAR, earlier, shorten this:");
    expect((await c.memory()).summary).toBe(`Mine.\n\nShort.\n\n${long("two")}\n\nThree.`);
  });
});

describe("what a person forgets", () => {
  test("a fact forgotten is kept aside and given back", async () => {
    const c = await scene(0);
    const fact = await c.a.data.memories.create(c.id, { content: "Serana hates garlic.", is_pinned: true });

    await c.a.data.memories.remove(fact.id);

    expect(await c.a.data.memories.list(c.id)).toEqual([]);
    const [kept] = await c.a.data.memories.forgotten!(c.id);
    expect([kept.id, kept.content, kept.is_pinned, typeof kept.forgotten_at]).toEqual([fact.id, fact.content, true, "string"]);

    const back = await c.a.data.memories.restore!(fact.id);

    expect([back.id, back.forgotten_at]).toEqual([fact.id, null]);
    expect((await c.a.data.memories.list(c.id)).map((f) => [f.content, f.source_position, f.is_pinned, f.source]))
      .toEqual([["Serana hates garlic.", 0, true, "user"]]);
    expect(await c.a.data.memories.forgotten!(c.id)).toEqual([]);
    // Given back, it keeps no empty mark in the root.
    const stored = (await c.memory()).facts[0];
    expect(stored).not.toHaveProperty("forgotten_at");
    expect(stored).not.toHaveProperty("outdated_at");
  });

  test("the forgotten come newest first", async () => {
    const c = await scene(0);
    for (const text of ["First.", "Second.", "Third."]) {
      const fact = await c.a.data.memories.create(c.id, { content: text });
      await vi.advanceTimersByTimeAsync(2 * SECOND);
      await c.a.data.memories.remove(fact.id);
    }

    expect((await c.a.data.memories.forgotten!(c.id)).map((f) => f.content)).toEqual(["Third.", "Second.", "First."]);
  });

  test("of the facts forgotten in the same second, the newest added comes first", async () => {
    const c = await scene(0);
    const first = await c.a.data.memories.create(c.id, { content: "First." });
    const second = await c.a.data.memories.create(c.id, { content: "Second." });

    await c.a.data.memories.remove(first.id);
    await c.a.data.memories.remove(second.id);

    expect((await c.a.data.memories.forgotten!(c.id)).map((f) => f.content)).toEqual(["Second.", "First."]);
  });

  test("giving back a pinned fact of the model's said again meanwhile keeps it pinned", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", pass(["The ring is cursed.", "The ring is lost."]));
    const [cursed] = (await settled(c.a.data.memories.extract(c.id))).facts_added;
    await c.a.data.memories.update(cursed.id, { is_pinned: true });
    await c.a.data.memories.remove(cursed.id);
    await c.talk(1);
    // A pass never writes again what a person forgot, but it may correct another fact into its words.
    c.store.model.queue("complete", answer({ updated_facts: [{ replaces: "F1", content: "The ring is cursed." }], summary: "Two." }));
    const [said] = (await settled(c.a.data.memories.extract(c.id))).facts_corrected!;
    expect([said.id === cursed.id, said.is_pinned]).toEqual([false, false]);

    const back = await c.a.data.memories.restore!(cursed.id);

    expect([back.id, back.is_pinned]).toEqual([said.id, true]);
    expect((await c.a.data.memories.list(c.id)).map((f) => [f.content, f.source_position, f.is_pinned, f.source]))
      .toEqual([["The ring is cursed.", 6, true, "auto"]]);
  });

  test("what is not there is not found", async () => {
    const c = await scene(0);
    await expect(c.a.data.memories.remove("f".repeat(32))).rejects.toMatchObject({ kind: "not_found" });
    await expect(c.a.data.memories.restore!("f".repeat(32))).rejects.toMatchObject({ kind: "not_found" });
    await expect(c.a.data.memories.forgotten!("f".repeat(32))).rejects.toMatchObject({ kind: "not_found" });
  });

  test("writing again what was forgotten gives it back as theirs", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", pass(["The ring is cursed."]));
    const [fact] = (await settled(c.a.data.memories.extract(c.id))).facts_added;
    await c.a.data.memories.remove(fact.id);

    const again = await c.a.data.memories.create(c.id, { content: "The ring is cursed.", is_pinned: true });

    expect([again.id, again.source, again.is_pinned, again.forgotten_at]).toEqual([fact.id, "user", true, null]);
    expect(await c.a.data.memories.forgotten!(c.id)).toEqual([]);
  });

  test("giving back what was said again meanwhile makes no double, theirs if either was", async () => {
    const c = await scene(3);
    const fact = await c.a.data.memories.create(c.id, { content: "The ring is cursed.", is_pinned: true });
    await c.a.data.memories.remove(fact.id);
    // A pass never writes again what a person forgot, but it may correct another fact into its words.
    c.store.model.queue("complete", pass(["The ring is lost."]));
    await settled(c.a.data.memories.extract(c.id));
    await c.talk(1);
    c.store.model.queue("complete", answer({ updated_facts: [{ replaces: "F1", content: "The ring is cursed." }], summary: "Two." }));
    const [said] = (await settled(c.a.data.memories.extract(c.id))).facts_corrected!;
    expect(said.id).not.toBe(fact.id);

    const back = await c.a.data.memories.restore!(fact.id);

    expect(back.id).toBe(said.id);
    expect((await c.a.data.memories.list(c.id)).map((f) => [f.content, f.source_position, f.is_pinned, f.source]))
      .toEqual([["The ring is cursed.", 6, true, "user"]]);
    expect(await c.a.data.memories.forgotten!(c.id)).toEqual([]);
  });

  test("a fact set aside is in no list a pass reads, and is gone for a change", async () => {
    const c = await scene(3);
    const kept = await c.a.data.memories.create(c.id, { content: "Kept." });
    const aside = await c.a.data.memories.create(c.id, { content: "Set aside." });
    await c.a.data.memories.remove(aside.id);
    c.store.model.queue("complete", pass([]));
    await settled(c.a.data.memories.extract(c.id));

    expect(c.asked(0)).toContain("FACTS ALREADY RECORDED:\nF1 (player): Kept.\n\n");
    expect((await c.a.data.memories.list(c.id)).map((f) => f.id)).toEqual([kept.id]);
    await expect(c.a.data.memories.update(aside.id, { is_pinned: true })).rejects.toMatchObject({ kind: "not_found" });
  });

  test("a fact forgotten again keeps the moment it was first", async () => {
    const c = await scene(0);
    const fact = await c.a.data.memories.create(c.id, { content: "Once." });
    await c.a.data.memories.remove(fact.id);
    const first = (await c.a.data.memories.forgotten!(c.id))[0].forgotten_at;
    await vi.advanceTimersByTimeAsync(MINUTE);

    await c.a.data.memories.remove(fact.id);

    expect((await c.a.data.memories.forgotten!(c.id))[0].forgotten_at).toBe(first);
  });

  test("a fact found out of date again keeps the turn it was first, and one forgotten is not found out of date too", async () => {
    const { memories } = await windowOn(new FakeStore());
    const fact = { ...memories.newFact("Alice is alive.", 2) };
    expect(memories.outdate(memories.outdate([fact], fact.id, 8), fact.id, 16)[0].outdated_at).toBe(8);
    const forgotten = { ...fact, forgotten_at: "2026-11-30T10:00:00+00:00" };
    expect(memories.outdate([forgotten], fact.id, 8)[0].outdated_at).toBeUndefined();
  });

  test("a fact put back to words a pass wrote again since is one fact, the person's, with the other's pin", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", pass(["Met in a crypt."]));
    await settled(c.a.data.memories.extract(c.id));
    await c.talk(1);
    c.store.model.queue("complete", answer({ updated_facts: [{ replaces: "F1", content: "Trusts the player." }], summary: "Two." }));
    const [fact] = (await settled(c.a.data.memories.extract(c.id))).facts_corrected!;
    await c.talk(1);
    c.store.model.queue("complete", pass(["Met in a crypt."], "Three."));
    const [again] = (await settled(c.a.data.memories.extract(c.id))).facts_added;
    await c.a.data.memories.update(again.id, { is_pinned: true });

    // As the panel puts a fact back to what it said before the correction.
    const put = await c.a.data.memories.update(fact.id, { content: fact.previous_content! });

    expect([put.id, put.previous_content, put.corrected_at]).toEqual([fact.id, null, null]);
    expect((await c.a.data.memories.list(c.id)).map((f) => [f.content, f.source_position, f.is_pinned, f.source]))
      .toEqual([["Met in a crypt.", 6, true, "user"]]);
  });

  test("a branch carries what was set aside, and gives back what its message comes before", async () => {
    const c = await scene(3);
    const theirs = await c.a.data.memories.create(c.id, { content: "Forgotten." });
    await c.a.data.memories.remove(theirs.id);
    c.store.model.queue("complete", pass(["Ana is single."]));
    await settled(c.a.data.memories.extract(c.id));
    await c.talk(2);
    c.store.model.queue("complete", answer({ obsolete_facts: ["F1"], summary: "Wed." }));
    await settled(c.a.data.memories.extract(c.id));

    const branch = await settled(c.a.data.messages.branch((await c.messages()).find((m) => m.position === 7)!.id));

    expect((await c.a.data.memories.list(branch.id)).map((f) => f.content)).toEqual(["Ana is single."]);
    expect((await c.a.data.memories.forgotten!(branch.id)).map((f) => f.content)).toEqual(["Forgotten."]);
  });
});

describe("Condense by passes", () => {
  test("the facts of the two newest passes are not given, however many", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", pass(Array.from({ length: 9 }, (_, i) => `Fact ${i}.`)));
    await settled(c.a.data.memories.extract(c.id));
    await c.talk(1);
    c.store.model.queue("complete", pass(Array.from({ length: 9 }, (_, i) => `Later ${i}.`), "Two."));
    await settled(c.a.data.memories.extract(c.id));

    expect(await refusal(c.a.data.memories.consolidate(c.id))).toMatchObject({
      kind: "too_few_facts", message: "Too few facts to consolidate: only the model's unpinned facts of older passes are merged.",
    });
    expect(c.store.model.completions).toHaveLength(2);
  });

  test("Condense is given the older passes by group, and leaves a fact a pass corrected as it is", async () => {
    const c = await scene(3);
    await threePasses(c, Array.from({ length: 9 }, (_, i) => `Fact ${i}.`));
    await c.talk(1);
    c.store.model.queue("complete", answer({ updated_facts: [{ replaces: "F1", content: "Fact zero." }], summary: "Four." }));
    await settled(c.a.data.memories.extract(c.id));
    c.store.model.queue("complete", merged(["Facts 1 to 8."]));

    const got = await settled(c.a.data.memories.consolidate(c.id));

    const asked = c.asked(c.store.model.completions.length - 1);
    expect(asked).toContain("GROUP 1 (turns 0\u20136):\nF1 t6: Fact 1.");
    expect(asked).not.toContain("Fact zero.");
    expect(got.memories.map((f) => f.content)).toEqual(["Fact zero.", "Facts 1 to 8."]);
  });

  test("a fact set aside is in no list a turn or a pass reads: Condense neither sends nor merges it, nor counts it", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", pass(Array.from({ length: 11 }, (_, i) => `Fact ${i}.`)));
    await settled(c.a.data.memories.extract(c.id));
    await c.talk(1);
    c.store.model.queue("complete", answer({ obsolete_facts: ["F2"], summary: "Two." }));
    await settled(c.a.data.memories.extract(c.id));
    for (const summary of ["Three.", "Four."]) {
      await c.talk(1);
      c.store.model.queue("complete", pass([], summary));
      await settled(c.a.data.memories.extract(c.id));
    }
    const forgotten = (await c.a.data.memories.list(c.id))[0];
    expect(forgotten.content).toBe("Fact 0.");
    await c.a.data.memories.remove(forgotten.id);
    c.store.model.queue("complete", merged(["Facts 2 to 10."]));

    const got = await settled(c.a.data.memories.consolidate(c.id));

    const asked = c.asked(c.store.model.completions.length - 1);
    expect(asked).toContain("F1 t6: Fact 2.");
    expect(asked).not.toContain("Fact 0.");
    expect(asked).not.toContain("Fact 1.");
    expect([got.before, got.after]).toEqual([9, 1]);
    expect(got.memories.map((f) => f.content)).toEqual(["Facts 2 to 10."]);
    expect((await c.a.data.memories.forgotten!(c.id)).map((f) => f.id)).toEqual([forgotten.id]);
    expect((await c.memory()).facts.find((f) => f.content === "Fact 1.")).toMatchObject({ outdated_at: 8 });
  });

  test("a fact its group's merge repeats word for word stays as it is, its turn too", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", answer({
      facts: [{ content: "Said at three.", turn: 3 }, ...Array.from({ length: 8 }, (_, i) => ({ content: `Fact ${i}.`, turn: 6 }))],
      summary: "One.",
    }));
    const [early] = (await settled(c.a.data.memories.extract(c.id))).facts_added;
    for (const summary of ["Two.", "Three."]) {
      await c.talk(1);
      c.store.model.queue("complete", pass([], summary));
      await settled(c.a.data.memories.extract(c.id));
    }
    c.store.model.queue("complete", merged(["Said at three.", "Facts 0 to 7."]));

    const got = await settled(c.a.data.memories.consolidate(c.id));

    expect(got.memories.map((f) => [f.content, f.source_position])).toEqual([["Said at three.", 3], ["Facts 0 to 7.", 6]]);
    expect(got.memories[0]).toMatchObject({ id: early.id, created_at: early.created_at });
    // A cut before the group's newest turn keeps what was said at three.
    const at = (await c.messages()).find((m) => m.position === 5)!;
    await settled(c.a.data.messages.removeFrom(at.id));
    expect((await c.a.data.memories.list(c.id)).map((f) => f.id)).toEqual([early.id]);
  });

  test("a fact a newer group makes false is set aside, not merged, and a cut before gives it back", async () => {
    const c = await scene(3);
    c.store.model.queue("complete", pass(["Ana is single.", "A2.", "A3."]));
    await settled(c.a.data.memories.extract(c.id));
    await c.talk(1);
    c.store.model.queue("complete", pass(["Ana is married.", "B2.", "B3.", "B4.", "B5."], "Two."));
    await settled(c.a.data.memories.extract(c.id));
    for (const summary of ["Three.", "Four."]) {
      await c.talk(1);
      c.store.model.queue("complete", pass([], summary));
      await settled(c.a.data.memories.extract(c.id));
    }
    c.store.model.queue("complete", answer({
      groups: [{ group: 1, facts: ["As."] }, { group: 2, facts: ["Ana is married.", "Bs."] }], outdated: [{ fact: "F1", by: "F4" }],
    }));

    const got = await settled(c.a.data.memories.consolidate(c.id));

    expect(got.memories.map((f) => [f.content, f.source_position])).toEqual([["As.", 6], ["Ana is married.", 8], ["Bs.", 8]]);
    expect((await c.memory()).facts.find((f) => f.content === "Ana is single.")).toMatchObject({ outdated_at: 8 });

    const at = (await c.messages()).find((m) => m.position === 7)!;
    await settled(c.a.data.messages.removeFrom(at.id));

    expect((await c.a.data.memories.list(c.id)).map((f) => f.content).sort()).toEqual(["Ana is single.", "As."]);
  });
});
