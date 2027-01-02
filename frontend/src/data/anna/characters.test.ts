import { readFileSync } from "node:fs";
import { afterEach, describe, expect, test, vi } from "vitest";
import { EXCERPT_RULE } from "@/engine";
import type { DataError } from "../errors";
import type { CharacterInput, LoreEntryInput, OriginalCard, PortraitSizes } from "../types";
import { NEW_LORE_ENTRY, newLoreEntry } from "@/lib/loreEntry";
import { fakePrepare } from "./fake/media";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import { openWindow } from "./fake/window";
import { HALF_CHARACTER } from "./input";

type Hook = (call: Call, key: string) => void | Promise<void>;

/** A window, with its own modules and the calls it made. Opened one after the other, never at once. */
async function windowOn(store: FakeStore) {
  // Put in place for each window: a module replaced once with `vi.mock` outlives `vi.resetModules`,
  // and its `whole` would read through the storage of the first window ever opened.
  vi.doMock("./media", async (real) => ({ ...(await real<object>()), prepare: fakePrepare }));
  const { data, host } = await openWindow(store);
  const kv = await import("./kv");
  const { keys } = await import("./schema");
  const calls: { call: Call; key: string }[] = [];
  const w = { data, host, kv, keys, calls, hook: null as Hook | null };
  host.beforeCall = async (call, key) => {
    calls.push({ call, key });
    await w.hook?.(call, key);
  };
  return w;
}

type Win = Awaited<ReturnType<typeof windowOn>>;

const count = (w: Win, call: Call, key: string | RegExp) =>
  w.calls.filter((c) => c.call === call && (typeof key === "string" ? c.key === key : key.test(c.key))).length;

/** The server as a test sees it, with no window in between. */
function server(store: FakeStore) {
  const { storage } = new FakeHost(store);
  return {
    value: async <T = Record<string, unknown>>(key: string) => (await storage.get({ key })).value as T,
    has: async (key: string) => (await storage.get({ key })).exists,
    put: (key: string, value: unknown) => storage.set({ key, value }),
    drop: (key: string) => storage.delete({ key }),
    keys: async (prefix: string) => {
      const out: string[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await storage.list({ prefix, cursor, limit: 500 });
        out.push(...page.items.map((i) => i.key));
        if (!page.next_cursor) return out;
        cursor = page.next_cursor;
      }
    },
  };
}

/** The sets of slices kept under a prefix such as `card/{id}/`. */
async function setsUnder(store: FakeStore, prefix: string) {
  return new Set((await server(store).keys(prefix)).map((key) => key.split("/")[2]));
}

/** The size of a root as the edition measures it: without the list of writes it carries. */
async function rootSize(store: FakeStore, key: string) {
  const { _ops, ...rest } = await server(store).value<Record<string, unknown>>(key);
  void _ops;
  return new TextEncoder().encode(JSON.stringify(rest)).length;
}

const fakeClock = () => vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 12, 10) });
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

afterEach(() => vi.useRealTimers());

function card(over: Partial<CharacterInput> = {}): CharacterInput {
  return {
    kind: "character", name: "Vane", tagline: "", description: "", personality: "", scenario: "",
    greeting: "", alternate_greetings: [], example_dialogues: "", system_prompt: "",
    post_history_instructions: "", creator_notes: "", tags: [], creator: "", character_version: "",
    nickname: "", character_note: "", character_note_depth: 4, character_note_role: "system",
    creator_notes_multilingual: {}, card_rules: 2, ...over,
  };
}

const entry = (keys: string[], content: string, over: Partial<LoreEntryInput> = {}): LoreEntryInput => ({
  ...newLoreEntry(keys, content),
  ...over,
});

const withoutId = <T extends { id?: string }>(items: T[]) => items.map(({ id, ...rest }) => (void id, rest));

function kept(text: string, read: Partial<CharacterInput> & { lore_entries?: LoreEntryInput[] } = {}, other: string | null = null): OriginalCard {
  return {
    text, format: "png", other_text: other,
    read: { ...card({ name: "Read" }), lore_entries: [], ...read } as OriginalCard["read"],
  };
}

const PNG = () => new File(["png"], "a.png", { type: "image/png" });

/** The print the edition takes of a text, worked out apart from it: SHA-256, in hexadecimal. */
async function sha256(text: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const refusal = { name: "DataError", status: 422 };

describe("all resources", () => {
  test("ids are 32 hex digits, and times are ISO, to the second, in UTC", async () => {
    const w = await windowOn(new FakeStore());
    const made = await w.data.characters.create(card());
    expect(made.id).toMatch(/^[0-9a-f]{32}$/);
    expect(made.created_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$/);
    expect(made.updated_at).toBe(made.created_at);
  });

  test("an unknown card is not found, as a character", async () => {
    const w = await windowOn(new FakeStore());
    const missing = { name: "DataError", kind: "not_found", resource: "character" };
    await expect(w.data.characters.get("nope")).rejects.toMatchObject(missing);
    await expect(w.data.characters.update("nope", { name: "x" })).rejects.toMatchObject(missing);
    await expect(w.data.characters.card("nope")).rejects.toMatchObject(missing);
    await expect(w.data.characters.uploadAvatar("nope", PNG())).rejects.toMatchObject(missing);
    // An id no card could have is not taken for a key: neither one of another root, nor one too long.
    await expect(w.data.characters.get("x/y")).rejects.toMatchObject(missing);
    await expect(w.data.characters.get("a".repeat(200))).rejects.toMatchObject(missing);
  });

  test("a text with a lone surrogate is refused", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const half = { ...refusal, message: HALF_CHARACTER };
    await expect(w.data.characters.create(card({ name: "a\ud800" }))).rejects.toMatchObject(half);
    expect(await server(store).keys("char/")).toEqual([]);
    const made = await w.data.characters.create(card());
    await expect(w.data.characters.update(made.id, { tags: ["ok", "\udc00"] })).rejects.toMatchObject(half);
    await expect(
      w.data.characters.update(made.id, { creator_notes_multilingual: { "\ud83d": "x" } }),
    ).rejects.toMatchObject(half);
    expect((await w.data.characters.get(made.id)).tags).toEqual([]);
  });

  test("a field sent as null or left out changes nothing", async () => {
    const w = await windowOn(new FakeStore());
    const made = await w.data.characters.create(card({ description: "d", tags: ["t"] }));
    await w.data.characters.update(made.id, { description: null, tagline: "new" } as never);
    const read = await w.data.characters.get(made.id);
    expect(read.description).toBe("d");
    expect(read.tags).toEqual(["t"]);
    expect(read.tagline).toBe("new");
  });

  test("an unknown card cannot be deleted", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const missing = { name: "DataError", kind: "not_found", resource: "character" };
    await expect(w.data.characters.remove("a".repeat(32))).rejects.toMatchObject(missing);
    await expect(w.data.characters.remove("x/y")).rejects.toMatchObject(missing);
    // A card marked for deletion is gone already: deleting it again by a new call finds nothing.
    const made = await w.data.characters.create(card());
    await server(store).put(`char/${made.id}`, { deleting: true, lore: null, avatar: null, card: null, notes: null });
    w.calls.length = 0;
    await expect(w.data.characters.remove(made.id)).rejects.toMatchObject(missing);
    expect(w.calls.filter((c) => c.call === "set" || c.call === "delete")).toEqual([]);
  });
});

