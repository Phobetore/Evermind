/** A card written by the assistant, as the server's card jobs are: the page that starts it writes it
 *  from a stream of the host's model, and keeps its root `t/assist/{id}` up to date as a turn's,
 *  beating with the words as they came. Another window, or the same one reloaded, reads how far it
 *  is from that root. A stream cannot be read back once its page is gone: a card whose page went
 *  ends with the fields that were complete, and says its window closed. */
import { withRoomForACard } from "@/engine/cardDraft";
import { cardBriefFits, cardJobEnd, cardProgress, type CardFailure, type CardProgress } from "@/engine/cardJob";
import { buildCardPayload, existingFields } from "@/engine/payloads";
import { codePoints, pyRound, pyStrip } from "@/engine/text";
import type { Kind } from "@/types";
import type { DataSource } from "../contract";
import { DataError } from "../errors";
import type { AssistField, AssistResult, AssistState, Asking } from "../types";
import { asCounted, forCard, heardBy, recording, type Recording } from "./calls";
import { askedNow, limitsNow, modelToAsk } from "./catalog";
import { textField } from "./characters";
import { fresh, serverStamp, serverTime } from "./clock";
import { mono } from "./host";
import { learnReasons, readLearned, showsThinking } from "./hostModel";
import { checkWritable, lengthWithin, refused } from "./input";
import * as kv from "./kv";
import type { ModelRow } from "./learning";
import {
  askedBounded, hostReply, mostWritten, promptTokens, stream, STOPPED_FOR_LENGTH, windowLeft, type PlainCall,
} from "./model";
import { wayOffered } from "./prompt";
import { keys } from "./schema";
import { cut, join, type Slice } from "./slices";
import { ALIVE_MS, beatEvery, PAGE, WINDOW } from "./turnRoot";

/** The most bytes of the answer the root carries, as the host counts them: with the rest of the
 *  root, well under what one value holds. An answer that would grow past it is cut there, at a
 *  whole character, and the card ends as one the model ran out of room for. The ceiling a card is
 *  sent keeps its answer well below this, so only a model that writes past its ceiling meets it. */
export const TEXT_MAX = 200_000;
/** A write that ends a card, refused for a passing reason, is made again this much later, for as
 *  long as the page lives. */
const END_RETRY_MS = 5_000;
/** A stop asked of another page waits this long, from the first listing after it was asked, for
 *  a write of that page: a live page beats every twenty seconds at most. None in that time, its
 *  page is taken for dead and its card ended, stopped. */
export const STOP_WAIT_MS = ALIVE_MS;
/** How often that wait lists the root. */
const STOP_POLL_MS = 1_000;
/** The bounds of the server's `CardAssistRequest`, by its fields' names. */
const PROMPT_LEAST = 3;
const ID_MOST = 64;

/** A card's state in its root: what its page wrote of it last. */
export type AssistRoot = {
  client_id: string | null;
  page: string;
  window: string;
  beat: number;
  /** When it began, by the server's clock; null when that could not be told. */
  started: string | null;
  /** Seconds since it began, counted by the page writing it at each beat, and set at its end. */
  seconds: number;
  /** What the person had written when it began, in slices of this set; null for nothing. */
  existing: { set: string; count: number } | null;
  /** The answer as it came, TEXT_MAX bytes at most; "" once ended, when `draft` stands for it. */
  text: string;
  /** Tokens of reasoning the host counted, once the answer ended. */
  thought: number;
  stop_reason: string | null;
  stopped: boolean;
  done: boolean;
  /** What the answer held at its end. */
  progress: (CardProgressShown & { writing: AssistField | null }) | null;
  /** The fields the model wrote, without those the person had written, which are put back over
   *  them as it is read: what the person wrote is not carried at every write of the root. */
  draft: AssistResult | null;
  missing: AssistField[];
  /** The answer ended on its own and could not be read whole; absent in a root ended before this
   *  was told, and until its end. */
  unread?: boolean;
  error: AssistState["error"];
};

