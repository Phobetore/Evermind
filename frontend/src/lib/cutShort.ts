import type { Translate } from "@/i18n/I18nProvider";
import { isRecord } from "@/engine/llmJson";
import type { Message, TurnFailure } from "@/types";

/** Whether the version of a reply on screen was cut short: the server says which versions were,
 *  by their index, from the first write of one until its last says it is whole. */
export function isCutShort(message: Pick<Message, "meta" | "active_index">): boolean {
  const marks = message.meta?.interrupted;
  return Array.isArray(marks) && marks.includes(message.active_index);
}

/** Whether the end of a turn whose window was closed still speaks of the story's newest message: the
 *  reply it cut short, or the message it left as it was (`unwritten`), the person's with no reply or
 *  the reply no new words were written of. Kept until a newer turn ends, it says nothing of a story
 *  cut back past them since. */
export function closedWindowSpeaksOf(
  unwritten: string | null | undefined, newest: Pick<Message, "id" | "meta" | "active_index"> | undefined,
): boolean {
  if (!newest) return false;
  return unwritten ? newest.id === unwritten : isCutShort(newest);
}

/** Whether the version of a reply on screen was cut by the connection's max tokens rather than by
 *  anyone: the server marks such a version by its index. */
export function isCutAtCeiling(message: Pick<Message, "meta" | "active_index">): boolean {
  const marks = message.meta?.ceiling;
  return isRecord(marks) && Object.hasOwn(marks, String(message.active_index));
}

/** Whether the version of a reply on screen was stopped because it was repeating itself: the server
 *  marks such a version by its index, with what a model is sent of it, and keeps what came before
 *  the repeat with its first time. */
export function isCutForRepeat(message: Pick<Message, "meta" | "active_index">): boolean {
  const marks = message.meta?.repeated;
  return isRecord(marks) && Object.hasOwn(marks, String(message.active_index)) && isRecord(marks[String(message.active_index)]);
}

/** Why the version of a reply on screen is cut, when the connection's max tokens cut it rather than
 *  anyone: the server marks such a version by its index, with the max tokens it was written under,
 *  or none when the connection set none. Null for any other version. */
export function describeCeiling(message: Pick<Message, "meta" | "active_index">, t: Translate): string | null {
  if (!isCutAtCeiling(message)) return null;
  const tokens = ceilingTokens(message);
  return tokens !== null ? t("chat.message.cutAtCeiling", { tokens }) : t("chat.message.cutAtCeilingUnset");
}

/** The max tokens the version on screen was cut at, when the server knows it: only a figure of the
 *  person's own can be lifted. */
export function ceilingTokens(message: Pick<Message, "meta" | "active_index">): number | null {
  if (!isCutAtCeiling(message)) return null;
  const tokens = (message.meta!.ceiling as Record<string, unknown>)[String(message.active_index)];
  return typeof tokens === "number" && tokens > 0 ? tokens : null;
}

/** The AI (its row id) that wrote the version on screen when the connection's max tokens cut it,
 *  as the server stored it beside the mark; null for a version cut before it stored one. */
export function cutAiId(message: Pick<Message, "meta" | "active_index">): string | null {
  const causes = message.meta?.cut;
  const cause = isRecord(causes) ? causes[String(message.active_index)] : null;
  return isRecord(cause) && typeof cause.model_id === "string" ? cause.model_id : null;
}

/** Whether the ceiling `ai` keeps is the one that cut the version on screen, and so lifting it would
 *  have saved it: the AI that wrote it (where the server said which), a ceiling of its own still,
 *  at the figure the reply was cut at. */
export function cutAtCeilingOf(
  message: Pick<Message, "meta" | "active_index">,
  ai: { id: string; reply_cap: { mode: string; tokens: number | null } },
): boolean {
  const by = cutAiId(message);
  return (by === null || by === ai.id) && ai.reply_cap.mode === "fixed"
    && ceilingTokens(message) !== null && ceilingTokens(message) === ai.reply_cap.tokens;
}

/** Whether a reply that only thought did so under the ceiling `ai` keeps by hand, and so lifting it
 *  is what would help: the server says the ceiling it was written under, of which AI; the same AI
 *  answers, still with that figure of its own. */
export function thoughtUnderCeilingOf(
  failure: TurnFailure,
  ai: { id: string; reply_cap: { mode: string; tokens: number | null } },
): boolean {
  const under = failure.kind === "model_only_thought" ? failure.ceiling : undefined;
  return Boolean(under) && under!.mode === "fixed" && typeof under!.tokens === "number"
    && under!.model_id === ai.id && ai.reply_cap.mode === "fixed" && ai.reply_cap.tokens === under!.tokens;
}

/** Why the person's last message has no reply: the failure it says, `true` when it does not say one, null
 *  when it waits for none. */
