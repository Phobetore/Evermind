import { afterEach, describe, expect, test, vi } from "vitest";
import { newLoreEntry } from "@/lib/loreEntry";
import type { CharacterInput, OriginalCard } from "../types";
import { fakePrepare } from "./fake/media";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import { openWindow } from "./fake/window";

type Hook = (call: Call, key: string) => void | Promise<void>;

/** A window, with its own modules and the calls it made. Opened one after the other, never at once. */
async function windowOn(store: FakeStore) {
  // Put in place for each window: a module replaced once with `vi.mock` outlives `vi.resetModules`.
  vi.doMock("./media", async (real) => ({ ...(await real<object>()), prepare: fakePrepare }));
  const { data, host } = await openWindow(store);
  const kv = await import("./kv");
  const story = await import("./story");
  const sweep = await import("./sweep");
  const calls: { call: Call; key: string }[] = [];
  const w = { data, host, kv, story, sweep, calls, before: null as Hook | null, after: null as Hook | null };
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

/** The server as a test sees it, with no window in between. */
function server(store: FakeStore) {
  const { storage } = new FakeHost(store);
  const keys = async (prefix: string) => {
    const out: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await storage.list({ prefix, cursor, limit: 500 });
      out.push(...page.items.map((i) => i.key));
      if (!page.next_cursor) return out;
      cursor = page.next_cursor;
    }
  };
  return {
    value: async <T = Record<string, unknown>>(key: string) => {
      const got = await storage.get({ key });
      return got.exists ? (got.value as T) : null;
    },
    has: async (key: string) => (await storage.get({ key })).exists,
    put: (key: string, value: unknown) => storage.set({ key, value }),
    keys,
    /** Every byte kept. */
    size: async () => {
      const page = await storage.list({ prefix: "", limit: 500 });
      return page.items.reduce((sum, item) => sum + item.size_bytes, 0);
    },
    /** What is left but the keys of the opening and of the sweep. */
    left: async () => (await keys("")).filter((key) => !/^(meta|set|dev)\//.test(key)),
  };
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const fakeClock = () => vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 12, 10) });
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

afterEach(() => vi.useRealTimers());

/** A time as the server writes it: to the microsecond, with no zone. */
const serverTime = (ms: number) => new Date(ms).toISOString().replace("Z", "") + "000";

/** The keys dated `hours` before the server's time now. */
function age(store: FakeStore, keys: string[], hours: number): void {
  for (const key of keys) store.setDate(key, serverTime(Date.now() - hours * HOUR));
}

/** Everything but the keys of the opening and of the sweep, dated `hours` ago. */
async function ageAll(store: FakeStore, hours: number): Promise<void> {
  age(store, await server(store).left(), hours);
}

function card(over: Partial<CharacterInput> = {}): CharacterInput {
  return {
    kind: "character", name: "Vane", tagline: "", description: "", personality: "", scenario: "",
    greeting: "", alternate_greetings: [], example_dialogues: "", system_prompt: "",
    post_history_instructions: "", creator_notes: "", tags: [], creator: "", character_version: "",
    nickname: "", character_note: "", character_note_depth: 4, character_note_role: "system",
    creator_notes_multilingual: {}, card_rules: 2, ...over,
  };
}

function kept(text: string): OriginalCard {
  return { text, format: "png", other_text: null, read: { ...card({ name: "Read" }), lore_entries: [] } as OriginalCard["read"] };
}

const entry = (keys: string[], content: string) => newLoreEntry(keys, content);

const PNG = () => new File(["png"], "a.png", { type: "image/png" });

let next = 0;
/** 32 hex digits, a new one each time. */
const newId = () => (++next).toString(16).padStart(32, "0");
/** 12 hex digits, a new one each time. */
const newTag = () => (++next).toString(16).padStart(12, "0");

const start = (w: Win, characterId: string) =>
  w.data.conversations.create({ character_id: characterId, persona_id: null, model_id: null });

/** A message of about 50 Ko added to the story: the third puts the oldest two in a page. */
const say = (w: Win, conversationId: string) => {
  const id = newId();
  return w.story.append(conversationId, {
    id, role: "user", variants: ["x".repeat(50_000)], active_index: 0, meta: {}, created_at: "2026-11-12T10:00:00+00:00",
  }, id);
};

/** A record of a conversation as the storage keeps one, written by hand. */
const bareStory = (id: string, characterId: string) => ({
  id, character_id: characterId, persona_id: null, title: "", author_note: "", model: null, client_id: null,
  forked_from: null, wallpaper: null, wallpaper_opacity: 0.25, created_at: "2026-11-12T10:00:00+00:00",
  updated_at: "2026-11-12T10:00:00+00:00", pages: [], tail: [], last_position: -1, recent: [],
});
const bareMemory = () => ({ facts: [], summary: "", position: 0, rows: [], running: null, error: null, left: 0 });
const image = () => ({ type: "image/webp", data: "AAAA" });

/** The window halts right after the first call of this kind on a key of this shape has taken effect.
 *  Settled once it has. */
function haltAfter(w: Win, call: Call, key: RegExp): Promise<void> {
  return new Promise((resolve) => {
    w.after = (made, on) => {
      if (made !== call || !key.test(on)) return;
      w.after = null;
      w.host.halt();
      resolve();
    };
  });
}

/** Whether this window swept: nothing but a sweep lists the images. */
const swept = (w: Win) => w.calls.some((c) => c.call === "list" && c.key === "media/");

/** The sweep went to its end and noted it: an error that stopped it half-way, which `sweepIfDue`
 *  keeps to itself, would otherwise pass for a sweep that found nothing to take. */
