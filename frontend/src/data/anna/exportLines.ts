/** The lines of an export file, each made of what was read of one thing (docs/EXPORT-FORMAT.md). A
 *  reader refuses the whole file for one line it cannot take: what a root written by hand, or before
 *  a field existed, holds out of its bounds is written as the interface shows it. */
import { BUILT_IN, everyWay, FIELDS, wayOf, type PlayStyles } from "@/engine/ways";
import { isWritable, pyStrip } from "@/engine/text";
import type { CharacterWithLore, PlayOverrides, Way } from "@/types";
import {
  atMost, isTaken, PLAIN_MAX,
  type ExportCharacter, type ExportConversation, type ExportFact, type ExportLoreEntry, type ExportMessage, type ExportPersona,
  type ExportReading, type ExportRecord, type ExportSettings, type ExportSummary, type ExportWay, type ExportWayFields,
} from "../exportFormat";
import type { CardCharacter, LoreEntryInput, StoredCard } from "../types";
import { entryOf, shownCard, type CardRoot } from "./characters";
import type { Line as SummaryText, Row, StoredFact, StoredMemory } from "./memories";
import type { PersonaRoot } from "./personas";
import { backdropOf, shown, wayOf as playedBy, type Story, type StoredMessage } from "./story";
import { overridesField } from "./ways";
import { wellFormed } from "./whole";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const textOf = (value: unknown) => (typeof value === "string" ? value : "");
/** A whole number from 0, as every position is. */
const countOf = (value: unknown, otherwise = 0) => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : otherwise);
const countOrNull = (value: unknown) => (value === null || value === undefined ? null : countOf(value));

/** A name of at least one character, `most` at the most. */
const named = (name: string, otherwise: string, most = 200) => [...(name || otherwise)].slice(0, most).join("");

/** From the year 1 on: the calendar of a self-hosted Evermind has no year 0. */
const DATE = /^(?!0000)(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d+)?(Z|[+-]\d\d:\d\d)?$/;
/** What a date that tells no moment is written as: always the same, so that an item which has one
 *  keeps its print from one export to the next. */
const UNTOLD = "1970-01-01T00:00:00+00:00";

/** A date in the one form of the format. The platform's clock writes UTC without naming it. */
export function moment(value: unknown): string {
  const told = DATE.exec(textOf(value));
  const ms = told ? Date.parse(`${told[1]}${told[2] ?? "Z"}`) : NaN;
  const out = Number.isNaN(ms) ? UNTOLD : `${new Date(ms).toISOString().slice(0, 19)}+00:00`;
  return DATE.test(out) ? out : UNTOLD;
}

/** The value with U+FFFD for each half of a character, as what a model writes is kept (whole.ts):
 *  no database can hold one, and the file would be refused whole. */
export function writable<T>(value: T): T {
  if (typeof value === "string") return (isWritable(value) ? value : wellFormed(value)) as T;
  if (Array.isArray(value)) return value.map(writable) as T;
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([name, inner]) => [writable(name), writable(inner)])) as T;
}

/** Whether a reader takes the line of this. Written out to know it only when its texts are long enough for
 *  it to matter: few are. */
export function fits(record: ExportRecord): boolean {
  if (atMost(record) <= PLAIN_MAX) return true;
  try {
    const json = JSON.stringify(writable(record));
    return isTaken(record.kind, json, new TextEncoder().encode(json).length);
  } catch (error) {
    // A browser holds no text past some 500 million characters.
    if (error instanceof RangeError) return false;
    throw error;
  }
}

/** The id as it is kept, or another for one that is empty or that `used` holds already: no two lines
 *  of a kind have the same. `spare` is the same at each export. */
function once(used: Set<string>, id: unknown, spare: string): string {
  const own = textOf(id);
  const given = own && !used.has(own) ? own : spare;
  used.add(given);
  return given;
}

// ---- The settings.

const wayFields = (way: Way): ExportWayFields => ({
  history_limit: way.history_limit, reply_length: way.reply_length, reply_room: way.reply_room, facts_cap: way.facts_cap,
  max_facts: way.max_facts, lore_cap: way.lore_cap, lore_share: way.lore_share, passage_cap: way.passage_cap,
  passage_share: way.passage_share,
});