type CardProgressShown = { written: number; fields: AssistField[]; lore: number };

/** A card this page writes. */
type Job = {
  id: string;
  existing: Record<string, unknown>;
  startedAt: number;
  text: string;
  /** sizeOf(text), kept as it grows. */
  bytes: number;
  thought: number;
  stop: string | null;
  stopped: boolean;
  failure: CardFailure & { message?: string } | null;
  reader: AbortController;
  running: boolean;
  /** Its root names another page now, or is gone: nothing more of it is written. */
  lost: boolean;
  wake: () => void;
  /** Its end once known, then written. */
  end: AssistRoot | null;
  finished: Promise<void>;
  progress: { at: string; progress: CardProgress } | null;
};

const jobs = new Map<string, Job>();
/** The start of each client id this page was asked, settled with its card's id. */
const starts = new Map<string, Promise<string>>();

const notFound = () => new DataError("No card being written has this id.", { kind: "not_found", resource: "assist", status: 404 });
const kindOf = (error: unknown) => (error as { kind?: unknown } | null)?.kind;
const passing = (error: unknown) => ["network", "conflict", "rate_limited"].includes(kindOf(error) as string);

/** A failure as the card keeps it. One of no kind of its own is said in plain words on the page:
 *  its own words, a line of code or of the browser, are kept where they can be read, the console. */
export function failureOf(error: unknown): { kind: string; message: string | undefined } {
  const kind = kindOf(error) as string | undefined;
  if (kind === undefined) console.error("The card could not be finished:", error);
  return { kind: kind ?? "internal", message: (error as Error)?.message };
}
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const meta = (value: AssistRoot) => ({ done: value.done });

/** The edition's words for the ends a card names, the kind being what the interface reads. */
const SAID: Record<string, string> = {
  model_only_thought: "The model only thought, and wrote no card. Try again.",
  model_unreadable: "The model did not return a readable card. Try again.",
  model_no_card: "The model answered in words, and wrote no card. Put the idea another way.",
  model_empty: "The model returned an empty card. Try again.",
  window_closed: "The window writing this card was closed before it was done.",
};

/** What the server's `CardAssistRequest` refuses, refused the same way before anything is written:
 *  a brief has no most, as what bounds it is the window of the model that reads it. */
export function checkedAssist(input: unknown): {
  prompt: string; kind: Kind; existing: Record<string, unknown>; client_id: string | null; card_id: string | null;
} {
  if (!isObject(input)) throw refused("Input should be a valid dictionary");
  checkWritable(input);
  if (input.prompt === undefined) throw refused("Field required");
  const prompt = textField(input.prompt);
  lengthWithin(prompt, PROMPT_LEAST, Number.POSITIVE_INFINITY);
  const kind = input.kind ?? "character";
  if (kind !== "character" && kind !== "scenario") throw refused("Input should be 'character' or 'scenario'");
  const existing = input.existing ?? {};
  if (!isObject(existing)) throw refused("Input should be a valid dictionary");
  const id = (value: unknown) => {
    if (value === undefined || value === null) return null;
    const text = textField(value);
    lengthWithin(text, 1, ID_MOST);
    return text;
  };
  // The AI it names is read by nothing here: this edition has none of its own yet.
  for (const name of ["model_id", "connection_id"]) {
    if (input[name] !== undefined && input[name] !== null) textField(input[name]);
  }
  return { prompt, kind, existing, client_id: id(input.client_id), card_id: id(input.card_id) };
}

const bodyOf = (failure: (CardFailure & { message?: string }) | null): AssistState["error"] =>
  failure && {
    error: failure.message ?? SAID[failure.kind] ?? SAID.model_empty, kind: failure.kind,
    ...(failure.reason ? { reason: failure.reason } : {}),
    ...(failure.said ? { said: failure.said } : {}),
  };

/** The draft the root keeps: the model's fields alone. */
function modelsOwn(draft: Record<string, unknown> | null, existing: Record<string, unknown>): AssistResult | null {
  if (!draft) return null;
  const kept = existingFields(existing);
  return Object.fromEntries(Object.entries(draft).filter(([key]) => !Object.hasOwn(kept, key))) as AssistResult;
}

