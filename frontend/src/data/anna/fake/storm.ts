/** The storm: three windows on one server, operations drawn from a seed, answers lost, windows
 *  stopped dead, links slow or fast, and what must hold checked at the end from a fresh window. It
 *  looks for the interleavings nobody thought of; the same seed always plays the same storm, so a
 *  seed that fails is a case that can be played again.
 *
 *  It plays the replies too: windows send, ask for new versions and more of a reply, stop, open a
 *  conversation and follow its reply, choose a version, ask the memory to remember or condense,
 *  have a card written. Some replies start to repeat themselves, and some that are asked to go on
 *  first say their end again, another window looking on. Windows reload or close in the middle of a
 *  reply, phones sleep, two tabs share one window, each device keeps its own clock, which is set again
 *  now and then, and the host's models answer what each request draws. Once everything has settled, a
 *  fresh window opens every conversation, as a person coming back would, and what a reply must never
 *  do is checked.
 *
 *  And what the calls cost: windows open Spending and the total of a conversation, clear it, delete with and
 *  without the name, save a card after its drafts and press the pen; and each ends by opening a conversation with
 *  its panel and calling a model there. What each call leaves is checked, and what each window says a conversation
 *  has cost (books.ts). */
import { createHash } from "node:crypto";
import { vi } from "vitest";
import { EXCERPT_RULE, cardExcerpt } from "@/engine/excerpt";
import { holder } from "@/engine/messageSearch";
import { consolidationGroups, MIN_FACTS_TO_CONSOLIDATE } from "@/engine/payloads";
import { cutRepeat } from "@/engine/repeats";
import { BUILT_IN, stylesOf } from "@/engine/ways";
import { replyWith } from "@/lib/energy";
import type { Energy, Outlook, Spending, TurnEvent } from "@/types";
import type { DataSource } from "../../contract";
import type { CharacterInput, Cut, LoreEntryInput, OriginalCard } from "../../types";
import { CLOCK_JUMP_MS, CLOCK_RTT_MAX_MS } from "../clock";
import { sizeOf } from "../kv";
import { cardsThere, linesIn, modelsServed, sinceFromMeta } from "../metaRules";
import { inForce, type StoredFact } from "../memories";
import { LEASE_MS, MAINTENANCE_EVERY, MISSES_MOST } from "../pass";
import { daysAfter, periodOf, summaryOf, totalOf } from "../spendingRules";
import type { StoredMessage } from "../story";
import { ALIVE_MS } from "../turnRoot";
import { atWork, Books, type Lacks, type Unheard, type Writer } from "./books";
import { fakePrepare } from "./media";
import { AGAIN_SHARE, restartIds, SERVED, type Ask, type RunRecord, type Script } from "./model";
import { apart, kept } from "./spendPage";
import { FakeHost, FakeStore, type Call, type Fault, type Link } from "./store";
import type { Catalog } from "../host";
import { DEFAULT_MODEL, REPLY_CEILING_MAX } from "../model";
import { openWindow } from "./window";

