// What an AI would read of a long story under a way, and what 100 of its messages would cost, of
// that story or of a conversation as it stands: one rule, so that the figure is the same wherever
// an AI or a way is chosen. Never under the input of a conversation, and never worked out by the
// server.

import { factsBudget, loreBudget, passageBudget, replyReserve, type ReminderFields } from "@/engine";
import type { Translate as T } from "@/i18n/I18nProvider";
import type { Ai, Family, Length, OutlookEntry, ProbeModel, WayFields } from "@/types";
import { per100 } from "./money";

// No sentence is read here but through the `t` given, and nothing imports the language files: the
// browser suite, which Node runs without them, ranks rows by this very rule.

/** About 1 750 characters at the engine's 3.5 per token. */
export const PAGE_TOKENS = 500;

/** Tokens as pages: from 100 pages up to the nearest 10, which is all the figure is worth there;
 *  under 10, to the half page, so that two prompts a few tokens apart do not read a page apart;
 *  never less than one, so a small window does not read as nothing. */
export function pages(tokens: number): number {
  const exact = tokens / PAGE_TOKENS;
  if (exact >= 100) return Math.round(exact / 10) * 10;
  return Math.max(1, exact < 10 ? Math.round(exact * 2) / 2 : Math.round(exact));
}

/** The mockup's long story: a card of 1,700 tokens, and messages of 280. */
export const REFERENCE = { card: 1700, perMessage: 280 } as const;
/** What a reply of each length takes, until the AI's own have been measured: asked for at most
 *  100, 250 and 500 words, as the engine asks, a model writes 74, 263 and 568 on average, at 1.5
 *  tokens a word. */
export const REPLY_GUESS: Record<Length, number> = { short: 110, medium: 400, long: 850 };

const LENGTHS: Length[] = ["short", "medium", "long"];

/** What a reply of this length takes with this AI: as measured; never measured, the nearest length
 *  measured, scaled as the guesses are, the shorter at an equal distance, and never under a shorter
 *  length measured nor over a longer one, so that a longer way is never priced under a shorter one;
 *  with no length measured, the guess. What a model that reasons thinks is counted in each length
 *  measured and does not grow with what it writes: only the written part is scaled, and the
 *  thinking measured is added to a length that was not. */
export function replyTokensOf(reader: Reader, length: Length): number {
  const own = reader.replyTokens[length];
  if (own !== null) return own;
  const thinking = reader.thinkingTokens ?? 0;
  const at = LENGTHS.indexOf(length);
  const measured = LENGTHS.filter((each) => reader.replyTokens[each] !== null);
  if (measured.length === 0) return REPLY_GUESS[length] + thinking;
  const away = (each: Length) => Math.abs(LENGTHS.indexOf(each) - at);
  // In order, short first: the first of the nearest is the shorter.
  const nearest = measured.reduce((best, each) => (away(each) < away(best) ? each : best));
  // Its thinking is an average over all its replies: a length may have taken less than it.
  const written = Math.max(0, reader.replyTokens[nearest]! - thinking);
  const scaled = (written * REPLY_GUESS[length]) / REPLY_GUESS[nearest] + thinking;
  const tokensOf = (lengths: Length[]) => lengths.map((each) => reader.replyTokens[each]!);
  const shorter = tokensOf(measured.filter((each) => LENGTHS.indexOf(each) < at));
  const longer = tokensOf(measured.filter((each) => LENGTHS.indexOf(each) > at));
  return Math.min(Math.max(scaled, ...shorter), ...longer);
}

/** No reply of any length measured yet: every length is the guess. */
export function lengthGuessed(reader: Reader): boolean {
  return LENGTHS.every((length) => reader.replyTokens[length] === null);
}

/** USD per million tokens, the price the AI's line shows. `cache`: what its service reads again from
 *  its cache; never over `input`, and `input` while no price of its own is known. */
