/** The root of a conversation's turn, `t/{id}`: which page is writing its reply, what it has
 *  written so far, and how the last one ended. It is born empty with its conversation, and after
 *  that only ever changed by a conditional update: the one write that lets a single page lead a
 *  turn whatever the other windows do. A stop asked from elsewhere goes in a key of its own,
 *  `t/{id}/stop`, so that asking never races the page that rewrites the root at every beat. */
import type { TurnFailure } from "@/types";
import { DataError } from "../errors";
import type { Asking } from "../types";
import { fresh } from "./clock";
import { windowOf } from "./host";
import * as kv from "./kv";
import { keys } from "./schema";

export type TurnMode = "send" | "regenerate" | "continue";
export type TurnRecord = {
  client_id: string | null;
  mode: TurnMode;
  /** The new message, or the key a version is written under. */
  reply_id: string;
  /** What the reply is written on, never its text. */
  base: {
    target: string | null; at: number | null; index: number;
    answering: string | null; answering_at: number | null;
  };
  /** False until the message it answers is in the story: whoever reads the story before has it without
   *  that message. Absent from a root written before turns said it. */
  placed?: boolean;
  /** Null from the claim until the beat that goes out with the person's message. */
  session: string | null;
  run_id: string;
  stream_id: string | null;
  /** The model asked for; the one served goes with the reply. */
  model: string;
  names: { char: string; user: string };
  cut_at: string[];
  /** This turn's words as they came, PARTIAL_MAX bytes at most: a window works out for itself what
   *  it shows of them. */
  partial: string;
  /** Seconds since the turn began, as of its last beat, and whether its model has begun to reason.
   *  A root written before turns said them has neither, and nothing is told of them. */
  seconds?: number;
  thinking?: boolean;
  /** Asked again under a ceiling that leaves its model room to reason, after a refusal for its price:
   *  thinking alone, it would be asked the same at each try, and paid for. */
  capped?: boolean;
  /** When this ask left and the day it was on its device, which ask of its turn it is, and what its prompt
   *  was counted to be: what a page that takes the turn over ends the line of its call by. And the most tokens it
   *  was sent (`ceiling`), by which that page judges how it ended, and what the engine estimated of its prompt
   *  (`estimate`), which the host's count of it is set beside: what is known of its model, and its story, may have moved
   *  since. Absent until its session is kept, and from a root written before calls left one. */
  asked?: Asked;
  beat: number;
  page: string;
  window: string;
};
export type Asked = { at: string; day: string; attempt: number; tokens_in: number; ceiling?: number; estimate?: number };
/** `last`: how the last turn ended, with the message it left as it was when nothing of it was kept. */
export type TurnRoot = {
  turn: TurnRecord | null; last: (TurnFailure & { mode: TurnMode; unwritten?: string | null }) | null;
  /** The runs of its last turns that the host never had: as it told a page that took one over (`neverHad`), or as the
   *  page that was to send one knew (`release`). */
  never?: string[];
};

/** A turn whose root was written less than this ago, by the server's clock, is alive. A page can
 *  stay quiet this long and live: a slow model's first word, a prompt slow to go up a phone's link. */
export const ALIVE_MS = 60_000;
/** A page beats every two seconds, one more second for each 10 KB of its words, twenty at most:
 *  the root goes up whole at each beat, and a phone's link carries some 10 KB a second. */
export const BEAT_MS = 2_000;
export const BEAT_MAX_MS = 20_000;
export const BEAT_RATE = 10_000;
/** The most bytes of words the root carries, well under the 262,144 of a value: a reply longer than
 *  this is followed elsewhere by what it had at this size, and still written whole. */
export const PARTIAL_MAX = 200_000;

/** This page, drawn once as it loads: a reload is another page. */
export const PAGE = kv.id32();

/** This window: the host's id for it, kept across a reload, or this page when it gives none. */
export const WINDOW = (): string => windowOf() ?? PAGE;

/** How long a page waits between two beats, for a root carrying `bytes` of words. */
export const beatEvery = (bytes: number): number =>
  Math.min(BEAT_MAX_MS, Math.max(BEAT_MS, Math.floor(bytes / BEAT_RATE) * 1000));

/** What a listing says of the root without its value: which run it names, its reply, page and
 *  window, or `run: null`. */
