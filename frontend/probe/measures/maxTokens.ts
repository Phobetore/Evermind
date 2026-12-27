/** Whether a turn's `maxTokens` holds the model to it: a turn that would write 150 words, asked for
 *  20 tokens, then for nothing. Its thinking is off, as the edition asks for it: a session thinks
 *  unless told not to, and what it thinks counts against the same ceiling. */
import { DEFAULT_MODEL, THINKING_OFF } from "@/data/anna/model";
import type { ModelStep } from "../guard";
import { hint, inSession, modelFor, named, readTurn, tokensOf } from "./shared";

export const LONGER = "Write 150 words.";
/** Each turn's ceiling; undefined: none sent. */
export const ASKED = [20, undefined];

export const maxTokensStep: ModelStep = {
  name: "maxTokens",
  input: "Model (default: the edition's)",
  spends: (catalog, input) => {
    const model = modelFor(catalog, input, () => named(catalog, DEFAULT_MODEL));
    return model === null ? null : ASKED.map((maxTokens) => ({
      model, input: tokensOf(LONGER), session: true, ...(maxTokens === undefined ? {} : { maxTokens }),
    }));
  },
  run: async (host, { spends }) => {
    const model = spends[0].model;
    const turns = [];
    for (const maxTokens of ASKED) {
      turns.push({
        asked: maxTokens ?? null,
        ...(await inSession(host, async (session) => {
          const read = await readTurn(host, {
            app_session_uuid: session, content: LONGER, modelPreferences: hint(model), thinking: THINKING_OFF, ...(maxTokens === undefined ? {} : { maxTokens }),
          });
          return {
            max_output_tokens: read.meta?.max_output_tokens ?? null,
            truncated: read.complete?.truncated ?? null,
            stop_reason: read.complete?.stop_reason ?? null,
            total_completion_tokens: read.complete?.token_usage?.total_completion_tokens ?? null,
            refused: read.refused,
          };
        })),
      });
    }
    return { model, turns };
  },
};
