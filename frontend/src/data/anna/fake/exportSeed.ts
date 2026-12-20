import { vi } from "vitest";
import { newLoreEntry } from "@/lib/loreEntry";
import type { CharacterInput, LoreEntryInput, TurnRequest } from "../../types";
import type { StoredMessage } from "../story";
import { card, windowOn, type Win } from "./exports";
import type { Script } from "./model";
import type { FakeStore } from "./store";

// A storage with something in every field an export has, left there as a person's is: by what the
// interface asks of the edition, the stand-in of the host's models writing what these scripts say.
// The first card, the first conversation and the replies of its first turn are the fullest. Every text
// was written for this.
//
// What nothing the interface asks for leaves there is put by hand:
// - the model of the platform a conversation is set to, which this edition does not let anyone choose;
// - a slice of a lorebook that is lost, and a version of a message: no request loses one;
// - the pictures, whose bytes are kept as they are: what reduces them needs a canvas (`windowOn`).

const START = Date.UTC(2026, 10, 8, 19);
const MINUTE = 60_000;

/** A picture of each type an export may hold, the smallest that are whole. */
const PICTURES = {
  png: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  webp: "UklGRkIAAABXRUJQVlA4IDYAAAAwAgCdASoEAAYAAsBMJYgCdEcAZIACzay6iAD8Pc4P8XIEfzjD6RM374Z8lbsnZkP3LPJAAAA=",
  jpeg: "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAEAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAYEAEAAwEAAAAAAAAAAAAAAAAABUOCwf/EABUBAQEAAAAAAAAAAAAAAAAAAAEC/8QAFhEAAwAAAAAAAAAAAAAAAAAAAAIx/9oADAMBAAIRAxEAPwCZmadcAU1BYf/Z",
};
const pictureOf = (type: keyof typeof PICTURES) =>
  new File([Buffer.from(PICTURES[type], "base64")], `picture.${type}`, { type: `image/${type}` });

/** Names that grow with each one drawn, so that what is listed by its name is listed in the order it
 *  was made in, at every run. */
function namesInOrder() {
  let drawn = 0;
  return vi.spyOn(crypto, "getRandomValues").mockImplementation((into) => {
    const bytes = into as unknown as Uint8Array;
    bytes.fill(0);
    new DataView(bytes.buffer, bytes.byteOffset).setUint32(0, ++drawn);
    return into;
  });
}

const CELLAR: LoreEntryInput = {
  keys: ["cellar", "Keller 🍷"], content: "The cellar floods at every spring tide.", enabled: false, origin: 1, comment: "Cellar",
  constant: true, selective: true, secondary_keys: ["tide"], selective_logic: 3, insertion_order: 50, position: 4, depth: 2, role: "assistant",
  whole_words: false, exclude_recursion: true, prevent_recursion: true,
};
const INN = {
  kind: "scenario", name: "The Tide House", nickname: "the innkeeper", tagline: "An inn that closes with the tide.",
  description: "{{char}} keeps a stone inn at the end of a causeway.\nThe road is under water twice a day.",
  // A choice of the card's, drawn once and for all for each of its conversations.
  personality: "Patient, dry, curious about strangers. Has kept the inn for {{roll::90000}} nights.",
  scenario: "A storm has closed the road until morning.",
  greeting: "*The door sticks, then gives.* Come in, {{user}}. The soup is still warm.",
  alternate_greetings: ["You are late, {{user}}. The tide was not.", "The lamp in the window is for you."],
  example_dialogues: "<START>\n{{user}}: Is the road open?\n{{char}}: Not before the tide goes out.", system_prompt: "Speak as the innkeeper.",
  post_history_instructions: "End on a detail of the room.", creator_notes: "Best played slowly.",
  creator_notes_multilingual: { fr: "À jouer lentement.", de: "Langsam spielen." }, tags: ["inn", "storm"], creator: "The harbour office",
  character_version: "1.2", character_note: "It is late, and raining.", character_note_depth: 2, character_note_role: "user", card_rules: 2,
} satisfies CharacterInput;

const BENCH = "The innkeeper nods toward the bench and sets a bowl down, and then a second one, and";
/** A sentence said over and over, which the edition stops and cuts. */
const LOOP = `The innkeeper counts the keys on their nails, slowly, and looks at the rain against the window for a long moment. ${
  Array.from({ length: 50 }, () => "One is missing. One was never there.").join(" ")}`;