export interface Pricing { input: number | null; cache: number | null; output: number | null; free: boolean; varies: boolean; }

const cacheOf = (cache: number | null | undefined, input: number | null) =>
  input === null ? null : Math.min(cache ?? input, input);

/** What the estimate knows of an AI, added or not yet: in the server's tokens, but `ratio`, the
 *  server's tokens for each one the engine estimates. */
export interface Reader {
  window: number;
  margin: number;
  ratio: number;
  /** What the prompt keeps for the reply under a way's room (null: left to the AI). */
  reserve(room: number | null): number;
  replyTokens: Record<Length, number | null>;
  reasons: boolean | null;
  thinkingMeasured: boolean;
  /** What its thinking took a reply, counted in each of `replyTokens`; null until measured. */
  thinkingTokens: number | null;
  /** The share (0 to 1) of what a cache could hold of its replies' prompts, by their length, that
   *  came from its service's; null until one has said it. By length: another way sends another
   *  prompt, which no cache holds. */
  cached: Record<Length, number | null>;
  /** Whether its service answered at each length without a word of its cache: nothing more to await. */
  silent: Record<Length, boolean>;
  /** null: no AI, or an edition with no AIs of its own. */
  pricing: Pricing | null;
  /** What its replies were charged for each dollar `pricing` makes of what they read, its cache
   *  included, and of what they wrote (Ai.price.paid); null until five were, and for a model never
   *  played. */
  paid: { read: number; written: number } | null;
}

/** As the server's reserve reads it: 1 for a model that reasons, 0 for one that does not, null
 *  while nothing has said. */
const reasonsOf = (reasons: boolean | null) => (reasons === null ? null : Number(reasons));

export function readerOfAi(ai: Ai): Reader {
  const model = {
    reply_cap_mode: ai.reply_cap.mode,
    reply_cap_tokens: ai.reply_cap.tokens,
    reasons: reasonsOf(ai.reasons),
    output_read: ai.output_read,
  };
  return {
    window: ai.context.used,
    margin: ai.margin,
    ratio: ai.token_ratio ?? 1,
    reserve: (room) => replyReserve(model, ai.service.family, ai.anthropic, room, ai.context.used, ai.thinking_allowance),
    replyTokens: ai.reply_tokens,
    reasons: ai.reasons,
    thinkingMeasured: ai.thinking_measured,
    thinkingTokens: ai.thinking_tokens,
    cached: ai.reply_cached,
    silent: ai.cache_silent,
    // The price typed wins over the price read, as the line shows it.
    pricing: {
      input: ai.price.own_in ?? ai.price.read_in,
      cache: cacheOf(ai.price.read_cache, ai.price.own_in ?? ai.price.read_in),
      output: ai.price.own_out ?? ai.price.read_out,
      free: ai.free,
      varies: ai.price.varies,
    },
    paid: ai.price.paid ?? null,
  };
}

/** What Evermind assumes of a size nobody told (ai_call.ASSUMED_WINDOW). */
const ASSUMED_WINDOW = 16_384;
/** The margin of an AI that has measured nothing yet: 6 % of the window, never under 200. */
const WIDE_MARGIN = 0.06;
const LEAST_MARGIN = 200;
/** The room a model that reasons is given for its thinking until a reply has measured it. */
const THINKING_ALLOWANCE = 3072;

/** A model of a service's list, not added yet: counted as an AI left to Evermind that has
 *  measured nothing, reading what its line says it reads. */