describe("characters", () => {
  test("the list has favourites first, then the most recently changed", async () => {
    fakeClock();
    const w = await windowOn(new FakeStore());
    const a = await w.data.characters.create(card({ name: "A" }));
    pass(2_000);
    const b = await w.data.characters.create(card({ name: "B" }));
    pass(2_000);
    const c = await w.data.characters.create(card({ name: "C" }));
    pass(2_000);
    await w.data.characters.update(a.id, { is_favorite: true });
    expect((await w.data.characters.list()).map((x) => x.name)).toEqual(["A", "C", "B"]);
    pass(2_000);
    await w.data.characters.update(b.id, { description: "changed" });
    expect((await w.data.characters.list()).map((x) => x.name)).toEqual(["A", "B", "C"]);
    void c;
  });

  test("a favourite toggled alone does not count as a change", async () => {
    fakeClock();
    const w = await windowOn(new FakeStore());
    const made = await w.data.characters.create(card());
    pass(5_000);
    const toggled = await w.data.characters.update(made.id, { is_favorite: true });
    expect(toggled.is_favorite).toBe(true);
    expect(toggled.updated_at).toBe(made.updated_at);
  });

  test("any other change, a portrait included, counts as a change", async () => {
    fakeClock();
    const w = await windowOn(new FakeStore());
    const made = await w.data.characters.create(card());
    pass(5_000);
    const portrayed = await w.data.characters.uploadAvatar(made.id, PNG());
    expect(portrayed.updated_at > made.updated_at).toBe(true);
    pass(5_000);
    const edited = await w.data.characters.update(made.id, { tagline: "t" });
    expect(edited.updated_at > portrayed.updated_at).toBe(true);
  });

  test("the lorebook is saved whole: keys stripped as Python strips them, blanks dropped, entries without text, or without a keyword and not always on, dropped, new ids, order kept", async () => {
    const w = await windowOn(new FakeStore());
    const made = await w.data.characters.create({
      ...card(),
      lore_entries: [
        entry([" a ", "", "  ", "\x1cb\x1f"], " first "),
        entry([], "no keyword"),
        entry(["k"], "   "),
        entry([], "always", { constant: true }),
        entry(["c"], "last\u0085"),
      ],
    });
    const read = await w.data.characters.get(made.id);
    expect(read.lore_entries.map((e) => [e.keys, e.content])).toEqual([
      [["a", "b"], "first"],
      [[], "always"],
      [["c"], "last"],
    ]);
    const ids = read.lore_entries.map((e) => e.id);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(new Set(ids).size).toBe(3);

    await w.data.characters.update(made.id, { lore_entries: [...withoutId(read.lore_entries), entry(["d"], "more")] });
    const again = await w.data.characters.get(made.id);
    expect(again.lore_entries.map((e) => e.content)).toEqual(["first", "always", "last", "more"]);
    for (const e of again.lore_entries) expect(ids).not.toContain(e.id);
  });

  test("the lorebook comes only with a single card", async () => {
    const w = await windowOn(new FakeStore());
    const made = await w.data.characters.create({ ...card(), lore_entries: [entry(["k"], "x")] });
    expect(made).not.toHaveProperty("lore_entries");
    const updated = await w.data.characters.update(made.id, { tagline: "t" });
    expect(updated).not.toHaveProperty("lore_entries");
    for (const listed of await w.data.characters.list()) expect(listed).not.toHaveProperty("lore_entries");
    expect((await w.data.characters.get(made.id)).lore_entries).toHaveLength(1);
  });

  test("an avatar is an image address or null, and there is no way to remove one", async () => {
    const w = await windowOn(new FakeStore());
    const made = await w.data.characters.create(card());
    expect(made.avatar_url).toBeNull();
    const portrayed = await w.data.characters.uploadAvatar(made.id, PNG());
    // The whole image, read back from what was kept.
    expect(portrayed.avatar_url).toBe(`data:image/webp;base64,${"A".repeat(1000)}`);
    expect((await w.data.characters.get(made.id)).avatar_url).toBe(portrayed.avatar_url);
    // The list has the thumbnail only.
    expect((await w.data.characters.list())[0].avatar_url).toBe("data:image/webp;base64,AAAA");
    await w.data.characters.update(made.id, { avatar_url: null, name: "Still" } as never);
    expect((await w.data.characters.get(made.id)).avatar_url).toBe(portrayed.avatar_url);
  });

  test("a portrait must be PNG, JPEG or WebP of 15 MiB at most, and each upload gets a name of its own", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create(card());
    await expect(
      w.data.characters.uploadAvatar(made.id, new File(["x"], "a.gif", { type: "image/gif" })),
    ).rejects.toMatchObject({ name: "DataError", kind: "unsupported_image", status: 400 });
    await expect(
      w.data.characters.uploadAvatar(made.id, new File([new Uint8Array(15 * 1024 * 1024 + 1)], "a.png", { type: "image/png" })),
    ).rejects.toMatchObject({ name: "DataError", kind: "file_too_large", status: 413 });
    expect(await server(store).keys("media/")).toEqual([]);
    await w.data.characters.uploadAvatar(made.id, PNG());
    const first = await server(store).keys("media/");
    await w.data.characters.uploadAvatar(made.id, PNG());
    await w.kv.idle();
    const second = await server(store).keys("media/");
    expect(second).toHaveLength(1);
    expect(second[0]).not.toBe(first[0]);
  });

  test("a card opened shows its whole portrait at every size, and its small copy where the portrait is missing", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const { id } = await w.data.characters.create(card());
    const sizes = async () => {
      const { avatar_url, avatar_thumb_url, avatar_backdrop_url } = await w.data.characters.get(id);
      return [avatar_url, avatar_thumb_url, avatar_backdrop_url];
    };
    expect(await sizes()).toEqual([null, null, null]);
    await w.data.characters.uploadAvatar(id, PNG());
    const { avatar } = await server(store).value<{ avatar: { media: string; thumb: string } }>(`char/${id}`);
    const { type, data } = await server(store).value<{ type: string; data: string }>(`media/${avatar.media}`);
    expect(await sizes()).toEqual(Array(3).fill(`data:${type};base64,${data}`));
    await server(store).drop(`media/${avatar.media}`);
    expect(await sizes()).toEqual(Array(3).fill(avatar.thumb));
  });

  test("a replaced portrait leaves no image behind", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create(card());
    for (let i = 0; i < 3; i++) await w.data.characters.uploadAvatar(made.id, PNG());
    await w.kv.idle();
    const root = await server(store).value<{ avatar: { media: string } }>(w.keys.character(made.id));
    expect(await server(store).keys("media/")).toEqual([w.keys.media(root.avatar.media)]);
  });

  test("an image gets a name of its own at every attempt, and the names of the attempts that did not land are gone", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create(card());
    const sent: string[] = [];
    w.hook = async (call, key) => {
      if (call !== "set" || !key.startsWith("media/")) return;
      sent.push(key);
      if (sent.length !== 1) return;
      // While the first attempt's image goes out, another window changes the card: that attempt
      // loses its race, and the next one is made on a fresh read.
      const root = await server(store).value<Record<string, unknown>>(w.keys.character(made.id));
      await server(store).put(w.keys.character(made.id), { ...root, tagline: "elsewhere" });
    };
    const portrayed = await w.data.characters.uploadAvatar(made.id, PNG());
    await w.kv.idle();
    expect(portrayed.tagline).toBe("elsewhere");
    expect(sent).toHaveLength(2);
    expect(sent[1]).not.toBe(sent[0]);
    const root = await server(store).value<{ avatar: { media: string } }>(w.keys.character(made.id));
    expect(w.keys.media(root.avatar.media)).toBe(sent[1]);
    expect(await server(store).keys("media/")).toEqual([sent[1]]);
  });

  test("a portrait sent to a card that is gone writes nothing", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const missing = { name: "DataError", kind: "not_found", resource: "character" };
    await expect(w.data.characters.uploadAvatar("a".repeat(32), PNG())).rejects.toMatchObject(missing);
    await server(store).put(w.keys.character("b".repeat(32)), { deleting: true, lore: null, avatar: null, card: null, notes: null });
    await expect(w.data.characters.uploadAvatar("b".repeat(32), PNG())).rejects.toMatchObject(missing);
    expect(await server(store).keys("media/")).toEqual([]);
    expect(await server(store).value(w.keys.character("b".repeat(32)))).toEqual({
      deleting: true, lore: null, avatar: null, card: null, notes: null,
    });
  });

  test("a card marked for deletion is neither listed nor read", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await w.data.characters.create(card({ name: "Alive" }));
    await server(store).put(w.keys.character("b".repeat(32)), { deleting: true, lore: null, avatar: null, card: null, notes: null });
    expect((await w.data.characters.list()).map((c) => c.name)).toEqual(["Alive"]);
    const missing = { name: "DataError", kind: "not_found", resource: "character" };
    await expect(w.data.characters.get("b".repeat(32))).rejects.toMatchObject(missing);
    await expect(w.data.characters.update("b".repeat(32), { name: "x" })).rejects.toMatchObject(missing);
    await expect(w.data.characters.card("b".repeat(32))).rejects.toMatchObject(missing);
  });

  test("a save from a card saved in another window since is refused, and writes nothing", async () => {
    fakeClock();
    const store = new FakeStore();
    const a = await windowOn(store);
    const made = await a.data.characters.create({ ...card({ tagline: "As read" }), lore_entries: [entry(["gate"], "Shut.")] });
    const read = await a.data.characters.get(made.id);
    pass(2_000);
    const b = await windowOn(store);
    const elsewhere = await b.data.characters.update(made.id, { description: "Theirs" });

    const stale = a.data.characters.update(made.id, { tagline: "Stale", lore_entries: [], unchanged_since: read.updated_at });

    await expect(stale).rejects.toMatchObject({ name: "DataError", kind: "card_changed", status: 409 });
    const now = await b.data.characters.get(made.id);
    expect([now.tagline, now.description, now.updated_at]).toEqual(["As read", "Theirs", elsewhere.updated_at]);
    expect(now.lore_entries.map((e) => e.content)).toEqual(["Shut."]);
    // From the card as it is now, or naming no date, as a script would, the save is written.
    pass(2_000);
    const mine = await a.data.characters.update(made.id, { tagline: "Mine", unchanged_since: elsewhere.updated_at });
    expect(mine.tagline).toBe("Mine");
    pass(2_000);
    expect((await a.data.characters.update(made.id, { tagline: "Over", unchanged_since: null } as never)).tagline).toBe("Over");
    expect((await a.data.characters.update(made.id, { tagline: "Plain" })).tagline).toBe("Plain");
  });

  test("a list of cards never carries a whole image", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    for (let i = 0; i < 3; i++) {
      const made = await a.data.characters.create(card({ name: `C${i}`, description: "d".repeat(20_000) }));
      await a.data.characters.uploadAvatar(made.id, new File([new Uint8Array(200_000)], "big.png", { type: "image/png" }));
    }
    const b = await windowOn(store);
    const listed = await b.data.characters.list();
    expect(listed).toHaveLength(3);
    const read = b.calls.filter((c) => c.call === "get").map((c) => c.key);
    expect(read.some((key) => key.startsWith("media/"))).toBe(false);
    for (const key of read) expect(await rootSize(store, key)).toBeLessThan(40_000);
  });
});

