/** The memory keeping itself, as the server's memory service does: the cadence of the automatic
 *  pass, what a pass reads, the room it is asked with and the second ask with more, and what a
 *  failure says. Each rule is the server's, held to the same cases, but for what spares the person's Energy: a pass reads
 *  no more at once than any prompt here, and one nobody asked for is not asked twice. */
import { parseLlmJson } from "@/engine/llmJson";
import {
  factLabels, movableFacts, planConsolidation, planMemoryChanges, summaryAfter, unreadableFacts, type ConsolidationPlan, type MemoryPlan,
} from "@/engine/memoryChanges";
import {
  buildConsolidationPayload, buildExtractionPayload, consolidationGroups, MIN_FACTS_TO_CONSOLIDATE,
} from "@/engine/payloads";
import { pyStrip } from "@/engine/text";
import { wayFor, type Way } from "@/engine/ways";
import type { Energy, Message } from "@/types";
import { HEAVY } from "@/lib/energy";
import type { DataSource } from "../contract";
import { DataError } from "../errors";
import type { ConsolidateResult, ExtractResult } from "../types";
import { answeredBy, asCounted, forConversation, recording, type Recording, type Who } from "./calls";
import { limitsNow, modelToAsk, priceNow, type Price } from "./catalog";
import { energyOfPrompt, FORECAST_WRITES, priceWith, type Foreseen } from "./foreseen";
import { age, fresh, serverMs, serverStamp, serverTime } from "./clock";
import { learnPass, learnReasons, ratioIn, readLearned, servedBefore, showsThinking } from "./hostModel";
import * as kv from "./kv";
import { passWrites, thinkingTaken, type ModelRow } from "./learning";
import {
  changeMemory, factOrder, factsOf, forgottenOf, inForce, memoryDue, newFact, outdate, readMemory, remembered, settleOwed, withMisses,
  type Lease, type StoredFact, type StoredMemory, type Texts,
} from "./memories";
import { complete, CONTEXT_MARGIN, hostReply, mostWritten, promptTokens, STOPPED_FOR_LENGTH, unwritten, windowLeft, type Limits } from "./model";
import { readInputs, type TurnInputs } from "./prompt";
import { keys } from "./schema";
import * as story from "./story";
import * as turnRoot from "./turnRoot";
import { PAGE } from "./turnRoot";

/** Unread replies of the character that make a pass due. */
export const MAINTENANCE_EVERY = 8;
/** Newest messages an automatic pass leaves unread: a reply may still be thrown away. */
export const HOLD_BACK = 4;
/** A pass's JSON is cut, and unreadable, in less than this. */
export const MIN_ANSWER_TOKENS = 2048;
/** A model that reasons before it writes needs room for both: the second ask of a pass that ran out. */
export const MORE_ROOM_TOKENS = 8192;

/** An operation of the memory: the automatic pass, a Remember asked for, or a Condense. */
export type Operation = "pass" | "extract" | "consolidate";
/** A failure as the conversation tells it: an error body and the operation that failed. */
export type Failed = { error: string; kind?: string; reason?: string; operation: Operation };
/** The failures kept for a conversation: the pass's (the automatic one or a Remember, the same
 *  work) and a Condense's, each apart, and which came last. */
export type Slots = { pass?: Failed; consolidate?: Failed; last?: "pass" | "consolidate" };

/** Whether the automatic pass is due: MAINTENANCE_EVERY replies past what the memory read, unless
 *  the automatic memory is switched off. */
export function passDue(
  messages: readonly { role: string; position: number }[], memoryPosition: number | null, autoMemory: unknown,
): boolean {
  if (autoMemory === false) return false;
  const read = memoryPosition || 0;
  return messages.filter((m) => m.role === "assistant" && m.position > read).length >= MAINTENANCE_EVERY;
}

/** The messages a pass may read: all but the `holdBack` newest, and none from a reply still being
 *  written (`writingId`) on. */
export function passWindow<M extends { id: string }>(messages: readonly M[], writingId: string | null, holdBack: number): M[] {
  const found = writingId === null ? -1 : messages.findIndex((m) => m.id === writingId);
  const writing = found < 0 ? messages.length : found;
  return messages.slice(0, Math.min(writing, Math.max(0, messages.length - holdBack)));
}

/** The automatic pass's wait after a failure, once one more whole reply is written: what is left
 *  of it, and whether the pass still waits. */
export function leftAfterReply(left: number): { left: number; waits: boolean } {
  return { left: left - 1, waits: left - 1 > 0 };
}

/** The ceiling a pass is asked with: the reply's own, never under what its JSON needs; none when
 *  none is sent. */
export function passCeiling(own: number | null): number | null {
  return own ? Math.max(own, MIN_ANSWER_TOKENS) : own;
}

/** The max tokens a pass's first ask is sent: its own, or the room a second ask of an earlier pass
 *  read with, never past what the window leaves (`left`, null when unknown). */
export function firstAsk(own: number, learned: number, left: number | null): number {
  if (learned > own) return Math.max(own, left === null ? learned : Math.min(learned, left));
  return own;
}

/** The first ask of a pass, and the room of the second, or null when there is none: an answer that
 *  reads, or one that did not run out of room, or no more room than the first had. */
export function secondAsk(
  own: number, learned: number, left: number | null, stop: string | null, thought: number, wrote: boolean, reads: boolean,
): { first: number; second: number | null } {
  const first = firstAsk(own, learned, left);
  if (reads) return { first, second: null };
  const ranOut = stop === STOPPED_FOR_LENGTH || (!wrote && thought > 0 && first > 0);
  if (!ranOut) return { first, second: null };
  let room = Math.max(MORE_ROOM_TOKENS, 4 * first);
  if (left !== null) room = Math.min(room, left);
  // With no ceiling sent, the model's own default ran out, and it may be above a smaller one.
  if (room <= first || (!first && room < MORE_ROOM_TOKENS)) return { first, second: null };
  return { first, second: room };
}

/** Why a pass has nothing to use, by kind: what it wrote cannot be read, it only thought or ran out
 *  of room, the host withheld it (and its word), or it gave no text. */
