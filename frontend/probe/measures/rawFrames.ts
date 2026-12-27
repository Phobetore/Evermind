/** What a turn's frames look like as the host sends them, live and then read back from its archive:
 *  the first ones, and the last. Nothing is read out of them here. Beside the button, a model, or a
 *  number for a turn left to think under that ceiling: how one ends that thought all it could write. */
import { DEFAULT_MODEL, THINKING_OFF } from "@/data/anna/model";
import { unique } from "@/data/anna/kv";
import type { Frame } from "@/data/anna/host";
import type { ModelStep } from "../guard";
import { hint, inSession, modelFor, named, refusalOf, tokensOf } from "./shared";

export const SHORT = "Write two short sentences about the sea.";
/** Frames kept from each end, and how much of each. */
const FIRST = 6;
const LAST = 4;
const CHARS = 700;

const cut = (frames: unknown[]) => {
  const said = (frame: unknown) => JSON.stringify(frame).slice(0, CHARS);
  return frames.length <= FIRST + LAST
    ? frames.map(said)
    : [...frames.slice(0, FIRST).map(said), `(${frames.length - FIRST - LAST} more)`, ...frames.slice(-LAST).map(said)];
};

/** The ceiling of a turn that thinks, when a number is typed. */
const thinks = (input: string | undefined): number | null => (/^\d+$/.test(input?.trim() ?? "") ? Number(input) : null);

export const rawFramesStep: ModelStep = {
  name: "rawFrames",
  input: "Model, or a ceiling",
  spends: (catalog, input) => {
    const ceiling = thinks(input);
    const model = modelFor(catalog, ceiling === null ? input : undefined, () => named(catalog, DEFAULT_MODEL));
    return model === null ? null : [{ model, input: tokensOf(SHORT), maxTokens: ceiling ?? 200, session: true }];
  },
  run: async (host, { spends, input }) => {
    const { model, maxTokens } = spends[0];
    const found = await inSession(host, async (session) => {
      const live: Frame[] = [];
      const stream = host.agent.run(
        { app_session_uuid: session, content: SHORT, run_id: unique(), maxTokens, modelPreferences: hint(model), ...(thinks(input) === null ? { thinking: THINKING_OFF } : {}) },
        { firstFrameTimeoutMs: 20_000 },
      );
      let refused = null;
      try {
        for await (const frame of stream) live.push(frame);
      } catch (error) {
        refused = refusalOf(error);
      }
      let kept: unknown[] = [];
      try {
        if (stream.streamId) kept = (await host.agent.frames({ stream_id: stream.streamId, after_seq: 0, limit: 200 })).frames;
      } catch (error) {
        kept = [refusalOf(error)];
      }
      return { streamId: stream.streamId, count: live.length, live: cut(live), keptCount: kept.length, kept: cut(kept), refused };
    });
    return { model, ...found };
  },
};