describe("the lorebook in slices", () => {
  test("a lorebook of 600 KB is kept in slices and read back whole, in order", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const entries = Array.from({ length: 30 }, (_, i) => entry([`k${i}`], `${i} ${"x".repeat(20_000)}`));
    const made = await w.data.characters.create({ ...card(), lore_entries: entries });
    expect((await server(store).keys(`lore/${made.id}/`)).length).toBeGreaterThan(2);
    const read = await w.data.characters.get(made.id);
    expect(withoutId(read.lore_entries)).toEqual(entries);
    expect(read.incomplete).toBeFalsy();
  });

  test("an entry of 199,990 bytes gets a slice of its own", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    // What one entry weighs once kept, with one character of text.
    const probe = await w.data.characters.create({ ...card(), lore_entries: [entry(["k"], "y")] });
    const [slice] = await server(store).keys(`lore/${probe.id}/`);
    const one = new TextEncoder().encode(JSON.stringify((await server(store).value<{ entries: unknown[] }>(slice)).entries[0])).length;

    const big = entry(["k"], "y".repeat(199_990 - one + 1));
    const made = await w.data.characters.create({ ...card(), lore_entries: [entry(["a"], "a"), big, entry(["b"], "b")] });
    const slices = await server(store).keys(`lore/${made.id}/`);
    expect(slices).toHaveLength(3);
    const middle = (await server(store).value<{ entries: LoreEntryInput[] }>(slices[1])).entries;
    expect(middle).toHaveLength(1);
    expect(new TextEncoder().encode(JSON.stringify(middle[0])).length).toBe(199_990);
    expect(withoutId((await w.data.characters.get(made.id)).lore_entries)).toEqual([entry(["a"], "a"), big, entry(["b"], "b")]);
  });

  test("a lorebook of 300 KB of Japanese text is kept", async () => {
    const w = await windowOn(new FakeStore());
    const entries = Array.from({ length: 100 }, (_, i) => entry([`鍵${i}`], "日本語の文章".repeat(170)));
    const made = await w.data.characters.create({ ...card(), lore_entries: entries });
    expect(withoutId((await w.data.characters.get(made.id)).lore_entries)).toEqual(entries);
  });

  test("a card saved again with the same lorebook writes no slice, and reads back whole", async () => {
    const w = await windowOn(new FakeStore());
    const entries = Array.from({ length: 20 }, (_, i) => entry([`k${i}`], "x".repeat(20_000)));
    const made = await w.data.characters.create({ ...card(), lore_entries: entries });
    const before = count(w, "set", /^lore\//);
    await w.data.characters.update(made.id, { lore_entries: entries, tagline: "t" });
    expect(count(w, "set", /^lore\//)).toBe(before);
    expect(withoutId((await w.data.characters.get(made.id)).lore_entries)).toEqual(entries);
  });

  test("two windows saving a lorebook at once leave one whole lorebook, never a mix, and no slice of the other", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    const made = await a.data.characters.create({ ...card(), lore_entries: [entry(["o"], "old")] });
    const ofA = Array.from({ length: 12 }, (_, i) => entry([`a${i}`], "a".repeat(30_000)));
    const ofB = Array.from({ length: 12 }, (_, i) => entry([`b${i}`], "b".repeat(30_000)));
    let once = false;
    a.hook = async (call, key) => {
      if (call !== "set" || key !== a.keys.character(made.id) || once) return;
      once = true;
      await b.data.characters.update(made.id, { lore_entries: ofB });
    };
    await a.data.characters.update(made.id, { lore_entries: ofA });
    await a.kv.idle();
    await b.kv.idle();
    expect(withoutId((await a.data.characters.get(made.id)).lore_entries)).toEqual(ofA);
    expect((await setsUnder(store, `lore/${made.id}/`)).size).toBe(1);
  });

  test("a card whose slice is gone still opens, with the other entries, and says so", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const entries = Array.from({ length: 30 }, (_, i) => entry([`k${i}`], `${i} ${"x".repeat(20_000)}`));
    const made = await w.data.characters.create({ ...card(), lore_entries: entries });
    const slices = await server(store).keys(`lore/${made.id}/`);
    const lost = (await server(store).value<{ entries: LoreEntryInput[] }>(slices[1])).entries.length;
    await server(store).drop(slices[1]);
    const read = await w.data.characters.get(made.id);
    expect(read.incomplete).toBe(true);
    expect(read.lore_entries).toHaveLength(30 - lost);
    expect(read.lore_entries[0].content).toBe(entries[0].content);
    expect(read.lore_entries.at(-1)!.content).toBe(entries[29].content);
  });

  test("a card whose slice was overwritten still opens, with the other entries, and says so", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const entries = Array.from({ length: 30 }, (_, i) => entry([`k${i}`], `${i} ${"x".repeat(20_000)}`));
    const made = await w.data.characters.create({ ...card(), lore_entries: entries });
    const slices = await server(store).keys(`lore/${made.id}/`);
    const lost = (await server(store).value<{ entries: LoreEntryInput[] }>(slices[1])).entries.length;
    // A list that holds anything but entries is no slice either: none of it is read as an entry.
    const damages = [{ entries: "broken" }, {}, "broken", { entries: [1] }, { entries: [1, "x"] }, { entries: [null] }, { entries: [[]] }];
    for (const damage of damages) {
      await server(store).put(slices[1], damage);
      const read = await w.data.characters.get(made.id);
      expect(read.incomplete).toBe(true);
      expect(read.lore_entries).toHaveLength(30 - lost);
    }
  });

  test("a card whose slice holds entries its lorebook does not name still opens, and says so", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const entries = Array.from({ length: 30 }, (_, i) => entry([`k${i}`], `${i} ${"x".repeat(20_000)}`));
    const made = await w.data.characters.create({ ...card(), lore_entries: entries });
    const slices = await server(store).keys(`lore/${made.id}/`);
    const first = await server(store).value<{ entries: (LoreEntryInput & { id: string })[] }>(slices[0]);
    const second = await server(store).value<{ entries: (LoreEntryInput & { id: string })[] }>(slices[1]);
    const others = 30 - second.entries.length;
    // Each of these is a slice as the edition writes them, and none is the one the card was given:
    // another slice in its place, an entry of its own changed, one taken out, two that changed places.
    const [one, two, ...rest] = second.entries;
    const damages = [
      first,
      { entries: [{ ...one, content: "another text" }, two, ...rest] },
      { entries: [two, ...rest] },
      { entries: [two, one, ...rest] },
      { entries: [{}] },
    ];
    for (const damage of damages) {
      await server(store).put(slices[1], damage);
      const read = await w.data.characters.get(made.id);
      expect(read.incomplete).toBe(true);
      expect(read.name).toBe("Vane");
      expect(read.lore_entries).toHaveLength(others + damage.entries.length);
    }
    // The slice back as it was written, its keys in another order: the lorebook is whole again.
    await server(store).put(slices[1], { entries: second.entries.map((e) => Object.fromEntries(Object.entries(e).reverse())) });
    const read = await w.data.characters.get(made.id);
    expect(read.incomplete).toBeFalsy();
    expect(withoutId(read.lore_entries)).toEqual(entries);
  });

  test("a card read while another window replaces its lorebook comes back whole, with its card", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    const old = Array.from({ length: 12 }, (_, i) => entry([`o${i}`], "o".repeat(30_000)));
    const fresh = Array.from({ length: 12 }, (_, i) => entry([`n${i}`], "n".repeat(30_000)));
    const made = await a.data.characters.create({ ...card(), lore_entries: old, card: kept("o".repeat(600_000)) });
    let once = false;
    a.hook = async (call, key) => {
      if (call !== "get" || !key.startsWith("lore/") || once) return;
      once = true;
      // The lorebook and the kept card both replaced, and the old slices gone, between the read
      // of the root and the read of its slices.
      await b.data.characters.update(made.id, { lore_entries: fresh, card: kept("n".repeat(600_000)) });
      await b.kv.idle();
    };
    const read = await a.data.characters.get(made.id);
    expect(once).toBe(true);
    expect(withoutId(read.lore_entries)).toEqual(fresh);
    expect(read.has_card).toBe(true);
    expect(read.incomplete).toBeFalsy();
  });

  test("a card over 250 KB without its lorebook, its kept card, its notes by language and its greetings is refused, and nothing is left behind", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const lore = Array.from({ length: 5 }, (_, i) => entry([`k${i}`], "x".repeat(100_000)));
    // Notes by language too large for the root: they go to slices, and count no more than the rest.
    const extras = {
      lore_entries: lore, card: kept("t".repeat(600_000)), creator_notes_multilingual: { fr: "n".repeat(300_000) },
    };
    await expect(
      w.data.characters.create({ ...card({ description: "d".repeat(251_000) }), ...extras }),
    ).rejects.toMatchObject({ name: "DataError", kind: "value_too_large", resource: "card" });
    const made = await w.data.characters.create(card());
    await expect(
      w.data.characters.update(made.id, { description: "d".repeat(251_000), ...extras }),
    ).rejects.toMatchObject({ kind: "value_too_large", resource: "card" });
    await w.kv.idle();
    for (const prefix of ["lore/", "card/", "notes/", "media/"]) expect(await server(store).keys(prefix)).toEqual([]);
    expect(await server(store).keys("char/")).toEqual([w.keys.character(made.id)]);
  });

  test("a card whose greetings make 1 MB is saved, read back whole, and opens a conversation on every one", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const greetings = Array.from({ length: 10 }, (_, i) => `${i}`.padEnd(100_000, "g"));
    const made = await w.data.characters.create(card({ greeting: greetings[0], alternate_greetings: greetings.slice(1) }));
    expect([made.greeting, ...made.alternate_greetings]).toEqual(greetings);
    expect((await server(store).keys("greet/")).length).toBeGreaterThan(3);
    // A list reads no slice of them; the card does.
    const b = await windowOn(store);
    await b.data.characters.list();
    expect(b.calls.filter((c) => c.key.startsWith("greet/"))).toEqual([]);
    const read = await b.data.characters.get(made.id);
    expect([read.greeting, ...read.alternate_greetings]).toEqual(greetings);
    expect(read.incomplete).toBeFalsy();
    // A change of another field keeps them where they are, and a change of one of them the others.
    await b.data.characters.update(made.id, { name: "Other" });
    await b.data.characters.update(made.id, { greeting: "Short." });
    const again = await b.data.characters.get(made.id);
    expect([again.greeting, ...again.alternate_greetings]).toEqual(["Short.", ...greetings.slice(1)]);
    const convo = await b.data.conversations.create({ character_id: made.id, persona_id: null, model_id: null });
    const story = await import("./story");
    const whole = await story.readWhole(convo.id);
    expect(whole!.messages[0].variants).toEqual(["Short.", ...greetings.slice(1)]);
    // Back under the limit, they come back into the card, and their slices go.
    await b.data.characters.update(made.id, { alternate_greetings: ["Hi."] });
    await b.kv.idle();
    expect(await server(store).keys("greet/")).toEqual([]);
    expect((await b.data.characters.get(made.id)).alternate_greetings).toEqual(["Hi."]);
  });

  test("a card deleted with its greetings in slices leaves none of them", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const greetings = Array.from({ length: 10 }, (_, i) => `${i}`.padEnd(100_000, "g"));
    const made = await w.data.characters.create(card({ greeting: greetings[0], alternate_greetings: greetings.slice(1) }));
    expect((await server(store).keys("greet/")).length).toBeGreaterThan(0);
    await w.data.characters.remove(made.id);
    await w.kv.idle();
    expect(await server(store).keys("greet/")).toEqual([]);
  });

  test("a conversation opened while another window saves the card's greetings opens on the new ones", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const greetings = Array.from({ length: 10 }, (_, i) => `${i}`.padEnd(100_000, "g"));
    const made = await a.data.characters.create(card({ greeting: greetings[0], alternate_greetings: greetings.slice(1) }));
    const b = await windowOn(store);
    const c = await windowOn(store);
    const others = greetings.map((text) => text.replace(/g/g, "h"));
    let saved = false;
    c.hook = async (call, key) => {
      if (saved || call !== "get" || !key.startsWith(`greet/${made.id}/`)) return;
      saved = true;
      // The slices this read is for are replaced, and deleted, before it lands.
      await b.data.characters.update(made.id, { greeting: others[0], alternate_greetings: others.slice(1) });
      await b.kv.idle();
    };
    const convo = await c.data.conversations.create({ character_id: made.id, persona_id: null, model_id: null });
    expect(saved).toBe(true);
    const story = await import("./story");
    const whole = await story.readWhole(convo.id);
    expect(whole!.messages[0].variants).toEqual(others);
  });

  test("a conversation is not opened on a card whose greetings cannot be read, and nothing is written", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const greetings = Array.from({ length: 10 }, (_, i) => `${i}`.padEnd(100_000, "g"));
    const made = await w.data.characters.create(card({ greeting: greetings[0], alternate_greetings: greetings.slice(1) }));
    await server(store).drop((await server(store).keys("greet/"))[0]);
    const b = await windowOn(store);
    await expect(b.data.conversations.create({ character_id: made.id, persona_id: null, model_id: null }))
      .rejects.toMatchObject({ kind: "schema" });
    await b.kv.idle();
    for (const prefix of ["c/", "f/", "t/"]) expect(await server(store).keys(prefix)).toEqual([]);
  });

  test("a greeting no message could hold alone is refused, and nothing is written", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await expect(w.data.characters.create(card({ alternate_greetings: ["h".repeat(200_001)] })))
      .rejects.toMatchObject({ kind: "value_too_large", resource: "card" });
    expect(await server(store).keys("char/")).toEqual([]);
  });

  test("an entry too large found after two slices leaves no slice", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const entries = [
      ...Array.from({ length: 4 }, (_, i) => entry([`k${i}`], "x".repeat(90_000))),
      entry(["big"], "y".repeat(200_001)),
    ];
    await expect(w.data.characters.create({ ...card(), lore_entries: entries })).rejects.toMatchObject({
      name: "DataError", kind: "value_too_large", resource: "lore_entry",
    });
    expect(count(w, "set", /^lore\//)).toBe(0);
    expect(await server(store).keys("lore/")).toEqual([]);
    expect(await server(store).keys("char/")).toEqual([]);
  });

  test("an entry too large is named by its keywords, or by its place in the list when it has none", async () => {
    const w = await windowOn(new FakeStore());
    const big = "y".repeat(200_001);
    const keyed = [entry(["a"], "small"), entry(["", " dragon ", "wyrm"], big), entry(["c"], "small")];
    await expect(w.data.characters.create({ ...card(), lore_entries: keyed })).rejects.toMatchObject({
      resource: "lore_entry", params: { keywords: "dragon, wyrm", place: 2 },
    });
    // Its place among the entries sent: one with no text before it, which is not kept, still counts.
    const unkeyed = [entry(["a"], ""), entry(["b"], "small"), entry([], big, { constant: true })];
    const refusal = await w.data.characters.create({ ...card(), lore_entries: unkeyed }).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ resource: "lore_entry", params: { place: 3 } });
    expect((refusal as DataError).params).not.toHaveProperty("keywords");
    // A long list is quoted in part: its first 80 characters, and an ellipsis.
    const many = Array.from({ length: 30 }, (_, i) => `dragon${i}`);
    const cut = await w.data.characters.create({ ...card(), lore_entries: [entry(many, big)] }).catch((error: unknown) => error);
    expect((cut as DataError).params?.keywords).toBe(`${many.join(", ").slice(0, 80)}…`);
  });

  test("a card changed in two windows, on two different fields, keeps both changes", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    const made = await a.data.characters.create(card());
    let once = false;
    a.hook = async (call, key) => {
      if (call !== "set" || key !== a.keys.character(made.id) || once) return;
      once = true;
      await b.data.characters.update(made.id, { tagline: "from b" });
    };
    await a.data.characters.update(made.id, { description: "from a" });
    const read = await a.data.characters.get(made.id);
    expect(read.tagline).toBe("from b");
    expect(read.description).toBe("from a");
  });

  test("a lorebook save whose answer was lost leaves one lorebook and no slice of another", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create({ ...card(), lore_entries: [entry(["o"], "old")] });
    const entries = Array.from({ length: 8 }, (_, i) => entry([`k${i}`], "x".repeat(40_000)));
    let once = false;
    w.hook = (call, key) => {
      if (call !== "set" || key !== w.keys.character(made.id) || once) return;
      once = true;
      w.host.failNext("set", "transport", { applied: true });
    };
    await w.data.characters.update(made.id, { lore_entries: entries });
    await w.kv.idle();
    expect(withoutId((await w.data.characters.get(made.id)).lore_entries)).toEqual(entries);
    const root = await server(store).value<{ lore: { set: string } }>(w.keys.character(made.id));
    expect([...(await setsUnder(store, `lore/${made.id}/`))]).toEqual([root.lore.set]);
  });
});

