/** A conversation as this edition keeps it. `c/{id}` is its root: its fields and its story, the
 *  newest messages in `tail`, the older ones named by `pages`. A closed page,
 *  `m/{id}/{nnnn}-{12 hex}`, holds `{ messages }` and never changes: what would change it writes a
 *  new page instead, and the root names the new one in the same write. Every change of a
 *  conversation is that one conditional write of its root. */
import type { Backdrop, Message, PlayOverrides } from "@/types";
import { alsoAnswered, savedVersion, titleGiven, unansweredMeta, type CeilingCut, type RepeatMark } from "@/engine/service";
import { DataError } from "../errors";
import type { Asking } from "../types";
import type { Meta } from "./host";
import { checkWritable } from "./input";
import * as kv from "./kv";
import { placed as placedImage, type Prepared, type Stored } from "./media";
import { keys } from "./schema";

/** A message as it is kept: without the text it shows, which a reader works out again. `away`: the
 *  versions kept apart from it, by the name of the leaf that holds them (`keys.variant`); each is
 *  "" in `variants`, and the marks it had (`interrupted`, `ceiling`, `cut`, `repeated`) went with
 *  it. The version shown is always in the message. */
export type StoredMessage = Omit<Message, "content" | "conversation_id"> & { away?: Record<string, number[]> };
/** What a leaf of versions holds: the id of its message, and each version by its index, its text
 *  and its marks. A leaf is written once; one that holds several is a pack. */
export type VersionLeaf = { m: string; v: Record<string, { t: string; k?: Marks }> };
/** The marks of one version, as they leave its message with it. */
export type Marks = { interrupted?: true; ceiling?: unknown; cut?: unknown; repeated?: unknown };
/** A closed page: its name, its first and last positions, and the created_at of its last message. */
export type PageRef = { n: string; f: number; l: number; at: string };
export type Fields = {
  character_id: string; persona_id: string | null; title: string; author_note: string;
  model: string | null; client_id: string | null; forked_from: string | null;
  wallpaper: Stored | null; wallpaper_opacity: number; created_at: string; updated_at: string;
  /** Written by every change since backdrops; a root from before has neither (`backdropOf`). */
  backdrop?: Backdrop; backdrop_strength?: number | null;
  /** The way it plays and what it adjusted of it; a root from before ways has neither (`wayOf`). */
  play_style?: string; play_overrides?: PlayOverrides | null;
};
/** `edits`, `edit_n`, `edits_floor`: every change of a message already there, noted by the update
 *  that makes it (`noted`); a root from before has none. `rewritten_at`: when a reply was last
 *  written again or carried on whole, which its message, dated when it was first written, does not
 *  say; absent while none was, and from a root from before. */
export type Story = { id: string } & Fields &
  { pages: PageRef[]; tail: StoredMessage[]; last_position: number; recent: { k: string; p: number }[] } &
  { edits?: { n: number; p: number }[]; edit_n?: number; edits_floor?: number } & { rewritten_at?: string };
/** The line of the list, written in the metadata of c/{id} with every write of the root. One
 *  written before `rewritten_at` was lacks it. */
export type Line = Pick<Fields, "character_id" | "persona_id" | "title" | "model" | "client_id" | "forked_from"
  | "created_at" | "updated_at"> & { wallpaper: string | null; message_count: number; last_message_at: string | null }
  & { rewritten_at?: string | null } & Shown & Played;

/** The way a conversation plays, as the interface reads it. */
export type Played = { play_style: string; play_overrides: PlayOverrides | null };

/** What a conversation shows behind its text, as the interface reads it. */
export type Shown = { backdrop: Backdrop; backdrop_strength: number | null };

const BACKDROPS: readonly unknown[] = ["auto", "none", "image"];
const strengthOf = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(Math.max(value, 0), 1) : null;

/** A root from before backdrops shows its own picture at the opacity it had, held within 0 and 1,
 *  as the server's update (020_display.sql) left the conversations it kept. */
export function backdropOf(fields: Pick<Fields, "wallpaper" | "wallpaper_opacity" | "backdrop" | "backdrop_strength">): Shown {
  if (BACKDROPS.includes(fields.backdrop)) {
    return { backdrop: fields.backdrop as Backdrop, backdrop_strength: strengthOf(fields.backdrop_strength) };
  }
  if (!fields.wallpaper) return { backdrop: "auto", backdrop_strength: null };
  const opacity = typeof fields.wallpaper_opacity === "number" ? fields.wallpaper_opacity : 0.25;
  return { backdrop: "image", backdrop_strength: strengthOf(opacity) };
}

/** A root from before ways plays balanced, as the server's update left the conversations it kept;
 *  adjustments that are not an object with something in it adjust nothing. */
export function wayOf(fields: Pick<Fields, "play_style" | "play_overrides">): Played {
  const overrides = fields.play_overrides;
  return {
    play_style: typeof fields.play_style === "string" ? fields.play_style : "balanced",
    play_overrides: isObject(overrides) && Object.keys(overrides).length ? (overrides as PlayOverrides) : null,
  };
}

/** In bytes, as `kv.sizeOf` counts them. A page is closed at PAGE_MAX; the tail is spilled into
 *  pages once it passes TAIL_SOFT, until it holds TAIL_AFTER or only its newest message. */
export const PAGE_MAX = 200_000, TAIL_SOFT = 150_000, TAIL_AFTER = 60_000, MESSAGE_MAX = 200_000,
  FIELDS_MAX = 20_000, RECENT = 64;

/** What `update` adds to a root (its list of writes), kept out of what the story may fill. */
const OPS_ROOM = 1_000;

const tooLarge = (resource: string) =>
  new DataError("Too large to be kept.", { kind: "value_too_large", resource });
const notWellFormed = (id: string) =>
  new DataError(`c/${id} does not have the shape this edition reads.`, { kind: "schema" });
const notFound = (resource: "conversation" | "message") =>
  new DataError(resource === "message" ? "Message not found." : "Conversation not found.", {
    kind: "not_found", resource, status: 404,
  });

// ---- Pure: the only ones that go from one shape to the other, and that measure.

