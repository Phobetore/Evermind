/** What a call to a model leaves: how it ended, what it read and wrote, its price and what it cost.
 *  The rules of the server's services/calls.py, which the cases of
 *  backend/tests/cases/calls_rules.json hold to the same answers. */
import { isRecord } from "@/engine/llmJson";
import { tokensOfChars } from "@/engine/tokens";
import { countsOf } from "./learning";
import { amount, count, STOPPED_FOR_LENGTH } from "./model";

export type Outcome = "running" | "whole" | "stopped" | "failed" | "refused" | "empty" | "discarded";

/** What ended a call before its model was done: a server's failure, with the status it came with
 *  when it refused; a cancel; or any other error. */
export type CallError = { status: number | string | null } | "cancelled" | "other" | null;

/** What was said of one call and how much of it came, as the server's CallFigures keep it. */
export type CallFigures = {
  /** The counts and the cost, by the names a server gives them. */
  usage: Record<string, unknown>;
  /** The last count came: the ones before it are not whole. */
  usage_final: boolean;
  /** Characters that came, of the answer and of the reasoning, as Python counts them. */
  chars_out: number;
  thought_chars: number;
  /** The request reached whoever runs the model. */
  sent: boolean;
  /** It stopped for length: it ran into its ceiling. */
  cut: boolean;
};

export type Tokens = {
  tokens_in: number; tokens_out: number;
  cached: number | null; cache_write: number | null; reasoning: number | null;
  source: "server" | "estimated" | "mixed";
};

/** A price a million tokens, as a call applies it. `source` is null when there is no whole price. */
export type Pricing = {
  price_in: number | null; price_out: number | null; cache_read: number | null; cache_write: number | null;
  source: "read" | "typed" | null;
};

/** What is known of a model's price: the one read, and over it the one typed, which only a server has. */
export type PricedModel = {
  price_in?: number | null; price_out?: number | null; price_own_in?: number | null; price_own_out?: number | null;
  price_cache_read?: number | null; price_cache_write?: number | null;
};

export type Cost = [cost: number | null, upstream: number | null, source: "reported" | "computed" | "none"];

/** Whether a call whose model stopped with that word ran into its ceiling. */
export const cutOf = (stop: string | null | undefined): boolean => stop === STOPPED_FOR_LENGTH;

/** How a call ended. An error before the request reached anyone is a refusal, like an error with a
 *  status: neither reads nor writes anything. */
export function outcomeOf(
  error: CallError, figures: Pick<CallFigures, "sent">, { stopped, wrote }: { stopped: boolean; wrote: boolean },
): Outcome {
  if (stopped || error === "cancelled") return "stopped";
  if (error === null) return wrote ? "whole" : "empty";
  if (error !== "other" && error.status !== null) return "refused";
  return figures.sent ? "failed" : "refused";
}

/** A count said inside another, or null. */
const inner = (usage: Record<string, unknown>, outer: string, key: string): number | null => {
  const nested = usage[outer];
  return isRecord(nested) ? count(nested[key]) : null;
};

/** What the call read and wrote: the counts said once the last one came; the prompt's count and an
 *  estimate of what arrived when it stopped before that; else estimates alone. A refused call read
 *  nothing. */
export function tokensOf(
  figures: CallFigures, { outcome, prompt_estimate }: { outcome: Outcome; prompt_estimate: number },
): Tokens {
  if (outcome === "refused") {
    return { tokens_in: 0, tokens_out: 0, cached: null, cache_write: null, reasoning: null, source: "server" };
  }
  const usage = isRecord(figures.usage) ? figures.usage : {};
  const arrived = tokensOfChars(figures.chars_out + figures.thought_chars);
  const counts = countsOf(usage);
  // Before the last count, an output count is a placeholder: some servers begin with 1.
  const said = counts === null ? { tokens_in: prompt_estimate, tokens_out: arrived, source: "estimated" as const }
    : figures.usage_final ? { tokens_in: counts[0], tokens_out: counts[1] ?? arrived, source: "server" as const }
      : { tokens_in: counts[0], tokens_out: arrived, source: "mixed" as const };
  return {
    ...said,
    cached: inner(usage, "prompt_tokens_details", "cached_tokens") ?? count(usage.cache_read_input_tokens),
    cache_write: inner(usage, "prompt_tokens_details", "cache_write_tokens") ?? count(usage.cache_creation_input_tokens),
    reasoning: inner(usage, "completion_tokens_details", "reasoning_tokens") ?? inner(usage, "output_tokens_details", "thinking_tokens"),
  };
}

/** The price typed over the price read. A price counts only whole: one half alone prices nothing.
 *  The cache's prices are only ever read, and only apply to a read price. */
export function pricingOf(model: PricedModel): Pricing {
  const own_in = model.price_own_in ?? null;
  const own_out = model.price_own_out ?? null;
  const price_in = own_in ?? model.price_in ?? null;
  const price_out = own_out ?? model.price_out ?? null;
  if (price_in === null || price_out === null) {
    return { price_in: null, price_out: null, cache_read: null, cache_write: null, source: null };
  }
  if (own_in !== null || own_out !== null) return { price_in, price_out, cache_read: null, cache_write: null, source: "typed" };
  return { price_in, price_out, cache_read: model.price_cache_read ?? null, cache_write: model.price_cache_write ?? null, source: "read" };
}

/** What a whole price makes of the counts: what came from a cache at the cache's price, what was
 *  written to it at its own (twice the input's when none was read). Added up in the server's order:
 *  another one would differ from it by the last bit. */
export function moneyOf(tokens: Tokens, pricing: Pricing): number {
  const price_in = pricing.price_in ?? 0;
  const price_out = pricing.price_out ?? 0;
  const cached = tokens.cached ?? 0;
  const written = tokens.cache_write ?? 0;
  const read_price = pricing.cache_read ?? price_in;
  const write_price = pricing.cache_write ?? 2 * price_in;
  return (Math.max(0, tokens.tokens_in - cached - written) * price_in + cached * read_price
    + written * write_price + tokens.tokens_out * price_out) / 1e6;
}

/** [cost, upstream, source]: what was said to be charged, and apart what the provider upstream billed
 *  on a key of one's own (on any other call it is already inside the charge); else, away from home,
 *  what the whole price makes; else nothing known. A refusal costs nothing. */
export function costOf(
  figures: CallFigures, tokens: Tokens, pricing: Pricing, { outcome, local }: { outcome: Outcome; local: boolean },
): Cost {
  if (outcome === "refused") return [0, null, "none"];
  const usage = isRecord(figures.usage) ? figures.usage : {};
  const reported = amount(usage.cost);
  if (reported !== null) {
    const upstream = isRecord(usage.cost_details) ? usage.cost_details.upstream_inference_cost : null;
    return [reported, usage.is_byok === true ? amount(upstream) : null, "reported"];
  }
  if (local || pricing.source === null) return [null, null, "none"];
  return [moneyOf(tokens, pricing), null, "computed"];
}