/** mulberry32: a few lines, and the same numbers from the same seed everywhere. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a: a number from a text, for a draw that a request makes the same every time. */
function fnv(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

const SECOND = 1_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** One call in forty loses its answer after it had its effect; one in forty fails without one. */
const LOST = 1 / 40;
/** One operation in sixty stops its window dead, right after one of its calls. */
const HALT = 1 / 60;
/** At each step, the chance that a window writing a reply is closed or reloaded on the spot... */
const TURN_HALT = 1 / 500;
/** ...that one whose automatic pass is at its model is, as a person leaves soon after a reply... */
const PASS_HALT = 1 / 40;
/** ...that a phone locks and sleeps, and that a device's clock is set again. */
const SLEEP = 1 / 700;
const CLOCK_SET = 1 / 700;
/** Three seeds in ten have two tabs of one window. */
const TWO_TABS = 0.3;
/** After which of its messages the memory of the second conversation read it, when it did: a condensation leaves the
 *  facts of the two newest passes as they are. */
const READ_AT = [10, 12, 14];
/** The most windows that open a last conversation. */
const PANELS = 6;
/** Three clears and deletions in ten find the storage full, as full is why a person clears and deletes. */
const FULL = 0.3;
const START = Date.UTC(2026, 10, 10, 20);

type Kind =
  | "createChar" | "charField" | "saveLore" | "reread" | "notes" | "deleteChar"
  | "createConv" | "append" | "edit" | "cut" | "branch" | "deleteConv" | "title"
  | "createPersona" | "markPersona" | "deletePersona" | "fact" | "summary" | "setting" | "pass" | "sweep"
  | "tiles" | "oldCard" | "way" | "backdrop"
  | "send" | "regenerate" | "continue" | "stop" | "open" | "choose" | "remember" | "condense" | "card"
  | "spending" | "total" | "clear" | "draft" | "pen" | "panel";

/** How often each operation is drawn: sending most of all, as a conversation does. */
const TABLE: [Kind, number][] = [
  ["createChar", 6], ["charField", 5], ["saveLore", 5], ["reread", 2], ["notes", 2], ["deleteChar", 2],
  ["createConv", 8], ["append", 6], ["edit", 8], ["cut", 5], ["branch", 4], ["deleteConv", 2], ["title", 3],
  ["createPersona", 3], ["markPersona", 2], ["deletePersona", 2], ["fact", 4], ["summary", 2], ["setting", 2],
  ["pass", 4], ["sweep", 3], ["tiles", 5], ["oldCard", 4], ["way", 4], ["backdrop", 5],
  ["send", 30], ["regenerate", 7], ["continue", 12], ["stop", 5], ["open", 6], ["choose", 4],
  ["remember", 3], ["condense", 2], ["card", 2],
  ["spending", 3], ["total", 2], ["clear", 2], ["draft", 2], ["pen", 3],
];

/** What takes things away, and is asked for on a full storage now and then. */
const CLEARS = new Set<Kind>(["clear", "deleteConv", "deleteChar"]);

const BUILT_INS = Object.keys(BUILT_IN);

/** What is drawn now and then while another window runs an operation, for the two to cross: a card's
 *  description changed while a home page works out its excerpt, a backdrop changed while another
 *  window changes the same one. Drawn from the table alone, they would rarely run at once. */
const PARTNER: Partial<Record<Kind, Kind>> = { tiles: "charField", backdrop: "backdrop" };

/** What a person may ask for again after it got no answer, under the same key. */
const RETRYABLE = new Set<Kind>(["append", "createConv", "branch", "fact", "deleteConv", "deleteChar", "send"]);

/** The mark at the start of a line the storm writes: which line it is, then which words of it, so
 *  that a memory of words since rewritten can be told from a memory of the line as it is. */
const MARK = /\[([a-z][0-9a-z]*)\.([0-9a-z]+)\]/g;
const LEADING_MARK = /^\[([a-z][0-9a-z]*)\.[0-9a-z]+\] /;
/** A reply's mark: `r` and the start of the run that wrote it. */
const REPLY = /\[r([0-9a-f]{12})\./g;
const replyMark = (runId: string) => `[r${runId.slice(0, 12)}.0] `;

/** What a reply that loops says again and again. */
const LOOP = "Elle nous a appelés. Elle nous a aidés.";
/** What asks the model for more of its reply begins with. */
const GOES_ON = "[Your previous reply was cut off.";

/** One operation as it was played: when it started and ended (in released calls), how it ended,
 *  and what it aimed at or made, for the invariants. */
export type Op = {
  id: number;
  kind: Kind;
  retryOf: number | null;
  window: string;
  start: number;
  end: number | null;
  status: "running" | "confirmed" | "unknown" | "failed";
  error?: string;
  halted?: boolean;
  /** The card it aims at or made, and the name a card is made under. */
  char?: string;
  name?: string;
  /** The conversation it aims at or made, and the messages it added there. */
  conv?: string;
  msgs?: string[];
  from?: number;
  /** The words of a fact, which are its key in its conversation. */
  fact?: string;
  /** What a card is given, as the invariants compare it. */
  lore?: string;
  card?: string;
  notes?: string;
  /** What it did to a way, the way's id, and the length of history it gave a built-in one. */
  wayAct?: "copy" | "update" | "remove" | "default";
  way?: string;
  history?: number;
  /** The id a message was sent under. */
  clientId?: string;
  /** The message an edit changed. */
  edited?: string;
  /** When a pass wrote its memory, and when an operation settled, in one count of events: a pass
   *  that lands while a cut of its conversation is under way is told by it. */
  landed?: number;
  settled?: number;
  args: Record<string, unknown>;
};

type Modules = {
  kv: typeof import("../kv");
  story: typeof import("../story");
  sweep: typeof import("../sweep");
  schema: typeof import("../schema");
  memories: typeof import("../memories");
  turnRoot: typeof import("../turnRoot");
  clock: typeof import("../clock");
  spendStore: typeof import("../spendStore");
  spentHere: typeof import("../spentHere");
};

/** A device: its clock, ahead of the server's by `skew`, and its link. */
type Device = { skew: number; link: Link | null; leafMs: number };

/** A window: its own modules, its host, how many calls it made, and the time each of its leaves
 *  takes on its link. */
type Win = Modules & {
  name: string;
  data: DataSource;
  host: FakeHost;
  /** The page this window's modules drew, and the window the host knows it by. */
  page: string;
  device: string;
  calls: number;
  /** Stopped dead once it has made this many calls, during an operation; 0 for never. */
  haltAt: number;
  halted: boolean;
  /** What the books know it by. */
  writer: Writer;
  /** Its calls the storm failed, and the times it slept: a read may then be refused. */
  troubles: number;
  /** For it the storage is full: what has gone since is all the room there is. */
  full: { room: number } | null;
  leafMs: number;
  fast: boolean;
  link: Promise<void>;
  /** Asleep, and whether its calls already on their way wait for it to wake before they leave. */
  sleeping: boolean;
  frozen: boolean;
  /** The server's time when it last fell asleep. */
  sleptAt: number | null;
  /** The calls to a model on their way, by their mark: when each left, oldest first. */
  left: Map<string, { at: number }[]>;
  /** What this window last said of each conversation: whether its next reply would set an automatic pass off; the same as
   *  the reply it asks for was asked for; the run it last led there; and each time it looked at its memory after one, in
   *  the count of calls, with what it had said of that one. A turn it let go of since, which wrote nothing or was cut
   *  short, is followed by no look, and its pass is not that turn's. */
  said: Map<string, boolean>;
  asking: Map<string, boolean>;
  /** What it was last told that the reply it asks for takes, by conversation. */
  told: Map<string, Said>;
  led: Map<string, string>;
  looks: Map<string, { seq: number; said: boolean }[]>;
  /** Hooks an operation sets for a while, around each call. */
  before: ((call: Call, key: string) => void | Promise<void>) | null;
  after: ((call: Call, key: string) => void) | null;
};

/** What a page was told that a reply takes, when, and of what: the operation that asks for it, the roots its prompt is made
 *  of as they were, for how long that was said to be so, and the price of what is read it was worked out at. */
type Said = { energy: Energy; at: number; seq: number; op: Op; roots: string; holds: number; price: number };

/** What the storm sees of the turns as calls land: what each turn root said last, the replies the
 *  story holds, the sessions and what they were opened for, the stops asked of the host, and what
 *  was broken at the moment it happened. */
export type Watch = {
  seq: number;
  roots: Map<string, { turn: { run_id: string; page: string; window: string; partial: string } | null; at: number }>;
  /** Each reply seen kept in a story, by its conversation and its mark: when it was first seen. */
  replies: Map<string, number>;
  /** The turn root each session was opened for. */
  sessions: Map<string, string>;
  /** When the host was first asked to stop each run. */
  cancels: Map<string, number>;
  /** The calls to a model that a phone's sleep held on their way: the limit accepted. */
  held: Set<string>;
  violations: string[];
  /** The pages that died: a turn of theirs is no longer alive. */
  dead: Set<string>;
  /** Whether the model was known to reason from the start, and how many replies thought their room away
   *  and were told so. */
  knows: boolean;
  thought: number;
  /** Those of them whose model had all the room there is, told that another try would not help. */
  noMore: number;
  takeovers: number;
  /** The marks each story held when a turn was taken, by its run: what its prompt may carry. */
  heldAtStart: Map<string, Set<string>>;
  /** Each lease of a memory as it was taken, by its key: when, in time and in the count of calls, by which page, and the
   *  marks its story held. */
  leases: Map<string, { at: number; seq: number; page: unknown; marks: Set<string> }[]>;
  /** The page whose lease each memory holds now, or null. */
  leased: Map<string, { page: unknown; since: string } | null>;
  /** What each memory's root said last: the operation it is held for, since when, and whether its call had left, whether a
   *  pass's failure is kept, what is left of its wait, and how far it read. */
  memories: Map<string, MemoryAt>;
  /** How many automatic passes in a row asked the model and failed, by their memory's key, counted from what their
   *  roots showed of them and never read from the count they keep. */
  misses: Map<string, number>;
  /** How many of them were paid for since the memory last went further, whatever its root says of them, but for those whose
   *  answer a person's change made useless. */
  paid: Map<string, number>;
  /** Automatic passes whose page was gone, or had lost the storage, before it wrote what came of them. */
  lost: number;
  /** Of each run a page led, by both, whether its window had said that an automatic pass would follow: before it asked for it;
   *  for one it took over, of another page or its own that another had taken meanwhile (`taken`), at any time up to its end. */
  comes: Map<string, boolean>;
  taken: Set<string>;
  /** Of each run asked for by the page that was told what it takes, by both, what that was; how many were judged by it, and how
   *  many of those read again what their model had just read. */
  told: Map<string, Said>;
  foreseen: number;
  reread: number;
  /** The whole replies after which a pass would have left, had its memory not stopped. */
  stopped: number;
  /** When each run was first named by its root, in the count of calls. */
  claimedAt: Map<string, number>;
  /** Lines a model read that were gone from the story as its reply was kept, with the run's claim
   *  and the moment kept: judged once the operations that may have changed them are known. */
  belowRead: { conv: string; reply: string; line: string; message: string | null; from: number; at: number }[];
  /** Which message held each line of its story when each run was first named, by run. */
  owners: Map<string, Map<string, string>>;
  /** Each write of a turn root, told as it lands, to play a seed again with its story. */
  trace?: (line: string) => void;
  /** The operations as they are played. */
  ops: readonly Op[];
};

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** The time a lease was written for, in ms. */
const stampMs = (at: unknown) => (typeof at === "string" ? Date.parse(at.slice(0, 23) + "Z") : NaN);

/** The marks a story holds now, read straight from the storage: its root, the pages it names, and
 *  every version kept apart. More than it shows (a version not shown counts): what a memory may
 *  tell of is never said gone when it is not. */
function storyMarks(store: FakeStore, conv: string): Set<string> {
  const root = store.peek(`c/${conv}`) as { pages?: { n: string }[] } | undefined;
  const texts = [JSON.stringify(root ?? null)];
  for (const page of root?.pages ?? []) texts.push(JSON.stringify(store.peek(`m/${conv}/${page.n}`) ?? null));
  for (let cursor: string | undefined; ;) {
    const got = store.apply("list", { prefix: `v/${conv}/`, cursor, limit: 500 }) as { items: { key: string }[]; next_cursor: string | null };
    for (const item of got.items) texts.push(JSON.stringify(store.peek(item.key) ?? null));
    if (!got.next_cursor) break;
    cursor = got.next_cursor;
  }
  return new Set(texts.flatMap((text) => [...text.matchAll(MARK)].map((m) => m[0])));
}

/** Which message holds each line of a story now, in any of its versions: its root, the pages it
 *  names, and the versions kept apart (which name their message). */
function lineOwners(store: FakeStore, conv: string): Map<string, string> {
  const owners = new Map<string, string>();
  const walk = (node: unknown, owner: string | null): void => {
    if (typeof node === "string") {
      if (owner) for (const m of node.matchAll(MARK)) if (!owners.has(m[1])) owners.set(m[1], owner);
    } else if (Array.isArray(node)) {
      for (const item of node) walk(item, owner);
    } else if (node && typeof node === "object") {
      const o = node as Record<string, unknown>;
      const own = typeof o.id === "string" && Array.isArray(o.variants) ? o.id : typeof o.m === "string" && o.v ? o.m : owner;
      for (const value of Object.values(o)) walk(value, own);
    }
  };
  const root = store.peek(`c/${conv}`) as { pages?: { n: string }[] } | undefined;
  walk(root, null);
  for (const page of root?.pages ?? []) walk(store.peek(`m/${conv}/${page.n}`), null);
  for (let cursor: string | undefined; ;) {
    const got = store.apply("list", { prefix: `v/${conv}/`, cursor, limit: 500 }) as { items: { key: string }[]; next_cursor: string | null };
    for (const item of got.items) walk(store.peek(item.key), null);
    if (!got.next_cursor) break;
    cursor = got.next_cursor;
  }
  return owners;
}

/** The marks the memory part of a prompt tells of: in its facts (`F:` and a mark), and in its
 *  summary (`S` and marks). */
const FACT_MARK = /F:(\[[a-z][0-9a-z]*\.[0-9a-z]+\])/g;
const SUMMARY_MARKS = /\bS((?: \[[a-z][0-9a-z]*\.[0-9a-z]+\])+)/g;

function memoryMarks(prompt: string): string[] {
  const facts = [...prompt.matchAll(FACT_MARK)].map((m) => m[1]);
  const summary = [...prompt.matchAll(SUMMARY_MARKS)].flatMap((m) => [...m[1].matchAll(MARK)].map((k) => k[0]));
  return [...facts, ...summary];
}

/** A prompt without its memory: the lines of the story it read. */
const withoutMemory = (prompt: string) => prompt.replace(FACT_MARK, "").replace(SUMMARY_MARKS, "");

/** T4 in one prompt of `conv`, as its call reaches the model. */
function promptChecks(
  store: FakeStore, watch: Watch, what: string, conv: string, prompt: string, atStart: Set<string> | undefined,
): void {
  const told = memoryMarks(prompt);
  if (!told.length) return;
  const now = storyMarks(store, conv);
  for (const mark of told) {
    if (now.has(mark) || atStart?.has(mark)) continue;
    watch.violations.push(`T4 the prompt of ${what} of ${conv.slice(0, 6)} carries a memory of ${mark}, which its story no longer says`);
    return;
  }
}

function watchOn(w: Win, store: FakeStore, watch: Watch): void {
  const host = w.host;
  const cancel = host.agent.cancel;
  // Asked by the page, landed or not: from then on, its run is the host's to stop.
  host.agent.cancel = (a) => {
    if (!watch.cancels.has(a.run_id)) watch.cancels.set(a.run_id, store.now());
    return cancel(a);
  };
  w.after = null;
  host.afterCall = (call, key) => {
    after(w, store, watch, call, key);
    w.after?.(call, key);
  };
}

/** The books of each store: every window opened on one is in them, those that check it too. */
const allBooks = new WeakMap<FakeStore, Books>();
function booksOf(store: FakeStore): Books {
  const known = allBooks.get(store) ?? new Books(store);
  allBooks.set(store, known);
  return known;
}

type MemoryAt = { op: unknown; since: unknown; asked: boolean; failed: boolean; left: number; position: number };

/** What a memory's root says now of its passes. */
function memoryAt(store: FakeStore, key: string): MemoryAt {
  const { running, failed, left, position } = (store.peek(key) ?? {}) as {
    running?: { op?: unknown; since?: unknown; asked?: unknown } | null; failed?: { pass?: unknown } | null; left?: number; position?: number;
  };
  return {
    op: running?.op ?? null, since: running?.since, asked: running?.asked === true, failed: failed?.pass !== undefined, left: left ?? 0, position: position ?? 0,
  };
}

/** The roots a prompt of a conversation is made of but its story, as they are: a change of any makes it another prompt. */
function rootsOf(store: FakeStore, conv: string): string {
  const { character_id, persona_id } = (store.peek(`c/${conv}`) ?? {}) as { character_id?: string; persona_id?: string | null };
  const { facts, summary, position } = (store.peek(`f/${conv}`) ?? {}) as Record<string, unknown>;
  const { values, default_persona } = (store.peek("set/app") ?? {}) as Record<string, unknown>;
  return JSON.stringify([facts, summary, position, values, default_persona, store.peek(`char/${character_id}`), store.peek(`per/${persona_id ?? default_persona}`)]);
}

/** What changes the story, or what any prompt is made of, as it is under way. */
const MOVES = new Set<Kind>([
  "charField", "saveLore", "reread", "notes", "deleteChar", "markPersona", "deletePersona", "createPersona", "setting", "way",
  "append", "edit", "cut", "deleteConv", "fact", "summary", "pass", "choose", "remember", "condense", "send", "regenerate", "continue", "panel",
]);
const OF_ALL = new Set<Kind>(["charField", "saveLore", "reread", "notes", "deleteChar", "markPersona", "deletePersona", "createPersona", "setting", "way"]);

/** T17: a reply is never said to take far less than what its prompt alone does: what its model reads again of it is counted on
 *  only where it does. Judged where nothing its prompt is made of moved since it was said, while it was said to be so, and at
 *  the price of the list: a page whose list is slow to come says it at the one kept, and is told when it has. */
function asSaid(store: FakeStore, watch: Watch, ops: readonly Op[], run: RunRecord, said: Said): void {
  const conv = run.conv!;
  if (store.now() - said.at > said.holds || rootsOf(store, conv) !== said.roots) return;
  if (ops.some((o) => o !== said.op && MOVES.has(o.kind) && (o.conv === conv || OF_ALL.has(o.kind)) && (o.end ?? Infinity) >= said.seq)) return;
  const served = run.script.model ?? run.model ?? SERVED;
  const price = (store.model.apply("catalog", {}, "") as Catalog).models.find(({ modelName }) => modelName === served)?.pricing as { inputCU?: number } | undefined;
  if (price?.inputCU === undefined || Math.abs(price.inputCU - said.price) > 1e-6) return;
  watch.foreseen++;
  if (run.again > 0) watch.reread++;
  const cost = (tokens: number) => ((tokens - run.again * (1 - AGAIN_SHARE)) * price.inputCU!) / 1e6;
  const { prompt } = run.script.usage!;
  // Its tokens are foreseen from its words, to a tenth or so: an error on all of them, where a tenth of most is taken.
  if (said.energy.likely < cost(0.85 * prompt)) {
    watch.violations.push(`T17 a reply of ${conv.slice(0, 6)} was said to take ${said.energy.likely.toFixed(4)}, and its prompt alone took ${cost(prompt).toFixed(4)} (${prompt} tokens, ${run.again} of them again)`);
  }
}

/** What a call that landed says of the invariants, read in the storage at that moment. */
function after(w: Win, store: FakeStore, watch: Watch, call: Call, key: string): void {
  const now = store.now();
  if (!["get", "set", "list", "delete"].includes(call)) watch.trace?.(`  [${watch.seq} ${new Date(now).toISOString().slice(11, 23)}] ${w.name} ${call} ${key.slice(0, 8)}\n`);
  if ((call === "set" || call === "delete") && /^t\/[^/]+$/.test(key) && !key.startsWith("t/assist")) {
    const value = call === "set" ? (store.peek(key) as { turn: { run_id: string; page: string; window: string; partial: string } | null } | undefined) : undefined;
    const turn = value?.turn ?? null;
    watch.trace?.(`  [${watch.seq} ${new Date(now).toISOString().slice(11, 23)}] ${w.name} ${call} ${key.slice(0, 8)} run ${turn?.run_id.slice(0, 6)} reply ${(turn as { reply_id?: string } | null)?.reply_id?.slice(0, 6)} ${(turn as { mode?: string } | null)?.mode} page ${turn?.page.slice(0, 4)} partial ${JSON.stringify(turn?.partial.slice(0, 40))} ${turn?.partial.length} stream ${(turn as { stream_id?: string } | null)?.stream_id} last ${JSON.stringify((value as { last?: unknown } | undefined)?.last)?.slice(0, 80)}\n`);
    const before = watch.roots.get(key);
    const was = before?.turn ?? null;
    const last = (value as { last?: { kind?: string } | null } | undefined)?.last;
    const conv = key.slice(2);
    // Its second ask goes by what was said before the first.
    const earlier = was ? watch.comes.get(`${w.page}|${was.run_id}`) : undefined;
    if (turn && turn.run_id !== was?.run_id) {
      watch.comes.set(`${turn.page}|${turn.run_id}`, earlier ?? w.asking.get(conv) ?? false);
      // Its second ask is made of another prompt, or weighed otherwise: what was said is of the first.
      const told = was ? undefined : w.told.get(conv);
      if (told) watch.told.set(`${turn.page}|${turn.run_id}`, told);
      w.told.delete(conv);
    }
    if (turn && turn.page === w.page) w.led.set(conv, turn.run_id);
    const over = was && !turn && last ? store.model.runs.find((r) => r.run_id === was.run_id) : undefined;
    const memory = `f/${key.slice(2)}`;
    if (was && !turn && !last && (watch.misses.get(memory) ?? 0) >= MISSES_MOST) {
      const [read, told] = [store.peek(memory), store.peek(`c/${key.slice(2)}`)] as ({ position?: number; last_position?: number } | undefined)[];
      if (read?.position === 0 && (told?.last_position ?? 0) >= 2 * MAINTENANCE_EVERY) watch.stopped++;
    }
    // T12: a reply refused for its price before a word took nothing, and is told so: never as a fault of its model. A page that
    // takes it over once the host keeps nothing of it says only that it was lost.
    if (over && isDear(over) && OF_ITS_MODEL.has(last!.kind ?? "")) watch.violations.push(`T12 ${key.slice(2, 8)} is told ${last!.kind} of a reply refused for its price`);
    // One that failed is no thinking, whatever it would have written: the host says what it was.
    if (over && watch.knows && over.script.pieces.length === 0 && over.script.stop === "maxTokens" && !over.script.fail) {
      // T12: a model known to reason that thought its room away: no Energy lacked, and nobody is told so. Told to try again
      // only while there is more room to try in: the same again would be paid for again.
      const most = over.maxTokens! >= REPLY_CEILING_MAX;
      if (last!.kind === "model_no_credit") watch.violations.push(`T12 ${key.slice(2, 8)} is told that Energy lacks for a reply that was paid for`);
      if (last!.kind === "model_only_thought" && most) watch.violations.push(`T12 ${key.slice(2, 8)} is told to try again in the room its model just thought away, the most there is`);
      if (last!.kind === "model_thinks_too_long" && !most) watch.violations.push(`T12 ${key.slice(2, 8)} is told that no try helps, where the next has more room`);
      if (last!.kind === "model_only_thought") watch.thought++;
      if (last!.kind === "model_thinks_too_long") watch.noMore++;
    }
    if (turn && was && turn.run_id === was.run_id) {
      // T9: what another window is shown of a turn never goes back.
      if (!turn.partial.startsWith(was.partial)) {
        watch.violations.push(`T9 ${key.slice(2, 8)} shows ${JSON.stringify(turn.partial.slice(0, 40))} after ${JSON.stringify(was.partial.slice(0, 40))}`);
      }
      if (turn.page !== was.page) {
        watch.takeovers++;
        watch.taken.add(`${turn.page}|${turn.run_id}`);
        watch.comes.set(`${turn.page}|${turn.run_id}`, w.said.get(conv) ?? false);
        // T8: a turn whose page lives and whose root moved less than a minute ago is never taken
        // over by a window on a fast link; a tab of its own window may, once it is under way. A
        // page knows the server's time within half the time its measure took, its attempts and its
        // waits included, and keeps one that took up to CLOCK_RTT_MAX_MS; and a clock set by less
        // than the jump rule tells apart: what the minute is judged within.
        if (turn.window !== was.window && w.fast && !watch.dead.has(was.page) && now - before!.at < ALIVE_MS - CLOCK_RTT_MAX_MS / 2 - CLOCK_JUMP_MS) {
          watch.violations.push(`T8 ${key.slice(2, 8)} taken over by ${w.name} ${now - before!.at} ms after its page wrote it`);
        }
      }
    }
    if (call === "delete") watch.roots.delete(key);
    else watch.roots.set(key, { turn: turn && { run_id: turn.run_id, page: turn.page, window: turn.window, partial: turn.partial }, at: now });
    if (turn && !watch.heldAtStart.has(turn.run_id)) {
      // The one second ask of a turn is made of what its first read, and judged from when it did.
      const first = was && watch.heldAtStart.has(was.run_id) ? was.run_id : null;
      watch.heldAtStart.set(turn.run_id, first ? watch.heldAtStart.get(first)! : storyMarks(store, key.slice(2)));
      watch.claimedAt.set(turn.run_id, first ? watch.claimedAt.get(first)! : watch.seq);
      watch.owners.set(turn.run_id, first ? watch.owners.get(first)! : lineOwners(store, key.slice(2)));
    }
    return;
  }
  if (call === "set" && /^f\/[^/]+$/.test(key)) {
    const lease = (store.peek(key) as { running?: { since?: unknown; page?: unknown; ms?: unknown } | null } | undefined)?.running;
    const since = lease?.since;
    watch.trace?.(`  [${watch.seq} ${new Date(now).toISOString().slice(11, 23)}] ${w.name} set ${key.slice(0, 8)} lease ${String(since)} seen ${(store.peek(key) as { edits_seen?: number } | undefined)?.edits_seen} at ${(store.peek(key) as { position?: number } | undefined)?.position} tells ${memoryMarks(JSON.stringify(store.peek(key) ?? null).replace(/\\"/g, "")).join(" ")}\n`);
    const leases = watch.leases.get(key) ?? [];
    const held = watch.leased.get(key) ?? null;
    // Renewed by its own page before each call, which says for how long (`ms`), it is the same pass, which began when it was
    // taken. Taken again by the page of one that had run out, as it lost its answer asleep, it is another.
    if (typeof since === "string" && (held?.page !== lease!.page || (lease!.ms === undefined && held?.since !== since))) {
      watch.leases.set(key, [...leases, { at: now, seq: watch.seq, page: lease!.page, marks: storyMarks(store, key.slice(2)) }]);
    }
    watch.leased.set(key, typeof since === "string" ? { page: lease!.page, since } : null);
    const [was, is] = [watch.memories.get(key), memoryAt(store, key)];
    watch.memories.set(key, is);
    // Of a pass whose call had left, and which nobody wrote of until its lease lapsed: counted as the mark of that call goes.
    const lost = was?.op === "pass" && was.asked && is.op === "pass" && is.since === was.since && !is.asked;
    if (lost) watch.lost++;
    // A failure starts its wait again; a success lets the lease go with no failure kept.
    if (lost || (was?.op === "pass" && is.left === MAINTENANCE_EVERY - 1 && was.left !== is.left)) watch.misses.set(key, (watch.misses.get(key) ?? 0) + 1);
    else if ((was?.op === "pass" || was?.op === "extract") && is.op === null && !is.failed) watch.misses.delete(key);
    if (is.position > (was?.position ?? 0) || (was?.op === "extract" && is.op === null && !is.failed)) watch.paid.delete(key);
    else if (was?.op === "pass" && is.op === null && is.left === was.left) watch.paid.set(key, Math.max(0, (watch.paid.get(key) ?? 0) - 1));
    return;
  }
  // T4, in each prompt: the memory it carries tells only of words its story held when the turn or
  // the pass began, or holds as the call reaches the model. A plain call with no mark (write for
  // me) names no conversation, and is left out.
  if (call === "run" && /^t\/[^/]+$/.test(key)) {
    const run = store.model.runs.findLast((r) => r.conv === key.slice(2));
    if (run) promptChecks(store, watch, `run ${run.run_id.slice(0, 6)}`, key.slice(2), `${run.system}\n${run.content}`, watch.heldAtStart.get(run.run_id));
    const told = run && watch.told.get(`${w.page}|${run.run_id}`);
    if (told) asSaid(store, watch, watch.ops, run, told);
  }
  // A pass is judged by the last lease taken before its call left the page; a conversation deleted
  // while the call was on its way has no story left to judge it by.
  if (call === "complete" && /^f\/[^/]+$/.test(key) && store.peek(`c/${key.slice(2)}`) !== undefined) {
    const pass = store.model.completions.findLast((c) => c.mark === key);
    const left = w.left.get(key)?.[0]?.at ?? now;
    const lease = (watch.leases.get(key) ?? []).filter((l) => l.at <= left).at(-1);
    const prompt = pass ? [pass.request.systemPrompt ?? "", ...pass.request.messages.map((m) => m.content)].join("\n") : "";
    promptChecks(store, watch, `a pass (${w.name})`, key.slice(2), prompt, lease?.marks);
  }
  // Kept once the story's root holds it: a page or a leaf of versions is written before the root
  // that names it, and goes if that write does not land. A reply comes into the root first.
  if (call === "set" && /^c\/[^/]+$/.test(key)) {
    const conv = key.split("/")[1];
    const text = JSON.stringify(store.peek(key) ?? null);
    watch.trace?.(`  [${watch.seq} ${new Date(now).toISOString().slice(11, 23)}] ${w.name} set ${key.slice(0, 8)} last ${(store.peek(key) as { last_position?: number } | undefined)?.last_position} edits ${JSON.stringify((store.peek(key) as { edits?: unknown[] } | undefined)?.edits?.slice(-3))}\n`);
    let lines: Set<string> | null = null;
    for (const found of text.matchAll(REPLY)) {
      const name = `${conv}:${found[1]}`;
      if (watch.replies.has(name)) continue;
      watch.replies.set(name, watch.seq);
      // a, as the reply is kept: every line its model read is still in the story above it. A cut
      // takes the lines from a point on, the person's message with them, and then no reply is
      // written: a line gone from under a reply was cut before its message was added below. An
      // edit may take a line's mark with its words (a reply's, or one it read before another edit
      // landed): judged at the end, once the edits are known.
      const run = store.model.runs.find((r) => r.run_id.startsWith(found[1]));
      // A branch copies replies written in the conversation it was made from, and judged there.
      if (!run || (run.conv !== null && run.conv !== conv)) continue;
      lines ??= new Set([...storyMarks(store, conv)].map((mark) => mark.slice(1).split(".")[0]));
      const read = [...withoutMemory(`${run.system}\n${run.content}`).matchAll(MARK)].map((m) => m[1]);
      const missing = read.find((line) => !lines!.has(line));
      if (missing) {
        watch.belowRead.push({
          conv, reply: found[1], line: missing, message: watch.owners.get(run.run_id)?.get(missing) ?? null,
          from: watch.claimedAt.get(run.run_id) ?? 0, at: watch.seq,
        });
      }
    }
    return;
  }
  if (call === "session") {
    const made = [...store.model.sessions.keys()].at(-1);
    if (made) watch.sessions.set(made, key);
    return;
  }
  if (call === "complete" && key.startsWith("f/")) {
    const left = w.left.get(key)?.shift()?.at ?? now;
    const asleepOnTheWay = w.sleptAt !== null && w.sleptAt >= left;
    if (asleepOnTheWay) {
      watch.held.add(`${w.device}|${key}|${now}`);
      return;
    }
    // T7: a pass reaches the model under its lease, still fresh by the server's clock; or its
    // conversation was deleted while the call was on its way, which no lease holds back.
    const memory = store.peek(key) as { running?: { since?: unknown; ms?: number; op?: unknown } | null } | undefined;
    const lease = memory?.running;
    const since = stampMs(lease?.since);
    // T14: past MISSES_MOST failures in a row, none leaves by itself.
    if (lease?.op === "pass" && (watch.misses.get(key) ?? 0) >= MISSES_MOST) {
      watch.violations.push(`T14 an automatic pass of ${key.slice(2, 8)} left after ${watch.misses.get(key)} failures in a row (${w.name})`);
    }
    if (lease?.op === "pass") {
      // T15: none leaves that the line before its reply had not said.
      const taken = (watch.leases.get(key) ?? []).filter((l) => l.page === w.page).at(-1)?.seq ?? watch.seq;
      const look = (w.looks.get(key.slice(2)) ?? []).filter(({ seq }) => seq <= taken).at(-1);
      if (!look?.said) watch.violations.push(`T15 an automatic pass of ${key.slice(2, 8)} left that ${w.name} had not said`);
      // T16: nor does one leave once as many as may fail were paid for, and took the memory no further.
      if ((watch.paid.get(key) ?? 0) >= MISSES_MOST) watch.violations.push(`T16 an automatic pass of ${key.slice(2, 8)} left after ${watch.paid.get(key)} that brought nothing (${w.name})`);
      if (store.model.completions.at(-1)?.mark === key && store.model.completions.at(-1)?.at === now) watch.paid.set(key, (watch.paid.get(key) ?? 0) + 1);
    }
    if (memory && (!lease || !(now - since < (lease.ms ?? LEASE_MS)))) {
      watch.violations.push(`T7 a pass of ${key.slice(2, 8)} reached the model ${lease ? `under a lease ${Math.round((now - since) / SECOND)} s old` : "with no lease"} (${w.name})`);
    }
  }
}

async function windowOn(
  store: FakeStore, name: string, device: Device, options: { id?: string; watch?: Watch } = {},
): Promise<Win> {
  // Put in place for each window: under node there is no canvas to make an image with.
  vi.doMock("@/data/anna/media", async (real) => ({ ...(await real<object>()), prepare: fakePrepare }));
  const books = booksOf(store);
  const writer = books.writer(name, device.link);
  // This device's day, as its page says it once it is there.
  const page: { spendStore?: Modules["spendStore"] } = {};
  const seen = books.modules(writer, () => page.spendStore!.nowHere());
  vi.doMock("@/data/anna/calls", async (real) => seen.calls(await real()));
  vi.doMock("@/data/anna/spendStore", async (real) => seen.spendStore(await real()));
  // Each look a page takes at a memory, after the reply it has just let go of.
  let looks: (id: string) => void = () => {};
  vi.doMock("@/data/anna/pass", async (real) => {
    const its = await real<typeof import("../pass")>();
    return { ...its, scheduleIfDue: (...asked: Parameters<typeof its.scheduleIfDue>) => (looks(asked[0]), its.scheduleIfDue(...asked)) };
  });
  const { data, host } = await openWindow(store, {
    ...(options.id ? { window: options.id } : {}), skew: device.skew, ...(device.link ? { link: device.link } : {}),
  });
  const [kv, story, sweep, schema, memories, turnRoot, clock, spendStore, spentHere] = await Promise.all([
    import("../kv"), import("../story"), import("../sweep"), import("../schema"), import("../memories"),
    import("../turnRoot"), import("../clock"), import("../spendStore"), import("../spentHere"),
  ]);
  page.spendStore = spendStore;
  Object.assign(writer, { owes: spendStore.owes, now: () => host.now() });
  const w: Win = {
    name, data, host, kv, story, sweep, schema, memories, turnRoot, clock, spendStore, spentHere, page: turnRoot.PAGE, device: host.id,
    calls: 0, haltAt: 0, halted: false, writer, troubles: 0, full: null, leafMs: device.leafMs, fast: device.link === null, link: Promise.resolve(),
    sleeping: false, frozen: false, sleptAt: null, left: new Map(), said: new Map(), asking: new Map(), told: new Map(), led: new Map(), looks: new Map(), before: null, after: null,
  };
  looks = (id) => void w.looks.set(id, [...(w.looks.get(id) ?? []), {
    seq: options.watch?.seq ?? 0, said: options.watch?.comes.get(`${w.page}|${w.led.get(id)}`) ?? false,
  }]);
  // What its page is told of the next reply, each time it is, and what it had been told as it asks for one.
  const { conversations, turns } = data;
  const [outlook, state, start] = [conversations.outlook, turns.state, turns.start];
  const heard = (id: string, current: Outlook["current"] | null | undefined) => {
    if (!current?.energy) return;
    const comes = current.energy.memory !== null;
    w.said.set(id, comes);
    const led = `${w.page}|${w.led.get(id)}`;
    if (comes && options.watch?.taken.has(led)) options.watch.comes.set(led, true);
  };
  conversations.outlook = (id, ...rest) => outlook(id, ...rest).then((read) => (heard(id, read.current), read));
  turns.state = (id, ...rest) => state(id, ...rest).then((now) => (heard(id, now.running ? null : now.glance), now));
  turns.start = (request) => {
    w.asking.set(request.conversation_id, w.said.get(request.conversation_id) ?? false);
    return start(request);
  };
  host.beforeCall = async (call, key) => {
    w.calls++;
    // A slow link: each leaf takes its time, the leaves of a window one after the other.
    if (w.leafMs > 0 && call === "set" && schema.isLeaf(key)) {
      const mine = w.link.then(() => pause(w.leafMs));
      w.link = mine;
      await mine;
    }
    await w.before?.(call, key);
  };
  host.afterCall = (call, key) => w.after?.(call, key);
  // When a call to a model leaves the page, before its link carries it: a phone that sleeps while it
  // goes up holds it on its way. One that failed before it got there is on its way no more.
  const complete = host.llm.complete;
  host.llm.complete = (request, mark) => {
    if (!mark) return complete(request, mark);
    const call = { at: store.now() };
    w.left.set(mark, [...(w.left.get(mark) ?? []), call]);
    const answer = complete(request, mark);
    answer.catch(() => w.left.set(mark, w.left.get(mark)!.filter((other) => other !== call)));
    return answer;
  };
  if (options.watch) watchOn(w, store, options.watch);
  books.watch(writer, host);
  return w;
}

/** Random bytes for the ids the code draws, from the seed: keys sort, listings come in their order,
 *  and so do the calls that follow them. And the print of a text at once, in the same turn: the
 *  platform's digest answers on a thread of its own, at a moment the scheduler would not control. */
function steady(seed: number): void {
  const bytes = prng(seed * 7919 + 17);
  vi.spyOn(crypto, "getRandomValues").mockImplementation(<T extends ArrayBufferView | null>(array: T): T => {
    if (array) {
      const view = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
      for (let i = 0; i < view.length; i++) view[i] = Math.floor(bytes() * 256);
    }
    return array;
  });
  vi.spyOn(crypto.subtle, "digest").mockImplementation(async (_algorithm, data) => {
    const view = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
    const out = createHash("sha256").update(view).digest();
    return out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer;
  });
  // The ids the host draws, from the seed too.
  const host = prng(seed * 104729 + 3);
  vi.spyOn(Math, "random").mockImplementation(host);
  restartIds();
}

const LETTERS = "abcdefghij klmnop";
const letters = (r: () => number, n: number) => Array.from({ length: n }, () => LETTERS[Math.floor(r() * LETTERS.length)]).join("");

/** What the host's models answer, drawn from what each request asks and nothing else: the same run,
 *  or the same pass over the same turns, always gets the same answer, whatever came before. */
function models(store: FakeStore, seed: number): void {
  const draw = (key: string) => prng(fnv(`${seed}:${key}`));
  const older = draw("platform")() < 1 / 3;
  store.model.answer("run", (ask) => {
    const written = acting(draw(`act:${ask.run_id}`), ask, runScript(draw(`run:${ask.run_id}`), ask));
    const script = headed(draw(`head:${ask.run_id}`), speakerOf(store, ask.run_id), written);
    return older ? script : { ...script, credits: tookBy(draw(`took:${ask.run_id}`)) };
  });
  store.model.answer("complete", (ask) => {
    const content = (ask.request?.messages ?? []).map((m) => m.content).join("\n");
    return plain(draw(`plain:${ask.request?.maxTokens}:${content}`), ask, completeScript(draw(`complete:${content}`), content));
  });
  store.model.answer("stream", (ask) => {
    const content = JSON.stringify(ask.request?.messages ?? []);
    return plain(draw(`plain:${ask.request?.maxTokens}:${content}`), ask, (ask.mark === null ? penScript : cardScript)(draw(`stream:${content}`)));
  });
}

/** Whom the root of a turn says its model speaks for. */
const speakerOf = (store: FakeStore, run: string | undefined): string | null =>
  (store.peek(store.rootWith("run_id", run) ?? "") as { turn?: { names?: { char: string } } } | undefined)?.turn?.names?.char || null;

/** One reply in five begins as a script does, with the name of whom it speaks for and a colon, in two pieces. */
function headed(r: () => number, name: string | null, script: Script): Script {
  const [first, ...rest] = script.pieces;
  if (r() >= 0.2 || !name || !first) return script;
  const at = 1 + Math.floor(r() * (name.length - 1));
  return { ...script, pieces: [name.slice(0, at), `${name.slice(at)}${r() < 0.3 ? " " : ""}: ${first}`, ...rest] };
}

/** What a reply is told that its model did wrong. */
const OF_ITS_MODEL = new Set(["model_error", "model_empty", "model_only_thought", "model_thinks_too_long", "model_withheld"]);

/** Whether the host refused a run for its price in its stream, before a word of it. */
const isDear = ({ script: { fail, pieces } }: RunRecord): boolean => fail?.code === "APP_QUOTA_EXCEEDED" && (fail.after === 0 || pieces.length === 0);

/** That list with our model gone from it. */
const withoutOurs = ({ models, ...rest }: Catalog): Catalog => ({ ...rest, models: models.filter((entry) => entry.modelName !== DEFAULT_MODEL) });

/** The name and the colon a run begins with, or null. */
const headOf = (run: RunRecord): string | null => /^[^:]*:/.exec(run.script.pieces.join("").split(replyMark(run.run_id))[0])?.[0] ?? null;

// The words of an action are of letters nothing else a run writes has.
const ACTING = "qrstu vwxyz";
const acts = (r: () => number) => `q${Array.from({ length: 5 + Math.floor(r() * 60) }, () => ACTING[Math.floor(r() * ACTING.length)]).join("")}z`;
/** An action in one piece, or one a text stops inside, wherever in its sentence, or on the mark that opens it. The
 *  first letters of the name a model was putting at the head of its words may end it, as they are kept when it
 *  stops there. */
const ONE_ACTION = /\*[q-z][q-z .]*(?:[A-Z]\w{0,3} ?)?(?:\*|$)|\*$/g;
/** A reply that stops inside an action, or on its mark: its own, never that of a line before it. */
const STOPS_ACTING = / \*(?:q[q-z .]*)?$/;
/** The mark that closes an action where the reply stopped, alone once the person has rewritten that reply. */
const CLOSES_NOTHING = / \* (?=q)/;

/** One reply in two stops inside an action. More of one goes on with that action in one of the ways a model
 *  does: opened again, and closed a sentence or two after; closed where the reply stopped and never again; or
 *  with no mark at all. */
function acting(r: () => number, ask: Ask, script: Script): Script {
  const { pieces } = script;
  const mark = pieces.indexOf(replyMark(ask.run_id ?? ""));
  if (mark < 0) return script;
  const open = STOPS_ACTING.test(toldSoFar(ask) ?? "");
  const [x, sentence] = [r(), () => [...acts(r).match(/[^ ]+ */g)!, "."]];
  const on = !open ? [] : x < 0.6 ? ["*", ...sentence(), ...(r() < 0.8 ? [" ", ...sentence()] : []), "* "]
    : [...(x < 0.8 ? ["* "] : []), ...sentence(), " "];
  const last = r() < 0.5 && !pieces.join("").includes(LOOP) ? [" *", acts(r)] : [];
  return { ...script, pieces: [...pieces.slice(0, mark), ...on, ...pieces.slice(mark), ...last], ...(last.length ? { stop: "maxTokens" as const } : {}) };
}

/** Whether a run went on with the action its reply stopped inside: what it wrote before its own mark. */
const goesOnActing = (run: RunRecord): boolean => /[q-z]/.test(beforeItsMark(run));

/** Whether each action of a text is in one piece, the last one left open where the text stops. `rewritten`: the
 *  person wrote over the reply while a model went on with it, which may have closed an action no longer there. */
const inOnePiece = (text: string, rewritten: boolean): boolean => !(rewritten ? text.replace(CLOSES_NOTHING, " ") : text).replace(ONE_ACTION, "").includes("*");

/** Whether the reply a run went on with was rewritten by hand since the turn read it, in the count of calls. */
const wasRewritten = (run: RunRecord, ops: readonly Op[], watch: Watch): boolean =>
  goesOnActing(run) && ops.some((o) => o.kind === "edit" && o.conv === run.conv && (o.end === null || o.halted ? Infinity : o.end) >= (watch.claimedAt.get(run.run_id) ?? 0));

/** What the host says a turn took, by its list and by what its model had just read: most often the same after its model's call
 *  and at its end; sometimes in one of the two alone, or more at the end. In one seed of three the platform is an older one,
 *  whose turns say nothing of it, nor of anything read again. */
function tookBy(r: () => number): Script["credits"] {
  const [, x] = [r(), r()];
  return (took) => (x < 0.8 ? took : x < 0.9 ? { context: took } : x < 0.95 ? { end: took } : { context: took, end: took + 0.25 });
}

/** What the host says of a plain call: what it read, counted as it counts a turn or next to it, and wrote, the Energy it
 *  took one time in two, and now and then a model its list does not name, or that takes nothing. One in fifteen is refused for its price at the
 *  start, and one in twenty-five runs out of its room before it made sense; asked again in another room, it is
 *  drawn again. */
function plain(r: () => number, { request }: Ask, script: Script): Script {
  const x = r();
  const read = [request?.systemPrompt, ...(request?.messages ?? []).map(({ content }) => content)].reduce((sum: number, text) => sum + String(text ?? "").length, 0) / 3.5;
  const told: Script = {
    ...script, usage: { prompt: Math.ceil(read * (0.97 + 0.06 * r())), completion: Math.ceil(script.pieces.join("").length / 4) },
    ...(r() < 0.5 ? (r(), { credits: "priced" as const }) : {}), ...(x < 0.05 ? { model: "fake-free" } : x < 0.1 ? { model: "fake-elsewhere" } : {}),
  };
  const y = r();
  if (y < 1 / 15) return { ...told, fail: { code: "APP_QUOTA_EXCEEDED", after: -1 } };
  return y < 1 / 15 + 1 / 25 && !script.fail ? { ...told, pieces: [script.pieces.join("").slice(0, 9)], stop: "maxTokens" } : told;
}

/** A line for the person, a few words at a time; one in twelve says nothing, one in fifteen fails on its way. */
function penScript(r: () => number): Script {
  const pieces = r() < 1 / 12 ? [] : Array.from({ length: 1 + Math.floor(r() * 6) }, () => `${letters(r, 10 + Math.floor(r() * 60))} `);
  const script: Script = { pieces, firstAfter: 200 + Math.floor(r() * 4000), every: 100 + Math.floor(r() * 900) };
  if (r() < 1 / 15) script.fail = { code: "APP_PROVIDER_ERROR", after: Math.floor(r() * pieces.length) };
  return script;
}

/** The story up to the end of the reply a model is asked more of, or null for any other ask. */
function toldSoFar(ask: Ask): string | null {
  const told = `${ask.system ?? ""}\n\n${ask.content ?? ""}`;
  const at = told.lastIndexOf(GOES_ON);
  return at < 0 ? null : told.slice(0, at).trimEnd();
}

/** The end of the reply a model is asked more of, said again before more comes: its last words, one
 *  to a piece, one time in two after a quote. Nothing when they are not plain words of one line. */
function saidAgain(r: () => number, ask: Ask): string[] {
  const words = (toldSoFar(ask) ?? "").split(" ");
  const echo = words.slice(-(3 + Math.floor(r() * 4))).join(" ").trim();
  if (echo.length < 14 || !echo.includes(" ") || /[^a-p ]/.test(echo)) return [];
  return `${r() < 0.5 ? '"' : ""}${echo} `.match(/[^ ]+ +/g)!;
}

/** The most room a way gives a reply: past it, an ask is made of a model known to reason, or under a way that sets none. */
const WAYS_MOST = Math.max(...Object.values(BUILT_IN).map((way) => way.reply_room ?? 0));

/** A reply: its mark first, then up to ten pieces, one in twenty-five of 8 to 16 KB each. One in
 *  sixteen writes nothing, one in sixteen is a minute and more before its first word; some are
 *  stopped by the host's filter or its ceiling, refused at the start or in the stream, or never
 *  leave the host's line. One in eight starts to say the same two sentences again and again, up to its
 *  ceiling. More of a reply says that reply's end again first, nine times in ten. One asked under
 *  more than any way's room is refused for its price one time in five, and thinks that room away one
 *  time in four. */
function runScript(r: () => number, ask: Ask): Script {
  const silent = r() < 0.06;
  const n = 1 + Math.floor(r() * 10);
  const big = r() < 0.04;
  const again = r() < 0.9 ? saidAgain(r, ask) : [];
  const pieces = silent ? [] : [...again, replyMark(ask.run_id ?? ""), ...Array.from({ length: n }, () => letters(r, big ? 8000 + Math.floor(r() * 8000) : 20 + Math.floor(r() * 600)))];
  if (!silent && r() < 0.12) {
    pieces.push(". ", ...Array.from({ length: 6 + Math.floor(r() * 14) }, () => `${LOOP} `.repeat(2 + Math.floor(r() * 6))));
  }
  const y = r();
  const written = pieces.join("").length;
  const script: Script = {
    pieces,
    firstAfter: r() < 0.06 ? 61 * SECOND + Math.floor(r() * 30 * SECOND) : 200 + Math.floor(r() * 4000),
    every: 300 + Math.floor(r() * 1700),
    stop: y < 0.04 ? "contentFilter" : y < 0.07 ? "maxTokens" : "endTurn",
    usage: { prompt: Math.ceil(((ask.system?.length ?? 0) + (ask.content?.length ?? 0)) / 3.5), completion: Math.ceil(written / 4) },
  };
  const z = r();
  if (z < 0.03) script.fail = { code: "APP_QUOTA_EXCEEDED", after: 1 + Math.floor(r() * Math.max(pieces.length, 1)) };
  else if (z < 0.045) script.fail = { code: "APP_INVALID_REQUEST", after: -1 };
  else if (z < 0.055) script.fail = { code: "queue_timeout", after: 0 };
  else if (z < 0.065) script.fail = { code: "APP_INVALID_REQUEST", after: 0 };
  if ((ask.maxTokens ?? 0) > WAYS_MOST) {
    if (r() < 0.2) script.fail = { code: "APP_QUOTA_EXCEEDED", after: r() < 0.5 ? -1 : 0 };
    else if (r() < 0.25) return { ...script, pieces: [], stop: "maxTokens", fail: undefined };
  }
  return script;
}

/** A pass of the memory, Condense, or anything else asked by a plain call: 1 to 170 s, one in twenty
 *  failing. A pass writes a fact for each mark of each turn it read and a summary of them; half of
 *  those that see older facts correct one after a turn read, a fifth of them adding nothing else.
 *  Condense merges each group of facts into one. */
function completeScript(r: () => number, content: string): Script {
  const firstAfter = SECOND + Math.floor(r() * 169 * SECOND);
  if (r() < 0.05) return { pieces: [""], firstAfter, fail: { code: "APP_PROVIDER_ERROR", after: 0 } };
  const marks = (text: string) => [...text.matchAll(MARK)].map((m) => m[0]);
  if (content.includes("FACTS TO CONSOLIDATE")) {
    const groups = content.split(/^GROUP /m).slice(1).map((block) => ({
      group: Number(/^(\d+)/.exec(block)?.[1]),
      facts: [[...block.matchAll(/^F\d+[^:\n]*: (.*)$/gm)].map((m) => m[1]).join(" ")],
    }));
    return { pieces: [JSON.stringify({ groups })], firstAfter };
  }
  const at = content.indexOf("NEWEST TURNS:\n");
  if (at < 0) return { pieces: [`[p${Math.floor(r() * 1e6).toString(36)}.0] I go on.`], firstAfter };
  const turns = [...content.slice(at).matchAll(/^.+? \(turn (\d+)\): (.*)$/gm)]
    .map((m) => ({ turn: Number(m[1]), marks: marks(m[2]) })).filter((t) => t.marks.length > 0);
  const recorded = content.slice(0, at).split("FACTS ALREADY RECORDED:\n")[1] ?? "";
  const labels = [...recorded.matchAll(/^(F\d+)[^:\n]*: /gm)].map((m) => m[1]);
  const w = r();
  const label = labels[Math.floor(r() * labels.length)];
  const from = turns[Math.floor(r() * turns.length)];
  const rewrite = labels.length > 0 && turns.length > 0 && w < 0.5;
  const facts = rewrite && w < 0.2 ? [] : turns.flatMap((t) => t.marks.map((mark) => ({ content: `F:${mark}`, turn: t.turn })));
  const all = turns.flatMap((t) => t.marks);
  return {
    pieces: [JSON.stringify({
      facts,
      ...(rewrite ? { updated_facts: [{ replaces: label, content: `F:${from.marks[0]}`, turn: from.turn }] } : {}),
      ...(all.length ? { summary: `S ${all.join(" ")}` } : {}),
    })],
    firstAfter,
  };
}

/** A card, a few characters at a time; one in twenty fails on its way. */
function cardScript(r: () => number): Script {
  const card = JSON.stringify({ name: `N${Math.floor(r() * 1e6)}`, description: letters(r, 40 + Math.floor(r() * 400)), greeting: letters(r, 60) });
  const size = 12 + Math.floor(r() * 60);
  const pieces = Array.from({ length: Math.ceil(card.length / size) }, (_, i) => card.slice(i * size, (i + 1) * size));
  const script: Script = { pieces, firstAfter: 200 + Math.floor(r() * 4000), every: 100 + Math.floor(r() * 900) };
  if (r() < 0.05) script.fail = { code: "APP_PROVIDER_ERROR", after: Math.floor(r() * pieces.length) };
  return script;
}

/** The server as the storm sees it, at once, with no window and no hold in between. */
function server(store: FakeStore) {
  const value = <T = Record<string, unknown>>(key: string): T | null => {
    const got = store.apply("get", { key }) as { exists: boolean; value: unknown };
    return got.exists ? (got.value as T) : null;
  };
  type Item = { key: string; etag: string; metadata: Record<string, unknown> };
  const items = (prefix: string) => {
    const out: Item[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = store.apply("list", { prefix, cursor, limit: 500 }) as { items: Item[]; next_cursor: string | null };
      out.push(...page.items);
      if (!page.next_cursor) return out;
      cursor = page.next_cursor;
    }
  };
  const keys = (prefix: string) => items(prefix).map((item) => item.key);
  const has = (key: string) => items(key).some((item) => item.key === key);
  // Whether a card is marked, by its etag: a card's root can weigh 250 Ko, and the storm asks often.
  const marked = new Map<string, boolean>();
  const cards = () => items("char/").filter((item) => {
    if (!marked.has(item.etag)) marked.set(item.etag, value(item.key)?.deleting === true);
    return !marked.get(item.etag);
  }).map((item) => item.key.slice(5));
  const alive = (id: unknown) => typeof id === "string" && cards().includes(id);
  return {
    value, items, keys, has, alive,
    /** The cards a window would list: there, and not marked. */
    cards,
    /** The conversations a window would list: their card there, and not marked. */
    conversations: () => {
      const live = new Set(cards());
      return items("c/").filter((item) => live.has(item.metadata.character_id as string)).map((item) => item.key.slice(2));
    },
    personas: () => keys("per/").map((key) => key.slice(4)),
    /** The ways a window would list: the four built in, then the person's own. */
    ways: () => [...BUILT_INS, ...stylesOf(value<{ values: Record<string, unknown> }>("set/app")?.values ?? {}).custom
      .map((way) => way.id).filter((id): id is string => typeof id === "string")],
  };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Keys sorted, so that two values compare whatever the order the storage gave their keys in. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (isObject(value)) return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  return value;
}
const print = (value: unknown) => JSON.stringify(canonical(value));

/** A card's fields, every one at its default but its name, its description and its greeting. */
function cardInput(name: string, greeting: string, description = ""): CharacterInput {
  return {
    kind: "character", name, tagline: "", description, personality: "", scenario: "", greeting,
    alternate_greetings: [], example_dialogues: "", system_prompt: "", post_history_instructions: "",
    creator_notes: "", tags: [], creator: "", character_version: "", nickname: "", character_note: "",
    character_note_depth: 4, character_note_role: "system", creator_notes_multilingual: {}, card_rules: 2,
  };
}

/** A lorebook's print: its entries, in order, by their keys and their words. */
const lorePrint = (entries: { keys: string[]; content: string }[]) =>
  JSON.stringify(entries.map((entry) => [entry.keys, entry.content]));

/** How the links are drawn: on odd seeds slow for some windows (`half`), or fast everywhere. */
export type Links = "half" | "fast";

export type Result = {
  seed: number;
  store: FakeStore;
  confirmed: Op[];
  unknown: Op[];
  /** Every operation, those that failed too: a card made by one whose portrait was then refused is
   *  there all the same. */
  ops: Op[];
  /** What went wrong while it played: a fault of the code, never one the storm asked for. */
  faults: string[];
  /** The cuts a pass of the memory landed inside, between their two writes, each checked as the
   *  story was written: the memory then reads past it, and the story owes it. */
  inside: number;
  /** The runs that say again the end of the reply they go on with, whose words another window was
   *  shown once they had said it whole: what T11 looks for was there to be seen. */
  echoesShown: number;
  watch: Watch;
  /** The windows still open when it ended. */
  windows: Win[];
  /** The writes of a clear or of a deletion that a full storage refused. */
  full: number;
  /** The conversations whose memory read past their story when the storm ended, which that story
   *  says the memory owes. */
  owed: number;
};

/** What `check` found besides the invariants. */
export type Checked = {
  /** The versions kept of a reply stopped for repeating itself, and of more of a reply that said it
   *  again first. */
  repeated: number;
  echoed: number;
  /** The versions kept of a reply whose model put a name at its head. */
  named: number;
  /** The versions kept of more of a reply that stopped inside an action, and goes on with it. */
  acted: number;
  /** The runs that said it again whole while another window was shown what they wrote. */
  echoesShown: number;
  /** The conversations whose memory reads past their story, and that story says what the memory
   *  owes it: a pass of the memory landed between the two writes of a cut. */
  owed: number;
  /** Replies refused for their price in the stream, before a word: never asked again. */
  dear: number;
  /** Replies of a model known to reason told that they only thought, and those told that no more room is to be had. */
  thought: number;
  noMore: number;
  /** Whole replies after which a pass would have left, had its memory not stopped. */
  stopped: number;
  /** Automatic passes lost with their page, and counted as failures by another. */
  lost: number;
  /** Replies judged by what they were said to take, and those of them that read again what their model had just read. */
  foreseen: number;
  reread: number;
  /** Calls asked of the model that stands in for ours, which the host's list no longer holds. */
  standIn: number;
  /** What the replies did: runs sent, turns taken over, passes of the memory paid. */
  runs: number;
  takeovers: number;
  passes: number;
  /** What the calls to a model left in Spending. */
  spending: Told;
};

/** `calls`: those made, and `lines`: those kept of them; `excused`: those with no line, or with one left running, by
 *  why; `doubles`: those ended twice at once; `clears`: those made, and `cleared`: the calls they took; `full`: the
 *  writes of a clear or a deletion a full storage refused; `condensed`: the condensations that reached a model. `held`:
 *  the totals of a conversation the windows held, those `withCalls`, those the window `added` a call to since it read
 *  them, one at an amount the host `reported`, and those off by what it never heard of, by what that was. `energy`:
 *  what it all came to. `said`: the turns at what the host says they took, `saidLate`: those of them the person
 *  stopped, and `unsaid`: those worked out, their page not having heard it. */
export type Told = {
  said: number; saidLate: number; unsaid: number;
  calls: number; lines: number; excused: Map<Lacks, number>; doubles: number; clears: number; cleared: number; full: number; condensed: number;
  held: number; withCalls: number; added: number; reported: number; unheard: Map<Unheard, number>; energy: number;
};

/** Plays `steps` operations on three windows of one FakeStore, in an order the seed decides. Gives
 *  back what was confirmed (settled without an error), what has an unknown outcome, and the server. */
export async function storm(
  seed: number, steps: number, options: { links?: Links; trace?: (line: string) => void } = {},
): Promise<Result> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: START });
  deadStill();
  steady(seed);
  const rng = prng(seed);
  const pick = <T>(list: T[]): T | undefined => (list.length ? list[Math.floor(rng() * list.length)] : undefined);
  const hex = (n: number) => Array.from({ length: n }, () => Math.floor(rng() * 16).toString(16)).join("");
  const text = (size: number) => (rng() < 0.15 ? "é".repeat(Math.floor(size / 2)) : "x".repeat(size));
  /** What a line of the story says: its length, then a few plain words, which a model asked for more of
   *  it may say again first. */
  const saying = (size: number) => `${text(size)} ${letters(rng, 60)}`;
  // Drawn apart, so that what they decide moves none of the draws of the rest.
  const asks = prng(seed ^ 0x2545f491);
  const store = new FakeStore();
  const books = booksOf(store);
  books.trace = options.trace;
  models(store, seed);
  // Three seeds in ten begin with a model known to reason: its turns are sent room for its thinking, all there is of it in
  // one seed of the three, whose model was seen to think for long.
  const knows = seed % 10 < 3;
  // One in ten, on a host whose list no longer holds our model: a page asks for it until it has read that list.
  if (seed % 10 === 9) store.model.setCatalog(withoutOurs((await new FakeHost(store).llm.catalog())));
  if (knows) await new FakeHost(store).storage.set({ key: `hm/${DEFAULT_MODEL}`, value: {
    reasons: 1, ...(seed % 10 === 2 ? { reply_tokens_avg: { thinking: { avg: 6_000, n: 5 } } } : {}),
  } });
  const raw = server(store);
  const ops: Op[] = [];
  const retries: Op[] = [];
  const faults: string[] = [];
  const watch: Watch = {
    seq: 0, roots: new Map(), replies: new Map(), sessions: new Map(), cancels: new Map(), held: new Set(),
    knows, thought: 0, noMore: 0, violations: [], dead: new Set(), takeovers: 0, heldAtStart: new Map(), leases: new Map(), leased: new Map(), memories: new Map(), misses: new Map(), paid: new Map(), lost: 0, comes: new Map(), taken: new Set(), told: new Map(), foreseen: 0, reread: 0, ops, stopped: 0, claimedAt: new Map(), belowRead: [], owners: new Map(), trace: options.trace,
  };
  /** Passes landed and operations settled, in the order they happened. */
  let events = 0;
  let started = 0;
  let running = 0;
  // Odd seeds play slow links, even ones fast links: each regime as it is, on half the seeds.
  const slow = options.links !== "fast" && seed % 2 === 1;
  const devices = new Map<string, Device>();
  const drawDevice = (): Device => {
    const x = rng();
    const skew = x < 0.6 ? 0 : x < 0.8 ? (rng() < 0.5 ? -2 : 2) * HOUR : Math.floor((rng() - 0.5) * 180 * SECOND);
    if (!slow) return { skew, link: null, leafMs: 0 };
    const y = rng();
    return y < 0.4 ? { skew, link: null, leafMs: 0 }
      : y < 0.7 ? { skew, link: { rate: 10_000, base: 300 }, leafMs: 1000 }
      : y < 0.9 ? { skew, link: { rate: 2_000, base: 1000 }, leafMs: 3000 }
      : { skew, link: { rate: 1_000, base: 31 * SECOND }, leafMs: 4 * MINUTE };
  };
  let born = 0;
  const byHost = new Map<FakeHost, Win>();
  /** A window: a new device, or another page of the window `id` (a reload, or a second tab). */
  const newWindow = async (id?: string) => {
    // Named by the storm, not drawn at random: the host keeps the windows it saw closed, and the
    // same seed must leave the same store.
    const name = `w${++born}`;
    const device = id ?? `win_${name}`;
    if (!devices.has(device)) devices.set(device, drawDevice());
    const w = await windowOn(store, name, devices.get(device)!, { id: device, watch });
    byHost.set(w.host, w);
    return w;
  };

  // The storage opened once, before the storm: two windows opening an empty storage at once is a
  // case this edition does not guard against. A card and two conversations of fourteen messages
  // the memory has not read come with it: the first whole reply of each is due a pass. On two seeds in three
  // the second was read, in three passes, the first of which left facts enough to condense. Made from a window
  // of its own, on time and on a fast link: a link that slow cannot create a key at all. One seed in five, the
  // memory of the first comes with as many passes failed in a row as may be: played one after the other, three
  // failures would take more replies than a storm writes.
  const first = await windowOn(store, "w0", { skew: 0, link: null, leafMs: 0 }, { id: "win_w0", watch });
  await drive(first.data.settings.get());
  const read = asks() < 2 / 3;
  // Half of those are asked for a condensation early on, before a cut or an edit takes these facts back.
  const condenses = read && asks() < 0.5 ? Math.floor(asks() * 10) : -1;
  {
    const made = await drive(first.data.characters.create({ ...cardInput("Warm", "Hello."), lore_entries: [] }));
    for (let c = 0; c < 2; c++) {
      const conv = await drive(first.data.conversations.create({ character_id: made.id, persona_id: null, model_id: null, client_id: hex(16) }));
      for (let k = 1; k <= 14; k++) {
        const id = hex(32);
        await drive(first.story.append(conv.id, {
          id, role: k % 2 ? "user" : "assistant", variants: [`[w${c}x${k}.0] ` + saying(600)], active_index: 0,
          meta: {}, created_at: new Date().toISOString().slice(0, 19) + "+00:00",
        }, id));
      }
      if (read && c === 1) await drive(first.memories.changeMemory(conv.id, async (now) => {
        // As three passes leave it: a fact of each line, a summary of the lines up to each.
        const marks = Array.from({ length: 14 }, (_, n) => `[w1x${n + 1}.0]`);
        let memory = { ...now, facts: marks.map((mark, n) => first.memories.newFact(`F:${mark}`, n + 1)) };
        const texts: [number, string | { text: string; own: string }][] = [];
        for (const top of READ_AT) {
          const line = first.memories.remembered(memory, top, `S ${marks.slice(0, top).join(" ")}`);
          memory = line.memory;
          texts.push(...line.texts);
        }
        return { memory, texts: new Map(texts) };
      }));
      if (seed % 5 === 4 && c === 0) {
        const failed = { pass: { error: "Stopped.", kind: "memory_paused", operation: "pass" as const }, last: "pass" as const };
        await drive(first.memories.changeMemory(conv.id, async (now) => ({ memory: { ...now, failed, left: 1, misses: MISSES_MOST } })));
        watch.misses.set(`f/${conv.id}`, MISSES_MOST);
      }
      // One seed in five more, with one fewer, and one that its page left at its model a while ago: counted, it is the last.
      if (seed % 5 === 3 && c === 0) {
        const since = first.clock.serverStamp(await drive(first.clock.serverTime()) - 2 * LEASE_MS);
        const running = { since, op: "pass" as const, page: "gone", ms: LEASE_MS, asked: true as const };
        await drive(first.memories.changeMemory(conv.id, async (now) => ({ memory: { ...now, running, misses: MISSES_MOST - 1 } })));
        watch.misses.set(`f/${conv.id}`, MISSES_MOST - 1);
        watch.paid.set(`f/${conv.id}`, MISSES_MOST);
      }
    }
    await rest();
  }
  store.hold = true;

  /** `last`: the window that did its last operation there. */
  type Slot = { w: Win; op: Op | null; haltNow: boolean; last?: Win };
  const slots: Slot[] = [];
  while (slots.length < 3) slots.push({ w: await newWindow(), op: null, haltNow: false });
  // Two tabs of one window: the third page shares the window of the first.
  if (rng() < TWO_TABS) slots[2].w = await newWindow(slots[0].w.device);

  const drawKind = (): Kind => {
    let x = rng() * TABLE.reduce((sum, [, weight]) => sum + weight, 0);
    for (const [kind, weight] of TABLE) if ((x -= weight) < 0) return kind;
    return TABLE[0][0];
  };
  const loreOf = (id: number): LoreEntryInput[] =>
    Array.from({ length: Math.floor(rng() * 6) }, (_, i) => ({
      keys: [`k${i}`], content: `L${id}.${i} ` + text(rng() < 0.25 ? 30_000 + Math.floor(rng() * 120_000) : 500),
      enabled: true, origin: null, comment: "", constant: false, selective: false, secondary_keys: [], selective_logic: 0,
      insertion_order: 100, position: 1, depth: 4, role: "system", whole_words: true, exclude_recursion: false,
      prevent_recursion: false,
    }));
  // A kept card of two slices (its text and what was read) or of three (a text past one value).
  const keptCard = (id: number): OriginalCard => ({
    text: `card ${id} ` + "c".repeat(rng() < 2 / 3 ? 1_000 : 300_000),
    format: "json",
    other_text: null,
    read: { ...cardInput("Read", ""), lore_entries: [] },
  });
  /** The last card each card was given by the storm, to give it the same one again. */
  const cardsGiven = new Map<string, OriginalCard>();
  const sizeDraw = () => (rng() < 0.9 ? 1_000 + Math.floor(rng() * 7_000) : 20_000 + Math.floor(rng() * 130_000));
  const charOfConv = (conv: string) => raw.value<{ character_id: string }>(`c/${conv}`)?.character_id;
  /** The messages sent in each conversation, to send one again under its id now and then. */
  const sent = new Map<string, { client_id: string; content: string }[]>();

  /** A pass of the memory, as a page's would leave it: the memory reads to the newest message, with
   *  one line and its text, written straight into the server. Whether it landed. */
  const passOn = (id: string): boolean => {
    const story = raw.value<{ last_position: number; edit_n?: number }>(`c/${id}`);
    const memory = raw.value<{ position: number; rows: { p: number; t: number; k: string }[] }>(`f/${id}`);
    if (!story || !memory || story.last_position < 1 || memory.position >= story.last_position) return false;
    const at = story.last_position;
    const k = hex(12);
    store.apply("set", { key: `fs/${id}/${String(at).padStart(8, "0")}-${k}`, value: { text: `P${k}` } });
    // As the pass will: a person's summary at 0 that it reads past tells turns past its line too.
    const rows = memory.rows.filter((row) => row.p < at).map((row) => (row.p === 0 && row.t === 1 ? { ...row, t: 2 } : row));
    // What the story owes the memory stays owed: it keeps facts of words a change since may have
    // rewritten, which only the memory taken back drops. The next reader takes it back. It found no
    // fact: its line says as many as before.
    store.apply("set", {
      key: `f/${id}`, value: { ...memory, summary: `P${k}`, position: at, rows: [...rows, { p: at, t: 0, k }] },
      metadata: raw.items(`f/${id}`)[0].metadata,
    });
    return true;
  };
  /** Spending as a window reads it, at any moment: nothing refuses it but a failure of the storage the storm made,
   *  and it shows no amount below nothing. `gone`: whether what it opens is there no more. */
  async function reading<T>(w: Win, what: string, read: () => Promise<T>, gone = () => false): Promise<T> {
    const { troubles } = w;
    try {
      const got = await read();
      books.shows(w.writer, what, got);
      return got;
    } catch (error) {
      const kind = kindOf(error);
      if (!(kind === "network" && w.troubles > troubles) && !(kind === "not_found" && gone())) books.wrong(`${w.name} is refused ${what}: ${kind}`);
      throw error;
    }
  }
  /** The days of one of the five periods the page offers, as it asks for them. */
  function daysOf(period: "7" | "30" | "month" | "last" | "all", today: string): { from?: string; to?: string } {
    const month = `${today.slice(0, 7)}-01`;
    if (period === "all") return {};
    if (period === "last") return { from: `${daysAfter(month, -1).slice(0, 7)}-01`, to: daysAfter(month, -1) };
    return { from: period === "month" ? month : daysAfter(today, period === "7" ? -6 : -29), to: today };
  }

  /** What a conversation has cost, as its panel reads it. */
  async function total(w: Win, id: string): Promise<void> {
    const its = books.reading(w.writer, id);
    const asks = () => w.data.spending!.total({ conversation: id, days: "all" });
    await reading(w, "a conversation's total", () => atWork.run({ writer: w.writer, work: its.work }, asks));
    its.read();
  }

  const pass = (rec: Op) => {
    const id = pick(raw.conversations());
    if (!id) return;
    rec.conv = id;
    if (passOn(id)) rec.landed = ++events;
  };
  let inside = 0;
  const echoesShown = new Set<string>();

  /** T11, in what a window is shown of a reply while it comes: it never goes back, but from a loop to
   *  what is kept of it, and more of a reply never says that reply's end twice. And T12: nor is it ever
   *  the name of whom the model speaks for with its colon, which the end of the reply takes away. And
   *  T13: each action it is shown is in one piece. */
  function shows(w: Win, conv: string, before: string | null, text: string): string {
    if (before !== null && !text.startsWith(before) && !loops(before)) {
      watch.violations.push(`T11 ${w.name} is shown ${JSON.stringify(text.slice(-60))} of ${conv.slice(0, 6)} after ${JSON.stringify(before.slice(-60))}`);
    }
    const rewritten = store.model.runs.some((run) => run.conv === conv && wasRewritten(run, ops, watch));
    if (!inOnePiece(text, rewritten)) watch.violations.push(`T13 ${w.name} is shown an action in pieces, ${JSON.stringify(text.replace(ONE_ACTION, "").slice(-60))} in ${conv.slice(0, 6)}`);
    const turn = watch.roots.get(`t/${conv}`)?.turn;
    for (const run of store.model.runs) {
      const head = run.conv === conv ? headOf(run) : null;
      if (head && text.includes(head)) watch.violations.push(`T12 ${w.name} is shown ${JSON.stringify(head)} in ${conv.slice(0, 6)}`);
      const echo = run.conv === conv ? echoOf(run) : null;
      if (!echo) continue;
      if (saysTwice(text, echo)) watch.violations.push(`T11 ${w.name} is shown twice ${JSON.stringify(echo)} in ${conv.slice(0, 6)}`);
      if (turn?.run_id === run.run_id && turn.page !== w.page && turn.partial.includes(echo)) echoesShown.add(run.run_id);
    }
    return text;
  }
  /** Follows the reply of `conv` from window `w`, and looks at each text it is shown. */
  async function following(w: Win, conv: string): Promise<void> {
    let text: string | null = null;
    await w.data.turns.follow(conv, (e: TurnEvent) => {
      if ("text" in e) text = shows(w, conv, text, e.text);
      else if ("delta" in e) text = shows(w, conv, text, (text ?? "") + e.delta);
    });
  }

  /** A card as it was kept before excerpts were: written straight into the server without one, for
   *  the next home page to work it out. */
  const oldCard = (rec: Op) => {
    const id = pick(raw.cards());
    if (!id) return;
    rec.char = id;
    const root = raw.value(`char/${id}`);
    if (!root || !("excerpt_rule" in root)) return;
    const { excerpt, excerpt_rule, ...before } = root;
    void excerpt;
    void excerpt_rule;
    store.apply("set", { key: `char/${id}`, value: before });
  };

  /** A card asked of the assistant and followed to its end, or stopped after `stopAt` looks. Its job. */
  async function written({ data }: Win, prompt: string, client_id: string, stopAt = -1): Promise<string> {
    const { id } = await data.characters.assist.start({ prompt, kind: "character", existing: {}, model_id: null, client_id });
    for (let i = 0; i < 600; i++) {
      if (i === stopAt) {
        await data.characters.assist.stop(id);
        break;
      }
      if (!(await data.characters.assist.state(id)).running) break;
      await pause(SECOND);
    }
    return id;
  }

  async function runOp(slot: Slot, rec: Op): Promise<void> {
    const w = slot.w;
    const { data } = w;
    const a = rec.args;
    switch (rec.kind) {
      case "createChar": {
        const name = `C${rec.id}`;
        rec.name = name;
        const entries = loreOf(rec.id);
        rec.lore = lorePrint(entries);
        const card = rng() < 0.5 ? keptCard(rec.id) : null;
        if (card) rec.card = card.text;
        const greeting = rng() < 0.3 ? "" : text(rng() < 0.2 ? 100_000 : 300);
        // A description with a sentence long enough to make an excerpt, as each save below gives one.
        const description = `The card ${name} keeps its own story, told plainly.`;
        const made = await data.characters.create({ ...cardInput(name, greeting, description), lore_entries: entries, ...(card ? { card } : {}) });
        rec.char = made.id;
        if (card) cardsGiven.set(made.id, card);
        await data.characters.uploadAvatar(made.id, new File(["png"], "a.png", { type: "image/png" }));
        return;
      }
      case "charField": {
        // Most of the time a card kept without an excerpt, which the home page of another window
        // may be working out from the description this changes.
        const id = (rng() < 0.7 ? pick(raw.cards().filter((card) => raw.value(`char/${card}`)?.excerpt_rule === undefined)) : undefined)
          ?? pick(raw.cards());
        if (!id) return;
        rec.char = id;
        await data.characters.update(id, rng() < 0.25 ? { tagline: `v${rec.id}` }
          : { description: `This description was written by operation ${rec.id}, in plain words.` });
        return;
      }
      case "saveLore": {
        const id = pick(raw.cards());
        if (!id) return;
        rec.char = id;
        const entries = loreOf(rec.id);
        rec.lore = lorePrint(entries);
        await data.characters.update(id, { lore_entries: entries });
        return;
      }
      case "reread": {
        const id = pick(raw.cards());
        if (!id) return;
        rec.char = id;
        const same = rng() < 1 / 3 ? cardsGiven.get(id) : undefined;
        const card = same ?? keptCard(rec.id);
        cardsGiven.set(id, card);
        rec.card = card.text;
        await data.characters.update(id, { card });
        return;
      }
      case "notes": {
        const id = pick(raw.cards());
        if (!id) return;
        rec.char = id;
        const x = rng();
        // A quarter emptied, which brings back into the root any that had left it; half large
        // enough to go to slices.
        const notes: Record<string, string> = x < 0.25 ? {} : x < 0.75 ? { en: `N${rec.id} ` + "n".repeat(260_000) } : { en: `N${rec.id}`, fr: `n${rec.id}` };
        rec.notes = print(notes);
        await data.characters.update(id, { creator_notes_multilingual: notes });
        return;
      }
      case "deleteChar": {
        a.id ??= pick(raw.cards());
        if (typeof a.id !== "string") return;
        rec.char = a.id;
        a.forgetName ??= asks() < 0.5;
        await data.characters.remove(a.id, { forgetName: a.forgetName === true });
        // Half the time, the window dies right after the mark: what goes with the card is left to
        // whoever finishes.
        if (rng() < 0.5) slot.haltNow = true;
        return;
      }
      case "createConv": {
        a.char ??= pick(raw.cards());
        if (typeof a.char !== "string") return;
        rec.char = a.char;
        a.clientId ??= hex(16);
        // A third of them asks for a way, which another window may be removing.
        if (a.way === undefined) a.way = rng() < 1 / 3 ? pick(raw.ways()) ?? null : null;
        const made = await data.conversations.create({
          character_id: a.char, persona_id: null, model_id: null, client_id: a.clientId as string,
          ...(typeof a.way === "string" ? { play_style: a.way } : {}),
        });
        rec.conv = made.id;
        rec.msgs = (made.messages ?? []).map((m) => m.id);
        return;
      }
      case "append": {
        a.conv ??= pick(raw.conversations());
        if (typeof a.conv !== "string") return;
        rec.conv = a.conv;
        a.char ??= charOfConv(a.conv);
        rec.char = a.char as string | undefined;
        a.message ??= {
          id: hex(32), role: rng() < 0.5 ? "user" : "assistant", variants: [`[a${rec.id}.0] ` + saying(sizeDraw())], active_index: 0,
          meta: {}, created_at: new Date().toISOString().slice(0, 19) + "+00:00",
        };
        const message = a.message as { id: string } & Parameters<Modules["story"]["append"]>[1];
        rec.msgs = [message.id];
        await w.story.append(a.conv, message, message.id);
        return;
      }
      case "edit": {
        const id = pick(raw.conversations());
        if (!id) return;
        rec.conv = id;
        const size = sizeDraw();
        const got = await data.conversations.get(id);
        const message = pick(got.messages ?? []);
        if (!message) return;
        // The words change whole, the line keeping its mark under a new one for its words: a memory
        // of the words before is then told from a memory of the line as it is.
        // A reply's mark is never written again: the words go into the version shown when the
        // edit lands, which may be another than the one read.
        const kept = LEADING_MARK.exec(message.content)?.[1];
        const line = kept && !kept.startsWith("r") ? kept : `e${rec.id}`;
        rec.edited = message.id;
        await data.messages.update(message.id, { content: `[${line}.e${rec.id}] ` + saying(size) });
        return;
      }
      case "cut": {
        // Given a conversation by a send it lands inside: its last line, and a stop that never
        // lands, as a stop whose every write was lost, after which the cut goes on all the same.
        const crossing = typeof a.conv === "string";
        const id = crossing ? a.conv as string : pick(raw.conversations());
        if (!id) return;
        rec.conv = id;
        const got = await data.conversations.get(id);
        const messages = got.messages ?? [];
        if (messages.length < 2) return;
        const from = crossing ? messages.length - 1 : 1 + Math.floor(rng() * (messages.length - 1));
        rec.from = messages[from].position;
        // Half the time, a pass of another page lands between the cut's two steps: once the memory
        // is taken back, as the story's write leaves, before it lands. The story written then must
        // say what the memory owes it, which reads past it.
        let landed = false;
        if (crossing) {
          w.before = (call, key) => {
            if (call === "set" && key === `t/${id}/stop`) w.host.failNext("set", "transport");
          };
        } else if (rng() < 0.5) {
          w.before = (call, key) => {
            if (!landed && call === "set" && key === `c/${id}`) landed = passOn(id);
          };
          w.after = (call, key) => {
            if (!landed || call !== "set" || key !== `c/${id}`) return;
            w.after = null;
            const c = raw.value<Parameters<Modules["memories"]["memoryDue"]>[0] & { last_position: number }>(`c/${id}`);
            const f = raw.value(`f/${id}`) as Parameters<Modules["memories"]["memoryRoot"]>[0] | null;
            if (!c || !f || f.position <= Math.max(c.last_position, 0)) return;
            inside++;
            if (!w.memories.memoryDue(c, w.memories.memoryRoot(f))) {
              faults.push(`op${rec.id} cut: a pass landed inside it, and the story it wrote owes the memory nothing`);
            }
          };
        }
        try {
          await data.messages.removeFrom(messages[from].id);
        } finally {
          w.before = null;
          w.after = null;
        }
        return;
      }
      case "branch": {
        a.src ??= pick(raw.conversations());
        if (typeof a.src !== "string") return;
        rec.char = charOfConv(a.src);
        // Asked again, the window reads the story first, as a person would before branching it.
        const got = await data.conversations.get(a.src);
        a.message ??= pick(got.messages ?? [])?.id;
        if (typeof a.message !== "string") return;
        a.clientId ??= hex(16);
        const made = await data.messages.branch(a.message, a.clientId as string);
        rec.conv = made.id;
        rec.char = made.character_id;
        rec.msgs = (made.messages ?? []).map((m) => m.id);
        return;
      }
      case "deleteConv": {
        a.conv ??= pick(raw.conversations());
        if (typeof a.conv !== "string") return;
        rec.conv = a.conv;
        a.forgetName ??= asks() < 0.5;
        await data.conversations.remove(a.conv, { forgetName: a.forgetName === true });
        return;
      }
      case "title": {
        const id = pick(raw.conversations());
        if (!id) return;
        rec.conv = id;
        await data.conversations.update(id, { title: `T${rec.id}` });
        return;
      }
      case "createPersona":
        await data.personas.create({ name: `P${rec.id}`, description: "", is_default: rng() < 0.3 });
        return;
      case "markPersona": {
        const id = pick(raw.personas());
        if (id) await data.personas.update(id, { is_default: true });
        return;
      }
      case "deletePersona": {
        const id = pick(raw.personas());
        if (id) await data.personas.remove(id);
        return;
      }
      case "fact": {
        a.conv ??= pick(raw.conversations());
        if (typeof a.conv !== "string") return;
        rec.conv = a.conv;
        a.content ??= `fact ${rec.id}`;
        rec.fact = a.content as string;
        await data.memories.create(a.conv, { content: a.content as string, is_pinned: true });
        return;
      }
      case "summary": {
        const id = pick(raw.conversations());
        if (!id) return;
        rec.conv = id;
        const got = await data.conversations.withoutMessages(id);
        await data.conversations.update(id, { summary: `S${rec.id}`, summary_was: got.summary });
        return;
      }
      case "setting":
        await data.settings.update({ global_instructions: `G${rec.id % 190}` });
        return;
      case "pass":
        pass(rec);
        return;
      case "sweep":
        await w.sweep.sweep(await w.sweep.serverNow());
        return;
      case "tiles":
        // The home page: an excerpt a card has none of is worked out, and kept later, while another
        // window may be changing the description it was made from.
        await data.characters.tiles();
        return;
      case "oldCard":
        oldCard(rec);
        return;
      case "way": {
        const x = rng();
        if (x < 0.35) {
          rec.wayAct = "copy";
          const made = await data.ways.copy(pick(raw.ways())!, `W${rec.id}`);
          rec.way = made.id;
        } else if (x < 0.6) {
          rec.wayAct = "update";
          rec.way = pick(BUILT_INS)!;
          rec.history = 1000 + rec.id;
          await data.ways.update(rec.way, { history_limit: rec.history });
        } else if (x < 0.8) {
          const id = pick(raw.ways().filter((way) => !BUILT_INS.includes(way)));
          if (!id) return;
          rec.wayAct = "remove";
          rec.way = id;
          await data.ways.remove(id);
        } else {
          rec.wayAct = "default";
          rec.way = pick(raw.ways())!;
          await data.ways.setDefault(rec.way);
        }
        return;
      }
      case "backdrop": {
        // Most of the time the one another window is changing, and the other half of a pair that
        // can cross: its picture asked for while another window takes it away, or the other way.
        const other = pick(slots.filter((s) => s !== slot && s.op?.kind === "backdrop" && s.op.conv).map((s) => s.op!));
        const crossing = other && rng() < 0.7 ? other : undefined;
        const pictured = raw.conversations().filter((conv) => raw.value<{ wallpaper?: unknown }>(`c/${conv}`)?.wallpaper);
        const id = crossing?.conv ?? (rng() < 0.5 ? pick(pictured) : undefined) ?? pick(raw.conversations());
        if (!id) return;
        rec.conv = id;
        const x = rng();
        const act = crossing ? (crossing.args.act === "image" ? "clear" : "image")
          : x < 0.3 ? "set" : x < 0.5 ? "clear" : x < 0.9 ? "image" : "opacity";
        a.act = act;
        if (act === "set") await data.conversations.setWallpaper(id, new File(["png"], "b.png", { type: "image/png" }));
        else if (act === "clear") await data.conversations.clearWallpaper(id);
        else if (act === "image") await data.conversations.update(id, { backdrop: crossing || rng() < 0.75 ? "image" : pick(["auto", "none"] as const) });
        else await data.conversations.update(id, { wallpaper_opacity: Math.floor(rng() * 101) / 100 });
        return;
      }
      case "send": case "regenerate": case "continue": {
        // More is asked most of the time of a reply a model wrote, whose end it may say again, and half of
        // the time of one that stopped inside an action: drawn from them all, few would be.
        if (rec.kind === "continue" && rng() < 0.8) {
          const whose = (its: (v: string) => boolean) => pick(raw.conversations().filter((conv) =>
            raw.value<{ tail: StoredMessage[] }>(`c/${conv}`)?.tail.at(-1)?.variants.some(its)));
          const stopped = rng() < 0.5 ? whose((v) => STOPS_ACTING.test(v)) : undefined;
          a.conv ??= stopped ?? whose((v) => v.includes("[r"));
        }
        a.conv ??= pick(raw.conversations());
        if (typeof a.conv !== "string") return;
        rec.conv = a.conv;
        rec.char = charOfConv(a.conv);
        if (rec.kind === "send" && a.request === undefined) {
          // Three times in ten, a message sent before is sent again under its id, as a page does
          // that got no answer.
          const before = sent.get(a.conv) ?? [];
          const again = before.length && rng() < 0.3 ? pick(before) : undefined;
          a.request = again ?? { client_id: hex(16), content: `[u${rec.id}.0] ` + letters(rng, Math.floor(sizeDraw() / 20)) };
          if (!again) sent.set(a.conv, [...before, a.request as { client_id: string; content: string }]);
        }
        const request = a.request as { client_id: string; content: string } | undefined;
        rec.clientId = request?.client_id;
        // One send in five has another window cut the last line of its story between the page's
        // read and its add: the cut is drawn as the add leaves, and lands before it. Drawn from the
        // table alone, the two would rarely meet there.
        const conv = a.conv;
        if (rec.kind === "send" && rng() < 0.2) {
          let crossed = false;
          w.before = async (call, key) => {
            if (crossed || call !== "set" || key !== `c/${conv}`) return;
            crossed = true;
            const other = pick(slots.filter((s) => s.op === null && s.w !== w && !s.w.sleeping && !s.w.halted));
            if (other) await Promise.race([startOp(other, { kind: "cut", args: { conv } }), pause(2 * MINUTE)]);
          };
        }
        // The page had read what the reply would take, but one time in ten, when that read failed.
        if (asks() < 0.9) {
          const before = { at: store.now(), seq: watch.seq, op: rec, roots: rootsOf(store, a.conv) };
          // Said while a reply is being written, it is of the story without that reply: its end says another to its page,
          // which asks for nothing until then.
          const writing = (store.peek(`t/${a.conv}`) as { turn?: unknown } | undefined)?.turn != null;
          const { energy } = (await data.conversations.outlook(a.conv, { only: "current" }).catch(() => null))?.current ?? {};
          const its = energy && (rec.kind === "regenerate" ? energy.redo ?? energy.reply : rec.kind === "send" ? replyWith(energy, request!.content) : energy.reply);
          if (its && !writing) w.told.set(a.conv, { ...before, energy: its, holds: energy!.holds ?? Infinity, price: energy!.typing.price * 1e6 });
          else w.told.delete(a.conv);
        } else w.told.delete(a.conv);
        try {
          const out = await data.turns.start({ conversation_id: a.conv, mode: rec.kind, ...(request ?? {}) });
          if (out.user_message) rec.msgs = [out.user_message.id];
        } finally {
          w.before = null;
        }
        return;
      }
      case "stop": {
        const id = pick(raw.conversations().filter((conv) => raw.value<{ turn: unknown }>(`t/${conv}`)?.turn));
        if (!id) return;
        rec.conv = id;
        // A third of the time, whoever asks waits ten seconds at most, as the page does.
        await data.turns.stop(id, rng() < 1 / 3 ? { within: 10 * SECOND } : undefined);
        return;
      }
      case "open": {
        // A conversation opened: how its reply stands, then the reply followed while it comes. Half
        // the time one whose reply is being written: drawn from them all, few would be.
        const written = raw.conversations().filter((conv) => raw.value<{ turn: unknown }>(`t/${conv}`)?.turn);
        const id = typeof a.conv === "string" ? a.conv : (rng() < 0.5 ? pick(written) : undefined) ?? pick(raw.conversations());
        if (!id) return;
        rec.conv = id;
        for (let i = 0; i < 3; i++) {
          const now = await data.turns.state(id);
          if (!now.running) return;
          shows(w, id, null, now.text);
          await following(w, id);
        }
        return;
      }
      case "choose": {
        const id = pick(raw.conversations());
        if (!id) return;
        rec.conv = id;
        const got = await data.conversations.get(id);
        const message = pick((got.messages ?? []).filter((m) => m.variants.length > 1));
        if (!message) return;
        await data.messages.update(message.id, { active_index: (message.active_index + 1) % message.variants.length });
        return;
      }
      case "remember": {
        const id = pick(raw.conversations());
        if (!id) return;
        rec.conv = id;
        await data.memories.extract(id);
        return;
      }
      case "condense": {
        // Most of the time one whose memory has facts enough: drawn from them all, none would reach the model.
        const enough = raw.conversations().filter((conv) => {
          const { facts = [], rows = [] } = raw.value<{ facts: StoredFact[]; rows: { p: number }[] }>(`f/${conv}`) ?? {};
          return consolidationGroups(facts.filter(inForce), rows.map(({ p }) => p)).flatMap((group) => group.facts).length >= MIN_FACTS_TO_CONSOLIDATE;
        });
        const id = (rng() < 0.9 ? pick(enough) : undefined) ?? pick(raw.conversations());
        if (!id) return;
        rec.conv = id;
        await data.memories.consolidate(id);
        return;
      }
      case "card": {
        // A card written in sight: its state asked every second until it ends, or stopped.
        a.clientId ??= hex(16);
        await written(w, `card ${rec.id}`, a.clientId as string, rng() < 0.25 ? Math.floor(rng() * 6) : -1);
        return;
      }
      case "spending": {
        const q = daysOf(pick(["7", "30", "month", "last", "all"] as const)!, w.spendStore.nowHere().day);
        const got = await reading(w, "a period", () => data.spending!.summary(q));
        if (rng() < 0.4) return;
        const cut: Cut = pick(["model", "card", "conversation", "use"] as const)!;
        const key = pick(cut === "use" ? got.uses.map(([use]) => use as string) : cut === "conversation" ? got.conversations.map(([id]) => id)
          : cut === "card" ? got.cards.map(([id]) => id ?? "") : [...got.models, ...got.free].map(([id]) => id!));
        if (key === undefined) return;
        const { work, holdsNone } = books.opening(cut, key, q);
        await reading(w, `a ${cut}`, () => atWork.run({ writer: w.writer, work }, () => data.spending!.detail({ ...q, cut, key })), holdsNone);
        return;
      }
      case "total": {
        // Four times in ten of a conversation this window was told of before.
        const known = raw.conversations().filter((conv) => w.writer.reads.has(conv));
        const id = (rng() < 0.4 ? pick(known) : undefined) ?? pick(raw.conversations());
        if (!id) return;
        rec.conv = id;
        await total(w, id);
        return;
      }
      case "panel": {
        // The last thing a window does: it opens a conversation with its panel, most often one that has cost
        // something, half the time the one another window has open, and calls a model there.
        const open = slots.flatMap((s) => (s !== slot && s.op?.kind === "panel" && s.op.conv ? [s.op.conv] : []));
        const id = (rng() < 0.5 ? pick(open) : undefined) ?? pick(raw.conversations().filter((conv) => books.hasLines(conv))) ?? pick(raw.conversations());
        if (!id) return;
        rec.conv = id;
        await total(w, id);
        const x = rng();
        if (x < 0.6) {
          w.writer.pens++;
          await data.turns.impersonate(id);
        } else if (x < 0.85) await data.memories.extract(id);
        else await data.turns.start({ conversation_id: id, mode: "send", client_id: hex(16), content: `[u${rec.id}.0] ${letters(rng, 40)}` });
        return;
      }
      case "clear": {
        // The days before one around today, or everything; what it would take told first, as its page does.
        const { day } = w.spendStore.nowHere();
        const before = rng() < 0.4 ? {} : { before: daysAfter(day, pick([-1, 0, 0, 1])!) };
        await reading(w, "what a clear would take", () => data.spending!.clear({ ...before, dryRun: true }));
        books.shows(w.writer, "what a clear took", await data.spending!.clear({ ...before, dryRun: false }));
        return;
      }
      case "draft": {
        // A card written by the assistant, twice half the time, then saved.
        const jobs = [await written(w, `draft ${rec.id}`, hex(16))];
        if (rng() < 0.5) jobs.push(await written(w, `draft ${rec.id} again`, hex(16)));
        const made = await data.characters.create({ ...cardInput(`D${rec.id}`, "Hello."), lore_entries: [], assist_jobs: jobs });
        rec.char = made.id;
        return;
      }
      case "pen": {
        const id = pick(raw.conversations());
        if (!id) return;
        rec.conv = id;
        w.writer.pens++;
        await data.turns.impersonate(id, rng() < 0.3 ? letters(rng, 30) : "");
        return;
      }
    }
  }

  /** Starts an operation on `slot`: drawn, or the one given (one that another operation draws to
   *  land at a moment of its own). Settles once the operation is over. */
  function startOp(slot: Slot, given?: { kind: Kind; args: Record<string, unknown> }): Promise<void> {
    let rec: Op;
    const base = { window: slot.w.name, start: watch.seq, end: null, status: "running" as const };
    if (given) {
      rec = { ...base, id: ops.length, kind: given.kind, args: given.args, retryOf: null };
    } else if (retries.length && (started >= steps || rng() < 0.5)) {
      const again = retries.shift()!;
      rec = { ...base, id: ops.length, kind: again.kind, args: again.args, retryOf: again.id };
    } else {
      const partner = pick(slots.flatMap((s) => (s.op && PARTNER[s.op.kind] ? [PARTNER[s.op.kind]!] : [])));
      rec = { ...base, id: ops.length, kind: started === condenses ? "condense" : partner && rng() < 0.3 ? partner : drawKind(), args: {}, retryOf: null };
      started++;
    }
    ops.push(rec);
    running++;
    slot.op = rec;
    slot.w.haltAt = rng() < HALT ? slot.w.calls + 1 + Math.floor(rng() * 10) : 0;
    // A day goes by before a sweep, now and then: what was left behind is old enough to go. Never
    // while a reply is written, a call waits to be let through, a link still carries one to a
    // model or a page has yet to write the end of one: a day would pass inside them.
    if (rec.kind === "sweep" && rng() < 1 / 3 && store.waiting.length === 0 && !writing() && !asking() && !books.writingEnds()) vi.setSystemTime(Date.now() + 25 * HOUR);
    const { w } = slot;
    if (CLEARS.has(rec.kind) && asks() < FULL) w.full = { room: 0 };
    return atWork.run({ writer: w.writer, work: null }, () => runOp(slot, rec)).then(
      () => {
        if (!rec.halted) rec.status = "confirmed";
      },
      (error: unknown) => {
        if (rec.halted) return;
        const kind = (error as { kind?: unknown } | null)?.kind;
        const isData = (error as { name?: unknown } | null)?.name === "DataError";
        rec.status = isData && kind === "network" ? "unknown" : "failed";
        rec.error = isData ? String(kind) : String(error);
        // A refusal is an outcome; a fault of the code, or a root it cannot read, is not.
        if (!isData || kind === "schema") faults.push(`op${rec.id} ${rec.kind}: ${(error as Error)?.stack ?? error}`);
        if (rec.status === "unknown" && RETRYABLE.has(rec.kind) && rng() < 0.5) retries.push(rec);
      },
    ).finally(() => {
      w.full = null;
      if (slot.op === rec) {
        rec.settled = ++events;
        rec.end = watch.seq;
        slot.op = null;
        running--;
      }
    });
  }

  /** Whether a reply is being written by a live window, or a model call runs. */
  const writing = () => store.model.runs.some((run) => store.now() < run.until)
    || [...watch.roots.values()].some((r) => r.turn !== null);

  /** Whether a live window has a call on its way to a model: the lease it left under, which its page
   *  read as fresh, would be a day old once it got there. */
  const asking = () => slots.some((slot) => [...slot.w.left.values()].some((calls) => calls.length > 0));

  /** The window dies: nothing it sent is answered any more, and a new page takes its place, in the
   *  same window when it was reloaded, else in a new one. */
  async function halt(slot: Slot, how: "reload" | "close" = rng() < 0.5 ? "reload" : "close"): Promise<void> {
    const dead = slot.w;
    dead.host.halt();
    dead.halted = true;
    books.closes(dead.writer);
    watch.dead.add(dead.page);
    slot.haltNow = false;
    const rec = slot.op;
    if (rec) {
      rec.status = "unknown";
      rec.halted = true;
      rec.settled = ++events;
      rec.end = watch.seq;
      running--;
      slot.op = null;
    }
    // A tab closed while another tab of its window lives: the window is not closed.
    if (how === "close" && slots.some((s) => s !== slot && s.w.device === dead.device && !s.w.halted)) store.model.reopened(dead.device);
    slot.w = await newWindow(how === "reload" ? dead.device : undefined);
  }

  /** A device's clock set again, by `ms`, for every page of it. */
  function setClock(device: string, ms: number): void {
    devices.get(device)!.skew += ms;
    for (const slot of slots) if (slot.w.device === device) slot.w.host.skew += ms;
  }

  /** A phone locks: 15 to 75 seconds, or 5 to 40 minutes. Half the time its monotonic clock stops
   *  meanwhile; a third of the time its clock is set again as it wakes. */
  function sleep(w: Win): void {
    w.sleeping = true;
    w.troubles++;
    w.frozen = rng() < 0.5;
    w.sleptAt = store.now();
    w.host.sleep();
    const ms = rng() < 0.6 ? 15 * SECOND + Math.floor(rng() * MINUTE) : 5 * MINUTE + Math.floor(rng() * 35 * MINUTE);
    const stops = rng() < 0.5;
    const fix = rng() < 1 / 3 ? (rng() < 0.5 ? -1 : 1) * (90 * SECOND + Math.floor(rng() * 270 * SECOND)) : 0;
    if (stops) {
      const still = w.host.mono();
      w.host.mono = () => still;
    }
    setTimeout(() => {
      if (stops) {
        w.host.mono = FakeHost.prototype.mono;
        w.host.monoLost += ms;
      }
      if (fix) setClock(w.device, fix);
      w.sleeping = false;
      w.host.wake();
    }, ms);
  }

  /** Lets a call through, and says to the windows whose storage is full what room it makes or takes. */
  function letThrough(index: number, fault?: Fault): void {
    const by = byHost.get(store.waiting[index].window);
    if (by && fault) by.troubles++;
    const full = slots.filter(({ w }) => w.full);
    const before = full.length ? store.total() : 0;
    store.release(index, fault);
    if (!full.length) return;
    const more = store.total() - before;
    for (const { w } of full) if (more < 0 || w === by) w.full!.room -= more;
  }
  let tooMuch = 0;
  /** Whether a full storage refuses this write, which makes its value grow past the room there is. */
  const isTooMuch = ({ full }: Win, { call, key, asked }: (typeof store.waiting)[number]) => {
    if (!full || call !== "set") return false;
    const more = sizeOf((asked as { value: unknown }).value) - sizeOf(store.peek(key));
    return more > 0 && more > full.room;
  };

  async function release(index: number): Promise<void> {
    watch.seq++;
    const held = store.waiting[index];
    const w = byHost.get(held.window)!;
    const write = held.call === "set" || held.call === "delete";
    // A dead window's call still on its way lands, and nobody hears of it.
    if (w.halted) return letThrough(index);
    if (isTooMuch(w, held)) {
      tooMuch++;
      return letThrough(index, { code: "quota_exceeded" });
    }
    const slot = slots.find((s) => s.w === w);
    if (w.haltAt && w.calls >= w.haltAt && slot?.op) {
      w.host.halt();
      // Stopped right after the call: a write may have landed or not.
      letThrough(index, write && rng() < 0.5 ? undefined : { code: "transport" });
      return halt(slot);
    }
    const r = rng();
    if (r < LOST) {
      letThrough(index, { code: "transport", applied: true });
      // A third of the time, the window dies a few calls after a write whose answer it lost.
      if (write && rng() < 1 / 3) w.haltAt = w.calls + 1 + Math.floor(rng() * 6);
      return;
    }
    letThrough(index, r < 2 * LOST ? { code: "transport" } : undefined);
  }

  /** The runs that say their reply again, or go on with its action, and that no window was made to look at
   *  yet, and how many of the host's runs were gone through for them. */
  let echoing: RunRecord[] = [];
  let runsSeen = 0;
  /** Has another window, once one is free, open the conversation of more of a reply that first says
   *  that reply again, or goes on with its action, while it is written: drawn from the table alone, few
   *  would be looking then. */
  function openEchoes(): void {
    for (; runsSeen < store.model.runs.length; runsSeen++) {
      const run = store.model.runs[runsSeen];
      if (run.conv !== null && (echoOf(run) || goesOnActing(run))) echoing.push(run);
    }
    echoing = echoing.filter((run) => run.cancelledAt === null && store.now() < run.until);
    for (const run of [...echoing]) {
      const turn = watch.roots.get(`t/${run.conv}`)?.turn;
      const other = pick(slots.filter((s) => s.op === null && !s.w.sleeping && !s.w.halted && s.w.page !== turn?.page));
      if (!other) continue;
      echoing.splice(echoing.indexOf(run), 1);
      void startOp(other, { kind: "open", args: { conv: run.conv } });
    }
  }

  /** A call may leave: its window is awake, or it was on its way and its phone lets it arrive. */
  const deliverable = (index: number) => {
    const w = byHost.get(store.waiting[index].window);
    return !w || !w.sleeping || !w.frozen;
  };

  let panels = 0;
  let still = 0;
  let guard = 0;
  for (;;) {
    await tick();
    await tick();
    if (options.trace && guard % 20_000 === 0) {
      options.trace(`step ${guard} at ${new Date(Date.now()).toISOString()} waiting ${store.waiting.map((x) => `${byHost.get(x.window)?.name}:${x.call}:${x.key}`).join(",")} timers ${vi.getTimerCount()} running ${ops.filter((o) => o.status === "running").map((o) => `op${o.id} ${o.kind}`).join(",")} started ${started} turns ${[...watch.roots].filter(([, r]) => r.turn).map(([k, r]) => `${k}:${slots.find((s) => s.w.page === r.turn!.page)?.w.name ?? "?"}`).join(",")} sleeping ${slots.filter((s) => s.w.sleeping).map((s) => s.w.name)}`);
    }
    if (++guard > 3_000_000) {
      faults.push("the scheduler never came to rest");
      break;
    }
    for (const slot of slots) if (slot.haltNow) await halt(slot);
    // The faults of the windows: a page writing a reply closed or reloaded on the spot, a phone
    // that sleeps, a device's clock set again.
    if (rng() < TURN_HALT) {
      const leading = new Set([...watch.roots.values()].flatMap((r) => (r.turn ? [r.turn.page] : [])));
      const slot = pick(slots.filter((s) => leading.has(s.w.page) && !s.w.sleeping));
      if (slot) await halt(slot);
    }
    if (asks() < PASS_HALT) {
      const paying = new Set([...watch.memories].flatMap(([key, { op, asked }]) => (op === "pass" && asked ? [watch.leased.get(key)?.page] : [])));
      const slot = slots.find((s) => paying.has(s.w.page) && !s.w.sleeping);
      if (slot) await halt(slot);
    }
    if (rng() < SLEEP) {
      const slot = pick(slots.filter((s) => !s.w.sleeping));
      if (slot) sleep(slot.w);
    }
    if (rng() < CLOCK_SET) {
      const slot = pick(slots);
      if (slot) setClock(slot.w.device, (rng() < 0.5 ? -1 : 1) * (2 * SECOND + Math.floor(rng() * 118 * SECOND)));
    }
    openEchoes();
    const drawn = started >= steps && retries.length === 0;
    // Once all is drawn, each window opens a last conversation: one that took the place of another, no more than
    // PANELS of them, as a window may die at each.
    const free = slots.filter((s) => s.op === null && !s.w.sleeping && !(drawn && (s.last === s.w || panels === PANELS)));
    const canStart = free.length > 0;
    if (canStart && rng() < 0.25) {
      const slot = pick(free)!;
      if (!drawn) void startOp(slot);
      else {
        panels++;
        slot.last = slot.w;
        void startOp(slot, { kind: "panel", args: {} });
      }
      continue;
    }
    const ready = store.waiting.map((_, i) => i).filter(deliverable);
    if (ready.length) {
      await release(pick(ready)!);
      still = 0;
      continue;
    }
    if (vi.getTimerCount() > 0) {
      vi.advanceTimersToNextTimer();
      still = 0;
      continue;
    }
    if (!canStart && running === 0 && store.waiting.length === 0) break;
    // Nothing waits, no timer runs, and an operation still does not end: it never will.
    if (!canStart && ++still > 1000) {
      faults.push(`stuck with ${ops.filter((o) => o.status === "running").map((o) => `op${o.id} ${o.kind}`).join(", ")}`);
      break;
    }
  }
  store.hold = false;
  for (const slot of slots) await slot.w.kv.idle();
  // What each memory owes its story as the storm ends, before anyone opens a conversation again.
  let owed = 0;
  for (const id of raw.conversations()) {
    const c = raw.value<Parameters<Modules["memories"]["memoryDue"]>[0] & { last_position: number }>(`c/${id}`);
    const f = raw.value(`f/${id}`) as Parameters<Modules["memories"]["memoryRoot"]>[0] | null;
    if (c && f && f.position > Math.max(c.last_position, 0) && first.memories.memoryDue(c, first.memories.memoryRoot(f))) owed++;
  }
  return {
    seed, store, faults, ops, inside, echoesShown: echoesShown.size, watch, owed, windows: slots.map(({ w }) => w), full: tooMuch,
    confirmed: ops.filter((o) => o.status === "confirmed"),
    unknown: ops.filter((o) => o.status === "unknown"),
  };
}

