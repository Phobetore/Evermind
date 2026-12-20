import type {
  AnnaAgent, AnnaHost, AnnaLlm, AnnaStorage, Catalog, Frame, LlmAnswer, LlmFrame, LlmRequest, Meta, RunRequest, RunStream,
} from "../host";
import { FakeModel, lostLink, type ModelDump } from "./model";

/** The four things a window asks of the storage. */
export type StorageCall = "get" | "set" | "delete" | "list";
/** What a window asks of the host's models. */
export type ModelCallName = "session" | "run" | "cancel" | "runStatus" | "frames" | "history" | "remove" | "complete" | "stream" | "catalog";
export type Call = StorageCall | ModelCallName;
const CALLS: Call[] = ["get", "set", "delete", "list", "session", "run", "cancel", "runStatus", "frames", "history", "remove", "complete", "stream", "catalog"];
/** The calls that change nothing, whatever becomes of them. */
const READS: Call[] = ["get", "list", "catalog"];
/** A storage code, or "transport" for an error without one. `applied`: the call had its effect
 *  and only the answer was lost. */
export type Fault = { code: string; applied?: boolean };

/** Measured on the platform: a value of 262,144 bytes of JSON is accepted, one more is not. */
const MAX_VALUE = 262_144;
const MAX_KEY = 1_024;
const MAX_SEGMENT = 128;
/** A listing hands back this many keys unless told otherwise, and never more than `MOST_LISTED`. */
const LISTED = 100;
const MOST_LISTED = 500;

interface Entry {
  value: unknown;
  etag: string;
  size: number;
  updated_at: string | null;
  metadata: Meta;
}

/** What the platform throws: an object with a code and a message. */
class StorageError extends Error {
  code: string;
  constructor(code: string, message = code.replace(/_/g, " ")) {
    super(message);
    this.code = code;
  }
}

/** A failure with no storage code, as a lost connection would be: nobody knows whether the call
 *  had its effect. */
const lost = () => new Error("The connection to the storage was lost.");

const faultError = (fault: Fault) => (fault.code === "transport" ? lost() : new StorageError(fault.code));

/** A copy with every object's keys sorted, so that no code can come to depend on their order:
 *  the platform does not keep it. Built from its entries, so that a key named `__proto__` stays a
 *  key, as it does in the JSON the platform keeps. */
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value !== null && typeof value === "object") {
    const from = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(from).sort().map((key) => [key, sorted(from[key])]));
  }
  return value;
}

/** Through JSON and back, as anything sent to the platform is. */
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));

const sizeOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/** 32 hex digits from the text, as the platform's etags look. Four rounds of a 32-bit mix, each
 *  seeded differently: nothing here needs it to resist anyone, only to tell values apart. */
function digest(text: string): string {
  let out = "";
  for (let round = 0; round < 4; round++) {
    let h = 0x811c9dc5 ^ Math.imul(round + 1, 0x9e3779b1);
    for (let i = 0; i < text.length; i++) {
      h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
    }
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    out += ((h ^ (h >>> 16)) >>> 0).toString(16).padStart(8, "0");
  }
  return out;
}

/** The etag says the value alone, whatever the order of its keys. */
const etagOf = (value: unknown) => digest(JSON.stringify(sorted(value)));

/** A time as the platform writes it: to the microsecond, with no zone. */
const written = (ms: number) => new Date(ms).toISOString().replace("Z", "") + "000";

function checkKey(key: unknown): asserts key is string {
  if (typeof key !== "string" || key.length === 0 || key.length > MAX_KEY) throw new StorageError("invalid_path");
  for (const segment of key.split("/")) {
    if (segment.length === 0 || segment.length > MAX_SEGMENT) throw new StorageError("invalid_path");
  }
}

interface Held {
  window: FakeHost;
  call: Call;
  key: string;
  asked: object;
  run: (fault?: Fault) => void;
}

/** The server: what Anna keeps, and its models. Shared by every window of a test. Its clock is
 *  Date.now(), plus `ahead`. */
