/** Cards, as this edition keeps them. A card is one root, `char/{id}`; what does not fit in one
 *  value goes in slices it names, written once by the update of the root: its lorebook
 *  (`lore/…`), the card it was read from (`card/…`) and, when they are large, its greetings
 *  (`greet/…`) and its notes by language (`notes/…`). Its portrait is a leaf of its own (`media/…`). */
import type { Character, CharacterTile, CharacterWithLore, Kind, LoreEntry, NoteRole } from "@/types";
import { EXCERPT_RULE, cardExcerpt, cardsFound } from "@/engine/excerpt";
import { pyStrip } from "@/engine/text";
import { NEW_LORE_ENTRY } from "@/lib/loreEntry";
import { oneLineText } from "@/lib/oneLineText";
import type { DataSource } from "../contract";
import { DataError } from "../errors";
import type { Asking, LoreEntryInput, PortraitSizes, StoredCard } from "../types";
import { checkWritable, lengthWithin, refused, wholeNumber } from "./input";
import * as kv from "./kv";
import { placed, prepare, unnamed, whole as wholeImage, type Prepared, type Stored } from "./media";
import { assist } from "./assist";
import { keys } from "./schema";
import { cut, hashOf, join, type Slice } from "./slices";
import { claim, forget } from "./spendStore";
import { letGo, onItsWay } from "./spentHere";
import * as story from "./story";
import { stopBeforeRemoving } from "./turns";
import * as turnRoot from "./turnRoot";

/** What names a set of slices: its name, how many there are, and the print of what they hold. */
type Pointer = { set: string; count: number; hash: string };
/** What tells the text of one card file from any other's: its length, and its hash. */
type Print = { size: number; hash: string };
/** `print`: of the text the card was read from; absent from one kept before its line said it. */
type CardPointer = Pointer & { format: "png" | "json"; read_at: string; print?: Print };

/** `char/{id}`. Read loosely: a root written by an earlier version, or by hand, may lack fields. */
export type CardRoot = {
  [field: string]: unknown;
  id: string;
  name: string;
  lore?: Pointer | null;
  card?: CardPointer | null;
  notes?: Pointer | null;
  /** The greeting and its alternates, when they are in slices: the root then holds "" and []. */
  greet?: Pointer | null;
  avatar?: Stored | null;
  deleting?: boolean;
  /** What the home page shows of the description, and the rule that wrote it (`EXCERPT_RULE`). */
  excerpt?: string;
  excerpt_rule?: number;
};

/** What one card's root may weigh, leaving room under the 262,144 bytes of a value for the list of
 *  writes `kv` adds to it. */
const MAX_CARD = 250_000;
/** What one slice of a lorebook holds, entries whole; one entry alone may go a little past it. */
const MAX_LORE_SLICE = 200_000;
/** The largest whole number JSON and JavaScript both hold exactly, as `WHOLE` in schemas.py. */
const WHOLE = 2 ** 53 - 1;

const TEXTS = [
  "tagline", "description", "personality", "scenario", "greeting", "example_dialogues", "system_prompt",
  "post_history_instructions", "creator_notes", "creator", "character_version", "nickname", "character_note",
] as const;
const LISTS = ["alternate_greetings", "tags"] as const;
/** Every field of a card kept in its root as it is given, notes by language aside. */
const COLUMNS = [
  "kind", "name", ...TEXTS, ...LISTS, "card_rules", "character_note_depth", "character_note_role",
] as const;
const ROLES: readonly NoteRole[] = ["system", "user", "assistant"];

// What a request may hold, checked as the server's schemas check it: the same refusal, a 422, so
// that the interface says the same thing in both editions. Pydantic's sentences, as it words them.

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function bad(sentence: string): never {
  throw refused(sentence);
}

export function textField(value: unknown): string {
  return typeof value === "string" ? value : bad("Input should be a valid string");
}

export function flagField(value: unknown): boolean {
  return typeof value === "boolean" ? value : bad("Input should be a valid boolean");
}

/** A whole number within its bounds: settled by `wholeNumber` first, so that a fraction, NaN or an
 *  infinity is refused as such, and -0 is written 0. */
export function wholeField(value: unknown, least: number, most: number): number {
  if (typeof value !== "number") bad("Input should be a valid integer");
  const number = wholeNumber(value);
  if (number < least) bad(`Input should be greater than or equal to ${least}`);
  if (number > most) bad(`Input should be less than or equal to ${most}`);
  return number;
}

export function oneOf<T>(value: unknown, allowed: readonly T[]): T {
  if (allowed.includes(value as T)) return value as T;
  const named = allowed.map((item) => (typeof item === "string" ? `'${item}'` : String(item)));
  return bad(`Input should be ${named.slice(0, -1).join(", ")} or ${named.at(-1)}`);
}

/** A name as the server's `Name` takes it: on one line first, so that a name of breaks alone is an
 *  empty one, then `Field(min_length=1, max_length=200)`, by code points, as Python counts. */
export function nameField(value: unknown): string {
  const name = oneLineText(textField(value));
  lengthWithin(name, 1, 200);
  return name;
}

function textsField(value: unknown): string[] {
  return Array.isArray(value) ? value.map(textField) : bad("Input should be a valid list");
}

function notesField(value: unknown): Record<string, string> {
  if (!isObject(value)) bad("Input should be a valid dictionary");
  return Object.fromEntries(Object.entries(value).map(([language, text]) => [language, textField(text)]));
}

/** The most of the assistant's jobs a new card may say it was written by. */
const JOBS_MOST = 50;

/** The assistant's jobs that wrote a card not saved yet. */
function jobsField(value: unknown): string[] {
  const jobs = value === undefined ? [] : textsField(value);
  if (jobs.length > JOBS_MOST) bad(`List should have at most ${JOBS_MOST} items after validation, not ${jobs.length}`);
  for (const job of jobs) lengthWithin(job, 1, 64);
  return jobs;
}

