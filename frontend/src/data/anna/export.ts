/** Everything a person keeps in this edition, read for an export file (docs/EXPORT-FORMAT.md): what the
 *  interface shows of it, and nothing it does not show, in lines that exportLines.ts makes.
 *
 *  A few personas, cards or conversations are read at a time, and nothing of one is kept here once its
 *  lines are given, however many there are. Read in passing (`kv.Reading`), they let what the page asks
 *  for go ahead. Nothing of the person's is written: only the name of the storage, the first time, and
 *  the mark the server's time is read from. */
import { EXPORT_FORMAT, EXPORT_VERSION, type ExportHeader, type ExportRecord } from "../exportFormat";
import { isId, wholeCard } from "./characters";
import { serverNow } from "./clock";
import {
  cardLine, conversationLine, factLines, messageLines, moment, nameOf, personaLine, settingsLine, summaryLines, waysOf, writable,
} from "./exportLines";
import { Pictures, unreadable, type Picture } from "./exportPictures";
import * as kv from "./kv";
import { empty, readMemory, settledBeside, textsOf, type Line as SummaryText, type StoredMemory } from "./memories";
import type { PersonaRoot } from "./personas";
import { keys } from "./schema";
import type { App } from "./settings";
import * as story from "./story";
import * as turnRoot from "./turnRoot";

/** How far the reading is: how many personas, cards and conversations are read, of how many. */
export type Progress = { done: number; total: number; stage: "personas" | "characters" | "conversations" };

/** What an export says of itself once everything is read. Each list is of ids. */
export type Collected = {
  /** The lines given, by kind. */
  counts: Record<ExportRecord["kind"], number>;
  /** In the file with what could be read of them. */
  incomplete: { characters: string[]; conversations: string[] };
  /** Not in the file: their root cannot be read, or that of their card. */
  unread: { personas: string[]; characters: string[]; conversations: string[] };
  /** Portraits and backdrops that were not in the storage: what had one has none in the file. */
  images_missing: number;
  /** In the file, but for the reply that was being written as the reading began. */
  writing: string[];
};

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

/** Gives the page its turn. By a message, as a page in the background has its timers held back to one
 *  a second, then one a minute. */
