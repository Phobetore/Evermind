import {
  SYSTEM_MAX, type Catalog, type CatalogEntry, type Frame, type ListedThinking, type LlmAnswer, type LlmFrame, type LlmRequest, type RunState,
  type TaskComplete,
} from "../host";

/** What the host's models do in a test, as the platform was measured to do it: a turn runs by the
 *  host's clock whether a window reads it or not, its frames can be read back for a while after
 *  it ends, its history while its session lives, and a session dies some time after the window
 *  that opened it was closed, never when it is reloaded. Shared by every window of a FakeStore. */

/** The three kinds of call to a model, each with its own answers. */
export type ModelCall = "run" | "complete" | "stream";

/** What a model writes for one call. */
export type Script = {
  /** What it writes, piece by piece. A piece may end in the middle of an emoji. */
  pieces: string[];
  /** Ms before the first piece; 200 by default. */
  firstAfter?: number;
  /** Ms between two pieces; 50 by default. */
  every?: number;
  stop?: "endTurn" | "maxTokens" | "contentFilter" | "toolUse";
  /** A refusal at the start (`after: -1`), or a failure after `after` pieces. `queue_timeout` and
   *  `task_cancelled` come as a frame of their own, any other code as an error frame, then the end.
   *  `transport`: no code at all; in a turn, the window's link drops after `after` pieces while
   *  the host writes on to the end. `inRun`: the failure is said by a piece of the turn's own stream,
   *  its code as `error_type`. */
  fail?: { code: string; message?: string; after: number; data?: Record<string, unknown>; inRun?: true };
  usage?: { prompt: number; completion: number; reasoning?: number };
  /** The Energy the host says it took. A turn says it twice, in the frame `context` that follows each
   *  call to its model and in the count of its end, the same in both unless told one by one here; one
   *  with none is an older platform's, which has no such frame. `priced`: what its list makes of what was read, read
   *  again and written (`taken`), or what a function makes of that. */
  credits?: number | Told | "priced" | ((taken: number) => number | Told);
  /** Pieces still written after a cancel; `cancelLag` by default. */
  afterCancel?: number;
  /** The model the host says it served; the hint asked for, or `SERVED`, by default. */
  model?: string;
  /** Its status names no stream while it waits in line, as a host may: what it does was never
   *  measured. */
  namedLate?: boolean;
  /** It reasons before its first word, whatever the page asked for: the first frame of its turn
   *  says so, as documented, and nothing of what it thinks ever comes. */
  reasons?: boolean;
};

/** What a turn says it took, where the two places that say it differ, or only one of them does. */
export type Told = { context?: number; end?: number };

/** What a call asked, for `answer` to pick its script from. */
export type Ask = {
  window: string; run_id?: string; content?: string; system?: string; maxTokens?: number | null; request?: LlmRequest; mark?: string | null;
};

export type RunRecord = {
  /** The id of the window that sent it. */
  window: string;
  session: string;
  run_id: string;
  stream_id: string;
  system: string;
  content: string;
  /** The model asked for, by its hint, or null. */
  model: string | null;
  maxTokens: number | null;
  thinking: unknown;
  /** The conversation whose turn root named this run when it came, and that root's reply; null
   *  when none did. */
  conv: string | null;
  reply_id: string | null;
  script: Running;
  /** How many of the tokens it read its model had read lately (`FakeModel.again`). */
  again: number;
  at: number;
  cancelledAt: number | null;
  /** When its end frame comes, and what it wrote by then: kept up to date as it is read. */
  until: number;
  written: string;
  status: RunState["status"];
};

/** `read`: when its model had read it, null for one turned away by then; `served`: that model; `took`: the Energy it took. */
export type LlmRecord = {
  window: string; mark: string | null; request: LlmRequest; at: number; until: number; read?: number | null; served?: string; took?: number | null;
};

/** A script as its call runs, what it took worked out. */
type Running = Required<Pick<Script, "pieces" | "firstAfter" | "every">> & Omit<Script, "credits"> & { credits?: number | Told };

/** A call the host turned away before any model had it: in none of the lists of those it took. */
export type RefusedRecord = { call: ModelCall; window: string; run_id: string | null; mark: string | null; at: number };

/** `at`: when it was made; `last`: when a call last named it. */
type Session = { window: string; system: string; revoked: boolean; at: number; last: number };
type Dated = { seq: number; t: number; payload: Frame; done: boolean };
type Started = { id: string; at: number; script: Running; served: string };