export function stored(message: Omit<Message, "position"> | Message): StoredMessage {
  const { content, conversation_id, ...rest } = message;
  void content;
  void conversation_id;
  return rest as StoredMessage;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A message as the server's `message_to_out` gives it: every key a row always carries, never
 *  null in its place. A list of variants that cannot be read is [""]; an index out of the list is
 *  told as the last. A greeting mark is `true` or not there. */
export function shown(message: StoredMessage, conversationId: string): Message {
  const raw = message as Partial<StoredMessage>;
  const variants = Array.isArray(raw.variants) && raw.variants.length ? [...raw.variants] : [""];
  let index = Number.isInteger(raw.active_index) ? (raw.active_index as number) : 0;
  if (index < 0 || index >= variants.length) index = variants.length - 1;
  const meta = isObject(raw.meta) ? { ...raw.meta } : {};
  if (meta.greeting !== true) delete meta.greeting;
  const content = variants[index];
  // Where the versions kept apart are is the storage's business, never the interface's.
  const { away, ...rest } = message;
  void away;
  return {
    ...rest,
    conversation_id: conversationId,
    variants,
    active_index: index,
    position: Number.isInteger(raw.position) ? (raw.position as number) : 0,
    meta,
    content: typeof content === "string" ? content : "",
  };
}

export function line(story: Story): Line {
  const last = story.tail.length ? story.tail[story.tail.length - 1].created_at
    : story.pages.length ? story.pages[story.pages.length - 1].at : null;
  return {
    character_id: story.character_id, persona_id: story.persona_id, title: story.title, model: story.model,
    client_id: story.client_id, forked_from: story.forked_from, created_at: story.created_at,
    updated_at: story.updated_at, wallpaper: story.wallpaper ? story.wallpaper.media : null,
    message_count: story.last_position + 1, last_message_at: last ?? null, rewritten_at: story.rewritten_at ?? null,
    ...backdropOf(story), ...wayOf(story),
  };
}

/** What a page of these messages weighs: `{"messages":[a,b]}`, counted from each message's own size. */
const pageSize = (sizes: number[]) =>
  '{"messages":[]}'.length + sizes.reduce((sum, size) => sum + size, 0) + Math.max(0, sizes.length - 1);

/** The messages in pages filled in order up to PAGE_MAX; a message alone in its page goes there
 *  whatever its size. */
function fill(messages: StoredMessage[]): StoredMessage[][] {
  const pages: StoredMessage[][] = [];
  let sizes: number[] = [];
  for (const message of messages) {
    const size = kv.sizeOf(message);
    if (pages.length && pageSize([...sizes, size]) <= PAGE_MAX) {
      pages[pages.length - 1].push(message);
      sizes.push(size);
    } else {
      pages.push([message]);
      sizes = [size];
    }
  }
  return pages;
}

/** Puts the oldest messages in pages filled in order up to PAGE_MAX (a message alone in its page
 *  goes there whatever its size), until `tail` holds within TAIL_AFTER or keeps only its newest
 *  message. */
export function spill(tail: StoredMessage[]): { pages: StoredMessage[][]; tail: StoredMessage[] } {
  let left = kv.sizeOf(tail);
  let out = 0;
  while (tail.length - out > 1 && left > TAIL_AFTER) {
    // One message less in the list: its bytes, and a comma.
    left -= kv.sizeOf(tail[out]) + 1;
    out++;
  }
  return { pages: fill(tail.slice(0, out)), tail: tail.slice(out) };
}

/** The positions whose last change the root keeps: the memory reads them (`memoryDue`) to know
 *  what of its story changed since it last looked. A list of a few hundred bytes at most. */
export const EDITS_KEPT = 64;

/** The root with a change of the message at `p` noted: `edit_n` counts it, and `edits` keeps one
 *  entry per position, the newest change there, the oldest leaving first past EDITS_KEPT, its `n`
 *  kept in `edits_floor`. An append is never noted: it changes nothing the memory read. Nor is a
 *  change of the greeting alone (`before`, the message at 0): no pass reads it, and noting it would
 *  take every memory back to nothing for a typo. A cut from 0 is noted: it takes away turns read. */
function noted(root: Story, p: number, before?: StoredMessage): Story {
  if (p === 0 && before && isObject(before.meta) && before.meta.greeting) return root;
  const n = (Number.isInteger(root.edit_n) ? root.edit_n! : 0) + 1;
  const kept = Array.isArray(root.edits) ? root.edits.filter((e) => isObject(e) && e.p !== p) : [];
  let edits = [...kept, { n, p }];
  let floor = Number.isInteger(root.edits_floor) ? root.edits_floor! : 0;
  if (edits.length > EDITS_KEPT) {
    floor = Math.max(floor, edits[0].n);
    edits = edits.slice(1);
  }
  return { ...root, edit_n: n, edits, edits_floor: floor };
}

/** Whether one more text would still fit in this message (asked before a turn starts). */
export function fits(message: StoredMessage, extra: string): boolean {
  return kv.sizeOf(message) + kv.sizeOf(extra) <= MESSAGE_MAX;
}

// ---- Versions kept apart.

/** Past this many leaves of one version named by a message, they are put together in packs: a
 *  message that names fewer leaves stays far from MESSAGE_MAX, a branch or an export reads fewer
 *  keys, and each version is written again once at most, when it joins a pack. */
export const PACK_AFTER = 16;
/** What a pack may weigh: what one value holds. */
const PACK_MAX = kv.MAX_VALUE;

/** `{position:8}-{12 hex}`: the position names the owner, the rest makes the name new. */
const versionName = (position: number) => `${String(position).padStart(8, "0")}-${kv.unique()}`;

/** The version a message shows, as `shown` reads it. */
function shownIndex(message: StoredMessage): number {
  const count = Array.isArray(message.variants) && message.variants.length ? message.variants.length : 1;
  const index = Number.isInteger(message.active_index) ? message.active_index : 0;
  return index < 0 || index >= count ? count - 1 : index;
}

/** The leaf name each version kept apart is in, by its index. */
function awayOf(message: StoredMessage): Map<number, string> {
  const out = new Map<number, string>();
  for (const [name, indices] of Object.entries(isObject(message.away) ? message.away : {})) {
    if (Array.isArray(indices)) for (const i of indices) if (Number.isInteger(i)) out.set(i, name);
  }
  return out;
}

/** The leaves a message names. */
const leavesOf = (message: StoredMessage) => new Set(awayOf(message).values());

const recordOf = (value: unknown): Record<string, unknown> => (isObject(value) ? value : {});

/** The marks a meta keeps by version, in the order the server writes them after `interrupted`. */
const BY_VERSION = ["ceiling", "cut", "repeated"] as const;

/** The marks of version `i` in a message's meta, if it has any. */
function marksOf(meta: Record<string, unknown>, i: number): Marks | undefined {
  const marks: Marks = {};
  if (Array.isArray(meta.interrupted) && meta.interrupted.includes(i)) marks.interrupted = true;
  const at = String(i);
  for (const name of BY_VERSION) if (Object.hasOwn(recordOf(meta[name]), at)) marks[name] = recordOf(meta[name])[at];
  return Object.keys(marks).length ? marks : undefined;
}

/** The meta without the marks of version `i`: they go with it. */
function withoutMarks(meta: Record<string, unknown>, i: number): Record<string, unknown> {
  const out = { ...meta };
  if (Array.isArray(out.interrupted)) {
    const left = out.interrupted.filter((n) => n !== i);
    if (left.length) out.interrupted = left;
    else delete out.interrupted;
  }
  for (const name of BY_VERSION) {
    if (!isObject(out[name])) continue;
    const left = { ...(out[name] as Record<string, unknown>) };
    delete left[String(i)];
    if (Object.keys(left).length) out[name] = left;
    else delete out[name];
  }
  return out;
}

/** The meta with the marks version `i` brings back, in the order the server writes them. */
function withMarks(meta: Record<string, unknown>, i: number, marks: Marks | undefined): Record<string, unknown> {
  if (!marks) return meta;
  const out = { ...meta };
  if (marks.interrupted) {
    const list = Array.isArray(out.interrupted) ? out.interrupted.filter((n) => n !== i) : [];
    out.interrupted = [...list, i].sort((a, b) => a - b);
  }
  for (const name of BY_VERSION) {
    if (Object.hasOwn(marks, name)) out[name] = { ...recordOf(out[name]), [String(i)]: marks[name] };
  }
  return out;
}

/** Leaves of versions this page has read or written, by key: they never change. */
const leafCache = new Map<string, VersionLeaf>();

/** A leaf of versions, from this page's memory or from the storage; null when it is not there or
 *  cannot be read as one. `into`: where it is kept once read. */
async function versionLeaf(key: string, asking?: Asking, into = leafCache): Promise<VersionLeaf | null> {
  const known = leafCache.get(key) ?? into.get(key);
  if (known) return known;
  let got: { value: VersionLeaf } | null;
  try {
    got = await kv.read<VersionLeaf>(key, asking);
  } catch (error) {
    if ((error as { kind?: unknown }).kind === "schema") return null;
    throw error;
  }
  if (!got) return null;
  into.set(key, got.value);
  return got.value;
}

/** The message with version `i` back in it, with its marks, when it was kept apart. Its leaf
 *  missing: `kv.Missing`, for a fresh read of the root. */
async function bringIn(id: string, message: StoredMessage, i: number): Promise<StoredMessage> {
  const name = awayOf(message).get(i);
  if (name === undefined) return message;
  const leafValue = await versionLeaf(keys.variant(id, name));
  const kept = leafValue?.m === message.id ? leafValue.v[String(i)] : undefined;
  if (!kept) throw new kv.Missing();
  const variants = [...message.variants];
  variants[i] = kept.t;
  return {
    ...message, variants, meta: withMarks(recordOf(message.meta), i, kept.k), away: awayWithout(message, [i]),
  };
}

/** `away` without these indices; none left, no `away` at all. */
function awayWithout(message: StoredMessage, indices: number[]): Record<string, number[]> | undefined {
  const out: Record<string, number[]> = {};
  for (const [name, list] of Object.entries(isObject(message.away) ? message.away : {})) {
    const left = (Array.isArray(list) ? list : []).filter((i) => !indices.includes(i));
    if (left.length) out[name] = left;
  }
  return Object.keys(out).length ? out : undefined;
}

const withAway = (message: StoredMessage, away: Record<string, number[]> | undefined): StoredMessage => {
  const { away: before, ...rest } = message;
  void before;
  return away && Object.keys(away).length ? { ...rest, away } : rest;
};

/** The message as it is stored, inside a change: the version shown brought in when it was apart,
 *  then the others sent apart, the largest first (the lowest index at a tie), while the message
 *  would pass MESSAGE_MAX, each to a leaf of its own written by `leaf`; past PACK_AFTER such leaves,
 *  they go together into packs. A version apart stays apart until it is shown. */
async function settle(id: string, message: StoredMessage, leaf: kv.Leaf): Promise<StoredMessage> {
  const at = shownIndex(message);
  const m = await bringIn(id, message, at);
  const variants = [...m.variants];
  let meta = recordOf(m.meta);
  const away: Record<string, number[]> = {};
  for (const [i, name] of awayOf(m)) (away[name] ??= []).push(i);
  const out = new Set(awayOf(m).keys());
  const fresh = new Map<string, VersionLeaf>();
  const measure = () => kv.sizeOf({ ...m, variants, meta, away });
  let size = measure();
  while (size > MESSAGE_MAX) {
    let pick = -1;
    for (let i = 0; i < variants.length; i++) {
      if (i === at || out.has(i) || typeof variants[i] !== "string") continue;
      if (pick < 0 || variants[i].length > variants[pick].length) pick = i;
    }
    if (pick < 0) break;
    const name = versionName(m.position);
    const marks = marksOf(meta, pick);
    fresh.set(name, { m: m.id, v: { [pick]: { t: variants[pick], ...(marks ? { k: marks } : {}) } } });
    // Measured again only once the estimate says it may fit: a branch moves hundreds at once.
    size += kv.sizeOf(name) + kv.sizeOf([pick]) + 2 - (kv.sizeOf(variants[pick]) - 2);
    away[name] = [pick];
    variants[pick] = "";
    meta = withoutMarks(meta, pick);
    out.add(pick);
    if (size <= MESSAGE_MAX) size = measure();
  }
  const singles = Object.entries(away).filter(([, list]) => list.length === 1);
  if (singles.length > PACK_AFTER) {
    // The oldest first: packs are made of what came in order.
    singles.sort((a, b) => a[1][0] - b[1][0]);
    let current: { value: VersionLeaf; from: string[]; size: number } | null = null;
    const close = () => {
      if (current && current.from.length > 1) {
        const name = versionName(m.position);
        fresh.set(name, current.value);
        away[name] = Object.keys(current.value.v).map(Number).sort((a, b) => a - b);
        for (const single of current.from) {
          delete away[single];
          fresh.delete(single);
        }
      }
      current = null;
    };
    for (const [name, [i]] of singles) {
      const value = fresh.get(name) ?? (await versionLeaf(keys.variant(id, name)));
      const kept = value?.m === m.id ? value.v[String(i)] : undefined;
      // One that cannot be read stays as it is named: nothing would be gained by leaving it out.
      if (!kept) continue;
      const weight = kv.sizeOf(String(i)) + 1 + kv.sizeOf(kept) + 1;
      if (current && current.size + weight > PACK_MAX) close();
      current ??= { value: { m: m.id, v: {} }, from: [], size: kv.sizeOf({ m: m.id, v: {} }) };
      current.value.v[String(i)] = kept;
      current.from.push(name);
      current.size += weight;
    }
    close();
  }
  await leaves([...fresh].map(([name, value]) => async () => {
    await leaf(keys.variant(id, name), value);
    leafCache.set(keys.variant(id, name), value);
  }));
  return withAway({ ...m, variants, meta }, Object.keys(away).length ? away : undefined);
}

/** Every version of a message, those kept apart read from their leaves, with their marks: the
 *  message as it would be with all of them in it. A leaf missing leaves its versions empty, and
 *  says so. */
export async function versionsOf(
  id: string, message: StoredMessage, asking?: Asking, into = leafCache,
): Promise<{ message: StoredMessage; incomplete: boolean }> {
  let out = withAway(message, isObject(message.away) ? message.away : undefined);
  let incomplete = false;
  const names = [...leavesOf(message)];
  // All of them are in it, and nothing else of it is read: one written by hand may hold no version.
  if (!names.length) return { message: withAway(message, undefined), incomplete };
  const read = await kv.inBatches(names.map((name) => () => versionLeaf(keys.variant(id, name), asking, into)));
  const variants = Array.isArray(out.variants) ? [...out.variants] : [];
  let meta = recordOf(out.meta);
  for (const [i, name] of awayOf(message)) {
    const value = read[names.indexOf(name)];
    const kept = value?.m === message.id ? value.v[String(i)] : undefined;
    if (!kept) {
      incomplete = true;
      continue;
    }
    variants[i] = kept.t;
    meta = withMarks(meta, i, kept.k);
  }
  out = withAway({ ...out, variants, meta }, undefined);
  return { message: out, incomplete };
}

/** The keys of the leaves of versions the messages before named and those after no longer do. */
function versionsLeft(id: string, before: readonly StoredMessage[], after: readonly StoredMessage[]): string[] {
  const kept = new Set(after.flatMap((m) => [...leavesOf(m)]));
  return [...new Set(before.flatMap((m) => [...leavesOf(m)]))].filter((name) => !kept.has(name)).map((name) => keys.variant(id, name));
}

/** Of these keys of leaves of versions, those the messages of `root` name: each message looked for
 *  by the position its leaf's name starts with, in the tail or in its page. Null when the root, or
 *  a page that would hold one of them, cannot be read: it may name them. */
export async function versionsNamed(id: string, root: Story, leafKeys: string[]): Promise<Set<string> | null> {
  try {
    sound(root);
  } catch {
    return null;
  }
  const start = tailStart(root);
  const named = new Set<string>();
  for (const key of leafKeys) {
    const name = key.slice(keys.variant(id, "").length);
    const position = Number.parseInt(name.slice(0, 8), 10);
    if (!Number.isInteger(position) || position < 0 || position > root.last_position) continue;
    let message: StoredMessage | undefined;
    if (position >= start) message = root.tail[position - start];
    else {
      const at = root.pages.find((p) => p.f <= position && position <= p.l);
      if (!at) continue;
      const messages = await page(keys.page(id, at.n));
      if (!messages) return null;
      message = placed(messages, at.f).find((m) => m.position === position);
    }
    if (message && leavesOf(message).has(name)) named.add(key);
  }
  return named;
}

/** After a success: the leaves of versions nothing names any more. One that cannot be deleted now
 *  is the sweep's to take. */
async function dropVersions(keysLeft: string[]): Promise<void> {
  await kv.inBatches(keysLeft.map((key) => async () => {
    try {
      await kv.remove(key);
    } catch {
      // For the sweep.
    }
  }));
}

/** The FNV-1a hash, on 32 bits, of an etag. */
export function revisionOf(etag: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < etag.length; i++) hash = Math.imul(hash ^ etag.charCodeAt(i), 0x01000193);
  return hash >>> 0;
}