export function unreadableKind(text: string, thought: number, stop: string | null): { kind: string; reason?: string } {
  if (pyStrip(text)) return { kind: "model_unreadable" };
  const error = unwritten({ text, thought, stop });
  if (error === null) return { kind: "model_no_text" };
  return { kind: error.kind ?? "model_no_text", ...(error.reason ? { reason: error.reason } : {}) };
}

const slotOf = (operation: Operation): "pass" | "consolidate" => (operation === "consolidate" ? "consolidate" : "pass");

/** What the failures kept for a conversation say, the newest first, once `succeeded`, an operation
 *  that just succeeded, has cleared its own. */
export function memoryFailure(slots: Slots, succeeded: Operation | null = null): Failed | null {
  const kept: Slots = { ...slots };
  if (succeeded !== null) delete kept[slotOf(succeeded)];
  const last = kept.last === "pass" || kept.last === "consolidate" ? kept[kept.last] : undefined;
  return last ?? kept.pass ?? kept.consolidate ?? null;
}

// ---- The passes themselves.

/** How long a lease holds the memory for its page, besides the bytes it carries: at most one plain
 *  call runs between two of its renewals, which the host gives up after 180 seconds (CALL_MS); the
 *  renewal before it has a minute to land (LEASE_CALL_MS), and the read and the write after it a
 *  minute more. Never measured on the platform. */
export const LEASE_MS = 5 * 60_000;
/** How long the host lets a plain call run, by its SDK's own delay. */
const CALL_MS = 180_000;
/** A call leaves only under a lease renewed this recently: the root it writes is small
 *  (ROOT_OWN_MAX), and a renewal later than this says a link too slow for the call to end in time. */
export const LEASE_CALL_MS = LEASE_MS - CALL_MS - 60_000;
/** The slowest link a lease is counted for, in bytes a second: a renewal makes the lease longer by
 *  the time the bytes of the call and of the write after it take at this rate. */
export const UPLOAD_FLOOR = 2_000;
/** About the most bytes a token of an answer takes, as the tokens are counted here. */
const TOKEN_BYTES = 4;

/** The lease a renewal sets before a call that carries `bytes`: its request, its answer, and the
 *  memory the write after it may carry. */
export const leaseFor = (bytes: number): number => LEASE_MS + Math.ceil((bytes * 1000) / UPLOAD_FLOOR);

/** The room an answer that ran out of its own asks for, by model: where the next pass starts, so that a model that
 *  needs more room pays one call, not two. Kept in this page, and, for a pass of the memory, with what is learned of the
 *  model, for the pages opened since (`pass_room`). */
const learned = new Map<string, number>();

/** The conversations whose memory this page is working on, and at what. */
const working = new Map<string, Operation>();

/** Whether the page last said, of each conversation, that its next reply will set an automatic pass off. None leaves that
 *  it had not said as the reply was asked for: one that became due behind its back, as by what another window did, is said
 *  by the next line, and leaves with the reply after it. */
const saidToCome = new Map<string, boolean>();
export const sayToCome = (id: string, comes: boolean): void => void saidToCome.set(id, comes);
export const isSaidToCome = (id: string): boolean => saidToCome.get(id) === true;

/** The look this page still has to take at the memory of a conversation, from the end of the whole reply it looks after:
 *  until then, the root of that memory does not count the reply. `said`: whether it may set a pass off. */
const looks = new Map<string, { said: boolean }>();

/** Says that this page will look at the memory of a conversation. Gives back what says that it has. */
export function lookComing(id: string, said = true): () => void {
  const look = { said };
  looks.set(id, look);
  return () => {
    if (looks.get(id) === look) looks.delete(id);
  };
}

/** Automatic passes that may fail in a row: past them none leaves by itself, or a model that always fails would be paid
 *  every few replies for as long as the story goes on. */
export const MISSES_MOST = 3;

/** Whether they have: until a pass or a Remember succeeds, and only the person can ask for one. */
const isPaused = ({ misses = 0 }: StoredMemory) => misses >= MISSES_MOST;

/** What the conversation tells once they have. */
const PAUSED: Failed = { error: "The automatic memory stopped after three failures in a row.", kind: "memory_paused", operation: "pass" };

/** The memory once an automatic pass that asked the model failed: one more in a row, and the wait begins again. `body`: why
 *  it failed, when it is to be told; the one that makes MISSES_MOST says that the automatic memory stopped. */
function afterMiss(memory: StoredMemory, body: Failed | null): StoredMemory {
  const now = withMisses({ ...memory, left: MAINTENANCE_EVERY - 1 }, (memory.misses ?? 0) + 1);
  const told = isPaused(now) ? PAUSED : body;
  return told ? { ...now, failed: slotsAfter(now.failed, "pass", told) } : now;
}

/** The memory once a pass or a Remember succeeded: why one had failed is told no more, and none waits. */
const succeeded = (memory: StoredMemory, op: Operation): StoredMemory =>
  withMisses({ ...memory, failed: slotsAfter(memory.failed, op, null), left: 0 }, 0);

/** A lease as it stands once what came of its call is counted. */
function settledLease(lease: Lease | null): Lease | null {
  if (!lease?.asked) return lease;
  const { asked, ...rest } = lease;
  void asked;
  return rest;
}

/** The memory once the automatic pass of a lease that lapsed is counted: its call had left (`asked`) and nothing was written
 *  after it, as of a page that closed, or whose link was lost, while the model answered. It was paid for and brought nothing,
 *  which is a failure as any other: uncounted, one would leave after each reply of a person who closes the page early, for as
 *  long as the story goes on. The lease stays: a page that only slept still writes its answer as it wakes. */
const afterLost = (memory: StoredMemory): StoredMemory =>
  (memory.running?.asked ? { ...afterMiss(memory, null), running: settledLease(memory.running) } : memory);

type Hear = Parameters<NonNullable<DataSource["energy"]>["onUpdate"]>[0];
const hearers = new Set<Hear>();

/** Tells of each automatic update this page makes: as its first call leaves, and once it is over, its memory written and
 *  let go, one that stopped before its call and left why among them. Gives back what stops the telling. */
