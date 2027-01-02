/** Conversations as the interface asks for them. A conversation is its story (`c/{id}`, story.ts)
 *  and its memory (`f/{id}`, memories.ts), always made together, the memory first so that a
 *  conversation never lacks one, and read with its card, which it does not outlive. */
import type { Conversation, ConversationFound, Message, PlayOverrides } from "@/types";
import { CLEARED_BACKDROP, backdropWrites, newPicture, noWallpaper, type BackdropFields, type BackdropRow } from "@/engine/backdrop";
import { branchTitle, openingGreetings, openingVariant, type GreetingCard } from "@/engine/chat";
import { unansweredMeta } from "@/engine/service";
import { codePoints, pyStrip } from "@/engine/text";
import { oneLineTitle } from "@/lib/oneLineText";
import type { DataSource } from "../contract";
import { DataError } from "../errors";
import type { Asking, ConversationInput, ConversationPatch } from "../types";
import { alive, isId, oneOf, shownCard, stamp, textField, withGreetings, type CardRoot } from "./characters";
import { checkWritable, lengthWithin, refused, shareField, wholeNumber } from "./input";
import { now } from "./host";
import * as kv from "./kv";
import * as media from "./media";
import { branched, empty, memoryRoot, readMemory, seed, settle, summarySaved, type StoredMemory, type Texts } from "./memories";
import { memoryState } from "./pass";
import { outlook } from "./forecast";
import * as turnRoot from "./turnRoot";
import { keys } from "./schema";
import { search as searched } from "./search";
import { forget as forgetName } from "./spendStore";
import { letGo } from "./spentHere";
import * as story from "./story";
import { stopBeforeRemoving } from "./turns";
import { chosen, offered, overridesField, overridesKept } from "./ways";

const NOT_FOUND = {
  conversation: "Conversation not found.", character: "Character not found.", message: "Message not found.",
  persona: "Persona not found.",
} as const;

const notFound = (resource: keyof typeof NOT_FOUND) =>
  new DataError(NOT_FOUND[resource], { kind: "not_found", resource, status: 404 });

/** How late a record may follow the memory it goes with: the sweep takes nothing younger than a
 *  day, so a record written within this never names leaves it has taken. */
const TWENTY_MINUTES = 20 * 60_000;

/** Thrown by the guard of a creation or a branch that took too long: nothing else throws it. */
class TooSlow extends Error {}

/** The card of each conversation this page has listed, so that opening one reads its card at the
 *  same time as its record. */
const cardOf = new Map<string, string>();

/** The lines of the list, from a fresh listing, never from what this page last saw. */
async function lines(gone?: () => boolean) {
  const got = await story.lines(gone);
  for (const line of got) cardOf.set(line.id, line.character_id);
  return got;
}

/** What is asked for again under a client_id it was already asked for under, while the first is
 *  still on its way, is the first. */
const inFlight = new Map<string, Promise<Conversation>>();

function once(clientId: string | undefined, make: () => Promise<Conversation>): Promise<Conversation> {
  if (clientId === undefined) return make();
  const going = inFlight.get(clientId);
  if (going) return going;
  const started: Promise<Conversation> = make().finally(() => {
    if (inFlight.get(clientId) === started) inFlight.delete(clientId);
  });
  inFlight.set(clientId, started);
  return started;
}

/** The conversation made before under this client_id, from a fresh listing. */
async function madeBefore(clientId: string | undefined): Promise<string | null> {
  if (clientId === undefined) return null;
  return (await lines()).find((line) => line.client_id === clientId)?.id ?? null;
}

/** The card, unless it is gone or marked for deletion. */
async function liveCard(id: string, asking?: Asking): Promise<CardRoot | null> {
  if (!isId(id)) return null;
  const got = await kv.read<CardRoot>(keys.character(id), asking);
  return got && alive(got.value) ? got.value : null;
}

/** Whether that persona is there, by a listing. */
const personaThere = async (id: string, asking?: Asking): Promise<boolean> =>
  isId(id) && (await kv.listed(keys.persona(id), asking)) !== null;

const textOf = (value: unknown) => (typeof value === "string" ? value : "");