/** What the host adds to a turn's count, in a unit it never says: no Energy, whatever it looks like. */
const ESTIMATED = 0.0123;
/** What the host says its model reads at once. */
const WINDOW = 1_048_576;
/** What the platform takes for a token its model has just read, of the price of one it reads: 6.0 Energy a million for
 *  57.47, worked out from what it took for prompts of a known count, one after the other, on 2 January 2027. */
export const AGAIN_SHARE = 6 / 57.47;
/** The model a host serves when the call names none. */
export const SERVED = "fake-default";
/** Documented: past about 48 KB of text, the last frame of a stream leaves the text out. */
const TEXT_OMITTED_PAST = 48 * 1024;
const FRAMES_PER_PAGE = 500;
/** Documented, never measured: counted here for the whole store, which is one person's. */
const FRAME_CALLS_A_MINUTE = 30;
/** Never measured: the most `history` gives, and its shape (`{ role, content }`, the content a
 *  plain string, newest last). */
const HISTORY_MOST = 200;
const FORBIDDEN = ["<system>", "</system>", "<safety"];

const perMillion = (inputCU: number, outputCU: number) => ({ unit: "per_million_tokens", inputCU, outputCU });
/** An entry of the list that writes, whole as the platform gives one. */
const writer = (
  modelName: string, displayName: string, pricing: CatalogEntry["pricing"], thinking: ListedThinking, maxOutputTokens = 131_072, contextLength = WINDOW,
): CatalogEntry => ({
  modelName, displayName, serviceTypes: ["text"], isUserPreferred: false, isPlatformDefault: false,
  capabilities: { contextLength, maxOutputTokens, supportsFunctionCalling: true, supportsStructuredOutput: true, supportsVision: true, thinking },
  pricing,
});
/** What the list says of thinking that stops when it is asked to, and of thinking that never does. */
const CUT: ListedThinking = { supported: true, canDisable: true, defaultEnabled: true, supportsBudget: true };
const NEVER_CUT: ListedThinking = { supported: true, canDisable: false, defaultEnabled: true, supportsBudget: false, levels: ["low", "medium", "high"], defaultLevel: "medium" };
/** The host's list, shaped as it was read: the model the hint asks for, the one served to a call that names none, one
 *  that takes nothing, a medium, priced in a unit of its own, and what the platform's own list holds that a page could
 *  take for a cheap model that writes: one that draws and is marked as writing, one that never stops thinking, one that
 *  reads for next to nothing and writes very dearly, and the default and the person's own, which say neither what they
 *  take nor what they read. `maker/fake-plain` is the cheapest that writes, after the one asked for. */
const CATALOG: Catalog = {
  models: [
    writer("maker/fake-painter", "Fake Painter", perMillion(20, 40), { supported: false }, 8_192),
    writer("qwen3.8-flash", "Qwen 3.8 Flash", perMillion(129, 405), CUT),
    writer("maker/fake-talker", "Fake Talker", perMillion(1, 6_000), { ...CUT, levels: ["low", "high", "max"], defaultLevel: "high" }),
    writer("maker/fake-thinker", "Fake Thinker", perMillion(30, 60), NEVER_CUT),
    writer("maker/fake-plain", "Fake Plain", perMillion(150, 300), CUT, 65_536),
    writer(SERVED, "Fake Default", perMillion(200, 800), CUT),
    writer("fake-free", "Fake Free", perMillion(0, 0), CUT),
    { modelName: "maker/fake-listener", displayName: "Fake Listener", serviceTypes: ["stt", "text"], isUserPreferred: true, isPlatformDefault: true, capabilities: {} },
    { modelName: "fake-image", displayName: "Fake Image", serviceTypes: ["image_gen", "image_edit"], isUserPreferred: false, isPlatformDefault: true, pricing: { unit: "per_image", cuPerImage: 40 } },
  ],
  quota: { remainingCU: 1000 },
};

/** What the platform throws for a model call: an object with a code and a message. */
export class ModelError extends Error {
  code: string;
  /** What the host says with a refusal, as it documents for one for credits; absent when it says
   *  nothing more. */
  declare data?: Record<string, unknown>;
  constructor(code: string, message = code, data?: Record<string, unknown>) {
    super(message);
    this.code = code;
    if (data !== undefined) this.data = data;
  }
}

/** A failure with no code, as a lost connection would be. */
export const lostLink = () => new Error("The connection to the host was lost.");

