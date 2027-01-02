/** What a conversation remembers, as this edition keeps it. `f/{id}` is its root: the facts, in the
 *  order they were added, the summary, how far the memory has read (`position`), and `rows`, one
 *  line per summary a pass or a person left at a position, as the server's `memory_summaries`. The
 *  text of a line is a leaf, `fs/{id}/{position on 8 digits}-{k}`, written once by `leaf` in the
 *  update that adds the line: the root stays small however long the summaries grow. Facts and lines
 *  past ROOT_OWN_MAX go into sets of slices the root names, the oldest first (`ff/{id}/{set}/{nn}`),
 *  each written by the update that names it, as a card's notes: the root then holds only those that
 *  came after the newest set, and nothing is ever dropped for room. */
import { MAX_TURNS_PER_RUN } from "@/engine/memoryChanges";
import { pyStrip } from "@/engine/text";
import type { Memory } from "@/types";
import type { DataSource } from "../contract";
import { DataError } from "../errors";
import type { ConversationPatch } from "../types";
import { flagField, textField } from "./characters";
import type { Meta } from "./host";
import { atMost, checkWritable, refused } from "./input";
import * as kv from "./kv";
import { keys } from "./schema";
import { cut, join, type Slice } from "./slices";
import { consolidate, extract, type Operation, type Slots } from "./pass";
import { seed as seedTurn } from "./turnRoot";

/** A fact as the server's `memories` table holds it, without its vector. A fact the memory found
 *  out of date (`outdated_at`, the turn from which it no longer holds: a cut before it gives it
 *  back), or a person forgot (`forgotten_at`: only they give it back), is set aside rather than
 *  erased: kept, and seen by nothing else. `earlier_corrections`: each correction before the
 *  newest, oldest first, as [turn, what it said before], for a cut before any of them. The three
 *  are left out of a fact that has none, as most have: every write of the root carries them. */
export type StoredFact = {
  id: string; content: string; source_position: number; is_pinned: boolean; source: "auto" | "user";
  created_at: string; previous_content: string | null; corrected_at: number | null;
  earlier_corrections?: [number, string][]; outdated_at?: number | null; forgotten_at?: string | null;
};
/** A line of `rows`: its position, its `typed` (0 a pass's, 1 a person's, 2 a person's that may tell
 *  turns past its position), and the 12 hex digits of its leaf's name. */
export type Row = { p: number; t: number; k: string };
/** The text of a line, and what of it a person wrote (`own`), which a cut back to it gives back. */
export type Line = { text: string; own: string };
/** The texts of new lines, by position: a bare text is a line of which a person wrote nothing. */
export type Texts = Map<number, string | Line>;
const lineOf = (value: string | Line): Line => (typeof value === "string" ? { text: value, own: "" } : value);
/** The mark of a pass or a Condense under way: since when, in the server's time, which operation,
 *  the page that runs it, and how long it holds from `since` (LEASE_MS when absent). `asked`: an automatic pass
 *  whose call to the model has left, with nothing known yet of what came of it. */
export type Lease = { since: string; op: Operation; page: string; ms?: number; asked?: true };
/** A set of slices: its name and how many there are. */
export type Sliced = { set: string; count: number };
/** What one set of slices holds: facts and lines that follow those of the sets before it. */
type Chunk = { facts: StoredFact[]; rows: Row[] };
/** `failed`: why the pass or a Condense last failed, until that work succeeds; `left`: how many
 *  whole replies the automatic pass still waits after a failure. `edits_seen`: the newest change of
 *  the story (`edit_n` of its root) the memory has taken into account. `summary_own`: what a person
 *  wrote of the summary, kept apart from what the passes write after it. `misses`: how many automatic
 *  passes in a row asked the model and failed; absent when the last one did not. */
export type StoredMemory = {
  facts: StoredFact[]; summary: string; summary_own: string; position: number; rows: Row[];
  running: Lease | null; failed: Slots | null; left: number; edits_seen: number; sliced: Sliced[]; misses?: number;
};

/** The most turns a pass reads: the engine's own bound, so the two never part. */
export { MAX_TURNS_PER_RUN };

/** In bytes, as `kv.sizeOf` counts them: what is left of a value once `update` adds its list of
 *  writes. Past it, the facts and the lines go into slices. */
export const MEMORY_MAX = 250_000;

/** In bytes: the most of facts and lines the root holds beside the sets it names. Every write of a
 *  lease rewrites the root, a few times a pass: kept this small, it goes up in seconds on the
 *  slowest link a lease is counted for, whatever the memory weighs. Past it, what the root holds
 *  becomes a new set, so that a set is written once and the memory grows by what is added. */
export const ROOT_OWN_MAX = 24_000;

/** The most characters of a fact, as `MemoryIn` and `MemoryPatch` take them. */
const FACT_MAX = 2000;

const tooLarge = () => new DataError("Too large to be kept.", { kind: "value_too_large", resource: "memory" });
const notFound = (resource: "conversation" | "fact") =>
  new DataError(resource === "fact" ? "Fact not found." : "Conversation not found.", {
    kind: "not_found", resource, status: 404,
  });
const noText = () => new DataError("A fact needs some text.", { kind: "fact_empty", status: 400 });
const exists = () => new DataError("This fact already exists.", { kind: "fact_exists", status: 400 });

export function empty(): StoredMemory {
  return {
    facts: [], summary: "", summary_own: "", position: 0, rows: [], running: null, failed: null, left: 0, edits_seen: 0, sliced: [],
  };
}

// ---- Pure.