// ---- On the storage.

/** Closed pages this page has read, by key: they never change, so a second read costs nothing. */
const pageCache = new Map<string, readonly StoredMessage[]>();
/** Where each message read or added here is: by conversation, its messages and their positions. */
const located = new Map<string, Map<string, number>>();

const ref = (name: string, messages: StoredMessage[]): PageRef => ({
  n: name, f: messages[0].position, l: messages[messages.length - 1].position,
  at: messages[messages.length - 1].created_at,
});

const pageName = (n: number) => `${String(n).padStart(4, "0")}-${kv.unique()}`;

/** What `wellFormed` does not look into: the messages of the tail, the page refs and the keys of
 *  `recent`, and a tail that holds more messages than there are positions. A root written by hand
 *  or broken is told as such, never read into a blank page or into positions that are not numbers. */
function sound(root: Story): Story {
  const ok = root.tail.every(isObject) && root.recent.every(isObject) &&
    root.pages.every((p) => isObject(p) && typeof p.n === "string" && Number.isInteger(p.f) && Number.isInteger(p.l)) &&
    root.tail.length <= root.last_position + 1;
  if (!ok) throw notWellFormed(root.id);
  return root;
}

/** Several leaves at once, each one settled before the change goes on: a change that threw while
 *  another leaf was still going out would leave it unawaited, and `update` would tell a fault of
 *  the code instead of the refusal (a full storage, a lost answer). */
