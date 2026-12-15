import { describe, expect, test } from "vitest";
import type { CharacterInput } from "../types";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import { openWindow } from "./fake/window";
import type { Fields, PageRef, Story, StoredMessage } from "./story";

type Hook = (call: Call, key: string) => void | Promise<void>;

/** A window, with its own modules and the calls it made. Opened one after the other, never at once. */
async function windowOn(store: FakeStore) {
  const { host, data } = await openWindow(store);
  const story = await import("./story");
  const kv = await import("./kv");
  const search = await import("./search");
  const calls: { call: Call; key: string }[] = [];
  const w = { host, data, story, kv, search, calls, before: null as Hook | null };
  host.beforeCall = async (call, key) => {
    calls.push({ call, key });
    await w.before?.(call, key);
  };
  return w;
}

type Win = Awaited<ReturnType<typeof windowOn>>;

/** The keys this window asked to read since `calls` was last emptied. */
const reads = (w: Win) => w.calls.filter((c) => c.call === "get").map((c) => c.key);
const listings = (w: Win) => w.calls.filter((c) => c.call === "list").map((c) => c.key);

/** The server as a test sees it, with no window in between. */
function server(store: FakeStore) {
  const { storage } = new FakeHost(store);
  return {
    value: async <T = Record<string, unknown>>(key: string) => (await storage.get({ key })).value as T,
    put: (key: string, value: unknown) => storage.set({ key, value }),
    /** Damaged, its line still the one it had. */
    damage: async (key: string, change: object) => {
      const { metadata } = (await storage.list({ prefix: key })).items[0];
      await storage.set({ key, value: { ...((await storage.get({ key })).value as object), ...change }, metadata: metadata ?? {} });
    },
    drop: (key: string) => storage.delete({ key }),
  };
}

const card = (name = "Serana") => ({ name, greeting: "" }) as unknown as CharacterInput;

let next = 0;
/** 32 hex digits, a new one each time. */
const newId = () => (++next).toString(16).padStart(32, "0");

/** A time as the server writes it, `s` seconds after ten. */
const at = (s: number) => new Date(Date.UTC(2026, 11, 1, 10, 0, s)).toISOString().slice(0, 19) + "+00:00";

/** What a message says: a text, or its versions and the one shown. */
type Said = string | [versions: string[], shown: number];

/** A conversation of these messages, the first at 0, all at the moment `s`, which places it in the
 *  list. */
async function told(w: Win, character: string, messages: Said[], s = 0): Promise<string> {
  const id = newId();
  const fields: Fields = {
    character_id: character, persona_id: null, title: "", author_note: "", model: null, client_id: null,
    forked_from: null, wallpaper: null, wallpaper_opacity: 0.25, backdrop: "auto", backdrop_strength: null,
    play_style: "balanced", play_overrides: null, created_at: at(s), updated_at: at(s),
  };
  await w.story.create(id, fields, messages.map((said, position): StoredMessage => ({
    id: newId(), role: position % 2 ? "user" : "assistant", variants: typeof said === "string" ? [said] : said[0],
    active_index: typeof said === "string" ? 0 : said[1], meta: {}, position, created_at: at(s),
  })));
  return id;
}

/** A card, and a window that searches. */
async function aCard() {
  const store = new FakeStore();
  const w = await windowOn(store);
  const character = (await w.data.characters.create(card())).id;
  return { store, w, character };
}

const found = async (w: Win, words: string) => (await w.data.conversations.search(words)).map((f) => [f.id, f.position]);

/** A search given up once `count` of the calls that `which` picks are on their way. What it gives back
 *  lets them fail, or be answered, and is over well after any of them would have been made again. */
async function givenUp(v: Win, which: (call: Call, key: string) => boolean, count: number, fails = false): Promise<() => Promise<void>> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const gone = new AbortController();
  let waiting = 0;
  v.calls.length = 0;
  v.before = async (call, key) => {
    if (gone.signal.aborted || !which(call, key)) return;
    waiting++;
    await held;
    if (fails) throw new Error("No answer.");
  };
  const refused = expect(v.data.conversations.search("nowhere", { signal: gone.signal })).rejects.toMatchObject({ name: "AbortError" });
  while (waiting < count) await new Promise((done) => setTimeout(done, 1));
  gone.abort(new DOMException("Aborted", "AbortError"));
  await refused;
  return async () => {
    release();
    await new Promise((done) => setTimeout(done, 300));
  };
}