/** What a conversation says of its AI until this edition keeps one: the host's model is not
 *  chosen here. Provisional: the platform's models replace it, and refuse no more what
 *  `notKept` refuses. */
const notKeptYet = {
  model_id: null,
  model_lost: null,
} as const;

/** Asking to change what this edition does not keep yet is refused by name, never dropped. */
function notKept(changes: object): void {
  const asks = changes as Record<string, unknown>;
  const given = (name: string) => asks[name] !== undefined && asks[name] !== null;
  if (["model_id", "model_lost_seen"].some(given)) throw new DataError("Not in this build yet.", { kind: "unavailable" });
}

/** What the rules of the backdrop (`engine/backdrop.ts`) read of a conversation. */
const rowOf = (fields: story.Fields): BackdropRow => ({
  ...story.backdropOf(fields),
  wallpaper_path: fields.wallpaper?.media ?? "",
  wallpaper_opacity: fields.wallpaper_opacity,
});

const noPicture = () => new DataError("No wallpaper to show.", { kind: "no_wallpaper", status: 409 });

/** The fields once a request has changed the backdrop. A root from before backdrops has the one it
 *  is read with written out, so that every root written since holds both fields. */
function withBackdrop(fields: story.Fields, asked: BackdropFields): story.Fields {
  const row = rowOf(fields);
  if (noWallpaper(row, asked)) throw noPicture();
  const writes = backdropWrites(row, asked);
  return {
    ...fields,
    backdrop: writes.backdrop ?? row.backdrop,
    backdrop_strength: writes.backdrop_strength !== undefined ? writes.backdrop_strength : row.backdrop_strength,
    // Written only as a number: the rule never writes a null opacity.
    ...(typeof writes.wallpaper_opacity === "number" ? { wallpaper_opacity: writes.wallpaper_opacity } : {}),
  };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A read's messages, with only the newest reply naming the facts it was sent with: each keeps
 *  them, for the one before to say its own once a cut takes the newest, but the page reads no
 *  other, and on every reply of a long story they would weigh on each read. */
export function factsNamedByTheNewestOnly(messages: Message[]): Message[] {
  const newest = messages.findLast((m) => m.role === "assistant");
  return messages.map((m) => {
    const context = m.meta?.context;
    if (m === newest || !isObject(context) || !("fact_ids" in context)) return m;
    const { fact_ids: dropped, ...rest } = context;
    void dropped;
    return { ...m, meta: { ...m.meta, context: rest } };
  });
}

/** The record, its memory and its card at once when this page knows which card it is; the card
 *  as soon as the record says so otherwise. A card gone, or marked, is a conversation not there. */
async function opened(id: string, withMessages: boolean, asking?: Asking): Promise<Conversation> {
  if (!isId(id)) throw notFound("conversation");
  const known = cardOf.get(id);
  const [got, memory, early] = await Promise.all([
    withMessages
      ? story.read(id, asking)
      : story.head(id, asking).then((head) => head && { ...head, messages: undefined, incomplete: false }),
    kv.read<StoredMemory>(keys.memory(id), asking),
    known ? liveCard(known, asking) : Promise.resolve(null),
  ]);
  if (!got) throw notFound("conversation");
  const root = got.story;
  cardOf.set(id, root.character_id);
  const card = known === root.character_id ? early : await liveCard(root.character_id, asking);
  if (!card) throw notFound("conversation");
  const persona = root.persona_id;
  // Under the same Asking as the first reads: a slow image keeps the call no longer than `within`.
  const [character, wallpaperUrl, played] = await Promise.all([
    shownCard(card, { whole: true, asking }),
    root.wallpaper ? media.whole(root.wallpaper.media, asking) : Promise.resolve(null),
    persona !== null ? personaThere(persona, asking) : Promise.resolve(false),
  ]);
  const remembered = memory ? memoryRoot(memory.value) : null;
  // A memory that read past what a cut left, or one missing, or one that owes its story what
  // changed since it read it, is mended for the next reader.
  kv.later(() => settle(id, root.last_position, root, remembered));
  const state = await memoryState(remembered);
  const opacity = typeof root.wallpaper_opacity === "number" ? root.wallpaper_opacity : 0.25;
  const out: Conversation = {
    id,
    character_id: root.character_id,
    // A persona deleted since leaves the conversation with none.
    persona_id: played ? persona : null,
    ...notKeptYet,
    ...story.wayOf(root),
    ...story.backdropOf(root),
    title: textOf(root.title),
    summary: textOf(remembered?.summary),
    author_note: textOf(root.author_note),
    memory_running: state.running,
    memory_operation: state.operation,
    memory_error: state.error,
    wallpaper_url: wallpaperUrl,
    wallpaper_opacity: opacity,
    forked_from: root.forked_from ?? null,
    revision: got.revision,
    created_at: textOf(root.created_at),
    updated_at: textOf(root.updated_at),
    character,
  };
  if (got.messages) out.messages = factsNamedByTheNewestOnly(got.messages);
  if (got.incomplete) out.incomplete = true;
  return out;
}

/** The moment the list places a conversation by and shows: its last message, or its last change
 *  when it has none, and a reply written again or carried on since; never before it was made, as a
 *  branch's copied messages are. A change of its fields does not move up one with messages. */
export function activeAt(c: Pick<story.Line, "created_at" | "updated_at" | "last_message_at" | "rewritten_at">): string {
  const moments = [textOf(c.last_message_at ?? c.updated_at), textOf(c.created_at), textOf(c.rewritten_at)];
  return moments.reduce((newest, moment) => (moment > newest ? moment : newest));
}

/** Newest first by that moment, as the server's ORDER BY. */
export function conversationOrder(a: Pick<Conversation, "active_at">, b: Pick<Conversation, "active_at">): number {
  const [x, y] = [textOf(a.active_at), textOf(b.active_at)];
  return x < y ? 1 : x > y ? -1 : 0;
}

/** The line of every conversation whose card is there, in the order of the list, and those cards: two
 *  listings, and the cards changed since this page last read them. */
async function inOrder(asking?: Asking, gone?: () => boolean) {
  const [rows, cards] = await Promise.all([lines(gone), kv.readAll<CardRoot>("char/", asking)]);
  const live = new Map(cards.filter((item) => alive(item.value)).map((item) => [item.key.slice("char/".length), item.value]));
  return {
    live,
    rows: rows.filter((row) => live.has(row.character_id)).map((row) => ({ ...row, active_at: activeAt(row) })).sort(conversationOrder),
  };
}

/** The conversations one of whose messages holds the words, as the server's `search` finds them. */
async function search(text: string, asking?: Asking): Promise<ConversationFound[]> {
  const words = pyStrip(text);
  if (codePoints(words) < 2) return [];
  return kv.asked(async (gone) => {
    const { rows } = await inOrder(asking, gone);
    return searched(rows, words, gone);
  }, asking);
}

/** Four listings, and the cards changed since this page last read them: what a row says of its
 *  conversation and of its memory is in the line of each, so that neither is read. */
async function list(query?: { character_id?: string }): Promise<Conversation[]> {
  const [{ rows, live }, personas, memories] = await Promise.all([inOrder(), kv.listKeys("per/"), kv.listKeys("f/")]);
  const there = new Set(personas.map((item) => item.key.slice("per/".length)));
  const counted = new Map(memories.map((item) => [item.key.slice("f/".length), item.metadata.fact_count]));
  const shown = new Map<string, Promise<Conversation["character"]>>();
  return Promise.all(rows
    .filter((row) => !query?.character_id || row.character_id === query.character_id)
    .map(async (row): Promise<Conversation> => {
      if (!shown.has(row.character_id)) shown.set(row.character_id, shownCard(live.get(row.character_id)!, { whole: false }));
      const facts = counted.get(row.id);
      return {
        id: row.id,
        character_id: row.character_id,
        persona_id: row.persona_id !== null && there.has(row.persona_id) ? row.persona_id : null,
        ...notKeptYet,
        ...story.wayOf(row),
        backdrop: row.backdrop,
        backdrop_strength: row.backdrop_strength,
        title: textOf(row.title),
        // Nobody reads the summary on a list: it would be one more read per conversation.
        summary: "",
        forked_from: row.forked_from ?? null,
        created_at: textOf(row.created_at),
        updated_at: textOf(row.updated_at),
        message_count: row.message_count,
        // Left out for a memory not written since its line says it, rather than read for it.
        ...(typeof facts === "number" ? { fact_count: facts } : {}),
        last_message_at: row.last_message_at ?? null,
        active_at: row.active_at,
        character: await shown.get(row.character_id),
      };
    }));
}

/** The persona of that id as a prompt reads it, if it is there. */
async function personaOf(id: string | null): Promise<{ id: string; name: string; description: string } | null> {
  if (id === null || !isId(id)) return null;
  const got = await kv.read<{ name?: unknown; description?: unknown }>(keys.persona(id));
  return got ? { id, name: textOf(got.value.name), description: textOf(got.value.description) } : null;
}

/** The persona given if it is there, else the default if it is there, else none. */
async function personaFor(given: string | null): Promise<{ id: string; name: string } | null> {
  const found = await personaOf(given);
  if (found) return found;
  const app = await kv.read<{ default_persona: string | null }>(keys.settings);
  return personaOf(app?.value.default_persona ?? null);
}

/** The first message of conversation `convoId`, as the server makes it (`openingGreetings`): one
 *  message at position 0, or none. Every greeting is one of its versions: those it cannot hold go
 *  apart as it is kept, and none is left out. It shows the one of the card's opening `opening`,
 *  shown when the conversation was started (`openingVariant`). One that a message could not hold
 *  alone refuses the conversation, before anything is written. */
function greetingOf(
  card: CardRoot, personaName: string | null, now: string, convoId: string, opening: number,
): story.StoredMessage[] {
  const texts = (value: unknown) => (Array.isArray(value) ? value.filter((text) => typeof text === "string") : []);
  const opens: GreetingCard = {
    name: textOf(card.name), nickname: textOf(card.nickname), card_rules: card.card_rules === 2 ? 2 : 1,
    greeting: typeof card.greeting === "string" ? card.greeting : null, alternate_greetings: texts(card.alternate_greetings),
  };
  const variants = openingGreetings(opens, personaName, convoId);
  if (!variants.length) return [];
  const id = kv.id32();
  const made = (variants: string[], shown: number): story.StoredMessage => ({
    id, role: "assistant", variants, active_index: shown, position: 0, meta: { greeting: true }, created_at: now,
  });
  if (!variants.every((text) => story.storable(made([text], 0)))) {
    throw new DataError("Too large to be kept.", { kind: "value_too_large", resource: "message" });
  }
  return [made(variants, openingVariant(opens, personaName, convoId, opening))];
}

/** A memory and a turn root written for a record that did not follow them: nothing names them.
 *  One whose deletion fails is the sweep's to take. */
async function forget(id: string): Promise<void> {
  try {
    await Promise.all([kv.remove(keys.memory(id)), kv.remove(keys.turn(id))]);
    const under = [...(await kv.listKeys(`fs/${id}/`)), ...(await kv.listKeys(`ff/${id}/`))];
    await kv.inBatches(under.map((item) => () => kv.remove(item.key)));
  } catch {
    // For the sweep.
  }
}

/** A new conversation, its memory first, then its record, under a new id. `since`: from
 *  when its twenty minutes count, the start or the write of the memory. A record that would come
 *  later than that is not written: the memory goes, and it starts again once under another id; the
 *  second time, the link is too slow, and nothing is left. */
async function born(
  memoryOf: () => Promise<{ memory: StoredMemory; texts: Texts }>,
  write: (id: string, guard: () => void) => Promise<unknown>,
  since: "start" | "memory",
): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    let from = now();
    const { memory, texts } = await memoryOf();
    const id = kv.id32();
    // The root of its turns with its memory: a conversation never lacks either.
    await Promise.all([seed(id, memory, texts), turnRoot.seed(id)]);
    if (since === "memory") from = now();
    const guard = () => {
      const age = now() - from;
      // A clock set back makes nothing younger.
      if (age > TWENTY_MINUTES || age < 0) throw new TooSlow();
    };
    try {
      await write(id, guard);
      return id;
    } catch (error) {
      if (error instanceof TooSlow) {
        await forget(id);
        if (attempt === 2) throw new DataError("The link is too slow to send this.", { kind: "network" });
        continue;
      }
      // Refused for a known reason, the record was not written. With no answer, it may have been:
      // the memory stays with it.
      if (!(error instanceof DataError) || error.kind !== "network") await forget(id);
      throw error;
    }
  }
}