async function leaves(writes: (() => Promise<void>)[]): Promise<void> {
  for (let i = 0; i < writes.length; i += 40) {
    const settled = await Promise.allSettled(writes.slice(i, i + 40).map((write) => write()));
    const refused = settled.find((r) => r.status === "rejected");
    if (refused) throw refused.reason;
  }
}

/** The positions run from 0 to last_position with no gap, so a message's place says its position,
 *  whatever a message written by hand says of it. */
const tailStart = (story: Story) => story.last_position - story.tail.length + 1;

const placed = (messages: readonly StoredMessage[], first: number): StoredMessage[] =>
  messages.map((message, i) => (message.position === first + i ? message : { ...message, position: first + i }));

/** A closed page, from this page's memory or from the storage; null when it is not there. `into`:
 *  where it is kept once read. */
async function page(key: string, asking?: Asking, into = pageCache): Promise<readonly StoredMessage[] | null> {
  const known = pageCache.get(key) ?? into.get(key);
  if (known) return known;
  const got = await kv.read<{ messages: StoredMessage[] }>(key, asking);
  // A page whose messages cannot be read is told as one that is not there: the story says so.
  if (!got || !Array.isArray(got.value.messages) || !got.value.messages.every(isObject)) return null;
  into.set(key, got.value.messages);
  return got.value.messages;
}

/** The last step of every change here: a tail grown past TAIL_SOFT goes into new pages, written
 *  by `leaf`; then the fields, and the root as a whole, must stay within what one value holds. */
async function tidy(id: string, story: Story, leaf: kv.Leaf): Promise<Story> {
  let out = story;
  if (kv.sizeOf(story.tail) > TAIL_SOFT) {
    const spilled = spill(story.tail);
    const refs: PageRef[] = [];
    await leaves(spilled.pages.map((messages, i) => {
      const name = pageName(story.pages.length + i);
      refs.push(ref(name, messages));
      return () => leaf(keys.page(id, name), { messages });
    }));
    out = { ...story, pages: [...story.pages, ...refs], tail: spilled.tail };
  }
  const { pages, tail, recent, ...fields } = out;
  void pages;
  void tail;
  void recent;
  if (kv.sizeOf(fields) > FIELDS_MAX) throw tooLarge("conversation");
  if (kv.sizeOf(out) > kv.MAX_VALUE - OPS_ROOM) throw tooLarge("story");
  return out;
}

/** After a success: the pages the root named before and names no more. One that cannot be deleted
 *  now is the sweep's to take. */
async function dropPages(id: string, before: Story | null, after: Story | null): Promise<void> {
  if (!before || !after || before === after) return;
  const kept = new Set(after.pages.map((p) => p.n));
  const gone = before.pages.filter((p) => !kept.has(p.n));
  await kv.inBatches(gone.map((p) => async () => {
    try {
      await kv.remove(keys.page(id, p.n));
    } catch {
      // For the sweep.
    }
  }));
}

const story = (id: string) => keys.story(id);
const withLine = { meta: (value: Story) => line(value) as Meta };

/** Creates it with `create`; changes nothing if it is already there. `messages`: none, the greeting,
 *  or the whole story of a branch, put in pages by `tidy`, the pages written by `leaf`. `backdrop`:
 *  an image to keep as its backdrop, placed by `leaf` in this same update (a branch's copy of its
 *  source's), in place of `fields.wallpaper`. `guard`, called in the change right before the write,
 *  may throw to stop everything; it only throws, writing and deleting nothing: the caller
 *  undoes what it must once `create` rejected. */
export async function create(
  id: string, fields: Fields, messages: StoredMessage[], guard?: () => void, backdrop?: Prepared | null,
): Promise<Story> {
  const done = await kv.update<Story>(story(id), async (now, leaf) => {
    if (now) return undefined;
    // Each message with as many versions as it brings: those it cannot hold go apart.
    const tail: StoredMessage[] = [];
    for (const message of placed(messages, 0)) tail.push(await settle(id, message, leaf));
    if (tail.some((m) => kv.sizeOf(m) > MESSAGE_MAX)) throw tooLarge("message");
    const wallpaper = backdrop ? await placedImage(backdrop, leaf) : fields.wallpaper;
    const made = await tidy(id, {
      id, ...fields, wallpaper, pages: [], tail, last_position: tail.length - 1, recent: [],
    }, leaf);
    guard?.();
    return made;
  }, { create: true, ...withLine });
  return (done.after ?? done.before) as Story;
}

/** By a listing: no value is read, unless a root was written without its line, or with a line from
 *  before backdrops, which does not carry the opacity its backdrop is read from. `etag`: the root's.
 *  `gone`: nobody waits for them any longer. */
export async function lines(gone?: () => boolean): Promise<({ id: string; etag: string } & Line)[]> {
  const items = await kv.listKeys("c/", gone);
  const got = await kv.inBatches(items.map((item) => async () => {
    const id = item.key.slice(2);
    if ("backdrop" in item.metadata) return { id, etag: item.etag, ...(item.metadata as Line) };
    const read = await kv.readAt<Story>(item, { gone });
    return read ? { id, etag: read.etag, ...line(sound(read.value)) } : null;
  }));
  return got.filter((entry) => entry !== null);
}

/** A part of a story as a search reads it: what each of its messages shows, the newest first, and
 *  the pages before it. */
export type Part = { said: { position: number; text: string }[]; before: PageRef[]; etag: string };

/** A part as `read` gives it, or null when it is not there or cannot be read: a search goes on
 *  without it. Nothing read here is kept by this page: a search reads every story, and keeps what it
 *  needs of them itself (search.ts). */
async function part(read: () => Promise<{ messages: readonly StoredMessage[]; first: number; before: PageRef[]; etag: string } | null>): Promise<Part | null> {
  try {
    const got = await read();
    if (!got) return null;
    const said = placed(got.messages, got.first).map((m) => ({ position: m.position, text: shown(m, "").content }));
    return { said: said.reverse(), before: got.before, etag: got.etag };
  } catch (error) {
    if ((error as { kind?: unknown }).kind === "schema") return null;
    throw error;
  }
}

/** The newest part of a story, its tail, whose root a listing named with this etag. */
export const tailPart = (id: string, etag: string, gone: () => boolean): Promise<Part | null> => part(async () => {
  const got = await kv.readAt<Story>({ key: story(id), etag }, { gone, passing: true });
  if (!got) return null;
  const root = sound(got.value);
  return { messages: root.tail, first: tailStart(root), before: root.pages, etag: got.etag };
});

