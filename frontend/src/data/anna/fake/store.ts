import type { AnnaHost, AnnaStorage, Meta } from "../host";

/** The four things a window asks of the storage. */
export type Call = "get" | "set" | "delete" | "list";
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

/** The server's time as the platform writes it: to the microsecond, with no zone. */
const now = () => new Date(Date.now()).toISOString().replace("Z", "") + "000";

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
  run: (fault?: Fault) => void;
}

/** The server: what Anna keeps. Shared by every window of a test. Its clock is Date.now(). */
export class FakeStore {
  private entries = new Map<string, Entry>();
  private held: Held[] = [];

  /** The total of bytes allowed, or null. Full: `quota_exceeded` for any write that would go past
   *  it; a write that does not make its value grow, and any delete, pass. */
  quota: number | null = null;
  /** When set, each call waits for the test to let it through. */
  hold = false;

  get waiting(): { window: FakeHost; call: Call; key: string }[] {
    return this.held.map(({ window, call, key }) => ({ window, call, key }));
  }

  /** Lets the call through, with a fault if one is given. The held call of a halted window
   *  applies and never answers. */
  release(index: number, fault?: Fault): void {
    const [held] = this.held.splice(index, 1);
    if (!held) throw new Error(`No call is waiting at ${index}.`);
    held.run(fault);
  }

  /** To load it again, in a page of the browser tests. */
  dump(): string {
    return JSON.stringify({ quota: this.quota, entries: [...this.entries] });
  }

  static load(dump: string): FakeStore {
    const { quota, entries } = JSON.parse(dump) as { quota: number | null; entries: [string, Entry][] };
    const store = new FakeStore();
    store.quota = quota;
    store.entries = new Map(entries);
    return store;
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

  /** @internal Does what the platform does with a call, at once. */
  apply(call: Call, args: Record<string, unknown>): unknown {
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
      updated_at: now(),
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

  private total(): number {
    let sum = 0;
    for (const entry of this.entries.values()) sum += entry.size;
    return sum;
  }
}

/** A window: its connection to the server. */
export class FakeHost implements AnnaHost {
  readonly locale: string | undefined;
  readonly storage: AnnaStorage;

  /** Called before each call has its effect; a fault asked for in it is for that call. */
  beforeCall: ((call: Call, key: string) => void | Promise<void>) | null = null;
  /** Called once the effect took place, before the answer is given. */
  afterCall: ((call: Call, key: string) => void | Promise<void>) | null = null;

  private faults: Record<Call, Fault[]> = { get: [], set: [], delete: [], list: [] };
  private halted = false;
  private readonly store: FakeStore;

  constructor(store: FakeStore, options: { locale?: string } = {}) {
    this.store = store;
    this.locale = options.locale;
    this.storage = {
      get: (a) => this.call("get", a) as ReturnType<AnnaStorage["get"]>,
      set: (a) => this.call("set", a) as ReturnType<AnnaStorage["set"]>,
      delete: (a) => this.call("delete", a),
      list: (a) => this.call("list", a) as ReturnType<AnnaStorage["list"]>,
    };
  }

  /** Each call adds a fault to the line of that kind of call. */
  failNext(call: Call, code: string, options: { applied?: boolean } = {}): void {
    this.faults[call].push({ code, applied: options.applied });
  }

  /** The window dies: no call under way or to come is ever settled. */
  halt(): void {
    this.halted = true;
  }

  private async call(call: Call, args: object): Promise<unknown> {
    // What was asked, as it left the window: changing the object afterwards changes nothing.
    const sent = copy(args) as Record<string, unknown>;
    const key = String(sent.key ?? sent.prefix ?? "");
    if (this.halted) return never();
    await this.beforeCall?.(call, key);
    if (this.halted) return never();
    // Taken now, not when the call is let through: a fault asked for while this call waits is for
    // the next one.
    const queued = this.faults[call].shift();
    if (!this.store.hold) return this.settle(call, key, sent, queued);
    return new Promise((resolve, reject) => {
      this.store.queue({
        window: this, call, key,
        run: (fault) => {
          this.settle(call, key, sent, fault ?? queued).then(resolve, reject);
        },
      });
    });
  }

  /** The effect, at once, then the answer, unless the fault says it never had one. */
  private async settle(call: Call, key: string, args: Record<string, unknown>, fault?: Fault): Promise<unknown> {
    if (fault && !fault.applied) {
      if (this.halted) return never();
      throw faultError(fault);
    }
    let result: unknown;
    let error: unknown = null;
    try {
      result = this.store.apply(call, args);
    } catch (e) {
      error = e;
    }
    if (error === null) await this.afterCall?.(call, key);
    if (this.halted) return never();
    if (error !== null) throw error;
    if (fault) throw faultError(fault);
    return result;
  }
}

/** An answer that never comes. */
const never = () => new Promise<never>(() => {});
