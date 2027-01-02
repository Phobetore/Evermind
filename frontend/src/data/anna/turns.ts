/** A reply written from the page, for the window that asked for it. The page takes the turn in its
 *  root (`turnRoot.ts`) and beats there from that moment, reads what the turn reads, adds the
 *  person's message where the story was read, opens a session of the host for this prompt and
 *  keeps it in the root before the turn is sent, reads the reply as it comes, then writes it once
 *  and lets the turn go. A turn the host may have had is read back, never sent again: another
 *  window follows it by its root while its page lives, and takes it over once that page is gone.
 *
 *  The root carries the words as they came, and every window works out alike what it shows of them:
 *  a reply without the character's name at its head, more of a reply after the version it goes on
 *  with, its start held back until what it says again of that version is known. A reply that repeats
 *  itself is stopped where it is seen to, at the host as here, and keeps what came before with the first
 *  time of the repeat; a page that takes over one stopped so finds the repeat again in what it reads
 *  back, before it judges how the run ended. */
import {
  continuationShown, foldAgain, joinsTurn, penOutcome, penStoppedAtRepeat, REPEAT_CHECK_CHARS, stoppedAtRepeat, textAdded, titleGiven,
  turnContext, turnOutcome, turnPerf, turnShape, whyUnwritten, type RepeatStop, type TurnMessage, type TurnShape,
} from "@/engine/service";
import { joinContinuation, joinReply, replyShown, stripThought, trimReply, type PromptStats } from "@/engine/chat";
import { codePoints, pyRound, pyStrip } from "@/engine/text";
import { RENEWED_BEFORE_MS } from "@/lib/energy";
import type { Message, Outlook, SpentTotal, TurnEvent, TurnFailure, TurnState } from "@/types";
import type { DataSource } from "../contract";
import { DataError } from "../errors";
import type { Asking, TurnRequest } from "../types";
import { limitsNow, listedPrice, modelToAsk, onPrices } from "./catalog";
import { asCounted, endedByStory, forConversation, forTurn, heardBy, recording, takenOver, type Recording, type Who } from "./calls";
import { isId, stamp } from "./characters";
import { age, fresh, serverMs } from "./clock";
import { mono } from "./host";
import { countedBefore, learn, learnReasons, readLearned, servedBefore, thoughtFirst } from "./hostModel";
import * as kv from "./kv";
import { glanceAt } from "./forecast";
import { againLesson, countsOf, measuredReplies, replyLesson, thoughtThrough, type ModelRow } from "./learning";
import {
  askedBounded, cancelRun, closeSession, highestCeiling, HOST_WINDOW, NO_USAGE, openSession, promptOf, promptTokens, replay, runTurn, STOPPED_FOR_LENGTH, stream,
  type ModelEvent, type PlainCall, type Usage,
} from "./model";
import { isSaidToCome, lookComing, scheduleIfDue } from "./pass";
import { learnedFor, names, penAsk, readInputs, sessionPrompt, turnPrompt } from "./prompt";
import { moment, readAgain, since, type Moment } from "./rereads";
import { keys } from "./schema";
import { nowHere } from "./spendStore";
import { spentOn } from "./spentHere";
import * as story from "./story";
import * as root from "./turnRoot";
import { ALIVE_MS, BEAT_MS, PAGE, WINDOW, type TurnMode, type TurnRecord, type TurnRoot } from "./turnRoot";

/** A write that ends a turn, refused for a passing reason, is made again this much later, for as
 *  long as the page lives: what arrived is never left unsaid for a slow link. */
const END_RETRY_MS = 5_000;
/** How long the end of a turn waits to know whether the reply it was about is still there. */
const LOOK_MS = 10_000;
/** How often a turn led by another page is looked at when followed: as often as it beats. */
const FOLLOW_EVERY_MS = BEAT_MS;
/** A stop asked of another page waits this long, from the first listing that answered after it
 *  was asked, for a beat of that page to land: a live page beats every twenty seconds at most,
 *  stopped or not, until its end is written. None in a minute, its page is taken for dead, and its
 *  turn taken over, stopped. */
export const STOP_WAIT_MS = ALIVE_MS;
/** How often that wait lists the root: a listing costs a few hundred bytes, and the page sees the
 *  stop a second at most after it took place. */
const STOP_POLL_MS = 1_000;

const notFound = () =>
  new DataError("Conversation not found.", { kind: "not_found", resource: "conversation", status: 404 });
const turnRunning = () => new DataError("A reply is still being written.", { kind: "turn_running", status: 409 });

/** The edition's words for an end the engine names, the kind being what the interface reads. */
const SAID: Record<string, string> = {
  model_empty: "The model gave no reply.",
  model_only_thought: "The model spent its whole answer thinking and wrote nothing.",
  model_thinks_too_long: "The model thought through all the room it can be given and wrote nothing.",
  model_no_credit: "Not enough is left to pay for this reply.",
  nothing_added: "The model added nothing.",
  model_withheld: "The model's answer was withheld.",
};

/** How the host says its filter stopped a reply. */
const FILTERED = "contentFilter";

const kindOf = (error: unknown) => (error as { kind?: unknown } | null)?.kind;
const passing = (error: unknown) => ["network", "conflict", "rate_limited"].includes(kindOf(error) as string);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Deferred<T = void> = { promise: Promise<T>; settle: (value: T) => void };
function deferred<T = void>(): Deferred<T> {
  let settle: (value: T) => void = () => {};
  const promise = new Promise<T>((resolve) => (settle = resolve));
  return { promise, settle };
}

/** The most runs one turn sends: the first, then the one asked again with its greeting folded. */
export const ASKS_PER_TURN_MAX = 2;

/** What a turn may still be asked again with, each once: the greeting folded into its system prompt,
 *  and the ceiling a reply refused for its price is sent, when it was sent a higher one, which no turn is
 *  as it begins. `folded` and `capped`: what the ask under way is already. Its prompt is built only when
 *  it is made. */
type Again = {
  /** The role of the first message of the prompt first sent. */
  firstRole: string | null;
  folded: boolean;
  capped: boolean;
  /** The most tokens of a reply refused for its price. */
  bounded: number;
  build: (folded: boolean) => { system: string; content: string; ceiling: number; stats: PromptStats };
};

/** The end told of a turn whose reply the storage refuses: what was paid for is never lost without a
 *  word. */
function refusedBy(error: unknown): TurnFailure {
  const kind = kindOf(error);
  return {
    kind: typeof kind === "string" ? kind : "network",
    message: error instanceof Error ? error.message : "The storage did not keep this reply.",
  };
}

/** How the reading of a turn ended. */
type Result =
  | { kind: "done"; stop: string | null; usage: Usage; model: string | null }
  /** `atStart`: the host refused the run before saying anything of it. `unread`: what it wrote
   *  could not be read back. `stop`, `usage` and `model`: what the host said at an end with no words. */
  | { kind: "error"; error: DataError; atStart?: true; unread?: true; stop?: string | null; usage?: Usage; model?: string | null }
  | { kind: "stopped" };

/** A turn this page leads, while it leads it. */
type Leading = {
  id: string;
  rec: TurnRecord;
  /** Every whole character of the reply as it came, up to a cut mark. */
  raw: string;
  /** Once nothing more comes: the end held back for a cut mark is shown too. */
  final: boolean;
  /** What a stop keeps: the words shown when it was asked. */
  keep: string | null;
  stopped: boolean;
  /** Another page leads it now, or it ended elsewhere: this page leaves it all. */
  dropped: boolean;
  /** Its end is written, or it was given up before it was sent. */
  finished: boolean;
  /** Gone from the page: its end is written, or it was dropped. */
  done: boolean;
  sent: boolean;
  /** The last run it sent, or the one its root named as it took the turn over. */
  sentRun: string | null;
  /** Any word came from the model, even one the reply loses. */
  wrote: boolean;
  /** Characters of the reply that came, those of a text read back whole counted again as the other
   *  words they are, and how many had when it was last looked at for a repeat. */
  arrived: number;
  looked: number;
  /** What is kept of a reply seen to repeat itself, fixed where it was seen: from then on it has
   *  ended, whatever is asked of it. */
  repeat: RepeatStop | null;
  /** Whether its model has begun to reason: only that, nothing of what it thinks. */
  thinking: boolean;
  /** When it began, by the page's monotonic clock; null for one taken over whose root does not say. */
  began: number | null;
  /** Whether the page had said, as the reply was asked for, that an update of the memory would follow it; null for one taken
   *  over, which another page asked for: what this one says by its end then stands. */
  said: boolean | null;
  /** The run it is moving to, from the moment it asks the root for it. */
  nextRun: string | null;
  session: string | null;
  streamId: string | null;
  /** The model served, as the host said it. */
  model: string | null;
  /** The max tokens the turn sends, null until its prompt is built, the most any turn of its model would be (`highest`), what
   *  its model is counted to read, and how the prompt was built: for the end of the reply. */
  ceiling: number | null;
  highest: number;
  window: number;
  reserve: number;
  stats: PromptStats | null;
  historyLimit: number;
  replyLength: string;
  /** The story the prompt was read from, what the model's replies had taught then, and the ratio
   *  the prompt was counted at: what the reply's count is judged against. */
  story: Message[];
  learned: ModelRow | null;
  ratio: number | null;
  /** How much of its prompt its model was to read again, as far as this page knew when it left. */
  again: number;
  /** What its asks are for, and the line the one under way leaves in Spending; null until one has left. */
  who: Who | null;
  call: Recording | null;
  /** What the readers were shown last: all of it. */
  shown: string;
  /** For more of a reply: the version it continues, which the readers are shown it after. */
  prefix: string;
  /** Taken over from a page that is gone: its run is read back, and its person's message is known
   *  only from the story. */
  resumed: boolean;
  reader: AbortController;
  accepted: Deferred;
  /** Settled once it is gone from the page: its end written, or left to another. */
  ended: Deferred;
  failure: unknown;
  userMessage: Message | null;
  readers: Set<(event: TurnEvent) => void>;
  wake: () => void;
  unhold: () => void;
};

