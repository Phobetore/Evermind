/** Everything Evermind asks of Anna, typed once. This is the one file that knows the platform's
 *  SDK: the rest of the edition talks to an `AnnaHost`, which the tests replace with a fake. */

export type Meta = Record<string, unknown>;

export interface AnnaStorage {
  get(a: { key: string }): Promise<{ exists: boolean; value: unknown; etag?: string }>;
  set(a: { key: string; value: unknown; if_match?: string; metadata?: Meta }): Promise<{ etag: string; size_bytes: number }>;
  delete(a: { key: string; if_match?: string }): Promise<unknown>;
  list(a: { prefix: string; cursor?: string; limit?: number }): Promise<{
    items: { key: string; etag: string; size_bytes: number; updated_at: string | null; metadata: Meta | null }[];
    next_cursor: string | null;
  }>;
}

/** What the last piece of a turn carries, once the model is done. */
export type TaskComplete = {
  status?: string; model?: string; provider?: string; stop_reason?: string; truncated?: boolean;
  max_output_tokens?: number;
  /** `total_quota_consumed`: the Energy the turn took, by the balance it is taken from; absent from an older
   *  platform. `total_estimated_cost`: in a unit never measured, read by nothing. */
  token_usage?: {
    total_calls?: number; total_prompt_tokens?: number; total_completion_tokens?: number; total_tokens?: number;
    total_reasoning_tokens?: number; total_cache_read_tokens?: number; total_cache_creation_tokens?: number;
    total_quota_consumed?: number; total_estimated_cost?: unknown;
  };
};

/** What the host counts of one call to a turn's model, or of all of them so far. `credits`: the Energy taken. */
export type Counted = {
  calls?: number; input_tokens?: number; output_tokens?: number; cache_read_tokens?: number; cache_write_tokens?: number;
  reasoning_tokens?: number; credits?: number; thinking_credits?: number;
};

/** A frame as the host hands it, from a live turn or from `frames`. */
export type Frame = {
  event?: string; run_id?: string; stream_id?: string; model?: string; message?: string; code?: string;
  thinking?: unknown; max_output_tokens?: number;
  /** A failure inside the run, once it has begun: its words and its kind, in an ordinary piece of the
   *  stream, which then ends as any other does. */
  error?: string; error_type?: string;
  /** The tools the host granted the turn, in its first frame. */
  granted_tools?: string[];
  /** Of the event `context`, said once each call of the turn to its model is over, before the turn's own end and
   *  whatever that end is: which call it was, what it took, and what they all have so far. An older platform has
   *  no such frame. */
  call?: number; window?: number; usage?: Counted; totals?: Counted;
  choices?: { delta?: { content?: string; task_complete?: TaskComplete } }[];
};

/** A turn read as it is written. `streamId` is null until the host has said it. */
export interface RunStream extends AsyncIterable<Frame> {
  readonly runId: string;
  readonly streamId: string | null;
}

/** Which model the page would like: a hint, which the host may not follow. */
export type ModelHint = { hints: { name: string }[] };
export type Thinking = boolean | { enabled?: boolean; effort?: string; budgetTokens?: number };

export type RunRequest = {
  app_session_uuid: string; content: string; run_id: string;
  maxTokens?: number; thinking?: Thinking; modelPreferences?: ModelHint;
};
export type RunState = {
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  run_id?: string; stream_id?: string | null; model?: string; error?: unknown;
};
export type FramesPage = { frames: { seq: number; payload: Frame; done: boolean }[]; complete?: boolean };
export type HistoryMessage = { role?: string; type?: string; content: unknown };

export interface AnnaAgent {
  /** A session for one prompt. Text only: no tool is ever granted to it. `mark`: the storage key
   *  of the mark it is made under, as for a completion; the SDK never receives it. */
  create(a: { system_prompt: string }, mark: string | null): Promise<{ app_session_uuid: string }>;
  /** `firstFrameTimeoutMs` is how long the page itself waits for a first frame. */
  run(a: RunRequest, options: { firstFrameTimeoutMs: number }): RunStream;
  /** At best: the host may write on for a while, and `cancelled` confirms nothing. */
  cancel(a: { app_session_uuid: string; run_id: string }): Promise<{ cancelled?: boolean }>;
  runStatus(a: { app_session_uuid: string; run_id: string }): Promise<RunState>;
  frames(a: { stream_id: string; after_seq: number; limit: number }): Promise<FramesPage>;
  history(a: { app_session_uuid: string; limit: number }): Promise<{ messages: HistoryMessage[] }>;
  remove(a: { app_session_uuid: string }): Promise<unknown>;
}

