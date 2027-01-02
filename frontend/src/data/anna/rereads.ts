/** What the host's models have just read from this page, for the next prompt to be foreseen at what it will take: a model
 *  that is sent again the beginning of a text it has just read takes a tenth for it. Measured on the platform on 2 January
 *  2027: that is so from one session to another, as it hangs on the text alone, by whole blocks from its first token.
 *
 *  Kept in this page and nowhere else: a page just opened knows of nothing sent, and says the whole price, which is the
 *  right side to be wrong on. So is a doubt: a block said to be read again that was not would say an action far under what
 *  it takes, and one too few a little over. */
import { RENEWED_BEFORE_MS } from "@/lib/energy";
import { estimateTokens } from "@/engine/tokens";
import { mono, now } from "./host";

/** For how long after it was sent a prompt is counted on. The platform was seen to keep one six minutes, and no more
 *  after seven: two less than that, which also leave the person the time to press what was said. */
export const KEPT_MS = 4 * 60_000;
/** The tokens it counts by. Some of its servers count by 256: never fewer are then read again than is said here. */
export const BLOCK = 1_024;
/** The prompts kept: a few stories, a card and a pen. */
const MOST = 8;

/** How many tokens a character makes beside one of plain English, by where it stands among all of them: accented letters,
 *  Cyrillic and its neighbours, then the scripts of Asia. The host gives one count for a whole prompt, whose instructions are
 *  in English and whose story is in any language: it is shared out between its beginning and the rest by this, as a
 *  tokenizer of many languages was seen to. */
const weightOf = (code: number) => (code < 0x80 ? 1 : code < 0x250 ? 2 : code < 0x530 ? 1.4 : code < 0x2e80 ? 1.5 : code < 0x3100 ? 2 : 2.5);
function weigh(text: string, from: number, to: number): number {
  let sum = 0;
  for (let i = from; i < to; i++) sum += weightOf(text.charCodeAt(i));
  return sum;
}
/** How much denser still the rest may be than it is taken to be. */
const DENSER = 1.1;
/** The tokens a count may be off by where a text changes, and in what the host puts around it. */
const SLACK = 6;
/** What is taken off the count of a prompt the host has not counted: worked out from its words, by what it counted of the
 *  story before; and by nothing at all yet. */
const UNCOUNTED = 0.95;
const NEVER_COUNTED = 0.85;

/** A prompt as it goes to a model: what both its calls and what foresees them are given. */
export type Prompt = { system: string; messages: readonly { content?: string | null }[] };

/** `model`: the one it was asked of, then the one that served it, once the host says which. `read`: whether that one has read
 *  it, which a call refused, or dropped from its line, never is. `counted`: its tokens, as the host said them. */
type Sent = { model: string; text: string; at: Moment; read: boolean; counted: number | null };

/** What was sent last, oldest first. */
const sent: Sent[] = [];

// A system prompt that ends is followed by the words of a turn: where the two meet is part of the text.
const textOf = ({ system, messages }: Prompt) => [system, ...messages.map(({ content }) => content || "")].join("\u0000");

/** A moment by the two clocks of this device, and how long ago one was: asleep, a device can stop one of them, and a clock
 *  that is set moves the other. */
export type Moment = { now: number; mono: number };
export const moment = (): Moment => ({ now: now(), mono: mono() });
export const since = (at: Moment): number => Math.max(Math.abs(now() - at.now), mono() - at.mono);

/** What the host says of a prompt its model has read: how many tokens it was, and which model that is. */
export type Read = (said?: { counted?: number | null; by?: string | null }) => void;

/** A prompt leaves for a model. Gives back what says that it was read, as its first word or its count does: until then it is
 *  counted on for nothing. */
export function leaves(model: string, prompt: Prompt): Read {
  const its: Sent = { model, text: textOf(prompt), at: moment(), read: false, counted: null };
  return ({ counted, by } = {}) => {
    if (!its.read) {
      its.read = true;
      sent.push(its);
      if (sent.length > MOST) sent.shift();
    }
    its.counted = counted || its.counted;
    its.model = by || its.model;
  };
}

/** How far two texts are the same from their beginning. */
function alike(a: string, b: string): number {
  const most = Math.min(a.length, b.length);
  let n = 0;
  while (n < most && a.charCodeAt(n) === b.charCodeAt(n)) n++;
  return n;
}

/** How far this prompt is the same as another, in characters: for what tells where one of them would change. */
export const sameUpTo = (one: Prompt, other: Prompt): number => alike(textOf(one), textOf(other));

/** What of a prompt its model reads again, in the host's tokens, and for how many ms that is so. */
export type Again = { tokens: number; holds: number };
const NOTHING: Again = { tokens: 0, holds: Infinity };

/** What a model (`model`: the one that will serve it) will read again of a prompt, were it sent now, or that much `later`; never
 *  past `upTo` of its characters.
 *  `ratio`: what the host counts of this story for each token the engine estimates. */
export function readAgain(model: string, prompt: Prompt, ratio: number, { later = 0, upTo = Infinity }: { later?: number; upTo?: number } = {}): Again {
  const text = textOf(prompt);
  let best = NOTHING;
  for (const one of sent) {
    const holds = KEPT_MS - since(one.at) - later;
    if (one.model !== model || holds <= RENEWED_BEFORE_MS) continue;
    const shared = Math.min(alike(one.text, text), upTo);
    const whole = one.counted ?? estimateTokens(one.text) * ratio * (ratio === 1 ? NEVER_COUNTED : UNCOUNTED);
    const beginning = weigh(one.text, 0, shared);
    const sure = (whole * beginning) / (beginning + DENSER * weigh(one.text, shared, one.text.length)) - SLACK;
    const tokens = Math.max(0, Math.floor(sure / BLOCK)) * BLOCK;
    if (tokens > best.tokens || (tokens > 0 && tokens === best.tokens && holds > best.holds)) best = { tokens, holds };
  }
  return best;
}
