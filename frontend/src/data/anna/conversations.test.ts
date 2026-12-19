import { readFileSync } from "node:fs";
import { afterEach, describe, expect, test, vi } from "vitest";
import { openingGreetings, type GreetingCard } from "@/engine";
import type { Memory } from "@/types";
import type { CharacterInput, ConversationPatch, OriginalCard } from "../types";
import { fakePrepare } from "./fake/media";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import { openWindow } from "./fake/window";
import { HALF_CHARACTER } from "./input";
import { sizeOf } from "./kv";
import { MESSAGE_MAX, type Story, type StoredMessage } from "./story";
import type { StoredMemory } from "./memories";

type Hook = (call: Call, key: string) => void | Promise<void>;

/** A window, with its own modules and the calls it made. Opened one after the other, never at once. */
async function windowOn(store: FakeStore) {
  // Put in place for each window: a module replaced once with `vi.mock` outlives `vi.resetModules`.
  vi.doMock("./media", async (real) => ({ ...(await real<object>()), prepare: fakePrepare }));
  const { data, host } = await openWindow(store);
  const kv = await import("./kv");
  const story = await import("./story");
  const calls: { call: Call; key: string }[] = [];
  const w = { data, host, kv, story, calls, before: null as Hook | null, after: null as Hook | null };
  host.beforeCall = async (call, key) => {
    calls.push({ call, key });
    await w.before?.(call, key);
  };
  host.afterCall = async (call, key) => {
    await w.after?.(call, key);
  };
  return w;
}

type Win = Awaited<ReturnType<typeof windowOn>>;

/** The keys this window asked to write or to delete, whether or not the server took it. */
const writes = (w: Win) => w.calls.filter((c) => c.call === "set" || c.call === "delete").map((c) => c.key);

/** The server as a test sees it, with no window in between. */
function server(store: FakeStore) {
  const { storage } = new FakeHost(store);
  const items = async (prefix: string) => {
    const out: { key: string; size_bytes: number }[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await storage.list({ prefix, cursor, limit: 500 });
      out.push(...page.items);
      if (!page.next_cursor) return out;
      cursor = page.next_cursor;
    }
  };
  const keys = async (prefix: string) => (await items(prefix)).map((i) => i.key);
  return {
    value: async <T = Record<string, unknown>>(key: string) => {
      const got = await storage.get({ key });
      return got.exists ? (got.value as T) : null;
    },
    put: (key: string, value: unknown) => storage.set({ key, value }),
    drop: (key: string) => storage.delete({ key }),
    keys,
    /** Every byte kept. */
    size: async () => (await items("")).reduce((sum, item) => sum + item.size_bytes, 0),
    /** What is left but the keys of the opening. */
    left: async () => (await keys("")).filter((key) => !/^(meta|set|dev)\//.test(key)),
  };
}

const fakeClock = () => vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 12, 10) });
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);
const MINUTE = 60_000;

afterEach(() => vi.useRealTimers());

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function card(over: Partial<CharacterInput> = {}): CharacterInput {
  return {
    kind: "character", name: "Vane", tagline: "", description: "", personality: "", scenario: "",
    greeting: "", alternate_greetings: [], example_dialogues: "", system_prompt: "",
    post_history_instructions: "", creator_notes: "", tags: [], creator: "", character_version: "",
    nickname: "", character_note: "", character_note_depth: 4, character_note_role: "system",
    creator_notes_multilingual: {}, card_rules: 2, ...over,
  };
}

const PNG = () => new File(["png"], "a.png", { type: "image/png" });

let next = 0;
/** 32 hex digits, a new one each time. */
const newId = () => (++next).toString(16).padStart(32, "0");

/** A time as the server writes it, `s` seconds after ten. */
const at = (s: number) => new Date(Date.UTC(2026, 10, 12, 10, 0, s)).toISOString().slice(0, 19) + "+00:00";

const start = (w: Win, characterId: string, over: { persona_id?: string | null; client_id?: string; opening?: number } = {}) =>
  w.data.conversations.create({ character_id: characterId, persona_id: null, model_id: null, ...over });

/** A message added to the story, as a turn adds one. */
const say = (w: Win, conversationId: string, text: string, over: Partial<StoredMessage> = {}) => {
  const id = newId();
  return w.story.append(conversationId, {
    id, role: "user", variants: [text], active_index: 0, meta: {}, created_at: at(1), ...over,
  }, id);
};

const missing = (resource: string) => ({ name: "DataError", kind: "not_found", resource });

/** The window dies right after the `n`th write it sends has taken effect. Settled once it has. */
function haltAfter(w: Win, n: number): Promise<void> {
  let seen = 0;
  return new Promise((resolve) => {
    w.after = (call) => {
      if (call !== "set" && call !== "delete") return;
      if (++seen === n) {
        w.host.halt();
        resolve();
      }
    };
  });
}

/** True when the window halted before the work was over; false when it ended first. */
const haltedFirst = (work: Promise<unknown>, halted: Promise<void>) =>
  Promise.race([halted.then(() => true), work.then(() => false)]);

/** A card, and a window that has not done anything yet. */
async function aCard(over: Partial<CharacterInput> = {}) {
  const store = new FakeStore();
  const w = await windowOn(store);
  const made = await w.data.characters.create(card(over));
  return { store, w, id: made.id };
}