/** A turn as this page begins to lead it, with what it knows of it already. */
const led = (id: string, rec: TurnRecord, known: Partial<Leading> = {}): Leading => ({
  id, rec,
  raw: "", final: false, keep: null, stopped: false, dropped: false, finished: false, done: false, sent: false, sentRun: null,
  wrote: false, arrived: 0, looked: 0, repeat: null, thinking: false, began: null, said: null, nextRun: null,
  session: null, streamId: null, model: null, ceiling: null, highest: Infinity, window: HOST_WINDOW, reserve: 0, stats: null, historyLimit: 0, replyLength: "medium",
  story: [], learned: null, ratio: null, again: 0, who: null, call: null, shown: "", prefix: "", resumed: false, reader: new AbortController(),
  accepted: deferred(), ended: deferred(), failure: null, userMessage: null, readers: new Set(), wake: () => {},
  unhold: root.hold(id, "turn"),
  ...known,
});

/** The turns this page leads, by conversation. */
const leading = new Map<string, Leading>();
/** Turns whose end is written and whose root still names them: their release, made again until it
 *  lands. Until then, `state` tells their end from here. */
const ending = new Map<string, { run_id: string; last: TurnRoot["last"]; unsent: boolean; attempt: Promise<boolean> | null; unhold: () => void }>();
/** Conversations whose turn this page saw end, and what their next turn would read then, worked out
 *  by the first look at how the turn stands after it: carried with that end while the story is the
 *  one it was worked out on, as the server carries it, so that the page asks nothing more for it. And for as long as what it
 *  says of the person's Energy is so, from when it was worked out (`at`). */
const glances = new Map<string, "due" | { revision: number; glance: Outlook["current"] | null; at: Moment }>();

// What was worked out at another price is not told again.
onPrices(() => {
  for (const id of glances.keys()) glances.set(id, "due");
});

/** A glance told again: what of it is so for a while is for that much less. Null once it is about to be so no more. */
function stillSo(glance: Outlook["current"] | null, at: Moment): { glance: Outlook["current"] | null } | null {
  const holds = glance?.energy?.holds;
  if (!glance?.energy || holds === undefined) return { glance };
  const left = holds - since(at);
  return left > RENEWED_BEFORE_MS ? { glance: { ...glance, energy: { ...glance.energy, holds: left } } } : null;
}

/** How many characters at the end of `text` may be the start of a cut mark: held back until more
 *  comes, so that no window ever shows a line the reply will lose. */
function heldTail(text: string, marks: readonly string[]): number {
  let held = 0;
  for (const mark of marks) {
    for (let k = Math.min(mark.length - 1, text.length); k > held; k--) {
      if (mark.startsWith(text.slice(text.length - k))) {
        held = k;
        break;
      }
    }
  }
  return held;
}

/** The words of the reply a window may go by: those kept once it was stopped, all of them once it
 *  ended, else all but what may start a cut. */
const wordsOf = (T: Leading) => T.keep ?? (T.final ? T.raw : T.raw.slice(0, T.raw.length - heldTail(T.raw, T.rec.cut_at)));

/** What a window shows of the words of a turn, wherever it has them from: a reply's without the character's
 *  name at their head, and more of a reply after `existing`, the version it goes on with, as far as it is
 *  sure. `ended`: nothing more comes, and what was held back is shown. */
function shownOf({ mode, names: { char } }: Pick<TurnRecord, "mode" | "names">, existing: string, words: string, ended: boolean): string {
  const said = replyShown(words, char, ended);
  return mode === "continue" ? existing + (continuationShown(existing, said, ended).added ?? "") : said;
}

/** What the readers are shown. */
function displayed(T: Leading): string {
  if (T.repeat !== null) return T.prefix + T.repeat.kept;
  return shownOf(T.rec, T.prefix, wordsOf(T), T.final || T.stopped);
}

/** What these words add to the message, as they would be kept. */
const addedBy = (turn: Pick<TurnRecord, "mode" | "names">, existing: string, words: string) =>
  textAdded(words, existing, turn.mode === "continue", turn.names.char, turn.names.user);

/** What the words of a turn add to the version it goes on with, once that one was rewritten by hand and says
 *  `now`: what they say again of it as it was is left out all the same, and an action is gone on with only
 *  where one is open still. */
function addedSince(T: Leading, now: string, words: string): string {
  const { char, user } = T.rec.names;
  const said = joinContinuation(T.prefix, trimReply(words, char, user)).slice(T.prefix.length);
  const added = joinReply(now, said).slice(now.length);
  return T.repeat === null ? added : stoppedAtRepeat(now, added)?.kept ?? T.repeat.kept;
}

/** The version more of a reply goes on with, as the story holds it now (`story.versionAt`): the one the
 *  turn names, whichever is shown since. Null when it is no longer there, for another turn, and for
 *  one whose root does not say yet what it is written on. */
async function continued(id: string, turn: TurnRecord, asking?: Asking): ReturnType<typeof story.versionAt> {
  const { target, at, index } = turn.base;
  if (turn.mode !== "continue" || target === null || at === null) return null;
  return story.versionAt(id, { id: target, at, index }, turn.reply_id, asking);
}

/** The same for a page that takes the turn over, read again every END_RETRY_MS while the storage does
 *  not answer, as the end is written again: with no version to go by, what the model says again of it
 *  would be taken for more of the reply, shown, and kept for good. */
async function continuedFor(id: string, turn: TurnRecord): ReturnType<typeof story.versionAt> {
  for (;;) {
    try {
      return await continued(id, turn);
    } catch (error) {
      if (!passing(error)) throw error;
      await pause(END_RETRY_MS);
    }
  }
}

/** Seconds since this page's turn began, to a tenth, as the server says them; none when its root
 *  never said. */
const secondsOf = (T: Leading): { seconds?: number } =>
  (T.began === null ? {} : { seconds: pyRound((mono() - T.began) / 1000, 1) });

/** When the beat last read of each turn led elsewhere was written, by this page's monotonic clock:
 *  its seconds count on from there. */
const beats = new Map<string, { run: string; beat: number; at: number }>();

/** Seconds since a turn led elsewhere began: as of its last beat, and those since, counted from when
 *  it was written where the server's time is known, else from when this page first read it. None
 *  when its root does not say. */
function secondsSince(id: string, turn: TurnRecord, updatedAt: string | null): { seconds?: number } {
  if (typeof turn.seconds !== "number") return {};
  let seen = beats.get(id);
  if (!seen || seen.run !== turn.run_id || seen.beat !== turn.beat) {
    seen = { run: turn.run_id, beat: turn.beat, at: mono() - (age(updatedAt) ?? 0) };
    beats.set(id, seen);
  }
  return { seconds: pyRound(turn.seconds + (mono() - seen.at) / 1000, 1) };
}

/** Whether the model of a turn led elsewhere has begun to reason, as its root says or as its words
 *  show. */
const thinks = (turn: TurnRecord) => turn.thinking === true || thoughtFirst(turn.partial);

/** The message a turn writes into: the reply it gives a version, or the new one. Named otherwise until
 *  the message it answers is in the story: the name changing then, a window that read the story before
 *  reads it again, and shows that message over the reply. */
const messageOf = (turn: TurnRecord) => turn.base.target ?? (turn.placed === false ? turn.run_id : turn.reply_id);

/** The story a turn's prompt is made of, as the server's turn reads it: without the reply that
 *  gets a new version, with the line asking for more of the one shown. */
function historyOf(messages: Message[], shape: Pick<TurnShape, "history" | "continue_line">): TurnMessage[] {
  const history: TurnMessage[] = messages.slice(0, shape.history);
  return shape.continue_line ? [...history, { id: "", active_index: 0, meta: {}, ...shape.continue_line }] : history;
}

/** The longest start of `text` that the root carries: PARTIAL_MAX bytes at most, never half a
 *  character. A reply grows at its end only, so this start never moves back. */
function capped(text: string): string {
  if (kv.sizeOf(text) <= root.PARTIAL_MAX) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (kv.sizeOf(text.slice(0, mid)) <= root.PARTIAL_MAX) low = mid;
    else high = mid - 1;
  }
  const code = text.charCodeAt(low - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? low - 1 : low);
}

/** What a window shown `before` is told so that it shows `text`: what follows it, or all of it again
 *  when it does not begin with it; nothing for the same. */
const step = (before: string, text: string): TurnEvent | null =>
  (text === before ? null : text.startsWith(before) ? { delta: text.slice(before.length) } : { text });

/** Hands what is newly shown to whoever follows the turn. */
function tell(T: Leading): void {
  const text = displayed(T);
  const event = step(T.shown, text);
  T.shown = text;
  if (event) for (const reader of T.readers) reader(event);
}

/** Says once to each reader that the model reasons: a person may wait long for a first word. */
function think(T: Leading): void {
  if (T.thinking) return;
  T.thinking = true;
  for (const reader of T.readers) reader({ thinking: true });
}

/** Whether what has come repeats itself, read as it would be kept. If so, what is kept of it is fixed
 *  there, as more of the same could place the repeat elsewhere, and shown in place of what came:
 *  what came before the repeat, with its first time. */
function look(T: Leading): boolean {
  T.looked = T.arrived;
  T.repeat = stoppedAtRepeat(T.prefix, addedBy(T.rec, T.prefix, T.raw));
  if (T.repeat !== null) tell(T);
  return T.repeat !== null;
}

