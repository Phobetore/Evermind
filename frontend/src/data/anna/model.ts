import { isRecord } from "@/engine/llmJson";
import { replyCeiling } from "@/engine/reserve";
import { STOPPED_FOR_LENGTH, whyUnwritten } from "@/engine/service";
import { estimateTokens } from "@/engine/tokens";
import { DataError } from "../errors";
import {
  connect, type AnnaHost, type Frame, type HistoryMessage, type LlmFrame, type LlmMessage, type LlmMeta, type LlmRequest,
  type LlmUsage, type Meta, type RunState, type TaskComplete, type Thinking,
} from "./host";
import { marginFor, thinkingAllowance, type ModelRow } from "./learning";
import { leaves, type Prompt, type Read } from "./rereads";
import { WholeCharacters, wellFormed } from "./whole";

/** The one way this edition talks to the host's models: a session for a reply, a plain call for
 *  the rest. Every text a model writes leaves here whole, and every failure leaves as a kind the
 *  interface has a sentence for; nothing the host wrote is ever shown. */

/** The model asked for until the person can choose one: a cheap one that kept Evermind's rules
 *  well when it was tried. The host may serve another; the one served is said with each answer. */
export const DEFAULT_MODEL = "qwen3.8-flash";

/** The most Evermind has a model read at once here, to spare the person's Energy, whatever that model could read: the
 *  platform asks an app to take little, and says how much a reply may take. About thirty pages, reply included: a long
 *  story takes under one Energy a reply under every way, a little over one at the very most. Counted on all of what a
 *  model of a million tokens reads, a way that rereads everything would pass the five a reply may take after some two
 *  hundred messages, and take twenty after eight hundred. The host's list only lowers it. */
export const HOST_WINDOW = 16_384;

/** The most tokens a reply of the host's model is ever sent as its ceiling: half the window, as any ceiling is held to. */
export const REPLY_CEILING_MAX = HOST_WINDOW / 2;

/** What a model may be sent: how much it is counted to read, and the most it writes, null when nobody says. */
export type Limits = { window: number; output: number | null };

/** What the engine leaves of a model's window beside a prompt. */
export const CONTEXT_MARGIN = 128;

/** What the engine counts a prompt to be. */
export const promptTokens = (payload: { system: string; messages: { content?: string | null }[] }): number =>
  payload.messages.reduce((sum, m) => sum + estimateTokens(m.content || ""), estimateTokens(payload.system));

/** What a window leaves an answer beside its prompt, as the server counts it. */
export const windowLeft = (payload: Parameters<typeof promptTokens>[0], window: number): number =>
  window - CONTEXT_MARGIN - promptTokens(payload);

/** The most a reply is ever sent as its ceiling, however long its model is known to think: half the window any ceiling is held
 *  to, and what its model writes at once. */
export const highestCeiling = ({ window, output }: Limits): number => Math.min(Math.floor(window / 2), output ?? Infinity);

/** What a reply of the host's model is given under a way's room (null: left to the model),
 *  decided once for the turn and for what a conversation is said to read: the max tokens the
 *  turn sends (`sent`), those it is asked again with when the host refuses more for its price
 *  (`bounded`) and the connection its prompt is built on, which keeps the reserve for the reply.
 *  A ceiling is always sent, where the server sends none for a way that sets no room or a model that
 *  reasons: this host weighs a call by the most it may write, all its model can when nothing says, and
 *  takes what that costs from the person. It is then `bounded`: the way's room, or what the prompt keeps
 *  for a reply whose way sets none, with what its thinking takes for a model that reasons, or it
 *  would fill that room with nothing but thinking; held to the half of the window any ceiling is, and to what
 *  its model writes at most. The host's model is counted as an AI that leaves its ceiling to
 *  Evermind, as the server's `call_for` counts one: over what the host's list says of it (`limits`),
 *  with what its replies taught (`learned`: its ratio, its margin, whether it reasons and how long it
 *  thinks), or as one never measured. */
export function hostReply(room: number | null, learned: ModelRow | null, limits: Limits) {
  const { window, output } = limits;
  const model = learned ?? {};
  const allowance = thinkingAllowance(model);
  const given = (reasons: 1 | null) => replyCeiling(
    { reply_cap_mode: "auto", reply_cap_tokens: null, reasons, output_read: output },
    "generic", false, room, window, allowance,
  );
  const { sent, reserve } = given(model.reasons === 1 ? 1 : null);
  const own = given(null);
  const bounded = Math.min((own.sent ?? own.reserve) + (model.reasons === 1 ? allowance : 0), highestCeiling(limits));
  return {
    sent: sent ?? bounded,
    bounded,
    connection: {
      context_size: window,
      max_tokens: reserve,
      margin: marginFor(model, window),
      // The host's count over the engine's estimate, once a reply has measured it.
      token_ratio: model.token_ratio_n ? (model.token_ratio ?? null) : null,
    },
  };
}

/** A ceiling, once the prompt it goes with is built: past what that prompt kept for the reply
 *  (`reserve`), never more than the window leaves beside it. */
export const besidePrompt = (bounded: number, reserve: number, payload: Parameters<typeof windowLeft>[0], window: number): number =>
  Math.min(bounded, Math.max(reserve, windowLeft(payload, window)));