describe("conversations, as the server treats them", () => {
  test("a conversation for a card that is not there is not found, as a character, and nothing is written", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await expect(start(w, "a".repeat(32))).rejects.toMatchObject(missing("character"));
    await expect(start(w, "x/y")).rejects.toMatchObject(missing("character"));
    expect(await server(store).keys("c/")).toEqual([]);
    expect(await server(store).keys("f/")).toEqual([]);
  });

  test("a conversation keeps the persona it was given, or the default one, and none when neither is there", async () => {
    const { w, id } = await aCard();
    const first = await w.data.personas.create({ name: "Ada", description: "", is_default: false });
    const second = await w.data.personas.create({ name: "Bea", description: "", is_default: false });
    expect((await start(w, id, { persona_id: second.id })).persona_id).toBe(second.id);
    // The first persona ever made is the default.
    expect((await start(w, id)).persona_id).toBe(first.id);
    expect((await start(w, id, { persona_id: "b".repeat(32) })).persona_id).toBe(first.id);
    await w.data.personas.update(first.id, { is_default: false });
    const none = await start(w, id);
    expect(none.persona_id).toBeNull();
    // The host's model is not chosen here: no AI, none lost, and nothing of a connection.
    expect(none).toMatchObject({ model_id: null, model_lost: null });
    expect(none).not.toHaveProperty("connection_id");
  });

  test("the greeting and its alternates, blank ones dropped and the names put in, make one message at position 0", async () => {
    const { w, id } = await aCard({
      name: "Vane", greeting: "Hi {{user}}, I am {{ CHAR }}.", alternate_greetings: ["  \n", "Hey {{User}}."],
    });
    const ada = await w.data.personas.create({ name: "Ada", description: "", is_default: false });
    const made = await start(w, id, { persona_id: ada.id });
    expect(made.messages).toHaveLength(1);
    expect(made.messages![0]).toMatchObject({
      role: "assistant", variants: ["Hi Ada, I am Vane.", "Hey Ada."], active_index: 0, position: 0,
      meta: { greeting: true }, content: "Hi Ada, I am Vane.", conversation_id: made.id,
    });
    await w.data.personas.update(ada.id, { is_default: false });
    expect((await start(w, id)).messages![0].variants).toEqual(["Hi User, I am Vane.", "Hey User."]);
    const blank = await aCard({ greeting: " ", alternate_greetings: ["\t"] });
    expect((await start(blank.w, blank.id)).messages).toEqual([]);
  });

  // The server's answers (backend/tests/cases/greetings.json), played through the page's own
  // creation: a card made with the case's fields, opened under a persona of the case's name.
  const greetingCases = (JSON.parse(readFileSync(new URL("../../../../backend/tests/cases/greetings.json", import.meta.url), "utf8")) as {
    cases: { name: string; input: { character: GreetingCard; persona_name: string | null; convo_id: string }; expected: string[] }[];
  }).cases;

  for (const c of greetingCases) {
    test(`a new conversation opens on the greetings the server would give it: ${c.name}`, async () => {
      const { character, persona_name: personaName } = c.input;
      const { w, id } = await aCard({
        name: character.name ?? "", nickname: character.nickname ?? "", greeting: character.greeting ?? "",
        alternate_greetings: character.alternate_greetings ?? [], card_rules: character.card_rules ?? 1,
      });
      // A persona needs a name: one asked with none is the same as no persona.
      const persona = personaName ? await w.data.personas.create({ name: personaName, description: "", is_default: false }) : null;
      const made = await start(w, id, { persona_id: persona?.id ?? null });
      const shown = made.messages!.flatMap((m) => m.variants);
      // A choice is drawn from the conversation's own id, as the server draws it, so a case that
      // draws one is compared with what that id gives; the others with what the server answered.
      expect(shown).toEqual(openingGreetings(character, personaName, made.id));
      if (!/\{\{\s*(random|pick|roll)/.test(JSON.stringify(character))) expect(shown).toEqual(c.expected);
    });
  }

  test("a conversation starts on the opening it was started from", async () => {
    const { w, id } = await aCard({ greeting: "*She stirs.* Hello {{user}}.", alternate_greetings: ["", "The lamp is lit.", "Rain."] });
    const started = async (asked: { opening?: number } = {}) => {
      const [first] = (await start(w, id, asked)).messages!;
      expect(first.variants).toEqual(["*She stirs.* Hello User.", "The lamp is lit.", "Rain."]);
      return [first.active_index, first.content];
    };
    // Its rank on the card, the blank one counted: the blank one is no version of the message.
    expect(await started({ opening: 2 })).toEqual([1, "The lamp is lit."]);
    expect(await started({ opening: 3 })).toEqual([2, "Rain."]);
    expect(await started({ opening: 0 })).toEqual([0, "*She stirs.* Hello User."]);
    // Nothing asked, a blank opening, or one the card does not have: the first.
    for (const asked of [{}, { opening: 1 }, { opening: 9 }, { opening: -1 }]) {
      expect(await started(asked), JSON.stringify(asked)).toEqual([0, "*She stirs.* Hello User."]);
    }
  });

  test("the opening it starts on is the one kept in the message when the card and the story keep their greetings apart", async () => {
    const greeting = (letter: string) => `${letter} `.padEnd(80_000, letter);
    const { store, w, id } = await aCard({ greeting: greeting("A"), alternate_greetings: ["B", "C", "D"].map(greeting) });
    expect(await server(store).keys(`greet/${id}/`)).not.toEqual([]);
    const made = await start(w, id, { opening: 2 });
    const [first] = made.messages!;
    expect([first.active_index, first.content]).toEqual([2, greeting("C")]);
    // The others beside it, whole, and one of them apart: the four do not fit in one message.
    expect((await server(store).keys(`v/${made.id}/`)).length).toBeGreaterThan(0);
    const whole = await w.story.readWhole(made.id);
    expect(whole!.messages[0].variants).toEqual(["A", "B", "C", "D"].map(greeting));
    expect((await w.data.messages.update(first.id, { active_index: 0 })).content).toBe(greeting("A"));
  });

  test("a conversation starts with an empty title, summary and author note", async () => {
    const { w, id } = await aCard();
    const made = await start(w, id);
    expect(made).toMatchObject({ title: "", summary: "", author_note: "", forked_from: null, wallpaper_url: null });
    expect(made.wallpaper_opacity).toBe(0.25);
  });

  test("the list carries the count of messages, the time of the last, and the card, newest first", async () => {
    fakeClock();
    const { w, id } = await aCard({ name: "Ren" });
    const other = await w.data.characters.create(card({ name: "Other" }));
    const a = await start(w, id);
    pass(1_000);
    const b = await start(w, id);
    pass(1_000);
    const c = await start(w, id);
    pass(1_000);
    const elsewhere = await start(w, other.id);
    await say(w, a.id, "first", { created_at: at(30) });
    // Without messages, a conversation is placed by its last change.
    pass(10_000);
    await w.data.conversations.update(c.id, { title: "Renamed" });
    const listed = await w.data.conversations.list({ character_id: id });
    expect(listed.map((x) => x.id)).toEqual([a.id, c.id, b.id]);
    expect(listed[0]).toMatchObject({
      message_count: 1, last_message_at: at(30), summary: "", model_id: null, model_lost: null, character_id: id,
    });
    expect(listed[0].character).toMatchObject({ id, name: "Ren" });
    expect(listed[1]).toMatchObject({ message_count: 0, last_message_at: null, title: "Renamed" });
    // With messages, a change of its fields does not move it up.
    await w.data.conversations.update(b.id, { title: "Later" });
    await say(w, b.id, "x", { created_at: at(5) });
    pass(100_000);
    await w.data.conversations.update(a.id, { title: "Renamed too" });
    expect((await w.data.conversations.list({ character_id: id })).map((x) => x.id)).toEqual([a.id, c.id, b.id]);
    expect((await w.data.conversations.list()).map((x) => x.id)).toContain(elsewhere.id);
  });

  /** The reply at 1 of `convo` written again, or carried on, by the turn's own write. */
  const writtenAgain = (w: Win, convo: string, reply: string, s: number, how: { continues?: boolean; whole?: boolean } = {}) =>
    w.story.writeVersion(convo, {
      key: newId(), target: { id: reply, at: 1, index: 0 }, continues: how.continues ?? false, now: at(s),
      reply: { body: " *She smiles.*", ending: how.whole === false ? null : {}, atCeiling: false, sent: null, cut: null },
    });

  test("a reply written again or carried on moves its conversation up", async () => {
    fakeClock();
    const { w, id } = await aCard({ greeting: "Hello." });
    const first = await start(w, id);
    const second = await start(w, id);
    const ofFirst = await say(w, first.id, "*She nods.*", { role: "assistant", created_at: at(1) });
    const ofSecond = await say(w, second.id, "*She nods.*", { role: "assistant", created_at: at(2) });
    const listed = async () => {
      const list = await w.data.conversations.list();
      return { order: list.map((c) => (c.id === first.id ? "first" : "second")), at: list[0].active_at };
    };
    expect(await listed()).toEqual({ order: ["second", "first"], at: at(2) });

    // One cut short is no whole reply: it moves nothing.
    await writtenAgain(w, first.id, ofFirst.id, 10, { whole: false });
    expect(await listed()).toEqual({ order: ["second", "first"], at: at(2) });

    await writtenAgain(w, first.id, ofFirst.id, 20);
    expect(await listed()).toEqual({ order: ["first", "second"], at: at(20) });
    await writtenAgain(w, second.id, ofSecond.id, 30, { continues: true });
    expect(await listed()).toEqual({ order: ["second", "first"], at: at(30) });

    // The message keeps the date it was first written on, and a change of the fields moves nothing.
    pass(100_000);
    await w.data.conversations.update(first.id, { title: "Renamed" });
    expect(await listed()).toEqual({ order: ["second", "first"], at: at(30) });
    expect((await w.data.conversations.list())[0].last_message_at).toBe(at(2));
    // A branch is of the moment it was made: no reply was written again in it.
    const branch = await w.data.messages.branch(ofSecond.id);
    expect((await w.data.conversations.list()).find((c) => c.id === branch.id)!.active_at).toBe(branch.created_at);
    // That reply deleted since, its conversation is still of the moment it was carried on.
    await w.data.messages.removeFrom(ofSecond.id);
    const left = (await w.data.conversations.list()).find((c) => c.id === second.id)!;
    expect([left.message_count, left.last_message_at, left.active_at]).toEqual([1, second.messages![0].created_at, at(30)]);
  });

  test("each conversation says the moment it is placed by", async () => {
    fakeClock();
    const { w, id } = await aCard({ greeting: "Hello." });
    const made = await start(w, id);
    expect((await w.data.conversations.list())[0].active_at).toBe(made.created_at);
    await say(w, made.id, "one", { created_at: at(7) });
    const [shown] = await w.data.conversations.list();
    expect(shown.active_at).toBe(at(7));
    const [byCard] = await w.data.conversations.list({ character_id: id });
    expect(byCard.active_at).toBe(shown.active_at);
  });

  test("each conversation counts its messages and the facts its panel shows", async () => {
    const { store, w, id } = await aCard({ greeting: "Hello." });
    const told = await start(w, id);
    const other = await start(w, id);
    const facts: Memory[] = [];
    for (const content of ["A.", "B.", "C.", "D."]) facts.push(await w.data.memories.create(told.id, { content }));
    await w.data.memories.remove(facts[0].id);
    // Found out of date, as a pass leaves it.
    const memories = await import("./memories");
    await memories.changeMemory(told.id, async (now) => ({ memory: { ...now, facts: memories.outdate(now.facts, facts[1].id, 0) } }));

    const counts = async (window = w) => new Map((await window.data.conversations.list()).map((c) => [c.id, [c.message_count, c.fact_count]]));
    expect(await counts()).toEqual(new Map([[told.id, [1, 2]], [other.id, [1, 0]]]));
    await w.data.memories.restore!(facts[0].id);
    expect((await counts()).get(told.id)).toEqual([1, 3]);
    // A branch counts its own copies.
    const branch = await w.data.messages.branch(told.messages![0].id);
    expect((await counts()).get(branch.id)).toEqual([1, 3]);

    // However many its memory keeps apart from its root.
    for (let n = 0; n < 20; n++) await w.data.memories.create(other.id, { content: `${n} `.padEnd(1_900, "x") });
    expect((await server(store).value<StoredMemory>(`f/${other.id}`))!.sliced).not.toEqual([]);
    expect((await counts(await windowOn(store))).get(other.id)).toEqual([1, 20]);
  });

  test("a memory that does not say how many facts it holds leaves them out of the list, until it is written again", async () => {
    const { store, w, id } = await aCard({ greeting: "Hello." });
    const made = await start(w, id);
    await w.data.memories.create(made.id, { content: "A." });
    // As it was kept before it said so: the platform wipes what a write does not say again.
    await server(store).put(`f/${made.id}`, (await server(store).value(`f/${made.id}`))!);
    const v = await windowOn(store);
    expect((await v.data.conversations.list())[0]).not.toHaveProperty("fact_count");
    await v.data.memories.create(made.id, { content: "B." });
    expect((await v.data.conversations.list())[0].fact_count).toBe(2);
  });

  test("the list asks for one listing of each kind, however many conversations there are, and reads none of them", async () => {
    const { store, w, id } = await aCard({ greeting: "Hello." });
    for (let n = 0; n < 5; n++) {
      const made = await start(w, id);
      await w.data.memories.create(made.id, { content: "A." });
    }
    const v = await windowOn(store);
    await v.data.conversations.list();
    v.calls.length = 0;
    expect(await v.data.conversations.list()).toHaveLength(5);
    expect(v.calls.map((c) => `${c.call} ${c.key}`).sort()).toEqual(["list c/", "list char/", "list f/", "list per/"]);
  });

  test("a conversation read has its card, its messages or not, its backdrop, its revision and the state of its memory", async () => {
    const { store, w, id } = await aCard({ name: "Ren", greeting: "Hello." });
    const made = await start(w, id);
    const got = await w.data.conversations.get(made.id);
    expect(got.character).toMatchObject({ id, name: "Ren" });
    expect(got.messages!.map((m) => m.content)).toEqual(["Hello."]);
    expect(typeof got.revision).toBe("number");
    expect(got).toMatchObject({ memory_running: false, memory_error: null, wallpaper_url: null, summary: "" });
    expect(got).not.toHaveProperty("incomplete");
    const bare = await w.data.conversations.withoutMessages(made.id);
    expect(bare.messages).toBeUndefined();
    expect(bare.revision).toBe(got.revision);
    await w.kv.idle();
    const memory = (await server(store).value<StoredMemory>(`f/${made.id}`))!;
    await server(store).put(`f/${made.id}`, {
      ...memory, summary: "So far.", running: { since: new Date().toISOString().replace("Z", ""), op: "consolidate", page: "p" },
      failed: { pass: { error: "No model.", kind: "x", operation: "pass" }, last: "pass" },
    });
    expect(await w.data.conversations.get(made.id)).toMatchObject({
      memory_running: true, memory_operation: "consolidate", memory_error: { error: "No model.", kind: "x", operation: "pass" },
      summary: "So far.",
    });
    await expect(w.data.conversations.get("b".repeat(32))).rejects.toMatchObject(missing("conversation"));
    await expect(w.data.conversations.withoutMessages("x/y")).rejects.toMatchObject(missing("conversation"));
  });

  test("a patch changes the title, the author note and the opacity of the backdrop, and always moves the date", async () => {
    fakeClock();
    const { w, id } = await aCard();
    const made = await start(w, id);
    pass(5_000);
    const patched = await w.data.conversations.update(made.id, {
      title: "  Night  ", author_note: "Rain.", wallpaper_opacity: 0.5,
    });
    expect(patched).toMatchObject({ title: "  Night  ", author_note: "Rain.", wallpaper_opacity: 0.5, model_id: null });
    expect(patched).not.toHaveProperty("connection_id");
    expect(patched.updated_at > made.updated_at).toBe(true);
    pass(5_000);
    const empty = await w.data.conversations.update(made.id, {});
    expect(empty.updated_at > patched.updated_at).toBe(true);
    expect(empty.title).toBe("  Night  ");
    w.calls.length = 0;
    for (const opacity of [1.5, -0.1, NaN]) {
      await expect(w.data.conversations.update(made.id, { wallpaper_opacity: opacity }), String(opacity))
        .rejects.toMatchObject({ name: "DataError", status: 422 });
    }
    await expect(w.data.conversations.update(made.id, { title: 3 as unknown as string }))
      .rejects.toMatchObject({ name: "DataError", status: 422 });
    expect(writes(w)).toEqual([]);
    await expect(w.data.conversations.update("b".repeat(32), { title: "x" })).rejects.toMatchObject(missing("conversation"));
  });

  test("a backdrop sent is kept and read back, cleared it reads null, and its opacity starts at 0.25", async () => {
    fakeClock();
    const { store, w, id } = await aCard();
    const made = await start(w, id);
    pass(5_000);
    const set = await w.data.conversations.setWallpaper(made.id, PNG());
    expect(set.wallpaper_url).toMatch(/^data:image\/webp;base64,/);
    expect(set.wallpaper_opacity).toBe(0.25);
    expect(set.updated_at > made.updated_at).toBe(true);
    const [first] = await server(store).keys("media/");
    const again = await w.data.conversations.setWallpaper(made.id, PNG());
    expect(again.wallpaper_url).not.toBeNull();
    await w.kv.idle();
    const [second] = await server(store).keys("media/");
    expect(second).not.toBe(first);
    pass(5_000);
    const cleared = await w.data.conversations.clearWallpaper(made.id);
    expect(cleared.wallpaper_url).toBeNull();
    expect(cleared.updated_at > again.updated_at).toBe(true);
    await w.kv.idle();
    expect(await server(store).keys("media/")).toEqual([]);
    expect((await w.data.conversations.get(made.id)).wallpaper_url).toBeNull();
  });

  test("a backdrop sent to a conversation that is gone writes nothing", async () => {
    const { store, w, id } = await aCard();
    const made = await start(w, id);
    const v = await windowOn(store);
    await v.data.conversations.remove(made.id);
    await v.kv.idle();
    await w.kv.idle();
    w.calls.length = 0;
    for (const gone of ["b".repeat(32), made.id]) {
      await expect(w.data.conversations.setWallpaper(gone, PNG()), gone).rejects.toMatchObject(missing("conversation"));
      await expect(w.data.conversations.clearWallpaper(gone), gone).rejects.toMatchObject(missing("conversation"));
    }
    await w.kv.idle();
    expect(w.calls.filter((c) => c.call === "set")).toEqual([]);
    expect(await server(store).keys("media/")).toEqual([]);
  });

  test("a conversation opened within a time, or until it is called off, waits no longer for its images", async () => {
    const { store, w, id } = await aCard();
    await w.data.characters.uploadAvatar(id, PNG());
    const made = await start(w, id);
    await w.data.conversations.setWallpaper(made.id, PNG());
    await w.kv.idle();
    const portrait = `media/${(await server(store).value<{ avatar: { media: string } }>(`char/${id}`))!.avatar.media}`;
    for (const stalled of ["portrait", "backdrop"]) {
      // One image never answers: the portrait of the card, then the backdrop.
      const releases: (() => void)[] = [];
      w.before = (call, key) => {
        if (call !== "get" || !key.startsWith("media/")) return;
        if ((stalled === "portrait") !== (key === portrait)) return;
        return new Promise<void>((resolve) => releases.push(resolve));
      };
      await expect(w.data.conversations.get(made.id, { within: 50 }), stalled)
        .rejects.toMatchObject({ name: "DataError", kind: "network" });
      const calledOff = new AbortController();
      const opening = w.data.conversations.withoutMessages(made.id, { signal: calledOff.signal });
      await wait(20);
      calledOff.abort(new Error("Called off."));
      await expect(opening, stalled).rejects.toThrow("Called off.");
      expect(releases.length, stalled).toBeGreaterThan(0);
      w.before = null;
      for (const release of releases) release();
    }
    await w.kv.idle();
  });

  test("a client_id empty or longer than 64 characters is refused before anything is read", async () => {
    const { store, w, id } = await aCard({ greeting: "Hello." });
    const made = await start(w, id);
    const greeting = made.messages![0].id;
    await w.kv.idle();
    w.calls.length = 0;
    const empty = { name: "DataError", status: 422, message: "String should have at least 1 character" };
    const long = { name: "DataError", status: 422, message: "String should have at most 64 characters" };
    await expect(start(w, id, { client_id: "" })).rejects.toMatchObject(empty);
    await expect(start(w, id, { client_id: "k".repeat(65) })).rejects.toMatchObject(long);
    await expect(w.data.messages.branch(greeting, "")).rejects.toMatchObject(empty);
    await expect(w.data.messages.branch(greeting, "k".repeat(65))).rejects.toMatchObject(long);
    expect(w.calls).toEqual([]);
    expect(await server(store).keys("c/")).toEqual([`c/${made.id}`]);
    // 64 characters, counted as Python counts them, are taken.
    const made64 = await start(w, id, { client_id: String.fromCodePoint(0x1f600).repeat(64) });
    expect(made64.id).not.toBe(made.id);
  });

  test("the revision changes with every message added, changed or taken away", async () => {
    const { w, id } = await aCard({ greeting: "Hello." });
    const made = await start(w, id);
    const revisions = [made.revision];
    const added = await say(w, made.id, "one");
    revisions.push((await w.data.conversations.get(made.id)).revision);
    await w.data.messages.update(added.id, { content: "One." });
    revisions.push((await w.data.conversations.get(made.id)).revision);
    await w.data.messages.removeFrom(added.id);
    revisions.push((await w.data.conversations.get(made.id)).revision);
    expect(new Set(revisions).size).toBe(4);
  });

  test("a conversation deleted takes its messages, its memory and its summaries with it", async () => {
    const { store, w, id } = await aCard({ greeting: "Hello." });
    const made = await start(w, id);
    for (let i = 0; i < 3; i++) await say(w, made.id, String(i).repeat(70_000));
    await w.data.conversations.update(made.id, { summary: "So far." });
    await w.data.conversations.setWallpaper(made.id, PNG());
    expect(await server(store).keys(`m/${made.id}/`)).not.toEqual([]);
    expect(await server(store).keys(`fs/${made.id}/`)).not.toEqual([]);
    await w.data.conversations.remove(made.id);
    expect(await server(store).keys("c/")).toEqual([]);
    await w.kv.idle();
    expect((await server(store).left()).filter((key) => !key.startsWith("char/"))).toEqual([]);
    await expect(w.data.conversations.remove(made.id)).rejects.toMatchObject(missing("conversation"));
    await expect(w.data.conversations.get(made.id)).rejects.toMatchObject(missing("conversation"));
  });

  test("asked twice with one client_id, a conversation is made once, even after its first answer was lost", async () => {
    const { store, w, id } = await aCard({ greeting: "Hello." });
    let lost = false;
    w.before = (call, key) => {
      if (call === "set" && key.startsWith("c/") && !lost) {
        lost = true;
        w.host.failNext("set", "transport", { applied: true });
      }
    };
    const [one, two] = await Promise.all([start(w, id, { client_id: "k1" }), start(w, id, { client_id: "k1" })]);
    expect(lost).toBe(true);
    expect(two.id).toBe(one.id);
    expect((await start(w, id, { client_id: "k1" })).id).toBe(one.id);
    const v = await windowOn(store);
    expect((await start(v, id, { client_id: "k1" })).id).toBe(one.id);
    expect(await server(store).keys("c/")).toEqual([`c/${one.id}`]);
    expect(await server(store).keys("f/")).toEqual([`f/${one.id}`]);
    expect((await start(v, id, { client_id: "k2" })).id).not.toBe(one.id);
  });

  test("a conversation made for a card without greeting has an empty story, and two windows adding its first message keep both", async () => {
    const { store, w, id } = await aCard();
    const made = await start(w, id);
    expect(made.messages).toEqual([]);
    const v = await windowOn(store);
    await v.data.conversations.get(made.id);
    await Promise.all([say(w, made.id, "from w"), say(v, made.id, "from v")]);
    const read = await w.data.conversations.get(made.id);
    expect(read.messages!.map((m) => m.position)).toEqual([0, 1]);
    expect(read.messages!.map((m) => m.content).sort()).toEqual(["from v", "from w"]);
  });

  test("a card with 150 KB of greetings opens a conversation", async () => {
    const { w, id } = await aCard({ greeting: "g".repeat(70_000), alternate_greetings: ["h".repeat(79_000)] });
    const made = await start(w, id);
    expect(made.messages![0].variants.map((v) => v.length)).toEqual([70_000, 79_000]);
    expect((await w.data.conversations.get(made.id)).messages![0].variants.map((v) => v.length)).toEqual([70_000, 79_000]);
  });

  test("greetings that grow past 200 KB once the names are put in are all kept, those the message cannot hold apart", async () => {
    const name = "N".repeat(20);
    const greeting = (letter: string) => `${letter} ${"{{char}} ".repeat(4_000)}`;
    const { w, id } = await aCard({ name, greeting: greeting("A"), alternate_greetings: ["B", "C", "D"].map(greeting) });
    const made = await start(w, id);
    const [first] = made.messages!;
    expect(first.variants).toHaveLength(4);
    expect(first.variants[0]).toBe(`A ${`${name} `.repeat(4_000)}`);
    const { content, conversation_id, ...kept } = first;
    void content;
    void conversation_id;
    expect(sizeOf(kept)).toBeLessThanOrEqual(MESSAGE_MAX);
    const story = await import("./story");
    const whole = await story.readWhole(made.id);
    expect(whole!.messages[0].variants.map((v) => v[0])).toEqual(["A", "B", "C", "D"]);
    expect((await w.data.messages.update(first.id, { active_index: 3 })).content).toBe(`D ${`${name} `.repeat(4_000)}`);
  });

  test("a title with a lone surrogate is refused, and nothing is written", async () => {
    const { w, id } = await aCard();
    const made = await start(w, id);
    w.calls.length = 0;
    const half = { name: "DataError", status: 422, message: HALF_CHARACTER };
    await expect(w.data.conversations.update(made.id, { title: "a\ud800" })).rejects.toMatchObject(half);
    await expect(w.data.conversations.update(made.id, { author_note: "\udc00" })).rejects.toMatchObject(half);
    await expect(w.data.conversations.update(made.id, { summary: "x\ud83d" })).rejects.toMatchObject(half);
    await expect(start(w, id, { client_id: "\ud800" })).rejects.toMatchObject(half);
    expect(writes(w)).toEqual([]);
    expect((await w.data.conversations.get(made.id)).title).toBe("");
  });

  test("a patch of the summary alone moves the date only when the summary was saved", async () => {
    fakeClock();
    const { store, w, id } = await aCard();
    const made = await start(w, id);
    pass(5_000);
    const saved = await w.data.conversations.update(made.id, { summary: "So far." });
    expect(saved.summary).toBe("So far.");
    expect(saved.updated_at > made.updated_at).toBe(true);
    // A memory taken away by hand, which nothing of this edition does: the summary cannot be saved.
    // Once a read has stopped mending it.
    await w.kv.idle();
    await server(store).drop(`f/${made.id}`);
    pass(5_000);
    await expect(w.data.conversations.update(made.id, { summary: "Other." })).rejects.toMatchObject(missing("conversation"));
    const after = await server(store).value<Story>(`c/${made.id}`);
    expect(after!.updated_at).toBe(saved.updated_at);
  });

  test("a conversation read back always has its summary and its author note", async () => {
    const { store, w, id } = await aCard();
    const made = await start(w, id);
    await w.kv.idle();
    const root = (await server(store).value<Record<string, unknown>>(`c/${made.id}`))!;
    delete root.author_note;
    await server(store).put(`c/${made.id}`, root);
    await server(store).drop(`f/${made.id}`);
    const v = await windowOn(store);
    const got = await v.data.conversations.get(made.id);
    expect(got.author_note).toBe("");
    expect(got.summary).toBe("");
    const [listed] = await v.data.conversations.list();
    expect(listed.summary).toBe("");
    // A conversation always has its memory: one a reader found missing is mended.
    await v.kv.idle();
    expect(await server(store).value(`f/${made.id}`)).not.toBeNull();
  });
});

describe("the persona a conversation is played as", () => {
  /** Two personas, the first marked, and a conversation started as it. */
  async function played() {
    const { store, w, id } = await aCard({ greeting: "Hello {{user}}." });
    const alex = await w.data.personas.create({ name: "Alex", description: "", is_default: true });
    const morgan = await w.data.personas.create({ name: "Morgan", description: "", is_default: false });
    const made = await start(w, id);
    expect(made.persona_id).toBe(alex.id);
    const prompt = await import("./prompt");
    /** The name the next prompt gives the person. */
    const named = async () => prompt.names(await prompt.readInputs(made.id)).user;
    return { store, w, alex, morgan, convo: made.id, named };
  }

  test("a conversation played as another persona names it from the next reply", async () => {
    const { w, morgan, convo, named } = await played();
    expect((await w.data.conversations.update(convo, { persona_id: morgan.id })).persona_id).toBe(morgan.id);
    expect(await named()).toBe("Morgan");
    expect((await w.data.conversations.list())[0].persona_id).toBe(morgan.id);
    // What is written keeps the name it was written with.
    expect((await w.data.conversations.get(convo)).messages![0].content).toBe("Hello Alex.");
  });

  test("no persona asked for on purpose plays as user when none is marked", async () => {
    const { w, alex, convo, named } = await played();
    await w.data.personas.update(alex.id, { is_default: false });
    expect((await w.data.conversations.update(convo, { persona_id: null })).persona_id).toBeNull();
    expect(await named()).toBe("User");
  });

  test("a change that does not name the persona leaves it", async () => {
    const { w, alex, convo } = await played();
    expect(await w.data.conversations.update(convo, { title: "Crypt run" })).toMatchObject({ persona_id: alex.id, title: "Crypt run" });
    expect((await w.data.conversations.update(convo, { title: "Again", persona_id: undefined })).persona_id).toBe(alex.id);
  });

  test("a persona that is not there is refused and nothing is written", async () => {
    const { w, alex, convo } = await played();
    w.calls.length = 0;
    for (const gone of ["b".repeat(32), "gone"]) {
      await expect(w.data.conversations.update(convo, { persona_id: gone, title: "Crypt run", summary: "They met." }), gone)
        .rejects.toMatchObject({ ...missing("persona"), status: 404, message: "Persona not found." });
      // A conversation that is not there either is what is told, as the server looks for it first.
      await expect(w.data.conversations.update("c".repeat(32), { persona_id: gone })).rejects.toMatchObject(missing("conversation"));
    }
    expect(writes(w)).toEqual([]);
    expect(await w.data.conversations.get(convo)).toMatchObject({ persona_id: alex.id, title: "", summary: "" });
  });

  test("a persona deleted while the change is made is not written", async () => {
    const { store, w, alex, morgan, convo } = await played();
    let looked = 0;
    w.after = async (call, key) => {
      // Deleted by another window between the first look and the write.
      if (call === "list" && key === `per/${morgan.id}` && ++looked === 1) await server(store).drop(key);
    };
    await expect(w.data.conversations.update(convo, { persona_id: morgan.id, title: "Crypt run" })).rejects.toMatchObject(missing("persona"));
    expect(looked).toBeGreaterThan(1);
    w.after = null;
    expect(await w.data.conversations.get(convo)).toMatchObject({ persona_id: alex.id, title: "" });
  });
});

// Until this edition keeps one, what a conversation says of its AI is read from what is kept
// (provisional.test.ts), and asking to change it is refused by name. Its way: ways.test.ts.
describe("what a conversation does not keep yet", () => {
  const notYet = { name: "DataError", kind: "unavailable" };

  test("a patch that changes the AI is refused as unavailable, and nothing is written", async () => {
    const { w, id } = await aCard();
    const made = await start(w, id);
    const asks: [string, ConversationPatch][] = [
      ["model_id", { model_id: "e".repeat(32) }],
      ["model_lost_seen", { model_lost_seen: true }],
      ["with a way", { model_id: "e".repeat(32), play_style: "light" }],
    ];
    await w.kv.idle();
    w.calls.length = 0;
    for (const [label, ask] of asks) {
      await expect(w.data.conversations.update(made.id, { title: "x", ...ask }), label).rejects.toMatchObject(notYet);
    }
    expect(writes(w)).toEqual([]);
    expect((await w.data.conversations.get(made.id)).title).toBe("");
  });

  // The host provides the model: nothing of an AI is kept, and every read says none.
  test("a conversation from anna has no ai of its own", async () => {
    const { store, w, id } = await aCard();
    const made = await start(w, id);
    const reads = [
      made,
      await w.data.conversations.get(made.id),
      (await w.data.conversations.list({ character_id: id }))[0],
      await w.data.conversations.update(made.id, { title: "Night" }),
    ];
    for (const read of reads) {
      expect(read).toMatchObject({ model_id: null, model_lost: null });
      expect(read).not.toHaveProperty("connection_id");
    }
    const before = await w.data.conversations.get(made.id);
    await expect(w.data.conversations.update(made.id, { model_id: "e".repeat(32) })).rejects.toMatchObject(notYet);
    expect(await w.data.conversations.get(made.id)).toEqual(before);
    for (const key of await server(store).keys("")) {
      expect(JSON.stringify(await server(store).value(key)), key).not.toMatch(/"(connection_id|model_id|model_lost)"/);
    }
  });

  test("a conversation asked for with an AI is refused as unavailable, and nothing is written", async () => {
    const { w, id } = await aCard();
    await w.kv.idle();
    w.calls.length = 0;
    await expect(w.data.conversations.create({ character_id: id, persona_id: null, model_id: "e".repeat(32) }))
      .rejects.toMatchObject(notYet);
    await expect(w.data.conversations.create({ character_id: id, persona_id: null, model_id: "e".repeat(32), play_style: "light" }))
      .rejects.toMatchObject(notYet);
    expect(writes(w)).toEqual([]);
  });
});

// The names and the values of backend/tests/test_backdrop.py, on the fake host.
describe("a conversation's own backdrop", () => {
  const patch = (w: Win, id: string, changes: ConversationPatch) => w.data.conversations.update(id, changes);
  const upload = (w: Win, id: string) => w.data.conversations.setWallpaper(id, PNG());
  const stored = async (store: FakeStore, id: string) => (await server(store).value<Story>(`c/${id}`))!;

  test("a new conversation shows the character's picture", async () => {
    const { w, id } = await aCard();
    const convo = await start(w, id);
    expect(convo.backdrop).toBe("auto");
    expect(convo.backdrop_strength).toBeNull();
  });

  test("choosing a backdrop resets its strength", async () => {
    const { w, id } = await aCard();
    const convo = (await start(w, id)).id;
    await patch(w, convo, { backdrop_strength: 0.4 });
    const now = await patch(w, convo, { backdrop: "none" });
    expect(now.backdrop_strength).toBeNull();
    expect(now.wallpaper_opacity).toBe(0.25);

    expect((await upload(w, convo)).backdrop_strength).toBe(0.25);
    await patch(w, convo, { backdrop_strength: 0.8 });
    expect((await patch(w, convo, { backdrop: "auto" })).backdrop_strength).toBeNull();
    // The portrait's own strength is not the one the chosen picture is shown at.
    expect((await patch(w, convo, { backdrop_strength: 0.35 })).wallpaper_opacity).toBe(0.8);
    expect((await patch(w, convo, { backdrop: "image" })).backdrop_strength).toBe(0.8);

    await patch(w, convo, { backdrop_strength: 0.7 });
    // Choosing what is already chosen changes nothing.
    expect((await patch(w, convo, { backdrop: "image" })).backdrop_strength).toBe(0.7);
    expect((await patch(w, convo, { backdrop: "none", backdrop_strength: 0.6 })).backdrop_strength).toBe(0.6);

    // The same choice again leaves a strength apart from the picture's as it is.
    await patch(w, convo, { backdrop: "image" });
    await patch(w, convo, { backdrop_strength: null });
    expect((await patch(w, convo, { backdrop: "image" })).backdrop_strength).toBeNull();
    await patch(w, convo, { backdrop: "auto", backdrop_strength: 0.35 });
    expect((await patch(w, convo, { backdrop: "auto" })).backdrop_strength).toBe(0.35);
  });

  test("an image backdrop needs a wallpaper", async () => {
    const { w, id } = await aCard();
    const convo = (await start(w, id)).id;
    await patch(w, convo, { backdrop_strength: 0.4 });
    const before = await w.data.conversations.withoutMessages(convo);
    await w.kv.idle();
    w.calls.length = 0;
    // What else the request carries is not written either.
    await expect(patch(w, convo, { backdrop: "image", summary: "Kept?" }))
      .rejects.toMatchObject({ name: "DataError", kind: "no_wallpaper", status: 409 });
    expect(writes(w)).toEqual([]);
    expect(await w.data.conversations.withoutMessages(convo)).toEqual(before);
  });

  test("a wallpaper removed by another window while an image backdrop is asked for is checked again where it is written", async () => {
    const { store, w, id } = await aCard();
    const convo = (await start(w, id)).id;
    await upload(w, convo);
    await patch(w, convo, { backdrop: "none" });
    const v = await windowOn(store);
    await w.kv.idle();
    let cleared = false;
    // Once the check made before anything is written has read the wallpaper, and before the write.
    w.after = async (call, key) => {
      if (call !== "get" || key !== `c/${convo}` || cleared) return;
      cleared = true;
      await v.data.conversations.clearWallpaper(convo);
    };
    await expect(patch(w, convo, { backdrop: "image" }))
      .rejects.toMatchObject({ name: "DataError", kind: "no_wallpaper", status: 409 });
    expect(cleared).toBe(true);
    const root = await stored(store, convo);
    expect([root.backdrop, root.wallpaper]).toEqual(["auto", null]);
  });

  test("a summary not saved does not keep the backdrop sent with it from being written", async () => {
    const { store, w, id } = await aCard();
    const made = await start(w, id);
    // A memory taken away by hand, as above: the summary cannot be saved.
    await w.kv.idle();
    await server(store).drop(`f/${made.id}`);
    await expect(patch(w, made.id, { summary: "Other.", backdrop: "none" })).rejects.toMatchObject(missing("conversation"));
    expect((await stored(store, made.id)).backdrop).toBe("none");
  });

  test("a strength of null follows the device again", async () => {
    const { store, w, id } = await aCard();
    const convo = (await start(w, id)).id;
    await patch(w, convo, { backdrop_strength: 0.35 });
    expect((await stored(store, convo)).backdrop_strength).toBe(0.35);
    expect((await patch(w, convo, { backdrop_strength: null })).backdrop_strength).toBeNull();
    expect((await stored(store, convo)).backdrop_strength).toBeNull();
  });

  test("a page from before sets the strength it sees", async () => {
    const { w, id } = await aCard();
    const convo = (await start(w, id)).id;
    await upload(w, convo);
    const now = await patch(w, convo, { wallpaper_opacity: 0.5 });
    expect(now.backdrop_strength).toBe(0.5);
    expect(now.wallpaper_opacity).toBe(0.5);
  });

  test("a strength is also written where the previous version reads it", async () => {
    const { store, w, id } = await aCard();
    const convo = (await start(w, id)).id;
    await upload(w, convo);
    await patch(w, convo, { backdrop_strength: 0.3 });
    expect((await stored(store, convo)).wallpaper_opacity).toBe(0.3);
  });

  test("a request with both strengths writes each as sent", async () => {
    const { w, id } = await aCard();
    const convo = (await start(w, id)).id;
    await upload(w, convo);
    const now = await patch(w, convo, { backdrop_strength: 0.9, wallpaper_opacity: 0.3 });
    expect([now.backdrop_strength, now.wallpaper_opacity]).toEqual([0.9, 0.3]);
  });

  test("uploading and removing a wallpaper", async () => {
    const { w, id } = await aCard();
    const convo = (await start(w, id)).id;
    const sent = await upload(w, convo);
    expect([sent.backdrop, sent.backdrop_strength]).toEqual(["image", 0.25]);

    await patch(w, convo, { backdrop_strength: 0.7 });
    const replaced = await upload(w, convo);
    expect([replaced.backdrop, replaced.backdrop_strength]).toEqual(["image", 0.7]);

    const removed = await w.data.conversations.clearWallpaper(convo);
    expect([removed.backdrop, removed.backdrop_strength]).toEqual(["auto", null]);
    expect(removed.wallpaper_url).toBeNull();

    // A new file is a new picture: it starts low, whatever the one before was shown at.
    await upload(w, convo);
    await patch(w, convo, { backdrop_strength: 0.8 });
    await w.data.conversations.clearWallpaper(convo);
    const again = await upload(w, convo);
    expect([again.backdrop_strength, again.wallpaper_opacity]).toEqual([0.25, 0.25]);

    await patch(w, convo, { backdrop: "none", backdrop_strength: 0.6 });
    const last = await upload(w, convo);
    expect([last.backdrop, last.backdrop_strength]).toEqual(["image", 0.25]);

    // Removed while the portrait is shown at its own strength: that strength goes too.
    await patch(w, convo, { backdrop: "auto", backdrop_strength: 0.35 });
    const gone = await w.data.conversations.clearWallpaper(convo);
    expect([gone.backdrop, gone.backdrop_strength]).toEqual(["auto", null]);
  });

  test("a branch keeps its backdrop", async () => {
    const { w, id } = await aCard({ greeting: "Hello." });
    const convo = (await start(w, id)).id;
    await patch(w, convo, { backdrop: "none", backdrop_strength: 0.4 });
    const source = await w.data.conversations.get(convo);
    const branch = await w.data.messages.branch(source.messages!.at(-1)!.id);
    expect([branch.backdrop, branch.backdrop_strength]).toEqual(["none", 0.4]);
  });

  test("a branch whose source's picture is gone shows the character's", async () => {
    const { store, w, id } = await aCard({ greeting: "Hello." });
    const convo = (await start(w, id)).id;
    await upload(w, convo);
    await patch(w, convo, { backdrop_strength: 0.6 });
    await server(store).drop(`media/${(await stored(store, convo)).wallpaper!.media}`);
    const source = await w.data.conversations.get(convo);
    const branch = await w.data.messages.branch(source.messages![0].id);
    expect([branch.backdrop, branch.backdrop_strength, branch.wallpaper_url]).toEqual(["auto", null, null]);
  });

  test("a strength out of bounds is refused", async () => {
    const { w, id } = await aCard();
    const convo = (await start(w, id)).id;
    await w.kv.idle();
    w.calls.length = 0;
    for (const value of [1.2, -0.1]) {
      await expect(patch(w, convo, { backdrop_strength: value }), String(value)).rejects.toMatchObject({ status: 422 });
    }
    await expect(patch(w, convo, { backdrop: "mist" as "none" })).rejects.toMatchObject({ status: 422 });
    expect(writes(w)).toEqual([]);
  });

  test("the list says each conversation's backdrop and strength", async () => {
    const { w, id } = await aCard();
    const plain = (await start(w, id)).id;
    const pictured = (await start(w, id)).id;
    await upload(w, pictured);
    await patch(w, pictured, { backdrop_strength: 0.6 });
    await patch(w, plain, { backdrop: "none", backdrop_strength: 0.3 });
    const listed = new Map((await w.data.conversations.list()).map((c) => [c.id, [c.backdrop, c.backdrop_strength]]));
    expect(listed.get(pictured)).toEqual(["image", 0.6]);
    expect(listed.get(plain)).toEqual(["none", 0.3]);
  });

  test("the update keeps every wallpaper and its strength", async () => {
    // Conversations kept before backdrops: a root and a line without them, as that version wrote them.
    const { store, w, id } = await aCard();
    const made: Record<string, string> = {};
    const sets = [["plain", false, 0.25], ["low", true, 0.25], ["high", true, 0.8], ["over", true, 1.5]] as const;
    for (const [name, picture, opacity] of sets) {
      const convo = (await start(w, id)).id;
      if (picture) await upload(w, convo);
      await w.kv.idle();
      const { storage } = new FakeHost(store);
      const listed = (await storage.list({ prefix: `c/${convo}` })).items[0];
      const root: Record<string, unknown> = { ...(await stored(store, convo)), wallpaper_opacity: opacity };
      delete root.backdrop;
      delete root.backdrop_strength;
      const line: Record<string, unknown> = { ...listed.metadata };
      delete line.backdrop;
      delete line.backdrop_strength;
      await storage.set({ key: `c/${convo}`, value: root, metadata: line });
      made[name] = convo;
    }
    const v = await windowOn(store);
    const read = async (convo: string) => {
      const got = await v.data.conversations.withoutMessages(convo);
      return [got.backdrop, got.backdrop_strength, got.wallpaper_opacity];
    };
    expect(await read(made.high)).toEqual(["image", 0.8, 0.8]);
    expect(await read(made.low)).toEqual(["image", 0.25, 0.25]);
    // An opacity out of bounds must not stop the reading.
    expect(await read(made.over)).toEqual(["image", 1, 1.5]);
    expect(await read(made.plain)).toEqual(["auto", null, 0.25]);
    const listed = new Map((await v.data.conversations.list()).map((c) => [c.id, [c.backdrop, c.backdrop_strength]]));
    expect(listed.get(made.high)).toEqual(["image", 0.8]);
    expect(listed.get(made.plain)).toEqual(["auto", null]);
  });
});

describe("what is gone reads as not there", () => {
  test("a conversation whose card is gone is neither listed nor opened", async () => {
    const { store, w, id } = await aCard();
    const other = await w.data.characters.create(card({ name: "Other" }));
    const gone = await start(w, id);
    const kept = await start(w, other.id);
    await server(store).drop(`char/${id}`);
    const v = await windowOn(store);
    expect((await v.data.conversations.list()).map((c) => c.id)).toEqual([kept.id]);
    await expect(v.data.conversations.get(gone.id)).rejects.toMatchObject(missing("conversation"));
    await expect(v.data.conversations.withoutMessages(gone.id)).rejects.toMatchObject(missing("conversation"));
    await server(store).put(`char/${other.id}`, { deleting: true, lore: null, avatar: null, card: null, notes: null });
    expect(await v.data.conversations.list()).toEqual([]);
    await expect(v.data.conversations.get(kept.id)).rejects.toMatchObject(missing("conversation"));
  });

  test("a persona deleted leaves its conversations without one", async () => {
    const { w, id } = await aCard();
    const ada = await w.data.personas.create({ name: "Ada", description: "", is_default: true });
    const made = await start(w, id);
    expect(made.persona_id).toBe(ada.id);
    await w.data.personas.remove(ada.id);
    expect((await w.data.conversations.list())[0].persona_id).toBeNull();
    expect((await w.data.conversations.get(made.id)).persona_id).toBeNull();
  });

  test("opening a conversation that was listed reads its record, its memory and its card at once", async () => {
    const { store, w, id } = await aCard({ greeting: "Hello." });
    const made = await start(w, id);
    const v = await windowOn(store);
    await v.data.conversations.list();
    store.hold = true;
    let over = false;
    const opening = v.data.conversations.get(made.id).finally(() => (over = true));
    await wait(20);
    const asked = store.waiting.map((c) => `${c.call} ${c.key}`);
    expect(asked).toEqual(expect.arrayContaining([`get c/${made.id}`, `get f/${made.id}`, `get char/${id}`]));
    while (!over) {
      if (store.waiting.length) store.release(0);
      await wait(1);
    }
    store.hold = false;
    while (store.waiting.length) store.release(0);
    expect((await opening).messages!.map((m) => m.content)).toEqual(["Hello."]);
  });
});

describe("creating", () => {
  test("a conversation is never there without its memory", async () => {
    for (let n = 1; ; n++) {
      const { store, id } = await aCard({ greeting: "Hello." });
      const w = await windowOn(store);
      const halted = haltAfter(w, n);
      const stopped = await haltedFirst(start(w, id), halted);
      for (const key of await server(store).keys("c/")) {
        expect(await server(store).value(`f/${key.slice(2)}`), `after write ${n}`).not.toBeNull();
      }
      if (!stopped) break;
      expect(n).toBeLessThan(40);
    }
  });

  test("a creation that slept an hour between its memory and its record starts again under another id", async () => {
    fakeClock();
    const { store, w, id } = await aCard({ greeting: "Hello." });
    let slept = false;
    w.before = (call, key) => {
      if (call === "get" && key.startsWith("c/") && !slept) {
        slept = true;
        pass(60 * MINUTE);
      }
    };
    const made = await start(w, id);
    expect(slept).toBe(true);
    expect(made.messages!.map((m) => m.content)).toEqual(["Hello."]);
    expect(await server(store).keys("c/")).toEqual([`c/${made.id}`]);
    expect(await server(store).keys("f/")).toEqual([`f/${made.id}`]);
    const first = w.calls.find((c) => c.call === "get" && c.key.startsWith("c/"))!.key.slice(2);
    expect(first).not.toBe(made.id);
  });

  test("a conversation whose creation stalls over twenty minutes twice rejects network, and leaves no memory", async () => {
    fakeClock();
    const { store, w, id } = await aCard({ greeting: "Hello." });
    w.before = (call, key) => {
      if (call === "get" && key.startsWith("c/")) pass(25 * MINUTE);
    };
    await expect(start(w, id)).rejects.toMatchObject({ name: "DataError", kind: "network" });
    expect(await server(store).keys("c/")).toEqual([]);
    expect(await server(store).keys("f/")).toEqual([]);
  });

  test("a conversation made while its card is deleted does not outlive it", async () => {
    const { store, w, id } = await aCard({ greeting: "Hello." });
    const v = await windowOn(store);
    await v.data.characters.list();
    let done = false;
    // Finished before the record is written: the other window's listing cannot see it, and only
    // the creation's own read of the card afterwards can take it away.
    w.after = async (call, key) => {
      if (call !== "set" || !key.startsWith("f/") || done) return;
      done = true;
      await v.data.characters.remove(id);
      await v.kv.idle();
    };
    const refused = await start(w, id).then(() => null, (error: unknown) => error);
    expect(done).toBe(true);
    // What is left is looked at first: a creation that did not read its card again leaves c/x.
    expect(await server(store).keys("c/")).toEqual([]);
    await w.kv.idle();
    await v.kv.idle();
    expect(await server(store).left()).toEqual([]);
    expect(refused).toMatchObject(missing("character"));
  });
});

/** A conversation of `id`'s card with these messages after its greeting, read by `w` so that its
 *  messages can be found. */
async function story(w: Win, id: string, texts: string[], over: Partial<StoredMessage> = {}) {
  const made = await start(w, id);
  for (const text of texts) await say(w, made.id, text, over);
  return w.data.conversations.get(made.id);
}

describe("a branch", () => {
  test("a branch copies the fields and the messages up to its own, with new ids, the same positions and dates, and a meta without the failure or the client_id of a message", async () => {
    fakeClock();
    const { w, id } = await aCard({ greeting: "Hello." });
    const ada = await w.data.personas.create({ name: "Ada", description: "", is_default: true });
    const source = await story(w, id, ["one", "two", "three"], { meta: { client_id: "k", unanswered: true, mode: "ooc" } });
    // The picture first: a first picture is shown at 0.25, whatever opacity came before it.
    await w.data.conversations.setWallpaper(source.id, PNG());
    await w.data.conversations.update(source.id, {
      title: "Night", author_note: "Rain.", wallpaper_opacity: 0.4, summary: "So far.",
    });
    pass(5_000);
    const before = await w.data.conversations.get(source.id);
    const at2 = before.messages![2];
    const branch = await w.data.messages.branch(at2.id);
    expect(branch).toMatchObject({
      character_id: id, persona_id: ada.id, title: "Night (2)", author_note: "Rain.", wallpaper_opacity: 0.4,
      summary: "So far.", forked_from: source.id, model_id: null, model_lost: null,
    });
    expect(branch.id).not.toBe(source.id);
    expect(branch.created_at > before.updated_at).toBe(true);
    expect(branch.wallpaper_url).not.toBeNull();
    expect(branch.messages!.map((m) => [m.position, m.content, m.created_at, m.role]))
      .toEqual(before.messages!.slice(0, 3).map((m) => [m.position, m.content, m.created_at, m.role]));
    for (const [i, m] of branch.messages!.entries()) {
      expect(m.id).not.toBe(before.messages![i].id);
      expect(m.conversation_id).toBe(branch.id);
    }
    expect(branch.messages!.slice(1).map((m) => m.meta)).toEqual([{ mode: "ooc" }, { mode: "ooc", unanswered: { kind: "branch_end" } }]);
    expect(await w.data.conversations.get(source.id)).toMatchObject({
      messages: before.messages, title: "Night", summary: "So far.",
    });
  });

  test("a branch takes its story's title and the first number no conversation of it holds", async () => {
    const { w, id } = await aCard({ greeting: "Hello." });
    const branchAt = async (convo: string) => w.data.messages.branch((await w.data.conversations.get(convo)).messages![0].id);
    const told = await start(w, id);
    await w.data.conversations.update(told.id, { title: "Crypt run" });

    const first = await branchAt(told.id);
    const second = await branchAt(told.id);
    const ofTheFirst = await branchAt(first.id);
    expect([first.title, second.title, ofTheFirst.title]).toEqual(["Crypt run (2)", "Crypt run (3)", "Crypt run (4)"]);

    const other = await start(w, id);
    await w.data.conversations.update(other.id, { title: "Crypt run" });
    expect((await branchAt(other.id)).title).toBe("Crypt run (2)");
    // The conversation the story began as deleted, its branches are still one story.
    await w.data.conversations.remove(told.id);
    expect((await branchAt(first.id)).title).toBe("Crypt run (5)");
  });

  test("a branch is numbered among the titles as they are then, those another window gave too", async () => {
    const { store, w, id } = await aCard({ greeting: "Hello." });
    const told = await start(w, id);
    await w.data.conversations.update(told.id, { title: "Crypt run" });
    await w.data.conversations.list();
    const v = await windowOn(store);
    const theirs = (await v.data.conversations.get(told.id)).messages![0].id;
    expect((await v.data.messages.branch(theirs)).title).toBe("Crypt run (2)");
    expect((await w.data.messages.branch(theirs)).title).toBe("Crypt run (3)");
  });

  test("two branches asked for together in one page are not given the same number, and one that fails holds up none", async () => {
    const { w, id } = await aCard({ greeting: "Hello." });
    const told = await story(w, id, ["one", "two"]);
    await w.data.conversations.update(told.id, { title: "Crypt run" });
    const made = await Promise.all(told.messages!.map((m) => w.data.messages.branch(m.id)));
    expect(made.map((branch) => branch.title).sort()).toEqual(["Crypt run (2)", "Crypt run (3)", "Crypt run (4)"]);

    let refused = 0;
    w.before = (call, key) => {
      if (call === "set" && key.startsWith("c/") && refused++ === 0) w.host.failNext("set", "quota_exceeded");
    };
    const settled = await Promise.allSettled(told.messages!.map((m) => w.data.messages.branch(m.id)));
    expect(settled.map((s) => s.status).sort()).toEqual(["fulfilled", "fulfilled", "rejected"]);
    const titles = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value.title] : []));
    expect(titles.sort()).toEqual(["Crypt run (5)", "Crypt run (6)"]);
  });

  /** The locks the windows of one browser share: one holder at a time, in the order they ask. */
  function locksOf(how: "lends" | "refuses" | "keeps" = "lends") {
    let last: Promise<unknown> = how === "keeps" ? new Promise(() => {}) : Promise.resolve();
    const request = (_name: string, { signal }: { signal: AbortSignal }, work: () => Promise<unknown>) => {
      if (how === "refuses") return Promise.reject(new DOMException("No lock in this frame.", "SecurityError"));
      const given = new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
        void last.then(resolve);
      });
      const done = given.then(work);
      last = done.catch(() => {});
      return done;
    };
    Object.defineProperty(globalThis.navigator, "locks", { value: { request }, configurable: true });
  }

  test("two windows of one browser that branch a story at the same instant give each branch a number of its own", async () => {
    const { store, w, id } = await aCard({ greeting: "Hello." });
    const told = await start(w, id);
    await w.data.conversations.update(told.id, { title: "Crypt run" });
    const v = await windowOn(store);
    await v.data.conversations.get(told.id);
    locksOf();
    const greeting = told.messages![0].id;
    for (const numbers of [["Crypt run (2)", "Crypt run (3)"], ["Crypt run (4)", "Crypt run (5)"]]) {
      const made = await Promise.all([w, v].map((one) => one.data.messages.branch(greeting)));
      expect(made.map((branch) => branch.title).sort()).toEqual(numbers);
    }
    // One refused lets the next one go, and is not written a second time.
    const sets = () => w.calls.filter((c) => c.call === "set" && c.key.startsWith("c/")).length;
    const before = sets();
    w.before = (call, key) => {
      if (call === "set" && key.startsWith("c/")) w.host.failNext("set", "quota_exceeded");
    };
    const settled = await Promise.allSettled([w, v].map((one) => one.data.messages.branch(greeting)));
    expect(settled.map((s) => s.status)).toEqual(["rejected", "fulfilled"]);
    expect(sets() - before).toBe(1);
  });

  test.each(["refuses", "keeps"] as const)("a browser that %s its lock holds up no branch for long", async (how) => {
    const { w, id } = await aCard({ greeting: "Hello." });
    const told = await start(w, id);
    await w.data.conversations.update(told.id, { title: "Crypt run" });
    locksOf(how);
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      expect(ms).toBe(10_000);
      const over = new AbortController();
      setTimeout(() => over.abort(new DOMException("Too long.", "TimeoutError")), 1);
      return over.signal;
    });
    try {
      expect((await w.data.messages.branch(told.messages![0].id)).title).toBe("Crypt run (2)");
    } finally {
      timeout.mockRestore();
    }
  });

  test("a branch of a story without a title has none, and lists nothing to number it", async () => {
    const { w, id } = await aCard({ greeting: "Hello." });
    const told = await story(w, id, []);
    w.calls.length = 0;
    expect((await w.data.messages.branch(told.messages![0].id)).title).toBe("");
    expect(w.calls.filter((c) => c.call === "list" && c.key === "c/")).toEqual([]);
  });

  test("a branch that ends on the person's message says so until its reply", async () => {
    const { w, id } = await aCard({ greeting: "Hello." });
    const told = await start(w, id);
    await say(w, told.id, "First turn.", { meta: { client_id: "k" } });
    await say(w, told.id, "Reply.", { role: "assistant" });
    await say(w, told.id, "Second turn.", { meta: { unanswered: { kind: "model_empty", message: "Nothing." } } });
    const { messages } = await w.data.conversations.get(told.id);

    const onAFailure = await w.data.messages.branch(messages![3].id);
    const onTheirs = await w.data.messages.branch(messages![1].id);
    const onAReply = await w.data.messages.branch(messages![2].id);
    for (const branch of [onAFailure, onTheirs]) {
      expect(branch.messages!.at(-1)!.meta).toEqual({ unanswered: { kind: "branch_end" } });
      expect(branch.messages!.slice(0, -1).some((m) => "unanswered" in m.meta!)).toBe(false);
    }
    expect(onAReply.messages!.some((m) => "unanswered" in m.meta!)).toBe(false);
    // The story's own marks stay where they were.
    expect((await w.data.conversations.get(told.id)).messages!.map((m) => m.meta)).toEqual(messages!.map((m) => m.meta));

    // Asked for as Retry asks: the reply comes, and the mark goes with it.
    await w.story.writeTurn(onTheirs.id, {
      key: newId(), answering: { id: onTheirs.messages![1].id, at: 1, unanswered: null }, now: at(9),
      reply: { body: "Reply.", ending: {}, atCeiling: false, sent: null, cut: null },
    });
    const after = (await w.data.conversations.get(onTheirs.id)).messages!;
    expect(after.map((m) => m.role)).toEqual(["assistant", "user", "assistant"]);
    expect(after[1].meta).toEqual({});
  });

  test("asked twice with one client_id, a branch is made once", async () => {
    const { store, w, id } = await aCard({ greeting: "Hello." });
    const source = await story(w, id, []);
    const greeting = source.messages![0].id;
    const [one, two] = await Promise.all([w.data.messages.branch(greeting, "b1"), w.data.messages.branch(greeting, "b1")]);
    expect(two.id).toBe(one.id);
    expect((await w.data.messages.branch(greeting, "b1")).id).toBe(one.id);
    expect(await server(store).keys("c/")).toHaveLength(2);
    expect(await server(store).keys("f/")).toHaveLength(2);
  });

  test("the greeting is marked true, and a branch keeps the mark", async () => {
    const { store, w, id } = await aCard({ greeting: "Hello." });
    const made = await start(w, id);
    expect(made.messages![0].meta).toEqual({ greeting: true });
    expect((await server(store).value<Story>(`c/${made.id}`))!.tail[0].meta).toEqual({ greeting: true });
    const branch = await w.data.messages.branch(made.messages![0].id);
    expect(branch.messages![0].meta).toEqual({ greeting: true });
    expect((await server(store).value<Story>(`c/${branch.id}`))!.tail[0].meta).toEqual({ greeting: true });
  });

  test("a branch keeps its memory and never names a row of its source", async () => {
    const { store, w, id } = await aCard({ greeting: "Hello." });
    const source = await story(w, id, ["one", "two"]);
    await w.data.conversations.update(source.id, { summary: "So far." });
    const branch = await w.data.messages.branch(source.messages![2].id);
    expect(branch.summary).toBe("So far.");
    const memory = (await server(store).value<StoredMemory>(`f/${branch.id}`))!;
    expect(memory.rows.length).toBeGreaterThan(0);
    const leaves = await server(store).keys(`fs/${branch.id}/`);
    expect(leaves.sort()).toEqual(memory.rows.map((r) => `fs/${branch.id}/${String(r.p).padStart(8, "0")}-${r.k}`).sort());
    const theirs = (await server(store).value<StoredMemory>(`f/${source.id}`))!.rows.map((r) => r.k);
    for (const row of memory.rows) expect(theirs).not.toContain(row.k);
  });

  test("the source keeps its summaries after a branch", async () => {
    const { store, w, id } = await aCard({ greeting: "Hello." });
    const source = await story(w, id, ["one", "two"]);
    await w.data.conversations.update(source.id, { summary: "So far." });
    const before = await server(store).keys(`fs/${source.id}/`);
    const memory = await server(store).value<StoredMemory>(`f/${source.id}`);
    const branch = await w.data.messages.branch(source.messages![1].id);
    await w.data.conversations.remove(branch.id);
    await w.kv.idle();
    expect(await server(store).keys(`fs/${source.id}/`)).toEqual(before);
    expect(await server(store).value<StoredMemory>(`f/${source.id}`)).toEqual(memory);
    expect((await w.data.conversations.get(source.id)).summary).toBe("So far.");
  });

  test("a branch keeps its backdrop after its source is deleted, and is made without one when the source's is gone", async () => {
    const { store, w, id } = await aCard({ greeting: "Hello." });
    const source = await story(w, id, []);
    await w.data.conversations.setWallpaper(source.id, PNG());
    const branch = await w.data.messages.branch(source.messages![0].id);
    await w.data.conversations.remove(source.id);
    await w.kv.idle();
    expect((await w.data.conversations.get(branch.id)).wallpaper_url).toMatch(/^data:image\/webp;base64,/);
    const root = (await server(store).value<Story>(`c/${branch.id}`))!;
    expect(await server(store).keys("media/")).toEqual([`media/${root.wallpaper!.media}`]);

    const other = await story(w, id, []);
    await w.data.conversations.setWallpaper(other.id, PNG());
    const theirs = (await server(store).value<Story>(`c/${other.id}`))!.wallpaper!.media;
    await server(store).drop(`media/${theirs}`);
    const bare = await w.data.messages.branch(other.messages![0].id);
    expect(bare.wallpaper_url).toBeNull();
    expect((await server(store).value<Story>(`c/${bare.id}`))!.wallpaper).toBeNull();
  });

  test("a branch from a message moved by another window is refused", async () => {
    const { store, w, id } = await aCard();
    const source = await story(w, id, ["zero", "one", "two"]);
    const [, one, two] = source.messages!;
    const v = await windowOn(store);
    await v.data.conversations.get(source.id);
    await v.data.messages.removeFrom(one.id);
    await say(v, source.id, "another");
    w.calls.length = 0;
    await expect(w.data.messages.branch(one.id)).rejects.toMatchObject(missing("message"));
    await expect(w.data.messages.branch(two.id)).rejects.toMatchObject(missing("message"));
    expect(writes(w)).toEqual([]);
    expect(await server(store).keys("c/")).toEqual([`c/${source.id}`]);
  });

  test("a branch that slept an hour between its memory and its record starts again under another id", async () => {
    fakeClock();
    const { store, w, id } = await aCard({ greeting: "Hello." });
    const source = await story(w, id, ["one"]);
    await w.data.conversations.update(source.id, { summary: "So far." });
    let slept: string | null = null;
    w.before = (call, key) => {
      if (call === "get" && key.startsWith("c/") && key !== `c/${source.id}` && slept === null) {
        slept = key.slice(2);
        pass(60 * MINUTE);
      }
    };
    const branch = await w.data.messages.branch(source.messages![1].id);
    expect(slept).not.toBeNull();
    expect(branch.id).not.toBe(slept);
    expect(branch.summary).toBe("So far.");
    expect((await server(store).keys("c/")).sort()).toEqual([`c/${source.id}`, `c/${branch.id}`].sort());
    expect((await server(store).keys("f/")).sort()).toEqual([`f/${source.id}`, `f/${branch.id}`].sort());
    expect(await server(store).keys(`fs/${slept}/`)).toEqual([]);
  });

  test("a branch whose pages take over twenty minutes twice rejects network, and leaves neither its memory nor a page", async () => {
    fakeClock();
    const { store, w, id } = await aCard();
    const source = await story(w, id, Array.from({ length: 11 }, (_, i) => String.fromCharCode(97 + i).repeat(70_000)));
    await w.data.conversations.update(source.id, { summary: "So far." });
    await w.kv.idle();
    const before = (await server(store).left()).sort();
    w.calls.length = 0;
    w.before = (call, key) => {
      if (call === "set" && key.startsWith("m/") && !key.startsWith(`m/${source.id}/`)) pass(5 * MINUTE);
    };
    await expect(w.data.messages.branch(source.messages![10].id)).rejects.toMatchObject({ name: "DataError", kind: "network" });
    // Five pages each time.
    expect(w.calls.filter((c) => c.call === "set" && c.key.startsWith("m/") && !c.key.startsWith(`m/${source.id}/`)).length).toBe(10);
    await w.kv.idle();
    expect((await server(store).left()).sort()).toEqual(before);
  }, 30_000);

  test("a branch taken while its card is deleted does not outlive it", async () => {
    const { store, w, id } = await aCard({ greeting: "Hello." });
    const source = await story(w, id, ["one"]);
    const v = await windowOn(store);
    await v.data.characters.list();
    let done = false;
    // Finished before the branch's record is written: the other window's listing cannot see it,
    // and only the branch's own read of the card afterwards can take it away.
    w.after = async (call, key) => {
      if (call !== "set" || !key.startsWith("f/") || key === `f/${source.id}` || done) return;
      done = true;
      await v.data.characters.remove(id);
      await v.kv.idle();
    };
    const refused = await w.data.messages.branch(source.messages![1].id).then(() => null, (error: unknown) => error);
    expect(done).toBe(true);
    // What is left is looked at first: a branch that did not read its card again leaves its record.
    expect(await server(store).keys("c/")).toEqual([]);
    await w.kv.idle();
    await v.kv.idle();
    expect(await server(store).left()).toEqual([]);
    expect(refused).toMatchObject(missing("message"));
  });
});