/** One entry as `LoreEntryIn` reads it: what is left out takes the server's default. */
function entryField(value: unknown): LoreEntryInput {
  if (!isObject(value)) bad("Input should be a valid dictionary");
  if (value.keys === undefined || value.content === undefined) bad("Field required");
  const given = (name: string) => value[name] !== undefined;
  const pick = <T>(name: keyof typeof NEW_LORE_ENTRY, check: (v: unknown) => T): T =>
    given(name) ? check(value[name]) : (NEW_LORE_ENTRY[name] as T);
  return {
    keys: textsField(value.keys),
    content: textField(value.content),
    enabled: pick("enabled", flagField),
    origin: value.origin === undefined || value.origin === null ? null : wholeField(value.origin, 0, WHOLE),
    comment: pick("comment", textField),
    constant: pick("constant", flagField),
    selective: pick("selective", flagField),
    secondary_keys: given("secondary_keys") ? textsField(value.secondary_keys) : [],
    selective_logic: pick("selective_logic", (v) => wholeField(v, 0, 3) as 0 | 1 | 2 | 3),
    insertion_order: pick("insertion_order", (v) => wholeField(v, -WHOLE, WHOLE)),
    position: pick("position", (v) => wholeField(v, 0, 7)),
    depth: pick("depth", (v) => wholeField(v, 0, WHOLE)),
    role: pick("role", (v) => oneOf(v, ROLES)),
    whole_words: pick("whole_words", flagField),
    exclude_recursion: pick("exclude_recursion", flagField),
    prevent_recursion: pick("prevent_recursion", flagField),
  };
}

/** The export writes each entry over the entry of the card it came from: two would fight over it.
 *  Checked on the entries as they came, before any is dropped, as the server's validator sees them. */
function entriesField(value: unknown): LoreEntryInput[] {
  if (!Array.isArray(value)) bad("Input should be a valid list");
  const entries = value.map(entryField);
  const origins = entries.map((entry) => entry.origin).filter((origin) => origin !== null);
  if (new Set(origins).size !== origins.length) bad("two entries cannot come from the same entry of the card");
  return entries;
}

type CheckedCard = { text: string; format: "png" | "json"; other_text: string | null; read: Fields };

/** `OriginalCardIn`: the card's text, its format, the PNG's other chunk, and what was read from it. */
function cardField(value: unknown): CheckedCard {
  if (!isObject(value)) bad("Input should be a valid dictionary");
  if (value.text === undefined || value.format === undefined || value.read === undefined) bad("Field required");
  const text = textField(value.text);
  lengthWithin(text, 2, Infinity);
  return {
    text,
    format: oneOf(value.format, ["png", "json"] as const),
    other_text: value.other_text === undefined || value.other_text === null ? null : textField(value.other_text),
    read: fieldsOf(value.read, false),
  };
}

/** The fields of a request, checked. */
type Fields = Partial<Record<(typeof COLUMNS)[number], unknown>> & {
  creator_notes_multilingual?: Record<string, string>;
  lore_entries?: LoreEntryInput[];
  card?: CheckedCard;
  is_favorite?: boolean;
  unchanged_since?: string;
};

/** `CharacterIn` when `partial` is false: every field, each at its default when left out. As
 *  `CharacterUpdate` when it is true: only what is given, a null saying nothing. What the server
 *  does not know (`id`, `has_card`, `avatar_url`, `incomplete`…) is left out. */
function fieldsOf(input: unknown, partial: boolean): Fields {
  if (!isObject(input)) bad("Input should be a valid dictionary");
  const given = (name: string) => input[name] !== undefined && !(partial && input[name] === null);
  const out: Fields = {};
  const take = (name: keyof Fields, check: (v: unknown) => unknown, fallback: unknown) => {
    if (given(name)) (out as Record<string, unknown>)[name] = check(input[name]);
    else if (!partial) (out as Record<string, unknown>)[name] = fallback;
  };
  take("kind", (v) => oneOf(v, ["character", "scenario"] as const), "character");
  if (given("name")) out.name = nameField(input.name);
  else if (!partial) bad("Field required");
  for (const name of TEXTS) take(name, textField, "");
  if (typeof out.nickname === "string") {
    const nickname = oneLineText(out.nickname);
    lengthWithin(nickname, 0, 200);
    out.nickname = nickname;
  }
  for (const name of LISTS) take(name, textsField, []);
  // A page from before the rules leaves them out: its card keeps the old ones until it is re-read.
  take("card_rules", (v) => oneOf(v, [1, 2] as const), 1);
  take("character_note_depth", (v) => wholeField(v, 0, WHOLE), 4);
  take("character_note_role", (v) => oneOf(v, ROLES), "system");
  take("creator_notes_multilingual", notesField, {});
  take("lore_entries", entriesField, []);
  if (partial && given("is_favorite")) out.is_favorite = flagField(input.is_favorite);
  if (partial && given("unchanged_since")) out.unchanged_since = textField(input.unchanged_since);
  // A card with no kept card says nothing of it: `card: null` never takes the kept one away.
  if (input.card !== undefined && input.card !== null) out.card = cardField(input.card);
  return out;
}

/** What `lore.clean` keeps, in order: keys and secondary keys stripped as Python strips them, the
 *  blank ones dropped, the text stripped, and only the entries that have text, and a keyword or
 *  `constant`. The two editions keep the same entries, so an export comes out the same from both. */
export function cleanLore(entries: LoreEntryInput[]): LoreEntryInput[] {
  const clean = (list: string[]) => list.map(pyStrip).filter((key) => key !== "");
  const kept: LoreEntryInput[] = [];
  for (const entry of entries) {
    const cleaned: LoreEntryInput = {
      ...NEW_LORE_ENTRY,
      ...entry,
      keys: clean(entry.keys),
      secondary_keys: clean(entry.secondary_keys ?? []),
      content: pyStrip(entry.content),
    };
    if (cleaned.content !== "" && (cleaned.keys.length > 0 || cleaned.constant)) kept.push(cleaned);
  }
  return kept;
}

/** The columns of a card, from fields checked as a whole `CharacterIn`. */
const columnsOf = (fields: Fields) => Object.fromEntries(COLUMNS.map((name) => [name, fields[name]]));

/** What the reader made of a card, as the server stores it: every key of `CharacterIn` at its
 *  default when left out, its own card dropped, its entries through `cleanLore`, with no ids. */
function readingOf(read: Fields) {
  return {
    ...columnsOf(read),
    creator_notes_multilingual: read.creator_notes_multilingual ?? {},
    lore_entries: cleanLore(read.lore_entries ?? []),
  };
}

const printOf = async (text: string): Promise<Print> => ({ size: text.length, hash: await hashOf(text) });

/** What a listing says of a card, written in the metadata of `char/{id}` with every write of the
 *  root, as the platform wipes what a write leaves out: the print of the file it was read from, null
 *  when it was read from none. Left out where the root does not know it. And that its deletion has begun,
 *  for whoever asks which cards are there without reading one. */
const withLine = {
  meta: ({ card, deleting }: CardRoot) => (deleting ? { file: null, deleting } : !card ? { file: null } : card.print ? { file: card.print } : {}),
};

