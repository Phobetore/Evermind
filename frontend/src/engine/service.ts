// What a turn decides around its prompt, step for step the rules of
// backend/app/services/chat_service.py and services/turns.py: what a turn asked for reads and
// writes, how a version is saved, when a silent model is asked again, how a turn ends and what
// a whole reply measured; and where the pen is stopped and how it ends. Arguments in Python's
// order. Python's `x or y` falls back on 0, "" and null alike, and is kept so.

import { activeContent, autoTitle, continuationSettled, CONTINUE_INSTRUCTION, joinPen, joinReply, replySoFar, trimReply } from "./chat";
import type { PromptStats } from "./chat";
import { isRecord } from "./llmJson";
import { cutBeforeRepeat, cutRepeat, repeatWords } from "./repeats";
import { pyLstrip, pyRound, pyRstrip, pyStrip, stripThought } from "./text";
import { estimateTokens } from "./tokens";

/** A message of the story as the turn reads it. */
export interface TurnMessage {
  id: string;
  role: string;
  variants: string[];
  active_index: number;
  position: number;
  meta: Record<string, unknown>;
}

type Refusal = { refused: { kind: string; message: string } };

/** What a turn reads and writes, before anything is saved. */
export interface TurnShape {
  /** The message sent before under the same client id, which already has what follows it:
   *  given back, with no turn. */
  joins: string | null;
  /** The person's message the reply answers, one there, by id. */
  answering: string | null;
  /** The person's message the turn adds, waiting for its reply. */
  adds: { content: string; meta: Record<string, unknown> } | null;
  /** The title that message gives a conversation that has none. */
  title: string | null;
  /** The reply that gets a version, or more of the one shown. */
  target: string | null;
  /** That version's index: 0 for a new reply. */
  index: number;
  /** How many of the messages the turn reads, before the one it adds and the line below. */
  history: number;
  /** The line that asks the model for more of a reply. */
  continue_line: { role: "user"; variants: string[]; position: number } | null;
}

const refused = (kind: string, message: string): Refusal => ({ refused: { kind, message } });

/** `message_sent_as`: the message sent under this client id, if there is one. */
function sentAs(messages: readonly TurnMessage[], clientId: string | null): TurnMessage | null {
  if (!clientId) return null;
  return messages.find((m) => (m.meta || {}).client_id === clientId) ?? null;
}

/** Which versions of a reply were stopped for repeating themselves, by their index as a string: those
 *  whose mark is an object, as any other says nothing. */
const stoppedForRepeating = (meta: unknown): Record<string, unknown> =>
  Object.fromEntries(Object.entries(record(record(meta).repeated)).filter(([, mark]) => isRecord(mark)));

/** Whether the version of a reply shown repeats itself: its text loops, or it was stopped for
 *  repeating itself, its text then keeping the first time of the repeat. */
const repeats = (message: TurnMessage) =>
  Object.hasOwn(stoppedForRepeating(message.meta), String(message.active_index || 0)) || cutRepeat(activeContent(message)) !== null;

/** Why a turn is refused, or what it reads and writes. */
export function turnShape(
  messages: readonly TurnMessage[],
  mode: string,
  content: string | null,
  clientId: string | null,
  messageMode: string,
): Refusal | TurnShape {
  const shape: TurnShape = {
    joins: null, answering: null, adds: null, title: null, target: null, index: 0,
    history: messages.length, continue_line: null,
  };
  const last = messages.at(-1);
  if (mode === "send") {
    const text = pyStrip(content || "");
    if (!text) return refused("empty_message", "Empty message.");
    const sent = sentAs(messages, clientId);
    // It has its reply, or others were sent since and a reply would answer them.
    if (sent !== null && last?.id !== sent.id) return { ...shape, joins: sent.id };
    if (sent !== null) return { ...shape, answering: sent.id };
    const meta: Record<string, unknown> = { unanswered: true };
    if (messageMode === "narrate" || messageMode === "ooc") meta.mode = messageMode;
    if (clientId) meta.client_id = clientId;
    return { ...shape, adds: { content: text, meta }, title: messageMode === "say" ? autoTitle(text) : null };
  }
  if (mode === "regenerate") {
    if (!last) return refused("nothing_to_regenerate", "Nothing to regenerate.");
    if (last.role === "assistant") {
      if (!messages.slice(0, -1).some((m) => m.role === "user")) {
        return refused("nothing_to_regenerate", "Nothing to regenerate: send a message first.");
      }
      return { ...shape, target: last.id, index: last.variants.length, history: messages.length - 1 };
    }
    return { ...shape, answering: last.id };
  }
  if (!last || last.role !== "assistant") {
    return refused("nothing_to_continue", "Nothing to continue: the last message is not a reply.");
  }
  // A model is sent it cut before its repeat, so what it adds would be glued to a loop the story
  // still stores: written again, it helps; continued, it would not.
  if (repeats(last)) return refused("reply_repeats", "This reply repeats itself: write it again rather than continue it.");
  return {
    ...shape, target: last.id, index: last.active_index,
    continue_line: { role: "user", variants: [CONTINUE_INSTRUCTION], position: last.position + 1 },
  };
}

