/** What each line of an export must be, as its type and the server's model
 *  (backend/app/models/export_format.py) say it: for the tests that read the sample both sides
 *  share, and for those of what the browser edition writes. */
import type { Backdrop, Kind, Length, NoteRole, PlayOverrides, Reminders } from "@/types";
import { BUILT_IN } from "@/engine/ways";
import { codePoints, isWritable } from "@/engine/text";
import {
  EXPORT_FORMAT, EXPORT_VERSION, isTaken,
  type ExportCharacter, type ExportConversation, type ExportFact, type ExportHeader, type ExportImage,
  type ExportLoreEntry, type ExportMessage, type ExportPersona, type ExportReading, type ExportRecord,
  type ExportSettings, type ExportSummary, type ExportWay, type ExportWayFields,
} from "./exportFormat";

export type Check = (value: unknown) => boolean;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const both = (...checks: Check[]): Check => (value) => checks.every((check) => check(value));
export const text: Check = (value) => typeof value === "string" && isWritable(value);
const named = (least: number, most: number): Check =>
  both(text, (value) => codePoints(value as string) >= least && codePoints(value as string) <= most);
/** A name: any text but an empty one. */
const id = named(1, Infinity);
export const flag: Check = (value) => typeof value === "boolean";
const share: Check = (value) => typeof value === "number" && value >= 0 && value <= 1;
const within = (least: number, most: number): Check => (value) =>
  Number.isSafeInteger(value) && (value as number) >= least && (value as number) <= most;
export const whole: Check = within(0, Infinity);
const fromOne: Check = within(1, Infinity);
const orNull = (check: Check): Check => (value) => value === null || check(value);
const list = (check: Check): Check => (value) => Array.isArray(value) && value.every(check);
export const byName = (check: Check): Check => (value) =>
  isObject(value) && Object.keys(value).every(isWritable) && Object.values(value).every(check);
export const one = (...allowed: unknown[]): Check => (value) => allowed.includes(value);
/** One of the words of V, each of them named: one V gains is missing here, and this file does not compile. */
const word = <V extends string>(allowed: Record<V, true>): Check => (value) => typeof value === "string" && Object.hasOwn(allowed, value);
/** A moment there is, from the year 1 on. */
const date: Check = (value) => {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$/.test(value) || value.startsWith("0000")) return false;
  const ms = Date.parse(value);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19);
};
const pair = (first: Check, second: Check): Check => (value) =>
  Array.isArray(value) && value.length === 2 && first(value[0]) && second(value[1]);
/** Any value of JSON a database can store, as a meta holds. */
const json: Check = (value) => value === null || flag(value) || text(value) || (typeof value === "number" && Number.isFinite(value))
  || list(json)(value) || byName(json)(value);

/** The fields of T that may be left out. */
type Optional<T> = { [K in keyof T]-?: object extends Pick<T, K> ? K : never }[keyof T];
/** The fields of T and no other, each as it is checked: one T gains has no check, and one that may be
 *  left out gives T none at all, as a line always has every field: this file does not compile. */
export const shape = <T>(checks: [Optional<T>] extends [never] ? Record<keyof T, Check> : never): Check => (value) =>
  isObject(value) && Object.keys(value).length === Object.keys(checks).length && partOf<T>(checks)(value);
/** Some of the fields of T, as a way says only what was changed of it. */
const partOf = <T>(checks: Record<keyof T, Check>): Check => (value) =>
  isObject(value) && Object.entries(value).every(([name, inner]) =>
    Object.hasOwn(checks, name) && (checks as Record<string, Check>)[name](inner));

const begins = (type: ExportImage["type"], bytes: string) =>
  type === "image/png" ? bytes.startsWith("\x89PNG\r\n\x1a\n")
    : type === "image/jpeg" ? bytes.startsWith("\xff\xd8\xff") : /^RIFF[^]{4}WEBP/.test(bytes);