describe("the card kept whole", () => {
  test("a card keeps the file it was read from apart from its fields", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const original = kept("c".repeat(300_000), { description: "read" }, "other");
    const made = await w.data.characters.create({ ...card(), card: original });
    expect(made.has_card).toBe(true);
    const back = await w.data.characters.card(made.id);
    expect(back!.text).toBe(original.text);
    expect(back!.format).toBe("png");
    expect(back!.other_text).toBe("other");
    expect(back!.read.description).toBe("read");
    expect(back!.read_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$/);
    const read = await w.data.characters.get(made.id);
    expect(read.has_card).toBe(true);
    expect(read).not.toHaveProperty("text");
    expect(read).not.toHaveProperty("read");
    expect(await rootSize(store, w.keys.character(made.id))).toBeLessThan(40_000);
  });

  test("the reading kept with the card is what the server stores", async () => {
    const w = await windowOn(new FakeStore());
    const original = kept("{}", {
      lore_entries: [
        entry(["a"], "", { origin: 0 }),
        entry([], "no keyword", { origin: 1 }),
        entry(["b"], "\x1c", { origin: 2 }),
        entry([" k "], "kept", { origin: 3 }),
      ],
    });
    // The reading's own card, which the server's schema allows and then drops.
    const made = await w.data.characters.create({ ...card(), card: { ...original, read: { ...original.read, card: null } as never } });
    const back = await w.data.characters.card(made.id);
    expect(back!.read.lore_entries).toEqual([{ ...entry(["k"], "kept"), origin: 3 }]);
    expect(back!.read).not.toHaveProperty("card");
  });

  test("a card made here has no card file", async () => {
    const w = await windowOn(new FakeStore());
    const made = await w.data.characters.create(card());
    expect(made.has_card).toBe(false);
    expect(await w.data.characters.card(made.id)).toBeNull();
    expect((await w.data.characters.get(made.id)).has_card).toBe(false);
    await expect(w.data.characters.card("unknown")).rejects.toMatchObject({ kind: "not_found", resource: "character" });
  });

  test("saving the lorebook keeps each entry's origin and settings", async () => {
    const w = await windowOn(new FakeStore());
    const unusual = (i: number): LoreEntryInput => ({
      keys: [`k${i}`], content: `entry ${i}`, enabled: false, origin: 10 + i, comment: `note ${i}`, constant: true,
      selective: true, secondary_keys: [`s${i}`], selective_logic: 3, insertion_order: -5 + i, position: 7,
      depth: 9 + i, role: "assistant", whole_words: false, exclude_recursion: true, prevent_recursion: true,
    });
    const entries = [unusual(0), unusual(1), unusual(2)];
    const made = await w.data.characters.create(card());
    await w.data.characters.update(made.id, { lore_entries: entries });
    expect(withoutId((await w.data.characters.get(made.id)).lore_entries)).toEqual(entries);
  });

  test("an always-on entry needs no keyword but every entry needs text", async () => {
    const w = await windowOn(new FakeStore());
    const made = await w.data.characters.create({
      ...card(),
      lore_entries: [
        entry([], "x", { constant: true }),
        entry([], "x"),
        entry(["k"], " ", { constant: true }),
      ],
    });
    expect(withoutId((await w.data.characters.get(made.id)).lore_entries)).toEqual([entry([], "x", { constant: true })]);
  });

  test("an entry whose text is only what Python strips is not kept", async () => {
    const w = await windowOn(new FakeStore());
    const made = await w.data.characters.create({
      ...card(),
      lore_entries: [
        entry(["a"], "\x1c"),
        entry(["b"], "\x1f"),
        entry(["c"], "\u0085"),
        entry(["\x1c\u0085"], "no key left"),
        entry(["\x1f", "k"], "kept"),
      ],
    });
    expect(withoutId((await w.data.characters.get(made.id)).lore_entries)).toEqual([entry(["k"], "kept")]);
  });

  test("an entry whose text is only U+FEFF is kept, as Python keeps it", async () => {
    const w = await windowOn(new FakeStore());
    const odd = entry(["\ufeff"], "\ufeff");
    const made = await w.data.characters.create({ ...card(), lore_entries: [odd], card: kept("{}", { lore_entries: [odd] }) });
    expect(withoutId((await w.data.characters.get(made.id)).lore_entries)).toEqual([odd]);
    expect((await w.data.characters.card(made.id))!.read.lore_entries).toEqual([odd]);
  });

  test("two entries cannot claim the same entry of the card", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const twice = [entry(["a"], "a", { origin: 3 }), entry(["b"], "", { origin: 3 })];
    const message = "two entries cannot come from the same entry of the card";
    await expect(w.data.characters.create({ ...card(), lore_entries: twice })).rejects.toMatchObject({ ...refusal, message });
    await expect(w.data.characters.create({ ...card(), card: kept("{}", { lore_entries: twice }) })).rejects.toMatchObject({
      ...refusal, message,
    });
    expect(await server(store).keys("char/")).toEqual([]);
    const made = await w.data.characters.create(card());
    await expect(w.data.characters.update(made.id, { lore_entries: twice })).rejects.toMatchObject(refusal);
    expect((await w.data.characters.get(made.id)).lore_entries).toEqual([]);
    const unclaimed = [entry(["a"], "a", { origin: null }), entry(["b"], "b", { origin: null })];
    await w.data.characters.update(made.id, { lore_entries: unclaimed, card: kept("{}", { lore_entries: unclaimed }) });
    expect((await w.data.characters.get(made.id)).lore_entries).toHaveLength(2);
  });

  test("a value out of bounds is refused as the server refuses it", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create(card());
    const before = await server(store).value(w.keys.character(made.id));
    const wrong: object[] = [
      { card_rules: 3 },
      { character_note_depth: -1 },
      { character_note_depth: 1.5 },
      { character_note_role: "narrator" },
      { kind: "story" },
      { name: "" },
      { name: "n".repeat(201) },
      { lore_entries: [entry(["k"], "x", { selective_logic: 4 as never })] },
      { lore_entries: [entry(["k"], "x", { position: 8 })] },
      { lore_entries: [entry(["k"], "x", { origin: -1 })] },
      { lore_entries: [entry(["k"], "x", { depth: Infinity })] },
      { lore_entries: [entry(["k"], "x", { role: "narrator" as never })] },
    ];
    for (const changes of wrong) {
      await expect(w.data.characters.create({ ...card(), ...changes })).rejects.toMatchObject(refusal);
      await expect(w.data.characters.update(made.id, changes)).rejects.toMatchObject(refusal);
    }
    expect(await server(store).keys("char/")).toEqual([w.keys.character(made.id)]);
    expect(await server(store).value(w.keys.character(made.id))).toEqual(before);
    expect(await server(store).keys("lore/")).toEqual([]);
  });

  test("a kept card that is not a card is refused", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await expect(w.data.characters.create({ ...card(), card: kept("x") })).rejects.toMatchObject(refusal);
    await expect(w.data.characters.create({ ...card(), card: { ...kept("{}"), format: "webp" as never } })).rejects.toMatchObject(refusal);
    await expect(w.data.characters.create({ ...card(), card: { ...kept("{}"), read: { name: "" } as never } })).rejects.toMatchObject(refusal);
    expect(await server(store).keys("char/")).toEqual([]);
    expect(await server(store).keys("card/")).toEqual([]);
  });

  test("a card sent to a character that is gone writes nothing", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const missing = { name: "DataError", kind: "not_found", resource: "character" };
    await expect(w.data.characters.update("a".repeat(32), { card: kept("t".repeat(300_000)) })).rejects.toMatchObject(missing);
    await server(store).put(w.keys.character("b".repeat(32)), { deleting: true, lore: null, avatar: null, card: null, notes: null });
    await expect(w.data.characters.update("b".repeat(32), { card: kept("t".repeat(300_000)) })).rejects.toMatchObject(missing);
    expect(await server(store).keys("card/")).toEqual([]);
  });

  test("the reading kept with the card has every key the server keeps, at the server's defaults", async () => {
    const w = await windowOn(new FakeStore());
    const original = { text: "{}", format: "json", other_text: null, read: { name: "Only", lore_entries: [{ keys: ["k"], content: "x" }] } };
    const made = await w.data.characters.create({ ...card(), card: original as never });
    // Written out from CharacterIn and LoreEntryIn in backend/app/models/schemas.py.
    expect((await w.data.characters.card(made.id))!.read).toStrictEqual({
      kind: "character", name: "Only", tagline: "", description: "", personality: "", scenario: "",
      greeting: "", alternate_greetings: [], example_dialogues: "", system_prompt: "",
      post_history_instructions: "", creator_notes: "", tags: [], creator: "", character_version: "",
      lore_entries: [{
        keys: ["k"], content: "x", enabled: true, origin: null, comment: "", constant: false, selective: false,
        secondary_keys: [], selective_logic: 0, insertion_order: 100, position: 1, depth: 4, role: "system",
        whole_words: true, exclude_recursion: false, prevent_recursion: false,
      }],
      card_rules: 1, nickname: "", character_note: "", character_note_depth: 4, character_note_role: "system",
      creator_notes_multilingual: {},
    });
  });

  test("a card from a page that predates the rules keeps the old ones", async () => {
    const w = await windowOn(new FakeStore());
    const { card_rules, ...old } = card();
    void card_rules;
    expect((await w.data.characters.create(old as never)).card_rules).toBe(1);
    expect((await w.data.characters.create(card({ card_rules: 2 }))).card_rules).toBe(2);
  });

  test("a card stored before the rules reads on the old ones", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const id = "c".repeat(32);
    // The entries as they were kept then, with the print a lorebook is given: of its entries as
    // JSON, each one's keys sorted, as they are written here.
    const old = ["a", "b", "c"].map((k) => ({ content: k, enabled: true, keys: [k] }));
    await server(store).put(w.keys.character(id), {
      id, kind: "character", name: "Old", tagline: "", description: "", personality: "", scenario: "",
      greeting: "", alternate_greetings: [], example_dialogues: "", system_prompt: "",
      post_history_instructions: "", creator_notes: "", tags: [], creator: "", character_version: "",
      is_favorite: false, created_at: "2026-01-01T00:00:00+00:00", updated_at: "2026-01-01T00:00:00+00:00",
      lore: { set: "000000000000", count: 1, hash: await sha256(JSON.stringify(old)) }, avatar: null,
    });
    await server(store).put(w.keys.lore(id, "000000000000", 0), { entries: old });
    const read = await w.data.characters.get(id);
    expect(read).toMatchObject({
      card_rules: 1, nickname: "", character_note: "", character_note_depth: 4, character_note_role: "system",
      creator_notes_multilingual: {}, has_card: false,
    });
    expect(read.incomplete).toBeFalsy();
    expect(read.lore_entries.map((e) => e.insertion_order)).toEqual([0, 1, 2]);
    expect(withoutId(read.lore_entries)).toEqual(
      ["a", "b", "c"].map((k, i) => ({ ...NEW_LORE_ENTRY, keys: [k], content: k, insertion_order: i })),
    );
  });

  test("a save that sends back what it read changes nothing", async () => {
    fakeClock();
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create({
      ...card({ description: "d", creator_notes_multilingual: { fr: "n".repeat(260_000) } }),
      lore_entries: [entry(["k"], "x", { origin: 1, comment: "c" }), entry([], "y", { constant: true })],
      card: kept("t".repeat(300_000), { description: "r" }, "o"),
    });
    await w.data.characters.uploadAvatar(made.id, PNG());
    const read = await w.data.characters.get(made.id);
    const cardBefore = await w.data.characters.card(made.id);
    const leaves = count(w, "set", /^(lore|card|notes)\//);
    pass(5_000);
    const saved = await w.data.characters.update(made.id, read);
    expect(count(w, "set", /^(lore|card|notes)\//)).toBe(leaves);
    for (const key of ["card", "notes", "lore", "avatar", "_ops"]) expect(saved).not.toHaveProperty(key);
    const again = await w.data.characters.get(made.id);
    const { updated_at: was, lore_entries: entriesWere, ...restWas } = read;
    const { updated_at: is, lore_entries: entriesAre, ...restIs } = again;
    expect(is > was).toBe(true);
    expect(restIs).toEqual(restWas);
    expect(withoutId(entriesAre)).toEqual(withoutId(entriesWere));
    expect(await w.data.characters.card(made.id)).toEqual(cardBefore);
  });

  test("a save without a card keeps the card", async () => {
    const w = await windowOn(new FakeStore());
    const made = await w.data.characters.create({ ...card(), card: kept("{}") });
    await w.data.characters.update(made.id, { tagline: "t" });
    expect((await w.data.characters.card(made.id))!.text).toBe("{}");
  });

  test("a save with card null keeps the card", async () => {
    const w = await windowOn(new FakeStore());
    const made = await w.data.characters.create({ ...card(), card: kept("{}") });
    await w.data.characters.update(made.id, { tagline: "t", card: null } as never);
    expect((await w.data.characters.get(made.id)).has_card).toBe(true);
    expect((await w.data.characters.card(made.id))!.text).toBe("{}");
  });
});

describe("a file imported again", () => {
  const text = '{"spec": "chara_card_v2", "data": {"name": "Serana 🌊"}}';
  const sliced = (w: Win) => w.calls.filter((c) => c.call === "get" && c.key.startsWith("card/")).map((c) => c.key.split("/")[1]);

  test("the cards read from the same file are found by its text", async () => {
    const w = await windowOn(new FakeStore());
    const first = await w.data.characters.create({ ...card({ name: "Serana" }), card: kept(text) });
    const second = await w.data.characters.create({ ...card({ name: "Serana, again" }), card: { ...kept(text), format: "json" } });
    // Of the same length, one character apart; made here, with no card file at all.
    await w.data.characters.create({ ...card({ name: "Lydia" }), card: kept(text.replace("Serana", "Seranb")) });
    await w.data.characters.create(card({ name: "Valerica" }));
    const same = await w.data.characters.sameCard(text);
    const told = [first, second].map(({ id, name, created_at }) => ({ id, name, created_at }));
    expect(same).toHaveLength(2);
    expect(same).toEqual(expect.arrayContaining(told));
    expect(await w.data.characters.sameCard(`${text} `)).toEqual([]);
    expect(await w.data.characters.sameCard('{"spec": "chara_card_v2"}')).toEqual([]);
  });

  test("the oldest comes first, whichever was changed last", async () => {
    fakeClock();
    const w = await windowOn(new FakeStore());
    const made: string[] = [];
    for (const name of ["One", "Two", "Three", "Four"]) {
      made.push((await w.data.characters.create({ ...card({ name }), card: kept(text) })).id);
      pass(2_000);
    }
    await w.data.characters.update(made[0], { name: "One, renamed" });
    expect((await w.data.characters.sameCard(text)).map((c) => c.id)).toEqual(made);
  });

  test("the text asked about is bounded as a card file is", async () => {
    const w = await windowOn(new FakeStore());
    for (const asked of [undefined, "", "{"]) {
      await expect(w.data.characters.sameCard(asked as string), String(asked)).rejects.toMatchObject(refusal);
    }
    expect(await w.data.characters.sameCard("{}")).toEqual([]);
  });

  test("only the card that can be the same is read, whatever was written of the others since", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const ids: string[] = [];
    for (let n = 0; n < 12; n++) {
      ids.push((await w.data.characters.create({ ...card({ name: `Card ${n}`, description: "A long winter by the sea." }), card: kept(`{"n": ${n}}`) })).id);
    }
    const bare = (await w.data.characters.create(card({ name: "Made here" }))).id;
    // Each kind of write of a card says again what tells its file apart: the platform wipes what a
    // write leaves out.
    await w.data.characters.update(ids[0], { is_favorite: true });
    await w.data.characters.update(ids[1], { name: "Renamed" });
    await w.data.characters.uploadAvatar(ids[2], PNG());
    await w.data.characters.update(ids[3], { lore_entries: [entry(["harbour"], "Ships.")] });
    await w.data.characters.update(bare, { is_favorite: true });
    const excerpt = await server(store).value<Record<string, unknown>>(`char/${ids[4]}`);
    await new FakeHost(store).storage.set({
      key: `char/${ids[4]}`, value: { ...excerpt, excerpt_rule: 0 },
      metadata: (await new FakeHost(store).storage.list({ prefix: `char/${ids[4]}` })).items[0].metadata!,
    });
    await (await windowOn(store)).data.characters.tiles();
    await (await import("./kv")).idle();

    const v = await windowOn(store);
    await v.data.personas.list();
    v.calls.length = 0;
    expect(await v.data.characters.sameCard('{"n": 99}')).toEqual([]);
    expect(v.calls.map((c) => `${c.call} ${c.key}`)).toEqual(["list char/"]);
    for (const n of [0, 1, 2, 3, 4, 11]) {
      v.calls.length = 0;
      expect((await v.data.characters.sameCard(`{"n": ${n}}`)).map((c) => c.id), `card ${n}`).toEqual([ids[n]]);
      expect(new Set(sliced(v)), `card ${n}`).toEqual(new Set([ids[n]]));
    }
  });

  test("a card given another file is found by that one alone, and one deleted by none", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create({ ...card(), card: kept(text) });
    await w.data.characters.update(made.id, { card: kept('{"another": 1}') });
    expect(await w.data.characters.sameCard(text)).toEqual([]);
    expect((await w.data.characters.sameCard('{"another": 1}')).map((c) => c.id)).toEqual([made.id]);
    // Marked, and its window gone before what goes with it: gone for every reader.
    w.hook = (call, key) => {
      if (call === "delete" && !key.startsWith("card/")) w.host.halt();
    };
    void w.data.characters.remove(made.id).catch(() => {});
    while (!(await server(store).value<{ deleting?: boolean }>(`char/${made.id}`)).deleting) await new Promise((done) => setTimeout(done, 1));
    const v = await windowOn(store);
    expect(await v.data.characters.sameCard('{"another": 1}')).toEqual([]);
    expect(count(v, "get", `char/${made.id}`), "its line says it has no file any more").toBe(0);
    // Marked by a page from before the line said anything.
    await server(store).put(`char/${made.id}`, await server(store).value(`char/${made.id}`));
    expect(await v.data.characters.sameCard('{"another": 1}')).toEqual([]);
    expect(sliced(v)).toEqual([]);
  });

  test("a card kept before its line said so is read and compared, once", async () => {
    fakeClock();
    const store = new FakeStore();
    const w = await windowOn(store);
    const ids: string[] = [];
    for (let n = 0; n < 3; n++) ids.push((await w.data.characters.create({ ...card({ name: `Old ${n}` }), card: kept(`{"n": ${n}}`) })).id);
    for (const id of ids) {
      const root = await server(store).value<{ card: Record<string, unknown> }>(`char/${id}`);
      const { print, ...before } = root.card;
      expect(print).toBeDefined();
      await server(store).put(`char/${id}`, { ...root, card: before });
    }
    pass(60_000);
    const v = await windowOn(store);
    // One whose slices are not whole is no card to compare, and is looked at again.
    const [damaged] = await server(store).keys(`card/${ids[2]}/`);
    await server(store).drop(damaged);
    expect((await v.data.characters.sameCard('{"n": 1}')).map((c) => c.id)).toEqual([ids[1]]);
    expect(new Set(sliced(v))).toEqual(new Set(ids));
    await v.kv.idle();
    v.calls.length = 0;
    expect((await v.data.characters.sameCard('{"n": 1}')).map((c) => c.id)).toEqual([ids[1]]);
    expect(new Set(sliced(v))).toEqual(new Set([ids[1], ids[2]]));
    // To say it is no edit: the card keeps its date, and all it held.
    for (const id of ids) {
      const root = await server(store).value<{ updated_at: string; created_at: string; card: { text?: string } }>(`char/${id}`);
      expect(root.updated_at).toBe(root.created_at);
    }
    expect((await v.data.characters.card(ids[0]))!.text).toBe('{"n": 0}');
  });

  test("an old card given another file while it is compared keeps what tells the new one apart", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create({ ...card(), card: kept(text) });
    const root = await server(store).value<{ card: Record<string, unknown> }>(`char/${made.id}`);
    const { print, ...before } = root.card;
    expect(print).toBeDefined();
    await server(store).put(`char/${made.id}`, { ...root, card: before });
    const v = await windowOn(store);
    let changed = false;
    v.host.afterCall = async (call, key) => {
      if (changed || call !== "get" || !key.startsWith("card/")) return;
      changed = true;
      await w.data.characters.update(made.id, { card: kept('{"another": 1}') });
    };
    await v.data.characters.sameCard(text);
    await v.kv.idle();
    expect(changed).toBe(true);
    expect((await v.data.characters.sameCard('{"another": 1}')).map((c) => c.id)).toEqual([made.id]);
  });

  test("an old card sent the same file again says so from then on", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create({ ...card(), card: kept(text) });
    const root = await server(store).value<{ card: Record<string, unknown> }>(`char/${made.id}`);
    const { print, ...before } = root.card;
    expect(print).toBeDefined();
    await server(store).put(`char/${made.id}`, { ...root, card: before });
    const v = await windowOn(store);
    await v.data.characters.update(made.id, { card: kept(text) });
    expect((await server(store).value<{ card: { print?: unknown } }>(`char/${made.id}`)).card.print).toEqual(print);
  });

  test("a card whose file can no longer be read is not the same", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create({ ...card(), card: kept(text) });
    const [slice] = await server(store).keys(`card/${made.id}/`);
    await server(store).put(slice, { f: "text", s: "{}" });
    expect(await w.data.characters.sameCard(text)).toEqual([]);
  });
});

