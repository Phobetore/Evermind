/** Everything a person keeps in this edition, read as the lines of an export file
 *  (docs/EXPORT-FORMAT.md): what the interface shows of it, and nothing it does not show. A line is
 *  made for a reader that refuses the whole file for one it cannot take, so what a root written by
 *  hand, or before a field existed, holds out of its bounds is written as the interface shows it.
 *
 *  A few personas, cards or conversations are read at a time, and nothing of one is kept here once its
 *  lines are given, however many there are. */
import { BUILT_IN, everyWay, FIELDS, wayOf, type PlayStyles } from "@/engine/ways";
import { isWritable, pyStrip } from "@/engine/text";
import type { PlayOverrides, Way } from "@/types";
import {
  EXPORT_FORMAT, EXPORT_VERSION,
  type ExportCharacter, type ExportFact, type ExportHeader, type ExportImage, type ExportLoreEntry, type ExportReading,
  type ExportRecord, type ExportSettings, type ExportSummary, type ExportWay, type ExportWayFields,
} from "../exportFormat";
import type { Asking, CardCharacter, LoreEntryInput, StoredCard } from "../types";
import { characters, entryOf, isId, shownCard, wholeCard, type CardRoot } from "./characters";
import { serverNow } from "./clock";
import * as kv from "./kv";
import { fromDataUrl, whole as wholeImage, type Stored } from "./media";
import {
  empty, inPassing, memoryDue, owed, readMemory, settleOwed, textsOf,
  type Line as SummaryText, type Row, type StoredFact, type StoredMemory, type Texts,
} from "./memories";
import type { PersonaRoot } from "./personas";
import { keys } from "./schema";
import type { App } from "./settings";
import { hashOf } from "./slices";
import * as story from "./story";
import * as turnRoot from "./turnRoot";
import { overridesField } from "./ways";
import { wellFormed } from "./whole";

/** How far the reading is: how many personas, cards and conversations are read, of how many. */
export type Progress = { done: number; total: number; stage: "personas" | "characters" | "conversations" };

/** What an export says of itself once everything is read. Each list is of ids. */
export type Collected = {
  /** The lines given, by kind. */
  counts: Record<ExportRecord["kind"], number>;
  /** In the file with what could be read of them. */
  incomplete: { characters: string[]; conversations: string[] };
  /** Not in the file: their root cannot be read, or that of their card. */
  unread: { personas: string[]; characters: string[]; conversations: string[] };
  /** Portraits and backdrops that were not in the storage: what had one has none in the file. */
  images_missing: number;
  /** In the file, but for the reply that was being written as the reading began. */
  writing: string[];
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const textOf = (value: unknown) => (typeof value === "string" ? value : "");
/** A whole number from 0, as every position is. */
const countOf = (value: unknown, otherwise = 0) => (Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : otherwise);
const countOrNull = (value: unknown) => (value === null || value === undefined ? null : countOf(value));
const kindOf = (error: unknown) => (error as { kind?: unknown } | null)?.kind;

/** A name of at least one character, `most` at the most. */
const named = (name: string, otherwise: string, most = 200) => [...(name || otherwise)].slice(0, most).join("");

const DATE = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d+)?(Z|[+-]\d\d:\d\d)?$/;
/** What a date that tells no moment is written as: always the same, so that an item which has one
 *  keeps its print from one export to the next. */
const UNTOLD = "1970-01-01T00:00:00+00:00";

/** A date in the one form of the format. The platform's clock writes UTC without naming it. */
function moment(value: unknown): string {
  const told = DATE.exec(textOf(value));
  const ms = told ? Date.parse(`${told[1]}${told[2] ?? "Z"}`) : NaN;
  const out = Number.isNaN(ms) ? UNTOLD : `${new Date(ms).toISOString().slice(0, 19)}+00:00`;
  return DATE.test(out) ? out : UNTOLD;
}

/** The value with U+FFFD for each half of a character, as what a model writes is kept (whole.ts):
 *  no database can hold one, and the file would be refused whole. */
