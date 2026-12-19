import { createHash } from "node:crypto";
import { describe, expect, test, vi } from "vitest";
import { newLoreEntry } from "@/lib/loreEntry";
import { line, type ExportRecord } from "../exportFormat";
import { flaws, header as firstLine } from "../exportFormat.fixture";
import type { CharacterInput, LoreEntryInput, OriginalCard } from "../types";
import type { Progress } from "./export";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import { openWindow } from "./fake/window";
import type { Prepared } from "./media";
import type { StoredFact, StoredMemory, Texts } from "./memories";
import type { Fields, StoredMessage } from "./story";
import type { TurnRecord } from "./turnRoot";

// What an export reads of the storage, written there as the interface writes it. Every export read
// here is held to the format by `flaws`, whatever its test looks at: the fields of its lines, their
// bounds, their order, and what they name.

type Hook = (call: Call, key: string) => void | Promise<void>;

/** In place of the canvas: the file as it is, so that two pictures stay two. */
async function asItIs(file: File, kind: "avatar" | "backdrop"): Promise<Prepared> {
  const value = { type: file.type, data: Buffer.from(await file.arrayBuffer()).toString("base64") };
  return kind === "avatar" ? { value, thumb: "data:image/webp;base64,AAAA" } : { value };
}

/** The server as a test sees it, with no window in between. */
function server(store: FakeStore) {
  const { storage } = new FakeHost(store);
  const s = {
    value: async <T = Record<string, unknown>>(key: string) => (await storage.get({ key })).value as T,
    /** Written by hand, its line of the listing left as it was. */
    put: async (key: string, value: unknown) => {
      const item = (await storage.list({ prefix: key })).items.find((i) => i.key === key);
      await storage.set({ key, value, metadata: item?.metadata ?? {} });
    },
    drop: (key: string) => storage.delete({ key }),
    keys: async (prefix: string) => {
      const out: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await storage.list({ prefix, limit: 500, ...(cursor ? { cursor } : {}) });
        out.push(...page.items.map((i) => i.key));
        cursor = page.next_cursor ?? undefined;
      } while (cursor);
      return out;
    },
    /** A root changed by hand. */
    edit: async <T = Record<string, unknown>>(key: string, change: (value: T) => void) => {
      const value = await s.value<T>(key);
      change(value);
      await s.put(key, value);
    },
  };
  return s;
}

/** A window, its modules and every call it made, with the key each named; `s`, its server. Opened one
 *  after the other, never at once. */
async function windowOn(store: FakeStore) {
  vi.doMock("./media", async (real) => ({ ...(await real<object>()), prepare: asItIs }));
  const { data, host } = await openWindow(store);
  const [exporter, kv, memories, story, turnRoot] = await Promise.all([
    import("./export"), import("./kv"), import("./memories"), import("./story"), import("./turnRoot"),
  ]);
  const calls: { call: Call; key: string }[] = [];
  const w = { data, host, exporter, kv, memories, story, turnRoot, calls, store, s: server(store), hook: null as Hook | null };
  host.beforeCall = async (call, key) => {
    calls.push({ call, key });
    await w.hook?.(call, key);
  };
  return w;
}

type Win = Awaited<ReturnType<typeof windowOn>>;

const count = (w: Win, call: Call, key: RegExp) => w.calls.filter((c) => c.call === call && key.test(c.key)).length;
const writes = (w: Win) => w.calls.filter((c) => c.call === "set" || c.call === "delete").map((c) => c.key);

/** Everything an export reads, as the file holds it, and what it says of it. `at`: called at each
 *  line, before the next is asked for. */
async function taken(w: Win, options: { signal?: AbortSignal; at?: (line: ExportRecord) => void } = {}) {
  const steps: Progress[] = [];
  const reading = w.exporter.collect((at) => steps.push(at), options.signal);
  const lines: ExportRecord[] = [];
  for (;;) {
    const next = await reading.next();
    if (!next.done) {
      lines.push(JSON.parse(line(next.value)) as ExportRecord);
      options.at?.(next.value);
      continue;
    }
    expect(flaws(lines)).toEqual([]);
    const { counts } = next.value;
    expect(counts).toEqual(Object.fromEntries(Object.keys(counts).map((kind) => [kind, lines.filter((l) => l.kind === kind).length])));
    return { lines, steps, said: next.value };
  }
}

/** Another window on the same store, which knows none of what the first one wrote. */
const anew = (w: Win) => windowOn(w.store);

/** The lines of one kind. */
const of = <K extends ExportRecord["kind"]>(lines: ExportRecord[], kind: K) =>
  lines.filter((l): l is Extract<ExportRecord, { kind: K }> => l.kind === kind);

const NOW = "2026-11-12T10:00:00+00:00";
/** What stands for a date that is not told. */
const UNTOLD = "1970-01-01T00:00:00+00:00";
const GONE = "f".repeat(32);

function card(over: Partial<CharacterInput> = {}): CharacterInput {
  return {
    kind: "character", name: "Vane", tagline: "", description: "", personality: "", scenario: "",
    greeting: "", alternate_greetings: [], example_dialogues: "", system_prompt: "",
    post_history_instructions: "", creator_notes: "", tags: [], creator: "", character_version: "",
    nickname: "", character_note: "", character_note_depth: 4, character_note_role: "system",
    creator_notes_multilingual: {}, card_rules: 2, ...over,
  };
}

const entry = (n: number, over: Partial<LoreEntryInput> = {}): LoreEntryInput => ({ ...newLoreEntry([`key ${n}`], `Entry ${n}.`), ...over });

const picture = (words: string, type = "image/png") => new File([words], "a.png", { type });
/** The name of an image in the file, worked out apart from the edition. */
const printOf = (words: string) => createHash("sha256").update(words).digest("hex");
const base64 = (words: string) => Buffer.from(words).toString("base64");

/** A window on a store that holds one card. */
async function scene(over: Partial<CharacterInput> = {}) {
  const w = await windowOn(new FakeStore());
  return { w, card: (await w.data.characters.create(card(over))).id };
}

const message = (w: Win, position: number, over: Partial<StoredMessage> = {}): StoredMessage => ({
  id: w.kv.id32(), role: position % 2 ? "user" : "assistant", variants: [`Turn ${position}.`], active_index: 0,
  position, meta: {}, created_at: NOW, ...over,
});
/** Turns 0 to `last`. */
const turns = (w: Win, last: number) => Array.from({ length: last + 1 }, (_, n) => message(w, n));

const fact = (w: Win, content: string, over: Partial<StoredFact> = {}): StoredFact => ({
  id: w.kv.id32(), content, source_position: 1, is_pinned: false, source: "auto", created_at: NOW, previous_content: null,
  corrected_at: null, ...over,
});
/** So many facts of 300 characters, numbered from `from`. */
const facts = (w: Win, many: number, from = 0) => Array.from({ length: many }, (_, i) => fact(w, `${from + i}:`.padEnd(300, "f")));
const rows = (...positions: number[]) => positions.map((p) => ({ p, t: 0, k: "" }));
const texts = (...positions: number[]): Texts => new Map(positions.map((p) => [p, { text: `Told to ${p}.`, own: "" }]));