describe("the card in slices", () => {
  test("a card of 7 MB is kept in slices and read back whole", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create({ ...card(), card: kept("a".repeat(7_000_000)) });
    const slices = await server(store).keys(`card/${made.id}/`);
    expect(slices).toHaveLength(28);
    const values = await Promise.all(slices.map((key) => server(store).value<{ f: string; s: string }>(key)));
    expect(values.filter((v) => v.f === "text")).toHaveLength(27);
    expect(values.filter((v) => v.f === "read")).toHaveLength(1);
    for (const v of values) expect(new TextEncoder().encode(JSON.stringify(v)).length).toBeLessThanOrEqual(262_144);
    expect((await w.data.characters.card(made.id))!.text).toBe("a".repeat(7_000_000));
  });

  test("a card of 7 MB created over a slow link lands at its first attempt", async () => {
    fakeClock();
    const store = new FakeStore();
    const w = await windowOn(store);
    w.hook = (call, key) => {
      if (call === "set" && key.startsWith("card/")) pass(2_000);
    };
    const made = await w.data.characters.create({ ...card(), card: kept("a".repeat(7_000_000)) });
    w.hook = null;
    expect(count(w, "set", w.keys.character(made.id))).toBe(1);
    const sent = w.calls.filter((c) => c.call === "set" && c.key.startsWith("card/")).map((c) => c.key);
    expect(new Set(sent).size).toBe(sent.length);
    expect(sent).toHaveLength(28);
    expect((await setsUnder(store, `card/${made.id}/`)).size).toBe(1);
    expect((await w.data.characters.card(made.id))!.text).toBe("a".repeat(7_000_000));
  });

  test("a card with its other chunk keeps both, and reads them back apart", async () => {
    const w = await windowOn(new FakeStore());
    const made = await w.data.characters.create({ ...card(), card: kept("t".repeat(400_000), {}, "o".repeat(400_000)) });
    const back = await w.data.characters.card(made.id);
    expect(back!.text).toBe("t".repeat(400_000));
    expect(back!.other_text).toBe("o".repeat(400_000));
  });

  test("an interrupted write of the slices leaves the card that was there", async () => {
    const before = kept("b".repeat(500_000));
    const after = kept("n".repeat(500_000));
    for (let n = 1; ; n++) {
      const store = new FakeStore();
      const setup = await windowOn(store);
      const made = await setup.data.characters.create({ ...card(), card: before });
      const w = await windowOn(store);
      let sets = 0;
      let stopped!: () => void;
      const halted = new Promise<"halted">((resolve) => (stopped = () => resolve("halted")));
      w.host.afterCall = (call) => {
        if (call === "set" && ++sets === n) {
          w.host.halt();
          stopped();
        }
      };
      const outcome = await Promise.race([halted, w.data.characters.update(made.id, { card: after }).then(() => "done" as const)]);
      const fresh = await windowOn(store);
      const text = (await fresh.data.characters.card(made.id))!.text;
      expect([before.text, after.text]).toContain(text);
      expect((await fresh.data.characters.get(made.id)).incomplete).toBeFalsy();
      if (outcome === "done") {
        expect(text).toBe(after.text);
        expect(n).toBeGreaterThan(2);
        break;
      }
    }
  });

  test("a card write whose answer was lost is kept once, its slices checked", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create(card());
    w.calls.length = 0;
    let once = false;
    w.hook = (call, key) => {
      if (call !== "set" || key !== w.keys.character(made.id) || once) return;
      once = true;
      w.host.failNext("set", "transport", { applied: true });
    };
    await w.data.characters.update(made.id, { card: kept("t".repeat(600_000)) });
    await w.kv.idle();
    expect(count(w, "set", w.keys.character(made.id))).toBe(1);
    const slices = await server(store).keys(`card/${made.id}/`);
    expect(slices).toHaveLength(4);
    for (const key of slices) expect(count(w, "set", key)).toBe(1);
    // Each slice was looked for once the root was found written.
    for (const key of slices) expect(count(w, "list", key)).toBeGreaterThanOrEqual(1);
    expect((await w.data.characters.card(made.id))!.text).toBe("t".repeat(600_000));
  });

  test("a re-read replaces the card whole and leaves no slice of the old one", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create({ ...card(), card: kept("o".repeat(600_000)) });
    await w.data.characters.update(made.id, { card: kept("n".repeat(300_000)) });
    await w.kv.idle();
    const root = await server(store).value<{ card: { set: string } }>(w.keys.character(made.id));
    expect([...(await setsUnder(store, `card/${made.id}/`))]).toEqual([root.card.set]);
    expect((await w.data.characters.card(made.id))!.text).toBe("n".repeat(300_000));
  });

  test("the same card sent again writes no slice", async () => {
    fakeClock();
    const w = await windowOn(new FakeStore());
    const original = kept("t".repeat(300_000));
    const made = await w.data.characters.create({ ...card(), card: original });
    const first = await w.data.characters.card(made.id);
    const sent = count(w, "set", /^card\//);
    pass(5_000);
    await w.data.characters.update(made.id, { card: { ...original, format: "json" } });
    expect(count(w, "set", /^card\//)).toBe(sent);
    const back = await w.data.characters.card(made.id);
    expect(back!.format).toBe("json");
    expect(back!.read_at > first!.read_at).toBe(true);
    expect(back!.text).toBe(original.text);
  });

  test("the same card sent again over a damaged one repairs it", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const original = kept("t".repeat(600_000));
    const made = await w.data.characters.create({ ...card(), card: original });
    const [setBefore] = await setsUnder(store, `card/${made.id}/`);
    await server(store).drop((await server(store).keys(`card/${made.id}/`))[1]);
    await w.data.characters.update(made.id, { card: original });
    await w.kv.idle();
    const sets = await setsUnder(store, `card/${made.id}/`);
    expect(sets.size).toBe(1);
    expect(sets.has(setBefore)).toBe(false);
    expect((await w.data.characters.card(made.id))!.text).toBe(original.text);
    expect((await w.data.characters.get(made.id)).incomplete).toBeFalsy();
  });

  test("two windows re-reading one card at once leave one whole card, never a mix, and no slice of the other", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    const made = await a.data.characters.create({ ...card(), card: kept("o".repeat(300_000)) });
    let once = false;
    a.hook = async (call, key) => {
      if (call !== "set" || key !== a.keys.character(made.id) || once) return;
      once = true;
      await b.data.characters.update(made.id, { card: kept("b".repeat(600_000)) });
    };
    await a.data.characters.update(made.id, { card: kept("a".repeat(600_000)) });
    await a.kv.idle();
    await b.kv.idle();
    expect((await a.data.characters.card(made.id))!.text).toBe("a".repeat(600_000));
    expect((await setsUnder(store, `card/${made.id}/`)).size).toBe(1);
  });

  test("a card read while another window replaces it comes back whole, old or new", async () => {
    const store = new FakeStore();
    const a = await windowOn(store);
    const b = await windowOn(store);
    const made = await a.data.characters.create({ ...card(), card: kept("o".repeat(600_000)) });
    let once = false;
    a.hook = async (call, key) => {
      if (call !== "get" || !key.startsWith("card/") || once) return;
      once = true;
      await b.data.characters.update(made.id, { card: kept("n".repeat(600_000)) });
      await b.kv.idle();
    };
    const text = (await a.data.characters.card(made.id))!.text;
    expect(["o".repeat(600_000), "n".repeat(600_000)]).toContain(text);
    expect(once).toBe(true);
  });

  test("a card whose slice is gone reads as no card, and the character says so", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create({ ...card(), card: kept("t".repeat(600_000)) });
    await server(store).drop((await server(store).keys(`card/${made.id}/`))[0]);
    expect(await w.data.characters.card(made.id)).toBeNull();
    const read = await w.data.characters.get(made.id);
    expect(read.has_card).toBe(false);
    expect(read.incomplete).toBe(true);
    expect((await w.data.characters.list())[0].has_card).toBe(true);
  });

  test("a card whose slice was overwritten reads as no card, never as a shorter one", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create({ ...card(), card: kept("t".repeat(600_000)) });
    const slices = await server(store).keys(`card/${made.id}/`);
    const last = await server(store).value(slices.at(-1)!);
    // The reading in the place of a piece of text: every field is there, in another order.
    const damages = [{}, { f: "text", s: "short" }, { f: "text", s: 3 }, { s: "t".repeat(10) }, "broken", [1], last];
    for (const damage of damages) {
      await server(store).put(slices[1], damage);
      expect(await w.data.characters.card(made.id)).toBeNull();
      // The character itself still opens: only the listing of the slices is read there.
      expect((await w.data.characters.get(made.id)).name).toBe("Vane");
    }
  });
});

