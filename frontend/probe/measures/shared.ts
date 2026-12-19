/** What the measures share: the models they pick on the host's list, the texts they send, a session
 *  opened for one measure and removed after it, a turn read whole with its times, and a refusal as
 *  the host gave it. Every call goes through the edition's own door, as the edition's calls do. */
import { pricesOf } from "@/data/anna/catalog";
import type { AnnaHost, Catalog, CatalogEntry, Frame, RunRequest, TaskComplete } from "@/data/anna/host";
import { unique } from "@/data/anna/kv";
import { amount, FIRST_FRAME_MS } from "@/data/anna/model";

export const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** The services of the list that do not write text. */
const MEDIA = new Set(["image_gen", "image_edit", "video_gen", "tts", "stt", "music_gen"]);

/** A model that writes text, priced by the token. */
export const writesText = (entry: CatalogEntry): boolean =>
  pricesOf(entry.pricing).price_out !== null && !(entry.serviceTypes ?? []).some((type) => MEDIA.has(type));

/** What the list says of a model's thinking, as it came. */
export const thinkingOf = (entry: CatalogEntry): Record<string, unknown> | null => {
  const said: unknown = entry.capabilities?.thinking;
  return isObject(said) ? said : null;
};

/** A model that thinks and whose thinking may be turned off. The list seen says only whether a model
 *  thinks: one that cannot stop is looked for under the names a list would give it, and `catalog`
 *  says every name the list uses, for a name it gives instead to be added here. */
export const canStopThinking = (entry: CatalogEntry): boolean => {
  const said = thinkingOf(entry);
  return writesText(entry) && said?.supported === true && said.canDisable !== false && said.alwaysOn !== true;
};

/** Cheapest first, by the price of what it writes, then of what it reads. */
const byPrice = (a: CatalogEntry, b: CatalogEntry): number => {
  const pa = pricesOf(a.pricing);
  const pb = pricesOf(b.pricing);
  return (pa.price_out ?? Infinity) - (pb.price_out ?? Infinity) || (pa.price_in ?? Infinity) - (pb.price_in ?? Infinity);
};

export const cheapest = (entries: CatalogEntry[]): CatalogEntry | null => [...entries].sort(byPrice)[0] ?? null;
export const dearest = (entries: CatalogEntry[]): CatalogEntry | null => [...entries].sort(byPrice).at(-1) ?? null;

export const windowOf = (entry: CatalogEntry | undefined): number | null => amount(entry?.capabilities?.contextLength);

/** The model that writes text with the smallest window the list says. */
export const smallestWindow = (catalog: Catalog): CatalogEntry | null =>
  catalog.models.filter((entry) => writesText(entry) && windowOf(entry) !== null)
    .sort((a, b) => windowOf(a)! - windowOf(b)!)[0] ?? null;

export const named = (catalog: Catalog, name: string): CatalogEntry | undefined =>
  catalog.models.find((entry) => entry.modelName === name);

/** The model typed beside a button, when the list has it, or else the one the measure picks; null
 *  when there is none: a name the list does not have could not be priced. */
export function modelFor(catalog: Catalog, input: string | undefined, pick: () => CatalogEntry | null | undefined): string | null {
  const typed = input?.trim();
  if (typed) return named(catalog, typed) ? typed : null;
  return pick()?.modelName ?? null;
}

/** Which model the probe asks for, as the edition writes it: a hint the host may not follow. */
export const hint = (model: string) => ({ hints: [{ name: model }] });

/** What a text is counted at for its worst cost: a token every three characters, more than the
 *  plain English words the probe sends ever take. */
export const tokensOf = (text: string): number => Math.ceil(text.length / 3);

/** Plain words, a token each, `words` of them. */
export const words = (count: number): string => " word".repeat(count);

/** Plain words to exactly `chars` characters. */
export const filler = (chars: number): string => words(Math.ceil(chars / 5)).slice(0, chars);

/** `count` letters, one UTF-16 unit, one code point and one byte each. */
export const letters = (count: number): string => "a".repeat(count);

/** A text of `units` UTF-16 units made of one emoji, which takes two units, one code point and four
 *  bytes: what tells apart a limit counted in any of the three. */
export const emoji = (units: number): string => "\u{1F600}".repeat(Math.floor(units / 2));