const image: Check = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const role = word<NoteRole>({ system: true, user: true, assistant: true });
const kind = word<Kind>({ character: true, scenario: true });
const length = word<Length>({ short: true, medium: true, long: true });

const wayFields: Record<keyof ExportWayFields, Check> = {
  history_limit: whole, reply_length: length, reply_room: orNull(fromOne), facts_cap: orNull(whole),
  max_facts: orNull(fromOne), lore_cap: orNull(whole), lore_share: orNull(share), passage_cap: orNull(whole),
  passage_share: orNull(share),
};
/** Counted as the server's model does: without the spaces at its ends, which it drops. */
const wayName = both(text, (value) => named(1, 60)((value as string).replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "")));
const oneId = (ways: unknown) => {
  const ids = [...Object.keys(BUILT_IN), ...(ways as ExportWay[]).map((way) => way.id)];
  return new Set(ids).size === ids.length;
};
const loreEntry = shape<ExportLoreEntry>({
  keys: list(text), content: text, enabled: flag, origin: orNull(whole), comment: text, constant: flag, selective: flag,
  secondary_keys: list(text), selective_logic: within(0, 3), insertion_order: within(-Infinity, Infinity), position: within(0, 7),
  depth: whole, role, whole_words: flag, exclude_recursion: flag, prevent_recursion: flag,
});
const oneOrigin = (entries: unknown) => {
  const origins = (entries as ExportLoreEntry[]).map((entry) => entry.origin).filter((origin) => origin !== null);
  return new Set(origins).size === origins.length;
};
const reading: Record<keyof ExportReading, Check> = {
  kind, name: named(1, 200), nickname: named(0, 200), tagline: text, description: text, personality: text,
  scenario: text, greeting: text, alternate_greetings: list(text), example_dialogues: text, system_prompt: text,
  post_history_instructions: text, creator_notes: text, creator_notes_multilingual: byName(text), tags: list(text),
  creator: text, character_version: text, character_note: text, character_note_depth: whole, character_note_role: role,
  card_rules: one(1, 2), lore_entries: both(list(loreEntry), oneOrigin),
};

/** Each kind of line, as its type says it. */
export const RECORDS: Record<ExportRecord["kind"], Check> = {
  settings: shape<ExportSettings>({
    kind: one("settings"), global_instructions: text, auto_memory: flag,
    play_styles: shape<ExportSettings["play_styles"]>({
      overrides: byName(partOf<ExportWayFields>(wayFields)),
      custom: both(list(shape<ExportWay>({ id, name: wayName, ...wayFields })), oneId),
    }),
    default_play_style: id, default_persona: orNull(id),
  }),
  image: both(
    shape<ExportImage>({ kind: one("image"), id: image, type: one("image/png", "image/jpeg", "image/webp"), data: text }),
    (value) => begins((value as ExportImage).type, atob((value as ExportImage).data)),
  ),
  persona: shape<ExportPersona>({
    kind: one("persona"), id, name: named(1, 200), description: text, avatar: orNull(image), created_at: date, updated_at: date,
  }),
  character: shape<ExportCharacter>({
    ...reading, kind: one("character"), id, card_kind: kind, is_favorite: flag, avatar: orNull(image),
    card: orNull(shape<NonNullable<ExportCharacter["card"]>>({
      text: named(2, Infinity), format: one("png", "json"), read: shape<ExportReading>(reading), other_text: orNull(text), read_at: date,
    })),
    created_at: date, updated_at: date, incomplete: flag,
  }),
  conversation: shape<ExportConversation>({
    kind: one("conversation"), id, character: id, persona: orNull(id), title: text, author_note: text,
    forked_from: orNull(id), wallpaper: orNull(image), wallpaper_opacity: share, backdrop: word<Backdrop>({ auto: true, none: true, image: true }),
    backdrop_strength: orNull(share), play_style: id,
    play_overrides: orNull(partOf<PlayOverrides>({
      history_limit: orNull(whole), reply_length: orNull(length),
      reminders: orNull(word<Reminders>({ essential: true, normal: true, rich: true, all: true })),
    })),
    host_model: orNull(text),
    memory: shape<ExportConversation["memory"]>({ position: whole, summary: text, summary_own: text }),
    created_at: date, updated_at: date, incomplete: flag, versions_lost: flag,
  }),
  message: both(shape<ExportMessage>({
    kind: one("message"), conversation: id, id, role: one("user", "assistant"), position: whole, variants: list(text),
    active_index: whole, meta: both(isObject, json), created_at: date,
  }), (value) => (value as ExportMessage).active_index < (value as ExportMessage).variants.length),
  fact: shape<ExportFact>({
    kind: one("fact"), conversation: id, id, content: text, source_position: whole, is_pinned: flag,
    source: one("auto", "user"), created_at: date, previous_content: orNull(text), corrected_at: orNull(whole),
    outdated_at: orNull(whole), forgotten_at: orNull(date), earlier_corrections: list(pair(whole, text)),
  }),
  summary: shape<ExportSummary>({
    kind: one("summary"), conversation: id, position: whole, summary: text, typed: one(0, 1, 2), own: text,
  }),
};