export class FakeStore {
  private entries = new Map<string, Entry>();
  private held: Held[] = [];

  /** Ms the server's clock is ahead of Date.now(); behind, when negative. */
  ahead = 0;
  readonly model: FakeModel = new FakeModel(() => this.now(), (runId) => this.rootNaming(runId));

  /** The total of bytes allowed, or null. Full: `quota_exceeded` for any write that would go past
   *  it; a write that does not make its value grow, and any delete, pass. */
  quota: number | null = null;
  /** When set, each call waits for the test to let it through. */
  hold = false;
  /** Where the store is kept when several pages share it, as the tabs of a browser test do: read
   *  again before each call has its effect, written after each call that may have changed it.
   *  `alone`: runs that with no other page between the two, as a server takes one call at a time. */
  shared: { read(): string | null; write(dump: string): void; alone?<T>(work: () => T): Promise<T> } | null = null;
  /** The text last read from `shared` or written to it. */
  private synced: string | null = null;

  /** The calls held, in the order they came. `asked`: what each was given, the very object. */
  get waiting(): { window: FakeHost; call: Call; key: string; asked: object }[] {
    return this.held.map(({ window, call, key, asked }) => ({ window, call, key, asked }));
  }

  /** Lets the call through, with a fault if one is given. The held call of a halted window
   *  applies and never answers. */
  release(index: number, fault?: Fault): void {
    const [held] = this.held.splice(index, 1);
    if (!held) throw new Error(`No call is waiting at ${index}.`);
    held.run(fault);
  }

  /** The server's time, in ms. */
  now(): number {
    return Date.now() + this.ahead;
  }

  /** To load it again, in a page of the browser tests. */
  dump(): string {
    return JSON.stringify({ quota: this.quota, ahead: this.ahead, entries: [...this.entries], model: this.model.dump() });
  }

  static load(dump: string): FakeStore {
    const store = new FakeStore();
    store.replaceFrom(dump);
    return store;
  }

  /** Takes on what a dump holds, in place: the windows on this store and the calls held stay. */
  replaceFrom(dump: string): void {
    const { quota, ahead, entries, model } = JSON.parse(dump) as {
      quota: number | null; ahead?: number; entries: [string, Entry][]; model?: ModelDump;
    };
    this.quota = quota;
    this.ahead = ahead ?? 0;
    this.entries = new Map(entries);
    if (model) this.model.load(model);
  }

  /** Takes on what another page wrote to `shared` since this one last read or wrote it. */
  pull(): void {
    const text = this.shared?.read() ?? null;
    if (text === null || text === this.synced) return;
    this.synced = text;
    this.replaceFrom(text);
  }

  /** Writes the store to `shared`, for the other pages. */
  push(): void {
    if (!this.shared) return;
    this.synced = this.dump();
    this.shared.write(this.synced);
  }

  /** To age a key, or leave it without a date. */
  setDate(key: string, date: string | null): void {
    const entry = this.entries.get(key);
    if (!entry) throw new Error(`No key ${key} to date.`);
    entry.updated_at = date;
  }

  /** @internal Puts a window's call in line until the test releases it. */
  queue(held: Held): void {
    this.held.push(held);
  }

  /** @internal The value kept under `key`, as it is kept, or undefined: for a test that watches the
   *  storage while calls land, without a call of its own. Never to be changed. */
  peek(key: string): unknown {
    return this.entries.get(key)?.value;
  }

  /** @internal The metadata kept under `key`, as a listing would give them. Never to be changed. */
  peekMeta(key: string): Meta | undefined {
    return this.entries.get(key)?.metadata;
  }

  /** @internal The key of the turn root whose turn has `field` set to `id`, or null. */
  rootWith(field: "run_id" | "session" | "stream_id", id: unknown): string | null {
    if (typeof id !== "string" || !id) return null;
    for (const [key, entry] of this.entries) {
      if (!/^t\/[^/]+$/.test(key)) continue;
      const turn = (entry.value as { turn?: Record<string, unknown> | null } | null)?.turn;
      if (turn && turn[field] === id) return key;
    }
    return null;
  }