/** The most a plain call may write, as measured. Whether the host refuses a request for more or
 *  holds it to this was never measured: a request is held to it here, so that it never asks. */
export const COMPLETE_MAX = 8192;
/** The same of a model that writes less than that at once. */
export const mostWritten = ({ output }: Pick<Limits, "output">): number => Math.min(COMPLETE_MAX, output ?? COMPLETE_MAX);

/** What asks the host for no thinking, as documented. Whether every model heeds it was never
 *  measured: one that thinks anyway spends its ceiling on it, which `unwritten` then says. */
export const THINKING_OFF: Thinking = false;

/** A live turn with no word this long after it was sent, or no frame at all for `QUIET_MS`, is
 *  read back instead: the waits the platform recommends, past a slow model's first word. */
export const FIRST_FRAME_MS = 60_000;
export const QUIET_MS = 120_000;
/** How long a plain stream may say nothing before its first word when its model is known to reason:
 *  no frame of one says that it does, and the room it thinks in, COMPLETE_MAX, takes a slow model
 *  some thirty tokens a second to fill. */
export const THINKING_MS = 300_000;
/** A run the host knows nothing of, its own call not answered yet, is asked of once more this much later: the
 *  call may still be on its way, as one a phone slept on, and have been passed by this one. */
export const HELD_RUN_MS = 3_000;
/** One page of frames every three seconds: twenty a minute, under the thirty the platform allows
 *  each person, which every window of theirs shares. */
export const FRAMES_EVERY_MS = 3_000;
/** A read refused for too many calls, or whose answer was lost, is made again this much later:
 *  the platform counts by the minute, and a turn's frames are kept for minutes after it ends. */
export const FRAMES_WAIT_MS = 20_000;
/** A turn whose reading back was not answered this many times in a row, a lost answer or a refusal for too many calls, is
 *  read no more: thirty minutes at that pace, long past what the host keeps of it. Counted in questions and not in time, as
 *  a phone that sleeps asks nothing. */
export const UNANSWERED_MOST = 90;
/** The most frames the platform gives in one page. */
export const FRAMES_PAGE = 500;
/** A session holds one turn, its prompt and its reply: ten leaves room for what the host adds. */
export const HISTORY_LIMIT = 10;

export { STOPPED_FOR_LENGTH };

/** What the host counted of a call. `cached`: how much of its `input` the model had read lately, which only a turn says.
 *  `credits`: the Energy it says it took; null from an older platform, whose turns do not say. `said`: all it said of the call's count, as it came, for whoever keeps it; never read. */
export type Usage = {
  input: number | null; output: number | null; reasoning: number | null; cached: number | null; credits: number | null; said: Meta | null;
};

/** What a turn or a stream gives, in order: its words, what the host says of it, then its end or
 *  its failure. Words that came before a failure stay the reply's. */
export type ModelEvent =
  | { type: "delta"; text: string }
  /** The reply's text so far, in place of all that was given before: what was read back did not
   *  begin with what had been shown. */
  | { type: "whole"; text: string }
  /** The model the host serves, and the turn's stream once the host has named it. `thinking`: the
   *  host says that this model reasons before it writes. */
  | { type: "meta"; model: string | null; streamId: string | null; thinking?: true }
  | { type: "done"; stop: string | null; usage: Usage; model: string | null }
  /** `atStart`: refused before the host said a thing of it, as a server's refusal carries a status.
   *  `stop`, `usage` and `model`: what the host said at an end that has no words, whose reasoning
   *  still teaches what the model does; of a turn that failed on its way, what it had counted by then.
   *  `unread`: told by the run's status alone, what it wrote never read back: it may have written, and is
   *  never asked again. */
  | { type: "failed"; error: DataError; atStart?: true; unread?: true; stop?: string | null; usage?: Usage; model?: string | null };

/** What no call to a model goes without: the model asked for, as the host serves whatever it likes to one that names
 *  none, and a ceiling, as it takes from the person all that one with none may write. */
type Bounded = { model: string; maxTokens: number };

/** `reasons`: its model is known to reason, and may say nothing for long before its first word. */
export type PlainCall = Bounded & { system: string; messages: LlmMessage[]; mark: string | null; reasons?: boolean };

export const NO_USAGE: Usage = { input: null, output: null, reasoning: null, cached: null, credits: null, said: null };

/** The host's words for how a model stopped, in the server's: what the rules after this read. A
 *  word the server has none for stays as the host wrote it. */
export function stopOf(word: unknown, truncated = false): string | null {
  if (truncated || word === "maxTokens") return STOPPED_FOR_LENGTH;
  if (word === "endTurn") return "end_turn";
  return typeof word === "string" && word ? word : null;
}

/** Whether an answer refused before a word is asked for once more, with at most `bounded` tokens: the
 *  host weighs a request by the most it may write, so that it may refuse for its price what it would
 *  take under a lower ceiling. Not when it was sent no more than that. */
export const askedBounded = (kind: string | undefined, wrote: boolean, sent: number, bounded: number): boolean =>
  kind === "model_no_credit" && !wrote && sent > bounded;