async function sweptToTheEnd(store: FakeStore): Promise<void> {
  expect((await server(store).value<{ last?: string }>("meta/swept"))?.last).toEqual(expect.any(String));
}

/** One kind of leftover: what makes an old one and a young one of it, and the keys a root names next
 *  to them, which are made as old as the old one. */
type Kind = {
  name: string;
  /** `gone`: keys that are the old one's own, which go with it, made as old as it. */
  make: (w: Win, store: FakeStore) => Promise<{ old: string; young: string; named?: string[]; gone?: string[] }>;
};

/** A card being written by the assistant, as its root keeps it. */
const assistRoot = (existing: { set: string; count: number } | null) => ({
  client_id: null, page: "p", window: "w", beat: 0, started: null, seconds: 0, existing, text: "", thought: 0,
  stop_reason: null, stopped: false, done: true, progress: null, draft: null, missing: [], error: null,
});

const KINDS: Kind[] = [
  {
    name: "a conversation without its card",
    async make(w, store) {
      const [a, b] = [await w.data.characters.create(card()), await w.data.characters.create(card())];
      const [x, y] = [await start(w, a.id), await start(w, b.id)];
      await w.kv.idle();
      // Their cards gone without their mark: a window that stopped in the middle.
      await new FakeHost(store).storage.delete({ key: `char/${a.id}` });
      await new FakeHost(store).storage.delete({ key: `char/${b.id}` });
      return { old: `c/${x.id}`, young: `c/${y.id}` };
    },
  },
  {
    name: "a memory without its conversation",
    async make(_w, store) {
      const [old, young] = [`f/${newId()}`, `f/${newId()}`];
      await server(store).put(old, bareMemory());
      await server(store).put(young, bareMemory());
      return { old, young };
    },
  },
  {
    name: "a turn without its conversation",
    async make(_w, store) {
      const [old, young] = [`t/${newId()}`, `t/${newId()}`];
      await server(store).put(old, {});
      await server(store).put(young, {});
      return { old, young };
    },
  },
  {
    name: "a page",
    async make(w, store) {
      const made = await w.data.characters.create(card());
      const c = await start(w, made.id);
      const [old, young] = [`m/${c.id}/0000-${newTag()}`, `m/${c.id}/0001-${newTag()}`];
      await server(store).put(old, { messages: [] });
      await server(store).put(young, { messages: [] });
      return { old, young };
    },
  },
  {
    name: "a line of summary",
    async make(w, store) {
      const made = await w.data.characters.create(card());
      const c = await start(w, made.id);
      const [old, young] = [`fs/${c.id}/00000000-${newTag()}`, `fs/${c.id}/00000000-${newTag()}`];
      await server(store).put(old, { text: "Old." });
      await server(store).put(young, { text: "Young." });
      return { old, young };
    },
  },
  ...(["lore", "card", "notes"] as const).map((kind): Kind => ({
    name: `a slice of ${kind === "lore" ? "the lorebook" : kind === "card" ? "the kept card" : "notes"}`,
    async make(w, store) {
      // The card names a set of this kind: the leftover is an earlier set, as an edit whose removal
      // of the old one did not finish leaves it.
      const made = await w.data.characters.create({
        // Notes go to slices only once the root cannot hold them.
        ...card(), lore_entries: kind === "lore" ? [entry(["k"], "x")] : [], ...(kind === "card" ? { card: kept("kept") } : {}),
        ...(kind === "notes" ? { creator_notes_multilingual: { en: "n".repeat(260_000) } } : {}),
      });
      const named = await server(store).keys(`${kind}/${made.id}/`);
      expect(named.length, kind).toBeGreaterThan(0);
      const [old, young] = [`${kind}/${made.id}/${newTag()}/00`, `${kind}/${made.id}/${newTag()}/00`];
      await server(store).put(old, kind === "lore" ? { entries: [] } : { f: kind === "notes" ? "notes" : "text", s: "x" });
      await server(store).put(young, kind === "lore" ? { entries: [] } : { f: kind === "notes" ? "notes" : "text", s: "x" });
      return { old, young, named };
    },
  })),
  {
    name: "a card the assistant wrote, and the stop asked for it",
    async make(_w, store) {
      const [old, young] = [`t/assist/${newId()}`, `t/assist/${newId()}`];
      await server(store).put(old, assistRoot(null));
      await server(store).put(young, assistRoot(null));
      await server(store).put(`${old}/stop`, { asked: true });
      return { old, young, gone: [`${old}/stop`] };
    },
  },
  {
    name: "a slice of what a card began with that its root does not name",
    async make(_w, store) {
      const id = newId();
      const set = newTag();
      await server(store).put(`t/assist/${id}`, assistRoot({ set, count: 1 }));
      const named = [`ta/${id}/${set}/00`];
      await server(store).put(named[0], { f: "e", s: "{}" });
      const [old, young] = [`ta/${id}/${newTag()}/00`, `ta/${newId()}/${newTag()}/00`];
      await server(store).put(old, { f: "e", s: "{}" });
      await server(store).put(young, { f: "e", s: "{}" });
      return { old, young, named };
    },
  },
  {
    name: "an image",
    async make(_w, store) {
      const [old, young] = [`media/${newId()}`, `media/${newId()}`];
      await server(store).put(old, image());
      await server(store).put(young, image());
      return { old, young };
    },
  },
];