/** A closed page of a story, which never changes. */
export const pagePart = (id: string, at: PageRef, gone: () => boolean): Promise<Part | null> => part(async () => {
  const key = keys.page(id, at.n);
  const messages: unknown = pageCache.get(key) ?? (await kv.readAt<{ messages: unknown }>({ key, etag: "" }, { gone }))?.value.messages;
  if (!Array.isArray(messages) || !messages.every(isObject)) return null;
  return { messages: messages as unknown[] as StoredMessage[], first: at.f, before: [], etag: "" };
});

/** The root alone. */
export async function head(id: string, asking?: Asking): Promise<{ story: Story; revision: number } | null> {
  const got = await kv.read<Story>(story(id), asking);
  return got ? { story: sound(got.value), revision: revisionOf(got.etag) } : null;
}

/** The root, then its pages. A page that is not there has the root read again, once: if it is
 *  still missing, the other messages are given with `incomplete: true`, and its name stays.
 *  `listed`: the root by `kv.readListed`, a listing when it has not changed; the read again for a
 *  missing page is always a read. */
export async function read(id: string, asking?: Asking, options: { listed?: boolean } = {}): Promise<{
  story: Story; messages: Message[]; revision: number; incomplete: boolean;
} | null> {
  const got = await readStored(id, asking, options);
  return got ? { ...got, messages: got.messages.map((m) => shown(m, id)) } : null;
}

/** The story with every version of every message, those kept apart read from their leaves with
 *  their marks: what a branch copies. `upTo`: only the messages up to that position are read whole,
 *  the others are given as they are kept. A leaf of versions that is not there has the root read
 *  again, once: another window may have put it in a pack and deleted it meanwhile. Still missing,
 *  its versions are left empty, and `versionsLost` says so (the story is `incomplete` too).
 *  `passing`: for a reader of every story, as `kv.readAt` has it: nothing of this one stays in this
 *  page's memory but what was there, and the interface cannot act on its messages from this read. */
export async function readWhole(id: string, asking?: Asking, options: { upTo?: number; passing?: boolean } = {}): Promise<{
  story: Story; messages: StoredMessage[]; incomplete: boolean; versionsLost: boolean;
} | null> {
  // Kept for the time of the read alone: the second pass asks again for what is missing only.
  const passing: Passing | undefined = options.passing ? { pages: new Map(), leaves: new Map() } : undefined;
  for (let pass = 0; ; pass++) {
    const got = await readStored(id, asking, { passing });
    if (!got) return null;
    const whole = await kv.inBatches(got.messages.map((m) => () =>
      options.upTo === undefined || m.position <= options.upTo
        ? versionsOf(id, m, asking, passing?.leaves)
        : Promise.resolve({ message: m, incomplete: false })));
    const versionsLost = whole.some((w) => w.incomplete);
    if (!versionsLost || pass === 1) {
      return { story: got.story, messages: whole.map((w) => w.message), incomplete: got.incomplete || versionsLost, versionsLost };
    }
  }
}

/** Where a read in passing keeps the pages and the leaves it reads, in place of this page's memory. */
type Passing = { pages: typeof pageCache; leaves: typeof leafCache };

/** What `read` reads, as it is kept: no leaf of versions is read. */
async function readStored(id: string, asking?: Asking, options: { listed?: boolean; passing?: Passing } = {}): Promise<{
  story: Story; messages: StoredMessage[]; revision: number; incomplete: boolean;
} | null> {
  const { passing } = options;
  const read = () => kv.read<Story>(story(id), asking, { passing: passing !== undefined });
  let got = await (options.listed ? kv.readListed<Story>(story(id), asking) : read());
  for (let pass = 0; got; pass++) {
    const root = sound(got.value);
    const pages = await kv.inBatches(root.pages.map((p) => () => page(keys.page(id, p.n), asking, passing?.pages)));
    const incomplete = pages.some((p) => p === null);
    if (!incomplete || pass === 1) {
      const all: StoredMessage[] = [];
      root.pages.forEach((p, i) => {
        const messages = pages[i];
        if (messages) all.push(...placed(messages, p.f));
      });
      all.push(...placed(root.tail, tailStart(root)));
      // Replaced whole: a line another window has cut away goes with this read.
      if (!passing) located.set(id, new Map(all.map((m) => [m.id, m.position])));
      return { story: root, messages: all, revision: revisionOf(got.etag), incomplete };
    }
    got = await read();
  }
  return null;
}

/** The FNV-1a hash of the etag of c/{id}, from its listing; null when it is not there. */
export async function revision(id: string, asking?: Asking): Promise<number | null> {
  const item = await kv.listed(story(id), asking);
  return item ? revisionOf(item.etag) : null;
}

const fieldsOf = (root: Story): Fields => {
  const { id, pages, tail, last_position, recent, ...fields } = root;
  void id;
  void pages;
  void tail;
  void last_position;
  void recent;
  return fields;
};

/** `change` gets the fields and the `leaf` of the update, for an image it keeps (a backdrop): it is
 *  only called on a conversation that is there, so nothing is written for one that is gone. */
export async function patch(
  id: string, change: (fields: Fields, leaf: kv.Leaf) => Fields | Promise<Fields>,
): Promise<Story> {
  const done = await kv.update<Story>(story(id), async (now, leaf) => {
    if (!now) throw notFound("conversation");
    sound(now);
    return tidy(id, { ...now, ...(await change(fieldsOf(now), leaf)) }, leaf);
  }, withLine);
  await dropPages(id, done.before, done.after);
  return done.after as Story;
}

const keyed = (once: string) => (m: StoredMessage) =>
  m.id === once || (isObject(m.meta) && m.meta.client_id === once);

const changedElsewhere = () => new DataError("Changed elsewhere at the same time.", { kind: "conflict" });

/** What names the newest message of a root, read from the root alone: the id of the last line of
 *  the tail or, a cut having left the tail empty, the name of the last page (a closed page never
 *  changes, and a page cut short is written under a new name); null for an empty story. */
export function newest(root: Story): string | null {
  const last = root.tail.at(-1);
  if (last) return last.id;
  const page = root.pages.at(-1);
  return page ? `page ${page.n}` : null;
}

/** `once`: the key of the adding (the message's id, or its client_id). Already there: nothing is
 *  added, and the message of then is given back. `at`: the position it must take, the one the
 *  story was read at, or `conflict`: a message added meanwhile would get a reply to a story the
 *  model never read. `after`: what `newest` gave on the root the story was read at, which must
 *  still be so: a line cut and another added meanwhile leave the position as it was read. `title`:
 *  given to a conversation that has none yet, in the same write, which then dates it `now`. */
export async function append(
  id: string, message: Omit<StoredMessage, "position">, once: string,
  options: { at?: number; after?: string | null; title?: string | null; now?: string } = {},
): Promise<Message> {
  checkWritable(message);
  checkWritable(once);
  if (kv.sizeOf(message) > MESSAGE_MAX) throw tooLarge("message");
  const got: { made: StoredMessage | null } = { made: null };
  const done = await kv.update<Story>(story(id), async (now, leaf) => {
    got.made = null;
    if (!now) throw notFound("conversation");
    sound(now);
    if (now.recent.some((r) => r.k === once) || now.tail.some(keyed(once))) return undefined;
    const position = now.last_position + 1;
    if (options.at !== undefined && position !== options.at) throw changedElsewhere();
    if (options.after !== undefined && newest(now) !== options.after) throw changedElsewhere();
    const made = { ...message, position } as StoredMessage;
    if (kv.sizeOf(made) > MESSAGE_MAX) throw tooLarge("message");
    got.made = made;
    const titled = options.title ? titleGiven(now.title, options.title) : null;
    return tidy(id, {
      ...now, tail: [...now.tail, made], last_position: position,
      recent: [...now.recent, { k: once, p: position }].slice(-RECENT),
      // A title moves the date, as the server's update of a conversation does.
      ...(titled !== null ? { title: titled, updated_at: options.now ?? now.updated_at } : {}),
    }, leaf);
  }, withLine);
  await dropPages(id, done.before, done.after);
  if (done.changed && got.made) {
    if (!located.has(id)) located.set(id, new Map());
    located.get(id)!.set(got.made.id, got.made.position);
    return shown(got.made, id);
  }
  // Asked before: the message of then, in the tail or in a page, the newest first.
  const root = done.after as Story;
  const inTail = placed(root.tail, tailStart(root)).find(keyed(once));
  if (inTail) return shown(inTail, id);
  for (let i = root.pages.length - 1; i >= 0; i--) {
    const messages = await page(keys.page(id, root.pages[i].n));
    const found = messages && placed(messages, root.pages[i].f).find(keyed(once));
    if (found) return shown(found, id);
  }
  throw notFound("message");
}