/** Why an answer has nothing written, when how it ended tells: it reasoned, or ran out of room, or
 *  the host withheld it and said so. Null when it has words, or no clue: each caller says that in
 *  its own way. The server's rule, held to the same cases. */
export function unwritten(answer: { text: string; thought: number; stop: string | null }): DataError | null {
  const why = whyUnwritten(answer.text, answer.thought, answer.stop);
  if (why === null) return null;
  if (why.kind === "model_only_thought") {
    return new DataError("The model spent its whole answer thinking and wrote nothing.", { kind: why.kind });
  }
  return new DataError("The model's answer was withheld.", { kind: why.kind, reason: why.reason });
}

/** What each code of the host says, read in lower case and without its `APP_`: the platform writes
 *  both families. A code not here is the model failing. Which code a lack of credits and a filter
 *  in a stream really carry was never measured. */
const KINDS: Record<string, string> = {
  quota_exceeded: "model_no_credit",
  provider_error: "model_error",
  rate_limited: "model_rate_limited",
  // The host's line gave up, or the turn was dropped: the model never finished, through no fault of its own.
  queue_timeout: "model_connection_lost",
  task_cancelled: "model_connection_lost",
  session_revoked: "window_closed",
  session_expired: "window_closed",
  session_not_found: "window_closed",
};

/** The platform's numbers for the same codes, where an error gives a number. */
const NUMBERED: Record<number, string> = { [-32011]: "session_revoked", [-32017]: "session_expired", [-32018]: "session_token_expired" };

const SAID: Record<string, string> = {
  model_no_credit: "Not enough is left to pay for this reply.",
  model_error: "The model could not write this.",
  model_rate_limited: "The host's models were asked too often.",
  model_connection_lost: "The model's answer stopped coming.",
  window_closed: "The window that was writing this reply was closed too long to read it back.",
};

const failed = (kind: string, cause?: unknown) =>
  new DataError(SAID[kind] ?? SAID.model_error, cause === undefined ? { kind } : { kind, cause });

/** The host's code on an error or a frame, in lower case and without its `APP_`, or null when it
 *  has none: its `code`, its `errorCode`, or a name the platform gave it. */
export function codeOf(error: unknown): string | null {
  if (error === null || typeof error !== "object") return null;
  const e = error as { code?: unknown; errorCode?: unknown; name?: unknown };
  const named = [e.code, e.errorCode].find((field) => typeof field === "string" && field) as string | undefined;
  // An error's name is the class of a JavaScript error unless the platform named it.
  const own = typeof e.name === "string" && /^app_/i.test(e.name) ? e.name : undefined;
  const code = named ?? own ?? (typeof e.code === "number" ? NUMBERED[e.code] ?? `code ${e.code}` : undefined);
  return code ? code.toLowerCase().replace(/^app_/, "") : null;
}

/** A failure of the host, as the interface names it; null for an error that has no code, whose
 *  outcome nobody knows: a turn is then read back, never sent again. */
export function failureOf(error: unknown): DataError | null {
  const code = codeOf(error);
  return code === null ? null : failed(KINDS[code] ?? "model_error", error);
}

/** Answers that only say "slow down" or "the answer was lost": the same call is made again. A
 *  session's token that lapsed is renewed by the host on the next call. */
const passing = (error: unknown) => {
  const code = codeOf(error);
  return code === null || code === "rate_limited" || code === "session_token_expired";
};

/** What the host refuses a session for when it gives none to this edition: the one reason a reply
 *  goes by a plain stream, which does not outlive its window. */
const NO_SESSION = ["permission_denied", "not_implemented"];

const hint = (model: string) => ({ hints: [{ name: model }] });

/** A count the host or a server says: a whole number, 0 or more. */
export const count = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);

/** Under this many tokens, a model thought of nothing: the host counts one of a model it kept from thinking, for the mark
 *  that closes its thinking. Taken for a thought, it would have every action foreseen with the thinking of a model that does. */
const THOUGHT_LEAST = 16;
/** What the host counts of a model's thinking, none where there is too little of it to be one. */
const thoughtOf = (value: unknown) => {
  const tokens = count(value);
  return tokens !== null && tokens < THOUGHT_LEAST ? 0 : tokens;
};

/** Waits `ms`, or less if the reader stops. */
function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** How long one reading back goes on asking: `answered`, the host said something; `goesOn`, once FRAMES_WAIT_MS has passed
 *  after a question that was not answered, false when it was one too many. */
function patience(signal: AbortSignal) {
  let unanswered = 0;
  return {
    answered: () => void (unanswered = 0),
    goesOn: async (): Promise<boolean> => {
      if (++unanswered >= UNANSWERED_MOST) return false;
      await wait(FRAMES_WAIT_MS, signal);
      return true;
    },
  };
}

/** The live turns being read, each woken when the link comes back: a stream rarely outlives a
 *  cut, and reading one back costs a few calls where waiting for it to go quiet costs minutes. */
const linkWatch = new Set<() => void>();
(globalThis as { addEventListener?: (type: string, listener: () => void) => void }).addEventListener?.("online", () => {
  for (const wake of [...linkWatch]) wake();
});

/** A session for one prompt, or null when the host gives this edition none, which leaves a reply
 *  to a plain stream. `mark`: the key of the mark it is made under. */