const refusal = (code: string, message?: string, data?: Record<string, unknown>) =>
  (code === "transport" ? lostLink() : new ModelError(code, message, data));

let counter = 0;
const uid = (prefix: string) => `${prefix}_${Math.random().toString(36).slice(2, 10)}${(++counter).toString(36)}`;

/** The ids the host draws start over: a test that plays the same thing twice gets the same ids. */
export function restartIds(): void {
  counter = 0;
}

/** A prompt as its model reads it, the system prompt first. */
const wholeOf = (system: string, contents: readonly string[]) => [system, ...contents].join("\u0000");
const textOf = ({ systemPrompt = "", messages }: LlmRequest) => wholeOf(systemPrompt, messages.map(({ content }) => content));

/** How far two texts are the same from their beginning. */
function alike(a: string, b: string): number {
  const most = Math.min(a.length, b.length);
  let n = 0;
  while (n < most && a.charCodeAt(n) === b.charCodeAt(n)) n++;
  return n;
}

const hintOf = (preferences: unknown): string | null => {
  const name = (preferences as { hints?: { name?: unknown }[] } | undefined)?.hints?.[0]?.name;
  return typeof name === "string" && name ? name : null;
};

export class FakeModel {
  /** Five minutes after a turn ends, its frames are gone: the bottom of what was measured. */
  framesKeptMs = 5 * 60_000;
  /** Fifteen minutes after its window closed, a session is revoked: the bottom of what was
   *  measured. */
  sessionsKeptMs = 15 * 60_000;
  /** Documented: a session no call has named for thirty minutes expires, its window open or not.
   *  Whether a read keeps it alive, and whether a turn being written does, was never measured:
   *  both are taken to here. */
  sessionIdleMs = 30 * 60_000;
  /** Documented: a session ends a day after it was made, however much it is used. */
  sessionMaxMs = 24 * 60 * 60_000;
  /** Pieces written after a cancel: the host stops at its next checkpoint, documented as every
   *  thirty events or so. The most, so that nothing counts on a cancel being quick. */
  cancelLag = 30;
  /** What its models read again is counted by whole blocks: of 1,024 tokens, or of 256 on some of its servers. */
  blockTokens = 1_024;
  /** How its models count a text, for a test whose words are not all of one language: as the count of the whole shares them
   *  out, character by character, when it is not told. */
  tokensOf: ((text: string) => number) | null = null;
  /** How long what was read is kept to be read again: six minutes was, seven was not. */
  readKeptMs = 6 * 60_000;
  fallback: Script = { pieces: ["Hel", "lo."] };

  /** Every turn sent: one sent twice is in it twice. */
  runs: RunRecord[] = [];
  completions: LlmRecord[] = [];
  streams: LlmRecord[] = [];
  refused: RefusedRecord[] = [];
  sessions = new Map<string, Session>();

  private closedAt = new Map<string, number>();
  private catalog = CATALOG;
  private queues: Record<ModelCall, Script[]> = { run: [], complete: [], stream: [] };
  private answers: Partial<Record<ModelCall, (ask: Ask) => Script>> = {};
  private frameCalls: number[] = [];
  private change: { promise: Promise<void>; wake: () => void } | null = null;
  private started = new Map<string, Started>();
  private readonly now: () => number;
  private readonly rootNaming: (runId: string) => { conv: string; reply_id: string | null } | null;

  constructor(now: () => number, rootNaming: FakeModel["rootNaming"] = () => null) {
    this.now = now;
    this.rootNaming = rootNaming;
  }

  /** The answer of one kind of call, drawn from what it asks: calls that cross each other each
   *  get their own, whatever the order they come in. */
  answer(kind: ModelCall, fn: (ask: Ask) => Script): void {
    this.answers[kind] = fn;
  }

  /** The list the host gives from now on; with no `quota`, it says nothing of what is left. */
  setCatalog(catalog: Catalog): void {
    this.catalog = catalog;
  }

  /** The next calls of this kind answer these scripts, in order; then `answer`, then `fallback`. */
  queue(kind: ModelCall, ...scripts: Script[]): void {
    this.queues[kind].push(...scripts);
  }

  /** The window `id` was closed at `at`: its sessions are revoked `sessionsKeptMs` later. */
  closed(id: string, at: number): void {
    if (!this.closedAt.has(id)) this.closedAt.set(id, at);
  }

