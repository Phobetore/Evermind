/** The host's list as it is: the edition's model on it or not, and the models the next measures pick
 *  from it. Asks no model. */
import { connect } from "@/data/anna/host";
import { amount, DEFAULT_MODEL } from "@/data/anna/model";
import type { PlainStep } from "../steps";
import { canStopThinking, cheapest, dearest, named, smallestWindow, thinkingOf, windowOf } from "./shared";

export const catalogStep: PlainStep = {
  name: "catalog",
  run: async () => {
    const catalog = await (await connect()).llm.catalog();
    const edition = named(catalog, DEFAULT_MODEL);
    const stoppable = catalog.models.filter(canStopThinking);
    const smallest = smallestWindow(catalog);
    const keys = new Set(catalog.models.flatMap((entry) => Object.keys(thinkingOf(entry) ?? {})));
    return {
      models: catalog.models.length,
      quota: catalog.quota ?? null,
      default: {
        modelName: DEFAULT_MODEL,
        listed: edition !== undefined,
        contextLength: windowOf(edition),
        maxOutputTokens: amount(edition?.capabilities?.maxOutputTokens),
        thinking: edition ? thinkingOf(edition) : null,
        pricing: edition?.pricing ?? null,
      },
      stoppable: stoppable.map((entry) => entry.modelName),
      cheapestStoppable: cheapest(stoppable)?.modelName ?? null,
      dearestStoppable: dearest(stoppable)?.modelName ?? null,
      smallestWindow: smallest ? { modelName: smallest.modelName, contextLength: windowOf(smallest) } : null,
      platformDefault: catalog.models.find((entry) => entry.isPlatformDefault === true)?.modelName ?? null,
      // Every name the list gives what it says of a model's thinking: a way to say it cannot stop,
      // under a name the probe does not look for, shows here.
      thinkingKeys: [...keys].sort(),
    };
  },
};