export const sizes = (text: string) => ({ units: text.length, codePoints: [...text].length, bytes: new TextEncoder().encode(text).length });

/** The system prompt of every session the probe opens: short, so that the turn is what is measured. */
export const SYSTEM = "You are a helpful assistant.";

export type Refusal = { name: unknown; code: unknown; message: string | null; data: unknown };

/** A refusal as the host gave it, thrown or in a frame: its name, its code, its message, and what it
 *  said with it. */
export function refusalOf(error: unknown): Refusal {
  if (!isObject(error)) return { name: null, code: null, message: String(error), data: null };
  return {
    name: error.name ?? null, code: error.code ?? null,
    message: typeof error.message === "string" ? error.message : null, data: error.data ?? null,
  };
}

export const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A turn as it was read live. `meta`: its first frame as it came; `complete`: its end as it came;
 *  the times, in ms from the moment it was sent: to its first frame, to its first word, and the
 *  longest the stream said nothing. `left`: the page stopped reading it before its end. */
export type TurnRead = {
  run_id: string;
  stream_id: string | null;
  meta: Frame | null;
  complete: (TaskComplete & Record<string, unknown>) | null;
  refused: Refusal | null;
  texts: number;
  firstFrameMs: number | null;
  firstTextMs: number | null;
  longestQuietMs: number;
  left: boolean;
};

/** Sends a turn and reads it live to its end, or until `leaveAfter` pieces of text have come. A turn
 *  refused, at once or by a frame, is read as far as it went. */
export async function readTurn(host: AnnaHost, request: Omit<RunRequest, "run_id">, leaveAfter?: number): Promise<TurnRead> {
  const run_id = unique();
  const read: TurnRead = {
    run_id, stream_id: null, meta: null, complete: null, refused: null, texts: 0,
    firstFrameMs: null, firstTextMs: null, longestQuietMs: 0, left: false,
  };
  const sent = host.mono();
  let last = sent;
  try {
    const stream = host.agent.run({ ...request, run_id }, { firstFrameTimeoutMs: FIRST_FRAME_MS });
    for await (const frame of stream) {
      const at = host.mono();
      read.longestQuietMs = Math.max(read.longestQuietMs, at - last);
      last = at;
      read.firstFrameMs ??= at - sent;
      read.stream_id ??= stream.streamId;
      if (frame.event === "run_meta") read.meta = frame;
      if (frame.event === "error") read.refused = refusalOf(frame);
      if (frame.event === "queue_timeout" || frame.event === "task_cancelled") read.refused = { ...refusalOf(frame), code: frame.event };
      const delta = frame.choices?.[0]?.delta;
      if (delta?.task_complete) read.complete = delta.task_complete as TurnRead["complete"];
      if (typeof delta?.content === "string" && delta.content) {
        read.firstTextMs ??= at - sent;
        read.texts++;
        if (leaveAfter !== undefined && read.texts >= leaveAfter) {
          read.left = true;
          break;
        }
      }
    }
  } catch (error) {
    read.refused = refusalOf(error);
  }
  return read;
}

/** What the host said of a call's thinking: what was asked, what was in force, and why. */
export function thinkingFields(said: unknown) {
  const thinking = isObject(said) ? said : null;
  return {
    thinking,
    requested: thinking && "requested" in thinking ? thinking.requested : null,
    effective: thinking?.effective ?? null,
    reason: thinking?.reason ?? null,
  };
}

/** What a turn said of its thinking: in its first frame, or else in its end. */
export const thinkingSaid = (read: TurnRead) =>
  thinkingFields(isObject(read.meta?.thinking) ? read.meta.thinking : read.complete?.thinking);

/** A session for one turn or more, removed after them whatever happens: the probe leaves none
 *  behind. A session refused says so in place of what `work` found; one that could not be removed
 *  says that beside it. */
export async function inSession(
  host: AnnaHost, work: (session: string) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  let session: string;
  try {
    session = (await host.agent.create({ system_prompt: SYSTEM }, null)).app_session_uuid;
  } catch (error) {
    return { sessionRefused: refusalOf(error) };
  }
  try {
    return await work(session);
  } finally {
    // Not left to expire: a session still alive could be counted against the next measure.
    await host.agent.remove({ app_session_uuid: session }).catch((error: unknown) => {
      console.info("[probe]", JSON.stringify({ session, removed: false, refused: refusalOf(error) }));
    });
  }
}