export function onUpdate(hear: Hear): () => void {
  const own: Hear = (said) => hear(said);
  hearers.add(own);
  return () => void hearers.delete(own);
}

function say(said: Parameters<Hear>[0]): void {
  for (const hear of [...hearers]) {
    try {
      hear(said);
    } catch (error) {
      // Whoever hears of a pass never makes it fail.
      console.error("An update of the memory could not be told:", error);
    }
  }
}

/** Whether the look after the next whole reply will set an update off: what the page then does, worked out ahead of it,
 *  and what it is about to do after the last one with it. `next`: the story with that reply in it. Where the two could
 *  still go either way, on the side that says more: an update may be said that does not leave, never one that leaves
 *  unsaid. So with one another page runs: nothing says whether that page is still there, and the lease of one that is
 *  gone may lapse before the reply ends. */
export function setsOff(id: string, messages: readonly Message[], next: readonly Message[], memory: StoredMemory, autoMemory: unknown): boolean {
  const { running } = memory;
  const since = running && running.page !== PAGE ? age(running.since) ?? 0 : Infinity;
  const held = since < (running?.ms ?? LEASE_MS);
  const now = held ? memory : afterLost(memory);
  // One this page runs reads what makes one due, and is over by then, or still in the way.
  if (isPaused(now) || working.get(id) === "pass") return false;
  const due = (story: readonly Message[], { waits }: { waits: boolean }) => !waits && passDue(story, now.position, autoMemory);
  const counted = leftAfterReply(now.left);
  const look = looks.get(id);
  if (!look) return due(next, counted);
  // The one it is about to set off after the last reply runs in its turn.
  if (look.said && !held && !working.has(id) && due(messages, counted)) return false;
  return due(next, leftAfterReply(counted.left));
}

/** Refusals that say nothing failed in the memory: another operation ran, what it read changed,
 *  there was too little to merge, or it could not be read whole. Whoever asked is told; nothing is
 *  kept of them. A storage or a clock that did not answer is not the memory's failure either. */
const NOT_FAILURES = new Set([
  "memory_busy", "conversation_changed", "facts_changed", "too_few_facts", "not_found", "story_incomplete", "network", "memory_unsaid",
]);

const busy = () => new DataError("Another memory task is running.", { kind: "memory_busy", status: 409 });
const changedStory = () =>
  new DataError("The conversation changed while the model read it.", { kind: "conversation_changed", status: 409 });
const changedFacts = (what: string) => new DataError(what, { kind: "facts_changed", status: 409 });
const incomplete = () =>
  new DataError("A part of the story could not be read.", { kind: "story_incomplete", status: 409 });

/** The words of an answer a pass cannot use, by its kind, in the server's. */
const UNREADABLE: Record<string, string> = {
  model_only_thought: "The model only thought, and wrote no memory.",
  model_withheld: "The model's answer was withheld.",
  model_no_text: "The model returned no text.",
};

function unreadable(answer: Answer, said: string): DataError {
  const why = unreadableKind(answer.text, answer.thought, answer.stop);
  const message = why.kind === "model_unreadable" ? said : UNREADABLE[why.kind] ?? said;
  return new DataError(message, { kind: why.kind, status: 502, ...(why.reason ? { reason: why.reason } : {}) });
}

const kindOf = (error: unknown): string | undefined =>
  error instanceof DataError ? error.kind : undefined;

/** A failure as it is kept for the conversation: the server's error body and its operation. */
export function bodyOf(error: unknown, operation: Operation): Failed {
  if (error instanceof DataError && error.kind) {
    return { error: error.message, kind: error.kind, ...(error.reason ? { reason: error.reason } : {}), operation };
  }
  // The page says it in plain words: what went wrong is kept where it can be read, the console.
  console.error("The memory task failed:", error);
  return { error: "The memory task failed.", kind: "internal", operation };
}

/** The failures once `operation` failed with `body` (kept), or succeeded (`body` null: cleared). */
function slotsAfter(slots: Slots | null, operation: Operation, body: Failed | null): Slots | null {
  const slot = slotOf(operation);
  const out: Slots = { ...(slots ?? {}) };
  if (body) {
    out[slot] = body;
    out.last = slot;
  } else delete out[slot];
  return out.pass || out.consolidate ? out : null;
}

/** `model`: the one the host served, when it said. `wrote`: what it wrote, its thinking in, as the host counted it; null when
 *  it did not. `call`: the line of the ask it came from. */
type Answer = { text: string; thought: number; stop: string | null; model: string | null; wrote: number | null; call: Recording };

/** The lease this page holds, as it last wrote it, and the bytes of the memory it read: what the
 *  write at its end may carry, a new set of slices with them. `asked`: whether a call of it left for the
 *  model; `took`: what the host said its calls took, null once one was not said; `energy`: what an automatic
 *  pass was foreseen to take; `said`: whether the page had said that it would leave; `kept`: whether anything of what an
 *  automatic pass wrote stands. */
type Held = {
  id: string; op: Operation; since: string; weight: number; asked: boolean; took: number | null; energy: Energy | null; said: boolean; kept: boolean;
};

const mine = (memory: StoredMemory, held: Held) =>
  memory.running !== null && memory.running.page === PAGE && memory.running.since === held.since;

/** Takes the memory for `op`, by a conditional write: a fresh lease of another refuses
 *  (`memory_busy`); one older than it holds was left by a page that died, and is taken over, the pass it
 *  lost counted. The server's time is read before the write, never inside it. */
async function take(id: string, op: Operation): Promise<Held> {
  const now = await serverTime();
  const since = serverStamp(now);
  let refused = false;
  await changeMemory(id, async (memory) => {
    refused = false;
    const lease = memory.running;
    const at = lease ? serverMs(lease.since) : null;
    if (lease && at !== null && now - at < (lease.ms ?? LEASE_MS)) {
      refused = true;
      return undefined;
    }
    return { memory: { ...afterLost(memory), running: { since, op, page: PAGE } } };
  });
  if (refused) throw busy();
  return { id, op, since, weight: 0, asked: false, took: 0, energy: null, said: true, kept: false };
}