export const header = shape<ExportHeader>({
  format: one(EXPORT_FORMAT), version: one(EXPORT_VERSION), export: id, store: id, edition: one("anna"),
  created_at: date, part: fromOne,
});

/** The lines that follow their conversation, in their order. */
const UNDER = ["message", "fact", "summary"] as const;

/** What is wrong with the lines of an export, as the server's models and its `References` would refuse
 *  them, and with their order, which the page tells: nothing, for a file it takes. */
export function flaws(lines: readonly ExportRecord[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const once = (what: string) => {
    if (seen.has(what)) out.push(`${what} is there twice`);
    seen.add(what);
  };
  const named = (what: string, by: string) => {
    if (!seen.has(what)) out.push(`${by} names ${what}, which does not come before it`);
  };
  // How far the order has come, in the file and under a conversation.
  const order: ExportRecord["kind"][] = ["settings", "persona", "character", "conversation"];
  let stage = 0;
  let under = { conversation: "", rank: 0 };
  for (const line of lines) {
    const json = JSON.stringify(line);
    if (!RECORDS[line.kind]?.(line)) out.push(`refused: ${json.slice(0, 400)}`);
    if (!isTaken(line.kind, json, new TextEncoder().encode(json).length)) out.push(`too long: ${json.slice(0, 400)}`);
    if (line.kind === "message" || line.kind === "fact" || line.kind === "summary") {
      const rank = UNDER.indexOf(line.kind);
      if (line.conversation !== under.conversation || rank < under.rank) out.push(`${line.kind} of ${line.conversation} is out of its place`);
      under.rank = rank;
      once(line.kind === "summary" ? `summary at ${line.position} of ${line.conversation}` : `${line.kind} ${line.id}`);
      if (line.kind === "message") once(`message at ${line.position} of ${line.conversation}`);
      continue;
    }
    if (line.kind !== "image") {
      const at = order.indexOf(line.kind);
      if (at < stage) out.push(`${line.kind} comes after ${order[stage]}`);
      stage = Math.max(stage, at);
    }
    once(line.kind === "settings" ? "settings" : `${line.kind} ${line.id}`);
    if (line.kind === "persona" || line.kind === "character") {
      if (line.avatar !== null) named(`image ${line.avatar}`, line.kind);
    }
    if (line.kind === "conversation") {
      under = { conversation: line.id, rank: 0 };
      named(`character ${line.character}`, line.kind);
      if (line.persona !== null) named(`persona ${line.persona}`, line.kind);
      if (line.wallpaper !== null) named(`image ${line.wallpaper}`, line.kind);
    }
  }
  if (!seen.has("settings")) out.push("there is no line of settings");
  return out;
}