/** A copy with every object's keys sorted: a print must not depend on the order they were given in. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (isObject(value)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

const tooLarge = (resource: string) => new DataError("Too large to be kept.", { kind: "value_too_large", resource });
const notFound = () => new DataError("Character not found.", { kind: "not_found", resource: "character", status: 404 });

/** A save that names the `updated_at` of the card it was made from, refused as the server refuses
 *  it when the card has another: saved elsewhere since. Naming none, it is written. */
export function stillAsRead(current: CardRoot, since: string | undefined): void {
  if (since !== undefined && textOf(current.updated_at) !== since) {
    throw new DataError("The card was saved elsewhere since it was read.", { kind: "card_changed", status: 409 });
  }
}

/** An id this edition could have made: 32 hex digits. Any other names nothing, and is not looked
 *  for: as a key it could reach another root, or be refused by the storage as no key at all. */
export const isId = (id: string) => /^[0-9a-f]{32}$/.test(id);

/** The time as the server writes it: UTC, to the second. */
export const stamp = () => new Date().toISOString().slice(0, 19) + "+00:00";

/** Present, and not marked for deletion. */
export function alive(value: unknown): value is CardRoot {
  return isObject(value) && value.deleting !== true;
}

type StoredEntry = LoreEntryInput & { id: string };

/** The most of an entry's keywords a refusal quotes, so that a long list does not fill the line. */
const KEYS_QUOTED = 80;

/** An entry over what a slice holds, named so that the person finds it: by its keywords, or by its
 *  place among the entries sent (from 1) when it has none. */
function entryTooLarge(entry: LoreEntryInput, place: number): DataError {
  const keys = entry.keys.join(", ");
  const quoted = [...keys].length > KEYS_QUOTED ? `${[...keys].slice(0, KEYS_QUOTED).join("")}…` : keys;
  return new DataError("Too large to be kept.", {
    kind: "value_too_large", resource: "lore_entry", params: { place, ...(keys ? { keywords: quoted } : {}) },
  });
}

/** The entries in slices of at most 200 Ko, in order; `places`, where each was among the entries
 *  sent. An entry over 200 Ko is refused before anything is written. */
function loreSlices(entries: StoredEntry[], places: number[]): StoredEntry[][] {
  const out: StoredEntry[][] = [];
  let current: StoredEntry[] | null = null;
  let size = 0;
  for (const [n, entry] of entries.entries()) {
    const weight = kv.sizeOf(entry);
    if (weight > MAX_LORE_SLICE) throw entryTooLarge(entry, places[n]);
    // `{"entries":[]}` is 14 bytes, and a comma goes between two entries.
    if (current && size + 1 + weight <= MAX_LORE_SLICE) {
      current.push(entry);
      size += 1 + weight;
    } else {
      current = [entry];
      size = 14 + weight;
      out.push(current);
    }
  }
  return out;
}

type LorePlan = { slices: StoredEntry[][]; hash: string };
type CardPlan = { slices: Slice[]; hash: string; format: "png" | "json"; print: Print };
type NotesPlan = { value: Record<string, string>; slices: Slice[]; hash: string };
type Greetings = { greeting: string; alternate_greetings: string[] };
/** The greetings a write sends: one of the two left out of a change is the card's own. */
type GreetPlan = { greeting?: string; alternate_greetings?: string[] };
type Plan = { lore?: LorePlan; card?: CardPlan; notes?: NotesPlan; greet?: GreetPlan };

const notesText = (notes: Record<string, string>) => JSON.stringify(canonical(notes));

/** The print of a lorebook: of its entries in order, without the ids they are kept under, so that
 *  the same entries sent again are the same lorebook. */
const lorePrint = (entries: object[]) => hashOf(JSON.stringify(canonical(entries)));

async function notesPlan(value: Record<string, string>): Promise<NotesPlan> {
  const slices = cut([["notes", notesText(value)]]);
  return { value, slices, hash: await hashOf(JSON.stringify(slices)) };
}

/** Everything long about a write, done once before `kv.update`: the change only writes. */
async function planOf(fields: Fields): Promise<Plan> {
  const plan: Plan = {};
  if (fields.lore_entries !== undefined) {
    // Cleaned one at a time, as `cleanLore` cleans them, to know where each kept one was sent.
    const kept = fields.lore_entries.flatMap((entry, n) => cleanLore([entry]).map((clean) => ({ clean, place: n + 1 })));
    const entries = kept.map(({ clean }) => clean);
    plan.lore = {
      slices: loreSlices(entries.map((entry) => ({ id: kv.id32(), ...entry })), kept.map(({ place }) => place)),
      hash: await lorePrint(entries),
    };
  }
  if (fields.card) {
    const { text, format, other_text, read } = fields.card;
    const parts: [string, string][] = [["text", text], ["read", JSON.stringify(readingOf(read))]];
    if (other_text !== null) parts.push(["other_text", other_text]);
    const slices = cut(parts);
    plan.card = { slices, hash: await hashOf(JSON.stringify(slices)), format, print: await printOf(text) };
  }
  if (fields.creator_notes_multilingual !== undefined) plan.notes = await notesPlan(fields.creator_notes_multilingual);
  if (fields.greeting !== undefined || fields.alternate_greetings !== undefined) {
    const greetings = [fields.greeting, ...((fields.alternate_greetings as string[] | undefined) ?? [])];
    // The one bound left on a greeting: a message must hold it alone, as the first of a story.
    for (const text of greetings) {
      if (typeof text === "string" && !story.storable({
        id: "", role: "assistant", variants: [text], active_index: 0, position: 0, meta: { greeting: true }, created_at: "",
      })) throw tooLarge("card");
    }
    plan.greet = {
      ...(fields.greeting !== undefined ? { greeting: fields.greeting as string } : {}),
      ...(fields.alternate_greetings !== undefined ? { alternate_greetings: fields.alternate_greetings as string[] } : {}),
    };
  }
  return plan;
}

const range = (count: number) => Array.from({ length: count }, (_, n) => n);

/** Whether every slice a card's pointer names is in the listing of `card/{id}/`. */
const listed = (id: string, card: CardPointer, keysListed: Set<string>) =>
  range(card.count).every((n) => keysListed.has(keys.card(id, card.set, n)));

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v) => typeof v === "string") : []);

/** What greetings in slices are cut into, and printed by. */
async function greetingsPlan(value: Greetings): Promise<{ slices: Slice[]; hash: string }> {
  const slices = cut([["greet", JSON.stringify(value)]]);
  return { slices, hash: await hashOf(JSON.stringify(slices)) };
}