/** A person's message's meta once it is said whether it still waits for its reply, and why:
 *  `why` null when it waits no more. The mark, when there is one, goes last. */
export function unansweredMeta(meta: Record<string, unknown>, why: unknown): Record<string, unknown> {
  const rest = { ...meta };
  delete rest.unanswered;
  return why === null ? rest : { ...rest, unanswered: why };
}

/** The title a turn gives its conversation: the one its message brings (`title`, from
 *  `turnShape`), and only to a conversation that has none yet. */
export function titleGiven(current: string | null, title: string | null): string | null {
  // Python's strip, not trim(): the two disagree on what a blank is.
  return pyStrip(current || "") ? null : title;
}

// What the context bar above the conversation shows of the last reply's prompt, in this order.
// The facts sent go with them, by their ids, for the panel to mark them.
const CONTEXT_SHOWN = [
  "used_tokens", "budget", "context_size", "messages_included", "messages_total", "lore_matched", "parts", "fact_ids",
] as const;

/** What a whole reply keeps of its prompt for the context bar. */
export type TurnContext = Pick<Required<PromptStats>, (typeof CONTEXT_SHOWN)[number]> & {
  reply_room: number;
  history_limit: number;
};

/** The prompt's figures (a turn's prompt always has its parts), the room the prompt kept for the
 *  reply (not the ceiling sent) and the way's history limit. */
export function turnContext(stats: Required<PromptStats>, reserve: number, historyLimit: number): TurnContext {
  const shown = Object.fromEntries(CONTEXT_SHOWN.map((key) => [key, stats[key]])) as Pick<
    Required<PromptStats>,
    (typeof CONTEXT_SHOWN)[number]
  >;
  return { ...shown, reply_room: reserve, history_limit: historyLimit };
}

/** Whether a turn asked while another runs is that same one asked again: the same mode and the
 *  same client id. A message sent with none cannot be told from another. */
export function joinsTurn(runningMode: string, runningClientId: string | null, mode: string, clientId: string | null): boolean {
  return mode === runningMode && clientId === runningClientId && !(mode === "send" && !clientId);
}

// Under this many characters written, a cut reply that thought first was cut by its thinking.
const THOUGHT_TOOK_THE_ROOM = 200;

/** How the ceiling of a cut version was asked for, and the characters of reasoning that came
 *  with it. */
export interface CeilingCut {
  mode: string;
  length: string;
  thought: number;
  model_id: string | null;
}

/** What a meta says under a name, by fields. Anything but an object says nothing: a storage written by
 *  hand may hold it. */
const record = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

/** Python's `len()` of a string: in code points. */
const length = (s: string) => [...s].length;

/** The mark of a version stopped for repeating itself: the AI that wrote it, and what a model is
 *  sent of it. */
export interface RepeatMark {
  model_id: string | null;
  sent: string;
}

/** The ids of the person's other messages a reply to `answering` answers too, the newest first:
 *  those said since the last reply that still say they wait for one. `history`: the story the
 *  reply is written on. */
export function alsoAnswered(
  history: readonly { id: string; role: string; meta?: Record<string, unknown> | null }[],
  answering: string,
): string[] {
  const found: string[] = [];
  for (let i = history.length - 1; i >= 0 && history[i].role === "user"; i--) {
    const { id, meta } = history[i];
    if (id !== answering && Object.hasOwn(record(meta), "unanswered")) found.push(id);
  }
  return found;
}

/** A reply's meta once the person has rewritten its version `index` by hand. Words of the person's
 *  are not where the max tokens cut the model's (`ceiling`), nor why (`cut`), nor where a repeat
 *  stopped it (`repeated`): what a model is sent of it would be the words before the rewrite. Nor
 *  what was read of the words sent (`truncated`), for the version it names. Cut short by a stop or
 *  a failure, it stays so: the rewrite may only have put a typo right. */
