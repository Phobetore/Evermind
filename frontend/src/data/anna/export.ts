/** Everything a person keeps in this edition, read for an export file (docs/EXPORT-FORMAT.md): what the
 *  interface shows of it, and nothing it does not show, in lines that exportLines.ts makes.
 *
 *  A few personas, cards or conversations are read at a time, and nothing of one is kept here once its
 *  lines are given, however many there are. Read in passing (`kv.Reading`), they let what the page asks
 *  for go ahead. Nothing of the person's is written: only the name of the storage, the first time, and
 *  the mark the server's time is read from. */
import { EXPORT_FORMAT, EXPORT_VERSION, type ExportHeader, type ExportRecord } from "../exportFormat";
import type { ExportedConversation, ExportProgress, ExportReport } from "../types";
import { isId, wholeCard } from "./characters";
import { serverNow } from "./clock";
import {
  cardLine, conversationLine, factLines, fits, messageLines, moment, nameOf, personaLine, settingsLine, summaryLines, waysOf, writable,
} from "./exportLines";
import { Pictures, unreadable, type Picture } from "./exportPictures";
import * as kv from "./kv";
import { empty, readMemory, settledBeside, textsOf, type Line as SummaryText, type StoredMemory } from "./memories";
import type { PersonaRoot } from "./personas";
import { keys } from "./schema";
import type { App } from "./settings";
import * as story from "./story";
import * as turnRoot from "./turnRoot";

const kindOf = (error: unknown) => (error as { kind?: unknown } | null)?.kind;
const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);

/** What `work` reads, null for what is no longer there, or "unreadable": the rest of the export goes on
 *  without it, and says so. Anything else stops the export: a storage that gives no answer has lost
 *  nothing. */
async function unlessUnreadable<T>(work: () => Promise<T>): Promise<T | null | "unreadable"> {
  try {
    return await work();
  } catch (error) {
    if (kindOf(error) === "not_found") return null;
    if (unreadable(error)) return "unreadable";
    throw error;
  }
}

/** How many personas, cards or conversations are read at once. An export is mostly a wait for one
 *  answer after another, two to six in a row for each of them; no more than these, as what is read
 *  ahead is held until its turn comes. */
const AT_ONCE = 4;

/** Each item, in order, with what `read` gives of it, the next ones asked for ahead. */
async function* ahead<I, T>(items: readonly I[], read: (item: I) => Promise<T>): AsyncGenerator<[I, T]> {
  const going: Promise<T>[] = [];
  for (const [n, item] of items.entries()) {
    while (going.length < AT_ONCE && n + going.length < items.length) {
      const next = read(items[n + going.length]);
      // Told when its turn comes, and to nobody if the export ends before.
      next.catch(() => {});
      going.push(next);
    }
    yield [item, await going.shift()!];
  }
}

/** A storage that gives no answer, or asks to slow down, is waited for, as an export is minutes of reading
 *  and a phone loses its link for less: asked one small thing again and again, for five minutes with what
 *  `kv` tries by itself. Counted in tries: a phone that slept meanwhile has asked for nothing. */
const LOST_PAUSE_MS = 5_000;
const LOST_TRIES = 40;
/** How many times one thing is read again with nothing more of it coming, though the storage answers. */
const READ_AGAIN = 3;

const isLater = (error: unknown) => kindOf(error) === "network" || kindOf(error) === "rate_limited";

/** How long calls are left without an answer before it is said. */
const QUIET_S = 20;

/** Tells when the storage goes quiet: its calls hang, and are neither answered nor refused. Counted while
 *  one of them waits, and never while the page works on what came, which takes a slow phone long; and in
 *  seconds that were lived, as a phone that slept meanwhile has waited for nothing. */
