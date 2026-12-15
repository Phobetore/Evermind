/** The card assistant's job, as the page follows it: which job it has begun, how to keep asking the
 *  server how it stands, and what its end means for the form. Nothing here touches the page. */

import { data, DataError, type Asking, type AssistField, type AssistState, type CharacterInput } from "@/data";
import { fold } from "@/engine";
import type { Translate } from "@/i18n/I18nProvider";
import { describeFailure, isUnanswered } from "@/lib/errors";
import { newId } from "@/lib/utils";
import type { Kind } from "@/types";

const PREFIX = "evermind:assist:";

/** The card's fields the assistant writes, in the order the form shows them. */
export const ASSIST_FIELDS: readonly AssistField[] = [
  "name", "tagline", "description", "personality", "scenario", "greeting",
  "alternate_greetings", "example_dialogues", "tags", "lore_entries",
];

/** A job begun from this page, with what it was asked for: the brief goes back in its box. */
export interface RememberedJob {
  id: string;
  brief: string;
  kind: Kind;
  /** The entries the lorebook had when the job was asked for (`toldOf`): kept with the job, which may
   *  end after a save, a reload, or on a page opened since. */
  told: string[];
}

/** A short stand-in for the keywords of an entry, as a save keeps them: the 53 bits of cyrb53,
 *  too many for two entries to share them by chance. A lorebook of a thousand entries told so takes
 *  some 16 KB of what the device may keep, however long its keywords. */
function fingerprint(keys: string[]): string {
  const text = JSON.stringify(keys.map((key) => key.trim()).filter(Boolean));
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    a = Math.imul(a ^ unit, 0x9e3779b1);
    b = Math.imul(b ^ unit, 0x5f356495);
  }
  a = Math.imul(a ^ (a >>> 16), 0x85ebca6b) ^ Math.imul(b ^ (b >>> 13), 0xc2b2ae35);
  b = Math.imul(b ^ (b >>> 16), 0x85ebca6b) ^ Math.imul(a ^ (a >>> 13), 0xc2b2ae35);
  return (0x100000000 * (b & 0x1fffff) + (a >>> 0)).toString(36);
}

/** The entries of a book as a job is told of them, and as the device keeps them with it. */
export const toldOf = (book: { keys: string[] }[]): string[] => book.map(({ keys }) => fingerprint(keys));

/** What a card is called while it is not saved: there is one such card in the form at a time. */
export const scopeOf = (cardId: string | undefined) => cardId || "new";

/** Writes a job down for a card, so that a page that is reloaded, left, or put to sleep by a phone
 *  can find it again. */
export function rememberJob(scope: string, job: RememberedJob): void {
  // Where the device keeps nothing, the job still runs: it is only not found again.
  data.device.set(PREFIX + scope, JSON.stringify(job));
}

export function rememberedJob(scope: string): RememberedJob | null {
  try {
    const kept = JSON.parse(data.device.get(PREFIX + scope) ?? "null");
    if (typeof kept?.id !== "string" || typeof kept?.brief !== "string") return null;
    return {
      id: kept.id,
      brief: kept.brief,
      kind: kept.kind === "scenario" ? "scenario" : "character",
      // An earlier version kept the keywords themselves, in a list for each entry.
      told: (Array.isArray(kept.told) ? kept.told : []).flatMap((entry: unknown) =>
        typeof entry === "string" ? [entry]
        : Array.isArray(entry) ? [fingerprint(entry.filter((key) => typeof key === "string"))] : []),
    };
  } catch {
    return null; // nothing readable was kept
  }
}

export function forgetJob(scope: string): void {
  data.device.remove(PREFIX + scope);
}

const JOBS_PREFIX = "evermind:assist-jobs:";
/** As many as a save may claim: the oldest go first. */
const JOBS_KEPT = 50;

/** Writes down a job that wrote this card, so that its first save claims what the job cost. */
export function keepJobId(scope: string, id: string): void {
  const ids = jobIdsOf(scope);
  if (ids.includes(id)) return;
  data.device.set(JOBS_PREFIX + scope, JSON.stringify([...ids, id].slice(-JOBS_KEPT)));
}

/** The jobs written down for this card; [] when nothing readable is kept. */
export function jobIdsOf(scope: string): string[] {
  try {
    const kept: unknown = JSON.parse(data.device.get(JOBS_PREFIX + scope) ?? "[]");
    return Array.isArray(kept) ? kept.filter((id): id is string => typeof id === "string" && id !== "") : [];
  } catch {
    return [];
  }
}

export function forgetJobIds(scope: string): void {
  data.device.remove(JOBS_PREFIX + scope);
}

/** Moves what is remembered for a card not saved yet to the card it has become, so that the job
 *  follows it and the next new card does not find it; the jobs that wrote it go along. */
