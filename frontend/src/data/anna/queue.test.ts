import { afterEach, expect, test, vi } from "vitest";
import type { CharacterInput, OriginalCard } from "../types";
import { fakePrepare } from "./fake/media";
import { FakeHost, FakeStore, type Call } from "./fake/store";
import { openWindow } from "./fake/window";
import type { Fields, StoredMessage } from "./story";

// The leaves of a page go out through one line (task 2). Cards and messages now both take it, and
// nothing else holds the two at once: a card's upload must not use up the twenty minutes of a
// message that waited behind it, and the message must not slip in between the card's slices.

type Hook = (call: Call, key: string) => void | Promise<void>;

/** A window, with its own modules and the calls it made. */
async function windowOn(store: FakeStore) {
  vi.doMock("./media", async (real) => ({ ...(await real<object>()), prepare: fakePrepare }));
  const { data, host } = await openWindow(store);
  const story = await import("./story");
  const { keys } = await import("./schema");
  const calls: { call: Call; key: string }[] = [];
  const w = { data, host, story, keys, calls, hook: null as Hook | null };
  host.beforeCall = async (call, key) => {
    calls.push({ call, key });
    await w.hook?.(call, key);
  };
  return w;
}

const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

afterEach(() => vi.useRealTimers());

function card(): CharacterInput {
  return {
    kind: "character", name: "Vane", tagline: "", description: "", personality: "", scenario: "",
    greeting: "", alternate_greetings: [], example_dialogues: "", system_prompt: "",
    post_history_instructions: "", creator_notes: "", tags: [], creator: "", character_version: "",
    nickname: "", character_note: "", character_note_depth: 4, character_note_role: "system",
    creator_notes_multilingual: {}, card_rules: 2,
  };
}

const keptCard = (text: string): OriginalCard => ({
  text, format: "png", other_text: null, read: { ...card(), name: "Read", lore_entries: [] } as OriginalCard["read"],
});

const message = (size: number, letter: string): Omit<StoredMessage, "position"> => ({
  id: letter.repeat(32), role: "user", variants: [letter.repeat(size)], active_index: 0, meta: {},
  created_at: "2026-11-12T10:00:00",
});

test("a card kept whole going up over a slow link and a message appended meanwhile in the same page both land, each with its own twenty minutes", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 10, 12, 10) });
  const store = new FakeStore();
  const w = await windowOn(store);
  const x = "e".repeat(32);
  const owner = "c".repeat(32);
  // A card written by hand: the conversations space does not create stories yet.
  await new FakeHost(store).storage.set({ key: w.keys.character(owner), value: { id: owner, name: "Owner" } });
  const fields: Fields = {
    character_id: owner, persona_id: null, title: "", author_note: "", model: null, client_id: null,
    forked_from: null, wallpaper: null, wallpaper_opacity: 0.25, created_at: "2026-11-12T10:00:00",
    updated_at: "2026-11-12T10:00:00",
  };
  // Two messages of 70 KB: a tail of 140 KB, under the 150 KB that spills it.
  await w.story.create(x, fields, [message(70_000, "a"), message(70_000, "b")].map((m, position) => ({ ...m, position })));

  const added = message(20_000, "f");
  let appended: Promise<unknown> | null = null;
  let asked: Promise<unknown> | null = null;
  w.calls.length = 0;
  w.hook = async (call, key) => {
    if (call !== "set" || !/^(card|lore|m)\//.test(key)) return;
    if (key.startsWith("card/") && appended === null) {
      // The first slice is on its way: the message is sent now, and is not awaited here. It makes
      // the tail spill into a page, which waits for the card's slices to be through the line.
      appended = w.story.append(x, added, added.id);
      asked = new Promise((resolve) => setTimeout(resolve, 0));
    }
    // No slice moves the clock before the message has asked for its page: what the page waits
    // for then counts from the call.
    await asked;
    pass(42_000);
  };
  const made = await w.data.characters.create({ ...card(), card: keptCard("a".repeat(7_000_000)) });
  expect(appended).not.toBeNull();
  const given = await appended!;
  w.hook = null;

  const sets = w.calls.filter((c) => c.call === "set").map((c) => c.key);
  const slices = sets.filter((key) => key.startsWith("card/"));
  const pages = sets.filter((key) => key.startsWith(`m/${x}/`));
  // 28 slices at 42 s each: 19 min 36 s, under the card's twenty minutes, at its first attempt.
  expect(slices).toHaveLength(28);
  expect(new Set(slices).size).toBe(28);
  expect(sets.filter((key) => key === w.keys.character(made.id))).toHaveLength(1);
  // The message's root leaves 20 min 18 s after it was asked, but 42 s after it took the line:
  // it is not given up, and is written once, its page once, after the card's root.
  expect(pages).toHaveLength(1);
  expect(sets.filter((key) => key === w.keys.story(x))).toHaveLength(1);
  expect(sets.indexOf(pages[0])).toBeGreaterThan(sets.indexOf(w.keys.character(made.id)));
  expect(sets.indexOf(pages[0])).toBeGreaterThan(sets.indexOf(slices[27]));

  expect((await w.data.characters.card(made.id))!.text).toBe("a".repeat(7_000_000));
  const read = await w.story.read(x);
  expect(read!.incomplete).toBe(false);
  expect(read!.story.last_position).toBe(2);
  const last = read!.messages.find((m) => m.position === read!.story.last_position)!;
  expect(last.id).toBe(added.id);
  expect(last.variants).toEqual(added.variants);
  expect(given).toMatchObject({ id: added.id, position: 2 });
});
