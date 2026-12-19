import { describe, expect, test } from "vitest";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import { openWindow } from "./fake/window";
import { sizeOf } from "./kv";
import { empty, MEMORY_MAX, memoryDue, needed, rewound, type Row, type StoredFact, type StoredMemory } from "./memories";
import { stored as storedMessage, type Fields, type StoredMessage } from "./story";

// The tests of backend/tests/test_memory_rewind.py and test_memory.py::test_memory_crud whose
// starting state can be written in the storage without a model, under the same names. A pass of the
// server's is written here by hand, as `remember` and a pass's facts leave the memory: `pass`.
//
// Eight of them are ported up to the next pass only. Their originals end by running one (`extract`)
// and reading what it was sent, the summary and the turns: that needs a model. They get those
// last lines once replies are written here, under the names already here:
//   removing a message removes the story from it on
//   a long story cut back gets its summary back and not a rebuilt one
//   a summary typed over an older one leaves the turns read since to the next pass
//   a summary kept by hand with the automatic passes off goes with a branch
//   a reply the memory read written again takes the memory back before it
//   a long story cut before its only pass keeps its summary
//   a branch from before any pass it has starts with no summary
//   a long story cut before all its passes keeps the oldest summary
//
// Two ported tests leave cases for later, because regenerating and continuing are turns: in "a
// reply the memory read written again takes the memory back before it", the regenerated and the
// continued cases (the swiped one is here); in "the memory stays when no reply it read shows other
// words", "regenerated with nothing to show" and "a later reply regenerated" (the other four are here).
//
// Left out whole, to port once replies are written here:
// - Each needs a pass, or a pass still in flight, which only a model gives:
//     test_a_pass_that_read_only_the_first_message_has_read_nothing_as_far_as_a_position_says
//     test_the_next_pass_reads_the_turns_that_came_after_a_removal
//     test_a_pass_that_was_reading_when_the_story_was_cut_leaves_nothing_of_it
//     test_a_pass_that_was_reading_is_kept_when_only_later_turns_were_added
//     test_a_pass_that_breaks_at_any_step_leaves_nothing_of_it
//     test_a_pass_is_refused_when_a_person_changed_a_fact_it_was_sent
//     test_remember_reads_no_further_than_a_reply_still_being_written
//     test_a_pass_is_refused_when_a_turn_it_read_changed_while_the_model_answered
//     test_a_typo_put_right_while_the_model_answers_refuses_the_pass_only_in_a_turn_it_was_sent
//     test_a_fact_the_story_moved_back_while_the_model_merges_stops_the_merge
//     test_a_swipe_of_an_older_reply_while_a_pass_reads_later_turns_leaves_the_pass_to_write
//     test_a_summary_typed_while_the_model_answers_is_kept_with_the_rest_of_the_pass
//     test_a_summary_typed_back_to_the_words_the_pass_read_leaves_the_pass_to_write
//     test_a_summary_typed_during_the_first_pass_reads_as_typed_too
//     test_a_summary_typed_while_a_pass_reads_comes_back_past_the_next_pass
// - Each needs the vectors of facts, which this edition does not keep:
//     test_a_restored_fact_never_has_the_vector_of_another_text
//     test_a_fact_restated_as_it_is_keeps_its_vector_and_the_correction_a_cut_undoes
// - test_memory_walk.py, the walk through the memory of a conversation: every step ends with a pass.

type Hook = (call: Call, key: string) => void | Promise<void>;

/** A window, with its own modules and the calls it made. Opened one after the other. */
async function windowOn(store: FakeStore) {
  const { host, data } = await openWindow(store);
  const memories = await import("./memories");
  const story = await import("./story");
  const kv = await import("./kv");
  const turnRoot = await import("./turnRoot");
  const calls: { call: Call; key: string }[] = [];
  const w = { host, data, memories, story, kv, turnRoot, calls, hook: null as Hook | null };
  host.beforeCall = async (call, key) => {
    calls.push({ call, key });
    await w.hook?.(call, key);
  };
  return w;
}

type Win = Awaited<ReturnType<typeof windowOn>>;

const writes = (w: Win) => w.calls.filter((c) => c.call === "set" || c.call === "delete");

/** The window dies as it sends its next write of `key`, which never arrives. Settled once it has. */
function haltedAt(w: Win, key: string): Promise<void> {
  return new Promise((resolve) => {
    w.hook = (call, at) => {
      if (call !== "set" || at !== key) return;
      w.host.halt();
      resolve();
    };
  });
}

/** The server as a test sees it, with no window in between. */
function server(store: FakeStore) {
  const { storage } = new FakeHost(store);
  return {
    get: async <T = Record<string, unknown>>(key: string) => {
      const got = await storage.get({ key });
      return got.exists ? (got.value as T) : null;
    },
    set: (key: string, value: unknown) => storage.set({ key, value }),
    remove: (key: string) => storage.delete({ key }),
    keys: async (prefix: string) => (await storage.list({ prefix, limit: 500 })).items.map((i) => i.key),
  };
}

let next = 0;
/** 32 hex digits, a new one each time. */
const newId = () => (++next).toString(16).padStart(32, "0");
/** 12 hex digits, a new one each time: the name of a leaf written by hand. */
const newK = () => (++next).toString(16).padStart(12, "0");
/** A date a second later than the one before, as the server writes them. */
const newDate = () => new Date(Date.UTC(2026, 10, 12, 10, 0, ++next)).toISOString().replace(".000Z", "+00:00");

const ID = "a".repeat(32);
const pad = (p: number) => String(p).padStart(8, "0");

const fields: Fields = {
  character_id: "c".repeat(32), persona_id: null, title: "", author_note: "", model: null, client_id: null,
  forked_from: null, wallpaper: null, wallpaper_opacity: 0.25, created_at: "2026-11-12T10:00:00",
  updated_at: "2026-11-12T10:00:00",
};

type Shape = Partial<Pick<StoredMessage, "variants" | "active_index" | "meta">>;

const message = (position: number, shape: Shape = {}): StoredMessage => ({
  id: newId(), role: position % 2 ? "user" : "assistant", variants: [`Turn number ${position}.`], active_index: 0,
  position, meta: {}, created_at: "2026-11-12T10:00:00", ...shape,
});

type Raw = StoredMemory & { _ops?: string[] };

/** A conversation and its memory, as the server tests' `setup_conversation`, `talk`, `put_fact`,
 *  `read_up_to` and the routes leave them. `w` is the window that acts; another may take its place. */
function on(store: FakeStore, first: Win) {
  const s = server(store);
  const c = {
    store, s, w: first,

    /** A conversation as conversations.ts makes one: its memory and its turn root, then its story. */
    async create(id: string, messages: StoredMessage[]) {
      await Promise.all([c.w.memories.seed(id, c.w.memories.empty(), new Map()), c.w.turnRoot.seed(id)]);
      await c.w.story.create(id, fields, messages);
    },

    /** Exchanges added at the end of the story: a message of the person's, then a reply. */
    async talk(exchanges: number, id = ID, shapes: Record<number, Shape> = {}) {
      const head = await c.w.story.head(id);
      let position = head!.story.last_position;
      for (let i = 0; i < exchanges * 2; i++) {
        position++;
        const { position: at, ...made } = message(position, shapes[position]);
        void at;
        await c.w.story.append(id, made, made.id);
      }
    },

    /** The memory written by hand. */
    async edit(change: (memory: Raw) => void | Promise<void>, id = ID) {
      const memory = (await s.get<Raw>(`f/${id}`))!;
      await change(memory);
      await s.set(`f/${id}`, memory);
    },

    /** A fact as `memories_repo.add` writes one: nothing for a text there already. */
    async fact(content: string, { at = 0, source = "auto" as "auto" | "user", pinned = false } = {}, id = ID) {
      await c.edit((memory) => {
        if (memory.facts.some((f) => f.content === content)) return;
        memory.facts.push({
          id: newId(), content, source_position: at, is_pinned: pinned, source, created_at: newDate(),
          previous_content: null, corrected_at: null,
        });
      }, id);
    },

    /** As if a pass had read the story up to `top`, written `summary` (null: none) and these facts:
     *  `remember` of the server, after the facts it adds and corrects. */
    async pass(top: number, summary: string | null, changes: { add?: string[]; correct?: [string, string][] } = {}, id = ID) {
      await c.edit(async (memory) => {
        for (const content of changes.add ?? []) {
          if (memory.facts.some((f) => f.content === content)) continue;
          memory.facts.push({
            id: newId(), content, source_position: top, is_pinned: false, source: "auto", created_at: newDate(),
            previous_content: null, corrected_at: null,
          });
        }
        for (const [from, to] of changes.correct ?? []) {
          const fact = memory.facts.find((f) => f.content === from);
          if (fact && from !== to) Object.assign(fact, { previous_content: from, corrected_at: top, content: to });
        }
        const rows = [...memory.rows].sort((a, b) => a.p - b.p);
        const newest = rows[rows.length - 1];
        const t = summary === null && newest !== undefined && newest.t !== 0 ? 1 : 0;
        for (const row of rows) if (row.p === 0 && row.t === 1) row.t = 2;
        const text = summary ?? memory.summary;
        const k = newK();
        await s.set(`fs/${id}/${pad(top)}-${k}`, { text });
        memory.rows = [...rows.filter((r) => r.p !== top), { p: top, t, k }].sort((a, b) => a.p - b.p);
        memory.position = top;
        memory.summary = text;
      }, id);
    },

    /** The summary saved from the panel, as `PATCH /api/conversations/{id}` sends it. */
    typed: (summary: string, was?: string, id = ID) =>
      c.w.memories.summarySaved(id, was === undefined ? { summary } : { summary, summary_was: was }),

    async messageAt(position: number, id = ID) {
      const read = await c.w.story.read(id);
      return read!.messages.find((m) => m.position === position)!;
    },

    async messages(id = ID) {
      return (await c.w.story.read(id))!.messages;
    },

    async removeFrom(position: number, id = ID) {
      await c.w.data.messages.removeFrom((await c.messageAt(position, id)).id);
    },

    async memory(id = ID) {
      const memory = (await s.get<Raw>(`f/${id}`))!;
      return [memory.position, memory.summary];
    },

    /** The lines of the memory, each with its text: null for a leaf that is not there. */
    async summaries(id = ID) {
      const memory = (await s.get<Raw>(`f/${id}`))!;
      const rows = [...memory.rows].sort((a, b) => a.p - b.p);
      return Promise.all(rows.map(async (r) => [r.p, (await s.get<{ text: string }>(`fs/${id}/${pad(r.p)}-${r.k}`))?.text ?? null]));
    },

    async names(id = ID) {
      return new Set((await c.w.data.memories.list(id)).map((f) => f.content));
    },

    /** What the conversation remembers, as one comparable list, as the server tests' `stored_facts`. */
    async stored(id = ID) {
      return (await c.w.data.memories.list(id))
        .map((f) => [f.content, f.source_position, f.is_pinned, f.source] as const)
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]));
    },

    async factNamed(content: string, id = ID) {
      return (await c.w.data.memories.list(id)).find((f) => f.content === content)!;
    },

    /** A branch at `position`, as conversations.ts makes one: the memory `branched` gives, seeded under a new
     *  id, then the story up to the message. */
    async branchAt(position: number, id = ID) {
      const source = await c.w.memories.readMemory(id);
      const root = (await c.w.story.head(id))!.story;
      const made = await c.w.memories.branched(id, position, source?.memory ?? null, root);
      const branch = newId();
      await c.w.memories.seed(branch, made.memory, made.texts);
      const kept = (await c.messages(id)).filter((m) => m.position <= position).map((m) => ({ ...storedMessage(m), id: newId() }));
      await c.w.story.create(branch, { ...fields, forked_from: id }, kept);
      return branch;
    },
  };
  return c;
}