  /** The same window opened again, as a reload does: its sessions still alive stay so. */
  reopened(id: string): void {
    const at = this.closedAt.get(id);
    if (at === undefined) return;
    if (this.now() > at + this.sessionsKeptMs) {
      for (const session of this.sessions.values()) if (session.window === id) session.revoked = true;
    }
    this.closedAt.delete(id);
  }

  /** Settles at the next change of a turn's course, as a cancel makes: a live read waiting for
   *  its next frame looks again. */
  changed(): Promise<void> {
    if (!this.change) {
      let wake = () => {};
      const promise = new Promise<void>((resolve) => (wake = resolve));
      this.change = { promise, wake };
    }
    return this.change.promise;
  }

  private scriptFor(kind: ModelCall, ask: Ask): Script {
    return this.queues[kind].shift() ?? this.answers[kind]?.(ask) ?? this.fallback;
  }

  /** The prompts this model has read by now and still holds: each since its first word, or since it would have come. */
  private held(model: string): string[] {
    const now = this.now();
    const fresh = (at: number, read: number | null | undefined) => read != null && read <= now && now <= at + this.readKeptMs;
    const runs = this.runs.filter((run) => {
      const first = run.at + run.script.firstAfter;
      const { fail } = run.script;
      const turnedAway = fail !== undefined && fail.after === 0 && fail.code !== "empty_completion" && fail.code !== "transport";
      return (run.script.model ?? run.model ?? SERVED) === model && fresh(run.at, turnedAway || (run.cancelledAt !== null && run.cancelledAt < first) ? null : first);
    });
    const plain = [...this.completions, ...this.streams].filter(({ at, read, served }) => served === model && fresh(at, read));
    return [...runs.map(({ system, content }) => wholeOf(system, [content])), ...plain.map(({ request }) => textOf(request))];
  }

  /** How many of a prompt's tokens its model reads again: those of the longest beginning it shares with one it holds, as
   *  the count of the whole shares them out, by whole blocks. */
  private again(model: string, text: string, tokens: number): number {
    const shared = Math.max(0, ...this.held(model).map((other) => alike(other, text)));
    const same = this.tokensOf ? this.tokensOf(text.slice(0, shared)) : (tokens * shared) / Math.max(text.length, 1);
    return Math.floor(Math.min(same, tokens) / this.blockTokens) * this.blockTokens;
  }

  /** A script as its call begins: with what it takes by the list, where it says that it is priced. */
  private begun(script: Script, model: string, text: string): { script: Running; again: number } {
    const { credits, ...rest } = script;
    const { prompt = 0, completion = 0 } = script.usage ?? {};
    const again = this.again(model, text, prompt);
    const { inputCU, outputCU } = (this.catalog.models.find(({ modelName }) => modelName === model)?.pricing ?? {}) as { inputCU?: number; outputCU?: number };
    const taken = inputCU === undefined || outputCU === undefined ? null
      : ((prompt - again) * inputCU + again * inputCU * AGAIN_SHARE + completion * outputCU) / 1e6;
    const its = typeof credits === "function" ? (taken === null ? undefined : credits(taken)) : credits === "priced" ? taken ?? undefined : credits;
    const running: Running = { ...rest, pieces: [...script.pieces], firstAfter: script.firstAfter ?? 200, every: script.every ?? 50 };
    return { script: its === undefined ? running : { ...running, credits: its }, again };
  }

  /** Why a session takes no more calls, as the platform's code, or null while it lives. */
  private ended(uuid: unknown): "APP_SESSION_REVOKED" | "APP_SESSION_EXPIRED" | null {
    const session = typeof uuid === "string" ? this.sessions.get(uuid) : undefined;
    if (!session || session.revoked) return "APP_SESSION_REVOKED";
    const now = this.now();
    const closed = this.closedAt.get(session.window);
    if (closed !== undefined && now > closed + this.sessionsKeptMs) return "APP_SESSION_REVOKED";
    if (now > session.at + this.sessionMaxMs) return "APP_SESSION_EXPIRED";
    let busy = session.last;
    for (const run of this.runs) {
      if (run.session !== uuid) continue;
      this.timeline(run);
      busy = Math.max(busy, run.until);
    }
    return now > busy + this.sessionIdleMs ? "APP_SESSION_EXPIRED" : null;
  }

  /** Refuses a call in a session that is gone; one that lives is named now, which keeps it from
   *  idling. */
  private named(uuid: unknown): Session {
    const code = this.ended(uuid);
    if (code) throw new ModelError(code);
    const session = this.sessions.get(String(uuid))!;
    session.last = this.now();
    return session;
  }