/** A conversation with these messages and this memory, written as conversations.ts writes one. */
async function told(
  w: Win, character: string, messages: StoredMessage[], over: Partial<Fields> = {}, memory: Partial<StoredMemory> = {}, of: Texts = new Map(),
) {
  const id = w.kv.id32();
  await Promise.all([w.memories.seed(id, { ...w.memories.empty(), ...memory }, of), w.turnRoot.seed(id)]);
  await w.story.create(id, {
    character_id: character, persona_id: null, title: "", author_note: "", model: null, client_id: null, forked_from: null,
    wallpaper: null, wallpaper_opacity: 0.25, backdrop: "auto", backdrop_strength: null, play_style: "balanced",
    play_overrides: null, created_at: NOW, updated_at: NOW, ...over,
  }, messages);
  return id;
}

describe("the settings", () => {
  test("what the person set comes out, and the default where they set nothing", async () => {
    const w = await windowOn(new FakeStore());
    expect((await taken(w)).lines).toEqual([{
      kind: "settings", global_instructions: "", auto_memory: true, play_styles: { overrides: {}, custom: [] },
      default_play_style: "balanced", default_persona: null,
    }]);
    await w.data.settings.update({ global_instructions: "Never narrate for me.", auto_memory: false });
    const persona = await w.data.personas.create({ name: "Alex", description: "", is_default: true });
    expect((await taken(w)).lines[0]).toMatchObject({
      global_instructions: "Never narrate for me.", auto_memory: false, default_persona: persona.id,
    });
    // A default that names a persona no longer there is none, as the interface shows it.
    await w.s.edit("set/app", (app) => Object.assign(app, { default_persona: GONE }));
    expect((await taken(w)).lines[0]).toMatchObject({ default_persona: null });
  });

  test("the ways the person made come out whole, and of a built-in one what they changed of it", async () => {
    const w = await windowOn(new FakeStore());
    const way = {
      history_limit: 12, reply_length: "short", reply_room: 300, facts_cap: 0, max_facts: 5, lore_cap: 10, lore_share: 1,
      passage_cap: 20, passage_share: 0.5,
    } as const;
    const mine = await w.data.ways.copy("light", "Slow evenings");
    await w.data.ways.update(mine.id, way);
    await w.data.ways.update("immersive", { history_limit: 0, facts_cap: null });
    await w.data.ways.setDefault(mine.id);
    expect((await taken(w)).lines[0]).toMatchObject({
      play_styles: {
        overrides: { immersive: { history_limit: 0, facts_cap: null } },
        custom: [{ id: mine.id, name: "Slow evenings", ...way }],
      },
      default_play_style: mine.id,
    });
  });

  test("a way kept without some of its fields is written as it plays, and one offered that is gone as the one that plays instead", async () => {
    const w = await windowOn(new FakeStore());
    await w.data.settings.get();
    await w.s.edit<{ values: object }>("set/app", (app) => Object.assign(app.values, {
      default_play_style: "gone",
      play_styles: {
        overrides: { light: { history_limit: -3, reply_room: 700 }, gone: { reply_room: 9 } },
        custom: [{ id: "w1", history_limit: 7 }, { id: "w1", name: "Twice" }, { id: "light", name: "Not mine" }, { name: "No id" }, 3],
      },
    }));
    const { default_play_style, play_styles } = of((await taken(w)).lines, "settings")[0];
    expect(default_play_style).toBe("balanced");
    expect(play_styles.overrides).toEqual({ light: { reply_room: 700 } });
    // Named by its id where it has no name, as the interface names it.
    expect(play_styles.custom).toEqual([{
      id: "w1", name: "w1", history_limit: 7, reply_length: "medium", reply_room: 1024, facts_cap: 2000, max_facts: 60,
      lore_cap: 800, lore_share: null, passage_cap: 1500, passage_share: null,
    }]);
  });
});