export function moveJob(from: string, to: string): void {
  const ids = jobIdsOf(from);
  if (ids.length > 0) {
    data.device.set(JOBS_PREFIX + to, JSON.stringify(ids));
    forgetJobIds(from);
  }
  const job = rememberedJob(from);
  if (!job) return;
  rememberJob(to, job);
  forgetJob(from);
}

/** The id a start goes out under. A start whose answer was lost may have begun a job all the same:
 *  asked again under the same id for the same brief, the server answers with that job. */
export function clientIdFor(
  lost: { clientId: string; brief: string } | null,
  brief: string,
  draw: () => string = newId,
): string {
  return lost && lost.brief === brief ? lost.clientId : draw();
}

export const POLL_MS = 1_000;
/** After a request that got no answer: this, then twice that, and so on up to the longest wait. */
export const RETRY_MS = 2_000;
export const LONGEST_RETRY_MS = 8_000;

/** How the following ended. It never throws: a page that has stopped following (`aborted`) has
 *  nothing to be told. */
export type Followed =
  | { kind: "ended"; state: AssistState }
  /** The server does not know the job (any more). */
  | { kind: "gone" }
  | { kind: "failed"; error: unknown }
  | { kind: "aborted" };

export interface FollowOptions {
  /** Ends the following: the job goes on, on the server. */
  signal: AbortSignal;
  /** Each state the server gave, the last of them the job's end. */
  onState: (state: AssistState) => void;
  /** Whether a request to Evermind has failed for want of an answer and is being tried again. */
  onWaiting: (waiting: boolean) => void;
  /** How the server is asked; the page's own data source unless a test puts another. */
  state?: (id: string, asking: Asking) => Promise<AssistState>;
}

/** Asks how the job stands every second while it runs, until it ends. A question that gets no answer
 *  is asked again later each time, and the page coming back to sight, or the network back, asks at
 *  once; any other failure ends the following. */
export async function follow(id: string, options: FollowOptions): Promise<Followed> {
  const { signal, onState, onWaiting, state = data.characters.assist.state } = options;
  let wake: (() => void) | null = null;
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        wake = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      wake = done;
    });
  const comingBack = () => {
    if (globalThis.document?.visibilityState !== "hidden") wake?.();
  };
  const stop = () => wake?.();
  globalThis.document?.addEventListener("visibilitychange", comingBack);
  globalThis.addEventListener?.("online", comingBack);
  signal.addEventListener("abort", stop);
  try {
    let failures = 0;
    while (!signal.aborted) {
      try {
        const now = await state(id, { signal, within: data.patience });
        if (signal.aborted) break;
        failures = 0;
        onWaiting(false);
        onState(now);
        if (!now.running) return { kind: "ended", state: now };
        await pause(POLL_MS);
      } catch (error) {
        if (signal.aborted) break;
        if (error instanceof DataError && error.kind === "not_found") return { kind: "gone" };
        if (!isUnanswered(error)) return { kind: "failed", error };
        onWaiting(true);
        await pause(Math.min(RETRY_MS * 2 ** failures, LONGEST_RETRY_MS));
        failures += 1;
      }
    }
    return { kind: "aborted" };
  } finally {
    globalThis.document?.removeEventListener("visibilitychange", comingBack);
    globalThis.removeEventListener?.("online", comingBack);
    signal.removeEventListener("abort", stop);
  }
}

/** What the end of a job means for the form. */
export interface AssistOutcome {
  /** The card's own fields to put over the form's. */
  fields: Partial<CharacterInput>;
  /** Lorebook entries to add to the book. */
  lore: { keys: string[]; content: string }[];
  /** The fields asked for that did not come. */
  missing: AssistField[];
  /** The model ran out of room. */
  cut: boolean;
  /** Part of the answer could not be read. */
  unread: boolean;
  stopped: boolean;
  error: AssistState["error"];
}

export function outcome(state: AssistState): AssistOutcome {
  const { lore_entries: lore = [], ...fields } = state.draft ?? {};
  return {
    fields,
    lore,
    missing: state.missing,
    cut: state.cut,
    unread: state.unread,
    stopped: state.stopped,
    error: state.error,
  };
}

/** The entries of the book a job was not told of (`toldOf`): typed, or finished, since it was asked
 *  for. By their keywords, as a save gives every entry another id. */
export function addedSince<T extends { keys: string[] }>(book: T[], told: string[]): T[] {
  const left = new Map<string, number>();
  for (const entry of told) left.set(entry, (left.get(entry) ?? 0) + 1);
  return book.filter(({ keys }) => {
    const entry = fingerprint(keys);
    const n = left.get(entry) ?? 0;
    left.set(entry, n - 1);
    return n <= 0;
  });
}

const keyed = (lore: { keys: string[] }[]) => lore.some((entry) => entry.keys.some((key) => key.trim()));

