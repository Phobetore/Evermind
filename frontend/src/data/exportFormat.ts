/** The lines of an export file, as the browser edition writes them for a self-hosted Evermind to
 *  import. docs/EXPORT-FORMAT.md says what each field is and what becomes of it;
 *  backend/app/models/export_format.py checks them where they arrive. Every field is written out
 *  here: one added to a card does not enter the format by itself, as the files already written do
 *  not hold it. */
import type { Backdrop, Kind, Length, NoteRole, PlayOverrides } from "@/types";

export const EXPORT_FORMAT = "evermind-export";
/** Goes up by one with any change to what is written, an added field included. */
export const EXPORT_VERSION = 1;
/** The most bytes a reader takes in one line, its end not counted: what a whole part holds. The browser
 *  edition keeps nothing a person would write that comes near, and leaves out of its files what is past it. */
export const LINE_MAX = 64 * 1024 * 1024;
/** And in one of most kinds, which hold what three values of the storage do at the most. */
export const PLAIN_MAX = 1_048_576;
/** The others are long by their texts: how many bytes they have outside them. */
export const OUTSIDE_MAX = { message: PLAIN_MAX, fact: PLAIN_MAX, character: 4 * PLAIN_MAX };

/** The first line of each part. */
export interface ExportHeader {
  format: typeof EXPORT_FORMAT;
  version: typeof EXPORT_VERSION;
  /** The same in every part of one export. */
  export: string;
  /** The person's storage, the same from one export to the next. */
  store: string;
  edition: "anna";
  created_at: string;
  /** From 1. */
  part: number;
}

/** How a way plays; null: no cap, no share, or the room left to the model. */
export interface ExportWayFields {
  /** 0: the whole story. */
  history_limit: number;
  reply_length: Length;
  reply_room: number | null;
  facts_cap: number | null;
  max_facts: number | null;
  lore_cap: number | null;
  lore_share: number | null;
  passage_cap: number | null;
  passage_share: number | null;
}

/** A way of playing the person made. */
export interface ExportWay extends ExportWayFields {
  id: string;
  name: string;
}

export interface ExportSettings {
  kind: "settings";
  global_instructions: string;
  auto_memory: boolean;
  /** `overrides`: by the id of a built-in way, only what was changed of it. */
  play_styles: { overrides: Record<string, Partial<ExportWayFields>>; custom: ExportWay[] };
  default_play_style: string;
  /** The id of a persona. */
  default_persona: string | null;
}

/** Written once, before the first line that names it. */
export interface ExportImage {
  kind: "image";
  /** The SHA-256 of its bytes, in hexadecimal. */
  id: string;
  type: "image/png" | "image/jpeg" | "image/webp";
  /** Its bytes, in base64. */
  data: string;
}

export interface ExportPersona {
  kind: "persona";
  id: string;
  name: string;
  description: string;
  /** The id of an image. */
  avatar: string | null;
  created_at: string;
  updated_at: string;
}

export interface ExportLoreEntry {
  keys: string[];
  content: string;
  enabled: boolean;
  origin: number | null;
  comment: string;
  constant: boolean;
  selective: boolean;
  secondary_keys: string[];
  selective_logic: 0 | 1 | 2 | 3;
  insertion_order: number;
  position: number;
  depth: number;
  role: NoteRole;
  whole_words: boolean;
  exclude_recursion: boolean;
  prevent_recursion: boolean;
}

/** What a card says, as the person has it now and as its file gave it. */
interface CardFields {
  name: string;
  nickname: string;
  tagline: string;
  description: string;
  personality: string;
  scenario: string;
  greeting: string;
  alternate_greetings: string[];
  example_dialogues: string;
  system_prompt: string;
  post_history_instructions: string;
  creator_notes: string;
  creator_notes_multilingual: Record<string, string>;
  tags: string[];
  creator: string;
  character_version: string;
  character_note: string;
  character_note_depth: number;
  character_note_role: NoteRole;
  card_rules: 1 | 2;
  lore_entries: ExportLoreEntry[];
}

/** What was read from a card's file, before anything was changed. */
export interface ExportReading extends CardFields {
  kind: Kind;
}

export interface ExportCharacter extends CardFields {
  kind: "character";
  id: string;
  /** The card's own `kind`: that name is the line's. */
  card_kind: Kind;
  is_favorite: boolean;
  /** The id of an image. */
  avatar: string | null;
  /** The file it was read from, kept whole. */
  card: { text: string; format: "png" | "json"; read: ExportReading; other_text: string | null; read_at: string } | null;
  created_at: string;
  updated_at: string;
  /** Part of it was missing from the storage: this is what was found. */
  incomplete: boolean;
}