/** The greetings a root holds, from its slices when it names them. */
async function greetingsOf(id: string, root: CardRoot, asking?: kv.Reading): Promise<{ value: Greetings; complete: boolean }> {
  if (!root.greet) return { value: { greeting: textOf(root.greeting), alternate_greetings: strings(root.alternate_greetings) }, complete: true };
  return readGreetings(id, root.greet, asking);
}

/** The root a write leaves, from `base` (the fresh root with the write's fields in it): the
 *  lorebook, the kept card and the notes by language placed, the limits checked, and only then the
 *  slices written. The notes stay in the root while it holds them, and go to slices as soon as it
 *  would be over 250,000 with them; this is decided here, on the fresh value, at every write. */
async function compose(
  id: string, current: CardRoot | null, base: CardRoot, plan: Plan, now: string, leaf: kv.Leaf,
  options: { resource: "card" | "portrait"; image?: Prepared },
): Promise<CardRoot> {
  const next: CardRoot = { ...base };
  const writes: (() => Promise<void>)[] = [];
  const image = options.image;
  if (image) {
    // Weighed with a name as long as the one it will have: the name itself is drawn as the image
    // is written, after the limits, anew at every attempt.
    next.avatar = unnamed(image);
    writes.push(async () => {
      next.avatar = await placed(image, leaf);
    });
  }
  const fresh = <T>(slices: T[], name: (set: string, n: number) => string) => {
    const set = kv.unique();
    writes.push(...slices.map((value, n) => () => leaf(name(set, n), value)));
    return set;
  };

  if (plan.lore) {
    const { slices, hash } = plan.lore;
    if (!slices.length) next.lore = null;
    else if (current?.lore?.hash !== hash) {
      const set = fresh(slices.map((entries) => ({ entries })), (s, n) => keys.lore(id, s, n));
      next.lore = { set, count: slices.length, hash };
    }
  }

  if (plan.card) {
    const { slices, hash, format, print } = plan.card;
    const kept = current?.card;
    // The same card again keeps its slices, if none is missing: one listing, no value read.
    const whole = kept?.hash === hash &&
      listed(id, kept, new Set((await kv.listKeys(`card/${id}/${kept.set}/`)).map((item) => item.key)));
    if (kept && whole) next.card = { ...kept, format, read_at: now, print };
    else {
      const set = fresh(slices, (s, n) => keys.card(id, s, n));
      next.card = { set, count: slices.length, hash, format, read_at: now, print };
    }
  }

  // The greetings first, the notes after: the same card always comes out as the same root. They stay
  // in the root while it holds them, and go to slices as soon as it would be over 250,000 with them.
  const greet = plan.greet;
  if (greet) {
    const before = current ? (await greetingsOf(id, current)).value : { greeting: "", alternate_greetings: [] };
    const value: Greetings = {
      greeting: greet.greeting ?? before.greeting, alternate_greetings: greet.alternate_greetings ?? before.alternate_greetings,
    };
    const inRoot: CardRoot = { ...next, ...value, greet: null };
    if (kv.sizeOf(inRoot) <= MAX_CARD) Object.assign(next, value, { greet: null });
    else {
      Object.assign(next, { greeting: "", alternate_greetings: [] });
      const planned = await greetingsPlan(value);
      // The editor sends the greetings back with every save: the same ones already in slices stay there.
      if (current?.greet?.hash !== planned.hash) {
        const set = fresh(planned.slices, (s, n) => keys.greetings(id, s, n));
        next.greet = { set, count: planned.slices.length, hash: planned.hash };
      }
    }
  } else if (!next.greet && kv.sizeOf(next) > MAX_CARD) {
    // Greetings kept in the root that it can no longer hold, with what this write adds to it.
    const value: Greetings = { greeting: textOf(next.greeting), alternate_greetings: strings(next.alternate_greetings) };
    if (value.greeting || value.alternate_greetings.length) {
      const planned = await greetingsPlan(value);
      const set = fresh(planned.slices, (s, n) => keys.greetings(id, s, n));
      Object.assign(next, { greeting: "", alternate_greetings: [] });
      next.greet = { set, count: planned.slices.length, hash: planned.hash };
    }
  }

  const sent = plan.notes;
  if (sent) {
    const inRoot: CardRoot = { ...next, creator_notes_multilingual: sent.value, notes: null };
    if (kv.sizeOf(inRoot) <= MAX_CARD) Object.assign(next, { creator_notes_multilingual: sent.value, notes: null });
    else {
      next.creator_notes_multilingual = {};
      // The editor sends the notes back with every save: the same notes already in slices stay there.
      if (current?.notes?.hash !== sent.hash) {
        const set = fresh(sent.slices, (s, n) => keys.notes(id, s, n));
        next.notes = { set, count: sent.slices.length, hash: sent.hash };
      }
    }
  } else if (!next.notes && kv.sizeOf(next) > MAX_CARD) {
    // Notes kept in the root that it can no longer hold, with what this write adds to it.
    const notes = isObject(next.creator_notes_multilingual) ? (next.creator_notes_multilingual as Record<string, string>) : {};
    if (Object.keys(notes).length) {
      const moved = await notesPlan(notes);
      const set = fresh(moved.slices, (s, n) => keys.notes(id, s, n));
      next.creator_notes_multilingual = {};
      next.notes = { set, count: moved.slices.length, hash: moved.hash };
    }
  }

  if (kv.sizeOf(next) > MAX_CARD) throw tooLarge(options.resource);
  await kv.inBatches(writes);
  return next;
}

/** Every key under the prefix, in the background: what nothing names any more. */
function dropAll(prefix: string): void {
  kv.later(async () => {
    const items = await kv.listKeys(prefix);
    await kv.inBatches(items.map((item) => () => kv.remove(item.key)));
  });
}

/** After a write that succeeded, the slices and the image the root named before and no longer does. */
function dropReplaced(id: string, before: CardRoot | null, after: CardRoot | null): void {
  if (!before) return;
  for (const [kind, pointer] of [["lore", before.lore], ["card", before.card], ["notes", before.notes], ["greet", before.greet]] as const) {
    if (pointer && pointer.set !== after?.[kind]?.set) dropAll(`${kind}/${id}/${pointer.set}/`);
  }
  const image = before.avatar?.media;
  if (image && image !== after?.avatar?.media) kv.later(() => kv.remove(keys.media(image)));
}

const textOf = (value: unknown) => (typeof value === "string" ? value : "");
const isWhole = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);

function notesOf(value: unknown): Record<string, string> {
  if (!isObject(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([, text]) => typeof text === "string")) as Record<string, string>;
}