/** A new date for the lease before a call that carries `bytes`, only while it is still this
 *  page's, which says of an automatic pass that its call leaves: whoever finds it lapsed counts
 *  it. Written again, twice at most, while it came back too late for the call to end under it.
 *  Then the pass gives up, as a link that slow cannot hold a lease. */
async function renew(held: Held, bytes: number): Promise<void> {
  for (let i = 0; i < 3; i++) {
    const since = serverStamp(await serverTime());
    let kept = false;
    await changeMemory(held.id, async (memory) => {
      kept = mine(memory, held);
      const running: Lease = { since, op: held.op, page: PAGE, ms: leaseFor(bytes), ...(held.op === "pass" ? { asked: true } : {}) };
      return kept ? { memory: { ...memory, running } } : undefined;
    });
    if (!kept) throw busy();
    held.since = since;
    if ((await serverTime()) - serverMs(since)! <= LEASE_CALL_MS) return;
  }
  throw new DataError("The link is too slow to keep the memory.", { kind: "network" });
}

/** Lets go of the lease, with what `then` writes beside it; at best: a lease that cannot be lifted
 *  lapses by itself. */
async function lift(held: Held, then: (memory: StoredMemory) => StoredMemory = (m) => m): Promise<void> {
  try {
    await changeMemory(held.id, async (memory) =>
      (mine(memory, held) ? { memory: then({ ...memory, running: null }) } : undefined));
  } catch {
    // It lapses by itself.
  }
}

/** Keeps a failure beside the lease, which stays: a call whose answer was lost may still be
 *  running, and paid for, and the lease keeps every other pass away until it lapses. Counted here, it is
 *  not counted again then. At best. */
async function keepWith(held: Held, then: (memory: StoredMemory) => StoredMemory): Promise<void> {
  try {
    await changeMemory(held.id, async (memory) =>
      (mine(memory, held) ? { memory: then({ ...memory, running: settledLease(memory.running) }) } : undefined));
  } catch {
    // Said by the next pass, or by nothing.
  }
}

/** The ceiling of a pass's own, under a way: that of a reply, never under what its JSON needs. A way that sets no room
 *  gives it that least, where the server sends none: here a call with none is weighed, and taken, at all its model could
 *  write. Never more than its model writes at once. */
const ownRoom = ({ reply_room }: Way, limits: Limits): number =>
  Math.min(passCeiling(reply_room === null ? null : hostReply(reply_room, null, limits).sent) ?? MIN_ANSWER_TOKENS, mostWritten(limits));

/** Of what is known of the models a pass may be answered by, that of the one known to reason; null when none is. */
export const reasoningOf = (rows: readonly (ModelRow | null)[]): ModelRow | null => rows.find((row) => row?.reasons === 1) ?? null;

/** What a pass is asked of: the model, the one that will serve it, what it may be sent, what is known of the one served last and of this one (`rows`),
 *  and what the host counts of this story for each token the engine estimates. */
export type Asked = { model: string; served: string; limits: Limits; rows: readonly (ModelRow | null)[]; ratio: number };

/** The ceilings of a pass of this prompt: its own (`own`), what the window leaves beside the prompt, never past what a
 *  plain call of this model may write (`left`), the room an earlier answer showed it needs (`room`), in this page or as
 *  another kept it, and the one it is asked with first. A model known to reason is sent at once the room a second ask would
 *  give it, where the server sends it no ceiling: its thinking would fill the first one's, and every page opened since would
 *  pay for that lost answer again. */
export function roomsFor(
  payload: Parameters<typeof promptTokens>[0], way: Way, { model, limits, rows }: Omit<Asked, "ratio" | "served">,
): { own: number; left: number; room: number; first: number } {
  const own = ownRoom(way, limits);
  const left = Math.min(windowLeft(payload, limits.window), mostWritten(limits));
  const room = Math.max(learned.get(model) ?? 0, ...rows.map((row) => row?.pass_room ?? 0), reasoningOf(rows) === null ? 0 : MORE_ROOM_TOKENS);
  return { own, left, room, first: firstAsk(own, room, left) };
}

/** What a pass over this prompt is foreseen to take, which most often `writes` that much, its thinking in. `again`: one the
 *  person asks for, whose answer is asked for a second time when it runs out of its room: that is in what it may take at
 *  most. `later`: how long after this is said it leaves, for one that a reply sets off. */
export function passEnergy(
  payload: Parameters<typeof promptTokens>[0], writes: number, way: Way, asked: Asked, price: Price, again: boolean, later = 0,
): Foreseen {
  const { own, left, room, first } = roomsFor(payload, way, asked);
  const its = { writes, most: first, price, ratio: asked.ratio, reasoning: null, model: asked.served, later };
  const energy = energyOfPrompt(payload, its);
  const { second } = secondAsk(own, room, left, STOPPED_FOR_LENGTH, 0, true, false);
  if (!again || second === null) return energy;
  return { ...energy, most: energy.most + energyOfPrompt(payload, { ...its, writes: 0, most: second }).most };
}

/** What a pass most often writes, its thinking in: as its model's were counted, and never less than its replies showed of its
 *  thinking, which it may have begun since; else as one was on the platform, with that thinking. */
export function writesOf(rows: Asked["rows"]): number {
  const counted = rows.map((row) => passWrites(row ?? {})).filter((wrote) => wrote !== null);
  const thinking = thinkingTaken(reasoningOf(rows) ?? {});
  return counted.length ? Math.max(...counted, thinking) : FORECAST_WRITES.pass + thinking;
}

/** The same of a Condense, whose length nobody has counted yet. */
export const condenseWrites = (rows: Asked["rows"]): number => FORECAST_WRITES.condense + thinkingTaken(reasoningOf(rows) ?? {});

/** Whom a pass of this story is asked of, whose replies name the model served last, and its price. Refused when there is no
 *  model to ask. */
