/** The storm: three windows on one server, operations drawn from a seed, answers lost, windows
 *  stopped dead, links slow or fast, and what must hold checked at the end from a fresh window. It
 *  looks for the interleavings nobody thought of; the same seed always plays the same storm, so a
 *  seed that fails is a case that can be played again. */
import { createHash } from "node:crypto";
import { vi } from "vitest";
import { EXCERPT_RULE, cardExcerpt } from "@/engine/excerpt";
import { BUILT_IN, stylesOf } from "@/engine/ways";
import type { DataSource } from "../../contract";
import type { CharacterInput, LoreEntryInput, OriginalCard } from "../../types";
import { fakePrepare } from "./media";
import { FakeHost, FakeStore, type Fault } from "./store";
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

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** One call in forty loses its answer after it had its effect; one in forty fails without one. */
const LOST = 1 / 40;
/** One operation in sixty stops its window dead, right after one of its calls. */
const HALT = 1 / 60;
const START = Date.UTC(2026, 10, 10, 20);

type Kind =
  | "createChar" | "charField" | "saveLore" | "reread" | "notes" | "deleteChar"
  | "createConv" | "append" | "edit" | "cut" | "branch" | "deleteConv" | "title"
  | "createPersona" | "markPersona" | "deletePersona" | "fact" | "summary" | "setting" | "pass" | "sweep"
  | "tiles" | "oldCard" | "way" | "backdrop";

/** How often each operation is drawn: adding messages most of all, as a conversation does. */
const TABLE: [Kind, number][] = [
  ["createChar", 6], ["charField", 5], ["saveLore", 5], ["reread", 2], ["notes", 2], ["deleteChar", 2],
  ["createConv", 8], ["append", 30], ["edit", 8], ["cut", 5], ["branch", 4], ["deleteConv", 2], ["title", 3],
  ["createPersona", 3], ["markPersona", 2], ["deletePersona", 2], ["fact", 4], ["summary", 2], ["setting", 2],
  ["pass", 4], ["sweep", 3], ["tiles", 5], ["oldCard", 4], ["way", 4], ["backdrop", 5],
];

const BUILT_INS = Object.keys(BUILT_IN);

/** What is drawn now and then while another window runs an operation, for the two to cross: a card's
 *  description changed while a home page works out its excerpt, a backdrop changed while another
 *  window changes the same one. Drawn from the table alone, they would rarely run at once. */
const PARTNER: Partial<Record<Kind, Kind>> = { tiles: "charField", backdrop: "backdrop" };

/** What a person may ask for again after it got no answer, under the same key. */
const RETRYABLE = new Set<Kind>(["append", "createConv", "branch", "fact", "deleteConv", "deleteChar"]);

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
};

/** A window: its own modules, its host, how many calls it made, and the time each of its leaves
 *  takes on its link. */
type Win = Modules & {
  name: string;
  data: DataSource;
  host: FakeHost;
  calls: number;
  /** Stopped dead once it has made this many calls, during an operation; 0 for never. */
  haltAt: number;
  halted: boolean;
  leafMs: number;
  link: Promise<void>;
};

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

async function windowOn(store: FakeStore, name: string, leafMs: number, id?: string): Promise<Win> {
  // Put in place for each window: under node there is no canvas to make an image with.
  vi.doMock("@/data/anna/media", async (real) => ({ ...(await real<object>()), prepare: fakePrepare }));
  const { data, host } = await openWindow(store, id ? { window: id } : {});
  const [kv, story, sweep, schema, memories] = await Promise.all([
    import("../kv"), import("../story"), import("../sweep"), import("../schema"), import("../memories"),
  ]);
  const w: Win = { name, data, host, kv, story, sweep, schema, memories, calls: 0, haltAt: 0, halted: false, leafMs, link: Promise.resolve() };
  host.beforeCall = async (call, key) => {
    w.calls++;
    // A slow link: each leaf takes its time, the leaves of a window one after the other.
    if (w.leafMs > 0 && call === "set" && schema.isLeaf(key)) {
      const mine = w.link.then(() => pause(w.leafMs));
      w.link = mine;
      await mine;
    }
  };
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
};

