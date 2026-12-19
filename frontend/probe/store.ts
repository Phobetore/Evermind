/** What the probe does to the app's storage as a whole: fills it through the edition's own modules,
 *  the way a person who has played for months would have, and empties it. */
import { readCardJson } from "@/lib/cards/read";
import { stamp } from "@/data/anna/characters";
import { connect } from "@/data/anna/host";
import { data } from "@/data/anna/index";
import { id32, inBatches } from "@/data/anna/kv";
import * as story from "@/data/anna/story";
import type { CharacterInput } from "@/data/types";
import { listAll } from "./log";

/** What the timings are read on: a home page of 20 cards then of 150, a list of 200 conversations,
 *  one card holding 30 of them, a story of 2,000 messages, and a card file of 7 MB. */
export const FABRIC = {
  first: 20, cards: 150, conversations: 200, onOneCard: 30, messages: 2_000, bigCardBytes: 7 * 1024 * 1024,
};
export type Fabric = typeof FABRIC;

/** The names the timings find what Fabricate made by. */
export const LARGE = "Probe large card";
export const LONG = "Probe long story";
/** Each lorebook entry of the large card: well under what one slice of a lorebook takes. */
const ENTRY_CHARS = 100_000;

const card = (name: string): CharacterInput => ({
  kind: "character", name, tagline: "", description: `${name}, made by the probe.`, personality: "", scenario: "",
  greeting: "Hello.", alternate_greetings: [], example_dialogues: "", system_prompt: "", post_history_instructions: "",
  creator_notes: "", tags: [], creator: "", character_version: "", nickname: "", character_note: "",
  character_note_depth: 4, character_note_role: "system", creator_notes_multilingual: {}, card_rules: 2,
});

/** A card file in JSON of at least `bytes`, its weight in its lorebook, as large cards have it. */
export function largeCardText(bytes: number): string {
  const entries: object[] = [];
  const text = () => JSON.stringify({
    spec: "chara_card_v2", spec_version: "2.0",
    data: {
      name: LARGE, description: "", personality: "", scenario: "", first_mes: "Hello.", mes_example: "",
      creator_notes: "", system_prompt: "", post_history_instructions: "", alternate_greetings: [], tags: [],
      creator: "", character_version: "", extensions: {}, character_book: { entries },
    },
  });
  while (new TextEncoder().encode(text()).length < bytes) {
    const n = entries.length;
    entries.push({
      id: n, keys: [`probe${n}`], content: String.fromCharCode(97 + (n % 26)).repeat(ENTRY_CHARS), enabled: true,
      insertion_order: n, case_sensitive: false, constant: false, extensions: {},
    });
  }
  return text();
}

async function cardsUpTo(count: number): Promise<string[]> {
  const ours = (await data.characters.list()).filter((c) => c.name !== LARGE);
  for (let n = ours.length; n < count; n++) ours.push(await data.characters.create(card(`Probe card ${n + 1}`)));
  return ours.map((c) => c.id);
}

/** `first`: the cards of a small home page. `rest`: the others, the conversations, the long story and
 *  the large card. Each made only when not there yet: pressed again, it adds nothing. */
export async function fabricate(stage: "first" | "rest", sizes: Fabric = FABRIC): Promise<Record<string, unknown>> {
  if (stage === "first") return { cards: (await cardsUpTo(sizes.first)).length };
  const cards = await cardsUpTo(sizes.cards);
  const conversations = await data.conversations.list();
  // The first card holds its own number of them, the others share the rest.
  for (let n = conversations.length; n < sizes.conversations; n++) {
    const on = n < sizes.onOneCard ? cards[0] : cards[1 + ((n - sizes.onOneCard) % (cards.length - 1))];
    conversations.push(await data.conversations.create({ character_id: on, persona_id: null, model_id: null }));
  }
  let long = conversations.find((c) => c.title === LONG);
  if (!long) long = await data.conversations.update(conversations[conversations.length - 1].id, { title: LONG });
  const told = (await data.conversations.get(long.id)).messages?.length ?? 0;
  for (let n = told; n < sizes.messages; n++) {
    const id = id32();
    await story.append(long.id, {
      id, role: n % 2 ? "assistant" : "user", variants: [`Message ${n + 1} of the probe's long story.`],
      active_index: 0, meta: {}, created_at: stamp(),
    }, id);
  }
  if (!(await data.characters.list()).some((c) => c.name === LARGE)) {
    const text = largeCardText(sizes.bigCardBytes);
    const read = readCardJson(JSON.parse(text), text, "json");
    if (!read) throw new Error("The large card did not read as a card.");
    await data.characters.create({ ...read.character, card: { ...read.original, read: read.character } });
  }
  return { cards: cards.length, conversations: conversations.length, messages: sizes.messages, cardBytes: sizes.bigCardBytes };
}

/** Every key of the app's storage deleted: the edition's, and the probe's own. Listed again until none
 *  is left, a few times at most. */
export async function empty(): Promise<{ removed: number; left: number }> {
  const { storage } = await connect();
  let removed = 0;
  for (let round = 0; round < 3; round++) {
    const keys = (await listAll(storage, "")).map((item) => item.key);
    if (keys.length === 0) return { removed, left: 0 };
    await inBatches(keys.map((key) => () => storage.delete({ key }).catch(() => undefined)));
    removed += keys.length;
  }
  return { removed, left: (await listAll(storage, "")).length };
}