  /** @internal The conversation whose turn root names this run, and that root's reply. */
  rootNaming(runId: string): { conv: string; reply_id: string | null } | null {
    const key = this.rootWith("run_id", runId);
    if (key === null) return null;
    const reply = (this.entries.get(key)!.value as { turn: { reply_id?: unknown } }).turn.reply_id;
    return { conv: key.slice(2), reply_id: typeof reply === "string" ? reply : null };
  }

  /** @internal Does what the platform does with a call, at once. `window`: the id of the window
   *  that asks, for the models. */
  apply(call: Call, args: Record<string, unknown>, window = ""): unknown {
    this.pull();
    try {
      return this.applied(call, args, window);
    } finally {
      // A refused call may have changed things too: a script taken off its line, a session named.
      if (!READS.includes(call)) this.push();
    }
  }

  /** @internal `apply`, with no other page of a shared store between what it reads and what it
   *  writes. At once where nothing is shared. */
  alone(call: Call, args: Record<string, unknown>, window: string): unknown {
    const work = () => this.apply(call, args, window);
    return this.shared?.alone && !READS.includes(call) ? this.shared.alone(work) : work();
  }

  private applied(call: Call, args: Record<string, unknown>, window: string): unknown {
    if (call !== "get" && call !== "set" && call !== "delete" && call !== "list") return this.model.apply(call, args, window);
    if (call === "get") return this.get(args);
    if (call === "set") return this.set(args);
    if (call === "delete") return this.remove(args);
    return this.list(args);
  }

  private get({ key }: Record<string, unknown>) {
    checkKey(key);
    const entry = this.entries.get(key);
    return entry
      ? { exists: true, value: copy(entry.value), etag: entry.etag }
      : { exists: false, value: null };
  }

  private set({ key, value, if_match, metadata }: Record<string, unknown>) {
    checkKey(key);
    // The platform takes it and keeps nothing readable: refused here, so that no code relies on it.
    if (value === undefined) throw new StorageError("invalid_value", "a value is required");
    const kept = sorted(copy(value));
    const size = sizeOf(kept);
    if (size > MAX_VALUE) throw new StorageError("value_too_large");
    const entry = this.entries.get(key);
    if (if_match != null) {
      if (!entry) throw new StorageError("precondition_failed", "if_match given but entry not found");
      if (entry.etag !== if_match) throw new StorageError("precondition_failed");
    }
    if (this.quota !== null && size > (entry?.size ?? 0) && this.total() - (entry?.size ?? 0) + size > this.quota) {
      throw new StorageError("quota_exceeded");
    }
    const etag = etagOf(kept);
    this.entries.set(key, {
      value: kept,
      etag,
      size,
      updated_at: written(this.now()),
      // Written with the value or not at all: a write that leaves them out wipes them.
      metadata: metadata == null ? {} : (sorted(copy(metadata)) as Meta),
    });
    return { etag, size_bytes: size };
  }

  private remove({ key, if_match }: Record<string, unknown>) {
    checkKey(key);
    const entry = this.entries.get(key);
    if (!entry) throw new StorageError("not_found");
    if (if_match != null && entry.etag !== if_match) throw new StorageError("precondition_failed");
    this.entries.delete(key);
    return { deleted: true };
  }

  private list({ prefix, cursor, limit }: Record<string, unknown>) {
    const most = typeof limit === "number" && limit > 0 ? Math.min(Math.floor(limit), MOST_LISTED) : LISTED;
    const keys = [...this.entries.keys()]
      .filter((key) => key.startsWith(String(prefix ?? "")) && (cursor == null || key > String(cursor)))
      .sort();
    const page = keys.slice(0, most);
    return {
      items: page.map((key) => {
        const entry = this.entries.get(key)!;
        return {
          key, etag: entry.etag, size_bytes: entry.size, updated_at: entry.updated_at,
          metadata: copy(entry.metadata),
        };
      }),
      next_cursor: keys.length > most ? page[page.length - 1] : null,
    };
  }