/** What Spending says of a period, but for the names its calls copied: where the clock stands still, two calls of one
 *  thing began at the same instant, and either is the latest. */
const figures = (said: Spending) => ({
  ...said, models: said.models.map(([id, , , ...its]) => [id, ...its]), free: said.free.map(([id, , , ...its]) => [id, ...its]),
  cards: said.cards.map(([id, , , ...its]) => [id, ...its]), conversations: said.conversations.map(([id, , , ...its]) => [id, ...its]),
});

/** What the calls to a model left in Spending, once everything settled: S1 to S8 (books.ts), and the totals the
 *  windows still hold. */
async function checkSpending(result: Result, fail: (s: string) => void): Promise<Told> {
  const { store } = result;
  const books = booksOf(store);
  const raw = server(store);
  const { excused, doubles, calls, lines, said: turnsSaid, saidLate, unsaid } = books.settled();
  const told: Told = {
    calls, lines, excused, doubles, said: turnsSaid, saidLate, unsaid, clears: books.clears, cleared: excused.get("no line: cleared") ?? 0, full: result.full,
    condensed: [...books.calls.values()].filter(({ purpose }) => purpose === "consolidation").length,
    held: 0, withCalls: 0, added: 0, reported: 0, unheard: new Map<Unheard, number>(), energy: 0,
  };
  const say = () => {
    for (const wrong of books.violations) fail(`[spending] ${wrong}`);
    return told;
  };
  // Lines that do not hold are not read: whatever reads them would say otherwise for it.
  if (books.violations.length) return say();
  const w = await windowOn(store, "reader", { skew: 0, link: null, leafMs: 0 });
  await w.clock.serverTime().catch(() => {});

  // S4. The same calls by what each key adds them up to, and one by one; the conversations and the cards of today.
  const all = await kept(store);
  const metas = all.map(({ meta }) => meta);
  const linesNow = () => linesIn(all.map(({ root }) => root), { server: store.now(), device: Date.now() });
  const { at, day } = w.spendStore.nowHere();
  const noted = raw.value<{ since?: string }>("meta/spending")?.since ?? null;
  const cards = new Set(raw.cards());
  const conversations = new Map((await w.story.lines()).filter((line) => cards.has(line.character_id))
    .map(({ id, title, character_id }) => [id, { title: title as string, character_id }]));
  const things = { characters: cardsThere(metas, cards), conversations, models: modelsServed(metas) };
  const said = await drive(w.data.spending!.summary({}));
  const period = periodOf(null, day, sinceFromMeta(metas, noted, at, w.spendStore.zoneHere()));
  const far = apart(figures(said), figures(summaryOf(linesNow(), things, period, null))).filter(({ by }) => by > 1e-9);
  if (far.length) books.wrong(`S4 Spending says otherwise than its lines: ${JSON.stringify(far.slice(0, 5))}`);

  // What a window holds of a conversation, once it has heard all it can of the others: by a call it makes, whose
  // line is refused where its key was cleared, and as it looks at what another page writes when it has a call for
  // that conversation. It is the total read fresh, which is that of its lines.
  for (const window of result.windows) {
    const holds = [];
    for (const id of window.writer.reads.keys()) if (raw.has(`c/${id}`) && await drive(window.spentHere.spentOn(id))) holds.push(id);
    if (holds.length) await oneMore(window, fail);
    for (const id of holds) {
      await drive(window.data.turns.state(id)).catch(() => {});
      await drive(window.data.memories.list(id)).catch(() => {});
      const its = await drive(window.spentHere.spentOn(id));
      if (!its) continue;
      const added = books.added(window.writer, id);
      told.held++;
      if (its.calls) told.withCalls++;
      if (added.length) told.added++;
      if (added.some(({ cost_source, cost }) => cost_source === "reported" && cost)) told.reported++;
      const fresh = await drive(w.data.spending!.total({ conversation: id, days: "all" }));
      if (apart(fresh, totalOf(linesNow(), { conversation: id, days: "all", today: day })).length) books.wrong(`S4 the total of ${id.slice(0, 6)} is not that of its lines`);
      if (print(its) === print(fresh)) continue;
      for (const why of books.unheard(window.writer, id, its, fresh)) told.unheard.set(why, (told.unheard.get(why) ?? 0) + 1);
    }
  }
  if (!(await rest())) fail("[spending] the timers never came to rest");
  await w.kv.idle();
  told.energy = said.total;
  return say();
}