async function askedOf(messages: readonly Message[]): Promise<Asked & { price: Price }> {
  const model = modelToAsk();
  const served = servedBefore(messages, model);
  const rows = await Promise.all([...new Set([served, model])].map((name) => readLearned(name)));
  return {
    model, served, limits: limitsNow(model), rows, ratio: ratioIn(messages, { model_id: model, model: served }, rows[0]),
    price: priceWith(priceNow(served), rows[0], served),
  };
}

/** The model's answer to a pass, asked again once, with more room, if it ran out of it: the
 *  server's `_ask`. An automatic one is not: it was said to take what one ask does, and the room it lacked is kept for the
 *  next, which says it. Nor is one foreseen to take more than HEAVY asked at all: it waits for the person, who is told so. And
 *  one that the page had not said (`said`) goes no further: it is on the next line. The lease is
 *  renewed before each call. A call whose answer was lost throws `model_connection_lost`, its lease to be kept. An answer that does not read is of no use to anyone, whatever is asked after it. */
async function ask(
  held: Held, payload: { system: string; messages: { role: string; content: string }[] }, way: Way,
  reads: (text: string) => boolean, to: Asked & { price: Price }, who: Who,
): Promise<Answer> {
  const { model, limits, rows } = to;
  const { own, left, room, first } = roomsFor(payload, way, to);
  if (held.op === "pass") {
    const { likely, most } = passEnergy(payload, writesOf(rows), way, to, to.price, false);
    held.energy = { likely, most };
    if (held.energy.likely > HEAVY) {
      throw new DataError("This update of the memory would take a lot of Energy: it waits for the person.", { kind: "memory_heavy" });
    }
    if (!held.said) throw new DataError("Nobody was told that this update would leave.", { kind: "memory_unsaid" });
  }
  const turns = payload.messages.map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: m.content }) as const);
  const tokens_in = asCounted(promptTokens(payload), rows[0]);
  let attempt = 0;
  const took = (credits: number | null) => (held.took = held.took === null || credits === null ? null : held.took + credits);
  const call = async (maxTokens: number): Promise<Answer> => {
    const request = { system: payload.system, messages: turns, model, maxTokens, mark: keys.memory(held.id) };
    // The answer comes down, and its facts go up again in the write after it.
    await renew(held, kv.sizeOf(request) + held.weight + 2 * TOKEN_BYTES * maxTokens);
    if (!held.asked && held.energy) say({ conversation_id: held.id, energy: held.energy, over: false });
    held.asked = true;
    const line = recording(who, { model, attempt: attempt++, tokens_in });
    const answer = await answeredBy(line, complete(request), (text) => !reads(text)).catch((error: unknown) => {
      // Refused for its price, it was for nothing; of any other failure the host says nothing.
      took(kindOf(error) === "model_no_credit" ? 0 : null);
      throw error;
    });
    took(answer.usage.credits);
    const { output, reasoning } = answer.usage;
    // None counted is none told, as its text is there.
    const wrote = output || null;
    return { text: answer.text, thought: reasoning ?? 0, stop: answer.stop, model: answer.model, wrote, call: line };
  };
  // An answer that shows its model reasons says so whether or not it reads, as soon as it is there:
  // the next ceiling leaves room for it, a turn's as a pass's.
  const asked = async (maxTokens: number): Promise<Answer> => {
    const answer = await call(maxTokens);
    if (showsThinking(answer.text, answer.thought, answer.stop)) learnReasons(answer.model, model);
    const good = reads(answer.text);
    // Had there been all the room a plain call may have: what the next needs, whatever this prompt left of it.
    const { second: more } = secondAsk(maxTokens, 0, mostWritten(limits), answer.stop, answer.thought, pyStrip(answer.text) !== "", good);
    if (more !== null) learned.set(model, more);
    const filled = !good && answer.stop === STOPPED_FOR_LENGTH;
    if (held.op !== "consolidate" && (good || filled)) learnPass(answer.model, model, { wrote: answer.wrote, filled, room: more });
    return answer;
  };
  let answer: Answer;
  try {
    answer = await asked(first);
  } catch (error) {
    // The host weighs a request by the most it may write: the wider room can be refused for its
    // price where a pass's own is not.
    if (kindOf(error) !== "model_no_credit" || first <= own) throw error;
    answer = await asked(own);
  }
  const { second } = secondAsk(own, room, left, answer.stop, answer.thought, pyStrip(answer.text) !== "", reads(answer.text));
  if (second === null || held.op === "pass") return answer;
  let again: Answer;
  try {
    again = await asked(second);
  } catch (error) {
    // Refused for the room it asked: the first answer's failure stands.
    if (kindOf(error) !== "model_connection_lost" && kindOf(error) !== "memory_busy" && kindOf(error) !== "network") return answer;
    throw error;
  }
  return again;
}

/** One operation of the memory under its lease, for one conversation at a time in this page. A
 *  failure is kept for the conversation to tell (`failed`) unless it says nothing failed; an
 *  automatic pass that failed waits MAINTENANCE_EVERY - 1 whole replies, and the one that makes MISSES_MOST in a
 *  row, each having asked the model, says that the automatic memory stopped. One whose answer a change made useless is
 *  none of them: its lease is let go as the change is seen. A call whose answer was
 *  lost keeps the lease until it lapses. */
async function underLease<T>(id: string, op: Operation, work: (held: Held) => Promise<T>): Promise<T> {
  if (working.has(id)) throw busy();
  working.set(id, op);
  let held: Held | null = null;
  // Whether the conversation now says why it failed, which whoever shows it has to read: one may fail before its call.
  let explained = false;
  try {
    held = await take(id, op);
    return await work(held);
  } catch (error) {
    if (held) {
      const kind = kindOf(error);
      const kept = kind !== undefined && NOT_FAILURES.has(kind) ? null : bodyOf(error, op);
      explained = kept !== null;
      // One refused for its price took nothing: it waits as any, and the memory goes on once there is Energy for it.
      const missed = op === "pass" && held.asked && kind !== "model_no_credit";
      const failedNow = (memory: StoredMemory): StoredMemory => {
        if (missed) return afterMiss(memory, kept);
        return kept ? { ...memory, failed: slotsAfter(memory.failed, op, kept), ...(op === "pass" ? { left: MAINTENANCE_EVERY - 1 } : {}) } : memory;
      };
      // Busy: the lease is no longer this page's, and nothing is written.
      if (kind === "model_connection_lost") await keepWith(held, failedNow);
      else if (kind !== "memory_busy") await lift(held, failedNow);
    }
    throw error;
  } finally {
    working.delete(id);
    // Its memory is written and let go: whoever hears it may read what comes next.
    if (op === "pass" && held && (held.asked || explained)) say({ conversation_id: id, over: true, took: held.took, kept: held.kept });
  }
}