/** `client_id` as `ConversationIn` and `BranchIn` take it (`Field(min_length=1, max_length=64)`):
 *  an empty one would be a key shared by every call that sends one. */
function checkClientId(clientId: string | undefined): void {
  if (clientId === undefined) return;
  lengthWithin(textField(clientId), 1, 64);
}

/** A new conversation's request, checked as `ConversationIn` checks it: a card, and a persona, a
 *  way and a client_id that are texts, and an opening that is a whole number, when they are given. */
export function checkedStart(input: unknown): ConversationInput {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw refused("Input should be a valid dictionary");
  checkWritable(input);
  notKept(input);
  const asked = input as Record<string, unknown>;
  // One left out is refused as no text, as a 422 all the same.
  textField(asked.character_id);
  for (const name of ["persona_id", "play_style"]) if (asked[name] !== undefined && asked[name] !== null) textField(asked[name]);
  checkClientId((asked.client_id ?? undefined) as string | undefined);
  if (asked.opening !== undefined && asked.opening !== null) {
    if (typeof asked.opening !== "number") throw refused("Input should be a valid integer");
    wholeNumber(asked.opening);
  }
  return input as ConversationInput;
}

async function create(input: ConversationInput): Promise<Conversation> {
  checkedStart(input);
  const clientId = input.client_id ?? undefined;
  return once(clientId, async () => {
    const before = await madeBefore(clientId);
    if (before) return opened(before, true);
    const characterId = input.character_id;
    // Its greetings, from their slices when the card keeps them there. A slice missing has the card
    // read again, once: another window may have saved them anew and deleted the old ones. Still
    // missing, nothing is opened: a story would start without its greetings, and never say so.
    let card: CardRoot | null = null;
    for (let pass = 0; pass < 2 && !card; pass++) {
      const live = await liveCard(characterId);
      if (!live) throw notFound("character");
      card = await withGreetings(characterId, live);
    }
    if (!card) throw new DataError("The greetings of this card cannot be read.", { kind: "schema", resource: "character" });
    const persona = await personaFor(input.persona_id ?? null);
    // Kept for good: a way offered later does not change how this one plays.
    const playStyle = await offered(input.play_style);
    const now = stamp();
    const fields: story.Fields = {
      character_id: characterId, persona_id: persona?.id ?? null, title: "", author_note: "", model: null,
      client_id: clientId ?? null, forked_from: null, wallpaper: null, wallpaper_opacity: 0.25,
      backdrop: "auto", backdrop_strength: null, play_style: playStyle, play_overrides: null,
      created_at: now, updated_at: now,
    };
    const id = await born(
      async () => ({ memory: empty(), texts: new Map() }),
      // Made once its id is drawn: the server draws the greeting's choices from it.
      (id, guard) => story.create(id, fields, greetingOf(card, persona?.name ?? null, now, id, input.opening ?? 0), guard),
      "memory",
    );
    // Deleted while it was made: it does not outlive its card.
    if (!(await liveCard(characterId))) {
      await story.removeStory(id);
      throw notFound("character");
    }
    cardOf.set(id, characterId);
    return opened(id, true);
  });
}