export class Quiet {
  private waiting = 0;
  private seconds = 0;
  private said = false;
  private tick: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly tell: (quiet: boolean) => void, private readonly signal?: AbortSignal) {}

  /** Goes round a call to the storage. */
  readonly during = async <T>(call: Promise<T>): Promise<T> => {
    if (!this.waiting++) this.tick = setInterval(() => this.second(), 1_000);
    try {
      const got = await call;
      this.heard();
      return got;
    } catch (error) {
      // A refusal is an answer, but for the one that says there was none: that wait goes on as it is told.
      if (!isLater(error)) this.heard();
      throw error;
    } finally {
      if (!--this.waiting) this.rest();
    }
  };

  private second(): void {
    if (this.signal?.aborted) return this.rest();
    if (++this.seconds < QUIET_S || this.said) return;
    this.said = true;
    this.tell(true);
  }

  private rest(): void {
    clearInterval(this.tick);
    this.seconds = 0;
  }

  private heard(): void {
    this.seconds = 0;
    if (!this.said) return;
    this.said = false;
    this.tell(false);
  }
}

/** Gives the page its turn. By a message, as a page in the background has its timers held back to one
 *  a second, then one a minute. */
export const breath = () => new Promise<void>((resolve) => {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => {
    port1.close();
    resolve();
  };
  port2.postMessage(null);
});

/** A memory as it is exported: whole, with the text of each of its lines that has one, by `nameOf`.
 *  `lost`: part of it was not in the storage. */
type Remembered = { memory: StoredMemory; texts: Map<string, SummaryText>; lost: boolean };

/** The memory of a conversation as it is kept. What is missing is looked for once more, on a fresh
 *  read of its root: another window may have written it again meanwhile. */
async function remembered(id: string, asking: kv.Reading): Promise<Remembered> {
  for (let pass = 0; ; pass++) {
    const read = await unlessUnreadable(() => readMemory(id, asking));
    // Made with its conversation, and never left without: one that is not there was lost.
    if (!read || read === "unreadable") return { memory: empty(), texts: new Map(), lost: true };
    const found = await textsOf(id, read.memory.rows, undefined, asking);
    const texts = new Map([...found].map(([row, line]) => [nameOf(row), line]));
    const lost = read.lost || read.memory.rows.some((row) => !texts.has(nameOf(row)));
    if (!lost || pass === 1) return { memory: read.memory, texts, lost };
  }
}

/** The memory once it owes nothing to the story it was read with, as the next opening would leave it.
 *  Worked out from the two that were read, and not settled in the storage: what that gives back may
 *  hold a pass of another window, over messages the story read does not have. */
async function settled(id: string, was: Remembered, root: story.Story, asking: kv.Reading): Promise<Remembered> {
  const back = await settledBeside(id, was.memory, root, root.last_position, asking);
  if (!back) return was;
  const texts = new Map(was.texts);
  for (const row of back.memory.rows) {
    const line = row.k ? undefined : back.texts.get(row.p);
    if (line !== undefined) texts.set(nameOf(row), typeof line === "string" ? { text: line, own: "" } : line);
  }
  return { memory: back.memory, texts, lost: was.lost };
}

/** The first line of each part of a new export, but for its number. `signal` stops it at once, with its
 *  reason. */
export const header = (signal?: AbortSignal): Promise<Omit<ExportHeader, "part">> => kv.asked(() => naming(signal), { signal });

/** A storage too full to keep the name it is given has another at its next export: what comes from it
 *  then comes again, as a copy. */
async function naming(signal?: AbortSignal): Promise<Omit<ExportHeader, "part">> {
  let store = kv.id32();
  try {
    const done = await kv.update<App>(keys.settings, (app) => (app && !text(app.store) ? { ...app, store } : undefined), { signal });
    store = text(done.after?.store) ?? store;
  } catch (error) {
    if (kindOf(error) !== "storage_full") throw error;
  }
  return { format: EXPORT_FORMAT, version: EXPORT_VERSION, export: kv.id32(), store, edition: "anna", created_at: moment(await serverNow(signal)) };
}

/** Reads everything, and gives `take` the lines of an export in the order the format has them, each once
 *  the one before was taken; then tells what was read, and what could not be. `signal` stops it with its
 *  reason, as `take` stops it with its own, and a storage that gives no answer for minutes: nothing is
 *  asked for after. */
export async function collect(
  take: (line: ExportRecord) => unknown, onProgress: (at: ExportProgress) => void, signal?: AbortSignal,
): Promise<ExportReport> {
  // What is read ahead stops with the export, however it ends.
  const over = new AbortController();
  const stop = () => over.abort(signal?.reason);
  if (signal?.aborted) stop();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    return await reading(take, onProgress, over.signal);
  } finally {
    signal?.removeEventListener("abort", stop);
    over.abort();
  }
}