const kindOf = (error: unknown) => String((error as { kind?: unknown } | null)?.kind ?? (error as Error)?.message ?? error);

/** Whether a text says the loop more than once. */
const loops = (text: string) => text.split(LOOP).length > 2;

/** What a run writes before its own mark, past the name at its head. */
function beforeItsMark(run: RunRecord): string {
  const text = run.script.pieces.join("");
  const from = headOf(run)?.length ?? 0;
  return text.slice(from, Math.max(text.indexOf(replyMark(run.run_id)), from));
}

/** What a run says again of the reply it was asked more of; null when it says nothing of it. */
function echoOf(run: RunRecord): string | null {
  return goesOnActing(run) ? null : beforeItsMark(run).replace('"', "").trim() || null;
}

/** Whether a text says `echo`, then says it again right after. */
function saysTwice(text: string, echo: string): boolean {
  return text.split(echo).slice(1, -1).some((between) => /^[ "]*$/.test(between));
}

/** A dead page runs nothing: a timer its code set does nothing once it is dead. Without it, a call
 *  it made, never answered, would give up after twenty minutes, and the loop that made it would go
 *  on for ever. Set once the timers are faked, and gone with them. */
function deadStill(): void {
  const fake = globalThis.setTimeout;
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const its = atWork.getStore();
    return fake(() => {
      if (!its) callback(...args);
      else if (!its.writer.dead) atWork.run(its, () => callback(...args));
    }, ms);
  }) as typeof setTimeout;
}

