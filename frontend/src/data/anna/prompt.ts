/** The prompt of a turn, from what this edition keeps: what a turn reads of a conversation, the
 *  same reading its outlook makes, then the engine's prompt, then that prompt as one turn of a
 *  session of the host; and the pen's, of the same reading. */
import { buildChatPayload, speakingName, type ChatInput, type PromptPayload } from "@/engine/chat";
import type { OutlookStory } from "@/engine/outlook";
import { buildImpersonatePayload } from "@/engine/payloads";
import { penCeiling } from "@/engine/reserve";
import { REMINDER_FIELDS, wayFor, type ReminderFields, type Way } from "@/engine/ways";
import type { CharacterWithLore, Message } from "@/types";
import { DataError } from "../errors";
import type { Asking } from "../types";
import { isId, promptCard } from "./characters";
import { SYSTEM_MAX } from "./host";
import * as kv from "./kv";
import { readLearned, servedBefore } from "./hostModel";
import type { ModelRow } from "./learning";
import { factsOf, memoryDue, readMemory, settleOwed, type StoredMemory } from "./memories";
import { besidePrompt, hostReply, type Limits } from "./model";
import { keys } from "./schema";
import type { App } from "./settings";
import * as story from "./story";

const notFound = () =>
  new DataError("Conversation not found.", { kind: "not_found", resource: "conversation", status: 404 });

const textOf = (value: unknown) => (typeof value === "string" ? value : "");

/** What a turn reads of a conversation, as the server's `prepare` gives it, and what it reads it on. */
export type TurnInputs = Omit<OutlookStory, "messages"> & {
  story: story.Story;
  messages: Message[];
  /** The revision of the story read. */
  revision: number;
  /** A page of the story could not be read: the prompt is made of what could. */
  incomplete: boolean;
  character: CharacterWithLore;
  /** The whole memory, once it owes nothing to the story read. */
  memory: StoredMemory | null;
  /** What the engine reads of the conversation: its id, the seed of its markers, its summary, its
   *  note and its way. */
  conversation: {
    id: string; summary: string; author_note: string;
    play_style: string; play_overrides: story.Played["play_overrides"];
  };
  /** The setting of the automatic memory, as it is kept: off only when it says so. */
  auto_memory: unknown;
};

/** What a prompt reads of the settings root: the instructions for every conversation and the ways. */
function settingsOf(app: App | null): OutlookStory["settings"] {
  const values = app?.values ?? {};
  return {
    global_instructions: typeof values.global_instructions === "string" ? values.global_instructions : "",
    play_styles: values.play_styles as OutlookStory["settings"]["play_styles"],
    default_play_style: Object.hasOwn(values, "default_play_style") ? (values.default_play_style as string | null) : "balanced",
  };
}

/** The way offered to new conversations, which what is asked outside a conversation is given, as
 *  the server's `reply_room(None, …)` reads it. */
export async function wayOffered(asking?: Asking): Promise<Way> {
  return wayFor(null, settingsOf((await kv.readListed<App>(keys.settings, asking))?.value ?? null));
}

/** The persona of that id as a prompt reads it, if it is there. */
async function personaOf(id: string | null, asking?: Asking): Promise<{ id: string; name: string; description: string } | null> {
  if (id === null || !isId(id)) return null;
  const got = await kv.readListed<{ name?: unknown; description?: unknown }>(keys.persona(id), asking);
  return got ? { id, name: textOf(got.value.name), description: textOf(got.value.description) } : null;
}

/** The card and its lorebook as this page last read them, by the etag of the card's root: the
 *  lorebook's slices are only read again once the card was written. */
const cards = new Map<string, { etag: string; card: CharacterWithLore }>();

async function cardOf(id: string, asking?: Asking): Promise<CharacterWithLore | null> {
  if (!isId(id)) return null;
  const line = await kv.listed(keys.character(id), asking);
  if (!line) return null;
  const known = cards.get(id);
  if (known && known.etag === line.etag) return known.card;
  const card = await promptCard(id);
  if (card) cards.set(id, { etag: line.etag, card });
  else cards.delete(id);
  return card;
}

/** Everything a turn reads, at once: the story and its pages, its memory, the settings, then its
 *  card with its lorebook and its persona, or the default one. Each root costs a listing when this
 *  page holds it as it is. A card gone, or marked for deletion, is a conversation not there. A
 *  memory that owes the story read something settles it first: no prompt carries the memory of a
 *  story that is no longer there. One read newer than the story took its changes with it, and owes none. */
