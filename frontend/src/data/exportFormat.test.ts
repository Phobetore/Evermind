import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import type { Backdrop, Kind, Length, Message, NoteRole, Persona, PlayOverrides, Reminders, Settings, WayFields } from "@/types";
import type { CardRoot } from "./anna/characters";
import type { Prepared, Stored } from "./anna/media";
import type { Line as SummaryText, Row, StoredFact, StoredMemory } from "./anna/memories";
import type { PersonaRoot } from "./anna/personas";
import type { keys } from "./anna/schema";
import type { App } from "./anna/settings";
import type { Marks, Story, StoredMessage, VersionLeaf } from "./anna/story";
import {
  EXPORT_FORMAT, EXPORT_VERSION, line,
  type ExportCharacter, type ExportConversation, type ExportEnd, type ExportFact, type ExportHeader, type ExportImage,
  type ExportLoreEntry, type ExportMessage, type ExportPersona, type ExportReading, type ExportRecord,
  type ExportSettings, type ExportSummary, type ExportWay, type ExportWayFields,
} from "./exportFormat";
import type { CardCharacter, LoreEntryInput, StoredCard } from "./types";

// The sample that backend/tests/test_export_format.py reads with the server's models, read here
// against the types the browser edition writes its lines by: a field one side does not have, or
// holds as something else, fails on one side or the other.

const at = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
const read = (path: string) => readFileSync(at(path), "utf8").replaceAll("\r\n", "\n");
// Cut at "\n" alone: a text holds U+2028 and U+0085 as they are.
const PARTS = [1, 2].map((n) => read(`backend/tests/exports/v1-every-field-${n}of2.evermind`).split("\n").slice(0, -1));

type Check = (value: unknown) => boolean;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text: Check = (value) => typeof value === "string";
const flag: Check = (value) => typeof value === "boolean";
const number: Check = (value) => typeof value === "number" && Number.isFinite(value);
const whole: Check = (value) => Number.isSafeInteger(value) && (value as number) >= 0;
const orNull = (check: Check): Check => (value) => value === null || check(value);
const list = (check: Check): Check => (value) => Array.isArray(value) && value.every(check);
const byName = (check: Check): Check => (value) => isObject(value) && Object.values(value).every(check);
const one = (...allowed: unknown[]): Check => (value) => allowed.includes(value);
/** One of the words of V, each of them named: one V gains is missing here, and this file does not compile. */
const word = <V extends string>(allowed: Record<V, true>): Check => (value) => typeof value === "string" && Object.hasOwn(allowed, value);
const date: Check = (value) => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$/.test(value);
const pair = (first: Check, second: Check): Check => (value) =>
  Array.isArray(value) && value.length === 2 && first(value[0]) && second(value[1]);

/** The fields of T that may be left out. */
type Optional<T> = { [K in keyof T]-?: object extends Pick<T, K> ? K : never }[keyof T];
/** The fields of T and no other, each as it is checked: one T gains has no check, and one that may be
 *  left out gives T none at all, as a line always has every field: this file does not compile. */
const shape = <T>(checks: [Optional<T>] extends [never] ? Record<keyof T, Check> : never): Check => (value) =>
  isObject(value) && Object.keys(value).length === Object.keys(checks).length && partOf<T>(checks)(value);
/** Some of the fields of T, as a way says only what was changed of it. */
const partOf = <T>(checks: Record<keyof T, Check>): Check => (value) =>
  isObject(value) && Object.entries(value).every(([name, inner]) =>
    Object.hasOwn(checks, name) && (checks as Record<string, Check>)[name](inner));

const image: Check = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
const role = word<NoteRole>({ system: true, user: true, assistant: true });
const kind = word<Kind>({ character: true, scenario: true });
const length = word<Length>({ short: true, medium: true, long: true });

