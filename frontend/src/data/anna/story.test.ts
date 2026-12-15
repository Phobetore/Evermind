import { describe, expect, test } from "vitest";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import { openWindow } from "./fake/window";
import {
  FIELDS_MAX, MESSAGE_MAX, PAGE_MAX, RECENT, TAIL_AFTER, spill, stored,
  type Fields, type PageRef, type Story, type StoredMessage,
} from "./story";
import { MAX_VALUE, sizeOf } from "./kv";

type Hook = (call: Call, key: string) => void | Promise<void>;

/** A window, with its own `story` and `kv` and the calls it made. Opened one after the other. */
async function windowOn(store: FakeStore) {
  const { host, data } = await openWindow(store);
  const story = await import("./story");
  const kv = await import("./kv");
  const calls: { call: Call; key: string }[] = [];
  const w = { host, data, story, kv, calls, hook: null as Hook | null };
  host.beforeCall = async (call, key) => {
    calls.push({ call, key });
    await w.hook?.(call, key);
  };
  return w;
}

type Win = Awaited<ReturnType<typeof windowOn>>;

const count = (w: Win, call: Call, key: string | RegExp) =>
  w.calls.filter((c) => c.call === call && (typeof key === "string" ? c.key === key : key.test(c.key))).length;

/** The keys this window asked to write or to delete, whether or not the server took it. */
const sent = (w: Win) => w.calls.filter((c) => c.call === "set" || c.call === "delete").map((c) => c.key);

/** The server as a test sees it, with no window in between. */
function server(store: FakeStore) {
  const { storage } = new FakeHost(store);
  return {
    storage,
    value: async <T = Record<string, unknown>>(key: string) => (await storage.get({ key })).value as T,
    has: async (key: string) => (await storage.get({ key })).exists,
    keys: async (prefix: string) => (await storage.list({ prefix, limit: 500 })).items.map((i) => i.key),
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let next = 0;
/** 32 hex digits, a new one each time. */
const newId = () => (++next).toString(16).padStart(32, "0");

const ID = "a".repeat(32);

const fields = (over: Partial<Fields> = {}): Fields => ({
  character_id: "c".repeat(32), persona_id: null, title: "", author_note: "", model: null, client_id: null,
  forked_from: null, wallpaper: null, wallpaper_opacity: 0.25, created_at: "2026-11-12T10:00:00",
  updated_at: "2026-11-12T10:00:00", ...over,
});

/** A message as `append` takes it, its text `size` characters of `letter`. */
const message = (size: number, letter = "x", over: Partial<StoredMessage> = {}): Omit<StoredMessage, "position"> => ({
  id: newId(), role: "user", variants: [letter.repeat(size)], active_index: 0, meta: {},
  created_at: "2026-11-12T10:00:00", ...over,
});

const placedAt = (messages: Omit<StoredMessage, "position">[]) =>
  messages.map((m, position) => ({ ...m, position }) as StoredMessage);

/** A story created by `w` with these messages, put in pages as a branch's would be. */
async function storyOf(w: Win, messages: Omit<StoredMessage, "position">[], id = ID) {
  await w.story.create(id, fields(), placedAt(messages));
  return messages;
}

/** Six messages of 70 KB: pages [0, 1], [2, 3], [4], and 5 in the tail. */
const sixLong = () => Array.from({ length: 6 }, (_, i) => message(70_000, String.fromCharCode(97 + i)));

/** A root written by hand, as a later or broken version might have left it. */
async function rootByHand(store: FakeStore, tail: unknown[], over: Record<string, unknown> = {}) {
  await server(store).storage.set({
    key: `c/${ID}`,
    value: { id: ID, ...fields(), pages: [], tail, last_position: tail.length - 1, recent: [], ...over },
  });
}

/** What a reader sees of a story: each message by its position, letter and length. */
async function seen(w: Win, id = ID) {
  const got = await w.story.read(id);
  if (!got) return null;
  expect(got.incomplete).toBe(false);
  return got.messages.map((m) => `${m.position}:${m.content[0] ?? ""}:${m.content.length}`);
}

async function pageKeys(store: FakeStore, id = ID) {
  return (await server(store).keys(`m/${id}/`)).sort();
}

const named = (story: Story, id = ID) => story.pages.map((p) => `m/${id}/${p.n}`).sort();

describe("what is kept", () => {
  test("a stored message does not carry its shown text twice", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await storyOf(w, []);
    const full = { ...message(5, "h"), position: 0, content: "hhhhh", conversation_id: ID };
    const kept = stored(full);
    expect(kept).not.toHaveProperty("content");
    expect(kept).not.toHaveProperty("conversation_id");
    const added = await w.story.append(ID, kept, kept.id);
    expect(added.content).toBe("hhhhh");
    const root = await server(store).value<Story>(`c/${ID}`);
    expect(root.tail[0]).not.toHaveProperty("content");
    expect(root.tail[0]).not.toHaveProperty("conversation_id");
  });

  test("spill fills pages of 200 KB in order and keeps the newest message in the tail", () => {
    const tail = placedAt(Array.from({ length: 10 }, (_, i) => message(50_000, String(i))));
    const out = spill(tail);
    expect(out.pages.length).toBeGreaterThan(1);
    expect([...out.pages.flat(), ...out.tail]).toEqual(tail);
    expect(out.tail).toEqual([tail[9]]);
    expect(sizeOf(out.tail)).toBeLessThanOrEqual(TAIL_AFTER);
    out.pages.forEach((page, i) => {
      expect(sizeOf({ messages: page })).toBeLessThanOrEqual(PAGE_MAX);
      // Filled: the next message would not have gone into it.
      const following = out.pages[i + 1]?.[0];
      if (following) expect(sizeOf({ messages: [...page, following] })).toBeGreaterThan(PAGE_MAX);
    });
  });

  test("a message of 199,990 bytes gets a page of its own", () => {
    const bare = { ...message(0), position: 1 };
    const big = { ...bare, variants: ["y".repeat(199_990 - sizeOf(bare))] } as StoredMessage;
    expect(sizeOf(big)).toBe(199_990);
    const small = { ...message(1_000), position: 0 } as StoredMessage;
    const last = { ...message(1_000), position: 2 } as StoredMessage;
    const out = spill([small, big, last]);
    expect(out.pages).toEqual([[small], [big]]);
    expect(out.tail).toEqual([last]);
  });

  test("a 199 KB message after a 140 KB tail is kept", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await storyOf(w, [message(70_000, "a"), message(70_000, "b")]);
    await w.story.append(ID, message(199_000, "c"), "once-c");
    expect(await seen(w)).toEqual(["0:a:70000", "1:b:70000", "2:c:199000"]);
    expect((await w.story.head(ID))!.story.pages.length).toBeGreaterThan(0);
  });

  test("a message of the tail grown to 150 KB beside 140 KB of tail is kept, and the tail spills", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const [, , small] = await storyOf(w, [message(70_000, "a"), message(70_000, "b"), message(10, "c")]);
    expect((await w.story.head(ID))!.story.pages).toEqual([]);
    await w.story.edit(ID, small.id, 2, (m) => ({ ...m, variants: ["c".repeat(150_000)] }));
    expect(await seen(w)).toEqual(["0:a:70000", "1:b:70000", "2:c:150000"]);
    const { story } = (await w.story.head(ID))!;
    expect(story.pages.length).toBeGreaterThan(0);
    expect(await pageKeys(store)).toEqual(named(story));
  });

  test("a message over 200 KB, variants counted, is refused and nothing is written", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await storyOf(w, [message(10, "a")]);
    const big = message(120_000, "b", { variants: ["b".repeat(120_000), "c".repeat(90_000)] });
    expect(sizeOf(big)).toBeGreaterThan(MESSAGE_MAX);
    w.calls.length = 0;
    await expect(w.story.append(ID, big, big.id))
      .rejects.toMatchObject({ name: "DataError", kind: "value_too_large", resource: "message" });
    expect(count(w, "set", /.*/)).toBe(0);
    expect(await seen(w)).toEqual(["0:a:10"]);
  });

  test("a conversation whose fields pass 20 KB is refused as too large, and nothing is written", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await storyOf(w, [message(3, "a")]);
    const { pages, tail, recent, ...kept } = (await w.story.head(ID))!.story;
    void pages;
    void tail;
    void recent;
    // What is left for the note before the fields, all but the story itself, weigh FIELDS_MAX.
    const room = FIELDS_MAX - sizeOf(kept);
    const tooLarge = { name: "DataError", kind: "value_too_large", resource: "conversation" };
    w.calls.length = 0;
    await expect(w.story.patch(ID, (f) => ({ ...f, author_note: "x".repeat(25_000) }))).rejects.toMatchObject(tooLarge);
    await expect(w.story.patch(ID, (f) => ({ ...f, author_note: "x".repeat(room + 1) }))).rejects.toMatchObject(tooLarge);
    expect(sent(w)).toEqual([]);
    expect((await w.story.head(ID))!.story.author_note).toBe("");
    // To the byte, they are kept.
    expect((await w.story.patch(ID, (f) => ({ ...f, author_note: "x".repeat(room) }))).author_note).toHaveLength(room);
    expect(await seen(w)).toEqual(["0:a:3"]);
  });

  test("a story that names more pages than one root holds is refused as too large, and nothing is written", async () => {
    const store = new FakeStore();
    // Pages of one message each, named by hand until the root passes what a story may fill of a value.
    const pages: PageRef[] = [];
    let size = sizeOf({ id: ID, ...fields(), pages, tail: [], last_position: -1, recent: [] });
    while (size <= MAX_VALUE - 1_000) {
      const at = pages.length;
      pages.push({ n: `${String(at).padStart(4, "0")}-abcdefabcdef`, f: at, l: at, at: "2026-11-12T10:00:00" });
      size += sizeOf(pages[at]) + 1;
    }
    await rootByHand(store, [], { pages, last_position: pages.length - 1 });
    // Still a value the storage takes: it is the story that refuses, before anything is sent.
    expect(sizeOf(await server(store).value(`c/${ID}`))).toBeLessThanOrEqual(MAX_VALUE - 500);
    const w = await windowOn(store);
    await expect(w.story.append(ID, message(3), "one"))
      .rejects.toMatchObject({ name: "DataError", kind: "value_too_large", resource: "story" });
    expect(sent(w).filter((key) => /^(c|m)\//.test(key))).toEqual([]);
    expect((await w.story.head(ID))!.story.last_position).toBe(pages.length - 1);
  });
});