export function rewrittenMeta(meta: Record<string, unknown> | null, index: number): Record<string, unknown> {
  let out: Record<string, unknown> = { ...record(meta) };
  const at = String(index);
  const marks = ["ceiling", "cut", "repeated"].map((key): [string, Record<string, unknown>] => [key, { ...record(out[key]) }]);
  if (marks.some(([, mark]) => Object.hasOwn(mark, at))) {
    out = Object.fromEntries(Object.entries(out).filter(([key]) => !marks.some(([name]) => name === key)));
    for (const [key, mark] of marks) {
      delete mark[at];
      if (Object.keys(mark).length) out[key] = mark;
    }
  }
  if (record(out.truncated).version === index) delete out.truncated;
  return out;
}

/** What a page is shown of a continuation once `raw` has arrived: `added`, what it adds to the
 *  reply `existing`, joined to it, as far as that is sure, or null while its start is held back:
 *  until what it says again of the reply is known, unless it is `sure`, nothing more to come. In an
 *  action the reply stopped inside, no further than what the next words cannot change
 *  (`replySoFar`). No space at its end yet, for a closing mark that follows takes it away with it.
 *  `thinking`: nothing but thinking has come, which a model may write into it first: it is never
 *  shown, as a reply's is not. */
export function continuationShown(existing: string, raw: string, sure: boolean): { added: string | null; thinking: boolean } {
  const body = stripThought(raw);
  if (!body) return { added: null, thinking: pyLstrip(raw).startsWith("<think>") };
  if (!sure && !continuationSettled(existing, body)) return { added: null, thinking: false };
  const joined = sure ? joinReply(existing, body) : replySoFar(existing, body);
  return { added: pyRstrip(joined.slice(existing.length)), thinking: false };
}

/** What a turn whose model wrote `raw` adds to the message, as it is saved: the reply trimmed, and
 *  a continuation joined to `existing`, the version it goes on with. */
export function textAdded(raw: string, existing: string, continueMode: boolean, charName: string, userName: string): string {
  const body = trimReply(raw, charName, userName);
  return continueMode ? joinReply(existing, body).slice(existing.length) : body;
}

/** A reply in progress is looked at for a repeat each time this many characters more have arrived,
 *  and once more at its end: a loop is stopped some forty words after it is plain, not paid for to
 *  the ceiling. */
export const REPEAT_CHECK_CHARS = 200;

/** What is kept of what a turn added to a reply that repeats itself, and what a model is sent of
 *  the version so stopped. */
export interface RepeatStop {
  kept: string;
  sent: string;
}

/** Whether a reply repeats itself, read as it would be saved: `added` after `existing`, the version
 *  a continuation goes on with. Null when it does not; otherwise what is kept of what was added:
 *  what came before the repeat, with its first time. Only what was added is cut, never the reply
 *  before it: a repeat placed inside that reply keeps nothing of it. */
export function stoppedAtRepeat(existing: string, added: string): RepeatStop | null {
  const full = existing + added;
  const whole = cutRepeat(full);
  if (whole === null) return null;
  // `sent` is read on what arrived: what is kept no longer holds the repeat to find it by.
  return { kept: whole.slice(existing.length), sent: cutBeforeRepeat(full) || whole };
}

/** The versions, the one shown and the meta that a save writes of a reply: `body` what the turn
 *  adds to it, as it is kept and not empty (a continuation's already joined to `existing`, the
 *  version it goes on with); `target` the reply that gets it, null for a new one; cut short
 *  unless `ending` says how a whole version ended; `atCeiling`: it ended at the connection's max
 *  tokens, `sent` the max tokens its request carried; `repeated`: it was stopped for repeating
 *  itself. */
