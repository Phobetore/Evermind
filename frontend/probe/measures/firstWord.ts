/** How long a model left to think in a large place says nothing before its first word, which the
 *  edition reads as a lost connection past `QUIET_MS`: one session's turn, its thinking not turned
 *  off, given the room the edition gives a model that thinks. */
import { COMPLETE_MAX, QUIET_MS } from "@/data/anna/model";
import type { ModelStep } from "../guard";
import { hint, inSession, modelFor, readTurn, tokensOf } from "./shared";
import { cheapestStoppable, turnFound } from "./thinking";

/** The answer is short, the way to it is not: a model that thinks takes its time over it. */
export const PUZZLE = "Work out 17 times 23 in your head, then answer with the number only.";
/** The room the edition gives a model that thinks. */
export const LARGE = COMPLETE_MAX;

export const firstWordStep: ModelStep = {
  name: "firstWord",
  input: "Model (default: cheapest)",
  spends: (catalog, input) => {
    const model = modelFor(catalog, input, () => cheapestStoppable(catalog));
    return model === null ? null : [{ model, input: tokensOf(PUZZLE), maxTokens: LARGE, session: true }];
  },
  run: async (host, { spends }) => {
    const model = spends[0].model;
    return inSession(host, async (session) => {
      const read = await readTurn(host, { app_session_uuid: session, content: PUZZLE, maxTokens: LARGE, modelPreferences: hint(model) });
      return {
        model, maxTokens: LARGE, quietMs: QUIET_MS,
        firstFrameMs: read.firstFrameMs, firstTextMs: read.firstTextMs, longestQuietMs: read.longestQuietMs,
        ...turnFound(read),
      };
    });
  },
};