describe("adding", () => {
  test("two windows that each add a message keep both, at two positions", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await storyOf(a, []);
    const b = await windowOn(store);
    let once = false;
    a.hook = async (call, key) => {
      if (call !== "set" || key !== `c/${ID}` || once) return;
      once = true;
      await b.story.append(ID, message(3, "b"), "b");
    };
    await a.story.append(ID, message(3, "a"), "a");
    expect(await seen(a)).toEqual(["0:b:3", "1:a:3"]);
  });

  test("three windows adding as the history overflows keep all three messages, once each, and no page of a lost attempt stays", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await storyOf(a, [message(70_000, "o"), message(70_000, "p")]);
    const b = await windowOn(store);
    const c = await windowOn(store);
    const first = (w: Win, then: () => Promise<unknown>) => {
      let once = false;
      w.hook = async (call, key) => {
        if (call !== "set" || key !== `c/${ID}` || once) return;
        once = true;
        await then();
      };
    };
    first(a, () => b.story.append(ID, message(20_000, "b"), "b"));
    first(b, () => c.story.append(ID, message(20_000, "c"), "c"));
    await a.story.append(ID, message(20_000, "a"), "a");
    const got = (await a.story.read(ID))!;
    expect(got.messages.map((m) => m.position)).toEqual([0, 1, 2, 3, 4]);
    expect(got.messages.map((m) => m.content[0]).sort()).toEqual(["a", "b", "c", "o", "p"]);
    expect(await pageKeys(store)).toEqual(named(got.story));
  });

  test("an append asked again after a lost answer adds one message", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await storyOf(w, []);
    const once = message(3, "a");
    w.host.failNext("set", "transport", { applied: true });
    const first = await w.story.append(ID, once, once.id);
    const again = await w.story.append(ID, once, once.id);
    expect(again).toEqual(first);
    expect(await seen(w)).toEqual(["0:a:3"]);
  });

  test("an append asked again after nine other appends adds nothing", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await storyOf(w, []);
    const once = message(20_000, "a");
    await w.story.append(ID, once, once.id);
    for (let i = 0; i < 9; i++) await w.story.append(ID, message(20_000, "n"), `n${i}`);
    // Now in a closed page, it is found by the key it was added under.
    const { story } = (await w.story.head(ID))!;
    expect(story.pages[0].f).toBe(0);
    const again = await w.story.append(ID, once, once.id);
    expect(again).toMatchObject({ id: once.id, position: 0 });
    expect((await w.story.head(ID))!.story.last_position).toBe(9);
  });

  test("an append asked again for a message still in the tail adds nothing, even when its key is not among the recent ones", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    // One that came with the creation, one added under its identifier, one under the client_id it carries.
    const [greeting] = await storyOf(w, [message(3, "g", { role: "assistant", meta: { greeting: true } })]);
    const byId = message(3, "a");
    const byClient = message(3, "b", { meta: { client_id: "sent-once" } });
    const first = [await w.story.append(ID, byId, byId.id), await w.story.append(ID, byClient, "sent-once")];
    for (let i = 0; i < RECENT; i++) await w.story.append(ID, message(3, "n"), `n${i}`);
    const { story } = (await w.story.head(ID))!;
    expect(story.pages).toEqual([]);
    expect(story.last_position).toBe(RECENT + 2);
    expect(story.recent.map((r) => r.k)).toEqual(Array.from({ length: RECENT }, (_, i) => `n${i}`));
    // Asked again in other words: the message of then comes back, and no other is added.
    expect(await w.story.append(ID, { ...greeting, variants: ["again"] }, greeting.id))
      .toMatchObject({ id: greeting.id, position: 0, content: "ggg", meta: { greeting: true } });
    expect(await w.story.append(ID, { ...byId, variants: ["again"] }, byId.id)).toEqual(first[0]);
    expect(await w.story.append(ID, { ...byClient, id: newId(), variants: ["again"] }, "sent-once")).toEqual(first[1]);
    expect((await w.story.head(ID))!.story.last_position).toBe(RECENT + 2);
    expect((await seen(w))!.slice(0, 3)).toEqual(["0:g:3", "1:a:3", "2:b:3"]);
  });

  test("an append asked again after a cut that kept it adds nothing, and after a cut that took it adds it", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await storyOf(w, []);
    const [x, y, z] = [message(3, "x"), message(3, "y"), message(3, "z")];
    for (const m of [x, y, z]) await w.story.append(ID, m, m.id);
    await w.story.cut(ID, z.id, 2);
    await w.story.append(ID, y, y.id);
    expect(await seen(w)).toEqual(["0:x:3", "1:y:3"]);
    await w.story.cut(ID, y.id, 1);
    await w.story.append(ID, y, y.id);
    expect(await seen(w)).toEqual(["0:x:3", "1:y:3"]);
    expect((await w.story.head(ID))!.story.last_position).toBe(1);
  });

  test("an append reads no page, and after a first read of the story reads nothing at all", async () => {
    const store = new FakeStore();
    await storyOf(await windowOn(store), sixLong());
    const w = await windowOn(store);
    await w.story.append(ID, message(3), "one");
    expect(count(w, "get", `c/${ID}`)).toBe(1);
    expect(count(w, "get", /^m\//)).toBe(0);
    await w.story.read(ID);
    w.calls.length = 0;
    await w.story.append(ID, message(3), "two");
    expect(count(w, "get", /.*/)).toBe(0);
  });

  test("a message added to a conversation deleted elsewhere is refused, and nothing comes back", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await storyOf(a, [message(70_000, "a"), message(70_000, "b")]);
    const b = await windowOn(store);
    await b.story.removeStory(ID);
    await b.kv.idle();
    await expect(a.story.append(ID, message(20_000), "late"))
      .rejects.toMatchObject({ name: "DataError", kind: "not_found", resource: "conversation" });
    expect(await server(store).has(`c/${ID}`)).toBe(false);
    expect(await pageKeys(store)).toEqual([]);
  });
});