/** A conversation whose story runs from 0 to `last`, the greeting first, and its memory empty. */
async function scene(last: number, shapes: Record<number, Shape> = {}) {
  const store = new FakeStore();
  const c = on(store, await windowOn(store));
  const messages = Array.from({ length: last + 1 }, (_, p) => message(p, shapes[p] ?? (p === 0 ? { meta: { greeting: true } } : {})));
  await c.create(ID, messages);
  return c;
}

type Scene = Awaited<ReturnType<typeof scene>>;

/** Talk to 8, a pass adds a fact; talk to 16, a pass corrects it. */
async function toldThenCorrected() {
  const c = await scene(16);
  await c.pass(8, "To 8.", { add: ["Alice is alive."] });
  await c.pass(16, "To 16.", { correct: [["Alice is alive.", "Alice died on the bridge."]] });
  return c;
}

/** Turns 1 to `last`, read once by a pass: a summary the model wrote, and no pass before it. */
async function aStoryReadOnce(last = 500, read = 492) {
  const c = await scene(last);
  await c.pass(read, "The whole story.");
  return c;
}

const SELENA = "Selena woke in the crypt.";
const SERANA = "Serana (not Selena) woke in the crypt.";

/** A pass at 8 gets her name wrong, the person puts it right, and a pass at 16 writes its summary
 *  from theirs. */
async function putRightThenReadOn() {
  const c = await scene(16);
  await c.pass(8, SELENA);
  await c.typed(SERANA);
  await c.pass(16, `${SERANA} They left.`);
  return c;
}

const PREMISE = "Premise: a heist in Venice.";
const PUT_RIGHT = "Story to 8: Marco betrays the crew at 5, the vault floods at 7.";
const LATER = "Put right: Marco betrays the crew, then the vault floods.";
const GUARD_DIES = "The guard falls dead at your feet.";

/** A pass reads to 4. The reply at 8 has a version where the guard surrenders, then one where he
 *  dies, which Remember reads. */
async function rememberTheGuardDies(shapes: Record<number, Shape> = {}) {
  const c = await scene(8, {
    7: { variants: ["I strike the guard."] }, 8: { variants: ["The guard surrenders.", GUARD_DIES], active_index: 1 },
    ...shapes,
  });
  await c.pass(4, "To 4.", { add: ["Alex reached the gate."] });
  await c.pass(8, "To 8: the guard is dead.", { add: ["Alex killed the guard."] });
  return c;
}