export async function openSession(system: string, mark: string | null): Promise<string | null> {
  const host = await connect();
  try {
    return (await host.agent.create({ system_prompt: system }, mark)).app_session_uuid;
  } catch (error) {
    if (NO_SESSION.includes(codeOf(error) ?? "")) return null;
    throw failureOf(error) ?? failed("model_connection_lost", error);
  }
}

/** Whether what the host says of a turn's reasoning is that there is some, as it documents it: in
 *  force (`effective`) whatever the page asked for, as for a model that cannot do without. Nothing
 *  of the reasoning itself ever comes: the page never asks for it. */
function reasons(thinking: unknown): boolean {
  const effective = (thinking as { effective?: { enabled?: unknown } | null } | null | undefined)?.effective;
  return effective?.enabled === true;
}

/** The larger of two counts of one turn, or the one that is said. */
const most = (a: number | null, b: number | null): number | null => (a === null || b === null ? a ?? b : Math.max(a, b));

/** A turn's text and how it ended, as its frames say them. `shown`: the text of it already given,
 *  which its end counts as written when the frames rebuild less of it. */
class Reading {
  readonly whole = new WholeCharacters();
  private readonly shown: string;
  /** Every whole character of the reply read so far. */
  text = "";
  stop: string | null = null;
  usage: Usage = NO_USAGE;
  model: string | null = null;
  streamId: string | null = null;
  gotText = false;
  thinking = false;

  constructor(shown = "") {
    this.shown = shown;
  }

  /** What a frame says: words, a stream named, or the end; nothing for a sign of life. */
  take(frame: Frame): { delta?: string; meta?: true; end?: ModelEvent } {
    // Whichever frame first carries the stream's id names it, whatever else it says.
    const named = typeof frame.stream_id === "string" && frame.stream_id !== "" && this.streamId === null;
    if (named) this.streamId = frame.stream_id!;
    const said = this.said(frame);
    return named ? { ...said, meta: true } : said;
  }

  private said(frame: Frame): { delta?: string; meta?: true; end?: ModelEvent } {
    if (frame.event === "run_meta") {
      if (typeof frame.model === "string" && frame.model) this.model = frame.model;
      if (reasons(frame.thinking)) this.thinking = true;
      return { meta: true };
    }
    if (frame.event === "context") return this.took(frame);
    if (frame.event === "error") return { end: this.failure(failureOf(frame) ?? failed("model_error", frame)) };
    if (frame.event === "queue_timeout" || frame.event === "task_cancelled") {
      return { end: this.failure(failed(KINDS[frame.event], frame)) };
    }
    if (frame.event === "end") return { end: this.end() };
    // A failure inside the run. One that only says nothing was written leaves that to the end, which
    // tells why.
    if (typeof frame.error === "string" && frame.error_type !== "empty_completion") {
      return { end: this.failure(failed(KINDS[frame.error_type ?? ""] ?? "model_error", frame)) };
    }
    return this.content(frame);
  }

  /** What the calls of the turn to its model took so far: said as each is over, and all there is of a turn that
   *  fails, is cancelled or writes nothing, whose end counts nothing. */
  private took({ usage, totals }: Frame): Record<string, never> {
    this.counted({
      input: count(totals?.input_tokens ?? usage?.input_tokens), output: count(totals?.output_tokens ?? usage?.output_tokens),
      reasoning: thoughtOf(totals?.reasoning_tokens ?? usage?.reasoning_tokens),
      cached: count(totals?.cache_read_tokens ?? usage?.cache_read_tokens), credits: amount(totals?.credits ?? usage?.credits),
      said: isRecord(usage) || isRecord(totals) ? { usage, totals } : null,
    });
    return {};
  }

  /** Adds what one more frame counts of the turn. The frame that follows a call and the end both say totals of the
   *  turn, which only grow: where the two differ, the larger is the one that knew more. */
  private counted(now: Usage): void {
    const { input, output, reasoning, cached, credits, said } = this.usage;
    this.usage = {
      input: most(input, now.input), output: most(output, now.output), reasoning: most(reasoning, now.reasoning),
      cached: most(cached, now.cached), credits: most(credits, now.credits), said: now.said ?? said,
    };
  }

  /** A failure on the way, with what the host had counted by then: it was paid for. */
  private failure(error: DataError): ModelEvent {
    return { type: "failed", error, ...(this.usage === NO_USAGE ? {} : { usage: this.usage, model: this.model }) };
  }

  private content(frame: Frame): { delta?: string } {
    const delta = frame.choices?.[0]?.delta;
    if (delta?.task_complete) this.complete(delta.task_complete);
    if (typeof delta?.content !== "string") return {};
    const text = this.whole.take(delta.content);
    if (!text) return {};
    this.text += text;
    this.gotText = true;
    return { delta: text };
  }

  private complete(done: TaskComplete): void {
    this.stop = stopOf(done.stop_reason, done.truncated === true);
    const usage = done.token_usage;
    this.counted({
      input: count(usage?.total_prompt_tokens), output: count(usage?.total_completion_tokens), reasoning: thoughtOf(usage?.total_reasoning_tokens),
      cached: count(usage?.total_cache_read_tokens), credits: amount(usage?.total_quota_consumed), said: isRecord(usage) ? usage : null,
    });
    if (typeof done.model === "string" && done.model) this.model = done.model;
  }