/** Waits for `work`, the timers it sets let run meanwhile. */
async function drive<T>(work: Promise<T>): Promise<T> {
  let done = false;
  work.then(() => (done = true), () => (done = true));
  while (!done) {
    await tick();
    if (!done && vi.getTimerCount() > 0) vi.advanceTimersToNextTimer();
  }
  return work;
}

/** Lets every timer run until none is left, or `most` of them. Whether it came to rest. */
async function rest(most = 200_000): Promise<boolean> {
  for (let i = 0; i < most; i++) {
    await tick();
    await tick();
    if (vi.getTimerCount() === 0) return true;
    vi.advanceTimersToNextTimer();
  }
  return false;
}

/** One more call of a window, for a card, to its end. */
async function oneMore(w: Win, fail: (s: string) => void): Promise<void> {
  const client_id = `more-${w.name}-${w.calls}`;
  await drive(w.data.characters.assist.start({ prompt: `One more ${client_id}.`, kind: "character", existing: {}, model_id: null, client_id })).catch(() => {});
  if (!(await rest())) fail(`[settle] one more call of ${w.name} never came to rest`);
}

/** Once the storm is over: the clock moves past any lease and any live page, then a fresh window,
 *  on time and on a fast link, measures the server's time and opens each conversation three times,
 *  as a person coming back would: how its reply stands, which takes over the reply of a page that is
 *  gone, then the conversation itself, which settles what its memory owes. */
