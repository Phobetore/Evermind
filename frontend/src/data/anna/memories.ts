/** What a conversation remembers, as this edition keeps it. `f/{id}` is its root: the facts, in the
 *  order they were added, the summary, how far the memory has read (`position`), and `rows`, one
 *  line per summary a pass or a person left at a position, as the server's `memory_summaries`. The
 *  text of a line is a leaf, `fs/{id}/{position on 8 digits}-{k}`, written once by `leaf` in the
 *  update that adds the line: the root stays small however long the summaries grow. */
import { MAX_TURNS_PER_RUN } from "@/engine/memoryChanges";
import { pyStrip } from "@/engine/text";
import type { Memory } from "@/types";
import type { DataSource } from "../contract";
import { DataError } from "../errors";
import type { ConversationPatch } from "../types";
import { flagField, textField } from "./characters";
import { atMost, checkWritable, refused } from "./input";
import * as kv from "./kv";
import { unavailable } from "./pending";
import { keys } from "./schema";
import { seed as seedTurn } from "./turnRoot";

/** A fact as the server's `memories` table holds it, without its vector. */
export type StoredFact = {
  id: string; content: string; source_position: number; is_pinned: boolean; source: "auto" | "user";
  created_at: string; previous_content: string | null; corrected_at: number | null;
};
/** A line of `rows`: its position, its `typed` (0 a pass's, 1 a person's, 2 a person's that may tell
 *  turns past its position), and the 12 hex digits of its leaf's name. */
export type Row = { p: number; t: number; k: string };
export type StoredMemory = {
  facts: StoredFact[]; summary: string; position: number; rows: Row[];
  running: { since: string } | null; error: { error: string; kind?: string } | null; left: number;
};

/** The most turns a pass reads: the engine's own bound, so the two never part. */
export { MAX_TURNS_PER_RUN };

/** In bytes, as `kv.sizeOf` counts them: what is left of a value once `update` adds its list of writes. */
export const MEMORY_MAX = 250_000;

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
  return { facts: [], summary: "", position: 0, rows: [], running: null, error: null, left: 0 };
}

// ---- Pure.

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const whole = (value: unknown, otherwise: number) =>
  Number.isInteger(value) ? (value as number) || 0 : otherwise;

/** A fact with every key a row of the server always has, never null in its place: the defaults
 *  are those of the columns of 002_memories.sql. */
function fact(raw: Record<string, unknown>): StoredFact {
  return {
    id: typeof raw.id === "string" ? raw.id : "",
    content: typeof raw.content === "string" ? raw.content : "",
    source_position: whole(raw.source_position, 0),
    is_pinned: raw.is_pinned === true,
    source: raw.source === "user" ? "user" : "auto",
    created_at: typeof raw.created_at === "string" ? raw.created_at : "",
    previous_content: typeof raw.previous_content === "string" ? raw.previous_content : null,
    corrected_at: Number.isInteger(raw.corrected_at) ? (raw.corrected_at as number) : null,
  };
}

/** The root as the rest of this module reads it: facts whole, lines in order of position. A line
 *  that cannot be read names nothing, and neither does one with no name for its text: kept, it
 *  would pass for a new line that came without its text, and every write would be refused. */
function normalized(raw: StoredMemory): StoredMemory {
  const rows = (raw.rows as unknown[])
    .filter((r): r is Row => isObject(r) && Number.isInteger(r.p) && typeof r.k === "string" && r.k !== "")
    .map((r) => ({ p: r.p, t: r.t === 1 || r.t === 2 ? r.t : 0, k: r.k }))
    .sort((a, b) => a.p - b.p);
  return {
    ...empty(),
    ...raw,
    facts: (raw.facts as unknown[]).filter(isObject).map(fact),
    rows,
    left: whole(raw.left, 0),
  };
}

const movable = (f: StoredFact) => f.source === "auto" && !f.is_pinned;

/** `_rewind_memory`'s facts: the model's facts of turns past `to` go, its corrections from past
 *  `to` are undone, any other record of them is forgotten, and what stays stands at `to` at most.
 *  A branch takes only the facts of turns up to its message. */