/** From a `char/` value to the card of the contract. A root written before a field existed reads it
 *  at its default, and `card_rules` at 1, so that such a card keeps the prompt it had. Nothing else
 *  is read: not the listing of the kept card, not the notes in slices, which read `{}` here.
 *  `asking` bounds the read of the whole portrait as it bounds the call that shows the card. */
export async function shownCard(value: CardRoot, options: { whole: boolean; asking?: Asking }): Promise<Character> {
  const avatar = value.avatar ?? null;
  let avatarUrl: string | null = null;
  if (avatar) avatarUrl = (options.whole ? await wholeImage(avatar.media, options.asking) : null) ?? avatar.thumb ?? null;
  const out: Record<string, unknown> = {
    id: value.id,
    kind: value.kind === "scenario" ? "scenario" : "character",
    name: textOf(value.name),
  };
  for (const name of TEXTS) out[name] = textOf(value[name]);
  for (const name of LISTS) out[name] = strings(value[name]);
  return {
    ...(out as Pick<Character, "id" | "kind" | "name" | (typeof TEXTS)[number] | (typeof LISTS)[number]>),
    character_note_depth: isWhole(value.character_note_depth) && value.character_note_depth >= 0 ? value.character_note_depth : 4,
    character_note_role: ROLES.includes(value.character_note_role as NoteRole) ? (value.character_note_role as NoteRole) : "system",
    creator_notes_multilingual: value.notes ? {} : notesOf(value.creator_notes_multilingual),
    card_rules: value.card_rules === 2 ? 2 : 1,
    has_card: (value.card ?? null) !== null,
    avatar_url: avatarUrl,
    // The portrait kept here is already a copy the browser made, 768 px at most: smaller ones
    // would cost two values more each for nothing a phone could see.
    avatar_thumb_url: avatarUrl,
    avatar_backdrop_url: avatarUrl,
    is_favorite: value.is_favorite === true,
    created_at: textOf(value.created_at),
    updated_at: textOf(value.updated_at),
  };
}

/** One entry as the engine is handed it: every key present, never null. What an entry was kept
 *  without takes the server's default, except its order, which is its rank in the lorebook, as the
 *  server's migration gave it. */
export function entryOf(raw: unknown, rank: number): LoreEntry {
  const e = isObject(raw) ? raw : {};
  const flag = (name: keyof typeof NEW_LORE_ENTRY) =>
    typeof e[name] === "boolean" ? (e[name] as boolean) : (NEW_LORE_ENTRY[name] as boolean);
  const bounded = (name: string, least: number, most: number, fallback: number) =>
    isWhole(e[name]) && (e[name] as number) >= least && (e[name] as number) <= most ? (e[name] as number) : fallback;
  return {
    id: typeof e.id === "string" ? e.id : kv.id32(),
    keys: strings(e.keys),
    content: textOf(e.content),
    enabled: flag("enabled"),
    origin: isWhole(e.origin) && e.origin >= 0 ? e.origin : null,
    comment: textOf(e.comment),
    constant: flag("constant"),
    selective: flag("selective"),
    secondary_keys: strings(e.secondary_keys),
    selective_logic: bounded("selective_logic", 0, 3, 0) as 0 | 1 | 2 | 3,
    insertion_order: isWhole(e.insertion_order) ? e.insertion_order : rank,
    position: bounded("position", 0, 7, NEW_LORE_ENTRY.position),
    depth: bounded("depth", 0, WHOLE, NEW_LORE_ENTRY.depth),
    role: ROLES.includes(e.role as NoteRole) ? (e.role as NoteRole) : NEW_LORE_ENTRY.role,
    whole_words: flag("whole_words"),
    exclude_recursion: flag("exclude_recursion"),
    prevent_recursion: flag("prevent_recursion"),
  };
}

/** The values of a set of slices, those that are missing as null. A slice the storage refuses to
 *  read as a value of this edition is missing too: the card opens without it, said incomplete, rather than not at all. */
const readSet = (count: number, name: (n: number) => string, asking?: kv.Reading) =>
  kv.inBatches(range(count).map((n) => async (): Promise<unknown> => {
    try {
      return (await kv.read<unknown>(name(n), asking))?.value ?? null;
    } catch (error) {
      if ((error as { kind?: unknown }).kind === "schema") return null;
      throw error;
    }
  }));

/** A slice of a kept card or of notes, as `cut` made it: `f` and `s` both strings. Only these two
 *  keys are kept, in this order, so that the print is taken of what was written, whatever order the
 *  storage hands the keys back in. */
function sliceOf(part: unknown): Slice | null {
  return isObject(part) && typeof part.f === "string" && typeof part.s === "string" ? { f: part.f, s: part.s } : null;
}

/** The slices, all present and well formed, with the print the pointer names; null otherwise. A
 *  slice overwritten by hand, or by anything else, must not be joined into a card that looks whole. */
async function wholeSet(parts: unknown[], hash: string): Promise<Slice[] | null> {
  const slices = parts.map(sliceOf);
  if (slices.some((slice) => slice === null)) return null;
  return (await hashOf(JSON.stringify(slices))) === hash ? (slices as Slice[]) : null;
}

/** The fields of a kept card come one after the other, text, read, then other_text, each at least
 *  once but the last: anything else was not written by `cut`. */
const CARD_ORDER = /^(text,)+(read,)+(other_text,)*$/;
const inOrder = (slices: Slice[]) => CARD_ORDER.test(slices.map((slice) => `${slice.f},`).join(""));

/** A slice of a lorebook as it was written: a list, of entries only. One that holds anything else
 *  was not written here, and nothing in it is read as an entry. */
function entriesOf(part: unknown): Record<string, unknown>[] | null {
  return isObject(part) && Array.isArray(part.entries) && part.entries.every(isObject) ? part.entries : null;
}

/** A slice that is not one is a missing one: the others are read, and the card says so. With every
 *  slice there, the entries must still be the ones the root names: a slice overwritten with other
 *  entries is well formed too, and must not be read into a lorebook that looks whole. Which slice
 *  it was is not known then, so what was read is handed over, and the card says so all the same. */
async function readLore(id: string, lore: Pointer | null, asking?: kv.Reading): Promise<{ entries: LoreEntry[]; complete: boolean }> {
  if (!lore) return { entries: [], complete: true };
  const lists = (await readSet(lore.count, (n) => keys.lore(id, lore.set, n), asking)).map(entriesOf);
  const entries = lists.flatMap((list) => list ?? []);
  const asGiven = entries.map((entry) => Object.fromEntries(Object.entries(entry).filter(([name]) => name !== "id")));
  const complete = lists.every((list) => list !== null) && (await lorePrint(asGiven)) === lore.hash;
  return { entries: entries.map(entryOf), complete };
}