/** What a pass over `window` is asked, of the memory as it was read (`read`): the turns it has not read yet, with its
 *  facts in force, whose labels are those of the prompt. `built` is null when there is no turn to read. */
export function extractionOf(inputs: Pick<TurnInputs, "character" | "persona">, read: StoredMemory, window: Message[]) {
  const existing = read.facts.filter(inForce).sort(factOrder);
  const built = buildExtractionPayload({
    character: inputs.character, persona: inputs.persona,
    conversation: { summary: read.summary, summary_own: read.summary_own, memory_position: read.position },
    messages: window, memories: existing, forgotten: forgottenOf(read.facts),
  });
  return built && { ...built, existing };
}

/** The same, of no more turns than the window we count holds beside the answer: the oldest of them, as the next pass reads on
 *  from there, and no turn is passed over. However much the memory alone takes, a quarter of the window is theirs: one that
 *  knows much would read a turn at a time, each time with all it knows. And never fewer than one, however long. */
export function extractionWithin(inputs: Parameters<typeof extractionOf>[0], read: StoredMemory, window: Message[], way: Way, asked: Asked) {
  const whole = extractionOf(inputs, read, window);
  if (whole === null) return null;
  const { limits, ratio } = asked;
  const { own, room } = roomsFor({ system: "", messages: [] }, way, asked);
  const most = Math.floor((limits.window - CONTEXT_MARGIN - Math.min(Math.max(own, room), mostWritten(limits))) / Math.max(1, ratio));
  if (promptTokens(whole.payload) <= most) return whole;
  const first = (turns: number) => extractionOf(inputs, read, whole.turns.slice(0, turns));
  // What the person says out of the story is no turn to read alone.
  let least = 1;
  while (first(least) === null) least++;
  const held = Math.max(most, promptTokens(first(least)!.payload) + Math.floor(limits.window / 4));
  if (promptTokens(whole.payload) <= held) return whole;
  let [low, high] = [least, whole.turns.length];
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (promptTokens(first(middle)!.payload) <= held) low = middle;
    else high = middle;
  }
  return first(low)!;
}

/** What a Condense is asked, of the memory as it was read: the model's facts of each older pass, by the pass that wrote
 *  them; null when they are too few to be worth it. */
export function condensationOf(inputs: Pick<TurnInputs, "character" | "persona">, read: StoredMemory) {
  const groups = consolidationGroups(read.facts.filter(inForce).sort(factOrder), read.rows.map((r) => r.p));
  const sent = groups.flatMap((group) => group.facts);
  if (sent.length < MIN_FACTS_TO_CONSOLIDATE) return null;
  return { payload: buildConsolidationPayload({ character: inputs.character, persona: inputs.persona, groups }), groups, sent };
}

/** What a pass changes of a fact it finds, corrects or sets aside. */
const factState = (f: StoredFact) => JSON.stringify([f.id, f.content, f.corrected_at, f.outdated_at ?? null]);

/** Whether anything stands of what an automatic pass that read up to `top` made of the memory `before`: that it has read so
 *  far, or a fact. A person may have changed, while the model read, a message it was given: the memory is then taken back to
 *  before that message, here as it would be by the next reading of the story, and the pass may have been for nothing. */
async function standing(id: string, before: StoredMemory, written: StoredMemory, top: number): Promise<boolean> {
  let now: StoredMemory | null = written;
  try {
    const got = await story.head(id);
    if (got && memoryDue(got.story, written)) now = await settleOwed(id, got.story);
  } catch {
    // The next reading takes it back.
  }
  if (now === null || now.position >= top) return now !== null;
  const were = new Set(before.facts.map(factState));
  const made = new Set(written.facts.map(factState).filter((state) => !were.has(state)));
  return now.facts.some((f) => made.has(factState(f)));
}

/** A pass: the turns the memory has not read, read by the model for new facts and a new summary,
 *  and what it says written, the lease lifted in that same write. The story is read after the
 *  lease, never before: every change the memory took into account is then in what it reads. The
 *  engine reads the newest MAX_TURNS_PER_RUN of the turns it has not read, as the server's does: a
 *  memory taken back far behind its story reads its end, and what lies before is not read again. Of these, those the window
 *  holds (`extractionWithin`): the rest is the next pass's.
 *  Whether the lease is still this page's is told by the renewal before each call and by the
 *  write at the end, not by the memory read here. */