/** The words that came: kept up to the first cut mark, where the reply ends. True once cut. */
function take(T: Leading, event: Extract<ModelEvent, { type: "delta" } | { type: "whole" }>): boolean {
  // A mark may have begun in the pieces before: searched from as far back as the longest could start.
  const longest = Math.max(0, ...T.rec.cut_at.map((mark) => mark.length));
  const from = event.type === "delta" ? Math.max(0, T.raw.length - (longest - 1)) : 0;
  T.raw = event.type === "delta" ? T.raw + event.text : event.text;
  T.arrived += codePoints(event.text);
  let at = -1;
  for (const mark of T.rec.cut_at) {
    const found = T.raw.indexOf(mark, from);
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  if (at >= 0) T.raw = T.raw.slice(0, at);
  if (event.type === "whole") {
    // Read back otherwise than it was shown: shown again whole.
    const text = displayed(T);
    T.shown = text;
    for (const reader of T.readers) reader({ text });
  } else tell(T);
  // Written into the reply, as some models do.
  if (!T.thinking && thoughtFirst(T.raw)) think(T);
  return at >= 0;
}

/** Stops the turn, keeping the words shown, or `keep`: the reading ends, and the host is asked to
 *  stop the run at best, or as soon as it is sent. A reply seen to repeat itself had ended there: a
 *  stop asked since stops nothing. */
function requestStop(T: Leading, keep = wordsOf(T)): void {
  if (T.stopped || T.repeat !== null) return;
  T.keep = keep;
  T.stopped = true;
  // Nothing more comes: a start still held back is shown from now on. Said at once, or whoever begins
  // to follow before the end is written would be given it whole, then again at the end.
  tell(T);
  T.reader.abort();
  if (T.sent && T.session) void cancelRun(T.session, T.rec.run_id);
}

/** Ends the session of a turn that is over, once the line of its call asks the host nothing more. */
function endSession(session: string | null, call: Recording | null): void {
  if (session) void (call?.unasked() ?? Promise.resolve()).then(() => closeSession(session));
}

/** Leaves the turn to whoever now has it: this page writes nothing more of it. */
function leave(T: Leading): void {
  T.dropped = true;
  T.done = true;
  T.ended.settle();
  T.finished = true;
  T.reader.abort();
  if (leading.get(T.id) === T) leading.delete(T.id);
  T.unhold();
  T.accepted.settle();
  T.wake();
  for (const reader of T.readers) reader({ end: true });
  T.readers.clear();
}

/** The beats of the turn, from its claim to its end: the words so far, how long it has run, whether
 *  its model reasons, and the stream once the host names it; a stop asked from elsewhere is listed
 *  beside each. */
async function beating(T: Leading): Promise<void> {
  while (!T.finished && !T.dropped) {
    const partial = capped(wordsOf(T));
    const change: Parameters<typeof root.beat>[2] = { partial, ...secondsOf(T), thinking: T.thinking, placed: T.rec.placed };
    if (T.streamId && T.rec.stream_id !== T.streamId) change.stream_id = T.streamId;
    const asked = T.stopped
      ? null
      : root.stopAsked(T.id, T.rec).then((yes) => {
        if (yes && !T.finished && !T.dropped) requestStop(T);
      });
    const runId = T.rec.run_id;
    let out: Awaited<ReturnType<typeof root.beat>> | "failed";
    try {
      out = await root.beat(T.id, runId, change);
    } catch {
      out = "failed";
    }
    if (asked) await asked;
    if (T.finished || T.dropped) return;
    // The message may have gone into the story while this beat was on its way.
    if (out === "kept" && runId === T.rec.run_id) Object.assign(T.rec, change, { placed: T.rec.placed });
    // Beaten under the run before, once the root names this turn's next one: nothing ended.
    const movedOn = out === "ended" && T.nextRun !== null && runId !== T.nextRun;
    if (!movedOn && (out === "gone" || out === "lost" || out === "ended")) {
      // Nobody will read a run the root no longer names: it is stopped at best. One another page
      // leads now is that page's to read.
      const session = T.session;
      const orphan = out !== "lost";
      leave(T);
      if (orphan) T.call?.ended({ stopped: true, turn: () => root.became(T.id, runId, false) });
      if (orphan && T.sent && session) await cancelRun(session, T.rec.run_id);
      if (out === "gone") endSession(session, T.call);
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, root.beatEvery(kv.sizeOf(partial)));
      function done() {
        clearTimeout(timer);
        T.wake = () => {};
        resolve();
      }
      T.wake = done;
    });
  }
}

/** One release of the root for the end written; the one already on its way is shared. */
function releaseOnce(id: string): Promise<boolean> {
  const owed = ending.get(id);
  if (!owed) return Promise.resolve(true);
  if (owed.attempt) return owed.attempt;
  const attempt = root.release(id, owed.run_id, owed.last, owed.unsent).then(
    (ok) => {
      if (ending.get(id) === owed) {
        ending.delete(id);
        owed.unhold();
      }
      return ok;
    },
    (error: unknown) => {
      owed.attempt = null;
      throw error;
    },
  );
  owed.attempt = attempt;
  return attempt;
}

/** The root released, made again every END_RETRY_MS while it is refused for a passing reason: whether it was by this
 *  page. `unsent`: the call of the turn never left this page, which the host could not say any more once its session is
 *  closed. */
async function releaseUntil(id: string, runId: string, last: TurnRoot["last"], unsent = false): Promise<boolean> {
  const owed = { run_id: runId, last, unsent, attempt: null, unhold: root.hold(id, { release: runId }) };
  ending.get(id)?.unhold();
  ending.set(id, owed);
  for (;;) {
    if (ending.get(id) !== owed) return false;
    try {
      return await releaseOnce(id);
    } catch (error) {
      if (!passing(error)) {
        if (ending.get(id) === owed) {
          ending.delete(id);
          owed.unhold();
        }
        return false;
      }
      await pause(END_RETRY_MS);
    }
  }
}

/** How a turn ended, as its root tells it. `kept`: what came of it is in the story, its version
 *  marked cut short; otherwise the message it left as it was is named. */
const endOf = (rec: TurnRecord, failure: TurnFailure, kept: boolean): NonNullable<TurnRoot["last"]> =>
  ({ ...failure, mode: rec.mode, ...(kept ? {} : { unwritten: rec.base.target ?? rec.base.answering }) });

/** The end of a turn: what arrived written once, the person's message told whether it still
 *  waits and why, then the root released and the session closed. */