/** A card with everything a card can have, and two conversations of it: one with pages, a summary
 *  and a backdrop, and a branch of it. */
async function everything() {
  const store = new FakeStore();
  const w = await windowOn(store);
  const kept: OriginalCard = {
    text: "t".repeat(300_000), format: "png", other_text: null,
    read: { ...card({ name: "Read" }), lore_entries: [] } as OriginalCard["read"],
  };
  const made = await w.data.characters.create({
    ...card({ greeting: "Hello." }), creator_notes_multilingual: { en: "n".repeat(260_000) }, card: kept,
    lore_entries: [{ keys: ["k"], content: "lore" }],
  } as CharacterInput);
  await w.data.characters.uploadAvatar(made.id, PNG());
  const first = await story(w, made.id, ["a".repeat(70_000), "b".repeat(70_000), "c".repeat(70_000)]);
  await w.data.conversations.update(first.id, { summary: "So far." });
  await w.data.conversations.setWallpaper(first.id, PNG());
  const second = await w.data.messages.branch(first.messages![2].id);
  for (const prefix of ["lore/", "card/", "notes/", "media/", "m/", "f/", "fs/", "c/"]) {
    expect(await server(store).keys(prefix), prefix).not.toEqual([]);
  }
  return { store, w, id: made.id, conversations: [first.id, second.id] };
}