const wayFields: Record<keyof ExportWayFields, Check> = {
  history_limit: whole, reply_length: length, reply_room: orNull(whole), facts_cap: orNull(whole),
  max_facts: orNull(whole), lore_cap: orNull(whole), lore_share: orNull(number), passage_cap: orNull(whole),
  passage_share: orNull(number),
};
const loreEntry = shape<ExportLoreEntry>({
  keys: list(text), content: text, enabled: flag, origin: orNull(whole), comment: text, constant: flag, selective: flag,
  secondary_keys: list(text), selective_logic: one(0, 1, 2, 3), insertion_order: number, position: whole, depth: whole,
  role, whole_words: flag, exclude_recursion: flag, prevent_recursion: flag,
});
const reading: Record<keyof ExportReading, Check> = {
  kind, name: text, nickname: text, tagline: text, description: text, personality: text,
  scenario: text, greeting: text, alternate_greetings: list(text), example_dialogues: text, system_prompt: text,
  post_history_instructions: text, creator_notes: text, creator_notes_multilingual: byName(text), tags: list(text),
  creator: text, character_version: text, character_note: text, character_note_depth: whole, character_note_role: role,
  card_rules: one(1, 2), lore_entries: list(loreEntry),
};

/** Each kind of line, as its type says it. */
const RECORDS: Record<ExportRecord["kind"], Check> = {
  settings: shape<ExportSettings>({
    kind: one("settings"), global_instructions: text, auto_memory: flag,
    play_styles: shape<ExportSettings["play_styles"]>({
      overrides: byName(partOf<ExportWayFields>(wayFields)), custom: list(shape<ExportWay>({ id: text, name: text, ...wayFields })),
    }),
    default_play_style: text, default_persona: orNull(text),
  }),
  image: shape<ExportImage>({ kind: one("image"), id: image, type: one("image/png", "image/jpeg", "image/webp"), data: text }),
  persona: shape<ExportPersona>({
    kind: one("persona"), id: text, name: text, description: text, avatar: orNull(image), created_at: date, updated_at: date,
  }),
  character: shape<ExportCharacter>({
    ...reading, kind: one("character"), id: text, card_kind: kind, is_favorite: flag, avatar: orNull(image),
    card: orNull(shape<NonNullable<ExportCharacter["card"]>>({
      text, format: one("png", "json"), read: shape<ExportReading>(reading), other_text: orNull(text), read_at: date,
    })),
    created_at: date, updated_at: date, incomplete: flag,
  }),
  conversation: shape<ExportConversation>({
    kind: one("conversation"), id: text, character: text, persona: orNull(text), title: text, author_note: text,
    forked_from: orNull(text), wallpaper: orNull(image), wallpaper_opacity: number, backdrop: word<Backdrop>({ auto: true, none: true, image: true }),
    backdrop_strength: orNull(number), play_style: text,
    play_overrides: orNull(partOf<PlayOverrides>({
      history_limit: whole, reply_length: length, reminders: word<Reminders>({ essential: true, normal: true, rich: true, all: true }),
    })),
    host_model: orNull(text),
    memory: shape<ExportConversation["memory"]>({ position: whole, summary: text, summary_own: text }),
    created_at: date, updated_at: date, incomplete: flag, versions_lost: flag,
  }),
  message: shape<ExportMessage>({
    kind: one("message"), conversation: text, id: text, role: one("user", "assistant"), position: whole, variants: list(text),
    active_index: whole, meta: isObject, created_at: date,
  }),
  fact: shape<ExportFact>({
    kind: one("fact"), conversation: text, id: text, content: text, source_position: whole, is_pinned: flag,
    source: one("auto", "user"), created_at: date, previous_content: orNull(text), corrected_at: orNull(whole),
    outdated_at: orNull(whole), forgotten_at: orNull(date), earlier_corrections: list(pair(whole, text)),
  }),
  summary: shape<ExportSummary>({
    kind: one("summary"), conversation: text, position: whole, summary: text, typed: one(0, 1, 2), own: text,
  }),
};

const header = shape<ExportHeader>({
  format: one(EXPORT_FORMAT), version: one(EXPORT_VERSION), export: text, store: text, edition: one("anna"),
  created_at: date, part: whole,
});