describe("adding where the story was read", () => {
  test("a message added at the position the story was read at is kept, and one a message added meanwhile moved is refused", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await storyOf(a, [message(10, "a")]);
    const first = message(10, "b");
    const kept = await a.story.append(ID, first, first.id, { at: 1 });
    expect(kept.position).toBe(1);
    const other = message(10, "c");
    await expect(a.story.append(ID, other, other.id, { at: 1 })).rejects.toMatchObject({ kind: "conflict" });
    expect((await a.story.read(ID))!.messages.map((m) => m.position)).toEqual([0, 1]);
    // Asked again under its key, it is the message of then, wherever the story stands now.
    expect((await a.story.append(ID, first, first.id, { at: 1 })).id).toBe(kept.id);
  });

  test("a message added where the story was read as ending in a closed page is refused once that page was rewritten, though the story looks the same", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    // Written one by one after a short greeting, as a story grows: pages [0-2] and [3-4], and a tail.
    await storyOf(a, []);
    for (const m of [message(10, "g", { role: "assistant" }), ...sixLong()]) await a.story.append(ID, m, m.id);
    const cutFromTail = async (w: Win) => {
      const got = (await w.story.read(ID))!;
      const from = got.story.last_position - got.story.tail.length + 1;
      await w.story.cut(ID, got.messages[from].id, from);
    };
    // Cutting the tail's first line empties it: the story ends in its last closed page.
    await cutFromTail(a);
    const read = (await a.story.head(ID))!.story;
    expect(read.tail).toEqual([]);
    expect(read.pages.map((p) => [p.f, p.l])).toEqual([[0, 2], [3, 4]]);
    expect(read.last_position).toBe(4);
    const after = a.story.newest(read);
    const at = read.last_position + 1;
    // Elsewhere the last page is cut away and written again with new words until the tail
    // spills, then the tail is cut again: the same shape, the last page under a new name.
    const cutAt = read.pages.at(-1)!.f;
    await b.story.cut(ID, (await b.story.read(ID))!.messages[cutAt].id, cutAt);
    for (let i = cutAt; i <= at; i++) await b.story.append(ID, message(70_000, "z"), newId());
    await cutFromTail(b);
    const now = (await b.story.head(ID))!.story;
    expect(now.tail).toEqual([]);
    expect(now.pages.map((p) => [p.f, p.l])).toEqual([[0, 2], [3, 4]]);
    expect(now.last_position).toBe(4);
    const late = message(10, "n");
    await expect(a.story.append(ID, late, late.id, { at, after })).rejects.toMatchObject({ kind: "conflict" });
    expect((await a.story.read(ID))!.messages).toHaveLength(5);
  });

  test("the first message gives a conversation with no title its title, in the same write, and dates it", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await storyOf(a, []);
    a.calls.length = 0;
    await a.story.append(ID, message(10, "a"), "one", { at: 0, title: "The bakery", now: "2026-11-29T10:00:00+00:00" });
    expect(sent(a)).toEqual([`c/${ID}`]);
    const root = await server(store).value<Story>(`c/${ID}`);
    expect(root).toMatchObject({ title: "The bakery", updated_at: "2026-11-29T10:00:00+00:00" });
    await a.story.append(ID, message(10, "b"), "two", { at: 1, title: "Another", now: "2026-11-29T11:00:00+00:00" });
    expect(await server(store).value<Story>(`c/${ID}`)).toMatchObject({ title: "The bakery", updated_at: "2026-11-29T10:00:00+00:00" });
  });
});