/** What `check` found besides the invariants. */
export type Checked = {
  /** The conversations whose memory reads past their story, and that story says what the memory
   *  owes it: a pass of the memory landed between the two writes of a cut. */
  owed: number;
};

/** Plays `steps` operations on three windows of one FakeStore, in an order the seed decides. Gives
 *  back what was confirmed (settled without an error), what has an unknown outcome, and the server. */
export async function storm(seed: number, steps: number): Promise<Result> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: START });
  steady(seed);
  const rng = prng(seed);
  const pick = <T>(list: T[]): T | undefined => (list.length ? list[Math.floor(rng() * list.length)] : undefined);
  const hex = (n: number) => Array.from({ length: n }, () => Math.floor(rng() * 16).toString(16)).join("");
  const text = (size: number) => (rng() < 0.15 ? "é".repeat(Math.floor(size / 2)) : "x".repeat(size));
  const store = new FakeStore();
  const raw = server(store);
  const ops: Op[] = [];
  const retries: Op[] = [];
  const faults: string[] = [];
  /** Released calls, which date the start and the end of each operation. */
  let seq = 0;
  /** Passes landed and operations settled, in the order they happened. */
  let events = 0;
  let started = 0;
  let running = 0;
  // Odd seeds play slow links, even ones fast links: each regime as it is, on half the seeds.
  const slow = seed % 2 === 1;
  const leafDraw = () => {
    if (!slow) return 0;
    const x = rng();
    return x < 0.4 ? 0 : x < 0.7 ? 1000 : x < 0.9 ? 3000 : 4 * MINUTE;
  };
  let born = 0;
  const byHost = new Map<FakeHost, Win>();
  const newWindow = async () => {
    // Named by the storm, not drawn at random: the host keeps the windows it saw closed, and the
    // same seed must leave the same store.
    const name = `w${++born}`;
    const w = await windowOn(store, name, leafDraw(), `win_${name}`);
    byHost.set(w.host, w);
    return w;
  };

  // The storage opened once, before the storm: two windows opening an empty storage at once is a
  // case this edition does not guard against.
  const first = await newWindow();
  await first.data.settings.get();
  store.hold = true;

  type Slot = { w: Win; op: Op | null; haltNow: boolean };
  const slots: Slot[] = [{ w: first, op: null, haltNow: false }];
  while (slots.length < 3) slots.push({ w: await newWindow(), op: null, haltNow: false });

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
    // It read the story with every change noted in it so far.
    const seen = story.edit_n ?? 0;
    store.apply("set", {
      key: `f/${id}`, value: { ...memory, summary: `P${k}`, position: at, rows: [...rows, { p: at, t: 0, k }], edits_seen: seen },
    });
    return true;
  };
  const pass = (rec: Op) => {
    const id = pick(raw.conversations());
    if (!id) return;
    rec.conv = id;
    if (passOn(id)) rec.landed = ++events;
  };
  let inside = 0;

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
        await data.characters.remove(a.id);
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
          id: hex(32), role: rng() < 0.5 ? "user" : "assistant", variants: [text(sizeDraw())], active_index: 0,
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
        await data.messages.update(message.id, { content: text(size) });
        return;
      }
      case "cut": {
        const id = pick(raw.conversations());
        if (!id) return;
        rec.conv = id;
        const got = await data.conversations.get(id);
        const messages = got.messages ?? [];
        if (messages.length < 2) return;
        const from = 1 + Math.floor(rng() * (messages.length - 1));
        rec.from = messages[from].position;
        // Half the time, a pass of another page lands between the cut's two steps: once the memory
        // is taken back, as the story's write leaves, before it lands. The story written then must
        // say what the memory owes it, which reads past it.
        const before = w.host.beforeCall;
        let landed = false;
        if (rng() < 0.5) {
          w.host.beforeCall = async (call, key) => {
            await before?.(call, key);
            if (!landed && call === "set" && key === `c/${id}`) landed = passOn(id);
          };
          w.host.afterCall = (call, key) => {
            if (!landed || call !== "set" || key !== `c/${id}`) return;
            w.host.afterCall = null;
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
          w.host.beforeCall = before;
          w.host.afterCall = null;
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
        await data.conversations.remove(a.conv);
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
    }
  }

  function startOp(slot: Slot): void {
    let rec: Op;
    const base = { window: slot.w.name, start: seq, end: null, status: "running" as const };
    if (retries.length && (started >= steps || rng() < 0.5)) {
      const again = retries.shift()!;
      rec = { ...base, id: ops.length, kind: again.kind, args: again.args, retryOf: again.id };
    } else {
      const partner = pick(slots.flatMap((s) => (s.op && PARTNER[s.op.kind] ? [PARTNER[s.op.kind]!] : [])));
      rec = { ...base, id: ops.length, kind: partner && rng() < 0.3 ? partner : drawKind(), args: {}, retryOf: null };
      started++;
    }
    ops.push(rec);
    running++;
    slot.op = rec;
    slot.w.haltAt = rng() < HALT ? slot.w.calls + 1 + Math.floor(rng() * 10) : 0;
    // A day goes by before a sweep, now and then: what was left behind is old enough to go.
    if (rec.kind === "sweep" && rng() < 1 / 3 && store.waiting.length === 0) vi.setSystemTime(Date.now() + 25 * HOUR);
    runOp(slot, rec).then(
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
      if (slot.op === rec) {
        rec.settled = ++events;
        rec.end = seq;
        slot.op = null;
        running--;
      }
    });
  }

  /** The window dies: nothing it sent is answered any more, and a new one takes its place. */
  async function halt(slot: Slot): Promise<void> {
    slot.w.host.halt();
    slot.w.halted = true;
    slot.haltNow = false;
    const rec = slot.op;
    if (rec) {
      rec.status = "unknown";
      rec.halted = true;
      rec.settled = ++events;
      rec.end = seq;
      running--;
      slot.op = null;
    }
    slot.w = await newWindow();
  }

  async function release(index: number): Promise<void> {
    seq++;
    const held = store.waiting[index];
    const w = byHost.get(held.window)!;
    const write = held.call === "set" || held.call === "delete";
    // A dead window's call still on its way lands, and nobody hears of it.
    if (w.halted) return store.release(index);
    const slot = slots.find((s) => s.w === w);
    if (w.haltAt && w.calls >= w.haltAt && slot?.op) {
      w.host.halt();
      // Stopped right after the call: a write may have landed or not.
      store.release(index, write && rng() < 0.5 ? undefined : { code: "transport" });
      return halt(slot);
    }
    const r = rng();
    if (r < LOST) {
      store.release(index, { code: "transport", applied: true } satisfies Fault);
      // A third of the time, the window dies a few calls after a write whose answer it lost.
      if (write && rng() < 1 / 3) w.haltAt = w.calls + 1 + Math.floor(rng() * 6);
      return;
    }
    if (r < 2 * LOST) return store.release(index, { code: "transport" });
    store.release(index);
  }

  let still = 0;
  for (;;) {
    await tick();
    await tick();
    for (const slot of slots) if (slot.haltNow) await halt(slot);
    const free = slots.filter((s) => s.op === null);
    const canStart = (started < steps || retries.length > 0) && free.length > 0;
    if (canStart && rng() < 0.25) {
      startOp(pick(free)!);
      continue;
    }
    if (store.waiting.length) {
      await release(Math.floor(rng() * store.waiting.length));
      still = 0;
      continue;
    }
    if (vi.getTimerCount() > 0) {
      vi.advanceTimersToNextTimer();
      still = 0;
      continue;
    }
    if (!canStart && running === 0) break;
    // Nothing waits, no timer runs, and an operation still does not end: it never will.
    if (!canStart && ++still > 1000) {
      faults.push(`stuck with ${ops.filter((o) => o.status === "running").map((o) => `op${o.id} ${o.kind}`).join(", ")}`);
      break;
    }
  }
  store.hold = false;
  for (const slot of slots) await slot.w.kv.idle();
  return {
    seed, store, faults, ops, inside,
    confirmed: ops.filter((o) => o.status === "confirmed"),
    unknown: ops.filter((o) => o.status === "unknown"),
  };
}