function writable<T>(value: T): T {
  if (typeof value === "string") return (isWritable(value) ? value : wellFormed(value)) as T;
  if (Array.isArray(value)) return value.map(writable) as T;
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([name, inner]) => [writable(name), writable(inner)])) as T;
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
function waysOf(values: Record<string, unknown>) {
  const custom = new Map<string, ExportWay>();
  const overrides: ExportSettings["play_styles"]["overrides"] = {};
  for (const way of everyWay(values)) {
    if (!way.built_in) {
      // Two under one id: the first is the one that plays, and that the interface lists.
      if (!custom.has(way.id)) custom.set(way.id, { id: way.id, name: named(pyStrip(way.name ?? ""), way.id, 60), ...wayFields(way) });
    } else if (way.overridden) {
      const fields = wayFields(way);
      overrides[way.id] = Object.fromEntries(FIELDS.filter((name) => fields[name] !== BUILT_IN[way.id][name]).map((name) => [name, fields[name]]));
    }
  }
  const playing = (id: string | null) =>
    wayOf(values.play_styles as PlayStyles, id, values.default_play_style as string).id || "balanced";
  return { play_styles: { overrides, custom: [...custom.values()] }, playing };
}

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

// ---- The cards.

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

// ---- The memory.

const factLine = (conversation: string, id: string, f: StoredFact): ExportFact => ({
  kind: "fact", conversation, id, content: f.content, source_position: countOf(f.source_position), is_pinned: f.is_pinned, source: f.source,
  created_at: moment(f.created_at), previous_content: f.previous_content, corrected_at: countOrNull(f.corrected_at),
  outdated_at: countOrNull(f.outdated_at),
  // Never null for one that was there, whatever it says: the fact would come back.
  forgotten_at: typeof f.forgotten_at === "string" ? moment(f.forgotten_at) : null,
  earlier_corrections: (f.earlier_corrections ?? []).map(([at, said]) => [countOf(at), said]),
});

const nameOf = (row: Row) => `${row.p}-${row.k}`;

/** A memory as it is exported: whole, with the text of each of its lines that has one. `lost`: part
 *  of it was not in the storage. */
type Remembered = { memory: StoredMemory; texts: Map<string, SummaryText>; lost: boolean };

/** The texts of the lines of `memory`, but for those known already. */
async function withTexts(
  id: string, memory: StoredMemory, known: ReadonlyMap<string, SummaryText>, asking: Asking,
): Promise<Map<string, SummaryText>> {
  const read = await textsOf(id, memory.rows.filter((row) => row.k && !known.has(nameOf(row))), undefined, asking);
  return new Map([...known, ...[...read].map(([row, line]) => [nameOf(row), line] as const)]);
}

/** The memory of a conversation as it is kept. What is missing is looked for once more, on a fresh
 *  read of its root: another window may have written it again meanwhile. */
async function remembered(id: string, asking: Asking): Promise<Remembered> {
  for (let pass = 0; ; pass++) {
    const read = await unlessUnreadable(() => readMemory(id, asking, { passing: true }));
    // Made with its conversation, and never left without: one that is not there was lost.
    if (!read || read === "unreadable") return { memory: empty(), texts: new Map(), lost: true };
    const texts = await withTexts(id, read.memory, new Map(), asking);
    const lost = read.lost || read.memory.rows.some((row) => !texts.has(nameOf(row)));
    if (!lost || pass === 1) return { memory: read.memory, texts, lost };
  }
}

/** The memory once it owes nothing to the story `root`, as the next reply would find it: settled in
 *  the storage, or here alone when it cannot be written, for want of room or because part of it is
 *  lost. A storage that is full is no reason to keep a person from taking what they have with them. */