/** The message at `position` on a fresh root, which must be `messageId`: another window may have
 *  cut, then added, and that position may now hold another message. In the tail, or in its page. */
async function find(id: string, root: Story, messageId: string, position: number) {
  const start = tailStart(root);
  if (position >= start && position <= root.last_position) {
    const message = root.tail[position - start];
    if (message?.id !== messageId) throw notFound("message");
    return { where: "tail" as const, index: position - start };
  }
  const at = root.pages.findIndex((p) => p.f <= position && position <= p.l);
  if (at < 0) throw notFound("message");
  const messages = await page(keys.page(id, root.pages[at].n));
  // Read fresh, it may be there; `update` throws this back if it is still missing.
  if (!messages) throw new kv.Missing();
  const all = placed(messages, root.pages[at].f);
  const index = all.findIndex((m) => m.position === position);
  if (index < 0 || all[index].id !== messageId) throw notFound("message");
  return { where: "page" as const, at, all, index };
}

/** A page still missing on a fresh root: the message it held cannot be found. */
const gone = (error: unknown): never => {
  throw error instanceof kv.Missing ? notFound("message") : error;
};

/** What the first try of `aimed` answers when it is asked for a page: no page is missing, a fresh
 *  read is wanted. */
class Fresh extends kv.Missing {}

/** The update of an edit or a cut, which aim at a message by its position. `update` starts from
 *  what this page last saw, where the message may still sit at a position another window has since
 *  given to another: the root would be refused, but a page written for it would have gone out
 *  first. So the first try sends no page. Asking for one there asks for a fresh read instead, and
 *  the message is looked for again on it before anything leaves. A first try that was already on a
 *  fresh read reads once more: nothing here tells the two apart.
 *
 *  On such a first try, the asking takes the one fresh read `update` gives to a page that is
 *  missing. A page another window replaces right after, between the read of the root and the read
 *  of the page, would be told as gone without the read it is owed: it gets it from a second
 *  update, which again sends no page at its first try. */
async function aimed(id: string, change: (now: Story, leaf: kv.Leaf) => Promise<Story | undefined>) {
  let missing = 0;
  const update = () => {
    let tries = 0;
    return kv.update<Story>(story(id), async (now, leaf) => {
      const first = ++tries === 1;
      if (!now) throw notFound("conversation");
      try {
        return await change(sound(now), first ? () => Promise.reject(new Fresh()) : leaf);
      } catch (error) {
        if (error instanceof kv.Missing && !(error instanceof Fresh)) missing++;
        throw error;
      }
    }, withLine);
  };
  try {
    return await update();
  } catch (error) {
    // Stopped by the first page found missing: the asking had taken the fresh read. Otherwise that
    // page had it, and only a second one missing stops the update.
    if (!(error instanceof kv.Missing && missing === 1)) gone(error);
  }
  return update().catch(gone);
}

/** A copy with every object's keys sorted, to compare two values whatever their order. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (isObject(value)) return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])]));
  return value;
}

const same = (a: unknown, b: unknown) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

/** The root with the message at `spot` replaced by `after`. A closed page never changes: its
 *  messages go into new pages, as many as they now need. */
async function put(id: string, now: Story, spot: Awaited<ReturnType<typeof find>>, after: StoredMessage, leaf: kv.Leaf): Promise<Story> {
  if (spot.where === "tail") {
    const tail = [...now.tail];
    tail[spot.index] = after;
    return { ...now, tail };
  }
  const messages = [...spot.all];
  messages[spot.index] = after;
  const refs: PageRef[] = [];
  await leaves(fill(messages).map((part, i) => {
    const name = pageName(spot.at + i);
    refs.push(ref(name, part));
    return () => leaf(keys.page(id, name), { messages: part });
  }));
  const pages = [...now.pages];
  pages.splice(spot.at, 1, ...refs);
  return { ...now, pages };
}

/** `position` is only a hint: the message there must be `messageId`, or `not_found`. The version
 *  the change shows is brought back first when it was kept apart, so that the change sees its
 *  words; its leaf gone, the message is `not_found`, as one whose page is gone. */
export async function edit(
  id: string, messageId: string, position: number, change: (message: StoredMessage) => StoredMessage,
): Promise<Message> {
  const got: { out: StoredMessage | null; left: string[] } = { out: null, left: [] };
  const done = await aimed(id, async (now, leaf) => {
    got.left = [];
    const spot = await find(id, now, messageId, position);
    const before = spot.where === "tail" ? placed(now.tail, tailStart(now))[spot.index] : spot.all[spot.index];
    const base = await bringIn(id, before, shownIndex(change(before)));
    const after = await settle(id, { ...change(base), id: messageId, position }, leaf);
    if (kv.sizeOf(after) > MESSAGE_MAX) throw tooLarge("message");
    got.out = after;
    if (same(after, before)) return undefined;
    got.left = versionsLeft(id, [before], [after]);
    return tidy(id, noted(await put(id, now, spot, after, leaf), position, before), leaf);
  });
  await dropPages(id, done.before, done.after);
  if (done.changed) await dropVersions(got.left);
  return shown(got.out as StoredMessage, id);
}

/** The story from its last reply on, in order: the tail, then the closed pages before it, newest
 *  first, for as long as they hold only messages of the person's. A page that cannot be read ends
 *  it there: a reply is never held for a mark out of reach. */
async function sinceLastReply(id: string, root: Story, tail: StoredMessage[]): Promise<StoredMessage[]> {
  let found = tail;
  for (let i = root.pages.length - 1; i >= 0 && found.every((m) => m.role === "user"); i--) {
    let messages: readonly StoredMessage[] | null;
    try {
      messages = await page(keys.page(id, root.pages[i].n));
    } catch (error) {
      if ((error as { kind?: unknown }).kind !== "schema") throw error;
      messages = null;
    }
    if (!messages) break;
    found = [...placed(messages, root.pages[i].f), ...found];
  }
  return found;
}

/** The root with these metas given to the messages at these positions, in its tail or in its closed
 *  pages. A closed page never changes: its messages go into new pages, the others stay. */
async function withMetas(id: string, root: Story, metas: ReadonlyMap<number, Record<string, unknown>>, leaf: kv.Leaf): Promise<Story> {
  if (!metas.size) return root;
  const given = (m: StoredMessage) => (metas.has(m.position) ? { ...m, meta: metas.get(m.position)! } : m);
  const pages: PageRef[] = [];
  const writes: (() => Promise<void>)[] = [];
  for (const p of root.pages) {
    const messages = [...metas.keys()].some((at) => p.f <= at && at <= p.l) ? await page(keys.page(id, p.n)) : null;
    if (!messages) {
      pages.push(p);
      continue;
    }
    for (const part of fill(placed(messages, p.f).map(given))) {
      const name = pageName(pages.length);
      pages.push(ref(name, part));
      writes.push(() => leaf(keys.page(id, name), { messages: part }));
    }
  }
  await leaves(writes);
  return { ...root, pages, tail: placed(root.tail, tailStart(root)).map(given) };
}