  /** A turn's frames, each dated by the host's clock, and its end. */
  private timeline(run: RunRecord): Dated[] {
    const s = run.script;
    const out: Dated[] = [];
    let seq = 1;
    const ids = { run_id: run.run_id, stream_id: run.stream_id };
    const served = s.model ?? run.model ?? SERVED;
    out.push({
      seq: seq++, t: run.at, done: false,
      payload: {
        // A text-only session: the host grants it no tool, which this frame is documented to say.
        event: "run_meta", ...ids, model: served, max_output_tokens: run.maxTokens ?? undefined, granted_tools: [],
        thinking: { requested: run.thinking ?? null, effective: { enabled: s.reasons === true } },
      },
    });
    const n = s.pieces.length;
    const first = run.at + s.firstAfter;
    const at = (i: number) => first + s.every * i;
    const stop = s.stop ?? "endTurn";
    const { prompt = 0, completion = 0, reasoning = 0 } = s.usage ?? {};
    const took = toldOf(s.credits);
    const complete = (status: string): Frame => {
      const done: TaskComplete = {
        status, model: served, provider: "fake", stop_reason: stop, truncated: stop === "maxTokens",
        max_output_tokens: run.maxTokens ?? undefined,
        token_usage: {
          total_prompt_tokens: prompt, total_completion_tokens: completion, total_estimated_cost: ESTIMATED,
          ...(took ? {
            total_calls: 1, total_tokens: prompt + completion, total_cache_creation_tokens: 0, total_cache_read_tokens: run.again,
            total_reasoning_tokens: reasoning, ...(took.end === undefined ? {} : { total_quota_consumed: took.end }),
          } : {}),
        },
      };
      return { event: "sse", ...ids, choices: [{ delta: { task_complete: done } }] };
    };
    /** What its call to the model took, said once that call is over, however it ended. */
    const context = (): Frame => {
      const counted = { input_tokens: prompt, output_tokens: completion, cache_read_tokens: run.again, cache_write_tokens: 0, credits: took!.context };
      return {
        event: "context", ...ids, call: 1, model: served, window: WINDOW,
        usage: { ...counted, reasoning_tokens: reasoning, thinking_credits: 0 }, totals: { calls: 1, ...counted },
      };
    };
    let last = n;
    let terminal: Frame = complete("completed");
    let status: RunState["status"] = "completed";
    const failure = s.fail && s.fail.code !== "transport" && s.fail.after >= 0 ? s.fail : null;
    if (failure) {
      last = Math.min(n, failure.after);
      const own = failure.code === "queue_timeout" || failure.code === "task_cancelled";
      terminal = own ? { event: failure.code, ...ids }
        : failure.inRun ? { event: "sse", ...ids, error: failure.message ?? failure.code, error_type: failure.code }
        : { event: "error", ...ids, code: failure.code, message: failure.message ?? failure.code };
      status = failure.code === "task_cancelled" ? "cancelled" : "failed";
    }
    let end = last > 0 ? at(last - 1) : first;
    if (run.cancelledAt !== null) {
      if (run.cancelledAt < first) {
        // Not started yet: dropped at once, as a turn still in line is.
        last = 0;
        end = run.cancelledAt;
        terminal = { event: "task_cancelled", ...ids };
        status = "cancelled";
      } else {
        const before = Math.min(n, Math.floor((run.cancelledAt - first) / s.every) + 1);
        const upTo = Math.min(n, before + (s.afterCancel ?? this.cancelLag));
        if (upTo < last || (upTo === last && status === "completed")) {
          last = upTo;
          end = at(last - 1);
          terminal = { event: "task_cancelled", ...ids };
          status = "cancelled";
        }
      }
    }
    for (let i = 0; i < last; i++) {
      out.push({ seq: seq++, t: at(i), done: false, payload: { event: "sse", ...ids, choices: [{ delta: { content: s.pieces[i] } }] } });
    }
    // Turned away before a word, or dropped from the host's line, no model was called.
    const called = last > 0 || (run.cancelledAt === null && (!failure || failure.code === "empty_completion"));
    if (called && took?.context !== undefined) out.push({ seq: seq++, t: end, done: false, payload: context() });
    out.push({ seq: seq++, t: end, done: false, payload: terminal });
    out.push({ seq: seq++, t: end, done: true, payload: { event: "end", run_id: run.run_id } });
    run.until = end;
    run.written = s.pieces.slice(0, last).join("");
    run.status = status;
    return out;
  }