async function reading(
  take: (line: ExportRecord) => unknown, onProgress: (at: ExportProgress) => void, signal: AbortSignal,
): Promise<ExportReport> {
  const said: ExportReport = {
    counts: { settings: 0, image: 0, persona: 0, character: 0, conversation: 0, message: 0, fact: 0, summary: 0 },
    incomplete: { characters: [], conversations: [] }, unread: { personas: [], characters: [], conversations: [] },
    too_large: { characters: [], conversations: [], with_character: [] }, images_missing: 0, writing: [],
  };
  async function give(line: ExportRecord): Promise<void> {
    signal.throwIfAborted();
    said.counts[line.kind]++;
    await take(line.kind === "image" ? line : writable(line));
  }

  const at: ExportProgress = { done: 0, total: 0, stage: "listing" };
  const tell = (more: Partial<ExportProgress>) => {
    Object.assign(at, more);
    if (!signal.aborted) onProgress({ ...at });
  };
  const step = (stage: ExportProgress["stage"]) => tell({ stage, done: at.done + 1 });
  /** Whether it waits for a storage that refuses, and for one that says nothing: told as one wait. */
  const waits = { lost: false, quiet: false };
  const waiting = (more: Partial<typeof waits>) => {
    Object.assign(waits, more);
    const now = waits.lost || waits.quiet || undefined;
    if (now !== at.waiting) tell({ waiting: now });
  };
  const { during } = new Quiet((now) => waiting({ quiet: now }), signal);

  // The conversations before the cards: the card of one that is listed was made before it, and is then
  // in the listing that follows.
  const listed = async (prefix: string) =>
    (await kv.asked((gone) => kv.listKeys(prefix, gone, during), { signal }))
      .map((item) => ({ id: item.key.slice(prefix.length), metadata: item.metadata })).filter(({ id }) => isId(id));
  const conversations = await listed("c/");
  const [people, cards, writing, app] = await Promise.all([
    listed("per/"), listed("char/"), kv.asked((gone) => turnRoot.running(gone, during), { signal }),
    kv.read<App>(keys.settings, { signal, during, passing: new Map() }),
  ]);
  tell({ total: people.length + cards.length + conversations.length, stage: "personas" });

  /** The wait for the storage, one for all that is being read. */
  let back: Promise<void> | null = null;
  async function waited(): Promise<void> {
    waiting({ lost: true });
    try {
      for (let tries = 1; ; tries++) {
        await kv.asked(() => new Promise<void>((resolve) => setTimeout(resolve, LOST_PAUSE_MS)), { signal });
        try {
          await kv.listed(keys.settings, { signal });
          return;
        } catch (error) {
          if (signal.aborted) throw error;
          // Another refusal is an answer.
          if (!isLater(error)) return;
          if (tries === LOST_TRIES) throw error;
        }
      }
    } finally {
      back = null;
      waiting({ lost: false });
    }
  }
  /** Reads one thing, and again once the storage answers when it stopped answering: what was read of it
   *  is kept for it alone (`kv.Reading`), and only the rest is asked for. */
  async function patient<T>(read: (asking: kv.Reading) => Promise<T>): Promise<T> {
    const asking = { signal, during, passing: new Map<string, unknown>() };
    let had = 0;
    for (let left = READ_AGAIN; ; left--) {
      try {
        return await read(asking);
      } catch (error) {
        if (signal.aborted || !isLater(error)) throw error;
        if (asking.passing.size > had) {
          had = asking.passing.size;
          left = READ_AGAIN;
        }
        if (left === 0) throw error;
        await (back ??= waited());
      }
    }
  }

  const pictures = new Pictures();
  const pictured = async (picture: Picture) => {
    const id = await pictures.give(picture, give);
    said.images_missing = pictures.missing;
    return id;
  };

  const values = app?.value.values ?? {};
  const ways = waysOf(values);
  const offered = app?.value.default_persona ?? null;
  await give(settingsLine(values, ways, people.some(({ id }) => id === offered) ? offered : null));

  const personas = new Set<string>();
  for await (const [{ id }, read] of ahead(people, ({ id }) => unlessUnreadable(() => patient((from) =>
    pictures.with(from, async (asking) => (await kv.read<PersonaRoot>(keys.persona(id), asking))?.value ?? null, (root) => root.avatar))))) {
    if (read === "unreadable") said.unread.personas.push(id);
    else if (read) {
      personas.add(id);
      await give(personaLine(id, read.got, await pictured(read.picture)));
    }
    step("personas");
  }

  /** The cards of the file, with their names, and those that are too large for it. */
  const characters = new Map<string, string>();
  const tooLarge = new Map<string, string>();
  for await (const [{ id }, read] of ahead(cards, ({ id }) => unlessUnreadable(() => patient((from) =>
    pictures.with(from, (asking) => wholeCard(id, asking, { withFile: true }), ({ avatar }) => avatar))))) {
    if (read === "unreadable") said.unread.characters.push(id);
    else if (read) {
      const { card, file } = read.got;
      const line = await cardLine(id, card, file, read.picture.id);
      // Known before its picture is given, which would be in the file for nothing.
      if (!fits(line)) {
        said.too_large.characters.push({ id, name: line.name });
        tooLarge.set(id, line.name);
        pictures.leave(read.picture);
      } else {
        if (line.incomplete) said.incomplete.characters.push({ id, name: line.name });
        characters.set(id, line.name);
        await pictured(read.picture);
        await give(line);
      }
    }
    step("characters");
  }

  const readConversation = (id: string) => patient((from) => pictures.with(from, async (asking) => {
    // The memory before the story, as a pass reads it: every change it took into account is then in
    // the story read, and it tells no message the story lacks.
    const was = await remembered(id, asking);
    const got = await story.readWhole(id, asking);
    return got && { ...got, memory: await settled(id, was, got.story, asking) };
  }, (got) => got.story.wallpaper));
  /** The ids given to the messages and to the facts, of the whole file. */
  const used = { messages: new Set<string>(), facts: new Set<string>() };
  // Its title and its card, which its line in the listing names; one written without says them once read.
  const named = conversations.map(({ id, metadata }) => ({ id, title: text(metadata.title) ?? "", card: text(metadata.character_id) }));
  for await (const [{ id, title, card }, read] of ahead(named, async ({ id, card }) =>
    (card === null || characters.has(card) ? unlessUnreadable(() => readConversation(id)) : null))) {
    const character = card ?? (read && read !== "unreadable" ? read.got.story.character_id : "");
    const told = (title: string): ExportedConversation =>
      ({ id, title, character: characters.get(character) ?? tooLarge.get(character) ?? "" });
    // Its card is there, and is not in the file: a line of it would name what the file does not hold.
    if (read === "unreadable" || said.unread.characters.includes(character)) said.unread.conversations.push(told(title));
    else if (tooLarge.has(character)) said.too_large.with_character.push(told(title || (text(read?.got.story.title) ?? "")));
    else if (read && characters.has(character)) {
      const { story: root, messages, memory: { memory, texts, lost }, versionsLost } = read.got;
      const incomplete = read.got.incomplete || lost;
      const persona = root.persona_id !== null && personas.has(root.persona_id) ? root.persona_id : null;
      const line = conversationLine(
        id, root, memory, ways, { character, persona, wallpaper: read.picture.id }, { incomplete, versions_lost: versionsLost },
      );
      const under = [
        ...messageLines(id, messages, used.messages), ...factLines(id, memory.facts, used.facts), ...summaryLines(id, memory.rows, texts),
      ];
      // Known of all its lines before the first is given: a conversation is never there in part.
      if (!fits(line) || !under.every(fits)) {
        said.too_large.conversations.push(told(line.title));
        pictures.leave(read.picture);
      } else {
        if (incomplete) said.incomplete.conversations.push(told(line.title));
        if (writing.has(id)) said.writing.push(told(line.title));
        await pictured(read.picture);
        await give(line);
        for (const one of under) await give(one);
      }
    }
    step("conversations");
    await breath();
  }
  return said;
}