  total(): number {
    let sum = 0;
    for (const entry of this.entries.values()) sum += entry.size;
    return sum;
  }
}

/** A window's link, counted in bytes both ways: `rate` bytes a second, and `base` ms a call. */
export type Link = { rate: number; base: number };

/** The smallest a call counts for, up or down. */
const SMALL_UP = 200;
const SMALL_DOWN = 50;

let windows = 0;
const newWindowId = () => `win_${Math.random().toString(36).slice(2, 10)}${(++windows).toString(36)}`;

/** A window: its connection to the server. */
export class FakeHost implements AnnaHost {
  readonly locale: string | undefined;
  readonly storage: AnnaStorage;
  readonly agent: AnnaAgent;
  readonly llm: AnnaLlm;
  /** The window, as the host knows it: the same for a reload of it. */
  readonly id: string;
  readonly windowId: string | null;

  /** Ms this device's clock is ahead of the server's; behind, when negative. */
  skew = 0;
  /** What this device's monotonic clock did not count, as while it slept. */
  monoLost = 0;
  link: Link | null;

  /** Called before each call has its effect; a fault asked for in it is for that call. `key`: the
   *  storage key; for a model call, the key of its mark: the one it was given (a session, a
   *  completion, a stream), or else the turn root naming its run, its session or its stream, or
   *  else the session or stream it names; "" for none. `asked`: as for `afterCall`. */
  beforeCall: ((call: Call, key: string, asked: object) => void | Promise<void>) | null = null;
  /** Called once the effect took place, before the answer is given. `asked`: what the call was given, the
   *  very object, which tells it from one like it. */
  afterCall: ((call: Call, key: string, asked: object) => void | Promise<void>) | null = null;
  /** Called when the host refuses a call, which then had no effect. */
  afterRefusal: ((call: Call, key: string, asked: object) => void) | null = null;

  private faults = Object.fromEntries(CALLS.map((call) => [call, [] as Fault[]])) as Record<Call, Fault[]>;
  private halted = false;
  private asleep: { promise: Promise<void>; wake: () => void } | null = null;
  /** How many times it slept: a stream read before the last sleep stays silent. */
  private sleeps = 0;
  private readonly store: FakeStore;

  constructor(store: FakeStore, options: { locale?: string; window?: string | null; skew?: number; link?: Link | null } = {}) {
    this.store = store;
    this.locale = options.locale;
    this.id = options.window ?? newWindowId();
    this.windowId = options.window === null ? null : this.id;
    this.skew = options.skew ?? 0;
    this.link = options.link ?? null;
    this.storage = {
      get: (a) => this.call("get", a, a.key) as ReturnType<AnnaStorage["get"]>,
      set: (a) => this.call("set", a, a.key) as ReturnType<AnnaStorage["set"]>,
      delete: (a) => this.call("delete", a, a.key),
      list: (a) => this.call("list", a, a.prefix) as ReturnType<AnnaStorage["list"]>,
    };
    this.agent = {
      create: (a, mark) => this.call("session", a, mark ?? "") as ReturnType<AnnaAgent["create"]>,
      run: (a) => this.run(a),
      cancel: (a) => this.call("cancel", a, this.markOf("run_id", a.run_id, a.app_session_uuid)) as ReturnType<AnnaAgent["cancel"]>,
      runStatus: (a) =>
        this.call("runStatus", a, this.markOf("run_id", a.run_id, a.app_session_uuid)) as ReturnType<AnnaAgent["runStatus"]>,
      frames: (a) => this.call("frames", a, this.markOf("stream_id", a.stream_id, a.stream_id)) as ReturnType<AnnaAgent["frames"]>,
      history: (a) =>
        this.call("history", a, this.markOf("session", a.app_session_uuid, a.app_session_uuid)) as ReturnType<AnnaAgent["history"]>,
      remove: (a) => this.call("remove", a, this.markOf("session", a.app_session_uuid, a.app_session_uuid)),
    };
    this.llm = {
      complete: (a, mark) => this.complete(a, mark),
      stream: (a, signal, mark) => this.stream(a, signal, mark),
      catalog: () => this.call("catalog", {}, "") as Promise<Catalog>,
    };
  }