describe("notes by language", () => {
  test("notes by language stay in the card while they fit, and go to slices when they would not", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const root = async () => server(store).value<{ notes: unknown; creator_notes_multilingual: object }>(w.keys.character(made.id));
    const made = await w.data.characters.create(card({ creator_notes_multilingual: { fr: "court" } }));
    expect((await root()).notes).toBeNull();
    expect((await root()).creator_notes_multilingual).toEqual({ fr: "court" });

    const large = { fr: "n".repeat(130_000), en: "e".repeat(130_000) };
    const saved = await w.data.characters.update(made.id, { creator_notes_multilingual: large });
    expect(saved.creator_notes_multilingual).toEqual(large);
    expect((await root()).notes).not.toBeNull();
    expect((await root()).creator_notes_multilingual).toEqual({});
    expect((await w.data.characters.get(made.id)).creator_notes_multilingual).toEqual(large);
    expect((await w.data.characters.list())[0].creator_notes_multilingual).toEqual({});

    const sent = count(w, "set", /^notes\//);
    await w.data.characters.update(made.id, { creator_notes_multilingual: large, tagline: "t" });
    expect(count(w, "set", /^notes\//)).toBe(sent);

    await w.data.characters.update(made.id, { creator_notes_multilingual: { fr: "court" } });
    await w.kv.idle();
    expect((await root()).notes).toBeNull();
    expect((await root()).creator_notes_multilingual).toEqual({ fr: "court" });
    expect(await server(store).keys("notes/")).toEqual([]);
  });

  test("notes by language of 1 MB are kept whole", async () => {
    const w = await windowOn(new FakeStore());
    const notes = { fr: "é".repeat(250_000), ja: "日".repeat(200_000), en: '"'.repeat(100_000) };
    const made = await w.data.characters.create(card({ creator_notes_multilingual: notes }));
    expect(made.creator_notes_multilingual).toEqual(notes);
    expect((await w.data.characters.get(made.id)).creator_notes_multilingual).toEqual(notes);
  });

  test("a card whose notes slice is gone opens with no notes, and says so", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create(card({ creator_notes_multilingual: { fr: "n".repeat(600_000) } }));
    await server(store).drop((await server(store).keys(`notes/${made.id}/`))[1]);
    const read = await w.data.characters.get(made.id);
    expect(read.creator_notes_multilingual).toEqual({});
    expect(read.incomplete).toBe(true);
  });

  test("a card whose notes slice was overwritten opens with no notes, and says so", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create(card({ creator_notes_multilingual: { fr: "n".repeat(600_000) } }));
    const slices = await server(store).keys(`notes/${made.id}/`);
    for (const damage of [{}, { f: "notes", s: "n" }, { f: "text", s: "n".repeat(10) }, "broken"]) {
      await server(store).put(slices[1], damage);
      const read = await w.data.characters.get(made.id);
      expect(read.creator_notes_multilingual).toEqual({});
      expect(read.incomplete).toBe(true);
    }
  });

  test("a portrait added to a card whose notes nearly fill it moves the notes to slices", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create(card({ creator_notes_multilingual: { fr: "n" } }));
    const size = await rootSize(store, w.keys.character(made.id));
    const notes = { fr: "n".repeat(1 + 249_990 - size) };
    await w.data.characters.update(made.id, { creator_notes_multilingual: notes });
    const root = async () => server(store).value<{ notes: unknown }>(w.keys.character(made.id));
    expect((await root()).notes).toBeNull();
    await w.data.characters.uploadAvatar(made.id, PNG());
    expect((await root()).notes).not.toBeNull();
    const read = await w.data.characters.get(made.id);
    expect(read.creator_notes_multilingual).toEqual(notes);
    expect(read.avatar_url).not.toBeNull();
  });

  test("a card that grows while its notes stay the same moves the notes to slices", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const notes = { fr: "n".repeat(240_000) };
    const made = await w.data.characters.create(card({ creator_notes_multilingual: notes }));
    const root = async () => server(store).value<{ notes: unknown }>(w.keys.character(made.id));
    expect((await root()).notes).toBeNull();
    const saved = await w.data.characters.update(made.id, { description: "d".repeat(20_000), creator_notes_multilingual: notes });
    expect(saved.description).toHaveLength(20_000);
    expect((await root()).notes).not.toBeNull();
    // And one that grows without sending its notes at all.
    const other = await w.data.characters.create(card({ creator_notes_multilingual: notes }));
    await w.data.characters.update(other.id, { personality: "p".repeat(20_000) });
    const read = await w.data.characters.get(other.id);
    expect(read.creator_notes_multilingual).toEqual(notes);
    expect(read.personality).toHaveLength(20_000);
  });
});