describe("the end of a turn", () => {
  const whole = { perf: { gen_seconds: 1 } };
  const reply = (body: string, ending: Record<string, unknown> | null = whole) =>
    ({ body, ending, atCeiling: false, sent: null, cut: null });

  /** A story whose last message is the person's, waiting for its reply. */
  async function waiting(w: Win, before: Omit<StoredMessage, "position">[] = []) {
    const person = message(5, "q", { meta: { unanswered: true } });
    await storyOf(w, [...before, person]);
    return { person, at: before.length };
  }

  test("a reply is written once as a new message, and the person's message waits no more", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const { person, at } = await waiting(a, [message(5, "g", { role: "assistant" })]);
    const w = { key: "r".repeat(32), answering: { id: person.id, at, unanswered: null }, reply: reply("Hello."), now: "2026-11-29T10:00:00+00:00" };
    const done = await a.story.writeTurn(ID, w);
    expect(done).toMatchObject({ answered: true, reply: { id: w.key, role: "assistant", content: "Hello.", position: 2, meta: whole } });
    expect(await a.story.writeTurn(ID, w)).toMatchObject({ reply: { id: w.key } });
    const read = (await a.story.read(ID))!;
    expect(read.messages.map((m) => [m.position, m.content])).toEqual([[0, "g".repeat(5)], [1, "q".repeat(5)], [2, "Hello."]]);
    expect(read.messages[1].meta).toEqual({});
    expect(read.story).toMatchObject({ updated_at: w.now, recent: [{ k: w.key, p: 2 }] });
  });

  test("a reply longer than a message holds is kept as far as it fits, cut short", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const { person, at } = await waiting(a);
    await a.story.writeTurn(ID, { key: "r".repeat(32), answering: { id: person.id, at, unanswered: null }, reply: reply("é".repeat(150_000)), now: "x" });
    const kept = (await a.story.read(ID))!.messages[1];
    expect(kept.meta).toEqual({ interrupted: [0] });
    expect(sizeOf(stored(kept))).toBeLessThanOrEqual(MESSAGE_MAX);
    expect(kept.content.length).toBeGreaterThan(90_000);
  });

  test("a reply cut short is marked so, and leaves the date alone", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const { person, at } = await waiting(a);
    await a.story.writeTurn(ID, { key: "r".repeat(32), answering: { id: person.id, at, unanswered: null }, reply: reply("Hel", null), now: "2026-11-29T10:00:00+00:00" });
    const read = (await a.story.read(ID))!;
    expect(read.messages[1].meta).toEqual({ interrupted: [0] });
    expect(read.story.updated_at).toBe("2026-11-12T10:00:00");
  });

  test("a reply to a message that is no longer the last is not written, and says the message is there", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const { person, at } = await waiting(a);
    await a.story.append(ID, message(5, "z"), "later");
    const done = await a.story.writeTurn(ID, { key: "r".repeat(32), answering: { id: person.id, at, unanswered: null }, reply: reply("Hello."), now: "x" });
    expect(done).toEqual({ reply: null, answered: true });
    expect((await a.story.read(ID))!.messages).toHaveLength(2);
  });

  test("a reply to a message cut away is not written, and says the message is gone", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const { person, at } = await waiting(a);
    await a.story.cut(ID, person.id, at);
    const done = await a.story.writeTurn(ID, { key: "r".repeat(32), answering: { id: person.id, at, unanswered: null }, reply: reply("Hello."), now: "x" });
    expect(done).toEqual({ reply: null, answered: false });
    expect((await a.story.read(ID))!.messages).toHaveLength(0);
  });

  test("a turn with nothing to save tells the person's message why it waits, in a closed page too", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const long = sixLong();
    long[2] = { ...long[2], meta: { unanswered: true } };
    await storyOf(a, long);
    const why = { kind: "model_error", message: "No." };
    const done = await a.story.writeTurn(ID, { key: "r".repeat(32), answering: { id: long[2].id, at: 2, unanswered: why }, reply: null, now: "x" });
    expect(done).toEqual({ reply: null, answered: true });
    const read = (await windowOn(store)).story;
    expect((await read.read(ID))!.messages[2].meta).toEqual({ unanswered: why });
  });

  /** A story of the person's messages, each still waiting, after a reply, in the tail. */
  const marked = (letter: string, over: Partial<StoredMessage> = {}) => message(5, letter, { meta: { unanswered: true }, ...over });

  test("a reply answers every message since the last one, in one write of the story", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const failed = marked("b", { meta: { client_id: "c1", unanswered: { kind: "model_empty", message: "Nothing." } } });
    const { person, at } = await waiting(a, [message(5, "g", { role: "assistant" }), failed, message(5, "c"), marked("d")]);
    a.calls.length = 0;
    await a.story.writeTurn(ID, { key: "r".repeat(32), answering: { id: person.id, at, unanswered: null }, reply: reply("Hello."), now: "x" });
    expect(sent(a)).toEqual([`c/${ID}`]);
    const read = (await (await windowOn(store)).story.read(ID))!;
    expect(read.messages.map((m) => m.meta.unanswered)).toEqual(Array.from({ length: 6 }, () => undefined));
    // Only the mark goes.
    expect(read.messages[1].meta).toEqual({ client_id: "c1" });
  });

  test("a reply leaves the marks from before the last reply", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const { person, at } = await waiting(a, [marked("a"), message(5, "g", { role: "assistant" }), marked("b")]);
    await a.story.writeTurn(ID, { key: "r".repeat(32), answering: { id: person.id, at, unanswered: null }, reply: reply("Hello."), now: "x" });
    const read = (await a.story.read(ID))!;
    expect(read.messages.map((m) => m.meta.unanswered)).toEqual([true, undefined, undefined, undefined, undefined]);
  });

  test("a turn that writes no reply leaves the marks of the messages before the one it answers", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const { person, at } = await waiting(a, [marked("a")]);
    const why = { kind: "model_empty", message: "Nothing." };
    await a.story.writeTurn(ID, { key: "r".repeat(32), answering: { id: person.id, at, unanswered: why }, reply: null, now: "x" });
    expect((await a.story.read(ID))!.messages.map((m) => m.meta.unanswered)).toEqual([true, why]);
  });

  /** The six long messages, the last four the person's after a reply, all but one still waiting:
   *  pages [0, 1], [2, 3], [4], and 5 in the tail. */
  async function acrossPages(a: Win) {
    const roles = ["assistant", "user", "assistant", "user", "user", "user"] as const;
    const long = sixLong().map((m, i) => ({ ...m, role: roles[i], meta: roles[i] === "user" ? { unanswered: true } : {} }));
    await storyOf(a, long);
    return long;
  }

  test("a reply answers the messages kept in closed pages too, in the same write of the story, and rewrites no other page", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const long = await acrossPages(a);
    const before = (await server(store).value<Story>(`c/${ID}`)).pages.map((p) => p.n);
    expect(before).toHaveLength(3);
    a.calls.length = 0;
    await a.story.writeTurn(ID, { key: "r".repeat(32), answering: { id: long[5].id, at: 5, unanswered: null }, reply: reply("Hello."), now: "x" });
    await a.kv.idle();
    expect(count(a, "set", `c/${ID}`)).toBeLessThanOrEqual(2);
    const root = await server(store).value<Story>(`c/${ID}`);
    // The first page, which no mark left, is the same one.
    expect(root.pages[0].n).toBe(before[0]);
    expect(root.pages.some((p) => before.slice(1).includes(p.n))).toBe(false);
    expect(await pageKeys(store)).toEqual(named(root));
    const b = await windowOn(store);
    const read = (await b.story.read(ID))!;
    expect(read.incomplete).toBe(false);
    expect(read.messages.map((m) => m.meta.unanswered)).toEqual([undefined, true, ...Array.from({ length: 5 }, () => undefined)]);
    expect(read.messages.map((m) => m.position)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(read.messages.slice(0, 6).map((m) => m.content.length)).toEqual(Array.from({ length: 6 }, () => 70_000));
  });

  test("a reply whose story lost a page is written all the same, the messages it can reach answered", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const long = await acrossPages(a);
    const root = await server(store).value<Story>(`c/${ID}`);
    await server(store).storage.delete({ key: `m/${ID}/${root.pages[1].n}` });
    const b = await windowOn(store);
    const done = await b.story.writeTurn(ID, { key: "r".repeat(32), answering: { id: long[5].id, at: 5, unanswered: null }, reply: reply("Hello."), now: "x" });
    expect(done).toMatchObject({ answered: true, reply: { content: "Hello.", position: 6 } });
    const read = (await b.story.read(ID))!;
    expect(read.messages.map((m) => [m.position, m.meta.unanswered])).toEqual([[0, undefined], [1, true], [4, undefined], [5, undefined], [6, undefined]]);
  });

  test("a reply whose story holds a page that cannot be read as one is written all the same", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const long = await acrossPages(a);
    const root = await server(store).value<Story>(`c/${ID}`);
    const broken = root.pages.find((p) => p.f <= 3 && 3 <= p.l)!;
    await server(store).storage.set({ key: `m/${ID}/${broken.n}`, value: "not a page" });
    const b = await windowOn(store);
    const done = await b.story.writeTurn(ID, { key: "r".repeat(32), answering: { id: long[5].id, at: 5, unanswered: null }, reply: reply("Hello."), now: "x" });
    expect(done).toMatchObject({ answered: true, reply: { content: "Hello.", position: 6 } });
    const tail = (await server(store).value<Story>(`c/${ID}`)).tail;
    expect(tail.slice(-2).map((m) => [m.position, m.meta.unanswered])).toEqual([[5, undefined], [6, undefined]]);
  });

  test("the late end of a page that lost its turn never says that a message waits which a reply has answered since", async () => {
    const late = { kind: "window_closed", message: "Gone." };
    // Answered by the page that took the turn over, or with the next message by the next turn.
    for (const next of [[], [message(5, "n")]]) {
      const store = new FakeStore();
      const a = await windowOn(store);
      const { person, at } = await waiting(a);
      for (const m of next) await a.story.append(ID, m, m.id);
      const asked = next[0] ?? person;
      const key = "r".repeat(32);
      await a.story.writeTurn(ID, { key, answering: { id: asked.id, at: at + next.length, unanswered: null }, reply: reply("Hello."), now: "x" });
      const b = await windowOn(store);
      const own = next.length ? "l".repeat(32) : key;
      expect(await b.story.writeTurn(ID, { key: own, answering: { id: person.id, at, unanswered: late }, reply: null, now: "x" }))
        .toMatchObject({ answered: true });
      expect((await b.story.read(ID))!.messages.filter((m) => "unanswered" in m.meta)).toEqual([]);
    }
  });

  test("a reply stopped for repeating itself keeps its mark, as a whole reply ends", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const { person, at } = await waiting(a);
    const repeated = { model_id: "m", sent: "Hel" };
    await a.story.writeTurn(ID, {
      key: "r".repeat(32), answering: { id: person.id, at, unanswered: null }, reply: { ...reply("Hello."), repeated }, now: "2026-11-29T10:00:00+00:00",
    });
    const read = (await a.story.read(ID))!;
    expect(read.messages[1].meta).toEqual({ ...whole, repeated: { "0": repeated } });
    expect(read.story.updated_at).toBe("2026-11-29T10:00:00+00:00");
  });

  test("a reply stopped for repeating itself, too long for its mark to say what a model is sent of it, keeps its text and is still said stopped", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const { person, at } = await waiting(a);
    const body = "x".repeat(120_000);
    await a.story.writeTurn(ID, {
      key: "r".repeat(32), answering: { id: person.id, at, unanswered: null },
      reply: { ...reply(body), repeated: { model_id: "m", sent: body.slice(0, 119_000) } }, now: "x",
    });
    const kept = (await a.story.read(ID))!.messages[1];
    expect(kept.content).toBe(body);
    expect(kept.meta).toEqual({ ...whole, repeated: { "0": { model_id: "m", sent: "" } } });
    // And as a version of it, beside the first.
    await a.story.writeVersion(ID, {
      key: "v".repeat(32), target: { id: kept.id, at: 1, index: 1 }, continues: false,
      reply: { ...reply(body.replaceAll("x", "y")), repeated: { model_id: "m", sent: "y".repeat(119_000) } }, now: "x",
    });
    const version = (await a.story.read(ID))!.messages[1];
    expect(version.content).toBe("y".repeat(120_000));
    expect(version.meta.repeated).toEqual({ "1": { model_id: "m", sent: "" } });
    expect(version.meta).not.toHaveProperty("interrupted");
  });

  test("a message that must still be the last is refused once another follows it", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const { person, at } = await waiting(a);
    await a.story.append(ID, message(5, "z"), "later");
    await expect(a.story.writeTurn(ID, { key: "r".repeat(32), answering: { id: person.id, at, unanswered: true }, reply: null, mustBeLast: true, now: "x" }))
      .rejects.toMatchObject({ kind: "conflict" });
  });
});