async function settle(result: Result, fail: (s: string) => void): Promise<void> {
  const { store, watch } = result;
  const raw = server(store);
  // What a window could not write of its calls goes with the next one it makes.
  for (const w of result.windows) if (w.spendStore.owes()) await oneMore(w, fail);
  let after = Date.now() + LEASE_MS + ALIVE_MS;
  for (const key of raw.keys("f/")) {
    const lease = raw.value<{ running?: { since?: unknown; ms?: number } | null }>(key)?.running;
    if (lease) after = Math.max(after, stampMs(lease.since) + (lease.ms ?? LEASE_MS) + SECOND);
  }
  vi.setSystemTime(after);
  const w = await windowOn(store, "settler", { skew: 0, link: null, leafMs: 0 }, { watch });
  await w.clock.serverTime().catch(() => {});
  const conversations = () => raw.keys("c/").filter((key) => /^c\/[^/]+$/.test(key)).map((key) => key.slice(2));
  for (let round = 0; round < 3; round++) {
    for (const id of conversations()) {
      for (let i = 0; i < 4; i++) {
        const now = await w.data.turns.state(id).catch(() => null);
        if (!(await rest())) fail(`[settle] ${id.slice(0, 6)}: the timers never came to rest`);
        if (!now?.running) break;
        vi.setSystemTime(Date.now() + ALIVE_MS + SECOND);
      }
    }
    if (!(await rest())) fail("[settle] the timers never came to rest");
    const last = Math.max(0, ...store.model.runs.map((run) => run.until));
    if (Date.now() <= last) vi.setSystemTime(last + 1);
  }
  for (const id of conversations()) await w.data.conversations.get(id).catch(() => {});
  if (!(await rest())) fail("[settle] the timers never came to rest");
  await w.kv.idle();
}