async function remember(id: string, op: "pass" | "extract", holdBack: number, said = true): Promise<ExtractResult> {
  return underLease(id, op, async (held) => {
    held.said = said;
    const inputs = await readInputs(id);
    const read = inputs.memory;
    if (!read) throw busy();
    if (inputs.incomplete) throw incomplete();
    held.weight = weightOf(read);
    const seen = inputs.story.edit_n ?? 0;
    const turn = await turnRoot.read(id);
    const writing = turn?.root.turn?.base.target ?? null;
    const window = passWindow(inputs.messages, writing, holdBack);
    const way = wayFor(inputs.conversation, inputs.settings);
    const to = extractionOf(inputs, read, window) && await askedOf(inputs.messages);
    const built = to && extractionWithin(inputs, read, window, way, to);
    if (to === null || built === null) {
      const none = { facts_added: [], facts_corrected: [], summary: read.summary, memories: factsOf(id, read) };
      if (op === "pass" || !(isPaused(read) || read.failed?.pass)) {
        await lift(held);
        return none;
      }
      // Asked for by the person, to start again what had stopped or failed: nothing is left of that to wait for.
      const { changed } = await changeMemory(id, async (now) => (mine(now, held) ? { memory: succeeded({ ...now, running: null }, op) } : undefined));
      if (!changed) throw busy();
      return { ...none, ...(isPaused(read) ? { restarted: true as const } : {}) };
    }
    const { existing } = built;
    const top = built.turns[built.turns.length - 1].position;
    // The labels the prompt gave: a fact added by hand meanwhile would move them in a new list.
    const labels = factLabels(existing);
    const reads = (text: string) => {
      const parsed = parseLlmJson(text);
      return parsed !== null && !unreadableFacts(parsed);
    };
    const answer = await ask(held, built.payload, way, reads, to, forConversation("memory", inputs));
    const parsed = parseLlmJson(answer.text);
    if (parsed === null) throw unreadable(answer, "Unreadable memory response (JSON expected).");
    // Kept, it would count its turns as read with nothing taken from them: the next pass reads them.
    if (unreadableFacts(parsed)) throw unreadable(answer, "Unreadable memory response: none of its facts can be read.");

    let outcome = "written" as "written" | "busy" | "story" | "facts";
    let before = read;
    let added: string[] = [];
    let corrected: string[] = [];
    const done = await changeMemory(id, async (now) => {
      outcome = "written";
      if (!mine(now, held)) {
        outcome = "busy";
        return undefined;
      }
      const inForceNow = now.facts.filter(inForce);
      // Another page took the memory back for a change this pass did not read: what it read may
      // be the old text. A fact forgotten meanwhile counts too: the person took it out before the
      // answer was kept.
      if (now.edits_seen > seen) outcome = "story";
      else if (!existing.every((f) => inForceNow.some((x) => x.id === f.id && x.content === f.content))) outcome = "facts";
      if (outcome !== "written") return { memory: { ...now, running: null } };
      const plan = planMemoryChanges(parsed, [...inForceNow].sort(factOrder), top, {
        labels, firstPosition: built.turns[0].position, forgotten: forgottenOf(now.facts).map((f) => f.content),
      });
      const changed = applied(now.facts, plan, top);
      ({ added, corrected } = changed);
      let memory: StoredMemory = { ...now, facts: changed.facts };
      let texts: Texts = new Map();
      // The cursor only over the memory as the pass read it: a rewind landed meanwhile, or a summary
      // a person typed, stays where it put the memory, and the next pass reads these turns.
      const asRead = now.position === read.position && now.summary === read.summary && same(now.rows, read.rows);
      before = now;
      if (asRead) {
        const summary = summaryAfter(now.summary, now.summary_own, parsed);
        ({ memory, texts } = remembered(memory, top, summary === now.summary ? null : summary));
      }
      return {
        memory: { ...succeeded({ ...memory, running: null }, op), edits_seen: Math.max(now.edits_seen, seen) },
        texts,
      };
    });
    if (outcome !== "written") answer.call.discarded();
    if (outcome === "busy") throw busy();
    if (outcome === "story") throw changedStory();
    if (outcome === "facts") throw changedFacts("A fact changed while the model read the story.");
    const after = done.memory as StoredMemory;
    if (op === "pass") held.kept = await standing(id, before, after, top);
    const shown = factsOf(id, after);
    return {
      facts_added: shown.filter((f) => added.includes(f.id)),
      facts_corrected: shown.filter((f) => corrected.includes(f.id)),
      summary: after.summary, memories: shown,
    };
  });
}

/** The changes of `plan` made to `facts`, as the server's `_apply` makes them: what it drops is set
 *  aside from the newest turn read (`top`), which a cut before gives back; what it corrects keeps
 *  what it said, and each earlier correction, for a cut back before them; what it adds, the facts
 *  in force do not say already. The ids of the facts added, and of those that now say something
 *  else. */
export function applied(facts: readonly StoredFact[], plan: MemoryPlan, top: number): {
  facts: StoredFact[]; added: string[]; corrected: string[];
} {
  let out = plan.delete.reduce((all, gone) => outdate(all, gone, top), [...facts]);
  const corrected: string[] = [];
  out = out.map((f) => {
    const content = Object.hasOwn(plan.update, f.id) ? plan.update[f.id] : null;
    // A fact restated word for word keeps what it said before an earlier correction.
    if (content === null || content === f.content) return f;
    corrected.push(f.id);
    const earlier: [number, string][] = [...(f.earlier_corrections ?? [])];
    if (f.corrected_at !== null) earlier.push([f.corrected_at, f.previous_content ?? f.content]);
    return { ...f, content, previous_content: f.content, corrected_at: top, ...(earlier.length ? { earlier_corrections: earlier } : {}) };
  });
  const added: string[] = [];
  for (const fact of plan.add) {
    if (out.some((f) => inForce(f) && f.content === fact.content)) continue;
    const made = newFact(fact.content, fact.source_position);
    out = [...out, made];
    added.push(made.id);
  }
  return { facts: out, added, corrected };
}

/** What a Condense's `merged` plan makes of `facts`, as the server writes it: a fact its group's
 *  merge repeats stays as it is; the others go, and those found out of date are set aside, before
 *  the merged facts come, at the newest turn of the facts they replace: one of them that says the
 *  same is no double of a fact that is going. `sent`: the facts it was given. */
export function condensed(facts: readonly StoredFact[], merged: ConsolidationPlan, sent: readonly StoredFact[]): StoredFact[] {
  const originals = new Map(sent.map((f) => [f.id, f]));
  const going = new Set(merged.groups.flatMap((group) =>
    group.replaces.filter((id) => !group.facts.includes(originals.get(id)?.content ?? ""))));
  let out = facts.filter((f) => !going.has(f.id));
  for (const fact of merged.outdated) out = outdate(out, fact.id, fact.at);
  for (const group of merged.groups) {
    for (const content of group.facts) {
      if (!out.some((f) => inForce(f) && f.content === content)) out = [...out, newFact(content, group.source_position)];
    }
  }
  return out;
}

/** A Condense: the model's facts nobody pinned of the older passes, each pass's merged among
 *  themselves into a shorter, denser set, written only while each of them is as it was sent. */