export function savedVersion(
  target: TurnMessage | null,
  index: number,
  body: string,
  existing: string,
  continueMode: boolean,
  ending: Record<string, unknown> | null,
  atCeiling: boolean,
  sent: number | null,
  cut: CeilingCut | null,
  repeated: RepeatMark | null = null,
): { variants: string[]; active_index: number; meta: Record<string, unknown> } {
  const old = target ? record(target.meta) : {};
  const others = new Set<number>(Array.isArray(old.interrupted) ? old.interrupted.filter(Number.isInteger) : []);
  others.delete(index);
  if (ending === null) others.add(index);
  const marks = [...others].sort((a, b) => a - b);
  // What the server counted of a version is that version's. Whether it read it whole names its
  // version: it goes once another is written whole, and holds until then.
  const meta: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(old)) {
    if (["interrupted", "ceiling", "cut", "usage", "repeated"].includes(key)) continue;
    if (key === "truncated" && ending !== null) continue;
    meta[key] = value;
  }
  Object.assign(meta, ending ?? {});
  if (marks.length) meta.interrupted = marks;
  const at = String(index);
  // The version being written loses its mark: what it says now is this answer's.
  const ceilings = { ...record(old.ceiling) };
  delete ceilings[at];
  // What was sent, never the room the engine kept: an AI that sends none says none.
  if (atCeiling) ceilings[at] = sent;
  if (Object.keys(ceilings).length) meta.ceiling = ceilings;
  // Why it was cut: the AI's ceiling as it was, the way's length, and whether its thinking took
  // the room from a reply that barely began.
  const cuts = { ...record(old.cut) };
  delete cuts[at];
  if (atCeiling) {
    const stored = continueMode ? existing + body : body;
    const how = cut as CeilingCut;
    cuts[at] = { ...how, thought: how.thought > 0 && length(stored) < THOUGHT_TOOK_THE_ROOM };
  }
  if (Object.keys(cuts).length) meta.cut = cuts;
  // Stopped for repeating itself, by the same version's index.
  const stops = { ...stoppedForRepeating(old) };
  delete stops[at];
  if (repeated !== null) stops[at] = repeated;
  if (Object.keys(stops).length) meta.repeated = stops;
  if (!target) return { variants: [body], active_index: index, meta };
  const variants = [...target.variants];
  if (continueMode) variants[index] = existing + body;
  else variants.push(body);
  return { variants, active_index: index, meta };
}

/** Whether a model that answered nothing to a story opening on the greeting is asked again, with
 *  the greeting folded into the system prompt: once, and not for a continuation or a turn
 *  stopped. `silent`: it wrote nothing and did not say why; `refused`: its stream refused the
 *  prompt; `firstRole`: the role of the prompt's first message. */
export function foldAgain(
  folded: boolean,
  wrote: boolean,
  continueMode: boolean,
  stopped: boolean,
  silent: boolean,
  refused: boolean,
  firstRole: string | null,
): boolean {
  return !folded && !wrote && !continueMode && !stopped && (silent || refused) && firstRole === "assistant";
}

/** How a model stopped when it ran out of room, as the server says it. */
export const STOPPED_FOR_LENGTH = "length";
// How a model stops when it has nothing more to say, as the server says it.
const ORDINARY_ENDS = ["stop", "end_turn", "stop_sequence"];

/** Whether an answer ended because its model had nothing more to say, or no server said why:
 *  neither for want of room nor by a word of its server's own. */
export const endedItself = (stop: string | null): boolean => !stop || ORDINARY_ENDS.includes(stop);

/** Why an answer has nothing written, when how it ended tells: it reasoned, or ran out of room,
 *  or its server withheld it and said so, with its word. Null when it has words, or no clue. */
export function whyUnwritten(text: string, thought: number, stop: string | null): { kind: string; reason?: string } | null {
  // Python's strip, not trim(): the two disagree on what a blank is.
  if (pyStrip(text)) return null;
  if (thought || stop === STOPPED_FOR_LENGTH) return { kind: "model_only_thought" };
  if (stop && !endedItself(stop)) return { kind: "model_withheld", reason: stop };
  return null;
}

/** How a turn ends once its model is done. */
export interface TurnOutcome {
  /** What is saved of the reply: cut short, whole, or nothing. */
  saved: "cut" | "whole" | null;
  /** How it failed or added nothing, by kind: the words are each edition's. */
  failure: { kind: string; reason?: string } | null;
  /** What the person's message is then said to wait for: nothing more, the failure, or as the
   *  reply's save leaves it (null). */
  unanswered: "cleared" | "failure" | null;
}

/** From what the turn adds as it is saved (`text`), the characters of reasoning, the model's stop,
 *  the kind of a failure the host told, whether anything but thinking arrived (`wrote`) and
 *  whether words are left of it once trimmed (`said`), which a continuation that only says its
 *  reply again does not keep. */