async function settled(id: string, root: story.Story, was: Remembered, asking: Asking): Promise<Remembered> {
  if (!memoryDue(root, was.memory)) return was;
  let memory: StoredMemory | null = null;
  let fresh: Texts = new Map();
  try {
    memory = await settleOwed(id, root);
  } catch (error) {
    if (kindOf(error) === "network") throw error;
  }
  if (!memory) {
    const back = await owed(id, was.memory, root);
    memory = back?.memory ?? was.memory;
    fresh = back?.texts ?? fresh;
  }
  const texts = await withTexts(id, memory, was.texts, asking);
  for (const row of memory.rows) {
    const line = row.k ? undefined : fresh.get(row.p);
    if (line !== undefined) texts.set(nameOf(row), typeof line === "string" ? { text: line, own: "" } : line);
  }
  return { memory, texts, lost: was.lost };
}

/** One line for each position: where a damaged root has two, the one a cut back there would give, the
 *  last whose text is there. */
function summaryLines(conversation: string, { memory, texts }: Remembered): ExportSummary[] {
  const out = new Map<number, ExportSummary>();
  for (const row of memory.rows) {
    const line = texts.get(nameOf(row));
    const position = countOf(row.p);
    if (line) out.set(position, { kind: "summary", conversation, position, summary: line.text, typed: row.t as 0 | 1 | 2, own: line.own });
  }
  return [...out.values()];
}

// ---- The reading.

/** What `work` reads, null for what is no longer there, or "unreadable" for a value this edition does
 *  not know the shape of, or that names what no key can: the rest of the export goes on without it,
 *  and says so. Anything else stops the export: a storage that gives no answer has lost nothing. */
async function unlessUnreadable<T>(work: () => Promise<T>): Promise<T | null | "unreadable"> {
  try {
    return await work();
  } catch (error) {
    if (kindOf(error) === "not_found") return null;
    if (kindOf(error) === "schema" || (error as { code?: unknown }).code === "invalid_path") return "unreadable";
    throw error;
  }
}

/** Gives the page its turn. By a message, as a page in the background has its timers held back to one
 *  a second, then one a minute. */
const breath = () => new Promise<void>((resolve) => {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => {
    port1.close();
    resolve();
  };
  port2.postMessage(null);
});

/** The first line of each part of a new export, but for its number. A storage too full to keep the
 *  name it is given has another at its next export: what comes from it then comes again, as a copy. */
export async function header(): Promise<Omit<ExportHeader, "part">> {
  let store = kv.id32();
  try {
    const done = await kv.update<App>(keys.settings, (app) => (app && !textOf(app.store) ? { ...app, store } : undefined));
    store = textOf(done.after?.store) || store;
  } catch (error) {
    if (kindOf(error) !== "storage_full") throw error;
  }
  return { format: EXPORT_FORMAT, version: EXPORT_VERSION, export: kv.id32(), store, edition: "anna", created_at: moment(await serverNow()) };
}

/** How many personas, cards or conversations are read at once. An export is mostly a wait for one
 *  answer after another, three to six in a row for each of them; no more than these, as what is read
 *  ahead is held until its turn comes. */
const AT_ONCE = 4;

/** Each item, in order, with what `read` gives of it, the next ones asked for ahead. */
async function* ahead<I, T>(items: readonly I[], read: (item: I) => Promise<T>): AsyncGenerator<[I, T]> {
  const going: Promise<T>[] = [];
  for (const [n, item] of items.entries()) {
    while (going.length < AT_ONCE && n + going.length < items.length) {
      const next = read(items[n + going.length]);
      // Told when its turn comes, and to nobody if the export ends before.
      next.catch(() => {});
      going.push(next);
    }
    yield [item, await going.shift()!];
  }
}

/** The id an image has in the file, null for none, and its line, for whoever asked for it first. */
type Picture = { id: string | null; line: ExportImage | null };

/** The lines of an export, in the order the format gives them, then what was read and what could not
 *  be. `signal` stops it between two reads, with its reason; so does a storage that gives no answer. */