describe("deleting a card", () => {
  test("deleting a card takes its conversations, their messages and their memory with it, and once idle leaves no key behind", async () => {
    const { store, w, id } = await everything();
    await w.data.characters.remove(id);
    await w.kv.idle();
    expect(await server(store).left()).toEqual([]);
    await expect(w.data.characters.remove(id)).rejects.toMatchObject(missing("character"));
  }, 30_000);

  test("a card deleted is gone at once with its conversations, even if the window halts right after the mark", async () => {
    const { store, id, conversations } = await everything();
    const w = await windowOn(store);
    const halted = haltAfter(w, 1);
    void w.data.characters.remove(id);
    await halted;
    expect(await server(store).value(`c/${conversations[0]}`)).not.toBeNull();
    const v = await windowOn(store);
    await expect(v.data.characters.get(id)).rejects.toMatchObject(missing("character"));
    expect(await v.data.conversations.list()).toEqual([]);
    await expect(v.data.conversations.get(conversations[0])).rejects.toMatchObject(missing("conversation"));
    await expect(v.data.conversations.get(conversations[1])).rejects.toMatchObject(missing("conversation"));
  }, 30_000);

  test("a card half deleted is finished by the next window that lists the cards", async () => {
    const { store, id } = await everything();
    const w = await windowOn(store);
    const halted = haltAfter(w, 1);
    void w.data.characters.remove(id);
    await halted;
    const v = await windowOn(store);
    expect(await v.data.characters.list()).toEqual([]);
    await v.kv.idle();
    expect(await server(store).left()).toEqual([]);
  }, 30_000);

  test("a delete whose mark lost its answer still finishes, without an error", async () => {
    const { store, id } = await everything();
    const w = await windowOn(store);
    w.host.failNext("set", "transport", { applied: true });
    await w.data.characters.remove(id);
    await w.kv.idle();
    expect(await server(store).left()).toEqual([]);
  }, 30_000);

  test("a full store still lets a card and its conversations be deleted", async () => {
    const { store, id } = await everything();
    store.quota = await server(store).size();
    const w = await windowOn(store);
    await expect(w.data.characters.create(card({ name: "More" }))).rejects.toMatchObject({ name: "DataError", kind: "storage_full" });
    await w.data.characters.remove(id);
    await w.kv.idle();
    expect(await server(store).left()).toEqual([]);
  }, 30_000);
});