/** What the end of a turn writes, in one update of the root. `key`: the reply's id, written once
 *  whatever happens to the answer of a write. `answering`: the person's message the reply answers,
 *  where the turn read it, and what it is then said to wait for (`null`: nothing more). `reply`:
 *  what arrived, trimmed and not empty, and how it ended, as `savedVersion` takes it. `mustBeLast`:
 *  the person's message must still be the last, or `conflict`. `now`: the date of a whole reply. */
export type TurnWrite = {
  key: string;
  answering: { id: string; at: number; unanswered: unknown } | null;
  reply: {
    body: string; ending: Record<string, unknown> | null; atCeiling: boolean; sent: number | null; cut: CeilingCut | null;
    /** Stopped for repeating itself: its mark. */
    repeated?: RepeatMark | null;
  } | null;
  mustBeLast?: boolean;
  now: string;
};

/** The reply with less in its mark, or null when there is nothing to take out: not what a model is
 *  sent of a reply stopped for its repeat (`sent`), which says most of its text again, so that past
 *  half of what a message holds both do not fit. The text and the mark stay, and a model is then sent
 *  the text itself. */
const lighter = (reply: NonNullable<TurnWrite["reply"]>): NonNullable<TurnWrite["reply"]> | null =>
  (reply.repeated?.sent ? { ...reply, repeated: { ...reply.repeated, sent: "" } } : null);

/** The end of a turn: its reply as a new message, and the mark of the person's message. A reply
 *  answers every message of the person's since the last one, not only the newest: one left without
 *  its reply keeps its mark until then, wherever it is kept. A reply is written only while the
 *  message it answers is still the last: one cut away or answered by another meanwhile gets none, as
 *  a reply to a story the model did not read. `answered`: whether the person's message is still
 *  there. */
export async function writeTurn(id: string, w: TurnWrite): Promise<{ reply: Message | null; answered: boolean }> {
  const got: { reply: StoredMessage | null; answered: boolean } = { reply: null, answered: false };
  const done = await aimed(id, async (now, leaf) => {
    got.reply = null;
    got.answered = false;
    const start = tailStart(now);
    const tail = placed(now.tail, start);
    let spot: Awaited<ReturnType<typeof find>> | null = null;
    if (w.answering) {
      try {
        spot = await find(id, now, w.answering.id, w.answering.at);
      } catch (error) {
        if (!(error instanceof DataError && error.kind === "not_found")) throw error;
      }
    }
    got.answered = spot !== null;
    const last = spot !== null && w.answering!.at === now.last_position;
    if (w.mustBeLast && !last) throw changedElsewhere();
    // Written already, by an attempt whose answer was lost.
    const before = w.reply ? tail.find((m) => m.id === w.key) : undefined;
    if (before || (w.reply && now.recent.some((r) => r.k === w.key))) {
      got.reply = before ?? null;
      return undefined;
    }
    let out: Story = now;
    const writes = w.reply !== null && (w.answering === null || last);
    if (writes) {
      let r = w.reply!;
      const madeOf = (body: string, whole: boolean): StoredMessage => {
        const saved = whole
          ? savedVersion(null, 0, body, "", false, r.ending, r.atCeiling, r.sent, r.cut, r.repeated ?? null)
          : savedVersion(null, 0, body, "", false, null, false, null, null);
        return {
          id: w.key, role: "assistant", variants: saved.variants, active_index: saved.active_index,
          position: now.last_position + 1, meta: saved.meta, created_at: w.now,
        };
      };
      let made = madeOf(r.body, true);
      const less = lighter(r);
      if (less && kv.sizeOf(made) > MESSAGE_MAX) {
        r = less;
        made = madeOf(r.body, true);
      }
      if (kv.sizeOf(made) > MESSAGE_MAX) {
        // Longer than a message holds: kept as far as it fits, and marked cut short.
        let low = 0;
        let high = r.body.length;
        while (low < high) {
          const mid = (low + high + 1) >> 1;
          if (kv.sizeOf(madeOf(r.body.slice(0, mid), false)) <= MESSAGE_MAX) low = mid;
          else high = mid - 1;
        }
        const code = r.body.charCodeAt(low - 1);
        made = madeOf(r.body.slice(0, code >= 0xd800 && code <= 0xdbff ? low - 1 : low), false);
      }
      got.reply = made;
      out = {
        ...out, tail: [...out.tail, made], last_position: made.position,
        recent: [...out.recent, { k: w.key, p: made.position }].slice(-RECENT),
        // Only a whole reply dates the conversation, as the server's touch does.
        ...(r.ending !== null ? { updated_at: w.now } : {}),
      };
    }
    if (spot !== null) {
      const message = spot.where === "tail" ? tail[spot.index] : spot.all[spot.index];
      const metas = new Map<number, Record<string, unknown>>();
      const history = await sinceLastReply(id, now, tail);
      const meta = unansweredMeta(recordOf(message.meta), writes ? null : w.answering!.unanswered);
      // Followed by a reply, it waits for none, whatever the late end of a page that lost its turn
      // would say: another took the turn over, and it or the next turn answered.
      const followed = history.some((m) => m.role === "assistant" && m.position > message.position);
      if (!followed && !same(meta, message.meta)) metas.set(message.position, meta);
      if (writes) {
        const also = alsoAnswered(history, message.id);
        for (const m of history) if (also.includes(m.id)) metas.set(m.position, unansweredMeta(recordOf(m.meta), null));
      }
      out = await withMetas(id, out, metas, leaf);
    }
    return out === now ? undefined : tidy(id, out, leaf);
  });
  await dropPages(id, done.before, done.after);
  return { reply: got.reply ? shown(got.reply, id) : null, answered: got.answered };
}

/** What the end of a turn that writes a version writes, in one update of the root. `key`: the
 *  turn's, written once into `recent` whatever happens to the answer of a write. `target`: the
 *  reply that gets it, where the turn read it, and the version (a new one, or the one shown for
 *  more of it). `reply`: as `TurnWrite` has it. */
export type VersionWrite = {
  key: string;
  target: { id: string; at: number; index: number };
  continues: boolean;
  reply: NonNullable<TurnWrite["reply"]>;
  now: string;
};

/** The version that more of a reply goes on with, where the turn `key` read it, as the story holds it
 *  now: its text, and whether the end of that turn is written already, its words then in that text.
 *  Null when it is no longer there. Only what holds it is read: a page of the story that is damaged
 *  takes nothing from it. A page or a leaf that is not there has the root read again, once: another
 *  window may have replaced it meanwhile. */
export function versionAt(
  id: string, target: VersionWrite["target"], key: string, asking?: Asking,
): Promise<{ text: string; written: boolean } | null> {
  return kv.asked(() => lookedAt(id, target, async (root, message) => {
    const text: unknown = (await bringIn(id, message, target.index)).variants[target.index];
    return typeof text === "string" ? { text, written: root.recent.some((r) => r.k === key) } : null;
  }), asking);
}

/** Whether the story still holds this message where a turn read it. */
export const holds = (id: string, target: { id: string; at: number }, asking?: Asking): Promise<boolean> =>
  kv.asked(async () => (await lookedAt(id, target, async () => true)) === true, asking);

/** What `take` gives of the message at this place, or null when the story does not hold it there. */
async function lookedAt<T>(
  id: string, target: { id: string; at: number }, take: (root: Story, message: StoredMessage) => Promise<T | null>,
): Promise<T | null> {
  let got = await kv.readListed<Story>(story(id));
  for (let pass = 0; got; pass++) {
    const root = sound(got.value);
    try {
      const spot = await find(id, root, target.id, target.at);
      return await take(root, spot.where === "tail" ? root.tail[spot.index] : spot.all[spot.index]);
    } catch (error) {
      if ((error as { kind?: unknown }).kind === "not_found" || (error instanceof kv.Missing && pass === 1)) return null;
      if (!(error instanceof kv.Missing)) throw error;
    }
    got = await kv.read<Story>(story(id));
  }
  return null;
}

