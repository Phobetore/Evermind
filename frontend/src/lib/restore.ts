/** The import of what the person has in the browser edition, where an edition takes one. Like the export
 *  (backup.ts) it is the page's, not Settings': the files go on their way with Settings left. Once they
 *  are there the import is the server's, and outlives the page: the device keeps its id until its end
 *  was shown, and a page loaded again finds it where it is. One at a time. */
import { useSyncExternalStore } from "react";
import { data, DataError, type Asking, type DataSource, type ImportDone, type ImportPreview, type ImportState } from "@/data";
import { isUnanswered } from "@/lib/errors";
import { keepAsking, POLL_MS, RETRY_MS, type Asked } from "@/lib/keepAsking";

export type RestoreSource = NonNullable<DataSource["restore"]>;

/** How far something is, in bytes. */
interface HowFar { done: number; total: number }

/** `waiting`: Evermind gives no answer for now, and is asked again. `answering`: a yes or a no was given,
 *  and what became of it is not known yet. `unheard`: the last one did not reach the import, which still
 *  waits for it. */
interface OnServer { waiting: boolean; answering: boolean; unheard: boolean }

export type Restore =
  | { step: "start" }
  /** What became of it is being asked: a page loaded again, or files whose sending got no answer. */
  | { step: "finding"; waiting: boolean }
  /** `behind`: files sent before are still expected, by a server that takes one import at a time. */
  | { step: "sending"; at: HowFar | null; behind: boolean }
  | ({ step: "checking"; at: HowFar } & OnServer)
  | ({ step: "ready"; preview: ImportPreview } & OnServer)
  /** It brings nothing, and is given up on the server: there is no yes to wait for. */
  | { step: "nothing"; preview: ImportPreview }
  | { step: "writing"; waiting: boolean }
  | { step: "done"; done: ImportDone }
  /** Given up: nothing was added. */
  | { step: "cancelled" }
  /** It did not go to its end, and nothing is known of why: nothing was added. */
  | { step: "gone" }
  /** `files`: those sent, when this page sent them, in their order. */
  | { step: "failed"; error: unknown; files: readonly SentFile[] };

/** What the page still knows of a file it sent, for what is said of it. */
export type SentFile = Pick<File, "name" | "size">;

const KEY = "evermind:import";
/** What is kept in place of its id while its files are on their way, before how many bytes they are:
 *  "sending:8123". */
const SENDING = "sending";
/** One that waits for an answer changes only when it expires, or from another device. */
const READY_MS = 10_000;
/** How long files wait behind others that are still expected: those of a phone that left the network
 *  keep their place on the server for a minute. */
const BEHIND_MS = 75_000;

// Replaced, never changed in place: React compares it by identity.
let current: Restore = { step: "start" };
let id: string | null = null;
/** What this page has the device keep. Another tab may write its own over it, and this one leaves that be. */
let kept: string | null = null;
let sent: readonly SentFile[] = [];
/** How many bytes the files are that this page sent, or the one before it on this device: the server says
 *  as many of an import, and nothing else tells theirs from that of another device. Null when not known. */
let size: number | null = null;
/** The sending under way, null once its files are there or it was given up on. `left`: it has got beyond
 *  asking for a place, and some of them may have arrived. */
let sending: { abort: AbortController; left: boolean } | null = null;
/** The giving up of files stopped on their way, or of an import that brings nothing, which the next files
 *  wait for. */
let leaving: Promise<void> | null = null;
/** A yes or a no got no answer: only where the import is, once asked, says whether it was heard. */
let lost = false;
/** Whom to ask while somebody looks, and the asking under way. */
let watching: RestoreSource | null = null;
let asking: AbortController | null = null;
const listeners = new Set<() => void>();

function become(next: Restore): void {
  current = next;
  for (const listener of [...listeners]) listener();
}

export const getRestore = (): Restore => current;

function remember(what: string): void {
  kept = what;
  data.device.set(KEY, what);
}

