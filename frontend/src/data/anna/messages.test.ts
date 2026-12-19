import { describe, expect, test } from "vitest";
import { FakeStore, type Call } from "./fake/store";
import type { StoredMemory } from "./memories";
import { openWindow } from "./fake/window";
import type { Fields, StoredMessage } from "./story";

/** A window, with its own `story` and the calls it made. Opened one after the other. */
async function windowOn(store: FakeStore) {
  const { host, data } = await openWindow(store);
  const story = await import("./story");
  const kv = await import("./kv");
  const calls: { call: Call; key: string }[] = [];
  host.beforeCall = (call, key) => void calls.push({ call, key });
  return { host, data, story, kv, calls };
}

type Win = Awaited<ReturnType<typeof windowOn>>;

const writes = (w: Win) => w.calls.filter((c) => c.call === "set" || c.call === "delete");

const ID = "a".repeat(32);

const fields: Fields = {
  character_id: "c".repeat(32), persona_id: null, title: "", author_note: "", model: null, client_id: null,
  forked_from: null, wallpaper: null, wallpaper_opacity: 0.25, created_at: "2026-11-12T10:00:00",
  updated_at: "2026-11-12T10:00:00",
};

const message = (n: number, variants: string[], active_index = 0): StoredMessage => ({
  id: String(n).repeat(32), role: n % 2 ? "user" : "assistant", variants, active_index, position: n, meta: {},
  created_at: "2026-11-12T10:00:00",
});

/** A story of these messages, created by one window; then a new window that has read it, as the
 *  interface reads a conversation before it acts on one of its messages. */
async function storyOf(messages: StoredMessage[]) {
  const store = new FakeStore();
  await (await windowOn(store)).story.create(ID, fields, messages);
  const w = await windowOn(store);
  await w.story.read(ID);
  w.calls.length = 0;
  return { store, w };
}

const shown = async (w: Win) => (await w.story.read(ID))!.messages.map((m) => [m.position, m.content, m.active_index]);

const idOf = (n: number) => String(n).repeat(32);

