import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { estimateTokens } from "@/engine/tokens";
import type { AssistState } from "../types";
import type { Catalog, CatalogEntry } from "./host";
import { FakeHost, FakeStore } from "./fake/store";
import { openWindow } from "./fake/window";
import { DEFAULT_MODEL, HOST_WINDOW } from "./model";
import type { StoredMessage } from "./story";

// What bounds every call to a model, wherever it is made: a model the host's list holds, a window that the list can
// only lower, and a ceiling, as the host weighs a call by the most it may write and takes what that costs.

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 28, 10) });
});
afterEach(() => vi.useRealTimers());

async function until(done: () => boolean | Promise<boolean>, most = 10 * MINUTE): Promise<void> {
  for (let ms = 0; ms < most; ms += 100) {
    if (await done()) return;
    await vi.advanceTimersByTimeAsync(100);
  }
  throw new Error("It never came.");
}

async function settled<T>(work: Promise<T>): Promise<T> {
  let out: { value: T } | { error: unknown } | null = null;
  work.then((value) => (out = { value }), (error: unknown) => (out = { error }));
  await until(() => out !== null);
  const got = out as unknown as { value: T } | { error: unknown };
  if ("error" in got) throw got.error;
  return got.value;
}

const writer = (modelName: string, can: CatalogEntry["capabilities"] = {}, price: [number, number] = [57.47, 180.08]): CatalogEntry => ({
  modelName, serviceTypes: ["text"], pricing: { unit: "per_million_tokens", inputCU: price[0], outputCU: price[1] },
  capabilities: { contextLength: 1_048_576, maxOutputTokens: 131_072, thinking: { supported: true, canDisable: true }, ...can },
});
const listing = (...models: CatalogEntry[]): Catalog => ({ models, quota: { remainingCU: 250 } });

/** A conversation of `lines` messages under a way, its memory far behind, on a host with this list, which the page has
 *  read. */
async function scene(lines: number, { list = listing(writer(DEFAULT_MODEL)), way = "balanced", text = "The tide comes in. ".repeat(50), room }: {
  list?: Catalog; way?: string; text?: string; room?: number | null;
} = {}) {
  const store = new FakeStore();
  store.model.setCatalog(list);
  const { host, data } = await openWindow(store);
  const [story, memories, kv, catalog, prompt] = await Promise.all([
    import("./story"), import("./memories"), import("./kv"), import("./catalog"), import("./prompt"),
  ]);
  const card = await settled(data.characters.create({ name: "Ana", description: "A baker.", greeting: "" } as never));
  if (room !== undefined) await settled(data.ways.update(way, { reply_room: room } as never));
  // The one pass is the one asked for: none starts by itself after a reply.
  await settled(data.settings.update({ auto_memory: false } as never));
  const id = kv.id32();
  await settled(memories.seed(id, memories.empty(), new Map()));
  const at = "2026-12-28T10:00:00";
  await settled(story.create(id, {
    character_id: card.id, persona_id: null, title: "", author_note: "", model: null, client_id: null, forked_from: null,
    wallpaper: null, wallpaper_opacity: 0.25, created_at: at, updated_at: at, backdrop: "auto", backdrop_strength: null, play_style: way, play_overrides: null,
  }, Array.from({ length: lines }, (_, n) => ({
    id: kv.id32(), role: n % 2 ? "assistant" : "user", variants: [`${n} ${text}`], active_index: 0, position: n, meta: {}, created_at: at,
  }) as StoredMessage)));
  await settled(catalog.priceOf("any"));
  return { store, host, data, id, prompt };
}
type Scene = Awaited<ReturnType<typeof scene>>;

const knows = (s: Scene, name = DEFAULT_MODEL) => settled(new FakeHost(s.store).storage.set({ key: `hm/${name}`, value: { reasons: 1 } }));

const FACTS = { pieces: [JSON.stringify({ facts: [{ content: "The tide comes in." }], summary: "So far." })] };
const CARD = { pieces: [JSON.stringify({ name: "Mira", description: "A thief.", greeting: "Yes?" })] };

/** Each of the four places that ask a model, asked once and over. */
const ASKS: [string, (s: Scene) => Promise<void>][] = [
  ["a reply", async (s) => {
    await settled(s.data.turns.start({ conversation_id: s.id, mode: "send", content: "And then?" }));
    await until(async () => !(await s.data.turns.state(s.id)).running);
  }],
  ["the pen", async (s) => void (await settled(s.data.turns.impersonate(s.id)))],
  ["a pass", async (s) => {
    s.store.model.queue("complete", FACTS);
    await settled(s.data.memories.extract(s.id));
  }],
  ["a card", async (s) => {
    s.store.model.queue("stream", CARD);
    const { id } = await settled(s.data.characters.assist.start({ prompt: "A thief of the docks.", kind: "character", existing: {}, client_id: `c-${Math.random()}` } as never));
    let state: AssistState | null = null;
    await until(async () => !(state = await s.data.characters.assist.state(id)).running);
    expect(state!.error).toBeNull();
  }],
];