describe("test_memory_rewind.py", () => {
  test("facts born of removed turns go with them", async () => {
    const c = await scene(8);
    await c.fact("From an early turn.", { at: 2 });
    await c.fact("From before any turn.", { at: 0 });
    await c.fact("From the last turn read.", { at: 8 });
    await c.fact("From a removed turn, pinned.", { at: 8, pinned: true });
    await c.fact("Written by hand.", { at: 8, source: "user" });
    await c.pass(8, "Everything so far.");

    await c.removeFrom(5);

    expect(await c.names()).toEqual(new Set([
      "From an early turn.", "From before any turn.", "From a removed turn, pinned.", "Written by hand.",
    ]));
  });

  // memory_position before, first position removed, memory_position after, summary kept.
  test.each([
    [8, 5, 0, false], [5, 5, 0, false], [4, 5, 4, true], [0, 5, 0, true],
    [3, 1, 0, false], [0, 1, 0, true], [6, 0, 0, false], [0, 0, 0, true],
  ])("the memory goes back no further than the story does (%i, %i)", async (before, removedFrom, after, kept) => {
    const c = await scene(8);
    if (before) await c.pass(before, "Everything so far.");
    else await c.typed("Everything so far.");

    await c.removeFrom(removedFrom);

    expect(await c.memory()).toEqual([after, kept ? "Everything so far." : ""]);
  });

  test.each([
    [9, 8, "The story to 8.", [4, 8]],
    [8, 4, "The story to 4.", [4]],
    [5, 4, "The story to 4.", [4]],
    [4, 0, "", []],
  ])("a cut goes back to the last pass at or before it (from %i)", async (removedFrom, position, summary, kept) => {
    const c = await scene(10);
    await c.pass(4, "The story to 4.");
    await c.pass(8, "The story to 8.");

    await c.removeFrom(removedFrom);
    await c.w.kv.idle();

    expect(await c.memory()).toEqual([position, summary]);
    expect((await c.summaries()).map(([p]) => p)).toEqual(kept);
    expect(await c.s.keys(`fs/${ID}/`)).toHaveLength(kept.length);
  });

  test("removing from the first message removes every fact it can", async () => {
    const c = await scene(4);
    await c.fact("From before any turn.", { at: 0 });
    await c.fact("From the first turn.", { at: 1 });
    await c.fact("Pinned.", { at: 0, pinned: true });
    await c.fact("Written by hand.", { at: 0, source: "user" });
    await c.pass(4, "Everything so far.");

    await c.removeFrom(0);

    expect(await c.messages()).toEqual([]);
    expect(await c.names()).toEqual(new Set(["Pinned.", "Written by hand."]));
    expect(await c.summaries()).toEqual([]);
    expect(await c.memory()).toEqual([0, ""]);
  });

  test("removing a message removes the story from it on", async () => {
    const c = await toldThenCorrected();

    await c.removeFrom(11);

    expect((await c.messages()).map((m) => m.position)).toEqual([...Array(11).keys()]);
    expect(await c.memory()).toEqual([8, "To 8."]);
    expect(await c.stored()).toEqual([["Alice is alive.", 8, false, "auto"]]);
    expect(await c.summaries()).toEqual([[8, "To 8."]]);
  });

  test("a long story cut back gets its summary back and not a rebuilt one", async () => {
    const c = await scene(500);
    for (let n = 40; n <= 480; n += 40) await c.pass(n, `Summary to ${n}.`);

    await c.removeFrom(250);

    expect(await c.memory()).toEqual([240, "Summary to 240."]);
    expect((await c.summaries()).map(([p]) => p)).toEqual([40, 80, 120, 160, 200, 240]);
  });

  test("a summary a person typed stays when the story is cut back", async () => {
    const c = await scene(8);
    await c.pass(4, "The story to 4.");
    await c.pass(8, "The story to 8.");
    await c.typed("In my own words.");

    await c.removeFrom(7);

    expect(await c.memory()).toEqual([4, "In my own words."]);
    expect((await c.summaries()).map(([p]) => p)).toEqual([4]);
    // Still theirs at the point the memory went back to, through the next cut.
    await c.removeFrom(3);
    expect(await c.memory()).toEqual([0, "In my own words."]);
  });

  test.each(["cut", "branch"])("a summary a person put right comes back past the pass that rewrote it (%s)", async (back) => {
    const c = await putRightThenReadOn();

    let id = ID;
    if (back === "cut") await c.removeFrom(11);
    else id = await c.branchAt(10);

    expect(await c.memory(id)).toEqual([8, SERANA]);
  });

  test.each([
    ["To 8.", 8], ["To 4.", 4], ["", 0],
  ])("a summary typed over an older one leaves the turns read since to the next pass (over %j)", async (was, position) => {
    const c = await scene(8);
    await c.pass(4, "To 4.");
    await c.pass(8, "To 8.");

    await c.typed("Typed.", was);

    expect(await c.memory()).toEqual([position, "Typed."]);
    expect((await c.summaries()).at(-1)).toEqual([position, "Typed."]);
  });

  test.each([
    ["a pass, then a cut", "To 8."],
    ["a pass", ""],
    ["a pass, then a save", "To 8."],
    ["a pass, a cut, then a save", "To 8."],
  ])("a summary typed over one no pass holds is no pass for a branch to go back to (%s)", async (before, was) => {
    const c = await scene(8);
    await c.pass(8, "To 8.");
    if (before.includes("cut")) await c.removeFrom(7);
    if (before.endsWith("save")) await c.typed("Saved first.", was);

    await c.typed("Typed.", was);

    expect((await c.memory())[0]).toBe(0);
    const branch = await c.branchAt(2);
    expect(await c.memory(branch)).toEqual([0, ""]);
    expect((await c.memory())[1]).toBe("Typed.");
  });

  test("a premise typed before the first pass goes with a branch", async () => {
    const c = await scene(2);
    await c.typed(PREMISE);
    await c.talk(5);

    for (const fork of [12, 1]) {
      const branch = await c.branchAt(fork);
      expect(await c.memory(branch), String(fork)).toEqual([0, PREMISE]);
      expect(await c.summaries(branch)).toEqual([[0, PREMISE]]);
    }
  });

  test.each([true, false])("a premise kept through removing the whole story goes with a branch of the next (greeting: %s)", async (greeting) => {
    const c = await scene(greeting ? 2 : 1);
    await c.typed(PREMISE);
    await c.talk(3);

    await c.removeFrom(0);
    await c.talk(3);

    expect(await c.memory(await c.branchAt(5))).toEqual([0, PREMISE]);
    await c.typed("Premise, again.", PREMISE);
    expect((await c.memory(await c.branchAt(5)))[1]).toBe("Premise, again.");
  });

  test("a summary typed at the start after a pass read past it stays out of the next story", async () => {
    const c = await scene(8);
    await c.pass(8, "To 8.");
    await c.removeFrom(7);
    await c.typed("Typed.", "To 8.");

    await c.removeFrom(0);
    await c.talk(3);

    expect((await c.memory(await c.branchAt(5)))[1]).toBe("");
    expect((await c.memory())[1]).toBe("Typed.");
  });

  test("a summary kept by hand with the automatic passes off goes with a branch", async () => {
    const c = await scene(30);
    await c.typed("By hand, to 30.");
    await c.talk(15);
    await c.typed("By hand, to 60.", "By hand, to 30.");

    const branch = await c.branchAt(60);

    expect(await c.memory(branch)).toEqual([0, "By hand, to 60."]);
  });

  test.each(["", "By hand 1."])("a summary kept by hand from a draft begun before another goes with a branch (over %j)", async (was) => {
    const c = await scene(6);
    if (was) await c.typed(was);
    await c.typed("By hand 2.", was);

    await c.typed("By hand 3.", was);

    expect(await c.memory(await c.branchAt(6))).toEqual([0, "By hand 3."]);
  });

  /** The story to 2 with a summary that a person typed while the memory had read nothing, then a
   *  pass to 8. */
  async function aPremiseThenAPass(origin: string): Promise<Scene> {
    let c: Scene;
    if (origin === "typed again after a cut emptied it") {
      c = await scene(4);
      await c.pass(4, "To 4.");
      await c.removeFrom(3);
    } else {
      c = await scene(2);
    }
    expect((await c.memory())[1]).toBe("");
    if (origin === "carried over from 3.0") {
      // As 015 leaves a story with a summary and nothing read.
      const k = newK();
      await c.s.set(`fs/${ID}/${pad(0)}-${k}`, { text: PREMISE });
      await c.edit((memory) => {
        memory.summary = PREMISE;
        memory.rows = [{ p: 0, t: 1, k }];
      });
    } else {
      await c.typed(PREMISE);
    }
    await c.talk(3);
    await c.pass(8, "Story to 8.");
    return c;
  }

  describe.each([false, true])("a summary typed at the start is no pass for a branch once a pass read past it (cut: %s)", (cut) => {
    test.each([
      ["typed before the first pass", null],
      ["typed before the first pass", "Story to 8."],
      ["typed before the first pass", PREMISE],
      ["typed again after a cut emptied it", "Story to 8."],
      ["carried over from 3.0", "Story to 8."],
    ])("%s, put right over %j", async (origin, putRightOver) => {
      const c = await aPremiseThenAPass(origin);
      if (putRightOver) await c.typed(PUT_RIGHT, putRightOver);
      if (cut) {
        await c.removeFrom(5);
        // What a person wrote stays with the story.
        expect(await c.memory()).toEqual([0, putRightOver ? PUT_RIGHT : PREMISE]);
      }

      const branch = await c.branchAt(1);

      expect(await c.memory(branch)).toEqual([0, ""]);
      expect(await c.summaries(branch)).toEqual([]);
    });
  });

  test.each([
    ["a pass of message 0 alone", false, 0, 1, true],
    ["a pass past it", true, 8, 5, false],
  ])("a pass that writes no summary over a premise carries it on (%s)", async (_, greeting, read, fork, kept) => {
    const c = await scene(greeting ? 2 : 1);
    await c.typed(PREMISE);
    await c.talk(3);

    await c.pass(read, null);

    expect((await c.memory(await c.branchAt(read)))[1]).toBe(PREMISE);
    expect((await c.memory(await c.branchAt(fork)))[1]).toBe(kept ? PREMISE : "");
  });

  /** Passes at 8 and 16; or, with no greeting, one of message 0 alone and one at 7. Then the
   *  person puts the later pass's summary right. */
  async function twoPassesAndTheLaterPutRight(greeting: boolean) {
    const c = await scene(greeting ? 16 : 7);
    if (greeting) await c.pass(8, "To 8.");
    else await c.pass(0, "To 0.");
    await c.pass(greeting ? 16 : 7, "To the end.");
    await c.typed(LATER);
    return c;
  }

  test.each([
    ["passes at 8 and 16", true, 10, [8, "To 8."]],
    ["a first pass of message 0 alone", false, 1, [0, "To 0."]],
  ])("a summary put right over a pass goes with no branch made before that pass (%s)", async (_, greeting, fork, earlier) => {
    const c = await twoPassesAndTheLaterPutRight(greeting as boolean);

    const branch = await c.branchAt(fork as number);

    expect(await c.memory(branch)).toEqual(earlier);
    expect(await c.summaries(branch)).toEqual([earlier]);
    expect((await c.memory())[1]).toBe(LATER);
  });

  test.each([
    ["passes at 8 and 16", true, 12, 10, 8],
    ["a first pass of message 0 alone", false, 4, 1, 0],
  ])("a summary put right then cut back before its pass goes with no branch (%s)", async (_, greeting, removedFrom, fork, keptAt) => {
    const c = await twoPassesAndTheLaterPutRight(greeting as boolean);
    await c.removeFrom(removedFrom as number);
    expect(await c.memory()).toEqual([keptAt, LATER]);

    const branch = await c.branchAt(fork as number);

    expect(await c.memory(branch)).toEqual([0, ""]);
    expect(await c.summaries(branch)).toEqual([]);
  });

  test("a branch from past a summary a cut moved back goes back to the pass before it", async () => {
    const c = await scene(16);
    for (const read of [4, 8, 16]) await c.pass(read, `To ${read}.`);
    await c.typed(LATER);
    await c.removeFrom(12);

    const branch = await c.branchAt(10);

    expect(await c.memory(branch)).toEqual([4, "To 4."]);
    expect(await c.summaries(branch)).toEqual([[4, "To 4."]]);
    expect(await c.memory()).toEqual([8, LATER]);
  });

  test("a summary put right over a pass stays with a branch from after it through a cut", async () => {
    const c = await scene(16);
    await c.pass(8, SELENA);
    await c.typed(SERANA);
    await c.pass(16, null);

    await c.removeFrom(12);
    const branch = await c.branchAt(10);

    expect(await c.memory(branch)).toEqual([8, SERANA]);
  });

  test("a cut back to a summary put right before puts the later one on its row", async () => {
    const c = await putRightThenReadOn();
    await c.typed(LATER);

    await c.removeFrom(12);

    expect(await c.memory()).toEqual([8, LATER]);
    expect(await c.summaries()).toEqual([[8, LATER]]);
    await c.typed("Edited in the panel.", LATER);
    expect(await c.memory()).toEqual([8, "Edited in the panel."]);
    expect(await c.summaries()).toEqual([[8, "Edited in the panel."]]);
  });

  test("a pass that gives no summary keeps a typed one as typed", async () => {
    const c = await scene(24);
    await c.pass(8, SELENA);
    await c.typed(SERANA);
    await c.pass(16, null);
    await c.pass(24, `${SERANA} Then the castle.`);

    await c.removeFrom(19);

    expect(await c.memory()).toEqual([16, SERANA]);
    await c.removeFrom(4);
    expect(await c.memory()).toEqual([0, SERANA]);
  });

  test("a fact a later pass corrected is back as it was", async () => {
    const c = await toldThenCorrected();
    const corrected = await c.factNamed("Alice died on the bridge.");

    await c.removeFrom(11);

    expect(await c.stored()).toEqual([["Alice is alive.", 8, false, "auto"]]);
    expect((await c.factNamed("Alice is alive.")).id).toBe(corrected.id);
    expect(await c.memory()).toEqual([8, "To 8."]);
  });

  test("a fact pinned since is not touched and not restored a second time", async () => {
    const c = await toldThenCorrected();
    const fact = await c.factNamed("Alice died on the bridge.");
    await c.w.data.memories.update(fact.id, { is_pinned: true });

    await c.removeFrom(11);

    expect(await c.stored()).toEqual([["Alice died on the bridge.", 8, true, "auto"]]);
  });

  test.each(["cut", "branch"])("a fact kept by a pin through a cut forgets the correction of the turns that went (%s)", async (back) => {
    const c = await toldThenCorrected();
    let fact = await c.factNamed("Alice died on the bridge.");
    await c.w.data.memories.update(fact.id, { is_pinned: true });
    let id = ID;
    if (back === "cut") {
      await c.removeFrom(11);
    } else {
      id = await c.branchAt(10);
      fact = await c.factNamed("Alice died on the bridge.", id);
    }
    await c.w.data.memories.update(fact.id, { is_pinned: false });
    await c.talk(2, id);

    await c.removeFrom(14, id);

    expect(await c.stored(id)).toEqual([["Alice died on the bridge.", 8, false, "auto"]]);
  });

  test("a fact a person writes that the model holds becomes theirs", async () => {
    const c = await scene(8);
    await c.pass(8, null, { add: ["The ring is cursed."] });
    const held = await c.factNamed("The ring is cursed.");

    const made = await c.w.data.memories.create(ID, { content: "The ring is cursed.", is_pinned: true });

    expect(made.id).toBe(held.id);
    await c.removeFrom(7);
    expect(await c.stored()).toEqual([["The ring is cursed.", 6, true, "user"]]);
    await expect(c.w.data.memories.create(ID, { content: "The ring is cursed." }))
      .rejects.toMatchObject({ name: "DataError", kind: "fact_exists", status: 400 });
  });

  test.each(["corrected", "dropped"])("a fact a person writes as a pass changes the model's copy is theirs as written (%s)", async (change) => {
    const c = await scene(0);
    await c.fact("The ring is cursed.", { at: 4 });
    await c.names();
    // A pass, from another window, writes just before the person's fact is sent.
    let once = false;
    c.w.hook = async (call, key) => {
      if (call !== "set" || key !== `f/${ID}` || once) return;
      once = true;
      await c.edit((memory) => {
        if (change === "corrected") {
          const fact = memory.facts.find((f) => f.content === "The ring is cursed.")!;
          Object.assign(fact, { previous_content: fact.content, corrected_at: 8, content: "The ring was cursed, then broken." });
        } else {
          memory.facts = memory.facts.filter((f) => f.content !== "The ring is cursed.");
        }
      });
    };

    const saved = await c.w.data.memories.create(ID, { content: "The ring is cursed.", is_pinned: true });

    expect([saved.content, saved.source, saved.is_pinned]).toEqual(["The ring is cursed.", "user", true]);
    const corrected = change === "corrected" ? ["The ring was cursed, then broken."] : [];
    expect(await c.names()).toEqual(new Set([...corrected, "The ring is cursed."]));
  });

  test("a fact a person rewrote is theirs through any cut", async () => {
    const c = await toldThenCorrected();
    const fact = await c.factNamed("Alice died on the bridge.");

    const rewritten = await c.w.data.memories.update(fact.id, { content: "Alice is my sister." });
    // Theirs, it has nothing of the model's to go back to.
    expect(rewritten).toMatchObject({ source: "user", previous_content: null, corrected_at: null });
    await c.removeFrom(11);

    expect(await c.stored()).toEqual([["Alice is my sister.", 8, false, "user"]]);
    await c.removeFrom(6);
    expect(await c.stored()).toEqual([["Alice is my sister.", 5, false, "user"]]);
  });

  test("a fact forgotten does not come back with a rewind", async () => {
    const c = await toldThenCorrected();
    const fact = await c.factNamed("Alice died on the bridge.");

    await c.w.data.memories.remove(fact.id);
    await c.removeFrom(11);

    expect(await c.names()).toEqual(new Set());
  });

  test("a pinned fact drawn from removed turns stays at the end of the story", async () => {
    const c = await scene(8);
    await c.pass(8, null, { add: ["Late, and pinned."] });
    const fact = await c.factNamed("Late, and pinned.");
    await c.w.data.memories.update(fact.id, { is_pinned: true });

    await c.removeFrom(5);

    expect(await c.stored()).toEqual([["Late, and pinned.", 4, true, "auto"]]);

    await c.removeFrom(0);

    expect(await c.stored()).toEqual([["Late, and pinned.", 0, true, "auto"]]);
  });

  test("a branch keeps the facts of turns up to its message and what a person made theirs", async () => {
    const c = await scene(8);
    await c.fact("From before any turn.", { at: 0 });
    await c.fact("From the fork.", { at: 4 });
    await c.fact("From after the fork.", { at: 5 });
    await c.fact("Pinned, from the fork.", { at: 4, pinned: true });
    await c.fact("Pinned, from after the fork.", { at: 8, pinned: true });
    await c.fact("Written by hand.", { at: 0, source: "user" });
    await c.pass(8, "Everything so far.");
    const source = await c.stored();

    const branch = await c.branchAt(4);

    expect(await c.names(branch)).toEqual(new Set([
      "From before any turn.", "From the fork.", "Written by hand.", "Pinned, from the fork.",
    ]));
    expect(await c.stored()).toEqual(source);
  });

  test.each([
    [8, 4, 0, false], [5, 4, 0, false], [4, 4, 4, true], [2, 4, 2, true], [6, 0, 0, false],
  ])("a branch reads the memory up to its message (read to %i, at %i)", async (before, fork, after, kept) => {
    const c = await scene(8);
    await c.pass(before, "Everything so far.");

    const branch = await c.branchAt(fork);

    expect(await c.memory(branch)).toEqual([after, kept ? "Everything so far." : ""]);
    expect((await c.summaries(branch)).map(([p]) => p)).toEqual(kept ? [before] : []);
  });

  test("a branch gets the facts as they were at its message with new ids", async () => {
    const c = await toldThenCorrected();
    const sourceFact = await c.factNamed("Alice died on the bridge.");

    const branch = await c.branchAt(10);

    expect(await c.stored(branch)).toEqual([["Alice is alive.", 8, false, "auto"]]);
    expect(await c.memory(branch)).toEqual([8, "To 8."]);
    expect((await c.factNamed("Alice is alive.", branch)).id).not.toBe(sourceFact.id);
    expect(await c.summaries(branch)).toEqual([[8, "To 8."]]);
    // And the source is as it was.
    expect(await c.names()).toEqual(new Set(["Alice died on the bridge."]));
    expect(await c.summaries()).toEqual([[8, "To 8."], [16, "To 16."]]);
  });

  test("a cut in a branch goes back through the passes it was given", async () => {
    const c = await scene(12);
    for (const position of [4, 8, 12]) await c.pass(position, `To ${position}.`, { add: [`At ${position}.`] });

    const branch = await c.branchAt(9);

    expect(await c.summaries(branch)).toEqual([[4, "To 4."], [8, "To 8."]]);
    expect(await c.names(branch)).toEqual(new Set(["At 4.", "At 8."]));
    await c.removeFrom(7, branch);
    expect(await c.names(branch)).toEqual(new Set(["At 4."]));
    expect(await c.memory(branch)).toEqual([4, "To 4."]);
  });

  // Regenerating and continuing are turns, left for later.
  test("a reply the memory read written again takes the memory back before it (swiped)", async () => {
    const c = await rememberTheGuardDies();

    const reply = await c.messageAt(8);
    await c.w.data.messages.update(reply.id, { active_index: 0 });

    expect((await c.messageAt(8)).content).toBe("The guard surrenders.");
    expect(await c.memory()).toEqual([4, "To 4."]);
    expect(await c.summaries()).toEqual([[4, "To 4."]]);
    expect(await c.names()).toEqual(new Set(["Alex reached the gate."]));
  });

  test.each([
    ["the version shown", 1, 8, "To 8: the guard is dead.", ["Alex reached the gate.", "Alex killed the guard."]],
    ["another version", 0, 4, "To 4.", ["Alex reached the gate."]],
  ])("an edit of the newest reply takes the memory back only when it shows another version (%s)", async (_, edited, position, summary, facts) => {
    const c = await rememberTheGuardDies();
    const reply = await c.messageAt(8);

    const saved = await c.w.data.messages.update(reply.id, { content: "Edited.", active_index: edited as number });

    expect([saved.active_index, saved.content]).toEqual([edited, "Edited."]);
    expect(await c.memory()).toEqual([position, summary]);
    expect(await c.names()).toEqual(new Set(facts as string[]));
  });

  test("a swipe of an older reply leaves the memory as an edit does", async () => {
    const c = await rememberTheGuardDies();
    await c.talk(2);
    await c.pass(12, "To 12.", { add: ["The gate is open."] });
    const reply = await c.messageAt(8);

    const saved = await c.w.data.messages.update(reply.id, { active_index: 0 });

    expect(saved.content).toBe("The guard surrenders.");
    expect(await c.memory()).toEqual([12, "To 12."]);
    expect(await c.summaries()).toEqual([[4, "To 4."], [8, "To 8: the guard is dead."], [12, "To 12."]]);
    expect(await c.names()).toEqual(new Set(["Alex reached the gate.", "Alex killed the guard.", "The gate is open."]));
  });

  test.each([2, 30])("a swipe of an older reply in a long story keeps what every pass read (at %i)", async (swiped) => {
    const twice = (n: number): Shape => ({ variants: [`Turn ${n}, once.`, `Turn ${n}.`], active_index: 1 });
    const c = await scene(122, { 2: twice(2), 30: twice(30) });
    const tops = Array.from({ length: 10 }, (_, i) => 14 + 12 * i);
    for (const top of tops) await c.pass(top, `To ${top}.`, { add: [`Read at ${top}.`] });
    const reply = await c.messageAt(swiped);

    const saved = await c.w.data.messages.update(reply.id, { active_index: 0 });

    expect(saved.content).toBe(`Turn ${swiped}, once.`);
    expect(await c.memory()).toEqual([122, "To 122."]);
    expect(await c.summaries()).toEqual(tops.map((top) => [top, `To ${top}.`]));
    expect(await c.names()).toEqual(new Set(tops.map((top) => `Read at ${top}.`)));
  });

  // Regenerating with nothing to show, and regenerating a later reply, are turns, left for later.
  test.each(["edited", "greeting swiped", "an older reply swiped", "swiped under a message unanswered"])(
    "the memory stays when no reply it read shows other words (%s)", async (change) => {
      const c = await rememberTheGuardDies({ 0: { variants: ["Hello.", "*She wakes.* Hello."], meta: { greeting: true } } });

      if (change === "edited") {
        await c.w.data.messages.update((await c.messageAt(8)).id, { content: "The guard dies." });
      } else if (change === "greeting swiped") {
        await c.w.data.messages.update((await c.messageAt(0)).id, { active_index: 1 });
      } else {
        if (change === "an older reply swiped") {
          await c.talk(1);
        } else {
          // A message of the person's that got no reply: the newest is no longer the reply.
          const { position, ...made } = message(9, { meta: { unanswered: true } });
          void position;
          await c.w.story.append(ID, { ...made, role: "user" }, made.id);
        }
        const saved = await c.w.data.messages.update((await c.messageAt(8)).id, { active_index: 0 });
        expect(saved.content).toBe("The guard surrenders.");
      }

      expect(await c.memory()).toEqual([8, "To 8: the guard is dead."]);
      expect(await c.summaries()).toEqual([[4, "To 4."], [8, "To 8: the guard is dead."]]);
      expect(await c.names()).toEqual(new Set(["Alex reached the gate.", "Alex killed the guard."]));
    },
  );

  test("a swipe of the greeting alone leaves the memory as it is", async () => {
    const c = await scene(0, { 0: { variants: ["Hello.", "*She wakes.* Hello."], meta: { greeting: true } } });
    await c.fact("Alex trusts no one.", { at: 0 });

    const saved = await c.w.data.messages.update((await c.messageAt(0)).id, { active_index: 1 });

    expect(saved.content).toBe("*She wakes.* Hello.");
    expect(await c.names()).toEqual(new Set(["Alex trusts no one."]));
  });

  test("a long story cut before its only pass keeps its summary", async () => {
    const c = await aStoryReadOnce();

    await c.removeFrom(490);

    expect(await c.memory()).toEqual([0, "The whole story."]);
    expect(await c.summaries()).toEqual([]);
  });

  test.each([false, true])("a branch from before any pass it has starts with no summary (typed: %s)", async (typed) => {
    const c = await aStoryReadOnce();
    if (typed) await c.typed("My words.");

    const branch = await c.branchAt(200);

    expect(await c.memory(branch)).toEqual([0, ""]);
    expect(await c.summaries(branch)).toEqual([]);
  });

  test.each([
    ["long, by a pass", 500, 300, 200, false],
    ["long, typed", 500, 300, 200, true],
    ["short, typed", 20, 10, 5, true],
  ])("a branch from a story cut before its only pass starts with no summary (%s)", async (_, last, removedFrom, fork, typed) => {
    const c = await aStoryReadOnce(last as number, (last as number) - 2);
    if (typed) await c.typed("My words.");
    await c.removeFrom(removedFrom as number);
    expect(await c.memory()).toEqual([0, typed ? "My words." : "The whole story."]);

    for (const then of ["cut", "put right", "read on"]) {
      if (then === "put right") await c.typed("Put right.");
      else if (then === "read on") await c.pass((removedFrom as number) - 1, "Read on.");
      expect(await c.memory(await c.branchAt(fork as number)), then).toEqual([0, ""]);
    }
    expect(await c.memory(await c.branchAt((removedFrom as number) - 1))).toEqual([(removedFrom as number) - 1, "Read on."]);
  });

  test("a cut in a branch never gives it the summary it started without", async () => {
    const c = await aStoryReadOnce(20, 18);
    await c.typed("My words.");
    await c.removeFrom(10);
    const branch = await c.branchAt(5);
    await c.talk(2, branch);
    await c.pass(9, "The branch, to 9.", {}, branch);

    await c.removeFrom(8, branch);

    expect(await c.memory(branch)).toEqual([0, ""]);
  });

  test.each([
    [42, "The whole story."], [41, "The whole story."], [40, ""], [39, ""],
  ])("a summary goes only if the next pass can write it again (from %i)", async (removedFrom, summary) => {
    const c = await aStoryReadOnce();

    await c.removeFrom(removedFrom);

    expect(await c.memory()).toEqual([0, summary]);
  });

  test.each([1, 0])("a long story cut before all its passes keeps the oldest summary (typed %i)", async (typed) => {
    const c = await aStoryReadOnce(92, 72);
    await c.edit((memory) => {
      for (const row of memory.rows) row.t = typed;
    });
    await c.pass(84, "To 84.");

    await c.removeFrom(61);

    expect(await c.memory()).toEqual([0, "The whole story."]);
  });
});

