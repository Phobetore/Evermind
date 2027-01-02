import type {
  Ai, Backdrop, Character, Family, Kind, LoreEntry, Memory, PlayOverrides, ProbeModel, ProviderType,
} from "@/types";
import type { ExportRecord } from "./exportFormat";

/** Given up on with `signal`, or as unanswered when no answer has begun within `within` ms. */
export interface Asking {
  signal?: AbortSignal;
  within?: number;
}

/** A card as the editor holds it: every field a person fills in, and none that
 *  the server assigns. */
export type CharacterInput = Omit<
  Character,
  "id" | "avatar_url" | "avatar_thumb_url" | "avatar_backdrop_url" | "is_favorite" | "created_at"
  | "updated_at" | "has_card" | "incomplete"
>;

/** Two smaller copies of a portrait, and the portrait they were made from (its avatar_url). */
export interface PortraitSizes { from: string; grid: Blob; backdrop: Blob }

/** What a person asks for with "write this card for me", together with
 *  whatever is already filled in so the draft builds on it. `existing` holds
 *  card fields, plus `lore_entries` when the book has some, and `lore_draft`
 *  when an entry is being typed: its keywords and its content, one of which
 *  may be missing. */
export interface AssistInput {
  prompt: string;
  kind: Kind;
  existing: Record<string, unknown>;
  /** Null: the default AI. */
  model_id: string | null;
  /** The saved card being written, which what the job costs is counted under. */
  card_id?: string;
}

/** A draft: any of the card's fields, and lorebook entries to add to it. */
export type AssistResult = Partial<CharacterInput> & {
  lore_entries?: { keys: string[]; content: string }[];
};

/** The fields of a card that the assistant writes, by the names the server gives them. */
export type AssistField =
  | "name" | "tagline" | "description" | "personality" | "scenario" | "greeting"
  | "alternate_greetings" | "example_dialogues" | "tags" | "lore_entries";

/** A card job as the server stands on it: how far the model has got while it runs, what to put in
 *  the form once it has ended. `error` can come with a `draft`: a connection that broke half-way. */
export interface AssistState {
  id: string;
  running: boolean;
  /** Since the job began, to a tenth; it stops counting when the job ends. */
  seconds: number;
  /** Characters of reasoning produced so far, 0 for a model that shows none. */
  thought: number;
  /** Characters of answer received so far. */
  written: number;
  /** The fields complete so far, in the order the model wrote them. */
  fields: AssistField[];
  /** Lorebook entries complete so far, even while the list is still being written. */
  lore: number;
  /** The field being written at this moment, if it is one. */
  writing: AssistField | null;
  /** From the end of the job: the card to put in the form, with only the fields obtained. */
  draft: AssistResult | null;
  /** The fields asked for that are not in `draft`. */
  missing: AssistField[];
  /** The model stopped for lack of room. */
  cut: boolean;
  /** The answer ended on its own and part of it could not be read. */
  unread: boolean;
  /** Someone stopped the job. */
  stopped: boolean;
  /** `said`: what the model answered in place of a card, in its own words. */
  error: { error: string; kind: string; reason?: string; said?: string } | null;
}

export type LoreEntryInput = Omit<LoreEntry, "id">;

/** A character and its whole lorebook, as a card gives them (moved here from lib/cards, which re-exports it). */
export type CardCharacter = CharacterInput & { lore_entries: LoreEntryInput[] };

/** A card's file text; other_text is the PNG's second card chunk when it reads differently. */
export interface CardText {
  text: string;
  format: "png" | "json";
  other_text: string | null;
}

/** What is sent to keep a card: its text, and what the reader made of it. */
export interface OriginalCard extends CardText {
  read: CardCharacter;
}

/** What the server kept: `read` as it stored it, entries it does not keep left out. */
export interface StoredCard extends OriginalCard {
  read_at: string;
}

export interface PersonaInput {
  name: string;
  description: string;
  is_default: boolean;
}

export interface ConversationInput {
  character_id: string;
  persona_id: string | null;
  /** Null: the default AI of this moment, which the conversation then keeps. */
  model_id: string | null;
  /** Asked for again under the same one, it is the conversation made the first time. */
  client_id?: string;
  /** Left out: the way offered to new conversations at this moment, which it then keeps. */
  play_style?: string;
  /** The opening shown when it was started, by its rank on the card (0 the greeting, n the n-th
   *  alternate): the first message's version it starts on. Left out: the first. */
  opening?: number;
}