/** The titles a branch of `source` is numbered among: up `forked_from` to the conversation its story
 *  began as, or to its id where it was deleted since, then those of every branch made from it, and
 *  from those. */
export function storyTitles(rows: readonly Pick<{ id: string } & story.Line, "id" | "title" | "forked_from">[], source: string): string[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const seen = new Set<string>();
  let root = source;
  for (let up = byId.get(root)?.forked_from; up && !seen.has(up); up = byId.get(root)?.forked_from) {
    seen.add(root);
    root = up;
  }
  const told = new Set([root]);
  // A row may come before the one it was made from: looked through again until none is added.
  for (let before = -1; before !== told.size;) {
    before = told.size;
    for (const row of rows) if (row.forked_from && told.has(row.forked_from)) told.add(row.id);
  }
  return rows.filter((row) => told.has(row.id)).map((row) => textOf(row.title));
}

/** A message's meta in a branch, as the server's `_meta_for_branch` leaves it: nothing was sent
 *  there, so nothing waits for a reply, but the person's message a branch ends on (`endsOnTheirs`),
 *  whose reply waits for them to ask for it: no failure. The facts a reply was sent with are named
 *  by their copies, and one with no copy, merged away since, no more. */
export function branchMeta(
  meta: Record<string, unknown>, copies: ReadonlyMap<string, string>, endsOnTheirs: boolean,
): Record<string, unknown> {
  const out = unansweredMeta(meta, endsOnTheirs ? { kind: "branch_end" } : null);
  delete out.client_id;
  const context = out.context;
  if (isObject(context) && Array.isArray(context.fact_ids)) {
    const named = context.fact_ids.flatMap((id: unknown) => (typeof id === "string" && copies.has(id) ? [copies.get(id)!] : []));
    out.context = { ...context, fact_ids: named };
  }
  return out;
}