describe("test_memory.py", () => {
  test("memory crud", async () => {
    const c = await scene(0);
    const created = await c.w.data.memories.create(ID, { content: "Serana hates garlic." });
    expect(created.source).toBe("user");

    await expect(c.w.data.memories.create(ID, { content: "Serana hates garlic." }))
      .rejects.toMatchObject({ name: "DataError", status: 400 });

    const pinned = await c.w.data.memories.update(created.id, { is_pinned: true });
    expect(pinned.is_pinned).toBe(true);

    await c.w.data.memories.remove(created.id);
    expect(await c.w.data.memories.list(ID)).toEqual([]);
  });
});

describe("facts and summaries, kept", () => {
  test("two facts of the same turn come back in the order they were added", async () => {
    const c = await scene(4);
    // The same turn and the same second; ids that would sort the other way round.
    await c.edit((memory) => {
      for (const [id, content] of [["f".repeat(32), "First."], ["0".repeat(32), "Second."]]) {
        memory.facts.push({
          id, content, source_position: 4, is_pinned: false, source: "auto", created_at: "2026-11-12T10:00:00+00:00",
          previous_content: null, corrected_at: null,
        });
      }
    });

    expect((await c.w.data.memories.list(ID)).map((f) => f.content)).toEqual(["First.", "Second."]);
  });

  test("a fact whose answer was lost is there once, and the call succeeds", async () => {
    const c = await scene(0);
    c.w.host.failNext("set", "transport", { applied: true });

    const made = await c.w.data.memories.create(ID, { content: "Once." });

    expect(made.content).toBe("Once.");
    expect((await c.w.data.memories.list(ID)).map((f) => [f.id, f.content])).toEqual([[made.id, "Once."]]);
  });

  test("a fact removed whose answer was lost is removed, and the call succeeds", async () => {
    const c = await scene(0);
    const made = await c.w.data.memories.create(ID, { content: "Gone." });
    c.w.host.failNext("set", "transport", { applied: true });

    await c.w.data.memories.remove(made.id);

    expect(await c.w.data.memories.list(ID)).toEqual([]);
  });

  test("a summary saved whose answer was lost is saved once", async () => {
    const c = await scene(8);
    await c.pass(8, "To 8.");
    let once = false;
    c.w.hook = (call, key) => {
      if (call !== "set" || key !== `f/${ID}` || once) return;
      once = true;
      c.w.host.failNext("set", "transport", { applied: true });
    };

    await c.typed("Mine.");

    expect(once).toBe(true);
    expect(await c.memory()).toEqual([8, "Mine."]);
    expect(await c.summaries()).toEqual([[8, "Mine."]]);
    expect(await c.s.keys(`fs/${ID}/`)).toHaveLength(1);
  });

  test("a memory seeded twice for one new id is written once", async () => {
    const c = await scene(0);
    const branch = newId();
    const memory: StoredMemory = {
      ...c.w.memories.empty(), position: 4, summary: "To 4.",
      rows: [{ p: 2, t: 0, k: "" }, { p: 4, t: 0, k: "" }],
    };
    const texts = new Map([[2, "To 2."], [4, "To 4."]]);
    c.w.calls.length = 0;

    await c.w.memories.seed(branch, memory, texts);
    await c.w.memories.seed(branch, { ...memory, summary: "Other." }, texts);

    expect(writes(c.w).filter((x) => x.key === `f/${branch}`)).toHaveLength(1);
    expect(await c.s.keys(`fs/${branch}/`)).toHaveLength(2);
    expect(await c.summaries(branch)).toEqual([[2, "To 2."], [4, "To 4."]]);
    expect(await c.memory(branch)).toEqual([4, "To 4."]);
  });

  test("a fact written to a conversation without a memory is refused, and no memory appears", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await w.story.create(ID, fields, [message(0)]);

    await expect(w.data.memories.create(ID, { content: "Lost." }))
      .rejects.toMatchObject({ name: "DataError", kind: "not_found", resource: "conversation" });
    await expect(w.memories.summarySaved(ID, { summary: "Lost." }))
      .rejects.toMatchObject({ name: "DataError", kind: "not_found", resource: "conversation" });

    expect(await server(store).get(`f/${ID}`)).toBeNull();
    expect(await server(store).keys(`fs/${ID}/`)).toEqual([]);
  });

  test("a pinned fact and a typed summary sent at once from two windows are both kept", async () => {
    const c = await scene(8);
    await c.pass(8, "To 8.", { add: ["The ring is cursed."] });
    const fact = await c.factNamed("The ring is cursed.");
    const other = await windowOn(c.store);

    await Promise.all([
      c.w.data.memories.update(fact.id, { is_pinned: true }),
      other.memories.summarySaved(ID, { summary: "Typed." }),
    ]);

    expect(await c.stored()).toEqual([["The ring is cursed.", 8, true, "auto"]]);
    expect(await c.memory()).toEqual([8, "Typed."]);
    expect(await c.summaries()).toEqual([[8, "Typed."]]);
  });

  test("the memory of a branch carries the text of every row it keeps, under its own names", async () => {
    const c = await scene(8);
    for (const position of [2, 4, 6]) await c.pass(position, `To ${position}.`);
    await c.pass(8, "To 8.");

    const branch = await c.branchAt(6);

    const rows = (await c.s.get<Raw>(`f/${branch}`))!.rows;
    expect(rows.map((r) => r.p)).toEqual([2, 4, 6]);
    const source = new Set((await c.s.get<Raw>(`f/${ID}`))!.rows.map((r) => r.k));
    expect(rows.some((r) => source.has(r.k))).toBe(false);
    expect(await c.s.keys(`fs/${branch}/`)).toEqual(rows.map((r) => `fs/${branch}/${pad(r.p)}-${r.k}`));
    expect(await c.summaries(branch)).toEqual([[2, "To 2."], [4, "To 4."], [6, "To 6."]]);
  });

  test("a summary row written for a change that never happened is not read by a cut", async () => {
    const c = await scene(8);
    await c.pass(8, "To 8.");
    // The leaf of an attempt whose root never went: no line names it.
    const orphan = `fs/${ID}/${pad(4)}-${newK()}`;
    await c.s.set(orphan, { text: "Never kept." });
    c.w.calls.length = 0;

    await c.removeFrom(7);

    expect(await c.memory()).toEqual([0, ""]);
    expect(c.w.calls.filter((x) => x.key === orphan)).toEqual([]);
  });

  test.each(["gone", "no value"])("a summary row whose text is %s is skipped, and the summary can still be typed over", async (how) => {
    const c = await scene(8);
    for (const position of [2, 4, 8]) await c.pass(position, `To ${position}.`);
    const four = (await c.s.get<Raw>(`f/${ID}`))!.rows.find((r) => r.p === 4)!;
    const key = `fs/${ID}/${pad(4)}-${four.k}`;
    await (how === "gone" ? c.s.remove(key) : c.s.set(key, "no object"));
    // A page that has none of them in memory.
    c.w = await windowOn(c.store);

    await c.removeFrom(7);

    expect(await c.memory()).toEqual([2, "To 2."]);
    await c.typed("Mine.");
    expect(await c.memory()).toEqual([2, "Mine."]);
  });

  test("a branch never goes back to a summary typed over later turns", () => {
    const memory: StoredMemory = {
      facts: [], summary: "Typed.", summary_own: "", position: 8, running: null, failed: null, left: 0, edits_seen: 0, sliced: [],
      rows: [{ p: 2, t: 0, k: "a".repeat(12) }, { p: 4, t: 2, k: "b".repeat(12) }, { p: 8, t: 0, k: "c".repeat(12) }],
    };
    const texts: Record<string, string> = { ["a".repeat(12)]: "To 2.", ["b".repeat(12)]: "Typed.", ["c".repeat(12)]: "To 8." };
    const textOf = (row: Row) => ({ text: texts[row.k], own: "" });

    expect(needed(memory, 6, true).map((r) => r.p)).toEqual([2]);
    const back = rewound(memory, 6, { branch: true, textOf }).memory;
    expect([back.position, back.summary, back.rows.map((r) => r.p)]).toEqual([2, "To 2.", [2]]);

    const typedOnly = { ...memory, rows: memory.rows.slice(1) };
    const none = rewound(typedOnly, 6, { branch: true, textOf }).memory;
    expect([none.position, none.summary, none.rows]).toEqual([0, "", []]);
    // A cut, unlike a branch, goes back to it.
    expect(rewound(typedOnly, 6, { branch: false, textOf }).memory.position).toBe(4);
  });

  test("a memory over 250 KB puts its facts and its lines in slices, drops none, and its root keeps only what came after", async () => {
    const c = await scene(40);
    for (let p = 2; p <= 40; p += 2) await c.pass(p, `To ${p}.`);
    // One fact fills the root to 40 bytes short of what a memory may hold.
    const filler = (content: string): StoredFact => ({
      id: "f".repeat(32), content, source_position: 0, is_pinned: false, source: "auto",
      created_at: "2026-11-12T10:00:00+00:00", previous_content: null, corrected_at: null,
    });
    await c.edit((memory) => {
      delete memory._ops;
      memory.facts = [filler("")];
      memory.facts = [filler("x".repeat(MEMORY_MAX - 40 - sizeOf(memory)))];
    });
    const before = (await c.s.get<Raw>(`f/${ID}`))!;
    expect(sizeOf(before)).toBe(MEMORY_MAX - 40);
    const all = before.rows.map((r) => r.k);

    await c.w.data.memories.create(ID, { content: "One more." });

    const after = (await c.s.get<Raw>(`f/${ID}`))!;
    expect(after.sliced).toEqual([{ set: expect.any(String), count: 1 }]);
    expect([after.facts, after.rows]).toEqual([[], []]);
    const { _ops, ...root } = after;
    void _ops;
    expect(sizeOf(root)).toBeLessThanOrEqual(MEMORY_MAX);
    await c.w.kv.idle();
    // Every line keeps its text, and the facts read back whole.
    expect((await c.s.keys(`fs/${ID}/`)).length).toBe(all.length);
    expect([...(await c.names())].sort()).toEqual(["One more.", before.facts[0].content].sort());

    // What comes after stays in the root, beside the slices it names.
    await c.w.data.memories.create(ID, { content: "And another." });
    const then = (await c.s.get<Raw>(`f/${ID}`))!;
    expect(then.sliced).toEqual(after.sliced);
    expect(then.facts.map((f) => f.content)).toEqual(["And another."]);
    expect((await c.names()).size).toBe(3);

    // A sliced fact changed: what follows it is cut again, the old set goes.
    const big = [...(await c.w.data.memories.list(ID))].find((f) => f.content.startsWith("xx"))!;
    await c.w.data.memories.update(big.id, { is_pinned: true });
    const again = (await c.s.get<Raw>(`f/${ID}`))!;
    expect(again.sliced.map((s) => s.set)).not.toContain(after.sliced[0].set);
    await c.w.kv.idle();
    expect((await c.s.keys(`ff/${ID}/`)).every((k) => again.sliced.some((s) => k.startsWith(`ff/${ID}/${s.set}/`)))).toBe(true);
    expect((await c.w.data.memories.list(ID)).find((f) => f.id === big.id)?.is_pinned).toBe(true);
  });

  test("a summary typed over an older one goes back to the row that holds it, and to the start when no row does", async () => {
    const c = await scene(8);
    await c.pass(4, "To 4.");
    await c.pass(8, "To 8.");

    await c.typed("Mine.", "To 4.");

    expect(await c.memory()).toEqual([4, "Mine."]);
    expect(await c.summaries()).toEqual([[4, "Mine."]]);
    expect(await c.s.keys(`fs/${ID}/`)).toHaveLength(1);

    await c.typed("Other.", "Never written.");

    expect(await c.memory()).toEqual([0, "Other."]);
    expect(await c.summaries()).toEqual([[0, "Other."]]);
    expect(await c.s.keys(`fs/${ID}/`)).toHaveLength(1);
  });

  test("deleting from a message takes the memory back first", async () => {
    const c = await scene(8);
    await c.pass(8, "To 8.");
    await c.messages();
    c.w.calls.length = 0;

    await c.removeFrom(5);

    const sets = c.w.calls.filter((x) => x.call === "set").map((x) => x.key);
    expect(sets.indexOf(`f/${ID}`)).toBeGreaterThanOrEqual(0);
    expect(sets.indexOf(`f/${ID}`)).toBeLessThan(sets.indexOf(`c/${ID}`));
  });

  test("a variant chosen then halted before the history: the memory is already taken back", async () => {
    const c = await rememberTheGuardDies();
    const reply = await c.messageAt(8);
    let halted!: () => void;
    const stopped = new Promise<void>((resolve) => (halted = resolve));
    c.w.hook = (call, key) => {
      if (call === "set" && key === `c/${ID}`) {
        c.w.host.halt();
        halted();
      }
    };

    void c.w.data.messages.update(reply.id, { active_index: 0 });
    await stopped;
    c.w = await windowOn(c.store);

    expect(await c.memory()).toEqual([4, "To 4."]);
    expect(await c.names()).toEqual(new Set(["Alex reached the gate."]));
    expect((await c.messageAt(8)).content).toBe(GUARD_DIES);
  });

  test("a cut halted before the history, then six messages added: the memory holds nothing of what was cut", async () => {
    const c = await scene(8);
    await c.pass(4, "To 4.", { add: ["Of turn 4."] });
    await c.pass(8, "To 8.", { add: ["Of turn 8."] });
    await c.messages();
    let halted!: () => void;
    const stopped = new Promise<void>((resolve) => (halted = resolve));
    c.w.hook = (call, key) => {
      if (call === "set" && key === `c/${ID}`) {
        c.w.host.halt();
        halted();
      }
    };

    void c.removeFrom(5);
    await stopped;
    c.w = await windowOn(c.store);
    await c.talk(3);

    expect((await c.messages()).map((m) => m.position)).toEqual([...Array(15).keys()]);
    expect(await c.memory()).toEqual([4, "To 4."]);
    expect(await c.names()).toEqual(new Set(["Of turn 4."]));
    expect(await c.summaries()).toEqual([[4, "To 4."]]);
  });

  test("settle takes back a memory that has read past the last message, and writes nothing on an empty story", async () => {
    const c = await scene(8);
    await c.pass(4, "To 4.");
    await c.pass(8, "To 8.");

    await c.w.memories.settle(ID, 6);

    expect(await c.memory()).toEqual([4, "To 4."]);

    // A story with no message ends at -1, and a memory never stands before 0: at 0 it has read past
    // nothing. Taken back to -1, a summary kept there would be emptied.
    const bare = await scene(-1);
    await bare.edit((memory) => {
      memory.summary = "Kept.";
    });
    bare.w.calls.length = 0;
    await bare.w.memories.settle(ID, -1);
    expect(writes(bare.w)).toEqual([]);
    expect(await bare.memory()).toEqual([0, "Kept."]);
  });

  test("settle asks for none of the slices of a memory that owes its story nothing", async () => {
    const c = await scene(8);
    await c.pass(8, "To 8.");
    await c.w.memories.changeMemory(ID, async (now) => ({
      memory: { ...now, facts: Array.from({ length: 100 }, () => ({ ...c.w.memories.newFact("f".repeat(300), 2) })) },
    }));
    expect((await c.s.keys(`ff/${ID}/`)).length).toBeGreaterThan(0);
    const w = await windowOn(c.store);
    const asked = async (story: object) => {
      w.calls.length = 0;
      await w.memories.settle(ID, 8, story);
      return w.calls.filter((call) => call.key.startsWith("ff/")).length;
    };
    expect(await asked({ edits: [], edit_n: 0 })).toBe(0);
    expect(await asked({ edits: [{ n: 1, p: 4 }], edit_n: 1 })).toBeGreaterThan(0);
  });

  test("a fact written to a conversation that is gone is refused, and nothing comes back", async () => {
    const c = await scene(2);
    await c.w.data.memories.create(ID, { content: "Before." });
    await c.w.story.removeStory(ID);
    await c.w.kv.idle();

    await expect(c.w.data.memories.create(ID, { content: "After." }))
      .rejects.toMatchObject({ name: "DataError", kind: "not_found", resource: "conversation" });
    await expect(c.w.memories.summarySaved(ID, { summary: "After." }))
      .rejects.toMatchObject({ name: "DataError", kind: "not_found", resource: "conversation" });
    // Its facts are not listed as none: the list says the conversation is not there, as the server's route.
    await expect(c.w.data.memories.list(ID))
      .rejects.toMatchObject({ name: "DataError", kind: "not_found", resource: "conversation" });
    await expect(c.w.data.memories.list("b".repeat(32)))
      .rejects.toMatchObject({ name: "DataError", kind: "not_found", resource: "conversation" });

    expect(await c.s.get(`f/${ID}`)).toBeNull();
    expect(await c.s.keys(`fs/${ID}/`)).toEqual([]);
  });

  test("a fact pinned right after a reload finds its conversation once the list was read", async () => {
    const c = await scene(2);
    const made = await c.w.data.memories.create(ID, { content: "Kept." });
    c.w = await windowOn(c.store);

    await expect(c.w.data.memories.update(made.id, { is_pinned: true }))
      .rejects.toMatchObject({ name: "DataError", kind: "not_found", resource: "fact" });
    await c.w.data.memories.list(ID);

    expect(await c.w.data.memories.update(made.id, { is_pinned: true })).toMatchObject({ is_pinned: true, conversation_id: ID });
  });

  test("a fact unknown to update or remove is not found as a fact", async () => {
    const c = await scene(2);
    const made = await c.w.data.memories.create(ID, { content: "Kept." });
    await c.edit((memory) => {
      memory.facts = [];
    });

    await expect(c.w.data.memories.update(made.id, { is_pinned: true }))
      .rejects.toMatchObject({ name: "DataError", kind: "not_found", resource: "fact" });
    await expect(c.w.data.memories.remove(made.id))
      .rejects.toMatchObject({ name: "DataError", kind: "not_found", resource: "fact" });
  });
});