async function finish(T: Leading, result: Result, started: number | null, firstAt: number | null): Promise<void> {
  if (T.dropped || T.finished) return;
  T.finished = true;
  if (result.kind !== "stopped") T.final = true;
  // Nothing more comes: what was held back is shown.
  tell(T);
  const words = T.keep ?? T.raw;
  const body = T.repeat !== null ? T.repeat.kept : addedBy(T.rec, T.prefix, words);
  const said = T.repeat !== null || pyStrip(trimReply(words, T.rec.names.char, T.rec.names.user)) !== "";
  const error = result.kind === "error" ? result.error : null;
  // Its line heard how it failed, but for an error of this page's own as it read the reply.
  const letGo = deferred<boolean>();
  const turn = () => root.became(T.id, T.rec.run_id, letGo.promise);
  T.call?.ended({ stopped: result.kind === "stopped", wrote: body !== "", cut: T.repeat !== null, error: error ?? undefined, turn });
  const stop = result.kind === "done" ? result.stop : null;
  const continues = T.rec.mode === "continue";
  // Words the host's filter withheld the rest of: kept, cut short, and why told, as a failure in
  // the stream is told. With none, the engine says it itself. Words that end for any other reason
  // are the reply, whole, as the server keeps them.
  const withheld = result.kind === "done" && body !== "" && stop === FILTERED;
  const end = turnOutcome(
    body, 0, stop, error ? (error.kind ?? "model_error") : withheld ? "model_withheld" : null, T.stopped, continues,
    stripThought(T.raw) !== "", said,
  );
  // What a thinking with no word after it had to itself, when it filled it.
  const filled = end.failure?.kind === "model_only_thought" && result.kind !== "stopped" && result.stop === STOPPED_FOR_LENGTH ? T.ceiling : null;
  let failure: TurnFailure | null = null;
  if (end.failure) {
    // What is left does not pay for the room this model needs: only more of it helps, not another try. Nor does one help that
    // filled all the room there is, which another would be sent again, and take as much.
    const spent = T.rec.capped === true && end.failure.kind === "model_only_thought";
    const kind = spent ? "model_no_credit" : filled !== null && filled >= T.highest ? "model_thinks_too_long" : end.failure.kind;
    const reason = end.failure.reason ?? error?.reason ?? (withheld ? stop ?? undefined : undefined);
    failure = {
      kind, message: (kind === end.failure.kind ? error?.message : null) ?? SAID[kind] ?? kind,
      ...(error?.resource ? { resource: error.resource } : {}),
      ...(reason ? { reason } : {}),
    };
  }
  // The model the host served, which is not always the one asked for: the one asked when it says none.
  const served = (result.kind === "stopped" ? null : result.model) ?? T.model ?? T.rec.model;
  /** What a whole reply teaches the model served, against the model as it is kept then. */
  let lessonOf: ((current: ModelRow) => Partial<ModelRow>) | null = null;
  let reply: story.TurnWrite["reply"] = null;
  if (end.saved === "cut") reply = body ? { body, ending: null, atCeiling: false, sent: null, cut: null } : null;
  else if (end.saved === "whole" && result.kind === "done") {
    const now = mono() / 1000;
    const usage = result.usage;
    const counts = countsOf({ prompt_tokens: usage.input, completion_tokens: usage.output });
    const ending: Record<string, unknown> = {
      perf: turnPerf(started ?? now, firstAt, now, usage.output === null ? null : { completion_tokens: usage.output }, T.raw),
      // What the prompt was built of, unknown to a page that took the turn over and could not read it.
      ...(T.stats ? { context: turnContext(T.stats as Required<PromptStats>, T.reserve, T.historyLimit) } : {}),
    };
    const atCeiling = stop === STOPPED_FOR_LENGTH;
    // What the host counted, the model asked for and the model served: the next replies' counts are
    // judged against those of the same pair. One stopped for repeating itself keeps no count, as it
    // would hold the repeat that is not kept, and teaches nothing: it has no length of its own.
    if (T.repeat === null) {
      ending.usage = { prompt: counts?.[0] ?? null, completion: counts?.[1] ?? null, model_id: T.rec.model, model: served };
    }
    if (T.stats && T.repeat === null) {
      const call = { token_ratio: T.ratio, context_size: T.window };
      const told = {
        estimate: T.stats.used_tokens,
        // A continuation has no length of its own.
        length: continues ? null : T.replyLength,
        visible: T.raw,
        earlier: countedBefore(T.story, { model_id: T.rec.model, model: served }, T.rec.base.target),
      };
      // Whether the host read the story whole does not hang on what was learned before.
      const { cut } = replyLesson(call, T.learned ?? {}, {}, counts, told);
      if (cut) ending.truncated = { ...cut, version: T.rec.base.index, model_id: T.rec.model, model: served };
      // One cut at its ceiling writes that much at least: it teaches a length longer than was known, never a shorter one.
      const shorter = (current: ModelRow) => atCeiling && (counts?.[1] ?? 0) < ((measuredReplies(current) as Record<string, number | null>)[T.replyLength] ?? 0);
      const again = againLesson(usage, listedPrice(served), T.again);
      lessonOf = (current) => ({ ...replyLesson(call, T.learned ?? {}, current, counts, shorter(current) ? { ...told, length: null } : told).sets, ...again });
    }
    reply = {
      body, ending, atCeiling, sent: atCeiling ? T.ceiling : null,
      cut: atCeiling ? { mode: "auto", length: T.replyLength, thought: 0, model_id: T.rec.model } : null,
      repeated: T.repeat && { model_id: T.rec.model, sent: T.repeat.sent },
    };
  }
  // However the turn ends, a model that showed reasoning is learned to, so that its next ceiling
  // leaves room for it; a whole reply teaches the rest. Shown by the host's word or by the reply's
  // own (`T.thinking`), by a count, which an older platform gives only of a plain stream, or by a room
  // that ran out before a word. Written while the reply is, and waited for before the turn is let go,
  // so that the next turn reads it.
  const thought = T.thinking || (result.kind !== "stopped" && (result.usage?.reasoning ?? 0) > 0)
    || end.failure?.kind === "model_only_thought";
  const lesson = lessonOf;
  const reasoned = (current: ModelRow): Partial<ModelRow> => ({ reasons: 1, ...(filled === null ? {} : thoughtThrough(current, filled)) });
  // The model the next turn is built for: the one served, when this reply is kept with its count,
  // which names it. With none kept, or one cut short or stopped for repeating itself, it is the one
  // an earlier reply names, and never the version this one is written over, whose count goes with it.
  const left = reply === null ? T.story : T.story.filter((m) => m.id !== T.rec.base.target);
  const next = reply?.ending?.usage ? served : servedBefore(left, T.rec.model);
  const taught = Promise.all([
    lesson || thought
      ? learn(served, (current) => {
        const showed = thought ? reasoned(current) : {};
        return { ...showed, ...(lesson ? lesson({ ...current, ...showed }) : {}) };
      })
      : null,
    // Untaught, the next turn would be sent the room the thinking filled.
    thought && next !== served ? learn(next, reasoned) : null,
  ]);
  const answering = T.rec.base.answering;
  let answered = true;
  let gone = false;
  let kept = reply !== null;
  const target = T.rec.base.target;
  if (target !== null && T.rec.base.at !== null && reply !== null) {
    if (failure !== null) await root.telling(T.id, T.rec.run_id, endOf(T.rec, failure, kept)).catch(() => false);
    const w: story.VersionWrite = {
      key: T.rec.reply_id, target: { id: target, at: T.rec.base.at, index: T.rec.base.index }, continues, reply, now: stamp(),
      ...(continues ? { rewritten: { from: T.prefix, body: (now: string) => addedSince(T, now, words) } } : {}),
    };
    for (;;) {
      try {
        answered = (await story.writeVersion(T.id, w)).there;
        break;
      } catch (e) {
        if (passing(e)) {
          await pause(END_RETRY_MS);
          continue;
        }
        if (kindOf(e) === "not_found") gone = true;
        else failure = refusedBy(e);
        kept = false;
        break;
      }
    }
  } else if (target !== null && T.rec.base.at !== null && failure !== null) {
    // Nothing to write over it: only looked for. Told when the store does not say, or not in time.
    answered = await story.holds(T.id, { id: target, at: T.rec.base.at }, { within: LOOK_MS }).catch(() => true);
  } else if (answering !== null && T.rec.base.answering_at !== null) {
    const w: story.TurnWrite = {
      key: T.rec.reply_id,
      answering: { id: answering, at: T.rec.base.answering_at, unanswered: end.unanswered === "failure" ? failure : null },
      reply, now: stamp(),
    };
    // Cut by a failure: the end said in the root first, for a page that finds the reply written and
    // the turn not let go. At best: the reply matters more than its reason.
    if (reply !== null && failure !== null) {
      await root.telling(T.id, T.rec.run_id, endOf(T.rec, failure, kept)).catch(() => false);
    }
    let refused: unknown = null;
    for (;;) {
      try {
        answered = (await story.writeTurn(T.id, w)).answered;
        break;
      } catch (e) {
        if (passing(e)) {
          await pause(END_RETRY_MS);
          continue;
        }
        if (kindOf(e) === "not_found") gone = true;
        else refused = e;
        break;
      }
    }
    if (refused !== null) {
      // Whatever the model did.
      failure = refusedBy(refused);
      kept = false;
      if (reply !== null) {
        // The mark alone is far smaller than the reply, and may still fit.
        await story.writeTurn(T.id, { ...w, answering: { ...w.answering!, unanswered: failure }, reply: null }).catch(() => {});
      }
    }
  }
  // An end is told only while the message it answers, or the reply it was to write over, is still in
  // the story: otherwise trying again would ask for a reply to another.
  const last = failure && !gone && answered ? endOf(T.rec, failure, kept) : null;
  await taught;
  // A whole reply kept: the memory may be due a pass, from the page that wrote it, as the server
  // looks after every whole reply. Said from now, for whoever works out what the next reply will take.
  const comes = T.said ?? isSaidToCome(T.id);
  const look = end.saved === "whole" && reply !== null && failure === null && !gone && answered ? lookComing(T.id, comes) : null;
  // The end is written: the turn leaves the page, and its release takes its place in the same step.
  const released = releaseUntil(T.id, T.rec.run_id, last, T.sentRun !== T.rec.run_id).then(letGo.settle);
  glances.set(T.id, "due");
  T.done = true;
  T.ended.settle();
  if (leading.get(T.id) === T) leading.delete(T.id);
  T.unhold();
  T.wake();
  for (const reader of T.readers) reader({ end: true });
  T.readers.clear();
  await released;
  endSession(T.session, T.call);
  if (look) scheduleIfDue(T.id, comes, look);
}

/** The reply read as it comes, the run being sent once. `again`: what it may be asked again with,
 *  when nothing of it was written. */
async function reading(T: Leading, system: string, content: string, again: Again | null): Promise<void> {
  if (T.dropped) return;
  if (T.stopped) return finish(T, { kind: "stopped" }, null, null);
  T.sent = true;
  T.sentRun = T.rec.run_id;
  T.call = recording(T.who!, { id: T.rec.run_id, model: T.rec.model, session: T.session, ...T.rec.asked! });
  T.again = readAgain(servedBefore(T.story, T.rec.model), promptOf({ system, content }), T.ratio ?? 1).tokens;
  const events = runTurn({
    session: T.session, runId: T.rec.run_id, system, content, model: T.rec.model, maxTokens: T.ceiling!,
    signal: T.reader.signal, mark: keys.turn(T.id), reasons: T.learned?.reasons === 1,
  });
  return consume(T, heardBy(T.call, events), again);
}

/** The reading of a run ends here, before the host has: it is asked to stop it, at best. */
function cutOff(T: Leading): void {
  T.reader.abort();
  if (T.session) void cancelRun(T.session, T.rec.run_id);
}

/** How the reading of a reply stopped for repeating itself ended: neither cut short by anyone nor at
 *  its ceiling, whatever the host says of it. */
const atItsRepeat = (T: Leading, result: Result | null): Result => ({
  kind: "done", stop: null, model: T.model,
  usage: (result !== null && result.kind !== "stopped" ? result.usage : undefined) ?? NO_USAGE,
});

/** The reply as its events come, then its end. It is looked at for a repeat each time enough of it
 *  has come, and once more when it all came. */