  /** What a turn's frames say it took, once they all came; null when they say nothing of it. */
  tookOf(run: RunRecord): number | null {
    const said = this.timeline(run).flatMap(({ payload }) => [
      payload.totals?.credits, payload.choices?.[0]?.delta?.task_complete?.token_usage?.total_quota_consumed,
    ]).filter((amount) => amount !== undefined);
    return said.length ? Math.max(...said) : null;
  }

  private statusOf(run: RunRecord): RunState["status"] {
    this.timeline(run);
    return run.status;
  }

  private byStream(streamId: unknown): RunRecord | undefined {
    return this.runs.findLast((run) => run.stream_id === streamId);
  }

  /** What the host does with a call, at once. A completion answers once its model is done. */
  apply(call: string, args: Record<string, unknown>, window: string): unknown {
    try {
      return this.applied(call, args, window);
    } catch (error) {
      if (call === "run" || call === "complete" || call === "stream") {
        this.refused.push({ call, window, run_id: (args.run_id as string) ?? null, mark: (args.mark as string | null) ?? null, at: this.now() });
      }
      throw error;
    }
  }

  private applied(call: string, args: Record<string, unknown>, window: string): unknown {
    const now = this.now();
    // As it would come over the wire: what one page does to its answer reaches no other.
    if (call === "catalog") return JSON.parse(JSON.stringify(this.catalog));
    if (call === "session") {
      const system = String(args.system_prompt ?? "");
      const lower = system.toLowerCase();
      if (FORBIDDEN.some((mark) => lower.includes(mark))) throw new ModelError("APP_INVALID_REQUEST", "forbidden token in the system prompt");
      if (system.length > SYSTEM_MAX) throw new ModelError("APP_INVALID_REQUEST", "system prompt too long");
      const uuid = uid("aps");
      this.sessions.set(uuid, { window, system, revoked: false, at: now, last: now });
      return { app_session_uuid: uuid };
    }
    if (call === "run") {
      const session = this.named(args.app_session_uuid);
      const content = typeof args.content === "string" ? args.content : "";
      if (!content.trim()) throw new ModelError("APP_INVALID_REQUEST", "content must not be blank");
      const max = args.maxTokens;
      if (max !== undefined && !(Number.isInteger(max) && (max as number) >= 1 && (max as number) <= 65_536)) {
        throw new ModelError("APP_INVALID_REQUEST", "maxTokens out of range");
      }
      const runId = String(args.run_id);
      const maxTokens = typeof max === "number" ? max : null;
      const asked = this.scriptFor("run", { window, run_id: runId, content, system: session.system, maxTokens });
      if (asked.fail?.after === -1) throw refusal(asked.fail.code, asked.fail.message, asked.fail.data);
      const model = hintOf(args.modelPreferences);
      const { script, again } = this.begun(asked, asked.model ?? model ?? SERVED, wholeOf(session.system, [content]));
      const root = this.rootNaming(runId);
      const run: RunRecord = {
        window, session: String(args.app_session_uuid), run_id: runId, stream_id: uid("strm"),
        system: session.system, content, model, again,
        maxTokens, thinking: args.thinking ?? null,
        conv: root?.conv ?? null, reply_id: root?.reply_id ?? null,
        script, at: now, cancelledAt: null, until: now, written: "", status: "queued",
      };
      this.timeline(run);
      this.runs.push(run);
      return { run_id: runId, stream_id: run.stream_id };
    }
    if (call === "cancel") {
      this.named(args.app_session_uuid);
      const run = this.runs.findLast((r) => r.run_id === args.run_id && r.session === args.app_session_uuid);
      if (run && run.cancelledAt === null && now < run.until) {
        run.cancelledAt = now;
        this.timeline(run);
        this.change?.wake();
        this.change = null;
      }
      return { cancelled: true };
    }
    if (call === "runStatus") {
      this.named(args.app_session_uuid);
      const run = this.runs.findLast((r) => r.run_id === args.run_id && r.session === args.app_session_uuid);
      if (!run) throw new ModelError("not_found");
      const status = this.statusOf(run);
      const shown = now < run.at + run.script.firstAfter && run.cancelledAt === null ? "queued" : now < run.until ? "running" : status;
      const named = !(run.script.namedLate && shown === "queued");
      return {
        status: shown, run_id: run.run_id, stream_id: named ? run.stream_id : null, model: run.script.model ?? run.model ?? SERVED,
        ...(shown === "failed" && run.script.fail ? { error: { code: run.script.fail.code } } : {}),
      };
    }
    if (call === "frames") {
      const run = this.byStream(args.stream_id);
      // The archive goes with its session, or ends before it.
      if (!run || this.ended(run.session)) throw new ModelError("not_found");
      const timeline = this.timeline(run);
      if (now > run.until + this.framesKeptMs) throw new ModelError("not_found");
      this.frameCalls = this.frameCalls.filter((t) => t > now - 60_000);
      if (this.frameCalls.length >= FRAME_CALLS_A_MINUTE) throw new ModelError("rate_limited");
      this.frameCalls.push(now);
      const most = Math.min(Math.max(Number(args.limit) || FRAMES_PER_PAGE, 1), FRAMES_PER_PAGE);
      const after = Number(args.after_seq) || 0;
      const due = timeline.filter((f) => f.t <= now && f.seq > after);
      const page = due.slice(0, most);
      return {
        frames: page.map(({ seq, payload, done }) => ({ seq, payload, done })),
        complete: page.length > 0 && page[page.length - 1].done,
      };
    }
    if (call === "history") {
      this.named(args.app_session_uuid);
      const messages: { role: string; content: string }[] = [];
      for (const run of this.runs.filter((r) => r.session === args.app_session_uuid)) {
        messages.push({ role: "user", content: run.content });
        this.timeline(run);
        if (now >= run.until && run.written) messages.push({ role: "assistant", content: run.written });
      }
      const most = Math.min(Math.max(Number(args.limit) || 50, 1), HISTORY_MOST);
      return { messages: messages.slice(-most) };
    }
    if (call === "remove") {
      const session = this.sessions.get(String(args.app_session_uuid));
      if (session) session.revoked = true;
      return { deleted: true };
    }
    if (call === "complete" || call === "stream") {
      const request = args.request as LlmRequest;
      const asked = this.scriptFor(call, { window, request, mark: (args.mark as string | null) ?? null });
      if (asked.fail?.after === -1) throw refusal(asked.fail.code, asked.fail.message, asked.fail.data);
      const served = asked.model ?? hintOf(request.modelPreferences) ?? SERVED;
      const { script } = this.begun(asked, served, textOf(request));
      const until = now + script.firstAfter + script.every * Math.max(script.pieces.length - 1, 0);
      const record: LlmRecord = {
        window, mark: (args.mark as string | null) ?? null, request, at: now, until, served,
        read: script.fail?.after === 0 ? null : now + script.firstAfter, took: typeof script.credits === "number" ? script.credits : null,
      };
      (call === "complete" ? this.completions : this.streams).push(record);
      const id = uid(call === "complete" ? "cpl" : "str");
      this.started.set(id, { id, at: now, script, served });
      return { id, until };
    }
    throw new Error(`No model call ${call}.`);
  }