  /** The end of the turn: a failure when no character came and how it ended says why. One of blanks
   *  wrote: what it wrote and how it stopped are for whoever reads it to judge, as the server does. */
  end(): ModelEvent {
    const text = this.text.length >= this.shown.length ? this.text : this.shown;
    const why = text === "" ? unwritten({ text, thought: this.usage.reasoning ?? 0, stop: this.stop }) : null;
    const said = { stop: this.stop, usage: this.usage, model: this.model };
    return why ? { type: "failed", error: why, ...said } : { type: "done", ...said };
  }
}

/** The events of a call as they go by, its prompt noted as read once the host has shown that it was (`leaves`). */
async function* noted(read: Read, events: AsyncGenerator<ModelEvent>): AsyncGenerator<ModelEvent> {
  let by: string | null = null;
  for await (const event of events) {
    if (event.type === "meta") by = event.model ?? by;
    else if (event.type === "delta" || event.type === "whole") read({ by });
    else if (event.usage) read({ counted: event.usage.input, by: event.model ?? by });
    yield event;
  }
}

type Turn = Bounded & {
  session: string | null; runId: string; system: string; content: string; signal: AbortSignal; mark: string | null; reasons?: boolean;
};

/** A turn's prompt as its model reads it, whichever way it goes. */
export const promptOf = ({ system, content }: Pick<Turn, "system" | "content">): Prompt => ({ system, messages: [{ content }] });

/** A turn of a session: sent once, read live, and read back when the live stream goes quiet,
 *  breaks, or the link comes back. Never sent twice: a run the host may have had is read back.
 *  With no session (`session: null`), the prompt goes by a plain stream instead, its model known to
 *  reason or not (`reasons`). */
export async function* runTurn(a: Turn): AsyncGenerator<ModelEvent> {
  const { session, system, content, model, maxTokens, mark, reasons } = a;
  if (session === null) yield* stream({ system, messages: [{ role: "user", content }], model, maxTokens, mark, reasons }, a.signal);
  else yield* noted(leaves(model, promptOf(a), "turn"), inSession({ ...a, session }));
}

async function* inSession(a: Turn & { session: string }): AsyncGenerator<ModelEvent> {
  const host = await connect();
  const turn = host.agent.run(
    {
      app_session_uuid: a.session, content: a.content, run_id: a.runId, modelPreferences: hint(a.model), thinking: THINKING_OFF,
      maxTokens: a.maxTokens,
    },
    { firstFrameTimeoutMs: FIRST_FRAME_MS },
  );
  const reading = new Reading();
  const frames = turn[Symbol.asyncIterator]();
  const sentAt = host.mono();
  let lastFrame = sentAt;
  /** Whether the host has said anything of this run: from then on it has it, and writes it. */
  let heard = false;
  /** Whether it was left with its own call not answered at all: neither by a frame, nor by an error. */
  let unanswered = false;
  let woken = () => {};
  const back = new Promise<"back">((resolve) => (woken = () => resolve("back")));
  linkWatch.add(woken);
  let onAbort = () => {};
  const stopped = new Promise<"stopped">((resolve) => (onAbort = () => resolve("stopped")));
  a.signal.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      if (a.signal.aborted) return;
      const due = reading.gotText ? lastFrame + QUIET_MS : Math.min(sentAt + FIRST_FRAME_MS, lastFrame + QUIET_MS);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const quiet = new Promise<"quiet">((resolve) => (timer = setTimeout(() => resolve("quiet"), Math.max(due - host.mono(), 0))));
      let next: IteratorResult<Frame> | "quiet" | "back" | "stopped";
      try {
        next = await Promise.race([frames.next(), quiet, back, stopped]);
      } catch (error) {
        clearTimeout(timer);
        const failure = failureOf(error);
        // Refused before the host said a thing of it: the run was never taken, and nothing was
        // paid. Once the host has it, whatever breaks the read, it writes on: read it back, and its
        // status says what became of it.
        if (failure && !heard && !(reading.streamId ?? turn.streamId)) {
          yield { type: "failed", error: failure, atStart: true };
          return;
        }
        break;
      }
      clearTimeout(timer);
      if (next === "stopped" || a.signal.aborted) return;
      // Quiet for too long, the link back, or a stream that ended without its end: read it back.
      // The SDK is taken to hand its end frame to this loop, which was never measured: if it only
      // ended the loop, every turn would be read back once here, a status and its frames again.
      if (next === "quiet" || next === "back" || next.done) {
        unanswered = !heard && (next === "quiet" || next === "back");
        break;
      }
      heard = true;
      lastFrame = host.mono();
      const said = reading.take(next.value);
      if (said.meta) {
        yield { type: "meta", model: reading.model, streamId: reading.streamId ?? turn.streamId, ...(reading.thinking ? { thinking: true } : {}) };
      }
      if (said.delta) yield { type: "delta", text: said.delta };
      if (said.end) {
        yield said.end;
        return;
      }
    }
  } finally {
    linkWatch.delete(woken);
    a.signal.removeEventListener("abort", onAbort);
    // Not waited for: a stream left for its frames may never answer again. Whether leaving a live
    // stream cancels its run at the host was never measured: it is taken not to, as documented,
    // and the run is read back.
    void frames.return?.()?.catch(() => {});
  }
  if (a.signal.aborted) return;
  yield* replay({ session: a.session, runId: a.runId, streamId: reading.streamId ?? turn.streamId, after: reading.text, signal: a.signal, unanswered });
}