/** The ways as they play, and the id of the one a conversation plays, whatever it names. */
export function waysOf(values: Record<string, unknown>) {
  const custom = new Map<string, ExportWay>();
  const overrides: ExportSettings["play_styles"]["overrides"] = {};
  for (const way of everyWay(values)) {
    if (!way.built_in) {
      // Two under one id are one way, the first of them: that is the one that plays.
      custom.set(way.id, { id: way.id, name: named(pyStrip(way.name ?? ""), way.id, 60), ...wayFields(way) });
    } else if (way.overridden) {
      const fields = wayFields(way);
      overrides[way.id] = Object.fromEntries(FIELDS.filter((name) => fields[name] !== BUILT_IN[way.id][name]).map((name) => [name, fields[name]]));
    }
  }
  const playing = (id: string | null) =>
    wayOf(values.play_styles as PlayStyles, id, values.default_play_style as string).id || "balanced";
  return { play_styles: { overrides, custom: [...custom.values()] }, playing };
}

export function settingsLine(values: Record<string, unknown>, ways: ReturnType<typeof waysOf>, defaultPersona: string | null): ExportSettings {
  return {
    kind: "settings", global_instructions: textOf(values.global_instructions), auto_memory: values.auto_memory !== false,
    play_styles: ways.play_styles, default_play_style: ways.playing(null), default_persona: defaultPersona,
  };
}

// ---- The personas and the cards.

export function personaLine(id: string, root: PersonaRoot, avatar: string | null): ExportPersona {
  return {
    kind: "persona", id, name: named(textOf(root.name), "?"), description: textOf(root.description), avatar,
    created_at: moment(root.created_at), updated_at: moment(root.updated_at),
  };
}

/** A lorebook. One read in spite of a slice that is not its own may hold an entry twice: two cannot
 *  come from the same entry of the card's file, and the second then comes from none. */