export function readerOfRow(row: ProbeModel, family: Family): Reader {
  const window = row.context.served ?? row.context.configured ?? row.context.max ?? ASSUMED_WINDOW;
  const model = { reply_cap_mode: "auto" as const, reply_cap_tokens: null, reasons: reasonsOf(row.reasons), output_read: row.max_output };
  const anthropic = family === "anthropic";
  return {
    window,
    margin: Math.max(LEAST_MARGIN, Math.trunc(window * WIDE_MARGIN)),
    ratio: 1,
    reserve: (room) => replyReserve(model, family, anthropic, room, window, THINKING_ALLOWANCE),
    replyTokens: { short: null, medium: null, long: null },
    reasons: row.reasons,
    thinkingMeasured: false,
    thinkingTokens: null,
    // Nothing of it was ever read, so nothing of it is in a cache.
    cached: { short: null, medium: null, long: null },
    silent: { short: false, medium: false, long: false },
    // A row has no word of its own for free: its two prices of nothing say it (lib/ai.ts, freeOnly),
    // which estimateOf reads as free.
    pricing: {
      input: row.price.input, cache: cacheOf(row.price.cache_read, row.price.input), output: row.price.output,
      free: false, varies: row.price.varies,
    },
    paid: null,
  };
}

export interface Reading {
  /** In the engine's tokens, as the engine's budget is. */
  budget: number;
  used: number;
  /** What is read, in pages of the server's tokens. */
  pages: number;
  /** The messages of the reference story that fit; null for a way that rereads all. */
  reread: number | null;
  /** What the way asks to reread; null: all of it. */
  asked: number | null;
  /** The reading capacity is full before the way's messages are all read. */
  full: boolean;
  /** In the server's tokens; room is what the prompt keeps for the reply. */
  parts: { card: number; reminders: number; history: number; room: number };
}

/** The engine's floor (engine.py): the least budget a prompt is given, whatever the window. */
const ENGINE_FLOOR = 512;

const remindersOf = (way: WayFields): ReminderFields => ({
  facts_cap: way.facts_cap, max_facts: way.max_facts, lore_cap: way.lore_cap,
  lore_share: way.lore_share, passage_cap: way.passage_cap, passage_share: way.passage_share,
});

/** The reference story read by this AI under this way: the reminders at their full room, the
 *  card, then as many messages as the way asks and the budget holds. */
export function readingOf(reader: Reader, way: WayFields): Reading {
  const room = reader.reserve(way.reply_room);
  const budget = Math.max(ENGINE_FLOOR, Math.trunc((reader.window - room - reader.margin) / reader.ratio));
  const six = remindersOf(way);
  const reminders = factsBudget(six, budget) + loreBudget(six, budget) + passageBudget(six, budget);
  const history = way.history_limit;
  const used = history === 0
    ? budget
    : Math.min(budget, REFERENCE.card + reminders + history * REFERENCE.perMessage);
  const fits = Math.max(0, Math.floor((budget - REFERENCE.card - reminders) / REFERENCE.perMessage));
  const reread = history === 0 ? fits : Math.min(fits, history);
  // A way that rereads all is always full: the reference story goes on past any budget.
  const full = history > 0 ? reread < history : true;
  const server = (tokens: number) => Math.round(tokens * reader.ratio);
  // What the story did not leave the reminders and the card, they do not take.
  const card = Math.min(REFERENCE.card, used);
  const remindersRead = Math.min(reminders, used - card);
  return {
    budget,
    used,
    pages: pages(server(used)),
    reread,
    asked: history === 0 ? null : history,
    full,
    parts: { card: server(card), reminders: server(remindersRead), history: server(used - card - remindersRead), room },
  };
}

export type Estimate =
  | { kind: "free" } | { kind: "none" } | { kind: "varies" }
  /** fuller: with its thinking, for a model that reasons and has not answered yet. ceiling: the
   *  most it can cost, the story filling all the AI reads, for a way that rereads all of it. */
  | { kind: "amount"; per100: number; fuller: number | null; ceiling: boolean };

const PER_MILLION = 1_000_000;
const MESSAGES = 100;

interface Prices { input: number; cache: number; output: number }