function factsAt(facts: StoredFact[], to: number, branch: boolean): StoredFact[] {
  return facts
    .filter((f) => !(branch && f.source_position > to) && !(movable(f) && f.source_position > to))
    .map((f) => {
      let out = f;
      if (f.corrected_at !== null && f.corrected_at > to) {
        out = movable(f) && f.previous_content !== null
          ? { ...f, content: f.previous_content, previous_content: null, corrected_at: null }
          : { ...f, previous_content: null, corrected_at: null };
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

/** `text` at `p`, with `typed` t, in place of any line at `p` (one line per position, as the
 *  server's `INSERT OR REPLACE`). The line already there is kept when it says the same; otherwise
 *  the new one has no leaf yet (`k` empty), and its text goes in `texts`. */
function placed(
  rows: Row[], line: { p: number; t: number }, text: string, textOf: (row: Row) => string | undefined,
  texts: Map<number, string>,
): Row[] {
  const there = rows.find((r) => r.p === line.p);
  const others = rows.filter((r) => r.p !== line.p);
  if (there && textOf(there) === text) return [...others, { ...there, t: line.t }].sort((a, b) => a.p - b.p);
  texts.set(line.p, text);
  return [...others, { ...line, k: "" }].sort((a, b) => a.p - b.p);
}

/** The memory taken back to a story that now ends at `to`, by the rules of `_rewind_memory`:
 *  to the newest line at or before it whose text is there. `textOf` tells the text of a line,
 *  or `undefined` when its leaf is gone or was not read; a line with no text is passed over. In
 *  `texts`, the text of each line to write, by position. */
export function rewound(
  memory: StoredMemory, to: number, options: { branch: boolean; textOf: (row: Row) => string | undefined },
): { memory: StoredMemory; texts: Map<number, string> } {
  const { branch, textOf } = options;
  const texts = new Map<number, string>();
  const facts = factsAt(memory.facts, to, branch);
  // A memory that had not read past the cut keeps its summary and its lines; a branch may go back
  // past the newest line.
  if (!branch && memory.position <= to) return { memory: { ...memory, facts }, texts };
  const rows = [...memory.rows].sort((a, b) => a.p - b.p);
  const newest = rows[rows.length - 1];
  let back: { row: Row; text: string } | null = null;
  for (const row of [...rows].reverse()) {
    if (row.p > to || (branch && row.t === 2)) continue;
    const text = textOf(row);
    if (text === undefined) continue;
    back = { row, text };
    break;
  }
  const position = back ? back.row.p : 0;
  let kept = back ? rows.filter((r) => r.p <= position) : [];
  let summary: string;
  if (branch) {
    // What the memory had at the message, and nothing of what came after it.
    summary = back ? back.text : "";
  } else if (newest && newest.t !== 0) {
    // What a person wrote stays theirs, part stale: typed over a later line, it tells turns past this one.
    summary = memory.summary;
    if (!back || back.text !== summary) {
      // With no line to go back to, the summary goes at 0: over the line there, which stays as it
      // is when it says the same. Only removing the whole story reaches a newest line at 0: it
      // goes back as it was.
      const there = back ? kept : rows.filter((r) => r.p === 0);
      kept = placed(there, { p: position, t: newest.p ? 2 : newest.t }, summary, textOf, texts);
    }
  } else if (back) {
    summary = back.text;
  } else if (to + 1 <= MAX_TURNS_PER_RUN) {
    // The next pass reads all that is left of the story.
    summary = "";
  } else {
    // The oldest: every pass after it read only turns the cut removes. Gone, nothing is kept.
    summary = (rows.length && textOf(rows[0])) || "";
  }
  return { memory: { ...memory, facts, rows: kept, position, summary }, texts };
}

// ---- On the storage.

/** Texts of lines read in this page, by the key of their leaf: a leaf never changes. */
const textCache = new Map<string, string>();

async function textAt(id: string, row: Row): Promise<string | undefined> {
  const key = keys.summary(id, row.p, row.k);
  const known = textCache.get(key);
  if (known !== undefined) return known;
  const got = await kv.read<{ text?: unknown }>(key);
  if (!got || typeof got.value.text !== "string") return undefined;
  textCache.set(key, got.value.text);
  return got.value.text;
}

/** The texts of `rows`, by batches at the measured rate, until a batch holds one that `stop`
 *  accepts (all of them without `stop`). A line whose leaf is gone has no text. */
async function textsOf(id: string, rows: Row[], stop?: (text: string) => boolean): Promise<Map<Row, string>> {
  const out = new Map<Row, string>();
  for (let i = 0; i < rows.length; i += 40) {
    const batch = rows.slice(i, i + 40);
    const got = await kv.inBatches(batch.map((row) => () => textAt(id, row)));
    batch.forEach((row, j) => {
      if (got[j] !== undefined) out.set(row, got[j]);
    });
    if (stop && got.some((text) => text !== undefined && stop(text))) break;
  }
  return out;
}

/** The texts of `rows`, read one after the other until one is there: what `needed` asks for. */
async function firstTexts(id: string, rows: Row[]): Promise<Map<Row, string>> {
  const out = new Map<Row, string>();
  for (const row of rows) {
    const text = await textAt(id, row);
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

/** The last step of every write: the new lines get their names, the oldest lines go while the
 *  root is over MEMORY_MAX (a cut older than them then goes back to 0, which only reads again),
 *  and only then are the texts of the new lines that stay written, by `leaf`. */
async function finished(id: string, memory: StoredMemory, texts: Map<number, string>, leaf: kv.Leaf) {
  let rows = memory.rows.map((r) => (r.k ? r : { ...r, k: kv.unique() }));
  const fresh = new Set(rows.filter((r) => !memory.rows.some((m) => m.k === r.k)).map((r) => r.k));
  while (rows.length && kv.sizeOf({ ...memory, rows }) > MEMORY_MAX) rows = rows.slice(1);
  const out = { ...memory, rows };
  if (kv.sizeOf(out) > MEMORY_MAX) throw tooLarge();
  const written = rows.filter((r) => fresh.has(r.k));
  // A new line without its text would be a summary that says nothing, and a cut back to it would
  // empty the summary: a fault of the caller, not of the storage.
  const untold = written.find((r) => !texts.has(r.p));
  if (untold) throw new Error(`No text for the summary at ${untold.p}.`);
  await leaves(written.map((r) => async () => {
    const text = texts.get(r.p)!;
    await leaf(keys.summary(id, r.p, r.k), { text });
    textCache.set(keys.summary(id, r.p, r.k), text);
  }));
  return out;
}

/** After a success: the leaves of the lines the root named before and names no more. One that
 *  cannot be deleted now is the sweep's to take. */
async function dropRows(id: string, before: StoredMemory | null, after: StoredMemory | null): Promise<void> {
  if (!before || !after || before === after || !Array.isArray(before.rows)) return;
  const kept = new Set(after.rows.map((r) => r.k));
  const gone = (before.rows as unknown[]).filter((r): r is Row => isObject(r) && typeof r.k === "string" && !kept.has(r.k));
  await kv.inBatches(gone.map((r) => async () => {
    try {
      await kv.remove(keys.summary(id, r.p, r.k));
    } catch {
      // For the sweep.
    }
  }));
}

/** Every write but `seed` and `rewind`: a memory that is not there is not written, and says its
 *  conversation is not. `work` gives the memory to write, and the texts of its new lines. */
async function change(
  id: string,
  work: (now: StoredMemory) => Promise<{ memory: StoredMemory; texts?: Map<number, string> } | undefined>,
): Promise<StoredMemory> {
  const done = await kv.update<StoredMemory>(keys.memory(id), async (cur, leaf) => {
    if (!cur) throw notFound("conversation");
    const next = await work(normalized(cur));
    return next && finished(id, next.memory, next.texts ?? new Map(), leaf);
  });
  await dropRows(id, done.before, done.after);
  return normalized(done.after as StoredMemory);
}

/** The memory of a conversation being created, written with it and before it, so that it never lacks one: the only
 *  write of `f/` that does not need the conversation to be there. The text of each line of
 *  `memory.rows` is in `texts`, by position, and is written under a name of this memory's own. */
export async function seed(conversationId: string, memory: StoredMemory, texts: Map<number, string>): Promise<void> {
  await kv.update<StoredMemory>(keys.memory(conversationId), async (cur, leaf) => {
    if (cur) return undefined;
    const rows = memory.rows.map((r) => ({ ...r, k: "" }));
    return finished(conversationId, { ...memory, rows }, texts, leaf);
  }, { create: true });
}

/** Takes the memory back to a story that now ends at `to`, before the story is cut. `ifRead`: only
 *  if the memory had read the message after `to`, as a reply shown in other words asks. A memory
 *  that is not there has nothing to take back: refusing would stop a person cutting a story that
 *  only damage left without its memory, and that `settle` mends at its next opening. */
export async function rewind(conversationId: string, to: number, options: { ifRead?: boolean } = {}): Promise<void> {
  const done = await kv.update<StoredMemory>(keys.memory(conversationId), async (cur, leaf) => {
    if (!cur) return undefined;
    const now = normalized(cur);
    if (options.ifRead && now.position <= to) return undefined;
    const read = await firstTexts(conversationId, needed(now, to, false));
    const back = rewound(now, to, { branch: false, textOf: (row) => read.get(row) });
    return finished(conversationId, back.memory, back.texts, leaf);
  });
  await dropRows(conversationId, done.before, done.after);
}

/** The memory of a branch made at `to`: the source's taken back as a branch is, with the text of
 *  every line it keeps, read in the source, for `seed` to write under the branch's own names. A line
 *  whose text is gone is left out. */
export async function branched(sourceId: string, to: number): Promise<{ memory: StoredMemory; texts: Map<number, string> }> {
  const got = await kv.read<StoredMemory>(keys.memory(sourceId));
  const source = got ? normalized(got.value) : empty();
  const read = await firstTexts(sourceId, needed(source, to, true));
  const { memory } = rewound(source, to, { branch: true, textOf: (row) => read.get(row) });
  const all = await textsOf(sourceId, memory.rows.filter((row) => !read.has(row)));
  const texts = new Map<number, string>();
  const rows: Row[] = [];
  for (const row of memory.rows) {
    const text = read.get(row) ?? all.get(row);
    if (text === undefined) continue;
    texts.set(row.p, text);
    rows.push({ ...row, k: "" });
  }
  const facts = memory.facts.map((f) => ({ ...f, id: kv.id32() }));
  return { memory: { ...memory, facts, rows, running: null, error: null, left: 0 }, texts };
}

/** A memory that has read past the last message goes back to it. A conversation without its
 *  memory, or without the root of its turns, which its creation never leaves, gets an empty one. */
export async function settle(conversationId: string, lastPosition: number): Promise<void> {
  const [got, turn] = await Promise.all([
    kv.read<StoredMemory>(keys.memory(conversationId)), kv.listed(keys.turn(conversationId)),
  ]);
  if (!got || !turn) {
    if (!(await kv.exists(keys.story(conversationId)))) return;
    await Promise.all([
      got ? Promise.resolve() : seed(conversationId, empty(), new Map()),
      turn ? Promise.resolve() : seedTurn(conversationId),
    ]);
    if (!got) return;
  }
  if (got.value.position > Math.max(lastPosition, 0)) await rewind(conversationId, lastPosition);
}

/** A summary a person saved, by the rule of the server's `_type_summary`: kept as theirs where the
 *  memory had read to when they typed over `summary_was`, so that a cut back there gives it back
 *  and the turns a pass read since are read again. */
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
    const base = newestFirst.find((row) => read.get(row) === over) ?? null;
    const newest = now.rows[now.rows.length - 1];
    // A person's summary at 0 that no pass has read past: what replaces it is theirs as well.
    const theirs = newest !== undefined && newest.p === 0 && newest.t === 1;
    const position = base ? base.p : 0;
    // Over a summary of turns past its line, or over one no line holds now: it may tell them too.
    const ahead = base ? base.t === 2 : Boolean(over || now.summary) && !theirs;
    const texts = new Map<number, string>();
    const rows = placed(now.rows.filter((r) => r.p <= position), { p: position, t: ahead ? 2 : 1 }, summary,
      (row) => read.get(row), texts);
    return { memory: { ...now, summary, position, rows }, texts };
  });
}

// ---- The contract.

/** Which conversation each fact read or written in this page belongs to: the routes of
 *  `/api/memories` name a fact alone. The interface lists the facts before it acts on one. */
const owners = new Map<string, string>();

const shown = (f: StoredFact, conversationId: string): Memory & Pick<StoredFact, "previous_content" | "corrected_at"> =>
  ({ ...f, conversation_id: conversationId });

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

/** The facts of a memory as it was read, in the order of the server's list. */
export function factsOf(conversationId: string, memory: StoredMemory | null): Memory[] {
  const facts = memory ? normalized(memory).facts : [];
  for (const f of facts) owners.set(f.id, conversationId);
  return [...facts].sort(factOrder).map((f) => shown(f, conversationId));
}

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
    const [got, story] = await Promise.all([
      kv.read<StoredMemory>(keys.memory(conversationId)), kv.exists(keys.story(conversationId)),
    ]);
    if (!story) throw notFound("conversation");
    return factsOf(conversationId, got?.value ?? null);
  },

  /** A person's fact. The same words held by a fact of the model's make that fact theirs. */
  async create(conversationId, input) {
    const checked = checkedFact(input);
    // Python's strip(), as the server's: not the same white space as trim().
    const content = pyStrip(checked.content);
    const pinned = checked.is_pinned;
    const id = kv.id32();
    const after = await change(conversationId, async (now) => {
      if (!content) throw noText();
      const said = now.facts.find((f) => f.content === content && f.source === "user")
        ?? now.facts.find((f) => f.content === content);
      if (said?.source === "user") throw exists();
      if (said) {
        const facts = now.facts.map((f) => (f === said
          ? { ...f, source: "user" as const, is_pinned: f.is_pinned || pinned, previous_content: null, corrected_at: null }
          : f));
        return { memory: { ...now, facts } };
      }
      const made: StoredFact = {
        id, content, source_position: 0, is_pinned: pinned, source: "user", created_at: stamp(),
        previous_content: null, corrected_at: null,
      };
      return { memory: { ...now, facts: [...now.facts, made] } };
    });
    // Its words are its own in the conversation: a fact made, or made theirs, is found by them.
    const saved = after.facts.find((f) => f.content === content && f.source === "user");
    if (!saved) throw notFound("fact");
    owners.set(saved.id, conversationId);
    return shown(saved, conversationId);
  },

  /** What a person changes in a fact: words they write make it theirs. */
  async update(id, changes) {
    checkWritable(changes);
    if (typeof changes.content === "string") atMost(changes.content, FACT_MAX);
    const content = typeof changes.content === "string" ? pyStrip(changes.content) : null;
    if (content === "") throw noText();
    const conversationId = ownerOf(id);
    const after = await change(conversationId, async (now) => {
      if (!now.facts.some((f) => f.id === id)) throw notFound("fact");
      const facts = now.facts.map((f) => {
        if (f.id !== id) return f;
        let out = f;
        if (content !== null) out = { ...out, content, source: "user", previous_content: null, corrected_at: null };
        if (typeof changes.is_pinned === "boolean") out = { ...out, is_pinned: changes.is_pinned };
        return out;
      });
      return { memory: { ...now, facts } };
    });
    const saved = after.facts.find((f) => f.id === id);
    if (!saved) throw notFound("fact");
    return shown(saved, conversationId);
  },

  async remove(id) {
    const conversationId = ownerOf(id);
    await change(conversationId, async (now) => {
      if (!now.facts.some((f) => f.id === id)) throw notFound("fact");
      return { memory: { ...now, facts: now.facts.filter((f) => f.id !== id) } };
    });
    owners.delete(id);
  },

  // Provisional: a model writes these, and this edition has none yet.
  extract: unavailable,
  consolidate: unavailable,
};
