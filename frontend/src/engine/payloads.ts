// The prompts that are not a chat turn's, step for step backend/app/prompting/payloads.py:
// ghost-writing the player's next message, extracting and consolidating the memory, and
// drafting a card. Like the Python, none of it checks what it is given: a position is a
// number, a message has a role, a fact a content.

import { LIST_FIELDS, TEXT_FIELDS, words } from "./cardDraft";
import {
  activeContent,
  buildChatPayload,
  isOutOfCharacter,
  speakingName,
  type ChatInput,
  type PromptCharacter,
  type PromptMessage,
  type PromptPayload,
  type PromptPersona,
} from "./chat";
import {
  CARD_ASSISTANT_PROMPT,
  IMPERSONATE_PROMPT,
  MEMORY_CONSOLIDATION_PROMPT,
  MEMORY_EXTRACTION_PROMPT,
} from "./defaults";
import { isRecord } from "./llmJson";
import { substitute } from "./macros";
import { EARLIER_WORDS, MAX_TURNS_PER_RUN, factLabels, isMovable, summaryBlocks } from "./memoryChanges";
import { pyRstrip, pyStrip, pyWords, textOf } from "./text";

// Python's card prompt reads `words` here: so does the engine's door.
export { words };

export const MIN_FACTS_TO_CONSOLIDATE = 8; // fewer than this and merging them is not worth a call
export const NEWEST_GROUPS_KEPT = 2; // the facts of the newest passes still tell of what is close at hand
export const MIN_GROUP_FACTS = 3; // a pass's facts are worth merging among themselves from three on

const CARD_FIELDS: readonly string[] = [...TEXT_FIELDS, ...LIST_FIELDS];

/** A payload that is not a chat turn's reports nothing: Python leaves its stats empty. */
type PlainPayload = PromptPayload<Record<string, never>>;

const plain = (system: string, messages: PlainPayload["messages"], stop: string[]): PlainPayload => ({
  system,
  messages,
  stop,
  post_history: "",
  stats: {},
});

/** What the ghostwriter reads: the chat, without its memory, which it has no use for, and what the
 *  player has typed of the message. */
export type ImpersonateInput = Pick<
  ChatInput,
  "character" | "persona" | "conversation" | "messages" | "connection" | "history_limit"
> & { draft?: string | null };

// What the player has typed in the box is the start of the message, kept as it is: the pen
// writes what comes after it.
export const PEN_BEGUN =
  "{{user}} has already begun this message, and their words stay as they are: «{draft}». " +
  "Write only what comes after them, continuing their sentence if it is unfinished.";

/** The prompt that ghost-writes the player's next message, from the same recent messages a
 * reply reads: the older ones are the story's summary's to tell, as they are for a reply.
 * `draft`, what the player has typed of it; blank, the prompt is the one it always was. */
export function buildImpersonatePayload(input: ImpersonateInput): PlainPayload {
  // Only these seven: a fact given along would take room from the turns in the chat payload.
  const { character, persona, conversation, messages, connection, history_limit, draft } = input;
  const charName = speakingName(character);
  const userName = persona?.name || "User";
  // Without what the card says to the character among the turns: the player's pen reads no
  // reminder meant for the character.
  const base = buildChatPayload({
    character,
    persona,
    conversation,
    messages,
    connection,
    insertions: false,
    history_limit,
  });

  const contextBits: string[] = [];
  if (persona?.description) contextBits.push(`ABOUT ${userName}: ${persona.description}`);
  if (conversation?.summary) contextBits.push(`STORY SO FAR: ${conversation.summary}`);
  let system = substitute(IMPERSONATE_PROMPT, charName, userName);
  if (contextBits.length) system += "\n\n" + contextBits.join("\n\n");
  const begun = pyStrip(draft ?? "");
  if (begun) {
    // The names put in the sentence, never in the words typed, which go as they are.
    const [before, after] = PEN_BEGUN.split("{draft}").map((part) => substitute(part, charName, userName));
    system += "\n\n" + before + begun + after;
  }

  // Flip roles: the character's turns become "user", the player's become
  // "assistant", so the model naturally continues as the player.
  const flipped = base.messages.map((m) => ({
    role: m.role === "assistant" ? "user" : "assistant",
    content: m.content,
  }));
  return plain(system, flipped, [`\n${charName}:`]);
}

export interface ExtractionMessage extends PromptMessage {
  position: number;
}

export interface ExtractionInput<M extends ExtractionMessage = ExtractionMessage> {
  character: PromptCharacter;
  persona: PromptPersona | null;
  conversation: { summary?: string | null; summary_own?: string | null; memory_position?: number | null };
  messages: readonly M[];
  memories: readonly ExtractionFact[];
  /** What the person forgot, the newest first. */
  forgotten?: readonly { content: string }[] | null;
}