/** The lock the windows of a browser share while one writes a branch, and how long one waits for it. */
const BRANCH_LOCK = "evermind-anna-branch";
const BRANCH_WAIT_MS = 10_000;

/** `write`, while no other window of this browser writes a branch. Past the wait, or in a browser that
 *  lends no such lock to this frame, it is written all the same. */
async function aloneInBrowser<T>(write: () => Promise<T>): Promise<T> {
  const under: { written?: Promise<T> } = {};
  try {
    await (globalThis.navigator as Partial<Navigator> | undefined)?.locks?.request(
      BRANCH_LOCK, { signal: AbortSignal.timeout(BRANCH_WAIT_MS) }, () => (under.written = write()).catch(() => {}),
    );
  } catch {
    // Not lent, or not in time.
  }
  return under.written ?? write();
}

/** The last branch of this page being written, or written. */
let lastBranch: Promise<unknown> = Promise.resolve();

/** Writes the branches of this page one after the other, and of the other windows of its browser, each
 *  once the titles were listed with the one before among them: two asked for together are not given
 *  the same number. */
function afterTheLastBranch<T>(write: () => Promise<T>): Promise<T> {
  const mine = lastBranch.then(() => aloneInBrowser(write));
  lastBranch = mine.catch(() => {});
  return mine;
}