export interface ExportConversation {
  kind: "conversation";
  id: string;
  /** The id of a character. */
  character: string;
  /** The id of a persona of this file. */
  persona: string | null;
  title: string;
  author_note: string;
  /** The conversation it branched from, which may be nowhere any more. */
  forked_from: string | null;
  /** The id of an image. */
  wallpaper: string | null;
  wallpaper_opacity: number;
  backdrop: Backdrop;
  backdrop_strength: number | null;
  play_style: string;
  play_overrides: PlayOverrides | null;
  /** The host's model it was set to, which names no AI of a self-hosted Evermind. */
  host_model: string | null;
  memory: { position: number; summary: string; summary_own: string };
  created_at: string;
  updated_at: string;
  /** Messages, versions, facts or summaries were missing from the storage. */
  incomplete: boolean;
  /** Versions were among them: each is "" in its message. */
  versions_lost: boolean;
}

export interface ExportMessage {
  kind: "message";
  /** The id of its conversation. */
  conversation: string;
  id: string;
  role: "user" | "assistant";
  position: number;
  /** Every version, whole: none is left in a leaf of its own. */
  variants: string[];
  active_index: number;
  /** With the marks of every version. */
  meta: Record<string, unknown>;
  created_at: string;
}

export interface ExportFact {
  kind: "fact";
  conversation: string;
  id: string;
  content: string;
  source_position: number;
  is_pinned: boolean;
  source: "auto" | "user";
  created_at: string;
  previous_content: string | null;
  corrected_at: number | null;
  outdated_at: number | null;
  forgotten_at: string | null;
  /** Each correction before the last, the oldest first: the message, and what it said before. */
  earlier_corrections: [number, string][];
}

export interface ExportSummary {
  kind: "summary";
  conversation: string;
  position: number;
  summary: string;
  /** 0 a pass's, 1 a person's, 2 a person's that may tell messages past its position. */
  typed: 0 | 1 | 2;
  /** What of it the person wrote. */
  own: string;
}

export type ExportRecord =
  | ExportSettings | ExportImage | ExportPersona | ExportCharacter | ExportConversation | ExportMessage | ExportFact
  | ExportSummary;

/** The last line of each part. */
export interface ExportEnd {
  kind: "end";
  part: number;
  last: boolean;
  /** The lines of this part between its first and this one. */
  records: number;
  /** In the last part alone: the lines of each kind in the whole export. */
  counts?: Record<ExportRecord["kind"], number>;
}

/** How many characters of a JSON are in none of its texts, quotes included in these. All of them are one
 *  byte long. */
export function outsideOf(json: string): number {
  let outside = 0;
  let from = 0;
  for (let opens = json.indexOf('"'); opens !== -1; opens = json.indexOf('"', from)) {
    outside += opens - from;
    let closes = opens;
    let escapes: number;
    do {
      closes = json.indexOf('"', closes + 1);
      for (escapes = 0; json[closes - 1 - escapes] === "\\"; escapes++);
    } while (escapes % 2);
    from = closes + 1;
  }
  return outside + json.length - from;
}

/** Whether a reader takes a line of that kind, of so many bytes. */
export const isTaken = (kind: ExportRecord["kind"], json: string, bytes: number): boolean =>
  bytes <= PLAIN_MAX || (bytes <= LINE_MAX && kind in OUTSIDE_MAX && outsideOf(json) <= OUTSIDE_MAX[kind as keyof typeof OUTSIDE_MAX]);

/** No fewer bytes than the JSON of a value has, told by the lengths of its texts, without writing it: each
 *  character of one may be told by its number. */
export function atMost(value: unknown): number {
  if (typeof value === "string") return 6 * value.length + 2;
  // No number is written in more characters, nor are `true`, `false` and `null`.
  if (typeof value !== "object" || value === null) return 25;
  let most = 2;
  if (Array.isArray(value)) for (const inner of value) most += atMost(inner) + 1;
  else for (const name in value) most += 6 * name.length + 4 + atMost((value as Record<string, unknown>)[name]);
  return most;
}

/** A line of the file: one value, and its end. */
export const line = (value: ExportHeader | ExportRecord | ExportEnd): string => `${JSON.stringify(value)}\n`;