export async function readInputs(id: string, asking?: Asking): Promise<TurnInputs> {
  if (!isId(id)) throw notFound();
  const [got, read, app] = await Promise.all([
    story.read(id, asking, { listed: true }),
    readMemory(id, asking, { listed: true }),
    kv.readListed<App>(keys.settings, asking),
  ]);
  if (!got) throw notFound();
  const root = got.story;
  const memory = read && memoryDue(root, read.memory) ? await settleOwed(id, root) : read?.memory ?? null;
  const [character, persona] = await Promise.all([
    cardOf(root.character_id, asking),
    personaOf(root.persona_id, asking).then((found) => found ?? personaOf(app?.value.default_persona ?? null, asking)),
  ]);
  if (!character) throw notFound();
  return {
    story: root,
    messages: got.messages,
    revision: got.revision,
    incomplete: got.incomplete,
    character,
    persona,
    memory,
    memories: factsOf(id, memory),
    lore_entries: character.lore_entries,
    settings: settingsOf(app?.value ?? null),
    conversation: { id, summary: textOf(memory?.summary), author_note: textOf(root.author_note), ...story.wayOf(root) },
    auto_memory: app?.value.values?.auto_memory,
  };
}

/** The two names a reply is cut and trimmed on: the character's, as the card says it, and the
 *  persona's, or "User". */
export function names(inputs: Pick<TurnInputs, "character" | "persona">): { char: string; user: string } {
  return { char: speakingName(inputs.character), user: inputs.persona?.name || "User" };
}

/** What the engine is given, as the server's `run_turn` gives it: the inputs read, the story the
 *  turn sends, the connection, the way's length, history and reminders. No passage and no score
 *  of relevance: this edition has no search of meaning. */
export function chatInput(
  inputs: TurnInputs, history: ChatInput["messages"], a: { connection: ChatInput["connection"]; way: Way; fold?: boolean; continuing?: boolean },
): ChatInput {
  const reminders = Object.fromEntries(REMINDER_FIELDS.map((key) => [key, a.way[key]])) as unknown as ReminderFields;
  return {
    character: inputs.character,
    persona: inputs.persona,
    conversation: inputs.conversation,
    messages: history,
    connection: a.connection,
    global_instructions: inputs.settings.global_instructions || "",
    memories: inputs.memories,
    lore_entries: inputs.lore_entries,
    reply_length: a.way.reply_length,
    // More of a reply is told the most it may add, by the way's length.
    continuing: a.continuing ?? false,
    history_limit: a.way.history_limit,
    relevance_scores: null,
    retrieved_passages: null,
    fold_leading_assistant: a.fold ?? false,
    reminders,
    // The facts sent are kept with the reply, by their ids, for the panel to mark them.
    fact_ids: true,
  };
}

/** The prompt of a turn under the conversation's way, with what the host's model is given: the
 *  max tokens the turn sends, those it is asked again with when more is refused for its price, the room
 *  the prompt kept for the reply and the ratio it was counted at. `limits`: what the model asked reads and
 *  writes at most, the same for each ask of a turn. `learned`: what the model's replies taught, null for
 *  one never measured. */
export function turnPrompt(
  inputs: TurnInputs, history: ChatInput["messages"], limits: Limits, learned: ModelRow | null = null, how: { fold?: boolean; continuing?: boolean } = {},
): { payload: PromptPayload; sent: number; bounded: number; reserve: number; ratio: number | null; way: Way } {
  const way = wayFor(inputs.conversation, inputs.settings);
  const { sent, bounded, connection } = hostReply(way.reply_room, learned, limits);
  const payload = buildChatPayload(chatInput(inputs, history, { connection, way, ...how }));
  const whole = { system: payload.system, messages: [...payload.messages, { content: payload.post_history }] };
  const beside = (ceiling: number) => besidePrompt(ceiling, connection.max_tokens, whole, limits.window);
  return {
    payload, sent: beside(sent), bounded: beside(bounded), reserve: connection.max_tokens, ratio: connection.token_ratio, way,
  };
}

/** What the host's model of a story's next turn, asked of `asked`, was taught: the model it was last
 *  served, as its replies say, and what was learned of it. `guess`: that of the model asked for, read on its
 *  own: started with the reading of the story, as it is most often the one served. */
