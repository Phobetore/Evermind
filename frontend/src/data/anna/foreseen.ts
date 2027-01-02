/** What a call takes of the person's Energy, from what it reads, what a model most often writes for it and the price:
 *  read by what says it ahead (`forecast.ts`) and by the automatic memory, which weighs what it is about to ask. */
import type { Energy } from "@/types";
import { roundHalfEven } from "@/engine/ways";
import { againAtFirst, type Price } from "./catalog";
import { thinkingTaken, type ModelRow } from "./learning";
import { promptTokens } from "./model";
import { countAhead, readAgain, type Again } from "./rereads";

/** The tokens a model writes for what is not a reply, whose length nothing here measures: worked out from what the
 *  platform took for each on 28 December 2026, at the price of our model then. To set them again, ask for each on the
 *  platform, read in Spending what it took and what its prompt counted, and divide what is left by the price of a token
 *  written. */
export const FORECAST_WRITES = {
  /** 0.14 Energy on a story of nine exchanges: a few sentences, over half the room the pen has. */
  pen: 300,
  /** 0.18 over eight exchanges, a little less over short ones: some facts and a paragraph. */
  pass: 400,
  /** Never taken yet: the facts of a few passes, said again in fewer words, are about as long as a pass. */
  condense: 400,
  /** 0.27 from a brief of 130 characters, every field filled. */
  card: 1_300,
} as const;

const cost = (read: number, written: number, { price_in, price_out }: Price) => (read * price_in + written * price_out) / 1_000_000;

/** What a token that its model has just read takes, of the price of one it reads: as its last reply that could tell showed,
 *  or as is known of it before. */
export function againShare(model: ModelRow | null, name: string): number {
  const kept = model?.again_share;
  return typeof kept === "number" && kept >= 0 && kept <= 1 ? kept : againAtFirst(name);
}

/** A price with that of what is read again. */
export const priceWith = (price: Price, model: ModelRow | null, name: string): Price => ({ ...price, price_again: price.price_in * againShare(model, name) });

/** What is spared by these tokens being read again. */
export const spared = (tokens: number, { price_in, price_again = price_in }: Price): number => (tokens * (price_in - price_again)) / 1_000_000;

/** What a call takes that reads `read` tokens, as the host counts them, and most often writes `written`, sent `most` as
 *  its ceiling. `again`: how many of them it has just read: never in the most it takes, as the host may have let them go. */
export const energyOf = (read: number, written: number, most: number, price: Price, again = 0): Energy =>
  ({ likely: cost(read, Math.min(written, most), price) - spared(again, price), most: cost(read, most, price) });

/** What is foreseen of a prompt, and for how many ms it is so: as long as what was sent lately is read again. */
export type Foreseen = Energy & { holds: number };

/** What a prompt of ours takes. `writes`: what a model most often writes for it; `most`: its ceiling; `ratio`: what the host
 *  counts for each token the engine estimates, where this page has sent it nothing it has counted; `reasoning`: what is known of the model that reasons, whose thinking is
 *  written too, null when none does; `model`: the one that will serve it, which has read what was sent to it lately; `later`:
 *  how many ms from now it leaves at most, when it does not leave at once. */
export function energyOfPrompt(prompt: Parameters<typeof promptTokens>[0], { writes, most, price, ratio, reasoning, model, later = 0 }: {
  writes: number; most: number; price: Price; ratio: number; reasoning: ModelRow | null; model: string; later?: number;
}): Foreseen {
  const { tokens, holds }: Again = readAgain(model, prompt, ratio, { later });
  const energy = energyOf(roundHalfEven(countAhead(model, prompt, promptTokens(prompt) * ratio)), writes + thinkingTaken(reasoning ?? {}), most, price, tokens);
  return { ...energy, holds: spared(tokens, price) > 0 ? holds : Infinity };
}