/** Invariants 1 to 5, 7 and 8, and those of the ways, the backdrops and the excerpts, from a fresh
 *  window. Every reply is over by now, and every memory has been read with its story: none reads
 *  past it. */
async function checkOnce(result: Result, label: string, fail: (s: string) => void): Promise<Map<string, Win>> {
  const { store } = result;
  const raw = server(store);
  const ops = [...result.confirmed, ...result.unknown].sort((x, y) => x.id - y.id);
  const confirmed = (o: Op) => o.status === "confirmed";
  // A window stopped dead may have a write still on its way, which lands after it ended.
  const ended = (o: Op) => (o.end === null || o.halted ? Infinity : o.end);
  // Asked again under its key, it is judged from when it was first asked: what it aims at may have
  // been deleted between the two.
  const asked = (o: Op): number => (o.retryOf === null ? o.start : asked(result.ops[o.retryOf]));
  const say = (s: string) => fail(`[${label}] ${s}`);

  for (const id of raw.conversations()) if (!raw.has(`f/${id}`)) say(`inv7 ${id.slice(0, 6)} is listed without its memory`);

  const w = await windowOn(store, `checker-${label}`, { skew: 0, link: null, leafMs: 0 });
  const { data } = w;

  // 5, in the server, before any read by the interface mends anything.
  for (const id of raw.conversations()) {
    const c = raw.value<{ last_position: number }>(`c/${id}`);
    const f = raw.value<{ position: number }>(`f/${id}`);
    if (c && f && f.position > Math.max(c.last_position, 0)) say(`inv5 ${id.slice(0, 6)}: the memory reads to ${f.position}, past ${c.last_position}`);
  }

  // 1.
  const listed = await data.conversations.list();
  const lines = new Map(raw.items("c/").map((item) => [item.key.slice(2), item.metadata]));
  const opened = new Map<string, string[]>();
  const told = new Map<string, { position: number; content: string }[]>();
  for (const l of listed) {
    let got;
    try {
      got = await data.conversations.get(l.id);
    } catch (error) {
      say(`inv1 ${l.id.slice(0, 6)} is listed and does not open: ${kindOf(error)}`);
      continue;
    }
    if (got.incomplete) say(`inv1 ${l.id.slice(0, 6)} opens incomplete`);
    const messages = got.messages ?? [];
    if (messages.some((m, i) => m.position !== i)) say(`inv1 ${l.id.slice(0, 6)} positions ${JSON.stringify(messages.map((m) => m.position).slice(0, 20))}`);
    const ids = messages.map((m) => m.id);
    if (new Set(ids).size !== ids.length) say(`inv1 ${l.id.slice(0, 6)} holds a message twice`);
    const value = raw.value(`c/${l.id}`) as Parameters<Modules["story"]["line"]>[0] | null;
    if (value && print(lines.get(l.id)) !== print(w.story.line(value))) {
      say(`inv1 ${l.id.slice(0, 6)} line ${print(lines.get(l.id))} is not its value's ${print(w.story.line(value))}`);
    }
    if (l.message_count !== messages.length) say(`inv1 ${l.id.slice(0, 6)} is listed with ${l.message_count} messages, opens with ${messages.length}`);
    opened.set(l.id, ids);
    told.set(l.id, messages);
    // Its own picture is shown only where it has one, and the one it names is there. The check made
    // where the backdrop is written, against a picture another window took away since the request
    // looked, fails few seeds even with the pairs drawn to cross (2 under 1,000): its unit test in
    // conversations.test.ts holds it first.
    const fields = value as { backdrop?: unknown; wallpaper?: { media?: unknown } | null } | null;
    const picture = fields?.wallpaper?.media;
    if (fields?.backdrop === "image" && typeof picture !== "string") say(`backdrop ${l.id.slice(0, 6)} shows its own picture, and has none`);
    if (typeof picture === "string" && !raw.has(`media/${picture}`)) say(`backdrop ${l.id.slice(0, 6)}: its picture is gone`);
  }

  // A search finds what the stories opened say, each at the newest message that says it, in the order
  // of the list: asked for words one story ends on, and for words another begins with.
  const stories = [...told.values()].filter((messages) => messages.length);
  for (const from of [stories[0]?.at(-1), stories.at(-1)?.[0]]) {
    const words = Array.from(from?.content ?? "").slice(0, 12).join("").trim();
    if (words.length < 2) continue;
    const holds = holder(words);
    const expected = listed.flatMap((l) => {
      const newest = told.get(l.id)?.findLast((m) => holds(m.content));
      return newest ? [`${l.id.slice(0, 6)} at ${newest.position}`] : [];
    }).slice(0, 30);
    const found = (await data.conversations.search(words)).map((f) => `${f.id.slice(0, 6)} at ${f.position}`);
    if (print(found) !== print(expected)) say(`search of ${print(words)} finds ${print(found)}, and the stories say ${print(expected)}`);
  }

  // 5 again, once the openings above settled what each memory owed.
  await w.kv.idle();
  for (const id of raw.conversations()) {
    const c = raw.value<{ last_position: number }>(`c/${id}`);
    const f = raw.value<{ position: number }>(`f/${id}`);
    if (c && f && f.position > Math.max(c.last_position, 0)) say(`inv5 ${id.slice(0, 6)} (opened): the memory reads to ${f.position}, past ${c.last_position}`);
  }

  // 2.
  for (const o of ops) {
    if (!o.msgs || !o.conv) continue;
    const removers = ops.filter((x) => ended(x) > asked(o) && (
      ((x.kind === "cut" || x.kind === "deleteConv") && x.conv === o.conv) || (x.kind === "deleteChar" && x.char === o.char)));
    const there = opened.get(o.conv);
    for (const id of o.msgs) {
      const n = there ? there.filter((m) => m === id).length : 0;
      if (n > 1) say(`inv2 op${o.id} ${o.kind}: message ${id.slice(0, 6)} is there ${n} times`);
      if (confirmed(o) && n === 0 && !removers.length) say(`inv2 op${o.id} ${o.kind}: message ${id.slice(0, 6)} is missing (listed: ${Boolean(there)})`);
    }
  }

  // 3. What each card may hold: what its creation gave it, and what each save confirmed or of
  // unknown outcome gave it since.
  const made = new Map<string, Op>();
  for (const o of result.ops) if (o.kind === "createChar" && o.name) made.set(o.name, o);
  const cards = await data.characters.list();
  for (const c of cards) {
    let got;
    try {
      got = await data.characters.get(c.id);
    } catch (error) {
      say(`inv3 card ${c.id.slice(0, 6)} does not open: ${kindOf(error)}`);
      continue;
    }
    if (got.incomplete) say(`inv3 card ${c.id.slice(0, 6)} opens incomplete`);
    const creation = made.get(c.name);
    const saves = ops.filter((o) => o.char === c.id && o.kind !== "createChar");
    const allowed = (field: "lore" | "card" | "notes", first: string | undefined) =>
      [first, ...saves.map((o) => o[field])].filter((x): x is string => x !== undefined);
    const lore = lorePrint(got.lore_entries);
    if (!allowed("lore", creation?.lore ?? lorePrint([])).includes(lore)) say(`inv3 card ${c.id.slice(0, 6)} holds a lorebook no single save gave it`);
    if (!allowed("notes", print({})).includes(print(got.creator_notes_multilingual))) say(`inv3 card ${c.id.slice(0, 6)} holds notes no single save gave it`);
    // An excerpt kept is the one of the name and the description the card has now.
    const root = raw.value<{ excerpt?: unknown; excerpt_rule?: unknown }>(`char/${c.id}`);
    if (root?.excerpt_rule === EXCERPT_RULE && root.excerpt !== cardExcerpt(got.description, got.name)) {
      say(`excerpt card ${c.id.slice(0, 6)} keeps an excerpt of another description`);
    }
    if (got.has_card) {
      const kept = await data.characters.card(c.id).catch((error: unknown) => kindOf(error));
      if (typeof kept === "string" || kept === null) say(`inv3 card ${c.id.slice(0, 6)} has a card that does not read: ${kept}`);
      else {
        if (!allowed("card", creation?.card).includes(kept.text)) say(`inv3 card ${c.id.slice(0, 6)} keeps a card no single read gave it`);
        // Whatever last wrote the card, its file imported again is known for it.
        if (!(await data.characters.sameCard(kept.text)).some((same) => same.id === c.id)) say(`inv3 card ${c.id.slice(0, 6)} is not found by the file it keeps`);
      }
    }
  }

  // The ways: two windows changing two of them keep both, and the one offered is there.
  const ways = await data.ways.list().catch((error: unknown) => {
    say(`ways do not list: ${kindOf(error)}`);
    return null;
  });
  if (ways) {
    const ids = ways.ways.map((way) => way.id);
    if (!ids.includes(ways.default)) say(`ways: the one offered, ${ways.default.slice(0, 6)}, is not listed`);
    for (const o of result.confirmed) {
      if (o.wayAct !== "copy" || !o.way) continue;
      const removed = result.ops.some((x) => x.wayAct === "remove" && x.way === o.way && ended(x) > o.start);
      if (!removed && !ids.includes(o.way)) say(`ways op${o.id}: the way it made is lost`);
    }
    for (const id of BUILT_INS) {
      const given = [BUILT_IN[id].history_limit, ...ops.filter((o) => o.wayAct === "update" && o.way === id).map((o) => o.history)];
      const shown = ways.ways.find((way) => way.id === id)?.history_limit;
      if (!given.includes(shown)) say(`ways: ${id} reads ${shown} turns, which no single change gave it`);
    }
  }

  // 4.
  for (const l of await data.conversations.list()) {
    if (!raw.alive(l.character_id)) say(`inv4 ${l.id.slice(0, 6)} is listed with its card ${raw.has(`char/${l.character_id}`) ? "marked" : "gone"}`);
    // Whatever last wrote its memory, a pass's lease or a cut as much as a fact, said how many it holds.
    const facts = await data.memories.list(l.id);
    if (l.fact_count !== facts.length) say(`inv7 ${l.id.slice(0, 6)} is listed with ${l.fact_count} facts, and its panel shows ${facts.length}`);
  }
  if ((await data.personas.list()).filter((p) => p.is_default).length > 1) say("inv4 two personas are the default");

  // 7.
  for (const o of result.confirmed) {
    if (o.kind !== "fact" || !o.conv || !opened.has(o.conv)) continue;
    const removers = ops.filter((x) => ended(x) > o.start && (x.kind === "cut" || x.kind === "deleteConv") && x.conv === o.conv);
    if (removers.length) continue;
    const facts = await data.memories.list(o.conv);
    if (!facts.some((f) => f.content === o.fact)) say(`inv7 op${o.id}: the fact is missing from ${o.conv.slice(0, 6)}`);
  }

  // 8.
  const cardIds = new Set(cards.map((c) => c.id));
  for (const o of result.confirmed) {
    if (o.kind === "deleteConv" && o.conv) {
      if (opened.has(o.conv)) say(`inv8 op${o.id}: deleted conversation ${o.conv.slice(0, 6)} is listed`);
      const back = await data.conversations.get(o.conv).then(() => "opens", (error: unknown) => kindOf(error));
      if (back !== "not_found") say(`inv8 op${o.id}: deleted conversation ${o.conv.slice(0, 6)} ${back}`);
    }
    if (o.kind === "deleteChar" && o.char) {
      if (cardIds.has(o.char)) say(`inv8 op${o.id}: deleted card ${o.char.slice(0, 6)} is listed`);
      const back = await data.characters.get(o.char).then(() => "opens", (error: unknown) => kindOf(error));
      if (back !== "not_found") say(`inv8 op${o.id}: deleted card ${o.char.slice(0, 6)} ${back}`);
    }
  }
  await w.kv.idle();
  return new Map([["checker", w]]);
}