/** The draft the person is given: what they had written put back over the model's fields. */
const given = (draft: AssistResult | null, existing: Record<string, unknown>): AssistResult | null =>
  draft && ({ ...draft, ...existingFields(existing) } as AssistResult);

/** The root a card ends with, from the root it ends: its answer read for its draft, then let go. */
function ended(
  now: AssistRoot, a: { text: string; thought: number; stop: string | null; stopped: boolean; seconds: number;
    failure: (CardFailure & { message?: string }) | null; existing: Record<string, unknown> },
): AssistRoot {
  const end = cardJobEnd({ text: a.text, thought: a.thought, stop_reason: a.stop, stopped: a.stopped, error: a.failure, existing: a.existing });
  const progress = cardProgress(a.text, a.existing);
  return {
    ...now, done: true, text: "", seconds: a.seconds, thought: a.thought, stop_reason: a.stop, stopped: a.stopped,
    progress: { written: codePoints(a.text), fields: progress.fields, lore: progress.lore, writing: progress.writing },
    draft: modelsOwn(end.draft, a.existing), missing: end.missing, unread: end.unread,
    // A failure given keeps its words; one the end found is said in this edition's.
    error: bodyOf(end.failure),
  };
}

/** The state of a card ended, as its root says it. */
function stateOfEnded(id: string, root: AssistRoot, existing: Record<string, unknown>): AssistState {
  const progress = root.progress ?? { written: 0, fields: [], lore: 0, writing: null };
  return {
    id, running: false, seconds: root.seconds, thought: 0, written: progress.written, fields: [...progress.fields],
    lore: progress.lore, writing: progress.writing, draft: given(root.draft, existing), missing: [...root.missing],
    cut: root.stop_reason === STOPPED_FOR_LENGTH, unread: root.unread ?? false, stopped: root.stopped, error: root.error,
  };
}

/** The state of a card under way, from its answer so far. `thought` is 0: the host counts the
 *  model's reasoning only once it ends, in tokens, never as characters as they come. */
function stateRunning(
  id: string, a: { text: string; seconds: number; stopped: boolean }, progress: CardProgress,
): AssistState {
  return {
    id, running: true, seconds: pyRound(a.seconds, 1), thought: 0, written: codePoints(a.text), fields: [...progress.fields],
    lore: progress.lore, writing: progress.writing, draft: null, missing: [], cut: false, unread: false, stopped: a.stopped, error: null,
  };
}

/** What the answer holds, read again only when it has grown. */
function progressOf(job: Pick<Job, "progress" | "existing">, text: string): CardProgress {
  if (job.progress?.at !== text) job.progress = { at: text, progress: cardProgress(text, job.existing) };
  return job.progress.progress;
}

function stateOfJob(job: Job): AssistState {
  if (job.end) return stateOfEnded(job.id, job.end, job.existing);
  return stateRunning(job.id, { text: job.text, seconds: (mono() - job.startedAt) / 1000, stopped: job.stopped }, progressOf(job, job.text));
}

/** Takes a piece of the answer, up to what the root carries: past it, the answer is cut there. */
function take(job: Job, piece: string): void {
  const weight = kv.sizeOf(piece) - 2;
  if (job.bytes + weight <= TEXT_MAX) {
    job.text += piece;
    job.bytes += weight;
    return;
  }
  for (const character of piece) {
    const one = kv.sizeOf(character) - 2;
    if (job.bytes + one > TEXT_MAX) break;
    job.text += character;
    job.bytes += one;
  }
  job.stop = STOPPED_FOR_LENGTH;
  job.reader.abort();
}

/** One beat of this page's card: the root written again with the answer so far, its count one up.
 *  `lost`: the root is gone, ended, or another page's. A full storage keeps the last answer that
 *  went up, and a passing refusal waits for the next beat. */