describe("facts and summaries, kept", () => {
  test("a swipe of the newest reply kept in a closed page takes the memory back", async () => {
    const big = (p: number): Shape => ({ variants: [`${"x".repeat(25_000)} ${p}`] });
    const shapes: Record<number, Shape> = Object.fromEntries(Array.from({ length: 9 }, (_, p) => [p, big(p)]));
    shapes[6] = { variants: [`${"x".repeat(25_000)} once`, `${"x".repeat(25_000)} twice`], active_index: 1 };
    const c = await scene(8, shapes);
    await c.pass(4, "To 4.");
    await c.pass(6, "To 6.", { add: ["Of 6."] });
    await c.removeFrom(7);
    const root = (await c.w.story.head(ID))!.story;
    expect([root.tail.length, root.last_position]).toEqual([0, 6]);
    expect(await c.memory()).toEqual([6, "To 6."]);

    await c.w.data.messages.update((await c.messageAt(6)).id, { active_index: 0 });

    expect(await c.memory()).toEqual([4, "To 4."]);
    expect(await c.names()).toEqual(new Set());
  });

  test("a swipe of the newest reply the memory has not read leaves it as it is", async () => {
    const c = await scene(8, { 8: { variants: ["The guard surrenders.", GUARD_DIES], active_index: 1 } });
    await c.pass(4, "To 4.");
    await c.pass(8, "To 8.", { add: ["Alex killed the guard."] });
    // Typed over the summary at 4: the memory stands there, and the fact of 8 stays, as on the server.
    await c.typed("Mine.", "To 4.");
    expect(await c.memory()).toEqual([4, "Mine."]);

    await c.w.data.messages.update((await c.messageAt(8)).id, { active_index: 0 });

    expect(await c.memory()).toEqual([4, "Mine."]);
    expect(await c.names()).toEqual(new Set(["Alex killed the guard."]));
  });

  test("a summary saved again as it is changes nothing", async () => {
    const c = await scene(8);
    await c.pass(4, "To 4.");
    await c.pass(8, "To 8.");
    await c.typed("Mine.", "To 8.");
    c.w.calls.length = 0;

    await c.typed("Mine.", "To 8.");

    expect(await c.memory()).toEqual([8, "Mine."]);
    expect(await c.summaries()).toEqual([[4, "To 4."], [8, "Mine."]]);
    expect(writes(c.w)).toEqual([]);
  });

  test("a delete of a message another window has cut away is refused, and the memory stays", async () => {
    const c = await scene(8);
    await c.pass(4, "To 4.", { add: ["Of 4."] });
    const a = c.w;
    const six = await c.messageAt(6);
    c.w = await windowOn(c.store);
    await c.removeFrom(5);
    await c.talk(4);
    await c.pass(12, "To 12.", { add: ["Of 12."] });
    c.w = a;

    await expect(a.data.messages.removeFrom(six.id))
      .rejects.toMatchObject({ name: "DataError", kind: "not_found", resource: "message" });

    expect(await c.memory()).toEqual([12, "To 12."]);
    expect(await c.summaries()).toEqual([[4, "To 4."], [12, "To 12."]]);
    expect(await c.names()).toEqual(new Set(["Of 4.", "Of 12."]));
    expect((await c.messages()).map((m) => m.position)).toEqual([...Array(13).keys()]);
  });

  test("a swipe with words too large to keep is refused, and the memory stays", async () => {
    const c = await rememberTheGuardDies();
    const reply = await c.messageAt(8);

    await expect(c.w.data.messages.update(reply.id, { content: "x".repeat(200_001), active_index: 0 }))
      .rejects.toMatchObject({ name: "DataError", kind: "value_too_large", resource: "message" });

    expect(await c.memory()).toEqual([8, "To 8: the guard is dead."]);
    expect(await c.names()).toEqual(new Set(["Alex reached the gate.", "Alex killed the guard."]));
    expect((await c.messageAt(8)).content).toBe(GUARD_DIES);
  });

  test("a cut of a conversation without a memory cuts the story, and no memory appears", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = [message(0), message(1), message(2)];
    await w.story.create(ID, fields, made);
    await w.story.read(ID);

    await w.data.messages.removeFrom(made[1].id);

    expect((await w.story.read(ID))!.messages.map((m) => m.position)).toEqual([0]);
    expect(await server(store).get(`f/${ID}`)).toBeNull();
  });

  test("settle gives a conversation that lost its memory an empty one, and writes none for a conversation not there", async () => {
    const c = await scene(8);
    await c.pass(4, "To 4.", { add: ["Of 4."] });
    await c.s.remove(`f/${ID}`);

    await c.w.memories.settle(ID, 4);

    expect(await c.memory()).toEqual([0, ""]);
    expect(await c.names()).toEqual(new Set());

    const other = "b".repeat(32);
    await c.w.memories.settle(other, 4);
    expect(await c.s.get(`f/${other}`)).toBeNull();
  });

  test("settle gives a conversation that lost the root of its turns an empty one, and none to a conversation not there", async () => {
    const c = await scene(4);
    await c.s.remove(`t/${ID}`);

    await c.w.memories.settle(ID, 4);

    expect(await c.s.get(`t/${ID}`)).toMatchObject({ turn: null, last: null });
    const other = "b".repeat(32);
    await c.w.memories.settle(other, 4);
    expect(await c.s.get(`t/${other}`)).toBeNull();
  });

  test("a memory seeded with a row whose text it was not given is refused, and nothing is written", async () => {
    const c = await scene(0);
    const branch = newId();
    const memory: StoredMemory = { ...c.w.memories.empty(), position: 4, summary: "To 4.", rows: [{ p: 4, t: 0, k: "" }] };

    await expect(c.w.memories.seed(branch, memory, new Map())).rejects.toThrow("No text for the summary at 4.");

    expect(await c.s.get(`f/${branch}`)).toBeNull();
    expect(await c.s.keys(`fs/${branch}/`)).toEqual([]);
  });

  test("a fact is stripped as Python strips it", async () => {
    const c = await scene(0);

    expect((await c.w.data.memories.create(ID, { content: "\x1fFact.\x1f" })).content).toBe("Fact.");
    expect((await c.w.data.memories.create(ID, { content: "\uFEFF" })).content).toBe("\uFEFF");
    await expect(c.w.data.memories.create(ID, { content: "\x85" }))
      .rejects.toMatchObject({ name: "DataError", kind: "fact_empty" });
    const made = await c.w.data.memories.create(ID, { content: "Kept." });
    expect((await c.w.data.memories.update(made.id, { content: " \x1cPut right.\x1d " })).content).toBe("Put right.");
    await expect(c.w.data.memories.update(made.id, { content: "\x1f" }))
      .rejects.toMatchObject({ name: "DataError", kind: "fact_empty" });
  });

  test("a fact over 2000 characters is refused as the server's schema refuses it, and nothing is written", async () => {
    const c = await scene(0);
    const made = await c.w.data.memories.create(ID, { content: "Kept." });
    // Counted as Python counts them: 2000 characters outside the first plane are 4000 UTF-16 units.
    expect((await c.w.data.memories.create(ID, { content: "\u{1F600}".repeat(2000) })).content).toHaveLength(4000);
    c.w.calls.length = 0;

    const refused = { name: "DataError", status: 422, message: "String should have at most 2000 characters" };
    await expect(c.w.data.memories.create(ID, { content: "a".repeat(2001) })).rejects.toMatchObject(refused);
    await expect(c.w.data.memories.update(made.id, { content: "a".repeat(2001) })).rejects.toMatchObject(refused);

    expect(writes(c.w)).toEqual([]);
  });

  // The text of a line that goes is deleted once the root no longer names it, never before: a
  // window that dies as it sends the root leaves a memory that still reads whole.
  test("a cut halted at the memory's write leaves every row its text", async () => {
    const c = await scene(8);
    await c.pass(4, "To 4.");
    await c.pass(8, "To 8.");
    await c.messages();
    const stopped = haltedAt(c.w, `f/${ID}`);

    void c.removeFrom(5);
    await stopped;
    c.w = await windowOn(c.store);

    expect(await c.memory()).toEqual([8, "To 8."]);
    expect(await c.summaries()).toEqual([[4, "To 4."], [8, "To 8."]]);
  });

  test("a summary typed halted at the memory's write leaves every row its text", async () => {
    const c = await scene(8);
    await c.pass(4, "To 4.");
    await c.pass(8, "To 8.");
    // Read as the passes left it: the first write this window sends is then the one that takes rows out.
    await c.names();
    const stopped = haltedAt(c.w, `f/${ID}`);

    void c.typed("Mine.", "To 4.");
    await stopped;
    c.w = await windowOn(c.store);

    expect(await c.memory()).toEqual([8, "To 8."]);
    expect(await c.summaries()).toEqual([[4, "To 4."], [8, "To 8."]]);
  });

  test("removing the whole story under a premise leaves its row as it is", async () => {
    const c = await scene(4);
    await c.typed(PREMISE);
    const before = (await c.s.get<Raw>(`f/${ID}`))!.rows;
    await c.messages();
    c.w.calls.length = 0;

    await c.removeFrom(0);
    await c.w.kv.idle();

    expect(await c.messages()).toEqual([]);
    expect(await c.memory()).toEqual([0, PREMISE]);
    expect((await c.s.get<Raw>(`f/${ID}`))!.rows).toEqual(before);
    // The same line under another name would be a text written and one deleted, for nothing.
    expect(writes(c.w).filter((x) => x.key.startsWith("f"))).toEqual([]);
  });

  test("a swipe of the reply before a last page that is gone leaves the memory as it is", async () => {
    // Pages of three messages, and a tail the cut empties: the last page holds 9 and 10.
    const big = (p: number): Shape => ({ variants: [`${"x".repeat(50_000)} ${p}`] });
    const shapes: Record<number, Shape> = Object.fromEntries(Array.from({ length: 12 }, (_, p) => [p, big(p)]));
    shapes[8] = { variants: [`${"x".repeat(25_000)} once`, `${"x".repeat(25_000)} twice`], active_index: 1 };
    const c = await scene(11, shapes);
    await c.removeFrom(11);
    const root = (await c.w.story.head(ID))!.story;
    expect([root.pages.map((p) => [p.f, p.l]), root.tail.length, root.last_position])
      .toEqual([[[0, 2], [3, 5], [6, 8], [9, 10]], 0, 10]);
    await c.pass(4, "To 4.");
    await c.pass(10, "To 10.", { add: ["Of 10."] });
    await c.s.remove(`m/${ID}/${root.pages[3].n}`);
    c.w = await windowOn(c.store);
    expect((await c.w.story.read(ID))!.incomplete).toBe(true);

    // The newest message read is 8; the story's newest is 10, which the memory has read.
    const saved = await c.w.data.messages.update((await c.messageAt(8)).id, { active_index: 0 });

    expect(saved.content).toBe(`${"x".repeat(25_000)} once`);
    expect(await c.memory()).toEqual([10, "To 10."]);
    expect(await c.summaries()).toEqual([[4, "To 4."], [10, "To 10."]]);
    expect(await c.names()).toEqual(new Set(["Of 10."]));
  });

  test("a memory with a row that has no name still takes a fact and a cut", async () => {
    const c = await scene(8);
    // Written by hand, or damaged: nothing here leaves a line without the name of its text.
    await c.edit((memory) => {
      memory.position = 4;
      memory.summary = "To 4.";
      memory.rows = [{ p: 4, t: 0, k: "" }];
    });

    expect((await c.w.data.memories.create(ID, { content: "Kept." })).content).toBe("Kept.");
    await c.removeFrom(3);

    expect((await c.messages()).map((m) => m.position)).toEqual([0, 1, 2]);
    expect(await c.memory()).toEqual([0, ""]);
    expect(await c.names()).toEqual(new Set(["Kept."]));
  });

  test("facts come pinned first, then by the turn they were drawn from, then by date", async () => {
    const c = await scene(8);
    await c.fact("Late.", { at: 8 });
    await c.fact("Early.", { at: 2 });
    await c.fact("Pinned late.", { at: 6, pinned: true });
    await c.fact("Pinned early.", { at: 1, pinned: true });
    await c.fact("Early too.", { at: 2 });
    // Of the same turn as two others, added after them and dated before them: the date tells, not
    // the order they were added in.
    await c.edit((memory) => {
      memory.facts.push({
        id: newId(), content: "Early, dated first.", source_position: 2, is_pinned: false, source: "auto",
        created_at: "2026-11-12T09:00:00+00:00", previous_content: null, corrected_at: null,
      });
    });

    expect((await c.w.data.memories.list(ID)).map((f) => f.content)).toEqual([
      "Pinned early.", "Pinned late.", "Early, dated first.", "Early.", "Early too.", "Late.",
    ]);
  });

  test("a person's words over a fact the model corrected forget the correction, and keep its pin", async () => {
    const c = await toldThenCorrected();
    const fact = await c.factNamed("Alice died on the bridge.");
    await c.w.data.memories.update(fact.id, { is_pinned: true });

    // Sent without a pin: the one the fact has stays, as the server's MAX(is_pinned, ?).
    const made = await c.w.data.memories.create(ID, { content: "Alice died on the bridge." });

    expect(made).toMatchObject({ id: fact.id, source: "user", is_pinned: true, previous_content: null, corrected_at: null });
    expect((await c.s.get<Raw>(`f/${ID}`))!.facts).toMatchObject([
      { id: fact.id, content: "Alice died on the bridge.", source: "user", is_pinned: true, previous_content: null, corrected_at: null },
    ]);
  });
});