const kindOf = (error: unknown) => String((error as { kind?: unknown } | null)?.kind ?? (error as Error)?.message ?? error);

/** Invariants 1 to 5, 7 and 8, and those of the ways, the backdrops and the excerpts, from a fresh
 *  window. */
async function checkOnce(result: Result, label: string, owed: Set<string>, fail: (s: string) => void): Promise<void> {
  const { store } = result;
  const raw = server(store);
  const ops = [...result.confirmed, ...result.unknown].sort((x, y) => x.id - y.id);
  const confirmed = (o: Op) => o.status === "confirmed";
  const ended = (o: Op) => o.end ?? Infinity;
  const say = (s: string) => fail(`[${label}] ${s}`);

  for (const id of raw.conversations()) if (!raw.has(`f/${id}`)) say(`inv7 ${id.slice(0, 6)} is listed without its memory`);

  const w = await windowOn(store, `checker-${label}`, 0);
  const { data } = w;

  // 5, and the memory of 7: read in the server, before any read by the interface mends anything. A
  // memory may read past its story only where the story says what the memory owes it: a pass
  // landed between the two writes of a cut, and the next reader takes the memory back.
  for (const id of raw.conversations()) {
    const c = raw.value<Parameters<Modules["memories"]["memoryDue"]>[0] & { last_position: number }>(`c/${id}`);
    const f = raw.value(`f/${id}`) as Parameters<Modules["memories"]["memoryRoot"]>[0] | null;
    if (!c || !f || f.position <= Math.max(c.last_position, 0)) continue;
    if (w.memories.memoryDue(c, w.memories.memoryRoot(f))) owed.add(id);
    else say(`inv5 ${id.slice(0, 6)}: the memory reads to ${f.position}, past ${c.last_position}, and the story owes it nothing`);
  }

  // 1.
  const listed = await data.conversations.list();
  const lines = new Map(raw.items("c/").map((item) => [item.key.slice(2), item.metadata]));
  const opened = new Map<string, string[]>();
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
    // Its own picture is shown only where it has one, and the one it names is there. The check made
    // where the backdrop is written, against a picture another window took away since the request
    // looked, fails few seeds even with the pairs drawn to cross (2 under 1,000): its unit test in
    // conversations.test.ts holds it first.
    const fields = value as { backdrop?: unknown; wallpaper?: { media?: unknown } | null } | null;
    const picture = fields?.wallpaper?.media;
    if (fields?.backdrop === "image" && typeof picture !== "string") say(`backdrop ${l.id.slice(0, 6)} shows its own picture, and has none`);
    if (typeof picture === "string" && !raw.has(`media/${picture}`)) say(`backdrop ${l.id.slice(0, 6)}: its picture is gone`);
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
    const removers = ops.filter((x) => ended(x) > o.start && (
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
      else if (!allowed("card", creation?.card).includes(kept.text)) say(`inv3 card ${c.id.slice(0, 6)} keeps a card no single read gave it`);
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

/** Throws an error that names the seed if an invariant does not hold: once everything is settled,
 *  then again after a day and a sweep. Says how many conversations had a pass land inside a cut. */
export async function check(result: Result): Promise<Checked> {
  const errors: string[] = [...result.faults.map((f) => `[run] ${f}`)];
  const fail = (s: string) => errors.push(s);
  const owed = new Set<string>();
  await checkOnce(result, "first", owed, fail);
  vi.setSystemTime(Date.now() + 25 * HOUR);
  const sweeper = await windowOn(result.store, "sweeper", 0);
  await sweeper.sweep.sweep(await sweeper.sweep.serverNow());
  await sweeper.kv.idle();
  await checkOnce(result, "after", owed, fail);
  leftovers(result.store, fail);
  if (errors.length) throw new Error(`seed ${result.seed}:\n  ${errors.slice(0, 20).join("\n  ")}`);
  return { owed: owed.size };
}