/** What a search reads of these stories, in this order, for a word none of them holds, when `room`
 *  characters at most are kept. */
async function readWithin(v: Win, room: number, ids: string[]): Promise<string[]> {
  const lines = new Map((await v.story.lines()).map((line) => [line.id, line]));
  v.calls.length = 0;
  expect(await v.search.search(ids.map((id) => lines.get(id)!), "nowhere", () => false, room)).toEqual([]);
  return reads(v);
}

/** A text of this many characters that says `word` first. */
const long = (word: string, size = 5_000) => `${word} `.padEnd(size, "mist and rain ");

/** A story kept in closed pages and a tail: a hundred messages of 5,000 characters, and what each of
 *  these positions says instead. */
const manyPages = (says: Record<number, string> = {}): Said[] =>
  Array.from({ length: 100 }, (_, i) => long(says[i] ?? "nothing"));

describe("the messages searched", () => {
  test("a word of a message finds its conversation and the message", async () => {
    const { w, character } = await aCard();
    const convo = await told(w, character, ["The rain has not stopped.", "She opens the lighthouse door."]);
    await told(w, character, ["Nothing here."]);
    expect(await w.data.conversations.search("lighthouse")).toEqual([
      { id: convo, position: 1, excerpt: "She opens the lighthouse door." },
    ]);
  });

  test("fewer than two characters find nothing, and nothing is read for them", async () => {
    const { w, character } = await aCard();
    const convo = await told(w, character, ["a b c 🌙", "ab"]);
    w.calls.length = 0;
    // Characters as Python counts them: an emoji is one.
    for (const words of ["", "a", "  b  ", "🌙", "\u0085a\u0085"]) expect(await found(w, words), words).toEqual([]);
    expect(w.calls).toEqual([]);
    // Two marks alone fold to nothing, as accents alone find no card.
    expect(await found(w, "́́")).toEqual([]);
    expect(await found(w, " ab ")).toEqual([[convo, 1]]);
  });

  test("the words are found whatever their case and their accents, in one piece", async () => {
    const { w, character } = await aCard();
    const convo = await told(w, character, ["La lettre d'Éloïse.", "Un cœur de pierre.", "Il s’arrête devant la porte qui grince."]);
    expect(await found(w, "ELOISE")).toEqual([[convo, 0]]);
    expect(await found(w, "coeur")).toEqual([[convo, 1]]);
    expect(await found(w, "s'arrete")).toEqual([[convo, 2]]);
    expect(await found(w, "porte grince")).toEqual([]);
  });

  test("only the version shown is searched, the others kept in the message or apart", async () => {
    const { w, character } = await aCard();
    const short = await told(w, character, [[["The first answer.", "A second answer."], 1]]);
    // Three versions that one message cannot hold: those not shown are kept apart from it.
    const large = await told(w, character, [[[long("amber", 90_000), long("cobalt", 90_000), long("crimson", 90_000)], 2]]);
    expect(await found(w, "first")).toEqual([]);
    expect(await found(w, "second")).toEqual([[short, 0]]);
    expect(await found(w, "amber")).toEqual([]);
    expect(await found(w, "crimson")).toEqual([[large, 0]]);
  });

  test("a conversation is found once, by its newest message that holds the words", async () => {
    const { w, character } = await aCard();
    const convo = await told(w, character, ["The bell rings.", "Silence.", "The bell again.", "Nothing more."]);
    expect(await found(w, "bell")).toEqual([[convo, 2]]);
    const pages = await told(w, character, manyPages({ 2: "belfry", 5: "belfry", 70: "belfry" }));
    expect(await found(w, "belfry")).toEqual([[pages, 70]]);
  });

  test("a message written since is found, and one taken away no more", async () => {
    const { w, character } = await aCard();
    const convo = await told(w, character, ["The bell rings.", "Silence."]);
    expect(await found(w, "bell")).toEqual([[convo, 0]]);
    const read = await w.data.conversations.get(convo);
    const id = newId();
    await w.story.append(convo, { id, role: "assistant", variants: ["A bell."], active_index: 0, meta: {}, created_at: at(1) }, id);
    expect(await found(w, "bell")).toEqual([[convo, 2]]);
    await w.data.messages.update(read.messages![0].id, { content: "A chime." });
    await w.data.conversations.get(convo);
    await w.data.messages.removeFrom(id);
    expect(await found(w, "bell")).toEqual([]);
  });

  test("the conversations come in the order of the list, whichever is read first", async () => {
    const { store, w, character } = await aCard();
    const older = await told(w, character, ["A lantern."], 1);
    const newest = await told(w, character, ["The lantern goes out."], 9);
    const middle = await told(w, character, ["Lanterns everywhere."], 5);
    const v = await windowOn(store);
    // The newest answers last.
    v.before = (call, key) => (call === "get" && key === `c/${newest}` ? new Promise((done) => setTimeout(done, 40)) : undefined);
    const ids = (await v.data.conversations.search("lantern")).map((f) => f.id);
    expect(ids).toEqual([newest, middle, older]);
    expect(ids).toEqual((await v.data.conversations.list()).map((c) => c.id));
  });

  test("thirty conversations at most, the first of the list, and little is read past them", async () => {
    const { store, w, character } = await aCard();
    const ids: string[] = [];
    for (let i = 0; i < 60; i++) ids.push(await told(w, character, ["The tide comes in."], i));
    const v = await windowOn(store);
    const got = (await v.data.conversations.search("tide")).map((f) => f.id);
    expect(got).toEqual(ids.slice().reverse().slice(0, 30));
    // Those being read when the thirtieth was found, and none after.
    expect(reads(v).filter((key) => key.startsWith("c/")).length).toBeLessThan(40);
  });

  test("a conversation whose card is gone, or marked for deletion, is not found, nor counted among the thirty", async () => {
    const { store, w, character } = await aCard();
    const kept = await told(w, character, ["The tide comes in."], 1);
    const gone = (await w.data.characters.create(card("Gone"))).id;
    const orphan = newId();
    for (let i = 0; i < 20; i++) {
      await told(w, gone, ["The tide comes in."], 10 + i);
      await told(w, orphan, ["The tide comes in."], 40 + i);
    }
    const root = await server(store).value<object>(`char/${gone}`);
    await server(store).put(`char/${gone}`, { ...root, deleting: true });
    const v = await windowOn(store);
    expect(await found(v, "tide")).toEqual([[kept, 0]]);
    await v.kv.idle();
  });
});