describe("a memory taken back: each rule", () => {
  test("the facts of removed turns go even when the memory had not read past the cut", async () => {
    const c = await scene(8);
    await c.pass(4, "To 4.");
    await c.pass(8, "To 8.", { add: ["Of 8."] });
    // Typed over the summary at 4: the memory stands there, with a fact of turn 8 still in it.
    await c.typed("Mine.", "To 4.");
    expect(await c.memory()).toEqual([4, "Mine."]);

    await c.removeFrom(7);

    expect(await c.memory()).toEqual([4, "Mine."]);
    expect(await c.names()).toEqual(new Set());
  });

  test("a summary typed over one that two rows hold stands on the newest of them", async () => {
    const c = await scene(16);
    await c.pass(8, "A.");
    // A pass that writes no summary copies the one there onto its row.
    await c.pass(16, null);

    await c.typed("B.");

    expect(await c.memory()).toEqual([16, "B."]);
    expect(await c.summaries()).toEqual([[8, "A."], [16, "B."]]);
  });

  test("a correction made at the turn a cut leaves last stays", async () => {
    const c = await toldThenCorrected();
    await c.talk(1);

    await c.removeFrom(17);

    expect(await c.stored()).toEqual([["Alice died on the bridge.", 8, false, "auto"]]);
  });

  test("a swipe of the newest reply leaves its facts when the memory read only to the message before it", async () => {
    const c = await scene(8, { 8: { variants: ["The guard surrenders.", GUARD_DIES], active_index: 1 } });
    await c.pass(7, "To 7.");
    await c.fact("Of 8.", { at: 8 });

    await c.w.data.messages.update((await c.messageAt(8)).id, { active_index: 0 });

    expect(await c.memory()).toEqual([7, "To 7."]);
    expect(await c.names()).toEqual(new Set(["Of 8."]));
  });

  test.each(["gone", "no value"])("a branch starts with no pass running, no failure, nothing left, no change read, and without a row whose text is %s", async (how) => {
    const c = await scene(8);
    for (const position of [2, 4, 6]) await c.pass(position, `To ${position}.`);
    await c.edit((memory) => {
      memory.running = { since: "2026-11-12T10:00:00", op: "pass", page: "p" };
      memory.failed = { pass: { error: "The model failed.", kind: "model", operation: "pass" }, last: "pass" };
      memory.left = 3;
      memory.edits_seen = 5;
    });
    const two = (await c.s.get<Raw>(`f/${ID}`))!.rows.find((r) => r.p === 2)!;
    const key = `fs/${ID}/${pad(2)}-${two.k}`;
    await (how === "gone" ? c.s.remove(key) : c.s.set(key, "no object"));
    c.w = await windowOn(c.store);

    const branch = await c.branchAt(6);

    const root = (await c.s.get<Raw>(`f/${branch}`))!;
    expect([root.running, root.failed, root.left, root.edits_seen]).toEqual([null, null, 0, 0]);
    expect(await c.summaries(branch)).toEqual([[4, "To 4."], [6, "To 6."]]);
  });

  test("a memory seeded gives each row a name of its own, whatever name it came with", async () => {
    const c = await scene(0);
    const id = newId();
    const given = "e".repeat(12);
    const memory: StoredMemory = { ...c.w.memories.empty(), position: 4, summary: "To 4.", rows: [{ p: 4, t: 0, k: given }] };

    await c.w.memories.seed(id, memory, new Map([[4, "To 4."]]));

    expect((await c.s.get<Raw>(`f/${id}`))!.rows[0].k).not.toBe(given);
    expect(await c.summaries(id)).toEqual([[4, "To 4."]]);
  });

  // A limit accepted for now: the summary a person typed has to be written again on the earlier row
  // before anything is freed, and a full storage has no room for it. Only `rewind` writes, so nothing
  // of the story moves either.
  test("on a full storage a cut under a summary a person typed is refused, and nothing is half written", async () => {
    const c = await scene(8);
    await c.pass(4, "To 4.");
    await c.pass(8, "To 8.");
    await c.typed("In my own words.");
    await c.messages();
    const root = await c.s.get<Raw>(`f/${ID}`);
    const summaries = await c.summaries();
    const messages = await c.messages();
    const leaves = await c.s.keys(`fs/${ID}/`);
    c.store.quota = 1;

    await expect(c.removeFrom(7)).rejects.toMatchObject({ name: "DataError", kind: "storage_full" });

    c.store.quota = null;
    expect(await c.s.get<Raw>(`f/${ID}`)).toEqual(root);
    expect(await c.summaries()).toEqual(summaries);
    expect(await c.messages()).toEqual(messages);
    expect(await c.s.keys(`fs/${ID}/`)).toEqual(leaves);

    // Under the summaries of passes alone, the same cut writes nothing new, and goes through.
    const passes = await scene(8);
    await passes.pass(4, "To 4.");
    await passes.pass(8, "To 8.");
    await passes.messages();
    passes.store.quota = 1;
    await passes.removeFrom(7);
    passes.store.quota = null;
    expect(await passes.memory()).toEqual([4, "To 4."]);
    expect((await passes.messages()).map((m) => m.position)).toEqual([...Array(7).keys()]);
  });
});