/** A memory whose automatic passes failed that many times in a row, said only when one did. */
export function withMisses(memory: StoredMemory, misses: number): StoredMemory {
  const { misses: before, ...rest } = memory;
  void before;
  return misses > 0 ? { ...rest, misses } : rest;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const whole = (value: unknown, otherwise: number) =>
  Number.isInteger(value) ? (value as number) || 0 : otherwise;

const isCorrection = (entry: unknown): entry is [number, string] =>
  Array.isArray(entry) && entry.length === 2 && Number.isInteger(entry[0]) && typeof entry[1] === "string";

/** A fact with every key a row of the server always has, never null in its place: the defaults
 *  are those of the columns of 002_memories.sql. What sets it aside, and its earlier corrections,
 *  only when it has them (025_memory_long_story.sql). */
function fact(raw: Record<string, unknown>): StoredFact {
  const earlier = Array.isArray(raw.earlier_corrections) ? raw.earlier_corrections.filter(isCorrection) : [];
  return {
    id: typeof raw.id === "string" ? raw.id : "",
    content: typeof raw.content === "string" ? raw.content : "",
    source_position: whole(raw.source_position, 0),
    is_pinned: raw.is_pinned === true,
    source: raw.source === "user" ? "user" : "auto",
    created_at: typeof raw.created_at === "string" ? raw.created_at : "",
    previous_content: typeof raw.previous_content === "string" ? raw.previous_content : null,
    corrected_at: Number.isInteger(raw.corrected_at) ? (raw.corrected_at as number) : null,
    ...(earlier.length ? { earlier_corrections: earlier.map(([at, said]) => [at, said] as [number, string]) } : {}),
    ...(Number.isInteger(raw.outdated_at) ? { outdated_at: raw.outdated_at as number } : {}),
    ...(typeof raw.forgotten_at === "string" ? { forgotten_at: raw.forgotten_at } : {}),
  };
}

/** Whether a fact is in force: neither found out of date nor forgotten. Only those are listed,
 *  sent with a turn, read by a pass or changed. */
export const inForce = (f: StoredFact): boolean =>
  (f.outdated_at === undefined || f.outdated_at === null) && (f.forgotten_at === undefined || f.forgotten_at === null);

/** How many of these facts are in force. */
export const factCount = (facts: readonly StoredFact[]): number => facts.filter(inForce).length;

/** The line of `f/{id}` in a listing, written with every write of the root, as one that leaves it
 *  out wipes it: how many facts of the whole memory are in force, for the list of conversations to
 *  say it without reading one. */
const lineFor = (memory: StoredMemory): Meta => ({ fact_count: factCount(memory.facts) });

/** A fact with its fields set, those that are null or empty left out. */
function withMarks(
  f: StoredFact, marks: { earlier_corrections?: [number, string][]; outdated_at?: number | null; forgotten_at?: string | null },
): StoredFact {
  const out: StoredFact = { ...f, ...marks };
  if (!out.earlier_corrections?.length) delete out.earlier_corrections;
  if (out.outdated_at === null || out.outdated_at === undefined) delete out.outdated_at;
  if (out.forgotten_at === null || out.forgotten_at === undefined) delete out.forgotten_at;
  return out;
}

const isRow = (r: unknown): r is Row => isObject(r) && Number.isInteger(r.p) && typeof r.k === "string" && r.k !== "";
const rowOf = (r: Row): Row => ({ p: r.p, t: r.t === 1 || r.t === 2 ? r.t : 0, k: r.k });
const byPosition = (rows: Row[]) => [...rows].sort((a, b) => a.p - b.p);

const OPERATIONS: readonly unknown[] = ["pass", "extract", "consolidate"];

/** A lease as the rest of this module reads it; one that cannot be read holds nothing. A root
 *  written before leases had an operation reads as an automatic pass's. */
function leaseOf(value: unknown): Lease | null {
  if (!isObject(value) || typeof value.since !== "string") return null;
  return {
    since: value.since, op: OPERATIONS.includes(value.op) ? (value.op as Operation) : "pass",
    page: typeof value.page === "string" ? value.page : "",
    ...(Number.isInteger(value.ms) ? { ms: value.ms as number } : {}),
    ...(value.asked === true ? { asked: true as const } : {}),
  };
}

function slotsOf(value: unknown): Slots | null {
  if (!isObject(value)) return null;
  const body = (b: unknown) => (isObject(b) && typeof b.error === "string" ? (b as Slots["pass"]) : undefined);
  const out: Slots = {};
  if (body(value.pass)) out.pass = body(value.pass);
  if (body(value.consolidate)) out.consolidate = body(value.consolidate);
  if (value.last === "pass" || value.last === "consolidate") out.last = value.last;
  return out.pass || out.consolidate ? out : null;
}

/** The root as the rest of this module reads it: facts whole, lines in order of position. A line
 *  that cannot be read names nothing, and neither does one with no name for its text: kept, it
 *  would pass for a new line that came without its text, and every write would be refused. A root
 *  from before passes has neither a lease of the shape of today's nor `edits_seen`; one from before
 *  `summary_own` holds a person's whole summary when its newest line is theirs, as the server's
 *  update to 3.10 found those typed before. */
export function memoryRoot(raw: StoredMemory): StoredMemory {
  return normalized(raw);
}

const isSliced = (s: unknown): s is Sliced => isObject(s) && typeof s.set === "string" && Number.isInteger(s.count);

function normalized(raw: StoredMemory): StoredMemory {
  const sliced = (Array.isArray(raw.sliced) ? (raw.sliced as unknown[]) : []).filter(isSliced)
    .map((s) => ({ set: s.set, count: s.count }));
  const { error: legacy, ...rest } = raw as StoredMemory & { error?: unknown };
  void legacy;
  const rows = byPosition((raw.rows as unknown[]).filter(isRow).map(rowOf));
  const summary = typeof raw.summary === "string" ? raw.summary : "";
  const theirs = rows.length > 0 && rows[rows.length - 1].t !== 0;
  return withMisses({
    ...empty(),
    ...rest,
    facts: (raw.facts as unknown[]).filter(isObject).map(fact),
    rows,
    summary_own: typeof raw.summary_own === "string" ? raw.summary_own : theirs ? summary : "",
    running: leaseOf(raw.running),
    failed: slotsOf(raw.failed),
    left: whole(raw.left, 0),
    edits_seen: whole(raw.edits_seen, 0),
    sliced,
  }, whole(raw.misses, 0));
}

/** What of a story's root tells the changes of messages already there: `edits`, one entry per
 *  position, the newest change there, in the order of `n`; `edit_n` counts every change;
 *  `edits_floor`, the newest `n` that left the list. A root from before has none of them. */
export type Edits = { edits?: { n: number; p: number }[]; edit_n?: number; edits_floor?: number };
/** What of a story's root tells where its memory goes back to: the changes, and the last message. */
type Told = Edits & { last_position: number };

/** What the memory owes the changes of its story it has not taken into account: null, nothing;
 *  `{ to, seen }`, take it back to `to` (nothing when null) and note `edits_seen = seen`. It is
 *  taken back only when a change it has not read touches what it read (`reach`); otherwise the
 *  note alone is written past 32 changes unread, so that the list of 64 never loses one. */
export function memoryDue(story: Edits, memory: StoredMemory): { to: number | null; seen: number } | null {
  const seen = memory.edits_seen || 0;
  const n = story.edit_n || 0;
  if (n <= seen) return null;
  const edits = (Array.isArray(story.edits) ? story.edits : []).filter(isObject) as NonNullable<Edits["edits"]>;
  const unseen = edits.filter((e) => e.n > seen);
  // An unread change that left the list, or a list that does not end on the last change (a root
  // damaged): where it was is not known, and the memory goes back to the start.
  const fellOff = (story.edits_floor || 0) > seen || !edits.length || edits[edits.length - 1].n !== n;
  const low = fellOff ? 0 : Math.min(...unseen.map((e) => e.p));
  // How far it read: a correction of a pass read as far as its `corrected_at`, and a fact it found
  // out of date as far as its `outdated_at`, which neither the position nor a line may say when the
  // pass wrote its facts only.
  const auto = memory.facts.filter((f) => f.source === "auto");
  const reach = Math.max(
    memory.position, ...auto.map((f) => f.source_position), ...memory.rows.map((r) => r.p),
    ...auto.map((f) => f.corrected_at ?? -1), ...memory.facts.map((f) => f.outdated_at ?? -1),
  );
  if (low <= reach) return { to: low - 1, seen: n };
  if (unseen.length > 32) return { to: null, seen: n };
  return null;
}

const movable = (f: StoredFact) => f.source === "auto" && !f.is_pinned;

/** `_rewind_memory`'s facts: the model's facts of turns past `to` go, its corrections from past
 *  `to` are undone, back to what it said before the first of them, any other record of them is
 *  forgotten, what it found out of date past `to` is given back, and what stays stands at `to` at
 *  most. What a person forgot stays forgotten. A branch takes only the facts of turns up to its
 *  message, those set aside too. */
function factsAt(facts: StoredFact[], to: number, branch: boolean): StoredFact[] {
  return facts
    .filter((f) => !(branch && f.source_position > to) && !(movable(f) && f.source_position > to))
    .map((f) => {
      let out = f;
      if (f.corrected_at !== null && f.corrected_at > to) {
        if (movable(f)) {
          // Back past every correction made after the cut, to what it said before the first of them.
          let content = f.previous_content ?? f.content;
          const earlier = [...(f.earlier_corrections ?? [])];
          while (earlier.length && earlier[earlier.length - 1][0] > to) content = earlier.pop()![1];
          const [at, previous] = earlier.pop() ?? [null, null];
          out = withMarks({ ...f, content, previous_content: previous, corrected_at: at }, { earlier_corrections: earlier });
        } else {
          // Kept as it is: no later cut puts back what a correction from turns now gone replaced.
          out = withMarks({ ...f, previous_content: null, corrected_at: null }, { earlier_corrections: [] });
        }
      }
      if (out.outdated_at !== undefined && out.outdated_at !== null && out.outdated_at > to) {
        out = withMarks(out, { outdated_at: null });
      }
      return out.source_position > to ? { ...out, source_position: Math.max(to, 0) } : out;
    });
}

/** The lines a rewind to `to` may read the text of, in the order it reads them: those at or before
 *  `to` (for a branch, never one typed over later turns), the newest first; then, for a long story
 *  with none of them, the oldest line. A rewind stops at the first whose text is there. Removing
 *  the whole story under a summary a person wrote reads the line at 0: it may hold that summary. */
export function needed(memory: StoredMemory, to: number, branch: boolean): Row[] {
  if (!branch && memory.position <= to) return [];
  const rows = [...memory.rows].sort((a, b) => a.p - b.p);
  const out = rows.filter((r) => r.p <= to && !(branch && r.t === 2)).reverse();
  const typed = !branch && rows.length > 0 && rows[rows.length - 1].t !== 0;
  const first = rows.find((r) => r.p === 0);
  if (typed && to < 0 && first) out.push(first);
  if (!branch && !typed && to + 1 > MAX_TURNS_PER_RUN && rows.length && rows[0].p > to) out.push(rows[0]);
  return out;
}

const sameLine = (a: Line | undefined, b: Line) => a !== undefined && a.text === b.text && a.own === b.own;

/** `text` at `p`, with `typed` t, in place of any line at `p` (one line per position, as the
 *  server's `INSERT OR REPLACE`). The line already there is kept when it says the same, of which a
 *  person wrote the same; otherwise the new one has no leaf yet (`k` empty), and its text goes in
 *  `texts`. */
function placed(
  rows: Row[], line: { p: number; t: number }, text: Line, textOf: (row: Row) => Line | undefined, texts: Texts,
): Row[] {
  const there = rows.find((r) => r.p === line.p);
  const others = rows.filter((r) => r.p !== line.p);
  if (there && sameLine(textOf(there), text)) return [...others, { ...there, t: line.t }].sort((a, b) => a.p - b.p);
  texts.set(line.p, text);
  return [...others, { ...line, k: "" }].sort((a, b) => a.p - b.p);
}

/** The memory taken back to a story that now ends at `to`, by the rules of `_rewind_memory`:
 *  to the newest line at or before it whose text is there. `textOf` tells the text of a line,
 *  or `undefined` when its leaf is gone or was not read; a line with no text is passed over. In
 *  `texts`, the text of each line to write, by position. What a person wrote of the summary
 *  follows the lines as the summary does. */
export function rewound(
  memory: StoredMemory, to: number, options: { branch: boolean; textOf: (row: Row) => Line | undefined },
): { memory: StoredMemory; texts: Texts } {
  const { branch, textOf } = options;
  const texts: Texts = new Map();
  const facts = factsAt(memory.facts, to, branch);
  // A memory that had not read past the cut keeps its summary and its lines; a branch may go back
  // past the newest line.
  if (!branch && memory.position <= to) return { memory: { ...memory, facts }, texts };
  const rows = [...memory.rows].sort((a, b) => a.p - b.p);
  const newest = rows[rows.length - 1];
  let back: { row: Row; line: Line } | null = null;
  for (const row of [...rows].reverse()) {
    if (row.p > to || (branch && row.t === 2)) continue;
    const line = textOf(row);
    if (line === undefined) continue;
    back = { row, line };
    break;
  }
  const position = back ? back.row.p : 0;
  let kept = back ? rows.filter((r) => r.p <= position) : [];
  let line: Line;
  if (branch) {
    // What the memory had at the message, and nothing of what came after it.
    line = back ? back.line : { text: "", own: "" };
  } else if (newest && newest.t !== 0) {
    // What a person wrote stays theirs, part stale: typed over a later line, it tells turns past this one.
    line = { text: memory.summary, own: memory.summary_own };
    if (!back || back.line.text !== line.text) {
      // With no line to go back to, the summary goes at 0: over the line there, which stays as it
      // is when it says the same. Only removing the whole story reaches a newest line at 0: it
      // goes back as it was.
      const there = back ? kept : rows.filter((r) => r.p === 0);
      kept = placed(there, { p: position, t: newest.p ? 2 : newest.t }, line, textOf, texts);
    }
  } else if (back) {
    line = back.line;
  } else if (to + 1 <= MAX_TURNS_PER_RUN) {
    // The next pass reads all that is left of the story.
    line = { text: "", own: "" };
  } else {
    // The oldest: every pass after it read only turns the cut removes. Gone, nothing is kept.
    line = (rows.length ? textOf(rows[0]) : undefined) ?? { text: "", own: "" };
  }
  return { memory: { ...memory, facts, rows: kept, position, summary: line.text, summary_own: line.own }, texts };
}

// ---- On the storage.

/** A leaf as it is kept: the text of its line, and what of it a person wrote, absent from a leaf
 *  written before that was kept. */
type Leaf = { text: string; own?: string };

/** Leaves read or written in this page, by their key: a leaf never changes. */
const textCache = new Map<string, Leaf>();

/** The text of a line from its leaf. A leaf from before kept what a person wrote holds the whole of
 *  a line that is theirs, as the server's update to 3.10 found it. */
const lineFrom = (leaf: Leaf, row: Row): Line => ({ text: leaf.text, own: leaf.own ?? (row.t !== 0 ? leaf.text : "") });

/** The text of one line, or undefined when its leaf is gone. One that cannot be read as a value of this
 *  edition, or that has a name no key can have, is gone too, as a version of a message is: the rest of the
 *  memory is there. */
async function textAt(id: string, row: Row, asking?: kv.Reading): Promise<Line | undefined> {
  const key = keys.summary(id, row.p, row.k);
  const known = textCache.get(key);
  if (known !== undefined) return lineFrom(known, row);
  let got: { value: { text?: unknown; own?: unknown } } | null;
  try {
    got = await kv.read(key, asking);
  } catch (error) {
    const { kind, code } = error as { kind?: unknown; code?: unknown };
    if (kind === "schema" || code === "invalid_path") return undefined;
    throw error;
  }
  if (!got || typeof got.value.text !== "string") return undefined;
  const leaf: Leaf = { text: got.value.text, ...(typeof got.value.own === "string" ? { own: got.value.own } : {}) };
  if (!asking?.passing) textCache.set(key, leaf);
  return lineFrom(leaf, row);
}

/** The texts of `rows`, by batches at the measured rate, until a batch holds one that `stop`
 *  accepts (all of them without `stop`). A line whose leaf is gone has no text. */
export async function textsOf(
  id: string, rows: Row[], stop?: (text: string) => boolean, asking?: kv.Reading,
): Promise<Map<Row, Line>> {
  const out = new Map<Row, Line>();
  for (let i = 0; i < rows.length; i += 40) {
    const batch = rows.slice(i, i + 40);
    const got = await kv.inBatches(batch.map((row) => () => textAt(id, row, asking)));
    batch.forEach((row, j) => {
      if (got[j] !== undefined) out.set(row, got[j]);
    });
    if (stop && got.some((line) => line !== undefined && stop(line.text))) break;
  }
  return out;
}

/** The texts of `rows`, read one after the other until one is there: what `needed` asks for. A line not
 *  written yet has no leaf to ask for: the memory was just taken back to it, and has its text. */
async function firstTexts(id: string, rows: Row[], asking?: kv.Reading): Promise<Map<Row, Line>> {
  const out = new Map<Row, Line>();
  for (const row of rows.filter((r) => r.k)) {
    const text = await textAt(id, row, asking);
    if (text === undefined) continue;
    out.set(row, text);
    break;
  }
  return out;
}

/** Several leaves at once, each settled before the change goes on: one still going out when the
 *  change threw would be a leaf the change did not wait for. */
async function leaves(writes: (() => Promise<void>)[]): Promise<void> {
  for (let i = 0; i < writes.length; i += 40) {
    const settled = await Promise.allSettled(writes.slice(i, i + 40).map((write) => write()));
    const refused = settled.find((r) => r.status === "rejected");
    if (refused) throw refused.reason;
  }
}

/** Slices of facts and lines read or written in this page, by key: a slice never changes. */
const sliceCache = new Map<string, Slice>();

/** What each set of slices holds, in order, or null when one of their slices is not there. */
async function slicedOf(id: string, sets: Sliced[], asking?: kv.Reading): Promise<Chunk[] | null> {
  const names = sets.flatMap((s) => Array.from({ length: s.count }, (_, n) => keys.memorySlice(id, s.set, n)));
  const got = await kv.inBatches(names.map((key) => async () => {
    const known = sliceCache.get(key);
    if (known) return known;
    const read = await kv.read<Slice>(key, asking);
    if (!read || typeof read.value.s !== "string" || typeof read.value.f !== "string") return null;
    if (!asking?.passing) sliceCache.set(key, read.value);
    return read.value;
  }));
  if (got.some((slice) => slice === null)) return null;
  const out: Chunk[] = [];
  let at = 0;
  for (const set of sets) {
    const mine = got.slice(at, at + set.count) as Slice[];
    at += set.count;
    try {
      const held = JSON.parse(join(mine).get("memory") ?? "") as { facts?: unknown; rows?: unknown };
      if (!Array.isArray(held.facts) || !Array.isArray(held.rows)) return null;
      out.push({ facts: held.facts.filter(isObject).map(fact), rows: byPosition(held.rows.filter(isRow).map(rowOf)) });
    } catch {
      return null;
    }
  }
  return out;
}

/** The whole memory a root names: its sets first, the oldest first, then what the root holds.
 *  `bases`: what each set holds; `lost`: a slice is not there, and only the root is given. */
async function wholeOf(id: string, root: StoredMemory, asking?: kv.Reading): Promise<{
  memory: StoredMemory; bases: Chunk[]; lost: boolean;
}> {
  if (!root.sliced.length) return { memory: root, bases: [], lost: false };
  const bases = await slicedOf(id, root.sliced, asking);
  if (!bases) return { memory: root, bases: [], lost: true };
  return {
    memory: {
      ...root, facts: [...bases.flatMap((c) => c.facts), ...root.facts],
      rows: byPosition([...bases.flatMap((c) => c.rows), ...root.rows]),
    },
    bases, lost: false,
  };
}

/** The whole memory of a conversation, its slices read, or null when it has none. `listed`: the
 *  root by a listing when it has not changed. A slice gone leaves only what the root holds (`lost`). */
export async function readMemory(id: string, asking?: kv.Reading, options: { listed?: boolean } = {}): Promise<{
  memory: StoredMemory; root: StoredMemory; lost: boolean;
} | null> {
  const got = options.listed ? await kv.readListed<StoredMemory>(keys.memory(id), asking) : await kv.read<StoredMemory>(keys.memory(id), asking);
  if (!got) return null;
  const root = normalized(got.value);
  const whole = await wholeOf(id, root, asking);
  return { memory: whole.memory, root, lost: whole.lost };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** Whether `all` holds `part` from `from` on, as it was. */
const holds = <T>(all: readonly T[], from: number, part: readonly T[]) =>
  from + part.length <= all.length && part.every((item, i) => same(item, all[from + i]));
const fits = (root: StoredMemory) =>
  kv.sizeOf(root) <= MEMORY_MAX && kv.sizeOf({ facts: root.facts, rows: root.rows }) <= ROOT_OWN_MAX;

/** The last step of every write: the new lines get their names; the root keeps the sets it names
 *  up to the first that no longer holds what it held, and holds what comes after them while it
 *  fits; otherwise what comes after goes into a new set of slices, written here by `leaf`. Only
 *  then are the texts of the new lines written. `named`, `bases`: the sets the fresh root names
 *  and what each holds. Gives the root to write and the whole memory it stands for. */
async function finished(
  id: string, memory: StoredMemory, texts: Texts, leaf: kv.Leaf,
  named: Sliced[] = [], bases: Chunk[] = [],
): Promise<{ root: StoredMemory; whole: StoredMemory }> {
  const rows = byPosition(memory.rows.map((r) => (r.k ? r : { ...r, k: kv.unique() })));
  const fresh = rows.filter((r) => !memory.rows.some((m) => m.k === r.k));
  // A new line without its text would be a summary that says nothing, and a cut back to it would
  // empty the summary: a fault of the caller, not of the storage.
  const untold = fresh.find((r) => !texts.has(r.p));
  if (untold) throw new Error(`No text for the summary at ${untold.p}.`);
  const whole = { ...memory, rows };
  let kept = 0;
  let facts = 0;
  let lines = 0;
  while (kept < named.length && kept < bases.length && holds(whole.facts, facts, bases[kept].facts)
    && holds(rows, lines, bases[kept].rows)) {
    facts += bases[kept].facts.length;
    lines += bases[kept].rows.length;
    kept++;
  }
  const sets = named.slice(0, kept);
  const rest: Chunk = { facts: whole.facts.slice(facts), rows: rows.slice(lines) };
  let root: StoredMemory = { ...whole, ...rest, sliced: sets };
  if (!fits(root)) {
    const set = kv.unique();
    const slices = cut([["memory", JSON.stringify(rest)]]);
    await leaves(slices.map((slice, n) => async () => {
      await leaf(keys.memorySlice(id, set, n), slice);
      sliceCache.set(keys.memorySlice(id, set, n), slice);
    }));
    root = { ...whole, facts: [], rows: [], sliced: [...sets, { set, count: slices.length }] };
    // Only the summary and the marks are left in it.
    if (!fits(root)) throw tooLarge();
  }
  await leaves(fresh.map((r) => async () => {
    // What a person wrote of it is always written, "" too: a leaf without it is one from before.
    const written: Leaf = lineOf(texts.get(r.p)!);
    await leaf(keys.summary(id, r.p, r.k), written);
    textCache.set(keys.summary(id, r.p, r.k), written);
  }));
  return { root, whole: { ...whole, sliced: root.sliced } };
}

/** After a success: the leaves of the lines the memory named before and names no more, and the
 *  slices of the sets the root no longer names. One that cannot be deleted now is the sweep's to take. */
async function dropUnnamed(id: string, before: StoredMemory | null, after: StoredMemory | null): Promise<void> {
  if (!before || !after || before === after) return;
  const kept = new Set(after.rows.map((r) => r.k));
  const gone = before.rows.filter((r) => !kept.has(r.k)).map((r) => keys.summary(id, r.p, r.k));
  const sets = new Set(after.sliced.map((s) => s.set));
  for (const s of before.sliced) {
    if (sets.has(s.set)) continue;
    for (let n = 0; n < s.count; n++) gone.push(keys.memorySlice(id, s.set, n));
  }
  await kv.inBatches(gone.map((key) => async () => {
    try {
      await kv.remove(key);
    } catch {
      // For the sweep.
    }
  }));
}

/** A change of `f/{id}`, on the whole memory read fresh: `work` gives the memory to write and the
 *  texts of its new lines, or nothing to leave it. A memory that is not there is not written, and
 *  says its conversation is not; `absent: "leave"`, it is left as it is. A slice that is not there
 *  stops the change: written without it, the facts it held would be lost. Gives the whole memory
 *  as it is after, and whether it changed. */
export async function changeMemory(
  id: string,
  work: (now: StoredMemory, leaf: kv.Leaf) => Promise<{ memory: StoredMemory; texts?: Texts } | undefined>,
  options: { absent?: "refuse" | "leave" } = {},
): Promise<{ memory: StoredMemory | null; changed: boolean }> {
  let last: { before: StoredMemory | null; after: StoredMemory | null } = { before: null, after: null };
  const done = await kv.update<StoredMemory>(keys.memory(id), async (cur, leaf) => {
    last = { before: null, after: null };
    if (!cur) {
      if (options.absent === "leave") return undefined;
      throw notFound("conversation");
    }
    const root = normalized(cur);
    const read = await wholeOf(id, root);
    if (read.lost) throw new kv.Missing();
    last = { before: read.memory, after: read.memory };
    const next = await work(read.memory, leaf);
    if (!next) return undefined;
    const written = await finished(id, next.memory, next.texts ?? new Map(), leaf, root.sliced, read.bases);
    last = { before: read.memory, after: written.whole };
    return written.root;
    // The whole memory's, never the root's: the root holds only the facts that came after its sets.
  }, { meta: () => lineFor(last.after as StoredMemory) });
  if (done.changed) await dropUnnamed(id, last.before, last.after);
  return { memory: last.after, changed: done.changed };
}

/** Every write but `seed` and `rewind`: a memory that is not there is not written, and says its
 *  conversation is not. */
async function change(
  id: string,
  work: (now: StoredMemory) => Promise<{ memory: StoredMemory; texts?: Texts } | undefined>,
): Promise<StoredMemory> {
  return (await changeMemory(id, (now) => work(now))).memory as StoredMemory;
}

/** The memory of a conversation being created, written with it and before it, so that it never lacks one: the only
 *  write of `f/` that does not need the conversation to be there. The text of each line of
 *  `memory.rows` is in `texts`, by position, and is written under a name of this memory's own. */
export async function seed(conversationId: string, memory: StoredMemory, texts: Texts): Promise<void> {
  await kv.update<StoredMemory>(keys.memory(conversationId), async (cur, leaf) => {
    if (cur) return undefined;
    const rows = memory.rows.map((r) => ({ ...r, k: "" }));
    return (await finished(conversationId, { ...memory, rows, sliced: [] }, texts, leaf)).root;
  }, { create: true, meta: () => lineFor(memory) });
}

/** A memory taken back, and the texts of the lines that gives it anew. */
type Back = { memory: StoredMemory; texts: Texts };

/** The memory taken back to `to` by the rules of `rewound`, the texts of the lines it needs read. */
async function takenBack(id: string, now: StoredMemory, to: number, asking?: kv.Reading): Promise<Back> {
  const read = await firstTexts(id, needed(now, to, false), asking);
  return rewound(now, to, { branch: false, textOf: (row) => read.get(row) });
}

/** What the memory owes the story `root`, done on `now`: nothing, or the memory taken back and
 *  the changes noted as taken into account. */
async function owed(id: string, now: StoredMemory, root: Edits, asking?: kv.Reading): Promise<Back | undefined> {
  const due = memoryDue(root, now);
  if (!due) return undefined;
  const back = due.to === null ? { memory: now, texts: new Map() } : await takenBack(id, now, due.to, asking);
  return { memory: { ...back.memory, edits_seen: Math.max(now.edits_seen, due.seen) }, texts: back.texts };
}

/** Where a memory that has read past the last message of its story goes back to; null for another. */
const endFor = (memory: StoredMemory, lastPosition: number) => (memory.position > Math.max(lastPosition, 0) ? lastPosition : null);

/** The memory `now` once it owes nothing to the story `story`: taken back to the end of it (`end`),
 *  then to before what changed of it. One after the other, and never at once to the earlier of the two:
 *  a summary the person typed, under one a pass wrote past the end, is the summary again once that one
 *  is gone, and what they typed is then kept however far back the memory goes. */
async function settled(
  id: string, now: StoredMemory, story: Edits | undefined, end: number | null, asking?: kv.Reading,
): Promise<Back | undefined> {
  const back = end === null ? undefined : await takenBack(id, now, end, asking);
  const then = story && (await owed(id, back?.memory ?? now, story, asking));
  // A line the first gives anew, and the second leaves where it is, has its text in the first alone.
  return then && back ? { memory: then.memory, texts: new Map([...back.texts, ...then.texts]) } : then ?? back;
}

/** Takes the memory back to a story that now ends at `to`, before the story is cut. `ifRead`: only
 *  if the memory had read the message after `to`, as a reply shown in other words asks. A memory
 *  that is not there has nothing to take back: refusing would stop a person cutting a story that
 *  only damage left without its memory, and that `settle` mends at its next opening. */
export async function rewind(conversationId: string, to: number, options: { ifRead?: boolean } = {}): Promise<void> {
  await changeMemory(conversationId, async (now) => {
    if (options.ifRead && now.position <= to) return undefined;
    return takenBack(conversationId, now, to);
  }, { absent: "leave" });
}

/** The memory of a branch made at `to`, from the source's memory read before its story (`source`)
 *  and that story's root (`story`): taken back to the end of that story when it had read past it, then
 *  to the message as a branch is, then to before what changed of the story since it read it, with the
 *  text of every line it keeps, read in the source, for `seed` to write under the branch's own names.
 *  The message before the changes: a branch takes no summary the person may have typed of turns past its
 *  line, and theirs, taken back first, would be one, though every turn it tells is in the branch. A line
 *  whose text is gone is left out. Each fact the branch keeps, those set aside too, is a copy under an
 *  id of its own: `copies`, the source's id to the copy's, for the replies of the branch to name the
 *  facts they were sent with. */
export async function branched(
  sourceId: string, to: number, source: StoredMemory | null, story: Told,
): Promise<{ memory: StoredMemory; texts: Texts; copies: Map<string, string> }> {
  const read0 = source ?? empty();
  const end = endFor(read0, story.last_position);
  const whole = end === null ? read0 : (await takenBack(sourceId, read0, end)).memory;
  const read = await firstTexts(sourceId, needed(whole, to, true));
  const { memory: cut } = rewound(whole, to, { branch: true, textOf: (row) => read.get(row) });
  const { memory, texts: made } = (await owed(sourceId, cut, story)) ?? { memory: cut, texts: new Map() as Texts };
  const all = await textsOf(sourceId, memory.rows.filter((row) => row.k && !read.has(row)));
  const texts: Texts = new Map();
  const rows: Row[] = [];
  for (const row of memory.rows) {
    const line = read.get(row) ?? all.get(row) ?? made.get(row.p);
    if (line === undefined) continue;
    texts.set(row.p, line);
    rows.push({ ...row, k: "" });
  }
  const copies = new Map<string, string>();
  const facts = memory.facts.map((f) => {
    const copy = kv.id32();
    copies.set(f.id, copy);
    return { ...f, id: copy };
  });
  // The failures of a pass and the changes read belong to the source: a branch starts with none.
  return {
    memory: withMisses({ ...memory, facts, rows, running: null, failed: null, left: 0, edits_seen: 0, sliced: [] }, 0), texts, copies,
  };
}

/** A memory that has read past the last message goes back to it, and one that owes the story
 *  `story`, as its caller has just read it, settles what it owes. A conversation without its
 *  memory, or without the root of its turns, which its creation never leaves, gets an empty one.
 *  `read`: the memory root as the caller read it with that story; read here when not given. */
export async function settle(
  conversationId: string, lastPosition: number, story?: Edits, read?: StoredMemory | null,
): Promise<void> {
  const [got, turn] = await Promise.all([
    read !== undefined ? Promise.resolve(read && { value: read }) : kv.read<StoredMemory>(keys.memory(conversationId)),
    kv.listed(keys.turn(conversationId)),
  ]);
  if (!got || !turn) {
    if (!(await kv.exists(keys.story(conversationId)))) return;
    await Promise.all([
      got ? Promise.resolve() : seed(conversationId, empty(), new Map()),
      turn ? Promise.resolve() : seedTurn(conversationId),
    ]);
    if (!got) return;
  }
  const root = normalized(got.value);
  const end = endFor(root, lastPosition);
  // Most openings owe nothing: the root alone says so, with no slice read.
  if (end === null && (story?.edit_n || 0) <= root.edits_seen) return;
  await changeMemory(conversationId, (now) => settled(conversationId, now, story, end), { absent: "leave" });
}

/** The memory `now` beside the story `story` it was read with, which ends at `lastPosition`, as `settle`
 *  would leave it, worked out here and written nowhere. Undefined when it stays as it is. */
export const settledBeside = (
  id: string, now: StoredMemory, story: Edits, lastPosition: number, asking?: kv.Reading,
): Promise<Back | undefined> => settled(id, now, story, endFor(now, lastPosition), asking);

/** What the memory owes the story `story`, settled on its fresh value, as `settle` would. Gives the whole
 *  memory. A pass takes with it every change of the story it read: a memory that still owes this story one
 *  read nothing newer, and what it read past the last message was cut since. One that went further beside a
 *  longer story owes this one nothing, and stays as it is. */
export async function settleOwed(conversationId: string, story: Told): Promise<StoredMemory | null> {
  return (await changeMemory(conversationId, async (now) =>
    (memoryDue(story, now) ? settledBeside(conversationId, now, story, story.last_position) : undefined), { absent: "leave" })).memory;
}

/** A summary a person saved, by the rule of the server's `_type_summary`: kept as theirs where the
 *  memory had read to when they typed over `summary_was`, so that a cut back there gives it back
 *  and the turns a pass read since are read again. It is theirs whole: the passes after it add to
 *  it, and never shorten it. */
export async function summarySaved(
  conversationId: string, { summary, summary_was }: { summary: string; summary_was?: ConversationPatch["summary_was"] | null },
): Promise<void> {
  checkWritable({ summary, summary_was });
  await change(conversationId, async (now) => {
    // First: a save played again after its answer was lost finds it done.
    if (now.summary === summary) return undefined;
    const over = summary_was ?? now.summary;
    const newestFirst = [...now.rows].reverse();
    const read = await textsOf(conversationId, newestFirst, (text) => text === over);
    const base = newestFirst.find((row) => read.get(row)?.text === over) ?? null;
    const newest = now.rows[now.rows.length - 1];
    // A person's summary at 0 that no pass has read past: what replaces it is theirs as well.
    const theirs = newest !== undefined && newest.p === 0 && newest.t === 1;
    const position = base ? base.p : 0;
    // Over a summary of turns past its line, or over one no line holds now: it may tell them too.
    const ahead = base ? base.t === 2 : Boolean(over || now.summary) && !theirs;
    const texts: Texts = new Map();
    const rows = placed(now.rows.filter((r) => r.p <= position), { p: position, t: ahead ? 2 : 1 },
      { text: summary, own: summary }, (row) => read.get(row), texts);
    return { memory: { ...now, summary, summary_own: summary, position, rows }, texts };
  });
}

/** What a pass wrote of the story up to `top`, as the server's `remember`: a person's summary at 0
 *  it read past tells turns past its line too; the line at `top` is the new summary, or the one
 *  there was, typed when no summary came and the newest line was typed, with what a person wrote
 *  of the summary. Its text goes in `texts`. */
export function remembered(memory: StoredMemory, top: number, summary: string | null): { memory: StoredMemory; texts: Texts } {
  const newest = memory.rows[memory.rows.length - 1];
  const rows = memory.rows
    .map((r) => (r.p === 0 && r.t === 1 ? { ...r, t: 2 } : r))
    .filter((r) => r.p !== top);
  const text = summary ?? memory.summary;
  const line: Row = { p: top, t: summary === null && newest !== undefined && newest.t !== 0 ? 1 : 0, k: "" };
  return {
    memory: { ...memory, summary: text, position: top, rows: byPosition([...rows, line]) },
    texts: new Map([[top, { text, own: memory.summary_own }]]),
  };
}

/** A fact a pass adds: the model's, at the position of the turn it came from. */
export function newFact(content: string, position: number): StoredFact {
  return {
    id: kv.id32(), content, source_position: position, is_pinned: false, source: "auto", created_at: stamp(),
    previous_content: null, corrected_at: null,
  };
}

// ---- The contract.

/** Which conversation each fact read or written in this page belongs to: the routes of
 *  `/api/memories` name a fact alone. The interface lists the facts before it acts on one. */
const owners = new Map<string, string>();

/** A fact as the server's routes give it: what sets it aside, null when nothing does, and never
 *  its earlier corrections, which only a cut reads. */
function shown(f: StoredFact, conversationId: string): Memory & Pick<StoredFact, "previous_content" | "corrected_at"> {
  const { earlier_corrections: earlier, ...rest } = f;
  void earlier;
  return { ...rest, outdated_at: f.outdated_at ?? null, forgotten_at: f.forgotten_at ?? null, conversation_id: conversationId } as Memory
    & Pick<StoredFact, "previous_content" | "corrected_at">;
}

const stamp = () => new Date().toISOString().replace(/\.\d{3}Z$/, "+00:00");

function ownerOf(id: string): string {
  const conversationId = owners.get(id);
  if (conversationId === undefined) throw notFound("fact");
  return conversationId;
}

type Ordered = Pick<StoredFact, "is_pinned" | "source_position" | "created_at">;

/** Pinned first, then by position and by date; a stable sort keeps the order they were added in. */
export function factOrder(a: Ordered, b: Ordered): number {
  return Number(b.is_pinned) - Number(a.is_pinned) || a.source_position - b.source_position
    || (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0);
}

/** The facts in force of a memory as it was read, in the order of the server's list. */
export function factsOf(conversationId: string, memory: StoredMemory | null): Memory[] {
  const facts = memory ? normalized(memory).facts : [];
  for (const f of facts) owners.set(f.id, conversationId);
  return facts.filter(inForce).sort(factOrder).map((f) => shown(f, conversationId));
}

/** What a person forgot, the newest first, and the newest added first of those forgotten at once. */
export function forgottenOf(facts: readonly StoredFact[]): StoredFact[] {
  return facts.map((f, at) => ({ f, at })).filter(({ f }) => typeof f.forgotten_at === "string")
    .sort((a, b) => (a.f.forgotten_at! < b.f.forgotten_at! ? 1 : a.f.forgotten_at! > b.f.forgotten_at! ? -1 : b.at - a.at))
    .map(({ f }) => f);
}

/** `facts` once the memory found the fact `id` out of date, in a pass that read up to `at`: set
 *  aside, for a cut back before that pass to give back. Only a fact in force: found out of date
 *  again, it keeps the turn it was first; one a person forgot meanwhile stays theirs to give back. */
export function outdate(facts: StoredFact[], id: string, at: number): StoredFact[] {
  return facts.map((f) => (f.id === id && inForce(f) ? withMarks(f, { outdated_at: at }) : f));
}

/** The fact `said`, in force or forgotten, made the person's and in force: what the model last
 *  corrected of it is forgotten. Not one a pass found out of date: theirs is then a fact of its own. */
function madeTheirs(facts: StoredFact[], said: StoredFact, pinned: boolean): StoredFact[] | null {
  if (said.outdated_at !== undefined && said.outdated_at !== null) return null;
  return facts.map((f) => (f.id === said.id
    ? withMarks({ ...f, source: "user", is_pinned: f.is_pinned || pinned, previous_content: null, corrected_at: null },
      { earlier_corrections: [], forgotten_at: null })
    : f));
}

/** The fact in force that says `content`, the person's first. */
const sayer = (facts: readonly StoredFact[], content: string) =>
  facts.find((f) => inForce(f) && f.content === content && f.source === "user")
  ?? facts.find((f) => inForce(f) && f.content === content);

/** A person's new fact, checked as `MemoryIn` checks it: a text of 2000 characters at most, and a
 *  pin that is a yes or a no. An empty text is let through: the conversation refuses it after. */
export function checkedFact(input: unknown): { content: string; is_pinned: boolean } {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw refused("Input should be a valid dictionary");
  checkWritable(input);
  const asked = input as Record<string, unknown>;
  // One left out is refused as no text, as a 422 all the same.
  const content = textField(asked.content);
  atMost(content, FACT_MAX);
  return { content, is_pinned: asked.is_pinned === undefined ? false : flagField(asked.is_pinned) };
}

export const memories: DataSource["memories"] = {
  async list(conversationId) {
    const [got, story] = await Promise.all([readMemory(conversationId), kv.exists(keys.story(conversationId))]);
    if (!story) throw notFound("conversation");
    return factsOf(conversationId, got?.memory ?? null);
  },

  /** What a person forgot, the newest first. */
  async forgotten(conversationId) {
    const [got, story] = await Promise.all([readMemory(conversationId), kv.exists(keys.story(conversationId))]);
    if (!story) throw notFound("conversation");
    const facts = got?.memory.facts ?? [];
    for (const f of facts) owners.set(f.id, conversationId);
    return forgottenOf(facts).map((f) => shown(f, conversationId));
  },

  /** A person's fact. The same words held by a fact of the model's make that fact theirs; written
   *  again, what they forgot comes back as theirs. */
  async create(conversationId, input) {
    const checked = checkedFact(input);
    // Python's strip(), as the server's: not the same white space as trim().
    const content = pyStrip(checked.content);
    const pinned = checked.is_pinned;
    const id = kv.id32();
    const after = await change(conversationId, async (now) => {
      if (!content) throw noText();
      let said = sayer(now.facts, content);
      if (said?.source === "user") throw exists();
      said ??= forgottenOf(now.facts).find((f) => f.content === content);
      const theirs = said ? madeTheirs(now.facts, said, pinned) : null;
      if (theirs) return { memory: { ...now, facts: theirs } };
      const made: StoredFact = {
        id, content, source_position: 0, is_pinned: pinned, source: "user", created_at: stamp(),
        previous_content: null, corrected_at: null,
      };
      return { memory: { ...now, facts: [...now.facts, made] } };
    });
    // Its words are its own in the conversation: a fact made, or made theirs, is found by them.
    const saved = after.facts.find((f) => inForce(f) && f.content === content && f.source === "user");
    if (!saved) throw notFound("fact");
    owners.set(saved.id, conversationId);
    return shown(saved, conversationId);
  },

  /** What a person changes in a fact in force: words they write make it theirs. A fact set aside is
   *  not found: a change would hold a fact no turn is given. New words another fact in force says
   *  already make one fact of the two: this one, with the other's pin unless one is asked for. */
  async update(id, changes) {
    checkWritable(changes);
    if (typeof changes.content === "string") atMost(changes.content, FACT_MAX);
    const content = typeof changes.content === "string" ? pyStrip(changes.content) : null;
    if (content === "") throw noText();
    const conversationId = ownerOf(id);
    const after = await change(conversationId, async (now) => {
      const fact = now.facts.find((f) => f.id === id);
      if (!fact || !inForce(fact)) throw notFound("fact");
      const doubles = content === null ? [] : now.facts.filter((f) => f.id !== id && inForce(f) && f.content === content);
      const facts = now.facts.filter((f) => !doubles.includes(f)).map((f) => {
        if (f.id !== id) return f;
        let out = f;
        if (content !== null) {
          out = withMarks({ ...out, content, source: "user", previous_content: null, corrected_at: null }, { earlier_corrections: [] });
        }
        if (typeof changes.is_pinned === "boolean") out = { ...out, is_pinned: changes.is_pinned };
        else if (doubles.some((d) => d.is_pinned)) out = { ...out, is_pinned: true };
        return out;
      });
      return { memory: { ...now, facts } };
    });
    const saved = after.facts.find((f) => f.id === id);
    if (!saved) throw notFound("fact");
    return shown(saved, conversationId);
  },

  /** Forgets the fact: set aside until the person gives it back. Forgotten again, it keeps the
   *  moment it was first. One found out of date is gone already. */
  async remove(id) {
    const conversationId = ownerOf(id);
    const at = stamp();
    await change(conversationId, async (now) => {
      const fact = now.facts.find((f) => f.id === id);
      if (!fact || (fact.outdated_at !== undefined && fact.outdated_at !== null)) throw notFound("fact");
      if (fact.forgotten_at) return undefined;
      return { memory: { ...now, facts: now.facts.map((f) => (f.id === id ? withMarks(f, { forgotten_at: at }) : f)) } };
    });
  },

  /** A forgotten fact given back. When its words were said again meanwhile, the fact in force that
   *  says them stays, made the person's if the forgotten one was theirs: there is no double. */
  async restore(id) {
    const conversationId = ownerOf(id);
    let back = id;
    const after = await change(conversationId, async (now) => {
      back = id;
      const fact = now.facts.find((f) => f.id === id);
      if (!fact) throw notFound("fact");
      if (!fact.forgotten_at) return undefined;
      const said = sayer(now.facts, fact.content);
      if (!said) {
        return { memory: { ...now, facts: now.facts.map((f) => (f.id === id ? withMarks(f, { forgotten_at: null }) : f)) } };
      }
      back = said.id;
      const others = now.facts.filter((f) => f.id !== id);
      const facts = fact.source === "user"
        ? madeTheirs(others, said, fact.is_pinned) ?? others
        : others.map((f) => (f.id === said.id ? { ...f, is_pinned: f.is_pinned || fact.is_pinned } : f));
      return { memory: { ...now, facts } };
    });
    const saved = after.facts.find((f) => f.id === back);
    if (!saved) throw notFound("fact");
    return shown(saved, conversationId);
  },

  extract: (conversationId) => extract(conversationId),
  consolidate: (conversationId) => consolidate(conversationId),
};