/** A turn already sent, read back: its status, then its frames page after page, then the
 *  session's history once the frames are gone. `after`: the text of this turn already given, of
 *  which nothing comes again. `resumed`: read by a page that did not send it, for which a run the
 *  host never had was lost with the window that was sending it. `unanswered`: the call that sent it, by
 *  this page, has had no answer yet, and may still be on its way. Nothing is ever sent again. A host that no
 *  longer answers ends it, never read back (UNANSWERED_MOST). */
export async function* replay(a: {
  session: string | null; runId: string; streamId: string | null; after: string; signal: AbortSignal; resumed?: boolean; unanswered?: boolean;
}): AsyncGenerator<ModelEvent> {
  // A reply written by a plain stream lives only in the page that read it.
  if (a.session === null) {
    yield { type: "failed", error: failed("window_closed") };
    return;
  }
  const host = await connect();
  const session = a.session;
  let status: RunState | null = null;
  let onItsWay = a.unanswered === true;
  const asking = patience(a.signal);
  const lost = (error: unknown): ModelEvent => ({ type: "failed", error: failed("model_connection_lost", error), unread: true });
  for (;;) {
    if (a.signal.aborted) return;
    try {
      status = await host.agent.runStatus({ app_session_uuid: session, run_id: a.runId });
    } catch (error) {
      if (passing(error)) {
        if (await asking.goesOn()) continue;
        yield lost(error);
        return;
      }
      asking.answered();
      const code = codeOf(error);
      // The host does not know this run, its session alive: it never left the page that sent it.
      if (code === "not_found") {
        if (onItsWay) {
          onItsWay = false;
          await wait(HELD_RUN_MS, a.signal);
          continue;
        }
        yield { type: "failed", error: failed(a.resumed ? "window_closed" : "model_connection_lost", error) };
        return;
      }
      if (KINDS[code ?? ""] === "window_closed") {
        yield* fromHistory(host, session, a.after, a.signal);
        return;
      }
      yield { type: "failed", error: failureOf(error)!, unread: true };
      return;
    }
    asking.answered();
    // A turn still waiting for its stream: asked again until it has one.
    if (!status.stream_id && !a.streamId && (status.status === "queued" || status.status === "running")) {
      await wait(FRAMES_EVERY_MS, a.signal);
      continue;
    }
    break;
  }
  const streamId = status.stream_id || a.streamId;
  if (!streamId) {
    yield* fromHistory(host, session, a.after, a.signal);
    return;
  }
  yield { type: "meta", model: typeof status.model === "string" && status.model ? status.model : null, streamId };
  // The text is put together again from the first frame: the live stream gives no frame's number,
  // as far as it was measured. A long reply costs every page of it again: one of 200 KB, some 130
  // pages at twenty a minute, takes longer than the host keeps its frames, and ends from history.
  const reading = new Reading(a.after);
  /** How much of the rebuilt text was given; null until it covers what had been shown. */
  let given: number | null = null;
  const fresh = (): ModelEvent | null => {
    if (given === null) {
      if (reading.text.length < a.after.length) return null;
      given = reading.text.length;
      // Rebuilt otherwise than it was shown: the rebuilt one is the reply's, whole.
      if (!reading.text.startsWith(a.after)) return { type: "whole", text: reading.text };
      return given > a.after.length ? { type: "delta", text: reading.text.slice(a.after.length) } : null;
    }
    if (reading.text.length === given) return null;
    const delta = reading.text.slice(given);
    given = reading.text.length;
    return { type: "delta", text: delta };
  };
  let seq = 0;
  for (;;) {
    if (a.signal.aborted) return;
    let page;
    try {
      page = await host.agent.frames({ stream_id: streamId, after_seq: seq, limit: FRAMES_PAGE });
    } catch (error) {
      if (passing(error)) {
        if (await asking.goesOn()) continue;
        yield lost(error);
        return;
      }
      // The frames are gone, or were never kept.
      if (status.status === "failed") {
        yield { type: "failed", error: failureOf(status.error) ?? failed("model_error", status.error), unread: true };
        return;
      }
      // From what the pages read so far gave: the history repeats none of it.
      yield* fromHistory(host, session, given === null ? a.after : reading.text.slice(0, given), a.signal);
      return;
    }
    asking.answered();
    for (const frame of page.frames) {
      seq = Math.max(seq, frame.seq);
      const said = reading.take(frame.payload);
      if (said.meta && reading.thinking) yield { type: "meta", model: reading.model, streamId, thinking: true };
      const event = fresh();
      if (event) yield event;
      if (said.end || frame.done) {
        yield said.end ?? reading.end();
        return;
      }
    }
    if (page.complete) {
      yield reading.end();
      return;
    }
    await wait(FRAMES_EVERY_MS, a.signal);
  }
}