/** A model's answer, one word after the other. */
const wrote = (text: string, over: Partial<Script> = {}): Script => ({ pieces: text.split(/(?<= )/), ...over });

/** The window left open on it. Its clock is an evening of its own, and the real one is back after. */
export async function seedEveryField(store: FakeStore): Promise<Win> {
  const names = namesInOrder();
  vi.useFakeTimers({ now: START });
  try {
    return await seeded(await windowOn(store), store);
  } finally {
    vi.useRealTimers();
    names.mockRestore();
  }
}

async function seeded(w: Win, store: FakeStore): Promise<Win> {
  const { characters, personas, conversations, messages, memories, settings, turns, ways } = w.data;
  /** So many minutes after the first. */
  const at = (minutes: number) => void vi.setSystemTime(START + minutes * MINUTE);

  await settings.update({ global_instructions: "Keep every reply under ten lines.", auto_memory: false });
  const slow = await ways.copy("balanced", "Slow evenings");
  await ways.update(slow.id, {
    history_limit: 40, reply_length: "long", reply_room: 1500, facts_cap: 3000, max_facts: 80, lore_cap: 1200, lore_share: 0.1, passage_cap: 500,
    passage_share: 0.15,
  });
  const all = await ways.copy("maximum", "Everything");
  await ways.update(all.id, {
    history_limit: 0, reply_length: "medium", reply_room: null, facts_cap: null, max_facts: null, lore_cap: null, lore_share: 1, passage_cap: null,
    passage_share: 0,
  });
  await ways.update("balanced", {
    history_limit: 30, reply_length: "short", reply_room: 900, facts_cap: 1500, max_facts: 40, lore_cap: 700, lore_share: 0.05, passage_cap: 1000,
    passage_share: 0.08,
  });
  await ways.update("light", { history_limit: 20, facts_cap: null });
  await ways.setDefault(slow.id);

  at(1);
  const iris = await personas.create({ name: "Iris", description: "A surveyor who maps old harbours.", is_default: false });
  await personas.uploadAvatar(iris.id, pictureOf("png"));
  const tomas = await personas.create({ name: "Tomas", description: "", is_default: true });

  at(2);
  const inn = await characters.create({
    ...INN, lore_entries: [CELLAR, newLoreEntry(["bell"], "The bell rings an hour before high water.")],
    card: {
      text: `${JSON.stringify({ spec: "chara_card_v3", spec_version: "3.0", data: { name: "Tide House" } }, null, 1)}\n`, format: "png",
      other_text: "{\"name\": \"Tide House\"}", read: { ...INN, name: "Tide House", lore_entries: [{ ...CELLAR, enabled: true }] },
    },
  });
  await characters.uploadAvatar(inn.id, pictureOf("webp"));
  at(3);
  await characters.update(inn.id, { is_favorite: true });
  const ferry = await characters.create({
    ...card({ name: "The ferryman", card_rules: 1 }), greeting: "Mind the step, it moves.", lore_entries: [newLoreEntry(["fog"], "Lost with its slice.")],
  });
  await w.s.drop((await w.s.keys(`lore/${ferry.id}/`))[0]);

  // ---- The fullest conversation: a branch of one deleted since, gone on with.

  at(5);
  const before = await conversations.create({ character_id: inn.id, persona_id: tomas.id, model_id: null, opening: 1 });
  const { id } = await messages.branch(before.messages![0].id);
  await conversations.remove(before.id);
  await conversations.setWallpaper(id, pictureOf("jpeg"));
  await conversations.update(id, {
    title: "The night of the storm", author_note: "The wind never stops.", wallpaper_opacity: 0.4, backdrop_strength: 0.6,
    play_overrides: { history_limit: 12, reply_length: "short", reminders: "rich" },
  });
  await w.s.edit(`c/${id}`, (root) => Object.assign(root, { model: "host-model-a" }));

  /** One turn, up to its end. */
  const turn = async (asked: Omit<TurnRequest, "conversation_id">, script: Script) => {
    store.model.queue("run", script);
    await turns.start({ conversation_id: id, ...asked });
    await until(async () => (await w.s.value<{ turn: unknown }>(`t/${id}`)).turn === null);
  };
  /** A pass of the memory over what was said since the last. */
  const pass = async (answer: object) => {
    store.model.queue("complete", { pieces: [JSON.stringify(answer)], firstAfter: 0 });
    let done = false;
    const going = memories.extract(id).finally(() => (done = true));
    await until(() => done);
    return going;
  };
  const counted = (completion: number) => ({ usage: { prompt: 790, completion } });

  at(10);
  await memories.create(id, { content: "Tomas cannot swim.", is_pinned: true });
  await turn({ mode: "send", content: "I hang my coat by the fire.", client_id: "page-1-send-1" },
    wrote("The innkeeper nods toward the far end of the room", { fail: { code: "internal", after: 5 } }));
  await turn({ mode: "regenerate" }, wrote(BENCH, { stop: "maxTokens" }));
  await turn({ mode: "regenerate" }, wrote(LOOP, { stop: "maxTokens" }));
  await turn({ mode: "regenerate" }, wrote("Sit, the bench is dry. *A key turns on its nail behind the counter.*", counted(24)));
  at(20);
  // Two facts of one turn, written in the same second: only their order tells them apart.
  await pass({
    facts: [{ content: "Tomas asked for a key.", turn: 2 }, { content: "The road is open.", turn: 1 }, { content: "The soup was cold.", turn: 2 },
      { content: "A second bowl was set down for someone.", turn: 2 }],
    summary: "Tomas came in soaked.",
  });
  at(21);
  const facts = await memories.list(id);
  await memories.remove(facts.find((f) => f.content === "The soup was cold.")!.id);

  at(30);
  // Ends of lines that are not "\n".
  await turn({ mode: "send", content: "Rain starts.\u2028It beats\u0085against the window, harder than before, and the lamp goes low.", message_mode: "narrate" },
    wrote("The innkeeper turns the lamp up and looks for another candle. The cellar key is yours until the bell. 🔑", counted(22)));
  at(40);
  // The facts are numbered as the model is shown them: the pinned one, then by the turn each is from.
  await pass({ updated_facts: [{ replaces: "F3", content: "Tomas was promised the cellar key." }], summary: "He was promised a key." });
  at(41);
  await conversations.update(id, { summary: "Tomas came in soaked, and was promised a key.", summary_was: (await conversations.get(id)).summary });

  at(50);
  await turn({ mode: "send", content: "I thank the innkeeper, take the key from its nail, and sit down by the fire until the water goes out again." },
    wrote("Then sleep. *The shutters hold, and the water goes on rising outside.* I will wake you when the road is there again.", counted(26)));
  at(60);
  await pass({
    updated_facts: [{ replaces: "F3", content: "Tomas holds the cellar key until the bell." }], obsolete_facts: ["F2"], summary: "He was given the cellar key.",
  });
  at(70);
  await turn({ mode: "send", content: "Please keep the next scene shorter.", message_mode: "ooc", client_id: "page-1-send-4" },
    { pieces: [], stop: "contentFilter" });

  // ---- A branch of it, on a message of the person's; then a conversation that lost a version.

  at(80);
  const theirs = (await conversations.get(id)).messages![1];
  const branch = await messages.branch(theirs.id);
  await conversations.update(branch.id, { persona_id: null, wallpaper_opacity: 1, backdrop_strength: 0, play_style: "balanced" });

  at(90);
  const crossing = await conversations.create({ character_id: ferry.id, persona_id: null, model_id: null, play_style: "balanced" });
  // Typed over a summary that was replaced meanwhile.
  await conversations.update(crossing.id, { persona_id: null, summary: "A crossing in fog.", summary_was: "A crossing." });
  await w.s.edit<{ tail: StoredMessage[] }>(`c/${crossing.id}`, ({ tail }) => {
    tail[0] = { ...tail[0], variants: ["", ...tail[0].variants], active_index: 1, away: { "00000000-0123456789ab": [0] } };
  });
  await w.kv.idle();
  return w;
}

/** Lets the clock run until `done` says so. */
async function until(done: () => boolean | Promise<boolean>): Promise<void> {
  for (let ms = 0; ms < 5 * MINUTE; ms += 100) {
    if (await done()) return;
    await vi.advanceTimersByTimeAsync(100);
  }
  throw new Error("It never came.");
}
