/** How long the host keeps a turn whose window was closed: its run, its frames and its session's
 *  history read every 5 minutes, each reading dated by the server's clock, until the session is
 *  revoked, an hour has been read, or the watch is stopped. It may start later than now: a reading
 *  names the session, which the host may count as a use of it and keep it alive for. */
import { connect } from "@/data/anna/host";
import { note, serverNowMs } from "../log";
import type { PlainStep } from "../steps";
import { idsOf, readOut } from "./turnReadout";

const MINUTE = 60_000;
export const WATCH_EVERY_MS = 5 * MINUTE;
export const WATCH_FOR_MS = 60 * MINUTE;
/** What the host says of a session that takes no more calls. */
const GONE = new Set(["APP_SESSION_REVOKED", "APP_SESSION_EXPIRED"]);

const codeOf = (answer: unknown): unknown =>
  (answer as { refused?: { code?: unknown } } | null)?.refused?.code ?? null;

const dated = (ms: number) => new Date(ms).toISOString();

/** A watch: whether it was told to stop, and what ends the wait it is in. */
type Watch = { stopped: boolean; wake: () => void };

/** The watch under way, to be stopped from its own button. */
let watching: Watch | null = null;

/** Waits `ms`, or less if the watch is stopped meanwhile. */
function waiting(watch: Watch, ms: number): Promise<void> {
  if (watch.stopped) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    watch.wake = () => {
      clearTimeout(timer);
      resolve();
    };
  });
}

/** `<conversation id> [minutes to wait before the first reading]`. */
function parsed(input?: string): { conversation: string; afterMinutes: number } {
  const [conversation, minutes, ...more] = (input ?? "").trim().split(/\s+/);
  const afterMinutes = minutes === undefined ? 0 : Number(minutes);
  if (!conversation || more.length > 0 || !Number.isFinite(afterMinutes) || afterMinutes < 0) {
    throw new Error("Type a conversation id, then the minutes to wait if any.");
  }
  return { conversation, afterMinutes };
}

export const sessionWatchStep: PlainStep = {
  name: "sessionWatch",
  input: "Conversation id, then minutes to wait",
  run: async (input?: string) => {
    const { conversation, afterMinutes } = parsed(input);
    const { ids } = await idsOf(conversation);
    if (!ids) throw new Error("No turn of this conversation was read: turnReadout first, while its root names it.");
    const host = await connect();
    const watch: Watch = { stopped: false, wake: () => {} };
    watching = watch;
    try {
      const from = dated(await serverNowMs(host.storage));
      await waiting(watch, afterMinutes * MINUTE);
      const readings: Record<string, unknown>[] = [];
      let framesGoneAt: string | null = null;
      let revokedAt: string | null = null;
      while (!watch.stopped) {
        const at = dated(await serverNowMs(host.storage));
        const reading = { at, ...(await readOut(host, ids)) };
        readings.push(reading);
        // Each reading kept as it is taken: an hour is long for a page to stay open.
        await note({ step: "sessionWatch", state: "reading", conversation, reading });
        if (framesGoneAt === null && codeOf(reading.frames) === "not_found") framesGoneAt = at;
        if (GONE.has(codeOf(reading.runStatus) as string) || GONE.has(codeOf(reading.history) as string)) {
          revokedAt = at;
          break;
        }
        if (readings.length * WATCH_EVERY_MS > WATCH_FOR_MS) break;
        await waiting(watch, WATCH_EVERY_MS);
      }
      const ended = revokedAt !== null ? "revoked" : watch.stopped ? "stopped" : "hour";
      return {
        conversation, ids, from, afterMinutes, firstAt: (readings[0]?.at as string | undefined) ?? null,
        readings, framesGoneAt, revokedAt, ended,
      };
    } finally {
      if (watching === watch) watching = null;
    }
  },
};

export const stopWatchStep: PlainStep = {
  name: "Stop the watch",
  run: async () => {
    const watch = watching;
    if (watch) {
      watch.stopped = true;
      watch.wake();
    }
    return { stopped: watch !== null };
  },
};