/** What the last call of one of these places carried: its model, its ceiling, and its prompt in the engine's tokens. */
function sent({ store: { model } }: Scene, name: string): { model: string | undefined; ceiling: number | null; read: number } {
  if (name === "a reply") {
    const run = model.runs.at(-1)!;
    return { model: run.model ?? undefined, ceiling: run.maxTokens, read: estimateTokens(run.system) + estimateTokens(run.content) };
  }
  const { request } = (name === "a pass" ? model.completions : model.streams.filter((call) => (call.mark === null) === (name === "the pen"))).at(-1)!;
  return {
    model: request.modelPreferences?.hints[0].name, ceiling: request.maxTokens ?? null,
    read: request.messages.reduce((sum, m) => sum + estimateTokens(m.content), estimateTokens(request.systemPrompt ?? "")),
  };
}

describe("what a model is counted to read", () => {
  test("a way that rereads all sends no more of a 3,000-message story to a model that reads a million", async () => {
    const s = await scene(3_000, { way: "maximum" });
    for (const [name, ask] of ASKS) {
      await ask(s);
      const { ceiling, read } = sent(s, name);
      // What the host weighs the call by, at the price of the list: far under the five Energy a reply may take.
      expect(read + ceiling!, name).toBeLessThanOrEqual(HOST_WINDOW);
      expect((read * 57.47 + ceiling! * 180.08) / 1e6, name).toBeLessThan(1.5);
    }
    const { current, ways } = await settled(s.data.conversations.outlook(s.id));
    for (const entry of [current, ...ways]) expect([entry.context_size, entry.used_tokens < HOST_WINDOW]).toEqual([HOST_WINDOW, true]);
    // It is that window which stops it, and not the story.
    expect(current.messages_included).toBeLessThan(100);
  });

  test.each([["one that does not reason", false], ["one that reasons", true]])("a smaller window in the list is the one counted, wherever a model is asked: %s", async (_, thinks) => {
    const small = 6_144;
    const s = await scene(400, { way: "maximum", list: listing(writer(DEFAULT_MODEL, { contextLength: small })), text: "The tide comes in. ".repeat(10) });
    if (thinks) await knows(s);
    for (const [name, ask] of ASKS) {
      await ask(s);
      const { ceiling, read } = sent(s, name);
      expect(read + ceiling!, name).toBeLessThanOrEqual(small);
    }
    const { current } = await settled(s.data.conversations.outlook(s.id));
    expect(current.context_size).toBe(small);
    expect(current.used_tokens).toBeLessThan(small);
    // A brief that this window does not hold is refused before its model, as one too long for ours is.
    const brief = "A thief of the docks. ".repeat(800);
    await expect(settled(s.data.characters.assist.start({ prompt: brief, kind: "character", existing: {}, client_id: "long" } as never)))
      .rejects.toMatchObject({ kind: "brief_too_long", params: { context: small } });
  });

  test("a card is given what a small window leaves beside its brief", async () => {
    const small = 4_608;
    const s = await scene(2, { list: listing(writer(DEFAULT_MODEL, { contextLength: small })) });
    await ASKS[3][1](s);
    const { ceiling, read } = sent(s, "a card");
    expect(ceiling).toBeLessThan(4_096);
    expect(read + ceiling!).toBeLessThanOrEqual(small);
    expect(read + ceiling!).toBeGreaterThan(small - 200);
  });

  test("a reply cut from its beginning is told at the window it was counted on", async () => {
    const small = 6_144;
    const s = await scene(40, { way: "maximum", list: listing(writer(DEFAULT_MODEL, { contextLength: small })) });
    s.store.model.queue("run", { pieces: ["Bread."], usage: { prompt: 2_048, completion: 5 } });
    await ASKS[0][1](s);
    expect((await settled(s.data.conversations.get(s.id))).messages!.at(-1)!.meta.truncated).toMatchObject({ read: 2_048, window: small });
  });
});

describe("the ceiling of a call", () => {
  test.each<[string, boolean, number | null | undefined]>([
    ["whose way sets a room", false, undefined], ["whose way sets no room", false, null],
    ["of a model that reasons", true, undefined], ["of a model that reasons whose way sets no room", true, null],
  ])("every call to a model carries a ceiling, one that reasons and one whose way sets no room among them: %s", async (_, thinks, room) => {
    const s = await scene(6, { room, text: "Hm." });
    if (thinks) await knows(s);
    for (const [name, ask] of ASKS) {
      await ask(s);
      const { ceiling } = sent(s, name);
      expect(ceiling, name).toBeGreaterThan(0);
      expect(ceiling, name).toBeLessThanOrEqual(HOST_WINDOW / 2);
    }
  });

  test("none is past what the list says its model writes at most", async () => {
    for (const thinks of [false, true]) {
      const s = await scene(6, { list: listing(writer(DEFAULT_MODEL, { maxOutputTokens: 900 })), text: "Hm." });
      if (thinks) await knows(s);
      for (const [name, ask] of ASKS) {
        await ask(s);
        expect(sent(s, name).ceiling, name).toBeLessThanOrEqual(900);
      }
    }
  });
});