/** The title of a branch of `source`, numbered among the titles of its story as they are now. A
 *  conversation without a title gives its branch none, and nothing is listed for it. */
async function titleOfBranch(title: string, source: string): Promise<string> {
  return branchTitle(title, []) === "" ? "" : branchTitle(title, storyTitles(await lines(), source));
}

/** Asked for again under the same client_id, it is the branch made the first time. */
export async function branch(messageId: string, clientId?: string): Promise<Conversation> {
  checkWritable(clientId ?? "");
  checkClientId(clientId);
  return once(clientId, async () => {
    const before = await madeBefore(clientId);
    if (before) return opened(before, true);
    const { conversationId: source, position } = await story.locate(messageId);
    // The memory before the story, as a pass reads it: every change the memory took into account
    // is then in the story read, and what it still owes that story is settled on the copy.
    const memory = await readMemory(source);
    // Read fresh: another window may have cut the story, and given the position to another message.
    // Every version of each message, those kept apart too: the branch keeps them under names of its
    // own, as a leaf never has two owners.
    const got = await story.readWhole(source, undefined, { upTo: position });
    const at = got?.messages.find((m) => m.position === position);
    if (!got || at?.id !== messageId) throw notFound("message");
    const upTo = got.messages.filter((m) => m.position <= position);
    // A page missing under it: copied, the messages would take positions the memory does not know.
    if (upTo.length !== position + 1) throw notFound("message");
    // A version missing under it, as a page: copied, it would be lost for good, and the branch
    // would not say so.
    if (got.versionsLost) throw notFound("message");
    const messagesWith = (copies: Map<string, string>) => upTo.map((m): story.StoredMessage => ({
      ...m, id: kv.id32(), meta: branchMeta(m.meta ?? {}, copies, m.position === position && m.role === "user"),
    }));
    const root = got.story;
    // Its own copy of the backdrop: the source's goes with the source. Gone already, there is none.
    const backdrop = root.wallpaper ? await media.copyOf(root.wallpaper) : null;
    // The same scene carried on differently: what it shows behind its text, and how strongly. A
    // picture that could not be copied leaves the branch on the character's, as one removed does.
    const shown = story.backdropOf(root);
    const now = stamp();
    const fields: story.Fields = {
      character_id: root.character_id, persona_id: root.persona_id, title: "", author_note: textOf(root.author_note),
      model: root.model, client_id: clientId ?? null, forked_from: source, wallpaper: null,
      wallpaper_opacity: root.wallpaper_opacity,
      ...(shown.backdrop === "image" && !backdrop ? CLEARED_BACKDROP : shown),
      // The same scene carried on the same way, with what it adjusted of it.
      ...story.wayOf(root),
      created_at: now, updated_at: now,
    };
    // Each try of `born` copies the facts again, under new ids: the messages name the last copies.
    let copies = new Map<string, string>();
    const id = await born(
      async () => {
        const made = await branched(source, position, memory?.memory ?? null, root);
        copies = made.copies;
        return made;
      },
      (id, guard) => afterTheLastBranch(async () =>
        story.create(id, { ...fields, title: await titleOfBranch(textOf(root.title), source) }, messagesWith(copies), guard, backdrop)),
      "start",
    );
    // Deleted while it was made: it does not outlive its card.
    if (!(await liveCard(root.character_id))) {
      await story.removeStory(id);
      throw notFound("message");
    }
    cardOf.set(id, root.character_id);
    return opened(id, true);
  });
}