async function beatOnce(job: Job): Promise<"kept" | "lost" | "passed"> {
  let out: "kept" | "lost" = "kept";
  try {
    await kv.update<AssistRoot>(keys.assist(job.id), (now) => {
      out = "kept";
      if (!now || now.done || now.page !== PAGE) {
        out = "lost";
        return undefined;
      }
      return { ...now, text: job.text, seconds: (mono() - job.startedAt) / 1000, stopped: job.stopped, beat: now.beat + 1 };
    }, { meta });
  } catch (error) {
    if (kindOf(error) === "not_found") return "lost";
    return "passed";
  }
  return out;
}

/** Whether another page asked this card to stop: a listing, no value read. */
async function stopAsked(id: string): Promise<boolean> {
  try {
    return (await kv.listed(keys.assistStop(id))) !== null;
  } catch {
    return false;
  }
}

/** Beats while the answer comes, at the pace a turn beats, and looks for a stop beside each beat. */
async function beating(job: Job): Promise<void> {
  while (job.running) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, beatEvery(job.bytes));
      function done() {
        clearTimeout(timer);
        job.wake = () => {};
        resolve();
      }
      job.wake = done;
    });
    if (!job.running) return;
    const [beat, stop] = await Promise.all([beatOnce(job), stopAsked(job.id)]);
    if (beat === "lost") {
      job.lost = true;
      job.reader.abort();
      return;
    }
    if (stop && !job.stopped) {
      job.stopped = true;
      job.reader.abort();
    }
  }
}

/** Writes the end of this page's card, for as long as the page lives; nothing once the root is no
 *  longer this page's. An end the storage refuses for good stays this page's to give, the refusal
 *  said: its draft still reaches the editor, though other windows only see the last beat. */
async function writeEnd(job: Job, end: AssistRoot): Promise<void> {
  for (;;) {
    try {
      let mine = true;
      await kv.update<AssistRoot>(keys.assist(job.id), (now) => {
        mine = !!now && !now.done && now.page === PAGE;
        return mine ? { ...end, beat: now!.beat + 1 } : undefined;
      }, { meta });
      if (!mine) job.lost = true;
      return;
    } catch (error) {
      if (kindOf(error) === "not_found") {
        job.lost = true;
        return;
      }
      if (!passing(error)) {
        const refusal = failureOf(error);
        job.end = { ...end, error: end.error ?? bodyOf(refusal) };
        return;
      }
      await pause(END_RETRY_MS);
    }
  }
}

/** The model's stream read to its end, and what it shows learned: whether its model reasons, however
 *  the card ends. How it failed, or null. */
async function readStream(job: Job, request: PlainCall, call: Recording): Promise<Job["failure"]> {
  let failure: Job["failure"] = null;
  let stop: string | null = null;
  let thought = 0;
  let served: string | null | undefined = null;
  try {
    for await (const event of heardBy(call, stream(request, job.reader.signal))) {
      if (event.type === "delta") take(job, event.text);
      else if (event.type === "done") {
        job.stop = stop = event.stop;
        job.thought = thought = event.usage.reasoning ?? 0;
        served = event.model;
      } else if (event.type === "failed") {
        failure = { kind: event.error.kind ?? "model_error", reason: event.error.reason, message: event.error.message };
        stop = event.stop ?? null;
        thought = event.usage?.reasoning ?? 0;
        served = event.model;
      }
    }
  } catch (error) {
    failure = failureOf(error);
  }
  call.ended({ stopped: job.stopped || job.lost });
  if (showsThinking(job.text, thought, stop)) learnReasons(served, request.model);
  return failure;
}

/** Writes the card from the model's stream, then its end once. `room`: what a card of a model not
 *  known to reason is sent. `recorded`: each ask, by its rank. */