describe("the sample export", () => {
  test("each line is of the kind its type says", () => {
    const seen = new Set<string>();
    for (const part of PARTS) {
      const [first, ...rest] = part.map((json) => JSON.parse(json) as Record<string, unknown>);
      expect(header(first), JSON.stringify(first)).toBe(true);
      for (const record of rest.slice(0, -1)) {
        seen.add(record.kind as string);
        expect(RECORDS[record.kind as ExportRecord["kind"]]?.(record), JSON.stringify(record)).toBe(true);
      }
    }
    expect([...seen].sort()).toEqual(Object.keys(RECORDS).sort());
  });

  test("each part ends by what it holds, the last by what the whole export holds", () => {
    const counts = byName(whole);
    const ends = PARTS.map((part) => JSON.parse(part.at(-1)!) as ExportEnd);
    for (const [n, end] of ends.entries()) {
      const told = { kind: one("end"), part: one(n + 1), last: one(n === 1), records: one(PARTS[n].length - 2) };
      expect((n === 1 ? shape<Required<ExportEnd>>({ ...told, counts }) : shape<Omit<ExportEnd, "counts">>(told))(end)).toBe(true);
    }
    const kinds = PARTS.flatMap((part) => part.slice(1, -1)).map((json) => (JSON.parse(json) as ExportRecord).kind);
    const counted = Object.fromEntries(Object.keys(RECORDS).map((kind) => [kind, kinds.filter((k) => k === kind).length]));
    expect(ends[1].counts).toEqual(counted);
  });

  test("a line is written as the sample holds it, one value and its end", () => {
    for (const json of PARTS.flat()) expect(line(JSON.parse(json))).toBe(`${json}\n`);
  });
});

test("the server reads the version and the format this side writes", () => {
  const python = read("backend/app/models/export_format.py");
  expect(/^EXPORT_VERSION = (\d+)$/m.exec(python)?.[1]).toBe(String(EXPORT_VERSION));
  expect(/^EXPORT_FORMAT = "(.+)"$/m.exec(python)?.[1]).toBe(EXPORT_FORMAT);
});

// ---- What the browser edition keeps, and what becomes of it.

/** `true` when A and B are the same type, and no value at all when they are not. The names are
 *  compared too: a type with one more field, left out at will, passes for the one without. */
type Same<A, B> = [A, keyof A] extends [B, keyof B] ? ([B, keyof B] extends [A, keyof A] ? true : never) : never;

// What the interface holds of each thing is what the file holds of it, but for what is named apart.
// One that gains a field, left out at will or not, makes this file not compile, until the format has
// it, under its next version, or it is named here with the rest.
test("each thing holds the same fields in the interface and in the file", () => {
  const card: Same<CardCharacter, ExportReading> = true;
  const file: Same<StoredCard, NonNullable<ExportCharacter["card"]>> = true;
  const entry: Same<LoreEntryInput, ExportLoreEntry> = true;
  const way: Same<WayFields, ExportWayFields> = true;
  // The portrait is an image of the file, and the settings name the default.
  const persona: Same<Omit<Persona, "avatar_url" | "is_default">, Omit<ExportPersona, "kind" | "avatar">> = true;
  // The text shown is one of the versions.
  const message: Same<Omit<Message, "content" | "conversation_id">, Omit<ExportMessage, "kind" | "conversation">> = true;
  expect([card, file, entry, way, persona, message]).toEqual(Array(6).fill(true));
});

/** A field of the first line, a kind of line, or a field of one. */
type Place = `header.${keyof ExportHeader}` | { [K in ExportRecord["kind"]]: K | `${K}.${Extract<ExportRecord, { kind: K }> extends infer R ? keyof R & string : never}` }[ExportRecord["kind"]];
/** The fields a type names, without the "any other" of a root read loosely. */
type Named<T> = keyof { [K in keyof T as string extends K ? never : K]: T[K] };
/** Each field and where an export puts it, or null when it stays behind. A field the edition gains
 *  has no place until it is given one here, and this file does not compile. */
type Kept<F extends PropertyKey> = Record<F, Place | null>;

const KEYS: Kept<keyof typeof keys> = {
  settings: "settings", character: "character", persona: "persona", lore: "character.lore_entries", card: "character.card",
  notes: "character.creator_notes_multilingual", greetings: "character.greeting", media: "image", story: "conversation",
  page: "message", variant: "message.variants", memory: "fact", summary: "summary", memorySlice: "fact",
  schema: null, clock: null, swept: null, device: null, turn: null, turnStop: null, assist: null, assistStop: null,
  assistPart: null, hostModel: null,
};
/** The start of the keys that stay, as the page names them. */
const STAYING: Partial<Record<keyof typeof keys, string>> = {
  schema: "meta/…", clock: "meta/…", swept: "meta/…", device: "dev/all", turn: "t/…", turnStop: "t/…", assist: "t/assist/…",
  assistStop: "t/assist/…", assistPart: "ta/…", hostModel: "hm/…",
};