/** The text of a message the history gives: a string, or blocks joined by their text. */
function textOfMessage(message: HistoryMessage): string {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content.map((block) => (typeof (block as { text?: unknown })?.text === "string" ? (block as { text: string }).text : "")).join("");
}

/** The reply as the session's history keeps it, after what was given; a window closed when the
 *  history has nothing more of it. Asked for as many times as anything else of a reading: what led here
 *  was an answer. */
async function* fromHistory(host: AnnaHost, session: string, after: string, signal: AbortSignal): AsyncGenerator<ModelEvent> {
  const asking = patience(signal);
  for (;;) {
    if (signal.aborted) return;
    let messages: HistoryMessage[];
    try {
      messages = (await host.agent.history({ app_session_uuid: session, limit: HISTORY_LIMIT })).messages;
    } catch (error) {
      if (passing(error)) {
        if (await asking.goesOn()) continue;
        yield { type: "failed", error: failed("model_connection_lost", error), unread: true };
        return;
      }
      yield { type: "failed", error: failed("window_closed", error) };
      return;
    }
    // The model's messages are taken to say so by their role, or by a type as some histories do:
    // the shape of the platform's was never measured.
    const reply = [...messages].reverse().find((m) => m.role === "assistant" || m.type === "ai");
    if (!reply) {
      yield { type: "failed", error: failed("window_closed") };
      return;
    }
    const text = wellFormed(textOfMessage(reply));
    // The history keeps the reply as it was written: what was shown is the start of it, or it is
    // the reply in its place. One that holds less than was shown, a run cut midway or blocks with
    // no text, takes nothing away: the words shown stay the reply's, as with the frames.
    if (text.length >= after.length) {
      if (!text.startsWith(after)) yield { type: "whole", text };
      else if (text.length > after.length) yield { type: "delta", text: text.slice(after.length) };
    }
    yield { type: "done", stop: null, usage: NO_USAGE, model: null };
    return;
  }
}

/** Between two asks of how a run stands, when the first was not answered. */
const ASK_AGAIN_MS = 1_000;

/** What is known of whether the host had a run: it `had` it, it `never` had it, its session is `closed`, by a page that
 *  ended its turn or by the host long after its window, or `nothing`. */
export type Had = "had" | "never" | "closed" | "nothing";

/** What the host says of it with a refusal, by its code. */
export const hadBy = (code: string | null): Had => (code === "not_found" ? "never" : code === "session_revoked" ? "closed" : "nothing");

/** Asks the host whether it had a run: again while its answer is lost, until `gone` says that nobody waits for it.
 *  Never fails. */
export async function hadRun(session: string, runId: string, gone: () => boolean): Promise<Had> {
  for (;;) {
    try {
      await (await connect()).agent.runStatus({ app_session_uuid: session, run_id: runId });
      return "had";
    } catch (error) {
      if (!passing(error)) return hadBy(codeOf(error));
    }
    await new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_MS));
    if (gone()) return "nothing";
  }
}

/** What the host says a turn took, for whoever left its reading before its end: a turn stopped, or cut where its
 *  reply was over, is paid for as any other, and the host says what it took only once it has let its model go. Read
 *  from the frames it keeps, a page at a time, looked for at once, a second later, then less and less often down to
 *  the pace a turn is read back at, until they hold that end. Null when they end without a word of it, as an older
 *  platform's do of a turn cancelled, when they are gone, or once `gone` says that nobody waits for it. Never
 *  fails. */
export async function tookBy(session: string, runId: string, streamId: string | null, gone: () => boolean): Promise<Usage | null> {
  const reading = new Reading();
  const said = () => (reading.usage === NO_USAGE ? null : reading.usage);
  let stream = streamId;
  for (let [seq, waits] = [0, 0]; ;) {
    let more = false;
    try {
      const { agent } = await connect();
      stream ??= (await agent.runStatus({ app_session_uuid: session, run_id: runId })).stream_id || null;
      const page = stream ? await agent.frames({ stream_id: stream, after_seq: seq, limit: FRAMES_PAGE }) : null;
      for (const frame of page?.frames ?? []) {
        seq = Math.max(seq, frame.seq);
        if (reading.take(frame.payload).end || frame.done) return said();
      }
      if (page?.complete) return said();
      more = page !== null && page.frames.length >= FRAMES_PAGE;
    } catch (error) {
      if (!passing(error)) return null;
    }
    // A full page has another behind it, there already.
    if (!more) await new Promise((resolve) => setTimeout(resolve, Math.min(ASK_AGAIN_MS * ++waits, FRAMES_EVERY_MS)));
    if (gone()) return null;
  }
}

/** Asks the host to stop a turn, at best: it may write on for a while. Never fails. */
export async function cancelRun(session: string, runId: string): Promise<void> {
  try {
    await (await connect()).agent.cancel({ app_session_uuid: session, run_id: runId });
  } catch {
    // At best: a turn not stopped ends by itself, and its frames say how.
  }
}

/** Ends a session once its reply is kept. Never fails: one left behind expires at the host. */
export async function closeSession(session: string): Promise<void> {
  try {
    await (await connect()).agent.remove({ app_session_uuid: session });
  } catch {
    // The host revokes a session left behind by itself.
  }
}