/** `ConversationPatch`, checked as pydantic checks it: only what is given. A null says nothing of
 *  a text or of the way; of the persona it says none; of the backdrop, and of the adjustments, it is
 *  kept as sent, since their rules tell a null sent from a key left out, as the server's do. */
function checked(changes: ConversationPatch): { patch: ConversationPatch; backdrop: BackdropFields; way: Way } {
  const given = (value: unknown) => value !== undefined && value !== null;
  const patch: ConversationPatch = {};
  for (const name of ["title", "summary", "summary_was", "author_note"] as const) {
    if (given(changes[name])) patch[name] = textField(changes[name]);
  }
  // As the server's `Title`: on one line, cut rather than refused past the bound of a name.
  if (patch.title !== undefined) patch.title = oneLineTitle(patch.title);
  if (changes.persona_id !== undefined) patch.persona_id = changes.persona_id === null ? null : textField(changes.persona_id);
  const backdrop: BackdropFields = {};
  if (given(changes.backdrop)) backdrop.backdrop = oneOf(changes.backdrop, ["auto", "none", "image"] as const);
  for (const name of ["backdrop_strength", "wallpaper_opacity"] as const) {
    const value: unknown = changes[name];
    if (value === null) backdrop[name] = null;
    else if (value !== undefined) backdrop[name] = shareField(value);
  }
  const way: Way = {};
  if (given(changes.play_style)) way.play_style = textField(changes.play_style);
  if (changes.play_overrides !== undefined) way.play_overrides = overridesField(changes.play_overrides);
  return { patch, backdrop, way };
}

/** What a patch asks of the way: another way, which starts from it whole, or adjustments. */
type Way = { play_style?: string; play_overrides?: PlayOverrides | null };

/** The way the fields play once the patch is applied, read where it is written, so that a way
 *  removed meanwhile is not chosen; adjustments sent with another way apply to it. */
async function withWay(fields: story.Fields, asked: Way): Promise<story.Fields> {
  if (asked.play_style === undefined && asked.play_overrides === undefined) return fields;
  const playStyle = asked.play_style === undefined ? story.wayOf(fields).play_style : (await chosen(asked.play_style)).id;
  return { ...fields, play_style: playStyle, play_overrides: await overridesKept(asked.play_overrides ?? null, playStyle) };
}

/** A conversation's change, checked as `ConversationPatch` checks it. */
export function checkedPatch(changes: unknown): ReturnType<typeof checked> {
  checkWritable(changes);
  notKept(changes as object);
  return checked(changes as ConversationPatch);
}