async function write(job: Job, request: PlainCall, room: number, root: AssistRoot, recorded: (attempt: number) => Recording): Promise<void> {
  const beats = beating(job);
  job.failure = await readStream(job, request, recorded(0));
  if (!job.stopped && askedBounded(job.failure?.kind, job.text !== "", request.maxTokens, room)) {
    job.failure = await readStream(job, { ...request, maxTokens: room }, recorded(1));
  }
  job.running = false;
  job.wake();
  await beats;
  const end = ended(root, {
    text: job.text, thought: job.thought, stop: job.stop, stopped: job.stopped, seconds: pyRound((mono() - job.startedAt) / 1000, 1),
    failure: job.failure, existing: job.existing,
  });
  job.end = end;
  // Not waited for by a stop: what the card ended with is known, and a slow link only delays its
  // write. Ended by another page meanwhile, its root says how, and is read as another page's.
  void (job.lost ? Promise.resolve() : writeEnd(job, end)).then(() => {
    if (job.lost) jobs.delete(job.id);
  });
}

/** What the person had written, as slices of one field. */
const partsOf = (existing: Record<string, unknown>): Slice[] | null =>
  Object.keys(existing).length ? cut([["e", JSON.stringify(existing)]]) : null;

/** What a card is asked with now: its prompt, the model asked for and what is known of it, and its ceilings, the one it
 *  is sent (`maxTokens`) and the ordinary one (`room`). A model known to reason, which the server sends none, is given
 *  what the window leaves, up to the most a plain call may write: its thinking would fill a card's room again at every
 *  press, each one paid for. */
export async function cardAsk({ prompt, kind, existing }: { prompt: string; kind: Kind; existing: Record<string, unknown> }): Promise<{
  payload: ReturnType<typeof buildCardPayload>; model: string; learned: ModelRow | null; reasons: boolean; room: number; maxTokens: number;
}> {
  const model = askedNow();
  const limits = limitsNow(model);
  const payload = buildCardPayload({ prompt, kind, existing });
  const [way, learned] = await Promise.all([wayOffered(), readLearned(model)]);
  const own = hostReply(way.reply_room, null, limits).sent;
  const room = Math.min(withRoomForACard({ context_size: limits.window, max_tokens: own }, payload).max_tokens, limits.output ?? Infinity);
  const reasons = learned?.reasons === 1;
  return { payload, model, learned, reasons, room, maxTokens: reasons ? Math.max(room, Math.min(windowLeft(payload, limits.window), mostWritten(limits))) : room };
}

/** A card begun: refused before anything is written when no model can be asked for it, or when its brief, with the instructions and the
 *  least room a card needs, cannot fit the host's window, as the server refuses one before its
 *  model; then its root, the person's fields written once beside it; then its stream, not waited
 *  for. A root that could not be written starts no stream. */
async function begin(asked: ReturnType<typeof checkedAssist>): Promise<string> {
  const { prompt, kind, existing } = asked;
  modelToAsk();
  const refusal = cardBriefFits({ context_size: limitsNow().window }, buildCardPayload({ prompt, kind, existing }), prompt, existing, kind);
  if (refusal) {
    throw new DataError(
      `The brief is too long: about ${refusal.params.needed} tokens with the instructions and the card, where its context holds ${refusal.params.context}.`,
      { status: 422, kind: refusal.kind, params: refusal.params },
    );
  }
  const { payload, model, learned, reasons, room, maxTokens } = await cardAsk({ prompt, kind, existing });
  // A card is written whatever the clock: its date only says when it began.
  const started = await serverTime().then(serverStamp, () => null);
  const id = kv.id32();
  const parts = partsOf(existing);
  let root: AssistRoot | null = null;
  await kv.update<AssistRoot>(keys.assist(id), async (now, leaf) => {
    if (now) return undefined;
    let named: AssistRoot["existing"] = null;
    if (parts) {
      const set = kv.unique();
      for (const [n, part] of parts.entries()) await leaf(keys.assistPart(id, set, n), part);
      named = { set, count: parts.length };
    }
    root = {
      client_id: asked.client_id, page: PAGE, window: WINDOW(), beat: 0, started, seconds: 0, existing: named, text: "",
      thought: 0, stop_reason: null, stopped: false, done: false, progress: null, draft: null, missing: [], error: null,
    };
    return root;
  }, { create: true, meta });
  if (!root) throw new DataError("The card could not be begun.", { kind: "conflict" });
  const job: Job = {
    id, existing, startedAt: mono(), text: "", bytes: 2, thought: 0, stop: null, stopped: false, failure: null,
    reader: new AbortController(), running: true, lost: false, wake: () => {}, end: null, finished: Promise.resolve(), progress: null,
  };
  jobs.set(id, job);
  const who = forCard(id, { card_id: asked.card_id, kind, name: typeof existing.name === "string" ? pyStrip(existing.name) || null : null });
  const tokens_in = asCounted(promptTokens(payload), learned);
  job.finished = write(job, {
    system: payload.system, messages: payload.messages.map((m) => ({ role: "user" as const, content: m.content })),
    model, maxTokens, mark: keys.assist(id), reasons,
  }, room, root, (attempt) => recording(who, { model, attempt, tokens_in }));
  return id;
}