async function consume(T: Leading, events: AsyncGenerator<ModelEvent>, again: Again | null): Promise<void> {
  const started = mono() / 1000;
  let firstAt: number | null = null;
  let result: Result | null = null;
  try {
    for await (const event of events) {
      if (T.dropped) return;
      if (event.type === "meta") {
        if (event.model) T.model = event.model;
        if (event.streamId && event.streamId !== T.streamId) {
          T.streamId = event.streamId;
          // Kept in the root at once: a window opened again reads the turn back from it.
          T.wake();
        }
        if (event.thinking) think(T);
      } else if (event.type === "delta" || event.type === "whole") {
        if (event.text) T.wrote = true;
        if (firstAt === null && event.text) firstAt = mono() / 1000;
        if (take(T, event)) {
          // The model wrote the person's next line: the reply ends there, and the run is stopped.
          result = { kind: "done", stop: "stop_sequence", usage: NO_USAGE, model: T.model };
          cutOff(T);
          break;
        }
        if (!T.stopped && T.arrived - T.looked >= REPEAT_CHECK_CHARS && look(T)) {
          // More of the same would be paid for up to the ceiling.
          cutOff(T);
          break;
        }
      } else if (event.type === "done") result = { kind: "done", stop: event.stop, usage: event.usage, model: event.model ?? T.model };
      else {
        result = {
          kind: "error", error: event.error, ...(event.atStart ? { atStart: true as const } : {}),
          ...(event.unread ? { unread: true as const } : {}),
          stop: event.stop ?? null, ...(event.usage ? { usage: event.usage } : {}), ...(event.model ? { model: event.model } : {}),
        };
      }
    }
  } catch (error) {
    result = { kind: "error", error: error instanceof DataError ? error : new DataError("The model's answer stopped coming.", { kind: "model_connection_lost", cause: error }) };
  }
  if (T.dropped) return;
  // What came since the last look, once it all came. A failure cut it short before it was seen; but a
  // run taken over may end cancelled because the page that is gone had seen its repeat: looked for
  // whatever the host says, before that end is judged.
  if (T.repeat === null && !T.stopped && T.arrived > T.looked && (result?.kind === "done" || T.resumed)) look(T);
  if (T.repeat !== null) result = atItsRepeat(T, result);
  const next = again && !T.stopped && result !== null ? nextAsk(T, result, again) : null;
  if (next) {
    T.call?.ended();
    return askOver(T, next);
  }
  await finish(T, T.stopped ? { kind: "stopped" } : result ?? { kind: "error", error: new DataError("The model's answer stopped coming.", { kind: "model_connection_lost" }) }, started, firstAt);
}

/** Whether the server would ask once more: nothing written, and the model silent without saying
 *  why, or its stream refusing the prompt. A run refused at its start is the server's refusal with
 *  a status, which it never asks again; one known failed by its status alone may have written what
 *  was never read back, and is not asked again either. */
function unanswered(T: Leading, result: Result, firstRole: string | null): boolean {
  const silent = result.kind === "done" && whyUnwritten("", result.usage.reasoning ?? 0, result.stop) === null;
  const refused = result.kind === "error" && result.error.kind === "model_error" && !result.atStart && !result.unread;
  return foldAgain(false, T.wrote, T.rec.mode === "continue", T.stopped, silent, refused, firstRole);
}

/** What the turn is asked again with, once nothing of it was written, or null: under a ceiling, when
 *  what it was sent was refused for its price; else folded, as the server asks it again. */
function nextAsk(T: Leading, result: Result, again: Again): Again | null {
  const kind = result.kind === "error" && !result.unread ? result.error.kind : undefined;
  if (!again.capped && askedBounded(kind, T.wrote, T.ceiling!, again.bounded)) return { ...again, capped: true };
  return !again.folded && unanswered(T, result, again.firstRole) ? { ...again, folded: true } : null;
}

/** The turn asked again: a session for its prompt and a run of its own, kept in the root before it
 *  goes, as the first was, so that a page taking it over reads back this one. */
async function askOver(T: Leading, again: Again): Promise<void> {
  const next = again.build(again.folded);
  if (again.capped) next.ceiling = again.bounded;
  const before = T.session;
  const runId = kv.id32();
  T.nextRun = runId;
  let session: string | null;
  try {
    session = await openSession(next.system, keys.turn(T.id));
  } catch (error) {
    T.nextRun = null;
    return finish(T, { kind: "error", error: asError(error) }, null, null);
  }
  if (T.dropped || T.finished) {
    if (session) void closeSession(session);
    return;
  }
  T.session = session;
  T.streamId = null;
  T.sent = false;
  Object.assign(T, { ceiling: next.ceiling, stats: next.stats });
  const out = await keepSession(T, session, { run_id: runId, stream_id: null, capped: again.capped && T.learned?.reasons === 1 });
  if (before) void closeSession(before);
  if (T.dropped || T.finished) return;
  if (out === "kept") return reading(T, next.system, next.content, again);
  T.nextRun = null;
  if (out === "full") return finish(T, { kind: "error", error: new DataError("The storage is full.", { kind: "storage_full" }) }, null, null);
  if (typeof out === "object") return finish(T, { kind: "error", error: asError(out.failed) }, null, null);
  leave(T);
  if (session) void closeSession(session);
}

/** The session kept in the root, with what the reply is written on and what is asked of it: tried three
 *  times. */
async function keepSession(
  T: Leading, session: string | null, more: Pick<Parameters<typeof root.beat>[2], "run_id" | "stream_id" | "capped"> = {},
): Promise<"kept" | "lost" | "ended" | "gone" | "full" | { failed: unknown }> {
  let error: unknown = null;
  const estimate = T.stats!.used_tokens;
  const asked = { ...nowHere(), attempt: T.rec.asked ? T.rec.asked.attempt + 1 : 0, tokens_in: asCounted(estimate, T.learned), ceiling: T.ceiling!, estimate };
  for (let i = 0; i < 3; i++) {
    try {
      const change = { session, base: T.rec.base, names: T.rec.names, cut_at: T.rec.cut_at, asked, ...more };
      const out = await root.beat(T.id, T.rec.run_id, change);
      if (out === "kept") Object.assign(T.rec, change);
      return out;
    } catch (e) {
      error = e;
      if (i < 2) await pause(END_RETRY_MS);
    }
  }
  return { failed: error };
}

const asError = (error: unknown) =>
  error instanceof DataError ? error : new DataError("The model's answer stopped coming.", { kind: "model_connection_lost", cause: error });

/** The person's message, or the message they sent before under this client id, read again. */
async function sentBefore(id: string, clientId: string): Promise<Message | null> {
  const got = await story.read(id, undefined, { listed: true });
  return got?.messages.find((m) => m.meta.client_id === clientId) ?? null;
}

/** The turn taken in the root. A conversation whose root is missing, from before turns had one or
 *  left so by damage, has it mended first, and the claim waits for it. */
async function takeTurn(id: string, record: TurnRecord): ReturnType<typeof root.claim> {
  try {
    return await root.claim(id, record);
  } catch (error) {
    if (kindOf(error) !== "not_found" || !(await kv.exists(keys.story(id)))) throw error;
  }
  await root.seed(id);
  return root.claim(id, record);
}

/** Takeovers on their way, by conversation: one at a time in a page, settled once the turn is led
 *  here or was not taken. */
const resuming = new Map<string, Promise<void>>();

/** Takes over the turn `seen`, whose page is gone, unless this page already leads or takes it.
 *  `updatedAt`: when its root was last written. `stopped`: taken over to be stopped, with the words
 *  its root carried. */
function resume(id: string, seen: TurnRecord, updatedAt: string | null, stopped = false): Promise<void> {
  const local = leading.get(id);
  if (local && !local.done) return Promise.resolve();
  const already = resuming.get(id);
  if (already) return already;
  // Held from now: this page's own turn is not taken for gone while it is taken over.
  const unhold = root.hold(id, "resume");
  // Counted from its last beat, before this page's own follow it.
  const { seconds } = secondsSince(id, seen, updatedAt);
  const began = seconds === undefined ? null : mono() - seconds * 1000;
  const taking = takeBack(id, seen, stopped, began, serverMs(updatedAt)).catch(() => {}).finally(() => {
    resuming.delete(id);
    unhold();
  });
  resuming.set(id, taking);
  return taking;
}

/** The turn taken over in the root, then read back from what its root carried: never sent again. `alive`: the
 *  host's time when that root was last written by the page that went. */
async function takeBack(id: string, seen: TurnRecord, stopped: boolean, began: number | null, alive: number | null): Promise<void> {
  const rec = await root.takeOver(id, seen);
  if (!rec) return;
  // `stopped`: its call is ended there and then, whatever came of it.
  const done = (last: TurnRoot["last"] = null, call: Recording | null = null, stopped = false) => {
    const released = releaseUntil(id, rec.run_id, last);
    if (stopped) call?.ended({ stopped, turn: () => root.became(id, rec.run_id, released) });
    endSession(rec.session, call);
  };
  // Nothing says what the reply is written on until the session is kept: the page went before it
  // sent anything, and the person's message, if it got in, still waits for its reply.
  if (rec.base.answering === null && rec.base.target === null) return done();
  // First the version that more of a reply goes on with, for as long as it takes to have it: alone, as
  // the rest of what the turn read may not be had. The root is not beaten meanwhile: a window that can
  // read the story may take the turn over in its turn.
  let before: Awaited<ReturnType<typeof continued>>;
  try {
    before = await continuedFor(id, rec);
  } catch (error) {
    // Refused for good, as the end of the turn would be: nothing is added to the reply, and no more
    // is paid for it.
    if (rec.session) void cancelRun(rec.session, rec.run_id);
    return done(endOf(rec, refusedBy(error), false), takenOver(forTurn(id, rec, null), rec, alive), true);
  }
  let inputs: Awaited<ReturnType<typeof readInputs>> | null = null;
  try {
    inputs = await readInputs(id);
  } catch (error) {
    if (kindOf(error) === "not_found") return done(null, takenOver(forTurn(id, rec, null), rec, alive), true);
    // Read back all the same: the end is written once whatever, by its key.
  }
  const call = takenOver(forTurn(id, rec, inputs), rec, alive);
  // Written already by the page that led it, which went before it let the turn go: let go with the
  // end that page said beside the turn, and nothing read back from the host.
  if (before?.written
    || (inputs && (inputs.story.recent.some((r) => r.k === rec.reply_id) || inputs.messages.some((m) => m.id === rec.reply_id)))) {
    const told = await root.read(id).catch(() => null);
    const last = told?.root.turn?.run_id === rec.run_id ? told.root.last : null;
    if (call) endedByStory(call, rec, inputs?.messages.find((m) => m.id === (rec.base.target ?? rec.reply_id)), last);
    return done(last, call);
  }
  const T = led(id, { ...rec }, {
    raw: rec.partial, sent: true, sentRun: rec.run_id, wrote: rec.partial !== "", arrived: codePoints(rec.partial), thinking: thinks(rec), began,
    // That version gone from the story, the end finds nothing to write in.
    session: rec.session, streamId: rec.stream_id, resumed: true, prefix: before?.text ?? "", call,
  });
  if (inputs) {
    try {
      // The prompt again, from the story as it is now: how the reply ends is told as the page that
      // sent it would have. A reply is written only while the message it answers, or the reply it
      // writes into, is the last, so the story that gets it is the one its prompt was built of, but for a message
      // or a fact changed since: what that prompt was estimated at is as its root says it.
      const shape = turnShape(inputs.messages as TurnMessage[], rec.mode, "", rec.client_id, "say");
      // Read as the page that sent it read it: what was learned is written before a turn is let go.
      const { learned } = await learnedFor(inputs.messages, rec.model);
      const limits = limitsNow(rec.model);
      const prompt = turnPrompt(
        inputs, "refused" in shape || rec.mode === "send" ? inputs.messages : historyOf(inputs.messages, shape) as Message[], limits, learned,
        { continuing: rec.mode === "continue" },
      );
      const { stats } = prompt.payload;
      Object.assign(T, {
        ceiling: rec.asked?.ceiling ?? prompt.sent, highest: highestCeiling(limits), window: limits.window, reserve: prompt.reserve,
        stats: { ...stats, used_tokens: rec.asked?.estimate ?? stats.used_tokens },
        historyLimit: prompt.way.history_limit, replyLength: prompt.way.reply_length,
        story: inputs.messages, learned, ratio: prompt.ratio,
      });
    } catch {
      // The end is told without it.
    }
  }
  // What the root carried is what every window was shown: the reply goes on from there, or had ended
  // there when it repeats itself, which no window showed.
  if (!look(T)) T.shown = displayed(T);
  leading.set(id, T);
  T.accepted.settle();
  if (T.repeat !== null) {
    // Its page may have gone before it stopped the run.
    cutOff(T);
    return void finish(T, atItsRepeat(T, null), null, null);
  }
  // Stopped, here or by a stop asked while its page was gone: it ends with the words every window
  // was shown, and its run is cancelled.
  if (stopped || (await root.stopAsked(id, rec))) requestStop(T, rec.partial);
  void beating(T);
  const events = replay({
    session: T.session, runId: T.rec.run_id, streamId: T.streamId, after: T.raw, signal: T.reader.signal, resumed: true,
  });
  void consume(T, call ? heardBy(call, events) : events, null);
}