/** The prices of an AI whose messages cost something, or what is said in place of an amount. */
function pricesOf(pricing: Pricing | null): Prices | Exclude<Estimate, { kind: "amount" }> {
  if (pricing === null) return { kind: "none" };
  const { input, cache, output } = pricing;
  // As the price line says it: a price of nothing read is free.
  if (pricing.free || (input === 0 && output === 0)) return { kind: "free" };
  if (pricing.varies) return { kind: "varies" };
  if (input === null || output === null) return { kind: "none" };
  return { input, cache: cache ?? input, output };
}

/** The share of what a cache could hold of it that replies of this length showed to come from it;
 *  none when its cache is no cheaper. */
const shareOf = (reader: Reader, length: Length, { input, cache }: Prices) =>
  (cache < input ? reader.cached[length] ?? 0 : 0);

/** What 100 messages cost when each sends `read()` tokens, in the server's, and is answered by a
 *  reply of `length`: what is read at the input's price, but the share its replies of that length
 *  showed come from the cache at the cache's; what is written at the output's; each times what its
 *  replies were charged for it, once that is known. `still`: how much of what is read (0 to 1) reads
 *  the same from one reply to the next, which is all a cache can hold: the share is of that.
 *
 *  A length whose share was never measured counts none, as a saving nobody saw is not announced; but
 *  it is kept, for the same tokens read, from costing less than a shorter length measured or more
 *  than a longer one, which wins when the two disagree, as replyTokensOf has it: a longer way is
 *  never priced under a shorter one for a cache only one of them has shown. */
function costOf(reader: Reader, read: () => number, length: Length, ceiling: boolean, still: () => number): Estimate {
  const prices = pricesOf(reader.pricing);
  if ("kind" in prices) return prices;
  const { input, cache, output } = prices;
  // A service may have a dearer host answer than the one its price is listed for: what it charged.
  const paid = reader.paid ?? { read: 1, written: 1 };
  const tokens = read();
  const costWith = (each: Length, share: number) => {
    const asked = tokens * ((1 - share) * input + share * cache) * paid.read;
    // All of it from the cache is the least a service that has one can charge, whatever its replies
    // seemed to be charged for reading; but a cache never makes it dearer than with none.
    const reading = share > 0 ? Math.min(Math.max(asked, tokens * cache), tokens * input * paid.read) : asked;
    return ((reading + replyTokensOf(reader, each) * output * paid.written) * MESSAGES) / PER_MILLION;
  };
  let per100: number;
  if (ceiling) {
    // The most it can cost: nothing is sure to be in a cache.
    per100 = costWith(length, 0);
  } else {
    const same = still();
    const costAt = (each: Length) => costWith(each, shareOf(reader, each, prices) * same);
    per100 = costAt(length);
    if (reader.cached[length] === null) {
      const at = LENGTHS.indexOf(length);
      const measured = (lengths: Length[]) => lengths.filter((each) => reader.cached[each] !== null).map(costAt);
      per100 = Math.min(Math.max(per100, ...measured(LENGTHS.slice(0, at))), ...measured(LENGTHS.slice(at + 1)));
    }
  }
  // Until its first reply, what its thinking takes is not known: the figure is a floor.
  const thinking = reader.reasons === true && !reader.thinkingMeasured
    ? (THINKING_ALLOWANCE * output * MESSAGES) / PER_MILLION
    : null;
  return { kind: "amount", per100, fuller: thinking === null ? null : per100 + thinking * paid.written, ceiling };
}

/** The share (0 to 1) that a way's estimates count as read from the cache, of a story it rereads
 *  whole; of the card alone in a longer one: 0 when it costs nothing or has no price, and for a way
 *  that rereads all, whose estimate is a ceiling. */
export function cachedShareOf(reader: Reader, way: WayFields): number {
  const prices = pricesOf(reader.pricing);
  return "kind" in prices || way.history_limit === 0 ? 0 : shareOf(reader, way.reply_length, prices);
}

/** Whether some of these rows, an AI under a length of reply each, are priced with what came from a
 *  cache while another, whose cache would be cheaper too, has not answered at its length since that
 *  is learned: their figures then differ by more than what they send and their prices make, until it
 *  does. One whose service answered without a word of its cache is not awaited. */