  /** The turn root naming this call's run, session or stream, or else what the call names. Read
   *  when the call is made: the page writes the root before it. */
  private markOf(field: "run_id" | "session" | "stream_id", id: string, otherwise: string): string {
    this.store.pull();
    return this.store.rootWith(field, id) ?? otherwise;
  }

  /** This device's time. */
  now(): number {
    return Date.now() + this.skew;
  }

  /** This device's monotonic time: it does not follow `skew`, and loses what `monoLost` says. */
  mono(): number {
    return Date.now() - this.monoLost;
  }

  /** Each call adds a fault to the line of that kind of call. */
  failNext(call: Call, code: string, options: { applied?: boolean } = {}): void {
    this.faults[call].push({ code, applied: options.applied });
  }

  /** The window dies, as by its cross: no call under way or to come is ever settled, and the host
   *  counts it closed from now. */
  halt(): void {
    this.halted = true;
    this.store.model.closed(this.id, this.store.now());
  }

  /** The phone locks: its new calls wait for it to wake; one already sent has its effect, and its
   *  answer waits; a stream it was reading says nothing more, not even its end. */
  sleep(): void {
    if (this.asleep) return;
    let wake = () => {};
    const promise = new Promise<void>((resolve) => (wake = resolve));
    this.asleep = { promise, wake };
    this.sleeps++;
  }

  wake(): void {
    const asleep = this.asleep;
    this.asleep = null;
    asleep?.wake();
  }

  private async awake(): Promise<void> {
    while (this.asleep) await this.asleep.promise;
  }

  /** @internal How long the link takes to carry `bytes` one way. */
  carries(bytes: number): number {
    return this.link ? this.link.base / 2 + (this.link.rate > 0 ? (bytes * 1_000) / this.link.rate : 0) : 0;
  }