describe("what a search reads", () => {
  test("a long story is read from its newest page to its first messages, and no further than what is found", async () => {
    const { store, w, character } = await aCard();
    const convo = await told(w, character, manyPages({ 3: "moonstone", 60: "belfry", 99: "lantern" }));
    const pages = (await server(store).value<Story>(`c/${convo}`)).pages.map((p) => `m/${convo}/${p.n}`);
    expect(pages.length).toBeGreaterThan(2);

    const tail = await windowOn(store);
    expect(await found(tail, "lantern")).toEqual([[convo, 99]]);
    expect(reads(tail).filter((key) => key.startsWith("m/"))).toEqual([]);

    const half = await windowOn(store);
    expect(await found(half, "belfry")).toEqual([[convo, 60]]);
    const read = reads(half).filter((key) => key.startsWith("m/"));
    expect(read.length).toBeLessThan(pages.length);
    expect(read).toEqual(pages.slice(-read.length).reverse());

    const whole = await windowOn(store);
    expect(await found(whole, "moonstone")).toEqual([[convo, 3]]);
    expect(reads(whole).filter((key) => key.startsWith("m/"))).toEqual(pages.slice().reverse());
  });

  test("the next letter reads nothing again but the two listings", async () => {
    const { store, w, character } = await aCard();
    const convo = await told(w, character, manyPages({ 3: "moonstone" }));
    for (let i = 0; i < 5; i++) await told(w, character, ["Nothing here."], i);
    const v = await windowOn(store);
    expect(await found(v, "moon")).toEqual([[convo, 3]]);
    v.calls.length = 0;
    expect(await found(v, "moonst")).toEqual([[convo, 3]]);
    expect(reads(v)).toEqual([]);
    expect(listings(v).sort()).toEqual(["c/", "char/"]);
  });

  test("a story kept before its root had a line is read once for the list and the search", async () => {
    const { store, w, character } = await aCard();
    const convo = await told(w, character, ["A moonstone."]);
    // Written again without its line: the platform wipes what a write does not say again.
    await server(store).put(`c/${convo}`, await server(store).value(`c/${convo}`));
    const v = await windowOn(store);
    expect(await found(v, "moon")).toEqual([[convo, 0]]);
    expect(await found(v, "moonst")).toEqual([[convo, 0]]);
    expect(reads(v).filter((key) => key === `c/${convo}`)).toHaveLength(1);
  });

  test("a story changed since is read again, its root alone, and the page that took the place of another", async () => {
    const { store, w, character } = await aCard();
    const convo = await told(w, character, manyPages({ 3: "moonstone" }));
    const other = await told(w, character, ["Nothing here."], 5);
    const v = await windowOn(store);
    expect(await found(v, "moonstone")).toEqual([[convo, 3]]);

    const u = await windowOn(store);
    const id = newId();
    await u.story.append(other, { id, role: "user", variants: ["A moonstone."], active_index: 0, meta: {}, created_at: at(6) }, id);
    const before = new Set((await server(store).value<Story>(`c/${convo}`)).pages.map((p) => p.n));
    const read = await u.data.conversations.get(convo);
    await u.data.messages.update(read.messages![3].id, { content: "A sunstone." });
    const fresh = (await server(store).value<Story>(`c/${convo}`)).pages.filter((p) => !before.has(p.n));
    expect(fresh).toHaveLength(1);

    v.calls.length = 0;
    expect(await found(v, "moonstone")).toEqual([[other, 1]]);
    expect(reads(v).sort()).toEqual([`c/${convo}`, `c/${other}`, `m/${convo}/${fresh[0].n}`].sort());
  });

  test("a story written between the listing and its read is not read again at the next letter", async () => {
    const { store, w, character } = await aCard();
    const convo = await told(w, character, ["Nothing here."]);
    const v = await windowOn(store);
    await v.data.conversations.list();
    v.calls.length = 0;
    let written = false;
    v.before = async (call) => {
      if (written || call !== "get") return;
      written = true;
      const id = newId();
      await w.story.append(convo, { id, role: "user", variants: ["A moonstone."], active_index: 0, meta: {}, created_at: at(1) }, id);
    };
    expect(await found(v, "moon")).toEqual([[convo, 1]]);
    expect(await found(v, "moonst")).toEqual([[convo, 1]]);
    expect(reads(v)).toEqual([`c/${convo}`]);
  });

  test("a conversation already open in this page is searched without a read", async () => {
    const { store, w, character } = await aCard();
    const convo = await told(w, character, manyPages({ 3: "moonstone" }));
    const v = await windowOn(store);
    await v.data.conversations.list();
    await v.data.conversations.get(convo);
    await v.kv.idle();
    v.calls.length = 0;
    expect(await found(v, "moonstone")).toEqual([[convo, 3]]);
    expect(reads(v)).toEqual([]);
  });

  test("a read on its way when the typing goes on is waited for, never sent twice", async () => {
    const { store, w, character } = await aCard();
    const convo = await told(w, character, ["A moonstone."]);
    const v = await windowOn(store);
    await v.data.conversations.list();
    v.calls.length = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    v.before = (call) => (call === "get" ? held : undefined);
    const gone = new AbortController();
    const first = v.data.conversations.search("moon", { signal: gone.signal });
    const refused = expect(first).rejects.toMatchObject({ name: "AbortError" });
    while (!reads(v).length) await new Promise((done) => setTimeout(done, 1));
    gone.abort(new DOMException("Aborted", "AbortError"));
    await refused;
    const second = found(v, "moonst");
    await new Promise((done) => setTimeout(done, 20));
    release();
    expect(await second).toEqual([[convo, 0]]);
    expect(reads(v)).toEqual([`c/${convo}`]);
  });

  test("a read that fails is sent again while a search waits for it, and no more once none does", async () => {
    const { store, w, character } = await aCard();
    const convo = await told(w, character, ["A moonstone."]);
    for (const another of [true, false]) {
      const v = await windowOn(store);
      await v.data.conversations.list();
      v.calls.length = 0;
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      v.before = (call) => (call === "get" ? held : undefined);
      v.host.failNext("get", "transport");
      const gone = new AbortController();
      const refused = expect(v.data.conversations.search("moon", { signal: gone.signal })).rejects.toMatchObject({ name: "AbortError" });
      while (!reads(v).length) await new Promise((done) => setTimeout(done, 1));
      gone.abort(new DOMException("Aborted", "AbortError"));
      await refused;
      const second = another ? found(v, "moonst") : null;
      await new Promise((done) => setTimeout(done, 20));
      release();
      if (second) expect(await second).toEqual([[convo, 0]]);
      else await new Promise((done) => setTimeout(done, 400));
      expect(reads(v)).toEqual(another ? [`c/${convo}`, `c/${convo}`] : [`c/${convo}`]);
    }
  });

  test("a search whose asker has gone stops reading", async () => {
    const { store, w, character } = await aCard();
    for (let i = 0; i < 30; i++) await told(w, character, ["Nothing here."], i);
    await told(w, character, manyPages(), 60);
    const v = await windowOn(store);
    await v.data.conversations.list();
    v.calls.length = 0;
    const gone = new AbortController();
    v.before = (call) => {
      if (call === "get") gone.abort(new DOMException("Aborted", "AbortError"));
    };
    await expect(v.data.conversations.search("lantern", { signal: gone.signal })).rejects.toMatchObject({ name: "AbortError" });
    await new Promise((done) => setTimeout(done, 100));
    // The stories asked for together, and no more: neither the next ones, nor a page of the long one.
    expect(reads(v).length).toBeLessThan(10);
    expect(reads(v).some((key) => key.startsWith("m/"))).toBe(false);
  });

  test("a search given up before it comes to the stories reads no more of the cards, nor of the lines it needs first", async () => {
    const { store, w, character } = await aCard();
    const s = server(store);
    // More of each than go at once. Written again without its line, a story is read for it.
    for (let i = 0; i < 50; i++) {
      await w.data.characters.create(card());
      const key = `c/${await told(w, character, ["Nothing here."], i)}`;
      await s.put(key, await s.value(key));
    }
    const v = await windowOn(store);
    await v.kv.listKeys("per/");
    const release = await givenUp(v, (call) => call === "get", 40);
    await release();
    // Those on their way when it was given up, and none after.
    expect(reads(v)).toHaveLength(40);
  });

  test("a call that fails for a search given up since is not made again", async () => {
    const { store, w, character } = await aCard();
    const convo = await told(w, character, manyPages());
    const lost = await told(w, character, manyPages(), 1);
    const { pages } = await server(store).value<Story>(`c/${lost}`);
    await server(store).drop(`m/${lost}/${pages[0].n}`);
    const calls: [what: string, count: number, which: (call: Call, key: string) => boolean][] = [
      ["the two listings", 2, (call) => call === "list"],
      ["a closed page", 1, (call, key) => call === "get" && key.startsWith(`m/${convo}/`)],
      ["the listing of a story whose page is not there", 1, (call, key) => call === "list" && key === `c/${lost}`],
    ];
    for (const [what, count, which] of calls) {
      const v = await windowOn(store);
      await v.data.conversations.list();
      const release = await givenUp(v, which, count, true);
      await release();
      expect(v.calls.filter(({ call, key }) => which(call, key)), what).toHaveLength(count);
    }
  });

  test("a read that ends once its story has left the list takes no room", async () => {
    const { store, w, character } = await aCard();
    const stay: string[] = [];
    for (let i = 0; i < 2; i++) stay.push(await told(w, character, [long("nothing", 10_000)]));
    await told(w, character, [long("nothing", 10_000)]);
    const v = await windowOn(store);
    await v.data.conversations.list();
    const release = await givenUp(v, (call) => call === "get", 3);
    await v.search.search([], "nowhere", () => false);
    await release();
    // Room for both that stay.
    await readWithin(v, 20_000, stay);
    expect(await readWithin(v, 20_000, stay)).toEqual([]);
  });

  test("a read that fails once its story has changed leaves the one made since", async () => {
    const { store, w, character } = await aCard();
    const convo = await told(w, character, ["Nothing here."]);
    const v = await windowOn(store);
    await v.data.conversations.list();
    const release = await givenUp(v, (call) => call === "get", 1, true);
    const id = newId();
    await w.story.append(convo, { id, role: "user", variants: ["A moonstone."], active_index: 0, meta: {}, created_at: at(1) }, id);
    expect(await found(v, "moon")).toEqual([[convo, 1]]);
    await release();
    v.calls.length = 0;
    expect(await found(v, "moonst")).toEqual([[convo, 1]]);
    expect(reads(v)).toEqual([]);
  });

  test("a page that cannot be read does not stop the search, and is not asked for again at the next letter", async () => {
    const { store, w, character } = await aCard();
    const convo = await told(w, character, manyPages({ 3: "moonstone" }), 9);
    const damaged = await told(w, character, manyPages({ 3: "moonstone" }), 8);
    const root = await told(w, character, ["A moonstone."], 7);
    const last = await told(w, character, ["A moonstone."], 6);
    const s = server(store);
    const [missing, broken] = [convo, damaged].map(async (id) => {
      const { pages } = await s.value<Story>(`c/${id}`);
      return `m/${id}/${(pages.at(-1) as PageRef).n}`;
    });
    await s.drop(await missing);
    await s.put(await broken, { messages: "none" });
    await s.damage(`c/${root}`, { tail: [1] });
    const v = await windowOn(store);
    await v.data.conversations.list();
    expect(await found(v, "moonstone")).toEqual([[convo, 3], [damaged, 3], [last, 0]]);
    v.calls.length = 0;
    expect(await found(v, "moonstones")).toEqual([]);
    expect(reads(v)).toEqual([]);
    expect(listings(v).sort()).toEqual(["c/", "char/"]);
  });

  test("a page another window replaced since the root was read is looked for where it went", async () => {
    const { store, w, character } = await aCard();
    const convo = await told(w, character, manyPages({ 3: "moonstone" }));
    const u = await windowOn(store);
    const read = await u.data.conversations.get(convo);
    const v = await windowOn(store);
    let changed = false;
    v.before = async (call, key) => {
      if (changed || call !== "get" || !key.startsWith("m/")) return;
      changed = true;
      await u.data.messages.update(read.messages![4].id, { content: long("another") });
    };
    expect(await found(v, "moonstone")).toEqual([[convo, 3]]);
    expect(changed).toBe(true);
  });

  test("a page replaced while it was on its way for a search given up since is looked for where it went", async () => {
    const { store, w, character } = await aCard();
    const convo = await told(w, character, manyPages({ 80: "moonstone" }));
    const u = await windowOn(store);
    const read = await u.data.conversations.get(convo);
    // The page that holds the words, and the first to be read.
    const newest = (await server(store).value<Story>(`c/${convo}`)).pages.at(-1)!;
    expect(newest.f < 80 && newest.l >= 80).toBe(true);
    const v = await windowOn(store);
    const release = await givenUp(v, (call, key) => call === "get" && key === `m/${convo}/${newest.n}`, 1);
    const second = found(v, "moonstone");
    await new Promise((done) => setTimeout(done, 20));
    await u.data.messages.update(read.messages![newest.f].id, { content: long("another") });
    await release();
    expect(await second).toEqual([[convo, 80]]);
  });

  test("eight stories are read at once", async () => {
    const { store, w, character } = await aCard();
    for (let i = 0; i < 20; i++) await told(w, character, ["Nothing here."], i);
    const v = await windowOn(store);
    await v.data.conversations.list();
    v.calls.length = 0;
    let onTheWire = 0;
    let most = 0;
    v.before = async (call) => {
      if (call !== "get") return;
      most = Math.max(most, ++onTheWire);
      await new Promise((done) => setTimeout(done, 5));
      onTheWire--;
    };
    await found(v, "nowhere");
    expect(reads(v)).toHaveLength(20);
    expect(most).toBe(8);
  });

  test("what is kept is looked through no further than what is found, nor once nobody waits", async () => {
    const { store, w, character } = await aCard();
    const convo = await told(w, character, manyPages(), 60);
    for (let i = 0; i < 59; i++) await told(w, character, ["The tide comes in."], i);
    const { tail } = await server(store).value<Story>(`c/${convo}`);
    const v = await windowOn(store);
    await found(v, "nowhere");
    // The clock is looked at once as a search starts, and before each message it looks through.
    let looks = 0;
    let onLook = () => {};
    v.host.mono = () => {
      looks++;
      onLook();
      return 0;
    };
    expect(await found(v, "tide")).toHaveLength(30);
    // The long story whole, the thirty, and those begun beside the last of them.
    expect(looks).toBeLessThanOrEqual(1 + 100 + 30 + 7);
    looks = 0;
    const gone = new AbortController();
    onLook = () => {
      if (looks === 2) gone.abort(new DOMException("Aborted", "AbortError"));
    };
    await expect(v.data.conversations.search("nowhere", { signal: gone.signal })).rejects.toMatchObject({ name: "AbortError" });
    await new Promise((done) => setTimeout(done, 50));
    // The newest part of the long story, and those begun beside it.
    expect(looks).toBeLessThanOrEqual(1 + tail.length + 7);
  });

  test("a storage that does not answer fails the search, rather than say that no conversation holds the words", async () => {
    const { store, w, character } = await aCard();
    await told(w, character, ["A moonstone."]);
    const v = await windowOn(store);
    await v.data.conversations.list();
    for (let i = 0; i < 6; i++) v.host.failNext("get", "transport");
    await expect(v.data.conversations.search("moonstone")).rejects.toMatchObject({ name: "DataError", kind: "network" });
    // Asked again, it reads again.
    expect(await found(v, "moonstone")).toHaveLength(1);
  });

  test("a story past the thirty found whose read fails takes nothing from them", async () => {
    const { store, w, character } = await aCard();
    const oldest = await told(w, character, ["The tide comes in."], 0);
    for (let i = 0; i < 30; i++) await told(w, character, ["The tide comes in."], 1 + i);
    const v = await windowOn(store);
    await v.data.conversations.list();
    v.calls.length = 0;
    // That read and no other: a fault asked of the host would go to whichever read comes to it next.
    v.before = (call, key) => {
      if (call === "get" && key === `c/${oldest}`) throw new Error("No answer.");
    };
    expect(await found(v, "tide")).toHaveLength(30);
    // Asked for along with the last of the thirty, and not again once they were found.
    expect(reads(v).filter((key) => key === `c/${oldest}`)).toHaveLength(1);
  });

  test("a long story past the thirty is read no further once they are found", async () => {
    const { store, w, character } = await aCard();
    await told(w, character, manyPages(), 0);
    const last = await told(w, character, ["The tide comes in."], 1);
    for (let i = 0; i < 29; i++) await told(w, character, ["The tide comes in."], 2 + i);
    const v = await windowOn(store);
    await v.data.conversations.list();
    // The last of the thirty answers once a page of the long story is asked for, and before it.
    let asked!: () => void;
    const paged = new Promise<void>((resolve) => (asked = resolve));
    v.before = async (call, key) => {
      if (call === "get" && key === `c/${last}`) await paged;
      if (!key.startsWith("m/")) return;
      asked();
      await new Promise((done) => setTimeout(done, 20));
    };
    expect(await found(v, "tide")).toHaveLength(30);
    expect(reads(v).filter((key) => key.startsWith("m/"))).toHaveLength(1);
  });

  test("a search waits no longer than it is given", async () => {
    const { w, character } = await aCard();
    await told(w, character, ["A moonstone."]);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    w.before = () => held;
    await expect(w.data.conversations.search("moonstone", { within: 20 })).rejects.toMatchObject({ name: "DataError", kind: "network" });
    release();
  });

  test("what is kept from one search to the next is bounded: past it, the end of the list is read again", async () => {
    const { store, w, character } = await aCard();
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.unshift(await told(w, character, [long("moonstone", 10_000)], i));
    const v = await windowOn(store);
    await v.data.conversations.list();
    const rows = async () => (await v.story.lines()).sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    const search = async () => {
      v.calls.length = 0;
      const got = await v.search.search(await rows(), "nowhere", () => false, 40_000);
      expect(got).toEqual([]);
      return reads(v);
    };
    expect((await search()).sort()).toEqual(ids.map((id) => `c/${id}`).sort());
    // Four stories of 10,000 characters fit: the first four of the list.
    expect((await search()).sort()).toEqual(ids.slice(4).map((id) => `c/${id}`).sort());
    // One that goes leaves its room.
    await w.data.conversations.remove(ids[0]);
    await search();
    expect(await search()).toEqual([`c/${ids[5]}`]);
  });

  test("a story still on its way is not dropped to make room", async () => {
    const { store, w, character } = await aCard();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await told(w, character, [long("nothing", 10_000)]));
    const last = await told(w, character, ["Nothing here."]);
    const v = await windowOn(store);
    // The last of the list is answered last, once the fifth has gone for want of room.
    v.before = (call, key) => (call === "get" && key === `c/${last}` ? new Promise((done) => setTimeout(done, 20)) : undefined);
    await readWithin(v, 40_100, [...ids, last]);
    expect(await readWithin(v, 40_100, [...ids, last])).toEqual([`c/${ids[4]}`]);
  });

  test("of a story larger than what is kept, the oldest pages go first", async () => {
    const { store, w, character } = await aCard();
    // Half a million characters, and room for all but one of them.
    const convo = await told(w, character, manyPages());
    const oldest = (await server(store).value<Story>(`c/${convo}`)).pages[0].n;
    const v = await windowOn(store);
    await readWithin(v, 499_999, [convo]);
    expect(await readWithin(v, 499_999, [convo])).toEqual([`m/${convo}/${oldest}`]);
  });

  test("a story that moved up in the list is kept as one of that place", async () => {
    const { store, w, character } = await aCard();
    // As many stories before the last two as are read at once, the first of them alone a long one.
    const front: string[] = [];
    for (let i = 0; i < 8; i++) front.push(await told(w, character, [i ? "Nothing here." : long("nothing", 10_000)]));
    const [down, up] = [await told(w, character, [long("nothing", 10_000)]), await told(w, character, [long("nothing", 10_000)])];
    const v = await windowOn(store);
    await readWithin(v, 40_000, [...front, down, up]);
    for (const convo of front) {
      const id = newId();
      const text = convo === front[0] ? long("nothing", 15_000) : "Nothing.";
      await w.story.append(convo, { id, role: "user", variants: [text], active_index: 0, meta: {}, created_at: at(1) }, id);
    }
    // The long one comes first, and leaves no room for both of the last two, not looked at yet.
    v.before = (call, key) => (call === "get" && front.indexOf(key.slice(2)) > 0 ? new Promise((done) => setTimeout(done, 20)) : undefined);
    const again = await readWithin(v, 40_000, [...front, up, down]);
    expect(again.filter((key) => !front.includes(key.slice(2)))).toEqual([`c/${down}`]);
  });

  test("sixteen million characters are kept", async () => {
    const { store, w, character } = await aCard();
    // Too long to share a page: a hundred of them are kept, and the five oldest are not.
    const convo = await told(w, character, Array.from({ length: 105 }, () => long("nothing", 160_000)));
    const { pages } = await server(store).value<Story>(`c/${convo}`);
    const v = await windowOn(store);
    expect(await found(v, "nowhere")).toEqual([]);
    v.calls.length = 0;
    expect(await found(v, "nowhere")).toEqual([]);
    expect(reads(v)).toEqual(pages.slice(0, 5).map((p) => `m/${convo}/${p.n}`).reverse());
  });

  test("a page that took the place of another takes its room", async () => {
    const { store, w, character } = await aCard();
    const convo = await told(w, character, manyPages());
    const last = await told(w, character, [long("nothing", 10_000)], -5);
    const v = await windowOn(store);
    await v.data.conversations.list();
    // Room for both stories as they are, and for no page more.
    const search = async () => {
      v.calls.length = 0;
      const rows = (await v.story.lines()).sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
      expect(rows.map((row) => row.id)).toEqual([convo, last]);
      await v.search.search(rows, "nowhere", () => false, 520_000);
      return reads(v);
    };
    await search();
    expect(await search()).toEqual([]);
    const read = await w.data.conversations.get(convo);
    await w.data.messages.update(read.messages![3].id, { content: long("changed") });
    expect(await search()).toHaveLength(2);
    expect(await search()).toEqual([]);
  });

  test("a long search gives the page its thread back, so that the typing goes on", async () => {
    const { w, character } = await aCard();
    for (let i = 0; i < 5; i++) await told(w, character, ["Nothing here.", "Nor here."], i);
    await found(w, "lantern");
    // Every look at the clock finds a frame gone by.
    let time = Date.now();
    w.host.mono = () => (time += 20);
    const order: string[] = [];
    const typed = new Promise<void>((done) => setTimeout(() => {
      order.push("typed");
      done();
    }));
    await found(w, "lanterns");
    order.push("searched");
    await typed;
    expect(order).toEqual(["typed", "searched"]);
  });

  test("a search of fifty conversations, and the one after it, counted in calls and in bytes", async () => {
    const { store, w, character } = await aCard();
    // Twenty exchanges of a person's 200 characters and a reply's 1,200; five long stories of 400.
    const story = (n: number, exchanges: number): Said[] => Array.from({ length: exchanges * 2 }, (_, i) =>
      long(n === 0 && i === 0 ? "moonstone" : "nothing", i % 2 ? 200 : 1_200));
    for (let n = 0; n < 50; n++) await told(w, character, story(n, n % 10 === 0 ? 200 : 20), n);
    const v = await windowOn(store);
    await v.data.conversations.list();
    const sizeOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
    let bytes = 0;
    const apply = store.apply.bind(store);
    store.apply = (...asked) => {
      const answer = apply(...asked);
      bytes += sizeOf(answer);
      return answer;
    };
    const counted = async (words: string) => {
      v.calls.length = 0;
      bytes = 0;
      const got = await found(v, words);
      return { found: got.length, lists: listings(v).length, gets: reads(v).length, bytes };
    };
    const first = await counted("moons");
    const second = await counted("moonst");
    // Every root once, and the two closed pages of each long story.
    expect(first).toMatchObject({ found: 1, lists: 2, gets: 60 });
    expect(second).toMatchObject({ found: 1, lists: 2, gets: 0 });
    expect(second.bytes).toBeLessThan(first.bytes / 50);
  });
});
