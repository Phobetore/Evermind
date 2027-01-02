import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import type { Message, Persona, Settings, WayFields } from "@/types";
import type { CardRoot } from "./anna/characters";
import type { Prepared, Stored } from "./anna/media";
import type { Line as SummaryText, Row, StoredFact, StoredMemory } from "./anna/memories";
import type { PersonaRoot } from "./anna/personas";
import type { keys } from "./anna/schema";
import type { App } from "./anna/settings";
import type { Marks, Story, StoredMessage, VersionLeaf } from "./anna/story";
import {
  atMost, EXPORT_FORMAT, EXPORT_VERSION, line,
  type ExportCharacter, type ExportEnd, type ExportHeader, type ExportLoreEntry, type ExportMessage, type ExportPersona,
  type ExportReading, type ExportRecord, type ExportWayFields,
} from "./exportFormat";
import { RECORDS, byName, flaws, header, one, shape, whole } from "./exportFormat.fixture";
import type { CardCharacter, LoreEntryInput, StoredCard } from "./types";

// The sample that backend/tests/test_export_format.py reads with the server's models, read here
// against the types the browser edition writes its lines by: a field one side does not have, or
// holds as something else, fails on one side or the other.

const at = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
const read = (path: string) => readFileSync(at(path), "utf8").replaceAll("\r\n", "\n");
// Cut at "\n" alone: a text holds U+2028 and U+0085 as they are.
const PARTS = [1, 2].map((n) => read(`backend/tests/exports/v1-every-field-${n}of2.evermind`).split("\n").slice(0, -1));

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

  test("the checks take the lines of the sample, and tell each way they could be wrong", () => {
    const lines = PARTS.flatMap((part) => part.slice(1, -1)).map((json) => JSON.parse(json) as ExportRecord);
    expect(flaws(lines)).toEqual([]);
    const at = (kind: ExportRecord["kind"], n = 0) => lines.indexOf(lines.filter((l) => l.kind === kind)[n]);
    const without = (n: number) => lines.filter((_, i) => i !== n);
    const changed = (n: number, fields: object) => lines.map((l, i) => (i === n ? { ...l, ...fields } as ExportRecord : l));
    const place = (lines[at("message")] as ExportMessage).position;
    const wrong: Record<string, ExportRecord[]> = {
      "refused": changed(at("persona"), { name: "" }),
      "is there twice": [...lines, lines[at("settings")]],
      "does not come before it": without(at("image")),
      "no line of settings": without(at("settings")),
      "comes after": [...without(at("persona")), lines[at("persona")]],
      "is out of its place": [...without(at("message")), lines[at("message")]],
      "message at": changed(at("message", 1), { position: place }),
    };
    for (const [told, altered] of Object.entries(wrong)) expect(flaws(altered).join("\n"), told).toContain(told);
  });

  // Those the types do not tell, each tried by the server's models too (test_export_format.py).
  test("both sides take the same values", () => {
    const tried = JSON.parse(read("backend/tests/exports/v1-taken.json")) as
      { of: "settings" | "conversation"; with?: object; way?: object; taken: boolean }[];
    const lines = PARTS.flatMap((part) => part.slice(1, -1)).map((json) => JSON.parse(json) as ExportRecord);
    for (const { of, with: fields, way, taken } of tried) {
      const line = { ...lines.find((l) => l.kind === of)!, ...fields };
      if (line.kind === "settings") {
        const [first, ...others] = line.play_styles.custom;
        line.play_styles = { ...line.play_styles, custom: [{ ...first, ...way }, ...others] };
      }
      expect(RECORDS[of](line), JSON.stringify({ of, fields, way })).toBe(taken);
    }
    expect(new Set(tried.map(({ taken }) => taken))).toEqual(new Set([true, false]));
  });

  test("no line has more bytes than it is told it may, told without writing it", () => {
    const lines = [
      ...PARTS.flat().map((json) => JSON.parse(json) as unknown), -1.2345678901234567e-300, [[], {}, null, true, false, "", -0.5],
      { "\u0001\u{1f30a}\"": "\u0000\\\"\ud83d€é" }, { ["\u0000".repeat(50)]: 1 },
    ];
    for (const held of lines) {
      const json = JSON.stringify(held);
      expect(atMost(held), json.slice(0, 200)).toBeGreaterThanOrEqual(new TextEncoder().encode(json).length);
    }
    expect(atMost("\u0000".repeat(9))).toBe(JSON.stringify("\u0000".repeat(9)).length);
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
  assistPart: null, hostModel: null, spending: null, spendDay: null,
};
/** The start of the keys that stay, as the page names them. */
const STAYING: Partial<Record<keyof typeof keys, string>> = {
  schema: "meta/…", clock: "meta/…", swept: "meta/…", device: "dev/all", turn: "t/…", turnStop: "t/…", assist: "t/assist/…",
  assistStop: "t/assist/…", assistPart: "ta/…", hostModel: "hm/…", spending: "meta/spending", spendDay: "spend/…",
};

/** The root of `set/app`, then the settings among its `values`. */
const appKept: Kept<keyof App> = { values: "settings", default_persona: "settings.default_persona", store: "header.store" };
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
  running: null, failed: null, left: null, edits_seen: null, sliced: null, misses: null,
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