async function start(request: TurnRequest): Promise<{ user_message: Message | null }> {
  const id = request.conversation_id;
  if (typeof id !== "string" || !isId(id)) throw notFound();
  const mode: TurnMode = request.mode === "regenerate" || request.mode === "continue" ? request.mode : "send";
  const clientId = request.client_id ?? null;
  const content = typeof request.content === "string" ? request.content : "";
  const messageMode = request.message_mode ?? "say";
  if (mode === "send") {
    // An empty message is refused before the turn is taken, as nothing of the story is needed for it.
    const early = turnShape([], "send", content, clientId, messageMode);
    if ("refused" in early) throw new DataError(early.refused.message, { kind: early.refused.kind, status: 400 });
  }

  const local = leading.get(id);
  if (local && !local.done) {
    if (!joinsTurn(local.rec.mode, local.rec.client_id, mode, clientId)) throw turnRunning();
    if (local.resumed) {
      if (mode !== "send") return { user_message: null };
      // Taken over from the page that added it: the message is given once it is in the story.
      const message = await sentBefore(id, clientId!).catch(() => null);
      if (!message) throw turnRunning();
      return { user_message: message };
    }
    await local.accepted.promise;
    if (local.failure) throw local.failure;
    // Given back while it is in the story: another window may have cut it away while the turn runs
    // (a cut whose stop did not land goes on all the same), and a message said kept that is not
    // would lose the person's words. Read only for a turn asked again.
    if (local.userMessage) {
      const got = await story.read(id, undefined, { listed: true }).catch(() => null);
      if (!got?.messages.some((m) => m.id === local.userMessage!.id)) {
        if (mode === "send") throw turnRunning();
        return { user_message: null };
      }
    }
    return { user_message: local.userMessage };
  }
  // Before the turn is taken: with no model to ask, nothing of it is.
  const model = modelToAsk();
  const T = led(id, {
    client_id: clientId, mode, reply_id: kv.id32(),
    base: { target: null, at: null, index: 0, answering: null, answering_at: null },
    session: null, run_id: kv.id32(), stream_id: null, model, names: { char: "", user: "" }, cut_at: [],
    partial: "", seconds: 0, thinking: false, placed: mode !== "send", beat: 0, page: PAGE, window: WINDOW(),
  }, { began: mono(), said: isSaidToCome(id) });
  // In the page before anything is awaited: the same message asked again meanwhile joins it.
  leading.set(id, T);
  /** Over before it was taken: nothing of it was written. */
  const unclaimed = (failure: unknown, message: Message | null = null) => {
    T.failure = failure;
    T.userMessage = message;
    T.finished = true;
    T.done = true;
    T.ended.settle();
    if (leading.get(id) === T) leading.delete(id);
    T.unhold();
    T.accepted.settle();
  };
  /** Given up before anything was sent: the turn leaves the page and the root, with no end to tell. */
  const abandon = (session: Promise<string | null> | null) => {
    T.finished = true;
    T.done = true;
    T.ended.settle();
    if (leading.get(id) === T) leading.delete(id);
    T.unhold();
    T.wake();
    T.accepted.settle();
    // The session last: whoever finds the root naming this turn still asks the host whether it had its call.
    const released = releaseUntil(id, T.rec.run_id, null, session !== null);
    void session?.then((s) => {
      if (s) void released.then(() => closeSession(s));
    }, () => {});
  };

  let claimed;
  try {
    // A release still owed goes first: the root names the turn ended here until it lands.
    if (ending.has(id)) await releaseOnce(id);
    claimed = await takeTurn(id, T.rec);
  } catch (error) {
    unclaimed(error);
    // A claim whose answer was lost may have taken: given back at best, which does nothing when it
    // did not.
    void root.release(id, T.rec.run_id, null).catch(() => {});
    throw error;
  }
  if (!claimed.claimed) {
    const running = claimed.running;
    // This ask holds nothing of the turn it found: its own hold would keep a turn of this page that
    // nothing here leads (a claim whose answer and release were lost) from ever looking gone.
    T.unhold();
    const line = await kv.listed(keys.turn(id)).catch(() => null);
    const dead = line !== null && (await root.gone(id, running, line.updated_at));
    if (!dead && joinsTurn(running.mode, running.client_id, mode, clientId)) {
      // A new version, or more of a reply, asked again: it is the one being written.
      if (mode !== "send") {
        unclaimed(null);
        return { user_message: null };
      }
      // The same message asked again while another page writes its reply: given back once it is in
      // the story, refused otherwise, and the page keeps its draft.
      const message = await sentBefore(id, clientId!).catch(() => null);
      if (message) {
        unclaimed(null, message);
        return { user_message: message };
      }
    }
    unclaimed(turnRunning());
    // The turn of a page that is gone is taken over, and this ask refused all the same: the person
    // sees the reply come back, and asks again once it is written. Only once this ask has left the
    // page, or the takeover would find it leading.
    if (dead) void resume(id, running, line.updated_at);
    throw T.failure;
  }
  // It beats from its claim on: a page slow to prepare its turn does not look dead.
  void beating(T);

  let session: Promise<string | null> | null = null;
  let sessionError: unknown = null;
  let kept: Promise<Awaited<ReturnType<typeof keepSession>> | null> = Promise.resolve(null);
  let system = "";
  let turnContent = "";
  let again: Again | null = null;
  try {
    // Read once the turn is taken: nothing another page sends can come between. What the model
    // asked for was taught is read with it.
    const guess = readLearned(T.rec.model);
    const inputs = await readInputs(id);
    const messages = inputs.messages;
    const shape = turnShape(messages as TurnMessage[], mode, content, clientId, messageMode);
    if ("refused" in shape) throw new DataError(shape.refused.message, { kind: shape.refused.kind, status: 400 });
    if (shape.joins !== null) {
      // Sent before, and answered or followed since: given back, with no turn.
      abandon(null);
      return { user_message: messages.find((m) => m.id === shape.joins) ?? null };
    }
    const at = inputs.story.last_position + 1;
    const now = stamp();
    const added: Message | null = shape.adds
      ? story.shown({
        id: kv.id32(), role: "user", variants: [shape.adds.content], active_index: 0, position: at,
        meta: shape.adds.meta, created_at: now,
      }, id)
      : null;
    const answering = added ?? messages.find((m) => m.id === shape.answering) ?? null;
    const target = shape.target === null ? null : messages.find((m) => m.id === shape.target)!;
    const history = added ? [...messages, added] : (historyOf(messages, shape) as Message[]);
    const who = names(inputs);
    const { learned } = await learnedFor(messages, T.rec.model, guess);
    const limits = limitsNow(T.rec.model);
    const prompt = turnPrompt(inputs, history, limits, learned, { continuing: mode === "continue" });
    ({ system, content: turnContent } = sessionPrompt(prompt.payload, who));
    Object.assign(T, {
      ceiling: prompt.sent, highest: highestCeiling(limits), window: limits.window, reserve: prompt.reserve, stats: prompt.payload.stats,
      historyLimit: prompt.way.history_limit, replyLength: prompt.way.reply_length,
      story: messages, learned, ratio: prompt.ratio,
    });
    T.rec.base = target
      ? { target: target.id, at: target.position, index: shape.index, answering: null, answering_at: null }
      : { ...T.rec.base, answering: answering!.id, answering_at: answering!.position };
    // More of a reply: shown after the version it continues, as the server shows it.
    if (mode === "continue" && target) {
      T.prefix = target.content;
      T.shown = T.prefix;
    }
    // Followed before it was known which message it writes into: whoever asks again is told.
    if (target) for (const reader of [...T.readers]) reader({ end: true });
    T.rec.names = who;
    T.rec.cut_at = prompt.payload.stop;
    T.who = forTurn(id, T.rec, inputs, titleGiven(inputs.story.title, shape.title));
    again = {
      firstRole: prompt.payload.messages[0]?.role ?? null, folded: false, capped: false, bounded: prompt.bounded,
      build: (folded) => {
        const { payload, sent } = turnPrompt(inputs, history, limits, learned, { fold: folded, continuing: mode === "continue" });
        return { ...sessionPrompt(payload, who), ceiling: sent, stats: payload.stats };
      },
    };
    // The session opened and kept in the root while the message is added: the turn goes only once
    // both are done, so that a page taking it over can always read it back.
    session = openSession(system, keys.turn(id));
    kept = session.then(
      (s) => {
        T.session = s;
        return keepSession(T, s);
      },
      (error: unknown) => {
        sessionError = error;
        return null;
      },
    );
    if (added) {
      T.userMessage = await story.append(id, story.stored(added), clientId ?? added.id, {
        at, after: story.newest(inputs.story), title: shape.title, now,
      });
    } else if (answering) {
      // Sent before under this client id and still the last: it waits for its reply again.
      await story.writeTurn(id, {
        key: T.rec.reply_id, answering: { id: answering.id, at: answering.position, unanswered: true }, reply: null,
        mustBeLast: true, now,
      });
      T.userMessage = { ...answering, meta: { ...answering.meta, unanswered: true } };
    }
    if (mode === "send") {
      // Told with the next beat, at the latest the one that names the stream; whoever follows it here
      // is told to ask again.
      T.rec.placed = true;
      for (const reader of [...T.readers]) reader({ end: true });
    }
    // A version is written into the reply the turn read: nothing is written before its end.
  } catch (error) {
    T.failure = error;
    abandon(session);
    throw error;
  }
  T.accepted.settle();

  void (async () => {
    const out = await kept;
    if (T.dropped || T.finished) return;
    if (sessionError !== null) return finish(T, { kind: "error", error: asError(sessionError) }, null, null);
    if (out === "lost" || out === "ended" || out === "gone") {
      // Taken, or the story went, while it was prepared: nothing is sent.
      const s = T.session;
      leave(T);
      if (s) void closeSession(s);
      return;
    }
    // The storage refuses the root its session: nothing is sent, as nobody could read it back.
    if (out === "full") return finish(T, { kind: "error", error: new DataError("The storage is full.", { kind: "storage_full" }) }, null, null);
    if (out !== null && typeof out === "object") return finish(T, { kind: "error", error: asError(out.failed) }, null, null);
    await reading(T, system, turnContent, again);
  })();
  return { user_message: T.userMessage };
}