export function whyUnanswered(last: Pick<Message, "role" | "meta"> | undefined): TurnFailure | true | null {
  const why = last?.role === "user" ? last.meta?.unanswered : null;
  if (why === undefined || why === null || why === false) return null;
  if (!isRecord(why) || typeof why.kind !== "string") return true;
  return { ...why, kind: why.kind, message: typeof why.message === "string" ? why.message : "" };
}

/** The person's messages that keep a mark of their own for being left without a reply: one the server
 *  still says is unanswered, followed by another of theirs and by no reply. The last is not one: the
 *  note under the story speaks for it. */
export function unansweredMarks(messages: Pick<Message, "id" | "role" | "meta">[]): Set<string> {
  const marked = new Set<string>();
  for (const [at, message] of [...messages.entries()].reverse()) {
    if (message.role !== "user") break;
    if (at < messages.length - 1 && message.meta?.unanswered) marked.add(message.id);
  }
  return marked;
}

/** What can be done about a cut reply from the line under it. */
export type CutAction = "extend" | "letEvermind" | "letEvermindRetry" | "longHere" | "retry";

const LENGTHS = ["short", "medium", "long"];

/** Why the version on screen was cut, as the server stored it beside the mark, or null for one it
 *  cannot read: the AI's ceiling at the time, the way's length, and whether its thinking took the
 *  room from a reply that barely began. */
function causeOf(message: Pick<Message, "meta" | "active_index">) {
  const causes = message.meta?.cut;
  const cause = isRecord(causes) ? causes[String(message.active_index)] : null;
  if (!isRecord(cause)) return null;
  const { mode, length, thought } = cause;
  if (mode !== "fixed" && mode !== "auto" && mode !== "unsent") return null;
  if (typeof length !== "string" || !LENGTHS.includes(length)) return null;
  return { mode, length, thought: thought === true };
}

/** The line under a cut reply and the buttons that help, by what cut it. A reply cut before the
 *  cause was stored says what it said then; only a figure of the AI's own can be lifted. No amount
 *  is ever said here. "letEvermind" and "letEvermindRetry" are shown only where the page can lift
 *  the AI's ceiling. A reply stopped for repeating itself is offered to be written again, never to
 *  be continued, and so is one cut at its ceiling whose words repeat (`repeats`, the engine's
 *  `cutRepeat` of its text, which the caller reads once for each text): continued, it would go on
 *  with its repeat. Only the first was stopped: the second, written before replies were stopped
 *  for repeating, ran its loop up to the ceiling and shows all of it, so its line says it repeats,
 *  never that it was stopped. */
export function describeCut(
  message: Pick<Message, "meta" | "active_index">,
  t: Translate,
  repeats = false,
): { text: string; actions: CutAction[] } | null {
  if (isCutForRepeat(message)) return { text: t("chat.message.cutRepeat"), actions: ["retry"] };
  if (repeats && isCutAtCeiling(message)) return { text: t("chat.message.repeats"), actions: ["retry"] };
  if (!isCutAtCeiling(message)) return null;
  const ceiling = describeCeiling(message, t)!;
  const cause = causeOf(message);
  if (!cause) return { text: ceiling, actions: ceilingTokens(message) !== null ? ["letEvermind"] : [] };
  // Its thinking took the room under a figure typed by hand: the reply asked again with it lifted.
  if (cause.mode === "fixed") return { text: ceiling, actions: ["extend", cause.thought ? "letEvermindRetry" : "letEvermind"] };
  if (cause.thought) return { text: t("chat.message.cutThought"), actions: ["extend", "retry"] };
  if (cause.mode === "auto") {
    return {
      text: t(`chat.message.cutRoom.${cause.length}`),
      actions: cause.length === "long" ? ["extend"] : ["extend", "longHere"],
    };
  }
  return { text: t("chat.message.cutAtCeilingUnset"), actions: ["extend"] };
}

/** For display only: the action a cut version left open in its last paragraph, closed, so that a
 *  bare `*` is not shown. Open means an odd number of single asterisks there, `**` not counted
 *  and `\*` not one. The stored text is never changed: Continue lets the model close it. */
export function closeOpenAction(text: string): string {
  const trimmed = text.trimEnd();
  const last = trimmed.split(/\n[ \t]*\n/).pop() ?? "";
  // A run of three is bold and italic: one single and one pair.
  const runs = last.replace(/\\\*/g, "").match(/\*+/g) ?? [];
  const singles = runs.reduce((n, run) => n + (run.length % 2), 0);
  if (singles % 2 === 0) return text;
  // Opened with no word after it yet (a stream often sends the `*` alone): closing it would show
  // `**`, which is no action at all, so it is left out until a word comes. What is left may still
  // hold an open action, as when bold is opened alone inside one.
  const bare = trimmed.match(/(^|\s)\*+$/);
  if (bare) return closeOpenAction(trimmed.slice(0, bare.index).trimEnd());
  // Bold left open inside the action would leave its own `**` shown: `***` closes both.
  const pairs = runs.reduce((n, run) => n + Math.floor(run.length / 2), 0);
  return `${trimmed}${pairs % 2 === 1 ? "***" : "*"}`;
}