/** A fact as a pass is given it. Only the content is sure to be there. */
export interface ExtractionFact {
  id?: string;
  content: string;
  source_position?: unknown;
  source?: string | null;
  is_pinned?: boolean | null;
}

export const MAX_FORGOTTEN_SHOWN = 12; // what the person took out that a pass is told not to write again
const FORGOTTEN_WORDS = 25; // of each, enough to know it by
const DRAFT_TOLD = 300; // characters of an entry being written with no keyword: enough to know its subject

/** A fact as a pass reads it, `F12 t24: ...`: its label, the turn it tells of, and
 *  whether it is the person's, which the pass may not touch. Short, as it is paid for
 *  on every fact. */
function recordedLine(label: string, memory: ExtractionFact): string {
  const marks = [label];
  const position = memory.source_position;
  const written = (memory.source || "auto") !== "auto";
  // A fact added by hand is at 0, which is no turn it tells of.
  if (typeof position === "number" && Number.isInteger(position) && !(written && position === 0)) {
    marks.push(`t${position}`);
  }
  if (memory.is_pinned || written) marks.push("(player)");
  return `${marks.join(" ")}: ${memory.content}`;
}

/** The start of a text, enough to know it by: a long one would cost its whole length. */
function firstWords(text: string): string {
  const words = pyWords(String(text));
  return words.slice(0, FORGOTTEN_WORDS).join(" ") + (words.length > FORGOTTEN_WORDS ? " …" : "");
}

/** The summary as a pass reads it, and the line that asks for the answer. A pass only
 *  adds to it; a long one comes in three parts, and the pass is asked to shorten the
 *  middle one. */
function storySoFar(conversation: ExtractionInput["conversation"]): [string, string] {
  const blocks = summaryBlocks(conversation.summary, conversation.summary_own);
  if (!blocks.earlier.length) {
    return [`STORY SO FAR:\n${conversation.summary || "(empty)"}`, "Reply with the JSON now."];
  }
  const parts = blocks.own ? [`STORY SO FAR, written by the player, keep as is:\n${blocks.own}`] : [];
  parts.push(`STORY SO FAR, earlier, shorten this:\n${blocks.earlier.join("\n\n")}`);
  parts.push(`STORY SO FAR, latest:\n${blocks.latest.join("\n\n")}`);
  // Named, with its size and the size wanted: the JSON the prompt shows has no "earlier",
  // and a model that copies its shape leaves the start as long as it was.
  const words = blocks.earlier.reduce((sum, paragraph) => sum + pyWords(paragraph).length, 0);
  return [
    parts.join("\n\n"),
    'Reply with the JSON now, with one more key, "earlier": the part marked "earlier, shorten ' +
      `this" (${words} words), rewritten in at most ${EARLIER_WORDS} words.`,
  ];
}

/** The prompt that reads the turns since the last pass for new facts and the summary's
 *  next paragraph, and those turns, the newest last: the caller marks the last one's position as read.
 *  Null when there is no turn since, or none in character.
 *
 *  Each fact is given with the label of `factLabels`, by which the answer names it. What
 *  the person forgot is listed for the pass not to write again.
 *
 *  A memory position of 0 means nothing was read, so the first turn is one to read,
 *  unless it is the greeting, which is the card's and not the story's. */
export function buildExtractionPayload<M extends ExtractionMessage>(
  input: ExtractionInput<M>,
): { payload: PlainPayload; turns: M[] } | null {
  const { character, persona, conversation, messages, memories, forgotten } = input;
  const charName = speakingName(character);
  const userName = persona?.name || "User";
  const memoryPosition = conversation.memory_position || 0;

  const unread = (message: M) =>
    message.position > memoryPosition ||
    (memoryPosition === 0 && message.position === 0 && !message.meta?.greeting);

  const turns = messages.filter(unread).slice(-MAX_TURNS_PER_RUN);
  // What the player said out of character is for the next reply, not a line of the
  // story; it still comes back with the turns, which it is one of.
  const newTurns = turns.filter((m) => !isOutOfCharacter(m));
  if (!newTurns.length) return null;

  const labels = Object.keys(factLabels(memories));
  const factsBlock = memories.map((m, i) => recordedLine(labels[i], m)).join("\n") || "(none yet)";
  const removed = (forgotten ?? []).slice(0, MAX_FORGOTTEN_SHOWN).map((m) => firstWords(m.content));
  const removedBlock = removed.length
    ? "REMOVED BY THE PLAYER:\n" + removed.map((text) => `- ${text}`).join("\n") + "\n\n"
    : "";
  const turnsBlock = newTurns
    .map(
      (m) =>
        `${m.role === "user" ? userName : charName} (turn ${m.position}): ` +
        substitute(activeContent(m), charName, userName),
    )
    .join("\n\n");

  const [story, ask] = storySoFar(conversation);
  const payload = plain(
    substitute(MEMORY_EXTRACTION_PROMPT, charName, userName),
    [
      {
        role: "user",
        content:
          `${story}\n\n` +
          `FACTS ALREADY RECORDED:\n${factsBlock}\n\n` +
          removedBlock +
          `NEWEST TURNS:\n${turnsBlock}\n\n` +
          ask,
      },
    ],
    [],
  );
  return { payload, turns };
}