/** A card asked for under a client id this page was asked before is the card begun the first time,
 *  or the start still under way; one whose start failed is begun again. */
async function start(input: Parameters<DataSource["characters"]["assist"]["start"]>[0]): Promise<{ id: string }> {
  const asked = checkedAssist(input);
  const known = asked.client_id === null ? undefined : starts.get(asked.client_id);
  if (known) return { id: await known };
  const work = begin(asked);
  if (asked.client_id !== null) {
    const clientId = asked.client_id;
    starts.set(clientId, work);
    work.catch(() => {
      if (starts.get(clientId) === work) starts.delete(clientId);
    });
  }
  return { id: await work };
}

/** What this page last read of other pages' cards: the root of an etag, and when it was read. */
const seen = new Map<string, { etag: string; root: AssistRoot; at: number; updatedAt: string | null }>();
const reading = new Map<string, Promise<void>>();
/** What the person had written, read once for each card. */
const existings = new Map<string, Promise<Record<string, unknown>>>();
/** The last seconds this page gave for a card under way elsewhere: never fewer after. */
const shown = new Map<string, number>();

/** The root of another page's card, read again only when its listing says it changed. */
async function look(id: string, asking?: Asking): Promise<{ etag: string; root: AssistRoot; at: number; updatedAt: string | null }> {
  const line = await kv.listed(keys.assist(id), asking);
  if (!line) throw notFound();
  const known = seen.get(id);
  if (known && known.etag === line.etag) {
    known.updatedAt = line.updated_at;
    return known;
  }
  let pending = reading.get(id);
  if (!pending) {
    pending = (async () => {
      const got = await kv.read<AssistRoot>(keys.assist(id), asking);
      if (!got) {
        seen.delete(id);
        return;
      }
      seen.set(id, { etag: got.etag, root: got.value, at: mono(), updatedAt: line.updated_at });
    })().finally(() => reading.delete(id));
    reading.set(id, pending);
  }
  await pending;
  const got = seen.get(id);
  if (!got) throw notFound();
  return got;
}

/** What the person had written when the card began; nothing when its slices cannot all be read. */
function existingOf(id: string, root: AssistRoot): Promise<Record<string, unknown>> {
  if (!root.existing) return Promise.resolve({});
  const named = root.existing;
  let got = existings.get(id);
  if (!got) {
    got = (async () => {
      const parts = await Promise.all(
        Array.from({ length: named.count }, (_, n) => kv.read<Slice>(keys.assistPart(id, named.set, n))),
      );
      if (parts.some((part) => !part)) return {};
      const text = join(parts.map((part) => part!.value)).get("e") ?? "{}";
      const value: unknown = JSON.parse(text);
      return isObject(value) ? value : {};
    })();
    got.catch(() => existings.delete(id));
    existings.set(id, got);
  }
  return got;
}

/** Whether the page writing another page's card is gone: this page's own card once it no longer
 *  holds it, any other once its root has not been written for ALIVE_MS by the server's clock. Never
 *  a reload of this window: a stream cannot be read back, and a second tab of one window would
 *  end the first one's card. */