describe("what the engine is handed", () => {
  test("a lone surrogate anywhere in an entry is refused, even in one storable would drop", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const half = { ...refusal, message: HALF_CHARACTER };
    await expect(
      w.data.characters.create({ ...card(), lore_entries: [entry(["\ud800"], "")] }),
    ).rejects.toMatchObject(half);
    await expect(
      w.data.characters.create({ ...card(), card: kept("{}", { lore_entries: [entry([], "", { comment: "\udfff" })] }) }),
    ).rejects.toMatchObject(half);
    expect(await server(store).keys("char/")).toEqual([]);
    expect(await server(store).keys("lore/")).toEqual([]);
  });

  test("a lorebook entry read back always has its keys, its text and its switch", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create({ ...card(), lore_entries: [entry(["k"], "x")] });
    const root = await server(store).value<{ lore: { set: string } }>(w.keys.character(made.id));
    await server(store).put(w.keys.lore(made.id, root.lore.set, 0), {
      entries: [{}, { keys: null, content: null, enabled: null }],
    });
    const read = await w.data.characters.get(made.id);
    // Both are handed over, whole; and since they are not the entries the card was given, it says so.
    expect(read.lore_entries).toHaveLength(2);
    expect(read.incomplete).toBe(true);
    for (const e of read.lore_entries) {
      expect(e.keys).toEqual([]);
      expect(e.content).toBe("");
      expect(e.enabled).toBe(true);
      expect(e.origin).toBeNull();
      expect(e.secondary_keys).toEqual([]);
    }
  });
});