/** What a turn led elsewhere shows of the words its root carries, as the window that writes it shows
 *  them: after the version it continues for more of a reply. A root that holds a repeat already
 *  shows what will be kept of it, as its page may be gone before it wrote that. */
async function shownBy(id: string, turn: TurnRecord, asking?: Asking): Promise<(now: TurnRecord) => string> {
  const before = await continued(id, turn, asking);
  const existing = before?.text ?? "";
  return (now) => {
    // Its end is written, and its page has yet to let it go: what it added is in that text.
    if (before?.written) return existing;
    const repeat = stoppedAtRepeat(existing, addedBy(now, existing, now.partial));
    return repeat ? existing + repeat.kept : shownOf(now, existing, now.partial, false);
  };
}

/** The root as fresh as a read, for a listing when it has not changed, then its date listed after
 *  it: never older than the value. */
async function rootNow(id: string, asking?: Asking): Promise<{ root: TurnRoot; etag: string; updatedAt: string | null } | null> {
  const got = await kv.readListed<TurnRoot>(keys.turn(id), asking);
  if (!got) return null;
  const line = await kv.listed(keys.turn(id), asking);
  return { root: root.sound(got.value), etag: got.etag, updatedAt: line ? line.updated_at : null };
}

/** A turn led by another page, followed by its root: a listing at each beat, the root read again
 *  only when its listing moved, one read at a time. It ends when the turn ends or changes, or once
 *  its page is gone: the next look at the turn takes it over. */
async function followRoot(id: string, onEvent: (event: TurnEvent) => void, signal?: AbortSignal): Promise<void> {
  const got = await rootNow(id);
  let seen = got?.root.turn;
  if (!got || !seen || (await root.gone(id, seen, got.updatedAt))) {
    onEvent({ end: true });
    return;
  }
  const textOf = await shownBy(id, seen);
  let shown = textOf(seen);
  let etag = got.etag;
  onEvent({ text: shown });
  let thinking = thinks(seen);
  if (thinking) onEvent({ thinking: true });
  while (!signal?.aborted) {
    await pause(FOLLOW_EVERY_MS);
    if (signal?.aborted) return;
    const line = await kv.listed(keys.turn(id));
    if (!line || line.metadata.run !== seen.run_id) break;
    if (line.etag === etag) {
      // Unchanged since it was read: its date says whether its page still lives.
      if (await root.gone(id, seen, line.updated_at)) break;
      continue;
    }
    const now = await kv.read<TurnRoot>(keys.turn(id));
    const turn = now && root.sound(now.value).turn;
    // Its root says only now which message it writes into: whoever asks again is told that message.
    if (!now || !turn || turn.run_id !== seen.run_id || messageOf(turn) !== messageOf(seen)) break;
    etag = now.etag;
    seen = turn;
    const text = textOf(turn);
    const event = step(shown, text);
    if (event) onEvent(event);
    shown = text;
    if (!thinking && thinks(turn)) {
      thinking = true;
      onEvent({ thinking: true });
    }
  }
  if (!signal?.aborted) {
    glances.set(id, "due");
    onEvent({ end: true });
  }
}

async function follow(id: string, onEvent: (event: TurnEvent) => void, signal?: AbortSignal): Promise<void> {
  // A takeover on its way: followed here once it leads the turn.
  await resuming.get(id);
  const T = leading.get(id);
  if (!T || T.done) return followRoot(id, onEvent, signal);
  if (signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const reader = (event: TurnEvent) => {
      onEvent(event);
      if ("end" in event) over();
    };
    function over() {
      T!.readers.delete(reader);
      signal?.removeEventListener("abort", over);
      resolve();
    }
    signal?.addEventListener("abort", over, { once: true });
    T.readers.add(reader);
    onEvent({ text: displayed(T) });
    if (T.thinking) onEvent({ thinking: true });
  });
}

/** What its conversation has cost, beside the end of a turn, when this page can say so. */
async function spentOf(id: string): Promise<{ spent?: SpentTotal }> {
  const spent = await spentOn(id);
  return spent ? { spent } : {};
}

/** How the turn stands, as `standing` says it. Once a turn this page saw has ended, what the next
 *  would read and what the conversation has cost come with it, as the server says them. */
async function state(id: string, asking?: Asking): Promise<TurnState> {
  const got = await standing(id, asking);
  if (got.running) return got;
  const noted = glances.get(id);
  if (noted === undefined || got.revision === null) return got;
  if (noted !== "due") {
    if (noted.revision !== got.revision) {
      // The story moved since: what was worked out was for another.
      glances.delete(id);
      return got;
    }
    const still = stillSo(noted.glance, noted.at);
    if (still) return { ...got, ...still, ...(await spentOf(id)) };
    glances.set(id, "due");
  }
  // Side by side. A glance that fails is read by the page itself.
  const [glance, spent] = await Promise.all([glanceAt(id).catch(() => null), spentOf(id)]);
  if (glances.get(id) === "due") glances.set(id, { revision: got.revision, glance, at: moment() });
  return { ...got, glance, ...spent };
}

/** How the turn stands, from this page when it leads it, else from its root. A turn whose page is
 *  gone is taken over first, and told from here. */
async function standing(id: string, asking?: Asking): Promise<TurnState> {
  const revision = await story.revision(id, asking);
  const here = (): TurnState | null => {
    const T = leading.get(id);
    if (T && !T.done) {
      return { running: true, message_id: messageOf(T.rec), text: displayed(T), thinking: T.thinking, ...secondsOf(T), revision };
    }
    const owed = ending.get(id);
    return owed ? { running: false, outcome: owed.last, revision } : null;
  };
  // A takeover lasts for as long as the storage does not answer it: whoever asks is told so once
  // their patience is out, as they are of a read.
  const taking = resuming.get(id);
  if (taking) await kv.asked(() => taking, asking);
  const local = here();
  if (local) return local;
  if (revision === null) return { running: false, outcome: null, revision };
  const got = await rootNow(id, asking);
  const turn = got?.root.turn;
  if (got && turn) {
    if (await root.gone(id, turn, got.updatedAt)) {
      await kv.asked(() => resume(id, turn, got.updatedAt), asking);
      const taken = here();
      if (taken) return taken;
    }
    // A root from before turns said whether their model thinks says nothing, unless its words do.
    const thinking = thinks(turn);
    return {
      running: true, message_id: messageOf(turn), text: (await shownBy(id, turn, asking))(turn),
      ...(thinking || turn.thinking !== undefined ? { thinking } : {}), ...secondsSince(id, turn, got.updatedAt), revision,
    };
  }
  return { running: false, outcome: got?.root.last ?? null, revision };
}

/** Stops of other pages' turns this page waits for, by conversation: one wait per turn, which a
 *  second ask joins, its minute counted from the first. */
const stopping = new Map<string, { run_id: string; done: Promise<void> }>();

/** What is left of a stop once it is asked goes on in the page; the caller waits for it only
 *  within its `asking`, and then has the hand back, with no error. */
function upTo(work: Promise<void>, asking?: Asking): Promise<void> {
  work.catch(() => {});
  if (asking?.within === undefined) return work;
  return Promise.race([work, pause(asking.within)]);
}