function requestOf(a: PlainCall): LlmRequest {
  return {
    systemPrompt: a.system, messages: a.messages, modelPreferences: hint(a.model), thinking: THINKING_OFF, maxTokens: a.maxTokens,
  };
}

/** An amount the host says: any number that can be one, as an Energy is rarely whole. */
export const amount = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);

const usageOf = ({ usage, _meta }: { usage?: LlmUsage; _meta?: LlmMeta }): Usage => ({
  input: count(usage?.inputTokens), output: count(usage?.outputTokens), reasoning: thoughtOf(usage?.reasoningTokens), cached: null,
  credits: amount(_meta?.quotaConsumed),
  said: isRecord(usage) || isRecord(_meta) ? { ...usage, ...(_meta ? { _meta } : {}) } : null,
});

/** A plain call answered whole. A failure throws its kind; a call whose answer was lost cannot be
 *  read back, and is the connection to the model lost. */
export async function complete(a: PlainCall): Promise<{ text: string; stop: string | null; usage: Usage; model: string | null }> {
  const host = await connect();
  const read = leaves(a.model, a, "plain");
  try {
    const answer = await host.llm.complete(requestOf({ ...a, maxTokens: Math.min(a.maxTokens, COMPLETE_MAX) }), a.mark);
    read({ counted: usageOf(answer).input, by: answer.model });
    return {
      text: wellFormed(typeof answer.content?.text === "string" ? answer.content.text : ""),
      stop: stopOf(answer.stopReason), usage: usageOf(answer),
      model: typeof answer.model === "string" && answer.model ? answer.model : null,
    };
  } catch (error) {
    throw failureOf(error) ?? failed("model_connection_lost", error);
  }
}

/** A plain call read as it is written. Its text is the pieces it gave, never the one its end may
 *  carry, which the host leaves out of a long one. A stream that says nothing for `QUIET_MS`, or
 *  for `THINKING_MS` before the first word of a model known to reason, is lost: one read before a
 *  phone locked may say nothing more, not even its end, and a plain call cannot be read back. Stopped
 *  (`signal`), it ends there and then, whatever it was waiting for. */
export async function* stream(a: PlainCall, signal: AbortSignal): AsyncGenerator<ModelEvent> {
  yield* noted(leaves(a.model, a, "plain"), streamed(a, signal));
}

async function* streamed(a: PlainCall, signal: AbortSignal): AsyncGenerator<ModelEvent> {
  const host = await connect();
  if (signal.aborted) return;
  const whole = new WholeCharacters();
  let text = "";
  let heard = false;
  // Its own signal: a stream left before its end (stopped, quiet, failed, or no longer read) is closed
  // at the host, which a frame still awaited would otherwise keep open for the life of the page.
  const own = new AbortController();
  let onAbort = () => {};
  const stopped = new Promise<"stopped">((resolve) => (onAbort = () => resolve("stopped")));
  signal.addEventListener("abort", onAbort, { once: true });
  let frames: AsyncIterator<LlmFrame> | null = null;
  let ended = false;
  try {
    frames = host.llm.stream(requestOf(a), own.signal, a.mark)[Symbol.asyncIterator]();
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const patience = a.reasons && text === "" ? THINKING_MS : QUIET_MS;
      const quiet = new Promise<"quiet">((resolve) => (timer = setTimeout(() => resolve("quiet"), patience)));
      let next: IteratorResult<LlmFrame> | "quiet" | "stopped";
      try {
        next = await Promise.race([frames.next(), quiet, stopped]);
      } finally {
        clearTimeout(timer);
      }
      if (next === "stopped" || signal.aborted) return;
      if (next === "quiet") {
        yield { type: "failed", error: failed("model_connection_lost") };
        return;
      }
      if (next.done) {
        ended = true;
        break;
      }
      const frame = next.value;
      heard = true;
      if (frame.event === "model_token") {
        const piece = whole.take(typeof frame.text === "string" ? frame.text : "");
        if (piece) {
          text += piece;
          yield { type: "delta", text: piece };
        }
      } else if (frame.event === "error") {
        yield { type: "failed", error: failureOf(frame) ?? failed("model_error", frame) };
        return;
      } else if (frame.event === "complete") {
        const stop = stopOf(frame.stopReason);
        const usage = usageOf(frame);
        // As a turn ends: one of blanks wrote.
        const why = text === "" ? unwritten({ text, thought: usage.reasoning ?? 0, stop }) : null;
        const model = typeof frame.model === "string" && frame.model ? frame.model : null;
        yield why ? { type: "failed", error: why, stop, usage, model } : { type: "done", stop, usage, model };
        return;
      }
    }
  } catch (error) {
    if (signal.aborted) return;
    const failure = failureOf(error);
    if (failure && !heard) yield { type: "failed", error: failure, atStart: true };
    else yield { type: "failed", error: failure ?? failed("model_connection_lost", error) };
    return;
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (!ended) {
      own.abort();
      // Not waited for: a stream that never answers its next frame may never answer this either.
      void frames?.return?.()?.catch(() => {});
    }
  }
  // Ended with no end: the rest of it cannot be read back.
  if (!signal.aborted) yield { type: "failed", error: failed("model_connection_lost") };
}
