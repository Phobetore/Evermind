/** What a call to a model leaves: how it ended, what it read and wrote, its price and what it cost.
 *  The rules of the server's services/calls.py, which the cases of
 *  backend/tests/cases/calls_rules.json hold to the same answers; then what this host says of a
 *  call, put in the figures those rules read. */
import { isRecord } from "@/engine/llmJson";
import { codePoints } from "@/engine/text";
import { tokensOfChars } from "@/engine/tokens";
import type { DataError } from "../errors";
import { countsOf } from "./learning";
import { amount, codeOf, count, STOPPED_FOR_LENGTH, type ModelEvent, type Usage } from "./model";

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

/** How a call ended, as model.ts tells it. */
export type CallEnd = Extract<ModelEvent, { type: "done" | "failed" }>;

/** A call to the host's models, as whoever read it has it once it is over. */
export type Heard = {
  /** Every word that came. */
  text: string;
  /** Its last event, or null when it was stopped before one. A plain call answered whole ends `done`;
   *  one that threw ends as `thrown` says. */
  end: CallEnd | null;
  /** The host named its model or its stream: it has the call, if no word of it came. */
  named?: boolean;
  /** What the host said it took, asked for a turn whose reading was left before the host said so. */
  took?: Usage | null;
};

/** The end of a plain call that threw. Its answer comes whole or not at all: a code is a refusal, but
 *  one that only says the answer was lost. Then, as with none, the host may have written it, and
 *  taken its Energy. */
export const thrown = (error: DataError): CallEnd =>
  ({ type: "failed", error, ...(codeOf(error.cause) === null ? {} : { atStart: true as const }) });

/** The kinds an end with no words is told as: the model was done, and nothing failed. */
const WORDLESS = ["model_only_thought", "model_withheld"];

/** The words the host turns a call away with before any model is asked: no credit for it, too many
 *  calls, its own line given up. They come at the start, or in the stream in place of a first word. */
const TURNED_AWAY = ["quota_exceeded", "rate_limited", "queue_timeout"];
/** Codes that say no more than that the answer did not come: a wait given up, a call aborted, a link
 *  cut, or a number the platform gives no name. The numbers of a call it does not know are refusals. */
const LOST = /timeout|timed_out|abort|network|^code (?!-3260[0-2]$)/;

/** The host's word for why a call failed: its code, or the name of the frame that ended it. */
const wordOf = (cause: unknown): string =>
  codeOf(cause) ?? (isRecord(cause) && typeof cause.event === "string" ? cause.event : "");

/** What ended the call, for `outcomeOf`: a refusal before a word has a status, for which the kind of
 *  the refusal stands, as the host gives no number. Any other failure has none: what was read and
 *  written until then was paid for, or may have been. So is one told by the run's status alone: no word of it
 *  was read, whatever it wrote; and one the host says it took Energy for, whatever it is told as. */
export function errorOf({ text, end }: Heard): CallError {
  if (end?.type !== "failed" || WORDLESS.includes(end.error.kind ?? "")) return null;
  const word = wordOf(end.error.cause);
  const refused = text === "" && !end.unread && !end.usage?.credits && (TURNED_AWAY.includes(word) || (end.atStart === true && !LOST.test(word)));
  return { status: refused ? end.error.kind ?? "model_error" : null };
}

/** The host knows nothing of the run and had said nothing of it: it never left the page. Of any other
 *  call with no answer, nobody knows whether the host had it. */
const neverSent = ({ text, end, named }: Heard): boolean =>
  text === "" && !named && end?.type === "failed" && codeOf(end.error.cause) === "not_found";

/** A call of the host in a server's figures. It counts a call once it is over: what it says is final.
 *  Of what a model thinks, it only ever gives the count, so that a call it did not count is estimated
 *  without it. */
export function figuresOf(said: Heard): CallFigures {
  const usage = said.took ?? said.end?.usage;
  return {
    usage: usage ? {
      prompt_tokens: usage.input, completion_tokens: usage.output,
      completion_tokens_details: { reasoning_tokens: usage.reasoning }, cost: usage.credits,
    } : {},
    usage_final: usage !== undefined,
    chars_out: codePoints(said.text),
    thought_chars: 0,
    sent: !neverSent(said),
    cut: cutOf(said.end?.stop),
  };
}