export type LlmMessage = { role: "user" | "assistant" | "system"; content: string };
export type LlmRequest = {
  systemPrompt?: string; messages: LlmMessage[]; maxTokens?: number; modelPreferences?: ModelHint;
  thinking?: Thinking; temperature?: number;
};
export type LlmUsage = { inputTokens?: number; outputTokens?: number; reasoningTokens?: number };
/** `quotaConsumed`: the Energy the host took for the call, measured on a call answered whole and
 *  documented for a stream's last frame. A session's turn says it otherwise (`Frame`, `TaskComplete`). */
export type LlmMeta = { quotaConsumed?: number };
export type LlmAnswer = {
  content: { type: "text"; text: string }; model?: string; stopReason?: string; usage?: LlmUsage; _meta?: LlmMeta;
};
export type LlmFrame =
  | { event: "model_token"; text: string }
  | ({ event: "complete" } & Partial<LlmAnswer> & { _meta?: LlmMeta & { textOmitted?: boolean; textLength?: number } })
  | { event: "error"; message?: string; code?: string };

/** What the list says of a model's thinking: only `supported` of one that never thinks. `canDisable`: a request that asks
 *  for none is given none. */
export type ListedThinking = {
  supported?: boolean; canDisable?: boolean; defaultEnabled?: boolean; supportsBudget?: boolean; levels?: string[]; defaultLevel?: string;
};
/** A model of the host's list, as it was read. `serviceTypes`: all it does, some of them several things; two that draw
 *  are marked as writing text, and only that. The preferred and the default are one for each service, so several are,
 *  and those that write say neither what they take nor how much they read. `pricing` says its own unit: media are
 *  priced by the image or by the second, beside the models that write. */
export type CatalogEntry = {
  modelName: string; displayName?: string; serviceTypes?: string[]; isUserPreferred?: boolean; isPlatformDefault?: boolean;
  capabilities?: {
    contextLength?: number; maxOutputTokens?: number; supportsFunctionCalling?: boolean; supportsStructuredOutput?: boolean;
    supportsVision?: boolean; thinking?: ListedThinking;
  };
  pricing?: Record<string, unknown>;
  licenseNote?: string;
};
/** The host's models and what is left of the person's Energy, when it says it. */
export type Catalog = { models: CatalogEntry[]; quota?: { remainingCU?: number } };

export interface AnnaLlm {
  /** `mark`: the storage key of the mark this call goes under, null for one that has none. The SDK
   *  never receives it; a fake host hands it to its hooks. */
  complete(a: LlmRequest, mark: string | null): Promise<LlmAnswer>;
  stream(a: LlmRequest, signal: AbortSignal, mark: string | null): AsyncIterable<LlmFrame>;
  /** Refused by a version of the platform that has no such list, or that does not give it here. */
  catalog(): Promise<Catalog>;
}

export interface AnnaHost {
  readonly locale: string | undefined;
  readonly storage: AnnaStorage;
  readonly agent: AnnaAgent;
  readonly llm: AnnaLlm;
  /** The host's id for this frame, kept across a reload and a minimize; null when it gives none. */
  readonly windowId: string | null;
  /** This device's time, in ms. */
  now(): number;
  /** This device's monotonic time, in ms: it never jumps, but may stop while the device sleeps.
   *  Only compared with itself. */
  mono(): number;
}

/** What the page carries once this edition is loaded, for the build checks and the browser tests. */
export const EDITION_MARK = "evermind-anna-edition";

/** The longest system prompt a session takes, documented and refused past it. Whether it counts
 *  UTF-16 units, code points or bytes was never measured. */
export const SYSTEM_MAX = 32_000;

/** Served by the platform next to every app. Fetched at run time, never bundled: a constant the
 *  bundler is told to leave alone. */
const SDK = "/static/anna-apps/_sdk/latest/index.js";

/** The SDK reads the archived frames by itself when a turn says nothing for this long. The page
 *  keeps its own watch and reads them back its own way: the SDK's is set well past it, so that the
 *  two never read the same frames at once. */
const SDK_WATCH_FACTOR = 2;

