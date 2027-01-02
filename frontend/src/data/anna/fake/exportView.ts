import { createHash } from "node:crypto";
import type { PromptPayload } from "@/engine/chat";
import { buildExtractionPayload } from "@/engine/payloads";
import type { Message, PlayOverrides } from "@/types";
import { HOST_WINDOW } from "../model";
import type { Win } from "./exports";

// What this edition gives the interface of a storage, asked of the source every screen asks, and what
// it keeps that no screen shows. A self-hosted Evermind that imported the same storage gives the same,
// but for what backend/tests/test_import_round_trip.py names.

/** What the person says next, to which the prompts of each conversation answer. */
const SAID = "I look at the door, then at the road behind it.";

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** A picture, by its type and the SHA-256 of its bytes. */
function pictureAt(address: string): string {
  const [, type, data] = /^data:([^;,]+);base64,(.*)$/.exec(address)!;
  return `${type} ${createHash("sha256").update(Buffer.from(data, "base64")).digest("hex")}`;
}

/** The value with each id said by the path of what it names, and each picture by its bytes. */
function told(value: unknown, paths: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string") return paths.get(value) ?? (value.startsWith("data:") ? pictureAt(value) : value);
  if (Array.isArray(value)) return value.map((inner) => told(inner, paths));
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, told(inner, paths)]));
}

/** What the model is asked of a conversation once the person has said `SAID`: its next reply, the same
 *  rereading two messages only, so that what it has to be reminded of is too, and the pass of its
 *  memory. For a model nothing was learned of, as an AI just added at home is. `seed`: the id its card's
 *  random choices are drawn by. */
async function asked(w: Win, id: string, seed: string) {
  const [{ readInputs, turnPrompt }, { passWindow }, { inForce, factOrder, forgottenOf }] = await Promise.all([
    import("../prompt"), import("../pass"), import("../memories"),
  ]);
  const inputs = await readInputs(id);
  const memory = inputs.memory!;
  const history: Message[] = [...inputs.messages, {
    id: "", conversation_id: id, role: "user", content: SAID, variants: [SAID], active_index: 0,
    position: inputs.story.last_position + 1, meta: {}, created_at: "",
  }];
  const reply = (over: PlayOverrides): PromptPayload => {
    const { play_overrides: own, ...conversation } = inputs.conversation;
    return turnPrompt({ ...inputs, conversation: { ...conversation, id: seed, play_overrides: { ...own, ...over } } }, history, { window: HOST_WINDOW, output: null }).payload;
  };
  const pass = buildExtractionPayload({
    character: inputs.character, persona: inputs.persona,
    conversation: { summary: memory.summary, summary_own: memory.summary_own, memory_position: memory.position },
    messages: passWindow(history, null, 0), memories: memory.facts.filter(inForce).sort(factOrder), forgotten: forgottenOf(memory.facts),
  });
  return { said: SAID, reply: reply({}), rereading_two: reply({ history_limit: 2 }), memory_pass: pass!.payload };
}

/** `idIn`: what the file calls each id. */
export async function viewOf(w: Win, idIn: (id: string) => string) {
  const { characters, personas, conversations, memories, settings, ways } = w.data;
  const paths = new Map<string, string>();
  const name = (id: string, path: string) => {
    if ([...paths.values()].includes(path)) throw new Error(`Two things are called ${path}.`);
    paths.set(id, path);
    return path;
  };
  const view = {
    settings: await settings.get(), ways: await ways.list(), personas: await personas.list(),
    // Without the name of a whole portrait, which is one of this storage's own and of nothing a person sees.
    tiles: (await characters.tiles()).map((tile) => ({ ...tile, portrait: undefined })),
    list: await conversations.list(), characters: {} as Json, files: {} as Json, conversations: {} as Json, facts: {} as Json,
    forgotten: {} as Json, memory: {} as Json, asked: {} as Json,
  };
  for (const way of view.ways.ways) if (!way.built_in) name(way.id, `way:${way.name}`);
  for (const persona of view.personas) name(persona.id, `persona:${persona.name}`);
  for (const { id, name: called } of view.tiles) {
    const path = name(id, `character:${called}`);
    const card = await characters.get(id);
    card.lore_entries.forEach((entry, rank) => name(entry.id, `${path}/entry:${rank}`));
    view.characters[path] = card;
    view.files[path] = await characters.card(id);
  }
  for (const { id, title, character } of view.list) {
    const path = name(id, `conversation:${title || `with ${character!.name}`}`);
    const shown = await conversations.get(id);
    const whole = (await w.story.readWhole(id))!;
    view.conversations[path] = {
      ...shown,
      // Of the writes of this storage, which are those of no other.
      revision: null,
      messages: shown.messages!.map((message, n) => {
        name(message.id, `${path}/message:${message.position}`);
        // With the versions kept apart, which a screen asks for one by one, and their marks.
        const { variants, meta: { context: _, ...marks } } = w.story.shown(whole.messages[n], id);
        void _;
        return { ...message, variants, meta: { ...marks, ...("context" in message.meta ? { context: message.meta.context } : {}) } };
      }),
    };
    view.facts[path] = await memories.list(id);
    view.forgotten[path] = await memories.forgotten!(id);
    const { memory } = (await w.memories.readMemory(id))!;
    const texts = await w.memories.textsOf(id, memory.rows);
    for (const fact of memory.facts) name(fact.id, `${path}/fact:${fact.content}`);
    view.memory[path] = {
      position: memory.position, summary: memory.summary, summary_own: memory.summary_own,
      facts: memory.facts,
      summaries: memory.rows.map((row) => ({ position: row.p, typed: row.t, summary: texts.get(row)?.text, own: texts.get(row)?.own })),
    };
    view.asked[path] = await asked(w, id, idIn(id));
  }
  return told(view, paths) as typeof view;
}