describe("changing", () => {
  test("editing a message of a closed page writes a new page, reads no other, and the old one is gone", async () => {
    const store = new FakeStore();
    const messages = await storyOf(await windowOn(store), sixLong());
    const w = await windowOn(store);
    const old = (await w.story.head(ID))!.story.pages;
    w.calls.length = 0;
    await w.story.edit(ID, messages[2].id, 2, (m) => ({ ...m, variants: ["C".repeat(70_000)] }));
    expect(count(w, "get", /^m\//)).toBe(1);
    expect(count(w, "get", `m/${ID}/${old[1].n}`)).toBe(1);
    // The root is read again before the page goes out, once, and the page goes out once.
    expect(count(w, "get", `c/${ID}`)).toBe(1);
    expect(count(w, "set", /^m\//)).toBe(1);
    const { story } = (await w.story.head(ID))!;
    expect(story.pages[0]).toEqual(old[0]);
    expect(story.pages[2]).toEqual(old[2]);
    expect(story.pages[1].n).not.toBe(old[1].n);
    expect(await server(store).has(`m/${ID}/${old[1].n}`)).toBe(false);
    expect(await pageKeys(store)).toEqual(named(story));
    expect(await seen(w)).toEqual(["0:a:70000", "1:b:70000", "2:C:70000", "3:d:70000", "4:e:70000", "5:f:70000"]);
  });

  test("a message grown inside a full closed page of three splits it in three", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const messages = await storyOf(w, [message(65_000, "a"), message(65_000, "b"), message(65_000, "c"), message(10_000, "d")]);
    const before = (await w.story.head(ID))!.story;
    expect(before.pages).toHaveLength(1);
    expect(before.pages[0]).toMatchObject({ f: 0, l: 2 });
    await w.story.edit(ID, messages[1].id, 1, (m) => ({ ...m, variants: ["B".repeat(150_000)] }));
    const { story } = (await w.story.head(ID))!;
    expect(story.pages.map((p) => [p.f, p.l])).toEqual([[0, 0], [1, 1], [2, 2]]);
    expect(await pageKeys(store)).toEqual(named(story));
    expect(await seen(w)).toEqual(["0:a:65000", "1:B:150000", "2:c:65000", "3:d:10000"]);
  });

  test("cutting from a message in a closed page keeps what came before and drops the later pages", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const messages = await storyOf(w, sixLong());
    await w.story.cut(ID, messages[3].id, 3);
    const { story } = (await w.story.head(ID))!;
    expect(story.last_position).toBe(2);
    expect(story.tail).toEqual([]);
    expect(story.pages.map((p) => [p.f, p.l])).toEqual([[0, 1], [2, 2]]);
    expect(await pageKeys(store)).toEqual(named(story));
    expect(await seen(w)).toEqual(["0:a:70000", "1:b:70000", "2:c:70000"]);
  });

  test("cutting before a page that is gone drops it with the rest", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const messages = await storyOf(w, sixLong());
    const { story: before } = (await w.story.head(ID))!;
    await server(store).storage.delete({ key: `m/${ID}/${before.pages[2].n}` });
    await w.story.cut(ID, messages[3].id, 3);
    const { story } = (await w.story.head(ID))!;
    expect(story.pages.map((p) => [p.f, p.l])).toEqual([[0, 1], [2, 2]]);
    expect(await seen(w)).toEqual(["0:a:70000", "1:b:70000", "2:c:70000"]);
  });

  test("a message changed in another window is not touched by an edit or a cut aimed at its old position, and nothing is written", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const [, , old] = await storyOf(a, [message(3, "a"), message(3, "b"), message(3, "c")]);
    await a.story.read(ID);
    const b = await windowOn(store);
    await b.story.read(ID);
    await b.story.cut(ID, old.id, 2);
    await b.story.append(ID, message(4, "y"), "y");
    // Asked on what this page last saw, a write may go out: refused, it is decided again fresh.
    const written: string[] = [];
    a.host.afterCall = (call, key) => {
      if (call === "set" || call === "delete") written.push(key);
    };
    await expect(a.story.edit(ID, old.id, 2, (m) => ({ ...m, variants: ["z"] })))
      .rejects.toMatchObject({ name: "DataError", kind: "not_found", resource: "message" });
    await expect(a.story.cut(ID, old.id, 2))
      .rejects.toMatchObject({ name: "DataError", kind: "not_found", resource: "message" });
    expect(written).toEqual([]);
    expect(await seen(a)).toEqual(["0:a:3", "1:b:3", "2:y:4"]);
  });

  test("a message changed in another window inside a closed page is not touched by an edit or a cut aimed at its old position, and nothing is written", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    // The second message of its page: an edit there writes the page again, a cut what came before.
    const old = (await storyOf(a, sixLong()))[3];
    await a.story.read(ID);
    const c = await windowOn(store);
    await c.story.read(ID);
    const b = await windowOn(store);
    await b.story.read(ID);
    await b.story.cut(ID, old.id, 3);
    // Three of 70 KB spill again: the first of them now sits at position 3, in a closed page.
    for (const letter of ["x", "y", "z"]) await b.story.append(ID, message(70_000, letter), letter);
    const { story } = (await b.story.head(ID))!;
    expect(story.pages.some((p) => p.f <= 3 && 3 <= p.l)).toBe(true);
    const revision = await b.story.revision(ID);
    const pages = await pageKeys(store);
    // Each of the two still holds the root and the page of before, where the message is at its old
    // position. Neither sends a page on them: not even one that its refused root would take back.
    a.calls.length = 0;
    c.calls.length = 0;
    await expect(a.story.edit(ID, old.id, 3, (m) => ({ ...m, variants: ["w"] })))
      .rejects.toMatchObject({ name: "DataError", kind: "not_found", resource: "message" });
    await expect(c.story.cut(ID, old.id, 3))
      .rejects.toMatchObject({ name: "DataError", kind: "not_found", resource: "message" });
    expect([...sent(a), ...sent(c)]).toEqual([]);
    expect(await b.story.revision(ID)).toBe(revision);
    expect(await pageKeys(store)).toEqual(pages);
    expect(await seen(a)).toEqual(["0:a:70000", "1:b:70000", "2:c:70000", "3:x:70000", "4:y:70000", "5:z:70000"]);
  });

  test("a message changed in another window is not touched by an edit aimed at its old position that would spill the tail, and nothing is written", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const [, , old] = await storyOf(a, [message(3, "a"), message(3, "b"), message(3, "c")]);
    await a.story.read(ID);
    const b = await windowOn(store);
    await b.story.read(ID);
    await b.story.cut(ID, old.id, 2);
    await b.story.append(ID, message(4, "y"), "y");
    // On what this page last saw, the message grown would push the two before it into a page.
    a.calls.length = 0;
    await expect(a.story.edit(ID, old.id, 2, (m) => ({ ...m, variants: ["z".repeat(160_000)] })))
      .rejects.toMatchObject({ name: "DataError", kind: "not_found", resource: "message" });
    expect(sent(a)).toEqual([]);
    expect(await pageKeys(store)).toEqual([]);
    expect(await seen(a)).toEqual(["0:a:3", "1:b:3", "2:y:4"]);
  });

  test("a storage that fills while new pages go out refuses the change as full, and leaves no new page", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const elsewhere = server(store);
    const total = async () =>
      (await elsewhere.storage.list({ prefix: "", limit: 500 })).items.reduce((sum, i) => sum + i.size_bytes, 0);
    // The first page kept, its answer held back, so that the others are refused while it is still
    // going out.
    let held = false;
    w.host.afterCall = async (call, key) => {
      if (call !== "set" || !key.startsWith("m/") || held) return;
      held = true;
      await wait(200);
    };
    const full = { name: "DataError", kind: "storage_full" };

    // An edit that splits a closed page of three in three: only the first new page fits.
    const messages = await storyOf(w, [message(65_000, "a"), message(65_000, "b"), message(65_000, "c"), message(10_000, "d")]);
    const pages = await pageKeys(store);
    held = false;
    store.quota = (await total()) + 70_000;
    await expect(w.story.edit(ID, messages[1].id, 1, (m) => ({ ...m, variants: ["B".repeat(150_000)] })))
      .rejects.toMatchObject(full);
    expect(await pageKeys(store)).toEqual(pages);
    expect(await seen(w)).toEqual(["0:a:65000", "1:b:65000", "2:c:65000", "3:d:10000"]);

    // A creation whose story spills into two pages: only the first fits.
    const other = newId();
    held = false;
    store.quota = (await total()) + 130_000;
    await expect(w.story.create(other, fields(), placedAt([message(120_000, "e"), message(120_000, "f"), message(10, "g")])))
      .rejects.toMatchObject(full);
    expect(await elsewhere.keys(`m/${other}/`)).toEqual([]);
    expect(await elsewhere.has(`c/${other}`)).toBe(false);
  });

  test("a message added in another window is edited, or cut, from a page whose cache did not have it", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await storyOf(a, [message(3, "a")]);
    const b = await windowOn(store);
    const added = message(3, "b");
    await b.story.append(ID, added, added.id);
    const edited = await a.story.edit(ID, added.id, 1, (m) => ({ ...m, variants: ["B"] }));
    expect(edited).toMatchObject({ id: added.id, content: "B", position: 1 });
    await a.story.cut(ID, added.id, 1);
    expect(await seen(a)).toEqual(["0:a:3"]);
  });

  test("an edit or a cut begun with nothing in memory finds its message in a page replaced twice elsewhere meanwhile", async () => {
    // Each aims at one message of the page [2, 3] while another window changes the other, twice.
    const operations: [string, number, (w: Win, kept: Omit<StoredMessage, "position">[]) => Promise<unknown>, string[]][] = [
      ["an edit", 3, (w, kept) => w.story.edit(ID, kept[2].id, 2, (m) => ({ ...m, variants: ["C".repeat(70_000)] })),
        ["2:C:70000", "3:Y:70000", "4:e:70000", "5:f:70000"]],
      ["a cut", 2, (w, kept) => w.story.cut(ID, kept[3].id, 3), ["2:Y:70000"]],
    ];
    for (const [name, other, operation, after] of operations) {
      const store = new FakeStore();
      const kept = await storyOf(await windowOn(store), sixLong());
      const b = await windowOn(store);
      // This window has read nothing of the story: its first try is already on a fresh read.
      const a = await windowOn(store);
      const replace = (letter: string) =>
        b.story.edit(ID, kept[other].id, other, (m) => ({ ...m, variants: [letter.repeat(70_000)] }));
      let roots = 0;
      let replaced = 0;
      a.hook = async (call, key) => {
        if (call !== "get") return;
        if (key === `c/${ID}`) {
          // Before its second read of the root, the page it read at first is replaced.
          if (++roots === 2) {
            replaced++;
            await replace("X");
          }
        } else if (key.startsWith(`m/${ID}/`) && roots === 2 && replaced === 1) {
          // And the new page again, between that read of the root and the read of the page it names.
          replaced++;
          await replace("Y");
        }
      };
      await operation(a, kept);
      expect(replaced, name).toBe(2);
      expect(await seen(a), name).toEqual(["0:a:70000", "1:b:70000", ...after]);
      expect(await pageKeys(store), name).toEqual(named((await a.story.head(ID))!.story));
    }
  });

  test("an edit tells a message whose page stays gone as not found, and writes nothing", async () => {
    // Begun with nothing of the story in memory, then with its root.
    for (const cached of [false, true]) {
      const store = new FakeStore();
      const kept = await storyOf(await windowOn(store), sixLong());
      const b = await windowOn(store);
      const a = await windowOn(store);
      if (cached) await a.story.head(ID);
      a.calls.length = 0;
      // The fresh read that follows the first try: the second read of the root, or the first.
      const following = cached ? 1 : 2;
      let roots = 0;
      let lost = false;
      a.hook = async (call, key) => {
        if (call !== "get") return;
        if (key === `c/${ID}`) {
          // Before it, the page read at the first try is replaced.
          if (++roots === following) {
            await b.story.edit(ID, kept[3].id, 3, (m) => ({ ...m, variants: ["X".repeat(70_000)] }));
          }
        } else if (key.startsWith(`m/${ID}/`) && roots === following && !lost) {
          // And the new page is lost for good, its root still naming it.
          lost = true;
          await server(store).storage.delete({ key });
        }
      };
      await expect(a.story.edit(ID, kept[2].id, 2, (m) => ({ ...m, variants: ["C"] })))
        .rejects.toMatchObject({ name: "DataError", kind: "not_found", resource: "message" });
      expect(lost).toBe(true);
      expect(sent(a)).toEqual([]);
      // From what the page last saw, the first try took no fresh read: the root is read for it,
      // once more for the page that is missing, and there is no second update.
      if (cached) expect(count(a, "get", `c/${ID}`)).toBe(2);
      a.hook = null;
      const got = (await a.story.read(ID))!;
      expect(got.incomplete).toBe(true);
      expect(got.messages.map((m) => m.position)).toEqual([0, 1, 4, 5]);
    }
  });
});

