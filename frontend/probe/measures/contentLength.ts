/** Whether a turn's content has a length the host refuses, apart from the model's window: 40,000
 *  characters, then 120,000, a few tokens written each, its thinking off or it would take them all;
 *  stopped at the first refusal. */
import { DEFAULT_MODEL, THINKING_OFF } from "@/data/anna/model";
import type { ModelStep } from "../guard";
import { filler, hint, inSession, modelFor, named, readTurn, tokensOf } from "./shared";

export const LENGTHS = [40_000, 120_000];
export const WRITES = 16;

export const contentLengthStep: ModelStep = {
  name: "contentLength",
  input: "Model (default: the edition's)",
  spends: (catalog, input) => {
    const model = modelFor(catalog, input, () => named(catalog, DEFAULT_MODEL));
    return model === null ? null : LENGTHS.map((chars) => ({ model, input: tokensOf(filler(chars)), maxTokens: WRITES, session: true }));
  },
  run: async (host, { spends }) => {
    const model = spends[0].model;
    const lengths = [];
    for (const chars of LENGTHS) {
      const found = await inSession(host, async (session) => {
        const read = await readTurn(host, {
          app_session_uuid: session, content: filler(chars), maxTokens: WRITES, modelPreferences: hint(model), thinking: THINKING_OFF,
        });
        return { refused: read.refused, stop_reason: read.complete?.stop_reason ?? null, token_usage: read.complete?.token_usage ?? null };
      });
      lengths.push({ chars, ...found });
      // A longer one would be refused the same way, and could cost more.
      if (found.refused || found.sessionRefused) break;
    }
    return { model, lengths };
  },
};
