/** What the host does with a turn longer than its model's window: refuses it, and how, or bills it.
 *  On the model with the smallest window the list says, the cheapest way to pass one. */
import type { ModelStep } from "../guard";
import { hint, inSession, modelFor, named, readTurn, smallestWindow, tokensOf, windowOf, words } from "./shared";

/** Past the window by a fifth: well past it, whatever the host adds to a turn of its own. */
export const OVER = 1.2;
export const WRITES = 16;

/** The words that pass this model's window, a token each; null when the list says no window. */
const overOf = (window: number | null) => (window === null ? null : Math.ceil(OVER * window));

export const overWindowStep: ModelStep = {
  name: "overWindow",
  input: "Model (default: the one with the smallest window)",
  spends: (catalog, input) => {
    const model = modelFor(catalog, input, () => smallestWindow(catalog));
    const count = model === null ? null : overOf(windowOf(named(catalog, model)));
    return model === null || count === null ? null : [{ model, input: tokensOf(words(count)), maxTokens: WRITES, session: true }];
  },
  run: async (host, { catalog, spends }) => {
    const model = spends[0].model;
    const contextLength = windowOf(named(catalog, model))!;
    const count = overOf(contextLength)!;
    const content = words(count);
    const found = await inSession(host, async (session) => {
      const read = await readTurn(host, { app_session_uuid: session, content, maxTokens: WRITES, modelPreferences: hint(model) });
      return {
        refused: read.refused,
        stop_reason: read.complete?.stop_reason ?? null,
        truncated: read.complete?.truncated ?? null,
        token_usage: read.complete?.token_usage ?? null,
      };
    });
    return { model, contextLength, words: count, chars: content.length, ...found };
  },
};