function loreEntries(entries: readonly LoreEntryInput[]): ExportLoreEntry[] {
  const origins = new Set<number>();
  return entries.map((e) => {
    const origin = e.origin !== null && Number.isSafeInteger(e.origin) && !origins.has(e.origin) ? e.origin : null;
    if (origin !== null) origins.add(origin);
    return {
      keys: e.keys, content: e.content, enabled: e.enabled, origin, comment: e.comment, constant: e.constant, selective: e.selective,
      secondary_keys: e.secondary_keys, selective_logic: e.selective_logic,
      insertion_order: Math.min(Math.max(e.insertion_order, -Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER), position: e.position,
      depth: e.depth, role: e.role, whole_words: e.whole_words, exclude_recursion: e.exclude_recursion, prevent_recursion: e.prevent_recursion,
    };
  });
}

const cardFields = (c: CardCharacter): ExportReading => ({
  kind: c.kind, name: named(c.name, "?"), nickname: named(c.nickname, ""), tagline: c.tagline, description: c.description, personality: c.personality,
  scenario: c.scenario, greeting: c.greeting, alternate_greetings: c.alternate_greetings, example_dialogues: c.example_dialogues,
  system_prompt: c.system_prompt, post_history_instructions: c.post_history_instructions, creator_notes: c.creator_notes,
  creator_notes_multilingual: c.creator_notes_multilingual, tags: c.tags, creator: c.creator, character_version: c.character_version,
  character_note: c.character_note, character_note_depth: countOf(c.character_note_depth, 4), character_note_role: c.character_note_role,
  card_rules: c.card_rules, lore_entries: loreEntries(c.lore_entries),
});

/** The file a card was read from. Its reading is read as a card is: one kept before a field existed
 *  has it at its default. */
async function fileOf(kept: StoredCard): Promise<NonNullable<ExportCharacter["card"]>> {
  const { lore_entries, ...fields } = kept.read;
  const read = await shownCard(fields as unknown as CardRoot, { whole: false });
  return {
    text: kept.text, format: kept.format === "png" ? "png" : "json", read: cardFields({ ...read, lore_entries: (lore_entries ?? []).map(entryOf) }),
    other_text: kept.other_text, read_at: moment(kept.read_at),
  };
}

export async function cardLine(id: string, card: CharacterWithLore, file: StoredCard | null, avatar: string | null): Promise<ExportCharacter> {
  const { kind: card_kind, ...fields } = cardFields(card);
  return {
    kind: "character", id, card_kind, ...fields, is_favorite: card.is_favorite, avatar, card: file && (await fileOf(file)),
    created_at: moment(card.created_at), updated_at: moment(card.updated_at), incomplete: card.incomplete === true,
  };
}

// ---- The conversations.

/** What a conversation adjusts of its way, without what cannot be read, which adjusts nothing. */
function adjusted(overrides: PlayOverrides | null): PlayOverrides | null {
  const out: PlayOverrides = {};
  for (const [name, value] of Object.entries(overrides ?? {})) {
    try {
      Object.assign(out, overridesField({ [name]: value }));
    } catch {
      // Not what the field holds.
    }
  }
  return Object.keys(out).length ? out : null;
}

/** The line of a conversation. `names`: what it names in the file, by its ids there. */
export function conversationLine(
  id: string, root: Story, memory: StoredMemory, ways: ReturnType<typeof waysOf>,
  names: Pick<ExportConversation, "character" | "persona" | "wallpaper">, lost: Pick<ExportConversation, "incomplete" | "versions_lost">,
): ExportConversation {
  const played = playedBy(root);
  const opacity = typeof root.wallpaper_opacity === "number" ? root.wallpaper_opacity : 0.25;
  return {
    kind: "conversation", id, ...names, title: textOf(root.title), author_note: textOf(root.author_note),
    forked_from: textOf(root.forked_from) || null, wallpaper_opacity: Math.min(Math.max(opacity, 0), 1), ...backdropOf(root),
    play_style: ways.playing(played.play_style), play_overrides: adjusted(played.play_overrides),
    host_model: typeof root.model === "string" ? root.model : null,
    memory: { position: countOf(memory.position), summary: memory.summary, summary_own: memory.summary_own },
    created_at: moment(root.created_at), updated_at: moment(root.updated_at), ...lost,
  };
}

/** `used`: the ids the messages of the file have already. */
export function messageLines(conversation: string, messages: readonly StoredMessage[], used: Set<string>): ExportMessage[] {
  let next = 0;
  return messages.map((kept) => {
    const m = shown(kept, conversation);
    // Never before the one it follows, as it is shown after it, whatever its page says.
    const position = Math.max(countOf(m.position), next);
    next = position + 1;
    return {
      kind: "message", conversation, id: once(used, m.id, `${conversation}-${position}`), role: m.role === "user" ? "user" : "assistant", position,
      variants: m.variants.map(textOf), active_index: m.active_index, meta: m.meta, created_at: moment(m.created_at),
    };
  });
}

const factLine = (conversation: string, id: string, f: StoredFact): ExportFact => ({
  kind: "fact", conversation, id, content: f.content, source_position: countOf(f.source_position), is_pinned: f.is_pinned, source: f.source,
  created_at: moment(f.created_at), previous_content: f.previous_content, corrected_at: countOrNull(f.corrected_at),
  outdated_at: countOrNull(f.outdated_at),
  // Never null for one that was there, whatever it says: the fact would come back.
  forgotten_at: typeof f.forgotten_at === "string" ? moment(f.forgotten_at) : null,
  earlier_corrections: (f.earlier_corrections ?? []).map(([at, said]) => [countOf(at), said]),
});

/** In the order they were added. `used`: the ids the facts of the file have already. */
export const factLines = (conversation: string, facts: readonly StoredFact[], used: Set<string>): ExportFact[] =>
  facts.map((f, n) => factLine(conversation, once(used, f.id, `${conversation}-fact-${n}`), f));

/** What tells a line of a memory from the others, with or without a leaf of its own. */
export const nameOf = (row: Row) => `${row.p}-${row.k}`;

/** One line for each position: where a damaged root has two, the one a cut back there would give, the
 *  last whose text is there. */
export function summaryLines(conversation: string, rows: readonly Row[], texts: ReadonlyMap<string, SummaryText>): ExportSummary[] {
  const out = new Map<number, ExportSummary>();
  for (const row of rows) {
    const line = texts.get(nameOf(row));
    const position = countOf(row.p);
    if (line) out.set(position, { kind: "summary", conversation, position, summary: line.text, typed: row.t as 0 | 1 | 2, own: line.own });
  }
  return [...out.values()];
}
