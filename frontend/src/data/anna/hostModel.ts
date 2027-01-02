/** What the page learned of each model the host served, kept in `hm/{name}` as the server keeps it
 *  on an AI's row: written after a reply, read by the next turn for the prompt it builds. */
import { isRecord } from "@/engine/llmJson";
import { pyLstrip, stripThought } from "@/engine/text";
import type { Message } from "@/types";
import type { Asking } from "../types";
import * as kv from "./kv";
import { farUnder, passLesson, ratioOf, thoughtThrough, type Earlier, type ModelRow } from "./learning";
import { STOPPED_FOR_LENGTH } from "./model";
import { keys } from "./schema";

/** The storage refuses a segment of a key past 128 characters, and a key past 1,024: a name the
 *  host gives that could not be a key is learned nothing of, and its turns are built as for a
 *  model never measured. A name with a slash, as `vendor/model`, is a key one level deeper under
 *  `hm/`: read by its whole key, it is never taken for another. */
const SEGMENT_MOST = 128;
const NAME_MOST = 1_000;

const learnable = (name: string) =>
  name.length > 0 && name.length <= NAME_MOST && name.split("/").every((part) => part.length > 0 && part.length <= SEGMENT_MOST);

/** The model the host last served for a reply of this story asked of `asked`, as the reply keeps
 *  it: the one the next turn will most likely be served, and so the one whose figures it reads.
 *  The one asked for when no reply says. */
export function servedBefore(messages: readonly Pick<Message, "role" | "meta">[], asked: string): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const usage = messages[i].role === "assistant" ? messages[i].meta?.usage : null;
    if (isRecord(usage) && usage.model_id === asked && typeof usage.model === "string" && usage.model) return usage.model;
  }
  return asked;
}

/** The models an answer of this page showed to reason: known here at once, whatever the link does
 *  of the writing that tells the other pages. */
const shown = new Set<string>();

/** What an update of the memory of this page taught of each model, until it is written: what the next takes is said as soon
 *  as this one is over. */
const taught = new Map<string, Partial<ModelRow>>();

/** What was learned of a model; null when nothing was, or it cannot be read now: the turn is then
 *  built as for a model never measured, which only keeps a wider margin. */
export async function readLearned(name: string, asking?: Asking): Promise<ModelRow | null> {
  if (!learnable(name)) return null;
  let kept: ModelRow | null = null;
  try {
    kept = (await kv.readListed<ModelRow>(keys.hostModel(name), asking))?.value ?? null;
  } catch {
    // Built as for a model never measured.
  }
  const more = { ...taught.get(name), ...(shown.has(name) ? { reasons: 1 } : {}) };
  return Object.keys(more).length ? { ...kept, ...more } : kept;
}

/** The last two whole replies of the story the host counted for the model asked and the model
 *  served, oldest first: what it read of each, and what the engine had estimated. `leaving`: the
 *  reply being rewritten, which is not one of them. The server's rule, held to its cases. */
export function countedBefore(
  messages: readonly { id?: string; role: string; meta?: Record<string, unknown> | null }[],
  call: { model_id: string; model: string },
  leaving: string | null,
): Earlier {
  const found: Earlier = [];
  for (const message of messages) {
    const meta = message.meta ?? {};
    const usage = meta.usage;
    const context = meta.context;
    if ((leaving !== null && message.id === leaving) || message.role !== "assistant" || !isRecord(usage) || !isRecord(context)
      || usage.model_id !== call.model_id || usage.model !== call.model) continue;
    const prompt = usage.prompt;
    const estimate = context.used_tokens;
    // Python's int, which a bool is too.
    const isInt = (value: unknown) => Number.isInteger(value) || typeof value === "boolean";
    if (isInt(prompt) && isInt(estimate)) found.push([prompt as number, estimate as number]);
  }
  return found.slice(-2);
}

