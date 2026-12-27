/** Whether leaving a turn's live read stops the turn at the host: the page reads three pieces of a
 *  long answer and stops reading, then asks the run's state every 5 s for a minute, then reads what
 *  it wrote back, from its frames or else from the session's history. Its thinking is off, or its
 *  ceiling could go before a word is written. */
import { DEFAULT_MODEL, FRAMES_PAGE, HISTORY_LIMIT, THINKING_OFF } from "@/data/anna/model";
import type { ModelStep } from "../guard";
import { hint, inSession, modelFor, named, pause, readTurn, refusalOf, tokensOf, type Refusal } from "./shared";

export const LONG = "Write 300 words.";
export const LEAVE_AFTER = 3;
/** About 400 tokens are asked for: the ceiling bounds its cost, and leaves it room to end on its own. */
export const WRITES = 1_000;
export const ASK_EVERY_MS = 5_000;
export const ASK_FOR_MS = 60_000;
/** Pages of frames read back at most: a few, under the platform's thirty calls a minute. */
const PAGES_MOST = 4;

export const leaveStreamStep: ModelStep = {
  name: "leaveStream",
  input: "Model (default: the edition's)",
  spends: (catalog, input) => {
    const model = modelFor(catalog, input, () => named(catalog, DEFAULT_MODEL));
    return model === null ? null : [{ model, input: tokensOf(LONG), maxTokens: WRITES, session: true }];
  },
  run: async (host, { spends }) => {
    const model = spends[0].model;
    const found = await inSession(host, async (session) => {
      const read = await readTurn(host, { app_session_uuid: session, content: LONG, maxTokens: WRITES, modelPreferences: hint(model), thinking: THINKING_OFF }, LEAVE_AFTER);
      if (!read.left) return { left: false, textsRead: read.texts, refused: read.refused };
      const ids = { app_session_uuid: session, run_id: read.run_id };
      const polls: Record<string, unknown>[] = [];
      let streamId = read.stream_id;
      for (let afterMs = ASK_EVERY_MS; afterMs <= ASK_FOR_MS; afterMs += ASK_EVERY_MS) {
        await pause(ASK_EVERY_MS);
        try {
          const state = await host.agent.runStatus(ids);
          streamId ??= state.stream_id ?? null;
          polls.push({ afterMs, status: state.status });
        } catch (error) {
          polls.push({ afterMs, refused: refusalOf(error) });
        }
      }
      const final = polls.findLast((poll) => "status" in poll)?.status ?? null;
      // What it wrote in the end: counted in its last frames, or else only its text, in the history.
      let total: unknown = null;
      let framesRefused: Refusal | null = null;
      if (streamId) {
        try {
          let after = 0;
          for (let page = 0; page < PAGES_MOST && total === null; page++) {
            const got = await host.agent.frames({ stream_id: streamId, after_seq: after, limit: FRAMES_PAGE });
            for (const { payload } of got.frames) {
              const done = payload.choices?.[0]?.delta?.task_complete;
              if (done) total = done.token_usage?.total_completion_tokens ?? null;
            }
            if (got.frames.length === 0 || got.frames.at(-1)!.done) break;
            after = got.frames.at(-1)!.seq;
          }
        } catch (error) {
          framesRefused = refusalOf(error);
        }
      }
      if (total !== null) return { left: true, textsRead: read.texts, polls, final, total_completion_tokens: total, by: "frames" };
      let historyChars: number | null = null;
      let historyRefused: Refusal | null = null;
      try {
        const { messages } = await host.agent.history({ app_session_uuid: session, limit: HISTORY_LIMIT });
        const reply = messages.findLast((message) => message.role === "assistant");
        historyChars = typeof reply?.content === "string" ? reply.content.length : null;
      } catch (error) {
        historyRefused = refusalOf(error);
      }
      return {
        left: true, textsRead: read.texts, polls, final, total_completion_tokens: null, by: "history",
        historyChars, framesRefused, historyRefused,
      };
    });
    return { model, ...found };
  },
};
