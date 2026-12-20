/** Asking the server how something of its own stands, a card being written or an import, until it ends. */

import { data, DataError, type Asking } from "@/data";
import { isUnanswered } from "@/lib/errors";

export const POLL_MS = 1_000;
/** After a request that got no answer: this, then twice that, and so on up to the longest wait. */
export const RETRY_MS = 2_000;
export const LONGEST_RETRY_MS = 8_000;

/** How the asking ended. It never throws: a page that has stopped it (`aborted`) has nothing to be told. */
export type Asked<State> =
  | { kind: "ended"; state: State }
  /** The server does not know it (any more). */
  | { kind: "gone" }
  | { kind: "failed"; error: unknown }
  | { kind: "aborted" };

export interface AskOptions<State> {
  /** Ends the asking: what is asked after goes on, on the server. */
  signal: AbortSignal;
  /** Each state the server gave, the last of them the end. */
  onState: (state: State) => void;
  /** Whether a request to Evermind has failed for want of an answer and is being tried again. */
  onWaiting: (waiting: boolean) => void;
  /** In how long to ask again after this state, or null at the end. */
  again: (state: State) => number | null;
}

/** Asks until the end. A question that gets no answer is asked again later each time, and the page
 *  coming back to sight, or the network back, asks at once; any other failure ends the asking. */
export async function keepAsking<State>(
  ask: (asking: Asking) => Promise<State>, { signal, onState, onWaiting, again }: AskOptions<State>,
): Promise<Asked<State>> {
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
        const now = await ask({ signal, within: data.patience });
        if (signal.aborted) break;
        failures = 0;
        onWaiting(false);
        onState(now);
        const next = again(now);
        if (next === null) return { kind: "ended", state: now };
        await pause(next);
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