/** A fact as Condense may be given it: the model's own, in force. */
export interface CondensedFact extends ExtractionFact {
  id: string;
  source_position: number;
  source: string;
  is_pinned: boolean;
  corrected_at?: number | null;
}

/** The facts of one pass that Condense is given, between the turns it read. */
export interface ConsolidationGroup<F extends CondensedFact = CondensedFact> {
  group: number;
  first: number;
  last: number;
  facts: F[];
}

/** The facts Condense is given, by the pass that wrote them, oldest first: those of
 *  `memories` that the model may merge, whose turn is after one pass's position
 *  (`passes`, as the summary rows hold them) and up to the next one's. A fact a pass
 *  corrected is left as it is, for a cut to undo the correction. The groups of the
 *  `NEWEST_GROUPS_KEPT` newest passes, and those of fewer than `MIN_GROUP_FACTS` facts,
 *  are not given. Numbered from 1. */
export function consolidationGroups<F extends CondensedFact>(
  memories: readonly F[],
  passes: readonly number[],
): ConsolidationGroup<F>[] {
  const bounds = [...new Set(passes)].sort((a, b) => a - b);
  const byPass = new Map<number, F[]>();
  for (const memory of memories) {
    if (!isMovable(memory) || (memory.corrected_at !== undefined && memory.corrected_at !== null)) continue;
    const found = bounds.findIndex((bound) => bound >= memory.source_position);
    const index = found === -1 ? bounds.length : found;
    byPass.set(index, [...(byPass.get(index) ?? []), memory]);
  }
  const groups: ConsolidationGroup<F>[] = [];
  for (let index = 0; index < bounds.length - NEWEST_GROUPS_KEPT; index++) {
    const facts = byPass.get(index) ?? [];
    if (facts.length >= MIN_GROUP_FACTS) {
      groups.push({
        group: groups.length + 1,
        first: index ? bounds[index - 1] + 1 : 0,
        last: bounds[index],
        facts,
      });
    }
  }
  return groups;
}

export interface ConsolidationInput {
  character: PromptCharacter;
  persona: PromptPersona | null;
  groups: readonly { group: number; first: number; last: number; facts: readonly ExtractionFact[] }[];
}

/** The prompt that merges the facts of each group among themselves. Each fact is given
 *  as a pass reads it, with the label of `factLabels` over the facts of all the groups,
 *  by which the answer names a fact that a newer one makes false. */
export function buildConsolidationPayload(input: ConsolidationInput): PlainPayload {
  const { character, persona, groups } = input;
  const charName = speakingName(character);
  const userName = persona?.name || "User";
  const facts = groups.flatMap((group) => group.facts);
  const labels = Object.keys(factLabels(facts));
  let next = 0;
  const blocks = groups.map(
    (group) =>
      `GROUP ${group.group} (turns ${group.first}\u2013${group.last}):\n` +
      group.facts.map((m) => recordedLine(labels[next++], m)).join("\n"),
  );
  return plain(
    substitute(MEMORY_CONSOLIDATION_PROMPT, charName, userName),
    [{ role: "user", content: "FACTS TO CONSOLIDATE:\n\n" + blocks.join("\n\n") + "\n\nReply with the JSON now." }],
    [],
  );
}

/** What the creator has already written, among the fields a card draft fills. */
export function existingFields(existing: Record<string, unknown> | null): Record<string, unknown> {
  const filled: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(existing ?? {})) {
    const holds = typeof value === "string" ? value !== "" : Array.isArray(value) && value.length > 0;
    if (holds && CARD_FIELDS.includes(key)) filled[key] = value;
  }
  return filled;
}