describe("stopped half way", () => {
  /** Three messages of 70 KB: a page [0, 1], and 2 in the tail. */
  const base = () => [message(70_000, "a"), message(70_000, "b"), message(70_000, "c")];

  const operations: [string, (w: Win, kept: Omit<StoredMessage, "position">[]) => Promise<unknown>, boolean][] = [
    ["a creation", (w) => w.story.create(ID, fields(), placedAt([message(70_000, "n"), message(70_000, "o"), message(70_000, "p")])), false],
    ["an append", (w) => w.story.append(ID, message(100_000, "d"), "d"), true],
    ["an edit", (w, kept) => w.story.edit(ID, kept[0].id, 0, (m) => ({ ...m, variants: ["A".repeat(10)] })), true],
    ["a cut", (w, kept) => w.story.cut(ID, kept[1].id, 1), true],
  ];

  test("halted after any write of a creation, an append, an edit or a cut, a new window sees all of it or none of it", { timeout: 60_000 }, async () => {
    for (const [name, operation, hasBase] of operations) {
      // The operation on a store of its own, halted after its write `haltAt`, or let finish.
      const run = async (store: FakeStore, haltAt: number | null) => {
        const setup = await windowOn(store);
        let kept: Omit<StoredMessage, "position">[] = [];
        // Opened by another window first, so that the writes counted are the operation's own.
        if (hasBase) kept = await storyOf(setup, base());
        else await setup.story.lines();
        const w = await windowOn(store);
        let n = 0;
        w.host.afterCall = (call) => {
          if (call !== "set" && call !== "delete") return;
          n++;
          if (n === haltAt) w.host.halt();
        };
        const going = operation(w, kept);
        if (haltAt === null) {
          await going;
          await w.kv.idle();
        } else {
          void going.catch(() => {});
          for (let i = 0; i < 200 && n < haltAt; i++) await wait(5);
        }
        return n;
      };
      const finished = new FakeStore();
      const writes = await run(finished, null);
      expect(writes, name).toBeGreaterThan(1);
      const after = await seen(await windowOn(finished));
      const untouched = new FakeStore();
      if (hasBase) await storyOf(await windowOn(untouched), base());
      const before = await seen(await windowOn(untouched));
      for (let at = 1; at <= writes; at++) {
        const store = new FakeStore();
        expect(await run(store, at), `${name}, write ${at}`).toBe(at);
        const now = await seen(await windowOn(store));
        expect([before, after], `${name}, halted after write ${at}`).toContainEqual(now);
      }
    }
  });
});