describe("what the engine is handed", () => {
  test("a memory whose position is not a whole number is told as schema, and nothing is written", async () => {
    const c = await scene(2);
    await c.edit((memory) => {
      memory.position = 1.5;
    });
    c.w = await windowOn(c.store);
    c.w.calls.length = 0;

    const schema = { name: "DataError", kind: "schema" };
    await expect(c.w.data.memories.list(ID)).rejects.toMatchObject(schema);
    await expect(c.w.data.memories.create(ID, { content: "A fact." })).rejects.toMatchObject(schema);
    await expect(c.w.memories.summarySaved(ID, { summary: "A summary." })).rejects.toMatchObject(schema);
    await expect(c.removeFrom(1)).rejects.toMatchObject(schema);

    expect(writes(c.w)).toEqual([]);
  });

  test("a fact or a summary with a lone surrogate is refused, and nothing is written", async () => {
    const c = await scene(2);
    const made = await c.w.data.memories.create(ID, { content: "Kept." });
    c.w.calls.length = 0;

    const refused = { name: "DataError", status: 422 };
    await expect(c.w.data.memories.create(ID, { content: "Half \uD83D." })).rejects.toMatchObject(refused);
    await expect(c.w.data.memories.update(made.id, { content: "Half \uDE00." })).rejects.toMatchObject(refused);
    await expect(c.w.memories.summarySaved(ID, { summary: "Half \uD83D." })).rejects.toMatchObject(refused);
    await expect(c.w.memories.summarySaved(ID, { summary: "Whole.", summary_was: "\uD83D" })).rejects.toMatchObject(refused);

    expect(writes(c.w)).toEqual([]);
  });

  test("a fact read back always has its pin, its source and a whole source position", async () => {
    const c = await scene(2);
    await c.edit((memory) => {
      memory.facts = [
        { id: "1".repeat(32), content: "Bare.", created_at: "2026-11-12T10:00:00+00:00" } as StoredFact,
        {
          id: "2".repeat(32), content: "Nulls.", created_at: "2026-11-12T10:00:01+00:00",
          is_pinned: null, source: null, source_position: null,
        } as unknown as StoredFact,
      ];
    });

    const facts = await c.w.data.memories.list(ID);

    expect(facts.map((f) => [f.content, f.is_pinned, f.source, f.source_position])).toEqual([
      ["Bare.", false, "auto", 0], ["Nulls.", false, "auto", 0],
    ]);
  });
});