/** What the host counts of a prompt of this story for each token the engine estimates: as its newest counted reply showed,
 *  which is of its own language and its own words; else as the replies of its model did on average. So it is where that count
 *  is far under its estimate: a page that ends a reply whose root says nothing of what its prompt was estimated at goes by
 *  the story as it is by then, which a person may have made longer meanwhile. */
export function ratioIn(messages: Parameters<typeof countedBefore>[0], call: Parameters<typeof countedBefore>[1], learned: ModelRow | null): number {
  const last = countedBefore(messages, call, null).at(-1);
  if (last && last[0] > 0 && last[1] > 0 && !farUnder(last[0], last[1], Math.min(ratioOf(learned), 1))) return last[0] / last[1];
  return ratioOf(learned);
}

/** The newest replies of a story that the host counted for the model asked and the model served, newest first: what each
 *  `wrote`, its thinking in, and the words of it that are `shown`. */
export function wroteLately(
  messages: readonly Pick<Message, "role" | "content" | "meta">[], call: { model_id: string; model: string }, most: number,
): { wrote: number; shown: string }[] {
  const found: { wrote: number; shown: string }[] = [];
  for (let i = messages.length - 1; i >= 0 && found.length < most; i--) {
    const { role, content, meta } = messages[i];
    const usage = role === "assistant" ? meta?.usage : null;
    if (isRecord(usage) && usage.model_id === call.model_id && usage.model === call.model && typeof usage.completion === "number") {
      found.push({ wrote: usage.completion, shown: content });
    }
  }
  return found;
}

/** Whether a reply's words show its model reasoned first, as the server reads them. */
export const thoughtFirst = (raw: string) => pyLstrip(raw).startsWith("<think>");

/** What an update of the memory taught, of the model served and of the one `asked`, as `learnReasons` does: how much it
 *  `wrote`, its thinking in, whether that `filled` its room, and the `room` the next needs, if more. */
export function learnPass(served: string | null, asked: string, took: { wrote: number | null; filled: boolean; room: number | null }): void {
  const { wrote, filled, room } = took;
  for (const name of new Set([served || asked, asked])) {
    const change = (current: ModelRow): Partial<ModelRow> => ({
      ...(wrote === null ? {} : passLesson(current, { wrote, filled })), ...(room === null ? {} : { pass_room: room }),
    });
    void learn(name, (current) => {
      const now = change(current);
      taught.set(name, now);
      return now;
    }).then(() => taught.delete(name));
    if (!taught.has(name)) taught.set(name, change({}));
  }
}

/** What a turn taught of the model served, written in its root by one conditional update, so that
 *  two replies ending together both count. At best: a reply is never held for it. `change` gets
 *  the model as it is kept now, `{}` for one never kept, and gives back what to write over it. */
export async function learn(name: string, change: (current: ModelRow) => Partial<ModelRow>): Promise<void> {
  if (!learnable(name)) return;
  try {
    await kv.update<ModelRow>(keys.hostModel(name), (current) => ({ ...(current ?? {}), ...change(current ?? {}) }), { create: true });
  } catch {
    // The next reply teaches it again.
  }
}

/** Whether an answer shows that its model reasons: by the host's count, which it gives only when it
 *  has one, by the thinking written first, or by a room that ran out before a word was written. */
export const showsThinking = (raw: string, thought: number, stop: string | null): boolean =>
  thought > 0 || thoughtFirst(raw) || (stop === STOPPED_FOR_LENGTH && stripThought(raw) === "");

/** An answer no reply of a story keeps (the pen's, a card's, a memory's) showed that its model
 *  reasons: taught of the model served and of `asked`, the one its next ask is built for, as
 *  nothing kept says which was served. `filled`: the room it thought through without a word, when it did: the next
 *  is given more (`thoughtThrough`). Never waited for: nothing hangs on the writing. */
export function learnReasons(served: string | null | undefined, asked: string, filled: number | null = null): void {
  for (const name of new Set([served || asked, asked])) {
    shown.add(name);
    void learn(name, (current) => ({ reasons: 1, ...(filled === null ? {} : thoughtThrough(current, filled)) }));
  }
}