export interface ConversationPatch {
  title?: string;
  summary?: string;
  /** The summary the new one was typed over. */
  summary_was?: string;
  author_note?: string;
  model_id?: string;
  /** Another persona, from the next reply on; null: none. One that is not there is refused. */
  persona_id?: string | null;
  /** The line saying an AI was removed has been seen. */
  model_lost_seen?: true;
  wallpaper_opacity?: number;
  backdrop?: Backdrop;
  backdrop_strength?: number | null;
  /** Another way: what the conversation adjusted of the one before is dropped. */
  play_style?: string;
  /** null: nothing adjusted any more. */
  play_overrides?: PlayOverrides | null;
}

/** What "memorize now" found: the facts it added, those it corrected (as they read
 *  now; absent from a source that does not say), a new summary if the conversation
 *  earned one, and the whole list as it stands afterwards. */
export interface ExtractResult {
  facts_added: Memory[];
  facts_corrected?: Memory[];
  summary: string | null;
  memories: Memory[];
  /** There was nothing to read, and the automatic memory, which had stopped, goes on again. */
  restarted?: true;
}

export interface ConsolidateResult {
  before: number;
  after: number;
  memories: Memory[];
}

export interface TurnRequest {
  conversation_id: string;
  mode: "send" | "regenerate" | "continue";
  content?: string;
  message_mode?: "say" | "narrate" | "ooc";
  /** For a message: says it is the same one, if it has to be sent again. */
  client_id?: string;
}

/** A saved service, named by its id. `family`: the chip it was reached by. */
export interface SavedRef { id: string; family?: Family }

/** A service as the page holds it before it is saved, or a saved one edited (`id`). With no key
 *  (undefined or null), the saved one's is used, and only at the address it was given for; "" is
 *  no key. */
export interface ServiceDraft {
  id?: string;
  name?: string;
  provider: ProviderType;
  base_url: string;
  api_key?: string | null;
  family?: Family;
}

/** What a service's PUT takes, exactly: anything else is refused by the server. */
export interface ServiceUpdate {
  name?: string;
  provider?: ProviderType;
  base_url?: string;
  /** null keeps the key, "" clears it. */
  api_key?: string | null;
}

/** The AIs to add on one service, in one write. `read`: the model as the probe relayed it. */
export interface ModelsCreate {
  service: SavedRef | ServiceDraft;
  models: {
    model: string;
    name?: string;
    context_own?: number | null;
    price_own_in?: number | null;
    price_own_out?: number | null;
    read?: ProbeModel;
  }[];
  /** The conversation that asked: it is given the last AI of the list. */
  conversation_id?: string;
}

/** What an AI's PUT takes; each field left out stays as it is. */
export interface ModelUpdate {
  name?: string;
  model?: string;
  /** Only true: another is made the default by marking it. */
  is_default?: true;
  /** null follows what the server says. */
  context_own?: number | null;
  reply_cap?: { mode: "auto" | "unsent" | "fixed"; tokens?: number | null };
  temperature?: number | null;
  top_p?: number | null;
  frequency_penalty?: number | null;
  presence_penalty?: number | null;
  price_own_in?: number | null;
  price_own_out?: number | null;
  notices_kept?: boolean;
}

/** An AI as saved, with what the person typed that the server says is too much. `repriced`: the
 *  earlier calls of this AI with no price that a price typed now has filled in. */
export type AiSaved = Ai & {
  warnings: ("above_read_window" | "above_read_output" | "cap_above_window")[];
  repriced?: number;
};

/** A period of Spending, in the device's days (YYYY-MM-DD): no `from`, since the start; no `to`,
 *  today. `model`: the filter of one AI. */
export interface SpendingQuery { from?: string; to?: string; model?: string }

/** The file of Spending as a spreadsheet on the device opens it: the device's decimal mark, which
 *  the server pairs with its separator, and the device's times. */
export interface SheetForm { decimal: "point" | "comma" }

/** What a line of Spending is a line of. */
export type Cut = "model" | "card" | "conversation" | "use";

/** How far an export is: how many personas, cards and conversations are read, of how many. `waiting`:
 *  the storage gives no answer for now, and the reading goes on by itself once it does. */
