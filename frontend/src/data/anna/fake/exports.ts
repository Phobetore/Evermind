import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { expect, vi } from "vitest";
import { newLoreEntry } from "@/lib/loreEntry";
import { line, type ExportEnd, type ExportHeader, type ExportImage, type ExportRecord } from "../../exportFormat";
import { flaws } from "../../exportFormat.fixture";
import type { CharacterInput, ExportProgress, LoreEntryInput, PreparedExport } from "../../types";
import type { Prepared } from "../media";
import type { StoredFact, StoredMemory, Texts } from "../memories";
import type { Fields, StoredMessage } from "../story";
import { FakeHost, FakeStore, type Call } from "./store";
import { openWindow } from "./window";

// What the tests of an export share: a storage written as the interface writes it, and an export read
// from it. Every export read here is held to the format by `flaws`, whatever its test looks at: the
// fields of its lines, their bounds, their order, and what they name.

export type Hook = (call: Call, key: string) => void | Promise<void>;

/** In place of the canvas: the file as it is, so that two pictures stay two. */
async function asItIs(file: File, kind: "avatar" | "backdrop"): Promise<Prepared> {
  const value = { type: file.type, data: Buffer.from(await file.arrayBuffer()).toString("base64") };
  return kind === "avatar" ? { value, thumb: "data:image/webp;base64,AAAA" } : { value };
}

/** The server as a test sees it, with no window in between. */
export function server(store: FakeStore) {
  const { storage } = new FakeHost(store);
  const s = {
    value: async <T = Record<string, unknown>>(key: string) => (await storage.get({ key })).value as T,
    /** Written by hand, its line of the listing left as it was. */
    put: async (key: string, value: unknown) => {
      const item = (await storage.list({ prefix: key })).items.find((i) => i.key === key);
      await storage.set({ key, value, metadata: item?.metadata ?? {} });
    },
    drop: (key: string) => storage.delete({ key }),
    keys: async (prefix: string) => {
      const out: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await storage.list({ prefix, limit: 500, ...(cursor ? { cursor } : {}) });
        out.push(...page.items.map((i) => i.key));
        cursor = page.next_cursor ?? undefined;
      } while (cursor);
      return out;
    },
    /** A root changed by hand. */
    edit: async <T = Record<string, unknown>>(key: string, change: (value: T) => void) => {
      const value = await s.value<T>(key);
      change(value);
      await s.put(key, value);
    },
  };
  return s;
}

/** A window, its modules and every call it made, with the key each named; `s`, its server. Opened one
 *  after the other, never at once. */
export async function windowOn(store: FakeStore) {
  vi.doMock("../media", async (real) => ({ ...(await real<object>()), prepare: asItIs }));
  const { data, host } = await openWindow(store);
  const [exporter, kv, memories, story, turnRoot] = await Promise.all([
    import("../export"), import("../kv"), import("../memories"), import("../story"), import("../turnRoot"),
  ]);
  const calls: { call: Call; key: string }[] = [];
  const w = { data, host, exporter, kv, memories, story, turnRoot, calls, store, s: server(store), hook: null as Hook | null };
  host.beforeCall = async (call, key) => {
    calls.push({ call, key });
    await w.hook?.(call, key);
  };
  return w;
}

export type Win = Awaited<ReturnType<typeof windowOn>>;

export const count = (w: Win, call: Call, key: RegExp) => w.calls.filter((c) => c.call === call && key.test(c.key)).length;
export const writes = (w: Win) => w.calls.filter((c) => c.call === "set" || c.call === "delete").map((c) => c.key);

/** Everything an export reads, as the file holds it, and what it says of it. `at`: called at each
 *  line, before the next is given. */
export async function taken(w: Win, options: { signal?: AbortSignal; at?: (line: ExportRecord) => unknown } = {}) {
  const steps: ExportProgress[] = [];
  const lines: ExportRecord[] = [];
  const said = await w.exporter.collect((given) => {
    lines.push(JSON.parse(line(given)) as ExportRecord);
    return options.at?.(given);
  }, (at) => void steps.push(at), options.signal);
  expect(flaws(lines)).toEqual([]);
  const { counts } = said;
  expect(counts).toEqual(Object.fromEntries(Object.keys(counts).map((kind) => [kind, lines.filter((l) => l.kind === kind).length])));
  return { lines, steps, said };
}

/** A part of an export, read as a reader reads one: whether it is compressed told by its first two
 *  bytes, and its lines cut at "\n" alone. `size`: of all its lines; `first`: of the first after its
 *  header. */