/** Its end, which nothing is left to ask about. `settled` false: a page loaded again still may. */
function over(end: Restore, settled = true): void {
  id = null;
  lost = false;
  if (settled && kept && data.device.get(KEY) === kept) data.device.remove(KEY);
  kept = null;
  become(end);
}

/** When the database could not say whether it was written, the list of those done will, once Evermind has
 *  started again. */
const fail = (error: unknown) => over({ step: "failed", error, files: sent }, kindOf(error) !== "import_unsure");
const notReceived = () => fail(new DataError("The files did not all arrive.", { kind: "import_not_received" }));

const kindOf = (error: unknown) => (error instanceof DataError ? error.kind : undefined);

/** Evermind's own word of an import, or of a session that has ended. Anything else is no answer of its:
 *  a proxy before it has one of its own while it is stopped. */
const isItsWord = (error: unknown) =>
  ["not_found", "locked"].includes(kindOf(error) ?? "") || !!kindOf(error)?.startsWith("import_");

const QUIET: OnServer = { waiting: false, answering: false, unheard: false };

/** Shows the import of that id from now on, as it is known until the server says more. */
function follow(its: string, known: Restore = { step: "finding", waiting: false }): void {
  id = its;
  remember(its);
  become(known);
  look();
}

// --- The files on their way.

/** Sends the files of an export, unless an import is under way. `labels`: the names the built-in ways
 *  take when they come as ways of the person's own. */
export function sendRestore(source: RestoreSource, files: readonly File[], labels: Record<string, string>): void {
  if (!files.length || ["finding", "sending", "checking", "ready", "writing"].includes(current.step)) return;
  void send(source, files, labels);
}

async function send(source: RestoreSource, files: readonly File[], labels: Record<string, string>): Promise<void> {
  const mine = { abort: new AbortController(), left: false };
  const { signal } = mine.abort;
  sending = mine;
  sent = files.map(({ name, size }) => ({ name, size }));
  // Once given up on, nothing more is heard of it.
  const still = (at: HowFar | null, behind = false) => {
    if (sending === mine) become({ step: "sending", at, behind });
  };
  const total = files.reduce((sum, file) => sum + file.size, 0);
  size = total;
  still(null);
  try {
    await leaving;
    if (sending !== mine) return;
    await place(source, total, signal, () => still(null, true));
    if (sending !== mine) return;
    mine.left = true;
    remember(`${SENDING}:${total}`);
    still(null);
    const made = await source.send(files, labels, (done, all) => still({ done, total: all }), signal);
    if (sending === mine) follow(made.id, { step: "checking", at: { done: 0, total }, ...QUIET });
  } catch (error) {
    if (sending !== mine) return;
    // With no answer, they may be there all the same: a proxy in front of Evermind may give one of its own,
    // and one that will not let them through says so by a status below 500.
    const unanswered = isUnanswered(error) || (kindOf(error) === "http_error" && (error as DataError).status! >= 500);
    if (mine.left && unanswered) {
      become({ step: "finding", waiting: false });
      look();
    } else if (kindOf(error) === "locked") notReceived();
    else fail(error);
  } finally {
    if (sending === mine) sending = null;
  }
}

/** Waits until files of that size would be taken. Files still expected are waited for, as the ones this
 *  very phone was sending when it lost the network may be. */
async function place(source: RestoreSource, total: number, signal: AbortSignal, behind: () => void): Promise<void> {
  for (let waited = 0; ; waited += RETRY_MS) {
    try {
      return await source.place(total, { signal, within: data.patience });
    } catch (error) {
      if (signal.aborted || !isExpecting(error) || waited >= BEHIND_MS) throw error;
    }
    behind();
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
    if (signal.aborted) throw signal.reason;
  }
}