export interface ExportProgress {
  done: number;
  total: number;
  /** "listing": nothing is counted yet. */
  stage: "listing" | "personas" | "characters" | "conversations";
  waiting?: boolean;
}

/** A conversation an export has something to say of, by what its line of the list shows: its title,
 *  and the name of its character. "" for what it does not have, or that cannot be read. */
export interface ExportedConversation { id: string; title: string; character: string }

/** What an export says of itself once everything is read. */
export interface ExportReport {
  /** The lines of its files, by kind. */
  counts: Record<ExportRecord["kind"], number>;
  /** In the files with what could be read of them. */
  incomplete: { characters: { id: string; name: string }[]; conversations: ExportedConversation[] };
  /** Not in the files: what keeps them cannot be read, or what keeps their card. A persona and a card
   *  are told by their ids alone, as their names are part of what cannot be read. */
  unread: { personas: string[]; characters: string[]; conversations: ExportedConversation[] };
  /** Not in the files either, nothing of them: a line of theirs would be longer than any reader takes.
   *  `with_character`: the conversations of those characters. */
  too_large: { characters: { id: string; name: string }[]; conversations: ExportedConversation[]; with_character: ExportedConversation[] };
  /** Portraits and backdrops that were not in the storage: what had one has none in the files. */
  images_missing: number;
  /** In the files, but for the reply that was being written as the reading began. */
  writing: ExportedConversation[];
}

/** An export ready to be downloaded. It is whole with every one of its `parts`, and with no fewer;
 *  `bytes` is the size of each as it is downloaded. */
export interface PreparedExport extends ExportReport {
  parts: { blob: Blob; filename: string; bytes: number }[];
}

/** How many of each kind an import brings, or brought. */
export interface ImportCounts {
  characters: number;
  personas: number;
  conversations: number;
  ways: number;
  messages: number;
  facts: number;
  images: number;
}

/** An import that was written. */
export interface ImportDone {
  id: string;
  exported_at: string;
  imported_at: string;
  counts: ImportCounts;
}

/** Of one kind: what comes for the first time, what came before and has not changed, which does not
 *  come, and what has changed, which comes as copies. */
export interface ImportFates { new: number; same: number; copies: number }

/** What has pieces missing: how many, and the first of them by their names. */
export interface ImportIncomplete<Named> { count: number; named: Named[] }

/** What an import brings, read before a person says yes. A name is on one line and has 80 characters
 *  at the most. */
export interface ImportPreview {
  exported_at: string;
  /** The last import done from the same storage. */
  last_import: Omit<ImportDone, "id"> | null;
  characters: ImportFates;
  personas: ImportFates;
  conversations: ImportFates;
  ways: ImportFates;
  messages: number;
  facts: number;
  images: number;
  images_missing: number;
  incomplete: {
    characters: ImportIncomplete<{ name: string }>;
    /** `name`: its title, "" without one. */
    conversations: ImportIncomplete<{ name: string; character: string; versions_lost: boolean }>;
  };
  /** How many conversations that come have no persona, and are played here as the one marked here. */
  played_as: { persona: string; conversations: number } | null;
  /** The settings of the files that are not taken, and those that are, as there was none here: by
   *  name, and only those there are. */
  settings_kept: Partial<Record<
    "global_instructions" | "auto_memory" | "default_play_style" | "default_persona" | "built_in_ways", number
  >>;
  settings_taken: Partial<Record<"global_instructions" | "default_persona", number>>;
  bytes: number;
}

/** Where an import is. The last three states are ends. */
export interface ImportState {
  id: string;
  state: "checking" | "ready" | "writing" | "done" | "failed" | "cancelled";
  /** In bytes of the files. */
  read: number;
  total: number;
  preview: ImportPreview | null;
  done: ImportDone | null;
  /** Why it was not written. Its `params` may hold names. */
  error: { error: string; kind: string; params?: Record<string, number | string> } | null;
}

export interface BenchmarkResult {
  ok: boolean;
  detail?: string;
  /** Everything it wrote, its thinking with it, a second, from its first sign of life. */
  tokens_per_s?: number;
  first_token_seconds?: number;
  /** Of the wait for its first word, what was thinking; 0 when it did not think. */
  thinking_seconds?: number;
  total_seconds?: number;
  thought_tokens?: number;
  /** What the call cost, as Spending counts it; null when that is not known. */
  cost?: number | null;
}