/** What the replies must never do, once everything settled: each reply kept once and kept for good,
 *  no turn paid twice nor two at once, no refused message kept, no memory of a story that is gone,
 *  no turn left taken, no two passes paid at once, no call to a model without its mark, no reply
 *  written after a story its model did not read, and no stop refused for a race. */
async function checkTurns(
  result: Result, fail: (s: string) => void,
): Promise<{ repeated: number; echoed: number; named: number; acted: number }> {
  const { store, watch } = result;
  const raw = server(store);
  const say = (s: string) => fail(`[turns] ${s}`);
  for (const v of watch.violations) say(v);
  const ops = result.ops;
  const ended = (o: Op) => (o.end === null || o.halted ? Infinity : o.end);
  const model = store.model;
  const w = await windowOn(store, "checker-turns", { skew: 0, link: null, leafMs: 0 });
  const convOf = (session: string) => watch.sessions.get(session)?.slice(2) ?? null;

  // A stop is never refused for a beat landing at the same time.
  for (const o of ops) if (o.kind === "stop" && o.status === "failed" && o.error === "conflict") say(`op${o.id} stop refused conflict on ${o.conv?.slice(0, 6)}`);

  // T13: no call to a model leaves without a ceiling, or past the most any is sent, nor is asked of a model that
  // neither the list holds nor a page asks for before it has read it.
  const { models } = await new FakeHost(store).llm.catalog();
  const listed = new Set([DEFAULT_MODEL, ...models.map((entry) => entry.modelName)]);
  const calls = [
    ...model.runs.map((run) => ({ what: "run", most: run.maxTokens, of: run.model })),
    ...[...model.completions, ...model.streams].map(({ request }) => ({ what: request.systemPrompt!.slice(0, 30), most: request.maxTokens ?? null, of: request.modelPreferences?.hints[0].name })),
  ];
  for (const { what, most, of } of calls) {
    if (most === null || most > REPLY_CEILING_MAX) say(`T13 ${what} left with a ceiling of ${most}`);
    if (!of || !listed.has(of)) say(`T13 ${what} was asked of ${of}`);
  }

  // T2: no run sent twice; no reply asked twice of the model, but for the one second ask after a
  // first that wrote nothing, never one refused for its price, once that first is over and in another
  // session; never two turns of one conversation at once, a turn stopped counting until its stop was
  // asked.
  const ids = new Set<string>();
  for (const run of model.runs) {
    if (ids.has(run.run_id)) say(`T2 run ${run.run_id.slice(0, 6)} sent twice`);
    ids.add(run.run_id);
  }
  const byReply = new Map<string, typeof model.runs>();
  for (const run of model.runs) if (run.reply_id) byReply.set(run.reply_id, [...(byReply.get(run.reply_id) ?? []), run]);
  for (const [reply, runs] of byReply) {
    if (runs.length < 2) continue;
    const asked = [...runs].sort((x, y) => x.at - y.at);
    const again = asked.length === 2
      && asked.slice(1).every((run, i) => asked[i].written === "" && !isDear(asked[i]) && asked[i].until <= run.at && asked[i].session !== run.session);
    if (!again) say(`T2 the reply ${reply.slice(0, 6)} asked of the model ${runs.length} times`);
  }
  const byConv = new Map<string, typeof model.runs>();
  for (const run of model.runs) {
    const conv = convOf(run.session) ?? run.conv;
    if (conv) byConv.set(conv, [...(byConv.get(conv) ?? []), run]);
  }
  for (const [conv, runs] of byConv) {
    const sorted = [...runs].sort((x, y) => x.at - y.at);
    for (let i = 1; i < sorted.length; i++) {
      const p = sorted[i - 1];
      const end = Math.min(p.until, p.cancelledAt ?? Infinity, watch.cancels.get(p.run_id) ?? Infinity);
      if (sorted[i].at < end) say(`T2 two turns of ${conv.slice(0, 6)} at once (${p.run_id.slice(0, 6)} ran ${end - sorted[i].at} ms into ${sorted[i].run_id.slice(0, 6)})`);
    }
  }

  // T7: a run reaches the host while its root names it, or its page stops it, or its conversation
  // has just gone.
  for (const run of model.runs) {
    if (run.conv !== null || run.until <= run.at + 1 || watch.cancels.has(run.run_id)) continue;
    const conv = convOf(run.session);
    if (conv && !raw.has(`c/${conv}`)) continue;
    say(`T7 run ${run.run_id.slice(0, 6)} of ${conv?.slice(0, 6)} reached the host with no root naming it, and was not stopped`);
  }

  // The stories as they are, every version of every message.
  const stories = new Map<string, StoredMessage[]>();
  for (const key of raw.keys("c/")) {
    if (!/^c\/[^/]+$/.test(key)) continue;
    const id = key.slice(2);
    const got = await w.story.readWhole(id).catch(() => null);
    if (got) stories.set(id, got.messages);
  }
  const runsByMark = new Map(model.runs.map((run) => [run.run_id.slice(0, 12), run]));

  // T1: a reply is kept once in a conversation, and once kept it stays, unless cut away, deleted,
  // or written over after it was seen: an edit changes a line's words whole, and more of a reply
  // is in the words of the line it continues.
  for (const [conv, messages] of stories) {
    const count = new Map<string, number>();
    for (const m of messages) for (const v of m.variants) for (const found of v.matchAll(REPLY)) count.set(found[1], (count.get(found[1]) ?? 0) + 1);
    for (const [mark, n] of count) if (n > 1) say(`T1 the reply ${mark.slice(0, 6)} is kept ${n} times in ${conv.slice(0, 6)}`);
  }
  for (const [name, seen] of watch.replies) {
    const [conv, mark] = name.split(":");
    const messages = stories.get(conv);
    if (messages && messages.some((m) => m.variants.some((v) => v.includes(`[r${mark}.`)))) continue;
    const char = raw.value<{ character_id: string }>(`c/${conv}`)?.character_id;
    const removed = !messages || !raw.alive(char)
      || ops.some((o) => o.conv === conv && (o.kind === "cut" || o.kind === "deleteConv" || o.kind === "edit") && ended(o) >= seen)
      || ops.some((o) => o.kind === "deleteChar" && o.char === char);
    if (!removed) say(`T1 the reply ${mark.slice(0, 6)} kept in ${conv.slice(0, 6)} is gone`);
  }

  // R: a reply that loops is kept with the first time of its repeat and says it was stopped, with
  // what a model is sent of it: only someone's stop or a failure, before it was seen to, leaves more
  // of it, cut short. And E: more of a reply that says it again first is joined to it without that.
  // And N: none keeps the name its model put at its head. And O: each action is kept in one piece.
  let repeated = 0;
  let echoed = 0;
  let named = 0;
  let acted = 0;
  for (const [conv, messages] of stories) {
    for (const m of messages) {
      const marks = m.meta as { interrupted?: number[]; repeated?: Record<string, { sent: string }> };
      m.variants.forEach((v, i) => {
        const run = runsByMark.get([...v.matchAll(REPLY)].at(-1)?.[1] ?? "");
        const stopped = marks.repeated?.[String(i)];
        const short = marks.interrupted?.includes(i) === true;
        const where = `version ${i} of ${m.id.slice(0, 6)} in ${conv.slice(0, 6)}`;
        if (cutRepeat(v) !== null && !short) say(`R ${where} loops, and no one cut it short`);
        if (stopped) {
          repeated++;
          if (!run?.script.pieces.join("").includes(LOOP)) say(`R ${where} is said to repeat itself, and its model did not`);
          if (loops(v) || short) say(`R ${where} was stopped for its repeat, and ${short ? "is said cut short" : "keeps it"}`);
          if (!v.startsWith(stopped.sent)) say(`R ${where} does not begin with what a model is sent of it`);
        } else if (run && !short && cutRepeat(run.written) !== null) say(`R ${where} looped, and nothing says it was stopped`);
        const rewritten = [...v.matchAll(REPLY)].some((found) => runsByMark.has(found[1]) && wasRewritten(runsByMark.get(found[1])!, ops, watch));
        if (!inOnePiece(v, rewritten)) say(`O ${where} keeps an action in pieces, ${JSON.stringify(v.replace(ONE_ACTION, "").slice(-60))}`);
        for (const found of v.matchAll(REPLY)) {
          const told = runsByMark.get(found[1]);
          if (told && goesOnActing(told)) acted++;
          const head = told ? headOf(told) : null;
          if (head) named++;
          if (head && v.includes(head)) say(`N ${where} keeps ${JSON.stringify(head)}`);
          const echo = told ? echoOf(told) : null;
          if (!echo) continue;
          echoed++;
          if (saysTwice(v.slice(0, found.index), echo)) say(`E ${where} says twice ${JSON.stringify(echo)}`);
        }
      });
    }
  }

  // U: a reply answers every message of the person's before it, back to the last one: none still says
  // it waits.
  for (const [conv, messages] of stories) {
    messages.forEach((m, i) => {
      if (m.role !== "assistant" || !model.runs.some((run) => run.reply_id === m.id)) return;
      for (let at = i - 1; at >= 0 && messages[at].role === "user"; at--) {
        if ("unanswered" in messages[at].meta) say(`U message ${at} of ${conv.slice(0, 6)} still waits under the reply ${m.id.slice(0, 6)}`);
      }
    });
  }

  // a: a reply follows the line its model was asked to answer, the last of what it was sent; more
  // of a reply goes into that line itself.
  const says = (m: StoredMessage | undefined, line: string) => !!m && m.variants.some((x) => [...x.matchAll(MARK)].some((k) => k[1] === line));
  for (const [conv, messages] of stories) {
    messages.forEach((m, i) => {
      for (const v of m.variants) {
        for (const found of v.matchAll(REPLY)) {
          const run = runsByMark.get(found[1]);
          const asked = run ? [...run.content.matchAll(MARK)].at(-1)?.[1] : undefined;
          if (!asked || asked.startsWith("r")) continue;
          if (!says(messages[i - 1], asked) && !says(m, asked)) say(`a the reply ${found[1].slice(0, 6)} in ${conv.slice(0, 6)} follows another line than the ${asked} it answers`);
        }
      }
    });
  }

  // a: a reply is kept below the story its model read, but for a line an edit of its message took
  // away while it was written.
  for (const gone of watch.belowRead) {
    const edited = ops.some((o) => o.kind === "edit" && o.conv === gone.conv && o.start <= gone.at && ended(o) >= gone.from
      && (gone.message === null || o.edited === gone.message));
    if (!edited) say(`a the reply ${gone.reply.slice(0, 6)} in ${gone.conv.slice(0, 6)} was kept below a story without the line ${gone.line} its model read`);
  }

  // T3: a message refused every time it was sent left nothing.
  const byClient = new Map<string, Op[]>();
  for (const o of ops) if (o.kind === "send" && o.clientId) byClient.set(o.clientId, [...(byClient.get(o.clientId) ?? []), o]);
  for (const [client, sends] of byClient) {
    if (!sends.every((o) => o.status === "failed" && ["turn_running", "conflict", "nothing_to_continue", "nothing_to_regenerate"].includes(o.error ?? ""))) continue;
    for (const [conv, messages] of stories) {
      if (messages.some((m) => m.meta?.client_id === client)) say(`T3 a refused send (${sends.map((o) => `op${o.id} ${o.error}`).join(", ")}) left its message in ${conv.slice(0, 6)}`);
    }
  }

  // T4: no memory tells of words that are no longer the story's, in its facts or its summary.
  for (const id of raw.conversations()) {
    const shown = (stories.get(id) ?? []).map((m) => m.variants[m.active_index] ?? "").join("\n");
    const facts = await w.data.memories.list(id).catch(() => []);
    const summary = (await w.data.conversations.withoutMessages(id).catch(() => null))?.summary ?? "";
    for (const said of [...facts.map((f) => f.content), summary]) {
      for (const found of said.matchAll(MARK)) {
        if (!shown.includes(found[0])) say(`T4 the memory of ${id.slice(0, 6)} tells of ${found[0]}, which its story no longer says`);
      }
    }
  }

  // T5: once everything settled, no turn is left taken, no run still runs, and no lease is fresh.
  for (const key of raw.keys("t/")) {
    if (!/^t\/[^/]+$/.test(key) || key.startsWith("t/assist")) continue;
    const turn = raw.value<{ turn: { page: string } | null }>(key)?.turn;
    if (turn && raw.has(`c/${key.slice(2)}`)) say(`T5 ${key.slice(0, 8)} still holds a turn of page ${turn.page.slice(0, 6)}`);
  }
  for (const run of model.runs) if (store.now() < run.until) say(`T5 run ${run.run_id.slice(0, 6)} still runs`);
  for (const key of raw.keys("f/")) {
    const lease = raw.value<{ running?: { since?: unknown; ms?: number } | null }>(key)?.running;
    if (lease && store.now() - stampMs(lease.since) < (lease.ms ?? LEASE_MS)) say(`T5 the lease of ${key.slice(2, 8)} is still fresh`);
  }

  // T6: never two passes of one conversation paid at once, but for a call a phone's sleep held on
  // its way, the limit accepted.
  const passes = model.completions.filter((c) => c.mark?.startsWith("f/")).sort((x, y) => x.at - y.at);
  const heldBySleep = (c: (typeof passes)[number]) => watch.held.has(`${c.window}|${c.mark}|${c.at}`);
  for (let i = 0; i < passes.length; i++) {
    for (let j = i + 1; j < passes.length && passes[j].at < passes[i].until; j++) {
      if (passes[i].mark === passes[j].mark && !heldBySleep(passes[i]) && !heldBySleep(passes[j])) {
        say(`T6 two passes of ${passes[i].mark!.slice(2, 8)} paid at once`);
      }
    }
  }
  await w.kv.idle();
  return { repeated, echoed, named, acted };
}

/** The lines a memory names, in its root and in its slices. */
function rowsOf(raw: ReturnType<typeof server>, id: string): { p: number; k: string }[] {
  const memory = raw.value<{ rows: { p: number; k: string }[]; sliced?: { set: string; count: number }[] }>(`f/${id}`);
  if (!memory) return [];
  const sliced: { p: number; k: string }[] = [];
  for (const set of memory.sliced ?? []) {
    const text = Array.from({ length: set.count }, (_, n) =>
      raw.value<{ s: string }>(`ff/${id}/${set.set}/${String(n).padStart(2, "0")}`)?.s ?? "").join("");
    if (text) sliced.push(...(JSON.parse(text) as { rows: { p: number; k: string }[] }).rows);
  }
  return [...sliced, ...memory.rows];
}

/** 6. Every key of the server is a root alive or a leaf one names. */
function leftovers(store: FakeStore, fail: (s: string) => void): void {
  const raw = server(store);
  const all = raw.keys("");
  const named = new Set<string>();
  for (const key of all) {
    const value = raw.value(key);
    const image = (key.startsWith("char/") || key.startsWith("per/") ? value?.avatar : key.startsWith("c/") ? value?.wallpaper : null);
    if (isObject(image) && typeof image.media === "string") named.add(image.media);
  }
  for (const key of all) {
    const [kind, id, part, n] = key.split("/");
    let ok = true;
    if (kind === "char") ok = raw.value(key)?.deleting !== true;
    else if (kind === "c") ok = raw.alive(raw.value(key)?.character_id);
    else if (kind === "f" || kind === "t") ok = raw.has(`c/${id}`);
    else if (kind === "m") ok = (raw.value<{ pages: { n: string }[] }>(`c/${id}`)?.pages ?? []).some((p) => p.n === part);
    else if (kind === "fs") {
      ok = rowsOf(raw, id).some((r) => `${String(r.p).padStart(8, "0")}-${r.k}` === part);
    } else if (kind === "ff") {
      const sets = raw.value(`f/${id}`)?.sliced;
      ok = Array.isArray(sets) && sets.some((s) => isObject(s) && s.set === part && Number(n) < Number(s.count));
    } else if (kind === "lore" || kind === "card" || kind === "notes") {
      const pointer = raw.value(`char/${id}`)?.[kind];
      ok = isObject(pointer) && pointer.set === part && Number(n) < Number(pointer.count);
    } else if (kind === "media") ok = named.has(id);
    if (!ok) fail(`[inv6] ${key} is left over`);
  }
}

/** T10: once nothing else writes, a message sent to a conversation that holds no turn is never
 *  refused as changed elsewhere: whatever the storm left of its story, it can be written on. */
async function sendsLand(result: Result, fail: (s: string) => void): Promise<void> {
  const raw = server(result.store);
  const w = await windowOn(result.store, "last-sender", { skew: 0, link: null, leafMs: 0 });
  for (const id of raw.conversations()) {
    if (raw.value<{ turn: unknown }>(`t/${id}`)?.turn) continue;
    const sent = w.data.turns.start({ conversation_id: id, mode: "send", content: "Once more." });
    const error = await drive(sent.then(() => null, (e: unknown) => e));
    if (kindOf(error) === "conflict") fail(`[turns] T10 a send to ${id.slice(0, 6)}, once everything settled, was refused conflict`);
    if (!(await rest())) fail(`[turns] T10 ${id.slice(0, 6)}: the timers never came to rest`);
  }
  await w.kv.idle();
}

/** Throws an error that names the seed if an invariant does not hold: once everything is settled,
 *  then again after a day and a sweep, then a message sent to each conversation. Says how many
 *  conversations had a pass land inside a cut. */
export async function check(result: Result): Promise<Checked> {
  const errors: string[] = [...result.faults.map((f) => `[run] ${f}`)];
  const fail = (s: string) => errors.push(s);
  await settle(result, fail);
  const spending = await checkSpending(result, fail);
  const books = booksOf(result.store);
  const seen = books.violations.length;
  await checkOnce(result, "first", fail);
  const { repeated, echoed, named, acted } = await checkTurns(result, fail);
  vi.setSystemTime(Date.now() + 25 * HOUR);
  const sweeper = await windowOn(result.store, "sweeper", { skew: 0, link: null, leafMs: 0 });
  await sweeper.sweep.sweep(await sweeper.sweep.serverNow());
  await sweeper.kv.idle();
  await checkOnce(result, "after", fail);
  leftovers(result.store, fail);
  await sendsLand(result, fail);
  // And the calls made since, by these windows.
  books.settled();
  for (const wrong of books.violations.slice(seen)) fail(`[spending, after] ${wrong}`);
  if (errors.length) throw new Error(`seed ${result.seed}:\n  ${errors.slice(0, 20).join("\n  ")}`);
  const model = result.store.model;
  return {
    dear: model.runs.filter(isDear).length, thought: result.watch.thought, noMore: result.watch.noMore,
    standIn: model.runs.filter((run) => run.model !== DEFAULT_MODEL).length,
    repeated, echoed, named, acted, stopped: result.watch.stopped, lost: result.watch.lost, foreseen: result.watch.foreseen, reread: result.watch.reread, echoesShown: result.echoesShown, owed: result.owed, runs: model.runs.length, takeovers: result.watch.takeovers,
    passes: model.completions.filter((c) => c.mark?.startsWith("f/")).length, spending,
  };
}