/** The SDK as this file uses it. Its turns may be iterated, and may say their stream once known. */
export interface Runtime {
  readonly locale?: string;
  readonly windowUuid?: unknown;
  readonly storage: AnnaStorage;
  /** Absent from a version of the platform that has no agent sessions. */
  readonly agent?: {
    readonly session: {
      create(a: object): Promise<{ app_session_uuid: string }>;
      /** A session's handle, made in the page. Its `run` gives a turn's stream; the SDK's own
       *  `session.run` only the name of one. */
      attach(a: { app_session_uuid: string }): {
        run(a: object): AsyncIterable<Frame> & { runId?: string; streamId?: string | null };
      };
      cancel(a: object): Promise<{ cancelled?: boolean }>;
      runStatus(a: object): Promise<RunState>;
      frames(a: object): Promise<FramesPage>;
      history(a: object): Promise<{ messages: HistoryMessage[] }>;
      delete(a: object): Promise<unknown>;
    };
  };
  readonly llm: {
    complete(a: object): Promise<LlmAnswer>;
    stream(a: object, options?: object): AsyncIterable<LlmFrame>;
    /** Absent from a version of the platform that has no list of its models. */
    catalog?(a: object): Promise<Catalog>;
  };
}

/** A turn of the SDK as the page reads it: its stream named as soon as the host or a frame says it. */
function runStream(runId: string, turn: AsyncIterable<Frame> & { streamId?: string | null }): RunStream {
  let streamId: string | null = null;
  const said = () => (typeof turn.streamId === "string" && turn.streamId ? turn.streamId : null);
  return {
    runId,
    get streamId() {
      return said() ?? streamId;
    },
    async *[Symbol.asyncIterator]() {
      for await (const frame of turn) {
        if (streamId === null && typeof frame.stream_id === "string" && frame.stream_id) streamId = frame.stream_id;
        yield frame;
      }
    },
  };
}

/** A stream that ends once `signal` aborts, whether or not the SDK heeds the signal it was given,
 *  and even while it says nothing, as a model does while it reasons: each wait for a frame races
 *  the abort, and the SDK's stream is then closed. */