/** The root of `set/app`, then the settings among its `values`. */
const appKept: Kept<keyof App> = { values: "settings", default_persona: "settings.default_persona" };
const settingsKept: Kept<keyof Settings> = {
  global_instructions: "settings.global_instructions", auto_memory: "settings.auto_memory", update_check: null,
};
const cardKept: Kept<Named<CardRoot>> = {
  id: "character.id", name: "character.name", lore: "character.lore_entries", card: "character.card",
  notes: "character.creator_notes_multilingual", greet: "character.greeting", avatar: "character.avatar",
  deleting: null, excerpt: null, excerpt_rule: null,
};
type CardPointer = NonNullable<CardRoot["card"]>;
const cardFileKept: Kept<keyof CardPointer | keyof NonNullable<CardPointer["print"]>> = {
  format: "character.card", read_at: "character.card", set: null, count: null, hash: null, print: null, size: null,
};
const personaKept: Kept<keyof PersonaRoot> = {
  id: "persona.id", name: "persona.name", description: "persona.description", avatar: "persona.avatar",
  created_at: "persona.created_at", updated_at: "persona.updated_at",
};
const imageKept: Kept<keyof Stored | keyof Prepared["value"]> = { media: "image", type: "image.type", data: "image.data", thumb: null };
const storyKept: Kept<keyof Story> = {
  id: "conversation.id", character_id: "conversation.character", persona_id: "conversation.persona", title: "conversation.title",
  author_note: "conversation.author_note", model: "conversation.host_model", forked_from: "conversation.forked_from",
  wallpaper: "conversation.wallpaper", wallpaper_opacity: "conversation.wallpaper_opacity", backdrop: "conversation.backdrop",
  backdrop_strength: "conversation.backdrop_strength", play_style: "conversation.play_style",
  play_overrides: "conversation.play_overrides", created_at: "conversation.created_at", updated_at: "conversation.updated_at",
  client_id: null, rewritten_at: null, edits: null, edit_n: null, edits_floor: null,
  pages: null, tail: null, last_position: null, recent: null,
};
const messageKept: Kept<keyof StoredMessage> = {
  id: "message.id", role: "message.role", variants: "message.variants", active_index: "message.active_index",
  position: "message.position", meta: "message.meta", created_at: "message.created_at", away: null,
};
const versionsKept: Kept<keyof VersionLeaf | keyof VersionLeaf["v"][string]> = {
  m: "message.id", v: "message.variants", t: "message.variants", k: "message.meta",
};
const marksKept: Kept<keyof Marks> = {
  interrupted: "message.meta", ceiling: "message.meta", cut: "message.meta", repeated: "message.meta",
};
const memoryKept: Kept<keyof StoredMemory> = {
  facts: "fact", rows: "summary", summary: "conversation.memory", summary_own: "conversation.memory", position: "conversation.memory",
  running: null, failed: null, left: null, edits_seen: null, sliced: null,
};
const factKept: Kept<keyof StoredFact> = {
  id: "fact.id", content: "fact.content", source_position: "fact.source_position", is_pinned: "fact.is_pinned",
  source: "fact.source", created_at: "fact.created_at", previous_content: "fact.previous_content", corrected_at: "fact.corrected_at",
  earlier_corrections: "fact.earlier_corrections", outdated_at: "fact.outdated_at", forgotten_at: "fact.forgotten_at",
};
const rowKept: Kept<keyof Row | keyof SummaryText> = {
  p: "summary.position", t: "summary.typed", text: "summary.summary", own: "summary.own", k: null,
};

test("what the browser edition keeps and an export leaves is told by the page", () => {
  const page = read("docs/EXPORT-FORMAT.md").split("\n## What stays behind\n")[1].split("\n## ")[0];
  const kept = [
    appKept, settingsKept, cardKept, cardFileKept, personaKept, imageKept, storyKept, messageKept, versionsKept, marksKept, memoryKept,
    factKept, rowKept,
  ];
  const left = kept.flatMap((fields) => Object.entries(fields).filter(([, place]) => place === null).map(([name]) => name));
  const keysLeft = Object.entries(KEYS).filter(([, place]) => place === null).map(([name]) => STAYING[name as keyof typeof keys]);
  expect(left.length).toBeGreaterThan(15);
  expect([...left, ...keysLeft].filter((name) => !page.includes(`\`${name}\``))).toEqual([]);
});