describe("an orphan older than a day goes, a younger one stays", () => {
  test.each(KINDS.map((kind) => [kind.name, kind] as const))("%s", async (_name, kind) => {
    fakeClock();
    const store = new FakeStore();
    const w = await windowOn(store);
    const { old, young, named = [], gone = [] } = await kind.make(w, store);
    age(store, [old, ...named, ...gone], 24 + 1 / 60);
    age(store, [young], 23);
    const before = await server(store).left();
    expect(await w.sweep.sweepIfDue()).toBeGreaterThan(0);
    await w.kv.idle();
    await sweptToTheEnd(store);
    expect(await server(store).has(old)).toBe(false);
    expect(await server(store).has(young)).toBe(true);
    for (const key of named) expect(await server(store).has(key), key).toBe(true);
    // Nothing else went with it, but what was the old one's own.
    const after = await server(store).left();
    if (kind.name !== "a conversation without its card") {
      expect(after).toEqual(before.filter((key) => key !== old && !gone.includes(key)));
    }
  });
});

describe("the sweep", () => {
  test("a marked card is finished whatever its age", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    const made = await a.data.characters.create({ ...card({ greeting: "Hi." }), lore_entries: [entry(["k"], "x")] });
    await a.data.characters.uploadAvatar(made.id, PNG());
    await start(a, made.id);
    await a.kv.idle();
    // The mark is written, and the window stops there.
    const halted = haltAfter(a, "set", new RegExp(`^char/${made.id}$`));
    void a.data.characters.remove(made.id);
    await halted;
    expect((await server(store).left()).length).toBeGreaterThan(3);

    const b = await windowOn(store);
    await b.sweep.sweepIfDue();
    await b.kv.idle();
    await sweptToTheEnd(store);
    expect(await server(store).left()).toEqual([]);
  });

  test("nothing that a root names is ever swept", async () => {
    fakeClock();
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create({
      ...card(), lore_entries: [entry(["k"], "x")], card: kept("t".repeat(300_000)),
      creator_notes_multilingual: { en: "n".repeat(260_000) },
    });
    await w.data.characters.uploadAvatar(made.id, PNG());
    const persona = await w.data.personas.create({ name: "Ada", description: "", is_default: false });
    await w.data.personas.uploadAvatar(persona.id, PNG());
    const c = await start(w, made.id);
    for (let i = 0; i < 4; i++) await say(w, c.id);
    await w.data.conversations.update(c.id, { summary: "So far." });
    await w.data.conversations.setWallpaper(c.id, PNG());
    await server(store).put(`t/${c.id}`, {});
    await w.kv.idle();
    const before = await server(store).left();
    for (const prefix of ["lore/", "card/", "notes/", "m/", "fs/", "f/", "t/"]) {
      expect(before.some((key) => key.startsWith(prefix)), prefix).toBe(true);
    }
    expect(before.filter((key) => key.startsWith("media/"))).toHaveLength(3);

    await ageAll(store, 25);
    const later = await windowOn(store);
    expect(await later.sweep.sweepIfDue()).toBe(0);
    await later.kv.idle();
    expect(swept(later)).toBe(true);
    await sweptToTheEnd(store);
    expect(await server(store).left()).toEqual(before);
    const read = await later.data.conversations.get(c.id);
    expect(read.messages).toHaveLength(4);
    expect(read).not.toHaveProperty("incomplete");
  });

  test("the sweep leaves Spending alone: no listing of it, and a call outlives what it was made for", async () => {
    fakeClock();
    const store = new FakeStore();
    const kept = { day: "2026-11-12", w: "0123456789ab", taken: [], lines: { a1: { id: "a1", conversation_id: newId(), card_id: newId() } } };
    await server(store).put("spend/2026-11-12/0123456789ab", kept);
    await server(store).put("meta/spending", { since: "2026-11-12T10:00:00.000+00:00" });
    await ageAll(store, 25);
    const w = await windowOn(store);
    expect(await w.sweep.sweepIfDue()).toBe(0);
    await w.kv.idle();
    expect(swept(w)).toBe(true);
    await sweptToTheEnd(store);
    expect(await server(store).value("spend/2026-11-12/0123456789ab")).toEqual(kept);
    expect(await server(store).has("meta/spending")).toBe(true);
    expect(w.calls.filter(({ key }) => key.startsWith("spend/"))).toEqual([]);
  });

  test("a leaf of versions no message names goes after a day, a named one stays, in the tail or in a page", async () => {
    fakeClock();
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create(card({ greeting: "Hello." }));
    const c = await start(w, made.id);
    const versions = (n: number) => Array.from({ length: n }, (_, i) => `${i}`.padEnd(60_000, "v"));
    // A reply of six versions of 60 KB, which keeps some apart, then put in a page by what follows.
    const reply = await w.story.append(c.id, {
      id: newId(), role: "assistant", variants: versions(1), active_index: 0, meta: {}, created_at: "2026-11-12T10:00:00+00:00",
    }, newId());
    for (let i = 1; i < 6; i++) {
      await w.story.writeVersion(c.id, {
        key: newId(), target: { id: reply.id, at: 1, index: i }, continues: false,
        reply: { body: versions(6)[i], ending: {}, atCeiling: false, sent: null, cut: null }, now: "2026-11-12T10:00:00+00:00",
      });
    }
    for (let i = 0; i < 4; i++) await say(w, c.id);
    await w.kv.idle();
    const named = await server(store).keys(`v/${c.id}/`);
    expect(named.length).toBeGreaterThan(0);
    const root = (await server(store).value<{ pages: unknown[] }>(`c/${c.id}`))!;
    expect(root.pages.length).toBeGreaterThan(0);
    const leaf = (owner: string, name: string) => server(store).put(`v/${owner}/${name}`, { m: newId(), v: { 1: { t: "lost" } } });
    const lost = [`v/${c.id}/00000001-${newTag()}`, `v/${c.id}/00000090-${newTag()}`, `v/${newId()}/00000001-${newTag()}`];
    for (const key of lost) await leaf(key.split("/")[1], key.split("/")[2]);
    await ageAll(store, 25);
    const later = await windowOn(store);
    await later.sweep.sweepIfDue();
    await sweptToTheEnd(store);
    for (const key of lost) expect(await server(store).has(key), key).toBe(false);
    expect((await server(store).keys("v/")).sort()).toEqual([...named].sort());
    const whole = await later.story.readWhole(c.id);
    expect(whole!.incomplete).toBe(false);
    expect(whole!.messages[1].variants).toEqual(versions(6));
  });

  test("a record whose page of a message with versions apart cannot be read keeps that message's version leaves", async () => {
    fakeClock();
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create(card({ greeting: "Hello." }));
    const c = await start(w, made.id);
    const versions = (n: number) => Array.from({ length: n }, (_, i) => `${i}`.padEnd(60_000, "v"));
    const reply = await w.story.append(c.id, {
      id: newId(), role: "assistant", variants: versions(1), active_index: 0, meta: {}, created_at: "2026-11-12T10:00:00+00:00",
    }, newId());
    for (let i = 1; i < 6; i++) {
      await w.story.writeVersion(c.id, {
        key: newId(), target: { id: reply.id, at: 1, index: i }, continues: false,
        reply: { body: versions(6)[i], ending: {}, atCeiling: false, sent: null, cut: null }, now: "2026-11-12T10:00:00+00:00",
      });
    }
    for (let i = 0; i < 4; i++) await say(w, c.id);
    await w.kv.idle();
    const leaves = await server(store).keys(`v/${c.id}/`);
    expect(leaves.length).toBeGreaterThan(0);
    // The page holding it is gone, as in a race with an edit that wrote it anew and deleted the old.
    const root = (await server(store).value<{ pages: { n: string; f: number; l: number }[] }>(`c/${c.id}`))!;
    const holding = root.pages.find((p) => p.f <= 1 && 1 <= p.l)!;
    await new FakeHost(store).storage.delete({ key: `m/${c.id}/${holding.n}` });
    await ageAll(store, 25);
    const later = await windowOn(store);
    await later.sweep.sweepIfDue();
    await sweptToTheEnd(store);
    expect((await server(store).keys(`v/${c.id}/`)).sort()).toEqual([...leaves].sort());
  });

  test("greeting slices a card names stay; those of an older set go", async () => {
    fakeClock();
    const store = new FakeStore();
    const w = await windowOn(store);
    const greetings = Array.from({ length: 10 }, (_, i) => `${i}`.padEnd(100_000, "g"));
    const made = await w.data.characters.create(card({ greeting: "Hello.", alternate_greetings: greetings }));
    const named = await server(store).keys(`greet/${made.id}/`);
    expect(named.length).toBeGreaterThan(1);
    const lost = `greet/${made.id}/${newTag()}/00`;
    await server(store).put(lost, { f: "greet", s: "old" });
    await ageAll(store, 25);
    const later = await windowOn(store);
    await later.sweep.sweepIfDue();
    await sweptToTheEnd(store);
    expect(await server(store).has(lost)).toBe(false);
    expect((await server(store).keys(`greet/${made.id}/`)).sort()).toEqual([...named].sort());
    const read = await later.data.characters.get(made.id);
    expect(read).toMatchObject({ greeting: "Hello.", alternate_greetings: greetings });
    expect(read).not.toHaveProperty("incomplete");
  });

  test("the slices a memory's root names stay, in every set; a set it does not name goes", async () => {
    fakeClock();
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create(card());
    const convo = await start(w, made.id);
    // Facts past what the root holds beside its sets, three times over: a set each time.
    for (let i = 0; i < 60; i++) await w.data.memories.create(convo.id, { content: `Fact ${i} `.padEnd(1_500, "f") });
    const root = (await server(store).value<{ sliced: { set: string; count: number }[] }>(`f/${convo.id}`))!;
    expect(root.sliced.length).toBeGreaterThan(1);
    const named = await server(store).keys(`ff/${convo.id}/`);
    const orphan = `ff/${convo.id}/${newTag()}/00`;
    await server(store).put(orphan, { f: "memory", s: "{}" });
    await ageAll(store, 25);

    const later = await windowOn(store);
    await later.sweep.sweepIfDue();
    await sweptToTheEnd(store);

    expect(await server(store).has(orphan)).toBe(false);
    expect((await server(store).keys(`ff/${convo.id}/`)).sort()).toEqual([...named].sort());
    expect(await later.data.memories.list(convo.id)).toHaveLength(60);
  });

  test("a slice numbered past what its set counts goes, in a set the root names", async () => {
    fakeClock();
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create(card());
    const convo = await start(w, made.id);
    for (let i = 0; i < 60; i++) await w.data.memories.create(convo.id, { content: `Fact ${i} `.padEnd(1_500, "f") });
    const root = (await server(store).value<{ sliced: { set: string; count: number }[] }>(`f/${convo.id}`))!;
    const { set, count } = root.sliced[0];
    const named = await server(store).keys(`ff/${convo.id}/`);
    // Slices of a named set that its count leaves out: nothing reads them.
    const past = [count, count + 1].map((n) => `ff/${convo.id}/${set}/${String(n).padStart(2, "0")}`);
    for (const key of past) await server(store).put(key, { f: "memory", s: "{}" });
    await ageAll(store, 25);

    const later = await windowOn(store);
    await later.sweep.sweepIfDue();
    await sweptToTheEnd(store);

    for (const key of past) expect(await server(store).has(key)).toBe(false);
    expect((await server(store).keys(`ff/${convo.id}/`)).sort()).toEqual([...named].sort());
    expect(await later.data.memories.list(convo.id)).toHaveLength(60);
  });

  test("a record whose list of pages cannot be read keeps all its pages", async () => {
    fakeClock();
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create(card());
    // The read lets such a list through: what it names cannot be told, so its pages are all taken
    // as named. No image here: the list of conversations, which the images need, refuses it.
    const odd = newId();
    await server(store).put(`c/${odd}`, { ...bareStory(odd, made.id), pages: [7] });
    await server(store).put(`f/${odd}`, bareMemory());
    await server(store).put(`m/${odd}/0000-${newTag()}`, { messages: [] });
    const before = await server(store).left();
    await ageAll(store, 25);
    expect(await w.sweep.sweepIfDue()).toBe(0);
    await w.kv.idle();
    await sweptToTheEnd(store);
    expect(await server(store).left()).toEqual(before);
  });

  test("a key with no date is never swept", async () => {
    fakeClock();
    const store = new FakeStore();
    const w = await windowOn(store);
    const orphans = [`f/${newId()}`, `t/${newId()}`, `media/${newId()}`, `m/${newId()}/0000-${newTag()}`];
    await server(store).put(orphans[0], bareMemory());
    await server(store).put(orphans[1], {});
    await server(store).put(orphans[2], image());
    await server(store).put(orphans[3], { messages: [] });
    for (const key of orphans) store.setDate(key, null);
    await w.sweep.sweepIfDue();
    expect(swept(w)).toBe(true);
    await sweptToTheEnd(store);
    expect(await server(store).left()).toEqual([...orphans].sort());
  });

  test("the device's clock, two hours behind or ahead, changes nothing", async () => {
    fakeClock();
    for (const ahead of [2 * HOUR, -2 * HOUR]) {
      const store = new FakeStore();
      // The server's clock is the device's, less `ahead`.
      const apply = store.apply.bind(store);
      store.apply = (call, args) => {
        const device = Date.now();
        vi.setSystemTime(device - ahead);
        try {
          return apply(call, args);
        } finally {
          vi.setSystemTime(device);
        }
      };
      const w = await windowOn(store);
      const [old, young] = [`media/${newId()}`, `media/${newId()}`];
      const [oldMemory, youngMemory] = [`f/${newId()}`, `f/${newId()}`];
      for (const key of [old, young]) await server(store).put(key, image());
      for (const key of [oldMemory, youngMemory]) await server(store).put(key, bareMemory());
      const serverNow = Date.now() - ahead;
      for (const key of [old, oldMemory]) store.setDate(key, serverTime(serverNow - 25 * HOUR));
      for (const key of [young, youngMemory]) store.setDate(key, serverTime(serverNow - 23 * HOUR));
      expect(await w.sweep.serverNow()).toBe(serverTime(serverNow));
      expect(await w.sweep.sweepIfDue()).toBe(2);
      expect(await server(store).left(), String(ahead)).toEqual([youngMemory, young].sort());
      // A day later by the server, and not by the device: due again.
      const marked = await server(store).value<{ last: string }>("meta/swept");
      expect(marked?.last).toBe(serverTime(serverNow));
    }
  });

  test("a page written, then twenty-five hours, then a sweep, then the update that names it: the story reads whole", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    const made = await a.data.characters.create(card());
    const c = await start(a, made.id);
    // Two messages: the third puts the oldest in a page.
    for (let i = 0; i < 2; i++) await say(a, c.id);
    await a.kv.idle();
    const b = await windowOn(store);

    let reached!: () => void;
    const there = new Promise<void>((resolve) => (reached = resolve));
    let letGo!: () => void;
    const gate = new Promise<void>((resolve) => (letGo = resolve));
    a.after = async (call, key) => {
      if (call !== "set" || !key.startsWith(`m/${c.id}/`)) return;
      a.after = null;
      reached();
      await gate;
    };
    const third = say(a, c.id);
    await there;
    pass(25 * HOUR);
    const page = (await server(store).keys(`m/${c.id}/`))[0];
    expect(await b.sweep.sweepIfDue()).toBe(1);
    await sweptToTheEnd(store);
    expect(await server(store).has(page)).toBe(false);
    letGo();
    await third;
    await a.kv.idle();

    const read = await b.data.conversations.get(c.id);
    expect(read.messages).toHaveLength(3);
    expect(read).not.toHaveProperty("incomplete");
    expect((await server(store).keys(`m/${c.id}/`)).length).toBeGreaterThan(0);
  });

  test("a stop asked for a turn goes with its root, a day after its conversation went", async () => {
    fakeClock();
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create(card());
    const [lost, kept] = [newId(), newId()];
    await server(store).put(`c/${kept}`, bareStory(kept, made.id));
    for (const id of [lost, kept]) await server(store).put(`t/${id}/stop`, { reply: newId() });
    age(store, [`t/${lost}/stop`, `t/${kept}/stop`], 25);
    await w.sweep.sweepIfDue();
    await sweptToTheEnd(store);
    expect(await server(store).has(`t/${lost}/stop`)).toBe(false);
    expect(await server(store).has(`t/${kept}/stop`)).toBe(true);
  });

  test("a child root whose conversation appears just before its removal stays", async () => {
    fakeClock();
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create(card());
    const [memory, turn] = [newId(), newId()];
    await server(store).put(`f/${memory}`, bareMemory());
    await server(store).put(`t/${turn}`, {});
    age(store, [`f/${memory}`, `t/${turn}`], 25);
    w.before = async (call, key) => {
      if (call !== "list") return;
      for (const id of [memory, turn]) {
        if (key === `c/${id}` && !(await server(store).has(key))) await server(store).put(key, bareStory(id, made.id));
      }
    };
    await w.sweep.sweepIfDue();
    expect(swept(w)).toBe(true);
    await sweptToTheEnd(store);
    expect(await server(store).has(`f/${memory}`)).toBe(true);
    expect(await server(store).has(`t/${turn}`)).toBe(true);
  });

  test("a child root that changed since it was listed stays", async () => {
    fakeClock();
    const store = new FakeStore();
    const w = await windowOn(store);
    const [memory, turn] = [newId(), newId()];
    await server(store).put(`f/${memory}`, bareMemory());
    await server(store).put(`t/${turn}`, {});
    age(store, [`f/${memory}`, `t/${turn}`], 25);
    // Written again by another window between the listing and the removal.
    w.before = async (call, key) => {
      if (call !== "list") return;
      if (key === `c/${memory}`) await server(store).put(`f/${memory}`, { ...bareMemory(), summary: "Since." });
      if (key === `c/${turn}`) await server(store).put(`t/${turn}`, { since: true });
    };
    await w.sweep.sweepIfDue();
    expect(swept(w)).toBe(true);
    await sweptToTheEnd(store);
    expect((await server(store).value(`f/${memory}`))?.summary).toBe("Since.");
    expect((await server(store).value(`t/${turn}`))?.since).toBe(true);
  });

  test("the leftovers of a conversation deleted and halted all go in one sweep", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    const made = await a.data.characters.create(card());
    const c = await start(a, made.id);
    for (let i = 0; i < 4; i++) await say(a, c.id);
    await a.data.conversations.update(c.id, { summary: "So far." });
    await a.data.conversations.setWallpaper(c.id, PNG());
    await server(store).put(`t/${c.id}`, {});
    await a.kv.idle();
    const cardKeys = [`char/${made.id}`];
    const halted = haltAfter(a, "delete", new RegExp(`^c/${c.id}$`));
    void a.data.conversations.remove(c.id);
    await halted;
    const left = await server(store).left();
    for (const prefix of [`f/${c.id}`, `t/${c.id}`, `m/${c.id}/`, `fs/${c.id}/`, "media/"]) {
      expect(left.some((key) => key.startsWith(prefix)), prefix).toBe(true);
    }

    await ageAll(store, 25);
    const b = await windowOn(store);
    await b.sweep.sweepIfDue();
    await sweptToTheEnd(store);
    expect(await server(store).left()).toEqual(cardKeys);
  });

  test("opened three times a day for three days, it sweeps three times", async () => {
    fakeClock();
    const store = new FakeStore();
    let sweeps = 0;
    for (let opening = 0; opening < 9; opening++) {
      const w = await windowOn(store);
      await w.sweep.sweepIfDue();
      if (swept(w)) sweeps++;
      pass(8 * HOUR);
    }
    expect(sweeps).toBe(3);
  });

  test("two windows opened at once sweep once", async () => {
    fakeClock();
    const store = new FakeStore();
    // A storage opened, and swept once a day ago.
    await (await windowOn(store)).sweep.sweepIfDue();
    pass(25 * HOUR);
    const a = await windowOn(store);
    const b = await windowOn(store);
    // Both read the mark before either writes it, each at a time of its own: only the change, which
    // looks at the mark again as it reads it, can tell the second it is too late.
    const reads = (w: Win) => new Promise<void>((resolve) => {
      w.after = (call, key) => {
        if (call === "get" && key === "meta/swept") resolve();
      };
    });
    const [aRead, bRead] = [reads(a), reads(b)];
    let held = false;
    a.before = async (call, key) => {
      if (call !== "set" || key !== "meta/swept" || held) return;
      held = true;
      await bRead;
    };
    const first = a.sweep.sweepIfDue();
    await aRead;
    pass(1000);
    const second = b.sweep.sweepIfDue();
    await Promise.all([first, second]);
    expect(held).toBe(true);
    expect([swept(a), swept(b)].filter(Boolean)).toHaveLength(1);
    await sweptToTheEnd(store);
  });

  test("a large sweep never has more than forty calls in flight", async () => {
    fakeClock();
    const store = new FakeStore();
    const w = await windowOn(store);
    // More than forty owners with leftovers each, and as many cards marked for deletion with
    // slices: batches run inside batches, and the calls still go out forty at most.
    for (let i = 0; i < 41; i++) {
      const id = newId();
      for (let p = 0; p < 2; p++) await server(store).put(`m/${id}/000${p}-${newTag()}`, { messages: [] });
      const marked = newId();
      await server(store).put(`char/${marked}`, { deleting: true, lore: null, avatar: null, card: null, notes: null });
      for (let s = 0; s < 2; s++) await server(store).put(`lore/${marked}/${newTag()}/0${s}`, { entries: [] });
    }
    await ageAll(store, 25);
    let flying = 0;
    let most = 0;
    w.before = async () => {
      flying++;
      most = Math.max(most, flying);
      // Long enough for every call started at once to be counted.
      await new Promise((resolve) => setTimeout(resolve, 0));
      flying--;
    };
    await w.sweep.sweepIfDue();
    await w.kv.idle();
    expect(swept(w)).toBe(true);
    await sweptToTheEnd(store);
    expect(await server(store).left()).toEqual([]);
    expect(most).toBeLessThanOrEqual(40);
  }, 60_000);

  test("a sweep cut short is done again at the next opening", async () => {
    fakeClock();
    const store = new FakeStore();
    const orphans = [`media/${newId()}`, `media/${newId()}`, `media/${newId()}`];
    const a = await windowOn(store);
    for (const key of orphans) await server(store).put(key, image());
    age(store, orphans, 25);
    const halted = haltAfter(a, "delete", /^media\//);
    void a.sweep.sweepIfDue();
    await halted;
    const left = await server(store).left();
    expect(left.length).toBeGreaterThan(0);
    expect(left.length).toBeLessThan(3);
    expect((await server(store).value("meta/swept"))?.last).toBeUndefined();

    // Within ten minutes, the sweep that started is taken to be still at it.
    pass(5 * MINUTE);
    const b = await windowOn(store);
    expect(await b.sweep.sweepIfDue()).toBe(0);
    expect(swept(b)).toBe(false);

    pass(6 * MINUTE);
    const c = await windowOn(store);
    expect(await c.sweep.sweepIfDue()).toBe(left.length);
    expect(await server(store).left()).toEqual([]);
    expect((await server(store).value("meta/swept"))?.last).toEqual(expect.any(String));
  });

  test("a full store can still be swept", async () => {
    fakeClock();
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create(card());
    const orphans = [`media/${newId()}`, `f/${newId()}`, `lore/${made.id}/${newTag()}/00`];
    await server(store).put(orphans[0], image());
    await server(store).put(orphans[1], bareMemory());
    await server(store).put(orphans[2], { entries: [] });
    age(store, orphans, 25);
    store.quota = await server(store).size();
    expect(await w.sweep.sweepIfDue()).toBe(3);
    expect(await server(store).left()).toEqual([`char/${made.id}`]);
    // Nothing could be noted: the next opening sweeps again.
    expect(await server(store).has("meta/swept")).toBe(false);
  });

  test("a store full as the start is noted is swept all the same, and nothing is noted", async () => {
    fakeClock();
    const store = new FakeStore();
    await (await windowOn(store)).sweep.sweepIfDue();
    await sweptToTheEnd(store);
    pass(25 * HOUR);
    const orphans = [`media/${newId()}`, `f/${newId()}`];
    await server(store).put(orphans[0], image());
    await server(store).put(orphans[1], bareMemory());
    age(store, orphans, 25);
    const clock = await server(store).value("meta/clock");
    const noted = await server(store).value("meta/swept");
    const w = await windowOn(store);
    // The clock is written, so the time is told; the storage is full when the start is noted.
    w.before = (call, key) => {
      if (call !== "set" || key !== "meta/swept") return;
      w.before = null;
      w.host.failNext("set", "quota_exceeded");
    };
    expect(await w.sweep.sweepIfDue()).toBe(2);
    expect(await server(store).value("meta/clock")).not.toEqual(clock);
    expect(await server(store).left()).toEqual([]);
    expect(await server(store).value("meta/swept")).toEqual(noted);
  });

  test("everything is listed first, and the roots are read after", async () => {
    fakeClock();
    const store = new FakeStore();
    const w = await windowOn(store);
    // A root of each kind to read: a card marked, a record with a page it does not name, a memory
    // with a line it does not name, a card with a slice of an old set, and an image.
    const marked = await w.data.characters.create(card());
    await server(store).put(`char/${marked.id}`, { ...(await server(store).value(`char/${marked.id}`)), deleting: true });
    const made = await w.data.characters.create({ ...card(), lore_entries: [entry(["k"], "x")] });
    const c = await start(w, made.id);
    await w.kv.idle();
    await server(store).put(`m/${c.id}/0000-${newTag()}`, { messages: [] });
    await server(store).put(`fs/${c.id}/00000000-${newTag()}`, { text: "x" });
    await server(store).put(`lore/${made.id}/${newTag()}/00`, { entries: [] });
    await server(store).put(`media/${newId()}`, image());
    await ageAll(store, 25);
    const later = await windowOn(store);
    await later.sweep.sweepIfDue();
    await later.kv.idle();
    await sweptToTheEnd(store);
    // From the noting of its start: the window read the settings when it opened, before any sweep.
    const begun = later.calls.findIndex((c) => c.call === "set" && c.key === "meta/swept");
    expect(begun).toBeGreaterThanOrEqual(0);
    const calls = later.calls.slice(begun);
    // Every prefix listed before the first root is read; the clock's own calls under meta/ aside.
    const firstRead = calls.findIndex((c) => c.call === "get" && !c.key.startsWith("meta/"));
    expect(firstRead).toBeGreaterThanOrEqual(0);
    for (const prefix of ["c/", "char/", "per/", "f/", "t/", "m/", "fs/", "lore/", "card/", "notes/", "media/"]) {
      const listing = calls.findIndex((c) => c.call === "list" && c.key === prefix);
      expect(listing, prefix).toBeGreaterThanOrEqual(0);
      expect(listing, prefix).toBeLessThan(firstRead);
    }
    // And every kind of root was read, after.
    const read = calls.slice(firstRead).filter((c) => c.call === "get").map((c) => c.key);
    for (const key of [`char/${marked.id}`, `c/${c.id}`, `f/${c.id}`, `char/${made.id}`]) expect(read, key).toContain(key);
  });

  test("a full store swept before can still be swept a day later", async () => {
    fakeClock();
    const store = new FakeStore();
    const w = await windowOn(store);
    await w.sweep.sweepIfDue();
    await sweptToTheEnd(store);
    pass(30 * HOUR);
    const orphans = [`media/${newId()}`, `f/${newId()}`];
    const young = `media/${newId()}`;
    await server(store).put(orphans[0], image());
    await server(store).put(orphans[1], bareMemory());
    await server(store).put(young, image());
    // The server's time can then only be told by what it wrote last, at the end of that sweep, thirty
    // hours ago: the orphans are older than that by more than a day. The young one is more than a
    // day old by now, but not by that date, and that date is all there is to go by.
    age(store, orphans, 30 + 25);
    age(store, [young], 25);
    const clock = await server(store).value("meta/clock");
    const noted = await server(store).value("meta/swept");
    store.quota = await server(store).size();
    const later = await windowOn(store);
    expect(await later.sweep.sweepIfDue()).toBe(2);
    expect(await server(store).left()).toEqual([young]);
    // The clock could not be written, and nothing was noted.
    expect(await server(store).value("meta/clock")).toEqual(clock);
    expect(await server(store).value("meta/swept")).toEqual(noted);
  });

  test("a store that filled during a sweep can still be swept", async () => {
    fakeClock();
    const store = new FakeStore();
    await (await windowOn(store)).sweep.sweepIfDue();
    pass(25 * HOUR);
    const orphan = `media/${newId()}`;
    await server(store).put(orphan, image());
    age(store, [orphan], 30);
    // A sweep marks that it started, and its window stops there; the storage is full after it.
    const a = await windowOn(store);
    const halted = haltAfter(a, "set", /^meta\/swept$/);
    void a.sweep.sweepIfDue();
    await halted;
    expect((await server(store).value<{ started?: string }>("meta/swept"))?.started).toEqual(expect.any(String));
    store.quota = await server(store).size();
    // The latest date the server wrote is that mark's, an hour on as well: the sweep it names cannot
    // be told to be over, and is not waited for.
    pass(HOUR);
    const b = await windowOn(store);
    expect(await b.sweep.sweepIfDue()).toBe(1);
    expect(await server(store).left()).toEqual([]);
  });

  test("a clock whose date cannot be read sweeps nothing and notes nothing", async () => {
    fakeClock();
    const store = new FakeStore();
    const w = await windowOn(store);
    const orphans = [`media/${newId()}`, `f/${newId()}`];
    await server(store).put(orphans[0], image());
    await server(store).put(orphans[1], bareMemory());
    age(store, orphans, 25);
    // The clock is written, so the storage is not full, but the server gives it no date.
    w.after = (call, key) => {
      if (call === "set" && key === "meta/clock") store.setDate(key, null);
    };
    expect(await w.sweep.sweepIfDue()).toBe(0);
    expect(swept(w)).toBe(false);
    expect(await server(store).left()).toEqual([...orphans].sort());
    expect(await server(store).has("meta/swept")).toBe(false);
  });

  test("a listing that fails stops it before anything is removed", async () => {
    fakeClock();
    const store = new FakeStore();
    const w = await windowOn(store);
    const orphans = [`media/${newId()}`, `f/${newId()}`, `fs/${newId()}/00000000-${newTag()}`];
    await server(store).put(orphans[0], image());
    await server(store).put(orphans[1], bareMemory());
    await server(store).put(orphans[2], { text: "x" });
    age(store, orphans, 25);
    w.before = (call, key) => {
      if (call === "list" && key === "fs/") w.host.failNext("list", "invalid_path");
    };
    expect(await w.sweep.sweepIfDue()).toBe(0);
    expect(w.calls.filter((c) => c.call === "delete")).toEqual([]);
    expect(await server(store).left()).toEqual([...orphans].sort());
    expect((await server(store).value("meta/swept"))?.last).toBeUndefined();
  });

  test("a card half deleted is finished", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    const made = await a.data.characters.create({ ...card(), lore_entries: [entry(["k"], "x")] });
    await a.data.characters.uploadAvatar(made.id, PNG());
    const [x, y] = [await start(a, made.id), await start(a, made.id)];
    await a.kv.idle();
    // Marked, then one of its conversations gone, and the window stops.
    const halted = haltAfter(a, "delete", /^c\//);
    void a.data.characters.remove(made.id);
    await halted;
    const there = await server(store).left();
    expect(there).toContain(`char/${made.id}`);
    expect(there.filter((key) => key.startsWith("c/"))).toHaveLength(1);

    const b = await windowOn(store);
    await b.sweep.sweepIfDue();
    await b.kv.idle();
    await sweptToTheEnd(store);
    const left = await server(store).left();
    for (const key of left) expect(key).not.toMatch(new RegExp(`${made.id}|^c/|^media/`));
    // What the first conversation left is young: it waits for its day.
    const gone = [x.id, y.id].find((id) => left.includes(`f/${id}`));
    expect(left).toEqual([`f/${gone}`, `t/${gone}`]);
    pass(25 * HOUR);
    const c = await windowOn(store);
    await c.sweep.sweepIfDue();
    expect(swept(c)).toBe(true);
    await sweptToTheEnd(store);
    expect(await server(store).left()).toEqual([]);
  });

  test("a failure in it never reaches the caller of sweepIfDue", async () => {
    fakeClock();
    const store = new FakeStore();
    const orphans = [`media/${newId()}`];
    await server(store).put(orphans[0], image());
    age(store, orphans, 25);
    // A removal refused in the middle of a sweep, then a listing, a read and a write refused before
    // one, each in a window of its own.
    const faults = [["delete", "invalid_path"], ["list", "invalid_path"], ["get", "invalid_path"], ["set", "invalid_value"]] as const;
    for (const [call, code] of faults) {
      const w = await windowOn(store);
      w.host.failNext(call, code);
      await expect(w.sweep.sweepIfDue(), call).resolves.toBe(0);
      if (call === "delete") expect(swept(w)).toBe(true);
    }
    expect(await server(store).left()).toEqual([...orphans].sort());
  });
});