/** The message with every version but `at` as it would be once apart, each in a leaf of its own:
 *  the most it could weigh with that version in it. */
function bare(message: StoredMessage, at: number): StoredMessage {
  let meta = recordOf(message.meta);
  const away: Record<string, number[]> = {};
  const variants = message.variants.map((text, i) => {
    if (i === at) return text;
    meta = withoutMarks(meta, i);
    away[`${String(message.position).padStart(8, "0")}-${String(i).padStart(12, "0")}`] = [i];
    return "";
  });
  return { ...message, variants, meta, away };
}

/** Whether a message could be kept: the version it shows fits, once every other one is apart. */
export const storable = (message: StoredMessage): boolean => kv.sizeOf(bare(message, shownIndex(message))) <= MESSAGE_MAX;

/** The end of a turn that writes a version: a new version of the reply, shown, or more of the one
 *  it shows. Written only while that reply is still the last of the story: one cut away or followed
 *  meanwhile gets none, as a version for a story the model did not read. A version longer than the
 *  message could hold with every other version apart is kept as far as it fits, at a whole
 *  character, and marked cut short. `there`: whether the reply is still in the story. */
export async function writeVersion(id: string, w: VersionWrite): Promise<{ reply: Message | null; there: boolean }> {
  const got: { reply: StoredMessage | null; there: boolean; left: string[] } = { reply: null, there: false, left: [] };
  const done = await aimed(id, async (now, leaf) => {
    Object.assign(got, { reply: null, there: false, left: [] });
    let spot: Awaited<ReturnType<typeof find>>;
    try {
      spot = await find(id, now, w.target.id, w.target.at);
    } catch (error) {
      if (error instanceof DataError && error.kind === "not_found") return undefined;
      throw error;
    }
    got.there = true;
    const before = spot.where === "tail" ? placed(now.tail, tailStart(now))[spot.index] : spot.all[spot.index];
    // Written already, by an attempt whose answer was lost.
    if (now.recent.some((r) => r.k === w.key)) {
      got.reply = before;
      return undefined;
    }
    if (w.target.at !== now.last_position) return undefined;
    const base = w.continues ? await bringIn(id, before, w.target.index) : before;
    const index = w.continues ? w.target.index : base.variants.length;
    const existing = w.continues ? (base.variants[index] ?? "") : "";
    let r = w.reply;
    // Rewritten by hand in another window while more of it came: what its mark says a model is sent
    // would be the words before the rewrite.
    if (r.repeated && !(existing + r.body).startsWith(r.repeated.sent)) r = lighter(r) ?? r;
    const madeOf = (body: string, whole: boolean): StoredMessage => {
      const saved = whole
        ? savedVersion(base, index, body, existing, w.continues, r.ending, r.atCeiling, r.sent, r.cut, r.repeated ?? null)
        : savedVersion(base, index, body, existing, w.continues, null, false, null, null);
      return { ...base, variants: saved.variants, active_index: saved.active_index, meta: saved.meta };
    };
    const holds = (body: string, whole: boolean) => kv.sizeOf(bare(madeOf(body, whole), index)) <= MESSAGE_MAX;
    if (!holds(r.body, true)) r = lighter(r) ?? r;
    let body = r.body;
    let whole = true;
    if (!holds(body, true)) {
      whole = false;
      let low = 0;
      let high = body.length;
      while (low < high) {
        const mid = (low + high + 1) >> 1;
        if (holds(body.slice(0, mid), false)) low = mid;
        else high = mid - 1;
      }
      // Never half a character: half a pair of surrogates is written as an escape, which weighs
      // more than the whole pair, so a start ending on one never fits where the next does not.
      body = body.slice(0, low);
      // Not a word of it fits: nothing is written, and the turn says why.
      if (!body) throw tooLarge("message");
    }
    const made = await settle(id, madeOf(body, whole), leaf);
    if (kv.sizeOf(made) > MESSAGE_MAX) throw tooLarge("message");
    got.reply = made;
    got.left = versionsLeft(id, [before], [made]);
    const out = await put(id, now, spot, made, leaf);
    return tidy(id, noted({
      ...out, recent: [...out.recent, { k: w.key, p: w.target.at }].slice(-RECENT),
      // Only a whole version dates the conversation, as the server's touch does, and moves it up
      // its list, as the end of the server's call does.
      ...(whole && r.ending !== null ? { updated_at: w.now, rewritten_at: w.now } : {}),
    }, w.target.at, before), leaf);
  });
  await dropPages(id, done.before, done.after);
  if (done.changed) await dropVersions(got.left);
  return { reply: got.reply ? shown(got.reply, id) : null, there: got.there };
}

/** Takes away the message `messageId`, at `from`, and everything after it. */
export async function cut(id: string, messageId: string, from: number): Promise<void> {
  let left: string[] = [];
  const done = await aimed(id, async (now, leaf) => {
    if (now.last_position < from) throw notFound("message");
    const spot = await find(id, now, messageId, from);
    // The versions of the messages that go, as far as they were read: the pages after are not, and
    // leave theirs to the sweep.
    const going = spot.where === "tail" ? now.tail.slice(spot.index) : [...spot.all.slice(spot.index), ...now.tail];
    left = versionsLeft(id, going, []);
    const pages: PageRef[] = [];
    for (const [i, p] of now.pages.entries()) {
      if (p.l < from) pages.push(p);
      else if (spot.where === "page" && i === spot.at && spot.index > 0) {
        // What came before it, in a new page: a closed page never changes.
        const kept = spot.all.slice(0, spot.index);
        const name = pageName(pages.length);
        await leaf(keys.page(id, name), { messages: kept });
        pages.push(ref(name, kept));
      }
      // The pages after it go, whether they are still there or not.
    }
    const tail = spot.where === "tail" ? now.tail.slice(0, spot.index) : [];
    return tidy(id, noted({
      ...now, pages, tail: placed(tail, tailStart(now)), last_position: from - 1,
      recent: now.recent.filter((r) => r.p < from),
    }, from), leaf);
  });
  await dropPages(id, done.before, done.after);
  if (done.changed) await dropVersions(left);
}

/** Where a message read or added in this page is. The interface always reads a conversation
 *  before it acts on one of its messages. */
export async function locate(messageId: string): Promise<{ conversationId: string; position: number }> {
  for (const [conversationId, messages] of located) {
    const position = messages.get(messageId);
    if (position !== undefined) return { conversationId, position };
  }
  throw notFound("message");
}

/** Deletes the root (that is the moment of the deletion) and gives the hand back; the rest goes
 *  by `kv.later`. */
export async function removeStory(id: string): Promise<boolean> {
  // The backdrop is named by the line of the list; a root written without one leaves it to the sweep.
  const listed = await kv.listed(story(id));
  const wallpaper = (listed?.metadata as Partial<Line> | undefined)?.wallpaper ?? null;
  const removed = await kv.remove(story(id));
  located.delete(id);
  kv.later(async () => {
    await Promise.all([kv.remove(keys.turn(id)), kv.remove(keys.turnStop(id))]);
    await kv.remove(keys.memory(id));
    const under = [...(await kv.listKeys(`m/${id}/`)), ...(await kv.listKeys(`fs/${id}/`)), ...(await kv.listKeys(`v/${id}/`))];
    await kv.inBatches(under.map((entry) => () => kv.remove(entry.key)));
    if (wallpaper) await kv.remove(keys.media(wallpaper));
  });
  return removed;
}