async function readNotes(id: string, notes: Pointer | null, asking?: kv.Reading): Promise<{ value: Record<string, string>; complete: boolean }> {
  if (!notes) return { value: {}, complete: true };
  const slices = await wholeSet(await readSet(notes.count, (n) => keys.notes(id, notes.set, n), asking), notes.hash);
  if (!slices || slices.some((slice) => slice.f !== "notes")) return { value: {}, complete: false };
  try {
    return { value: notesOf(JSON.parse(join(slices).get("notes") ?? "")), complete: true };
  } catch {
    return { value: {}, complete: false };
  }
}

/** Greetings in slices, put back together; missing or damaged: none, and said so. */
async function readGreetings(id: string, greet: Pointer, asking?: kv.Reading): Promise<{ value: Greetings; complete: boolean }> {
  const none = { value: { greeting: "", alternate_greetings: [] }, complete: false };
  const slices = await wholeSet(await readSet(greet.count, (n) => keys.greetings(id, greet.set, n), asking), greet.hash);
  if (!slices || slices.some((slice) => slice.f !== "greet")) return none;
  try {
    const value: unknown = JSON.parse(join(slices).get("greet") ?? "");
    if (!isObject(value)) return none;
    return { value: { greeting: textOf(value.greeting), alternate_greetings: strings(value.alternate_greetings) }, complete: true };
  } catch {
    return none;
  }
}

/** The card's root with its greetings in it, from its slices when it keeps them there: what a new
 *  conversation opens on. Null when a slice is missing. */
export async function withGreetings(id: string, root: CardRoot): Promise<CardRoot | null> {
  if (!root.greet) return root;
  const got = await readGreetings(id, root.greet);
  return got.complete ? { ...root, ...got.value } : null;
}

/** The card as a write hands it back: with its notes and its greetings put back together, and the
 *  whole portrait. */
async function written(id: string, root: CardRoot, plan: Plan): Promise<Character> {
  let shown = await shownCard(root, { whole: true });
  if (root.greet) {
    const greetings = await readGreetings(id, root.greet);
    shown = greetings.complete ? { ...shown, ...greetings.value } : { ...shown, incomplete: true };
  }
  if (!root.notes) return shown;
  if (plan.notes && root.notes.hash === plan.notes.hash) return { ...shown, creator_notes_multilingual: plan.notes.value };
  const notes = await readNotes(id, root.notes);
  return notes.complete ? { ...shown, creator_notes_multilingual: notes.value } : { ...shown, incomplete: true };
}

/** The order of the server's list: favourites first, then the most recently changed. */
export function cardOrder(a: CardRoot, b: CardRoot): number {
  const [x, y] = [textOf(a.updated_at), textOf(b.updated_at)];
  return Number(b.is_favorite === true) - Number(a.is_favorite === true) || (x < y ? 1 : x > y ? -1 : 0);
}

/** Every card's root that is there, in the order of the server's list. */
async function roots(asking?: Asking): Promise<{ key: string; value: CardRoot }[]> {
  const all = await kv.readAll<CardRoot>("char/", asking);
  // A deletion a window did not finish is finished by the next one that sees its mark.
  for (const item of all) {
    if (!alive(item.value)) kv.later(() => finishDeleting(item.key.slice("char/".length)));
  }
  return all.filter((item) => alive(item.value)).sort((a, b) => cardOrder(a.value, b.value));
}

async function list(): Promise<Character[]> {
  return Promise.all((await roots()).map((item) => shownCard(item.value, { whole: false })));
}

/** The excerpt of a card, worked out by today's rule. */
const excerptOf = (root: CardRoot) => ({
  excerpt: cardExcerpt(textOf(root.description), textOf(root.name)),
  excerpt_rule: EXCERPT_RULE,
});

/** The excerpt a root keeps, when today's rule wrote it. */
const keptExcerpt = (root: CardRoot) =>
  root.excerpt_rule === EXCERPT_RULE && typeof root.excerpt === "string" ? root.excerpt : null;

/** Excerpts worked out for roots that had none of today's rule, each kept only if the card's name
 *  and description are still what it was made from: one written since keeps what its write gave it.
 *  One another window kept meanwhile is this same excerpt, and `kv.update` writes nothing unchanged. */
function keepExcerpts(made: { key: string; read: CardRoot; excerpt: string }[]): void {
  if (!made.length) return;
  kv.later(() => kv.inBatches(made.map(({ key, read, excerpt }) => () =>
    kv.update<CardRoot>(key, (current) => {
      if (!alive(current) || current.name !== read.name || current.description !== read.description) return undefined;
      // Working an excerpt out is no edit: the card keeps its date, and its place in the list.
      return { ...current, excerpt, excerpt_rule: EXCERPT_RULE };
    }, withLine))));
}

/** Every card as the home page draws it. An excerpt is worked out here only for a root that does
 *  not keep one of today's rule: once, after an update of the rule, not at every opening. */
async function tiles(): Promise<CharacterTile[]> {
  const made: { key: string; read: CardRoot; excerpt: string }[] = [];
  const out = await Promise.all((await roots()).map(async ({ key, value }) => {
    let excerpt = keptExcerpt(value);
    if (excerpt === null) {
      excerpt = excerptOf(value).excerpt;
      made.push({ key, read: value, excerpt });
    }
    const shown = await shownCard(value, { whole: false });
    return {
      id: shown.id, kind: shown.kind, name: shown.name, nickname: shown.nickname, tagline: shown.tagline,
      tags: shown.tags, excerpt, avatar_url: shown.avatar_url, avatar_thumb_url: shown.avatar_thumb_url,
      portrait: value.avatar?.media ?? null,
      is_favorite: shown.is_favorite, card_rules: shown.card_rules, created_at: shown.created_at,
      updated_at: shown.updated_at,
    };
  }));
  keepExcerpts(made);
  return out;
}

/** The whole portrait a tile names, by the image's own name, which no other image ever has. Read in passing, as an
 *  export reads: what the page asks for goes first, and no more of them are on the wire at once than leave a reply
 *  being written its room. */
const portrait = async (name: string): Promise<string | null> => (isId(name) ? wholeImage(name, { passing: new Map() }) : null);

/** The ids of the cards whose name, tagline or description holds the text in one piece, or that
 *  have a tag it begins, in the order of the list, by the server's rule (`cardsFound`). The roots
 *  the home page has just read are not read again: only those changed since. */