describe("the images", () => {
  test("a portrait comes out whole before the one it is of, never its small copy, and is read once", async () => {
    const { w, card: id } = await scene();
    const persona = await w.data.personas.create({ name: "Alex", description: "A baker.", is_default: false });
    await w.data.personas.uploadAvatar(persona.id, picture("Alex, from the left"));
    await w.data.characters.uploadAvatar(id, picture("Vane, at the docks", "image/jpeg"));
    w.calls.length = 0;
    const { lines } = await taken(w);
    expect(lines.map((l) => l.kind)).toEqual(["settings", "image", "persona", "image", "character"]);
    expect(of(lines, "image")).toEqual([
      { kind: "image", id: printOf("Alex, from the left"), type: "image/png", data: base64("Alex, from the left") },
      { kind: "image", id: printOf("Vane, at the docks"), type: "image/jpeg", data: base64("Vane, at the docks") },
    ]);
    expect(of(lines, "persona")[0]).toMatchObject({ name: "Alex", description: "A baker.", avatar: printOf("Alex, from the left") });
    expect(of(lines, "character")[0].avatar).toBe(printOf("Vane, at the docks"));
    expect(count(w, "get", /^media\//)).toBe(2);
  });

  test("a branch and its source share a picture, written once", async () => {
    const { w, card: id } = await scene({ greeting: "Welcome." });
    const source = await w.data.conversations.create({ character_id: id, persona_id: null, model_id: null });
    await w.data.conversations.setWallpaper(source.id, picture("The docks at night"));
    const branch = await w.data.messages.branch(source.messages![0].id);
    const { lines, said } = await taken(w);
    const name = printOf("The docks at night");
    expect(of(lines, "image").map((i) => i.id)).toEqual([name]);
    expect(of(lines, "conversation").map((c) => c.wallpaper)).toEqual([name, name]);
    expect(of(lines, "conversation").find((c) => c.id === branch.id)!.forked_from).toBe(source.id);
    expect(said.images_missing).toBe(0);
    // Two roots that name one picture, as none this edition writes do: it is read once, or missing once.
    const { wallpaper } = await w.s.value<{ wallpaper: { media: string } }>(`c/${source.id}`);
    await w.s.edit(`c/${branch.id}`, (root) => Object.assign(root, { wallpaper }));
    w.calls.length = 0;
    expect(of((await taken(w)).lines, "conversation").map((c) => c.wallpaper)).toEqual([name, name]);
    expect(count(w, "get", /^media\//)).toBe(1);
    await w.s.drop(`media/${wallpaper.media}`);
    expect((await taken(w)).said.images_missing).toBe(1);
  });

  test("a picture missing from the storage, or that is none, is null, counted, and the rest comes out", async () => {
    const { w, card: id } = await scene();
    await w.data.characters.uploadAvatar(id, picture("Vane"));
    const other = await w.data.characters.create(card({ name: "Ana" }));
    await w.data.characters.uploadAvatar(other.id, picture("Ana"));
    const avatarOf = async (id: string) => (await w.s.value<{ avatar: { media: string } }>(`char/${id}`)).avatar.media;
    await w.s.drop(`media/${await avatarOf(id)}`);
    await w.s.put(`media/${await avatarOf(other.id)}`, { type: "text/html", data: base64("<b>") });
    const { lines, said } = await taken(w);
    expect(of(lines, "character").map((c) => [c.avatar, c.incomplete])).toEqual([[null, false], [null, false]]);
    expect(of(lines, "image")).toEqual([]);
    expect(said.images_missing).toBe(2);
  });
});

/** A card with none of its fields at its default. */
const FULL = {
  kind: "scenario", name: "Vane 🌊", nickname: "V.", tagline: "A thief of the docks", description: "She knows the tides.",
  personality: "Wry.", scenario: "A harbour in winter.", greeting: "Mind the rope.", alternate_greetings: ["You again.", ""],
  example_dialogues: "<START>\nVane: No.", system_prompt: "Stay terse.", post_history_instructions: "Never hurry.",
  creator_notes: "Plays slow.", creator_notes_multilingual: { fr: "Jouez lentement." }, tags: ["docks", "thief"], creator: "nobody",
  character_version: "2.1", character_note: "It rains.", character_note_depth: 0, character_note_role: "user", card_rules: 2,
  lore_entries: [
    entry(1, {
      enabled: false, origin: 0, comment: "Tides", constant: true, selective: true, secondary_keys: ["moon"], selective_logic: 3,
      insertion_order: -5, position: 4, depth: 0, role: "assistant", whole_words: false, exclude_recursion: true, prevent_recursion: true,
    }),
    entry(2),
  ],
} satisfies CharacterInput & { lore_entries: LoreEntryInput[] };

describe("a card", () => {
  test("every field of it comes out, with its lorebook in order and the file it was read from", async () => {
    const w = await windowOn(new FakeStore());
    const file: OriginalCard = { text: "{\"name\":\"Vane\"}", format: "png", other_text: "{\"other\":1}", read: { ...FULL, name: "Vane, as read" } };
    const { id } = await w.data.characters.create({ ...FULL, card: file });
    await w.data.characters.update(id, { is_favorite: true });
    const { lines } = await taken(w);
    const { created_at, updated_at } = await w.data.characters.get(id);
    const read_at = (await w.data.characters.card(id))!.read_at;
    expect(of(lines, "character")).toEqual([{
      ...FULL, kind: "character", card_kind: "scenario", id, is_favorite: true, avatar: null, card: { ...file, read_at },
      created_at, updated_at, incomplete: false,
    }]);
  });

  test("greetings of a megabyte, in slices, come out whole", async () => {
    const alternate_greetings = Array.from({ length: 8 }, (_, n) => `${n}:`.padEnd(130_000, "g"));
    const { w, card: id } = await scene({ greeting: "é".repeat(90_000), alternate_greetings });
    expect((await w.s.keys(`greet/${id}/`)).length).toBeGreaterThan(3);
    const [line] = of((await taken(w)).lines, "character");
    expect(line.greeting).toBe("é".repeat(90_000));
    expect(line.alternate_greetings).toEqual(alternate_greetings);
  });

  test("notes, a lorebook and a kept file, in slices, come out whole", async () => {
    const w = await windowOn(new FakeStore());
    const creator_notes_multilingual = { en: "n".repeat(200_000), fr: "ö".repeat(90_000) };
    const lore_entries = Array.from({ length: 30 }, (_, n) => entry(n, { content: `${n}:`.padEnd(20_000, "l") }));
    const file: OriginalCard = { text: "t".repeat(300_000), format: "json", other_text: "o".repeat(270_000), read: { ...card(), lore_entries } };
    const { id } = await w.data.characters.create({ ...card(), creator_notes_multilingual, lore_entries, card: file });
    for (const prefix of ["notes", "lore", "card"]) expect((await w.s.keys(`${prefix}/${id}/`)).length, prefix).toBeGreaterThan(1);
    const [line] = of((await taken(w)).lines, "character");
    expect(line.creator_notes_multilingual).toEqual(creator_notes_multilingual);
    expect(line.lore_entries).toEqual(lore_entries);
    expect(line.card).toEqual({ ...file, read_at: expect.any(String) });
    expect(line.incomplete).toBe(false);
  });

  test("a file read before a field existed has it at its default", async () => {
    const { w, card: id } = await scene();
    await w.data.characters.update(id, {
      card: { text: "{}", format: "json", other_text: null, read: { ...card({ name: "As read" }), lore_entries: [entry(1)] } },
    });
    const slices: { f: string; s: string }[] = [];
    for (const key of await w.s.keys(`card/${id}/`)) {
      await w.s.edit<{ f: string; s: string }>(key, (slice) => {
        if (slice.f !== "read") return;
        const { nickname, card_rules, lore_entries: [{ origin, ...rest }], ...read } = JSON.parse(slice.s);
        void [nickname, card_rules, origin];
        slice.s = JSON.stringify({ ...read, lore_entries: [rest] });
      });
      const { f, s } = await w.s.value<{ f: string; s: string }>(key);
      slices.push({ f, s });
    }
    await w.s.edit<{ card: object }>(`char/${id}`, (root) => Object.assign(root.card, { hash: printOf(JSON.stringify(slices)) }));
    const [line] = of((await taken(w)).lines, "character");
    expect(line.card!.read).toEqual({ ...card({ name: "As read", nickname: "", card_rules: 1 }), lore_entries: [entry(1)] });
    expect(line.incomplete).toBe(false);
  });

  test.each(["lore", "notes", "greet", "card"])("one that lacks a slice under %s/, or finds another there, says so, and the rest of it comes out", async (kind) => {
    const { w, card: id } = await scene();
    const huge = "h".repeat(140_000);
    await w.data.characters.update(id, {
      description: "She knows the tides.", lore_entries: [entry(1, { content: huge, origin: 0 }), entry(2, { content: huge, origin: 1 })],
      creator_notes_multilingual: { en: huge, fr: huge }, greeting: huge, alternate_greetings: [huge],
      card: { text: huge + huge, format: "json", other_text: null, read: { ...card(), lore_entries: [] } },
    });
    const slices = await w.s.keys(`${kind}/${id}/`);
    const key = slices.at(-1)!;
    const { f } = await w.s.value<{ f?: string }>(key);
    await w.s.drop(key);
    const lost = await taken(w);
    expect(of(lost.lines, "character")[0]).toMatchObject({ incomplete: true, description: "She knows the tides." });
    expect(lost.said.incomplete).toEqual({ characters: [id], conversations: [] });
    // Well formed, and not what was written there: never read as the card's own without a word. The
    // other slice of the lorebook holds an entry a second time, which has one place in the card's file.
    await w.s.put(key, kind === "lore" ? await w.s.value(slices[0]) : { f, s: "{}" });
    expect(of((await taken(w)).lines, "character")[0]).toMatchObject({ incomplete: true, description: "She knows the tides." });
  });

  test("one marked for deletion and its conversations stay, as does a conversation whose card is gone", async () => {
    const { w, card: id } = await scene();
    const marked = await w.data.characters.create(card({ name: "Marked" }));
    const kept = await told(w, id, turns(w, 0));
    await told(w, marked.id, turns(w, 0));
    await told(w, GONE, turns(w, 0));
    await w.s.edit(`char/${marked.id}`, (root) => Object.assign(root, { deleting: true }));
    const { lines, said } = await taken(w);
    expect(of(lines, "character").map((c) => c.id)).toEqual([id]);
    expect(of(lines, "conversation").map((c) => c.id)).toEqual([kept]);
    // Nobody is told of what the interface no longer shows.
    expect(said.unread).toEqual({ personas: [], characters: [], conversations: [] });
  });
});

describe("a conversation", () => {
  test("every field of it comes out, and each message as it is shown", async () => {
    const { w, card: id } = await scene();
    const persona = await w.data.personas.create({ name: "Alex", description: "", is_default: false });
    const overrides = { history_limit: 0, reply_length: "long", reminders: "all" } as const;
    const convo = await told(w, id, [
      message(w, 0, { variants: ["Welcome.", "You again."], active_index: 1, meta: { greeting: true } }),
      message(w, 1, { variants: ["*waves* 🌊"], meta: { mode: "narrate", unanswered: { kind: "branch_end" }, client_id: "once" } }),
    ], {
      persona_id: persona.id, title: "Night", author_note: "Rain.", model: "some/model", forked_from: GONE, wallpaper_opacity: 0.6,
      backdrop: "none", backdrop_strength: 0.4, play_style: "light", play_overrides: overrides,
    });
    const { lines } = await taken(w);
    expect(of(lines, "conversation")).toEqual([{
      kind: "conversation", id: convo, character: id, persona: persona.id, title: "Night", author_note: "Rain.", forked_from: GONE,
      wallpaper: null, wallpaper_opacity: 0.6, backdrop: "none", backdrop_strength: 0.4, play_style: "light", play_overrides: overrides,
      host_model: "some/model", memory: { position: 0, summary: "", summary_own: "" }, created_at: NOW, updated_at: NOW,
      incomplete: false, versions_lost: false,
    }]);
    const shown = (await w.story.read(convo))!.messages;
    expect(of(lines, "message")).toEqual(shown.map(({ conversation_id, content, ...rest }) => {
      void content;
      return { kind: "message", conversation: conversation_id, ...rest };
    }));
  });

  test("one whose persona was deleted has none, one whose way is gone plays the one offered, and a branch names a source deleted since", async () => {
    const { w, card: id } = await scene({ greeting: "Welcome." });
    await w.data.ways.setDefault("light");
    const source = await w.data.conversations.create({ character_id: id, persona_id: null, model_id: null });
    const branch = await w.data.messages.branch(source.messages![0].id);
    await w.data.conversations.remove(source.id);
    await w.story.patch(branch.id, (fields) => ({
      ...fields, persona_id: GONE, play_style: "gone", play_overrides: { history_limit: 3, reply_length: "huge", reminders: null } as never,
    }));
    const [line] = of((await taken(w)).lines, "conversation");
    expect(line).toMatchObject({ persona: null, play_style: "light", play_overrides: { history_limit: 3 }, forked_from: source.id });
  });

  test("a root from before backdrops and ways comes out as it is shown, its opacity held within 0 and 1", async () => {
    const { w, card: id } = await scene();
    const convo = await told(w, id, turns(w, 0));
    await w.data.conversations.setWallpaper(convo, picture("The docks"));
    await w.s.edit(`c/${convo}`, (root) => {
      for (const name of ["backdrop", "backdrop_strength", "play_style", "play_overrides"]) delete root[name];
      root.wallpaper_opacity = 1.4;
    });
    const now = await w.data.conversations.get(convo);
    const [line] = of((await taken(w)).lines, "conversation");
    expect(line).toMatchObject({
      wallpaper: printOf("The docks"), backdrop: "image", backdrop_strength: 1, wallpaper_opacity: 1, play_style: "balanced", play_overrides: null,
    });
    expect([line.backdrop, line.backdrop_strength, line.play_style]).toEqual([now.backdrop, now.backdrop_strength, now.play_style]);
    await w.s.edit(`c/${convo}`, (root) => delete root.wallpaper_opacity);
    expect(of((await taken(w)).lines, "conversation")[0].wallpaper_opacity).toBe(0.25);
  });

  test("three hundred versions of a reply, in leaves and in packs, come out in order with their marks", async () => {
    const { w, card: id } = await scene();
    const versions = Array.from({ length: 301 }, (_, n) => `${n}:`.padEnd(8_000, String.fromCharCode(97 + (n % 26))));
    const cut = { mode: "fixed", length: "long", thought: 0, model_id: null };
    const reply = message(w, 2, {
      variants: versions.slice(0, 298), active_index: 297,
      meta: {
        interrupted: [1, 250], ceiling: { 2: 512, 251: 900 }, cut: { 2: cut, 251: cut }, repeated: { 3: { model_id: null, sent: "3:" } },
        usage: { model: "some/model" },
      },
    });
    const convo = await told(w, id, [...turns(w, 1), reply]);
    for (const n of [298, 299, 300]) {
      await w.story.writeVersion(convo, {
        key: w.kv.id32(), target: { id: reply.id, at: 2, index: n }, continues: false,
        reply: { body: versions[n], ending: { usage: { model: "some/model" } }, atCeiling: false, sent: null, cut: null }, now: NOW,
      });
    }
    // One leaf of a single version at the least, one of several, and no mark left beside the message.
    const kept = (await w.s.value<{ tail: StoredMessage[] }>(`c/${convo}`)).tail.at(-1)!;
    const apart = Object.values(kept.away!).map((indices) => indices.length);
    expect([Math.min(...apart), Math.max(...apart) > 1, kept.meta.repeated]).toEqual([1, true, undefined]);
    const { lines, said } = await taken(w);
    const line = of(lines, "message")[2];
    expect(line.variants).toEqual(versions);
    expect(line).toMatchObject({ id: reply.id, active_index: 300, meta: reply.meta });
    expect(line).not.toHaveProperty("away");
    expect(said.incomplete.conversations).toEqual([]);
  });

  test("a message that names versions apart and holds none shows those that are there", async () => {
    const { w, card: id } = await scene();
    const convo = await told(w, id, [message(w, 0, { variants: ["a", "b", "c"].map((letter) => letter.repeat(90_000)), active_index: 2 })]);
    await w.s.edit<{ tail: Partial<StoredMessage>[] }>(`c/${convo}`, (root) => delete root.tail[0].variants);
    const [line] = of((await taken(w)).lines, "message");
    expect(line.variants).toEqual(["a".repeat(90_000)]);
    expect(line.active_index).toBe(0);
  });

  test("a leaf of versions missing is told, and the rest comes out", async () => {
    const { w, card: id } = await scene();
    const versions = Array.from({ length: 4 }, (_, n) => `${n}:`.padEnd(90_000, "v"));
    const convo = await told(w, id, [...turns(w, 1), message(w, 2, { variants: versions, active_index: 3 })]);
    const [leaf] = await w.s.keys(`v/${convo}/`);
    const lost = Number(Object.keys((await w.s.value<{ v: object }>(leaf)).v)[0]);
    await w.s.drop(leaf);
    const { lines, said } = await taken(await anew(w));
    expect(of(lines, "conversation")[0]).toMatchObject({ incomplete: true, versions_lost: true });
    expect(of(lines, "message").map((m) => m.variants)).toEqual([["Turn 0."], ["Turn 1."], versions.map((v, n) => (n === lost ? "" : v))]);
    expect(said.incomplete).toEqual({ characters: [], conversations: [convo] });
  });

  test("a page missing is told, and the messages after it keep their places", async () => {
    const { w, card: id } = await scene();
    const convo = await told(w, id, turns(w, 4).map((m, n) => ({ ...m, variants: [`${n}:`.padEnd(90_000, "p")] })));
    const pages = await w.s.keys(`m/${convo}/`);
    expect(pages.length).toBeGreaterThan(1);
    await w.s.drop(pages[0]);
    const { lines } = await taken(await anew(w));
    expect(of(lines, "conversation")[0]).toMatchObject({ incomplete: true, versions_lost: false });
    expect(of(lines, "message").map((m) => m.position)).toEqual([2, 3, 4]);
  });

  test("a reply being written is told, and what was already in the story comes out", async () => {
    const { w, card: id } = await scene();
    const convo = await told(w, id, [message(w, 0), message(w, 1, { meta: { unanswered: true } })]);
    const quiet = await told(w, id, turns(w, 0));
    const turn: TurnRecord = {
      client_id: null, mode: "send", reply_id: "r".repeat(32),
      base: { target: null, at: null, index: 0, answering: "u".repeat(32), answering_at: 1 },
      session: null, run_id: "1".repeat(32), stream_id: null, model: "m", names: { char: "Vane", user: "User" },
      cut_at: [], partial: "She looks", beat: 0, page: w.turnRoot.PAGE, window: w.turnRoot.WINDOW(),
    };
    expect(await w.turnRoot.claim(convo, turn)).toEqual({ claimed: true });
    const { lines, said } = await taken(w);
    expect(said.writing).toEqual([convo]);
    expect(of(lines, "conversation").map((c) => c.id).sort()).toEqual([convo, quiet].sort());
    expect(of(lines, "message").filter((m) => m.conversation === convo).map((m) => m.variants)).toEqual([["Turn 0."], ["Turn 1."]]);
    expect(JSON.stringify(lines)).not.toContain("She looks");
  });
});

describe("a memory", () => {
  test("a fact and a summary hold what the format asks of them, with what sets a fact aside", async () => {
    const { w, card: id } = await scene();
    const kept = [
      fact(w, "Plain."),
      fact(w, "Forgotten.", { source: "user", is_pinned: true, forgotten_at: "2026-11-12T11:00:00+00:00" }),
      fact(w, "Out of date.", { outdated_at: 3 }),
      fact(w, "Corrected twice.", { previous_content: "Corrected once.", corrected_at: 4, earlier_corrections: [[2, "Said at first."]] }),
    ];
    const convo = await told(w, id, turns(w, 4), {},
      { facts: kept, rows: [...rows(2), { p: 4, t: 2, k: "" }], position: 4, summary: "They met. They left.", summary_own: "They met." },
      new Map([...texts(2), [4, { text: "They met. They left.", own: "They met." }]]));
    const { lines } = await taken(w);
    expect(of(lines, "conversation")[0].memory).toEqual({ position: 4, summary: "They met. They left.", summary_own: "They met." });
    const unmarked = { kind: "fact", conversation: convo, outdated_at: null, forgotten_at: null, earlier_corrections: [] };
    expect(of(lines, "fact")).toEqual(kept.map((f) => ({ ...unmarked, ...f })));
    expect(of(lines, "summary")).toEqual([
      { kind: "summary", conversation: convo, position: 2, summary: "Told to 2.", typed: 0, own: "" },
      { kind: "summary", conversation: convo, position: 4, summary: "They met. They left.", typed: 2, own: "They met." },
    ]);
  });

  test("a thousand facts, in slices, come out in the order they were added, and every summary with its text", async () => {
    const { w, card: id } = await scene();
    const positions = Array.from({ length: 90 }, (_, n) => n + 1);
    // Out of the order of their positions, which is not the one they were added in.
    const first = facts(w, 1_000).map((f, n) => ({ ...f, source_position: 90 - (n % 90) }));
    const convo = await told(w, id, turns(w, 100), {}, { facts: first, rows: rows(...positions), position: 90 }, texts(...positions));
    const later = facts(w, 20, 1_000);
    await w.memories.changeMemory(convo, async (now) => ({ memory: { ...now, facts: [...now.facts, ...later] } }));
    expect((await w.s.keys(`ff/${convo}/`)).length).toBeGreaterThan(1);
    expect((await w.s.value<StoredMemory>(`f/${convo}`)).facts).toHaveLength(20);
    const { lines } = await taken(w);
    expect(of(lines, "fact").map((f) => f.content)).toEqual([...first, ...later].map((f) => f.content));
    expect(of(lines, "summary").map((s) => [s.position, s.summary])).toEqual(positions.map((p) => [p, `Told to ${p}.`]));
    expect(of(lines, "conversation")[0].incomplete).toBe(false);
  });

  /** A story read to 4, under a summary the person wrote, whose message 2 was rewritten since: its
   *  memory owes it. */
  async function owing(w: Win, character: string) {
    const messages = turns(w, 6);
    const convo = await told(w, character, messages, {}, {
      facts: [fact(w, "Of the first turn."), fact(w, "Of the third.", { source_position: 3 })], rows: [{ p: 4, t: 1, k: "" }], position: 4,
      summary: "Mine.", summary_own: "Mine.",
    }, new Map([[4, { text: "Mine.", own: "Mine." }]]));
    await w.story.edit(convo, messages[2].id, 2, (m) => ({ ...m, variants: ["Rewritten."] }));
    return convo;
  }

  test("one that owes its story what changed settles it first, as the next reply would; one that owes nothing is read once, and nothing is written", async () => {
    const { w, card: id } = await scene();
    const convo = await owing(w, id);
    w.calls.length = 0;
    const { lines } = await taken(w);
    expect(of(lines, "message")[2].variants).toEqual(["Rewritten."]);
    expect(of(lines, "fact").map((f) => f.content)).toEqual(["Of the first turn."]);
    expect(of(lines, "conversation")[0].memory).toEqual({ position: 0, summary: "Mine.", summary_own: "Mine." });
    expect(of(lines, "summary")).toMatchObject([{ position: 0, summary: "Mine.", typed: 2, own: "Mine." }]);
    expect(writes(w).filter((key) => key === `f/${convo}`)).toHaveLength(1);
    w.calls.length = 0;
    expect((await taken(w)).lines).toEqual(lines);
    expect([count(w, "get", /^f\//), writes(w)]).toEqual([1, []]);
  });

  test("a storage too full to be written gives the same export", async () => {
    const { w, card: id } = await scene();
    await owing(w, id);
    const dump = w.store.dump();
    const full = FakeStore.load(dump);
    full.quota = 0;
    const { lines } = await taken(await windowOn(full));
    expect(of(lines, "conversation")[0].memory.position).toBe(0);
    expect(lines).toEqual((await taken(await windowOn(FakeStore.load(dump)))).lines);
  });

  test("one that lacks a text, a slice or its root is told, and what is left comes out", async () => {
    const { w, card: id } = await scene();
    const convo = await told(w, id, turns(w, 4), {}, { facts: facts(w, 100), position: 4, summary: "Told to 4." });
    await w.memories.changeMemory(convo, async (now) => ({
      memory: { ...now, facts: [...now.facts, fact(w, "The last.")], rows: rows(2, 4) }, texts: texts(2, 4),
    }));
    await w.s.drop((await w.s.keys(`fs/${convo}/`))[0]);
    const noText = (await taken(await anew(w))).lines;
    expect(of(noText, "conversation")[0]).toMatchObject({ incomplete: true, versions_lost: false, memory: { summary: "Told to 4." } });
    expect([of(noText, "summary").map((s) => s.position), of(noText, "fact").length]).toEqual([[4], 101]);

    await w.s.drop((await w.s.keys(`ff/${convo}/`))[0]);
    const noSlice = (await taken(await anew(w))).lines;
    expect(of(noSlice, "conversation")[0].incomplete).toBe(true);
    expect(of(noSlice, "fact").map((f) => f.content)).toEqual(["The last."]);

    // It owes its story too: settled on what is left, and nothing is written over what is missing.
    const root = await w.s.value(`f/${convo}`);
    await w.story.edit(convo, of(noSlice, "message")[1].id, 1, (m) => ({ ...m, variants: ["Rewritten."] }));
    const owed = (await taken(await anew(w))).lines;
    expect([of(owed, "conversation")[0].memory.position, of(owed, "fact")]).toEqual([0, []]);
    expect(await w.s.value(`f/${convo}`)).toEqual(root);

    await w.s.drop(`f/${convo}`);
    const { lines: noRoot, said } = await taken(await anew(w));
    expect(of(noRoot, "conversation")[0]).toMatchObject({ incomplete: true, memory: { position: 0, summary: "" } });
    expect(of(noRoot, "message")).toHaveLength(5);
    expect(said.incomplete.conversations).toEqual([convo]);
  });

  test("one another window writes while it is read is read again, not told as missing", async () => {
    const { w: first, card: id } = await scene();
    const convo = await told(first, id, turns(first, 2), {}, { facts: facts(first, 100), position: 2 });
    const other = await anew(first);
    const w = await anew(first);
    let done = false;
    w.hook = async (call, key) => {
      if (done || call !== "get" || !key.startsWith("ff/")) return;
      done = true;
      await other.memories.changeMemory(convo, async (now) => ({ memory: { ...now, facts: now.facts.slice(1) } }));
    };
    const { lines } = await taken(w);
    expect(done).toBe(true);
    expect(of(lines, "conversation")[0].incomplete).toBe(false);
    expect(of(lines, "fact")).toHaveLength(99);
  });
});

describe("a conversation that goes on in another window", () => {
  test("its memory never tells a turn its story does not hold", async () => {
    const { w: first, card: id } = await scene();
    const convo = await told(first, id, turns(first, 2));
    const other = await anew(first);
    const w = await anew(first);
    let done = false;
    w.hook = async (call, key) => {
      if (done || call !== "get" || key !== `f/${convo}`) return;
      done = true;
      const { position, ...next } = message(other, 3);
      await other.story.append(convo, next, next.id);
      await other.memories.changeMemory(convo, async (now) => ({ memory: { ...now, position, facts: [fact(other, "New.", { source_position: position })] } }));
    };
    const { lines } = await taken(w);
    expect(of(lines, "conversation")[0].memory.position).toBe(3);
    expect(of(lines, "message").map((m) => m.position)).toEqual([0, 1, 2, 3]);
  });
});

describe("what a storage written by hand holds", () => {
  test("a date is written in one form: what tells no moment as a fixed one, and a fact forgotten at no date stays forgotten", async () => {
    const { w, card: id } = await scene();
    const persona = await w.data.personas.create({ name: "Alex", description: "", is_default: false });
    await w.s.edit(`per/${persona.id}`, (root) => Object.assign(root, { created_at: "2026-11-12T10:00:00.354102", updated_at: "yesterday" }));
    await w.s.edit(`char/${id}`, (root) => {
      root.created_at = "2026-11-12T10:00:00.999Z";
      delete root.updated_at;
    });
    const convo = await told(w, id, [message(w, 0, { created_at: "2026-11-12T12:00:00+02:00" })], { created_at: "2026-13-45T10:00:00+00:00" },
      { facts: [fact(w, "Forgotten.", { forgotten_at: "" }), fact(w, "In force.")] });
    const { lines } = await taken(w);
    expect(of(lines, "persona")[0]).toMatchObject({ created_at: NOW, updated_at: UNTOLD });
    expect(of(lines, "character")[0]).toMatchObject({ created_at: NOW, updated_at: UNTOLD });
    expect(of(lines, "conversation")[0]).toMatchObject({ id: convo, created_at: UNTOLD, updated_at: NOW });
    expect(of(lines, "message")[0].created_at).toBe(NOW);
    expect(of(lines, "fact").map((f) => f.forgotten_at)).toEqual([UNTOLD, null]);
  });

  test("two messages, facts or summaries under one id or at one place come out as they are shown, each apart", async () => {
    const { w, card: id } = await scene();
    const messages = turns(w, 4).map((m, n) => ({ ...m, variants: [`${n}:`.padEnd(60_000, "p")] }));
    const convo = await told(w, id, messages, {}, { facts: [fact(w, "One."), fact(w, "Two.")], rows: rows(2, 4), position: 4 }, texts(2, 4));
    // A page that starts where the one before it has not ended, and a message copied with its id.
    await w.s.edit<{ pages: { f: number }[]; tail: StoredMessage[] }>(`c/${convo}`, (root) => {
      expect(root.pages.length).toBeGreaterThan(0);
      root.tail.at(-1)!.id = messages[0].id;
      root.pages[0].f += 1;
    });
    await w.s.edit<StoredMemory>(`f/${convo}`, (root) => {
      root.facts[1].id = root.facts[0].id;
      root.rows[0].p = 4;
    });
    const row = (await w.s.value<StoredMemory>(`f/${convo}`)).rows[0];
    await w.s.put(`fs/${convo}/00000004-${row.k}`, { text: "Not gone back to.", own: "" });
    const { lines } = await taken(w);
    const shown = (await w.story.read(convo))!.messages.map((m) => m.content);
    expect(of(lines, "message").map((m) => m.variants[0])).toEqual(shown);
    expect(of(lines, "fact").map((f) => f.content)).toEqual(["One.", "Two."]);
    // The one a cut back to that place would give.
    expect(of(lines, "summary").map((s) => [s.position, s.summary])).toEqual([[4, "Told to 4."]]);
  });

  test("what holds half a character, no name, or a number no field takes is still a line a reader takes", async () => {
    const { w, card: id } = await scene();
    await w.data.characters.update(id, {
      lore_entries: [entry(1)], card: { text: "{}", format: "json", other_text: null, read: { ...card(), lore_entries: [] } },
    });
    const persona = await w.data.personas.create({ name: "Alex", description: "", is_default: false });
    const convo = await told(w, id, turns(w, 1), {}, { facts: [fact(w, "One.")] });
    await w.s.edit(`per/${persona.id}`, (root) => Object.assign(root, { name: "", description: "half \ud83c" }));
    await w.s.edit(`char/${id}`, (root) => {
      Object.assign(root, { name: "n".repeat(300), nickname: "é".repeat(300), creator_notes_multilingual: { "\udf0a": "x" }, character_note_depth: 1e300 });
      Object.assign(root.card as object, { format: "webp" });
    });
    await w.s.edit<{ entries: object[] }>((await w.s.keys(`lore/${id}/`))[0], (slice) => {
      Object.assign(slice.entries[0], { insertion_order: 1e300, origin: 1e300, depth: -1, position: 9, role: "narrator" });
    });
    await w.s.edit<{ tail: Partial<StoredMessage>[] }>(`c/${convo}`, (root) => {
      for (const name of ["variants", "active_index", "meta", "id", "position"] as const) delete root.tail[0][name];
      root.tail[1].meta = { unanswered: { message: "\ud83c" } };
    });
    await w.s.edit<{ facts: object[] }>(`f/${convo}`, (root) => {
      root.facts = [{ content: "Bare.", corrected_at: -4, source_position: -1 }, { content: "Bare too." }];
    });
    const { lines } = await taken(w);
    expect(of(lines, "persona")[0].description).toBe("half \ufffd");
    expect(of(lines, "character")[0]).toMatchObject({
      name: "n".repeat(200), creator_notes_multilingual: { "\ufffd": "x" }, character_note_depth: 4, card: { text: "{}", format: "json" },
      lore_entries: [{ content: "Entry 1.", insertion_order: Number.MAX_SAFE_INTEGER, origin: null, depth: 4, position: 1, role: "system" }],
    });
    expect(of(lines, "message").map((m) => [m.position, m.variants, m.meta])).toEqual([
      [0, [""], {}], [1, ["Turn 1."], { unanswered: { message: "\ufffd" } }],
    ]);
    expect(of(lines, "fact").map((f) => f.content)).toEqual(["Bare.", "Bare too."]);
  });

  test("a root this edition cannot read leaves the others, and is told with the conversations of its card", async () => {
    const { w, card: id } = await scene();
    const persona = await w.data.personas.create({ name: "Alex", description: "", is_default: false });
    const unreadable = await w.data.characters.create(card({ name: "Ana" }));
    const [kept, lost, misnamed] = [await told(w, id, turns(w, 0)), await told(w, id, turns(w, 0)), await told(w, id, turns(w, 1))];
    const orphan = await told(w, unreadable.id, turns(w, 0));
    await w.s.put(`per/${persona.id}`, { id: persona.id });
    await w.s.put(`char/${unreadable.id}`, { id: unreadable.id });
    await w.s.put(`c/${lost}`, { id: lost });
    // A page under a name no key can have.
    await w.s.edit<{ pages: object[]; tail: object[] }>(`c/${misnamed}`, (root) => root.pages.push({ n: "n".repeat(200), f: 0, l: 0, at: NOW }));
    await w.s.put(`f/${kept}`, { facts: 3 });
    const { lines, said } = await taken(w);
    expect(lines.map((l) => l.kind)).toEqual(["settings", "character", "conversation", "message"]);
    expect(of(lines, "conversation")[0]).toMatchObject({ id: kept, incomplete: true });
    expect(said.unread.conversations.sort()).toEqual([lost, misnamed, orphan].sort());
    expect([said.unread.personas, said.unread.characters]).toEqual([[persona.id], [unreadable.id]]);
  });
});

describe("the reading", () => {
  test("each thing is read once, and a card's root twice at the most", async () => {
    const { w, card: id } = await scene({ greeting: "Welcome." });
    await w.data.characters.update(id, { lore_entries: [entry(1)], card: { text: "{}", format: "json", other_text: null, read: { ...card(), lore_entries: [] } } });
    await w.data.characters.uploadAvatar(id, picture("Vane"));
    const convo = await told(w, id, [
      ...turns(w, 1).map((m) => ({ ...m, variants: ["p".repeat(90_000)] })),
      message(w, 2, { variants: ["a", "b", "c", "d"].map((letter) => letter.repeat(90_000)), active_index: 3 }),
    ], {}, { facts: facts(w, 100), rows: rows(2), position: 2 }, texts(2));
    // A version missing has the root read again, and nothing else.
    const [leaf, ...others] = await w.s.keys(`v/${convo}/`);
    expect(others).not.toEqual([]);
    const fresh = await anew(w);
    await fresh.data.settings.get();
    fresh.calls.length = 0;
    await taken(fresh);
    const read = (calls: Win["calls"]) => {
      const times = new Map<string, number>();
      for (const { call, key } of calls) if (call === "get") times.set(key, (times.get(key) ?? 0) + 1);
      return times;
    };
    const first = read(fresh.calls);
    expect(Object.fromEntries([...first].filter(([, n]) => n > 1))).toEqual({ [`char/${id}`]: 2 });
    expect([...first.keys()].map((key) => key.split("/")[0]).sort()).toEqual(
      ["c", "card", "card", "char", "f", "ff", "fs", "lore", "m", "media", "set", ...Array((await w.s.keys(`v/${convo}/`)).length).fill("v")].sort(),
    );
    expect(writes(fresh)).toEqual([]);
    await w.s.drop(leaf);
    fresh.calls.length = 0;
    await taken(fresh);
    expect(Object.fromEntries([...read(fresh.calls)].filter(([, n]) => n > 1))).toEqual({ [`char/${id}`]: 2, [`c/${convo}`]: 2, [leaf]: 2 });
  });

  test("nothing read for an export stays in the page, and what was there does", async () => {
    const { w: writer, card: id } = await scene();
    const convos: string[] = [];
    for (let n = 0; n < 50; n++) {
      const messages = [
        ...turns(writer, 1).map((m) => ({ ...m, variants: ["p".repeat(90_000)] })),
        message(writer, 2, { variants: ["a".repeat(100_000), "b".repeat(150_000)], active_index: 1 }),
      ];
      convos.push(await told(writer, id, messages, {}, { facts: facts(writer, 100), rows: rows(2), position: 2 }, texts(2)));
    }
    // One of them owes its story, and is written as it is read.
    const { messages } = (await writer.story.read(convos[7]))!;
    await writer.story.edit(convos[7], messages[1].id, 1, (m) => ({ ...m, variants: ["q".repeat(90_000)] }));
    const w = await anew(writer);
    /** What the page asks of the storage for each conversation, every page, version, slice and text of it. */
    const asked = async () => {
      w.calls.length = 0;
      const keys: string[][] = [];
      for (const convo of convos) {
        const at = w.calls.length;
        const whole = (await w.story.readWhole(convo))!;
        await w.memories.branched(convo, 2, (await w.memories.readMemory(convo))!.memory, whole.story);
        keys.push(w.calls.slice(at).filter((c) => c.call === "get" && /^(m|v|fs|ff)\//.test(c.key)).map((c) => c.key));
      }
      return keys;
    };
    const opened = convos.splice(1);
    expect((await asked())[0].map((key) => key.split("/")[0]).sort()).toEqual(["ff", "fs", "m", "v"]);
    await taken(w);
    // The one opened before is still held; the others are read whole, as by a page that never saw them.
    expect(await asked()).toEqual([[]]);
    convos.splice(0, 1, ...opened);
    const kinds = (await asked()).map((keys) => keys.map((key) => key.split("/")[0]).sort());
    const memory = kinds[6];
    expect(kinds.filter((_, n) => n !== 6)).toEqual(Array(48).fill(["ff", "fs", "m", "v"]));
    expect(memory.filter((kind) => kind === "m" || kind === "v")).toEqual(["m", "v"]);
  }, 60_000);

  test("a root read for an export is not kept either, and no message is told as one the page knows", async () => {
    const { w: writer, card: id } = await scene();
    const messages = turns(writer, 1);
    const convo = await told(writer, id, messages);
    const w = await anew(writer);
    await taken(w);
    await expect(w.story.locate(messages[0].id)).rejects.toMatchObject({ kind: "not_found" });
    const items = [...(await w.kv.listKeys(`c/${convo}`)), ...(await w.kv.listKeys(`f/${convo}`))];
    w.calls.length = 0;
    for (const item of items) await w.kv.readAt(item);
    expect(w.calls.map((c) => c.key)).toEqual([`c/${convo}`, `f/${convo}`]);
  });

  test("it says how far it is, after each persona, card and conversation", async () => {
    const { w, card: id } = await scene();
    await w.data.personas.create({ name: "Alex", description: "", is_default: false });
    await told(w, id, turns(w, 0));
    await told(w, GONE, turns(w, 0));
    expect((await taken(w)).steps).toEqual([
      { done: 0, total: 4, stage: "personas" }, { done: 1, total: 4, stage: "personas" }, { done: 2, total: 4, stage: "characters" },
      { done: 3, total: 4, stage: "conversations" }, { done: 4, total: 4, stage: "conversations" },
    ]);
  });

  test("the next ones are asked for ahead, a few of them and no more", async () => {
    const { w, card: id } = await scene();
    for (let n = 0; n < 10; n++) await told(w, id, turns(w, 0));
    const read: number[] = [];
    w.calls.length = 0;
    await taken(w, { at: (line) => line.kind === "conversation" && read.push(count(w, "get", /^c\//)) });
    expect(read[0]).toBe(4);
    expect(read.filter((n, k) => n > k + 4)).toEqual([]);
    expect(read.at(-1)).toBe(10);
  });

  test("a signal stops it between two reads, and nothing more is asked for", async () => {
    const { w, card: id } = await scene();
    for (let n = 0; n < 3; n++) await told(w, id, turns(w, 0));
    const stop = new AbortController();
    const why = new Error("Stopped.");
    let asked = 0;
    w.calls.length = 0;
    w.hook = (call, key) => {
      if (call !== "get" || !key.startsWith("c/")) return;
      stop.abort(why);
      asked = w.calls.length;
    };
    const lines: ExportRecord[] = [];
    await expect(taken(w, { signal: stop.signal, at: (line) => lines.push(line) })).rejects.toBe(why);
    expect(lines.map((l) => l.kind)).toEqual(["settings", "character"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(w.calls).toHaveLength(asked);
    // Already stopped, it reads nothing.
    w.calls.length = 0;
    await expect(taken(w, { signal: AbortSignal.abort(why) })).rejects.toBe(why);
    expect(w.calls).toEqual([]);
  });

  test("no answer from the storage stops it: what could not be asked for is never told as missing", async () => {
    const { w, card: id } = await scene();
    await told(w, id, turns(w, 0));
    w.hook = (call, key) => {
      if (call === "get" && key.startsWith("f/")) w.host.failNext("get", "transport");
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const reading = expect(taken(w)).rejects.toMatchObject({ kind: "network" });
      await vi.advanceTimersByTimeAsync(10_000);
      await reading;
    } finally {
      vi.useRealTimers();
    }
  });

  test("the page gets its turn between two conversations", async () => {
    const { w, card: id } = await scene();
    for (let n = 0; n < 5; n++) await told(w, id, turns(w, 0));
    let turn = 0;
    const at: number[] = [];
    const run = { on: true };
    const tick = () => {
      turn++;
      if (run.on) setImmediate(tick);
    };
    setImmediate(tick);
    await taken(w, { at: (line) => line.kind === "conversation" && at.push(turn) });
    run.on = false;
    expect(new Set(at).size).toBe(5);
  });
});

describe("the first line", () => {
  test("it is dated by the server's clock, in the form of the format, and drawn anew for each export", async () => {
    const store = new FakeStore();
    store.ahead = 40 * 86_400_000;
    const w = await windowOn(store);
    const now = store.now();
    const [a, b] = [await w.exporter.header(), await w.exporter.header()];
    expect(firstLine({ ...a, part: 1 })).toBe(true);
    expect(Math.abs(Date.parse(a.created_at) - now)).toBeLessThan(60_000);
    expect(a.export).not.toBe(b.export);
  });

  test("the storage is named once, at the first export, whichever window asks, and every write of the settings keeps its name", async () => {
    const store = new FakeStore();
    const [a, b] = [await windowOn(store), await windowOn(store)];
    const [one, other] = await Promise.all([a.exporter.header(), b.exporter.header()]);
    expect(one.store).toMatch(/^[0-9a-f]{32}$/);
    expect(other.store).toBe(one.store);
    const kept = async () => (await a.s.value<{ store?: string }>("set/app")).store;
    const way = await a.data.ways.copy("light", "Mine");
    const [first, second] = [await a.data.personas.create({ name: "A", description: "", is_default: false }), await a.data.personas.create({ name: "B", description: "", is_default: false })];
    for (const write of [
      () => a.data.settings.update({ global_instructions: "Rain." }),
      () => a.data.ways.update("light", { reply_room: 700 }),
      () => a.data.ways.setDefault(way.id),
      () => a.data.ways.reset("light"),
      () => a.data.ways.remove(way.id),
      () => a.data.personas.update(second.id, { is_default: true }),
      () => a.data.personas.update(second.id, { is_default: false }),
      () => a.data.personas.update(first.id, { is_default: true }),
      () => a.data.personas.remove(first.id),
    ]) {
      await write();
      expect(await kept()).toBe(one.store);
    }
    expect((await b.exporter.header()).store).toBe(one.store);
  });

  test("a storage too full to keep its name has one all the same", async () => {
    const { w } = await scene();
    w.store.quota = 0;
    expect(firstLine({ ...(await w.exporter.header()), part: 1 })).toBe(true);
  });
});