/** The wait for a stop asked of another page: until the root no longer names its turn, or, at the
 *  first listing that answers STOP_WAIT_MS after the first that answered, or at one that finds the
 *  root unchanged and older than ALIVE_MS, the decision. A beat that landed since says the page
 *  lives and sees the stop by its key: the hand is given back. None: its page is dead, and the turn
 *  is taken over, stopped, from the root read then. A listing that fails says nothing, and is made
 *  again. */
async function stopWait(id: string, runId: string): Promise<void> {
  const started = mono();
  let first: { etag: string; at: number } | null = null;
  for (;;) {
    await pause(STOP_POLL_MS);
    let line: Awaited<ReturnType<typeof kv.listed>>;
    try {
      line = await kv.listed(keys.turn(id));
    } catch {
      continue;
    }
    if (!line || line.metadata.run !== runId) return;
    if (first === null) {
      first = { etag: line.etag, at: mono() };
      continue;
    }
    const waited = mono() - Math.max(started, first.at) >= STOP_WAIT_MS;
    if (line.etag !== first.etag) {
      if (waited) return;
      continue;
    }
    // A root older than a live page lets it be, in the server's time, is decided at once: its page
    // may have died just before the stop was asked.
    if (!waited && (await fresh(line.updated_at, ALIVE_MS))) continue;
    let got: Awaited<ReturnType<typeof root.read>>;
    try {
      got = await root.read(id);
    } catch {
      continue;
    }
    if (!got?.root.turn || got.root.turn.run_id !== runId || got.etag !== first.etag) return;
    // Never on the record read when the stop was asked: a beat between would refuse the takeover.
    await resume(id, got.root.turn, got.updatedAt, true);
    return;
  }
}

/** Stops the turn of a conversation, keeping the words shown. This page's at once: it ends with
 *  what arrived, and its stop goes in its key too, for a page reloaded before its end is written.
 *  Another page's by its key, never by its root, so that it is never refused for a beat landing at
 *  the same time; then waited for. A turn whose page is gone is taken over, stopped. */
async function stop(id: string, asking?: Asking): Promise<void> {
  if (typeof id !== "string" || !isId(id)) throw notFound();
  const taking = resuming.get(id);
  if (taking) return upTo(taking.then(() => stop(id)), asking);
  const T = leading.get(id);
  if (T && !T.done) {
    requestStop(T);
    // One seen to repeat itself had ended already: nothing is asked of a page that would take it over.
    if (T.stopped) void root.askStop(id, T.rec).catch(() => {});
    return upTo(T.ended.promise, asking);
  }
  // Its end is written; only the root waits.
  if (ending.has(id)) return;
  // A listing first: it names the turn, its reply, its page and its window. The root, up to 200 KB
  // on a phone's link, is read only when the record is needed: a turn of this page or this window,
  // or one whose root is no longer fresh, which may be taken over.
  const line = await kv.listed(keys.turn(id), asking);
  const named = line?.metadata;
  if (!line || !named || typeof named.run !== "string") return;
  let runId = named.run;
  let reply = typeof named.reply === "string" ? named.reply : "";
  if (named.page === PAGE || named.window === WINDOW() || !(await fresh(line.updated_at, ALIVE_MS))) {
    const got = await root.read(id, asking);
    const turn = got?.root.turn;
    if (!got || !turn) return;
    if (await root.gone(id, turn, got.updatedAt)) return upTo(resume(id, turn, got.updatedAt, true), asking);
    runId = turn.run_id;
    reply = turn.reply_id;
  }
  let wait = stopping.get(id);
  if (!wait || wait.run_id !== runId) {
    await root.askStop(id, { reply_id: reply });
    const mine = { run_id: runId, done: Promise.resolve() };
    mine.done = stopWait(id, runId).finally(() => {
      if (stopping.get(id) === mine) stopping.delete(id);
    });
    stopping.set(id, mine);
    wait = mine;
  }
  return upTo(wait.done, asking);
}

/** Ends the turn of a conversation before it is deleted, or cut: this page's at once, another
 *  live page's by asking it and waiting for the decision, a dead one's by taking it over. Never
 *  throws: the deletion goes on whatever, and an end written after it finds nothing to write in. */
export async function stopBeforeRemoving(conversationId: string): Promise<void> {
  try {
    await stop(conversationId);
  } catch {
    // The deletion goes on.
  }
}

/** Where the character's line begins (`marks`) in what a pen wrote so far, or -1. The thinking a
 *  model may write first can quote it, and is passed over; what follows is searched as the model
 *  wrote it, for `stripThought` takes away the line break such a line begins with. */
function otherLineAt(raw: string, marks: readonly string[]): number {
  const from = thoughtFirst(raw) ? raw.indexOf("</think>") : 0;
  if (from < 0) return -1;
  const found = marks.map((mark) => raw.indexOf(mark, from)).filter((at) => at >= 0);
  return found.length ? Math.min(...found) : -1;
}

/** What the pen wrote, read from a plain stream as a reply is, and stopped as one is: each time
 *  REPEAT_CHECK_CHARS more have come, and once it all came, it is looked at for a repeat. `kept`: what
 *  is kept of one that repeats itself, fixed where it was seen to; null when it did not. It ends too
 *  where the character's line begins (`marks`), as a reply ends at the person's: the server asks its
 *  model to stop there, which this host cannot be asked, and nothing from there on is kept. Leaving
 *  the stream closes it at the host. A failure on the way gives none of its words. `bounded`: the max
 *  tokens it is asked again with, once, when the host refuses the call for its price; `capped` when
 *  it was. `recorded`: each ask, by its rank; the last, still to be ended, is given back with its words. */
async function readPen(
  request: PlainCall, bounded: number, typed: string, speaker: string, other: string, marks: readonly string[],
  recorded: (attempt: number) => Recording, attempt = 0,
): Promise<{ raw: string; thought: number; stop: string | null; model: string | null; kept: string | null; capped: boolean; call: Recording }> {
  const call = recorded(attempt);
  let raw = "";
  let thought = 0;
  let stop: string | null = null;
  let model: string | null = null;
  let kept: string | null = null;
  let arrived = 0;
  let looked = 0;
  const look = () => {
    looked = arrived;
    return penStoppedAtRepeat(typed, raw, speaker, other);
  };
  for await (const event of heardBy(call, stream(request, new AbortController().signal))) {
    if (event.type === "delta") {
      raw += event.text;
      arrived += codePoints(event.text);
      const at = otherLineAt(raw, marks);
      if (at >= 0) {
        raw = raw.slice(0, at);
        stop = "stop_sequence";
        break;
      }
      if (arrived - looked >= REPEAT_CHECK_CHARS) {
        kept = look();
        if (kept !== null) break;
      }
    } else if (event.type === "done" || event.type === "failed") {
      // An end with no words is told as a failure too, with how it ended: the pen's rule says why.
      if (event.type === "failed" && event.usage === undefined) {
        call.ended();
        if (!askedBounded(event.error.kind, raw !== "", request.maxTokens, bounded)) throw event.error;
        return readPen({ ...request, maxTokens: bounded }, bounded, typed, speaker, other, marks, recorded, attempt + 1);
      }
      stop = event.stop ?? null;
      thought = event.usage?.reasoning ?? 0;
      model = event.model ?? null;
    }
  }
  if (kept === null && arrived > looked) kept = look();
  return { raw, thought, stop, model, kept, capped: attempt > 0, call };
}

/** The person's next message, or what follows `draft`, what they have typed of it, written by the
 *  model for them to read and change, as the server's `impersonate`: from the conversation's recent
 *  turns, the roles swapped, by a plain stream. Gives what the model wrote, which the box joins to
 *  what is typed. Nothing is kept and no mark is set, as the server keeps nothing of it: the line
 *  only goes in the box. */
async function impersonate(id: string, draft = ""): Promise<{ text: string }> {
  const inputs = await readInputs(id);
  if (!inputs.messages.length) {
    throw new DataError("Nothing to write: the conversation is empty.", { kind: "conversation_empty", status: 400 });
  }
  const model = modelToAsk();
  const limits = limitsNow(model);
  const { served, learned } = await learnedFor(inputs.messages, model);
  const { payload, room, again, own } = penAsk(inputs, learned, limits, draft);
  const call: PlainCall = {
    system: payload.system,
    messages: payload.messages.map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: m.content })),
    model, maxTokens: room, mark: null, reasons: learned?.reasons === 1,
  };
  const who = names(inputs);
  // The person speaks here: their name is the one taken off its start, the character's the one it stops at.
  const tokens_in = asCounted(promptTokens(payload), learned);
  const recorded = (attempt: number) => recording(forConversation("pen", inputs), { model, attempt, tokens_in });
  const pen = await readPen(call, again, pyStrip(draft) ? draft : "", who.user, who.char, payload.stop, recorded);
  const end = penOutcome(pen.raw, pen.thought, pen.stop, pen.kept, own, who.user, who.char);
  pen.call.ended({ wrote: end.text !== "", cut: pen.kept !== null });
  // As a reply teaches it: the next ceiling leaves room for its thinking. Nothing kept names the
  // model that wrote this, so the next press is built for the one the story names.
  const thought = end.failure?.kind === "model_only_thought";
  const filled = thought && pen.stop === STOPPED_FOR_LENGTH ? (pen.capped ? again : room) : null;
  if (end.reasons || thought) learnReasons(pen.model, served, filled);
  if (end.failure) {
    const { reason } = end.failure;
    // As a reply's: the same press would ask the same, and be paid for.
    const spent = pen.capped && learned?.reasons === 1 && thought;
    const kind = spent ? "model_no_credit" : filled !== null && filled >= highestCeiling(limits) ? "model_thinks_too_long" : end.failure.kind;
    throw new DataError(SAID[kind] ?? kind, { kind, status: 502, ...(reason ? { reason } : {}) });
  }
  return { text: end.text };
}

export const turns: DataSource["turns"] = {
  start,
  follow,
  stop,
  state,
  impersonate,
};