async function search(text: string, asking?: Asking): Promise<string[]> {
  if (!text) return [];
  const all = await roots(asking);
  return cardsFound(text, all.map(({ value }) => ({
    id: value.id, name: textOf(value.name), tagline: textOf(value.tagline), description: textOf(value.description),
    tags: strings(value.tags),
  })));
}

/** The card with all it keeps put back together, but its portrait, which `avatar` names. A slice
 *  found missing is looked for once more on a fresh read of the root: another window may have
 *  replaced the set. Missing still, the card opens without it, and says so. `withFile`: the file it was
 *  read from too, by the same root, so that the two are of one moment; a listing says whether it is
 *  there for whoever does not ask for it. */
export async function wholeCard(id: string, asking?: kv.Reading, options: { withFile?: boolean } = {}): Promise<{
  card: CharacterWithLore; avatar: Stored | null; file: StoredCard | null;
}> {
  if (!isId(id)) throw notFound();
  for (let pass = 1; ; pass++) {
    const [root, listing] = await Promise.all([
      kv.read<CardRoot>(keys.character(id), asking), options.withFile ? [] : kv.listKeys(`card/${id}/`),
    ]);
    if (!root || !alive(root.value)) throw notFound();
    const value = root.value;
    const card = value.card ?? null;
    const [lore, notes, greetings, file] = await Promise.all([
      readLore(id, value.lore ?? null, asking), readNotes(id, value.notes ?? null, asking), greetingsOf(id, value, asking),
      card && options.withFile ? readCard(id, card, asking) : null,
    ]);
    const cardWhole = !card || (options.withFile ? file !== null : listed(id, card, new Set(listing.map((item) => item.key))));
    const complete = lore.complete && notes.complete && greetings.complete && cardWhole;
    if (!complete && pass === 1) continue;
    const shown: CharacterWithLore = { ...(await shownCard(value, { whole: false })), lore_entries: lore.entries };
    if (value.notes) shown.creator_notes_multilingual = notes.value;
    if (value.greet) Object.assign(shown, greetings.value);
    if (!cardWhole) shown.has_card = false;
    if (!complete) shown.incomplete = true;
    return { card: shown, avatar: value.avatar ?? null, file };
  }
}

async function get(id: string): Promise<CharacterWithLore> {
  const { card, avatar } = await wholeCard(id);
  const url = avatar && (await wholeImage(avatar.media));
  // Its small copy stands in for a portrait that is not there.
  return url ? { ...card, avatar_url: url, avatar_thumb_url: url, avatar_backdrop_url: url } : card;
}

/** The card and its lorebook as a prompt reads them: no portrait. Null when it is gone, or marked
 *  for deletion. A lorebook read in part gives what was read. */
export async function promptCard(id: string): Promise<CharacterWithLore | null> {
  if (!isId(id)) return null;
  const root = await kv.read<CardRoot>(keys.character(id));
  if (!root || !alive(root.value)) return null;
  const lore = await readLore(id, root.value.lore ?? null);
  return { ...(await shownCard(root.value, { whole: false })), lore_entries: lore.entries };
}

/** A new card's request, checked as `CharacterIn` checks it. */
export function checkedCard(input: unknown): Fields {
  checkWritable(input);
  return fieldsOf(input, false);
}

async function create(input: Parameters<DataSource["characters"]["create"]>[0]): Promise<Character> {
  const fields = checkedCard(input);
  const jobs = jobsField(input.assist_jobs);
  const plan = await planOf(fields);
  const id = kv.id32();
  const now = stamp();
  const base: CardRoot = {
    ...columnsOf(fields),
    id,
    name: fields.name as string,
    creator_notes_multilingual: {},
    is_favorite: false,
    created_at: now,
    updated_at: now,
    lore: null,
    card: null,
    notes: null,
    avatar: null,
  };
  Object.assign(base, excerptOf(base));
  const made = await kv.update<CardRoot>(
    keys.character(id),
    (current, leaf) => (current ? undefined : compose(id, null, base, plan, now, leaf, { resource: "card" })),
    { create: true, ...withLine },
  );
  if (jobs.length) {
    // What writing her cost counts under her name from now on: at best, as she is made already.
    onItsWay(claim(jobs, id, base.name, fields.kind as Kind));
  }
  return written(id, made.after ?? base, plan);
}

/** A change to a card, checked as `CharacterUpdate` checks it. */
export function checkedChange(input: unknown): Fields {
  checkWritable(input);
  return fieldsOf(input, true);
}

async function update(
  id: string, input: Parameters<DataSource["characters"]["update"]>[1],
): Promise<Character> {
  if (!isId(id)) throw notFound();
  const fields = checkedChange(input);
  const plan = await planOf(fields);
  const columns = Object.fromEntries(COLUMNS.filter((name) => fields[name] !== undefined).map((name) => [name, fields[name]]));
  // As the server: a favourite alone is no edit, and the card keeps its place in the list.
  const set = [...Object.keys(columns), ...(fields.creator_notes_multilingual !== undefined ? ["creator_notes_multilingual"] : []),
    ...(fields.is_favorite !== undefined ? ["is_favorite"] : [])];
  const edited = !(set.length === 1 && set[0] === "is_favorite");
  const now = stamp();
  const done = await kv.update<CardRoot>(keys.character(id), (current, leaf) => {
    if (!alive(current)) throw notFound();
    // Decided on the value this write is conditional on: no other save can come in between.
    stillAsRead(current, fields.unchanged_since);
    const base: CardRoot = { ...current, ...columns };
    // Worked out again from what is written, as the server's update empties it for its next list.
    if (columns.name !== undefined || columns.description !== undefined) Object.assign(base, excerptOf(base));
    if (fields.is_favorite !== undefined) base.is_favorite = fields.is_favorite;
    if (edited) base.updated_at = now;
    return compose(id, current, base, plan, now, leaf, { resource: "card" });
  }, withLine);
  if (done.changed) dropReplaced(id, done.before, done.after);
  return written(id, (done.after ?? done.before)!, plan);
}

async function uploadAvatar(id: string, file: File): Promise<Character> {
  // The file is checked first, as the server checks it before it looks for the card.
  const image = await prepare(file, "avatar");
  if (!isId(id)) throw notFound();
  const now = stamp();
  const done = await kv.update<CardRoot>(keys.character(id), (current, leaf) => {
    if (!alive(current)) throw notFound();
    const base: CardRoot = { ...current, updated_at: now };
    // A card that cannot hold the thumbnail even with its notes moved out: the portrait is refused.
    return compose(id, current, base, {}, now, leaf, { resource: "portrait", image });
  }, withLine);
  if (done.changed) dropReplaced(id, done.before, done.after);
  return written(id, done.after!, {});
}