export function turnOutcome(
  text: string,
  thought: number,
  stop: string | null,
  errorKind: string | null,
  stopped: boolean,
  continueMode: boolean,
  wrote: boolean,
  said: boolean,
): TurnOutcome {
  if (stopped || errorKind !== null) {
    // What arrived is the reply as far as it goes, every word of it.
    const unanswered = text ? null : stopped ? "cleared" : "failure";
    return { saved: "cut", failure: stopped ? null : { kind: errorKind as string }, unanswered };
  }
  if (text) return { saved: "whole", failure: null, unanswered: null };
  // It wrote, but only what the reply already said: nothing to add, however long it thought.
  if (continueMode && said) return { saved: null, failure: { kind: "nothing_added" }, unanswered: null };
  const why = whyUnwritten(text, thought, stop);
  // Blanks, or a line trimming takes away: it did not only think.
  if (why && !(why.kind === "model_only_thought" && wrote)) return { saved: null, failure: why, unanswered: "failure" };
  if (continueMode) return { saved: null, failure: { kind: "nothing_added" }, unanswered: null };
  return { saved: null, failure: { kind: "model_empty" }, unanswered: "failure" };
}

/** Whether what a pen wrote (`raw`) repeats itself, read as the box would hold it: what is `typed`
 *  and the words joined to it. Null when it does not; otherwise what the pen adds that comes before
 *  the repeat, with its first time: only what it adds is cut, never what is typed. The names as
 *  `trimReply` takes them, the person's being the one who speaks. */
export function penStoppedAtRepeat(typed: string, raw: string, charName: string, userName: string): string | null {
  const body = trimReply(raw, charName, userName);
  return stoppedAtRepeat(typed, typed ? joinPen(typed, body).slice(typed.length) : body)?.kept ?? null;
}

// A pen stopped for repeating itself that keeps fewer words than this wrote nothing worth putting
// in the box: it is answered as a pen that wrote nothing.
const PEN_MIN_WORDS = 3;

/** How a pen ends once its model is done. */
export interface PenOutcome {
  /** What the box is given, or "". */
  text: string;
  /** Whether it teaches that its model reasons. */
  reasons: boolean;
  /** Why there is no text, by kind: the words are each edition's. */
  failure: { kind: string; reason?: string } | null;
}

/** From what it wrote (`raw`), the reasoning counted, the model's stop, what is `kept` of a pen
 *  stopped for repeating itself (null when it was not) and whether it was sent a room of its own,
 *  narrower than a reply's (`ownRoom`). */
export function penOutcome(
  raw: string,
  thought: number,
  stop: string | null,
  kept: string | null,
  ownRoom: boolean,
  charName: string,
  userName: string,
): PenOutcome {
  // Stopped for repeating itself: what came before the repeat, if that is a few words.
  const text = kept === null ? trimReply(raw, charName, userName) : repeatWords(kept).length >= PEN_MIN_WORDS ? kept : "";
  // Read on what the model sent rather than on what the box is given: blanks, a line trimming
  // takes away or a loop the stop cut are words it wrote; thinking between <think> tags is not.
  const wrote = stripThought(raw) !== "";
  // A room of its own that ran out without a word was spent thinking, shown or not. Sent the same
  // room again the pen would fail at every press; its model known to reason, it is sent a reply's.
  const ranOut = !wrote && stop === STOPPED_FOR_LENGTH && ownRoom;
  const reasons = thought > 0 || ranOut;
  if (text) return { text, reasons, failure: null };
  // Stopped for repeating itself, how it ended says nothing of why there is no text.
  const why = kept === null ? whyUnwritten(text, thought, stop) : null;
  // It wrote, if nothing the box is given: it did not only think.
  if (why === null || (why.kind === "model_only_thought" && wrote)) return { text, reasons, failure: { kind: "model_empty" } };
  return { text, reasons, failure: why };
}

/** What a whole reply measured of its writing, in seconds and tokens a second. */
export interface TurnPerf {
  gen_seconds: number;
  first_token_seconds: number;
  tokens_per_s: number | null;
}

/** Times in seconds; `usage` as the model's server gave it; `text` the reply as it arrived. */
export function turnPerf(
  startedAt: number,
  firstTokenAt: number | null,
  now: number,
  usage: Record<string, unknown> | null,
  text: string,
): TurnPerf {
  const genSeconds = now - (firstTokenAt || startedAt);
  let completion = 0;
  if (usage !== null && typeof usage === "object") {
    completion = Number(usage.completion_tokens || usage.output_tokens || 0);
  }
  if (!completion) completion = estimateTokens(text);
  return {
    gen_seconds: pyRound(now - startedAt, 2),
    first_token_seconds: pyRound((firstTokenAt || now) - startedAt, 2),
    tokens_per_s: genSeconds > 0.2 ? pyRound(completion / genSeconds, 1) : null,
  };
}