async function condense(id: string): Promise<ConsolidateResult> {
  return underLease(id, "consolidate", async (held) => {
    const inputs = await readInputs(id);
    const read = inputs.memory;
    if (!read) throw busy();
    held.weight = weightOf(read);
    const built = condensationOf(inputs, read);
    if (built === null) {
      throw new DataError("Too few facts to consolidate: only the model's unpinned facts of older passes are merged.", {
        kind: "too_few_facts", status: 409,
      });
    }
    const { payload, groups, sent } = built;
    const merge = (text: string) => planConsolidation(parseLlmJson(text), groups);
    const way = wayFor(inputs.conversation, inputs.settings);
    const answer = await ask(held, payload, way, (text) => merge(text) !== null, await askedOf(inputs.messages), forConversation("consolidation", inputs));
    const merged = merge(answer.text);
    if (merged === null) throw unreadable(answer, "Unreadable consolidation — try again.");

    let outcome = "written" as "written" | "busy" | "facts";
    let before = 0;
    const done = await changeMemory(id, async (now) => {
      outcome = "written";
      if (!mine(now, held)) {
        outcome = "busy";
        return undefined;
      }
      const inForceNow = now.facts.filter(inForce);
      before = inForceNow.length;
      // Refused when a fact sent changed since: its old text may be inside a merged one. Its
      // position counts too, as a merged fact takes the newest of those it replaces, which a cut
      // may have moved.
      const still = movableFacts(inForceNow);
      if (!sent.every((m) => still.some((x) => x.id === m.id && x.content === m.content && x.source_position === m.source_position))) {
        outcome = "facts";
        return { memory: { ...now, running: null } };
      }
      const facts = condensed(now.facts, merged, sent);
      return { memory: { ...now, facts, running: null, failed: slotsAfter(now.failed, "consolidate", null) } };
    });
    if (outcome !== "written") answer.call.discarded();
    if (outcome === "busy") throw busy();
    if (outcome === "facts") throw changedFacts("The facts changed while the model merged them.");
    const after = done.memory as StoredMemory;
    const shown = factsOf(id, after);
    return { before, after: shown.length, memories: shown };
  });
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The bytes of a memory's facts, lines and summary: what a write may carry when it cuts them into
 *  a new set of slices. */
const weightOf = (memory: StoredMemory) => kv.sizeOf({ facts: memory.facts, rows: memory.rows, summary: memory.summary });

/** Remember, asked for: every turn the memory has not read, the newest too. */
export const extract = (id: string): Promise<ExtractResult> => remember(id, "extract", 0);

/** Condense, asked for. */
export const consolidate = (id: string): Promise<ConsolidateResult> => condense(id);

/** After a whole reply written by this page: what the memory owes the story settled, then a pass
 *  when one is due, the newest HOLD_BACK messages left unread. Never throws, and keeps nothing of
 *  a failure the pass itself does not keep. `said`: whether the page had said that this reply would set one off
 *  (`isSaidToCome`); `looked`: says that it has looked (`lookComing`). */
export function scheduleIfDue(id: string, said = true, looked: () => void = lookComing(id, said)): void {
  kv.later(() => passIfDue(id, said, looked).catch(() => undefined).finally(looked));
}

async function passIfDue(id: string, said: boolean, looked: () => void): Promise<void> {
  // Another operation of this page runs: the next reply asks again, as the server's does.
  if (working.has(id)) return;
  const [got, read, app] = await Promise.all([
    story.read(id, undefined, { listed: true }),
    readMemory(id, undefined, { listed: true }),
    kv.readListed<{ values?: Record<string, unknown> }>(keys.settings),
  ]);
  if (!got || !read) return;
  let memory = read.memory;
  // Counted on the memory once it owes nothing: a change that takes it far back makes a pass due now.
  if (memoryDue(got.story, memory)) memory = (await settleOwed(id, got.story)) ?? memory;
  // A lease of another page still holds: the next reply asks again, and the wait counts nothing.
  const lease = memory.running;
  const holds = lease !== null && (await fresh(lease.since, lease.ms ?? LEASE_MS));
  if (holds && lease.page !== PAGE) return;
  const lost = !holds && lease?.asked === true;
  if (isPaused(memory)) return;
  if (memory.left > 0 || lost) {
    // Counted on the fresh value: two pages that finish a reply at once count two, and one lost pass.
    let waits = false;
    let stopped = false;
    await changeMemory(id, async (now) => {
      const counted = lost && now.running?.since === lease.since && now.running.page === lease.page ? afterLost(now) : now;
      stopped = counted !== now && isPaused(counted);
      if (isPaused(counted)) {
        waits = true;
        return counted === now ? undefined : { memory: counted };
      }
      if (counted.left <= 0) {
        waits = false;
        return undefined;
      }
      const after = leftAfterReply(counted.left);
      waits = after.waits;
      return { memory: { ...counted, left: after.left } };
    });
    // That lost one was the last the memory allows itself.
    if (stopped) say({ conversation_id: id, over: true, took: null, kept: false });
    if (waits) return;
  }
  // In the same step as the pass is in `working`: one of the two always says what the next reply will find.
  looked();
  if (passDue(got.messages, memory.position, app?.value.values?.auto_memory)) await remember(id, "pass", HOLD_BACK, said);
}

/** What a conversation says of its memory, from its root: an operation under way while its lease
 *  is fresh, and which; why the pass or a Condense last failed, or, for a Remember whose page
 *  closed before its answer, that its window was closed (its lease lapsed, nothing written). */
export async function memoryState(memory: StoredMemory | null): Promise<{
  running: boolean; operation: Operation | null; error: Failed | null;
}> {
  const lease = memory?.running ?? null;
  const alive = lease !== null && (await fresh(lease.since, lease.ms ?? LEASE_MS));
  const failed = memory?.failed ? memoryFailure(memory.failed) : null;
  const lost = lease !== null && !alive && lease.op === "extract"
    ? { error: "The window that was updating the memory was closed before it was done.", kind: "window_closed", operation: "extract" as const }
    : null;
  return { running: alive, operation: alive ? lease.op : null, error: failed ?? lost };
}