describe("what a memory owes its story, by what it read", () => {
  test("a fact a pass found out of date tells how far it read, when nothing else does", () => {
    const fact: StoredFact = {
      id: "a".repeat(32), content: "Ana is single.", source_position: 2, is_pinned: false, source: "auto",
      created_at: "2026-12-01T10:00:00", previous_content: null, corrected_at: null, outdated_at: 10,
    };
    const memory: StoredMemory = { ...empty(), facts: [fact] };

    expect(memoryDue({ edits: [{ n: 1, p: 8 }], edit_n: 1 }, memory)).toEqual({ to: 7, seen: 1 });
    expect(memoryDue({ edits: [{ n: 1, p: 11 }], edit_n: 1 }, memory)).toBeNull();
  });

  test("a change noted by hand that is none tells nothing, and does not stop the reading", () => {
    const memory: StoredMemory = { ...empty(), position: 10 };
    const noted = (...edits: unknown[]) => memoryDue({ edits: edits as { n: number; p: number }[], edit_n: 1 }, memory);
    expect(noted(null, { n: 1, p: 8 })).toEqual({ to: 7, seen: 1 });
    // None left that says where: back to the start, as for a list that lost its last.
    expect(noted(null)).toEqual({ to: -1, seen: 1 });
  });
});

describe("a memory read in passing", () => {
  test("leaves none of its texts and slices in the page, reads those that are there, and is taken back beside its story with nothing written", async () => {
    const c = await scene(16);
    await c.pass(8, "To 8.");
    await c.pass(12, "To 12.");
    await c.w.memories.changeMemory(ID, async (now) => ({
      memory: {
        ...now, facts: Array.from({ length: 100 }, (_, n): StoredFact => ({
          id: newId(), content: `${n}:`.padEnd(300, "f"), source_position: 2, is_pinned: false, source: "auto", created_at: newDate(),
          previous_content: null, corrected_at: null,
        })),
      },
    }));
    const w = await windowOn(c.store);
    const read = async (asking?: { passing: Map<string, unknown> }) => {
      const { memory } = (await w.memories.readMemory(ID, asking))!;
      await w.memories.textsOf(ID, memory.rows, undefined, asking);
      return memory;
    };
    const asked = () => w.calls.splice(0).filter((call) => call.call === "get" && /^f/.test(call.key)).map((call) => call.key.split("/")[0]);
    for (let again = 0; again < 2; again++) {
      const asking = { passing: new Map<string, unknown>() };
      const memory = await read(asking);
      expect(asked()).toEqual(["f", "ff", "fs", "fs"]);
      const beside = (changes: object, last: number) => w.memories.settledBeside(ID, memory, changes, last, asking);
      // Nothing changed, and nothing past the end of the story.
      expect(await beside({}, 16)).toBeUndefined();
      expect(await beside({ edits: [{ n: 1, p: 14 }], edit_n: 1 }, 16)).toBeUndefined();
      // A change at 9, or a story that ends at 11, leaves the line at 8; both, the earlier of the two.
      expect((await beside({ edits: [{ n: 1, p: 9 }], edit_n: 1 }, 16))!.memory).toMatchObject({ position: 8, summary: "To 8." });
      expect((await beside({}, 11))!.memory).toMatchObject({ position: 8, summary: "To 8." });
      expect((await beside({ edits: [{ n: 1, p: 5 }], edit_n: 1 }, 11))!.memory).toMatchObject({ position: 0, summary: "" });
      expect((await beside({ edits: [{ n: 1, p: 12 }], edit_n: 1 }, 5))!.memory).toMatchObject({ position: 0, summary: "" });
      expect(asked()).toEqual([]);
    }
    expect(writes(w)).toEqual([]);
    // What the page itself has read is not asked for again, in passing or not.
    await read();
    asked();
    await read({ passing: new Map() });
    expect(asked()).toEqual(["f"]);
  });
});
