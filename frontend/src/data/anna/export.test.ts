import { describe, expect, test, vi } from "vitest";
import type { ExportRecord } from "../exportFormat";
import { header as firstLine } from "../exportFormat.fixture";
import type { CharacterInput, ExportProgress, LoreEntryInput, OriginalCard } from "../types";
import {
  GONE, NOW, UNTOLD, anew, card, count, entry, fact, facts, message, of, picture, pictureLine, printOf, rows, scene, taken, texts, told, turns,
  windowOn, writes, type Win,
} from "./fake/exports";
import { DataError } from "../errors";
import { Quiet } from "./export";
import { FakeStore } from "./fake/store";
import type { StoredMemory } from "./memories";
import type { StoredMessage } from "./story";
import type { TurnRecord } from "./turnRoot";

// What an export reads of the storage, written there as the interface writes it.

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
        custom: [
          { id: "w1", history_limit: 7 }, { id: "w1", name: "Twice" }, { id: "light", name: "Not mine" }, { name: "No id" }, 3,
          { id: "w2", name: `  🌊${"n".repeat(69)}\u00a0 ` },
        ],
      },
    }));
    const { default_play_style, play_styles } = of((await taken(w)).lines, "settings")[0];
    expect(default_play_style).toBe("balanced");
    expect(play_styles.overrides).toEqual({ light: { reply_room: 700 } });
    // Named by its id where it has no name, as the interface names it.
    const fields = {
      reply_length: "medium", reply_room: 1024, facts_cap: 2000, max_facts: 60, lore_cap: 800, lore_share: null, passage_cap: 1500,
      passage_share: null,
    };
    expect(play_styles.custom).toEqual([
      { id: "w1", name: "w1", history_limit: 7, ...fields },
      // Without the spaces at its ends, and no longer than a name can be there.
      { id: "w2", name: `🌊${"n".repeat(59)}`, history_limit: 24, ...fields },
    ]);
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
    const [alex, vane] = [pictureLine("Alex, from the left"), pictureLine("Vane, at the docks", "image/jpeg")];
    expect(of(lines, "image")).toEqual([alex, vane]);
    expect(of(lines, "persona")[0]).toMatchObject({ name: "Alex", description: "A baker.", avatar: alex.id });
    expect(of(lines, "character")[0].avatar).toBe(vane.id);
    expect(count(w, "get", /^media\//)).toBe(2);
  });

  test("a branch and its source share a picture, written once", async () => {
    const { w, card: id } = await scene({ greeting: "Welcome." });
    const source = await w.data.conversations.create({ character_id: id, persona_id: null, model_id: null });
    await w.data.conversations.setWallpaper(source.id, picture("The docks at night"));
    const branch = await w.data.messages.branch(source.messages![0].id);
    const { lines, said } = await taken(w);
    const name = pictureLine("The docks at night").id;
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
    // Whichever of them is read first, the picture comes before the first line that names it.
    for (const late of [source.id, branch.id]) {
      w.hook = (call, key) => (call === "get" && key === `c/${late}` ? new Promise((resolve) => setTimeout(resolve, 20)) : undefined);
      expect((await taken(w)).lines.filter((l) => l.kind === "image" || l.kind === "conversation").map((l) => l.kind)).toEqual(["image", "conversation", "conversation"]);
    }
    w.hook = null;
    await w.s.drop(`media/${wallpaper.media}`);
    expect((await taken(w)).said.images_missing).toBe(1);
  });

  test("what a picture holds is let go once its line is given: it can weigh as much as the rest of the export", async () => {
    const { w, card: id } = await scene();
    await w.data.characters.uploadAvatar(id, picture("Vane"));
    const { Pictures } = await import("./exportPictures");
    const pictures = new Pictures();
    const { avatar } = await w.s.value<{ avatar: { media: string } }>(`char/${id}`);
    const read = async () => (await pictures.with({ passing: new Map() }, async () => avatar, (stored) => stored))!.picture;
    const given: string[] = [];
    const first = await read();
    const line = pictureLine("Vane");
    expect(first.line).toEqual(line);
    expect(await pictures.give(first, async (l) => void given.push(l.id))).toBe(line.id);
    // Named again, as by the next one it is the portrait of: its name in the file is all that is left of it.
    expect(await read()).toEqual({ name: avatar.media, id: line.id, line: null });
    expect(await pictures.give(await read(), async (l) => void given.push(l.id))).toBe(line.id);
    expect(given).toEqual([line.id]);
  });

  test("that of a thing left out is not held, and is read again for what else names it", async () => {
    const { w, card: id } = await scene();
    await w.data.characters.uploadAvatar(id, picture("Vane"));
    const { Pictures } = await import("./exportPictures");
    const pictures = new Pictures();
    const { avatar } = await w.s.value<{ avatar: { media: string } }>(`char/${id}`);
    const read = async () => (await pictures.with({ passing: new Map() }, async () => avatar, (stored) => stored))!.picture;
    const given: ExportRecord[] = [];
    const give = async (line: ExportRecord) => void given.push(line);
    const reads = () => count(w, "get", /^media\//);
    w.calls.length = 0;
    pictures.leave(await read());
    const again = await read();
    expect([reads(), again.line]).toEqual([2, pictureLine("Vane")]);
    await pictures.give(again, give);
    // In the file by then, it stays there for whoever comes after.
    pictures.leave(await read());
    await pictures.give(await read(), give);
    expect([reads(), given]).toEqual([2, [pictureLine("Vane")]]);
  });

  test("a picture's base64 is padded and has nothing in between, however it is kept, and one that is so is not encoded again", async () => {
    const { w, card: id } = await scene();
    const line = pictureLine("Vanes"); // thirteen bytes, whose base64 is padded
    expect(line.data).toMatch(/cw==$/);
    await w.data.characters.uploadAvatar(id, picture("Vanes"));
    const { avatar } = await w.s.value<{ avatar: { media: string } }>(`char/${id}`);
    const encoded = vi.spyOn(globalThis, "btoa");
    try {
      // No padding, spaces, and bits past the last byte: a browser reads them all as the same bytes.
      for (const [data, times] of [
        [line.data, 0], [line.data.slice(0, -2), 1], [`${line.data.slice(0, 2)} ${line.data.slice(2, 4)}\n${line.data.slice(4)}`, 1],
        [line.data.replace("cw==", "cx=="), 1],
      ] as const) {
        await w.s.put(`media/${avatar.media}`, { type: "image/png", data });
        encoded.mockClear();
        const { lines } = await taken(w);
        expect(of(lines, "image"), data).toEqual([line]);
        expect(encoded, data).toHaveBeenCalledTimes(times);
      }
    } finally {
      encoded.mockRestore();
    }
  });

  test("a picture missing from the storage, or that is none, is null, counted, and the rest comes out", async () => {
    const { w, card: id } = await scene();
    await w.data.characters.uploadAvatar(id, picture("Vane"));
    const other = await w.data.characters.create(card({ name: "Ana" }));
    await w.data.characters.uploadAvatar(other.id, picture("Ana"));
    const avatarOf = async (id: string) => (await w.s.value<{ avatar: { media: string } }>(`char/${id}`)).avatar.media;
    await w.s.drop(`media/${await avatarOf(id)}`);
    // A page, a picture of another type than it says, and one with nothing in it: where the file arrives,
    // each would have it refused whole.
    for (const [type, data] of [["text/html", btoa("<b>")], ["image/webp", pictureLine("Ana").data], ["image/png", btoa("Ana")], ["image/png", ""]]) {
      await w.s.put(`media/${await avatarOf(other.id)}`, { type, data });
      const { lines, said } = await taken(w);
      expect(of(lines, "character").map((c) => [c.avatar, c.incomplete])).toEqual([[null, false], [null, false]]);
      expect(of(lines, "image")).toEqual([]);
      expect(said.images_missing).toBe(2);
    }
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
    expect(lost.said.incomplete).toEqual({ characters: [{ id, name: "Vane" }], conversations: [] });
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
    w.calls.length = 0;
    const { lines, said } = await taken(w);
    expect(count(w, "get", /^c\//)).toBe(1);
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
      wallpaper: pictureLine("The docks").id, backdrop: "image", backdrop_strength: 1, wallpaper_opacity: 1, play_style: "balanced", play_overrides: null,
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
    const convo = await told(w, id, [...turns(w, 1), message(w, 2, { variants: versions, active_index: 3 })], { title: "Night" });
    const [leaf] = await w.s.keys(`v/${convo}/`);
    const lost = Number(Object.keys((await w.s.value<{ v: object }>(leaf)).v)[0]);
    await w.s.drop(leaf);
    const { lines, said } = await taken(await anew(w));
    expect(of(lines, "conversation")[0]).toMatchObject({ incomplete: true, versions_lost: true });
    expect(of(lines, "message").map((m) => m.variants)).toEqual([["Turn 0."], ["Turn 1."], versions.map((v, n) => (n === lost ? "" : v))]);
    expect(said.incomplete).toEqual({ characters: [], conversations: [{ id: convo, title: "Night", character: "Vane" }] });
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
    expect(said.writing).toEqual([{ id: convo, title: "", character: "Vane" }]);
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

  test("one that owes its story what changed is taken back beside it, as the next opening would; in the storage, nothing is written", async () => {
    const { w, card: id } = await scene();
    const convo = await owing(w, id);
    w.calls.length = 0;
    const { lines } = await taken(w);
    expect(of(lines, "message")[2].variants).toEqual(["Rewritten."]);
    expect(of(lines, "fact").map((f) => f.content)).toEqual(["Of the first turn."]);
    expect(of(lines, "conversation")[0].memory).toEqual({ position: 0, summary: "Mine.", summary_own: "Mine." });
    expect(of(lines, "summary")).toMatchObject([{ position: 0, summary: "Mine.", typed: 2, own: "Mine." }]);
    expect([count(w, "get", /^f\//), writes(w)]).toEqual([1, []]);
    // The same as an export of the storage once a reply has settled it there.
    await w.memories.settleOwed(convo, (await w.story.head(convo))!.story);
    expect((await taken(w)).lines).toEqual(lines);
  });

  test("one that has read past the end of its story goes back to it, as the next opening would", async () => {
    const { w, card: id } = await scene();
    const convo = await told(w, id, turns(w, 3), {}, {
      facts: [fact(w, "Of the first turn."), fact(w, "Of the eighth.", { source_position: 8 })], rows: rows(2, 9), position: 9, summary: "Told to 9.",
    }, texts(2, 9));
    const { lines, said } = await taken(w);
    await w.data.conversations.get(convo);
    await w.kv.idle();
    expect((await w.s.value<StoredMemory>(`f/${convo}`)).position).toBe(2);
    expect((await taken(w)).lines).toEqual(lines);
    expect(of(lines, "conversation")[0]).toMatchObject({ memory: { position: 2, summary: "Told to 2." }, incomplete: false });
    expect([of(lines, "fact").length, of(lines, "summary").map((s) => s.position), said.incomplete.conversations]).toEqual([1, [2], []]);
  });

  test("a summary the person typed is kept when a pass lands on a story cut meanwhile, whatever the memory owes", async () => {
    const { w, card: id } = await scene();
    const convo = await told(w, id, turns(w, 13), {}, { rows: rows(8), position: 8, summary: "Told to 8." }, texts(8));
    await w.data.conversations.update(convo, { summary: "Mine.", summary_was: "Told to 8." });
    // While the model reads: an old message put right, and the end of the story cut.
    let done = false;
    w.hook = async (call) => {
      if (done || call !== "complete") return;
      done = true;
      const messages = (await w.data.conversations.get(convo)).messages!;
      await w.data.messages.update(messages[2].id, { content: "Put right." });
      await w.data.messages.removeFrom(messages[9].id);
    };
    w.store.model.queue("complete", { pieces: [JSON.stringify({ facts: [], summary: "And what came after." })], firstAfter: 0 });
    await w.data.memories.extract(convo);
    w.hook = null;
    // The line of the pass, past the end, over theirs.
    expect((await w.s.value<StoredMemory>(`f/${convo}`)).rows.map(({ p, t }) => [p, t])).toEqual([[8, 1], [13, 0]]);
    const { lines } = await taken(await anew(w));
    expect(of(lines, "conversation")[0].memory).toEqual({ position: 0, summary: "Mine.", summary_own: "Mine." });
    expect(of(lines, "summary")).toMatchObject([{ position: 0, summary: "Mine.", typed: 2, own: "Mine." }]);
    expect(of(lines, "conversation")[0].incomplete).toBe(false);
    await w.data.conversations.get(convo);
    await w.kv.idle();
    expect((await w.data.conversations.get(convo)).summary).toBe("Mine.");
  });

  test("a summary the person typed past the end of a story cut since, and changed before it, keeps its line and its text", async () => {
    const { w, card: id } = await scene();
    const at = (p: number) => fact(w, `Of ${p}.`, { source_position: p });
    const convo = await told(w, id, turns(w, 7), {}, {
      facts: [at(3), at(7)], rows: [...rows(4), { p: 9, t: 1, k: "" }], position: 9, summary: "Mine.", summary_own: "Mine.",
    }, new Map([...texts(4), [9, { text: "Mine.", own: "Mine." }]]));
    await w.s.edit(`c/${convo}`, (root) => Object.assign(root, { edits: [{ n: 1, p: 6 }], edit_n: 1 }));
    const fresh = await anew(w);
    const { lines } = await taken(fresh);
    // Back to the line at 4, which is then theirs; then the fact of the turn after the one that changed goes.
    expect(of(lines, "conversation")[0].memory).toEqual({ position: 4, summary: "Mine.", summary_own: "Mine." });
    expect(of(lines, "summary").map((s) => [s.position, s.summary, s.typed, s.own])).toEqual([[4, "Mine.", 2, "Mine."]]);
    expect(of(lines, "fact").map((f) => f.content)).toEqual(["Of 3."]);
    // Changed from its first message, over a line at 0 that is not written yet: nobody asks for it.
    await w.s.edit<StoredMemory>(`f/${convo}`, (root) => void root.rows.shift());
    await w.s.edit(`c/${convo}`, (root) => Object.assign(root, { edits: [{ n: 1, p: 0 }] }));
    fresh.calls.length = 0;
    const first = (await taken(fresh)).lines;
    expect(of(first, "summary").map((s) => [s.position, s.summary])).toEqual([[0, "Mine."]]);
    expect(count(fresh, "get", /^fs\/.*-$/)).toBe(0);
  });

  test("whatever it has read, and whatever its story became, it is in the file as the opening of its conversation leaves it", { timeout: 60_000 }, async () => {
    const { w, card: id } = await scene();
    // Drawn at random, the same at every run (mulberry32).
    let state = 1;
    const next = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    const int = (most: number) => Math.floor(next() * most);
    const chance = (share: number) => next() < share;
    const some = <T>(many: number, make: (n: number) => T) => Array.from({ length: many }, (_, n) => make(n));
    const seen = { past: 0, owing: 0, both: 0 };
    const convos: string[] = [];
    for (let n = 0; n < 400; n++) {
      const last = int(chance(0.2) ? 60 : 14);
      const top = last + (chance(0.5) ? int(8) : 0);
      const positions = [...new Set(some(1 + int(6), () => int(top + 1)))].sort((a, b) => a - b);
      const said = new Map(positions.map((p) => [p, { text: `To ${p}.`, own: chance(0.4) ? `Mine to ${p}.` : "" }]));
      const position = chance(0.9) ? positions.at(-1)! : int(top + 1);
      const edits = chance(0.7) ? [...new Set(some(1 + int(4), () => int(last + 2)))].map((p, i) => ({ n: i + 1, p })) : [];
      const edits_seen = int(edits.length + 1);
      const { text: summary, own: summary_own } = said.get(positions.at(-1)!)!;
      const facts = some(int(8), (i) => {
        const at = int(top + 1);
        return fact(w, `Fact ${i}.`, {
          source_position: at, is_pinned: chance(0.2), source: chance(0.25) ? "user" : "auto",
          ...(chance(0.3) ? { previous_content: `Was ${i}.`, corrected_at: at + int(5), ...(chance(0.4) ? { earlier_corrections: [[at, `First ${i}.`]] } : {}) } : {}),
          ...(chance(0.2) ? { outdated_at: at + int(5) } : {}), ...(chance(0.15) ? { forgotten_at: NOW } : {}),
        });
      });
      const convo = await told(w, id, turns(w, last), {}, {
        facts, rows: positions.map((p) => ({ p, t: chance(0.35) ? 1 + int(2) : 0, k: "" })), position, summary, summary_own, edits_seen,
      }, said);
      if (edits.length) await w.s.edit(`c/${convo}`, (root) => Object.assign(root, { edits, edit_n: edits.length }));
      convos.push(convo);
      const [past, owing] = [position > last, edits.length > edits_seen];
      seen.past += Number(past);
      seen.owing += Number(owing);
      seen.both += Number(past && owing);
    }
    expect(Math.min(seen.past, seen.owing, seen.both)).toBeGreaterThan(30);
    const opened = await windowOn(FakeStore.load(w.store.dump()));
    for (const convo of convos) await opened.data.conversations.get(convo);
    await opened.kv.idle();
    // It is all settled there: what an export then reads is what the openings wrote.
    for (const convo of convos) {
      const { story: root } = (await opened.story.head(convo))!;
      const { memory } = (await opened.memories.readMemory(convo))!;
      expect(await opened.memories.settledBeside(convo, memory, root, root.last_position), convo).toBeUndefined();
    }
    const [file, then] = [(await taken(await anew(w))).lines, (await taken(await anew(opened))).lines];
    const under = (lines: ExportRecord[], convo: string) => lines.filter((l) => ("conversation" in l ? l.conversation : "id" in l && l.id) === convo);
    const apart = convos.filter((convo) => JSON.stringify(under(file, convo)) !== JSON.stringify(under(then, convo)));
    expect(apart.map((convo) => [under(file, convo), under(then, convo)])).toEqual([]);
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

    // It owes its story too: taken back with what is left.
    const root = await w.s.value(`f/${convo}`);
    await w.story.edit(convo, of(noSlice, "message")[1].id, 1, (m) => ({ ...m, variants: ["Rewritten."] }));
    const owed = (await taken(await anew(w))).lines;
    expect([of(owed, "conversation")[0].memory.position, of(owed, "conversation")[0].incomplete, of(owed, "fact")]).toEqual([0, true, []]);
    expect(await w.s.value(`f/${convo}`)).toEqual(root);

    await w.s.drop(`f/${convo}`);
    const { lines: noRoot, said } = await taken(await anew(w));
    expect(of(noRoot, "conversation")[0]).toMatchObject({ incomplete: true, memory: { position: 0, summary: "" } });
    expect(of(noRoot, "message")).toHaveLength(5);
    expect(said.incomplete.conversations.map((c) => c.id)).toEqual([convo]);
  });

  test("one text that is no value is missing, and nothing else with it, whether it owes its story or not", async () => {
    const { w, card: id } = await scene();
    const convo = await told(w, id, turns(w, 6), {}, { rows: rows(1, 2, 5), position: 5, summary: "Told to 5." }, texts(1, 2, 5));
    await w.s.put((await w.s.keys(`fs/${convo}/00000002`))[0], "no object");
    const { lines, said } = await taken(await anew(w));
    expect(of(lines, "summary").map((s) => [s.position, s.summary])).toEqual([[1, "Told to 1."], [5, "Told to 5."]]);
    expect(of(lines, "conversation")[0]).toMatchObject({ incomplete: true, memory: { position: 5, summary: "Told to 5." } });
    expect(said.unread.conversations).toEqual([]);
    // Taken back to before the third turn, to the newest line whose text is there.
    const other = await anew(w);
    await other.data.messages.update((await other.data.conversations.get(convo)).messages![3].id, { content: "Put right." });
    const owing = await taken(await anew(w));
    expect(of(owing.lines, "summary").map((s) => s.position)).toEqual([1]);
    expect(of(owing.lines, "conversation")[0]).toMatchObject({ incomplete: true, memory: { position: 1, summary: "Told to 1." } });
    expect([of(owing.lines, "message").length, owing.said.unread.conversations]).toEqual([7, []]);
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
    // The year 0, which Python's calendar does not have, said so or come to in UTC.
    const early = await w.data.personas.create({ name: "Ana", description: "", is_default: false });
    await w.s.edit(`per/${early.id}`, (root) => Object.assign(root, { created_at: "0000-05-01T10:00:00", updated_at: "0001-01-01T00:00:00+05:00" }));
    await w.s.edit(`char/${id}`, (root) => {
      root.created_at = "2026-11-12T10:00:00.999Z";
      delete root.updated_at;
    });
    const convo = await told(w, id, [message(w, 0, { created_at: "2026-11-12T12:00:00+02:00" })], { created_at: "2026-13-45T10:00:00+00:00" },
      { facts: [fact(w, "Forgotten.", { forgotten_at: "" }), fact(w, "In force.")] });
    const { lines } = await taken(w);
    expect(of(lines, "persona").find((p) => p.name === "Alex")).toMatchObject({ created_at: NOW, updated_at: UNTOLD });
    expect(of(lines, "persona").find((p) => p.name === "Ana")).toMatchObject({ created_at: UNTOLD, updated_at: UNTOLD });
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
    const [kept, lost, misnamed] = [
      await told(w, id, turns(w, 0)), await told(w, id, turns(w, 0), { title: "Lost" }), await told(w, id, turns(w, 1), { title: "Misnamed" }),
    ];
    const orphan = await told(w, unreadable.id, turns(w, 0), { title: "Of Ana" });
    await w.s.put(`per/${persona.id}`, { id: persona.id });
    await w.s.put(`char/${unreadable.id}`, { id: unreadable.id });
    await w.s.put(`c/${lost}`, { id: lost });
    // A page under a name no key can have.
    await w.s.edit<{ pages: object[]; tail: object[] }>(`c/${misnamed}`, (root) => root.pages.push({ n: "n".repeat(200), f: 0, l: 0, at: NOW }));
    await w.s.put(`f/${kept}`, { facts: 3 });
    // One whose line of the listing says nothing, as a root written before it did.
    const unlisted = await told(w, id, turns(w, 0));
    w.store.apply("set", { key: `c/${unlisted}`, value: { id: unlisted } });
    const { lines, said } = await taken(w);
    expect(lines.map((l) => l.kind)).toEqual(["settings", "character", "conversation", "message"]);
    expect(of(lines, "conversation")[0]).toMatchObject({ id: kept, incomplete: true });
    // By what the line of each in the list still says.
    const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : 1);
    expect(said.unread.conversations).toEqual([
      { id: lost, title: "Lost", character: "Vane" }, { id: misnamed, title: "Misnamed", character: "Vane" },
      { id: orphan, title: "Of Ana", character: "" }, { id: unlisted, title: "", character: "" },
    ].sort(byId));
    expect([said.unread.personas, said.unread.characters]).toEqual([[persona.id], [unreadable.id]]);
  });

  test("a root that names more slices than there can be is one that cannot be read, and stops nothing else", async () => {
    const { w, card: id } = await scene();
    const damaged = await w.data.characters.create(card({ name: "Ana" }));
    await w.data.characters.update(damaged.id, { lore_entries: [entry(1)] });
    const [kept, forgetful, under] = [await told(w, id, turns(w, 0)), await told(w, id, turns(w, 1)), await told(w, damaged.id, turns(w, 0))];
    await w.s.edit<{ lore: { count: number } }>(`char/${damaged.id}`, (root) => (root.lore.count = 2 ** 60));
    await w.s.edit<StoredMemory>(`f/${forgetful}`, (root) => (root.sliced = [{ set: "0".repeat(12), count: 2 ** 60 }]));
    const { lines, said } = await taken(w);
    expect(of(lines, "character").map((c) => c.id)).toEqual([id]);
    expect([said.unread.characters, said.unread.conversations.map((c) => c.id)]).toEqual([[damaged.id], [under]]);
    expect(of(lines, "conversation").map((c) => [c.id, c.incomplete]).sort()).toEqual([[kept, false], [forgetful, true]].sort());
    expect(of(lines, "message")).toHaveLength(3);
  });

  test("a conversation whose line of the listing says nothing of its card comes out, unless its card is gone", async () => {
    const { w, card: id } = await scene();
    const [kept, gone] = [await told(w, id, turns(w, 0)), await told(w, GONE, turns(w, 0))];
    for (const key of [`c/${kept}`, `c/${gone}`]) w.store.apply("set", { key, value: await w.s.value(key) });
    const { lines, said } = await taken(w);
    expect(of(lines, "conversation").map((c) => c.id)).toEqual([kept]);
    expect(said.unread.conversations).toEqual([]);
  });

  test("a picture and a summary under names no key can have are missing, and what names them comes out", async () => {
    const { w, card: id } = await scene();
    const convo = await told(w, id, turns(w, 2), {}, { facts: [fact(w, "One.")], rows: rows(1, 2), position: 2 }, texts(1, 2));
    await w.s.edit(`char/${id}`, (root) => Object.assign(root, { avatar: { media: "n".repeat(200) } }));
    await w.s.edit<StoredMemory>(`f/${convo}`, (root) => Object.assign(root.rows[0], { k: "n".repeat(200) }));
    const { lines, said } = await taken(await anew(w));
    expect(of(lines, "character")[0]).toMatchObject({ avatar: null, incomplete: false });
    expect(said.images_missing).toBe(1);
    expect(of(lines, "conversation")[0]).toMatchObject({ id: convo, incomplete: true });
    expect([of(lines, "message").length, of(lines, "fact").length, of(lines, "summary").map((s) => s.position)]).toEqual([3, 1, [2]]);
  });
});

describe("what no line can hold", () => {
  // Each is twice in the line, as it is and as its file gave it.
  const LORE = 30_000;

  test("a card too large for a file is in none, nor its picture, nor its conversations: they are named, and the rest comes out", { timeout: 120_000 }, async () => {
    const w = await windowOn(new FakeStore());
    const small = await w.data.characters.create(card({ name: "Ana" }));
    const lore_entries = Array.from({ length: LORE }, (_, n) => entry(n));
    const fields = { ...card({ name: "Vane" }), lore_entries };
    const large = await w.data.characters.create({ ...fields, card: { text: "{}", format: "json", other_text: null, read: fields } });
    await w.data.characters.uploadAvatar(large.id, picture("Vane"));
    await w.data.characters.uploadAvatar(small.id, picture("Ana"));
    const kept = await told(w, small.id, turns(w, 1), { title: "The quay" });
    const left = await told(w, large.id, turns(w, 1), { title: "The docks" });
    // One whose line of the listing says neither its title nor its card.
    const unnamed = await told(w, large.id, turns(w, 1), { title: "A night" });
    w.store.apply("set", { key: `c/${unnamed}`, value: await w.s.value(`c/${unnamed}`) });
    const fresh = await anew(w);
    const { lines, steps, said } = await taken(fresh);
    expect(of(lines, "character").map((c) => c.id)).toEqual([small.id]);
    expect(of(lines, "conversation").map((c) => c.id)).toEqual([kept]);
    expect(of(lines, "image")).toEqual([pictureLine("Ana")]);
    expect(new Set(of(lines, "message").map((m) => m.conversation))).toEqual(new Set([kept]));
    expect({ ...said.too_large, with_character: [...said.too_large.with_character].sort((a, b) => a.title.localeCompare(b.title)) }).toEqual({
      characters: [{ id: large.id, name: "Vane" }], conversations: [],
      with_character: [{ id: unnamed, title: "A night", character: "Vane" }, { id: left, title: "The docks", character: "Vane" }],
    });
    expect([said.incomplete, said.unread, said.images_missing]).toEqual([
      { characters: [], conversations: [] }, { personas: [], characters: [], conversations: [] }, 0,
    ]);
    expect(steps.at(-1)).toMatchObject({ done: 5, total: 5 });
    // Nothing is asked of a conversation known to stay.
    expect(count(fresh, "get", new RegExp(`/${left}`))).toBe(0);

    // With fewer entries it fits, as the person is told to do.
    const { card: file, ...now } = { ...(await w.data.characters.get(large.id)), card: undefined };
    expect(file).toBeUndefined();
    await w.data.characters.update(large.id, { ...now, lore_entries: lore_entries.slice(0, LORE - 8_000) });
    const then = await taken(await anew(w));
    expect(then.said.too_large).toEqual({ characters: [], conversations: [], with_character: [] });
    expect(of(then.lines, "character")).toHaveLength(2);
    expect(of(then.lines, "conversation")).toHaveLength(3);
  });

  test("a conversation with one message too long is not there in part: it is named, and a branch from before it comes out", { timeout: 120_000 }, async () => {
    const { w, card: id } = await scene();
    const [first, second, third] = turns(w, 2);
    // As long as a version can be, so many times that no part holds them.
    const long = { ...third, variants: ["She waits.", ...Array.from({ length: 340 }, (_, n) => `${n}:`.padEnd(199_000, "p"))] };
    const source = await told(w, id, [first, second, long], { title: "The storm" }, { facts: [fact(w, "One.")] });
    await w.data.conversations.setWallpaper(source, picture("storm"));
    const fresh = await anew(w);
    const { lines, said } = await taken(fresh);
    expect(said.too_large).toEqual({ characters: [], with_character: [], conversations: [{ id: source, title: "The storm", character: "Vane" }] });
    expect(lines.map((line) => line.kind)).toEqual(["settings", "character"]);
    // Some of the branches are read before what they come from, and some after: one picture for them all.
    await w.data.conversations.get(source);
    const branches = [];
    for (let n = 0; n < 4; n++) branches.push((await w.data.messages.branch(second.id)).id);
    const then = await taken(await anew(w));
    expect(then.said.too_large.conversations.map((c) => c.id)).toEqual([source]);
    expect(of(then.lines, "conversation").map((c) => c.id).sort()).toEqual(branches.sort());
    expect(of(then.lines, "message")).toHaveLength(8);
    expect(of(then.lines, "image")).toEqual([pictureLine("storm")]);
    expect(then.said.images_missing).toBe(0);
  });

  test("the backdrop of one left out is held for nobody, and is there for another that has it too", async () => {
    const { w, card: id } = await scene();
    for (let n = 0; n < 8; n++) await told(w, id, turns(w, 1));
    // Read in the order of their keys, a few at a time: the last is asked for long after the first was left.
    const keys = await w.s.keys("c/");
    const [left, last] = [keys[0], keys.at(-1)!];
    await w.data.conversations.setWallpaper(left.slice(2), picture("storm"));
    const { wallpaper } = await w.s.value<{ wallpaper: object }>(left);
    await w.s.edit<{ wallpaper: object }>(last, (root) => (root.wallpaper = wallpaper));
    // Too large by the marks of the versions its last message keeps apart.
    const apart = [1, 2, 3, 4, 5].map((n) => ({ n, name: `0000000${n}-0123456789ab` }));
    await w.s.edit<{ tail: StoredMessage[] }>(left, ({ tail }) => Object.assign(tail.at(-1)!, {
      variants: ["She waits.", ...apart.map(() => "")], away: Object.fromEntries(apart.map(({ n, name }) => [name, [n]])),
    }));
    const { tail } = await w.s.value<{ tail: StoredMessage[] }>(left);
    for (const { n, name } of apart) {
      await w.s.put(`v/${left.slice(2)}/${name}`, { m: tail.at(-1)!.id, v: { [n]: { t: "Again.", k: { cut: Array.from({ length: 125_000 }, () => 1) } } } });
    }
    const fresh = await anew(w);
    const { lines, said } = await taken(fresh);
    expect(said.too_large.conversations.map((c) => `c/${c.id}`)).toEqual([left]);
    expect(of(lines, "image")).toEqual([pictureLine("storm")]);
    expect(of(lines, "conversation").filter((c) => c.wallpaper).map((c) => [`c/${c.id}`, c.wallpaper])).toEqual([[last, pictureLine("storm").id]]);
    expect(said.images_missing).toBe(0);
    expect(count(fresh, "get", /^media\//)).toBe(2);
  });
});

describe("the reading", () => {
  test("each thing is read once, and nothing is written", async () => {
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
    expect(Object.fromEntries([...first].filter(([, n]) => n > 1))).toEqual({});
    expect([...first.keys()].map((key) => key.split("/")[0]).sort()).toEqual(
      ["c", "card", "card", "char", "f", "ff", "fs", "lore", "m", "media", "set", ...Array((await w.s.keys(`v/${convo}/`)).length).fill("v")].sort(),
    );
    expect(writes(fresh)).toEqual([]);
    await w.s.drop(leaf);
    fresh.calls.length = 0;
    await taken(fresh);
    expect(Object.fromEntries([...read(fresh.calls)].filter(([, n]) => n > 1))).toEqual({ [`c/${convo}`]: 2, [leaf]: 2 });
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
    // One of them owes its story a change.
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
    expect(kinds).toEqual(Array.from({ length: 49 }, () => ["ff", "fs", "m", "v"]));
  }, 60_000);

  test("a root read for an export is not kept either, and no message is told as one the page knows", async () => {
    const { w: writer, card: id } = await scene();
    const messages = turns(writer, 1);
    const convo = await told(writer, id, messages);
    const persona = await writer.data.personas.create({ name: "Alex", description: "", is_default: false });
    const w = await anew(writer);
    await taken(w);
    await expect(w.story.locate(messages[0].id)).rejects.toMatchObject({ kind: "not_found" });
    const roots = [`c/${convo}`, `f/${convo}`, `per/${persona.id}`, `char/${id}`];
    const items = (await Promise.all(roots.map((key) => w.kv.listKeys(key)))).flat();
    w.calls.length = 0;
    for (const item of items) await w.kv.readAt(item);
    expect(w.calls.map((c) => c.key)).toEqual(roots);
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

  /** A storage where something is left to ask for under every key, whatever is on the wire. */
  async function full() {
    const { w, card: id } = await scene();
    const huge = (n: number) => Array.from({ length: n }, (_, i) => `${i}:`.padEnd(180_000, "h"));
    for (let n = 0; n < 5; n++) await w.data.personas.create({ name: `P${n}`, description: "", is_default: false });
    for (const { id: persona } of await w.data.personas.list()) await w.data.personas.uploadAvatar(persona, picture(persona));
    await w.data.characters.update(id, {
      lore_entries: huge(8).map((content, n) => entry(n, { content })), creator_notes_multilingual: Object.fromEntries(huge(8).map((text, n) => [`l${n}`, text])),
      alternate_greetings: huge(8), card: { text: huge(8).join(""), format: "json", other_text: null, read: { ...card(), lore_entries: [] } },
    });
    for (let n = 0; n < 5; n++) await w.data.characters.create(card({ name: `C${n}` }));
    for (let n = 0; n < 5; n++) {
      const convo = await told(w, id, [
        ...turns(w, 7).map((m, i) => ({ ...m, variants: [huge(8)[i]] })), message(w, 8, { variants: huge(8), active_index: 7 }),
      ], {}, { facts: facts(w, 100), rows: rows(...Array.from({ length: 60 }, (_, p) => p)) }, texts(...Array.from({ length: 60 }, (_, p) => p)));
      await w.data.conversations.setWallpaper(convo, picture(convo));
    }
    // A second page of each listing, of names that are nobody's.
    for (const under of ["c", "per", "char", "t"]) for (let n = 0; n < 500; n++) w.store.apply("set", { key: `${under}/none-${n}`, value: {} });
    return w.store.dump();
  }

  test("a signal stops it at once wherever it is, with its reason, and nothing more is asked for", { timeout: 60_000 }, async () => {
    const dump = await full();
    const why = new Error("Stopped.");
    for (const stage of [
      "list c/", "list per/", "list char/", "list t/", "get set/", "get per/", "get char/", "get lore/", "get notes/", "get greet/", "get card/",
      "get media/", "get f/", "get ff/", "get fs/", "get c/", "get m/", "get v/",
    ]) {
      const w = await windowOn(FakeStore.load(dump));
      await w.data.settings.get();
      let open!: () => void;
      const closed = new Promise<void>((resolve) => (open = resolve));
      w.hook = async (call, key) => {
        if (`${call} ${key}`.startsWith(stage)) await closed;
      };
      const stop = new AbortController();
      const reading = taken(w, { signal: stop.signal }).then(() => "ended", (error: unknown) => error);
      await vi.waitFor(() => expect(w.calls.some(({ call, key }) => `${call} ${key}`.startsWith(stage)), stage).toBe(true), { interval: 1 });
      await new Promise((resolve) => setTimeout(resolve, 10));
      const asked = w.calls.length;
      stop.abort(why);
      // With no answer to what is on its way.
      expect(await Promise.race([reading, new Promise((resolve) => setTimeout(() => resolve("goes on"), 50))]), stage).toBe(why);
      open();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(w.calls.slice(asked), stage).toEqual([]);
    }
  });

  test("a signal stops it between two lines, and one already stopped reads nothing", async () => {
    const { w, card: id } = await scene();
    await told(w, id, turns(w, 5));
    const why = new Error("Stopped.");
    const stop = new AbortController();
    const given: string[] = [];
    await expect(taken(w, { signal: stop.signal, at: (line) => given.push(line.kind) === 4 && stop.abort(why) })).rejects.toBe(why);
    expect(given).toEqual(["settings", "character", "conversation", "message"]);
    w.calls.length = 0;
    await expect(taken(w, { signal: AbortSignal.abort(why) })).rejects.toBe(why);
    expect(w.calls).toEqual([]);
  });

  test("each line is given once the one before is taken, and one that cannot be taken stops it, with all it had asked for ahead", async () => {
    const { w, card: id } = await scene();
    for (let n = 0; n < 8; n++) await told(w, id, turns(w, 1).map((m) => ({ ...m, variants: ["p".repeat(90_000)] })));
    let taking = 0;
    const most: number[] = [];
    await taken(w, { at: async () => {
      most.push(++taking);
      await new Promise((resolve) => setTimeout(resolve, 1));
      taking--;
    } });
    expect(new Set(most)).toEqual(new Set([1]));
    // The second conversation is waited for while the first is given: its pages are still to ask for.
    const fresh = await anew(w);
    const [, second] = await fresh.s.keys("c/");
    let open!: () => void;
    const closed = new Promise<void>((resolve) => (open = resolve));
    fresh.hook = (call, key) => (call === "get" && key === second ? closed : undefined);
    const full = new Error("No room for it.");
    await expect(taken(fresh, { at: (line) => {
      if (line.kind === "conversation") throw full;
    } })).rejects.toBe(full);
    const asked = fresh.calls.length;
    open();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fresh.calls.slice(asked)).toEqual([]);
  });

  /** `work`, its timers made to run at once. `at.ms`: how long it has been by them, which says nothing of how
   *  fast this machine is: it stands still while the page works and waits for none. */
  async function hurried<T>(at: { ms: number }, work: () => Promise<T>): Promise<T> {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    try {
      let over = false;
      const mine = work().finally(() => (over = true));
      mine.catch(() => {});
      while (!over) {
        if (vi.getTimerCount()) {
          await vi.advanceTimersByTimeAsync(250);
          at.ms += 250;
        }
        // What has no timer, as the turn given to the page, goes on by itself.
        await new Promise((resolve) => setImmediate(resolve));
      }
      return await mine;
    } finally {
      vi.useRealTimers();
    }
  }

  test("a storage that stops answering is waited for, wherever the reading is, and only what is left is asked for", { timeout: 120_000 }, async () => {
    const dump = await full();
    const whole = (await taken(await windowOn(FakeStore.load(dump)))).lines;
    for (const stage of ["get per/", "get media/", "get char/", "get lore/", "get f/", "get fs/", "get c/", "get m/", "get v/"]) {
      for (const code of ["transport", "rate_limited"]) {
        const w = await windowOn(FakeStore.load(dump));
        await w.data.settings.get();
        const at = { ms: 0 };
        let since = Infinity;
        let reached = 0;
        w.hook = (call, key) => {
          // At the third, so that something of that kind was read before.
          if (`${call} ${key}`.startsWith(stage) && ++reached === 3) since = at.ms;
          if (at.ms - since >= 0 && at.ms - since < 120_000) w.host.failNext(call, code);
        };
        const answered: string[] = [];
        w.host.afterCall = (call, key) => void (call === "get" && answered.push(key));
        w.calls.length = 0;
        const { lines, steps } = await hurried(at, () => taken(w));
        expect(lines, stage).toEqual(whole);
        // One wait for all that was being read: two minutes of it, at six tries every eight seconds.
        expect(count(w, "list", /^set\/app/), stage).toBeLessThan(100);
        expect(since, stage).toBeLessThan(Infinity);
        const leaves = answered.filter((key) => /^(media|lore|notes|greet|card|ff|fs|m|v)\//.test(key));
        expect(leaves.length, stage).toBe(new Set(leaves).size);
        // Said while it waits, and no longer once it reads again.
        expect(steps.some(({ waiting }) => waiting), stage).toBe(true);
        expect(steps.at(-1), stage).toEqual({ done: steps.at(-1)!.total, total: steps.at(-1)!.total, stage: "conversations" });
        expect(steps.map(({ done }) => done), stage).toEqual(steps.map(({ done }) => done).sort((a, b) => a - b));
      }
    }
  });

  test("a link lost again and again brings it all, as long as something comes each time", { timeout: 30_000 }, async () => {
    const { w, card: id } = await scene();
    const said = Array.from({ length: 12 }, (_, n) => `${n}:`.padEnd(180_000, "p"));
    await told(w, id, turns(w, 11).map((m, n) => ({ ...m, variants: [said[n]] })));
    const fresh = await anew(w);
    // One page comes, then nothing for ten seconds: more cuts than a thing that never comes is asked for.
    const at = { ms: 0 };
    let until = 0;
    let came = 0;
    fresh.hook = (call, key) => {
      if (at.ms < until) fresh.host.failNext(call, "transport");
      else if (call === "get" && key.startsWith("m/") && ++came) until = at.ms + 10_000;
    };
    const { lines } = await hurried(at, () => taken(fresh));
    expect(of(lines, "message").map((m) => m.variants[0])).toEqual(said);
    expect(came).toBeGreaterThan(5);
  });

  test("one that gives no answer for five minutes stops it: what could not be asked for is never told as missing", async () => {
    const { w, card: id } = await scene();
    await told(w, id, turns(w, 0));
    const at = { ms: 0 };
    let since = Infinity;
    w.hook = (call, key) => {
      if (since === Infinity && key.startsWith("f/")) since = at.ms;
      if (since < Infinity) w.host.failNext(call, "transport");
    };
    await expect(hurried(at, () => taken(w))).rejects.toMatchObject({ kind: "network" });
    expect(at.ms - since).toBeGreaterThan(5 * 60_000);
    expect(at.ms - since).toBeLessThan(6 * 60_000);
  });

  test("a storage that answers all but one thing is not waited for", async () => {
    const { w, card: id } = await scene();
    await told(w, id, turns(w, 0));
    const at = { ms: 0 };
    w.hook = (call, key) => {
      if (call === "get" && key.startsWith("f/")) w.host.failNext("get", "transport");
    };
    await expect(hurried(at, () => taken(w))).rejects.toMatchObject({ kind: "network" });
    expect(at.ms).toBeLessThan(60_000);
  });

  /** Calls left without any answer for `hang` ms, from the first that begins by `start` on, those that begin
   *  so `alone` or all of them, on a page that takes thirty seconds to work out each print; the waits that
   *  were told, as the time each began or ended after that first call. */
  async function silent(w: Win, start: string, hang: number, alone = false, work = (tell: (at: ExportProgress) => void) =>
    w.exporter.collect(() => {}, tell) as Promise<unknown>) {
    const at = { ms: 0 };
    let since = Infinity;
    w.hook = (call, key) => {
      const one = `${call} ${key}`.startsWith(start);
      if (since === Infinity && one) since = at.ms;
      if (at.ms < since || at.ms - since >= hang || (alone && !one)) return;
      return new Promise((resolve) => setTimeout(resolve, hang - (at.ms - since)));
    };
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    let prints = 0;
    const slow = vi.spyOn(crypto.subtle, "digest").mockImplementation(async (...given) => {
      prints++;
      await new Promise((resolve) => setTimeout(resolve, 30_000));
      return digest(...given);
    });
    const waits: [boolean, number][] = [];
    const steps: ExportProgress[] = [];
    try {
      await hurried(at, () => work((step) => {
        steps.push(step);
        if (Boolean(step.waiting) !== (waits.at(-1)?.[0] ?? false)) waits.push([Boolean(step.waiting), at.ms - since]);
      }));
    } finally {
      slow.mockRestore();
    }
    expect(since).toBeLessThan(Infinity);
    expect(prints).toBeGreaterThan(0);
    return { waits, steps };
  }

  test.each(["list c/", "list per/", "list t/", "get set/app", "get per/", "get media/", "get lore/", "get c/", "get m/", "get fs/"])(
    "a storage that says nothing at all, not even no, is told as one waited for, until something comes: %s", { timeout: 30_000 }, async (start) => {
      const { w, card: id } = await scene();
      await w.data.characters.update(id, { lore_entries: [entry(1)] });
      const persona = await w.data.personas.create({ name: "Alex", description: "", is_default: false });
      await w.data.personas.uploadAvatar(persona.id, picture("Alex"));
      await told(w, id, turns(w, 3).map((m) => ({ ...m, variants: ["p".repeat(90_000)] })), {}, { rows: rows(1), position: 1 }, texts(1));
      const dump = w.store.dump();
      // Open already, as it is when a person asks for an export.
      const open = async () => {
        const page = await windowOn(FakeStore.load(dump));
        await page.data.settings.get();
        return page;
      };
      for (const alone of [false, true]) {
        const { waits, steps } = await silent(await open(), start, 60_000, alone);
        expect(waits.map(([on]) => on), JSON.stringify([alone, waits])).toEqual([true, false]);
        const [[, begun], [, over]] = waits;
        expect(begun).toBeGreaterThan(19_000);
        expect(begun).toBeLessThan(23_000);
        expect(over).toBeGreaterThan(59_000);
        expect(over).toBeLessThan(62_000);
        // Nothing is counted before all there is was listed, and then nothing of it changes.
        expect(steps.filter((s) => s.stage === "listing").every((s) => s.done === 0 && s.total === 0)).toBe(true);
        expect(new Set(steps.filter((s) => s.stage !== "listing").map((s) => s.total)).size).toBe(1);
        expect(steps.at(-1)).toEqual({ done: steps.at(-1)!.total, total: steps.at(-1)!.total, stage: "conversations" });
      }
      expect((await silent(await open(), start, 15_000)).waits).toEqual([]);
    });

  test("one that says nothing before the first line is told too", async () => {
    const { w, card: id } = await scene();
    await w.data.characters.uploadAvatar(id, picture("Vane"));
    const { waits, steps } = await silent(w, "set set/app", 60_000, false, (tell) => w.data.backup!.prepare(tell, new AbortController().signal));
    expect(waits.map(([on]) => on)).toEqual([true, false]);
    expect(steps.slice(0, 2)).toEqual([{ done: 0, total: 0, stage: "listing", waiting: true }, { done: 0, total: 0, stage: "listing" }]);
  });

  describe("what is told of calls that go at once", () => {
    /** A call, and how to end it. */
    const call = () => {
      let answer!: (value: string) => void, refuse!: (error: unknown) => void;
      const made = new Promise<string>((ok, no) => [answer, refuse] = [ok, no]);
      made.catch(() => {});
      return { made, answer, refuse };
    };
    /** When each wait was told, and how many timers are left at the end. */
    async function heard(play: (quiet: InstanceType<typeof Quiet>, at: (ms: number) => Promise<void>) => Promise<void>, signal?: AbortSignal) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
      try {
        const told: [boolean, number][] = [];
        const began = Date.now();
        const quiet = new Quiet((on) => told.push([on, Date.now() - began]), signal);
        await play(quiet, (ms) => vi.advanceTimersByTimeAsync(ms - (Date.now() - began)).then(() => {}));
        return { told, timers: vi.getTimerCount() };
      } finally {
        vi.useRealTimers();
      }
    }

    test("a refusal that is an answer begins the count again; one that says there was none does not", async () => {
      for (const [refusal, from] of [[new DataError("Not of its shape.", { kind: "schema" }), 10_000], [new DataError("No answer.", { kind: "network" }), 0]] as const) {
        const { told } = await heard(async (quiet, at) => {
          const [hangs, refused] = [call(), call()];
          void quiet.during(hangs.made);
          quiet.during(refused.made).catch(() => {});
          await at(10_000);
          refused.refuse(refusal);
          await at(40_000);
          hangs.answer("at last");
          await at(41_000);
        });
        expect(told, refusal.kind).toEqual([[true, from + 20_000], [false, 40_000]]);
      }
    });

    test("one that begins after the others ended counts from nothing", async () => {
      const { told } = await heard(async (quiet, at) => {
        const lost = call();
        quiet.during(lost.made).catch(() => {});
        await at(15_000);
        lost.refuse(new DataError("No answer.", { kind: "network" }));
        await at(16_000);
        const next = call();
        void quiet.during(next.made);
        await at(50_000);
        next.answer("at last");
        await at(51_000);
      });
      expect(told).toEqual([[true, 36_000], [false, 50_000]]);
    });

    test("once the export is stopped, a call that still hangs keeps no timer and tells nothing", async () => {
      const stop = new AbortController();
      const { told, timers } = await heard(async (quiet, at) => {
        void quiet.during(call().made);
        await at(5_000);
        stop.abort();
        await at(60_000);
      }, stop.signal);
      expect([told, timers]).toEqual([[], 0]);
    });
  });

  test("a long story whose pages come one by one is not a silence", async () => {
    const { w, card: id } = await scene();
    await told(w, id, turns(w, 11).map((m, n) => ({ ...m, variants: [`${n}:`.padEnd(180_000, "p")] })));
    const fresh = await anew(w);
    // One answer every fifteen seconds, whatever is asked: minutes for this one conversation.
    let last = 0;
    const at = { ms: 0 };
    fresh.hook = (call, key) => {
      if (call !== "get" || !key.startsWith("m/")) return;
      last = Math.max(last, at.ms) + 15_000;
      return new Promise((resolve) => setTimeout(resolve, last - at.ms));
    };
    const steps: ExportProgress[] = [];
    await hurried(at, () => fresh.exporter.collect(() => {}, (step) => void steps.push(step)));
    expect(at.ms).toBeGreaterThan(90_000);
    expect(steps.some((step) => step.waiting)).toBe(false);
  });

  test("a stop is heard at once while it waits, and nothing more is asked for", async () => {
    const { w, card: id } = await scene();
    await told(w, id, turns(w, 0));
    let lost = false;
    w.hook = (call, key) => {
      if ((lost ||= key.startsWith("f/"))) w.host.failNext(call, "transport");
    };
    const why = new Error("Stopped.");
    const stop = new AbortController();
    const steps: (boolean | undefined)[] = [];
    let asked = 0;
    await hurried({ ms: 0 }, async () => {
      await expect(w.exporter.collect(() => {}, ({ waiting }) => {
        steps.push(waiting);
        if (waiting) setTimeout(() => {
          asked = w.calls.length;
          stop.abort(why);
        }, 1_000);
      }, stop.signal)).rejects.toBe(why);
      await new Promise((resolve) => setTimeout(resolve, 60_000));
    });
    expect(asked).toBeGreaterThan(0);
    expect(w.calls).toHaveLength(asked);
    // Nobody is told of the end of a wait nobody has any more.
    expect(steps.at(-1)).toBe(true);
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

  test("a stop while the storage is named is heard at every call: nothing is asked for after it", async () => {
    const why = new Error("Stopped.");
    const first = await windowOn(new FakeStore());
    await first.data.settings.get();
    // A storage with no name yet, whose clock nobody wrote, then one with both; then the first again, its
    // settings changed elsewhere since the page read them, or with no room left.
    const unnamed = first.store.dump();
    await first.exporter.header();
    const elsewhere = (w: Win) => w.s.edit("set/app", (app) => Object.assign(app, { default_persona: GONE }));
    const full = (w: Win) => void (w.store.quota = 0);
    const stopped: string[] = [];
    for (const [dump, then] of [[unnamed, null], [first.store.dump(), null], [unnamed, elsewhere], [unnamed, full]] as const) {
      for (let at = 1; ; at++) {
        const w = await windowOn(FakeStore.load(dump));
        await w.data.settings.get();
        await then?.(w);
        w.calls.length = 0;
        const stop = new AbortController();
        let open!: () => void;
        const answered = new Promise<void>((resolve) => (open = resolve));
        w.hook = async () => {
          if (w.calls.length !== at) return;
          stop.abort(why);
          await answered;
        };
        const said = await w.exporter.header(stop.signal).then(() => "named", (error: unknown) => error);
        if (!stop.signal.aborted) break;
        expect(said).toBe(why);
        const asked = w.calls.map(({ call, key }) => `${call} ${key}`);
        stopped.push(asked.at(-1)!);
        open();
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(w.calls.slice(at), asked.join()).toEqual([]);
      }
    }
    expect([...new Set(stopped)].sort()).toEqual(["get meta/clock", "get set/app", "list meta/", "list meta/clock", "set meta/clock", "set set/app"]);
    const w = await windowOn(FakeStore.load(unnamed));
    await expect(w.exporter.header(AbortSignal.abort(why))).rejects.toBe(why);
    expect(w.calls).toEqual([]);
  });

  test("a storage too full to keep its name has one all the same", async () => {
    const { w } = await scene();
    w.store.quota = 0;
    expect(firstLine({ ...(await w.exporter.header()), part: 1 })).toBe(true);
  });
});