export function someUnseen(rows: { reader: Reader; length: Length }[]): boolean {
  const saving = rows.filter(({ reader }) => {
    const prices = pricesOf(reader.pricing);
    return !("kind" in prices) && prices.cache < prices.input;
  });
  return saving.some(({ reader, length }) => (reader.cached[length] ?? 0) > 0)
    && saving.some(({ reader, length }) => reader.cached[length] === null && !reader.silent[length]);
}

/** What 100 messages of the reference story would cost. It goes on past what any way rereads: its
 *  oldest message is left out at each reply, all that follows the card moves, and a cache, which
 *  holds a beginning that has not changed, holds no more than the card. A way that rereads all has
 *  no story of its own to be weighed on: its figure is the story filling all the AI reads, the most
 *  it costs. */
export function estimateOf(reader: Reader, way: WayFields): Estimate {
  const used = readingOf(reader, way).used;
  return costOf(reader, () => Math.round(used * reader.ratio), way.reply_length, way.history_limit === 0, () => Math.min(1, REFERENCE.card / used));
}

/** What 100 messages would cost under a way as a conversation stands now: `sent`, what the server
 *  counts the way would send of it (its outlook's used_tokens, already in the server's tokens), and
 *  `still`, how much of it a cache can hold. */
export function estimateOfSent(reader: Reader, way: WayFields, sent: number, still = 1): Estimate {
  return costOf(reader, () => sent, way.reply_length, false, () => still);
}

/** What the server says a way would send of a conversation now (its outlook's entry). */
export type Sent = Pick<OutlookEntry, "used_tokens" | "messages_included" | "messages_total" | "parts">;

/** The same, from what the server says of it: once its beginning is left out, it moves at each
 *  reply, and a cache holds no more than the card, as with the reference story. */
export function estimateOfEntry(reader: Reader, way: WayFields, entry: Sent): Estimate {
  const moves = entry.messages_included < entry.messages_total && entry.used_tokens > 0;
  return estimateOfSent(reader, way, entry.used_tokens, moves ? entry.parts.card / entry.used_tokens : 1);
}

const CENT = 0.01;

/** The estimate in a sentence: "≈ $0.28 per 100 messages", "up to $5.20 per 100 messages". */
export function estimateText(estimate: Estimate, locale: string, t: T): string {
  switch (estimate.kind) {
    case "free":
      return t("ai.free");
    case "none":
      return t("ai.priceNone");
    case "varies":
      return t("ai.priceVaries");
  }
  const { per100: amount, fuller, ceiling } = estimate;
  // Under a cent even with its thinking: two figures of nothing would only look precise.
  if (amount > 0 && (fuller ?? amount) < CENT) return t("money.underACent", { amount: per100(CENT, locale) });
  // The most it costs, its thinking in: a floor beside it would say less than the ceiling does.
  if (ceiling) return t("money.upTo", { amount: per100(fuller ?? amount, locale) });
  if (fuller !== null) return t("money.atLeast", { amount: per100(amount, locale), fuller: per100(fuller, locale) });
  return t("money.estimate", { amount: per100(amount, locale) });
}

/** What "Cheapest" sorts a list's row on: 100 messages under the way, with its thinking when it
 *  may reason; null without a price, sorted last. A row already among the AIs (`ai`) is that AI: its
 *  measured figure once it has one, as its line shows it, else its own estimate. */
export function cheapestKey(row: ProbeModel, family: Family, way: WayFields, ai: Ai | null = null): number | null {
  if (ai?.free) return 0;
  if (ai?.per100) return ai.per100.cost;
  const estimate = estimateOf(ai ? readerOfAi(ai) : readerOfRow(row, family), way);
  if (estimate.kind === "free") return 0;
  if (estimate.kind !== "amount") return null;
  return estimate.fuller ?? estimate.per100;
}