// What backend/tests/test_character_tiles.py holds of the server, on the fake host: the excerpt is
// kept in the card's root, with the rule that wrote it, and worked out again only when it must.
describe("the home page's cards", () => {
  const excerpts = JSON.parse(
    readFileSync(new URL("../../../../backend/tests/cases/card_excerpt.json", import.meta.url), "utf8"),
  ).cases as { name: string; input: { description: string; name: string }; expected: string }[];
  const TILE_KEYS = ["id", "kind", "name", "nickname", "tagline", "tags", "excerpt", "avatar_url",
    "avatar_thumb_url", "portrait", "is_favorite", "card_rules", "created_at", "updated_at"].sort();
  const root = (store: FakeStore, id: string) => server(store).value<Record<string, unknown>>(`char/${id}`);

  test("a tile has its excerpt", async () => {
    const sample = excerpts.find((c) => c.name.startsWith("the card of the mock-up"))!;
    const w = await windowOn(new FakeStore());
    const made = await w.data.characters.create(card({ tagline: "Gardienne du gué", ...sample.input }));
    const [tile] = await w.data.characters.tiles();
    expect(Object.keys(tile).sort()).toEqual(TILE_KEYS);
    expect(tile.id).toBe(made.id);
    expect(tile.excerpt).toBe(sample.expected);
    expect(tile.tagline).toBe("Gardienne du gué");
    expect(tile.avatar_url).toBeNull();
    expect(tile.avatar_thumb_url).toBeNull();
    expect(tile.portrait).toBeNull();
  });

  test("a tile names its whole portrait, which is read by that name and no other way", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const { id } = await w.data.characters.create(card());
    const named = async () => (await w.data.characters.tiles())[0].portrait!;
    const whole = (name: string) => w.data.characters.portrait!(name);
    await w.data.characters.uploadAvatar(id, PNG());
    const first = await named();
    const { type, data } = await server(store).value<{ type: string; data: string }>(`media/${first}`);
    w.calls.length = 0;
    expect(await whole(first)).toBe(`data:${type};base64,${data}`);
    expect(w.calls.map(({ call, key }) => `${call} ${key}`)).toEqual([`get media/${first}`]);

    // Another portrait has another name: the one before is no longer there, and is never the new one.
    await w.data.characters.uploadAvatar(id, PNG());
    await w.kv.idle();
    const second = await named();
    expect(second).not.toBe(first);
    expect(await whole(first)).toBeNull();
    expect(await whole(second)).toMatch(/^data:/);
    await w.data.characters.remove(id);
    await w.kv.idle();
    expect(await whole(second)).toBeNull();
    // What names no image asks for nothing.
    w.calls.length = 0;
    for (const name of ["", "char", `../char/${id}`]) expect(await whole(name)).toBeNull();
    expect(w.calls).toEqual([]);
  });

  test("whole portraits let what the page asks for go ahead, and hold no more of the link than an export does", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const { PASSING_AT_ONCE } = await import("./kv");
    const names: string[] = [];
    for (let i = 0; i < 8; i++) {
      const { id } = await w.data.characters.create(card({ name: `C${i}` }));
      await w.data.characters.uploadAvatar(id, PNG());
    }
    for (const tile of await w.data.characters.tiles()) names.push(tile.portrait!);
    let release = () => {};
    const gate = new Promise<void>((open) => (release = open));
    w.calls.length = 0;
    w.hook = (call, key) => (call === "get" && key.startsWith("media/") ? gate : undefined);
    const all = Promise.all(names.map((name) => w.data.characters.portrait!(name)));
    await new Promise((done) => setTimeout(done, 20));
    expect(count(w, "get", /^media\//)).toBe(PASSING_AT_ONCE);
    // Asked for after them, and answered before.
    await w.data.characters.tiles();
    expect(count(w, "get", /^media\//)).toBe(PASSING_AT_ONCE);
    release();
    expect((await all).every((url) => url?.startsWith("data:"))).toBe(true);
  });

  test("the excerpt is kept in the card's root, with its rule, when the card is written", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create(card({ description: "Elle garde le gué depuis trois hivers et plus encore." }));
    expect(await root(store, made.id)).toMatchObject({
      excerpt: "Elle garde le gué depuis trois hivers et plus encore.", excerpt_rule: EXCERPT_RULE,
    });
    await w.data.characters.update(made.id, { description: "Il veille sur la tour grise depuis des années." });
    expect((await root(store, made.id)).excerpt).toBe("Il veille sur la tour grise depuis des années.");
    // The card read back carries no field of the tiles.
    expect(await w.data.characters.get(made.id)).not.toHaveProperty("excerpt");
    expect((await w.data.characters.list())[0]).not.toHaveProperty("excerpt_rule");
  });

  test("a new name works the excerpt out again", async () => {
    const w = await windowOn(new FakeStore());
    const made = await w.data.characters.create(card({ name: "Autre", description: "Brunehilde\nElle veille sur la tour grise." }));
    expect((await w.data.characters.tiles())[0].excerpt.startsWith("Brunehilde")).toBe(true);
    await w.data.characters.update(made.id, { name: "Brunehilde" });
    expect((await w.data.characters.tiles())[0].excerpt).toBe("Elle veille sur la tour grise.");
  });

  test("a card kept without its excerpt, or with one of an older rule, has it worked out and kept, and is no edit", async () => {
    fakeClock();
    const store = new FakeStore();
    const w = await windowOn(store);
    const bare = await w.data.characters.create(card({ name: "Bare", description: "Elle garde le gué depuis trois hivers." }));
    const old = await w.data.characters.create(card({ name: "Old", description: "Il veille sur la tour grise depuis des années." }));
    const { excerpt, excerpt_rule, _ops, ...without } = await root(store, bare.id);
    void [excerpt, excerpt_rule, _ops];
    await server(store).put(`char/${bare.id}`, without);
    const { _ops: ops, ...rest } = await root(store, old.id);
    void ops;
    await server(store).put(`char/${old.id}`, { ...rest, excerpt: "un extrait d'avant", excerpt_rule: EXCERPT_RULE - 1 });

    pass(5_000);
    const v = await windowOn(store);
    const tiles = new Map((await v.data.characters.tiles()).map((t) => [t.id, t]));
    expect(tiles.get(bare.id)!.excerpt).toBe("Elle garde le gué depuis trois hivers.");
    expect(tiles.get(old.id)!.excerpt).toBe("Il veille sur la tour grise depuis des années.");
    await v.kv.idle();
    for (const [id, text] of [[bare.id, "Elle garde le gué depuis trois hivers."], [old.id, "Il veille sur la tour grise depuis des années."]]) {
      expect(await root(store, id)).toMatchObject({ excerpt: text, excerpt_rule: EXCERPT_RULE, updated_at: tiles.get(id)!.updated_at });
    }
    expect((await v.data.characters.tiles()).map((t) => t.updated_at)).toEqual([...tiles.values()].map((t) => t.updated_at));
  });

  test("a second list works nothing out again and writes nothing", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    await w.data.characters.create(card({ description: "Elle garde le gué depuis trois hivers." }));
    const first = await w.data.characters.tiles();
    await w.kv.idle();
    const v = await windowOn(store);
    expect(await v.data.characters.tiles()).toEqual(first);
    await v.kv.idle();
    expect(v.calls.filter((c) => c.call === "set")).toEqual([]);
  });

  test("an edit during a list is not overwritten", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create(card({ description: "Une description d'avant, longue de quelques mots." }));
    const { excerpt, _ops, ...without } = await root(store, made.id);
    void [excerpt, _ops];
    await server(store).put(`char/${made.id}`, without);
    const v = await windowOn(store);
    let edited = false;
    v.hook = async (call, key) => {
      // Another window writes the card between this one's reading and its keeping of the excerpt.
      if (call === "set" && key === `char/${made.id}` && !edited) {
        edited = true;
        await server(store).put(`char/${made.id}`, { ...without, description: "brumelune, une toute nouvelle description pour la fiche." });
      }
    };
    expect((await v.data.characters.tiles())[0].excerpt).toBe("Une description d'avant, longue de quelques mots.");
    await v.kv.idle();
    expect(edited).toBe(true);
    expect(await root(store, made.id)).not.toHaveProperty("excerpt");
    v.hook = null;
    expect((await v.data.characters.tiles())[0].excerpt).toBe("brumelune, une toute nouvelle description pour la fiche.");
  });

  test("an excerpt another window kept meanwhile is not written again", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create(card({ description: "Elle garde le gué depuis trois hivers." }));
    const { excerpt, _ops, ...without } = await root(store, made.id);
    void [excerpt, _ops];
    await server(store).put(`char/${made.id}`, without);
    const v = await windowOn(store);
    const u = await windowOn(store);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    // This window's keeping waits, on what it read, until the other one has kept the excerpt.
    v.hook = (call, key) => (call === "set" && key === `char/${made.id}` ? held : undefined);
    await v.data.characters.tiles();
    await u.data.characters.tiles();
    await u.kv.idle();
    expect(await root(store, made.id)).toMatchObject({ excerpt_rule: EXCERPT_RULE });
    release();
    await v.kv.idle();
    // Its one write, made on what it read before, was refused: it does not try again.
    expect(count(v, "set", `char/${made.id}`)).toBe(1);
  });

  test("tiles keep the order of the list", async () => {
    fakeClock();
    const w = await windowOn(new FakeStore());
    const favourite = await w.data.characters.create(card({ name: "Favourite" }));
    pass(2_000);
    await w.data.characters.create(card({ name: "Older" }));
    pass(2_000);
    await w.data.characters.create(card({ name: "Newer" }));
    await w.data.characters.update(favourite.id, { is_favorite: true });
    const names = (await w.data.characters.tiles()).map((t) => t.name);
    expect(names).toEqual(["Favourite", "Newer", "Older"]);
    expect(names).toEqual((await w.data.characters.list()).map((c) => c.name));
  });

  test("three hundred tiles read one listing and the roots, and carry no long field", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    // Made side by side: one after the other, each waits its turn of a busy processor for every
    // step of its save, and the three hundred passed five seconds on a loaded machine.
    await Promise.all(Array.from({ length: 300 }, (_, i) =>
      w.data.characters.create(card({ name: `Card ${i}`, description: "d".repeat(2_000), alternate_greetings: ["a".repeat(500)], tags: ["one", "two"] }))));
    const v = await windowOn(store);
    const tiles = await v.data.characters.tiles();
    expect(tiles).toHaveLength(300);
    for (const tile of tiles) {
      const { name, tagline, tags, excerpt, ...rest } = tile;
      void [name, tagline, tags, excerpt];
      expect(JSON.stringify(rest).length).toBeLessThan(400);
    }
    expect(count(v, "list", /^char\//)).toBe(1);
    expect(count(v, "get", /^char\//)).toBe(300);
    expect(count(v, "get", /^media\//)).toBe(0);
  });

  test("search takes the words as one piece", async () => {
    const w = await windowOn(new FakeStore());
    const yes = await w.data.characters.create(card({ name: "Une", description: "C'est une elfe brume-née du nord." }));
    await w.data.characters.create(card({ name: "Deux", description: "Une brume épaisse, puis plus loin une elfe." }));
    expect(await w.data.characters.search("elfe brume")).toEqual([yes.id]);
  });

  test("search finds a word of the description, whatever its case, and an empty text finds nothing", async () => {
    const w = await windowOn(new FakeStore());
    const made = await w.data.characters.create(card({ description: "Elle suit la brumelune chaque nuit." }));
    await w.data.characters.create(card({ name: "Other", description: "Rien à voir." }));
    expect(await w.data.characters.search("brumelune")).toEqual([made.id]);
    expect(await w.data.characters.search("BRUMELUNE")).toEqual([made.id]);
    w.calls.length = 0;
    expect(await w.data.characters.search("")).toEqual([]);
    expect(w.calls).toEqual([]);
  });

  test("search reads the name and the tagline, in the order of the list", async () => {
    fakeClock();
    const w = await windowOn(new FakeStore());
    const byName = await w.data.characters.create(card({ name: "Zéphyrine" }));
    pass(2_000);
    const byTagline = await w.data.characters.create(card({ name: "Other", tagline: "La voix de Zéphyrine" }));
    expect(await w.data.characters.search("zéphyrine")).toEqual([byTagline.id, byName.id]);
  });

  test("search finds a card by the start of a tag", async () => {
    const w = await windowOn(new FakeStore());
    const tagged = await w.data.characters.create(card({ name: "Une", tags: ["Noir", "Gothic Horror"] }));
    await w.data.characters.create(card({ name: "Deux", tags: ["Ghost"] }));
    expect(await w.data.characters.search("GOTH")).toEqual([tagged.id]);
  });

  test("a search is given up with its signal, or as unanswered past its time", async () => {
    const w = await windowOn(new FakeStore());
    await w.data.characters.create(card({ description: "Elle suit la brumelune chaque nuit." }));
    const gone = new AbortController();
    gone.abort(new DOMException("Aborted", "AbortError"));
    await expect(w.data.characters.search("brume", { signal: gone.signal })).rejects.toMatchObject({ name: "AbortError" });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    w.hook = (call) => (call === "list" ? held : undefined);
    await expect(w.data.characters.search("brume", { within: 20 })).rejects.toMatchObject({ name: "DataError", kind: "network" });
    release();
  });

  test("a search given up asks nothing more of the roots", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create(card({ description: "Elle suit la brumelune chaque nuit." }));
    const v = await windowOn(store);
    const asked = new AbortController();
    // The read of the root goes unanswered, and the search is given up while it waits to ask again.
    v.hook = (call, key) => {
      if (call !== "get" || key !== `char/${made.id}` || asked.signal.aborted) return;
      v.host.failNext("get", "transport");
      asked.abort(new DOMException("Called off", "AbortError"));
    };
    await expect(v.data.characters.search("brume", { signal: asked.signal })).rejects.toMatchObject({ name: "AbortError" });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(count(v, "get", `char/${made.id}`)).toBe(1);
  });
});

describe("a portrait's copies", () => {
  test("a portrait there needs no copies", async () => {
    const store = new FakeStore();
    const w = await windowOn(store);
    const made = await w.data.characters.create(card());
    expect(made).toMatchObject({ avatar_url: null, avatar_thumb_url: null, avatar_backdrop_url: null });
    const portrayed = await w.data.characters.uploadAvatar(made.id, PNG());
    // The portrait kept here is already a copy the browser made: every size is that one.
    expect(portrayed.avatar_thumb_url).toBe(portrayed.avatar_url);
    expect(portrayed.avatar_backdrop_url).toBe(portrayed.avatar_url);
    const [listed] = await w.data.characters.list();
    expect([listed.avatar_thumb_url, listed.avatar_backdrop_url]).toEqual([listed.avatar_url, listed.avatar_url]);
    const [tile] = await w.data.characters.tiles();
    expect(tile.avatar_thumb_url).toBe(tile.avatar_url);
    expect(tile.avatar_url).not.toBeNull();

    await w.kv.idle();
    w.calls.length = 0;
    const sizes: PortraitSizes = { from: portrayed.avatar_url!, grid: new Blob(["g"]), backdrop: new Blob(["b"]) };
    expect(await w.data.characters.saveSizes(made.id, sizes)).toMatchObject({ id: made.id, avatar_url: portrayed.avatar_url });
    expect(w.calls.filter((c) => c.call === "set" || c.call === "delete")).toEqual([]);
    await expect(w.data.characters.saveSizes("b".repeat(32), sizes)).rejects.toMatchObject({ kind: "not_found" });
    // A card being deleted is not there, as the server says of it.
    await server(store).put(`char/${made.id}`, { ...(await server(store).value(`char/${made.id}`)), deleting: true });
    await expect(w.data.characters.saveSizes(made.id, sizes)).rejects.toMatchObject({ kind: "not_found" });
  });
});