async function update(id: string, changes: ConversationPatch): Promise<Conversation> {
  if (!isId(id)) throw notFound("conversation");
  const { patch, backdrop: asked, way } = checkedPatch(changes);
  const others = Object.keys(patch).some((name) => name !== "summary" && name !== "summary_was")
    || Object.keys(asked).length > 0 || Object.keys(way).length > 0;
  // Before anything else in the request is written, as the server checks it; again where it writes.
  if (asked.backdrop === "image") {
    const head = await story.head(id);
    if (!head) throw notFound("conversation");
    if (noWallpaper(rowOf(head.story), asked)) throw noPicture();
  }
  const persona = patch.persona_id;
  if (typeof persona === "string" && !(await personaThere(persona))) {
    throw notFound((await kv.exists(keys.story(id))) ? "persona" : "conversation");
  }
  let unsaved: unknown = null;
  if (patch.summary !== undefined) {
    try {
      await summarySaved(id, { summary: patch.summary, summary_was: patch.summary_was ?? null });
    } catch (error) {
      // A summary not saved moves no date; the other fields go on, and the refusal is told after.
      if (!others) throw error;
      unsaved = error;
    }
  }
  const now = stamp();
  // The AI is the platform's to choose: it is not kept here. The date moves in every case.
  await story.patch(id, async (fields) => {
    const shown = withBackdrop(fields, asked);
    // Again where it is written, so that a persona deleted meanwhile is not chosen.
    if (typeof persona === "string" && !(await personaThere(persona))) throw notFound("persona");
    return {
      ...(await withWay(shown, way)),
      ...(persona !== undefined ? { persona_id: persona } : {}),
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.author_note !== undefined ? { author_note: patch.author_note } : {}),
      updated_at: now,
    };
  });
  if (unsaved !== null) throw unsaved;
  return opened(id, false);
}

/** The root goes, which is the moment of the deletion; the rest goes after, by `kv.later`. Its calls stay in
 *  Spending under its title, taken away first when it is asked to be: were that to fail, nothing would go. */
async function remove(id: string, options?: { forgetName?: boolean }): Promise<void> {
  if (!isId(id)) throw notFound("conversation");
  // A reply being written ends first: nothing of it comes back once the story is gone.
  await stopBeforeRemoving(id);
  if (options?.forgetName && (await kv.exists(keys.story(id)))) await forgetName("conversation", id, { conversations: new Map() });
  // False only when it was not there: an attempt of this same call that deleted it says true.
  if (!(await story.removeStory(id))) throw notFound("conversation");
  cardOf.delete(id);
  letGo(id);
}

/** A new backdrop, or none: the image is kept by the update of the record, under a name drawn in
 *  it, and the one it replaces goes once the update is done. */
async function backdrop(id: string, image: media.Prepared | null): Promise<Conversation> {
  if (!isId(id)) throw notFound("conversation");
  // Read fresh first: started from what this page last read of a conversation deleted elsewhere
  // since, the update would send the image before it learnt that the conversation is gone.
  if (!(await story.head(id))) throw notFound("conversation");
  const now = stamp();
  let replaced: media.Stored | null = null;
  const after = await story.patch(id, async (fields, leaf) => {
    replaced = fields.wallpaper;
    // What the server's routes send with the file, or with its removal (services/backdrop.py).
    const asked: BackdropFields = image
      ? { wallpaper_path: "new", ...newPicture(rowOf(fields).backdrop) }
      : { wallpaper_path: "", ...CLEARED_BACKDROP };
    const shown = withBackdrop(fields, asked);
    return { ...shown, wallpaper: image ? await media.placed(image, leaf) : null, updated_at: now };
  });
  const old = (replaced as media.Stored | null)?.media;
  if (old && old !== after.wallpaper?.media) kv.later(() => kv.remove(keys.media(old)));
  return opened(id, false);
}

export const conversations: DataSource["conversations"] = {
  list,
  search,
  get: (id, asking) => opened(id, true, asking),
  withoutMessages: (id, asking) => opened(id, false, asking),
  create,
  update,
  remove,
  async setWallpaper(id, file) {
    // The file is checked first, as the server checks it before it looks for the conversation.
    return backdrop(id, await media.prepare(file, "backdrop"));
  },
  clearWallpaper: (id) => backdrop(id, null),
  outlook,
};