export async function learnedFor(
  messages: readonly Message[], asked: string, guess: Promise<ModelRow | null> | null = null,
): Promise<{ served: string; learned: ModelRow | null }> {
  const served = servedBefore(messages, asked);
  return { served, learned: await (served === asked && guess ? guess : readLearned(served)) };
}

/** The pen's prompt after what is typed (`draft`), and its ceilings: the one it is sent (`room`), and the one it is asked
 *  again with when more is refused for its price (`again`). The budget and the story are those of a reply; what the pen
 *  may write is its own room (`own`), but for a model known to reason, which is given a reply's. */
export function penAsk(inputs: TurnInputs, learned: ModelRow | null, limits: Limits, draft = ""): {
  payload: ReturnType<typeof buildImpersonatePayload>; room: number; again: number; own: boolean;
} {
  const way = wayFor(inputs.conversation, inputs.settings);
  const { sent, bounded, connection } = hostReply(way.reply_room, learned, limits);
  const payload = buildImpersonatePayload({
    character: inputs.character, persona: inputs.persona, conversation: inputs.conversation,
    messages: inputs.messages, connection, history_limit: way.history_limit, draft,
  });
  const beside = (ceiling: number) => besidePrompt(ceiling, connection.max_tokens, payload, limits.window);
  const roomOf = (ceiling: number) => penCeiling({ max_tokens: ceiling, reasons: learned?.reasons })!;
  const room = roomOf(beside(sent));
  return { payload, room, again: roomOf(beside(bounded)), own: room !== beside(sent) };
}

/** The heading of the story in a session's system prompt: a session holds one turn, so the turns
 *  before it go there, written out. */
export const STORY_HEADING = "### CONVERSATION SO FAR (oldest first)";
/** The turn a session is sent when the story does not end on the person's message: the host
 *  refuses a turn with nothing in it. */
export const CARRY_ON = "Continue the story from where it stops.";

/** What the host refuses in a system prompt, measured: written with a look-alike of `<` there, and
 *  only there, the content of a turn taking them as they are. The length does not change. */
const neutralized = (text: string) => text.replace(/<(?=\/?system|safety)/gi, "‹");

/** At most `most` UTF-16 units of `text`, never half a character. */
function cutWhole(text: string, most: number): string {
  if (text.length <= most) return text;
  const code = text.charCodeAt(most - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? most - 1 : most);
}

/** A prompt as one turn of a session: the system prompt, then the story before the person's last
 *  message written out under its heading, `Name: text`; the content of the turn is that message,
 *  then what the engine says after the story. Past SYSTEM_MAX, the story's newest turns leave the
 *  system prompt from its end and open the content, in their order: nothing is dropped, only the
 *  line between the two moves. A first block alone too long is cut at a whole character, its rest
 *  opening the content. */
export function sessionPrompt(
  payload: Pick<PromptPayload, "system" | "messages" | "post_history">, who: { char: string; user: string },
): { system: string; content: string } {
  const turns = payload.messages;
  const lastIsTheirs = turns.length > 0 && turns[turns.length - 1].role === "user";
  const before = lastIsTheirs ? turns.slice(0, -1) : turns;
  const said = (turn: { role: string; content: string }) =>
    turn.role === "user" ? `${who.user}: ${turn.content}` : turn.role === "assistant" ? `${who.char}: ${turn.content}` : turn.content;
  const blocks = [payload.system, ...(before.length ? [STORY_HEADING, ...before.map(said)] : [])];
  const turn = [lastIsTheirs ? turns[turns.length - 1].content : CARRY_ON, payload.post_history]
    .filter((part) => part !== "").join("\n\n");
  // The longest start of whole blocks that fits.
  let kept = 0;
  let length = -2;
  while (kept < blocks.length && length + 2 + blocks[kept].length <= SYSTEM_MAX) {
    length += 2 + blocks[kept].length;
    kept++;
  }
  if (kept === blocks.length) return { system: neutralized(blocks.join("\n\n")), content: turn };
  if (kept > 0) {
    return { system: neutralized(blocks.slice(0, kept).join("\n\n")), content: [...blocks.slice(kept), turn].join("\n\n") };
  }
  const head = cutWhole(blocks[0], SYSTEM_MAX);
  const rest = [blocks[0].slice(head.length), ...blocks.slice(1)].join("\n\n");
  return { system: neutralized(head), content: `${rest}\n\n${turn}` };
}