async function* stopped<T>(frames: AsyncIterable<T>, signal: AbortSignal): AsyncIterable<T> {
  if (signal.aborted) return;
  const iterator = frames[Symbol.asyncIterator]();
  let onAbort = () => {};
  const aborted = new Promise<"aborted">((resolve) => {
    onAbort = () => resolve("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
  });
  let done = false;
  try {
    for (;;) {
      const next = await Promise.race([iterator.next(), aborted]);
      if (next === "aborted" || signal.aborted) return;
      if (next.done) {
        done = true;
        return;
      }
      yield next.value;
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    // Not waited for: an SDK that never answers its next frame may never answer this either.
    if (!done) void iterator.return?.()?.catch(() => {});
  }
}

/** What a call meets on a version of the platform that has no such thing: the code the platform gives
 *  a method an older host does not have. */
const missing = (what: string) => Object.assign(new Error(`This host has no ${what}.`), { code: "not_implemented" });

const noSessions = () => missing("agent sessions");

/** The sessions of a version of the platform that has none: each call refused, as it would be. */
const without: NonNullable<Runtime["agent"]>["session"] = {
  create: () => Promise.reject(noSessions()),
  attach: () => ({
    run: () => ({
      [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(noSessions()) }),
    }),
  }),
  cancel: () => Promise.reject(noSessions()),
  runStatus: () => Promise.reject(noSessions()),
  frames: () => Promise.reject(noSessions()),
  history: () => Promise.reject(noSessions()),
  delete: () => Promise.reject(noSessions()),
};

/** The host over the platform's SDK. Every call to a model goes out text only, whatever asks. */
export function hostOf(anna: Runtime): AnnaHost {
  const session = anna.agent?.session ?? without;
  return {
    // Read each time: the platform changes it when the person picks another language.
    get locale() {
      return anna.locale;
    },
    // Its four calls by name, never the SDK's own object: that one answers every name, `then` too, so
    // that a promise given it takes it for another promise, and waits for it for ever.
    storage: {
      get: (a) => anna.storage.get(a),
      set: (a) => anna.storage.set(a),
      delete: (a) => anna.storage.delete(a),
      list: (a) => anna.storage.list(a),
    },
    windowId: typeof anna.windowUuid === "string" && anna.windowUuid ? anna.windowUuid : null,
    now: () => Date.now(),
    mono: () => performance.now(),
    agent: {
      create: ({ system_prompt }) =>
        session.create({ submode: "auto", system_prompt, quotaCaps: { allowed_tools: [] } }),
      // On a handle made from the session's id for this turn, not one kept in memory: the next window
      // has only the id.
      run: ({ app_session_uuid, ...a }, { firstFrameTimeoutMs }) =>
        runStream(
          a.run_id,
          session.attach({ app_session_uuid }).run({
            ...a, allowed_tools: [], firstFrameTimeoutMs: firstFrameTimeoutMs * SDK_WATCH_FACTOR,
          }),
        ),
      cancel: (a) => session.cancel(a),
      runStatus: (a) => session.runStatus(a),
      frames: (a) => session.frames(a),
      history: (a) => session.history(a),
      remove: (a) => session.delete(a),
    },
    llm: {
      complete: (a) => anna.llm.complete(a),
      stream: (a, signal) => stopped(anna.llm.stream(a, { signal }), signal),
      catalog: async () => {
        if (!anna.llm.catalog) throw missing("list of models");
        return anna.llm.catalog({});
      },
    },
  };
}

/** A call of the storage with no answer for this long is slow, as is what a person did and that is not done by then: they
 *  are told that something is under way, as it shows nothing of itself until the storage has it. */
export const SLOW_MS = 3_000;
/** What begins this soon after the end of something a person did is the rest of it, as a card's portrait is of its save. */
const SAME_WAIT_MS = 150;

const hearers = new Set<(slow: boolean) => void>();
/** What is slow now: calls, and what a person waits for. */
let slowNow = 0;

function count(one: 1 | -1): void {
  const before = slowNow > 0;
  slowNow += one;
  const slow = slowNow > 0;
  if (slow !== before) for (const hear of [...hearers]) hear(slow);
}

/** Told when something has been waited for SLOW_MS, at once when it has already, and when nothing is any more. Gives back
 *  what stops the telling. */
export function onSlow(hear: (slow: boolean) => void): () => void {
  const own = (slow: boolean) => hear(slow);
  hearers.add(own);
  if (slowNow > 0) own(true);
  return () => void hearers.delete(own);
}

/** A call of the storage that the page waits for, looked after until it is over, answered or given up: its own timer, and
 *  so none while nothing waits. */
export function awaited<T>(call: Promise<T>): Promise<T> {
  let slow = false;
  const timer = setTimeout(() => {
    slow = true;
    count(1);
  }, SLOW_MS);
  const over = () => {
    clearTimeout(timer);
    if (slow) count(-1);
  };
  call.then(over, over);
  return call;
}

/** The wait of the person, from what they did first to the end of the last that followed it: how much of it is under way,
 *  whether it has lasted SLOW_MS, and its two timers, that one's and that of its end. */
const wait = { works: 0, long: false, said: false, lasts: undefined as Timer, ends: undefined as Timer };
type Timer = ReturnType<typeof setTimeout> | undefined;

function sayLong(): void {
  if (!wait.long || wait.said || wait.works === 0) return;
  wait.said = true;
  count(1);
}

/** What a person did, looked after until it is done, or refused. Its calls go one after the other, each needing what the one
 *  before it gave: none may be slow, and the person waits for them all. */
export function waitedFor<T>(work: Promise<T>): Promise<T> {
  clearTimeout(wait.ends);
  if (wait.works++ === 0 && wait.lasts === undefined) {
    wait.lasts = setTimeout(() => {
      wait.long = true;
      sayLong();
    }, SLOW_MS);
  }
  sayLong();
  const over = () => {
    if (--wait.works > 0) return;
    wait.ends = setTimeout(() => {
      clearTimeout(wait.lasts);
      if (wait.said) count(-1);
      Object.assign(wait, { long: false, said: false, lasts: undefined });
    }, SAME_WAIT_MS);
  };
  work.then(over, over);
  return work;
}

let host: Promise<AnnaHost> | null = null;
let current: AnnaHost | null = null;

/** The connection to the platform, made once for the page. */
export function connect(): Promise<AnnaHost> {
  if (host) return host;
  const connecting: Promise<AnnaHost> = import(/* @vite-ignore */ SDK)
    .then((sdk: { AnnaAppRuntime: { connect(): Promise<Runtime> } }) => sdk.AnnaAppRuntime.connect())
    .then((anna): AnnaHost => {
      const made = hostOf(anna);
      if (host === connecting) current = made;
      return made;
    })
    .catch((e: unknown) => {
      // A failure is not kept: the next call tries again, rather than the page staying cut off
      // until it is reloaded.
      if (host === connecting) host = null;
      throw e;
    });
  host = connecting;
  return connecting;
}

/** For the tests: the host this page talks to instead of the platform. */
export function useHost(fake: AnnaHost): void {
  host = Promise.resolve(fake);
  current = fake;
}

/** This device's time: the one reading of it for the edition. Before the host is known, the
 *  browser's own, which is what the host gives. */
export const now = (): number => (current ? current.now() : Date.now());

/** This device's monotonic time. */
export const mono = (): number => (current ? current.mono() : performance.now());

/** The host's id for this window, or null before the host is known or when it gives none. */
export const windowOf = (): string | null => current?.windowId ?? null;