  /** The frames of a turn that have come by now, after `after`, and when the next one comes. */
  live(streamId: string, after: number): { frames: Dated[]; next: number | null; dropAfter: number | null } {
    const run = this.byStream(streamId);
    if (!run) return { frames: [], next: null, dropAfter: null };
    const timeline = this.timeline(run);
    const now = this.now();
    const coming = timeline.filter((f) => f.seq > after);
    const fail = run.script.fail;
    return {
      frames: coming.filter((f) => f.t <= now),
      next: coming.find((f) => f.t > now)?.t ?? null,
      dropAfter: fail?.code === "transport" && fail.after >= 0 ? fail.after : null,
    };
  }

  /** The answer of a completion, once its model is done: its text, or its failure. */
  completed(id: string): LlmAnswer {
    const started = this.started.get(id);
    if (!started) throw new ModelError("not_found");
    const s = started.script;
    if (s.fail) throw refusal(s.fail.code, s.fail.message, s.fail.data);
    return {
      content: { type: "text", text: s.pieces.join("") }, model: started.served, stopReason: s.stop ?? "endTurn",
      usage: usageOf(s), ...(s.credits === undefined ? {} : { _meta: creditsOf(s) }),
    };
  }

  /** The frames of a stream that have come by now, after the `after` first, and when the next
   *  one comes. */
  streamed(id: string, after: number): { frames: LlmFrame[]; next: number | null } {
    const started = this.started.get(id);
    if (!started) return { frames: [], next: null };
    const s = started.script;
    const first = started.at + s.firstAfter;
    const dated: { t: number; frame: LlmFrame }[] = [];
    const failAt = s.fail && s.fail.after >= 0 ? Math.min(s.fail.after, s.pieces.length) : null;
    const written = failAt ?? s.pieces.length;
    for (let i = 0; i < written; i++) dated.push({ t: first + s.every * i, frame: { event: "model_token", text: s.pieces[i] } });
    const end = written > 0 ? first + s.every * (written - 1) : first;
    if (s.fail && failAt !== null) {
      dated.push({ t: end, frame: { event: "error", code: s.fail.code, message: s.fail.message ?? s.fail.code } });
    } else {
      const text = s.pieces.join("");
      const omitted = new TextEncoder().encode(text).length > TEXT_OMITTED_PAST;
      dated.push({
        t: end,
        frame: {
          event: "complete", model: started.served, stopReason: s.stop ?? "endTurn", usage: { ...UNTHOUGHT, ...usageOf(s) },
          ...(omitted ? {} : { content: { type: "text", text } }),
          ...(omitted || s.credits !== undefined
            ? { _meta: { ...creditsOf(s), ...(omitted ? { textOmitted: true, textLength: text.length } : {}) } } : {}),
        },
      });
    }
    const now = this.now();
    const coming = dated.slice(after);
    return { frames: coming.filter((d) => d.t <= now).map((d) => d.frame), next: coming.find((d) => d.t > now)?.t ?? null };
  }