/** The copies of a portrait: the portrait kept here is its own copy, so nothing is written, and the
 *  card is handed back as it is. Asked of nothing: a card always has every size it needs. */
async function saveSizes(id: string, sizes: PortraitSizes, asking?: Asking): Promise<Character> {
  void sizes;
  if (!isId(id)) throw notFound();
  const root = await kv.read<CardRoot>(keys.character(id), asking);
  if (!root || !alive(root.value)) throw notFound();
  return shownCard(root.value, { whole: true, asking });
}

/** The card a character was read from, put back together from its slices. A slice still missing,
 *  or damaged, after a fresh read of the root reads as no card: the character stays readable, and
 *  its export starts from its fields rather than from a card cut short. */
async function card(id: string): Promise<StoredCard | null> {
  if (!isId(id)) throw notFound();
  for (let pass = 1; ; pass++) {
    const root = await kv.read<CardRoot>(keys.character(id));
    if (!root || !alive(root.value)) throw notFound();
    const kept = root.value.card ?? null;
    if (!kept) return null;
    const stored = await readCard(id, kept);
    if (stored || pass === 2) return stored;
  }
}

/** A card put back together from the slices its pointer names; null when one is missing or damaged,
 *  or when its reading does not parse. */
async function readCard(id: string, kept: CardPointer, asking?: kv.Reading): Promise<StoredCard | null> {
  const slices = await wholeSet(await readSet(kept.count, (n) => keys.card(id, kept.set, n), asking), kept.hash);
  if (!slices || !inOrder(slices)) return null;
  const fields = join(slices);
  try {
    return {
      text: fields.get("text") ?? "",
      format: kept.format,
      read: JSON.parse(fields.get("read") ?? ""),
      other_text: fields.get("other_text") ?? null,
      read_at: kept.read_at,
    };
  } catch {
    return null;
  }
}

/** The characters whose card was read from a file of exactly this text, the oldest first. A listing
 *  says which cards can be: only those are read, and compared. One kept before its line said so is
 *  read too, once: what tells it apart is then kept with it. */
async function sameCard(text: string): Promise<Pick<Character, "id" | "name" | "created_at">[]> {
  lengthWithin(textField(text), 2, Infinity);
  const print = await printOf(text);
  const got = await kv.inBatches((await kv.listKeys("char/")).map((item) => async () => {
    const file = item.metadata.file as Print | null | undefined;
    if (file === null || (file && (file.size !== print.size || file.hash !== print.hash))) return null;
    const root = (await kv.readAt<CardRoot>(item))?.value;
    if (!alive(root) || !root.card) return null;
    const stored = await readCard(root.id, root.card);
    if (stored && !root.card.print) keepPrint(root.id, root.card.set, stored.text);
    return stored?.text === text ? { id: root.id, name: textOf(root.name), created_at: textOf(root.created_at) } : null;
  }));
  return got.filter((same) => same !== null)
    .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
}

/** The print of a card's file, kept with the card that is still the one it was taken of: no edit, so
 *  the card keeps its date. */
function keepPrint(id: string, set: string, text: string): void {
  kv.later(async () => {
    const print = await printOf(text);
    await kv.update<CardRoot>(keys.character(id), (current) =>
      (alive(current) && current.card?.set === set ? { ...current, card: { ...current.card, print } } : undefined), withLine);
  });
}

/** The card is marked, which is the moment of its deletion: from then on neither it nor its
 *  conversations are read: what names a card marked or gone reads as if it were not there. The mark only shrinks the root, so it is written even on a full
 *  storage. What goes with the card goes after, by `finishDeleting`. Her calls stay in Spending under her name
 *  and her conversations' titles, taken away first when they are asked to be: were that to fail, nothing would
 *  go. */
async function remove(id: string, options?: { forgetName?: boolean }): Promise<void> {
  if (!isId(id)) throw notFound();
  // Marked already, it is gone for every reader: asked again by a new call, it is not
  // found, as a second DELETE is by the server. A replay of this call is kv.update's.
  const got = await kv.read<CardRoot>(keys.character(id));
  if (!got || !alive(got.value)) throw notFound();
  // The replies being written for its conversations end first: one listing of the turns, one of
  // the conversations, then each stop at once.
  const [running, lines] = await Promise.all([turnRoot.running(), story.lines()]);
  const hers = lines.filter((line) => line.character_id === id);
  await Promise.all(hers.filter((line) => running.has(line.id)).map((line) => stopBeforeRemoving(line.id)));
  if (options?.forgetName) await forget("card", id, { conversations: new Map(hers.map((line) => [line.id, line])) });
  await kv.update<CardRoot>(keys.character(id), (current) => {
    // Gone since, or marked by another window at the same time: there is nothing more to mark.
    if (!current || current.deleting === true) return undefined;
    // What its leaves are is kept, for whoever finishes.
    return {
      deleting: true, lore: current.lore ?? null, avatar: current.avatar ?? null, card: current.card ?? null,
      notes: current.notes ?? null, greet: current.greet ?? null,
    } as unknown as CardRoot;
  }, withLine);
  for (const line of hers) letGo(line.id);
  kv.later(() => finishDeleting(id));
}

/** One finishing per card at a time in this page. */
const finishing = new Map<string, Promise<void>>();

/** Everything a card marked for deletion leaves: its conversations, its root, its slices and its
 *  portrait. Played again, it goes on from where it stopped; a card that is not marked is left. */
export function finishDeleting(id: string): Promise<void> {
  const going = finishing.get(id);
  if (going) return going;
  const started = (async () => {
    const root = await kv.read<CardRoot>(keys.character(id));
    if (root && alive(root.value)) return;
    const image = root?.value.avatar?.media;
    const conversations = (await story.lines()).filter((line) => line.character_id === id);
    await kv.inBatches(conversations.map((line) => () => story.removeStory(line.id)));
    await kv.remove(keys.character(id));
    const under = (await Promise.all([`lore/${id}/`, `card/${id}/`, `notes/${id}/`, `greet/${id}/`].map((prefix) => kv.listKeys(prefix)))).flat();
    await kv.inBatches(under.map((item) => () => kv.remove(item.key)));
    if (image) await kv.remove(keys.media(image));
  })().finally(() => {
    if (finishing.get(id) === started) finishing.delete(id);
  });
  finishing.set(id, started);
  return started;
}

export const characters: DataSource["characters"] = {
  list,
  tiles,
  portrait,
  search,
  get,
  create,
  update,
  card,
  sameCard,
  remove,
  uploadAvatar,
  saveSizes,
  assist,
};