/** The end of a job without the entries that would sit twice in the card as it is now. The server has
 *  left out those the card had when the job began, the one being typed included; the person may have
 *  typed or added one since. By the same rules: one keyword of an entry typed since or still being
 *  typed (`typing`, the keywords of them all) is enough, whatever its case and accents; of the
 *  book's, all of them. A lorebook left with nothing is then missing. */
export function withoutTwins(ended: AssistOutcome, book: { keys: string[] }[], typing: string[]): AssistOutcome {
  const same = (key: string) => key.trim().toLowerCase();
  const known = new Set(book.flatMap((entry) => entry.keys).map(same));
  const typed = new Set(typing.map(fold).filter(Boolean));
  const lore = ended.lore.filter(({ keys }) =>
    !keys.some((key) => typed.has(fold(key))) && !keys.every((key) => known.has(same(key))));
  if (lore.length === ended.lore.length) return ended;
  const lacks = lore.length === 0 && !keyed(book);
  return { ...ended, lore, missing: lacks ? [...ended.missing, "lore_entries"] : ended.missing };
}

const isEmpty = (value: unknown) =>
  typeof value === "string" ? !value.trim() : Array.isArray(value) ? value.length === 0 : value == null;

/** Of the fields a job wrote, those the form can take now: the draft holds the creator's fields as
 *  they were when the job began, so a field is taken only if it is still empty in the form. */
export function fieldsToTake(form: Partial<CharacterInput>, fields: Partial<CharacterInput>): Partial<CharacterInput> {
  return Object.fromEntries(
    Object.entries(fields).filter(([key]) => isEmpty(form[key as keyof CharacterInput])),
  ) as Partial<CharacterInput>;
}

/** Whether the card lacks nothing the assistant writes: every field filled, and a lorebook entry
 *  with a key, as the server judges it. Asked then, the model only adds lorebook entries. */
export function nothingMissing(form: Partial<CharacterInput>, lore: { keys: string[] }[]): boolean {
  const filled = ASSIST_FIELDS.every(
    (field) => field === "lore_entries" || !isEmpty(form[field as keyof CharacterInput]),
  );
  return filled && keyed(lore);
}

/** What a job asked of a card that lacked nothing added: lorebook entries, as no field changes. */
export function addedToAFullCard(entries: number, t: Translate): string {
  return entries > 0
    ? t("characters.assist.addedLore", { count: entries })
    : t("characters.assist.addedNothing");
}

/** Whether anything of the card came. */
export const kept = (ended: AssistOutcome) => Object.keys(ended.fields).length > 0 || ended.lore.length > 0;

/** What the model is doing at this moment, as far as the server can tell. */
export type Situation =
  | { kind: "waiting" }
  | { kind: "thinking"; thought: number }
  | { kind: "writing"; field: AssistField }
  | { kind: "between" };

/** What the panel shows of a job under way. */
export interface Progress {
  /** The card's fields in the form's order, each told whether it is complete. */
  fields: { field: AssistField; done: boolean }[];
  /** Lorebook entries complete so far, which the lorebook's chip counts. */
  lore: number;
  situation: Situation;
}

export function progress(state: Pick<AssistState, "fields" | "lore" | "written" | "thought" | "writing">): Progress {
  const done = new Set(state.fields);
  const writing = state.writing && ASSIST_FIELDS.includes(state.writing) ? state.writing : null;
  let situation: Situation;
  if (state.written === 0) {
    situation = state.thought > 0 ? { kind: "thinking", thought: state.thought } : { kind: "waiting" };
  } else {
    situation = writing ? { kind: "writing", field: writing } : { kind: "between" };
  }
  return {
    fields: ASSIST_FIELDS.map((field) => ({ field, done: done.has(field) })),
    lore: state.lore,
    situation,
  };
}

/** Seconds as a clock: "0:42", "12:05". */
export function formatClock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/** The sentence under the block once a job has ended, or null when everything arrived. A failure
 *  is said first, then what is missing: pressing Generate again writes only that, since the fields
 *  that are filled are kept and the server asks for the rest. `label` is the name the form gives a field. */
export function describeOutcome(
  ended: AssistOutcome,
  t: Translate,
  label: (field: AssistField) => string,
): string | null {
  const said: string[] = [];
  if (ended.error) {
    // A card's answer cannot be read back once the window writing it is gone: the fields that were
    // complete are all there is, which the sentence says, not that a reply was lost.
    said.push(ended.error.kind === "window_closed"
      ? t("characters.assist.windowClosed")
      : describeFailure({ kind: ended.error.kind, message: ended.error.error, reason: ended.error.reason }, t));
  }
  if (ended.missing.length > 0) {
    const key = ended.cut
      ? "missingCut"
      : ended.stopped
        ? "missingStopped"
        : ended.unread
          ? "missingUnread"
          : "missing";
    said.push(t(`characters.assist.${key}`, { fields: ended.missing.map(label).join(", ") }));
  }
  return said.length > 0 ? said.join(" ") : null;
}
