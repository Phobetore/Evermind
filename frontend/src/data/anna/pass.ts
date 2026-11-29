/** The memory keeping itself, as the server's memory service does: the cadence of the automatic
 *  pass, what a pass reads, the room it is asked with and the second ask with more, and what a
 *  failure says. Each rule is the server's, held to the same cases. */
import { pyStrip } from "@/engine/text";
import { STOPPED_FOR_LENGTH, unwritten } from "./model";

/** Unread replies of the character that make a pass due. */
export const MAINTENANCE_EVERY = 8;
/** Newest messages an automatic pass leaves unread: a reply may still be thrown away. */
export const HOLD_BACK = 4;
/** A pass's JSON is cut, and unreadable, in less than this. */
export const MIN_ANSWER_TOKENS = 2048;
/** A model that reasons before it writes needs room for both: the second ask of a pass that ran out. */
export const MORE_ROOM_TOKENS = 8192;
/** What the engine leaves of a model's window beside a prompt. */
export const CONTEXT_MARGIN = 128;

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