describe("the model of a call", () => {
  test("the model asked is one the list holds, for a reply, the pen, a pass and a card", async () => {
    const s = await scene(6, { list: listing(writer("maker/dearer", {}, [500, 500]), writer("maker/next", {}, [60, 200])), text: "Hm." });
    for (const [name, ask] of ASKS) {
      await ask(s);
      expect(sent(s, name).model, name).toBe("maker/next");
    }
    // What a reply teaches is read back for the next: of the model asked for, and served.
    expect((await settled(s.data.conversations.get(s.id))).messages!.at(-1)!.meta.usage).toMatchObject({ model_id: "maker/next", model: "maker/next" });
  });

  test("with none in the list that may be asked for, each is refused before anything leaves, and nothing of it is kept but why", async () => {
    const s = await scene(6, { list: listing(writer("maker/draws", { thinking: { supported: false } })), text: "Hm." });
    const before = s.store.peek(`c/${s.id}`);
    for (const [name, ask] of ASKS) await expect(ask(s), name).rejects.toMatchObject({ kind: "model_none_listed" });
    const { runs, streams, completions } = s.store.model;
    expect([runs, streams, completions].flat()).toEqual([]);
    expect(s.store.peek(`c/${s.id}`)).toEqual(before);
    expect(s.store.peek(`t/${s.id}`)).toBeUndefined();
    // The line still says something: of ours, at the price kept for it.
    expect((await settled(s.data.conversations.outlook(s.id, { only: "current" }))).current.energy!.reply.likely).toBeGreaterThan(0);
    // An update that leaves by itself is kept from leaving too, and is no failure of those that stop the memory.
    await settled(s.data.settings.update({ auto_memory: true } as never));
    const pass = await import("./pass");
    const { append } = await import("./story");
    for (let n = 6; n < 24; n++) await settled(append(s.id, { id: n.toString(16).padStart(32, "0"), role: n % 2 ? "assistant" : "user", variants: ["Hm."], active_index: 0, meta: {}, created_at: "2026-12-28T10:00:00" }, `m${n}`));
    pass.scheduleIfDue(s.id);
    const memory = () => s.store.peek(`f/${s.id}`) as { misses?: number; running: unknown; failed: { pass?: { kind: string; operation: string } } | null };
    await until(() => memory().failed?.pass?.operation === "pass");
    expect(memory()).toMatchObject({ running: null, failed: { pass: { kind: "model_none_listed" } } });
    expect(memory().misses).toBeUndefined();
    expect(completions).toEqual([]);
  });

  test("what is known of the model asked for is what bounds its calls, never what is known of ours", async () => {
    const s = await scene(6, { list: listing(writer("maker/next")), text: "Hm." });
    await knows(s);
    const ceilings = async () => {
      const got: (number | null)[] = [];
      for (const [name, ask] of ASKS.slice(0, 3)) {
        await ask(s);
        got.push(sent(s, name).ceiling);
      }
      return got;
    };
    expect(await ceilings()).toEqual([1024, 500, 2048]);
    await knows(s, "maker/next");
    expect(await ceilings()).toEqual([1024 + 3072, 1024 + 3072, 8192]);
  });

  test("a turn taken over is read back under the model it was asked of", async () => {
    const s = await scene(6, { list: listing(writer(DEFAULT_MODEL)), text: "Hm." });
    await knows(s);
    s.store.model.queue("run", { pieces: ["Fresh ", "bread."], firstAfter: 20 * SECOND, usage: { prompt: 500, completion: 5 } });
    await settled(s.data.turns.start({ conversation_id: s.id, mode: "send", content: "And then?" }));
    await until(() => s.store.model.runs.length === 1);
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    s.host.halt();
    // The list has moved on meanwhile, for the page that takes the turn over.
    s.store.model.setCatalog(listing(writer("maker/next", { maxOutputTokens: 2_048 })));
    const { data } = await openWindow(s.store);
    await settled((await import("./catalog")).priceOf("any"));
    await until(async () => !(await data.turns.state(s.id)).running && (await data.conversations.get(s.id)).messages!.at(-1)!.role === "assistant");
    expect(s.store.model.runs).toHaveLength(1);
    expect((await settled(data.conversations.get(s.id))).messages!.at(-1)).toMatchObject({
      // Its prompt as the page that sent it built it: with room for the thinking of the model it was asked of.
      content: "Fresh bread.", meta: { usage: { model_id: DEFAULT_MODEL, model: DEFAULT_MODEL }, context: { reply_room: 1024 + 3072 } },
    });
  });
});