const meta = (value: TurnRoot) =>
  value.turn
    ? { run: value.turn.run_id, reply: value.turn.reply_id, page: value.turn.page, window: value.turn.window }
    : { run: null };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown) => typeof value === "string";
const isTextOrNull = (value: unknown) => value === null || isText(value);
const isPlaceOrNull = (value: unknown) => value === null || Number.isInteger(value);
const isMode = (value: unknown) => value === "send" || value === "regenerate" || value === "continue";

const isCount = (value: unknown) => Number.isInteger(value) && (value as number) >= 0;

/** Whether a page can end the line of a call by what its root says of when it left: the day is written as the
 *  keys name theirs, in the years an app like this one is used in, and is that of the instant, as far as any
 *  device's is from it. A line is looked for day after day from its own to today. */
const isAsked = (asked: unknown): asked is Asked =>
  isObject(asked) && /^20\d\d-\d\d-\d\d$/.test(String(asked.day)) && isText(asked.at)
  && Math.abs(Date.parse(String(asked.day)) - Date.parse(String(asked.at))) < 2 * 86_400_000
  && isCount(asked.attempt) && isCount(asked.tokens_in);

/** Whether this is a turn as this edition reads one, each of its fields. */
function isTurn(turn: unknown): turn is TurnRecord {
  if (!isObject(turn)) return false;
  const { base, names } = turn;
  return isMode(turn.mode) && Number.isInteger(turn.beat)
    && [turn.reply_id, turn.run_id, turn.model, turn.partial, turn.page, turn.window].every(isText)
    && [turn.client_id, turn.session, turn.stream_id].every(isTextOrNull)
    && (turn.seconds === undefined || typeof turn.seconds === "number")
    && [turn.thinking, turn.capped, turn.placed].every((field) => field === undefined || typeof field === "boolean")
    && Array.isArray(turn.cut_at) && turn.cut_at.every(isText)
    && isObject(names) && isText(names.char) && isText(names.user)
    && isObject(base) && Number.isInteger(base.index)
    && [base.target, base.answering].every(isTextOrNull) && [base.at, base.answering_at].every(isPlaceOrNull);
}

/** Whether this is the end of a turn as this edition tells one. */
const isEnd = (last: unknown): last is NonNullable<TurnRoot["last"]> =>
  isObject(last) && isText(last.kind) && isText(last.message) && isMode(last.mode)
  && [last.reason, last.resource, last.unwritten].every((field) => field === undefined || isTextOrNull(field));

/** The root with what it holds that can be read: a turn written by hand or broken is no turn, and
 *  the next one is written in its place, as an end that cannot be read is none. The story beside it is
 *  whole, and opens. `asked` serves the line of its call alone: broken, it goes, and the turn stays. */
export function sound(root: TurnRoot): TurnRoot {
  let turn = isTurn(root.turn) ? root.turn : null;
  const last = isEnd(root.last) ? root.last : null;
  if (turn?.asked !== undefined && !isAsked(turn.asked)) {
    const { asked, ...rest } = turn;
    void asked;
    turn = rest;
  }
  return turn === root.turn && last === root.last ? root : { ...root, turn, last };
}

const neverIn = ({ never }: TurnRoot): string[] => (Array.isArray(never) ? never.filter(isText) : []);

const notFound = () =>
  new DataError("Conversation not found.", { kind: "not_found", resource: "conversation", status: 404 });

const kindOf = (error: unknown) => (error as { kind?: unknown } | null)?.kind;

/** The empty root of a conversation that has none: made with it, and mended where one is missing. */
export async function seed(id: string): Promise<void> {
  await kv.update<TurnRoot>(keys.turn(id), (now) => (now ? undefined : { turn: null, last: null }), {
    create: true, meta,
  });
}

/** The root, its etag and its date. Read first, listed after: a date listed after the value is
 *  never older than it, so a turn is never taken for dead on a date that predates what was read. */
export async function read(id: string, asking?: Asking): Promise<{ root: TurnRoot; etag: string; updatedAt: string | null } | null> {
  const got = await kv.read<TurnRoot>(keys.turn(id), asking);
  if (!got) return null;
  const line = await kv.listed(keys.turn(id), asking);
  return { root: sound(got.value), etag: got.etag, updatedAt: line ? line.updated_at : null };
}

