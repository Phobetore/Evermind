/** The search of the conversations' messages, which has no index, as the server's has none: each
 *  story in the order of the list, its newest message first, its closed pages one after the other
 *  and no further than what is found. What was read stays in this page's memory while it is what the
 *  storage holds, so that the next letter typed asks for nothing again. */
import type { ConversationFound } from "@/types";
import { excerpt, holder } from "@/engine/messageSearch";
import { mono } from "./host";
import * as kv from "./kv";
import { keys } from "./schema";
import * as story from "./story";

/** Conversations found at most, as the server's: past them, a person types more words. */
const MOST = 30;
/** Stories read at once. A phone's link carries no more bytes for more calls: eight keep it busy
 *  between two answers, and leave the rest of the forty places (kv.ts) to what the person does
 *  meanwhile. */
const AT_ONCE = 8;
/** Characters of messages kept from one search to the next: 32 MB at two bytes each, which a phone
 *  lets a page hold without closing it, for about 8,000 messages of 2,000 characters. It bounds
 *  nothing that is searched: past it, the stories at the end of the list are read again each time. */
const ROOM = 16_000_000;
/** Ms of reading before the page is given its thread back, so that the typing goes on. */
const A_FRAME = 16;

type Gone = () => boolean;
/** Where a part stands: the place of its story in the list, and the position of its first message,
 *  which is past them all for a root, whose messages are the newest. */
type Place = { id: string; rank: number; first: number };
/** A part read, or on its way. `etag`: a root's, "" for a closed page, which never changes.
 *  `waiting`: who waits for it, until it is there. */
type Kept = Place & { etag: string; part: Promise<story.Part | null>; waiting: Gone[] | null; size: number };

const kept = new Map<string, Kept>();
let size = 0;

function forget(key: string): void {
  size -= kept.get(key)?.size ?? 0;
  kept.delete(key);
}

/** What the list reaches last goes first, the oldest page of a story before its newest: a search
 *  goes through the list from its start, so that keeping what was read last would keep nothing that
 *  the next one comes to first. */
function makeRoom(room: number): void {
  while (size > room) {
    let last: [key: string, at: Kept] | null = null;
    for (const entry of kept) {
      const [, at] = entry;
      if (at.size && (!last || (at.rank - last[1].rank || last[1].first - at.first) > 0)) last = entry;
    }
    if (!last) return;
    forget(last[0]);
  }
}

/** A part from this page's memory, or read. One already on its way for a search given up since is
 *  waited for, not sent a second time: it is given up only once nobody waits for it. */
function partOf(
  key: string, etag: string, place: Place, gone: Gone, room: number, read: (gone: Gone) => Promise<story.Part | null>,
): Promise<story.Part | null> {
  const known = kept.get(key);
  if (known?.etag === etag) {
    known.waiting?.push(gone);
    return known.part;
  }
  if (known) forget(key);
  const waiting = [gone];
  const made: Kept = {
    ...place, etag, waiting, size: 0,
    part: read(() => waiting.every((left) => left())).then((part) => {
      made.waiting = null;
      if (kept.get(key) !== made || !part) return part;
      // Written again between the listing and the read, it is what the next listing names.
      made.etag = part.etag;
      made.size = part.said.reduce((sum, { text }) => sum + text.length, 0);
      size += made.size;
      makeRoom(room);
      return part;
    }, (error: unknown) => {
      if (kept.get(key) === made) kept.delete(key);
      throw error;
    }),
  };
  kept.set(key, made);
  return made.part;
}

/** When the page last had its thread. */
let since = 0;

/** The first of these messages that holds the words. Folding a long story takes longer than a frame:
 *  the page is given its thread back meanwhile. */
async function firstHolding(said: story.Part["said"], holds: (text: string) => boolean): Promise<story.Part["said"][number] | null> {
  for (const one of said) {
    if (mono() - since > A_FRAME) {
      await new Promise((resolve) => setTimeout(resolve));
      since = mono();
    }
    if (holds(one.text)) return one;
  }
  return null;
}

/** The newest message of a story whose version shown holds the words. `over`: nobody needs it any
 *  more. */
async function newestHolding(
  row: { id: string; etag: string }, rank: number, holds: (text: string) => boolean, over: Gone, room: number,
): Promise<story.Part["said"][number] | null> {
  const { id } = row;
  for (let etag = row.etag; ;) {
    const root = await partOf(keys.story(id), etag, { id, rank, first: Infinity }, over, room, (left) => story.tailPart(id, etag, left));
    if (!root) return null;
    const named = new Set([keys.story(id), ...root.before.map((at) => keys.page(id, at.n))]);
    for (const [key, at] of kept) if (at.id === id && !named.has(key)) forget(key);
    let hit = await firstHolding(root.said, holds);
    let lost = false;
    for (let i = root.before.length - 1; i >= 0 && !hit && !over(); i--) {
      const at = root.before[i];
      const key = keys.page(id, at.n);
      const told = kept.get(key)?.waiting === null;
      const page = await partOf(key, "", { id, rank, first: at.f }, over, room, (left) => story.pagePart(id, at, left));
      if (page) hit = await firstHolding(page.said, holds);
      else if (!told) lost = true;
    }
    if (hit || !lost) return hit;
    // A page that is not there may have been replaced by another window since the root was read: the
    // story is looked through as it is now. Not replaced, it is lost, and the rest was searched.
    const [now] = await kv.listKeys(keys.story(id), over);
    if (!now || now.etag === root.etag) return null;
    etag = now.etag;
  }
}

/** The conversations among `rows`, in their order, one of whose messages holds the words: each with
 *  its newest such message and the words around them, thirty at most. Once `gone`, nothing more is
 *  read. A part of a story that cannot be read is passed by; a storage that does not answer fails the
 *  search, which would otherwise say that no conversation holds the words. */
export async function search(
  rows: readonly { id: string; etag: string }[], words: string, gone: Gone, room = ROOM,
): Promise<ConversationFound[]> {
  const ranks = new Map(rows.map((row, rank) => [row.id, rank]));
  for (const [key, at] of kept) {
    const rank = ranks.get(at.id);
    if (rank === undefined) forget(key);
    else at.rank = rank;
  }
  since = mono();
  const holds = holder(words);
  const found: (ConversationFound | undefined)[] = [];
  /** Whether thirty were found before this place in the list: nothing from there on is needed. */
  const beyond = (rank: number) => found.slice(0, rank).filter(Boolean).length >= MOST;
  let next = 0;
  const reading = async () => {
    while (next < rows.length && !gone() && !beyond(next)) {
      const rank = next++;
      const { id } = rows[rank];
      try {
        const hit = await newestHolding(rows[rank], rank, holds, () => gone() || beyond(rank), room);
        if (hit) found[rank] = { id, position: hit.position, excerpt: excerpt(hit.text, words) };
      } catch (error) {
        // Nothing is said of a story the thirty do not need.
        if (!beyond(rank)) throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, reading));
  return found.filter((one) => one !== undefined).slice(0, MOST);
}