/** Files stopped on their way may all have been there by then, as the page hears late of how far they are.
 *  The import they made would keep the place of the next for half an hour: it is given up too. Another may
 *  have taken the place they left, and is let be. A server that still expects them learns in a moment that
 *  they stopped. */
async function giveUp(source: RestoreSource, total: number): Promise<void> {
  const asking = { within: data.patience };
  for (let tries = 0; tries < 4; tries++) {
    if (tries) await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    try {
      return await source.place(0, asking);
    } catch (error) {
      if (isExpecting(error)) continue;
      const its = (error as DataError).id;
      try {
        if (its && (await source.state(its, asking)).total === total) await source.cancel(its, asking);
      } catch { /* no answer: it ends by itself, or is shown in the way of the next */ }
      return;
    }
  }
}

/** Another import is in the way, whose files are not all there. */
const isExpecting = (error: unknown) => kindOf(error) === "import_running" && !(error as DataError).id;

// --- The import on the server.

/** Keeps what is shown up to date while somebody looks, and finds what this device remembers. Returns
 *  the way to stop. */
export function watchRestore(source: RestoreSource): () => void {
  watching = source;
  const found = data.device.get(KEY);
  if (current.step === "start" && found) {
    kept = found;
    const unnamed = kept.startsWith(SENDING);
    const bytes = kept.slice(SENDING.length + 1);
    id = unnamed ? null : kept;
    size = unnamed && /^\d+$/.test(bytes) ? Number(bytes) : null;
    sent = [];
    become({ step: "finding", waiting: false });
  }
  look();
  return () => {
    watching = null;
    asking?.abort();
  };
}

/** Asks from now on, when there is something to ask. */
function look(): void {
  if (!watching || !["finding", "checking", "ready", "writing"].includes(current.step)) return;
  asking = new AbortController();
  void (id ? askAfter(watching, id, asking.signal) : askWhatBecame(watching, asking.signal));
}

const onWaiting = (waiting: boolean) => {
  if ("waiting" in current && current.waiting !== waiting) become({ ...current, waiting });
};

/** A question asked only of a page in sight, for an end nobody saw is not one that was shown, and until
 *  Evermind itself answers it. */
const patiently = <T>(ask: (asking: Asking) => Promise<T>) => async (asking: Asking): Promise<T> => {
  await inSight(asking.signal);
  try {
    return await ask(asking);
  } catch (error) {
    if (isItsWord(error) || asking.signal?.aborted) throw error;
    throw new DataError("No answer.", { kind: "network", cause: error });
  }
};

const inSight = (signal?: AbortSignal) => new Promise<void>((resolve) => {
  const seen = () => {
    if (globalThis.document?.visibilityState === "hidden" && !signal?.aborted) return;
    globalThis.document?.removeEventListener("visibilitychange", seen);
    signal?.removeEventListener("abort", seen);
    resolve();
  };
  globalThis.document?.addEventListener("visibilitychange", seen);
  signal?.addEventListener("abort", seen);
  seen();
});

/** What became of files whose sending got no answer, or that a page loaded again was sending. */
async function askWhatBecame(source: RestoreSource, signal: AbortSignal): Promise<void> {
  const bySender = sent.length > 0;
  const found: Asked<{ id?: string } | null> = await keepAsking(patiently(async (asking) => {
    try {
      await source.place(0, asking);
    } catch (error) {
      const its = (error as DataError).id;
      if (kindOf(error) === "import_running") return !its || await isTheirs(source, its, asking) ? { id: its } : null;
      if (!kindOf(error)?.startsWith("import_")) throw error;
    }
    return null;
  }), { signal, onWaiting, onState: () => {}, again: () => null });
  if (found.kind !== "ended") return;
  if (found.state?.id) follow(found.state.id);
  // Still expected: from this page, whose sending is over, they will not all come. A page that sent
  // nothing has met another's, and says nothing of it.
  else if (found.state && !bySender) become({ step: "start" });
  else notReceived();
}