/** Takes the turn when no turn is in the root. */
export async function claim(id: string, record: TurnRecord): Promise<{ claimed: true } | { claimed: false; running: TurnRecord }> {
  let running: TurnRecord | null = null;
  const done = await kv.update<TurnRoot>(keys.turn(id), (now) => {
    running = null;
    if (!now) throw notFound();
    const { turn } = sound(now);
    if (turn) {
      running = turn;
      return undefined;
    }
    return { ...now, turn: record, last: null };
  }, { meta });
  if (running) return { claimed: false, running };
  if (!done.changed) throw notFound();
  return { claimed: true };
}

/** Run ids this page has lost to another: it never takes them back, or two tabs of one window
 *  would hand a turn to each other for ever. */
const yielded = new Set<string>();

/** One beat of the page leading `runId`: the root written again with `change`, its count one up.
 *  `kept`: written; `lost`: another page leads it now; `ended`: the root names another turn, or
 *  none; `gone`: the conversation went; `full`: the storage refused it. Anything else throws. */
export async function beat(
  id: string,
  runId: string,
  change: Partial<Pick<
    TurnRecord,
    "partial" | "seconds" | "thinking" | "stream_id" | "session" | "base" | "names" | "cut_at" | "run_id" | "capped" | "placed" | "asked"
  >>,
): Promise<"kept" | "lost" | "ended" | "gone" | "full"> {
  let out = "kept" as "kept" | "lost" | "ended" | "gone";
  try {
    await kv.update<TurnRoot>(keys.turn(id), (now) => {
      out = "kept";
      if (!now) {
        out = "gone";
        return undefined;
      }
      const root = sound(now);
      const turn = root.turn;
      // A change of run names the turn by either id: sent again after its answer was lost, it finds
      // the root naming the new one already.
      const named = turn && (turn.run_id === runId || (change.run_id !== undefined && turn.run_id === change.run_id));
      if (!named) {
        out = "ended";
        return undefined;
      }
      if (turn.page !== PAGE) {
        out = "lost";
        return undefined;
      }
      return { ...root, turn: { ...turn, ...change, beat: turn.beat + 1 } };
    }, { meta });
  } catch (error) {
    if (kindOf(error) === "not_found") out = "gone";
    else if (kindOf(error) === "storage_full") return "full";
    else throw error;
  }
  if (out === "lost" || out === "ended") yielded.add(runId);
  return out;
}

/** What this page holds of each conversation's turn: the turn it leads, one it is taking back, or
 *  a release it still owes for a run. */
const holds = new Map<string, Set<{ what: "turn" | "resume" | { release: string } }>>();

/** Says this page holds the turn of `id` until the returned function is called. */
export function hold(id: string, what: "turn" | "resume" | { release: string }): () => void {
  const mark = { what };
  if (!holds.has(id)) holds.set(id, new Set());
  holds.get(id)!.add(mark);
  return () => {
    const set = holds.get(id);
    set?.delete(mark);
    if (set && !set.size) holds.delete(id);
  };
}

function held(id: string, runId: string): boolean {
  for (const { what } of holds.get(id) ?? []) {
    if (what === "turn" || what === "resume" || what.release === runId) return true;
  }
  return false;
}

/** Whether the page that leads `turn` is gone. This page's own turn is gone at once when it holds
 *  nothing of it; a turn of this window from another page (the one before a reload), as soon as its
 *  stream is known; any other once its root is older than ALIVE_MS by the server's clock, never by
 *  a guessed time. */
export async function gone(id: string, turn: TurnRecord, updatedAt: string | null): Promise<boolean> {
  if (turn.page === PAGE) return !held(id, turn.run_id);
  if (turn.window === WINDOW() && !yielded.has(turn.run_id) && turn.stream_id) return true;
  return !(await fresh(updatedAt, ALIVE_MS));
}

/** Takes over the turn `seen` of a page that is gone, if the root still holds it as it was seen. */
export async function takeOver(id: string, seen: TurnRecord): Promise<TurnRecord | null> {
  let got: TurnRecord | null = null;
  await kv.update<TurnRoot>(keys.turn(id), (now) => {
    got = null;
    const root = now && sound(now);
    const turn = root?.turn;
    if (!turn || turn.run_id !== seen.run_id || turn.beat !== seen.beat) return undefined;
    got = { ...turn, page: PAGE, window: WINDOW(), beat: turn.beat + 1 };
    return { ...root, turn: got };
  }, { meta });
  return got;
}