export async function* collect(onProgress: (at: Progress) => void, signal?: AbortSignal): AsyncGenerator<ExportRecord, Collected> {
  const asking: Asking = { signal };
  const said: Collected = {
    counts: { settings: 0, image: 0, persona: 0, character: 0, conversation: 0, message: 0, fact: 0, summary: 0 },
    incomplete: { characters: [], conversations: [] }, unread: { personas: [], characters: [], conversations: [] },
    images_missing: 0, writing: [],
  };
  const counted = <R extends ExportRecord>(line: R): R => {
    said.counts[line.kind]++;
    return line.kind === "image" ? line : writable(line);
  };

  // The conversations first: what one of them names was made before it, and is in the listings after.
  const lines = await kv.asked((gone) => story.lines(gone), asking);
  const listed = (prefix: string) => kv.asked((gone) => kv.listKeys(prefix, gone), asking)
    .then((items) => items.map((item) => item.key.slice(prefix.length)).filter(isId));
  const [people, cards, writing, app] = await Promise.all([
    listed("per/"), listed("char/"), kv.asked(() => turnRoot.running(), asking), kv.read<App>(keys.settings, asking),
  ]);
  let done = 0;
  const step = (stage: Progress["stage"], by = 1) => onProgress({ done: (done += by), total: people.length + cards.length + lines.length, stage });
  step("personas", 0);

  /** The id of each image read, by the name it is kept under. */
  const images = new Map<string, Promise<string | null>>();
  async function pictureOf(stored: Stored | null | undefined): Promise<Picture> {
    const name = textOf(stored?.media);
    if (!name) return { id: null, line: null };
    const known = images.get(name);
    if (known) return { id: await known, line: null };
    const reading = picture(name, asking);
    const id = reading.then((read) => read?.id ?? null);
    id.catch(() => {});
    images.set(name, id);
    const line = await reading;
    if (!line) said.images_missing++;
    return { id: await id, line };
  }
  /** The images written: two pictures kept apart, as a branch's backdrop is from its source's, are one. */
  const pictures = new Set<string>();
  function* image({ line }: Picture): Generator<ExportImage, void> {
    if (!line || pictures.has(line.id)) return;
    pictures.add(line.id);
    yield counted(line);
  }

  const values = app?.value.values ?? {};
  const { play_styles, playing } = waysOf(values);
  const offered = app?.value.default_persona ?? null;
  yield counted({
    kind: "settings", global_instructions: textOf(values.global_instructions), auto_memory: values.auto_memory !== false, play_styles,
    default_play_style: playing(null), default_persona: offered !== null && people.includes(offered) ? offered : null,
  });

  const readPersona = (id: string) => unlessUnreadable(async () => {
    const root = await kv.read<PersonaRoot>(keys.persona(id), asking, { passing: true });
    return root && { value: root.value, avatar: await pictureOf(root.value.avatar) };
  });
  const personas = new Set<string>();
  for await (const [id, read] of ahead(people, readPersona)) {
    if (read === "unreadable") said.unread.personas.push(id);
    else if (read) {
      const { value, avatar } = read;
      yield* image(avatar);
      personas.add(id);
      yield counted({
        kind: "persona", id, name: named(textOf(value.name), "?"), description: textOf(value.description), avatar: avatar.id,
        created_at: moment(value.created_at), updated_at: moment(value.updated_at),
      });
    }
    step("personas");
  }

  const readCard = (id: string) => unlessUnreadable(async () => {
    const { card, avatar } = await kv.asked(() => wholeCard(id), asking);
    const [kept, portrait] = await Promise.all([
      card.has_card ? unlessUnreadable(() => kv.asked(() => characters.card(id), asking)) : null, pictureOf(avatar),
    ]);
    return { card, file: kept && kept !== "unreadable" ? await fileOf(kept) : null, avatar: portrait };
  });
  const written = new Set<string>();
  for await (const [id, read] of ahead(cards, readCard)) {
    if (read === "unreadable") said.unread.characters.push(id);
    else if (read) {
      const { card, file, avatar } = read;
      const incomplete = card.incomplete === true || (card.has_card && !file);
      if (incomplete) said.incomplete.characters.push(id);
      yield* image(avatar);
      written.add(id);
      const { kind: card_kind, ...fields } = cardFields(card);
      yield counted({
        ...fields, kind: "character", id, card_kind, is_favorite: card.is_favorite, avatar: avatar.id, card: file,
        created_at: moment(card.created_at), updated_at: moment(card.updated_at), incomplete,
      });
    }
    step("characters");
  }

  const readConversation = (id: string) => unlessUnreadable(() => inPassing(id, async () => {
    // The memory before the story, as a pass reads it: every change it took into account is then in
    // the story read, and it tells no message the story lacks.
    const was = await remembered(id, asking);
    const got = await story.readWhole(id, asking, { passing: true });
    if (!got) return null;
    const [memory, wallpaper] = await Promise.all([settled(id, got.story, was, asking), pictureOf(got.story.wallpaper)]);
    return { ...got, root: got.story, remembered: memory, wallpaper };
  }));
  /** The ids given to the messages and to the facts, of the whole file. */
  const used = { message: new Set<string>(), fact: new Set<string>() };
  for await (const [{ id, character_id }, read] of ahead(lines, (line) =>
    written.has(line.character_id) ? readConversation(line.id) : Promise.resolve(null))) {
    // Its card is there, and cannot be read: a line of it would name what the file does not hold.
    if (read === "unreadable" || said.unread.characters.includes(character_id)) said.unread.conversations.push(id);
    else if (read) yield* conversation(id, character_id, read);
    step("conversations");
    await breath();
  }
  return said;

  function* conversation(
    id: string, character: string, read: Exclude<Awaited<ReturnType<typeof readConversation>>, null | "unreadable">,
  ): Generator<ExportRecord, void> {
    const { root, messages, versionsLost, wallpaper, remembered: { memory, lost } } = read;
    const incomplete = read.incomplete || lost;
    if (incomplete) said.incomplete.conversations.push(id);
    if (writing.has(id)) said.writing.push(id);
    const played = story.wayOf(root);
    const opacity = typeof root.wallpaper_opacity === "number" ? root.wallpaper_opacity : 0.25;
    yield* image(wallpaper);
    yield counted({
      kind: "conversation", id, character,
      persona: root.persona_id !== null && personas.has(root.persona_id) ? root.persona_id : null,
      title: textOf(root.title), author_note: textOf(root.author_note), forked_from: textOf(root.forked_from) || null,
      wallpaper: wallpaper.id, wallpaper_opacity: Math.min(Math.max(opacity, 0), 1), ...story.backdropOf(root),
      play_style: playing(played.play_style), play_overrides: adjusted(played.play_overrides),
      host_model: typeof root.model === "string" ? root.model : null,
      memory: { position: countOf(memory.position), summary: memory.summary, summary_own: memory.summary_own },
      created_at: moment(root.created_at), updated_at: moment(root.updated_at), incomplete, versions_lost: versionsLost,
    });
    let next = 0;
    for (const kept of messages) {
      const m = story.shown(kept, id);
      // Never before the one it follows, as it is shown after it, whatever its page says.
      const position = Math.max(countOf(m.position), next);
      next = position + 1;
      yield counted({
        kind: "message", conversation: id, id: once(used.message, m.id, `${id}-${position}`), role: m.role === "user" ? "user" : "assistant",
        position, variants: m.variants.map(textOf), active_index: m.active_index, meta: m.meta, created_at: moment(m.created_at),
      });
    }
    for (const [n, f] of memory.facts.entries()) yield counted(factLine(id, once(used.fact, f.id, `${id}-fact-${n}`), f));
    for (const line of summaryLines(id, read.remembered)) yield counted(line);
  }
}

/** An image as it is kept, whole, named by its bytes; null when it is not there, or is none a reader
 *  takes. */
async function picture(name: string, asking: Asking): Promise<ExportImage | null> {
  try {
    const url = await wholeImage(name, asking);
    if (!url) return null;
    const { type, bytes } = fromDataUrl(url);
    if (type !== "image/png" && type !== "image/jpeg" && type !== "image/webp") return null;
    return { kind: "image", id: await hashOf(bytes), type, data: url.slice(url.indexOf(",") + 1) };
  } catch (error) {
    if (kindOf(error) === "schema" || kindOf(error) === "unsupported_image") return null;
    throw error;
  }
}