  /** To load it again, in a page of the browser tests. The answers drawn from functions stay out. */
  dump(): ModelDump {
    return {
      framesKeptMs: this.framesKeptMs, sessionsKeptMs: this.sessionsKeptMs, sessionIdleMs: this.sessionIdleMs,
      sessionMaxMs: this.sessionMaxMs, cancelLag: this.cancelLag, blockTokens: this.blockTokens, readKeptMs: this.readKeptMs,
      fallback: this.fallback, runs: this.runs, completions: this.completions, streams: this.streams, refused: this.refused,
      sessions: [...this.sessions], closedAt: [...this.closedAt], queues: this.queues,
      frameCalls: this.frameCalls, started: [...this.started], catalog: this.catalog,
    };
  }

  load(d: ModelDump): void {
    this.framesKeptMs = d.framesKeptMs;
    this.sessionsKeptMs = d.sessionsKeptMs;
    this.sessionIdleMs = d.sessionIdleMs;
    this.sessionMaxMs = d.sessionMaxMs;
    this.cancelLag = d.cancelLag;
    this.blockTokens = d.blockTokens ?? this.blockTokens;
    this.readKeptMs = d.readKeptMs ?? this.readKeptMs;
    this.fallback = d.fallback;
    this.runs = d.runs;
    this.completions = d.completions;
    this.streams = d.streams;
    this.refused = d.refused ?? [];
    this.sessions = new Map(d.sessions);
    this.closedAt = new Map(d.closedAt);
    this.queues = d.queues;
    this.frameCalls = d.frameCalls;
    this.started = new Map(d.started);
    this.catalog = d.catalog ?? CATALOG;
    // A live read waiting for its next frame looks again: another page may have cancelled its turn.
    this.change?.wake();
    this.change = null;
  }
}

export type ModelDump = {
  framesKeptMs: number; sessionsKeptMs: number; sessionIdleMs: number; sessionMaxMs: number; cancelLag: number;
  blockTokens?: number; readKeptMs?: number;
  fallback: Script;
  runs: RunRecord[]; completions: LlmRecord[]; streams: LlmRecord[]; refused?: RefusedRecord[];
  sessions: [string, Session][]; closedAt: [string, number][]; queues: Record<ModelCall, Script[]>;
  frameCalls: number[]; started: [string, Started][]; catalog?: Catalog;
};

/** What each of the two places of a turn says it took; null for a platform that says none. */
const toldOf = (credits: Running["credits"]): Told | null =>
  (credits === undefined ? null : typeof credits === "object" ? credits : { context: credits, end: credits });

const creditsOf = (s: Running) => (typeof s.credits === "object" || s.credits === undefined ? {} : { quotaConsumed: s.credits });

/** What the platform was seen to say of a stream whose model was asked not to think, and did not. */
const UNTHOUGHT = { reasoningTokens: 1 };
function usageOf(s: Running) {
  return {
    inputTokens: s.usage?.prompt ?? 0, outputTokens: s.usage?.completion ?? 0,
    ...(s.usage?.reasoning !== undefined ? { reasoningTokens: s.usage.reasoning } : {}),
  };
}