/** Whether an import is that of the files this device was sending. */
async function isTheirs(source: RestoreSource, its: string, asking: Asking): Promise<boolean> {
  if (size === null) return true;
  try {
    return (await source.state(its, asking)).total === size;
  } catch (error) {
    if (kindOf(error) === "not_found") return false;
    throw error;
  }
}

/** Where the import is, as long as it changes. One the server does not know was ended by its stop, or
 *  ended long ago: it was done if, and only if, it is among those that were. */
async function askAfter(source: RestoreSource, its: string, signal: AbortSignal): Promise<void> {
  const end = await keepAsking(patiently(async (asking) => {
    try {
      return await source.state(its, asking);
    } catch (error) {
      const done = kindOf(error) === "not_found" && (await source.done(asking)).find((one) => one.id === its);
      if (!done) throw error;
      return { state: "done", done } as ImportState;
    }
  }), { signal, onWaiting, onState: (state) => show(source, state), again: ({ state }) => (id ? AGAIN[state] : null) ?? null });
  if (end.kind === "gone") over({ step: "gone" });
}

const AGAIN: Partial<Record<ImportState["state"], number>> = { checking: POLL_MS, writing: POLL_MS, ready: READY_MS };

/** Nothing comes, not even a setting. */
const bringsNothing = ({ characters, personas, conversations, ways, settings_taken }: ImportPreview) =>
  [characters, personas, conversations, ways].every((kind) => !kind.new && !kind.copies) && !Object.keys(settings_taken).length;

function show(source: RestoreSource, { id: its, state, read, total, preview, done, error }: ImportState): void {
  const unheard = current.step === state && "unheard" in current && (lost || current.unheard);
  lost = false;
  const here = { ...QUIET, unheard };
  if (state === "checking") become({ step: state, at: { done: read, total }, ...here });
  else if (state === "ready" && bringsNothing(preview!)) {
    // With no answer, it ends by itself, or is shown in the way of the next.
    leaving = source.cancel(its, { within: data.patience }).catch(() => {});
    over({ step: "nothing", preview: preview! });
  } else if (state === "ready") become({ step: state, preview: preview!, ...here });
  else if (state === "writing") become({ step: state, waiting: false });
  else if (state === "done") over({ step: state, done: done! });
  else if (state === "cancelled") over({ step: state });
  else fail(new DataError(error!.error, { kind: error!.kind, params: error!.params }));
}

/** Says yes or no to the import. */
export async function answerRestore(source: RestoreSource, yes: boolean): Promise<void> {
  if (!id || !("answering" in current) || current.answering) return;
  // What was asked before the answer would be told after it.
  asking?.abort();
  become({ ...current, answering: true });
  const given = { within: data.patience };
  try {
    if (yes) await source.confirm(id, given);
    else {
      await source.cancel(id, given);
      over({ step: "cancelled" });
    }
  } catch (error) {
    // A session that had ended did not let it through either.
    lost = !isItsWord(error) || kindOf(error) === "locked";
  }
  // Until it is known what became of it, the buttons stay as the answer left them.
  look();
}

/** Stops the files on their way, or gives up the import they made. */
export function stopRestore(source: RestoreSource): void {
  if (current.step !== "sending") return void answerRestore(source, false);
  sending?.abort.abort();
  if (sending?.left) leaving = giveUp(source, size!);
  sending = null;
  over({ step: "cancelled" });
}

/** Back to the start, from an import that brought nothing. */
export function closeRestore(): void {
  if (current.step === "nothing") become({ step: "start" });
}

/** Shows the import that is in the way of the files chosen. */
export function showOther(): void {
  if (current.step !== "failed" || !(current.error instanceof DataError) || !current.error.id) return;
  sent = [];
  follow(current.error.id);
}

export function subscribeRestore(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function useRestore(): Restore {
  // The third reader is for a page drawn without a browser (a test): the same import.
  return useSyncExternalStore(subscribeRestore, getRestore, getRestore);
}