describe("halted", () => {
  /** What a new window sees of a conversation: its messages, or null when it is not listed. */
  async function seen(store: FakeStore, conversationId: string) {
    const v = await windowOn(store);
    const listed = (await v.data.conversations.list()).find((c) => c.id === conversationId);
    if (!listed) return null;
    return (await v.data.conversations.get(conversationId)).messages!.map((m) => m.content);
  }

  test("halted after any write of a creation, a branch or a deletion, a new window sees all of it or none of it", async () => {
    // A creation.
    for (let n = 1; ; n++) {
      const { store, id } = await aCard({ greeting: "Hello." });
      const w = await windowOn(store);
      const halted = haltAfter(w, n);
      const stopped = await haltedFirst(start(w, id), halted);
      const v = await windowOn(store);
      const listed = await v.data.conversations.list();
      expect(listed.length, `creation, write ${n}`).toBeLessThanOrEqual(1);
      if (listed.length) expect(await seen(store, listed[0].id), `creation, write ${n}`).toEqual(["Hello."]);
      if (!stopped) {
        expect(listed).toHaveLength(1);
        break;
      }
      expect(n).toBeLessThan(40);
    }

    // A branch.
    for (let n = 1; ; n++) {
      const { store, w: maker, id } = await aCard({ greeting: "Hello." });
      const source = await story(maker, id, ["one", "two"]);
      await maker.data.conversations.update(source.id, { summary: "So far." });
      const w = await windowOn(store);
      await w.data.conversations.get(source.id);
      await w.kv.idle();
      const halted = haltAfter(w, n);
      const stopped = await haltedFirst(w.data.messages.branch(source.messages![1].id), halted);
      const v = await windowOn(store);
      const others = (await v.data.conversations.list()).filter((c) => c.id !== source.id);
      expect(others.length, `branch, write ${n}`).toBeLessThanOrEqual(1);
      if (others.length) {
        expect(await seen(store, others[0].id), `branch, write ${n}`).toEqual(["Hello.", "one"]);
        expect((await v.data.conversations.get(others[0].id)).summary).toBe("So far.");
      }
      expect(await seen(store, source.id)).toEqual(["Hello.", "one", "two"]);
      if (!stopped) {
        expect(others).toHaveLength(1);
        break;
      }
      expect(n).toBeLessThan(40);
    }

    // A deletion, with what it leaves for later.
    for (let n = 1; ; n++) {
      const { store, w: maker, id } = await aCard({ greeting: "Hello." });
      const first = await story(maker, id, ["one"]);
      await maker.data.conversations.update(first.id, { summary: "So far." });
      await maker.data.messages.branch(first.messages![1].id);
      const w = await windowOn(store);
      const halted = haltAfter(w, n);
      const work = (async () => {
        await w.data.characters.remove(id);
        await w.kv.idle();
      })();
      const stopped = await haltedFirst(work, halted);
      const v = await windowOn(store);
      const cards = await v.data.characters.list();
      const listed = await v.data.conversations.list();
      if (cards.length) {
        expect(listed, `deletion, write ${n}`).toHaveLength(2);
        for (const c of listed) expect(await seen(store, c.id)).not.toBeNull();
      } else {
        expect(listed, `deletion, write ${n}`).toEqual([]);
        // The list finishes what the halt left: no conversation of the card stays behind. This holds
        // only while the root goes after its conversations, its mark the one way back to them.
        await v.kv.idle();
        expect(await server(store).keys("c/"), `deletion, write ${n}`).toEqual([]);
      }
      if (!stopped) {
        expect(cards).toEqual([]);
        break;
      }
      expect(n).toBeLessThan(80);
    }
  }, 120_000);
});