export async function read({ blob }: PreparedExport["parts"][number]) {
  const bytes = Buffer.from(await blob.arrayBuffer());
  const zipped = bytes[0] === 0x1f && bytes[1] === 0x8b;
  const text = (zipped ? gunzipSync(bytes) : bytes).toString("utf8");
  const lines = text.split("\n");
  // The last line has its end as the others do.
  expect(lines.pop()).toBe("");
  return {
    zipped, text, size: Buffer.byteLength(text), first: Buffer.byteLength(lines[1]) + 1, header: JSON.parse(lines[0]) as ExportHeader,
    lines: lines.slice(1, -1).map((json) => JSON.parse(json) as ExportRecord), end: JSON.parse(lines.at(-1)!) as ExportEnd,
  };
}

/** Another window on the same store, which knows none of what the first one wrote. */
export const anew = (w: Win) => windowOn(w.store);

/** The lines of one kind. */
export const of = <K extends ExportRecord["kind"]>(lines: ExportRecord[], kind: K) =>
  lines.filter((l): l is Extract<ExportRecord, { kind: K }> => l.kind === kind);

export const NOW = "2026-11-12T10:00:00+00:00";
/** What stands for a date that is not told. */
export const UNTOLD = "1970-01-01T00:00:00+00:00";
export const GONE = "f".repeat(32);

export function card(over: Partial<CharacterInput> = {}): CharacterInput {
  return {
    kind: "character", name: "Vane", tagline: "", description: "", personality: "", scenario: "",
    greeting: "", alternate_greetings: [], example_dialogues: "", system_prompt: "",
    post_history_instructions: "", creator_notes: "", tags: [], creator: "", character_version: "",
    nickname: "", character_note: "", character_note_depth: 4, character_note_role: "system",
    creator_notes_multilingual: {}, card_rules: 2, ...over,
  };
}

export const entry = (n: number, over: Partial<LoreEntryInput> = {}): LoreEntryInput => ({ ...newLoreEntry([`key ${n}`], `Entry ${n}.`), ...over });

/** How the bytes of each type begin: an export looks at that, and at nothing after it. */
const BEGINS = { "image/png": "\x89PNG\r\n\x1a\n", "image/jpeg": "\xff\xd8\xff", "image/webp": "RIFF\x04\0\0\0WEBP" };
type PictureType = keyof typeof BEGINS;
const bytesOf = (words: string, type: PictureType) => Buffer.from(BEGINS[type] + words, "latin1");
/** A picture that its words tell from the others. */
export const picture = (words: string, type: PictureType = "image/png") => new File([bytesOf(words, type)], "a.png", { type });
export const printOf = (held: string | Uint8Array) => createHash("sha256").update(held).digest("hex");
/** The line of such a picture in the file, worked out apart from the edition. */
export function pictureLine(words: string, type: PictureType = "image/png"): ExportImage {
  const bytes = bytesOf(words, type);
  return { kind: "image", id: printOf(bytes), type, data: bytes.toString("base64") };
}

/** A window on a store that holds one card. */
export async function scene(over: Partial<CharacterInput> = {}) {
  const w = await windowOn(new FakeStore());
  return { w, card: (await w.data.characters.create(card(over))).id };
}

export const message = (w: Win, position: number, over: Partial<StoredMessage> = {}): StoredMessage => ({
  id: w.kv.id32(), role: position % 2 ? "user" : "assistant", variants: [`Turn ${position}.`], active_index: 0,
  position, meta: {}, created_at: NOW, ...over,
});
/** Turns 0 to `last`. */
export const turns = (w: Win, last: number) => Array.from({ length: last + 1 }, (_, n) => message(w, n));

export const fact = (w: Win, content: string, over: Partial<StoredFact> = {}): StoredFact => ({
  id: w.kv.id32(), content, source_position: 1, is_pinned: false, source: "auto", created_at: NOW, previous_content: null,
  corrected_at: null, ...over,
});
/** So many facts of 300 characters, numbered from `from`. */
export const facts = (w: Win, many: number, from = 0) => Array.from({ length: many }, (_, i) => fact(w, `${from + i}:`.padEnd(300, "f")));
export const rows = (...positions: number[]) => positions.map((p) => ({ p, t: 0, k: "" }));
export const texts = (...positions: number[]): Texts => new Map(positions.map((p) => [p, { text: `Told to ${p}.`, own: "" }]));

/** A conversation with these messages and this memory, written as conversations.ts writes one. */
export async function told(
  w: Win, character: string, messages: StoredMessage[], over: Partial<Fields> = {}, memory: Partial<StoredMemory> = {}, of: Texts = new Map(),
) {
  const id = w.kv.id32();
  await Promise.all([w.memories.seed(id, { ...w.memories.empty(), ...memory }, of), w.turnRoot.seed(id)]);
  await w.story.create(id, {
    character_id: character, persona_id: null, title: "", author_note: "", model: null, client_id: null, forked_from: null,
    wallpaper: null, wallpaper_opacity: 0.25, backdrop: "auto", backdrop_strength: null, play_style: "balanced",
    play_overrides: null, created_at: NOW, updated_at: NOW, ...over,
  }, messages);
  return id;
}