/** How Python's `json.dumps` writes a number that `JSON.parse` read. A fraction is written
 *  the same in both but for the small ones, which Python gives an exponent from 1e-5 on,
 *  of two digits at least, where JavaScript waits for 1e-7. A whole number cannot be told
 *  apart from the float Python would write as `1.0` or, from 1e16 on, as `1.5e+16`, and one
 *  past 2^53 has been rounded. A card's fields are strings, so no card prompt holds a number. */
function pyNumber(n: number): string {
  if (!Number.isFinite(n)) return Number.isNaN(n) ? "NaN" : n > 0 ? "Infinity" : "-Infinity";
  const [digits, exponent] = n.toExponential().split("e");
  const power = Number(exponent);
  return power >= -4 ? String(n) : `${digits}e-${String(-power).padStart(2, "0")}`;
}

/** Python's `json.dumps(value, ensure_ascii=False, indent=2)`: `JSON.stringify(value, null, 2)`
 *  but for the numbers. Still not the same: an object key that reads as an integer, which
 *  JavaScript puts first, and a lone surrogate, which JavaScript escapes and Python writes as
 *  it is. A case could record them, but a card's fields are strings or lists of strings, so
 *  none of this reaches a card prompt and no case holds it. */
function pyJsonDumps(value: unknown, depth = 0): string {
  const inner = " ".repeat(2 * (depth + 1));
  const outer = " ".repeat(2 * depth);
  if (typeof value === "number") return pyNumber(value);
  if (Array.isArray(value)) {
    if (!value.length) return "[]";
    return `[\n${value.map((item) => inner + pyJsonDumps(item, depth + 1)).join(",\n")}\n${outer}]`;
  }
  if (isRecord(value)) {
    const members = Object.entries(value).map(
      ([key, item]) => `${inner}${JSON.stringify(key)}: ${pyJsonDumps(item, depth + 1)}`,
    );
    return members.length ? `{\n${members.join(",\n")}\n${outer}}` : "{}";
  }
  return JSON.stringify(value);
}

export interface CardInput {
  prompt: string;
  kind: string;
  existing: Record<string, unknown> | null;
}

/** The lorebook entry the creator is writing and has not added: its keywords and its content,
 *  either of which may not be there yet. */
export function draftedEntry(existing: Record<string, unknown> | null): { keys: string[]; content: string } {
  const draft = existing?.lore_draft;
  return isRecord(draft) ? { keys: words(draft.keys), content: textOf(draft.content) } : { keys: [], content: "" };
}

/** What the card prompt says of an entry being written with no keyword: its first characters,
 *  enough to know its subject, and a mark where they are cut. A long draft sent whole would weigh
 *  on every call of the assistant. Counted as Python counts them: an emoji is one, and is never
 *  cut in half. */
function draftTold(content: string): string {
  const characters = Array.from(content);
  if (characters.length <= DRAFT_TOLD) return content;
  return pyRstrip(characters.slice(0, DRAFT_TOLD).join("")) + "\u2026";
}

/** The prompt that turns a creator's brief into a card draft. An entry of the lorebook is told
 *  by its keywords, and so is the one being written; while that one has none, by the start of its
 *  content. */
export function buildCardPayload(input: CardInput): PlainPayload {
  const { prompt, kind, existing } = input;
  const kindLine =
    kind === "scenario"
      ? "The card is a SCENARIO (the AI narrates the world and plays every character except the player)."
      : "The card is a CHARACTER (the AI embodies one person the player talks to).";
  const filled = existingFields(existing);
  const parts = [`${kindLine}\n\nCREATOR'S BRIEF:\n${pyStrip(prompt)}`];
  if (Object.keys(filled).length) {
    parts.push("EXISTING FIELDS (keep their content, fill the rest):\n" + pyJsonDumps(filled));
  }

  // A lorebook, or an entry, that is not what it should be holds no keyword.
  const entries = existing?.lore_entries;
  const knownKeys = (Array.isArray(entries) ? entries : []).flatMap((raw) =>
    isRecord(raw) ? words(raw.keys) : [],
  );
  const drafted = draftedEntry(existing);
  knownKeys.push(...drafted.keys);
  if (knownKeys.length) {
    // A Set keeps each keyword where it was first seen, as `dict.fromkeys` does.
    parts.push("EXISTING LOREBOOK KEYWORDS (cover other subjects):\n" + [...new Set(knownKeys)].join(", "));
  }
  if (drafted.content && !drafted.keys.length) {
    parts.push("LOREBOOK ENTRY BEING WRITTEN, WITH NO KEYWORD YET (cover other subjects):\n" + draftTold(drafted.content));
  }

  parts.push("Reply with the JSON now.");
  return plain(CARD_ASSISTANT_PROMPT, [{ role: "user", content: parts.join("\n\n") }], []);
}