describe("reading", () => {
  test("a page that is gone leaves a story that still opens, and says so", async () => {
    const store = new FakeStore();
    await storyOf(await windowOn(store), sixLong());
    const { story } = (await (await windowOn(store)).story.head(ID))!;
    await server(store).storage.delete({ key: `m/${ID}/${story.pages[1].n}` });
    const w = await windowOn(store);
    const got = (await w.story.read(ID))!;
    expect(got.incomplete).toBe(true);
    expect(got.messages.map((m) => m.position)).toEqual([0, 1, 4, 5]);
    expect(got.story.pages).toHaveLength(3);
    // The root was read again once, in case the page had been replaced meanwhile.
    expect(count(w, "get", `c/${ID}`)).toBe(2);

    // A page whose messages cannot be read is told the same way.
    await server(store).storage.set({ key: `m/${ID}/${story.pages[0].n}`, value: { messages: [null] } });
    const v = await windowOn(store);
    const broken = (await v.story.read(ID))!;
    expect(broken.incomplete).toBe(true);
    expect(broken.messages.map((m) => m.position)).toEqual([4, 5]);
  });

  test("a version read at its place reads only what holds it: a page lost elsewhere in the story takes nothing from it", async () => {
    const store = new FakeStore();
    const messages = await storyOf(await windowOn(store), sixLong());
    const { story } = (await (await windowOn(store)).story.head(ID))!;
    await server(store).storage.set({ key: `m/${ID}/${story.pages[0].n}`, value: { messages: [null] } });
    const w = await windowOn(store);
    const at = (position: number, id = messages[position].id) => w.story.versionAt(ID, { id, at: position, index: 0 }, "k");
    expect(await at(5)).toEqual({ text: messages[5].variants[0], written: false });
    expect(count(w, "get", /^m\//)).toBe(0);
    expect(await at(3)).toEqual({ text: messages[3].variants[0], written: false });
    expect(count(w, "get", /^m\//)).toBe(1);
    // Not there: in the page that is lost, another message at that place, past the end, no story.
    expect([await at(0), await at(5, messages[4].id), await at(6, newId())]).toEqual([null, null, null]);
    expect(await w.story.versionAt("b".repeat(32), { id: messages[0].id, at: 0, index: 0 }, "k")).toBeNull();
  });

  test("reading a story twice reads each closed page once", async () => {
    const store = new FakeStore();
    await storyOf(await windowOn(store), sixLong());
    const w = await windowOn(store);
    await w.story.read(ID);
    await w.story.read(ID);
    expect(count(w, "get", `c/${ID}`)).toBe(2);
    const pages = w.calls.filter((c) => c.call === "get" && c.key.startsWith("m/")).map((c) => c.key);
    expect(pages).toHaveLength(3);
    expect(new Set(pages).size).toBe(3);
  });

  test("a listed read takes the root this page holds while its etag has not moved, and reads it again once it has", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    await storyOf(a, [message(10, "a")]);
    a.calls.length = 0;
    await a.story.read(ID, undefined, { listed: true });
    expect(count(a, "get", `c/${ID}`)).toBe(0);
    expect(count(a, "list", `c/${ID}`)).toBe(1);
    await (await windowOn(store)).story.append(ID, message(10, "b"), "other");
    const again = await a.story.read(ID, undefined, { listed: true });
    expect(count(a, "get", `c/${ID}`)).toBe(1);
    expect(again!.messages).toHaveLength(2);
  });

  test("the line in the list is the story's, right after every change", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const check = async () => {
      const { story } = (await w.story.head(ID))!;
      const line = (await w.story.lines()).find((l) => l.id === ID);
      expect(line).toEqual({ id: ID, etag: (await w.kv.listed(`c/${ID}`))!.etag, ...w.story.line(story) });
      return story;
    };
    const [a] = await storyOf(w, [message(3, "a")]);
    expect((await check()).last_position).toBe(0);
    const b = message(160_000, "b", { created_at: "2026-11-12T11:00:00" });
    await w.story.append(ID, b, b.id);
    expect((await check()).last_position).toBe(1);
    await w.story.edit(ID, a.id, 0, (m) => ({ ...m, variants: ["A"] }));
    await check();
    await w.story.patch(ID, (f) => ({ ...f, title: "Night", wallpaper: { media: "e".repeat(32) } }));
    expect(w.story.line(await check())).toMatchObject({ title: "Night", wallpaper: "e".repeat(32) });
    await w.story.cut(ID, b.id, 1);
    expect(w.story.line(await check())).toMatchObject({ message_count: 1, last_message_at: "2026-11-12T10:00:00" });
  });

  test("listing 200 conversations reads no value", { timeout: 30_000 }, async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const ids = Array.from({ length: 200 }, () => newId());
    await a.kv.inBatches(ids.map((id) => () => a.story.create(id, fields({ title: id }), [])));
    const w = await windowOn(store);
    const lines = await w.story.lines();
    expect(lines.map((l) => l.id).sort()).toEqual([...ids].sort());
    expect(lines.every((l) => l.title === l.id && l.message_count === 0)).toBe(true);
    expect(count(w, "get", /^c\//)).toBe(0);
  });

  test("the revision changes when the story changes, and a story that is not there has none", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await storyOf(w, []);
    const first = await w.story.revision(ID);
    expect(first).toEqual(expect.any(Number));
    await w.story.append(ID, message(3), "one");
    const second = await w.story.revision(ID);
    expect(second).not.toBe(first);
    expect((await w.story.read(ID))!.revision).toBe(second);
    expect((await w.story.head(ID))!.revision).toBe(second);
    expect(await w.story.revision("f".repeat(32))).toBeNull();
    expect(await w.story.head("f".repeat(32))).toBeNull();
  });
});

describe("deleting", () => {
  test("a deleted story is gone from the list at once, and once idle leaves no key behind", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await storyOf(w, sixLong());
    const media = "d".repeat(32);
    await w.story.patch(ID, (f) => ({ ...f, wallpaper: { media } }));
    const elsewhere = server(store);
    await elsewhere.storage.set({ key: `media/${media}`, value: { type: "image/webp", data: "AAAA" } });
    await elsewhere.storage.set({ key: `f/${ID}`, value: { facts: [], rows: [], position: 0, summary: "" } });
    await elsewhere.storage.set({ key: `t/${ID}`, value: { running: false } });
    await elsewhere.storage.set({ key: `t/${ID}/stop`, value: { reply: "e".repeat(32) } });
    await elsewhere.storage.set({ key: `fs/${ID}/00000003-abcdefabcdef`, value: { text: "s" } });
    expect(await w.story.removeStory(ID)).toBe(true);
    expect((await w.story.lines()).map((l) => l.id)).not.toContain(ID);
    await w.kv.idle();
    for (const prefix of ["c/", "m/", "f/", "t/", "fs/", "media/"]) {
      expect(await elsewhere.keys(prefix), prefix).toEqual([]);
    }
  });
});

describe("what the engine is handed", () => {
  test("a message with a lone surrogate is refused, and nothing is written", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const [kept] = await storyOf(w, [message(3, "a")]);
    await w.story.read(ID);
    w.calls.length = 0;
    const halves = [
      message(3, "b", { variants: ["ok", "broken \ud83d"] }),
      message(3, "c", { meta: { client_id: "\udc00" } }),
    ];
    for (const half of halves) {
      await expect(w.story.append(ID, half, half.id)).rejects.toMatchObject({ name: "DataError", status: 422 });
    }
    await expect(w.data.messages.update(kept.id, { content: "half \ud800" }))
      .rejects.toMatchObject({ name: "DataError", status: 422 });
    expect(count(w, "set", /.*/)).toBe(0);
    expect(await seen(w)).toEqual(["0:a:3"]);
  });

  test("a message read back has every key the server's rows carry", async () => {
    const store = new FakeStore();
    await rootByHand(store, [
      { id: "1".repeat(32), role: "assistant", variants: ["one", "two"], position: 0, created_at: "2026-11-12T10:00:00" },
    ]);
    const w = await windowOn(store);
    const [got] = (await w.story.read(ID))!.messages;
    expect(got).toEqual({
      id: "1".repeat(32), conversation_id: ID, role: "assistant", variants: ["one", "two"], active_index: 0,
      position: 0, meta: {}, created_at: "2026-11-12T10:00:00", content: "one",
    });
  });

  test("a message read back without its variants or its position still has both", async () => {
    const store = new FakeStore();
    await rootByHand(store, [
      { id: "1".repeat(32), role: "user", active_index: 0, position: 0, meta: {}, created_at: "t" },
      { id: "2".repeat(32), role: "user", variants: null, active_index: 0, position: 1, meta: {}, created_at: "t" },
      { id: "3".repeat(32), role: "user", variants: ["z"], active_index: 0, meta: {}, created_at: "t" },
    ]);
    const w = await windowOn(store);
    const messages = (await w.story.read(ID))!.messages;
    for (const m of messages.slice(0, 2)) expect(m).toMatchObject({ variants: [""], active_index: 0, content: "" });
    expect(messages.map((m) => m.position)).toEqual([0, 1, 2]);
  });

  test("a greeting mark other than true is read as no mark", async () => {
    const marks = [false, [], {}, true];
    const store = new FakeStore();
    await rootByHand(store, marks.map((greeting, position) => ({
      id: String(position + 1).repeat(32), role: "assistant", variants: ["hi"], active_index: 0, position,
      meta: { greeting }, created_at: "t",
    })));
    const w = await windowOn(store);
    const messages = (await w.story.read(ID))!.messages;
    expect(messages.map((m) => m.meta)).toEqual([{}, {}, {}, { greeting: true }]);
  });

  test("a story whose last position is not a whole number is told as schema, and nothing is written", async () => {
    const store = new FakeStore();
    const tail = [{ id: "1".repeat(32), role: "user", variants: ["a"], active_index: 0, position: 0, meta: {}, created_at: "t" }];
    await rootByHand(store, tail, { last_position: 2.5 });
    const w = await windowOn(store);
    const schema = { name: "DataError", kind: "schema" };
    await expect(w.story.read(ID)).rejects.toMatchObject(schema);
    await expect(w.story.append(ID, message(3), "one")).rejects.toMatchObject(schema);
    await expect(w.story.edit(ID, "1".repeat(32), 0, (m) => ({ ...m, variants: ["b"] }))).rejects.toMatchObject(schema);
    await expect(w.story.cut(ID, "1".repeat(32), 0)).rejects.toMatchObject(schema);
    expect(w.calls.filter((c) => (c.call === "set" || c.call === "delete") && /^(c|m)\//.test(c.key))).toEqual([]);
    expect((await server(store).value<Story>(`c/${ID}`)).last_position).toBe(2.5);

    // Nor one whose tail holds what is not a message, or whose page has no positions.
    const broken: [unknown[], Record<string, unknown>][] = [
      [[null], {}],
      [tail, { pages: [{ n: "0000-abcdefabcdef", at: "t" }], last_position: 1 }],
      [tail, { last_position: -1 }],
    ];
    for (const [hand, over] of broken) {
      const other = new FakeStore();
      await rootByHand(other, hand, over);
      const v = await windowOn(other);
      await expect(v.story.read(ID)).rejects.toMatchObject(schema);
      await expect(v.story.head(ID)).rejects.toMatchObject(schema);
      await expect(v.story.append(ID, message(3), "one")).rejects.toMatchObject(schema);
      await expect(v.story.edit(ID, "1".repeat(32), 0, (m) => ({ ...m, variants: ["b"] }))).rejects.toMatchObject(schema);
      await expect(v.story.cut(ID, "1".repeat(32), 0)).rejects.toMatchObject(schema);
      expect(v.calls.filter((c) => (c.call === "set" || c.call === "delete") && /^(c|m)\//.test(c.key))).toEqual([]);
    }
  });
});