  /** The time the link takes to carry `bytes`, by the fake timers. */
  private async carry(bytes: number): Promise<void> {
    const ms = this.carries(bytes);
    if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async call(call: Call, args: object, key: string): Promise<unknown> {
    // What was asked, as it left the window: changing the object afterwards changes nothing.
    const sent = copy(args) as Record<string, unknown>;
    if (this.halted) return never();
    await this.awake();
    await this.carry(upOf(call, sent));
    if (this.halted) return never();
    await this.beforeCall?.(call, key, args);
    if (this.halted) return never();
    // Taken now, not when the call is let through: a fault asked for while this call waits is for
    // the next one.
    const queued = this.faults[call].shift();
    const answered = async (result: unknown) => {
      await this.carry(Math.max(sizeOf(result ?? null), SMALL_DOWN));
      await this.awake();
      if (this.halted) return never();
      return result;
    };
    if (!this.store.hold) return answered(await this.settle(call, key, sent, args, queued));
    return new Promise((resolve, reject) => {
      this.store.queue({
        window: this, call, key, asked: args,
        run: (fault) => {
          this.settle(call, key, sent, args, fault ?? queued).then(answered).then(resolve, reject);
        },
      });
    });
  }

  /** The effect, at once, then the answer, unless the fault says it never had one. */
  private async settle(call: Call, key: string, args: Record<string, unknown>, asked: object, fault?: Fault): Promise<unknown> {
    if (fault && !fault.applied) {
      if (this.halted) return never();
      throw faultError(fault);
    }
    let result: unknown;
    let error: unknown = null;
    try {
      const applied = this.store.alone(call, args, this.id);
      result = applied instanceof Promise ? await applied : applied;
    } catch (e) {
      error = e;
    }
    if (error === null) await this.afterCall?.(call, key, asked);
    else this.afterRefusal?.(call, key, asked);
    if (this.halted) return never();
    if (error !== null) throw error;
    if (fault) throw faultError(fault);
    return result;
  }

  /** Waits until the server's clock reaches `at`. */
  private async until(at: number): Promise<void> {
    const ms = at - this.store.now();
    await new Promise((resolve) => setTimeout(resolve, Math.max(ms, 1)));
  }

  /** A stream silent for good: the window died, or slept since it opened. */
  private silenced(sleeps: number): boolean {
    return this.halted || this.sleeps !== sleeps;
  }

  private run(a: RunRequest): RunStream {
    const key = this.markOf("run_id", a.run_id, a.app_session_uuid);
    const started = this.call("run", a, key) as Promise<{ run_id: string; stream_id: string }>;
    // Read by the stream; a turn nobody reads is no unhandled failure.
    started.catch(() => {});
    const said = { streamId: null as string | null };
    const sleeps = this.sleeps;
    return {
      runId: a.run_id,
      get streamId() {
        return said.streamId;
      },
      [Symbol.asyncIterator]: () => this.read(started, sleeps, said),
    };
  }

  /** A turn's frames as they come, read live. */
  private async *read(
    started: Promise<{ stream_id: string }>, sleeps: number, said: { streamId: string | null },
  ): AsyncGenerator<Frame> {
    const { stream_id } = await started;
    said.streamId = stream_id;
    let after = 0;
    let pieces = 0;
    for (;;) {
      if (this.silenced(sleeps)) await never();
      const { frames, next, dropAfter } = this.store.model.live(stream_id, after);
      for (const frame of frames) {
        await this.carry(sizeOf(frame.payload));
        if (this.silenced(sleeps)) await never();
        const content = frame.payload.choices?.[0]?.delta?.content;
        if (dropAfter !== null && pieces >= dropAfter && content !== undefined) throw lostLink();
        after = frame.seq;
        if (content !== undefined) pieces++;
        yield frame.payload;
        if (frame.done) return;
      }
      if (next === null) return;
      await Promise.race([this.until(next), this.store.model.changed()]);
    }
  }

  private async complete(request: LlmRequest, mark: string | null): Promise<LlmAnswer> {
    const { id, until } = (await this.call("complete", { request, mark }, mark ?? "")) as { id: string; until: number };
    await this.until(until);
    await this.awake();
    if (this.halted) return never();
    const answer = this.store.model.completed(id);
    await this.carry(sizeOf(answer));
    return answer as LlmAnswer;
  }

  private async *stream(request: LlmRequest, signal: AbortSignal, mark: string | null): AsyncGenerator<LlmFrame> {
    const sleeps = this.sleeps;
    const { id } = (await this.call("stream", { request, mark }, mark ?? "")) as { id: string };
    // A stream left is closed there and then, though its model says nothing yet.
    const left = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    let after = 0;
    for (;;) {
      if (signal.aborted) return;
      if (this.silenced(sleeps)) await never();
      const { frames, next } = this.store.model.streamed(id, after);
      for (const frame of frames) {
        await this.carry(sizeOf(frame));
        if (signal.aborted) return;
        if (this.silenced(sleeps)) await never();
        after++;
        yield frame;
        if (frame.event === "complete" || frame.event === "error") return;
      }
      if (next === null) return;
      await Promise.race([this.until(next), left]);
    }
  }
}

/** What a call sends: the value of a write, the prompt of a session or a turn, the request of a
 *  completion; a small call otherwise. */
function upOf(call: Call, args: Record<string, unknown>): number {
  if (call === "set") return sizeOf(args.value ?? null);
  if (call === "session") return Math.max(sizeOf(args.system_prompt ?? ""), SMALL_UP);
  if (call === "run") return Math.max(sizeOf(args.content ?? ""), SMALL_UP);
  if (call === "complete" || call === "stream") return Math.max(sizeOf(args.request ?? null), SMALL_UP);
  return SMALL_UP;
}

/** An answer that never comes. */
const never = () => new Promise<never>(() => {});