/** Asks the page leading the turn to stop, by its reply: the same through a second try. */
export async function askStop(id: string, turn: Pick<TurnRecord, "reply_id">): Promise<void> {
  await kv.update<{ reply: string }>(keys.turnStop(id), (now) => (now && now.reply === turn.reply_id ? undefined : { reply: turn.reply_id }), {
    create: true, meta: (value) => ({ reply: value.reply }),
  });
}

/** Whether a stop was asked for this turn: a listing, no value read. Never rejects: a listing that
 *  fails says no, and the next beat asks again. */
export async function stopAsked(id: string, turn: TurnRecord): Promise<boolean> {
  try {
    const line = await kv.listed(keys.turnStop(id));
    return line?.metadata.reply === turn.reply_id;
  } catch {
    return false;
  }
}

/** Says beside the turn `runId` that this page leads how it ends, before its reply is written: a
 *  page that takes it over once the reply is in the story tells that end without reading the run
 *  back. False when the root no longer names it as this page's. */
export async function telling(id: string, runId: string, last: TurnRoot["last"]): Promise<boolean> {
  let ok = false;
  await kv.update<TurnRoot>(keys.turn(id), (now) => {
    ok = false;
    if (!now || !now.turn || now.turn.run_id !== runId || now.turn.page !== PAGE) return undefined;
    ok = true;
    return { ...now, last };
  }, { meta });
  return ok;
}

/** How many runs a root keeps that the host never had: those of its last turns. */
const NEVER_MOST = 4;

const never = (root: TurnRoot, runId: string): Required<Pick<TurnRoot, "never">> =>
  ({ never: [...neverIn(root).filter((run) => run !== runId), runId].slice(-NEVER_MOST) });

/** Ends the turn `runId` in the root, with how it ended; `unsent`, its page never sent it. False when the root no
 *  longer names it. */
export async function release(id: string, runId: string, last: TurnRoot["last"], unsent = false): Promise<boolean> {
  let ok = false;
  try {
    await kv.update<TurnRoot>(keys.turn(id), (now) => {
      ok = false;
      if (!now || !now.turn || now.turn.run_id !== runId) return undefined;
      ok = true;
      return { ...now, turn: null, last, ...(unsent ? never(now, runId) : {}) };
    }, { meta });
  } catch (error) {
    if (kindOf(error) === "not_found") return false;
    throw error;
  }
  return ok;
}

/** Notes that the host told this page it never had `runId`, whose turn it took over: one that had the turn before it,
 *  and wakes once the session is closed, could not be told any more. Not beside the turn of another run: its root would
 *  move, which says that its page lives. */
export const neverHad = (id: string, runId: string): Promise<unknown> =>
  kv.update<TurnRoot>(keys.turn(id), (now) => (now && (now.turn?.run_id ?? runId) === runId ? { ...now, ...never(now, runId) } : undefined), { meta });

/** What the root of a conversation says of a run once its turn was let go: that the host never had it (`none`);
 *  nothing (`there`); or it is `gone`, with its conversation. `letGo`: whether this page let the turn go itself, once it
 *  has. No other had it after it, which is all that a root gone since leaves unknown. */
export async function became(id: string, runId: string, letGo: boolean | Promise<boolean>): Promise<"none" | "gone" | "there"> {
  // Looked at first as it is: a page that had the turn before this one may have noted it already, and this one may
  // take longer to let the turn go than the line of the call waits for it.
  const now = await kv.readListed<TurnRoot>(keys.turn(id)).catch(() => null);
  if (now && neverIn(now.value).includes(runId)) return "none";
  const mine = await letGo;
  const got = await kv.readListed<TurnRoot>(keys.turn(id));
  return !got ? (mine ? "there" : "gone") : neverIn(got.value).includes(runId) ? "none" : "there";
}

/** The conversations whose root names a turn under way, by one listing. `gone`: nobody waits for them
 *  any longer. */
export async function running(gone?: () => boolean, during?: kv.Reading["during"]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const line of await kv.listKeys("t/", gone, during)) {
    if (/^t\/[^/]+$/.test(line.key) && typeof line.metadata.run === "string") out.add(line.key.slice(2));
  }
  return out;
}