describe("messages, as the server treats them", () => {
  test("the shown text is the chosen variant, and an index out of range shows the last", async () => {
    const { w } = await storyOf([message(0, ["a", "b", "c"], 1), message(1, ["x", "y"], 5)]);
    expect(await shown(w)).toEqual([[0, "b", 1], [1, "y", 1]]);
  });

  test("an edit changes the shown variant, a choice shows another, and both together change and show that one", async () => {
    const { w } = await storyOf([message(0, ["a", "b", "c"])]);
    expect(await w.data.messages.update(idOf(0), { content: "A" })).toMatchObject({ content: "A", variants: ["A", "b", "c"], active_index: 0 });
    expect(await w.data.messages.update(idOf(0), { active_index: 2 })).toMatchObject({ content: "c", active_index: 2 });
    expect(await w.data.messages.update(idOf(0), { content: "B", active_index: 1 }))
      .toMatchObject({ content: "B", variants: ["A", "B", "c"], active_index: 1, conversation_id: ID, position: 0 });
    expect(await shown(w)).toEqual([[0, "B", 1]]);
  });

  test("the mark of a repeat stays with its version, and goes when it is rewritten by hand", async () => {
    const mark = (sent: string) => ({ model_id: "m", sent });
    const { w } = await storyOf([{ ...message(0, ["a b", "c"], 1), meta: { repeated: { "0": mark("a"), "1": mark("c") } } }]);
    const edited = await w.data.messages.update(idOf(0), { content: "c, then.", active_index: 1 });
    expect(edited.meta).toEqual({ repeated: { "0": mark("a") } });
    // Chosen again, not rewritten: the version keeps its own.
    expect((await w.data.messages.update(idOf(0), { active_index: 0 })).meta).toEqual({ repeated: { "0": mark("a") } });
    expect((await w.data.messages.update(idOf(0), { content: "a b, then.", active_index: 0 })).meta).toEqual({});
  });

  test("rewriting a cut version by hand clears its mark and why, and a swipe does not", async () => {
    const meta = {
      ceiling: { "0": 1024, "1": 1024 }, cut: { "0": { mode: "auto" }, "1": { mode: "auto" } }, interrupted: [1],
      truncated: { read: 900, window: 4096, version: 1 },
    };
    const { w } = await storyOf([{ ...message(0, ["a", "b"], 1), meta }]);
    expect((await w.data.messages.update(idOf(0), { active_index: 0 })).meta).toEqual(meta);
    // Cut short by a stop or a failure, it stays so: the rewrite may only have put a typo right.
    expect((await w.data.messages.update(idOf(0), { content: "B", active_index: 1 })).meta)
      .toEqual({ ceiling: { "0": 1024 }, cut: { "0": { mode: "auto" } }, interrupted: [1] });
  });

  test("a variant index out of range is refused as variant_out_of_range, and nothing is written", async () => {
    const { w } = await storyOf([message(0, ["a", "b"])]);
    await expect(w.data.messages.update(idOf(0), { active_index: 2 }))
      .rejects.toMatchObject({ name: "DataError", kind: "variant_out_of_range", status: 400 });
    await expect(w.data.messages.update(idOf(0), { content: "z", active_index: 5 }))
      .rejects.toMatchObject({ name: "DataError", kind: "variant_out_of_range", status: 400 });
    expect(writes(w)).toEqual([]);
    expect(await shown(w)).toEqual([[0, "a", 0]]);
  });

  test("a negative variant index is refused as the server's schema refuses it, and nothing is written", async () => {
    const { w } = await storyOf([message(0, ["a", "b"])]);
    await expect(w.data.messages.update(idOf(0), { active_index: -1 }))
      .rejects.toMatchObject({ name: "DataError", status: 422 });
    expect(writes(w)).toEqual([]);
  });

  test("removing a message removes it and everything after it", async () => {
    const { w } = await storyOf([0, 1, 2, 3].map((n) => message(n, [`m${n}`])));
    await w.data.messages.removeFrom(idOf(1));
    expect(await shown(w)).toEqual([[0, "m0", 0]]);
    await expect(w.data.messages.removeFrom(idOf(2)))
      .rejects.toMatchObject({ name: "DataError", kind: "not_found", resource: "message" });
  });

  test("a new message takes the position after the last, and messages come in order", async () => {
    const { w } = await storyOf([0, 1, 2].map((n) => message(n, [`m${n}`])));
    await w.data.messages.removeFrom(idOf(2));
    const { position, ...next } = message(7, ["new"]);
    void position;
    expect(await w.story.append(ID, next, next.id)).toMatchObject({ position: 2, content: "new" });
    expect(await shown(w)).toEqual([[0, "m0", 0], [1, "m1", 0], [2, "new", 0]]);
  });

  test("a memory pass that lands between the two writes of a cut is taken back at the next opening", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const card = await a.data.characters.create({
      kind: "character", name: "Vane", tagline: "", description: "", personality: "", scenario: "", greeting: "",
      alternate_greetings: [], example_dialogues: "", system_prompt: "", post_history_instructions: "", creator_notes: "",
      tags: [], creator: "", character_version: "", nickname: "", character_note: "", character_note_depth: 4,
      character_note_role: "system", creator_notes_multilingual: {}, card_rules: 2,
    });
    const { id } = await a.data.conversations.create({ character_id: card.id, persona_id: null, model_id: null });
    for (const n of [0, 1, 2, 3]) {
      const { position, ...next } = message(n, [`m${n}`]);
      void position;
      await a.story.append(id, next, next.id);
    }
    const raw = (key: string) => {
      const got = store.apply("get", { key }) as { exists: boolean; value: unknown };
      return got.exists ? got.value : null;
    };
    // A pass of the memory as the turns will make one, written straight into the server: it reads to
    // the newest message, with one line and its text, and a fact of that turn.
    const pass = (at: number) => {
      const memory = raw(`f/${id}`) as StoredMemory;
      const k = "e".repeat(12);
      store.apply("set", { key: `fs/${id}/${String(at).padStart(8, "0")}-${k}`, value: { text: "Read to the end." } });
      const fact = {
        id: "d".repeat(32), content: "Seen at the end.", source_position: at, is_pinned: false, source: "auto",
        created_at: "2026-11-12T10:00:00", previous_content: null, corrected_at: null,
      };
      store.apply("set", {
        key: `f/${id}`,
        value: { ...memory, summary: "Read to the end.", position: at, rows: [...memory.rows, { p: at, t: 0, k }], facts: [...memory.facts, fact] },
      });
    };
    pass(3);

    const w = await windowOn(store);
    await w.data.conversations.get(id);
    await w.kv.idle();
    // The memory is taken back first, then the story is cut: the pass of another window lands in
    // between, and reads to the end of the story as it was.
    let rewound = false;
    w.host.beforeCall = (call, key) => {
      if (call === "set" && key === `f/${id}`) rewound = true;
      if (call === "set" && key === `c/${id}` && rewound) {
        w.host.beforeCall = null;
        pass(3);
      }
    };
    await w.data.messages.removeFrom(idOf(1));
    expect((raw(`f/${id}`) as StoredMemory).position).toBe(3);

    const next = await windowOn(store);
    await next.data.conversations.get(id);
    await next.kv.idle();
    const last = (raw(`c/${id}`) as { last_position: number }).last_position;
    expect(last).toBe(0);
    const memory = raw(`f/${id}`) as StoredMemory;
    expect(memory.position).toBeLessThanOrEqual(Math.max(last, 0));
    expect(memory.rows.filter((row) => row.p > last)).toEqual([]);
    expect(memory.facts.filter((fact) => fact.source_position > last)).toEqual([]);
  });

  test("a branch from a message never read in this page is not found", async () => {
    const { w } = await storyOf([message(0, ["a"])]);
    await expect(w.data.messages.branch("f".repeat(32))).rejects.toMatchObject({ name: "DataError", kind: "not_found", resource: "message" });
  });
});