async function writerGone(id: string, root: AssistRoot, updatedAt: string | null): Promise<boolean> {
  if (root.page === PAGE) return !jobs.has(id);
  return !(await fresh(updatedAt, ALIVE_MS));
}

/** Ends the card of a page that is gone, from the root as it was read: once, by the root it was
 *  read with. Stopped, it ends as stopped; otherwise its window closed, its complete fields kept. */
async function endGone(id: string, read: { root: AssistRoot }, stopped: boolean): Promise<void> {
  const root = read.root;
  const existing = await existingOf(id, root);
  const asStopped = stopped || root.stopped;
  const end = ended(root, {
    text: root.text, thought: root.thought, stop: root.stop_reason, stopped: asStopped, seconds: pyRound(root.seconds, 1),
    failure: asStopped ? null : { kind: "window_closed" }, existing,
  });
  await kv.update<AssistRoot>(keys.assist(id), (now) =>
    !now || now.done || now.beat !== root.beat || now.page !== root.page ? undefined : { ...end, beat: now.beat + 1 }, { meta });
}

/** What another page's card held at the text last read. */
const progresses = new Map<string, Pick<Job, "progress" | "existing">>();

/** The state of another page's card, from its root. Its seconds are those its page wrote, and the
 *  time since they were read by this page's clock: no clock of one device is read against
 *  another's, and a root read later than the one before never takes the count back. */
async function stateOfRoot(id: string, read: { root: AssistRoot; at: number }): Promise<AssistState> {
  const existing = await existingOf(id, read.root);
  if (read.root.done) return stateOfEnded(id, read.root, existing);
  const seconds = Math.max(shown.get(id) ?? 0, read.root.seconds + (mono() - read.at) / 1000);
  shown.set(id, seconds);
  const held = progresses.get(id) ?? { progress: null, existing };
  progresses.set(id, held);
  return stateRunning(id, { text: read.root.text, seconds, stopped: read.root.stopped }, progressOf(held, read.root.text));
}

async function state(id: string, asking?: Asking): Promise<AssistState> {
  const job = jobs.get(id);
  if (job) return stateOfJob(job);
  let read = await look(id, asking);
  if (!read.root.done && (await writerGone(id, read.root, read.updatedAt))) {
    await endGone(id, read, false);
    read = await look(id, asking);
  }
  return stateOfRoot(id, read);
}

/** Stops a card and gives it ended, what was complete kept: this page's at once; another live page's
 *  by asking it in the card's stop key and waiting for its end; a dead page's by ending it. */
async function stop(id: string): Promise<AssistState> {
  const job = jobs.get(id);
  if (job) {
    if (job.running && !job.stopped) {
      job.stopped = true;
      job.reader.abort();
    }
    await job.finished;
    return state(id);
  }
  let read = await look(id);
  if (read.root.done) return stateOfRoot(id, read);
  if (await writerGone(id, read.root, read.updatedAt)) {
    await endGone(id, read, true);
    return stateOfRoot(id, await look(id));
  }
  await kv.update<{ asked: true }>(keys.assistStop(id), (now) => (now ? undefined : { asked: true }), { create: true });
  let since: { etag: string; at: number } | null = null;
  for (;;) {
    let line: kv.Listed | null;
    try {
      line = await kv.listed(keys.assist(id));
    } catch {
      await pause(STOP_POLL_MS);
      continue;
    }
    if (!line) throw notFound();
    if (since === null || line.etag !== since.etag) {
      read = await look(id);
      if (read.root.done) return stateOfRoot(id, read);
      since = { etag: read.etag, at: mono() };
    } else if (mono() - since.at >= STOP_WAIT_MS) {
      // No write of its page in a minute, though a live page beats to its end: it is gone.
      read = await look(id);
      if (read.etag === since.etag) {
        await endGone(id, read, true);
        return stateOfRoot(id, await look(id));
      }
      since = { etag: read.etag, at: mono() };
    }
    await pause(STOP_POLL_MS);
  }
}

export const assist: DataSource["characters"]["assist"] = { start, state, stop };
