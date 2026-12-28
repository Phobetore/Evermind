// How a card being written by the assistant is read and how it ends, step for step `_progress`,
// `_new_entries`, `_cleaned`, `_end` and `_check_fits` in backend/app/services/card_assistant.py.
// Failures are given by kind: their words are each edition's.

import { cardFieldsAfter, cleanCardDraft, namesAField, words, type CardDraft, type DraftLoreEntry } from "./cardDraft";
import { fold } from "./excerpt";
import { isRecord, parseLlmJson, partialJson } from "./llmJson";
import { startOf } from "./messageSearch";
import { buildCardPayload, draftedEntry, existingFields } from "./payloads";
import { endedItself, STOPPED_FOR_LENGTH, whyUnwritten } from "./service";
import { pyLower, pyStrip, stripThought } from "./text";
import { estimateTokens } from "./tokens";

/** The fields of a card the model is asked for, in the order the prompt asks for them. */
export const CARD_FIELDS = [
  "name", "tagline", "description", "personality", "scenario", "greeting",
  "alternate_greetings", "example_dialogues", "tags", "lore_entries",
] as const;
export type CardField = (typeof CARD_FIELDS)[number];

// The least room a card is written in: its fields at the lengths the prompt asks for, the lorebook
// aside. A brief that leaves less would come back as a name and little else.
const SMALLEST_CARD = 1024;
// A marker of a card, as {{char}}, whose braces begin no object.
const MARKER = /\{\{[^{}"]*\}\}/g;
// The most of an answer in words that is told: a refusal says why first, and what it offers last.
const SAID_LENGTH = 1500;
// What the estimate of the prompt may miss.
const CONTEXT_MARGIN = 128;

const isField = (key: string): key is CardField => (CARD_FIELDS as readonly string[]).includes(key);

/** What two spellings of one item share: case and the spaces around it do not make another. */
const same = (text: string) => pyLower(pyStrip(text));

const promptTokens = (payload: { system: string; messages: { content?: string | null }[] }) =>
  estimateTokens(payload.system) + payload.messages.reduce((n, m) => n + estimateTokens(m.content || ""), 0);

/** The entries that cover something the lorebook does not: one whose every key the book, or an
 *  entry before it, already has is the same subject written again.
 *
 *  So is one that has any key of the entry the creator is writing, whatever its case and its
 *  accents: that one is seldom finished, and may have a single key where the model gives several. */
function newEntries(entries: DraftLoreEntry[], existing: Record<string, unknown>): DraftLoreEntry[] {
  const book = existing.lore_entries;
  const known = new Set(
    (Array.isArray(book) ? book : []).flatMap((raw) => (isRecord(raw) ? words(raw.keys) : [])).map(same),
  );
  const drafted = new Set(draftedEntry(existing).keys.map(fold).filter(Boolean));
  const fresh: DraftLoreEntry[] = [];
  for (const entry of entries) {
    if (entry.keys.some((key) => drafted.has(fold(key)))) continue;
    const keys = entry.keys.map(same);
    if (!keys.every((key) => known.has(key))) {
      fresh.push(entry);
      for (const key of keys) known.add(key);
    }
  }
  return fresh;
}

/** What a card's answer holds so far. */
export interface CardProgress {
  /** What a card keeps of it, the lorebook's entries that are new to the book alone. */
  cleaned: CardDraft;
  /** The fields complete so far, in the order the model wrote them. */
  fields: CardField[];
  /** Lorebook entries complete so far. */
  lore: number;
  /** The field being written at this moment, if it is one. */
  writing: CardField | null;
}

/** What is kept of the fields read, without the lorebook's entries the card already has. */
function cleanedOf(parsed: Record<string, unknown>, existing: Record<string, unknown>): CardDraft {
  const cleaned = cleanCardDraft(parsed);
  if (cleaned.lore_entries) {
    cleaned.lore_entries = newEntries(cleaned.lore_entries, existing);
    if (!cleaned.lore_entries.length) delete cleaned.lore_entries;
  }
  return cleaned;
}

function progressOf(text: string, existing: Record<string, unknown>): CardProgress & { parsed: Record<string, unknown> } {
  const [parsed, writing] = partialJson(text);
  const cleaned = cleanedOf(parsed, existing);
  return {
    parsed,
    cleaned,
    fields: Object.keys(parsed).filter((k): k is CardField => isField(k) && Object.hasOwn(cleaned, k) && k !== writing),
    lore: cleaned.lore_entries?.length ?? 0,
    writing: writing !== null && isField(writing) ? writing : null,
  };
}

/** What the answer `text` holds so far, of a card whose creator had written `existing`. */
export function cardProgress(text: string, existing: Record<string, unknown>): CardProgress {
  const { cleaned, fields, lore, writing } = progressOf(text, existing);
  return { cleaned, fields, lore, writing };
}

/** A card job's failure, by kind. `said`: the words the model answered with instead of a card. */
export type CardFailure = { kind: string; reason?: string; said?: string; params?: Record<string, number | string> };

/** What a card job gives once it has ended. */
export interface CardEnd {
  /** The card to put in the form, the fields the creator had written over the model's; null when
   *  no field came. */
  draft: Record<string, unknown> | null;
  /** The fields asked for that are not in `draft`, in the order of a card. */
  missing: CardField[];
  /** The answer ended on its own and could not be read whole. */
  unread: boolean;
  failure: CardFailure | null;
}

/** What a model said where a card was asked for, often to refuse, for the person to read: its words,
 *  cut at a length. "" when that is not what its answer is: it holds the sign of a card, an object
 *  begun or a field's name, or it did not end on its own. */
function wordsForACard(text: string, stop: string | null): string {
  const said = pyStrip(stripThought(text));
  if (!endedItself(stop) || said.replace(MARKER, "").includes("{") || namesAField(said)) return "";
  return startOf(said, SAID_LENGTH);
}

/** How a card job ends: from the answer as it came, the model's reasoning and how it stopped,
 *  whether someone stopped it, the failure that ended it, and what the creator had written.
 *
 *  Of an answer that does not read whole, however it ended, what lies past where its reading
 *  stopped is read again from each field's name on, and the field the stop cut is left out, to be
 *  asked for again. Only one that ended on its own is said not to have been read. */
export function cardJobEnd(input: {
  text: string; thought: number; stop_reason: string | null; stopped: boolean;
  error: CardFailure | null; existing: Record<string, unknown>;
}): CardEnd {
  const { text, thought, stop_reason: stop, stopped, error, existing } = input;
  const whole = parseLlmJson(text) !== null;
  let { parsed, cleaned: draft } = progressOf(text, existing);
  if (!whole) {
    const [after, cutOff] = cardFieldsAfter(text);
    const before = Object.entries(parsed).filter(([name]) => name !== cutOff);
    parsed = { ...Object.fromEntries(before), ...after };
    draft = cleanedOf(parsed, existing);
  }
  const wrote = Object.keys(draft).length > 0;
  let failure: CardFailure | null = null;
  if (error !== null) failure = error;
  else if (stopped) failure = null; // what was complete is kept, and nothing went wrong
  else if (!text && thought) failure = { kind: "model_only_thought" };
  else if (!text && whyUnwritten(text, thought, stop)) failure = whyUnwritten(text, thought, stop);
  else if (!wrote && !Object.keys(parsed).length) {
    const said = wordsForACard(text, stop);
    failure = said ? { kind: "model_no_card", said } : { kind: "model_unreadable" };
  }
  else if (!wrote) failure = { kind: "model_empty" };
  // What the creator already wrote is never written over.
  const kept = existingFields(existing);
  const out = wrote ? { ...draft, ...kept } : null;
  // A card whose lorebook has a keyed entry lacks none: asked again, the model would only write the
  // same subjects. An entry with no key is one added in the editor and never filled.
  const book = existing.lore_entries;
  const hasLore = Array.isArray(book) && book.some((raw) => isRecord(raw) && words(raw.keys).length > 0);
  const missing = CARD_FIELDS.filter(
    (f) => !Object.hasOwn(out ?? {}, f) && !Object.hasOwn(kept, f) && !(f === "lore_entries" && hasLore),
  );
  const unread = failure === null && !stopped && !whole && stop !== STOPPED_FOR_LENGTH;
  return { draft: out, missing, unread, failure };
}

export type BriefRefusal = {
  kind: "brief_too_long" | "card_too_long" | "context_too_small";
  params: { needed: number; context: number };
};

/** Whether a brief, with the instructions and the least room a card is written in, fits a context
 *  of `context` tokens; null when it does, or when the context is not known. Refused, it says why:
 *  the instructions and that room alone outgrow it on an empty card and an empty brief
 *  (`context_too_small`, only a larger context helps), or the card's own fields and the entry being
 *  typed do whatever the brief (`card_too_long`), or else the brief does (`brief_too_long`).
 *  `needed` is an estimate, to the hundred above, so that it never reads as fitting. */
export function cardBriefFits(
  connection: { context_size: number | null },
  payload: { system: string; messages: { content?: string | null }[] },
  brief: string,
  existing: Record<string, unknown>,
  kind: string,
): BriefRefusal | null {
  const context = connection.context_size || 0;
  let needed = promptTokens(payload) + SMALLEST_CARD + CONTEXT_MARGIN;
  if (!context || needed <= context) return null;
  const drafted = draftedEntry(existing);
  const holds = Object.keys(existingFields(existing)).length > 0 || drafted.keys.length > 0 || drafted.content !== "";
  const floor = promptTokens(buildCardPayload({ prompt: "", kind, existing: null })) + SMALLEST_CARD + CONTEXT_MARGIN;
  let refused: BriefRefusal["kind"];
  if (floor > context) {
    refused = "context_too_small";
    needed = floor;
  } else if (holds && needed - estimateTokens(pyStrip(brief)) > context) {
    refused = "card_too_long";
  } else {
    refused = "brief_too_long";
  }
  return { kind: refused, params: { needed: Math.ceil(needed / 100) * 100, context } };
}
