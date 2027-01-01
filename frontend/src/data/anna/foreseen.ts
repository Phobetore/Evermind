/** What a call takes of the person's Energy, from what it reads, what a model most often writes for it and the price:
 *  read by what says it ahead (`forecast.ts`) and by the automatic memory, which weighs what it is about to ask. */
import type { Energy } from "@/types";
import { roundHalfEven } from "@/engine/ways";
import type { Price } from "./catalog";
import { thinkingTaken, type ModelRow } from "./learning";
import { promptTokens } from "./model";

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

/** What a call takes that reads `read` tokens, as the host counts them, and most often writes `written`, sent `most` as
 *  its ceiling. */
export const energyOf = (read: number, written: number, most: number, price: Price): Energy =>
  ({ likely: cost(read, Math.min(written, most), price), most: cost(read, most, price) });

/** The same of a prompt of ours. `ratio`: what the host counts for each token the engine estimates; `reasoning`: what is known
 *  of the model that reasons, whose thinking is written too, null when none does. */
export const energyOfPrompt = (
  prompt: Parameters<typeof promptTokens>[0], writes: number, most: number, price: Price, ratio: number, reasoning: ModelRow | null,
): Energy => energyOf(roundHalfEven(promptTokens(prompt) * ratio), writes + thinkingTaken(reasoning ?? {}), most, price);