const breath = () => new Promise<void>((resolve) => {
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
    const found = await unlessUnreadable(() => textsOf(id, read.memory.rows, undefined, asking));
    const texts = new Map(found instanceof Map ? [...found].map(([row, line]) => [nameOf(row), line]) : []);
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

/** The first line of each part of a new export, but for its number. A storage too full to keep the
 *  name it is given has another at its next export: what comes from it then comes again, as a copy. */
export async function header(): Promise<Omit<ExportHeader, "part">> {
  let store = kv.id32();
  try {
    const done = await kv.update<App>(keys.settings, (app) => (app && !text(app.store) ? { ...app, store } : undefined));
    store = text(done.after?.store) ?? store;
  } catch (error) {
    if (kindOf(error) !== "storage_full") throw error;
  }
  return { format: EXPORT_FORMAT, version: EXPORT_VERSION, export: kv.id32(), store, edition: "anna", created_at: moment(await serverNow()) };
}

/** Reads everything, and gives `take` the lines of an export in the order the format has them, each once
 *  the one before was taken; then tells what was read, and what could not be. `signal` stops it with its
 *  reason, as `take` and a storage that gives no answer stop it with theirs: nothing is asked for after. */
export async function collect(
  take: (line: ExportRecord) => unknown, onProgress: (at: Progress) => void, signal?: AbortSignal,
): Promise<Collected> {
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
  take: (line: ExportRecord) => unknown, onProgress: (at: Progress) => void, signal: AbortSignal,
): Promise<Collected> {
  /** For one thing read: what it reads is kept for it alone. */
  const inPassing = (): kv.Reading => ({ signal, passing: new Map() });
  const said: Collected = {
    counts: { settings: 0, image: 0, persona: 0, character: 0, conversation: 0, message: 0, fact: 0, summary: 0 },
    incomplete: { characters: [], conversations: [] }, unread: { personas: [], characters: [], conversations: [] },
    images_missing: 0, writing: [],
  };
  async function give(line: ExportRecord): Promise<void> {
    signal.throwIfAborted();
    said.counts[line.kind]++;
    await take(line.kind === "image" ? line : writable(line));
  }

  // The conversations before the cards: the card of one that is listed was made before it, and is then
  // in the listing that follows.
  const listed = async (prefix: string) =>
    (await kv.asked((gone) => kv.listKeys(prefix, gone), { signal }))
      .map((item) => ({ id: item.key.slice(prefix.length), metadata: item.metadata })).filter(({ id }) => isId(id));
  const conversations = await listed("c/");
  const [people, cards, writing, app] = await Promise.all([
    listed("per/"), listed("char/"), kv.asked((gone) => turnRoot.running(gone), { signal }), kv.read<App>(keys.settings, inPassing()),
  ]);
  let done = 0;
  const step = (stage: Progress["stage"], by = 1) =>
    onProgress({ done: (done += by), total: people.length + cards.length + conversations.length, stage });
  step("personas", 0);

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
  for await (const [{ id }, read] of ahead(people, ({ id }) => unlessUnreadable(() =>
    pictures.with(inPassing(), async (asking) => (await kv.read<PersonaRoot>(keys.persona(id), asking))?.value ?? null, (root) => root.avatar)))) {
    if (read === "unreadable") said.unread.personas.push(id);
    else if (read) {
      personas.add(id);
      await give(personaLine(id, read.got, await pictured(read.picture)));
    }
    step("personas");
  }

  const characters = new Set<string>();
  for await (const [{ id }, read] of ahead(cards, ({ id }) => unlessUnreadable(() =>
    pictures.with(inPassing(), (asking) => wholeCard(id, asking, { withFile: true }), ({ avatar }) => avatar)))) {
    if (read === "unreadable") said.unread.characters.push(id);
    else if (read) {
      const { card, file } = read.got;
      const line = await cardLine(id, card, file, await pictured(read.picture));
      if (line.incomplete) said.incomplete.characters.push(id);
      characters.add(id);
      await give(line);
    }
    step("characters");
  }

  const readConversation = (id: string) => pictures.with(inPassing(), async (asking) => {
    // The memory before the story, as a pass reads it: every change it took into account is then in
    // the story read, and it tells no message the story lacks.
    const was = await remembered(id, asking);
    const got = await story.readWhole(id, asking);
    return got && { ...got, memory: await settled(id, was, got.story, asking) };
  }, (got) => got.story.wallpaper);
  /** The ids given to the messages and to the facts, of the whole file. */
  const used = { messages: new Set<string>(), facts: new Set<string>() };
  // The card of each, which its line in the listing names; one written without it says it once read.
  const named = conversations.map(({ id, metadata }) => ({ id, card: text(metadata.character_id) }));
  for await (const [{ id, card }, read] of ahead(named, async ({ id, card }) =>
    (card === null || characters.has(card) ? unlessUnreadable(() => readConversation(id)) : null))) {
    const character = card ?? (read && read !== "unreadable" ? read.got.story.character_id : "");
    // Its card is there, and cannot be read: a line of it would name what the file does not hold.
    if (read === "unreadable" || said.unread.characters.includes(character)) said.unread.conversations.push(id);
    else if (read && characters.has(character)) {
      const { story: root, messages, memory: { memory, texts, lost }, versionsLost } = read.got;
      const incomplete = read.got.incomplete || lost;
      if (incomplete) said.incomplete.conversations.push(id);
      if (writing.has(id)) said.writing.push(id);
      const persona = root.persona_id !== null && personas.has(root.persona_id) ? root.persona_id : null;
      const wallpaper = await pictured(read.picture);
      await give(conversationLine(id, root, memory, ways, { character, persona, wallpaper }, { incomplete, versions_lost: versionsLost }));
      for (const line of messageLines(id, messages, used.messages)) await give(line);
      for (const line of factLines(id, memory.facts, used.facts)) await give(line);
      for (const line of summaryLines(id, memory.rows, texts)) await give(line);
    }
    step("conversations");
    await breath();
  }
  return said;
}