describe("after a reload", () => {
  test("changing the active variant shows the new text after a reload", async () => {
    const { store, w } = await storyOf([message(0, ["first", "second"])]);
    await w.data.messages.update(idOf(0), { active_index: 1 });
    const reloaded = await windowOn(store);
    expect(await shown(reloaded)).toEqual([[0, "second", 1]]);
  });

  test("a message edited right after a reload finds its conversation", async () => {
    const { store } = await storyOf([message(0, ["a"]), message(1, ["b"])]);
    const reloaded = await windowOn(store);
    await reloaded.story.read(ID);
    expect(await reloaded.data.messages.update(idOf(1), { content: "B" })).toMatchObject({ content: "B", conversation_id: ID });
  });
});

describe("what the engine is handed", () => {
  test("a chosen variant that is not a whole number is refused, and nothing is written", async () => {
    const { w } = await storyOf([message(0, ["a", "b"])]);
    for (const index of [0.5, NaN, Infinity]) {
      await expect(w.data.messages.update(idOf(0), { active_index: index }), String(index))
        .rejects.toMatchObject({ name: "DataError", status: 422 });
    }
    expect(writes(w)).toEqual([]);
    await w.data.messages.update(idOf(0), { active_index: 1 });
    const back = await w.data.messages.update(idOf(0), { active_index: -0 });
    expect(Object.is(back.active_index, 0)).toBe(true);
    const [read] = (await w.story.read(ID))!.messages;
    expect(Object.is(read.active_index, 0)).toBe(true);
    expect(read.content).toBe("a");
  });
});

